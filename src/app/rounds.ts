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
import { baseChatKey, formatSubjectId, isGroupChatKey, isMasterUser, isPrivateChatKey, platformOfChatKey } from "../channel/address.ts";
import { isReplayModeAllowed, redactReplayText, replayNow } from "./replay-hooks.ts";
import type { ReplayRoundOutcome } from "./replay-control.ts";
import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { orderByArrival } from "../channel/types.ts";
import { gifTagOf, imageTagOf, plainImageTagOf, type ForwardAttachment } from "../channel/model-input.ts";
import { computeImageFingerprintCached } from "../media/image-fingerprint.ts";
import { createGroupPresenceTracker, formatGroupPresenceStatus } from "../channel/group-presence.ts";
import type { EngageShardItem } from "../channel/engage-next.ts";
import { mergeBurstPayload, mergeBypassPayloads, selectBackgroundMessages, withContext, type PendingBurst, type RecentChatMessage } from "../channel/debounce.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import { MEMORY_ENGAGE_KIND, type CompactResult } from "../compact.ts";
import type { RoundKind, RoundTrigger } from "../tools/types.ts";
import { absorbSecrets } from "../egress/absorb.ts";
import { clearSeenLinks, recordSeenLinks } from "../egress/seen-links.ts";
import { hasRecentSentImages, ledgerOf, matchRecentSentImage, recordMemeDryHint } from "../egress/ledger.ts";
import {
  buildExpressionHintLines,
  computeEffectiveStreakLimit,
  detectRhythmHints,
  detectStyleHint,
  isMultiTopicShard,
  latestBeatKeyOf,
  renderMemeDryHint,
  renderPrivateMasterVoiceHint,
  renderRhythmHints,
  renderStreakBrakeHint,
  renderStyleHint,
  shouldHintMasterVoice,
  wrapSystemReminder,
  type StyleRhythmCooldownRecord,
  type StyleRhythmHintCode,
} from "../egress/style-hint.ts";
import { styleTuningOf } from "../fish-config.ts";
import { personaSignatureTokensOf, personaStyleProfileOf, personaTinyTokensOf, renderTemplate } from "../prompt/index.ts";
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
import { isLeakedAmbientPlainText, shouldNudgeZeroEgress } from "../zero-egress-nudge.ts";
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
  rewriteRoundForwardImages,
  SHARD_GIF_MAX_FRAMES,
  SHARD_INLINE_IMAGE_MAX,
} from "../qq/round-images.ts";
import {
  appendConditionalRoundHints,
  appendGroupSelfGateHint,
  applyGroupInjectionGuard,
  assembleRoundContent,
  detectRoundVideoContext,
  prependRoundTimeHint,
  renderBrowseOpportunity,
  renderOpenMessageList,
  renderOpenQuotedText,
  quotedTextOfRound,
  rewriteInlineHintToLookFallback,
  stripInlineImageHintOnly,
  submitContentOf,
} from "../qq/round-input.ts";
import { personaOf } from "../qq/voice-route.ts";
import { modelSupportsImage, resolveThinking } from "../model/config.ts";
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

/**
 * 收集当轮表达式轻推与语音提醒行（群聊返回待包入 `<system-reminder kind="style">` 的干净文本行；
 * 私聊则按概率返回 `[privateHint]`，未知 / 非法 chatKey fail-closed 原样返回）。
 */
function appendExpressionHints(
  chatKey: string,
  convId: string,
  hasWatchedSpeaker: boolean,
  hasMasterSpeaker: boolean,
  existingLines: readonly string[],
  now: number,
  messages: Readonly<Record<string, string | undefined>>,
): string[] {
  const isGroup = isGroupChatKey(chatKey);
  const isPrivate = isPrivateChatKey(chatKey);
  const hasVoiceCapability = (isGroup || isPrivate)
    && registry.forChatKey(chatKey)?.capabilities.voice !== false
    && Boolean(voiceConfigFor(mappingKeys.get(convId) ?? chatKey)?.url);
  if (!isGroup) {
    // 私聊：仅主人在场 + 有语音能力时按概率追加语音提醒；未知 / 非法 chatKey fail-closed 原样返回
    if (!isPrivate || !shouldHintMasterVoice({ hasVoiceCapability, hasMasterSpeaker })) return [...existingLines];
    const privateHint = renderPrivateMasterVoiceHint(messages);
    return privateHint ? [...existingLines, privateHint] : [...existingLines];
  }
  const ledger = ledgerOf(convId);
  const memeCooldownMs = fishConfig().config.memeCooldownMinutes * 60_000;
  const memeDryLine = renderMemeDryHint(messages);
  const lines = buildExpressionHintLines({
    isGroup,
    hasVoiceCapability,
    hasWatchedSpeaker,
    hasMasterSpeaker,
    recent: ledger.recent,
    memeState: {
      lastMemeAt: ledger.lastMemeAt,
      lastMediaMemeAt: ledger.recentMemes?.at(-1)?.at,
      lastReactAt: ledger.lastReact?.at,
      lastHintAt: ledger.lastMemeDryHintAt,
      memeCooldownMs,
    },
    now,
    messages,
  });
  const acc = [...existingLines];
  for (const line of lines) {
    const clean = line.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0).join(" ");
    if (!clean) continue;
    acc.push(clean);
    if (memeDryLine !== undefined && line === memeDryLine) {
      recordMemeDryHint(convId, now);
    }
  }
  return acc;
}

