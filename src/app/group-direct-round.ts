/**
 * 群聊单轨直接协调器（Thin Router → 7-Tool Multimodal Speaker / One-Shot Worker）：
 * - 统一无开关单轨，所有群聊拍先经一次性薄 Router 判 `ignore` / `speaker` / `worker`；
 * - 显式有界 `pendingIgnored` 缓冲接住连续 `ignore` 拍（上限 `min(freeBatchMax, ROUTER_RECENT_CONTEXT_MAX)`），仅保留计数接口兼容，绝不再平铺进下一拍的可用新消息域、也绝不再作为 `referenceMessages` 塞回 Speaker；
 * - Router 判 `worker` 时共用 `WorkerHostDeps.inFlightLocks` 单飞锁；撞锁一律 fail-open 放行 `speaker`，绝不向群发 busy 刷屏；
 * - 自由拍按概率分流纯闲聊 `speaker` 或后台 `worker` 寻素材回注。
 */
import type { ChannelMessage, MediaOnlyKind } from "../channel/types.ts";
import { orderByArrival } from "../channel/types.ts";
import { mentionTargetsOf, nameText } from "../channel/model-input.ts";
import { mergeBypassPayloads } from "../channel/debounce.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import type { SocialSnapshot } from "@yugang/context";
import type { OcrClassification } from "../media/ocr.ts";
import { renderPromptMessage } from "../prompt/index.ts";
import type { SubagentOutcome, SubagentUsageEntry } from "../subagents/types.ts";
import { acquireWorkerLock, releaseWorkerLock } from "../worker/host.ts";
import type { GroupRouterDecision, RouterMessageLine, RouterPace, StyleAppliedTag } from "./group-router.ts";
import { ROUTER_RECENT_CONTEXT_MAX, SPEAKER_ANSWER_REFERENCE_MAX, sliceGroupBeatDomains } from "./group-router.ts";
import type { GroupSocialTracker } from "./group-social-tracker.ts";

export interface GroupDirectWorkerRequest {
  readonly chatKey: string;
  readonly task: string;
  readonly messages: readonly ChannelMessage[];
  readonly lockAcquired: true;
  /** 本拍消息提取的 `pos:` / `neg:` 直通载荷（画图 Worker 内核消费；无则省略）。 */
  readonly bypass?: BypassPayload;
}

export interface GroupDirectWorkerResult {
  readonly status: "ok" | "failed" | "aborted" | "busy";
  readonly summary: string;
  readonly verifiedUrls: readonly string[];
  readonly mediaPaths: readonly string[];
  readonly drawDeliveredPaths?: ReadonlySet<string>;
  readonly error?: string;
}

export interface GroupDirectDrawRequest {
  readonly chatKey: string;
  readonly task: string;
  readonly messages: readonly ChannelMessage[];
  readonly lockAcquired: true;
  readonly bypass?: BypassPayload;
}

export interface GroupDirectDrawResult {
  readonly status: "ok" | "failed" | "aborted" | "busy";
  readonly delivered: readonly string[];
  readonly outcome?: SubagentOutcome;
  readonly error?: string;
}

export interface GroupDirectSpeakerResult {
  readonly spoke: boolean;
  readonly spokenTexts: readonly string[];
}

