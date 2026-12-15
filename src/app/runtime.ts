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
import { createNewsModule, NewsDeadlineError } from "../external/news-runtime.ts";
import { createMemoryPublicizer } from "../memory/approval.ts";
import { createWeeklyModule } from "../records/weekly.ts";
import { createSlangModule, tryOpenSlangStore } from "../slang/runtime.ts";
import { createBootRuntime } from "./boot.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createRuntimeRegistry } from "./module.ts";
import { createRoundEngine } from "./rounds.ts";
import { createSessionResolver } from "./sessions.ts";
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
export { createMessageCtx, gifIngestRetired, NewsDeadlineError, tryOpenSlangStore, type MessageCtx };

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
  conversationBusy: state.conversationBusy,
  conversationDrainable: state.conversationDrainable,
  drainLoop: state.drainLoop,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  submitNewsRound: (input) => roundEngine.submitRound(input),
});
runtimeRegistry.register(newsModule);
export const newsFreezes = newsModule.freezes;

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
  hasNewsFreeze: (chatKey) => newsFreezes.has(chatKey),
  assertNewsAdmission: (chatKey, conv, trigger) => newsModule.assertAdmission(chatKey, conv, trigger),
  holdBurstForNews: (burst, conv) => newsModule.holdBurstForNews(burst, conv),
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  enrichRound: (input) => runtimeRegistry.runEnrichRound(input),
  // 惰性箭头：engageNext 在下方才建，但回调只在轮次提交时才调用，无环无 TDZ
  noteActivity: (chatKey) => engageNext.noteActivity(chatKey),
});
export const { submitRound, flushBurst } = roundEngine;

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  roundView: roundEngine.roundView,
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
    if (newsFreezes.has(chatKey)) return true;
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
  conversationBusy: state.conversationBusy,
  sendBusyReplies: sessions.sendBusyReplies,
  compactWithGuard: roundEngine.compactWithGuard,
  drainLoop: state.drainLoop,
  hasNewsFreeze: (chatKey) => newsFreezes.has(chatKey),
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
  newsFreezeStage,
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
