/**
 * 鱼缸运行时薄装配门面：实例化并注册各业务模块（slang / news / weekly），
 * 接线核心引擎（sessions / rounds / boot / inbound / lifecycle / engageNext），
 * 保持向 src/index.ts 与既有测试/脚本的导出面不变。
 */
import { SLANG_DB_PATH, SLANG_SYNC_LOG_PATH } from "../paths.ts";
import { engageSettingsOf } from "../fish-config.ts";
import { createEngageNext } from "../channel/engage-next.ts";
import { createInboundPipeline, createMessageCtx, gifIngestRetired, type MessageCtx } from "../inbound/pipeline.ts";
import { getBiliClient } from "../external/bili-client.ts";
import { createNewsModule } from "../external/news-runtime.ts";
import { resolveSubagentModelChain } from "../model/config.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import { createMemoryPublicizer } from "../memory/approval.ts";
import { createWeeklyModule } from "../records/weekly.ts";
import { createSlangModule, tryOpenSlangStore } from "../slang/runtime.ts";
import { createBootRuntime } from "./boot.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createRuntimeRegistry } from "./module.ts";
import { createRoundEngine } from "./rounds.ts";
import { createSessionResolver } from "./sessions.ts";
import { createAsyncJobCoordinator, type AsyncJobCoordinator } from "./async-jobs.ts";
import * as state from "./state.ts";

export {
  conversationBusy,
  isAuthorizedChatSource,
  onebot,
  recent,
  recentBySender,
  runtimeFish,
  senderHistoryKey,
} from "./state.ts";
export { createMessageCtx, gifIngestRetired, tryOpenSlangStore, type MessageCtx };

export const runtimeRegistry = createRuntimeRegistry();

const sessions = createSessionResolver({
  getFish: state.getFish,
  ctx: state.ctx,
  masters: state.masters,
  registry: state.registry,
  chatKeys: state.chatKeys,
  mappingKeys: state.mappingKeys,
  conversations: state.conversations,
  conversationLoading: state.conversationLoading,
  drainLoop: state.drainLoop,
});
export const { conversationFor } = sessions;

/** 子代理走 deps.models.streamSimple 不经 pi-durable 会话，拿到的已是单次增量：直接记入 var/usage/<day>/（不参与基线差分）。 */
const recordSubagentUsage = (chatKey: string, entry: SubagentUsageEntry, label: string): void => {
  state.usage.record(
    chatKey,
    { input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite, total: entry.input + entry.output, cost: 0 },
    Date.now(),
    label,
  );
};

// 新闻改写是宿主定时的独立 Clean Subagent（agents/news/）：不借用主鱼会话、不冻结群聊，成品经 outbox 直发。
const newsModule = createNewsModule({
  ctx: state.ctx,
  getFish: state.getFish,
  getNewsConfig: () => state.fishConfig().config.news,
  qqGroupAllowed: state.qqGroupAllowed,
  conversationFor: (chatKey) => sessions.conversationFor(chatKey),
  personaOfChatKey: (chatKey) => sessions.personaOfChatKey(chatKey),
  conversations: state.conversations,
  chatKeys: state.chatKeys,
  mappingKeys: state.mappingKeys,
  conversationDrainable: state.conversationDrainable,
  models: state.models,
  circuit: state.modelCircuit,
  chainOf: (chatKey) => resolveSubagentModelChain(state.modelsForChat(chatKey), "news"),
  recordUsage: (chatKey, entries, label) => { for (const entry of entries) recordSubagentUsage(chatKey, entry, label); },
});
runtimeRegistry.register(newsModule);

const slangModule = createSlangModule({
  dbPath: SLANG_DB_PATH,
  syncLogPath: SLANG_SYNC_LOG_PATH,
  getSlangConfig: () => state.fishConfig().config.slang,
  getFish: state.getFish,
  models: state.models,
  mainModel: state.mainModel,
  mainFallbacks: state.modelSelection.fallbacks.main.map((c) => ({ provider: c.providerId, modelId: c.modelId })),
  circuit: state.modelCircuit,
  embeddingConfig: state.modelSelection.embedding,
  appendUsage: (chat, snap, at, key) => state.usage.append(chat, snap, at, key),
});
runtimeRegistry.register(slangModule);