export interface GroupDirectCoordinatorDeps {
  readonly socialTracker: GroupSocialTracker;
  readonly messages: () => Readonly<Record<string, string>>;
  readonly freeBatchMax: (chatKey: string) => number;
  readonly inflightSummary?: (chatKey: string) => string;
  /** 该群是否允许消费 Router 的 `directive`（未命中 styleGuardModels 时恒 false）；缺省允许以兼容纯协调器单测。 */
  readonly styleDirectiveAllowed?: (chatKey: string) => boolean;
  /** 无特殊缘由（casual）放行的概率门：返回 0–1 的放行概率；缺省按 1（100% 放行）处理。 */
  readonly casualSpeakChance?: (chatKey: string) => number;
  /** 按发言人查询历史流水（含已挤出近窗的前序消息，如先发图后打字的 inbound/...）。 */
  readonly senderHistoryOf?: (chatKey: string, userId: string | number) => readonly ChannelMessage[];
  readonly runRouter: (input: {
    readonly chatKey: string;
    readonly beatMessages: readonly RouterMessageLine[];
    readonly recentContext: readonly RouterMessageLine[];
    readonly snapshot: SocialSnapshot;
    readonly mustAnswer: boolean;
    readonly lastSelfLine?: { readonly text: string; readonly at: number };
    readonly inflightSummary?: string;
    readonly imageRefs?: readonly string[];
    readonly messages: Readonly<Record<string, string>>;
  }) => Promise<GroupRouterDecision>;
  readonly runSpeaker: (
    chatKey: string,
    batch: readonly ChannelMessage[],
    meta: {
      readonly mustAnswer: boolean;
      readonly reason: string;
      readonly replyHint?: string;
      readonly replyDirective?: string;
      readonly replyApplied?: readonly StyleAppliedTag[];
      readonly replyPace?: RouterPace;
      readonly replyDedup?: boolean;
      readonly referenceMessages: readonly ChannelMessage[];
    },
  ) => Promise<GroupDirectSpeakerResult>;
  readonly dispatchWorker: (req: GroupDirectWorkerRequest) => Promise<GroupDirectWorkerResult>;
  readonly onWorkerResult?: (
    chatKey: string,
    result: GroupDirectWorkerResult,
    originMessages: readonly ChannelMessage[],
  ) => Promise<void> | void;
  readonly dispatchDraw?: (req: GroupDirectDrawRequest) => Promise<GroupDirectDrawResult>;
  readonly onDrawResult?: (
    chatKey: string,
    result: GroupDirectDrawResult,
    originMessages: readonly ChannelMessage[],
  ) => Promise<void> | void;
  readonly drawInFlightLocks?: Set<string> | (() => Set<string>);
  readonly drawEnabled?: () => boolean;
  readonly runFreeBrowseSpeaker?: (
    chatKey: string,
    gate: { readonly windowId: string; readonly topic: string; readonly mode: "text" | "voice" },
  ) => Promise<void>;
  readonly onRouterUsage?: (chatKey: string, usage: SubagentUsageEntry) => void;
  readonly lookupOcr?: (chatKey: string, ref: string, waitMs: number) => Promise<OcrClassification | undefined>;
  readonly inFlightLocks: Set<string> | (() => Set<string>);
  readonly now?: () => number;
  readonly rng?: () => number;
  readonly log?: (message: string) => void;
}

export interface GroupBeatInput {
  readonly chatKey: string;
  readonly messages: readonly ChannelMessage[];
  readonly recentContext: readonly ChannelMessage[];
  readonly mustAnswer: boolean;
  /** Speaker session read watermark; when present, already-read prefix entries are dropped from the reference domain. */
  readonly speakerSeenSeq?: number;
}

export type GroupBeatOutcome =
  | { readonly route: "ignore"; readonly reason: string }
  | { readonly route: "speaker"; readonly reason: string; readonly spoke: boolean; readonly spokenTexts: readonly string[] }
  | { readonly route: "worker"; readonly reason: string; readonly task: string; readonly workerDone: Promise<void> }
  | { readonly route: "draw"; readonly reason: string; readonly task: string; readonly drawDone?: Promise<void> };

export interface GroupDirectCoordinator {
  handleGroupBeat(input: GroupBeatInput): Promise<GroupBeatOutcome>;
  handleFreeBrowse(input: {
    readonly chatKey: string;
    readonly windowId: string;
    readonly topic: string;
    readonly workerProbability?: number;
    readonly voiceProbability?: number;
  }): Promise<{ readonly route: "speaker" | "worker"; readonly mode?: "text" | "voice"; readonly workerDone?: Promise<void> }>;
  scrubRecalledMessage(chatKey: string, messageId: string | number): void;
  pendingIgnoredCount(chatKey: string): number;
  reset(chatKey: string): void;
}

export interface RouterInputMessage {
  readonly messageId?: number | string;
  readonly arrivalSeq?: number;
  readonly userId: string | number;
  readonly nickname: string;
  readonly text: string;
  readonly eventTime?: number;
  readonly at?: number;
  readonly mediaOnly?: MediaOnlyKind;
  readonly mentionsBot?: boolean;
  readonly mentions?: readonly { name: string; kind: "bot" | "other" | "all" }[];
  readonly mentionTargets?: readonly string[];
  readonly quoted?: ChannelMessage["quoted"];
  readonly quotedAuthor?: string;
  readonly quotedAuthorIsSelf?: boolean;
}

const LAST_SELF_WINDOW_MS = 5 * 60_000;

