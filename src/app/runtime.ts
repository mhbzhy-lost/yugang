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
import { createInboundPipeline, createMessageCtx, gifIngestRetired, type MessageCtx } from "../channel/inbound.ts";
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

const weeklyModule = createWeeklyModule({
  homeDir: HOME,
  mediaRoot: config.mediaRoot,
  masters,
  getWeeklyGroupId: () => fishConfig().config.weeklyGroupId,
  getFish,
  drainLoop,
});
runtimeRegistry.register(weeklyModule);

const inbound = createInboundPipeline({
  getFish,
  ctx,
  masters,
  groupsByPlatform,
  bypassGroups: config.bypassGroups,
  drawGroups: config.drawGroups,
  homeDir: HOME,
  mediaRoot: config.mediaRoot,
  registry,
  isAuthorizedChatSource,
  rawMemoryText,
  memoryTextOf,
  recent,
  recentCap,
  rememberBySender,
  scrubRecentMessage,
  nameToQq,
  chatlog,
  fishConfig,
  drawRemoteAbort,
  workingTextOf,
  drawStageTextOf,
  chatKeyFor,
  mappingKeys,
  publicizePendingForApproval,
  conversationFor,
  conversationBusy,
  sendBusyReplies,
  compactWithGuard,
  drainLoop,
  hasNewsFreeze: (chatKey) => newsFreezes.has(chatKey),
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  inlineVisionOn,
  submitRound,
  onFlushBurst: flushBurst,
});

export { createMessageCtx, gifIngestRetired, type MessageCtx };
export const {
  debouncer,
  setFlushSink,
  normalizeInbound,
  commandsStage,
  gateStage,
  newsFreezeStage,
  groupWindowStage,
  privateChatStage,
  listenMessages,
} = inbound;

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
