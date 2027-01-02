/**
 * 鱼缸运行时薄装配门面：实例化并注册各业务模块（slang / news / weekly），
 * 接线核心引擎（sessions / rounds / boot / inbound / lifecycle / engageNext），
 * 保持向 src/index.ts 与既有测试/脚本的导出面不变。
 */
import { join } from "node:path";
import { AGENTS_ROOT, FISH_CONFIG_PATH, MEDIA_ROOT, SCREENSHOTS_MEDIA_ROOT, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH, SNAPSHOTS_DIR } from "../paths.ts";
import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import type { RecentChatMessage } from "../channel/debounce.ts";
import { createMarkdownCardRendererFromEnv } from "./screenshot-wiring.ts";
import { groupSocialTracker } from "./group-social-tracker.ts";
import { loadAgentBundle } from "../prompt/index.ts";
import { createWorkerHostDeps, pickWorkerCandidateModel, resolveUnifiedWorkerCandidates } from "./worker-wiring.ts";
import { startPiWorkerHostBridge, type PiWorkerHostBridge } from "../pi-worker-bridge/host-bridge.ts";
import { createPiSrtWorkerTurnRunner } from "../pi-worker-bridge/client.ts";
import { createWorkerOutboxEnqueuer } from "./worker-outbox.ts";
import { createRuntimeToolsetDeps, type HarnessRemindFacade } from "./worker-wiring-runtime.ts"; // 生产内核接线（browser / draw / remind / download）
import { createQqDownloadFetcher } from "../commands/download-input.ts";
import { resolveAria2Config } from "../external/aria2.ts";
import { resolveDownloadBackends, resolveQBittorrentConfig } from "../external/qbittorrent.ts";
import { resolveEffectiveDownloadDir } from "../fish-config-download.ts";
import { createHttpBrowserClient, type BrowserClient } from "../browser/client.ts";
import { createSnapshotModule } from "./snapshot-module.ts";
import { baseChatKey, formatChatKey, isGroupChatKey, isMasterUserOn, platformOfChatKey, type PlatformId } from "../channel/address.ts";
import { engageSettingsOf, isChatDrawEnabled, toggleChatDrawInConfig } from "../fish-config.ts";
import { createEngageNext, FREE_BROWSE_QUIET_MS } from "../channel/engage-next.ts";
import { isReplayManualBeatsEnabled, replayNow, setReplayNowOverride } from "./replay-hooks.ts";
import { appendWarmReadToRecent, startReplayControlServerFromEnv, type ReplayControlServer } from "./replay-control.ts";
import { sumUsage } from "../records/usage.ts";
import { ChatsDoc, OutboxDoc, WatchDoc } from "../store.ts";
import { UsageDoc } from "@earendil-works/pi-durable";
import { resolveGeminiSearchConfig } from "../external/x-search.ts";
import { resolveSauceNaoKey } from "../external/saucenao.ts";
import { createInboundPipeline, createMessageCtx, type MessageCtx } from "../inbound/pipeline.ts";
import { getBiliClient } from "../external/bili-client.ts";
import { createNewsModule } from "../external/news-runtime.ts";
import { resolveRouterModelChain, resolveSubagentModelChain } from "../model/config.ts";
import { subagentRefsOfChain } from "../subagents/model-refs.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import { createMemoryPublicizer } from "../memory/approval.ts";
import { createWeeklyModule } from "../records/weekly.ts";
import { createSlangModule, tryOpenSlangStore } from "../slang/runtime.ts";
import { createMemeSuggestEnricher, MemeSuggestCache } from "../media/meme-suggest.ts";
import { createBootRuntime, isStyleGuardForChat, resolveDeepSeekSearchKey } from "./boot.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createRuntimeRegistry } from "./module.ts";
import { createRoundEngine } from "./rounds.ts";
import { createFencedOcrLookup, ocrCache } from "./ocr-runtime.ts";
import { createSessionResolver } from "./sessions.ts";
import { createAsyncJobCoordinator, loadDeliveredDrawImageBlocks, type AsyncJobCoordinator } from "./async-jobs.ts";
import { createPersonaSwitchWatchRefresher } from "../qq/watch-state.ts";
import { createSandboxClient, type SandboxClient } from "../sandbox/client.ts";
import * as state from "./state.ts";

