/**
 * 鱼缸的运行时装配与实现（2026-11-05 从 src/index.ts 原样搬出）。
 *
 * src/index.ts 只剩注册：消息链、debounce flush、启动/退出钩子都从这里导出，
 * 入口按顺序接线。这里仍是同一个进程级单例（config / onebot / fish / 内存状态），
 * 后续可以按域继续拆（news / commands / rounds / inbound / lifecycle），
 * 拆的时候保持导出面不变即可。
 *
 *   群消息 → 规则闸/打分闸 → conversation.submit() → agent loop
 *                                                      ├── thinking/正文/tool  ✗ 不出境
 *                                                      └── say_* / react / look
 *                                                            → 硬校验 → QQ
 *
 * 模型的正文、思考、tool 调用文本都不在这条链上。
 */
import { mkdirSync, existsSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AUTH_PATH, DATA_HOME, MEDIA_ROOT, MEMORY_VECTORS_PATH, PROMPT_ROOT, REPO_ROOT, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH, WORKSPACE_ROOT } from "../paths.ts";
import { assertModelExists, addFishProvider, createFishModels } from "../model/models.ts";
import { describeModel, loadFishModels, resolveThinking, thinkingOffWarning } from "../model/config.ts";
import { cleanupStaleVideoTemps } from "../tools/video/tool.ts";
import { isLookDisabled } from "../tools/look/tool.ts";
import { LocalDrawSessionStore } from "../tools/draw/local-llm.ts";
import { scrubRecentMessageFromMaps } from "../commands/draw.ts";
import { createCommandHandler, type CommandBypass, type CommandHandler } from "../commands/index.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ConversationBusy, type Conversation, type ConversationId, type EntryId, type SettledSubmissionRecord } from "@earendil-works/pi-durable";
import { openFish, type Fish, type GroupProfile } from "../harness.ts";
import { OneBot } from "../qq/onebot.ts";
import {
  baseChatKey,
  formatChatKey,
  formatSubjectId,
  hasAnyMaster,
  isGroupChatKey,
  isMasterPrivateChat,
  isMasterUser,
  isMasterUserOn,
  normalizeMasters,
  parseChatAddress,
  platformOfChatKey,
  type MasterMap,
  type PlatformId,
} from "../channel/address.ts";
import { orderByArrival, createSendFailure, isChannelSendFailure, type ChannelMessage } from "../channel/types.ts";
import { buildAdapterRegistry } from "./adapters.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import { createWeChatAdapter } from "../adapters/wechat/index.ts";
import { createIlinkTransport } from "../adapters/wechat/ilink-transport.ts";
import { IlinkClient } from "../adapters/wechat/ilink-client.ts";
import { IlinkStateStore } from "../adapters/wechat/ilink-state.ts";
import { DEFAULT_PERSONA_NAME, personaOf, pickVoice } from "../qq/voice-route.ts";
import { createGate, type GateDecision, type GroupsByPlatform } from "../channel/gate.ts";
import { isCurfewAt } from "../channel/curfew.ts";
import { gifTagOf, imageTagOf, mentionTargetsOf, type ForwardAttachment, type ModelMessage } from "../channel/model-input.ts";
import { engageGroupsIncludes, createEngageNext, type EngageShardItem } from "../channel/engage-next.ts";
import { engageModeOf } from "../channel/engage-mode.ts";
import {
  createDebouncer,
  selectBackgroundMessages,
  withContext,
  DEBOUNCE_WINDOW_MS,
  lastPayload,
  type BurstMessage,
  type PendingBurst,
  type RecentChatMessage,
} from "../channel/debounce.ts";
import { replaceWatched, type WatchedMap } from "../qq/watch-state.ts";
import { MEMORY_ENGAGE_KIND, type CompactResult } from "../compact.ts";
import type { TtsConfig } from "../tts.ts";
import { makeReminderTask } from "../tools/remind/task.ts";
import type { RoundKind, RoundTrigger } from "../tools/types.ts";
import { setLookDisabled } from "../tools/look/tool.ts";
import { clearMemeImportRound } from "../tools/meme_import/shared.ts";
import { absorbSecrets } from "../egress/absorb.ts";
import { createChatlog } from "../records/chatlog.ts";
import { localDay } from "../records/usage.ts";
import { weeklyStatsAsync, renderWeekly } from "../records/stats.ts";
import { createUsageLedger, sumUsage, type UsageSnapshot } from "../records/usage.ts";
import { bypassAllowed, splitBypass, BYPASS_RE, PBYPASS_RE } from "../qq/bypass.ts";
import { ChatsDoc, OutboxDoc, WatchDoc } from "../store.ts";
import { renderTemplate } from "../prompt/index.ts";
import { MEMORY_INBOUND_KIND, buildRecallQueryText, buildShardRecallScope, findPendingSelection, fingerprintPatch, type MemoryApprovalPreparation, type MemoryInbound, publicizePatch } from "../memory/index.ts";
import { compactTokenLimitOf, createConfigLoader, engageSettingsOf } from "../fish-config.ts";
import { UsageDoc } from "@earendil-works/pi-durable";
// —— 外部信息源基础设施（docs/plans/2026-11-02-external-ammo.md；2026-11-04 模型输入计划 T3）——
// B 站弹药管线（worker 逛轮 / 空库补货 / 手动逛轮 / 全局分享挂点）已停用：旧源码
// （external/scheduler、external/ammo-store、ammo_list / ammo_submit 工具包、say-shared 的
// ammoId 链）保留作兼容，本文件不再接线。仍在的外部管线只有新闻播报（E7）：第二个
// scheduler 实例（news.at 时点，幂等账是 fish.news_runs，不写 external_jobs）。频控客户端见
// src/external/bili-client.ts（仍 active 的 video 工具共用，每日预算改由 video.dailyBudget 灌入），
// 不可信文本清洗见 src/external/sanitize.ts，新闻取料客户端见 src/external/news-client.ts，
// 视频浏览门与 viewed 登记见 src/external/video-browse.ts。
import { createScheduler, jobsHandleOf, nodeTimers, type Scheduler } from "../external/scheduler.ts";
import { resolveGeminiSearchConfig } from "../external/x-search.ts";
import { SlangStore } from "../slang/store.ts";
import {
  addEmbedUsage,
  addLlmUsage,
  appendSlangSyncLog,
  createEmptyTokenSummary,
  formatSyncLogLine,
  type SlangSyncLogRecord,
} from "../slang/sync-log.ts";
import { createEmbeddingClient, type EmbeddingClient, type EmbeddingUsageEvent } from "../slang/embed.ts";
import { retrieveSlang } from "../slang/retrieve.ts";
import { createSlangFeedbackTracker, type SlangFeedbackTracker } from "../slang/feedback.ts";
import { runSlangSync, type SlangSyncReport } from "../slang/etl.ts";
import { createNewsClient, type NewsTopicFeed } from "../external/news-client.ts";
import { getBiliClient } from "../external/bili-client.ts";
import { clearViewedVideos } from "../external/video-browse.ts";
import { clearSeenLinks, recordSeenLinks } from "../egress/seen-links.ts";
import { shouldSendWorkingReceipt } from "../working-receipt.ts";
import { shouldNudgeZeroEgress } from "../zero-egress-nudge.ts";
import {
  canContinueOnEntry,
  retrySubmissionMode,
  shouldFallbackContinueToInput,
  stripRoundImages,
} from "../round-image-strip.ts";
import { createInFlightTracker, shouldRetryRoundAttempt } from "../round-guard.ts";
import { runDrawRemote } from "../media/draw-remote/index.ts";
import type { Middleware } from "./app.ts";
import {
  cleanupExpiredMedia,
  createCompactQueue,
  createSentStore,
  readJsonSafe,
  writeJsonAtomic,
} from "./runtime-helpers.ts";
import {
  planInlineImages,
  planPrivateRoundImages,
  planRoundImages,
  rewriteRoundForwardImages,
  SHARD_GIF_MAX_FRAMES,
  SHARD_INLINE_IMAGE_MAX,
} from "../qq/round-images.ts";
import { SlangPreMatcher, formatSlangPreMatchHint } from "../slang/prematch.ts";
import { assembleRoundContent, backgroundTextOf, renderBrowseOpportunity, renderOpenMessageList, renderOpenQuotedText, submitContentOf } from "../qq/round-input.ts";
import { buildNewsCandidateInput, renderNewsBroadcast, validateNewsDigest, type NewsCandidateInput, type NewsDigest } from "../external/news-broadcast.ts";
import { createNewsJob, type NewsJob } from "../external/news-job.ts";
import { createNewsFreeze, NewsFrozenError, splitNewsBurst } from "../external/news-freeze.ts";
import { createNewsRunStore, isCompleteNewsRun, newsRunKeyOf, type NewsRunStore } from "../external/news-runs.ts";

import { createNewsModule, NewsDeadlineError } from "../external/news-runtime.ts";
import { createMemoryPublicizer } from "../memory/approval.ts";
import { createWeeklyModule } from "../records/weekly.ts";
import { createSlangModule, tryOpenSlangStore } from "../slang/runtime.ts";
import { createBootRuntime } from "./boot.ts";
import { createRuntimeRegistry } from "./module.ts";
import {
  anyAdapterConnected,
  applyWatched,
  browserModel,
  chatKeys,
  chatlog,
  compactQueue,
  config,
  conversationBusy,
  conversationDrainable,
  conversations,
  conversationLoading,
  ctx,
  drainLoop,
  drainableConversationIds,
  drawRemoteAbort,
  drawStageTextOf,
  drawerModel,
  engageChatKeys,
  engageNextOf,
  fishConfig,
  getFish,
  groupsByPlatform,
  hasAmbientInFlight,
  hasFish,
  HOME,
  inFlight,
  inlineVisionOn,
  isAuthorizedChatSource,
  mainModel,
  mappingKeys,
  masters,
  memoryTextOf,
  models,
  modelSelection,
  nameToQq,
  onebot,
  platformConnected,
  qqGroupAllowed,
  rawMemoryText,
  readAuthKey,
  recent,
  recentBySender,
  recentCap,
  registry,
  rememberBySender,
  runtimeFish,
  scrubRecentMessage,
  senderHistoryKey,
  sentStore,
  setFish,
  usage,
  visionFallbackModel,
  visionModel,
  voiceConfigFor,
  waitAmbientClear,
  watchedByChat,
  workingTextOf,
} from "./state.ts";
import { createSessionResolver } from "./sessions.ts";
import { IMAGE_REF_PATTERN } from "../qq/round-images.ts";

