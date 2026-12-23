/**
 * 鱼缸运行时薄装配门面：实例化并注册各业务模块（slang / news / weekly），
 * 接线核心引擎（sessions / rounds / boot / inbound / lifecycle / engageNext），
 * 保持向 src/index.ts 与既有测试/脚本的导出面不变。
 */
import { join } from "node:path";
import { AGENTS_ROOT, MEDIA_ROOT, PLANNER_LOG_DIR, SCREENSHOTS_MEDIA_ROOT, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH, SNAPSHOTS_DIR } from "../paths.ts";
import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { createMarkdownCardRendererFromEnv } from "./screenshot-wiring.ts";
import { CodingSessionStore } from "../coding/session-store.ts";
import type { CodingHostDeps } from "../coding/host.ts";
import { createHttpBrowserClient, type BrowserClient } from "../browser/client.ts";
import { createSnapshotModule } from "./snapshot-module.ts";
import { baseChatKey, formatChatKey, isGroupChatKey, type PlatformId } from "../channel/address.ts";
import { engageSettingsOf } from "../fish-config.ts";
import { createEngagePolicyMiddleware, createPlannerAuditLogger, sweepPlannerAuditLogs } from "../engage-policy/index.ts";
import { personaEngageOf, personaExamplesOf, personaStyleProfileOf } from "../prompt/index.ts";
import { createEngageNext } from "../channel/engage-next.ts";
import { resolveGeminiSearchConfig } from "../external/x-search.ts";
import { resolveSauceNaoKey } from "../external/saucenao.ts";
import { createInboundPipeline, createMessageCtx, gifIngestRetired, type MessageCtx } from "../inbound/pipeline.ts";
import { getBiliClient } from "../external/bili-client.ts";
import { createNewsModule } from "../external/news-runtime.ts";
import { resolveSubagentModelChain } from "../model/config.ts";
import { researchRefsOfChain as subagentRefsOfChain } from "../subagents/research/dispatch-tool.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import { createMemoryPublicizer } from "../memory/approval.ts";
import { createWeeklyModule } from "../records/weekly.ts";
import { createSlangModule, tryOpenSlangStore } from "../slang/runtime.ts";
import { createBootRuntime } from "./boot.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createRuntimeRegistry } from "./module.ts";
import { createRoundEngine } from "./rounds.ts";
import { createSessionResolver } from "./sessions.ts";
import { createAsyncJobCoordinator, loadDeliveredDrawImageBlocks, type AsyncJobCoordinator } from "./async-jobs.ts";
import { resolveDeepSeekSearchKey } from "./boot.ts";
import { DEFAULT_PERSONA_NAME } from "../qq/voice-route.ts";
import { createPersonaSwitchWatchRefresher } from "../qq/watch-state.ts";
import { ChatsDoc, WatchDoc } from "../store.ts";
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

/**
 * 群聊发言策略中间件（自由拍前的「要不要开口」闸）：纯内存社交场感统计 + 可选 models.planner 裁判。
 * 全部依赖懒取值（鱼启动后才触碰 prompts / 会话快照）；modeOf 每拍热读 engage.policy（含 byGroup 覆盖）。
 */
const engagePolicy = createEngagePolicyMiddleware({
  modeOf: (chatKey) => engageSettingsOf(state.fishConfig().config, chatKey).policy,
  // models.planner 候选链：未配 / 按群 null 禁用一律空数组 → 中间件自动降级 guide，绝不偷跑 main
  plannerCandidatesOf: (chatKey) => state.plannerChainForChat(chatKey),
  // 人格生效名的唯一事实源是会话快照（ChatsDoc.personas），不在 runtime 用映射键反查
  personaTextOf: async (chatKey) => personaTextOf((await sessions.personaOfChatKey(chatKey)).effective),
  // 人格开口倾向（personas/<名>/engage.md）同样只经会话快照取生效名；只给旁听裁判读，绝不拼入主鱼 system section
  personaEngageOf: async (chatKey) => personaEngageOf(state.getFish().prompts, (await sessions.personaOfChatKey(chatKey)).effective),
  // 人格量化风格资产（engage.md frontmatter，frontmatter 绝不进 system prompt）：同源取生效名，只给滑窗偏差闭环与招牌词白名单消费
  personaStyleProfileOf: async (chatKey) => personaStyleProfileOf(state.getFish().prompts, (await sessions.personaOfChatKey(chatKey)).effective),
  // 人格二维原声样板库（examples.md，绝不进 system prompt）：自由拍放行后对口抽样进 [群聊旁听状态] 尾注
  personaExamplesOf: async (chatKey) => personaExamplesOf(state.getFish().prompts, (await sessions.personaOfChatKey(chatKey)).effective),
  // 决策审计：每拍 decision / 放行拍 outcome 追加写 <PLANNER_LOG_DIR>/<YYYY-MM-DD>.jsonl（写失败静默，绝不影响群聊）；
  // 人格名同源于会话快照，只在落审计时懒读
  personaNameOf: async (chatKey) => (await sessions.personaOfChatKey(chatKey)).effective,
  // 特别关注名单（已过滤主人，与 rounds.ts 同源）：仅向裁判透传 `[特别关注]` 行头标签
  isWatched: (chatKey, userId) => state.watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
  // 裁判视觉直读：传了媒体根与沙盒根，裁判才能按预算直读本拍 inbound 附图的压缩缩略图（3 张 / GIF 2 帧，准备阶段独立超时）
  mediaRoot: state.config.mediaRoot,
  sandboxRoot: state.config.sandboxRoot,
  onAudit: createPlannerAuditLogger(PLANNER_LOG_DIR),
  models: state.models,
  messages: () => state.getFish().prompts.messages,
  circuit: state.modelCircuit,
  onUsage: (chatKey, entries) => {
    for (const entry of entries) recordSubagentUsage(chatKey, entry, "system:planner");
  },
  log: (message) => console.log(message),
});