export {
  conversationBusy,
  isAuthorizedChatSource,
  onebot,
  recent,
  recentBySender,
  senderHistoryKey,
} from "./state.ts";
export { createMessageCtx, tryOpenSlangStore, type MessageCtx };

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
// 沙盒自主翻阅模式与主鱼 sandbox_* 工具共用同一个 sidecar（SANDBOX_URL）；联网核实腿与主鱼 search 工具同源取凭据。
/**
 * sidecar 地址唯一读法：主鱼五件套工具由 boot.ts 同源读 SANDBOX_URL，这里只做透传。
 * 工厂函数——消费方必须调用取实例（新闻沙盒、/eh 子代理受控沙盒与私聊 /new 的会话沙盒销毁共用）。
 */
const sandboxUrlOf = (): string | undefined => process.env.SANDBOX_URL?.trim() || undefined;
const newsSandboxClient = (): SandboxClient | undefined => {
  const url = sandboxUrlOf();
  return url ? createSandboxClient({ baseUrl: url }) : undefined;
};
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
  sandboxClient: newsSandboxClient,
  searchDeps: () => ({
    searchKey: resolveDeepSeekSearchKey(state.modelSelection.main.credentialsPath),
    geminiSearch: resolveGeminiSearchConfig(state.modelSelection.main.configSource, state.modelSelection.main.credentialsPath),
  }),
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
  sandboxRoot: state.config.sandboxRoot,
  masters: state.masters,
  getWeeklyGroupId: () => state.fishConfig().config.weeklyGroupId,
  getFish: state.getFish,
  drainLoop: state.drainLoop,
});
runtimeRegistry.register(weeklyModule);

// 群数据采集（Phase 1）：每日 04:30 后对白名单群低频拍快照（成员全量 / 精华 / 相册），串行 + 群间 ≥ 3s，当天幂等
const snapshotModule = createSnapshotModule({
  snapshotRoot: SNAPSHOTS_DIR,
  groups: () => [...state.config.groups],
  source: state.onebot,
  log: (message) => console.log(`[鱼缸] ${message}`),
});
runtimeRegistry.register(snapshotModule);

// 前置单跳表情包反应预判与候选编号缓存（方案 3）：与记忆召回并行，冷却期零 LLM 调用、2500ms 超时不污染熔断器
const memeSuggestCache = new MemeSuggestCache();
let cachedMemeSuggestEnricher: ReturnType<typeof createMemeSuggestEnricher> | undefined;
runtimeRegistry.register({
  name: "meme-suggest",
  fishOptions: () => ({
    resolveSuggestedMeme: (convId, token) => memeSuggestCache.resolve(convId, token),
  }),
  enrichRound: (input) => {
    cachedMemeSuggestEnricher ??= createMemeSuggestEnricher({
      mediaRoot: state.config.mediaRoot,
      prompts: state.getFish().prompts,
      cache: memeSuggestCache,
      candidatesOf: (chatKey) => subagentRefsOfChain(resolveRouterModelChain(state.modelsForChat(chatKey))),
      memeCooldownMs: () => Math.round(state.fishConfig().config.memeCooldownMinutes * 60_000),
      models: state.models,
      circuit: state.modelCircuit,
      log: (msg) => console.log(`[鱼缸] ${msg}`),
      recordUsage: (chatKey, rawUsage) => {
        const u = rawUsage as Partial<SubagentUsageEntry> | undefined;
        if (!u || typeof u.input !== "number") return;
        recordSubagentUsage(
          chatKey,
          {
            input: u.input,
            output: u.output ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
          },
          "system:meme-suggest",
        );
      },
    });
    return cachedMemeSuggestEnricher(input);
  },
});

/** 对外统一忙判定：覆盖 roundEngine 在途/换页以及私聊准备期（pipeline 内部自检仍直读 roundEngine.isConversationBusy，防自我死锁）。 */
function isChatConversationBusy(convId: string | number): boolean {
  const key = sessions.chatKeyFor(convId);
  return roundEngine.isConversationBusy(convId) || (key !== undefined && inbound.isPrivatePreparing(key));
}