export {
  conversationBusy,
  isAuthorizedChatSource,
  NewsDeadlineError,
  onebot,
  recent,
  recentBySender,
  runtimeFish,
  senderHistoryKey,
  tryOpenSlangStore,
};

export const runtimeRegistry = createRuntimeRegistry();

// ── 已读标记（决策 20）─────────────────────────────────────────────
// conversationId → 最后一条进入模型输入的消息 arrivalSeq。内存态（重启即无＝什么都
// 没看过，不会把没看过的当已读）；所有把群消息注入模型输入的路径统一维护：
// injection backlog / shard 轮注入后推进、@ 轮整组（burst 本体）照常注入并推进；
// 背景板去重（先取 N 再剔已读）由 T5 接入（withContext 的 seenSeq，flushBurst 对群轮恒传）。
// @ 轮整组不属背景板，不受标记影响。
const lastSeenByModel = new Map<string, number>();

function seenSeqOf(id: string | number): number {
  return lastSeenByModel.get(String(id)) ?? 0;
}

function advanceSeenSeq(id: string | number, seq: number | undefined): void {
  if (seq === undefined) return;
  const key = String(id);
  if (seq > (lastSeenByModel.get(key) ?? 0)) lastSeenByModel.set(key, seq);
}

/** 一批消息里最大的 arrivalSeq（推进已读标记用）。 */
function maxArrivalSeq(messages: readonly { arrivalSeq?: number }[]): number | undefined {
  let best: number | undefined;
  for (const message of messages) {
    if (message.arrivalSeq !== undefined && (best === undefined || message.arrivalSeq > best)) best = message.arrivalSeq;
  }
  return best;
}

/** 本轮注入窗口的合法引用目标（T4 quoteMsgId 消费）：渲染处现算的 [m:id] 集合。 */
function quoteIdsOf(messages: readonly { messageId?: number | string }[]): Set<string> {
  return new Set(messages.flatMap((m) => (m.messageId !== undefined ? [String(m.messageId)] : [])));
}

// submissionId → 本轮触发消息（含轮类型 kind 与 quoteIds 窗口）：把引用目标绑在轮上，
// 不被后续消息顶掉；userId 是主动 @ 身份闸的唯一依据（不靠模型文本推断关系）。
// kind：answer = 必答 / 私聊轮；ambient = 自由拍轮；injection = 自主交流机会轮
// 积压注入轮（后两者无锚点消息）。quoteIds = 本轮注入窗口的消息 id（T4 quoteMsgId 消费），
// settle 的 finally 里随轮清除。
const triggerOf = new Map<string, RoundTrigger>();
// submissionId → 本轮触发消息自带的 bypass 段；仅该轮 draw 可见，轮 settle 即删
const bypassOf = new Map<string, { bypass?: string; pbypass?: string; nbypass?: string }>();
// submissionId → 本轮 say_* 被调用的次数：识别「零出口轮」（模型裸文本回复，正文不出境，聊天对象零输出）。
// 与 triggerOf 同生命周期：submit 后置 0，settle 的 finally 里删，成功/失败/抛错都不泄漏；
// 只累计已登记的轮，收图轮等不经 submitRound 的提交不会留下孤儿条目。
const sayCalled = new Map<string, number>();
// submissionId → 本轮所在会话：重耗时工具的「正在执行」机械提示要落回当前会话的 outbox。
// 与 triggerOf 同生命周期：submitRound 登记轮的会话，settle 的 finally 里删；
// 收图轮等不经 submitRound 的提交不登记，这类轮本就不许说话，提示也天然不发。
const roundConv = new Map<string, Conversation>();
// 轮内去重：roundId → 本轮已发过提示的工具集合，「同轮同工具只发一次」在这里保证；
// 与 roundConv 同生命周期，settle 的 finally 里整份删。
const workingSent = new Map<string, Set<string>>();
/** draw 阶段进度机械提示的去重表：round → 已发阶段（单/多管线全部阶段）。 */
const drawStageSent = new Map<string, Set<string>>();

const newsModule = createNewsModule({
  ctx,
  getFish,
  getNewsConfig: () => fishConfig().config.news,
  qqGroupAllowed,
  conversationFor: (chatKey) => sessions.conversationFor(chatKey),
  personaOfChatKey: (chatKey) => sessions.personaOfChatKey(chatKey),
  conversations,
  chatKeys,
  mappingKeys,
  conversationBusy,
  conversationDrainable,
  drainLoop,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  submitNewsRound: (input) => submitRound(input),
});
runtimeRegistry.register(newsModule);

export const newsFreezes = newsModule.freezes;

function assertNewsAdmission(chatKey: string, conv: Conversation, trigger: RoundTrigger): void {
  newsModule.assertAdmission(chatKey, conv, trigger);
}

let fish!: Fish;

const slangModule = createSlangModule({
  dbPath: SLANG_DB_PATH,
  syncLogPath: SLANG_SYNC_LOG_PATH,
  getSlangConfig: () => fishConfig().config.slang,
  getFish,
  models,
  mainModel,
  embeddingConfig: modelSelection.embedding,
  appendUsage: (chat, snap, at, key) => usage.append(chat, snap, at, key),
});
runtimeRegistry.register(slangModule);

function slangPreMatchHint(texts: readonly (string | undefined)[]): string | undefined {
  return slangModule.preMatchHint(texts);
}

// drawStageTextOf / runtimeFish 已收口至 src/app/state.ts

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  roundView: {
    triggerOf: (roundId) => triggerOf.get(roundId),
    bypassOf: (roundId) => bypassOf.get(roundId),
    silentOf: (roundId) => triggerOf.get(roundId)?.kind === "news",
    onSayCall: (roundId) => {
      const count = sayCalled.get(roundId);
      if (count !== undefined) sayCalled.set(roundId, count + 1);
    },
    roundConvOf: (roundId) => roundConv.get(roundId),
    workingSent,
    drawStageSent,
  },
  onFishOpened: (opened) => {
    fish = opened;
  },
});

const sessions = createSessionResolver({
  getFish,
  ctx,
  masters,
  registry,
  chatKeys,
  mappingKeys,
  conversations,
  conversationLoading,
  drainLoop,
});
const {
  masterIdOf,
  profileFor,
  chatKeyFor,
  personaOfChatKey,
  conversationFor,
  sendBusyReplies,
} = sessions;
export { conversationFor };

/**
 * 提交一轮，等它跑完，再记账与换页。
 *
 * 轮级触发状态统一绑定在 submission 上，不再维护会话级可变引用标志。
 */
