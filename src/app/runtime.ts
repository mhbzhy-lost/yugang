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
import { createRoundEngine } from "./rounds.ts";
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
  submitNewsRound: (input) => roundEngine.submitRound(input),
});
runtimeRegistry.register(newsModule);

export const newsFreezes = newsModule.freezes;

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
  chatKeyFor,
  conversationFor,
  sendBusyReplies,
} = sessions;
export { conversationFor };

const roundEngine = createRoundEngine({
  conversationFor,
  sendBusyReplies,
  hasNewsFreeze: (chatKey) => newsFreezes.has(chatKey),
  assertNewsAdmission: (chatKey, conv, trigger) => newsModule.assertAdmission(chatKey, conv, trigger),
  holdBurstForNews: (burst, conv) => newsModule.holdBurstForNews(burst, conv),
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  enrichRound: (input) => runtimeRegistry.runEnrichRound(input),
});
const {
  submitRound,
  compactWithGuard,
  flushBurst,
  submitBrowseOpportunity,
  submitShardRound,
} = roundEngine;
export { submitRound, flushBurst };

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  roundView: roundEngine.roundView,
  onFishOpened: (opened) => {
    fish = opened;
  },
});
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