const roundEngine = createRoundEngine({
  conversationFor: sessions.conversationFor,
  sendBusyReplies: sessions.sendBusyReplies,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  enrichRound: (input) => runtimeRegistry.runEnrichRound(input),
  // 异步回注队列的唤醒点与在途尾段：优先消费私聊待合并积压，无积压才放行异步回注（闭包运行时 inbound 与 asyncJobsModule 均已就位）
  notifyIdle: (chatKey) => {
    void inbound.flushPrivateBacklog(chatKey).then((flushed) => {
      if (flushed) return;
      return asyncJobsModule.notifyIdle(chatKey);
    }).catch((error: unknown) => {
      console.error(`[鱼缸] 空闲队列出队异常 ${chatKey}`, error instanceof Error ? error.message : String(error));
    });
  },
  inflightHint: (chatKey) => asyncJobsModule.formatInFlightHint(chatKey),
  chatDrawReadyOf: (chatKey) =>
    isChatDrawEnabled(state.fishConfig().config.chatDraw, chatKey)
    && state.fishConfig().config.drawEnabled !== false
    && Boolean(process.env.COMFYUI_URL?.trim())
    && Boolean(process.env.LOCAL_DRAW_LLM_URL?.trim())
    && !asyncJobsModule.listForChat(chatKey).some((job) => (job.kind === "draw" || job.kind === "worker") && job.status === "running"),
  noteActivity: (chatKey) => engageNext.noteActivity(chatKey), workerHostOf: () => workerHost, asyncJobsOf: () => asyncJobsModule, recordRouterUsage: (chatKey, entry) => recordSubagentUsage(chatKey, entry, "router"), drawEnabledOf: () => state.fishConfig().config.drawEnabled !== false,
  lookupOcr: (realPath) => ocrCache.get(realPath, { waitMs: 300, onDemand: false }),
  lookupRouterOcr: createFencedOcrLookup({ cache: ocrCache, mediaRoot: state.config.mediaRoot, sandboxRoot: state.config.sandboxRoot, waitMs: 300, onDemand: false }),
  isStyleGuardModelOf: (chatKey) => isStyleGuardForChat(chatKey),
});
// 群 / 好友撤回 → 轮引擎与私聊待合并队列同步剔除该消息（state 的 OneBot 回调经此注册器接到引擎，避免 state ↔ runtime 循环依赖）
state.setRecallScrubHook((chatKey, messageId) => {
  roundEngine.scrubRecalledMessage(chatKey, messageId);
  inbound.scrubPrivateBacklog(chatKey, messageId);
});
export const { submitRound, flushBurst } = roundEngine;
export const lastRoundOutcomeOf = roundEngine.lastRoundOutcomeOf;
export const isConversationBusy = roundEngine.isConversationBusy;
export const roundView = roundEngine.roundView;

/**
 * 异步任务调度器（Spec §3.3）：并发槽、空闲排队回注、停机、用量记账与 [在途任务] 尾段。
 * 忙判定统一走 isChatConversationBusy（覆盖群聊 / 非 engage 群 / 私聊及私聊准备期）；回注轮走 roundEngine.submitRound，
 * 由 rounds.ts 以 injection 级登记 round-guard 并在 triggerOf 里保持 userId 必空。
 */
const asyncJobsModule: AsyncJobCoordinator = createAsyncJobCoordinator({
  isConversationBusy: isChatConversationBusy,
  conversationFor: sessions.conversationFor,
  submitRound: roundEngine.submitRound,
  recordUsage: recordSubagentUsage,
  messages: () => state.getFish().prompts.messages,
  loadDrawImageBlocks: (mediaPaths, chatKey) =>
    loadDeliveredDrawImageBlocks(mediaPaths, MEDIA_ROOT, undefined, {
      ...(chatKey !== undefined ? { chatKey } : {}),
      sandboxRoot: state.config.sandboxRoot,
    }),
  log: (message) => console.log(`[鱼缸] ${message}`),
});
export const asyncJobs: AsyncJobCoordinator = asyncJobsModule;
/** 停机钩子：src/index.ts 经 app.onStop 注册在 drainOnStop 之后（逆序执行 ⇒ 先中止在途任务再冲刷 outbox）。 */
export const stopAsyncJobs = asyncJobsModule.stop;

// ── 统一全能一次性 Worker 宿主装配（主鱼 dispatch 与人类 /do 共享；无多轮 CodingSessionStore）──
let piWorkerBridge: PiWorkerHostBridge | undefined;
const piSrtRunTurn = createPiSrtWorkerTurnRunner({
  bridgeOf: () => piWorkerBridge,
  sidecarUrlOf: () => process.env.PI_WORKER_SIDECAR_URL,
  sidecarTokenOf: () => process.env.PI_WORKER_SIDECAR_TOKEN,
});