export async function submitRound(input: {
  chatKey: string;
  conv: Conversation;
  content: string;
  /** 本轮触发消息：引用目标与主动 @ 的身份闸都只认它；kind = 轮类型（缺省 answer） */
  trigger: {
    messageId?: number | string;
    mentionsBot: boolean;
    userId?: number;
    kind?: RoundKind;
    /** 视频浏览授权（T3）：仅 open 空窗的零新增主动轮携带，随 triggerOf 钉上；
     *  ambient shard 与其它轮不传 = 无授权（T4 的浏览/分享工具只认这两个字段）。 */
    browseWindow?: string;
    browseTopic?: string;
    /** 新闻备料轮身份：run key 与本次尝试序号。 */
    newsRunId?: string;
    newsAttempt?: number;
  };
  /** 本轮是不是在回复别人（回复链要引用） */
  reply: boolean;
  /** bypass 段（画图指令）；只在这一轮可见，轮 settle 即删 */
  bypass?: string;
  /** 记忆：结构化入站 entry（fish.inbound，原始文本）与本轮在场人物（memory scope）。 */
  /** 不传（injection / shard 轮）= 不写 fish.inbound、不压 scope（背景板非对话输入） */
  memory?: { inbound: MemoryInbound; speakers: { subject: string; name: string }[] };
  /** inline 附图（已压缩的 image blocks）：按编号顺序附在唯一 text block 之后，
   * 与文本里的 [图片#N] / [图片#N 压缩图] 标签对齐（压缩与编号在 planRoundImages / planInlineImages 完成） */
  imageBlocks?: ReadonlyArray<{ type: "image"; data: string; mimeType: string }>;
  /** entry kind：缺省 fish.inbound（写结构化数据）；injection / shard 轮传 fish.engage_tick */
  entryKind?: string;
  /** 本轮注入窗口的消息 id（T4 quoteMsgId 合法目标）；随 triggerOf 在 settle 清除 */
  quoteIds?: ReadonlySet<string>;
  /** 宿主结构化附件，绝不从模型可见字符串解析权限。 */
  videoRefs?: readonly string[];
  /** 新闻备料：通用模型错误重试缺省 3，新闻固定 1，由调度器计首次 + 3 次重试。 */
  modelAttempts?: number;
  /** 硬截止 epoch ms；入口、密钥吸收后与每次真实提交前都复查。 */
  deadline?: number;
}): Promise<SettledSubmissionRecord["status"]> {
  const { chatKey, conv, trigger } = input;
  const roundKind: RoundKind = trigger.kind ?? "answer";
  assertNewsAdmission(chatKey, conv, trigger);
  if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();
  // 在途登记要在任何 await 之前（busy 检查与提交之间不开窗口）：仅 next 登记对称登记/释放
  const trackInFlight = engageNextOf(chatKey);
  let inFlightRegistered = false;
  if (trackInFlight) {
    inFlight.register(conv.id, roundKind);
    inFlightRegistered = true;
  }
  const releaseTrackedInFlight = (): void => {
    if (!inFlightRegistered) return;
    inFlightRegistered = false;
    inFlight.release(conv.id, roundKind);
  };
  try {
  await absorbSecrets(conv);
  assertNewsAdmission(chatKey, conv, trigger);
  if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();

  let content = input.content;
  // 语音不再有机械提示（2026-11-14 主人裁定）：只有对方明确要求时才用 say_voice，
  // 不再概率追加「必须使用 say_voice」任务行。用不用完全由模型按 TOOL.md 自己判断。

  // inline 附图：flushBurst 的 planRoundImages 已完成选图、压缩与编号（失败的跳过、
  // 不占编号）；content = 一个 text block，压缩 image blocks 按编号顺序在后（decisions §5.4）
  const imageBlocks = [...(input.imageBlocks ?? [])];
  const submitContent = submitContentOf(content, imageBlocks);

  // 动态记忆召回（[记忆参考]）由宿主在拼 content 时经 fish.recallMemoryHint 现算并附尾；
  // submitRound 只负责把 input.memory 原样落进 fish.inbound entry（抽取与摘要的数据源）
  const entryKind = input.entryKind ?? MEMORY_INBOUND_KIND;
  let settled: SettledSubmissionRecord;
  // 轮内自愈：模型错误（如内容拦截 1301）时自动重试，第三次尝试前强制换页——
  // 摘要同源失败会走机械降级把可能的中毒内容清出活跃页，一次输入就能自愈，不依赖用户重发
  const MAX_MODEL_ATTEMPTS = input.modelAttempts ?? 3;
  // 跑单次提交并回收轮级状态；返回结算结果、本轮出口次数与已触发的重耗时工具集合，
  // 供下方模型错误重试（支持 continue 复用已有输入）与 answer 轮零出口补跑复用。
  const runSubmission = async (
    mode: "input" | "continue",
    payloadContent: typeof submitContent,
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
      // 视频浏览授权（T3）：只随零新增主动轮钉上（宿主记账；bili_search 不再消费 browseTopic）
      ...(trigger.browseWindow !== undefined ? { browseWindow: trigger.browseWindow } : {}),
      ...(trigger.browseTopic !== undefined ? { browseTopic: trigger.browseTopic } : {}),
      ...(trigger.newsRunId !== undefined ? { newsRunId: trigger.newsRunId } : {}),
      ...(trigger.newsAttempt !== undefined ? { newsAttempt: trigger.newsAttempt } : {}),
    });
    // 重耗时工具的机械提示要落回本轮会话：登记轮的会话，settle 的 finally 里删
    roundConv.set(subId, conv);
    if (input.bypass !== undefined) {
      // 三条提交路径可能传 string（旧形态）或对象（含 stash/pstash/nstash），统一归一
      const bp = typeof input.bypass === "string" ? { stash: input.bypass } : input.bypass;
      bypassOf.set(subId, { bypass: bp.stash || undefined, pbypass: bp.pstash, nbypass: bp.nstash });
    }
    // 零出口轮观测：本轮出口计数清零登记，与 triggerOf 同生命周期（见下方 finally）
    sayCalled.set(subId, 0);

    // 成功、失败、抛错都要把这一轮的绑定清掉
    try {
      const result = await submission.wait(ctx);
      const sayCount = sayCalled.get(subId) ?? 0;
      const workingTools = new Set(workingSent.get(subId) ?? []);
      return { result, sayCount, workingTools };
    } finally {
      triggerOf.delete(subId);
      onebot.videos?.clear(subId);
      // viewed 登记只活本轮（T3/T4）：done、没答上来、wait 抛错都整份清掉，
      // browse 轮的「实际看过」授权不跨轮残留
      clearViewedVideos(subId);
      // 本轮「见过的链接」白名单同一生命周期：出口侧只认本轮工具结果里的 URL，
      // 轮末整份清掉，跨轮不残留（不把上一轮的链接变成下一轮的通行证）
      clearSeenLinks(subId);
      bypassOf.delete(subId);
      // 导入清单只属于这一轮：成功、失败、抛错都在这里清掉
      clearMemeImportRound(subId);
      // 出口计数同样只活这一轮：done、没答上来、wait 抛错都不残留。
      // 沉默递进（旧 T8 nudge）已停用且兼容源码随 2026-11-06 合并删除；
      // sayCalled 仍只作本轮出口额度计数。
      sayCalled.delete(subId);
      // 机械提示的会话映射与轮内去重集合同样只活这一轮
      roundConv.delete(subId);
      workingSent.delete(subId);
      drawStageSent.delete(subId);
    }
  };
  let totalSayCount = 0;
  let lastWorkingTools: ReadonlySet<string> = new Set();
  const placedImageEntries: EntryId[] = [];
  let lastPlacedEntryId: EntryId | undefined;
  try {
    for (let attempt = 1; ; attempt++) {
      assertNewsAdmission(chatKey, conv, trigger);
      if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();
      if (roundKind !== "news" && attempt === MAX_MODEL_ATTEMPTS && MAX_MODEL_ATTEMPTS > 1) {
        const cleared = await compactWithGuard(conv, true, chatKey);
        if (cleared.compacted) {
          lastPlacedEntryId = undefined;
          console.log(`[鱼缸] ${chatKey} 换页 ${cleared.entries}条/${cleared.chars}字/${cleared.tokens ?? "-"}tok ·强制`);
        }
      }
      // 触发消息绑在 submission 上：轮在跑时新消息进来也不会把引用目标顶掉（否则回复会串到别人的消息上）。
      // entry 是记忆的唯一原始输入：chatKey / QQ / 昵称 / 原话，不带任何宿主文案；
      // 重试前实时核实上次落盘 entry 仍在当前活跃页（防外部 /压缩 或并发换页导致 continue 误答 handoff），
      // 在页内优先走 continue 复用已有输入、避免带图消息重复落盘；否则走 input。
      const stillOnPage = attempt > 1 && await canContinueOnEntry(conv, lastPlacedEntryId, ctx);
      const mode = attempt === 1 ? "input" : retrySubmissionMode(stillOnPage);
      let run: { result: SettledSubmissionRecord; sayCount: number; workingTools: ReadonlySet<string> };
      if (mode === "continue") {
        try {
          run = await runSubmission("continue", submitContent, false);
          if (shouldFallbackContinueToInput(run.result)) {
            run = await runSubmission("input", submitContent, false);
          }
        } catch (err) {
          if (err instanceof ConversationBusy) {
            run = await runSubmission("input", submitContent, false);
          } else {
            throw err;
          }
        }
      } else {
        run = await runSubmission("input", submitContent, attempt === 1);
      }
      settled = run.result;
      if (settled.entry !== undefined) {
        lastPlacedEntryId = settled.entry;
        if (imageBlocks.length > 0) placedImageEntries.push(settled.entry);
      }
      totalSayCount += run.sayCount;
      lastWorkingTools = run.workingTools;
      // 模型错误、未开口且还有重试余量：轮内重试（第三次前已强制换页）；已通过 say_* 开口入队则绝不重投
      const reason = (settled as { reason?: string }).reason;
      if (!shouldRetryRoundAttempt({ status: settled.status, reason, attempt, maxAttempts: MAX_MODEL_ATTEMPTS, sayCount: totalSayCount })) break;
      console.log(`[鱼缸] ${chatKey} 模型错误，轮内重试 ${attempt}/${MAX_MODEL_ATTEMPTS - 1}`);
    }
    // 必答轮（@ / 私聊）零出口自愈：模型正常结束却没调任何 say_*（且非机械直发画图/重启）时，
    // 绝不把裸文本兜底发出去，而是纯追加一条宿主提醒补跑最多 1 次（保持前缀缓存命中）。
    // ambient（自由拍）/ injection / news 轮零出口合法，不触发补跑。
    if (shouldNudgeZeroEgress({
      roundKind,
      status: settled.status,
      sayCount: totalSayCount,
      workingTools: lastWorkingTools,
      alreadyNudged: false,
    })) {
      const nudgeText = fish.prompts.messages["zero_egress_nudge"];
      if (nudgeText) {
        console.log(`[鱼缸] ${chatKey} 零出口轮：模型没调 say_*，提醒补跑 1 次`);
        const nudgeRun = await runSubmission("input", submitContentOf(nudgeText, []), false);
        settled = nudgeRun.result;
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
    // 当轮结算立刻剥离本轮落盘的 image block（不动更早历史以保前缀缓存；忙态入队不阻塞）
    if (placedImageEntries.length > 0) {
      try {
        await stripRoundImages(conv, placedImageEntries, ctx);
      } catch (stripError) {
        console.warn("[鱼缸] 剥离本轮历史图片失败", chatKey, stripError instanceof Error ? stripError.message : stripError);
      }
    }
    // 在途登记对称释放（仅 next 登记过）；ambient/injection 清零时唤醒等待的 @ 轮
    releaseTrackedInFlight();
  }
  if (settled.status !== "done") {
    const why = [settled.status, (settled as { reason?: string }).reason, (settled as { detail?: string }).detail]
      .filter(Boolean)
      .join(" · ");
    if (totalSayCount > 0) {
      console.warn(`[鱼缸] ${chatKey} 这一轮已开口（say=${totalSayCount}），收尾模型异常不再重试：${why}`);
      if (roundKind !== "news") await drainLoop();
    } else {
      console.error(`[鱼缸] ${chatKey} 这一轮没答上来：${why}`);
    }
    // 新闻备料失败不压缩：它不携带群对话，且换页会越过备料硬截止。
    if (roundKind === "news") return settled.status;
    // 轮内重试与强制换页都试过仍失败：再尝试一次常规自动换页（阈值满足时），保持既有行为
    const compacted = await compactWithGuard(conv, false, chatKey);
    if (compacted.compacted) {
      console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
    } else {
      console.log(`[鱼缸] ${chatKey} 失败轮换页未执行：${compacted.reason ?? "skipped"} entries=${compacted.entries ?? "-"} chars=${compacted.chars ?? "-"} tokens=${compacted.tokens ?? "-"}`);
    }
    return settled.status;
  }

  await drainLoop();

  // 记账：pi-durable 的 pi.usage 是累计值，这里取差落盘；基线按会话维度记，
  // 人格切换换了 conversation 后累计值回落不再被钳零丢账
  const spent = await fish.harness.snapshot(UsageDoc, conv.id, ctx);
  const delta = usage.append(chatKey, sumUsage(spent), Date.now(), String(conv.id));
  if (delta) {
    console.log(`[鱼缸] ${chatKey} +${delta.total} tokens / ${delta.cost}`);
  }

  if (roundKind === "news") return settled.status;
  const compacted = await compactWithGuard(conv, false, chatKey);
  if (compacted.compacted) {
    console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
  }
  return settled.status;
  } finally {
    // absorbSecrets、准入复查或轮后处理任一处提前抛出，都不能把会话永久留在 busy。
    releaseTrackedInFlight();
  }
}

