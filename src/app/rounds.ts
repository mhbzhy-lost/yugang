/**
 * 核心轮次引擎：submitRound / compactWithGuard / flushBurst / submitBrowseOpportunity / submitShardRound。
 *
 * 封装轮级登记（triggerOf/bypassOf/gifRefsOf/sayCalled/roundConv/workingSent/drawStageSent）与已读标记
 * （lastSeenByModel），通过 enrichRound 消费已注册 RuntimeModule 的轮前增强提示。
 */
import {
  ConversationBusy,
  UsageDoc,
  type Conversation,
  type EntryId,
  type SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { baseChatKey, formatSubjectId, isGroupChatKey, isMasterUser, isMasterUserOn, isPrivateChatKey, parseChatAddress, platformOfChatKey } from "../channel/address.ts";
import { isReplayModeAllowed, redactReplayText, replayNow } from "./replay-hooks.ts";
import type { ReplayRoundOutcome } from "./replay-control.ts";
import { chatSandboxDirOf, chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { orderByArrival, type ChannelMessage } from "../channel/types.ts";
import { gifTagOf, imageTagOf, plainImageTagOf, type ForwardAttachment } from "../channel/model-input.ts";
import { computeImageFingerprintCached } from "../media/image-fingerprint.ts";
import type { EngageShardItem } from "../channel/engage-next.ts";
import { mergeBurstPayload, mergeBypassPayloads, selectBackgroundMessages, withContext, type PendingBurst, type RecentChatMessage } from "../channel/debounce.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import { MEMORY_ENGAGE_KIND, type CompactResult } from "../compact.ts";
import type { RoundKind, RoundTrigger } from "../tools/types.ts";
import { absorbSecrets } from "../egress/absorb.ts";
import { clearSeenLinks, recordSeenLinks } from "../egress/seen-links.ts";
import { createGroupDirectCoordinator } from "./group-direct-round.ts";
import { runGroupRouter, ROUTER_ACTIONABLE_MAX, ROUTER_RECENT_CONTEXT_MAX } from "./group-router.ts";
import { renderReferenceBlock, type ReferenceMessageItem } from "./group-reference.ts";
import { groupSocialTracker } from "./group-social-tracker.ts";
import { executeWorkerTurn } from "../worker/host.ts";
import { deliverWorkerProducedMedia } from "../worker/media-delivery.ts";
import type { WorkerHostDeps } from "../worker/types.ts";
import { requesterLabelOf, type AsyncJobCoordinator, type AsyncJobHandle } from "./async-jobs.ts";
import { subagentRefsOfChain } from "../subagents/model-refs.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import { hasRecentSentImages, ledgerOf, matchRecentSentImage } from "../egress/ledger.ts";
import { wrapSystemReminder } from "@yugang/context";
import { personaCatchphrasesOf, renderPromptMessage, renderTemplate } from "../prompt/index.ts";
import { sumUsage } from "../records/usage.ts";
import {
  MEMORY_INBOUND_KIND,
  buildRecallQueryText,
  buildSemanticRecallQuery,
  buildShardRecallScope,
  type MemoryInbound,
} from "../memory/index.ts";
import { engageSettingsOf } from "../fish-config.ts";
import { clearViewedVideos } from "../external/video-browse.ts";
import { shouldNudgeZeroEgress } from "../zero-egress-nudge.ts";
import {
  canContinueOnEntry,
  retrySubmissionMode,
  shouldFallbackContinueToInput,
  stripAllActiveImagesWithStatus,
} from "../round-image-strip.ts";
import { shouldRetryRoundAttempt } from "../round-guard.ts";
import {
  IMAGE_REF_PATTERN,
  planInlineImages,
  planRoundImages,
  resolveInlineImageRef,
  rewriteRoundForwardImages,
  SHARD_GIF_MAX_FRAMES,
  SHARD_INLINE_IMAGE_MAX,
} from "../qq/round-images.ts";
import {
  assembleRoundContent,
  detectRoundVideoContext,
  finalizeRoundText,
  renderBrowseOpportunity,
  renderOpenMessageList,
  renderOpenQuotedText,
  quotedTextOfRound,
  rewriteInlineHintToLookFallback,
  stripInlineImageHintOnly,
  submitContentOf,
} from "../qq/round-input.ts";
import { personaOf } from "../qq/voice-route.ts";
import { modelSupportsImage, resolveRouterModelChain, resolveThinking } from "../model/config.ts";
import { classifyFallbackError, modelKey, type FallbackErrorClassification, type RecordFailureOptions } from "../model/fallback.ts";
import type { RoundEnrichInput } from "./module.ts";
import type { BootRoundView } from "./boot.ts";
import {
  compactQueue,
  config,
  conversationBusy,
  ctx,
  drainLoop,
  effectiveMainForChat,
  engageNextOf,
  fishConfig,
  getFish,
  hasAmbientInFlight,
  inFlight,
  inlineVisionOn,
  mainChainForChat,
  mappingKeys,
  masters,
  memoryTextOf,
  modelCircuit,
  models,
  modelsForChat,
  nameToQq,
  onebot,
  popActiveMainForChat,
  pushActiveMainForChat,
  rawMemoryText,
  recent,
  recentBySender,
  registry,
  senderHistoryKey,
  usage,
  voiceConfigFor,
  waitAmbientClear,
  watchedByChat,
} from "./state.ts";
import { appendVoiceHintLines, renderPrivateMasterVoiceHint, shouldHintMasterVoice } from "../egress/voice-hint.ts";
import { formatRouterStyleSignals } from "./free-speak-pacing.ts";
import { planRoundPacing, planRouterPacingForChat, settleRoundPacing, type RoundPacingPlan } from "./router-pacing.ts";

/* 自由拍（shard）/ injection 轮的排队上限：超时转 busy_reply，不静默丢。 */
const ANSWER_WAIT_MS = 60_000;

/** 1 拍防连推冷却：上一自由拍刚注入过节奏引导的会话（convKey），下一自由拍跳过抽签（任一档热配 >= 1 的必中轮不受冷却）。 */
const lastGuidedFreePacing = new Set<string>();

/** routerReplyHint=true 自由拍：Router 侧预判的节奏 / 口癖计划（chatKey → 计划）；Speaker 真正开口时消费结算，Router 判 ignore / worker 即丢弃。 */
const pendingRouterPacing = new Map<string, RoundPacingPlan>();

export interface SubmitRoundInput {
  chatKey: string;
  conv: Conversation;
  content: string;
  trigger: {
    messageId?: number | string;
    mentionsBot: boolean;
    userId?: number;
    kind?: RoundKind;
    browseWindow?: string;
    browseTopic?: string;
  };
  reply: boolean;
  /** 入站剥离的 pos: / neg: 直通段（burst / shard 多条已合并），仅画图工具消费。 */
  bypass?: BypassPayload;
  memory?: { inbound: MemoryInbound; speakers: { subject: string; name: string }[] };
  imageBlocks?: ReadonlyArray<{ type: "image"; data: string; mimeType: string }>;
  /** 本轮真正 inline 附上主模型上下文的图片 ref：主模型直读模式下 look 据此拒掉重复看图。 */
  inlineRefs?: readonly string[];
  entryKind?: string;
  quoteIds?: ReadonlySet<string>;
  videoRefs?: readonly string[];
  /** 宿主在 gifAutoCollect=true 且本轮真实标注了直发 GIF 候选项时传 true。 */
  hasGifAutoCollect?: boolean;
  /** 本轮有需经 look 才能看的非内联图（宿主事实，与 image_look_hint 同源；缺省不提示，绝不扫描正文）。 */
  hasLookImages?: boolean;
  /** 本轮批消息里含 [特别关注] 发言者（与 withContext 打标签同口径：主人不算特别关注）。 */
  hasWatchedSpeaker?: boolean;
  /** 本轮批消息里含 [主人] 发言者（私聊即主人本人）。 */
  hasMasterSpeaker?: boolean;
  /** 语音轻推掷骰（仅供测试注入；缺省 Math.random）。 */
  voiceHintRandom?: () => number;
  /** 极短词起手掷骰（仅供测试注入；缺省 Math.random；仅群聊日常聊天轮消费）。 */
  shortOpenerRandom?: () => number;
  /** 本轮含 B 站视频链接（b23.tv 短链 / BV 链接；宿主从结构化消息判定，缺省不提示）。 */
  hasBiliVideoLinks?: boolean;
  /** B 站链接旁有群友评论/吐槽（同语境；宿主从结构化消息判定，缺省不提示）。 */
  hasVideoCommentary?: boolean;
  /** 本轮含非 B 站外部链接（仅群聊轮输出 [外链提示]，dispatch_research 为群聊专属工具）。 */
  hasOtherExternalLinks?: boolean;
  /**
   * 本轮真实附过的 inbound GIF 引用（answer 轮与 shard 轮的 inline 规划结果）：dispatch_meme_ingest 非主人路径的
   * 「本轮」机械凭据（gifAutoCollect 开启时群友只能收录这些动图），随轮登记、轮 finally 清理。
   */
  gifRefs?: readonly string[];
  /**
   * 本轮真实附过且已过围栏的 `inbound/*` 图与 GIF 引用（answer / shard 轮 `planInlineImages().verifiedRefs`，与 inline 开关无关）：
   * dispatch_meme_ingest / dispatch_coding 群友路径「本轮」的机械凭据，随轮登记为 roundMediaRefsOf、轮 finally 清理；私聊轮同样登记（主人私聊派单看本轮附图）。
   */
  mediaRefs?: readonly string[];
  /** 本轮被引用消息原话（`quotedTextOfRound`，answer 轮取触发消息的引用、shard 轮取各条引用去重）：登记为 roundQuotedTextOf、轮 finally 清理。 */
  quotedText?: string;
  /** Router 回复参考建议（热配 routerReplyHint=true 且本拍 Router 给出非空 hint 时并入 round 块；关闭态零字符注入）。 */
  routerReplyHint?: string;
  routerDirective?: string; // Router 强制硬要求（热配 routerReplyHint=true 且本拍确有机械信号、Router 给出非空 directive 时独立成行并入 round 块）
  modelAttempts?: number;
  /**
   * 随轮预置的 seen-links 白名单（异步子代理回注轮的显式 verifiedUrls）：拿到 subId 后立即登记、轮 finally 清理；
   * 只有底层工具显式核验过的 URL 才能进来，绝不用摘要全文做通用 withSeenLinkHarvest（防链接洗白）。
   */
  pendingSeenUrls?: readonly string[];
  /**
   * 强制把本轮登记到 round-guard（即使会话不是 engage 群 / 私聊）：异步回注轮用它以 injection 级占位，
   * 让回注轮在途时群友 @ 走 waitAmbientClear 等待，而不是被 pi-durable 合并进同一个 run 串味。
   */
  registerInFlight?: boolean;
  /** 本拍群友原文（供轮回报风格样本参考）。 */
  peerTexts?: readonly string[];
  /** 是否为必答轮（控制零出口补跑）：私聊为 true，群聊 flushBurst 严格传 burst.mustAnswer（只有真 @ 才补跑）。 */
  mustAnswer?: boolean;
  /** 本轮统一参考墙钟（毫秒）：确保 [当前时间] 与单条消息 [发送于…] 使用同一时刻快照。 */
  roundNow?: number;
  /** 本轮完成后的发言结果回调（供调用方区分开口 vs 沉默并回写社交场）。 */
  onOutcome?: (spoke: boolean, spokenTexts?: readonly string[]) => void;
}

export interface RoundEngineDeps {
  conversationFor: (chatKey: string) => Promise<Conversation>;
  sendBusyReplies: (conv: Conversation, messageIds: readonly (number | string | undefined)[]) => Promise<void>;
  collectShard: (chatKey: string, item: EngageShardItem) => boolean;
  enrichRound: (input: RoundEnrichInput) => Promise<string[]>;
  /** 会话彻底空闲（activeSubmitRounds 归零且不换页、无在途轮）时在轮收尾最外层 finally 回调：异步回注队列据此出队。 */
  notifyIdle?: (chatKey: string) => void;
  /** 本会话在途异步任务的尾段（[在途任务]…，已清洗；无在途返回空串），拼在当轮 user 尾部、不进 system。 */
  inflightHint?: (chatKey: string) => string;
  /** 本会话是否已启用聊图极速模式且本地就绪无在途画图（用于注入当轮 user 尾注）。 */
  chatDrawReadyOf?: (chatKey: string) => boolean;
  /** 群聊活跃顺手重置 engage 静默自主计时（@ 轮起跑与一切非自主浏览轮提交时调用；自主浏览轮自身不调，不误清自己的门）。 */
  noteActivity?: (chatKey: string) => void;
  /** 统一一次性 Worker 宿主依赖（Router 直派共享 inFlightLocks 单飞锁）。 */
  workerHostOf?: () => WorkerHostDeps;
  /** 异步任务协调器（Router 直派 Worker 结果经 job_done 空闲回注 Speaker）。 */
  asyncJobsOf?: () => AsyncJobCoordinator;
  /** 记录薄 Router 用量。 */
  recordRouterUsage?: (chatKey: string, entry: SubagentUsageEntry) => void;
}

export interface RoundEngine {
  submitRound(input: SubmitRoundInput): Promise<SettledSubmissionRecord["status"]>;
  compactWithGuard(conv: Conversation, force?: boolean, chatKey?: string): Promise<CompactResult>;
  flushBurst(burst: PendingBurst): Promise<void>;
  submitBrowseOpportunity(chatKey: string, gate: { windowId: string; topic: string }): Promise<void>;
  submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<"skipped" | void>;
  readonly roundView: BootRoundView;
  /** 统一忙态访问器：本引擎在途提交 > 0 || 换页中 || round-guard 有在途轮（覆盖群聊、非 engage 群与私聊）。 */
  isConversationBusy(convKey: string | number): boolean;
  /** 群 / 好友撤回同步清理（审查 F-c2306b40cad5）：剔除 `recent` / `recentBySender` / 跳拍待补齐队列里的该消息，防跳拍暂存后被撤回的原话在下一放行拍回流模型。 */
  scrubRecalledMessage(chatKey: string, messageId: string | number): void;
  /** 切人格或重置群会话时清零该群的连续潜水/接话计数。 */
  resetGroupPresence(chatKey: string): void;
  /** 最近一次已完成轮次的回放观测结果（单调 seq，供 replay-control 校验）。 */
  lastRoundOutcomeOf(chatKey: string): ReplayRoundOutcome | undefined;
}

/**
 * 策略层跳拍后的未读补齐：从本拍冻结的 recent 快照里捞回「已读水位之后、本拍 fresh 之前」的未读消息
 *（此前被策略 skip 的拍留下的），按时间序拼在 fresh 之前，整体受 freeBatchMax 封顶（保最新、绝不挤掉 fresh）。
 * 合集父消息（hasForward）不补（裁判旁白不收合集）；没有 arrivalSeq 的旧流水无法证明未读，不补；
 * 与 fresh 同 arrivalSeq / 同 messageId 的条目视为已在本拍，不重复。
 */
/** 自由拍跳拍未读消息的最大保鲜时长（30 分钟）：超过此陈旧度的 skip 消息不再并入新拍接茬，防止跨夜把半夜旧话当清晨新话接。 */
export const SKIPPED_SHARD_MAX_AGE_MS = 30 * 60_000;

function latestMessageAtOf(items: readonly { readonly at?: number }[]): number | undefined {
  let max: number | undefined;
  for (const item of items) {
    if (typeof item.at === "number" && Number.isFinite(item.at) && (max === undefined || item.at > max)) {
      max = item.at;
    }
  }
  return max;
}

function isStaleSkippedMessage(at: number | undefined, refNow: number | undefined, maxAgeMs: number): boolean {
  return refNow !== undefined && typeof at === "number" && Number.isFinite(at) && refNow - at > maxAgeMs;
}

export function mergeSkippedRecentItems(
  recent: readonly RecentChatMessage[],
  fresh: readonly EngageShardItem[],
  seenSeq: number,
  maxItems: number,
  options?: { readonly now?: number; readonly maxAgeMs?: number; readonly recalledMessageIds?: ReadonlySet<string> },
): EngageShardItem[] {
  const refNow = options?.now ?? latestMessageAtOf(fresh);
  const maxAgeMs = options?.maxAgeMs ?? SKIPPED_SHARD_MAX_AGE_MS;
  const recalled = options?.recalledMessageIds;
  let minFreshSeq: number | undefined;
  for (const item of fresh) {
    if (item.arrivalSeq !== undefined && (minFreshSeq === undefined || item.arrivalSeq < minFreshSeq)) minFreshSeq = item.arrivalSeq;
  }
  const freshSeqs = new Set(fresh.flatMap((item) => (item.arrivalSeq !== undefined ? [item.arrivalSeq] : [])));
  const freshMsgIds = new Set(fresh.flatMap((item) => (item.messageId !== undefined ? [String(item.messageId)] : [])));
  const skipped: EngageShardItem[] = [];
  for (const line of recent) {
    const seq = line.arrivalSeq;
    if (seq === undefined || seq <= seenSeq) continue;
    if (minFreshSeq !== undefined && seq >= minFreshSeq) continue;
    if (line.hasForward === true) continue;
    if (freshSeqs.has(seq)) continue;
    if (line.messageId !== undefined && freshMsgIds.has(String(line.messageId))) continue;
    if (line.messageId !== undefined && recalled?.has(String(line.messageId))) continue;
    if (isStaleSkippedMessage(line.at, refNow, maxAgeMs)) continue;
    skipped.push({
      arrivalSeq: seq,
      ...(line.messageId !== undefined ? { messageId: line.messageId } : {}),
      userId: line.userId,
      nickname: line.nickname,
      text: line.text,
      at: line.at,
      ...(line.mediaOnly !== undefined ? { mediaOnly: line.mediaOnly } : {}),
      ...(line.quoted !== undefined ? { quoted: line.quoted } : {}),
      ...(line.videoRefs !== undefined ? { videoRefs: line.videoRefs } : {}),
      ...(line.mentionTargets !== undefined ? { mentionTargets: line.mentionTargets } : {}),
      ...(line.senderRole !== undefined ? { senderRole: line.senderRole } : {}),
      ...(line.senderTitle !== undefined ? { senderTitle: line.senderTitle } : {}),
    });
  }
  const merged = [...skipped, ...fresh];
  return merged.length > maxItems ? merged.slice(merged.length - maxItems) : merged;
}

/**
 * 跳拍待补齐队列（审查 F-4ffb63b2c032 / F-0eda16c1329e）：策略 skip 的拍把完整 EngageShardItem（含 payload / replyIds）留在
 * 按会话隔离的内存队列里，下一次 allow 拍（含热改 policy 切回 guide / off 后的第一拍）与本拍 incoming 合并后交给主鱼。
 *  - 入队 `stashSkippedShardItems`：剔除 `arrivalSeq <= seenSeq`（已读水位覆盖），按 arrivalSeq / messageId 去重，按时间序，整体受 freeBatchMax 封顶保最新；
 *  - 合并 `mergeSkippedShardItems`：队列项剔除 `<= seenSeq` 与本拍重复后按时间序拼在 incoming 之前，整体同样受 freeBatchMax 封顶（保最新，队列绝不挤掉 incoming）；
 *  - 清理只在 `advanceSeenSeq` 时按 `<= seq` 淘汰：submitRound 抛错不丢队列，@ / 引用必答轮推进水位时自动淘汰已覆盖条目。
 */
export function stashSkippedShardItems(
  queue: readonly EngageShardItem[],
  items: readonly EngageShardItem[],
  seenSeq: number,
  maxItems: number,
  options?: { readonly now?: number; readonly maxAgeMs?: number },
): EngageShardItem[] {
  const refNow = options?.now ?? latestMessageAtOf(items);
  const maxAgeMs = options?.maxAgeMs ?? SKIPPED_SHARD_MAX_AGE_MS;
  const knownSeqs = new Set<number>();
  const knownIds = new Set<string>();
  const merged: EngageShardItem[] = [];
  const push = (item: EngageShardItem): void => {
    if (item.arrivalSeq !== undefined) knownSeqs.add(item.arrivalSeq);
    if (item.messageId !== undefined) knownIds.add(String(item.messageId));
    merged.push(item);
  };
  for (const item of queue) {
    if (item.arrivalSeq !== undefined && item.arrivalSeq <= seenSeq) continue;
    if (isStaleSkippedMessage(item.at, refNow, maxAgeMs)) continue;
    push(item);
  }
  for (const item of items) {
    if (item.arrivalSeq !== undefined && item.arrivalSeq <= seenSeq) continue;
    if (item.arrivalSeq !== undefined && knownSeqs.has(item.arrivalSeq)) continue;
    if (item.messageId !== undefined && knownIds.has(String(item.messageId))) continue;
    push(item);
  }
  merged.sort((a, b) => (a.arrivalSeq ?? 0) - (b.arrivalSeq ?? 0) || a.at - b.at);
  return merged.length > maxItems ? merged.slice(merged.length - maxItems) : merged;
}

export function mergeSkippedShardItems(
  queue: readonly EngageShardItem[],
  incoming: readonly EngageShardItem[],
  seenSeq: number,
  maxItems: number,
  options?: { readonly now?: number; readonly maxAgeMs?: number; readonly recalledMessageIds?: ReadonlySet<string> },
): EngageShardItem[] {
  const refNow = options?.now ?? latestMessageAtOf(incoming);
  const maxAgeMs = options?.maxAgeMs ?? SKIPPED_SHARD_MAX_AGE_MS;
  const recalled = options?.recalledMessageIds;
  const incomingSeqs = new Set(incoming.flatMap((item) => (item.arrivalSeq !== undefined ? [item.arrivalSeq] : [])));
  const incomingIds = new Set(incoming.flatMap((item) => (item.messageId !== undefined ? [String(item.messageId)] : [])));
  const backlog = queue.filter((item) =>
    !(item.arrivalSeq !== undefined && item.arrivalSeq <= seenSeq)
    && !isStaleSkippedMessage(item.at, refNow, maxAgeMs)
    && !(item.arrivalSeq !== undefined && incomingSeqs.has(item.arrivalSeq))
    && !(item.messageId !== undefined && incomingIds.has(String(item.messageId)))
    && !(item.messageId !== undefined && recalled?.has(String(item.messageId))));
  const fresh = incoming.filter((item) => (item.arrivalSeq === undefined || item.arrivalSeq > seenSeq)
    && !(item.messageId !== undefined && recalled?.has(String(item.messageId))));
  const merged = [...backlog, ...fresh];
  return merged.length > maxItems ? merged.slice(merged.length - maxItems) : merged;
}

/** 近期撤回 id 兜底名单上限（按到达序淘汰最旧；名单只用于合并时二次过滤，主清理靠同步剔除）。 */
export const RECALLED_MSG_IDS_KEEP = 1024;

/**
 * 撤回同步清理（审查 F-c2306b40cad5）：群 / 好友撤回事件落墓碑后同步调用，把该消息从轮引擎内存里剔除——
 *  - `recent`：该会话流水里 `String(messageId)` 相等的行（mergeSkippedRecentItems 的降级副本来源）；
 *  - `recentBySender`：该会话下所有发送者历史里的同一行（key 前缀 `<chatKey>\0`）；
 *  - 跳拍待补齐队列：任何会话下该 messageId 的条目（消息 id 全局唯一，撤回时拿不到 convKey，按 id 全表剔除）；
 *  - 另登记进带上限的近期撤回名单，供 `mergeSkippedRecentItems` / `mergeSkippedShardItems` 作兜底过滤。
 */
export function createRecallScrubber(deps: {
  readonly recent: Map<string, RecentChatMessage[]>;
  readonly recentBySender: Map<string, RecentChatMessage[]>;
  readonly backlog: Map<string, EngageShardItem[]>;
  readonly keep?: number;
}): { scrub(chatKey: string, messageId: string | number): void; recalledMessageIds(): ReadonlySet<string> } {
  const keep = deps.keep ?? RECALLED_MSG_IDS_KEEP;
  const recalled: string[] = [];
  return {
    scrub(chatKey, messageId) {
      const id = String(messageId);
      const matches = (item: { messageId?: number | string | null }): boolean => item.messageId !== undefined && item.messageId !== null && String(item.messageId) === id;
      const bucket = deps.recent.get(chatKey);
      if (bucket) {
        const filtered = bucket.filter((line) => !matches(line));
        if (filtered.length !== bucket.length) deps.recent.set(chatKey, filtered);
      }
      for (const [key, lines] of deps.recentBySender) {
        if (!key.startsWith(`${chatKey}\0`)) continue;
        const filtered = lines.filter((line) => !matches(line));
        if (filtered.length === lines.length) continue;
        if (filtered.length === 0) deps.recentBySender.delete(key);
        else deps.recentBySender.set(key, filtered);
      }
      for (const [convKey, queue] of deps.backlog) {
        const filtered = queue.filter((item) => !(item.messageId !== undefined && String(item.messageId) === id));
        if (filtered.length !== queue.length) {
          if (filtered.length === 0) deps.backlog.delete(convKey);
          else deps.backlog.set(convKey, filtered);
        }
      }
      const at = recalled.indexOf(id);
      if (at !== -1) recalled.splice(at, 1);
      recalled.push(id);
      if (recalled.length > keep) recalled.splice(0, recalled.length - keep);
    },
    recalledMessageIds() {
      return new Set(recalled);
    },
  };
}
/**
 * 从按会话隔离的 id 集合里逐个删除已处理的 id，集合清空时再删会话键（审查 F-537818059e99：不得整键清空，
 * 否则会误删并发轮刚登记的新 id；与 clearPendingStrip 同口径）。
 */
export function removePendingIds<T>(map: Map<string, Set<T>>, convKey: string, ids: Iterable<T>): void {
  const pending = map.get(convKey);
  if (pending === undefined) return;
  for (const id of ids) pending.delete(id);
  if (pending.size === 0) map.delete(convKey);
}

/**
 * pi-durable 以 `status: "unanswered", reason: "aborted"` 结算被中止的提交；`status` 本身只有 done / unanswered，永远不是 "aborted"。
 * 这里只作 `classifyFallbackError` 的 `opts.aborted` 布尔来源，`settled.status` 字符串绝不当作 HTTP 数字码传入（该函数自带 extractHttpStatus）。
 */
function submissionAborted(record: SettledSubmissionRecord | undefined): boolean {
  return record !== undefined && record.status === "unanswered" && (record as { reason?: string }).reason === "aborted";
}

/** 轮结束回报状态：done 正常；aborted 提交被主动中止；error 模型报错 / 候选链全败 / 轮前异常（尚未结算）。 */
function roundStatusOf(record: SettledSubmissionRecord | undefined): "done" | "aborted" | "error" {
  if (record === undefined) return "error";
  if (record.status === "done") return "done";
  return submissionAborted(record) ? "aborted" : "error";
}

export function createRoundEngine(deps: RoundEngineDeps): RoundEngine {
  const {
    conversationFor,
    sendBusyReplies,
    collectShard,
    enrichRound,
    notifyIdle,
    inflightHint,
    chatDrawReadyOf,
    noteActivity,
    workerHostOf,
    asyncJobsOf,
    recordRouterUsage,
  } = deps;

  // ── 已读标记（决策 20）─────────────────────────────────────────────
  const lastSeenByModel = new Map<string, number>();

  function seenSeqOf(id: string | number): number {
    return lastSeenByModel.get(String(id)) ?? 0;
  }

  function advanceSeenSeq(id: string | number, seq: number | undefined): void {
    if (seq === undefined) return;
    const key = String(id);
    if (seq > (lastSeenByModel.get(key) ?? 0)) lastSeenByModel.set(key, seq);
    // 已读水位推进：跳拍待补齐队列里已被水位覆盖的条目自动淘汰（@ / 引用必答轮推进水位时同样生效）
    const backlog = skippedBacklog.get(key);
    if (backlog === undefined) return;
    const kept = backlog.filter((item) => item.arrivalSeq === undefined || item.arrivalSeq > seq);
    if (kept.length === 0) skippedBacklog.delete(key);
    else skippedBacklog.set(key, kept);
  }

  // 跳拍待补齐队列：按会话（convKey）隔离的纯内存 EngageShardItem 队列，只在 advanceSeenSeq 时按水位淘汰
  const skippedBacklog = new Map<string, EngageShardItem[]>();
  // 撤回同步清理：群 / 好友撤回（写完墓碑后由宿主经 RoundEngine.scrubRecalledMessage 触发）剔除流水与跳拍队列里的该消息
  const recallScrubber = createRecallScrubber({ recent, recentBySender, backlog: skippedBacklog });
  let outcomeSeq = 0;
  const lastOutcomeByChat = new Map<string, ReplayRoundOutcome>();

  function maxArrivalSeq(messages: readonly { arrivalSeq?: number }[]): number | undefined {
    let best: number | undefined;
    for (const message of messages) {
      if (message.arrivalSeq !== undefined && (best === undefined || message.arrivalSeq > best)) best = message.arrivalSeq;
    }
    return best;
  }

  function quoteIdsOf(messages: readonly { messageId?: number | string }[]): Set<string> {
    return new Set(messages.flatMap((m) => (m.messageId !== undefined ? [String(m.messageId)] : [])));
  }

  // 轮级登记（submitRound 登记，settle finally 清除）
  const triggerOf = new Map<string, RoundTrigger>();
  const bypassOf = new Map<string, BypassPayload>();
  const sayCalled = new Map<string, number>();
  /** 轮级出站摘要（say_* 真正入队后经 onSayCall(round, summary) 回写）：轮结束交给策略层做「鱼刚说了什么」，随 sayCalled 一起清理。 */
  const roundSpokenTexts = new Map<string, string[]>();
  /** 轮级首次成功入队时刻（与 roundSpokenTexts 同源）：传给策略层防轮收尾晚于群友抢答导致 P→B→P 错序。 */
  const roundFirstSpeakAt = new Map<string, number>();
  /** 轮级首次成功入队序号（与 tracker.recordInbound 同源）：解决同毫秒抢答排序错位。 */
  const roundFirstSpeakSeq = new Map<string, number>();
  const roundConv = new Map<string, Conversation>();
  const roundMediaRefs = new Map<string, readonly string[]>();
  // 本轮被引用消息原话（派单宿主上下文信封的「本轮引用消息」来源）：随轮登记、轮 finally 清理
  const roundQuotedText = new Map<string, string>();
  // 本轮 recall_messages 命中的历史消息 id（screenshot_messages 锚点白名单凭据）：随轮登记、轮 finally 清理
  const roundRecalledMsgIds = new Map<string, Set<string>>();
  // 本轮 inline 附图的轮级登记（submitRound 登记、轮末结算）；look 直返图块随活跃页常驻至换页清理或纯文本切入前全页剥图
  const roundInlineRefs = new Map<string, ReadonlySet<string>>();
  const workingSent = new Map<string, Set<string>>();
  const drawStageSent = new Map<string, Set<string>>();
  const activeSubmitRounds = new Map<string, number>();

  /** 统一忙态：在途提交计数 || 换页中 || round-guard 在途轮（engage 群 / 强制登记的回注轮）。 */
  const isConversationBusy = (convKey: string | number): boolean =>
    (activeSubmitRounds.get(String(convKey)) ?? 0) > 0 || compactQueue.isCompacting(convKey) || inFlight.isBusy(convKey);

  const roundView: BootRoundView = {
    triggerOf: (roundId) => triggerOf.get(roundId),
    bypassOf: (roundId) => bypassOf.get(roundId),
    onSayCall: (roundId, summary) => {
      const count = sayCalled.get(roundId);
      if (count === undefined) return;
      if (summary !== undefined) {
        // 带 summary = 已成功入队的出站摘要：只记摘要，不重复计数（计数在进入 execute 时已记）
        if (!roundFirstSpeakAt.has(roundId)) {
          roundFirstSpeakAt.set(roundId, Date.now());
        }
        const texts = roundSpokenTexts.get(roundId);
        if (texts !== undefined) texts.push(summary);
        else roundSpokenTexts.set(roundId, [summary]);
        return;
      }
      sayCalled.set(roundId, count + 1);
    },
    roundConvOf: (roundId) => roundConv.get(roundId),
    mediaRefsOf: (roundId) => roundMediaRefs.get(roundId),
    quotedTextOf: (roundId) => roundQuotedText.get(roundId),
    roundInlineRefsOf: (roundId) => roundInlineRefs.get(roundId),
    noteRoundToolImage: () => {
      // 图片随当前活跃页常驻至换页清理，不再按 toolCallId 在轮末扣图；保留回调签名以兼容 boot.ts / look。
    },
    noteRecalledMessageIds: (roundId, ids) => {
      const bucket = roundRecalledMsgIds.get(roundId) ?? new Set<string>();
      for (const id of ids) bucket.add(id);
      roundRecalledMsgIds.set(roundId, bucket);
    },
    recalledMessageIdsOf: (roundId) => roundRecalledMsgIds.get(roundId),
    workingSent,
    drawStageSent,
  };

  async function submitRound(input: SubmitRoundInput): Promise<SettledSubmissionRecord["status"]> {
    const fish = getFish();
    const { chatKey, conv, trigger } = input;
    const roundKind: RoundKind = trigger.kind ?? "answer";
    // 非自主浏览且非自由旁听拍（@ 轮 / 私聊 / 异步回注轮等）起跑即活跃：顺手重置 engage 静默自主计时；
    // 自由拍（ambient）交由 submitShardRound 按实际是否开口返回 void / "skipped" 决定，未开口不重置周期时钟；
    // 自主浏览轮自身（browseWindow 已设）不调，不误清自己的门。
    if (trigger.browseWindow === undefined && roundKind !== "ambient") noteActivity?.(chatKey);
    const convKey = String(conv.id);
    // Plan Review #2：必须在登记当前轮前判定是否已有在途并发轮 / 换页，避免与同会话在途轮互斥冲突；
    // 这里用 submitRound 自身计数而非 inFlight（因 flushBurst / submitShardRound 已提前 preRegister），
    // 并叠加 compactQueue.isCompacting(convKey) 覆盖换页窗口。
    const wasBusyOnEntry = compactQueue.isCompacting(convKey) || (activeSubmitRounds.get(convKey) ?? 0) > 0;
    activeSubmitRounds.set(convKey, (activeSubmitRounds.get(convKey) ?? 0) + 1);
    const releaseActiveSubmit = (): void => {
      const prev = activeSubmitRounds.get(convKey) ?? 0;
      if (prev <= 1) activeSubmitRounds.delete(convKey);
      else activeSubmitRounds.set(convKey, prev - 1);
    };
    // 异步回注轮（subagent_result）按 injection 级登记 round-guard，且不受 engage 群限制（registerInFlight）
    const guardKind: RoundKind = roundKind === "subagent_result" ? "injection" : roundKind;
    const trackInFlight = engageNextOf(chatKey) || input.registerInFlight === true;
    let inFlightRegistered = false;
    if (trackInFlight) {
      inFlight.register(conv.id, guardKind);
      inFlightRegistered = true;
    }
    const releaseTrackedInFlight = (): void => {
      if (!inFlightRegistered) return;
      inFlightRegistered = false;
      inFlight.release(conv.id, guardKind);
    };
    let roundActiveToken: symbol | undefined;
    /** 本轮真正入队的出站摘要（按出站顺序）：轮结束回报策略层；被拒 / 取消的 say_* 调用不在其中。 */
    const spokenTexts: string[] = [];
    let firstSpeakAt: number | undefined;
    let firstSpeakSeq: number | undefined;
    let totalSayCount = 0;
    /**
     * 轮结束状态（审计用）：结算前任何异常都按 error；结算后由 roundStatusOf 按 settled 覆盖。
     */
    let roundStatus: "done" | "aborted" | "error" = "error";
    // 私聊零出口补跑契约：本轮起点的最近一次贴表情账本（补跑前比对，已贴过表情即视为已回应）
    const reactBefore = ledgerOf(convKey).lastReact;
    // 回放观测用：本轮起点的上下文条数（仅离线回放模式读取，生产零开销；读不到保持 undefined，绝不兜底为 0 把整段历史当成本轮增量）
    const beforeCtxCount = isReplayModeAllowed()
      ? await conv.context(ctx).then((v) => v.entries.length).catch(() => undefined)
      : undefined;
    /** 失败 / 熔断 / 异常轮同样登记 outcome（供回放控制面如实回报，不再被误记为「沉默」）。 */
    const recordOutcome = (status: string, error?: string): void => {
      outcomeSeq += 1;
      lastOutcomeByChat.set(chatKey, {
        seq: outcomeSeq,
        status,
        spokeCount: spokenTexts.length,
        assistantCalls: 0,
        ...(error !== undefined ? { error } : {}),
      });
    };
    try {
      await absorbSecrets(conv);

      const isSubagentResult = roundKind === "subagent_result";
      const isGroup = isGroupChatKey(chatKey);
      // 回注轮（subagent_result）帧里自带结论，媒体/链接/语音提示一律关闭；外链提示仅群聊轮输出
      // 语音轻推（voice_hints）：群聊 [特别关注]/[主人]、私聊 [主人]，概率取热配 voiceHintProbability（缺省 0.2，0 关、1 必中）；
      // 平台不支持语音或该人格未配音色即 fail-closed。
      const voiceProbability = fishConfig().config.voiceHintProbability;
      const voiceHints: string[] = [];
      if (!isSubagentResult) {
        const hasVoiceCapability = registry.forChatKey(chatKey)?.capabilities.voice !== false
          && Boolean(voiceConfigFor(mappingKeys.get(String(conv.id)) ?? chatKey)?.url);
        if (isGroup) {
          appendVoiceHintLines({
            lines: voiceHints,
            isGroup,
            hasVoiceCapability,
            hasWatchedSpeaker: input.hasWatchedSpeaker === true,
            hasMasterSpeaker: input.hasMasterSpeaker === true,
            probability: voiceProbability,
            random: input.voiceHintRandom,
            messages: fish.prompts.messages,
          });
        } else if (isPrivateChatKey(chatKey) && shouldHintMasterVoice({
          hasVoiceCapability,
          hasMasterSpeaker: input.hasMasterSpeaker === true,
          probability: voiceProbability,
          random: input.voiceHintRandom,
        })) {
          const line = renderPrivateMasterVoiceHint(fish.prompts.messages);
          if (line) voiceHints.push(line);
        }
      }
      const activePersona = personaOf(mappingKeys.get(String(conv.id)) ?? chatKey);
      // routerReplyHint=true 的自由拍：节奏 / 口癖已由 Router 融进 hint 转递，这里消费预判结果、不再向 Speaker 直注机械提示
      const routerPlan = fishConfig().config.routerReplyHint === true && input.mustAnswer !== true ? pendingRouterPacing.get(chatKey) : undefined;
      if (routerPlan) pendingRouterPacing.delete(chatKey);
      const { pacing, catchphrase } = routerPlan ?? planRoundPacing({ isGroup, isSubagentResult, roundKind, mentionsBot: trigger.mentionsBot, shortOpenerProbability: fishConfig().config.shortOpenerProbability, conciseReplyProbability: fishConfig().config.conciseReplyProbability, maxStreak: fishConfig().config.catchphraseMaxStreak, catchphrases: personaCatchphrasesOf(fish.prompts, activePersona), recentTexts: ledgerOf(convKey).recent.map((entry) => entry.text), cooledDown: lastGuidedFreePacing.has(convKey), random: input.shortOpenerRandom, messages: fish.prompts.messages });
      const routerMechanical = routerPlan !== undefined && (pacing.hints.length > 0 || catchphrase.hints.length > 0);
      // 1 拍防连推冷却与观测日志：只有真正引导过的自由拍才进入冷却（Router 改道拍同样结算，行尾带 via=router）
      settleRoundPacing({ chatKey, convKey, plan: { pacing, catchphrase }, cooledDown: lastGuidedFreePacing, via: routerPlan ? "router" : "direct" });
      let content = finalizeRoundText(input.content, {
        messages: fish.prompts.messages,
        isGroup,
        isSubagentResult,
        // 群聊自由拍节奏：仅未被 @ 的日常聊天轮按热配 shortOpenerProbability / conciseReplyProbability 同拍单次抽签，私聊 / @ 必答 / 回注轮绝不注入
        extraHints: routerPlan ? (routerMechanical && !input.routerDirective ? [...pacing.hints, ...catchphrase.hints] : []) : [...pacing.hints, ...catchphrase.hints],
        ...(input.routerReplyHint ? { routerReplyHint: input.routerReplyHint } : {}),
        ...(routerMechanical && input.routerDirective ? { routerDirective: input.routerDirective } : {}),
        voiceHints,
        persona: activePersona,
        roundNow: input.roundNow,
        hasInlineImages: (input.imageBlocks?.length ?? 0) > 0 && !isSubagentResult,
        hasLookImages: input.hasLookImages === true && !isSubagentResult,
        hasVideoAttachments: (input.videoRefs?.length ?? 0) > 0 && !isSubagentResult,
        hasBiliVideoLinks: input.hasBiliVideoLinks === true && !isSubagentResult,
        hasVideoCommentary: input.hasVideoCommentary === true && !isSubagentResult,
        hasOtherExternalLinks: isGroup && input.hasOtherExternalLinks === true && !isSubagentResult,
        inflightHint: inflightHint?.(chatKey) ?? "",
        chatDrawEnabled: chatDrawReadyOf?.(chatKey) === true,
      });
      let activeImageBlocks = [...(input.imageBlocks ?? [])];
      let activeSubmitContent = submitContentOf(content, activeImageBlocks);

      const entryKind = input.entryKind ?? MEMORY_INBOUND_KIND;
      let settled: SettledSubmissionRecord | undefined;
      const MAX_MODEL_ATTEMPTS = input.modelAttempts ?? 3;
      const runSubmission = async (
        mode: "input" | "continue",
        payloadContent: typeof activeSubmitContent,
        recordEntry: boolean,
      ): Promise<{ result: SettledSubmissionRecord; sayCount: number; workingTools: ReadonlySet<string> }> => {
        const entryData = input.memory?.inbound;
        const submission = mode === "continue"
          ? await conv.submit({ type: "continue" }, ctx)
          : await conv.submit(
              {
                type: "input",
                content: payloadContent,
                entry: recordEntry
                  ? (entryData !== undefined ? { kind: entryKind, data: entryData } : { kind: entryKind })
                  : undefined,
              },
              ctx,
            );
        const subId = String(submission.id);
        // 异步回注轮的显式 verifiedUrls：拿到 subId 立即登记，随本轮 finally 清账（其它轮不传即零开销）
        if (input.pendingSeenUrls !== undefined && input.pendingSeenUrls.length > 0) recordSeenLinks(subId, input.pendingSeenUrls);
        if (isGroupChatKey(chatKey)) {
          try { onebot.videos?.bind(String(conv.id), subId, chatKey, input.videoRefs ?? []); }
          catch { console.warn("[鱼缸] 视频轮级授权登记失败", chatKey); }
        }
        triggerOf.set(subId, {
          messageId: trigger.messageId,
          mentionsBot: trigger.mentionsBot,
          ...(input.reply ? { reply: true } : {}),
          userId: trigger.userId,
          kind: roundKind,
          ...(input.quoteIds !== undefined && input.quoteIds.size > 0 ? { quoteIds: input.quoteIds } : {}),
          ...(trigger.browseWindow !== undefined ? { browseWindow: trigger.browseWindow } : {}),
          ...(trigger.browseTopic !== undefined ? { browseTopic: trigger.browseTopic } : {}),
          ...(pacing.kind === "short_opener" ? { shortOpener: true } : {}),
        });
        roundConv.set(subId, conv);
        if (input.bypass) bypassOf.set(subId, input.bypass);
        if (input.mediaRefs !== undefined && input.mediaRefs.length > 0) roundMediaRefs.set(subId, input.mediaRefs);
        if (input.quotedText !== undefined) roundQuotedText.set(subId, input.quotedText);
        if (input.inlineRefs !== undefined && input.inlineRefs.length > 0) roundInlineRefs.set(subId, new Set(input.inlineRefs));
        sayCalled.set(subId, 0);

        try {
          const result = await submission.wait(ctx);
          const sayCount = sayCalled.get(subId) ?? 0;
          const workingTools = new Set(workingSent.get(subId) ?? []);
          return { result, sayCount, workingTools };
        } finally {
          // say_* 的 execute 都在本轮 settle 之前返回，摘要此刻已齐；随轮级登记一起清账
          const spoken = roundSpokenTexts.get(subId);
          if (spoken !== undefined) {
            spokenTexts.push(...spoken);
            roundSpokenTexts.delete(subId);
          }
          const firstAt = roundFirstSpeakAt.get(subId);
          const firstSeq = roundFirstSpeakSeq.get(subId);
          if (firstAt !== undefined) {
            const earlier =
              firstSpeakAt === undefined
              || firstAt < firstSpeakAt
              || (firstAt === firstSpeakAt && firstSeq !== undefined && (firstSpeakSeq === undefined || firstSeq < firstSpeakSeq));
            if (earlier) {
              firstSpeakAt = firstAt;
              firstSpeakSeq = firstSeq;
            }
            roundFirstSpeakAt.delete(subId);
          }
          roundFirstSpeakSeq.delete(subId);
          triggerOf.delete(subId);
          onebot.videos?.clear(subId);
          clearViewedVideos(subId);
          clearSeenLinks(subId);
          bypassOf.delete(subId);
          roundMediaRefs.delete(subId);
          roundQuotedText.delete(subId);
          roundRecalledMsgIds.delete(subId);
          roundInlineRefs.delete(subId);
          sayCalled.delete(subId);
          roundConv.delete(subId);
          workingSent.delete(subId);
          drawStageSent.delete(subId);
        }
      };

      const chainConfigs = mainChainForChat(chatKey);
      const chainRefs = chainConfigs.map((cfg) => ({
        provider: cfg.providerId,
        modelId: cfg.modelId,
        config: cfg,
      }));
      // wasBusyOnEntry 为 true 时不申请 half-open 探针，优先沿用当前闭态候选（防止并发 @ 轮撞探针/改写 AgentDoc）
      const candidates = wasBusyOnEntry
        ? (() => {
            const activeCfg = effectiveMainForChat(chatKey);
            const activeIdx = chainRefs.findIndex(
              (c) => c.provider === activeCfg.providerId && c.modelId === activeCfg.modelId,
            );
            const ordered = activeIdx > 0
              ? [chainRefs[activeIdx]!, ...chainRefs.filter((_, i) => i !== activeIdx)]
              : chainRefs;
            const healthy = ordered.filter((c) => modelCircuit.snapshot(c).state === "closed");
            const pool = healthy.length > 0 ? healthy : ordered;
            return pool.map((candidate, idx) => ({
              candidate,
              isFallback: idx > 0,
              isHalfOpenProbe: false,
              releaseProbe: () => {},
            }));
          })()
        : modelCircuit.selectCandidates(chainRefs);

      let lastWorkingTools: ReadonlySet<string> = new Set();
      /**
       * 仅在纯文本候选切入 / 降级前一次性剥离当前活跃页的全部 image block（历史轮 `user` 与 `look` 的 `pi.tool-result`）。
       * 历史已结算 `user` entry 仅移除过时 `[图片提示]`，当前轮已落盘 `user` entry 改写为 `look` 提示。
       * 返回 false（unanswered 或抛错）时由调用方安全中止该纯文本候选（fail-closed）。
       */
      const stripAllActiveImages = async (label: string, currentEntryId?: EntryId): Promise<boolean> => {
        try {
          const outcome = await stripAllActiveImagesWithStatus(conv, ctx, {
            replaceText: (text, entryId) =>
              entryId === currentEntryId
                ? rewriteInlineHintToLookFallback(text, fish.prompts.messages)
                : stripInlineImageHintOnly(text, fish.prompts.messages),
          });
          if (outcome.status === "unanswered") {
            console.warn(`[鱼缸] ${chatKey} ${label}未确认（unanswered），中止纯文本候选`);
            return false;
          }
          return true;
        } catch (stripErr) {
          console.warn(`[鱼缸] ${chatKey} ${label}失败，中止纯文本候选`, stripErr instanceof Error ? stripErr.message : stripErr);
          return false;
        }
      };
      const clearActiveRoundImages = (): void => {
        if (activeImageBlocks.length === 0) return;
        content = rewriteInlineHintToLookFallback(content, fish.prompts.messages);
        activeImageBlocks = [];
        activeSubmitContent = submitContentOf(content, []);
      };
      let lastPlacedEntryId: EntryId | undefined;
      let forcedCompactRan = false;
      try {
        // ── 候选环：单模型链与多模型链共用同一循环；两模式的刻意差异全部写成显式策略，不得静默抹平 ──────
        // 单 / 多模型链只看配置链长度，不看本轮过滤后剩下的候选数：双模型链 [M1, M2] 在 M1 熔断打开（冷却 / 探针占位）
        // 时 selectCandidates / 忙态过滤只剩 [M2]，仍是有兜底的链——不得退化成无兜底单模型的 3 次重试 + 预置强制换页，
        // 也不得让忙态沿用 M1 的轮把记账对象从实际生效的 M1 换成候选 M2。
        const isSingleModelChain = chainRefs.length <= 1;
        /** 跨候选累计的提交次数（首个候选的第 1 次提交 = 1）；单模型链下与轮内尝试序号 attempt 同值。 */
        let totalSubmits = 0;
        /** 多模型链：末级候选遇 normal 权重瞬态错误只同模型重试一次；切到新候选时重置。 */
        let sameModelRetried = false;
        /** 单模型链：末次尝试前是否预置强制换页的判定依据（上一次 model_error 的分类）。 */
        let lastClassification: FallbackErrorClassification | undefined;
        /**
         * 单次提交（两模式共用的执行体）：
         *  - 非首次提交先查原 entry 是否仍在活跃页（canContinueOnEntry），在则 continue 不重复落盘；
         *  - continue 的 nothing_to_answer / ConversationBusy 回退 input；
         *  - input 的 recordEntry：单模型链仅首次尝试且尚无落盘 entry 才记（attempt === 1），多模型链只要没有落盘 entry 就重记。
         */
        const submitOnce = async (): Promise<void> => {
          const stillOnPage = totalSubmits > 1 && await canContinueOnEntry(conv, lastPlacedEntryId, ctx);
          const mode = totalSubmits === 1 ? "input" : retrySubmissionMode(stillOnPage);
          let run: Awaited<ReturnType<typeof runSubmission>>;
          if (mode === "continue") {
            try {
              run = await runSubmission("continue", activeSubmitContent, false);
              if (shouldFallbackContinueToInput(run.result)) {
                run = await runSubmission("input", activeSubmitContent, false);
              }
            } catch (err) {
              if (err instanceof ConversationBusy) {
                run = await runSubmission("input", activeSubmitContent, false);
              } else {
                throw err;
              }
            }
          } else {
            run = await runSubmission(
              "input",
              activeSubmitContent,
              isSingleModelChain ? totalSubmits === 1 && lastPlacedEntryId === undefined : lastPlacedEntryId === undefined,
            );
          }
          settled = run.result;
          roundStatus = roundStatusOf(settled);
          if (settled.entry !== undefined) {
            lastPlacedEntryId = settled.entry;
          }
          totalSayCount += run.sayCount;
          lastWorkingTools = run.workingTools;
        };

        candidateLoop: for (let idx = 0; idx < candidates.length; idx++) {
          const cand = candidates[idx]!;
          // 切模权限：忙态入场的轮沿用在用的候选；只有本会话已无其它在途轮且不在换页时才允许切到下一候选。
          // 首候选按入场口径（空闲入场才配置首选模型），后续候选一律按实时在途状态裁定：空闲入场的轮在等待首选模型期间
          // 可能有并发轮进入，不能用 stale 的 !wasBusyOnEntry 放行切模。
          const canSwitchNow = !compactQueue.isCompacting(convKey) && (activeSubmitRounds.get(convKey) ?? 0) <= 1;
          const canConfigureModel = idx === 0 ? !wasBusyOnEntry : canSwitchNow;
          if (idx > 0 && !canConfigureModel) {
            // 仍有并发轮在途，无法安全改写 AgentDoc.model：中止切换，绝不拿旧模型结果污染兜底模型熔断器
            break candidateLoop;
          }
          const activeCfg = (idx === 0 && wasBusyOnEntry) ? effectiveMainForChat(chatKey) : cand.candidate.config;
          const activeRef = { provider: activeCfg.providerId, modelId: activeCfg.modelId };
          // 候选是纯文本模型（首选即纯文本，如多模态主模型熔断后兜底顶上）：必须在落盘 setConversationModel 与 pushActiveMainForChat 之前
          // 先完成全页剥图，剥图失败 / 未确认时直接中止，绝不遗留「纯文本 AgentDoc.model + 带图活跃页」状态
          if (!modelSupportsImage(activeCfg)) {
            if (!(await stripAllActiveImages("纯文本候选开跑前剥离活跃页图片", lastPlacedEntryId))) break candidateLoop;
            clearActiveRoundImages();
          }
          if (canConfigureModel) {
            await fish.setConversationModel(conv.id, {
              model: { provider: cand.candidate.provider, modelId: cand.candidate.modelId },
              thinkingLevel: resolveThinking(fishConfig().config.thinking, cand.candidate.config),
            });
          }
          if (roundActiveToken !== undefined) {
            popActiveMainForChat(chatKey, roundActiveToken);
          }
          roundActiveToken = pushActiveMainForChat(chatKey, activeCfg);
          // 熔断器记账对象：永远记到实际发起请求的模型（activeRef）。忙态入场的轮沿用在用的 M1 时，候选里可能只剩健康的 M2，
          // 但请求仍打向 M1——若按候选记账，M1 的故障会污染从未被调用的 M2 熔断器。
          const circuitRef = activeRef;
          /**
           * 半开探针租约只随「候选即实际生效模型」透传（与 runWithModelFallback 一致）：忙态沿用 M1 时，
           * 候选 M2 的探针令牌绝不交给 M1 的记账。
           */
          const failureOptions = (): RecordFailureOptions | undefined => {
            const probeToken: symbol | undefined = "probeToken" in cand ? cand.probeToken : undefined;
            if (probeToken === undefined) return undefined;
            const sameModel = circuitRef.provider === cand.candidate.provider && circuitRef.modelId === cand.candidate.modelId;
            return sameModel ? { probeToken } : undefined;
          };

          try {
            for (;;) {
              totalSubmits += 1;
              /** 单模型链的轮内尝试序号：单模型链下每次提交即一次尝试，与 totalSubmits 同值（多模型链不使用）。 */
              const attempt = totalSubmits;
              // 单模型链：末次尝试前预置一次强制换页（硬不可用类不换页）
              if (isSingleModelChain && attempt === MAX_MODEL_ATTEMPTS && MAX_MODEL_ATTEMPTS > 1 && lastClassification?.tripWeight !== "immediate" && !forcedCompactRan) {
                forcedCompactRan = true;
                const cleared = await compactWithGuard(conv, true, chatKey);
                if (cleared.compacted) {
                  lastPlacedEntryId = undefined;
                  console.log(`[鱼缸] ${chatKey} 换页 ${cleared.entries}条/${cleared.chars}字/${cleared.tokens ?? "-"}tok ·强制`);
                }
              }
              await submitOnce();
              if (settled?.status === "done") {
                modelCircuit.recordSuccess(circuitRef);
                break candidateLoop;
              }

              const reason = (settled as { reason?: string } | undefined)?.reason;
              const detail = (settled as { detail?: string } | undefined)?.detail ?? "";
              const aborted = settled !== undefined ? submissionAborted(settled) : false;
              // 多模型链：本轮已开口后收尾异常只记失败、绝不切下一候选也不重试；非 model_error 直接中止候选环
              if (!isSingleModelChain && totalSayCount > 0) {
                if (reason === "model_error") {
                  modelCircuit.recordFailure(circuitRef, classifyFallbackError(detail, undefined, { aborted }), failureOptions());
                }
                break candidateLoop;
              }
              if (reason !== "model_error") {
                // 单模型链：是否重试交给 shouldRetryRoundAttempt 裁定（多模型链已在上方中止）
                if (!isSingleModelChain || !settled || !shouldRetryRoundAttempt({ status: settled.status, reason, attempt, maxAttempts: MAX_MODEL_ATTEMPTS, sayCount: totalSayCount })) {
                  break candidateLoop;
                }
                continue;
              }

              const classification = classifyFallbackError(detail, undefined, { aborted });
              lastClassification = classification;
              // context_overflow：还没强制换页过就先换页再由同候选重试（单模型链要求本轮尚未开口，且仅非末次尝试才继续）
              if (classification.kind === "context_overflow" && !forcedCompactRan && (!isSingleModelChain || totalSayCount === 0)) {
                forcedCompactRan = true;
                const cleared = await compactWithGuard(conv, true, chatKey);
                if (cleared.compacted) {
                  lastPlacedEntryId = undefined;
                  console.log(`[鱼缸] ${chatKey} 换页 ${cleared.entries}条/${cleared.chars}字/${cleared.tokens ?? "-"}tok ·强制`);
                }
                if (!isSingleModelChain || attempt < MAX_MODEL_ATTEMPTS) continue;
              }
              modelCircuit.recordFailure(circuitRef, classification, failureOptions());
              if (isSingleModelChain) {
                if (!settled || !shouldRetryRoundAttempt({ status: settled.status, reason, attempt, maxAttempts: MAX_MODEL_ATTEMPTS, sayCount: totalSayCount })) {
                  break candidateLoop;
                }
                console.log(`[鱼缸] ${chatKey} 模型错误，轮内重试 ${attempt}/${MAX_MODEL_ATTEMPTS - 1}`);
                continue;
              }

              // 多模型链：按分类切下一候选 / 末级同模型重试一次 / 中止
              const next = candidates[idx + 1];
              // 在 await submitOnce() 之后按实时状态现算：空闲入场的轮在等待首选模型期间可能有并发轮进入（activeSubmitRounds ≥ 2），
              // 此时切模会让并发轮拿着旧模型的预期跑在兜底上、纯文本兜底前的剥图还会剥掉并发轮的图——绝不用 stale 的 !wasBusyOnEntry 短路
              const canSwitchToNext = !compactQueue.isCompacting(convKey) && (activeSubmitRounds.get(convKey) ?? 0) <= 1;
              if (classification.failover && next && canSwitchToNext) {
                // 多模态主模型轮内降级纯文本兜底前，一次性全页剥离活跃页所有图片块并同步清空当轮待发图
                if (!modelSupportsImage(next.candidate.config)) {
                  if (!(await stripAllActiveImages("降级纯文本兜底前剥离活跃页图片", lastPlacedEntryId))) break candidateLoop;
                  clearActiveRoundImages();
                }
                console.warn(
                  `[鱼缸] ${chatKey} 模型降级 ${modelKey(activeRef)} -> ${modelKey(next.candidate)}（${classification.kind}）`,
                );
                sameModelRetried = false;
                break;
              }
              if (!next && classification.tripWeight === "normal" && !sameModelRetried) {
                sameModelRetried = true;
                console.log(`[鱼缸] ${chatKey} 末级模型瞬态错误，轮内重试 1/1`);
                continue;
              }
              break candidateLoop;
            }
          } finally {
            cand.releaseProbe();
          }
        }
        const reactedBeforeNudge = ledgerOf(convKey).lastReact !== reactBefore;
        if (settled !== undefined && shouldNudgeZeroEgress({
          roundKind,
          status: settled.status,
          sayCount: totalSayCount,
          workingTools: lastWorkingTools,
          alreadyNudged: false,
          mustAnswer: input.mustAnswer ?? (isGroupChatKey(chatKey) ? trigger.mentionsBot : true),
          chatKey,
          reacted: reactedBeforeNudge,
        })) {
          const nudgeText = fish.prompts.messages["zero_egress_nudge"];
          if (nudgeText) {
            console.log(`[鱼缸] ${chatKey} 零出口轮（${roundKind}）：模型没调 say_*，提醒补跑 1 次`);
            const nudgeRun = await runSubmission("input", submitContentOf(wrapSystemReminder(nudgeText), []), false);
            settled = nudgeRun.result;
            roundStatus = roundStatusOf(settled);
            totalSayCount += nudgeRun.sayCount;
            if (settled.status === "done") {
              if (nudgeRun.sayCount === 0) console.log(`[鱼缸] ${chatKey} 零出口轮：提醒补跑后仍未调 say_*`);
              else console.log(`[鱼缸] ${chatKey} 零出口轮补跑成功（say=${nudgeRun.sayCount}）`);
            }
          } else {
            console.log(`[鱼缸] ${chatKey} 零出口轮：模型没调 say_*`);
          }
        }
      } finally {
        // 统一释放全部候选的半开探针租约（覆盖提前成功/break、以及 setConversationModel 抛错）
        for (const cand of candidates) cand.releaseProbe();
        if (roundActiveToken !== undefined) {
          popActiveMainForChat(chatKey, roundActiveToken);
          roundActiveToken = undefined;
        }
        releaseTrackedInFlight();
      }
      if (settled === undefined || settled.status !== "done") {
        const finalStatus = settled?.status ?? "error";
        const why = settled === undefined
          ? "strip_failed_before_submit"
          : [settled.status, (settled as { reason?: string }).reason, (settled as { detail?: string }).detail]
              .filter(Boolean)
              .join(" · ");
        if (totalSayCount > 0) {
          console.warn(`[鱼缸] ${chatKey} 这一轮已开口（say=${totalSayCount}），收尾模型异常不再重试：${why}`);
          await drainLoop();
        } else {
          console.error(`[鱼缸] ${chatKey} 这一轮没答上来：${why}`);
        }
        const compacted = await compactWithGuard(conv, false, chatKey);
        if (compacted.compacted) {
          logCompacted(chatKey, compacted);
        } else {
          console.log(`[鱼缸] ${chatKey} 失败轮换页未执行：${compacted.reason ?? "skipped"} entries=${compacted.entries ?? "-"} chars=${compacted.chars ?? "-"} tokens=${compacted.tokens ?? "-"}`);
          if (isGroup && roundKind !== "worker") await stripGroupImagesAtRoundEnd(conv, chatKey);
        }
        recordOutcome(finalStatus, redactReplayText(why));
        return finalStatus;
      }

      await drainLoop();

      const spoken = spokenTexts.length > 0;
      input.onOutcome?.(spoken, spokenTexts);

      const spent = await fish.harness.snapshot(UsageDoc, conv.id, ctx);
      const delta = usage.append(chatKey, sumUsage(spent), Date.now(), String(conv.id));
      if (delta) {
        console.log(`[鱼缸] ${chatKey} +${delta.total} tokens / ${delta.cost}`);
      }

      const afterCtxView = beforeCtxCount === undefined ? undefined : await conv.context(ctx).catch(() => undefined);
      let assistantCalls = 0;
      if (afterCtxView && beforeCtxCount !== undefined) {
        for (let i = beforeCtxCount; i < afterCtxView.entries.length; i++) {
          const contribs = afterCtxView.contributions[i] ?? [];
          for (const rawMsg of contribs) {
            const msg = rawMsg as { role?: unknown; content?: unknown } | undefined;
            if (msg?.role !== "assistant") continue;
            assistantCalls += 1;
          }
        }
      }
      outcomeSeq += 1;
      lastOutcomeByChat.set(chatKey, {
        seq: outcomeSeq,
        status: settled.status,
        spokeCount: spokenTexts.length,
        assistantCalls,
      });

      const compacted = await compactWithGuard(conv, false, chatKey);
      if (compacted.compacted) {
        logCompacted(chatKey, compacted);
      } else if (isGroup && roundKind !== "worker") {
        // 未刚起新页：剥离当拍落盘的 base64 图片块（保留文字标签），避免多模态历史图片雪球撑爆 25k 上下文
        await stripGroupImagesAtRoundEnd(conv, chatKey);
      }
      return settled.status;
    } catch (err) {
      recordOutcome(roundStatus, redactReplayText(err instanceof Error ? err.message : String(err)));
      throw err;
    } finally {
      releaseTrackedInFlight();
      releaseActiveSubmit();
      // 空闲通知必须在在途计数递减之后：只有真正空闲（无在途提交、不换页、round-guard 清空）才唤醒异步回注队列
      if (notifyIdle !== undefined && !isConversationBusy(convKey)) notifyIdle(chatKey);
    }
  }

  /** 群聊拍末剥离当拍落盘的 base64 图片块（保留文字标签）；失败仅告警，不中断轮收尾。 */
  async function stripGroupImagesAtRoundEnd(conv: Conversation, chatKey: string): Promise<void> {
    try {
      const outcome = await stripAllActiveImagesWithStatus(conv, ctx, {
        replaceText: (text) => stripInlineImageHintOnly(text, getFish().prompts.messages),
      });
      if (outcome.status === "unanswered") console.warn(`[鱼缸] ${chatKey} 拍末剥离旧图块未确认（unanswered），下一拍幂等重试`);
    } catch (error) {
      console.warn(`[鱼缸] ${chatKey} 拍末剥离旧图块失败`, error instanceof Error ? error.message : error);
    }
  }

  /** 换页日志。 */
  const logCompacted = (chatKey: string, compacted: CompactResult): void => {
    console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
  };

  async function compactWithGuard(conv: Conversation, force = false, chatKey = ""): Promise<CompactResult> {
    const fish = getFish();
    try {
      return await compactQueue.enqueue(conv.id, force, async () => {
        const result = await fish.compact(conv, force);
        return result;
      });
    } finally {
      // 独立 `/压缩` 路径：换页期间到达的私聊积压与回注只会排队（换页中判忙），换页结束（含抛错）且会话已空闲时必须在这里唤醒出队；
      // 轮末自动换页仍在 submitRound 的 activeSubmitRounds 计数内（判忙），由其 finally 统一唤醒，这里不会重复。
      if (notifyIdle !== undefined && !isConversationBusy(conv.id)) notifyIdle(chatKey);
    }
  }

  const pendingBurstMeta = new Map<string, { readonly conv: Conversation; readonly burst: PendingBurst }>();
  const pendingShardConv = new Map<string, Conversation>();
  const routerWorkerHandles = new Map<string, AsyncJobHandle>();

  async function runDirectBurstSpeaker(
    conv: Conversation,
    burst: PendingBurst,
    batchMessages: readonly ChannelMessage[],
    routerMeta: { readonly hint?: string; readonly directive?: string } = {},
    referenceMessages: readonly ReferenceMessageItem[] = [],
  ): Promise<{ spoke: boolean; spokenTexts: readonly string[] }> {
    const fish = getFish();
    const messages = batchMessages.length > 0 ? batchMessages : burst.messages;
    const anchor = burst.anchor.chatKey ? burst.anchor : { ...burst.anchor, chatKey: burst.chatKey };
    const engageSettings = engageSettingsOf(fishConfig().config, anchor.chatKey);
    const recentBucket = (recent.get(anchor.chatKey) ?? []).slice();
    const senderHistory = recentBySender.get(senderHistoryKey(anchor.chatKey, anchor.userId))?.slice();
    const seenSeq = seenSeqOf(conv.id);
    const background = selectBackgroundMessages(anchor, recentBucket, messages, {
      backgroundLimit: engageSettings.answerContextSize,
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
    });
    const matchSameSent = async (realPath: string) => {
      if (!hasRecentSentImages(conv.id)) return undefined;
      const hit = matchRecentSentImage(String(conv.id), await computeImageFingerprintCached(realPath));
      return hit ? { ...(hit.caption ? { caption: hit.caption } : {}) } : undefined;
    };
    const burstKey = (anchor as { chatKey: string }).chatKey;
    const plan = await planRoundImages(
      anchor,
      messages,
      config.mediaRoot,
      inlineVisionOn(anchor.chatKey),
      fish.prompts.messages,
      undefined,
      undefined,
      background,
      chatSandboxRoot(config.sandboxRoot, anchor.chatKey),
      matchSameSent,
    );
    if (plan.sameSentByRef.size > 0) {
      console.log(`[鱼缸] 同图命中 ${anchor.chatKey}（${plan.sameSentByRef.size} 张）`);
    }
    const videoCtx = detectRoundVideoContext(
      orderByArrival([...background.map(({ quoted: _quoted, ...rest }) => rest), ...messages]),
    );
    const roundNow = replayNow();
    const roundContext = withContext(anchor, recentBucket, plan.messages, {
      master: masters,
      messages: fish.prompts.messages,
      backgroundLimit: engageSettings.answerContextSize,
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      sameSentByRef: plan.sameSentByRef,
      watched: (userId) => watchedByChat.get(baseChatKey(burstKey))?.has(String(userId)) === true,
      now: roundNow,
      // 群内客观身份锚（你当前的身份为：…）：仅群聊注入
      ...(isGroupChatKey(burstKey) ? { brainIdentity: personaOf(mappingKeys.get(String(conv.id)) ?? burstKey) } : {}),
    });
    let recentForward: ForwardAttachment | undefined;
    if (registry.forChatKey(anchor.chatKey)?.capabilities.forward
      && messages.some((m) => m.mentionsBot && /合集|转发/.test(m.text))) {
      const pending = onebot.recentForward(anchor.chatKey, 10 * 60_000);
      if (pending) {
        const expanded = await onebot.expandForwardAttachmentById(pending, anchor);
        if (expanded) {
          recentForward = rewriteRoundForwardImages(
            expanded,
            plan.numbers,
            plan.gifFrames,
            fish.prompts.messages,
            plan.sameSentByRef,
          );
          console.log(`[鱼缸] ${anchor.chatKey} 补展开最近合集`);
        }
      }
    }

    const payload = mergeBurstPayload(messages);
    const bucket = recent.get(anchor.chatKey) ?? [];
    const memoryInbound: MemoryInbound = {
      chatKey: anchor.chatKey,
      userId: String(anchor.userId),
      nickname: anchor.nickname,
      text: rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text),
    };
    const anchorPlatform = platformOfChatKey(anchor.chatKey) ?? "qq";
    const speakers = [{ subject: formatSubjectId(anchorPlatform, anchor.userId), name: anchor.nickname }];
    for (const name of bucket.slice(-4).map((m) => m.nickname)) {
      const qq = nameToQq.get(anchor.chatKey)?.get(name);
      if (qq && !speakers.some((s) => s.subject === formatSubjectId(anchorPlatform, qq))) {
        speakers.push({ subject: formatSubjectId(anchorPlatform, qq), name });
      }
    }
    const recallText = buildRecallQueryText(
      messages.flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
    ) || memoryInbound.text;
    const semanticText = buildSemanticRecallQuery(
      [rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text), anchor.quoted?.text],
      messages
        .filter((m) => m !== anchor)
        .flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
    );
    const [memoryHint, enrichHints] = await Promise.all([
      fish.recallMemoryHint(conv.id, { speakers, text: recallText, semanticText }),
      enrichRound({
        kind: "burst",
        chatKey: anchor.chatKey,
        conversationId: String(conv.id),
        texts: messages.flatMap((m) => [m.text, m.quoted?.text]),
      }),
    ]);
    const content = assembleRoundContent([renderReferenceBlock(referenceMessages, fish.prompts.messages, (userId) => isMasterUser(masters, platformOfChatKey(burstKey) ?? "qq", userId), (userId) => watchedByChat.get(baseChatKey(burstKey))?.has(String(userId)) === true, { referenceNow: roundNow, recalledMessageIds: recallScrubber.recalledMessageIds(), excludedArrivalSeqs: new Set(roundContext.seen.flatMap((line) => (line.arrivalSeq !== undefined ? [line.arrivalSeq] : []))) }), roundContext.content].filter((s) => s.length > 0).join("\n\n"), {
      ...(recentForward ? { recentForward } : {}),
      tags: plan.tags,
        ...(enrichHints.length > 0 ? { slangHint: enrichHints.join("\n\n") } : {}),
        ...(memoryHint ? { memoryHint } : {}),
      }, fish.prompts.messages);

    const quotedText = quotedTextOfRound(messages, fish.prompts.messages);
    let spoke = false;
    let spokenTexts: readonly string[] = [];
    await submitRound({
      chatKey: anchor.chatKey,
      conv,
      content,
      trigger: { messageId: anchor.messageId, mentionsBot: burst.mustAnswer, userId: anchor.userId, kind: "answer" },
      mustAnswer: burst.mustAnswer,
      reply: burst.quoteFromReply,
      quoteIds: quoteIdsOf(roundContext.seen),
      videoRefs: roundContext.seen.flatMap((line) => line.videoRefs ?? []),
      ...(plan.gifFrames.size > 0 ? { gifRefs: [...plan.gifFrames.keys()] } : {}),
      ...(plan.verifiedRefs.length > 0 ? { mediaRefs: plan.verifiedRefs } : {}),
      ...(quotedText !== undefined ? { quotedText } : {}),
      ...(routerMeta.hint || routerMeta.directive ? { ...(routerMeta.hint ? { routerReplyHint: routerMeta.hint } : {}), ...(routerMeta.directive ? { routerDirective: routerMeta.directive } : {}) } : {}),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
      ...(plan.lookHint ? { hasLookImages: true } : {}),
      hasWatchedSpeaker: messages.some((m) =>
        !isMasterUser(masters, platformOfChatKey(burstKey) ?? "qq", m.userId)
        && watchedByChat.get(baseChatKey(burstKey))?.has(String(m.userId)) === true),
      hasMasterSpeaker: messages.some((m) => isMasterUser(masters, platformOfChatKey(burstKey) ?? "qq", m.userId)),
      inlineRefs: plan.blocks.length > 0 ? [...plan.numbers.keys()] : [],
      ...(videoCtx.hasBiliLinks ? { hasBiliVideoLinks: true } : {}),
      ...(videoCtx.hasSameSenderCommentary ? { hasVideoCommentary: true } : {}),
      ...(videoCtx.hasOtherExternalLinks ? { hasOtherExternalLinks: true } : {}),
      memory: { inbound: memoryInbound, speakers },
      roundNow,
      onOutcome: (s, texts) => {
        spoke = s;
        spokenTexts = texts ?? [];
      },
    });
    advanceSeenSeq(conv.id, maxArrivalSeq([...messages, ...roundContext.seen]));
    return { spoke, spokenTexts };
  }

  async function runDirectShardSpeaker(
    conv: Conversation,
    chatKey: string,
    fresh: readonly EngageShardItem[],
    routerMeta: { readonly hint?: string; readonly directive?: string } = {},
    referenceMessages: readonly ReferenceMessageItem[] = [],
  ): Promise<{ spoke: boolean; spokenTexts: readonly string[] }> {
    const fish = getFish();
    const inline = inlineVisionOn(chatKey);
    const refs: string[] = [];
    const seenRefs = new Set<string>();
    const pushRef = (ref: string): void => {
      if (ref && !seenRefs.has(ref)) {
        seenRefs.add(ref);
        refs.push(ref);
      }
    };
    for (const item of fresh) {
      for (const match of item.text.matchAll(IMAGE_REF_PATTERN)) pushRef(match[1] ?? "");
      for (const ref of item.quoted?.images ?? []) pushRef(ref);
    }
    const shardChatRoot = chatSandboxRoot(config.sandboxRoot, chatKey);
    const matchShardSameSent = async (realPath: string) => {
      if (!hasRecentSentImages(conv.id)) return undefined;
      const hit = matchRecentSentImage(String(conv.id), await computeImageFingerprintCached(realPath));
      return hit ? { ...(hit.caption ? { caption: hit.caption } : {}) } : undefined;
    };
    const imagePlan = await planInlineImages(refs, config.mediaRoot, inline, fish.prompts.messages, undefined, undefined, {
      maxImages: SHARD_INLINE_IMAGE_MAX,
      maxGifFrames: SHARD_GIF_MAX_FRAMES,
      ...(shardChatRoot ? { chatRoot: shardChatRoot } : {}),
      matchSameSent: matchShardSameSent,
    });
    const hasLookImages = !inline && fresh.some((item) =>
      [...item.text.matchAll(IMAGE_REF_PATTERN)].some((match) => {
        const ref = match[1] ?? "";
        return ref !== "" && !ref.toLowerCase().endsWith(".gif") && !imagePlan.numbers.has(ref);
      }) || (item.quoted?.images ?? []).some((ref) => ref !== "" && !imagePlan.numbers.has(ref)),
    );
    const videoCtx = detectRoundVideoContext(fresh);
    const shardPersona = personaOf(mappingKeys.get(String(conv.id)) ?? chatKey);
    const rewriteRefs = new Set<string>([...imagePlan.numbers.keys(), ...imagePlan.sameSentByRef.keys()]);
    const renderFresh = rewriteRefs.size > 0
      ? fresh.map((item) => {
        let text = item.text;
        for (const ref of rewriteRefs) {
          const needle = `[图片 ${ref}]`;
          if (!text.includes(needle)) continue;
          const n = imagePlan.numbers.get(ref);
          const same = imagePlan.sameSentByRef.get(ref);
          let tag: string;
          if (n !== undefined) {
            const frames = imagePlan.gifFrames.get(ref);
            if (frames !== undefined) {
              tag = gifTagOf(n, ref, frames, fish.prompts.messages, same);
            } else {
              tag = imageTagOf(n, ref, fish.prompts.messages, same);
            }
          } else {
            tag = plainImageTagOf(ref, fish.prompts.messages, same);
          }
          text = text.split(needle).join(tag);
        }
        return { ...item, text };
      })
      : fresh;
    const roundNow = replayNow();
    const shardPlatform = platformOfChatKey(chatKey);
    const list = renderOpenMessageList(
      renderFresh,
      fish.prompts.messages,
      (userId) => shardPlatform !== undefined && isMasterUser(masters, shardPlatform, userId),
      (userId) => watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
      { referenceNow: roundNow, brainIdentity: shardPersona },
    );
    const quoted = renderOpenQuotedText(
      fresh,
      fish.prompts.messages,
      imagePlan.numbers,
      imagePlan.gifFrames,
      imagePlan.sameSentByRef,
    );
    const shardQuotedText = quotedTextOfRound(fresh, fish.prompts.messages);
    const sections = [renderReferenceBlock(referenceMessages, fish.prompts.messages, (userId) => shardPlatform !== undefined && isMasterUser(masters, shardPlatform, userId), (userId) => watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true, { referenceNow: roundNow, recalledMessageIds: recallScrubber.recalledMessageIds() }), list];
    if (quoted.length > 0) sections.push(quoted);
    if (imagePlan.tags.length > 0) sections.push(imagePlan.tags.join("\n"));
    const shardScope = buildShardRecallScope(fresh, memoryTextOf, shardPlatform ?? "qq");
    const [enrichHints, memoryHint] = await Promise.all([
      enrichRound({
        kind: "shard",
        chatKey,
        conversationId: String(conv.id),
        texts: fresh.flatMap((item) => [item.text, item.quoted?.text]),
      }),
      fish.recallMemoryHint(conv.id, shardScope, { mode: "ambient" }),
    ]);
    for (const hint of enrichHints) sections.push(hint);
    if (memoryHint !== undefined) sections.push(memoryHint);
    const content = sections.filter((s) => s.length > 0).join("\n\n");
    const payload = mergeBypassPayloads(fresh.map((item) => (item as EngageShardItem).payload));
    let spoke = false;
    let spokenTexts: readonly string[] = [];
    await submitRound({
      chatKey,
      conv,
      content,
      trigger: { mentionsBot: false, kind: "ambient" },
      reply: false,
      entryKind: MEMORY_ENGAGE_KIND,
      quoteIds: quoteIdsOf(fresh),
      videoRefs: fresh.flatMap((line) => line.videoRefs ?? []),
      ...(hasLookImages ? { hasLookImages: true } : {}),
      hasWatchedSpeaker: fresh.some((item) =>
        !isMasterUser(masters, shardPlatform ?? "qq", item.userId)
        && watchedByChat.get(baseChatKey(chatKey))?.has(String(item.userId)) === true),
      hasMasterSpeaker: fresh.some((item) => isMasterUser(masters, shardPlatform ?? "qq", item.userId)),
      ...(videoCtx.hasBiliLinks ? { hasBiliVideoLinks: true } : {}),
      ...(videoCtx.hasSameSenderCommentary ? { hasVideoCommentary: true } : {}),
      ...(videoCtx.hasOtherExternalLinks ? { hasOtherExternalLinks: true } : {}),
      ...(imagePlan.gifFrames.size > 0 ? { gifRefs: [...imagePlan.gifFrames.keys()] } : {}),
      ...(imagePlan.verifiedRefs.length > 0 ? { mediaRefs: imagePlan.verifiedRefs } : {}),
      ...(shardQuotedText !== undefined ? { quotedText: shardQuotedText } : {}),
      ...(routerMeta.hint || routerMeta.directive ? { ...(routerMeta.hint ? { routerReplyHint: routerMeta.hint } : {}), ...(routerMeta.directive ? { routerDirective: routerMeta.directive } : {}) } : {}),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(imagePlan.blocks.length > 0 ? { imageBlocks: imagePlan.blocks } : {}),
      inlineRefs: imagePlan.blocks.length > 0 ? [...imagePlan.numbers.keys()] : [],
      peerTexts: fresh.map((m) => m.text),
      roundNow,
      onOutcome: (s, texts) => {
        spoke = s;
        spokenTexts = texts ?? [];
      },
    });
    advanceSeenSeq(conv.id, maxArrivalSeq(fresh));
    return { spoke, spokenTexts };
  }

  const fallbackWorkerLocks = new Set<string>();
  const groupDirect = createGroupDirectCoordinator({
    socialTracker: groupSocialTracker,
    messages: () => getFish().prompts.messages,
    freeBatchMax: (chatKey) => engageSettingsOf(fishConfig().config, chatKey).freeBatchMax,
    inflightSummary: (chatKey) => inflightHint?.(chatKey) ?? "",
    inFlightLocks: () => workerHostOf?.().inFlightLocks ?? fallbackWorkerLocks,
    now: replayNow,
    runRouter: async (input) => {
      const plan = fishConfig().config.routerReplyHint === true && !input.mustAnswer ? await planRouterPacingForChat(input.chatKey, input.messages, { conversationFor, personaOf: (convKey) => personaOf(mappingKeys.get(convKey) ?? input.chatKey), catchphrasesOf: (persona) => personaCatchphrasesOf(getFish().prompts, persona), recentTextsOf: (convKey) => ledgerOf(convKey).recent.map((entry) => entry.text), shortOpenerProbability: fishConfig().config.shortOpenerProbability, conciseReplyProbability: fishConfig().config.conciseReplyProbability, maxStreak: fishConfig().config.catchphraseMaxStreak, cooledDown: (convKey) => lastGuidedFreePacing.has(convKey) }) : undefined;
      if (plan) pendingRouterPacing.set(input.chatKey, plan);
      const decision = await runGroupRouter({
        ...input,
        ...(fishConfig().config.routerReplyHint === true ? { replyHintEnabled: true } : {}),
        ...(plan ? { styleSignals: formatRouterStyleSignals({ pacing: plan.pacing, catchphrase: plan.catchphrase, catchphrases: plan.catchphrases, messages: input.messages }) } : {}),
        systemPrompt: getFish().prompts.groupRouter,
        candidates: subagentRefsOfChain(resolveRouterModelChain(modelsForChat(input.chatKey))),
        circuit: modelCircuit,
        models,
      });
      if (plan && decision.route !== "speaker") pendingRouterPacing.delete(input.chatKey);
      return decision;
    },
    onRouterUsage: (chatKey, entry) => recordRouterUsage?.(chatKey, entry),
    runSpeaker: async (chatKey, batch, meta) => {
      const burstCtx = pendingBurstMeta.get(chatKey);
      if (burstCtx) {
        return runDirectBurstSpeaker(burstCtx.conv, burstCtx.burst, batch, { hint: meta.replyHint, directive: meta.replyDirective }, meta.referenceMessages);
      }
      const conv = pendingShardConv.get(chatKey) ?? (await conversationFor(chatKey));
      if (meta.mustAnswer && batch.length > 0) {
        const picked = [...batch].reverse().find((m) => m.mentionsBot) ?? batch[batch.length - 1]!, anchor = picked.chatKey ? picked : { ...picked, chatKey };
        return runDirectBurstSpeaker(conv, { chatKey, userId: anchor.userId, lastReceivedAt: Date.now(), anchor, messages: [...batch], mustAnswer: true, quoteFromReply: false }, batch, { hint: meta.replyHint, directive: meta.replyDirective }, meta.referenceMessages);
      }
      return runDirectShardSpeaker(conv, chatKey, batch as EngageShardItem[], { hint: meta.replyHint, directive: meta.replyDirective }, meta.referenceMessages);
    },
    dispatchWorker: async (req) => {
      const host = workerHostOf?.();
      if (!host) {
        return { status: "failed", summary: "", verifiedUrls: [], mediaPaths: [], error: "worker_host_unavailable" };
      }
      const conv = await conversationFor(req.chatKey);
      const addr = parseChatAddress(req.chatKey);
      const origin = req.messages[req.messages.length - 1];
      const isMaster = origin !== undefined && isMasterUserOn(masters, addr?.platform ?? "qq", origin.userId);
      const chatDir = chatSandboxDirOf(req.chatKey) ?? req.chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");
      const coordinator = asyncJobsOf?.();
      // 发起人事实标签：主人由宿主判定后带 [主人] 前缀，普通群友标注 昵称(QQ号)，自主探索无 origin
      const { requester, requesterUserId } = requesterLabelOf(origin, isMaster, getFish().prompts.messages);
      let handle: AsyncJobHandle | undefined;
      if (coordinator) {
        try {
          handle = coordinator.enqueue({
            chatKey: req.chatKey,
            kind: "worker",
            brief: req.task.slice(0, 60),
            ...(origin?.messageId !== undefined ? { originMsgId: origin.messageId } : {}),
            requester,
            ...(requesterUserId !== undefined ? { requesterUserId } : {}),
          });
          routerWorkerHandles.set(req.chatKey, handle);
        } catch {
          // 槽位占用时直接走无 handle 降级执行，不阻塞结果返回
        }
      }
      const outcome = await executeWorkerTurn(
        {
          conversationId: String(conv.id),
          chatKey: req.chatKey,
          chatDir,
          kind: "group",
          ...(addr ? { groupId: addr.id } : {}),
          ...(origin ? { senderId: String(origin.userId) } : {}),
          isMaster,
          deliveryMode: "inject",
          task: req.task,
          jobId: handle?.jobId ?? `router-worker-${Date.now().toString(36)}`,
          drawScopeId: `draw-${handle?.jobId ?? Date.now().toString(36)}`,
          gifAutoCollect: host.gifAutoCollectOf?.(req.chatKey),
          drawEnabled: host.drawEnabledOf?.(),
          screenshotAvailable: host.screenshotAvailable,
          lockAcquired: true,
          ...(req.bypass ? { bypass: req.bypass } : {}),
          ...(handle ? { signal: handle.signal } : {}),
        },
        host,
      );
      const deliveredMedia = outcome.mediaPaths.length > 0
        ? await deliverWorkerProducedMedia({
            chatKey: req.chatKey,
            sandboxDir: chatSandboxRoot(config.sandboxRoot, req.chatKey) ?? config.mediaRoot,
            mediaRoot: config.mediaRoot,
            mediaPaths: outcome.mediaPaths,
            drawDeliveredPaths: new Set(outcome.drawDeliveredPaths),
            secrets: host.extraSecrets,
            enqueue: async (payload) => {
              await getFish().enqueue(conv.id, payload, { recordTranscript: true });
              await drainLoop();
            },
          })
        : { delivered: [], skipped: [] };
      const fishMsgs = getFish().prompts.messages;
      const mediaNote = deliveredMedia.delivered.length > 0
        ? `\n${renderPromptMessage(fishMsgs, "router_worker_media_note", { count: String(deliveredMedia.delivered.length) })}`
        : "";
      const summary = `${outcome.summary || ""}${mediaNote}`.trim();
      return {
        status: outcome.status === "ok" ? "ok" : outcome.status === "aborted" ? "aborted" : "failed",
        summary,
        verifiedUrls: outcome.verifiedUrls,
        mediaPaths: [],
        ...(outcome.error ? { error: outcome.error } : {}),
      };
    },
    onWorkerResult: async (chatKey, result) => {
      const handle = routerWorkerHandles.get(chatKey);
      routerWorkerHandles.delete(chatKey);
      const fishMsgs = getFish().prompts.messages;
      const status = result.status === "ok" ? "ok" : result.status === "aborted" ? "aborted" : "failed";
      const summary =
        result.summary
        || (status === "failed"
          ? renderPromptMessage(fishMsgs, "router_worker_result_failed", { error: result.error ?? "failed" })
          : "");
      if (handle) {
        await handle.settle({
          status,
          summary,
          verifiedUrls: [...result.verifiedUrls],
          mediaPaths: [],
          usage: [],
          ...(result.error ? { error: result.error } : {}),
          steps: 1,
          durationMs: 0,
        });
      }
    },
    runFreeBrowseSpeaker: async (chatKey, gate) => {
      const fish = getFish();
      const conv = await conversationFor(chatKey);
      if (conversationBusy(conv.id)) return;
      const content = renderBrowseOpportunity(fish.prompts.messages, gate.topic);
      console.log(`[鱼缸] ${chatKey} 主动轮提交（browse 门开 -> Speaker）`);
      await submitRound({
        chatKey,
        conv,
        content,
        trigger: { mentionsBot: false, kind: "injection", browseWindow: gate.windowId, browseTopic: gate.topic },
        reply: false,
        entryKind: MEMORY_ENGAGE_KIND,
      });
    },
  });

  async function flushBurst(burst: PendingBurst): Promise<void> {
    const anchor = burst.anchor;
    noteActivity?.(anchor.chatKey);
    const mustAnswer = burst.mustAnswer;
    const conv = (burst.binding as Conversation | undefined) ?? (await conversationFor(anchor.chatKey));
    const convKey = String(conv.id);

    if (compactQueue.isCompacting(conv.id)) {
      console.log(`[鱼缸] ${anchor.chatKey} 会话忙，丢弃待定组 ${burst.messages.length}`);
      await sendBusyReplies(conv, burst.messages.filter((m) => m.mentionsBot).map((m) => m.messageId));
      return;
    }

    if (hasAmbientInFlight(conv.id)) {
      if (!mustAnswer) {
        console.log(`[鱼缸] ${anchor.chatKey} 在途环境轮，丢弃待定组 ${burst.messages.length}`);
        return;
      }
      console.log(`[鱼缸] ${anchor.chatKey} 在途环境轮，@ 轮排队等待`);
      const cleared = await waitAmbientClear(conv.id, ANSWER_WAIT_MS);
      if (!cleared || compactQueue.isCompacting(conv.id) || hasAmbientInFlight(conv.id)) {
        console.log(`[鱼缸] ${anchor.chatKey} @ 轮等待未清，转忙碌语`);
        await sendBusyReplies(conv, burst.messages.filter((m) => m.mentionsBot).map((m) => m.messageId));
        return;
      }
    }

    const preTrack = engageNextOf(anchor.chatKey);
    let preRegistered = false;
    if (preTrack) {
      inFlight.register(conv.id, "answer");
      preRegistered = true;
    }
    try {
      if (isGroupChatKey(anchor.chatKey)) {
        pendingBurstMeta.set(anchor.chatKey, { conv, burst });
        try {
          const outcome = await groupDirect.handleGroupBeat({
            chatKey: anchor.chatKey,
            messages: burst.messages,
            recentContext: (recent.get(anchor.chatKey) ?? []).slice(-(ROUTER_ACTIONABLE_MAX + ROUTER_RECENT_CONTEXT_MAX)),
            mustAnswer,
            speakerSeenSeq: seenSeqOf(conv.id),
          });
          if (outcome.route === "ignore") {
            outcomeSeq += 1;
            lastOutcomeByChat.set(anchor.chatKey, { seq: outcomeSeq, status: "router_ignore", spokeCount: 0, assistantCalls: 0 });
          } else if (outcome.route === "worker") {
            outcomeSeq += 1;
            lastOutcomeByChat.set(anchor.chatKey, { seq: outcomeSeq, status: "router_worker", spokeCount: 0, assistantCalls: 0 });
          }
          return;
        } finally {
          pendingBurstMeta.delete(anchor.chatKey);
        }
      }
      await runDirectBurstSpeaker(conv, burst, burst.messages);
    } finally {
      if (preRegistered) inFlight.release(conv.id, "answer");
      if (notifyIdle !== undefined && !isConversationBusy(convKey)) notifyIdle(anchor.chatKey);
    }
  }

  async function submitBrowseOpportunity(chatKey: string, gate: { windowId: string; topic: string }): Promise<void> {
    const fish = getFish();
    const conv = await conversationFor(chatKey);
    if (conversationBusy(conv.id)) {
      console.log(`[鱼缸] ${chatKey} 主动轮放弃（忙）`);
      return;
    }
    if (isGroupChatKey(chatKey)) {
      await groupDirect.handleFreeBrowse({ chatKey, windowId: gate.windowId, topic: gate.topic });
      return;
    }
    const content = renderBrowseOpportunity(fish.prompts.messages, gate.topic);
    console.log(`[鱼缸] ${chatKey} 主动轮提交（browse 门开）`);
    await submitRound({
      chatKey,
      conv,
      content,
      trigger: { mentionsBot: false, kind: "injection", browseWindow: gate.windowId, browseTopic: gate.topic },
      reply: false,
      entryKind: MEMORY_ENGAGE_KIND,
    });
  }

  function filterRecalledShardItems(
    incoming: readonly EngageShardItem[],
  ): readonly EngageShardItem[] {
    const recalledMessageIds = recallScrubber.recalledMessageIds();
    return incoming.filter(
      (item) => !(item.messageId !== undefined && item.messageId !== null && recalledMessageIds.has(String(item.messageId))),
    );
  }

  async function submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<"skipped" | void> {
    if (items.length === 0) return "skipped";
    const conv = await conversationFor(chatKey);
    const convKey = String(conv.id);
    if (conversationBusy(conv.id)) {
      const held = items.every((item) => collectShard(chatKey, item));
      if (held) console.log(`[鱼缸] ${chatKey} shard 在途退避，并入下一拍`);
      else console.log(`[鱼缸] ${chatKey} shard 退避失败（已关窗），丢弃`);
      return "skipped";
    }
    const preTrack = engageNextOf(chatKey);
    let preRegistered = false;
    if (preTrack) {
      inFlight.register(conv.id, "ambient");
      preRegistered = true;
    }
    try {
      const seenSeq = seenSeqOf(conv.id);
      const incoming = items.filter((m) => m.arrivalSeq === undefined || m.arrivalSeq > seenSeq);
      if (incoming.length === 0) return "skipped";
      const fresh = filterRecalledShardItems(incoming);
      if (fresh.length === 0) return "skipped";
      if (isGroupChatKey(chatKey)) {
        pendingShardConv.set(chatKey, conv);
        try {
          const outcome = await groupDirect.handleGroupBeat({
            chatKey,
            messages: fresh as ChannelMessage[],
            recentContext: (recent.get(chatKey) ?? []).slice(-(ROUTER_ACTIONABLE_MAX + ROUTER_RECENT_CONTEXT_MAX)),
            mustAnswer: false,
            speakerSeenSeq: seenSeq,
          });
          if (outcome.route === "ignore") {
            outcomeSeq += 1;
            lastOutcomeByChat.set(chatKey, { seq: outcomeSeq, status: "router_ignore", spokeCount: 0, assistantCalls: 0 });
            return "skipped";
          }
          if (outcome.route === "worker") {
            outcomeSeq += 1;
            lastOutcomeByChat.set(chatKey, { seq: outcomeSeq, status: "router_worker", spokeCount: 0, assistantCalls: 0 });
            return;
          }
          if (!outcome.spoke) return "skipped";
          return;
        } finally {
          pendingShardConv.delete(chatKey);
        }
      }
      const res = await runDirectShardSpeaker(conv, chatKey, fresh);
      if (!res.spoke) return "skipped";
    } finally {
      if (preRegistered) inFlight.release(conv.id, "ambient");
      if (notifyIdle !== undefined && !isConversationBusy(convKey)) notifyIdle(chatKey);
    }
  }

  return {
    submitRound,
    compactWithGuard,
    flushBurst,
    submitBrowseOpportunity,
    submitShardRound,
    isConversationBusy,
    roundView,
    scrubRecalledMessage: (chatKey, messageId) => {
      recallScrubber.scrub(chatKey, messageId);
      groupDirect.scrubRecalledMessage(chatKey, messageId);
    },
    resetGroupPresence: (chatKey) => {
      groupDirect.reset(chatKey);
    },
    lastRoundOutcomeOf: (chatKey) => lastOutcomeByChat.get(chatKey),
  };
}