const workerHost = createWorkerHostDeps({
  workerBackendOf: () => state.fishConfig().config.workerBackend ?? "legacy",
  piSrtRunTurn,
  models: state.models,
  systemTemplate: loadAgentBundle(AGENTS_ROOT, "worker").systemPrompt,
  ehGroups: state.config.ehGroups,
  aria2Configured: resolveDownloadBackends().configured,
  toolsetDeps: createRuntimeToolsetDeps({ getToolDeps: () => state.getFish().toolDeps, harnessOf: () => state.getFish().harness as unknown as HarnessRemindFacade, ctx: state.ctx,
    conversationIdOf: async (chatKey) => (await sessions.conversationFor(chatKey)).id as never, renderQqScreenshot: state.qqScreenshotService, agentsRoot: AGENTS_ROOT }),
  drawEnabledOf: () => state.fishConfig().config.drawEnabled !== false,
  gifAutoCollectOf: () => state.fishConfig().config.gifAutoCollect === true,
  screenshotAvailable: Boolean(process.env.RENDERER_URL?.trim() && process.env.RENDERER_TOKEN?.trim()),
  extraSecrets: [...resolveDownloadBackends().secrets],
  mediaRoot: state.config.mediaRoot,
  sandboxRoot: state.config.sandboxRoot,
  resolveCandidates: (chatKey) => {
    const m = state.modelsForChat(chatKey ?? "");
    return resolveUnifiedWorkerCandidates({
      worker: pickWorkerCandidateModel(m.worker),
      fallbacks: (m.fallbacks?.worker ?? []).map(pickWorkerCandidateModel),
      main: pickWorkerCandidateModel(m.main),
    });
  },
  log: (msg) => console.log(`[鱼缸] worker ${msg}`),
  enqueueOutbox: createWorkerOutboxEnqueuer({
    conversationFor: (chatKey) => sessions.conversationFor(chatKey),
    enqueue: (conversationId, payload, options) => state.getFish().enqueue(conversationId, payload, options),
    drain: () => state.drainLoop(),
  }),
  renderMarkdownCard: (() => {
    const r = createMarkdownCardRendererFromEnv(process.env, { screenshotsRoot: SCREENSHOTS_MEDIA_ROOT, screenshotsRootOf: (chatKey) => { const root = chatSandboxRoot(state.config.sandboxRoot, chatKey); return root ? join(root, "screenshots") : SCREENSHOTS_MEDIA_ROOT; } });
    return r ? async (md: string, chatKey?: string) => (await r({ markdown: md }, chatKey ?? ""))?.mediaRef : undefined;
  })(),
  onUsage: (entry, chatKey) => recordSubagentUsage(chatKey ?? "", entry, "worker"),
});

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  // 画师直发时按 chatKey 现解析当前活跃会话（生图期间 /切换人格 后成品落新会话）
  conversationFor: sessions.conversationFor,
  roundView: roundEngine.roundView,
  asyncJobs: asyncJobsModule,
  workerHost,
  ehGroups: state.config.ehGroups,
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
  quietMs: FREE_BROWSE_QUIET_MS,
  config: (chatKey: string) => {
    syncBiliBudget();
    const s = engageSettingsOf(state.fishConfig().config, chatKey);
    return { freeSeconds: s.freeSeconds, freeBrowsePerHour: s.freeBrowsePerHour, freeBatchMax: s.freeBatchMax };
  },
  log: (message) => console.log(`[鱼缸] ${message}`),
  onError: (error) => console.error("[鱼缸] 搭话回调失败", error instanceof Error ? error.message : error),
  now: replayNow,
  manualBeats: isReplayManualBeatsEnabled(),
});

const peerMessageRecorder = (chatKey: string, line: RecentChatMessage): void => { const at = replayNow(); groupSocialTracker.recordPeerMessage(chatKey, { msgId: line.messageId !== undefined ? String(line.messageId) : String(line.arrivalSeq ?? at), speakerId: String(line.userId), speakerName: line.nickname, text: line.text, at, isSelf: false }); };