/**
 * 换页的统一守卫：手动 `/压缩`、轮后自动换页共用，静默收图轮在跑时直接跳过
 * （那一轮正在用这个会话，换页会把它吃掉；计账不受影响，下一轮再压）。
 * 换页期间把 id 记进 compacting，flushBurst / 私聊据此回忙碌语而不是提交。
 * 摘要失败降级机械换页成功时在这里打告警（文案在 prompt/messages.md，不打印内容）。
 */
async function compactWithGuard(conv: Conversation, force = false, chatKey = ""): Promise<CompactResult> {
  return compactQueue.enqueue(conv.id, force, async () => {
    const result = await fish.compact(conv, force);
    if (result.fallback) {
      const tpl = fish.prompts.messages["compact_fallback_log"] ?? "";
      const reason = result.detail ?? "";
      console.error(`[鱼缸] ${tpl ? renderTemplate(tpl, { chatKey, reason }) : `换页摘要失败 ${reason}`}`);
    }
    return result;
  });
}

/** @ 轮遇在途 ambient（shard）/ injection 轮的排队上限：超时转 busy_reply，不静默丢。 */
const ANSWER_WAIT_MS = 60_000;

async function holdBurstForNews(burst: PendingBurst, conv: Conversation): Promise<void> {
  await newsModule.holdBurstForNews(burst, conv);
}

/**
 * 10 秒静默到期：整组一起进模型。
 *
 * 锚点 = 这一组按收到顺序最后一条（A-B-A 里 B 只出现在背景，不可能顶掉 A）；整组里任意一条 @鱼
 * 就整组必答；引用只看锚点。会话忙分两级：换页 / 收图轮沿用既有语义（丢组 + 被@回忙碌语）；
 * 在途 ambient/injection 轮则分级——@ 轮（必答）排队等待 ≤60s（超时转忙碌语，
 * 消息不丢），非必答组静默丢弃（沿用环境轮遇忙即弃）。私聊不经这里，无在途登记。
 */
export async function flushBurst(burst: PendingBurst): Promise<void> {
  const anchor = burst.anchor;
  // 本组的必答标记直接读取 PendingBurst.mustAnswer，不外置易竞态 Map
  const mustAnswer = burst.mustAnswer;
  // 会话/人格只认首次 push 那一份：10 秒窗口里主人 /切换人格 也改不了这一组的落点
  const conv = (burst.binding as Conversation | undefined) ?? (await conversationFor(anchor.chatKey));

  if (newsFreezes.has(anchor.chatKey)) {
    await holdBurstForNews(burst, conv);
    return;
  }

  // 换页 / 收图轮进行中：不再受理新提交（根治换页竞态把活跃轮吃掉的问题）
  if (compactQueue.isCompacting(conv.id)) {
    console.log(`[鱼缸] ${anchor.chatKey} 会话忙，丢弃待定组 ${burst.messages.length}`);
    await sendBusyReplies(conv, burst.messages.filter((m) => m.mentionsBot).map((m) => m.messageId));
    return;
  }

  // next：在途 ambient（shard）/ injection 轮——@ 轮排队等待，非必答组静默丢弃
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

  if (newsFreezes.has(anchor.chatKey)) {
    await holdBurstForNews(burst, conv);
    return;
  }

  // 过忙检查通过后立即占位 inFlight，覆盖异步 planRoundImages 与合集补展开窗口
  const preTrack = engageNextOf(anchor.chatKey);
  let preRegistered = false;
  if (preTrack) {
    inFlight.register(conv.id, "answer");
    preRegistered = true;
  }
  try {
    // 图片输入（decisions §5.4）：inline 模式把本轮图与即将注入的未读背景图（先发图再 @鱼）
    // 统一换成 [图片#N] 编号 + 末尾压缩图标签与 image block；fallback 保留 [图片 inbound/…] 并提示 look。
    const engageSettings = engageSettingsOf(fishConfig().config, anchor.chatKey);
    const recentBucket = recent.get(anchor.chatKey) ?? [];
    const senderHistory = recentBySender.get(senderHistoryKey(anchor.chatKey, anchor.userId));
    const seenSeq = seenSeqOf(conv.id);
    const background = selectBackgroundMessages(anchor, recentBucket, burst.messages, {
      backgroundLimit: engageSettings.answerContextSize,
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
    });
    const plan = await planRoundImages(
      anchor,
      burst.messages,
      config.mediaRoot,
      inlineVisionOn(),
      fish.prompts.messages,
      undefined,
      undefined,
      background,
    );
    const roundContext = withContext(anchor, recentBucket, plan.messages, {
      master: masters,
      messages: fish.prompts.messages,
      // @（answer）轮背景（2026-11-06 合并）：engage.answerContextSize 不设 = 全量未读
      //（补到 lastmsg flag，recent 30 条是天然上限）；设了 = 取最近 N 条再剔已读（热加载）；
      // byGroup 按群覆盖命中优先。[主人]/[特别关注] 标签由渲染器逐行机械打（master 优先互斥）
      backgroundLimit: engageSettings.answerContextSize,
      // @ 发起者本人最近 N 条历史（engage.answerSenderHistorySize，0/不设 = 关闭）：不受
      // answerContextSize 截断，但同受 seenSeq 过滤，与群背景去重后按真实到达顺序合并
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
      // inline 编号表：背景消息与引用原文里的图都跟 [图片#N] 对齐
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      watched: (userId) => watchedByChat.get(baseChatKey(anchor.chatKey))?.has(String(userId)) === true,
    });
    // @ 鱼 + 文字里提到合集/转发：把这个群最近一条没展开的合集拉出来（10 分钟内有效）。
    // 场景：先发合集（不 @，被闸丢弃）→ 再 @ 问「上面那个能看吗」。补展开没有可确认
    // 的来源消息 ID，不伪造 [来自m:id]；子图不落盘（ref 为空），统一换回 [图片 未展开]。
    let recentForward: ForwardAttachment | undefined;
    // 合集补展开是 QQ 协议专属能力（capabilities.forward）：其他平台不查缓存、不展开
    if (registry.forChatKey(anchor.chatKey)?.capabilities.forward
      && burst.messages.some((m) => m.mentionsBot && /合集|转发/.test(m.text))) {
      const pending = onebot.recentForward(anchor.chatKey, 10 * 60_000);
      if (pending) {
        const expanded = await onebot.expandForwardAttachmentById(pending, anchor);
        if (expanded) {
          // 拉取失败/空合集也要可见：renderForwardAttachment 对空 children 渲染读取失败标记，不伪造条数
          recentForward = rewriteRoundForwardImages(expanded, plan.numbers, plan.gifFrames, fish.prompts.messages);
          console.log(`[鱼缸] ${anchor.chatKey} 补展开最近合集`);
        }
      }
    }

    // 整组里最近一条非空 bypass 段：指令后面又跟了两句普通闲聊时，只取最后一条会让 draw 静默失效
    const payload = lastPayload(burst.messages);
    // 记忆的原始输入与在场人物：entry 只存卡片渲染 / bypass 剥离之前的群友原话，
    // scope 带锚点 + 背景里最近发言的人（昵称经 nameToQq 映射回 QQ）
    const bucket = recent.get(anchor.chatKey) ?? [];
    const memoryInbound: MemoryInbound = {
      chatKey: anchor.chatKey,
      userId: String(anchor.userId),
      nickname: anchor.nickname,
      text: rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text),
    };
    // 记忆主体按会话平台派生（qq:<号> / wechat:<id>），与抽取（compact）口径一致
    const anchorPlatform = platformOfChatKey(anchor.chatKey) ?? "qq";
    const speakers = [{ subject: formatSubjectId(anchorPlatform, anchor.userId), name: anchor.nickname }];
    for (const name of bucket.slice(-4).map((m) => m.nickname)) {
      const qq = nameToQq.get(anchor.chatKey)?.get(name);
      if (qq && !speakers.some((s) => s.subject === formatSubjectId(anchorPlatform, qq))) {
        speakers.push({ subject: formatSubjectId(anchorPlatform, qq), name });
      }
    }
    // 轮内动态记忆召回：聚合整批消息原话与引用原文（尾部 800 码点）现算（只读），作为 [记忆参考] 尾段附在 content 末尾
    const recallText = buildRecallQueryText(
      burst.messages.flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
    ) || memoryInbound.text;
    const memoryHint = await fish.recallMemoryHint(conv.id, { speakers, text: recallText });
    const content = assembleRoundContent(roundContext.content, {
      ...(recentForward ? { recentForward } : {}),
      tags: plan.tags,
      slangHint: slangPreMatchHint(burst.messages.flatMap((m) => [m.text, m.quoted?.text])),
      ...(memoryHint ? { memoryHint } : {}),
      lookHint: plan.lookHint,
    }, fish.prompts.messages);

    await submitRound({
      chatKey: anchor.chatKey,
      conv,
      content,
      // 引用锚点与主动 @ 的身份闸都只认锚点；但整组里任意一条 @鱼，整组都必答。
      // burst 轮（@）一律 answer；open 态的非 @ 消息走 shard（ambient），不经这里
      trigger: { messageId: anchor.messageId, mentionsBot: burst.mustAnswer, userId: anchor.userId, kind: "answer" },
      reply: burst.quoteFromReply,
      quoteIds: quoteIdsOf(roundContext.seen),
      videoRefs: roundContext.seen.flatMap((line) => line.videoRefs ?? []),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
      memory: { inbound: memoryInbound, speakers },
    });
    // 唤醒轮 flag 无条件推满（主人裁定 2026-11-06，不受背景配置影响）：推进到 recent 末条
    //（最新消息），被背景截断跳过的未读视为已读丢弃。收集器里的消息随后由
    // submitShardRound 的 fresh 过滤剔掉，不会重复注入。
    const latest = recent.get(anchor.chatKey) ?? [];
    advanceSeenSeq(conv.id, maxArrivalSeq([...burst.messages, ...latest]));
  } catch (error) {
    if (!(error instanceof NewsFrozenError)) throw error;
    await holdBurstForNews(burst, conv);
  } finally {
    if (preRegistered) inFlight.release(conv.id, "answer");
  }
}