/** 人格文本单一事实源：prompt/personas/<名>/persona.md 正文（截 800 字）+ 群聊补丁 group.md（若存在）。 */
function personaTextOf(persona: string): string {
  const prompts = state.getFish().prompts;
  const book = persona === DEFAULT_PERSONA_NAME
    ? { body: prompts.persona, scenes: prompts.personaScenes }
    : prompts.personas[persona];
  if (book === undefined) return "";
  return [Array.from(book.body).slice(0, 800).join(""), book.scenes?.group]
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n\n");
}

/**
 * 启动体检：白名单群里凡是生效 engage.policy=planner 却没有 models.planner 候选链的，提示一行（运行时已自动降级 guide，不阻塞）。
 */
function warnPlannerWithoutModel(): void {
  const hinted = new Set<string>();
  for (const [platform, ids] of Object.entries(state.groupsByPlatform)) {
    for (const id of ids ?? []) {
      const chatKey = formatChatKey(platform as PlatformId, "group", id);
      let planner = false;
      let chain: readonly unknown[] = [];
      try {
        planner = engageSettingsOf(state.fishConfig().config, chatKey).policy === "planner";
        chain = state.plannerChainForChat(chatKey);
      } catch {
        // 配置读失败：中间件自身会降级，这里不重复提示
      }
      if (!planner || chain.length > 0) continue;
      hinted.add(`${platform}:${id}`);
    }
  }
  if (hinted.size > 0) console.log(`[鱼缸] engage.policy=planner 但未配置 models.planner，已自动降级为 guide 模式（${[...hinted].join("、")}）`);
}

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
  // 群聊发言策略：自由拍 skip / allow + 跳拍未读补齐 + 轮结束出站摘要回报
  engagePolicy,
});
// 群 / 好友撤回 → 轮引擎同步剔除流水与跳拍队列里的该消息（state 的 OneBot 回调经此注册器接到引擎，避免 state ↔ runtime 循环依赖）
state.setRecallScrubHook(roundEngine.scrubRecalledMessage);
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

