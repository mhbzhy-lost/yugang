/**
 * 群聊 Brain → Speaker 交棒桥（Task 6）：
 * - per-chat 客观场感（`createSocialStateTracker`，入站 observe / 沉默拍 markBeat / 我方发言回灌）；
 * - 按轮 subId 暂存主鱼 `submit_situation_brief` 写入的 SituationBrief（每拍开始清空）；
 * - 交棒判定与 Speaker 调用编排：ignore 且非必答 → 沉默拍（零沉默令牌入史）；handoff 或必答 → Speaker（未交棒用回退简报兜底，绝不裸发主鱼正文）。
 * - 时钟：出站账本 / usage 走真实墙钟，场感 tracker 与 peers / self 回灌统一走 `socialNow`（离线回放拨钟时三者一致）。
 */
import {
  buildFallbackBrief,
  createSocialStateTracker,
  renderSelfUtteranceFeedback,
  type ContextMessage,
  type SituationBrief,
  type SocialSnapshot,
  type SocialStateTracker,
} from "@yugang/context";
import type { RecentChatMessage } from "../channel/debounce.ts";
import { isGroupChatKey } from "../channel/address.ts";
import { isUncensoredModel } from "../fish-config.ts";
import { ledgerOf } from "../egress/ledger.ts";
import { SPEAKER_REPLY_ENTRY_KIND } from "../compact.ts";
import { runGroupSpeaker, type RunGroupSpeakerInput, type RunGroupSpeakerResult, type SpeakerTraceRecord } from "./group-speaker.ts";
import type { SpeakerMultimodalDeps } from "./speaker-multimodal.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../channel/chat-sandbox.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import type { Models } from "@earendil-works/pi-ai";
import type { SubagentModelRef, SubagentUsageEntry } from "../subagents/types.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { PromptSet } from "../prompt/index.ts";
import { personaStyleProfileOf } from "../prompt/index.ts";
import type { SpeakerCompleter } from "./group-speaker.ts";
import { replayNow } from "./replay-hooks.ts";
import { brainContextMessages, speakerPacingHints } from "./context-templates.ts";
import { createSpeakerLengthPacer } from "./speaker-length-pacing.ts";
import { formatWatchedSection } from "../qq/watch-state.ts";
import { MEMORY_SNAPSHOT_SCHEMA, MemorySnapshotDoc, WatchDoc, type MemorySnapshotState, type WatchState } from "../store.ts";
import { ctx, fishConfig, getFish, modelCircuit, models, speakerCandidatesForChat, usage } from "./state.ts";

const BRIEF_IGNORE = "ignore" as const;

export const SPEAKER_TRACE_ENTRY_KIND = "fish.speaker_trace";

export interface GroupHandoffInput {
  readonly chatKey: string;
  readonly convId: string;
  /** 本群当前激活人格名（透传给 Speaker 加载完整人格书与开口分寸）。 */
  readonly personaName?: string;
  /** 当拍注入窗口原文（已渲染、未包宿主指令）。 */
  readonly beat: string;
  readonly brief: SituationBrief | undefined;
  readonly mustAnswer: boolean;
  readonly recentMessages: readonly ContextMessage[];
  readonly quoteIds: readonly string[];
  readonly anchorMsgId?: string;
  readonly seenLinks: ReadonlySet<string>;
  readonly enqueue: RunGroupSpeakerInput["enqueue"];
  readonly onSayCall?: (text: string) => void;
  /** 真实墙钟（outbox TTL / 出站账本 / usage 记账必须走真实墙钟，否则离线回放历史时间戳会被 drain 当过期消息丢弃）。 */
  readonly now?: () => number;
  /** 逻辑事件时钟（离线回放时为历史拍时间戳，仅用于场感 tracker 与 firstSpeakAt；缺省同 now）。 */
  readonly eventNow?: () => number;
  /** 直连 Speaker 的 `<watched>` 稳定块；未传且 `memorySection` 也未传时自动读 `WatchDoc`。 */
  readonly watchedSection?: string;
  /** 直连 Speaker 的 `<memory>` 稳定块；未传且 `watchedSection` 也未传时自动读 `MemorySnapshotDoc`。 */
  readonly memorySection?: string;
  /** 当拍动态召回（`[记忆参考]` / `[热梗参考]`），直挂 Speaker 当轮 userPrompt。 */
  readonly recallHints?: readonly string[];
}

export interface GroupHandoffOutcome {
  /** brain_ignore（主鱼判不理且非必答，未唤 Speaker）/ spoke / silent / error。 */
  readonly status: "brain_ignore" | "spoke" | "silent" | "error";
  readonly spokenTexts: readonly string[];
  readonly firstSpeakAt?: number;
  readonly trace?: SpeakerTraceRecord;
}