// ── 携话 next 的注入轮（injection / ambient shard，T3）─────────────────────

/**
 * 零新增主动轮的提交（自由群空拍门开时由 engage-next 回调）。
 * decisions §5.6 固定模板四段逐字拼装，不预选具体视频、不注入编号、不附加元说明；
 * 走 injection 管线（fish.engage_tick、非必答、无 quoteIds），
 * browseWindow/browseTopic 钉上 trigger（浏览与分享授权的唯一来源）。
 * 遇忙放弃（宁少勿答，不重试不补发）。
 */
async function submitBrowseOpportunity(chatKey: string, gate: { windowId: string; topic: string }): Promise<void> {
  const conv = await conversationFor(chatKey);
  if (conversationBusy(conv.id)) {
    console.log(`[鱼缸] ${chatKey} 主动轮放弃（忙）`);
    return;
  }
  const content = renderBrowseOpportunity(fish.prompts.messages);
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
 * 自由拍轮（ambient）：每 engage.freeSeconds 一拍，把这一拍收集的全部发送者
 * 消息合成一轮。输入是标准群消息列表（decisions §5.5），按真实接收顺序渲染。非必答：零出口
 * 合法、无强制引用；已读去重后注入、注入后推进标记；quoteIds = 本轮拍
 * 消息集。拍轮不携带 browseWindow/browseTopic——ambient 无浏览授权。
 * 提交前会话又忙（状态机检查后的竞态）就放回收集器并入下一拍（绝不丢、绝不并发提交）。
 */
async function submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<void> {
  if (items.length === 0) return;
  const conv = await conversationFor(chatKey);
  if (conversationBusy(conv.id)) {
    const held = items.every((item) => engageNext.collectShard(chatKey, item));
    if (held) console.log(`[鱼缸] ${chatKey} shard 在途退避，并入下一拍`);
    else console.log(`[鱼缸] ${chatKey} shard 退避失败（已关窗），丢弃`);
    return;
  }
  const preTrack = engageNextOf(chatKey);
  let preRegistered = false;
  if (preTrack) {
    inFlight.register(conv.id, "ambient");
    preRegistered = true;
  }
  try {
    const fresh = items.filter((m) => m.arrivalSeq === undefined || m.arrivalSeq > seenSeqOf(conv.id));
    if (fresh.length === 0) return;
    // 批内图统一 inline（2026-11-06）：直发图与引用图都参与编号（vision==main 时
    // base64 直读；GIF 抽帧多 block）。直发 GIF 在行尾加双边标记——收不收当场判断
    //（静默收图轮已退役，ambient 轮就是收录现场）。
    const inline = inlineVisionOn();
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
    const imagePlan = await planInlineImages(refs, config.mediaRoot, inline, fish.prompts.messages, undefined, undefined, {
      maxImages: SHARD_INLINE_IMAGE_MAX,
      maxGifFrames: SHARD_GIF_MAX_FRAMES,
    });
    // 直发行文本换编（含 GIF 的双边标记）；fallback 模式不换，保留 inbound 路径 + look 提示。
    // 双边收录标记只在 gifAutoCollect 开着时附（关着 = 动图也要主人点头，不引导当场收）
    const collectHint = fishConfig().config.gifAutoCollect ? (fish.prompts.messages["image_gif_collect_hint"] ?? "") : "";
    const renderFresh = inline
      ? fresh.map((item) => {
        let text = item.text;
        for (const [ref, n] of imagePlan.numbers) {
          const frames = imagePlan.gifFrames.get(ref);
          let tag: string;
          if (frames !== undefined) {
            tag = gifTagOf(n, ref, frames, fish.prompts.messages);
            // 双边标记（主人裁定 2026-11-06：两边都说，避免一边倒地鼓励收图）
            if (collectHint.length > 0) tag = `${tag}${collectHint}`;
          } else {
            tag = imageTagOf(n, ref, fish.prompts.messages);
          }
          text = text.split(`[图片 ${ref}]`).join(tag);
        }
        return { ...item, text };
      })
      : fresh;
    const shardPlatform = platformOfChatKey(chatKey);
    const list = renderOpenMessageList(renderFresh, fish.prompts.messages,
      (userId) => shardPlatform !== undefined && isMasterUser(masters, shardPlatform, userId),
      (userId) => watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
    );
    // 批内回复关系（2026-11-05）：列表里渲染 [回复了m:id]，被引原文按 @ 轮同款附在列表后
    const quoted = renderOpenQuotedText(fresh, fish.prompts.messages, imagePlan.numbers, imagePlan.gifFrames);
    const sections = [list];
    if (quoted.length > 0) sections.push(quoted);
    if (imagePlan.tags.length > 0) sections.push(imagePlan.tags.join("\n"));
    // 热梗预匹配用换编前的原文（词面不受图片标签影响），只收本拍新消息与引用原文
    const slangHint = slangPreMatchHint(fresh.flatMap((item) => [item.text, item.quoted?.text]));
    if (slangHint !== undefined) sections.push(slangHint);
    // 自由拍长期记忆动态召回（ambient 紧凑模式：仅召回 lore/cards/提及人物，不重复贴在场画像，预算 350 字）
    const shardScope = buildShardRecallScope(fresh, memoryTextOf, shardPlatform ?? "qq");
    const memoryHint = await fish.recallMemoryHint(conv.id, shardScope, { mode: "ambient" });
    if (memoryHint !== undefined) sections.push(memoryHint);
    if (!inline && imagePlan.numbers.size < refs.length) {
      // fallback 模式有没编上号的图才提示 look；inline 模式 look 已锁死，不提示
      sections.push(fish.prompts.messages["image_look_hint"] ?? "");
    }
    const content = sections.filter((s) => s.length > 0).join("\n\n");
    // 整拍里最近一条非空 bypass 段（整组语义：指令后面跟闲聊不丢指令）
    let payload: string | undefined;
    for (let index = fresh.length - 1; index >= 0; index--) {
      const stash = (fresh[index] as EngageShardItem).payload;
      if (stash !== undefined && stash.length > 0) {
        payload = stash;
        break;
      }
    }
    await submitRound({
      chatKey,
      conv,
      content,
      trigger: { mentionsBot: false, kind: "ambient" },
      reply: false,
      entryKind: MEMORY_ENGAGE_KIND,
      quoteIds: quoteIdsOf(fresh),
      videoRefs: fresh.flatMap((line) => line.videoRefs ?? []),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(imagePlan.blocks.length > 0 ? { imageBlocks: imagePlan.blocks } : {}),
    });
    // 唤醒轮 flag 无条件推满（主人裁定 2026-11-06）：推进到 recent 末条，与 answer 轮同规则。
    // 自主轮（browse）/ remind / news 不注入群消息，不推进——推了只会把没给模型看的标成已读。
    const latestItems = recent.get(chatKey) ?? [];
    advanceSeenSeq(conv.id, maxArrivalSeq([...fresh, ...latestItems]));
  } finally {
    if (preRegistered) inFlight.release(conv.id, "ambient");
  }
}
const publicizePendingForApproval = createMemoryPublicizer({
  getFish,
  models,
  mainModel,
});

// drainLoop / drainableConversationIds 已收口至 src/app/state.ts

// engage 状态机（2026-11-06 合并：自由活动模式是唯一搭话机制，开窗两态已退役）：
// 每 tick 现读 fishConfig()（拍长热改在 tick 里消化）；free_pass 消息由 onMessage 路由进
// 收集器，每 engage.freeSeconds（缺省 60 秒）一拍经 onShard 合并提交（ambient）；
// 空拍掷 freeBrowseChance，门开经 onFreeIdle 提交「主动交流机会」。
const engageNext = createEngageNext({
  // 状态机群表 = .env GROUPS 全量（安全域即行为域）：不在 GROUPS 的群永不维护相位；
  // gate 也只放行 GROUPS 群，两处同源。
  groups: () => engageChatKeys(),
  busy: (chatKey) => {
    if (newsFreezes.has(chatKey)) return true;
    // 该群任一会话（含人格映射键）正被换页 / 收图 / 在途轮占着：本拍作废（消息留到下一拍）
    for (const conv of conversations.values()) {
      if (chatKeys.get(String(conv.id)) === chatKey && conversationBusy(conv.id)) return true;
    }
    return false;
  },
  onShard: (chatKey, items) => submitShardRound(chatKey, items),
  // 空拍时状态机掷自主门，门开才回调这里（同一拍内提交「主动交流机会」，忙则放弃，宁少勿答）
  onFreeIdle: (chatKey, gate) => submitBrowseOpportunity(chatKey, gate),
  // 让行：这一拍有人在攒 @ 组时先让必答轮走，本拍顺延（消息不丢，最多多等一拍）
  yieldTo: (chatKey) => debouncer.pendingOf(chatKey).length > 0,
  config: (chatKey: string) => {
    // video.dailyBudget 的每 tick 热读点（T3）：弹药 scheduler 停用后仍在的 active 热加载路径
    syncBiliBudget();
    // 按群覆盖（engage.byGroup）命中优先：大群可单独调拍长/概率/上限，每拍现读热生效
    const s = engageSettingsOf(fishConfig().config, chatKey);
    return {
      freeSeconds: s.freeSeconds,
      freeBrowseChance: s.freeBrowseChance,
      freeBatchMax: s.freeBatchMax,
    };
  },
  log: (message) => console.log(`[鱼缸] ${message}`),
  onError: (error) => console.error("[鱼缸] 搭话回调失败", error instanceof Error ? error.message : error),
});

// 视频浏览门接线已随开窗模式退役删除：videoBrowseGateOf 的生产消费点（开窗零新增
// 主动轮）不复存在，工具侧只消费 VIDEO_TOPICS 与 viewed 登记（recordViewedVideo /
// viewedVideoOf / clearViewedVideos），browse 授权改由 RoundTrigger 的 browseWindow/
// browseTopic 直接携带（engage-next 空拍掷门 → onFreeIdle → submitBrowseOpportunity）。

// ── B 站每日预算热加载（2026-11-04 模型输入计划 T3）──────────────────────────
// worker 逛轮 / 空库补货 / 手动逛轮 / 弹药分享挂点已随弹药管线停用整体摘除；
// 旧实现见 git 历史与保留的兼容源码（external/scheduler、external/ammo-store、ammo_* 工具包）。

/**
 * video.dailyBudget 热生效：共享 bili 客户端长驻进程（仍 active 的 video 工具用它），
 * 配置读取/变更都把当前值灌进去——启动一次、engage-next 每 tick 的配置热读点一次
 * （弹药 scheduler 停用后的唯一 active 热加载路径，不依赖已停用的 scheduler tick），
 * config 工具 set ammo 的旧变更路径照旧保留在工具内。旧 ammo.dailyBudget 只在
 * video.dailyBudget 缺省时作回退（见 fish-config.ts 的 loadFishConfig）。
 */
function syncBiliBudget(): void {
  getBiliClient().setDailyBudget(fishConfig().config.video.dailyBudget);
}
syncBiliBudget(); // 启动即灌一次：共享客户端在首次请求前就持有当前预算上限（缺省 60）

// 新闻子系统已迁入 src/external/news-runtime.ts（经 newsModule 注册）

const gate = createGate({
  masters,
  groupsByPlatform,
});

const weeklyModule = createWeeklyModule({
  homeDir: HOME,
  mediaRoot: config.mediaRoot,
  masters,
  getWeeklyGroupId: () => fishConfig().config.weeklyGroupId,
  getFish,
  drainLoop,
});
runtimeRegistry.register(weeklyModule);

// 每个群的最近流水：背景栏与连续发言都从这里取。
// 流水带 userId / messageId / arrivalSeq：入站补充（查名片/下头像/拉合集）是异步的，
// 处理完成顺序可能倒过来，消费侧按收到顺序排（orderByArrival），模型才能看到自然的对话；
// 旧构造没有 arrivalSeq 时原地不动（即改版前的到达顺序）。
const localDrawStore = new LocalDrawSessionStore();

// 群消息按「群 + 发送者」攒 10 秒：同一个人还在打字就一直往后延，静默满 10 秒才整组提交。
// 窗口固定 10000ms，不设环境变量也不设最长等待；重启时没 flush 的窗口直接丢弃。
// debounce 攒满后的整组提交走 app 的第二入口（index 里 app.onFlush(flushBurst) +
// setFlushSink）；默认直连 flushBurst，保证没接线时行为不变。
let flushSink: (burst: PendingBurst) => Promise<void> = (burst) => flushBurst(burst);
export function setFlushSink(sink: (burst: PendingBurst) => Promise<void>): void {
  flushSink = sink;
}

export const debouncer = createDebouncer({
  windowMs: DEBOUNCE_WINDOW_MS,
  onFlush: (burst) => flushSink(burst),
  onError: (error) => console.error("[鱼缸] 待定消息提交失败", error instanceof Error ? error.message : error),
});

/**
 * 一条入站消息在中间件链里携带的上下文（相当于 Express 的 req）。
 *
 * 只放消息链各段真的会读写的东西；runtime 的全局状态（fish/onebot/recent/…）仍在
 * 本模块里，由各段直接取，不塞进 ctx——避免 ctx 变成第二个杂物袋。
 */
export interface MessageCtx {
  /** 平台无关入站消息（registry.onMessage 汇流；QQ 经 toChannelMessage 转换，userId 为 string）。 */
  msg: ChannelMessage;
  /** 背景流水（含本条）；normalize 段写，后续段只读。 */
  bucket: RecentChatMessage[];
  /** bypass 剥离结果；null = 这条没带 bypass 段。 */
  bypass: ReturnType<typeof splitBypass> | null;
  /** 给模型看的整组文本（合集折叠 / bypass 剥离之后）；gate 被拦的 follow-up 也用它并窗。 */
  burstText: string;
  /** gate 判决；gate 段写，后面两段只读。 */
  decision?: GateDecision;
}

/** 新消息的初始上下文；字段在 normalize 段里补齐。 */
export function createMessageCtx(msg: ChannelMessage): MessageCtx {
  return { msg, bucket: [], bypass: null, burstText: msg.text };
}

/**
 * ① 入站归一：原始文本、卡片渲染、背景流水、昵称映射、chatlog、bypass 剥离。
 *
 * 顺序是行为契约：原始文本必须在卡片渲染前取；chatlog 记 bypass 剥离前的原文；
 * 背景流水也要在 bypass 剥离前落（背景行只陈述群友原话）。
 */
export const normalizeInbound: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!isAuthorizedChatSource(msg.chatKey, msg.userId, msg.groupId)) return;
  // 记忆 entry 的原始文本：必须在卡片渲染（就地改写 msg.text）与 bypass 剥离之前取，
  // 只去掉 [卡片#N] 占位与 bypass 指令，不携带任何宿主渲染文案
  rawMemoryText.set(msg, memoryTextOf(msg.text));
  if (msg.videos?.length) {
    const tags = msg.videos.map((v) => renderTemplate(fish.prompts.messages["video_attachment"], { ref: v.ref, name: v.name })).join(" ");
    msg.text = [msg.text.trim(), tags].filter(Boolean).join(" ");
  }
  // 分享卡片：文本里只有 [卡片#N] 占位，这里按卡片内容渲染成可读文本
  // （B 站小程序卡片带 b23.tv 短链，鱼据此就能调 video 去看那条视频）
  if (msg.cards && msg.cards.length > 0) {
    for (const [index, card] of msg.cards.entries()) {
      const isBili = /bilibili\.com|b23\.tv/i.test(card.url ?? "");
      const template = (isBili ? fish.prompts.messages["card_bilibili"] : fish.prompts.messages["card_link"]) ?? "";
      const rendered = renderTemplate(template, {
        title: card.title ?? "",
        desc: card.desc ?? "",
        url: card.url ?? "",
      }).trim();
      if (rendered) {
        msg.text = msg.text.replace(`[卡片#${index}]`, rendered);
        // 引用原文里的卡片占位与正文共享同一个 cards 下标空间（onebot 水合时追加），
        // 同样换成可读文本；否则模型只能看到裸占位
        if (msg.quoted) msg.quoted.text = msg.quoted.text.replace(`[卡片#${index}]`, rendered);
      }
    }
  }

  const recentEntry: RecentChatMessage = {
    userId: msg.userId,
    nickname: msg.nickname,
    text: backgroundTextOf(msg, fish.prompts.messages),
    ...(msg.videos?.length ? { videoRefs: msg.videos.map((v) => v.ref) } : {}),
    at: Date.now(),
    ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
    ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
    ...(msg.mediaOnly ? { mediaOnly: msg.mediaOnly } : {}),
    ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
    // 背景/收图历史的指向性判断需要引用作者（只存作者与是否自己，不存完整 quoted：
    // 完整引用原文只给锚点后置，背景里不该跟着膨胀）
    ...(msg.quoted !== undefined ? { quotedAuthor: msg.quoted.nickname } : {}),
    ...(msg.quoted?.fromSelf === true ? { quotedAuthorIsSelf: true } : {}),
  };
  const bucket = orderByArrival([...(recent.get(msg.chatKey) ?? []), recentEntry]);
  const cap = recentCap();
  if (bucket.length > cap) bucket.splice(0, bucket.length - cap);
  recent.set(msg.chatKey, bucket);
  ctx.bucket = bucket;
  if (isGroupChatKey(msg.chatKey)) rememberBySender(msg.chatKey, msg.userId, recentEntry);

  // 昵称 → QQ 映射：每条入站消息（含被闸挡掉的）都登记，memory scope 靠它把背景
  // 里最近发言的人映射成 subject（Later 从 name: 得到 QQ 时也靠它对齐），单群封顶 2000
  if (msg.nickname) {
    const names = nameToQq.get(msg.chatKey) ?? new Map<string, string>();
    if (names.has(msg.nickname)) names.delete(msg.nickname);
    names.set(msg.nickname, String(msg.userId));
    while (names.size > 2000) {
      const oldest = names.keys().next().value;
      if (oldest === undefined) break;
      names.delete(oldest);
    }
    nameToQq.set(msg.chatKey, names);
  }

  chatlog.append({ at: Date.now(), chat: msg.chatKey, from: msg.nickname, text: msg.text, kind: "in" });

  // bypass 段剥离：chatlog 已记原文；之后 gate 打分与模型上下文只见干净文本。
  const bypass = bypassAllowed(msg.userId, msg.groupId, masters, config.bypassGroups, msg.chatKey)
    ? splitBypass(msg.text)
    : null;
  if (bypass) msg.text = bypass.clean || (fish.prompts.messages["bypass_placeholder"] ?? "(draw)");
  ctx.bypass = bypass;

  // 连续发言窗口的输入：这条消息给模型看的文本——带结构化合集的用自身正文
  //（[转发合集] 标签与内容占位由渲染器负责），其余（旧形态文本 / 未展开合集
  // 记录）仍折叠成短标记；bypass 段作为 opaque 载荷跟着走。
  ctx.burstText = msg.forward !== undefined ? msg.text : backgroundTextOf(msg, fish.prompts.messages);

  await next();
};