/** @ 轮遇在途 ambient（shard）/ injection 轮的排队上限：超时转 busy_reply，不静默丢。 */
const ANSWER_WAIT_MS = 60_000;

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
  /** 动态风格 / 表达干预行（由宿主统一包进末尾 `<system-reminder kind="style" ...>`，吃满近因效应）。 */
  hostStyleTailLines?: readonly string[];
  /** 本轮完成后的发言结果回调（供 submitShardRound 区分开口 vs [潜水]，决定是否重置主动周期时钟）。 */
  onOutcome?: (spoke: boolean) => void;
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
}

export function appendChatDrawRoundHint(
  content: string,
  opts: {
    enabled: boolean;
    isGroup: boolean;
    isSubagentResult: boolean;
    messages: Readonly<Record<string, string>>;
  },
): string {
  if (!opts.enabled || opts.isSubagentResult) return content;
  const hint = opts.isGroup
    ? opts.messages["chat_draw_group_hint"]
    : opts.messages["chat_draw_private_hint"];
  if (!hint) return content;
  return `${content}\n\n${hint}`;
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
  } = deps;

  /**
   * 事前风格尾注的人格招牌词白名单：直接从当前生效人格的 engage.md frontmatter 读取 `signature_tokens`。
   * 私聊 / 拿不到人格 / 任何异常一律空数组。
   */
  function signatureAllowlistOf(chatKey: string, conv: Conversation): readonly string[] {
    try {
      if (!isGroupChatKey(chatKey)) return [];
      const fish = getFish();
      return personaSignatureTokensOf(fish.prompts, personaOf(mappingKeys.get(String(conv.id)) ?? chatKey));
    } catch {
      return [];
    }
  }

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
  // 群聊旁听存在感（连续潜水 / 连续接话拍数）：单跳自判窗口头消费，切人格时重置
  const presenceTracker = createGroupPresenceTracker();
  // 风格闭环跨拍冷却表（按 baseChatKey 隔离，resetGroupPresence 时同步清理）
  const rhythmTickSeqByChat = new Map<string, number>();
  const lastRhythmHintByChat = new Map<string, Map<StyleRhythmHintCode, StyleRhythmCooldownRecord>>();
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
  const roundGifRefs = new Map<string, readonly string[]>();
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
    gifRefsOf: (roundId) => roundGifRefs.get(roundId),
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
    // 自由旁听拍（ambient）交由 submitShardRound 按实际是否开口返回 void / "skipped" 决定，[潜水] 不重置周期时钟；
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
        silentTag: false,
        assistantCalls: 0,
        ...(error !== undefined ? { error } : {}),
      });
    };
    try {
      await absorbSecrets(conv);

      const timedContent = prependRoundTimeHint(input.content, fish.prompts.messages, input.roundNow);
      // 回注轮（subagent_result）帧里自带结论，四类媒体/链接提示与 GIF 收图提示一律关闭；[外链提示] 仅群聊轮输出
      const isSubagentResult = roundKind === "subagent_result";
      const isGroup = isGroupChatKey(chatKey);
      const hintedContent = appendConditionalRoundHints(timedContent, {
        messages: fish.prompts.messages,
        hasInlineImages: (input.imageBlocks?.length ?? 0) > 0 && !isSubagentResult,
        hasLookImages: input.hasLookImages === true && !isSubagentResult,
        hasVideoAttachments: (input.videoRefs?.length ?? 0) > 0 && !isSubagentResult,
        hasBiliVideoLinks: input.hasBiliVideoLinks === true && !isSubagentResult,
        hasVideoCommentary: input.hasVideoCommentary === true && !isSubagentResult,
        hasOtherExternalLinks: isGroup && input.hasOtherExternalLinks === true && !isSubagentResult,
        hasGifAutoCollect: input.hasGifAutoCollect === true && !isSubagentResult,
      });
      const isFreeGroupBeat =
        isGroup
        && !isSubagentResult
        && trigger.browseWindow === undefined
        && !trigger.mentionsBot
        && (roundKind === "ambient" || (roundKind === "answer" && input.mustAnswer === false));
      const selfGatedContent = isFreeGroupBeat
        ? appendGroupSelfGateHint(hintedContent, fish.prompts.messages)
        : hintedContent;
      let content = isGroup
        ? applyGroupInjectionGuard(selfGatedContent, {
            messages: fish.prompts.messages,
            persona: personaOf(mappingKeys.get(String(conv.id)) ?? chatKey),
          })
        : selfGatedContent;
      // 在途异步任务轻感知（[在途任务]…）：拼在身份锚点之后、只进当轮 user 尾段（保护前缀缓存），任何轮型都叠（回注轮自身也能看到其它在途任务）
      const inflightTail = inflightHint?.(chatKey) ?? "";
      if (inflightTail) content = `${content}\n\n${inflightTail}`;
      content = appendChatDrawRoundHint(content, {
        enabled: chatDrawReadyOf?.(chatKey) === true,
        isGroup,
        isSubagentResult,
        messages: fish.prompts.messages,
      });
      if (input.hostStyleTailLines && input.hostStyleTailLines.length > 0) {
        const nonceMatch = content.match(/<untrusted_group_chat id="([^"]+)">/);
        const styleBlock = wrapSystemReminder(input.hostStyleTailLines, {
          kind: "style",
          ...(nonceMatch?.[1] ? { id: nonceMatch[1] } : {}),
        });
        if (styleBlock) content = `${content}\n\n${styleBlock}`;
      }
      let activeImageBlocks = [...(input.imageBlocks ?? [])];
      let activeSubmitContent = submitContentOf(content, activeImageBlocks);

      const entryKind = input.entryKind ?? MEMORY_INBOUND_KIND;
      let settled: SettledSubmissionRecord | undefined;
      const MAX_MODEL_ATTEMPTS = input.modelAttempts ?? 3;
      const roundSubIds: string[] = [];
      const runSubmission = async (
        mode: "input" | "continue",
        payloadContent: typeof activeSubmitContent,
        recordEntry: boolean,
      ): Promise<{ result: SettledSubmissionRecord; sayCount: number; workingTools: ReadonlySet<string> }> => {
        const submission = mode === "continue"
          ? await conv.submit({ type: "continue" }, ctx)
          : await conv.submit(
              {
                type: "input",
                content: payloadContent,
                entry: recordEntry
                  ? (input.memory !== undefined ? { kind: entryKind, data: input.memory.inbound } : { kind: entryKind })
                  : undefined,
              },
              ctx,
            );
        const subId = String(submission.id);
        roundSubIds.push(subId);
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
        });
        roundConv.set(subId, conv);
        if (input.bypass) bypassOf.set(subId, input.bypass);
        if (input.gifRefs !== undefined && input.gifRefs.length > 0) roundGifRefs.set(subId, input.gifRefs);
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
          roundGifRefs.delete(subId);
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
                : stripInlineImageHintOnly(text),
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
        let leakedPlainText = false;
        if (
          roundKind === "ambient"
          && settled !== undefined
          && settled.status === "done"
          && totalSayCount === 0
          && !reactedBeforeNudge
        ) {
          const view = await conv.context(ctx).catch(() => undefined);
          if (view) {
            outer: for (let i = view.entries.length - 1; i >= 0; i--) {
              const contribs = view.contributions[i] ?? [];
              for (let j = contribs.length - 1; j >= 0; j--) {
                const msg = contribs[j] as { role?: unknown; content?: unknown } | undefined;
                if (msg?.role === "user") break outer;
                if (msg?.role !== "assistant") continue;
                const blocks = Array.isArray(msg.content) ? msg.content : [];
                const text = blocks
                  .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
                  .join("")
                  .trim();
                leakedPlainText = isLeakedAmbientPlainText(text);
                break outer;
              }
            }
          }
        }
        if (settled !== undefined && shouldNudgeZeroEgress({
          roundKind,
          status: settled.status,
          sayCount: totalSayCount,
          workingTools: lastWorkingTools,
          alreadyNudged: false,
          mustAnswer: input.mustAnswer ?? (isGroupChatKey(chatKey) ? trigger.mentionsBot : true),
          leakedPlainText,
          reacted: reactedBeforeNudge,
        })) {
          const nudgeText = roundKind === "ambient"
            ? fish.prompts.messages["zero_egress_nudge_ambient"]
            : fish.prompts.messages["zero_egress_nudge"];
          if (nudgeText) {
            console.log(`[鱼缸] ${chatKey} 零出口轮（${roundKind}）：模型没调 say_*，提醒补跑 1 次`);
            const nudgeRun = await runSubmission("input", submitContentOf(nudgeText, []), false);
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
          console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
        } else {
          console.log(`[鱼缸] ${chatKey} 失败轮换页未执行：${compacted.reason ?? "skipped"} entries=${compacted.entries ?? "-"} chars=${compacted.chars ?? "-"} tokens=${compacted.tokens ?? "-"}`);
        }
        recordOutcome(finalStatus, redactReplayText(why));
        return finalStatus;
      }

      await drainLoop();

      const spoken = spokenTexts.length > 0;
      let reactedInRound = false;
      if (isGroup && roundKind !== "worker") {
        reactedInRound = ledgerOf(convKey).lastReact !== reactBefore;
        const spoke = spoken || reactedInRound;
        input.onOutcome?.(spoke);
        if (roundKind === "ambient" || roundKind === "answer" || spoke) {
          presenceTracker.recordOutcome(chatKey, spoken ? "spoke" : reactedInRound ? "reacted" : "skipped");
        }
      }
      const spokeAny = spoken || reactedInRound;

      const spent = await fish.harness.snapshot(UsageDoc, conv.id, ctx);
      const delta = usage.append(chatKey, sumUsage(spent), Date.now(), String(conv.id));
      if (delta) {
        console.log(`[鱼缸] ${chatKey} +${delta.total} tokens / ${delta.cost}`);
      }

      const afterCtxView = beforeCtxCount === undefined ? undefined : await conv.context(ctx).catch(() => undefined);
      let assistantCalls = 0;
      let silentTag = false;
      if (afterCtxView && beforeCtxCount !== undefined) {
        for (let i = beforeCtxCount; i < afterCtxView.entries.length; i++) {
          const contribs = afterCtxView.contributions[i] ?? [];
          for (const rawMsg of contribs) {
            const msg = rawMsg as { role?: unknown; content?: unknown } | undefined;
            if (msg?.role !== "assistant") continue;
            assistantCalls += 1;
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            const text = blocks
              .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
              .join("")
              .trim();
            if (!spokeAny && text === "[潜水]") silentTag = true;
          }
        }
      }
      outcomeSeq += 1;
      lastOutcomeByChat.set(chatKey, {
        seq: outcomeSeq,
        status: settled.status,
        spokeCount: spokenTexts.length,
        silentTag,
        assistantCalls,
      });

      const compacted = await compactWithGuard(conv, false, chatKey);
      if (compacted.compacted) {
        console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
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

  async function compactWithGuard(conv: Conversation, force = false, chatKey = ""): Promise<CompactResult> {
    const fish = getFish();
    try {
      return await compactQueue.enqueue(conv.id, force, async () => {
        const result = await fish.compact(conv, force);
        if (result.fallback) {
          const tpl = fish.prompts.messages["compact_fallback_log"] ?? "";
          const reason = result.detail ?? "";
          console.error(`[鱼缸] ${tpl ? renderTemplate(tpl, { chatKey, reason }) : `换页摘要失败 ${reason}`}`);
        }
        return result;
      });
    } finally {
      // 独立 `/压缩` 路径：换页期间到达的私聊积压与回注只会排队（换页中判忙），换页结束（含抛错）且会话已空闲时必须在这里唤醒出队；
      // 轮末自动换页仍在 submitRound 的 activeSubmitRounds 计数内（判忙），由其 finally 统一唤醒，这里不会重复。
      if (notifyIdle !== undefined && !isConversationBusy(conv.id)) notifyIdle(chatKey);
    }
  }

  async function flushBurst(burst: PendingBurst): Promise<void> {
    const fish = getFish();
    const anchor = burst.anchor;
    // @ 组到达即群聊活跃：顺手重置 engage 静默自主计时（经 deps 回调通知，无环依赖）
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
      const engageSettings = engageSettingsOf(fishConfig().config, anchor.chatKey);
      const recentBucket = (recent.get(anchor.chatKey) ?? []).slice();
      const senderHistory = recentBySender.get(senderHistoryKey(anchor.chatKey, anchor.userId))?.slice();
      const seenSeq = seenSeqOf(conv.id);
      const background = selectBackgroundMessages(anchor, recentBucket, burst.messages, {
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
      const plan = await planRoundImages(
        anchor,
        burst.messages,
        config.mediaRoot,
        // inline 与否按该群生效的 main / vision 比对（models.byGroup）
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
      // 视频 / 链接语境从结构化消息按到达顺序判定（背景未读 + 本组），绝不拿 roundContext.seen（渲染正文）去猜：
      // 同人先发 B 站视频、紧接着评论一句，两条紧邻才算「在聊这个视频」
      // 背景行不渲染被引正文（withContext 只给「回复了谁」标签，见 debounce.ts）：判语境前剥掉背景行的 quoted，
      // 否则会声称「本轮含 B 站视频链接」而模型根本看不到那个链接（F-e66afccda5b0）
      const videoCtx = detectRoundVideoContext(
        orderByArrival([...background.map(({ quoted: _quoted, ...rest }) => rest), ...burst.messages]),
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
        watched: (userId) => watchedByChat.get(baseChatKey(anchor.chatKey))?.has(String(userId)) === true,
        now: roundNow,
        ...(isGroupChatKey(anchor.chatKey)
          ? {
              groupWindow: {
                persona: personaOf(mappingKeys.get(String(conv.id)) ?? anchor.chatKey),
                status: formatGroupPresenceStatus(presenceTracker.snapshot(anchor.chatKey), { mentionsBot: burst.mustAnswer }),
              },
            }
          : {}),
      });
      let recentForward: ForwardAttachment | undefined;
      if (registry.forChatKey(anchor.chatKey)?.capabilities.forward
        && burst.messages.some((m) => m.mentionsBot && /合集|转发/.test(m.text))) {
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

      const payload = mergeBurstPayload(burst.messages);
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
        burst.messages.flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
      ) || memoryInbound.text;
      const semanticText = buildSemanticRecallQuery(
        [rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text), anchor.quoted?.text],
        burst.messages
          .filter((m) => m !== anchor)
          .flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
      );
      const [memoryHint, enrichHints] = await Promise.all([
        fish.recallMemoryHint(conv.id, { speakers, text: recallText, semanticText }),
        enrichRound({
          kind: "burst",
          chatKey: anchor.chatKey,
          conversationId: String(conv.id),
          texts: burst.messages.flatMap((m) => [m.text, m.quoted?.text]),
        }),
      ]);
      const baseContent = assembleRoundContent(roundContext.content, {
        ...(recentForward ? { recentForward } : {}),
        tags: plan.tags,
        ...(enrichHints.length > 0 ? { slangHint: enrichHints.join("\n\n") } : {}),
        ...(memoryHint ? { memoryHint } : {}),
        lookHint: plan.lookHint,
      }, fish.prompts.messages);
      const now = roundNow;
      const convId = String(conv.id);
      const actualPlatform = platformOfChatKey(anchor.chatKey);
      const hasWatchedSpeaker = burst.messages.some((m) =>
        !(actualPlatform !== undefined && isMasterUser(masters, actualPlatform, m.userId))
        && watchedByChat.get(baseChatKey(anchor.chatKey))?.has(String(m.userId)) === true,
      );
      const hasMasterSpeaker = burst.messages.some((m) => actualPlatform !== undefined && isMasterUser(masters, actualPlatform, m.userId));
      const allowSignatureTokens = isGroupChatKey(anchor.chatKey) ? signatureAllowlistOf(anchor.chatKey, conv) : [];
      const recentLedger = ledgerOf(convId).recent;
      const styleHint = isGroupChatKey(anchor.chatKey)
        ? detectStyleHint(recentLedger, now, { allowSignatureTokens })
        : null;
      const styleLine = styleHint ? renderStyleHint(styleHint, fish.prompts.messages) : undefined;
      const answerPersona = personaOf(mappingKeys.get(String(conv.id)) ?? anchor.chatKey);
      const styleProfile = isGroupChatKey(anchor.chatKey)
        ? personaStyleProfileOf(fish.prompts, answerPersona)
        : undefined;
      const tinyTokens = isGroupChatKey(anchor.chatKey)
        ? personaTinyTokensOf(fish.prompts, answerPersona)
        : [];
      const answerIsGroup = isGroupChatKey(anchor.chatKey);
      const answerBaseKey = baseChatKey(anchor.chatKey);
      const answerActiveMain = answerIsGroup ? effectiveMainForChat(anchor.chatKey) : undefined;
      const answerStyleTuning = answerActiveMain
        ? styleTuningOf(fishConfig().config.style, answerActiveMain.providerId, answerActiveMain.modelId)
        : undefined;
      const answerStreakLimit = computeEffectiveStreakLimit(styleProfile?.streakLimit, answerStyleTuning?.streakOffset);
      const hostStyleLines: string[] = [];
      if (styleLine) hostStyleLines.push(styleLine);
      let streakBraked = false;
      let streakLine: string | undefined;
      if (answerIsGroup) {
        const tickSeq = (rhythmTickSeqByChat.get(answerBaseKey) ?? 0) + 1;
        rhythmTickSeqByChat.set(answerBaseKey, tickSeq);
        if (isGroupChatKey(anchor.chatKey) && !burst.mustAnswer) {
          streakLine = renderStreakBrakeHint(presenceTracker.snapshot(anchor.chatKey).consecutiveSpeaks, fish.prompts.messages, answerStreakLimit);
        }
        if (streakLine !== undefined) {
          hostStyleLines.push(streakLine);
        } else {
          let lastHints = lastRhythmHintByChat.get(answerBaseKey);
          if (!lastHints) {
            lastHints = new Map();
            lastRhythmHintByChat.set(answerBaseKey, lastHints);
          }
          const rhythmHints = detectRhythmHints(recentLedger, now, {
            allowSignatureTokens,
            tinyTokens,
            burstBrake: answerStyleTuning?.burstBrake,
            skipLengthHints: burst.mustAnswer,
            cooldown: { tickSeq, cooldownTicks: answerStyleTuning?.rhythmCooldownTicks ?? 2, lastHints },
            ...(styleProfile ? {
              targets: {
                tinyRatio: styleProfile.tinyRatio,
                shortRatio: styleProfile.shortRatio,
                multiMsgRatio: styleProfile.multiMsgRatio,
                ...(styleProfile.signatureRatio !== undefined ? { signatureRatio: styleProfile.signatureRatio } : {}),
                ...(styleProfile.energyRatio !== undefined ? { energyRatio: styleProfile.energyRatio } : {}),
              },
            } : {}),
          });
          const beatKey = latestBeatKeyOf(recentLedger, now);
          for (const h of rhythmHints) lastHints.set(h.code, { tickSeq, ...(beatKey !== undefined ? { lastBeatKey: beatKey } : {}) });
          hostStyleLines.push(...renderRhythmHints(rhythmHints, fish.prompts.messages, { tinyTokens }));
        }
      }
      streakBraked = streakLine !== undefined;
      // 命中连说软刹的那一拍只保留刹车尾注：不同段并发「优先 [潜水]」与「优先配表情/语音」，也不空耗 recordMemeDryHint
      const hostStyleTailLines = streakBraked ? hostStyleLines : appendExpressionHints(
        anchor.chatKey,
        convId,
        hasWatchedSpeaker,
        hasMasterSpeaker,
        hostStyleLines,
        now,
        fish.prompts.messages,
      );
      const content = baseContent;

      const quotedText = quotedTextOfRound(burst.messages);
      await submitRound({
        chatKey: anchor.chatKey,
        conv,
        content,
        ...(hostStyleTailLines.length > 0 ? { hostStyleTailLines } : {}),
        trigger: { messageId: anchor.messageId, mentionsBot: burst.mustAnswer, userId: anchor.userId, kind: "answer" },
        mustAnswer: burst.mustAnswer,
        reply: burst.quoteFromReply,
        quoteIds: quoteIdsOf(roundContext.seen),
        videoRefs: roundContext.seen.flatMap((line) => line.videoRefs ?? []),
        ...(plan.gifFrames.size > 0 ? { gifRefs: [...plan.gifFrames.keys()] } : {}),
        ...(plan.verifiedRefs.length > 0 ? { mediaRefs: plan.verifiedRefs } : {}),
        ...(quotedText !== undefined ? { quotedText } : {}),
        ...(payload !== undefined ? { bypass: payload } : {}),
        ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
        ...(plan.lookHint ? { hasLookImages: true } : {}),
        inlineRefs: plan.blocks.length > 0 ? [...plan.numbers.keys()] : [],
        ...(videoCtx.hasBiliLinks ? { hasBiliVideoLinks: true } : {}),
        ...(videoCtx.hasSameSenderCommentary ? { hasVideoCommentary: true } : {}),
        ...(videoCtx.hasOtherExternalLinks ? { hasOtherExternalLinks: true } : {}),
        memory: { inbound: memoryInbound, speakers },
        roundNow,
      });
      // 只按本轮实际覆盖的最大 arrivalSeq（burst 本体 + 注入背景）推进水位：
      // 更早被 answerContextSize 截断的旧消息序号更小，已自动落在水位之下；
      // 严禁在 await submitRound 之后再去读最新 recent，否则推理期间新到达的群消息会被误标已读、下一拍静默吞掉。
      advanceSeenSeq(conv.id, maxArrivalSeq([...burst.messages, ...roundContext.seen]));
    } finally {
      if (preRegistered) inFlight.release(conv.id, "answer");
      // 空闲通知必须放在预登记释放之后：submitRound 内层 finally 跑到这里时 preRegistered 仍占 inFlight
      // （引用计数为 1）而跳过了 notifyIdle，外层释放后若不再补一次，异步回注会一直滞留到下一条群消息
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

  /**
   * 自由拍撤回过滤（外置 planner 已移除，本拍直通主鱼自判）：保留 recallScrubber 二次过滤，确保被撤回消息不进模型。
   */
  function filterRecalledShardItems(
    incoming: readonly EngageShardItem[],
  ): readonly EngageShardItem[] {
    const recalledMessageIds = recallScrubber.recalledMessageIds();
    return incoming.filter(
      (item) => !(item.messageId !== undefined && item.messageId !== null && recalledMessageIds.has(String(item.messageId))),
    );
  }

  async function submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<"skipped" | void> {
    const fish = getFish();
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
      // look 兜底判定与 planRoundImages 同口径：非内联模式下，直发非 GIF 图或被引图没有编号（看不了）才需要 look；
      // 直发 GIF 有静默收图轮负责，不出 look 提示（与 answer 轮一致）；inline 模式下 look 直接附图块，同样不需要 look 提示
      const hasLookImages = !inline && fresh.some((item) =>
        [...item.text.matchAll(IMAGE_REF_PATTERN)].some((match) => {
          const ref = match[1] ?? "";
          return ref !== "" && !ref.toLowerCase().endsWith(".gif") && !imagePlan.numbers.has(ref);
        }) || (item.quoted?.images ?? []).some((ref) => ref !== "" && !imagePlan.numbers.has(ref)),
      );
      // 视频 / 链接语境从本拍结构化消息判定（不解析渲染后的正文，群友手打标签 / 裸域名无法伪触发）
      const videoCtx = detectRoundVideoContext(fresh);
      const collectHint = fishConfig().config.gifAutoCollect ? (fish.prompts.messages["image_gif_collect_hint"] ?? "") : "";
      let hasGifAutoCollect = false;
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
                if (collectHint.length > 0) {
                  tag = `${tag}${collectHint}`;
                  hasGifAutoCollect = true;
                }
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
      const list = renderOpenMessageList(renderFresh, fish.prompts.messages,
        (userId) => shardPlatform !== undefined && isMasterUser(masters, shardPlatform, userId),
        (userId) => watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
        {
          referenceNow: roundNow,
          groupWindow: {
            persona: personaOf(mappingKeys.get(String(conv.id)) ?? chatKey),
            status: formatGroupPresenceStatus(presenceTracker.snapshot(chatKey)),
          },
        },
      );
      const quoted = renderOpenQuotedText(
        fresh,
        fish.prompts.messages,
        imagePlan.numbers,
        imagePlan.gifFrames,
        imagePlan.sameSentByRef,
      );
      const shardQuotedText = quotedTextOfRound(fresh);
      const sections = [list];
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
      if (hasLookImages) sections.push(fish.prompts.messages["image_look_hint"] ?? "");
      // 策略附注与事前动态风格尾注：经 hostStyleTailLines 统一包进绝对末尾的 `<system-reminder kind="style">`，
      // 0 额外 LLM 往返，compact / 剖面摘要整块剥离、prompt-guard 防伪。
      const now = roundNow;
      const convId = String(conv.id);
      const hasWatchedSpeaker = fresh.some((item) =>
        !(shardPlatform !== undefined && isMasterUser(masters, shardPlatform, item.userId))
        && watchedByChat.get(baseChatKey(chatKey))?.has(String(item.userId)) === true,
      );
      const hasMasterSpeaker = fresh.some((item) => shardPlatform !== undefined && isMasterUser(masters, shardPlatform, item.userId));
      const allowSignatureTokens = isGroupChatKey(chatKey) ? signatureAllowlistOf(chatKey, conv) : [];
      const recentLedger = ledgerOf(convId).recent;
      const styleHint = isGroupChatKey(chatKey)
        ? detectStyleHint(recentLedger, now, { allowSignatureTokens })
        : null;
      const styleLine = styleHint ? renderStyleHint(styleHint, fish.prompts.messages) : undefined;
      const shardPersona = personaOf(mappingKeys.get(String(conv.id)) ?? chatKey);
      const styleProfile = isGroupChatKey(chatKey)
        ? personaStyleProfileOf(fish.prompts, shardPersona)
        : undefined;
      const tinyTokens = isGroupChatKey(chatKey)
        ? personaTinyTokensOf(fish.prompts, shardPersona)
        : [];
      const shardIsGroup = isGroupChatKey(chatKey);
      const shardBaseKey = baseChatKey(chatKey);
      const shardActiveMain = shardIsGroup ? effectiveMainForChat(chatKey) : undefined;
      const shardStyleTuning = shardActiveMain
        ? styleTuningOf(fishConfig().config.style, shardActiveMain.providerId, shardActiveMain.modelId)
        : undefined;
      const shardStreakLimit = computeEffectiveStreakLimit(styleProfile?.streakLimit, shardStyleTuning?.streakOffset);
      const hostStyleLines: string[] = [];
      if (styleLine) hostStyleLines.push(styleLine);
      let streakBraked = false;
      if (shardIsGroup) {
        const tickSeq = (rhythmTickSeqByChat.get(shardBaseKey) ?? 0) + 1;
        rhythmTickSeqByChat.set(shardBaseKey, tickSeq);
        const streakLine = renderStreakBrakeHint(presenceTracker.snapshot(chatKey).consecutiveSpeaks, fish.prompts.messages, shardStreakLimit);
        streakBraked = streakLine !== undefined;
        if (streakBraked) {
          hostStyleLines.push(streakLine!);
        } else {
          let lastHints = lastRhythmHintByChat.get(shardBaseKey);
          if (!lastHints) {
            lastHints = new Map();
            lastRhythmHintByChat.set(shardBaseKey, lastHints);
          }
          const rhythmHints = detectRhythmHints(recentLedger, now, {
            allowSignatureTokens,
            tinyTokens,
            burstBrake: shardStyleTuning?.burstBrake,
            cooldown: { tickSeq, cooldownTicks: shardStyleTuning?.rhythmCooldownTicks ?? 2, lastHints },
            ...(styleProfile ? {
              targets: {
                tinyRatio: styleProfile.tinyRatio,
                shortRatio: styleProfile.shortRatio,
                multiMsgRatio: styleProfile.multiMsgRatio,
                ...(styleProfile.signatureRatio !== undefined ? { signatureRatio: styleProfile.signatureRatio } : {}),
                ...(styleProfile.energyRatio !== undefined ? { energyRatio: styleProfile.energyRatio } : {}),
              },
            } : {}),
          });
          const beatKey = latestBeatKeyOf(recentLedger, now);
          for (const h of rhythmHints) lastHints.set(h.code, { tickSeq, ...(beatKey !== undefined ? { lastBeatKey: beatKey } : {}) });
          hostStyleLines.push(...renderRhythmHints(rhythmHints, fish.prompts.messages, { tinyTokens }));
        }
        if (isMultiTopicShard(fresh) && fish.prompts.messages["engage_policy_multi_topic"]) {
          hostStyleLines.push(fish.prompts.messages["engage_policy_multi_topic"]!);
        }
      }
      const hostStyleTailLines = streakBraked ? hostStyleLines : appendExpressionHints(
        chatKey,
        convId,
        hasWatchedSpeaker,
        hasMasterSpeaker,
        hostStyleLines,
        now,
        fish.prompts.messages,
      );
      const content = sections.filter((s) => s.length > 0).join("\n\n");
      // 整拍多条分片各自带的 pos: / neg: 段同类逗号合并（只取最后一条会丢掉前面分片的直通词）
      const payload = mergeBypassPayloads(fresh.map((item) => (item as EngageShardItem).payload));
      let spokeInShard = false;
      await submitRound({
        chatKey,
        conv,
        content,
        ...(hostStyleTailLines.length > 0 ? { hostStyleTailLines } : {}),
        trigger: {
          mentionsBot: false,
          kind: "ambient",
        },
        reply: false,
        entryKind: MEMORY_ENGAGE_KIND,
        quoteIds: quoteIdsOf(fresh),
        videoRefs: fresh.flatMap((line) => line.videoRefs ?? []),
        ...(hasGifAutoCollect ? { hasGifAutoCollect: true } : {}),
        ...(hasLookImages ? { hasLookImages: true } : {}),
        ...(videoCtx.hasBiliLinks ? { hasBiliVideoLinks: true } : {}),
        ...(videoCtx.hasSameSenderCommentary ? { hasVideoCommentary: true } : {}),
        ...(videoCtx.hasOtherExternalLinks ? { hasOtherExternalLinks: true } : {}),
        ...(imagePlan.gifFrames.size > 0 ? { gifRefs: [...imagePlan.gifFrames.keys()] } : {}),
        ...(imagePlan.verifiedRefs.length > 0 ? { mediaRefs: imagePlan.verifiedRefs } : {}),
        ...(shardQuotedText !== undefined ? { quotedText: shardQuotedText } : {}),
        ...(payload !== undefined ? { bypass: payload } : {}),
        ...(imagePlan.blocks.length > 0 ? { imageBlocks: imagePlan.blocks } : {}),
        inlineRefs: imagePlan.blocks.length > 0 ? [...imagePlan.numbers.keys()] : [],
        peerTexts: fresh.map((m) => m.text),
        roundNow,
        onOutcome: (spoke) => { spokeInShard = spoke; },
      });
      // 只按本拍实际提交的 fresh 末条推进水位（更早因 freeBatchMax 丢弃的旧消息序号更小，已自动落在水位之下）；
      // 严禁在 await submitRound 之后再去读最新 recent，否则推理期间新到达的群消息会被误标已读、下一拍静默吞掉。
      advanceSeenSeq(conv.id, maxArrivalSeq(fresh));
      // 自由拍未开口（[潜水]）返回 "skipped"：保留主动周期时钟、不因零星消息饿死，同时受冷场闸防热聊插队
      if (!spokeInShard) return "skipped";
    } finally {
      if (preRegistered) inFlight.release(conv.id, "ambient");
      // 与 flushBurst 同理：预登记释后才能判定真正空闲，此处必须补 notifyIdle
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
    scrubRecalledMessage: recallScrubber.scrub,
    resetGroupPresence: (chatKey) => {
      presenceTracker.reset(chatKey);
      const bk = baseChatKey(chatKey);
      rhythmTickSeqByChat.delete(bk);
      lastRhythmHintByChat.delete(bk);
    },
    lastRoundOutcomeOf: (chatKey) => lastOutcomeByChat.get(chatKey),
  };
}