export function toContextMessage(line: RecentChatMessage, at: number, flags: { isSelf?: boolean; isMaster?: boolean; isWatched?: boolean }): ContextMessage {
  return {
    msgId: String(line.messageId ?? line.arrivalSeq ?? ""),
    speakerId: String(line.userId),
    speakerName: line.nickname,
    text: line.text,
    at,
    ...flags,
  };
}

export interface GroupBrainBridge {
  recordPeerMessage(chatKey: string, message: ContextMessage): void;
  recordSilentBeat(chatKey: string): SocialSnapshot;
  recordBotSpeak(chatKey: string, texts: readonly string[], at: number): void;
  snapshot(chatKey: string): SocialSnapshot;
  reset(chatKey: string): void;
  /** 每拍开始清空该 subId 的简报槽。 */
  clearBrief(subId: string): void;
  onSituationBrief(subId: string, brief: SituationBrief): void;
  /** 读取并清空该 subId 的简报槽（交棒时调用）。 */
  takeBrief(subId: string): SituationBrief | undefined;
  handoff(input: GroupHandoffInput): Promise<GroupHandoffOutcome>;
}

/**
 * Speaker 真实发言后往主鱼会话写入 assistant 角色的被动条目（`fish.speaker_reply`）：
 * 上下文以 assistant 收尾 → 无待答 continue；compact / 记忆抽取对该 kind 显式跳过（Speaker 已单独记账）。
 */
export async function writeSpeakerReplyFeedback(
  conv: { submit(submission: unknown, ctx: unknown): Promise<unknown> },
  ctx: unknown,
  texts: readonly string[],
  prefix: string,
): Promise<void> {
  const feedback = renderSelfUtteranceFeedback({ texts }, prefix);
  if (feedback === undefined) return;
  try {
    await conv.submit({
      type: "write",
      entry: { kind: SPEAKER_REPLY_ENTRY_KIND, model: [{ role: "assistant", content: [{ type: "text", text: feedback }] }] },
    }, ctx);
  } catch (err) {
    console.warn("[鱼缸] Speaker 自反馈写入失败", err instanceof Error ? err.message : err);
  }
}

/** 写入零工具 Speaker 结构化轨迹（`model: []` 绝不进 Brain LLM 上下文）。 */
export async function writeSpeakerTrace(
  conv: { submit(submission: unknown, ctx: unknown): Promise<unknown> },
  ctx: unknown,
  trace: SpeakerTraceRecord,
): Promise<void> {
  try {
    await conv.submit({
      type: "write",
      entry: { kind: SPEAKER_TRACE_ENTRY_KIND, model: [], data: trace },
    }, ctx);
  } catch (err) {
    console.warn("[鱼缸] Speaker 轨迹写入失败", err instanceof Error ? err.message : err);
  }
}

/** 桥的可注入依赖：缺省全部沿用 `state.ts` 生产单例；单测注入 fake 以直接驱动 `handoff`。 */
export interface GroupBrainBridgeDeps {
  readonly prompts?: PromptSet;
  readonly completeText?: SpeakerCompleter;
  readonly candidatesForChat?: (chatKey: string) => readonly SubagentModelRef[];
  readonly recordUsage?: (chatKey: string, entry: SubagentUsageEntry, at: number) => void;
  readonly isUncensoredModelOf?: (chatKey: string, activeModel?: { provider: string; modelId: string }) => boolean;
  /** 真实墙钟（出站账本 / usage）。 */
  readonly now?: () => number;
  /** 社交场感 tracker 时钟（peers / self / markBeat 共用；离线回放拨钟时注入 `replayNow`）。 */
  readonly socialNow?: () => number;
  /** 可选覆盖 Speaker 上下文（`<watched>` / `<memory>`）读取器；缺省读 `getFish()` 快照。 */
  readonly readSpeakerContext?: (convId: string) => Promise<{ watchedSection?: string; memorySection?: string }>;
  /** 可选注入多模态依赖工厂；缺省从 `getFish().toolDeps` 自动组装（未 boot 时 fail-open 返回 undefined）。 */
  readonly multimodalOf?: (convId: string, chatKey: string) => SpeakerMultimodalDeps | undefined;
}