/**
 * ② 动图自动收已退役（2026-11-06 裁定）：GIF 随 ambient 轮进上下文（inline 抽帧
 * + 行内双边标记），不再起专门轮次；此处保留空位注释以维持消息链编号的可读性。
 */
export const gifIngestRetired = true;
void gifIngestRetired;

/** ③ 主人 `/` 指令：bypass 剥离后、闸前机械拦截，不进 gate、不进 conversation。 */

// 机械命令的解析、权限闸与回执全部在 src/commands/（统一路由器 createCommandHandler）；
// 这里只做依赖装配，且全部懒取值：fish 要到 bootRuntime 才赋值，localDrawStore / recent /
// scrubRecentMessage 声明在本文件后方，装配期一律不解引用。路由器本身也在首条消息到达时
// 才实例化（模块装载期零 TDZ 风险），之后复用同一实例。
let commandHandler: CommandHandler | undefined;

function handleCommand(msg: ChannelMessage, bypass?: CommandBypass): Promise<string | null> {
  commandHandler ??= createCommandHandler({
    // ── 身份与公共依赖 ──
    getFish: () => fish,
    ctx,
    master: masters,
    drawGroups: new Set(config.drawGroups),
    conversationFor,
    drainLoop,
    scrubRecentMessage,
    // ── /draw 与 /draw-direct（本地 Anima 链路）──
    getLocalDrawStore: () => localDrawStore,
    drawEnabled: () => fishConfig().config.drawEnabled !== false,
    drawBackend: () => fishConfig().config.drawBackend,
    comfyUrl: () => process.env.COMFYUI_URL,
    localDrawLlmUrl: () => process.env.LOCAL_DRAW_LLM_URL,
    drawRemoteAbort: () => drawRemoteAbort,
    workingTextOf,
    drawStageTextOf,
    // ── /评（sentmap 定位 / 引用链 / 当日 chatlog 统计）──
    homeDir: HOME,
    chatKeyFor,
    mappingKeys,
    recent,
    // ── /记忆（私聊公共批准前置脱敏）与管理命令 ──
    publicizePendingForApproval,
    mediaRoot: config.mediaRoot,
    setLookDisabled,
    conversationBusy,
    compactWithGuard,
  });
  return commandHandler(msg, bypass);
}