const weeklyModule = createWeeklyModule({
  homeDir: state.HOME,
  mediaRoot: state.config.mediaRoot,
  masters: state.masters,
  getWeeklyGroupId: () => state.fishConfig().config.weeklyGroupId,
  getFish: state.getFish,
  drainLoop: state.drainLoop,
});
runtimeRegistry.register(weeklyModule);

const roundEngine = createRoundEngine({
  conversationFor: sessions.conversationFor,
  sendBusyReplies: sessions.sendBusyReplies,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  enrichRound: (input) => runtimeRegistry.runEnrichRound(input),
  // 异步回注队列的唤醒点与在途尾段：协调器在下方创建，这里只做懒取值（闭包运行时它已就位）
  notifyIdle: (chatKey) => {
    asyncJobsModule.notifyIdle(chatKey).catch((error: unknown) => {
      console.error(`[鱼缸] 异步回注出队异常 ${chatKey}`, error instanceof Error ? error.message : String(error));
    });
  },
  inflightHint: (chatKey) => asyncJobsModule.formatInFlightHint(chatKey),
  // 惰性箭头：engageNext 在下方才建，但回调只在轮次提交时才调用，无环无 TDZ
  noteActivity: (chatKey) => engageNext.noteActivity(chatKey),
});
export const { submitRound, flushBurst } = roundEngine;
export const isConversationBusy = roundEngine.isConversationBusy;
export const roundView = roundEngine.roundView;

/**
 * 异步任务调度器（Spec §3.3）：并发槽、空闲排队回注、停机、用量记账与 [在途任务] 尾段。
 * 忙判定统一走 roundEngine.isConversationBusy（覆盖群聊 / 非 engage 群 / 私聊）；回注轮走 roundEngine.submitRound，
 * 由 rounds.ts 以 injection 级登记 round-guard 并在 triggerOf 里保持 userId 必空。
 */
const asyncJobsModule: AsyncJobCoordinator = createAsyncJobCoordinator({
  isConversationBusy: roundEngine.isConversationBusy,
  conversationFor: sessions.conversationFor,
  submitRound: roundEngine.submitRound,
  recordUsage: recordSubagentUsage,
  messages: () => state.getFish().prompts.messages,
  log: (message) => console.log(`[鱼缸] ${message}`),
});
export const asyncJobs: AsyncJobCoordinator = asyncJobsModule;
/** 停机钩子：src/index.ts 经 app.onStop 注册在 drainOnStop 之后（逆序执行 ⇒ 先中止在途任务再冲刷 outbox）。 */
export const stopAsyncJobs = asyncJobsModule.stop;

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  // 画师直发时按 chatKey 现解析当前活跃会话（生图期间 /切换人格 后成品落新会话）
  conversationFor: sessions.conversationFor,
  roundView: roundEngine.roundView,
  asyncJobs: asyncJobsModule,
});

const publicizePendingForApproval = createMemoryPublicizer({
  getFish: state.getFish,
  models: state.models,
  mainModel: state.mainModel,
  mainFallbacks: state.modelSelection.fallbacks.main.map((c) => ({ provider: c.providerId, modelId: c.modelId })),
  circuit: state.modelCircuit,
});

const syncBiliBudget = (): void => {
  getBiliClient().setDailyBudget(state.fishConfig().config.video.dailyBudget);
};
syncBiliBudget();

