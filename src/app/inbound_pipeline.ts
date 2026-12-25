import { CoalescerState } from "../domain/coalescer.ts";
import { type CommandAction, routeCommand } from "../domain/commands.ts";
import { canUseBypass, canUseDraw, evaluateGate } from "../domain/gate.ts";
import {
  type NormalizedMessage,
  type RawOneBotMessage,
  normalizeInboundMessage,
} from "../domain/message_normalize.ts";
import { type OneBotNoticeKind, classifyOneBotFrame } from "../domain/onebot_protocol.ts";
import { DEFAULT_PERSONA_NAME } from "../domain/personas.ts";
import type {
  Clock,
  Logger,
  MediaGuard,
  OneBotTransport,
  Random,
  SessionStore,
} from "../domain/ports.ts";
import { AutonomousBrowseState, FreeBeatCollector } from "../domain/timing_policy.ts";
import type { HotConfigManager } from "./config_loader.ts";
import { executeInboundCommand } from "./inbound_commands.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import type { RoundOrchestrator, RoundResult } from "./round_orchestrator.ts";
import type { ExtCommandHandlers } from "./runtime_ext.ts";

export interface InboundPipelineOptions {
  readonly masterQq: string;
  readonly groups?: readonly string[];
  readonly drawGroups?: readonly string[];
  readonly bypassGroups?: readonly string[];
  readonly helpAllowedGroups?: readonly string[];
  readonly initialSelfId?: string;
  readonly transport: OneBotTransport;
  readonly configManager: HotConfigManager;
  readonly sessionStore: SessionStore;
  readonly outbox: OutboxDispatcher;
  readonly orchestrator: RoundOrchestrator;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  readonly mediaGuard?: MediaGuard;
  readonly extHandlers?: ExtCommandHandlers;
  readonly initialVisionEnabled?: boolean;
  readonly onFriendRecall?: (raw: Record<string, unknown>) => Promise<void> | void;
  readonly onGroupUpload?: (raw: Record<string, unknown>) => Promise<void> | void;
  readonly onPoke?: (raw: Record<string, unknown>) => Promise<void> | void;
}
export type InboundHandleResult =
  | { readonly kind: "meta_event"; readonly selfId: string }
  | { readonly kind: "notice"; readonly noticeKind: OneBotNoticeKind }
  | { readonly kind: "ignored"; readonly reason: string }
  | { readonly kind: "dropped"; readonly reason: string }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "command"; readonly action: CommandAction }
  | { readonly kind: "queued_coalesce"; readonly sessionKey: string }
  | { readonly kind: "queued_free_beat"; readonly sessionKey: string }
  | { readonly kind: "round_completed"; readonly sessionKey: string; readonly result: RoundResult };

export interface TickSummary {
  readonly coalescedRuns: number;
  readonly freeBeatRuns: number;
  readonly requeuedBeats: number;
  readonly browseOpens: readonly string[];
}

export class InboundPipeline {
  private readonly opts: InboundPipelineOptions;
  private readonly coalescer = new CoalescerState();
  private readonly freeBeat = new FreeBeatCollector();
  private readonly browse = new AutonomousBrowseState();
  private readonly sessionChains = new Map<string, Promise<void>>();
  private readonly busyCounts = new Map<string, number>();
  private readonly groupMembersCache = new Map<string, readonly string[]>();
  private readonly knownGroups = new Set<string>();
  private readonly lastHelpAtMs = new Map<string, number>();
  private selfId: string;
  private lastTickMs: number | null = null;
  private visionEnabled = true;

  constructor(options: InboundPipelineOptions) {
    this.opts = options;
    this.selfId = options.initialSelfId ?? "";
    if (options.initialVisionEnabled !== undefined) {
      this.visionEnabled = options.initialVisionEnabled;
    }
  }