export const commandsStage: Middleware<MessageCtx> = async (ctx, next) => {
  if ((await handleCommand(ctx.msg, ctx.bypass)) !== null) return;
  await next();
};

/** ④ 规则闸：判决留痕；被拦的同发送者 follow-up 并进已有窗口（一组话不拆两轮）。 */
export const gateStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  const decision = await gate.decide({ msg });
  // gate 判决留痕（不记正文）
  const verdict = (decision.enter ? "enter:" : "skip:") + decision.reason;
  console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> " + verdict);
  ctx.decision = decision;

  if (!decision.enter) {
    if (isGroupChatKey(msg.chatKey) && debouncer.pending(msg.chatKey, msg.userId)) {
      debouncer.push({
        msg,
        text: ctx.burstText,
        ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
      });
    }
    return;
  }
  await next();
};

/** 新闻准备窗口：目标群 @ 只机械接待，非 @ 留在自由拍收集器。 */
export const newsFreezeStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!newsFreezes.has(msg.chatKey)) {
    await next();
    return;
  }
  const conv = await conversationFor(msg.chatKey);
  if (msg.mentionsBot) {
    if (msg.messageId !== undefined) {
      await fish.enqueue(conv.id, {
        items: [fish.prompts.messages["news_preparing_reply"] ?? "news_preparing_reply"],
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `news-preparing:${localDay(Date.now())}:${msg.messageId}`,
      });
      await drainLoop();
    }
    return;
  }
  engageNext.collectShard(msg.chatKey, {
    userId: msg.userId,
    nickname: msg.nickname,
    text: ctx.burstText,
    at: Date.now(),
    ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
    ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
    ...(msg.mediaOnly !== undefined ? { mediaOnly: msg.mediaOnly } : {}),
    ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
    replyIds: msg.replyIds,
    ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}),
    ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
    ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
  });
};

/**
 * ⑤ 群消息去向：open 态 free_pass 进 shard 收集器；其余进按发送者的 10 秒窗口。
 * 不调 next —— 群消息到这一层就交给 debounce / shard，不再往下走。
 */
export const groupWindowStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!isGroupChatKey(msg.chatKey)) {
    await next();
    return;
  }
  const decision = ctx.decision!;
  // next 的 open 态：free_pass（非 @）消息不进按发送者的合并窗口，改投 shard
  // 收集器（每 10 秒一拍、全部发送者合成一轮 ambient）。同发送者已有 @ 待定窗口
  // 时照旧并入——一组话不拆两轮；纯 GIF 也进 shard（收图轮已退役，shard 是收录现场）。
  // 收集器不收（窗口已关 / 未跟踪的边缘竞态）：宁少勿答，留日志丢弃。
  if (decision.reason === "free_pass" && !debouncer.pending(msg.chatKey, msg.userId)) {
    {
      const collected = engageNext.collectShard(msg.chatKey, {
        userId: msg.userId,
        nickname: msg.nickname,
        text: ctx.burstText,
        at: Date.now(),
        ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
        ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
        ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
        // 批内回复关系（2026-11-05）：让一拍里的「谁在回谁」可见，被引原文随批附上
        replyIds: msg.replyIds,
        ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}),
        ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
        ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
      });
      if (!collected) {
        console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> shard:closed_drop");
      }
    }
    return;
  }
  // 只在新窗口上生效：首次 push 把当时的会话（人格）钉住，后面的 follow-up 改不动
  debouncer.push({
    msg,
    text: ctx.burstText,
    ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
    binding: await conversationFor(msg.chatKey),
  });
};

/**
 * ⑥ 私聊：保持既有即时语义，不进 debounce；换页/收图轮忙时被 @ 只回机械忙碌语。
 * 不调 next —— 私聊到这一层就提交完了。
 */
export const privateChatStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (isGroupChatKey(msg.chatKey)) {
    await next();
    return;
  }
  const conv = await conversationFor(msg.chatKey);

  // 换页 / 收图轮进行中：不再受理新提交（根治换页竞态把活跃轮吃掉的问题）。
  // 被 @ 的给一句机械回复（同样走 outbox 唯一出口），其余直接等下一轮。
  if (conversationBusy(conv.id)) {
    if (msg.mentionsBot) await sendBusyReplies(conv, [msg.messageId]);
    return;
  }

  const memoryInbound: MemoryInbound = {
    chatKey: msg.chatKey,
    userId: String(msg.userId),
    nickname: msg.nickname,
    text: rawMemoryText.get(msg) ?? memoryTextOf(msg.text),
  };
  // 记忆主体按会话平台派生（qq:<号> / wechat:<id>），与群聊 flushBurst、抽取（compact）口径一致
  const platform = platformOfChatKey(msg.chatKey) ?? "qq";
  const speakers = [{ subject: formatSubjectId(platform, msg.userId), name: msg.nickname }];
  for (const name of ctx.bucket.slice(-4).map((m) => m.nickname)) {
    const qq = nameToQq.get(msg.chatKey)?.get(name);
    if (qq && !speakers.some((s) => s.subject === formatSubjectId(platform, qq))) speakers.push({ subject: formatSubjectId(platform, qq), name });
  }

  // 主人私聊手动逛轮窄口已随弹药管线停用摘除（T3）：ammo_submit 已进 disabled 包，
  // 不再有任何轮钉 manualAmmoRun 上下文
  // 轮内动态记忆召回（[记忆参考]）：私聊同样接入，拼在 withContext 内容末尾
  const memoryHint = await fish.recallMemoryHint(conv.id, { speakers, text: memoryInbound.text });
  // 入站图片与群聊 flushBurst 同一规划（planRoundImages）：inline 模式把 [图片 ref] 换成 [图片#N] 编号 +
  // 压缩 image block，主模型直读（QQ / 微信私聊一视同仁）；fallback 模式保留 inbound 引用并给 look 提示。
  const plan = await planPrivateRoundImages(msg, config.mediaRoot, inlineVisionOn(), fish.prompts.messages);
  const dmBase = withContext(plan.anchor, ctx.bucket, [], {
    master: masters,
    messages: fish.prompts.messages,
    // 引用原文里的图跟 [图片#N] 对齐
    imageNumbers: plan.numbers,
    gifFrames: plan.gifFrames,
  }).content;
  await submitRound({
    chatKey: msg.chatKey,
    conv,
    content: assembleRoundContent(
      dmBase,
      {
        tags: plan.tags,
        lookHint: plan.lookHint,
        ...(memoryHint ? { memoryHint } : {}),
      },
      fish.prompts.messages,
    ),
    trigger: {
      messageId: msg.messageId,
      mentionsBot: msg.mentionsBot,
      userId: msg.userId,
      kind: "answer",
    },
    // 回复链：本轮触发本身是在回复某条消息，鱼的回应应引用触发那条
    reply: (msg.replyIds?.length ?? 0) > 0,
    ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
    ...(ctx.bypass ? { bypass: ctx.bypass } : {}),
    memory: { inbound: memoryInbound, speakers },
  });
};