const inbound = createInboundPipeline({
  getFish: state.getFish,
  ctx: state.ctx,
  masters: state.masters,
  groupsByPlatform: state.groupsByPlatform,
  bypassGroups: state.config.bypassGroups,
  drawGroups: state.config.drawGroups,
  homeDir: state.HOME,
  mediaRoot: state.config.mediaRoot,
  sandboxRoot: state.config.sandboxRoot,
  lookupOcr: (realPath) => ocrCache.get(realPath, { waitMs: 300, onDemand: false }),
  registry: state.registry,
  isAuthorizedChatSource: state.isAuthorizedChatSource,
  rawMemoryText: state.rawMemoryText,
  memoryTextOf: state.memoryTextOf,
  recent: state.recent,
  recentCap: state.recentCap,
  rememberBySender: state.rememberBySender,
  recordPeerMessage: peerMessageRecorder,
  scrubRecentMessage: (chatKey, userId, messageId, arrivalSeq) => { state.scrubRecentMessage(chatKey, userId, messageId, arrivalSeq); },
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
  // `/关注` 机械命令（2026-12-22 自 watch 工具迁出）：号码校验用当前群的现拉名单，名单变更整份替换内存镜像
  groupMembersOf: async (conversationId) => {
    const chatKey = sessions.chatKeyFor(conversationId);
    if (!chatKey || !isGroupChatKey(chatKey)) return [];
    return state.registry.forChatKey(chatKey)?.groupMembers?.(chatKey, 10_000) ?? [];
  },
  onWatchChanged: (conversationId, people) => {
    const chatKey = sessions.chatKeyFor(conversationId);
    if (chatKey) state.applyWatched(chatKey, [...people]);
  },
  toggleChatDraw: (chatKey) => toggleChatDrawInConfig(FISH_CONFIG_PATH, chatKey).enabled,
  chatDrawAllowedGroups: () => new Set(state.fishConfig().config.chatDraw.allowedGroups),
  drainLoop: state.drainLoop,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  inlineVisionOn: state.inlineVisionOn,
  submitRound: roundEngine.submitRound,
  onFlushBurst: roundEngine.flushBurst,
  // 群内身份 / 专属头衔补齐（Task 5）：热命中同步、冷缓存单飞 await；缓存层绝不抛错
  resolveGroupSenderMeta: (chatKey, userId) => state.groupMemberMeta.resolve(chatKey, userId),
  // 消息截图机械命令（2026-12-19 Phase 2，解析与权限判定都在 src/commands）：非主人白名单 = .env GROUPS；热配置懒取值；
  // 渲染服务按 RENDERER_URL 构造（未配置即 undefined → 回未配置提示）；顶栏群名懒取缓存
  screenshotGroups: new Set(state.config.groups),
  // `/avscan` 截图搜番机械命令：非主人白名单与消息截图命令同口径 = .env GROUPS（解析、权限判定、压图与回执都在 src/commands）
  avscanGroups: new Set(state.config.groups),
  screenshotConfig: () => state.fishConfig().config.screenshot,
  renderQqScreenshot: state.qqScreenshotService,
  groupNameOf: state.groupNameOf,
  onPersonaSwitched: (() => {
    const refreshWatch = createPersonaSwitchWatchRefresher({
      getPersonas: () => state.getFish().personas,
      snapshotChats: () => state.getFish().harness.snapshot(ChatsDoc, state.ctx),
      snapshotWatch: (convId) => state.getFish().harness.snapshot(WatchDoc, convId as never, state.ctx),
      apply: (chatKey, people) => state.applyWatched(chatKey, people),
    });
    return async (chatKey, persona) => {
      roundEngine.resetGroupPresence(chatKey);
      await refreshWatch(chatKey, persona);
    };
  })(),
  // `/eh` 闸前直通命令接线：白名单 / 热开关 / eh 模型链 / 运行器 / 熔断器 / 用量记账
  ehGroups: state.config.ehGroups,
  browserEnabled: () => state.fishConfig().config.browserEnabled,
  ehChainOf: (chatKey) => subagentRefsOfChain(resolveSubagentModelChain(state.modelsForChat(chatKey), "eh")),
  models: state.models,
  modelCircuit: state.modelCircuit,
  recordEhUsage: (chatKey, entries, label) => { for (const entry of entries) recordSubagentUsage(chatKey, entry, label); },
  // /eh 子代理的受控沙盒（打包 zip 等）：与主鱼 sandbox_* 同源取 SANDBOX_URL，子代理内部按 `${conversationId}#eh` 隔离命名空间
  sandboxUrl: sandboxUrlOf(),
  // /eh 子代理辅助联网搜索（反查中文译名 → EH tag）：凭据与主鱼 search 工具 / 新闻模块同源取 auth.json / models.json，未配置即无搜索能力
  searchKey: resolveDeepSeekSearchKey(state.modelSelection.main.credentialsPath),
  geminiSearch: resolveGeminiSearchConfig(state.modelSelection.main.configSource, state.modelSelection.main.credentialsPath),
  // `/eh` 子代理以图反查 `saucenao`：凭据同源取 auth.json 的 saucenao.key，未配置即无反查能力（工具执行期按 isError 回未配置）
  sauceNaoKey: resolveSauceNaoKey(state.modelSelection.main.credentialsPath),
  // `/do` 闸前直通命令：非主人白名单 = .env GROUPS（仅 QQ 平台群聊生效）
  codingGroups: new Set(state.config.groups),
  workerHost,
  ehGroups: state.config.ehGroups,
  download: {
    aria2Config: () => resolveAria2Config(),
    qbittorrentConfig: () => resolveQBittorrentConfig(),
    downloadDir: () => resolveEffectiveDownloadDir(state.fishConfig().config.download.dir, resolveDownloadBackends().defaultDownloadDir),
    chainOf: (chatKey) => subagentRefsOfChain(resolveSubagentModelChain(state.modelsForChat(chatKey), "worker")),
    models: state.models,
    modelCircuit: state.modelCircuit,
    recordUsage: (chatKey, entries, label) => { for (const entry of entries) recordSubagentUsage(chatKey, entry, label); },
    fetcher: createQqDownloadFetcher(state.onebot),
  },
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
  prewarmGroupMemberMeta: () => {
    void state.groupMemberMeta.prewarm(state.config.groups);
  },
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

let replayControlServer: ReplayControlServer | undefined;

export async function startEngage(): Promise<void> {
  await weeklyModule.onStart?.();
  await snapshotModule.onStart?.();
  engageNext.start();
  if (!replayControlServer) {
    replayControlServer = await startReplayControlServerFromEnv({
      engageNext,
      hasDebouncerPending: () => inbound.debouncer.hasPending(),
      hasPrivateBacklogPending: () => inbound.hasPrivateBacklogPending(),
      isConversationBusy: (convKey) => isChatConversationBusy(convKey),
      conversations: () => {
        const list: { chatKey: string; id: typeof state.conversations extends Map<string, infer V> ? V["id"] : never }[] = [];
        for (const [chatKey, conv] of state.conversations.entries()) list.push({ chatKey, id: conv.id });
        return list;
      },
      asyncJobsIdle: () => asyncJobs.isIdle(),
      pendingAsyncJobs: () => asyncJobs.pendingTotal(),
      hasPendingOutbox: async () => {
        const fish = state.getFish();
        for (const conv of state.conversations.values()) {
          const outbox = await fish.harness.snapshot(OutboxDoc, conv.id, state.ctx).catch(() => undefined);
          if (outbox && (outbox.queue.length > 0 || outbox.sending !== undefined)) return true;
        }
        return false;
      },
      usageSnapshotOf: async (convId) => {
        const fish = state.getFish();
        const doc = await fish.harness.snapshot(UsageDoc, convId, state.ctx);
        return sumUsage(doc);
      },
      lastRoundOutcomeOf: (chatKey) => roundEngine.lastRoundOutcomeOf(chatKey),
      drainLoop: async () => {
        await state.drainLoop();
      },
      appendWarmRead: (chatKey, messages) => appendWarmReadToRecent({ recent: state.recent, recentCap: state.recentCap, rememberBySender: state.rememberBySender, onLine: peerMessageRecorder }, chatKey, messages),
    });
  }
}
export async function stopEngage(): Promise<void> {
  if (replayControlServer) {
    const srv = replayControlServer;
    replayControlServer = undefined;
    await srv.close();
  }
  setReplayNowOverride(null);
  await snapshotModule.onStop?.();
  await weeklyModule.onStop?.();
  engageNext.stop();
  inbound.clearPrivateBacklog();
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
export async function startPiWorkerBridge(): Promise<void> {
  if (!process.env.PI_WORKER_SIDECAR_URL?.trim()) return;
  const port = Number(process.env.PI_WORKER_BRIDGE_PORT ?? "9351");
  piWorkerBridge = await startPiWorkerHostBridge({
    host: "0.0.0.0",
    advertiseHost: "fish.internal",
    port: Number.isFinite(port) && port > 0 ? port : 9351,
    models: state.models,
    modelCircuit: state.modelCircuit,
  });
  console.log(`[鱼缸] pi-worker bridge listening on ${piWorkerBridge.baseUrl}`);
}
export async function stopPiWorkerBridge(): Promise<void> {
  if (!piWorkerBridge) return;
  const bridge = piWorkerBridge;
  piWorkerBridge = undefined;
  await bridge.close();
}