  getSelfId = (): string => this.selfId;
  getCachedGroupMembers = (groupId: string): readonly string[] | null =>
    this.groupMembersCache.get(groupId) ?? null;
  isSessionBusy = (sessionKey: string): boolean => (this.busyCounts.get(sessionKey) ?? 0) > 0;
  isVisionEnabled = (): boolean => this.visionEnabled;

  async handleRawFrame(rawJson: string): Promise<InboundHandleResult> {
    const frame = classifyOneBotFrame(rawJson);
    if (frame.kind === "meta_event") {
      if (frame.selfId) this.selfId = frame.selfId;
      return { kind: "meta_event", selfId: this.selfId };
    }
    if (frame.kind === "notice") {
      await this.dispatchNotice(frame.noticeKind, frame.raw);
      return { kind: "notice", noticeKind: frame.noticeKind };
    }
    if (frame.kind !== "message") return { kind: "ignored", reason: frame.kind };

    const norm = normalizeInboundMessage(frame.raw as unknown as RawOneBotMessage, this.selfId);
    if (norm.dropped) return { kind: "dropped", reason: norm.reason };
    const step = await this.runSerialized(norm.message.sessionKey, () =>
      this.processMessage(norm.message),
    );
    if (step.kind === "deferred_private") {
      try {
        const result = await this.opts.orchestrator.runRound(step.input);
        return { kind: "round_completed", sessionKey: step.input.sessionKey, result };
      } finally {
        this.leaveBusy(step.input.sessionKey);
      }
    }
    return step;
  }