/** 入站接线：所有平台的入站消息经 registry 汇流进 app 的中间件链；错误在最外层统一留痕。 */
export function listenMessages(app: { dispatch(ctx: MessageCtx): Promise<void> }): () => void {
  return () => {
    registry.onMessage((message) => {
      void app.dispatch(createMessageCtx(message)).catch((error: unknown) => {
        console.error("[鱼缸] 处理消息失败", error instanceof Error ? error.message : error);
      });
    });
  };
}

/** 启动：并行拉起全部平台适配器（单平台异常不阻塞另一平台）；QQ 连不上直接退出（协议端/地址/token 三件事自查）。 */
/** 连接所有已注册平台（startAll 已 allSettled 隔离单平台异常），再按逐平台连接态决定去留：
 *  - 一个平台都没启用 → 退出（鱼没有可服务的平台）；
 *  - 所有已启用平台都没连上 → 退出（deploy / 存活探测依赖这个退出语义）；
 *  - 只有部分平台掉线 → 不退出：其他平台照常服务，逐平台打印状态与修复提示。 */
export async function connectAdapters(): Promise<void> {
  await registry.startAll();
  const adapters = registry.list();
  if (adapters.length === 0) {
    console.error("[鱼缸] 没有已启用的平台：QQ_ENABLED=false 且 WECHAT_ENABLED 未开 / 未登录，鱼没有可服务的平台");
    process.exit(1);
  }
  for (const adapter of adapters) {
    console.log(`[鱼缸] 启动连接态 ${adapter.platform} ${adapter.isConnected() ? "已连接" : "未连接"}`);
  }
  const alive = adapters.filter((adapter) => adapter.isConnected());
  if (alive.length === 0) {
    console.error("[鱼缸] 所有已启用平台都未连上，退出：");
    for (const adapter of adapters) printPlatformHints(adapter.platform);
    process.exit(1);
  }
  // 部分平台掉线：不退出，只报告（其他平台照常服务）
  for (const adapter of adapters) {
    if (!adapter.isConnected()) {
      console.error(`[鱼缸] ⚠ ${adapter.platform} 未连上，其他平台照常服务：`);
      printPlatformHints(adapter.platform);
    }
  }
  if (!hasAnyMaster(masters)) {
    console.error("[鱼缸] 没设 MASTER_QQ / MASTER_WECHAT");
    console.error("  私聊会被当成陌生人");
  }
}

/** 逐平台的修复提示（连不上 / 未登录时打印，帮助定位是哪个平台的问题）。 */
function printPlatformHints(platform: PlatformId): void {
  if (platform === "qq") {
    console.error(`  QQ：连不上 ${config.onebotUrl}`);
    console.error("    1. 协议端启动了吗");
    console.error("    2. 地址和 token 对吗");
    console.error("    3. 跑 npm run probe 看详情");
  } else if (platform === "wechat") {
    console.error("  微信：未登录 / botToken 失效（-14 会冷却 1 小时）");
    console.error("    1. npm run wechat status 看登录态");
    console.error("    2. npm run wechat login 重新登录后重启鱼");
  }
}

/**
 * 启动恢复：群映射（drain 要知道往哪发）、历史重启文件清理、restart 通知、补发一次。
 * 必须在 OneBot 连上之后跑：restart 确认与补发都要真的发得出去。
 */
export async function restoreSessions(): Promise<void> {
  // 先把持久化的群映射读出来，这样 drain 知道该往哪个群发
  const known = await fish.harness.snapshot(ChatsDoc, ctx);
  for (const [chatKey, conversationId] of Object.entries(known?.chats ?? {})) {
    // 存键可能是映射键（chatKey#人格）：剥离后缀再灌 chatKeys，
    // 否则重启后补发 Number("qq:group:123#鲸鱼娘")=NaN，丢消息且打断后续会话补发
    chatKeys.set(String(conversationId), baseChatKey(chatKey));
    mappingKeys.set(String(conversationId), chatKey);
  }
  // 历史遗留的重启文件只清理不消费：sending 不再翻回 queued（发出多少不确定，宁可少发不重复），
  // 遗言（模型文本）不再补发
  for (const legacy of ["restart.marker", "restart.pending.json"]) {
    const legacyPath = join(DATA_HOME, legacy);
    if (existsSync(legacyPath)) {
      try { rmSync(legacyPath); } catch {}
      console.log(`[鱼缸] 已清理历史重启文件 ${legacy}`);
    }
  }
  // restart 工具留下的通知：定位触发重启的会话，启动成功后向它发一条固定机械确认
  // （restart_done，在 src/tools/restart/TOOL.md 的 tool-messages 块，经 outbox 唯一出口）。先入队再删文件：启动中途
  // 崩掉也不会重复确认——outbox 键由通知里的稳定 key 派生，幂等表会挡掉已发出的那一次
  const noticePath = join(DATA_HOME, "restart.notice.json");
  if (existsSync(noticePath)) {
    try {
      const notice = JSON.parse(readFileSync(noticePath, "utf8")) as { conversationId: string; key: string };
      const chatKey = chatKeys.get(notice.conversationId);
      if (chatKey) {
        const conv = await conversationFor(chatKey);
        await fish.enqueue(conv.id, {
          items: [fish.prompts.messages["restart_done"] ?? "重启完成"],
          at: Date.now(),
          key: `restart-done:${notice.conversationId}:${notice.key}`,
        });
        console.log(`[鱼缸] 重启确认已排队到 ${chatKey}`);
      } else {
        console.error(`[鱼缸] 重启通知找不到会话：${notice.conversationId}`);
      }
      rmSync(noticePath);
    } catch (error) {
      console.error("[鱼缸] 处理重启通知失败", error instanceof Error ? error.message : error);
      try { rmSync(noticePath); } catch {}
    }
  }
  await drainLoop();
}

/** 启动横幅：deploy 脚本等「已连接」这行判断存活。 */
export function printBanner(): void {
  const shown = describeModel(config.modelConfig);
  console.log(`[鱼缸] 已连接，模型 ${shown.provider}/${shown.model}，工具 ${fish.toolNames.join("、")}`);
  // 各平台连接态（QQ / 微信平等）：一行一个平台，未连上的也如实列出
  for (const adapter of registry.list()) {
    const account = adapter.selfId.length > 0 ? `（账号 ${adapter.selfId}）` : "";
    console.log(`[鱼缸] 平台 ${adapter.platform} ${adapter.isConnected() ? "已连接" : "未连接"}${account}`);
  }
  const remote = fishConfig().config.drawRemote;
  console.log(`[鱼缸] 视觉 ${visionModel.provider}/${visionModel.modelId}，兜底 ${visionFallbackModel ? `${visionFallbackModel.provider}/${visionFallbackModel.modelId}` : "无"}，画图规划 ${drawerModel.provider}/${drawerModel.modelId}，远程生图 ${remote.enabled ? `${remote.provider}/${remote.models[remote.provider]}` : "已关闭（drawRemote.enabled=false）"}`);
  console.log(`[鱼缸] 凭据 ${shown.key}（${shown.keySource}）`);
}

/** 开窗状态机 + 周报：都在 OneBot 连上之前起，与迁移前的模块加载时点一致。 */
export function startEngage(): void {
  void weeklyModule.onStart?.();
  // 开窗循环开始跳：每个 GROUPS 群从 closed 零计时起相位
  engageNext.start();
}

export function stopEngage(): void {
  void weeklyModule.onStop?.();
  // 先停开窗循环：退出后不再触发相位迁移回调
  engageNext.stop();
}

export async function startNews(): Promise<void> {
  await newsModule.onStart?.();
}

export function stopNews(): void {
  void newsModule.onStop?.();
}

export function startSlang(): void {
  void slangModule.onStart?.();
}

export async function stopSlang(): Promise<void> {
  await slangModule.onStop?.();
}

/** 退出前中止在途异步远程生图并冲刷 outbox（先于 closeOnebot 切断新入队，避免断 WS 后留 sending 队首卡死）。 */
export async function drainOnStop(): Promise<void> {
  drawRemoteAbort.abort();
  try {
    const sent = await fish.drain();
    if (sent > 0) console.log(`[鱼缸] 退出前补发 ${sent} 条`);
  } catch {
    // 尽力而为
  }
}

/** 停机：按注册逆序停掉全部平台适配器（先冲刷再断链，让协议端立即感知重连，不等它自己的超时）。 */
export async function closeAdapters(): Promise<void> {
  await registry.stopAll();
}

export async function closeFish(): Promise<void> {
  try {
    await fish.close();
  } catch {
    // 尽力而为
  }
}

/**
 * 优雅退出：deploy 发 SIGTERM 后跑 app.stop()（它按注册逆序跑 onStop：
 * 停调度 → 停开窗 → 冲刷 → 断 WS → 关库），15 秒兜底强制退出。
 */
export function installSignals(stop: () => Promise<void>): void {
  let closing = false;
  process.on("SIGTERM", () => {
    if (closing) return;
    closing = true;
    console.log("[鱼缸] SIGTERM，冲刷后退出");
    void (async () => {
      try {
        await stop();
      } catch {
        // 收尾失败也继续退出
      }
      process.exit(0);
    })();
    setTimeout(() => process.exit(0), 15_000).unref?.();
  });
}