export function toRouterMessageLine(msg: RouterInputMessage, fallbackAt: number): RouterMessageLine {
  const quotedText = msg.quoted
    ? msg.quoted.text.trim() || (msg.quoted.images.length > 0 ? msg.quoted.images.join(" ") : "")
    : "";
  const mediaKind = msg.mediaOnly;
  let repliesToBot = false;
  let targetOther: string | undefined;
  if (msg.mentionsBot !== true) {
    // Strictly mirror src/channel/model-input.ts:269-290: @ takes precedence over quote; @bot/@all yield [].
    const atTargets = msg.mentionTargets !== undefined ? msg.mentionTargets : mentionTargetsOf(msg.mentions);
    const quoteIsSelf = msg.quoted?.fromSelf === true || msg.quotedAuthorIsSelf === true;
    repliesToBot = atTargets === undefined && quoteIsSelf;
    const quoteWhoRaw =
      msg.quoted !== undefined
        ? (msg.quoted.fromSelf === true ? "" : (msg.quoted.nickname || msg.quoted.userId))
        : (msg.quotedAuthorIsSelf !== true ? (msg.quotedAuthor ?? "") : "");
    const who =
      atTargets !== undefined
        ? atTargets.slice(0, 3).map(nameText).filter((name) => name.length > 0).join("、")
        : nameText(quoteWhoRaw);
    if (who.length > 0) targetOther = who;
  }
  return {
    msgId: msg.messageId !== undefined ? String(msg.messageId) : String(msg.arrivalSeq ?? fallbackAt),
    speakerName: msg.nickname || String(msg.userId),
    text: msg.text,
    at: msg.eventTime ?? msg.at ?? fallbackAt,
    ...(msg.mediaOnly ? { hasMedia: true } : {}),
    ...(mediaKind ? { mediaKind } : {}),
    ...(msg.mentionsBot ? { mentionsBot: true } : {}),
    ...(repliesToBot ? { repliesToBot: true } : {}),
    ...(targetOther ? { targetOther } : {}),
    ...(quotedText ? { quoted: { id: msg.quoted!.id, author: msg.quoted!.nickname || msg.quoted!.userId, text: quotedText } } : {}),
  };
}

function dedupeAndCap(
  buffered: readonly ChannelMessage[],
  incoming: readonly ChannelMessage[],
  cap: number,
): ChannelMessage[] {
  const limit = Math.max(1, Math.floor(cap));
  const seenMsgIds = new Set<string>();
  const seenSeqs = new Set<number>();
  const combined: ChannelMessage[] = [];
  const push = (item: ChannelMessage): void => {
    const id = item.messageId !== undefined ? String(item.messageId) : undefined;
    if (id !== undefined && seenMsgIds.has(id)) return;
    if (item.arrivalSeq !== undefined && seenSeqs.has(item.arrivalSeq)) return;
    if (id !== undefined) seenMsgIds.add(id);
    if (item.arrivalSeq !== undefined) seenSeqs.add(item.arrivalSeq);
    combined.push(item);
  };
  for (const m of buffered) push(m);
  for (const m of incoming) push(m);
  const ordered = orderByArrival(combined);
  return ordered.length > limit ? ordered.slice(ordered.length - limit) : ordered;
}

function overlapsDomain(item: ChannelMessage, domain: readonly ChannelMessage[]): boolean {
  return domain.some((m) =>
    (m.messageId !== undefined && item.messageId !== undefined && String(m.messageId) === String(item.messageId))
    || (m.arrivalSeq !== undefined && item.arrivalSeq !== undefined && m.arrivalSeq === item.arrivalSeq));
}

const ROUTER_OCR_MAX_REFS = 4;
const ROUTER_OCR_WAIT_MS = 300;

function structuredImageRefsOf(msg: ChannelMessage): string[] {
  if (msg.mediaOnly === "gif" || msg.mediaOnly === "sticker") return [];
  const refs: string[] = [];
  const seen = new Set<string>();
  const push = (ref: string | undefined) => {
    if (!ref || /\.gif$/i.test(ref) || seen.has(ref)) return;
    seen.add(ref);
    refs.push(ref);
  };
  for (const img of msg.images ?? []) push(img.ref);
  const shardRefs = (msg as ChannelMessage & { readonly imageRefs?: readonly string[] }).imageRefs;
  for (const ref of shardRefs ?? []) push(ref);
  for (const ref of msg.quoted?.images ?? []) push(ref);
  return refs;
}