function defaultMultimodalOf(
  convId: string,
  chatKey: string,
  watchedSection: string | undefined,
  recallHints: readonly string[] | undefined,
): SpeakerMultimodalDeps | undefined {
  try {
    const toolDeps = getFish().toolDeps;
    if (!toolDeps) return undefined;
    const caps = toolDeps.capabilitiesOf?.(convId);
    const tts = toolDeps.ttsOf?.(convId);
    const mediaRoot = toolDeps.limits?.mediaRoot;
    const sandboxRoot = toolDeps.sandboxRoot && mediaRoot
      ? chatSandboxRoot(effectiveSandboxRoot(toolDeps.sandboxRoot, mediaRoot), chatKey)
      : undefined;
    const mm: SpeakerMultimodalDeps = {
      ...(tts !== undefined ? { tts } : {}),
      ...(toolDeps.ttsSynthesize !== undefined ? { ttsSynthesize: toolDeps.ttsSynthesize } : {}),
      voiceEnabled: caps?.voice !== false && Boolean(tts?.url),
      ...(mediaRoot !== undefined ? { mediaRoot } : {}),
      ...(sandboxRoot !== undefined ? { sandboxRoot } : {}),
      ...(toolDeps.react !== undefined ? { react: toolDeps.react } : {}),
      reactEnabled: caps?.react !== false && Boolean(toolDeps.react),
      ...(toolDeps.resolveSuggestedMeme !== undefined ? { resolveSuggestedMeme: toolDeps.resolveSuggestedMeme } : {}),
      hasSuggestedMemes: Boolean(recallHints?.some((h) => /\[m\d+\]/i.test(h))),
      ...(toolDeps.memeCooldownMs !== undefined ? { memeCooldownMs: toolDeps.memeCooldownMs } : {}),
      ...(watchedSection !== undefined ? { watchedSection } : {}),
    };
    return mm;
  } catch {
    return undefined;
  }
}

async function defaultReadSpeakerContext(convId: string): Promise<{ watchedSection?: string; memorySection?: string }> {
  try {
    const fish = getFish();
    const convKey = convId as never;
    const [watchSnap, memSnap] = await Promise.all([
      fish.harness.snapshot(WatchDoc, convKey, ctx) as Promise<WatchState | undefined>,
      fish.harness.snapshot(MemorySnapshotDoc, convKey, ctx) as Promise<MemorySnapshotState | undefined>,
    ]);
    const watchedSection = formatWatchedSection(watchSnap?.people, fish.prompts.messages);
    const memorySection = memSnap && memSnap.schema === MEMORY_SNAPSHOT_SCHEMA && memSnap.text ? memSnap.text : undefined;
    return {
      ...(watchedSection !== undefined ? { watchedSection } : {}),
      ...(memorySection !== undefined ? { memorySection } : {}),
    };
  } catch {
    return {};
  }
}