  async tick(nowMs = this.opts.clock.nowMs()): Promise<TickSummary> {
    const cfg = this.opts.configManager.getConfig();
    const localHour = this.opts.clock.localHour(nowMs);
    const deltaMs = this.lastTickMs === null ? 0 : Math.max(0, nowMs - this.lastTickMs);
    this.lastTickMs = nowMs;

    let coalescedRuns = 0;
    for (const batch of this.coalescer.collectReady(nowMs)) {
      if (this.isSessionBusy(batch.sessionKey)) continue;
      const hasMixed = batch.messages.some((m) => !m.mentioned);
      const userText = batch.messages.map((m) => `${m.senderName}: ${m.modelText}`).join("\n");
      const windowIds = batch.messages
        .map((m) => m.messageId)
        .filter((id): id is string => id !== undefined);
      const gid = batch.anchorMessage.groupId;
      try {
        await this.executeRound({
          sessionKey: batch.sessionKey,
          chatKind: batch.anchorMessage.kind,
          ...(gid !== undefined ? { groupId: gid } : {}),
          persona: batch.persona,
          isMaster: batch.senderId === this.opts.masterQq,
          isMandatoryAtTurn: batch.mandatory,
          isFreeTurn: !batch.mandatory,
          hasMixedNonAtInPendingWindow: hasMixed,
          userText,
          ...(batch.anchorMessageId !== undefined
            ? {
                triggerMessageId: batch.anchorMessageId,
                ...(batch.shouldQuote || batch.mandatory
                  ? { forceQuoteMessageId: batch.anchorMessageId }
                  : {}),
              }
            : {}),
          windowMessageIds: windowIds,
          groupMembers: gid !== undefined ? this.getCachedGroupMembers(gid) : null,
        });
        coalescedRuns += 1;
      } catch (err) {
        this.opts.logger.error(
          `[鱼缸] 合并窗轮失败 ${batch.sessionKey}：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let freeBeatRuns = 0;
    let requeuedBeats = 0;
    const readyBeats = this.freeBeat.tick(nowMs, {
      localHour,
      engage: cfg.engage,
      isSessionBusy: (k) => this.isSessionBusy(k),
      hasActiveAtWindow: (k) => this.coalescer.hasAnyActiveWindow(k),
    });
    for (const beat of readyBeats) {
      const session = await this.opts.sessionStore.load(beat.chatKey);
      const userText = beat.messages.map((m) => `${m.senderName}: ${m.modelText}`).join("\n");
      const windowIds = beat.messages
        .map((m) => m.messageId)
        .filter((id): id is string => id !== undefined);
      try {
        await this.executeRound({
          sessionKey: beat.chatKey,
          chatKind: "group",
          groupId: beat.groupId,
          persona: session?.persona ?? DEFAULT_PERSONA_NAME,
          isMaster: false,
          isMandatoryAtTurn: false,
          isFreeTurn: true,
          userText,
          windowMessageIds: windowIds,
          groupMembers: this.getCachedGroupMembers(beat.groupId),
        });
        freeBeatRuns += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.logger.warn(`[鱼缸] 自由拍提交失败，回收重排 ${beat.chatKey}：${msg}`);
        this.freeBeat.requeueFront(beat.chatKey, beat, nowMs);
        requeuedBeats += 1;
      }
    }

    const browseOpens: string[] = [];
    for (const groupId of this.knownGroups) {
      const chatKey = `qq:group:${groupId}`;
      const rate = cfg.engage.byGroup[groupId]?.freeBrowsePerHour ?? cfg.engage.freeBrowsePerHour;
      const res = this.browse.tick(groupId, {
        nowMs,
        deltaMs,
        ratePerHour: rate,
        localHour,
        hasUnreadBuffer: this.freeBeat.pendingCount(chatKey) > 0,
        inFlightEval: this.coalescer.hasAnyActiveWindow(chatKey),
        sessionBusy: this.isSessionBusy(chatKey),
        rand01: this.opts.random.next(),
      });
      if (res.open) browseOpens.push(res.windowId);
    }
    return { coalescedRuns, freeBeatRuns, requeuedBeats, browseOpens };
  }

  private async processMessage(msg: NormalizedMessage): Promise<
    | InboundHandleResult
    | {
        readonly kind: "deferred_private";
        readonly input: Parameters<RoundOrchestrator["runRound"]>[0];
      }
  > {
    const cfg = this.opts.configManager.getConfig();
    if (msg.kind === "group" && msg.groupId) await this.ensureGroupCached(msg.groupId);

    const gate = evaluateGate(msg, {
      masterQq: this.opts.masterQq,
      privateWhitelist: cfg.privateWhitelist,
      groups: this.opts.groups,
      hasActiveCoalesceWindow: this.coalescer.hasActiveWindow(msg.sessionKey, msg.userId),
      drawGroups: this.opts.drawGroups,
      bypassGroups: this.opts.bypassGroups,
    });
    if (!gate.allow) return { kind: "rejected", reason: gate.reason };

    const nowMs = msg.timestampMs > 0 ? msg.timestampMs : this.opts.clock.nowMs();
    const lastHelp = msg.groupId !== undefined ? this.lastHelpAtMs.get(msg.groupId) : undefined;
    const cmd = routeCommand({
      text: msg.gateText,
      chatKind: msg.kind,
      ...(msg.groupId !== undefined ? { groupId: msg.groupId } : {}),
      isMaster: gate.isMaster,
      isFriendPrivate: gate.route === "private" && gate.isWhitelistedFriend,
      drawAllowed: canUseDraw(msg.groupId, msg.userId, this.opts),
      bypassAllowed: canUseBypass(msg.groupId, msg.userId, this.opts),
      drawEnabled: cfg.drawEnabled,
      ...(this.opts.helpAllowedGroups ? { helpAllowedGroups: this.opts.helpAllowedGroups } : {}),
      nowMs,
      ...(lastHelp !== undefined ? { lastHelpAtMs: lastHelp } : {}),
      sessionBusy: this.isSessionBusy(msg.sessionKey),
      hasReplyImage: msg.hasReply || msg.imageIds.length > 0,
      hasPlaceholderImage: msg.imageIds.length > 0,
    });
    if (cmd.kind !== "not_command") {
      await executeInboundCommand(
        {
          sessionStore: this.opts.sessionStore,
          outbox: this.opts.outbox,
          orchestrator: this.opts.orchestrator,
          ...(this.opts.mediaGuard ? { mediaGuard: this.opts.mediaGuard } : {}),
          ...(this.opts.extHandlers ? { extHandlers: this.opts.extHandlers } : {}),
          setVisionEnabled: (en) => {
            this.visionEnabled = en;
          },
          recordHelpAt: (gid, ms) => {
            this.lastHelpAtMs.set(gid, ms);
          },
        },
        cmd,
        msg,
        nowMs,
      );
      return { kind: "command", action: cmd };
    }

    const session = await this.opts.sessionStore.load(msg.sessionKey);
    const persona = session?.persona ?? DEFAULT_PERSONA_NAME;
    if (gate.route === "private") {
      this.enterBusy(msg.sessionKey);
      return {
        kind: "deferred_private",
        input: {
          sessionKey: msg.sessionKey,
          chatKind: "private",
          persona,
          isMaster: gate.isMaster,
          isMandatoryAtTurn: true,
          isFreeTurn: false,
          userText: msg.modelText,
          ...(msg.messageId !== undefined ? { triggerMessageId: msg.messageId } : {}),
          windowMessageIds: msg.messageId !== undefined ? [msg.messageId] : [],
        },
      };
    }

    if (msg.groupId) this.browse.recordActivity(msg.groupId, nowMs);
    if (gate.route === "mandatory") {
      this.coalescer.push({
        chatKey: msg.sessionKey,
        senderId: msg.userId,
        sessionKey: msg.sessionKey,
        persona,
        message: msg,
        nowMs,
      });
      return { kind: "queued_coalesce", sessionKey: msg.sessionKey };
    }
    if (msg.groupId) {
      const enq = this.freeBeat.enqueue(msg.sessionKey, msg.groupId, msg, nowMs, cfg.engage);
      if (enq.droppedInEnqueue > 0) {
        this.opts.logger.warn(
          `[鱼缸] 自由拍超出上限丢弃最旧 ${enq.droppedInEnqueue} 条（${msg.sessionKey}）`,
        );
      }
    }
    return { kind: "queued_free_beat", sessionKey: msg.sessionKey };
  }

  private enterBusy = (k: string): void => {
    this.busyCounts.set(k, (this.busyCounts.get(k) ?? 0) + 1);
  };
  private leaveBusy = (k: string): void => {
    const n = (this.busyCounts.get(k) ?? 1) - 1;
    if (n <= 0) this.busyCounts.delete(k);
    else this.busyCounts.set(k, n);
  };
  private async executeRound(
    input: Parameters<RoundOrchestrator["runRound"]>[0],
  ): Promise<RoundResult> {
    this.enterBusy(input.sessionKey);
    try {
      return await this.opts.orchestrator.runRound(input);
    } finally {
      this.leaveBusy(input.sessionKey);
    }
  }
  private async ensureGroupCached(groupId: string): Promise<void> {
    this.knownGroups.add(groupId);
    if (this.groupMembersCache.has(groupId)) return;
    try {
      this.groupMembersCache.set(groupId, [
        ...(await this.opts.transport.getGroupMemberList(groupId)),
      ]);
    } catch (err) {
      this.opts.logger.warn(
        `[鱼缸] 拉取群成员失败（fail-closed）${groupId}：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  private async dispatchNotice(
    kind: OneBotNoticeKind,
    raw: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (kind === "friend_recall") await this.opts.onFriendRecall?.(raw);
      else if (kind === "group_upload") await this.opts.onGroupUpload?.(raw);
      else if (kind === "poke") await this.opts.onPoke?.(raw);
    } catch (err) {
      this.opts.logger.warn(
        `[鱼缸] notice 旁路处理失败（${kind}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async runSerialized<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.sessionChains.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.sessionChains.set(sessionKey, chain);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.sessionChains.get(sessionKey) === chain) this.sessionChains.delete(sessionKey);
    }
  }
}