async function attachOcrExcerpts(
  chatKey: string,
  actionable: readonly ChannelMessage[],
  lines: readonly RouterMessageLine[],
  lookupOcr: GroupDirectCoordinatorDeps["lookupOcr"],
): Promise<RouterMessageLine[]> {
  if (!lookupOcr) return [...lines];
  let budget = ROUTER_OCR_MAX_REFS;
  const out: RouterMessageLine[] = [];
  for (let i = 0; i < actionable.length; i++) {
    const line = lines[i]!;
    if (budget <= 0) {
      out.push(line);
      continue;
    }
    const refs = structuredImageRefsOf(actionable[i]!);
    if (refs.length === 0) {
      out.push(line);
      continue;
    }
    const excerpts: string[] = [];
    for (const ref of refs) {
      if (budget <= 0) break;
      budget--;
      try {
        const ocr = await lookupOcr(chatKey, ref, ROUTER_OCR_WAIT_MS);
        if (ocr?.routerExcerpt) excerpts.push(ocr.routerExcerpt);
      } catch {
        /* fail-open */
      }
    }
    out.push(excerpts.length > 0 ? { ...line, ocrExcerpts: excerpts } : line);
  }
  return out;
}

const SPEAKER_PER_SENDER_UNREAD_MAX = 2;

function selectSpeakerReferenceMessages(
  chatKey: string,
  actionable: readonly ChannelMessage[],
  reference: readonly ChannelMessage[],
  buffered: readonly ChannelMessage[],
  mustAnswer: boolean,
  speakerSeenSeq: number | undefined,
  senderHistoryOf?: (chatKey: string, userId: string | number) => readonly ChannelMessage[],
): readonly ChannelMessage[] {
  if (mustAnswer) {
    if (reference.length === 0 || SPEAKER_ANSWER_REFERENCE_MAX <= 0) return [];
    // 引用并 @：从最新一条带引用的 @ 消息（若无 mentionsBot 标记则回退最新带引用消息）取被引用消息 id，
    // 命中近窗 reference 时严格从被引用消息往上数 5 条；未命中或直接 @ 则从 @ 消息往上数 5 条。
    const quotedTarget =
      [...actionable].reverse().find((m) => m.mentionsBot && m.quoted?.id)
      ?? [...actionable].reverse().find((m) => m.quoted?.id);
    if (quotedTarget?.quoted?.id) {
      const quotedId = String(quotedTarget.quoted.id);
      const idx = reference.findIndex((m) => m.messageId !== undefined && m.messageId !== null && String(m.messageId) === quotedId);
      if (idx >= 0) {
        return reference.slice(Math.max(0, idx - SPEAKER_ANSWER_REFERENCE_MAX), idx);
      }
    }
    return reference.slice(-SPEAKER_ANSWER_REFERENCE_MAX);
  }
  // 自由拍：对本拍全部唯一发言人（不限人数，一拍最多 5 条）各自回补本人最近 ≤2 条未读消息（保住先发图后打字的 inbound/...）。
  const speakerIds = [...new Set(actionable.map((m) => String(m.userId)))];
  if (speakerIds.length === 0) return [];
  const picked: ChannelMessage[] = [];
  for (const uid of speakerIds) {
    const senderHistory = senderHistoryOf?.(chatKey, uid) ?? [];
    const pool = [...buffered, ...reference, ...senderHistory].filter((m) =>
      String(m.userId) === uid
      && !overlapsDomain(m, actionable)
      && (speakerSeenSeq === undefined || m.arrivalSeq === undefined || m.arrivalSeq > speakerSeenSeq));
    const ordered = dedupeAndCap(pool, [], Number.MAX_SAFE_INTEGER);
    picked.push(...ordered.slice(-SPEAKER_PER_SENDER_UNREAD_MAX));
  }
  return dedupeAndCap(picked, [], Number.MAX_SAFE_INTEGER);
}