export function createGroupBrainBridge(deps: GroupBrainBridgeDeps = {}): GroupBrainBridge {
  const trackers = new Map<string, SocialStateTracker>();
  const briefs = new Map<string, SituationBrief>();
  const pacer = createSpeakerLengthPacer();
  let selfSeq = 0;
  const socialNow = deps.socialNow ?? deps.now ?? replayNow;
  const trackerOf = (chatKey: string): SocialStateTracker => {
    let tracker = trackers.get(chatKey);
    if (!tracker) {
      tracker = createSocialStateTracker({ now: socialNow });
      trackers.set(chatKey, tracker);
    }
    return tracker;
  };
  const recordSilentBeat = (chatKey: string): SocialSnapshot => trackerOf(chatKey).markBeat();
  const recordBotSpeak = (chatKey: string, texts: readonly string[], at: number): void => {
    const tracker = trackerOf(chatKey);
    for (const text of texts) {
      selfSeq += 1;
      tracker.observe({ msgId: `self-${selfSeq}`, speakerId: "self", speakerName: "", text, at, isSelf: true });
    }
  };
  return {
    recordPeerMessage: (chatKey, message) => trackerOf(chatKey).observe(message),
    recordSilentBeat,
    recordBotSpeak,
    snapshot: (chatKey) => trackerOf(chatKey).snapshot(),
    reset: (chatKey) => {
      trackers.delete(chatKey);
      pacer.reset(chatKey);
    },
    clearBrief: (subId) => { briefs.delete(subId); },
    onSituationBrief: (subId, brief) => { briefs.set(subId, brief); },
    takeBrief: (subId) => {
      const brief = briefs.get(subId);
      briefs.delete(subId);
      return brief;
    },
    handoff: async (input) => {
      const { chatKey } = input;
      if (!isGroupChatKey(chatKey)) return { status: "error", spokenTexts: [] };
      if (input.brief?.action === BRIEF_IGNORE && !input.mustAnswer) {
        recordSilentBeat(chatKey);
        return { status: "brain_ignore", spokenTexts: [] };
      }
      const prompts = deps.prompts ?? getFish().prompts;
      const templates = brainContextMessages(prompts.messages);
      const candidates = deps.candidatesForChat?.(chatKey) ?? speakerCandidatesForChat(chatKey);
      const brief = input.brief ?? buildFallbackBrief(input.recentMessages, templates.brainFallbackScene);
      const wallClock = input.now ?? deps.now ?? Date.now;
      const eventClock = input.eventNow ?? wallClock;
      const wallNow = wallClock();
      const ledger = ledgerOf(input.convId);
      const snapshot = trackerOf(chatKey).snapshot();
      const profile = personaStyleProfileOf(prompts, input.personaName);
      const nudgeKind = pacer.pick(chatKey, {
        profile,
        mustReply: input.mustAnswer,
        hasSceneFacts: brief.scene.trim().length > 0,
      });
      let watchedSection = input.watchedSection;
      let memorySection = input.memorySection;
      if (watchedSection === undefined && memorySection === undefined) {
        const readCtx = deps.readSpeakerContext ?? defaultReadSpeakerContext;
        try {
          const loaded = await readCtx(input.convId);
          watchedSection = loaded.watchedSection;
          memorySection = loaded.memorySection;
        } catch {
          // fail-open：读取失败或测试未 boot getFish() 时不阻塞发言
        }
      }
      const pacingHint = nudgeKind !== undefined ? speakerPacingHints(prompts.messages)[nudgeKind] : undefined;
      const baseMultimodal = deps.multimodalOf
        ? deps.multimodalOf(input.convId, chatKey)
        : defaultMultimodalOf(input.convId, chatKey, watchedSection, input.recallHints);
      const multimodal: SpeakerMultimodalDeps | undefined = baseMultimodal
        ? { ...baseMultimodal, ...(baseMultimodal.watchedSection === undefined && watchedSection !== undefined ? { watchedSection } : {}) }
        : undefined;
      const result: RunGroupSpeakerResult = await runGroupSpeaker({
        prompts,
        chatKey,
        conversationId: input.convId,
        ...(input.personaName !== undefined ? { personaName: input.personaName } : {}),
        ...(pacingHint !== undefined ? { pacingHint } : {}),
        ...(watchedSection !== undefined ? { watchedSection } : {}),
        ...(memorySection !== undefined ? { memorySection } : {}),
        ...(input.recallHints && input.recallHints.length > 0 ? { recallHints: input.recallHints } : {}),
        ...(multimodal !== undefined ? { multimodal } : {}),
        packet: {
          beat: input.beat,
          brief,
          snapshot,
          recentMessages: input.recentMessages,
          selfFeedback: snapshot.recentSelfUtterances.map((u) => u.text),
        },
        candidates,
        circuit: modelCircuit,
        isUncensoredModelOf: deps.isUncensoredModelOf ?? ((key, active) => key === chatKey && isUncensoredModel(fishConfig().config.uncensoredModels, active?.provider, active?.modelId)),
        quoteIds: input.quoteIds,
        ...(input.anchorMsgId !== undefined ? { anchorMsgId: input.anchorMsgId } : {}),
        mustReply: input.mustAnswer,
        seenLinks: input.seenLinks,
        recent: ledger.recent,
        secrets: ledger.secrets,
        enqueue: input.enqueue,
        onSayCall: input.onSayCall,
        ...(deps.completeText ? { completeText: deps.completeText } : { models }),
        now: wallClock,
      });
      for (const entry of result.usage) {
        if (deps.recordUsage) deps.recordUsage(chatKey, entry, wallNow);
        else usage.record(chatKey, { input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite, total: entry.input + entry.output, cost: 0 }, wallNow, "speaker");
      }
      if (result.error !== undefined) console.warn(`[鱼缸] ${chatKey} Speaker 异常：${result.error}`);
      if (result.silent) {
        recordSilentBeat(chatKey);
        return { status: result.error !== undefined ? "error" : "silent", spokenTexts: [], trace: result.trace };
      }
      const eventAt = eventClock();
      if (result.spokenTexts.length > 0) {
        recordBotSpeak(chatKey, result.spokenTexts, eventAt);
        pacer.record(chatKey, result.spokenTexts, nudgeKind !== undefined);
      }
      return { status: "spoke", spokenTexts: result.spokenTexts, firstSpeakAt: eventAt, trace: result.trace };
    },
  };
}

/** 群聊进程级唯一桥实例（会话键隔离全部在 Map 内）。 */
export const groupBrainBridge = createGroupBrainBridge();