// ── `/coding` 闸前直通命令与主鱼派单 `dispatch_coding` 共享的宿主装配（解析、权限闸、单飞与回执在 src/commands/coding.ts，
//    回合编排在 src/coding/host.ts；这里只做懒取值依赖，同一份 CodingHostDeps 同时注入 boot 与 inbound pipeline）──
const codingSandboxClientOf = (): SandboxClient | undefined => newsSandboxClient();
const codingStore = new CodingSessionStore();
// 浏览器侧车客户端按需现建（与主鱼 browser 工具同源取 BROWSER_SERVER_URL / BROWSER_SERVER_TOKEN；未配即 undefined → 工具回 browser_unavailable）
const codingBrowserClientOf = (): BrowserClient | undefined => {
  const baseUrl = process.env.BROWSER_SERVER_URL?.trim();
  if (!baseUrl) return undefined;
  const token = process.env.BROWSER_SERVER_TOKEN?.trim();
  return createHttpBrowserClient({ baseUrl, ...(token ? { token } : {}), ...(token ? { extraSecrets: [token] } : {}) });
};
/** 两个入口共用的 coding 宿主依赖：热配置 / coding 模型链 / 渲染器 / 表情状态灯 / 用量全部懒取值。 */
const codingHost: CodingHostDeps = {
  config: () => state.fishConfig().config.coding,
  store: codingStore,
  candidatesOf: (chatKey) => subagentRefsOfChain(resolveSubagentModelChain(state.modelsForChat(chatKey), "coding")),
  models: state.models,
  mediaRoot: state.config.mediaRoot,
  sandboxRoot: state.config.sandboxRoot,
  agentsRoot: AGENTS_ROOT,
  sandboxClientOf: codingSandboxClientOf,
  browserEnabled: () => state.fishConfig().config.browserEnabled,
  browserClientOf: codingBrowserClientOf,
  // 浏览器子代理角色链不经 resolveSubagentModelChain（browser 不是对话子代理角色）：主引用 + fallbacks.browser（按群覆盖已 resolve）
  browserChainOf: (chatKey) => {
    const resolved = state.modelsForChat(chatKey);
    return subagentRefsOfChain([resolved.browser, ...resolved.fallbacks.browser]);
  },
  visionModel: state.visionModel,
  visionFallbacks: subagentRefsOfChain(state.modelSelection.fallbacks.vision),
  searchKey: resolveDeepSeekSearchKey(state.modelSelection.main.credentialsPath),
  geminiSearch: resolveGeminiSearchConfig(state.modelSelection.main.configSource, state.modelSelection.main.credentialsPath),
  modelCircuit: state.modelCircuit,
  // Markdown 卡片渲染：RENDERER_URL / RENDERER_TOKEN 任一缺失即 undefined → /coding 降级纯文本出站
  renderMarkdownCard: createMarkdownCardRendererFromEnv(process.env, {
    screenshotsRoot: SCREENSHOTS_MEDIA_ROOT,
    screenshotsRootOf: (chatKey) => {
      const root = chatSandboxRoot(state.config.sandboxRoot, chatKey);
      return root ? join(root, "screenshots") : SCREENSHOTS_MEDIA_ROOT;
    },
  }),
  // 动态表情状态灯：经会话 chatKey 找适配器；平台无 react 能力（如微信）时抛错由命令静默忽略
  reactToMessage: async (chatKey, messageId, emojiId) => {
    const adapter = state.registry.forChatKey(chatKey);
    if (!adapter?.react) throw new Error("platform_unsupported_react");
    await adapter.react(chatKey, messageId, emojiId);
  },
  recordUsage: (chatKey, entries, label) => { for (const entry of entries) recordSubagentUsage(chatKey, entry, label); },
};

export const bootRuntime = createBootRuntime({
  runtimeRegistry,
  chatKeyFor: (conversationId) => sessions.chatKeyFor(conversationId),
  // 画师直发时按 chatKey 现解析当前活跃会话（生图期间 /切换人格 后成品落新会话）
  conversationFor: sessions.conversationFor,
  roundView: roundEngine.roundView,
  asyncJobs: asyncJobsModule,
  // dispatch_coding 与 /coding 共享同一份宿主依赖（同一 store 与单飞锁表）
  codingHost,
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
  sandboxRoot: state.config.sandboxRoot,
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
  drainLoop: state.drainLoop,
  collectShard: (chatKey, item) => engageNext.collectShard(chatKey, item),
  inlineVisionOn: state.inlineVisionOn,
  submitRound: roundEngine.submitRound,
  onFlushBurst: roundEngine.flushBurst,
  // 群聊入站观测（社交场感统计）：仅群聊会话回调，失败不影响入站
  onPolicyInbound: (chatKey, event) => engagePolicy.onInbound(chatKey, event),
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
  onPersonaSwitched: createPersonaSwitchWatchRefresher({
    getPersonas: () => state.getFish().personas,
    snapshotChats: () => state.getFish().harness.snapshot(ChatsDoc, state.ctx),
    snapshotWatch: (convId) => state.getFish().harness.snapshot(WatchDoc, convId as never, state.ctx),
    apply: (chatKey, people) => state.applyWatched(chatKey, people),
  }),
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
  // `/coding` 闸前直通命令：非主人白名单 = .env GROUPS（仅 QQ 平台群聊生效）；宿主依赖与 dispatch_coding 共用同一份 codingHost
  codingGroups: new Set(state.config.groups),
  coding: codingHost,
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

export async function startEngage(): Promise<void> {
  await weeklyModule.onStart?.();
  await snapshotModule.onStart?.();
  engageNext.start();
  warnPlannerWithoutModel();
  // planner-log 定期清理的启动触发：首拍前先把超期日文件清掉（此后由审计 logger 在切日时自清扫）；失败绝不影响启动
  try {
    const removed = sweepPlannerAuditLogs(PLANNER_LOG_DIR);
    if (removed.length > 0) console.log(`[鱼缸] planner-log 保留期清理：删除 ${removed.length} 个超期日文件（${removed[0]} ~ ${removed[removed.length - 1]}）`);
  } catch (error) {
    console.warn("[鱼缸] planner-log 保留期清理失败", error instanceof Error ? error.message : String(error));
  }
}
export async function stopEngage(): Promise<void> {
  await snapshotModule.onStop?.();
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