export function createGroupDirectCoordinator(deps: GroupDirectCoordinatorDeps): GroupDirectCoordinator {
  const pendingIgnored = new Map<string, ChannelMessage[]>();
  const defaultDrawLocks = new Set<string>();
  const clock = deps.now ?? Date.now;
  const rng = deps.rng ?? Math.random;
  const log = deps.log ?? ((msg: string) => console.log(`[鱼缸] ${msg}`));
  const locksOf = (): Set<string> => (typeof deps.inFlightLocks === "function" ? deps.inFlightLocks() : deps.inFlightLocks);
  const drawLocksOf = (): Set<string> => {
    if (!deps.drawInFlightLocks) return defaultDrawLocks;
    return typeof deps.drawInFlightLocks === "function" ? deps.drawInFlightLocks() : deps.drawInFlightLocks;
  };

  const runSpeakerWithDrain = async (
    chatKey: string,
    actionable: readonly ChannelMessage[],
    reference: readonly ChannelMessage[],
    mustAnswer: boolean,
    reason: string,
    speakerSeenSeq: number | undefined,
    replyHint?: string,
    replyDirective?: string,
    replyApplied?: readonly StyleAppliedTag[],
    replyPace?: RouterPace,
    replyDedup?: boolean,
  ): Promise<GroupBeatOutcome> => {
    const buffered = pendingIgnored.get(chatKey) ?? [];
    pendingIgnored.delete(chatKey);
    const speakerReference = selectSpeakerReferenceMessages(
      chatKey,
      actionable,
      reference,
      buffered,
      mustAnswer,
      speakerSeenSeq,
      deps.senderHistoryOf,
    );

    if (replyHint) log(`${chatKey} Router hint: ${replyHint}`);
    if (replyDirective) log(`${chatKey} Router directive: ${replyDirective}`);
    if (replyPace || replyDedup) log(`${chatKey} Router style enum: pace=${replyPace ?? "none"} dedup=${replyDedup ? 1 : 0}`);
    const res = await deps.runSpeaker(chatKey, actionable, {
      mustAnswer,
      reason,
      referenceMessages: speakerReference,
      ...(replyHint ? { replyHint } : {}),
      ...(replyDirective ? { replyDirective } : {}),
      ...(replyDirective && replyApplied?.length ? { replyApplied } : {}),
      ...(replyPace ? { replyPace } : {}),
      ...(replyDedup ? { replyDedup: true } : {}),
    });
    if (res.spoke && res.spokenTexts.length > 0) {
      deps.socialTracker.recordBotSpeak(chatKey, res.spokenTexts, clock());
    } else {
      deps.socialTracker.recordSilentBeat(chatKey);
    }
    return { route: "speaker", reason, spoke: res.spoke, spokenTexts: res.spokenTexts };
  };

  return {
    async handleGroupBeat(input) {
      const { chatKey, messages, recentContext, mustAnswer, speakerSeenSeq } = input;
      if (messages.length === 0) return { route: "ignore", reason: "empty" };
      const now = clock();
      const { actionable, reference } = sliceGroupBeatDomains(messages, recentContext);
      const rawBeatLines = actionable.map((m) => toRouterMessageLine(m, now));
      const beatLines = await attachOcrExcerpts(chatKey, actionable, rawBeatLines, deps.lookupOcr);
      const recentLines = reference.map((m) => toRouterMessageLine(m, now));
      const inflight = deps.inflightSummary?.(chatKey);
      const lastBot = deps.socialTracker.lastBotUtterance?.(chatKey);
      const lastSelfLine = lastBot && now - lastBot.at <= LAST_SELF_WINDOW_MS ? lastBot : undefined;
      const imageRefs = [...new Set(actionable.flatMap(structuredImageRefsOf))].filter((r) => r.startsWith("inbound/")).slice(0, 8);

      const decision = await deps.runRouter({
        chatKey,
        beatMessages: beatLines,
        recentContext: recentLines,
        snapshot: deps.socialTracker.snapshot(chatKey),
        mustAnswer,
        ...(lastSelfLine ? { lastSelfLine } : {}),
        ...(inflight ? { inflightSummary: inflight } : {}),
        ...(imageRefs.length > 0 ? { imageRefs } : {}),
        messages: deps.messages(),
      });
      if (decision.usage) deps.onRouterUsage?.(chatKey, decision.usage);

      if (decision.route === "ignore" && !mustAnswer) {
        log(`${chatKey} Router ignore: ${decision.reason}`);
        const cap = Math.max(1, Math.min(deps.freeBatchMax(chatKey), ROUTER_RECENT_CONTEXT_MAX));
        const nextBuf = dedupeAndCap(pendingIgnored.get(chatKey) ?? [], actionable, cap);
        pendingIgnored.set(chatKey, nextBuf);
        deps.socialTracker.recordSilentBeat(chatKey);
        return { route: "ignore", reason: decision.reason };
      }

      if (decision.route === "worker" && !mustAnswer) {
        return runSpeakerWithDrain(chatKey, actionable, reference, mustAnswer, "worker_requires_mention", speakerSeenSeq);
      }

      if (decision.route === "draw" && !mustAnswer) {
        return runSpeakerWithDrain(chatKey, actionable, reference, mustAnswer, "draw_requires_mention", speakerSeenSeq);
      }

      if (decision.route === "draw") {
        if (!deps.dispatchDraw || deps.drawEnabled?.() === false) {
          return runSpeakerWithDrain(chatKey, actionable, reference, mustAnswer, "draw_disabled_fallback", speakerSeenSeq);
        }
        const drawLocks = drawLocksOf();
        const lockToken = acquireWorkerLock(chatKey, drawLocks);
        if (!lockToken) {
          log(`${chatKey} Router->Draw 撞单飞锁，收口为忙回执（绝不回落 Speaker）`);
          pendingIgnored.delete(chatKey);
          await deps.onDrawResult?.(chatKey, { status: "busy", delivered: [], error: "draw_busy" }, actionable);
          return { route: "draw", reason: "draw_lock_busy", task: decision.task };
        }
        pendingIgnored.delete(chatKey);
        const bypass = mergeBypassPayloads(actionable.map((m) => ((m as { payload?: BypassPayload }).payload)));
        const dispatchDraw = deps.dispatchDraw;
        const drawDone = (async () => {
          try {
            const res = await dispatchDraw({
              chatKey,
              task: decision.task,
              messages: actionable,
              lockAcquired: true,
              ...(bypass ? { bypass } : {}),
            });
            await deps.onDrawResult?.(chatKey, res, actionable);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`${chatKey} Router->Draw 执行异常: ${msg}`);
            await deps.onDrawResult?.(
              chatKey,
              { status: "failed", delivered: [], error: msg },
              actionable,
            );
          } finally {
            releaseWorkerLock(chatKey, drawLocks, lockToken);
          }
        })();
        return { route: "draw", reason: decision.reason, task: decision.task, drawDone };
      }

      if (decision.route === "worker") {
        const locks = locksOf();
        const lockToken = acquireWorkerLock(chatKey, locks);
        if (!lockToken) {
          log(`${chatKey} Router->Worker 撞单飞锁，fail-open 回落 Speaker`);
          return runSpeakerWithDrain(chatKey, actionable, reference, mustAnswer, "worker_lock_busy_fallback", speakerSeenSeq);
        }
        pendingIgnored.delete(chatKey);
        const bypass = mergeBypassPayloads(actionable.map((m) => ((m as { payload?: BypassPayload }).payload)));
        const workerDone = (async () => {
          try {
            const res = await deps.dispatchWorker({
              chatKey,
              task: decision.task,
              messages: actionable,
              lockAcquired: true,
              ...(bypass ? { bypass } : {}),
            });
            await deps.onWorkerResult?.(chatKey, res, actionable);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`${chatKey} Router->Worker 执行异常: ${msg}`);
            await deps.onWorkerResult?.(
              chatKey,
              { status: "failed", summary: "", verifiedUrls: [], mediaPaths: [], error: msg },
              actionable,
            );
          } finally {
            releaseWorkerLock(chatKey, locks, lockToken);
          }
        })();
        return { route: "worker", reason: decision.reason, task: decision.task, workerDone };
      }

      const directiveAllowed = deps.styleDirectiveAllowed?.(chatKey) !== false;
      // 后置概率门：有特殊缘由（必答 / 机械指向我方 / Router 标 direct|followup）100% 放行，绝不硬截断连续聊天；
      // 无特殊缘由的普通插嘴按 engage.casualSpeakChance 抽样，未抽中按 ignore 同样方式落 pendingIgnored 并记静默拍。
      const trigger = decision.route === "speaker" ? decision.trigger : undefined;
      const hasMechanicalTarget = mustAnswer || beatLines.some((line) => line.mentionsBot || line.repliesToBot);
      const hasSpecialTrigger = trigger === "direct" || trigger === "followup";
      const isCasual = !hasMechanicalTarget && !hasSpecialTrigger;
      const rawChance = deps.casualSpeakChance?.(chatKey);
      const chance = rawChance === undefined || !Number.isFinite(rawChance) ? 1 : Math.min(1, Math.max(0, rawChance));
      if (isCasual && chance < 1) {
        const roll = rng();
        if (roll >= chance) {
          log(`${chatKey} Router casual-gate drop (p=${chance.toFixed(2)}, trigger=${trigger ?? "none"}, reason=${decision.reason})`);
          const cap = Math.max(1, Math.min(deps.freeBatchMax(chatKey), ROUTER_RECENT_CONTEXT_MAX));
          pendingIgnored.set(chatKey, dedupeAndCap(pendingIgnored.get(chatKey) ?? [], actionable, cap));
          deps.socialTracker.recordSilentBeat(chatKey);
          return { route: "ignore", reason: `casual_gate_drop:${decision.reason}` };
        }
        log(`${chatKey} Router casual-gate pass (p=${chance.toFixed(2)}, trigger=${trigger ?? "none"}, reason=${decision.reason})`);
      }
      if (!mustAnswer && hasSpecialTrigger) {
        log(`${chatKey} Router speaker pass (trigger=${trigger}, reason=${decision.reason})`);
      }
      if (!mustAnswer && !hasSpecialTrigger && hasMechanicalTarget && chance < 1) {
        log(`${chatKey} Router speaker pass (trigger=mechanical_reply, reason=${decision.reason})`);
      }
      // hint 常驻常开：带图拍同样放行（只给纯文本拓扑与超视距前情，不猜画面）
      const replyHint = decision.route === "speaker" && decision.hint ? decision.hint : undefined;
      const replyDirective = directiveAllowed && decision.route === "speaker" && decision.directive ? decision.directive : undefined;
      // 极简枚举通道：Router 只吐 pace / dedup，宿主渲染自然口语（legacy directive 仅作向后兼容）。
      const replyPace = directiveAllowed && decision.route === "speaker" ? decision.pace : undefined;
      const replyDedup = directiveAllowed && decision.route === "speaker" && decision.dedup === true ? true : undefined;
      const replyApplied = decision.route === "speaker" && (replyDirective || replyPace || replyDedup) ? decision.applied : undefined;
      return runSpeakerWithDrain(chatKey, actionable, reference, mustAnswer, decision.reason, speakerSeenSeq, replyHint, replyDirective, replyApplied, replyPace, replyDedup);
    },

    async handleFreeBrowse(input) {
      const workerProb = input.workerProbability ?? 0.6;
      const voiceProb = input.voiceProbability ?? 0.2;
      const roll = rng();
      const locks = locksOf();
      // 先抢锁再进 async 体：模板渲染等任何抛错都落在 try/finally 内，锁必定按归属 token 释放
      const lockToken = roll < workerProb ? acquireWorkerLock(input.chatKey, locks) : undefined;
      if (lockToken) {
        const workerDone = (async () => {
          try {
            const task = renderPromptMessage(deps.messages(), "router_browse_worker_task", { topic: input.topic });
            const res = await deps.dispatchWorker({
              chatKey: input.chatKey,
              task,
              messages: [],
              lockAcquired: true,
            });
            await deps.onWorkerResult?.(input.chatKey, res, []);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`${input.chatKey} 自由拍 Worker 异常: ${msg}`);
          } finally {
            releaseWorkerLock(input.chatKey, locks, lockToken);
          }
        })();
        return { route: "worker", workerDone };
      }
      const mode: "text" | "voice" = roll >= workerProb && roll < workerProb + voiceProb ? "voice" : "text";
      await deps.runFreeBrowseSpeaker?.(input.chatKey, { windowId: input.windowId, topic: input.topic, mode });
      return { route: "speaker", mode };
    },

    scrubRecalledMessage(chatKey, messageId) {
      const buf = pendingIgnored.get(chatKey);
      if (!buf || buf.length === 0) return;
      const target = String(messageId);
      const kept = buf.filter((m) => !(m.messageId !== undefined && String(m.messageId) === target));
      if (kept.length === 0) pendingIgnored.delete(chatKey);
      else if (kept.length !== buf.length) pendingIgnored.set(chatKey, kept);
    },

    pendingIgnoredCount(chatKey) {
      return pendingIgnored.get(chatKey)?.length ?? 0;
    },

    reset(chatKey) {
      pendingIgnored.delete(chatKey);
      deps.socialTracker.reset(chatKey);
    },
  };
}