const engageNext = createEngageNext({
  groups: () => state.engageChatKeys(),
  busy: (chatKey) => {
    for (const conv of state.conversations.values()) {
      if (state.chatKeys.get(String(conv.id)) === chatKey && state.conversationBusy(conv.id)) return true;
    }
    return false;
  },
  onShard: (chatKey, items) => roundEngine.submitShardRound(chatKey, items),
  onFreeIdle: (chatKey, gate) => roundEngine.submitBrowseOpportunity(chatKey, gate),
  yieldTo: (chatKey) => inbound.debouncer.pendingOf(chatKey).length > 0,
  config: (chatKey: string) => {
    syncBiliBudget();
    const s = engageSettingsOf(state.fishConfig().config, chatKey);
    return { freeSeconds: s.freeSeconds, freeBrowsePerHour: s.freeBrowsePerHour, freeBatchMax: s.freeBatchMax };
  },
  log: (message) => console.log(`[鱼缸] ${message}`),
  onError: (error) => console.error("[鱼缸] 搭话回调失败", error instanceof Error ? error.message : error),
});

const inbound = createInboundPipeline({
  getFish: state.getFish,
  ctx: state.ctx,
  masters: state.masters,
  groupsByPlatform: state.groupsByPlatform,
  bypassGroups: state.config.bypassGroups,
  drawGroups: state.config.drawGroups,
  homeDir: state.HOME,
  mediaRoot: state.config.mediaRoot,
  registry: state.registry,
  isAuthorizedChatSource: state.isAuthorizedChatSource,
  rawMemoryText: state.rawMemoryText,
  memoryTextOf: state.memoryTextOf,
  recent: state.recent,
  recentCap: state.recentCap,
  rememberBySender: state.rememberBySender,
  scrubRecentMessage: state.scrubRecentMessage,
  nameToQq: state.nameToQq,
  chatlog: state.chatlog,
  fishConfig: state.fishConfig,
  drawRemoteAbort: state.drawRemoteAbort,
  workingTextOf: state.workingTextOf,
  drawStageTextOf: state.drawStageTextOf,
  chatKeyFor: sessions.chatKeyFor,
  mappingKeys: state.mappingKeys,
  publicizePendingForApproval,
  conversationFor: sessions.conversationFor,
  // 入站管线（机械命令 /new /压缩 与私聊轮）的忙判定必须覆盖 activeSubmitRounds：私聊轮不登记 engage inFlight，
  // state.conversationBusy 看不到在途私聊轮，会让 /new、/压缩 或新私聊消息并发压坏活跃轮
  conversationBusy: roundEngine.isConversationBusy,
  sendBusyReplies: sessions.sendBusyReplies,
  compactWithGuard: roundEngine.compactWithGuard,
  drainLoop: state.drainLoop,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  inlineVisionOn: state.inlineVisionOn,
  submitRound: roundEngine.submitRound,
  onFlushBurst: roundEngine.flushBurst,
});
export const {
  debouncer,
  setFlushSink,
  normalizeInbound,
  commandsStage,
  gateStage,
  groupWindowStage,
  privateChatStage,
  listenMessages,
} = inbound;

const lifecycle = createLifecycle({
  getFish: state.getFish,
  ctx: state.ctx,
  registry: state.registry,
  masters: state.masters,
  chatKeys: state.chatKeys,
  mappingKeys: state.mappingKeys,
  conversationFor: sessions.conversationFor,
  drainLoop: state.drainLoop,
  drawRemoteAbort: state.drawRemoteAbort,
  fishConfig: state.fishConfig,
  config: state.config,
  visionModel: state.visionModel,
  visionFallbackModel: state.visionFallbackModel,
  drawerModel: state.drawerModel,
});
export const {
  connectAdapters,
  restoreSessions,
  printBanner,
  drainOnStop,
  closeAdapters,
  closeFish,
  installSignals,
} = lifecycle;

export async function startEngage(): Promise<void> {
  await weeklyModule.onStart?.();
  engageNext.start();
}
export async function stopEngage(): Promise<void> {
  await weeklyModule.onStop?.();
  engageNext.stop();
}
export async function startNews(): Promise<void> {
  await newsModule.onStart?.();
}
export async function stopNews(): Promise<void> {
  await newsModule.onStop?.();
}
export async function startSlang(): Promise<void> {
  await slangModule.onStart?.();
}
export async function stopSlang(): Promise<void> {
  await slangModule.onStop?.();
}
