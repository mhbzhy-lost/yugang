/**
 * 运行时启动装配（bootRuntime）：
 * 1. 双实例 docker 护栏；
 * 2. 执行所有已注册 RuntimeModule 的 beforeOpenFish()；
 * 3. 构造基础 FishOptions 并经 RuntimeRegistry.collectFishOptions() 合并模块贡献；
 * 4. 调用 openFish() 并写入共享状态；
 * 5. 执行所有已注册 RuntimeModule 的 afterOpenFish()；
 * 6. 装载特别关注名单。
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { CHATLOG_DIR, MEMORY_VECTORS_PATH, RECALL_TOMBSTONES_DIR } from "../paths.ts";
import { modelsGroupOverrideKey, resolveSubagentModelChain, resolveThinking, type FishModelConfig, type FishModelsSelection } from "../model/config.ts";
import { openFish, type Fish, type FishOptions } from "../harness.ts";
import type { ModelRef } from "../fish/types.ts";
import { baseChatKey, isGroupChatKey } from "../channel/address.ts";
import { createRecentMessagesOf } from "../fish/tool-surface.ts";
import { loadDefaultMessages, renderPromptMessage } from "../prompt/index.ts";
import { DEFAULT_PERSONA_NAME, personaOf } from "../qq/voice-route.ts";
import { loadActiveWatches } from "../qq/watch-state.ts";
import { engageModeOf } from "../channel/engage-mode.ts";
import { compactTokenLimitOf, isChatDrawEnabled } from "../fish-config.ts";
import { makeReminderTask } from "../tools/remind/task.ts";
import type { RoundTrigger } from "../tools/types.ts";
import type { AsyncJobCoordinator } from "./async-jobs.ts";
import type { WorkerHostDeps } from "../worker/types.ts";
import type { CodingHostDeps } from "../coding/host.ts";
import { createCodingOutboundDeliver } from "./coding-outbound.ts";
import { renderMemoryTranscriptFromStreamEvents } from "../compact-group.ts";
import { groupStreamHost } from "./group-stream-host.ts";
import { replayNow } from "./replay-hooks.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import { ChatsDoc, WatchDoc } from "../store.ts";
import { resolveGeminiSearchConfig } from "../external/x-search.ts";
import { resolveSauceNaoKey } from "../external/saucenao.ts";
import { createEmbeddingClient, type EmbeddingUsageEvent } from "../slang/embed.ts";
import { shouldSendWorkingReceipt } from "../working-receipt.ts";
import { runDrawRemote } from "../media/draw-remote/index.ts";
import type { RuntimeRegistry } from "./module.ts";
import { createEmit, createReact } from "./emit.ts";
import { createReplayToolHooksFromEnv } from "./replay-hooks.ts";
import { validateReplayToolPolicyNames } from "./replay-tool-policy.ts";
import {
  applyWatched,
  browserModel,
  chatKeys,
  chatlog,
  config,
  conversationDrainable,
  asrClient,
  ctx,
  drainLoop,
  drawRemoteAbort,
  drawStageTextOf,
  drawerModel,
  effectiveMainForChat,
  fishConfig,
  getFish,
  groupsByPlatform,
  HOME,
  inlineVisionOn,
  mainModel,
  mappingKeys,
  masters,
  modelCircuit,
  models,
  modelSelection,
  modelsForChat,
  groupNameOf,
  onebot,
  qqScreenshotService,
  recent,
  recentMessageIdsOf,
  registry,
  sentStore,
  setFish,
  usage,
  visionFallbackModel,
  visionModel,
  voiceConfigFor,
  workingTextOf,
} from "./state.ts";

/**
 * draw 的本地管线变体：onLongWork 里归入同一个 "draw" 家族（同轮只发一条提示）。
 * 2026-12-15 工具全面异步化后主鱼不再直接调 draw / qwen_draw / wan_gif（走 dispatch_draw，受理后由主鱼自行 say_words，
 * 不触发 onLongWork / onDrawStage）；本表与 working_draw* / draw_stage_* 文案只服务 /draw 与 /draw-direct 机械命令路径（src/commands）
 * 及经子代理内核的旧工具包单测，故原样保留。
 */
const DRAW_VARIANTS = new Set(["draw_fast", "draw_interaction"]);

/** FishModelConfig → 会话 / 工具面用的 { provider, modelId } 引用。 */
const modelRefOf = (cfg: FishModelConfig): ModelRef => ({ provider: cfg.providerId, modelId: cfg.modelId });

/**
 * DeepSeek Search 的 key：只认 auth.json 的 `deepseek.key`（主鱼 `search` 工具与新闻编辑的联网核实腿同源）；
 * 文件缺席 / 损坏 / 未配置一律返回 undefined（= 无搜索能力），绝不抛错、绝不打印。
 */
export function resolveDeepSeekSearchKey(credentialsPath: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(credentialsPath, "utf8")) as { deepseek?: { key?: string } }).deepseek?.key ?? undefined;
  } catch {
    return undefined;
  }
}

/** models.wan_image（全局或某群的）→ 工具面用的 Wan 通道；apiKey 只在内存里传递，绝不打印。 */
function wanImageOptions(channel: FishModelsSelection["wanImage"] | undefined): FishOptions["wanImage"] {
  return channel
    ? {
        apiKey: channel.apiKey,
        baseUrl: channel.baseUrl,
        model: channel.modelId,
        ...(channel.proxy ? { proxy: channel.proxy } : {}),
      }
    : undefined;
}

export interface BootRoundView {
  triggerOf: (roundId: string) => RoundTrigger | undefined;
  bypassOf: (roundId: string) => BypassPayload | undefined;
  /** 进入 say_* 的 execute 时计数；带 summary 的调用 = 已成功入队的出站摘要（只记摘要、不再计数）。 */
  onSayCall: (roundId: string, summary?: string) => void;
  /** 群聊主鱼 `submit_situation_brief` 写入的交棒简报（按轮 subId 暂存，每拍清空）。 */
  onSituationBrief?: (roundId: string, brief: import("@yugang/context").SituationBrief) => void;
  roundConvOf: (roundId: string) => Conversation | undefined;
  /** roundId → 本轮真实附过的 inbound GIF 引用（dispatch_meme_ingest 非主人路径的「本轮」机械凭据）；没附过 GIF 的轮为 undefined。 */
  gifRefsOf: (roundId: string) => readonly string[] | undefined;
  /** roundId → 本轮真实附过且已过围栏的 inbound/* 图与 GIF 引用（dispatch_meme_ingest 群友路径「本轮」机械凭据）；没附过图的轮为 undefined。 */
  mediaRefsOf?: (roundId: string) => readonly string[] | undefined;
  /** roundId → 本轮被引用消息原话（派单上下文信封来源，随轮登记、轮 finally 清理）。 */
  quotedTextOf?: (roundId: string) => string | undefined;
  /** 本轮 recall_messages 命中的历史消息 id 登记（screenshot_messages 锚点白名单凭据）：随轮合并、轮 finally 清理。 */
  noteRecalledMessageIds?: (roundId: string, ids: readonly string[]) => void;
  /** 读取某轮已登记的历史消息 id；没登记过的轮为 undefined。 */
  recalledMessageIdsOf?: (roundId: string) => ReadonlySet<string> | undefined;
  /** 读取某轮已 inline 附上的图片 ref；没登记过的轮为 undefined。 */
  roundInlineRefsOf?: (roundId: string) => ReadonlySet<string> | undefined;
  /** 登记 look 直返图块的 toolCallId（轮末按它精确剥图）。 */
  noteRoundToolImage?: (roundId: string, toolCallId: string) => void;
  workingSent: Map<string, Set<string>>;
  drawStageSent: Map<string, Set<string>>;
}

export interface BootRuntimeDeps {
  runtimeRegistry: RuntimeRegistry;
  chatKeyFor: (conversationId: string | number) => string | undefined;
  /** chatKey → 当前活跃会话（画师直发与提醒跨人格唤醒时现解析落哪个会话）；生产传 sessions.conversationFor。 */
  conversationFor?: (chatKey: string) => Promise<Pick<Conversation, "id"> & Partial<Pick<Conversation, "submit">>>;
  roundView: BootRoundView;
  /**
   * 异步任务协调器（完整 AsyncJobCoordinator，不只控制面）：既是 job_control 的查/取消面，也是 4 个 dispatch_*
   * 派单入口的受理前提；宿主没传则这两类工具都不进工具面（运行时由 src/app/runtime.ts 注入）。
   */
  asyncJobs: AsyncJobCoordinator;
  onFishOpened?: (fish: Fish) => void;
  /** 统一全能一次性 Worker 宿主依赖。 */
  workerHost?: WorkerHostDeps;
  /** EH 白名单群集合。 */
  ehGroups?: ReadonlySet<string>;
  /** 与闸前直通 `/coding` 共享的 coding 宿主依赖（保留可选类型桩）。 */
  codingHost?: CodingHostDeps;
}

export function createBootRuntime(deps: BootRuntimeDeps): () => Promise<void> {
  const { runtimeRegistry, chatKeyFor, roundView, asyncJobs, onFishOpened } = deps;
  let embedUsageSeq = 0;

  /** 表情包语义检索 embedding 消耗记入独立日账本 system:meme-embed 桶，避免与热梗账本混淆。 */
  function appendMemeEmbedUsage(event: EmbeddingUsageEvent): void {
    usage.append(
      "system:meme-embed",
      { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
      Date.now(),
      `meme-embed-${Date.now()}-${++embedUsageSeq}`,
    );
  }

  /** 长期记忆语义召回 embedding 消耗记入独立日账本 system:memory-embed 桶。 */
  function appendMemoryEmbedUsage(event: EmbeddingUsageEvent): void {
    usage.append(
      "system:memory-embed",
      { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
      Date.now(),
      `memory-embed-${Date.now()}-${++embedUsageSeq}`,
    );
  }

  return async function bootRuntime(): Promise<void> {
    if (process.env.YUGANG_CONTAINER !== "1") {
      for (const bin of ["/usr/local/bin/docker", "/opt/homebrew/bin/docker"]) {
        if (!existsSync(bin)) continue;
        const ps = spawnSync(bin, ["ps", "--filter", "name=yugang-fish", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 8000 });
        const names = (ps.stdout ?? "").trim();
        if (ps.status === 0 && names !== "") {
          console.error(`[鱼缸] ✗ 容器鱼在跑（${names}），拒绝在宿主机再起一条——两边写同一个 var/fish.db 会撞号。`);
          console.error("     看日志：docker compose logs -f fish；要回宿主形态：先 docker compose down。");
          process.exit(1);
        }
        break;
      }
    }

    await runtimeRegistry.runBeforeOpenFish();

    const memeEmbedder = modelSelection.embedding?.apiKey.trim()
      ? createEmbeddingClient(modelSelection.embedding, { onUsage: appendMemeEmbedUsage })
      : undefined;
    const memoryEmbedder = modelSelection.embedding?.apiKey.trim()
      ? createEmbeddingClient(modelSelection.embedding, { onUsage: appendMemoryEmbedUsage })
      : undefined;

    // uncensoredModels 跟随模型生效，启动时冻结快照，改配置需重启生效
    const uncensoredModelsAtBoot = [...fishConfig().config.uncensoredModels];

    // 异步出图成功直发（draw_remote 与 dispatch_draw 共用同一条出口）：fish.enqueue 记 fish.outbound + 立即 drain；停机信号共用 drawRemoteAbort
    const deliverDrawnOutbound: NonNullable<FishOptions["deliverOutbound"]> = async (conversationId, payloads) => {
      if (drawRemoteAbort.signal.aborted) return;
      const fish = getFish();
      const targetChatKey = chatKeyFor(conversationId);
      for (const payload of payloads) {
        if (drawRemoteAbort.signal.aborted) return;
        await fish.enqueue(conversationId, payload, { recordTranscript: true });
        if (targetChatKey && isGroupChatKey(targetChatKey)) {
          const mediaTag = payload.media ? renderPromptMessage(fish.prompts.messages, "inbound_image_ref", { ref: payload.media }) : "";
          const text = [...payload.items, ...(mediaTag ? [mediaTag] : [])].join(" ").trim();
          if (text) groupStreamHost.appendSelf(targetChatKey, { text, at: replayNow() });
        }
      }
      if (!drawRemoteAbort.signal.aborted) await drainLoop();
    };

    // dispatch_coding 专家直发：独立出口，绝不传 recordTranscript（coding 回答不进主鱼 transcript 与长期记忆）
    const deliverCodingOutbound = createCodingOutboundDeliver(getFish, drainLoop);
    // 离线回放按工具粒度 mock/real 钩子：仅在 YUGANG_REPLAY=1 且非容器时激活；FishOptions.now 仍保持真实 Date.now()
    const replayHooks = createReplayToolHooksFromEnv({ chatKeyFor });
    const dummyScreenshotStub: NonNullable<FishOptions["renderQqScreenshot"]> = () => {
      throw new Error("离线回放：renderQqScreenshot 不应被真实执行（screenshot_messages 应被 mock 拦截）");
    };

    const baseOptions: FishOptions = {
      storage: await openNodeSqliteStorage(join(HOME, "fish.db")),
      models,
      model: mainModel,
      thinkingLevel: resolveThinking(fishConfig().config.thinking, modelSelection.main),
      // 会话级主模型与思考档位（models.byGroup）：按会话的 chatKey 现解析；未覆盖的会话回落上面的全局 model / thinkingLevel
      modelForChat: (chatKey) => {
        const main = modelsForChat(chatKey).main;
        return {
          model: modelRefOf(main),
          thinkingLevel: resolveThinking(fishConfig().config.thinking, main),
        };
      },
      toolTimeoutSeconds: fishConfig().config.toolTimeoutSeconds,
      // 单次工具超时覆盖（秒）：只列主鱼工具面真实注册的工具（按 tool.name 匹配，经 installToolSurface 的 wrapSurfaceTool 生效）；
      // draw / qwen_draw / wan_gif / browser / eh_browse 已下沉为子代理内核，主鱼面不再经 withToolTimeout 包装它们
      // （也没有任何测试开关能把它们挂回主鱼面），不得在此保留死条目。
      // say_voice：TTS 合成慢；video：卡片取材 / 下载；screenshot_messages：取材预取（≤8s）+ 渲染（≤20s）+ 余量 = 45s；dispatch_draw：私聊 /chat-draw 同步等待（≤25s + 出站余量）
      toolTimeoutOverrides: {
        say_voice: 250,
        video: 90,
        dispatch: 40,
      },
      memeCooldownMs: () => Math.round(fishConfig().config.memeCooldownMinutes * 60_000),
      sendPacingSeconds: () => fishConfig().config.sendPacingSeconds,
      ...(memeEmbedder ? { memeEmbedder } : {}),
      ...(memoryEmbedder ? { memoryEmbedder } : {}),
      memoryVectorsPath: MEMORY_VECTORS_PATH,
      gifAutoCollect: () => fishConfig().config.gifAutoCollect,
      drawEnabled: () => fishConfig().config.drawEnabled,
      drawBackend: () => fishConfig().config.drawBackend,
      drawMainBackend: () => fishConfig().config.drawMainBackend,
      // 视频音轨转写（2026-12 Phase 2）：ASR 客户端单例（models.asr 缺角色则不注入 = 整段跳过）+ 热配置门控
      //（models.asr 凭据 × asr.enabled × video.audioEnabled 每次现读，audioMaxSeconds 由 fish-config 校验为 15–300 整数）
      ...(asrClient ? { asrClient } : {}),
      // ── QQ 消息截图（2026-12-19 Phase 2）：宿主按 RENDERER_URL 构造的服务（未配置即不注入 → screenshot_messages 不注册）、
      // 热配置懒取值与顶栏群名解析；与机械 /截图 共用同一实例与群级单飞锁 ──
      ...(qqScreenshotService
        ? { renderQqScreenshot: qqScreenshotService }
        : replayHooks?.needsDummyScreenshotStub
          ? { renderQqScreenshot: dummyScreenshotStub }
          : {}),
      ...(replayHooks ? { wrapToolExecute: replayHooks.wrapToolExecute } : {}),
      screenshotConfig: () => fishConfig().config.screenshot,
      groupNameOf,
      videoAsrConfig: () => ({
        enabled: Boolean(modelSelection.asr?.apiKey) && fishConfig().config.asr.enabled && fishConfig().config.video.audioEnabled,
        maxSeconds: fishConfig().config.video.audioMaxSeconds,
      }),
      uncensoredModels: () => uncensoredModelsAtBoot,
      ttsOf: (conversationId) => {
        const chatKey = chatKeyFor(conversationId);
        if (chatKey !== undefined && registry.forChatKey(chatKey)?.capabilities.voice === false) return undefined;
        return voiceConfigFor(mappingKeys.get(String(conversationId)) ?? "");
      },
      visionModel,
      ...(visionFallbackModel ? { visionFallbackModel } : {}),
      visionFallbacks: modelSelection.fallbacks.vision.map(modelRefOf),
      // 会话级角色（models.byGroup）：conversationId → chatKey → 该会话生效的角色；未覆盖的群由 modelsForChat 回落全局。
      // 上面各静态字段保持不动（未接回调的消费者与旧调用方照旧），回调只在工具执行期现解析
      visionModelOf: (conversationId) => modelRefOf(modelsForChat(chatKeyFor(conversationId)).vision),
      visionFallbackModelOf: (conversationId) => {
        const fallback = modelsForChat(chatKeyFor(conversationId)).visionFallback;
        return fallback ? modelRefOf(fallback) : undefined;
      },
      visionFallbacksOf: (conversationId) => modelsForChat(chatKeyFor(conversationId)).fallbacks.vision.map(modelRefOf),
      drawerModel,
      drawerFallbacks: modelSelection.fallbacks.drawer.map(modelRefOf),
      drawerModelOf: (conversationId) => modelRefOf(modelsForChat(chatKeyFor(conversationId)).drawer),
      drawerFallbacksOf: (conversationId) => modelsForChat(chatKeyFor(conversationId)).fallbacks.drawer.map(modelRefOf),
      promptRoot: config.promptRoot,
      mediaRoot: config.mediaRoot,
      sandboxRoot: config.sandboxRoot,
      tagsCsv: join(HOME, "danbooru.csv"),
      searchKey: resolveDeepSeekSearchKey(modelSelection.main.credentialsPath),
      geminiSearch: resolveGeminiSearchConfig(modelSelection.main.configSource, modelSelection.main.credentialsPath),
      sauceNaoKey: resolveSauceNaoKey(modelSelection.main.credentialsPath),
      ...(process.env.SANDBOX_URL?.trim() ? { sandboxUrl: process.env.SANDBOX_URL.trim() } : {}),
      browserModel,
      browserFallbacks: modelSelection.fallbacks.browser.map(modelRefOf),
      browserModelOf: (conversationId) => modelRefOf(modelsForChat(chatKeyFor(conversationId)).browser),
      browserFallbacksOf: (conversationId) => modelsForChat(chatKeyFor(conversationId)).fallbacks.browser.map(modelRefOf),
      // 子代理角色候选链（models.byGroup 命中优先；Spec §3.1 缺省回落链 + fallbacks.*，保序去重）：运行器按角色现取，不缓存
      subagentChainOf: (conversationId, role) => resolveSubagentModelChain(modelsForChat(chatKeyFor(conversationId)), role),
      // 异步任务控制面：job_control 按会话 chatKey 隔离查/取消在途任务
      asyncJobs,
      // ── 异步派单入口（dispatch_*）宿主接线（Wave 4 Task 12）：协调器同一个实例；成功直发出口与 draw_remote 共用；
      // 表情入库派单需要本轮 GIF / 媒体凭据与最近原话（Clean 多轮子代理，不抓会话快照）；任务收尾只打日志 ──
      asyncJobCoordinator: asyncJobs,
      gifRefsOf: (roundId) => (roundId === undefined || roundId === null ? undefined : roundView.gifRefsOf(String(roundId))),
      roundMediaRefsOf: (roundId) => (roundId === undefined || roundId === null ? undefined : roundView.mediaRefsOf?.(String(roundId))),
      roundQuotedTextOf: (roundId) => (roundId === undefined || roundId === null ? undefined : roundView.quotedTextOf?.(String(roundId))),
      // Meme Manager 只读最近原话：按 baseChatKey 取 recent 桶、nickname 格式化、逐行 sanitizeExternalText({ maxLen: 300 })
      recentMessagesOf: createRecentMessagesOf(recent, loadDefaultMessages(config.promptRoot)),
      // 历史消息回溯（2026-12-22）：原话簿与撤回墓碑根目录常驻注入；命中的历史消息 id 按轮登记，供 screenshot_messages 锚点白名单放行
      chatlogRoot: CHATLOG_DIR,
      recallTombstonesRoot: RECALL_TOMBSTONES_DIR,
      noteRecalledMessageIds: (roundId, ids) => {
        if (roundId === undefined || roundId === null) return;
        roundView.noteRecalledMessageIds?.(String(roundId), ids);
      },
      recalledMessageIdsOf: (roundId) =>
        roundId === undefined || roundId === null ? undefined : roundView.recalledMessageIdsOf?.(String(roundId)),
      // 消息截图锚点白名单：本群近期流水（含群友引用过的消息）直接读内存流水，无需轮级中转
      recentMessageIdsOf,
      onDrawJobSettled: (event) => console.log(`[鱼缸] 画师后台任务 ${event.jobId}（${event.conversationId}）${event.status}${event.failure ? `：${event.failure}` : ""}${event.detail ? `（${event.detail}）` : ""}`),
      chatDrawEnabledOf: (chatKey) => isChatDrawEnabled(fishConfig().config.chatDraw, chatKey),
      personaOfChat: (chatKey, convId) => personaOf(mappingKeys.get(convId) ?? chatKey),
      ...(process.env.LOCAL_DRAW_LLM_URL?.trim() ? { localDrawLlmUrl: process.env.LOCAL_DRAW_LLM_URL.trim() } : {}),
      onResearchJobSettled: (event) => console.log(`[鱼缸] 调研后台任务 ${event.jobId}（${event.conversationId}）${event.status}${event.failure ? `：${event.failure}` : ""}`),
      onEhJobSettled: (event) => console.log(`[鱼缸] EH后台任务 ${event.jobId}（${event.conversationId}）${event.status}${event.failure ? `：${event.failure}` : ""}`),
      onMemeIngestJobSettled: (event) => console.log(`[鱼缸] 表情入库后台任务 ${event.jobId}（${event.conversationId}）${event.status}${event.failure ? `：${event.failure}` : ""}`),
      // dispatch_coding：与 /coding 共享宿主依赖、专家直发出站与收尾日志；宿主没传 codingHost 时派单执行期机械拒绝
      deliverCodingOutbound,
      ...(deps.workerHost ? { workerHost: deps.workerHost } : {}),
      ...(deps.ehGroups ? { ehGroups: deps.ehGroups } : {}),
      ...(deps.codingHost ? { codingHost: deps.codingHost } : {}),
      onCodingJobSettled: (event) => console.log(`[鱼缸] coding后台任务 ${event.jobId}（${event.conversationId}）${event.status}${event.failure ? `：${event.failure}` : ""}`),
      modelCircuit,
      ...(process.env.BROWSER_SERVER_URL?.trim() ? { browserServerUrl: process.env.BROWSER_SERVER_URL.trim() } : {}),
      ...(process.env.BROWSER_SERVER_TOKEN?.trim() ? { browserServerToken: process.env.BROWSER_SERVER_TOKEN.trim() } : {}),
      browserEnabled: () => fishConfig().config.browserEnabled,
      browserMaxSteps: () => fishConfig().config.browserMaxSteps,
      browserMaxPerRound: () => fishConfig().config.browserMaxPerRound,
      sessionScopeOf: (conversationId) => {
        const chatKey = chatKeyFor(conversationId) ?? "";
        const mapping = mappingKeys.get(String(conversationId)) ?? chatKey;
        return {
          chatKey: chatKey || String(conversationId),
          persona: personaOf(mapping),
        };
      },
      wanImage: wanImageOptions(modelSelection.wanImage),
      // 该群显式 wan_image: null 时返回 undefined（wan_gif 入口即报未配置），不回落上面的静态通道
      wanImageOf: (conversationId) => wanImageOptions(modelsForChat(chatKeyFor(conversationId)).wanImage),
      drawRemote: () => fishConfig().config.drawRemote,
      drawRemoteRun: runDrawRemote,
      drawRemoteSignal: drawRemoteAbort.signal,
      // dispatch_draw 成功直发（画师子代理成品直发并记 fish.outbound，不唤醒主鱼）
      deliverOutbound: deliverDrawnOutbound,
      deliverDrawRemote: deliverDrawnOutbound,
      // 画师直发时按 chatKey 现解析当前活跃会话（生图耗时期间 /切换人格 后 fish.outbound 落新会话而非旧冷会话）；
      // 解析失败（群已不在白名单 / 会话回收）由派单层吞掉并退回派单时的会话 id
      ...(deps.conversationFor ? { activeConversationIdOf: async (chatKey: string) => (await deps.conversationFor!(chatKey)).id } : {}),
      modelsPath: modelSelection.main.configSource,
      chatKeyOf: (conversationId) => chatKeyFor(conversationId),
      selfOf: (conversationId) => {
        const mapping = mappingKeys.get(String(conversationId)) ?? chatKeyFor(conversationId) ?? "";
        const persona = personaOf(mapping);
        return {
          nickname: persona === DEFAULT_PERSONA_NAME ? "Elysia" : persona,
          userId: registry.forChatKey(mapping)?.selfId ?? "",
        };
      },
      comfyUrl: process.env.COMFYUI_URL,
      masters,
      capabilitiesOf: (conversationId) => {
        const chatKey = chatKeyFor(conversationId);
        return chatKey === undefined ? undefined : registry.forChatKey(chatKey)?.capabilities;
      },
      reminderTask: makeReminderTask({
        messages: () => getFish().prompts.messages,
        drain: async () => {
          await drainLoop();
        },
        log: (message) => console.log(message),
        ...(deps.conversationFor
          ? {
              resolveTarget: async (originConversationId) => {
                const chatKey = chatKeyFor(originConversationId);
                if (!chatKey) return undefined;
                const targetConv = await deps.conversationFor!(chatKey);
                if (!targetConv || typeof targetConv.submit !== "function") return undefined;
                const originPersona = personaOf(mappingKeys.get(String(originConversationId)) ?? chatKey);
                const activePersona = personaOf(mappingKeys.get(String(targetConv.id)) ?? chatKey);
                return {
                  conversation: targetConv as {
                    submit: (
                      input: { type: "input"; content: string; entry: { kind: string } },
                      context: unknown,
                    ) => Promise<{ wait: (context: unknown) => Promise<{ status: string }> }>;
                  },
                  originPersona,
                  activePersona,
                };
              },
            }
          : {}),
      }),
      inlineVisionOn: (chatKey) => inlineVisionOn(chatKey),
      // look 直返图块（2026-12-22）：按轮登记 toolCallId、轮末精确剥离；inline 附图登记供 look 拒掉重复看图
      roundInlineRefsOf: (roundId) => (roundId === undefined || roundId === null ? undefined : roundView.roundInlineRefsOf?.(String(roundId))),
      noteRoundToolImage: (roundId, toolCallId) => {
        if (roundId === undefined || roundId === null) return;
        roundView.noteRoundToolImage?.(String(roundId), String(toolCallId));
      },
      triggerOf: (roundId) => roundView.triggerOf(String(roundId)),
      downloadVideo: (conversationId, roundId, ref, directory, signal) => {
        if (!onebot.videos) throw new Error("video_ref_denied");
        return onebot.videos.download(conversationId, roundId, ref, directory, (source, chatKey, abort) => {
          const adapter = registry.forChatKey(chatKey);
          if (!adapter?.resolveVideoUrl) return Promise.reject(new Error("video_ref_denied"));
          return adapter.resolveVideoUrl(chatKey, source, abort);
        }, signal);
      },
      engagementOf: (chatKey: string) => engageModeOf(chatKey, groupsByPlatform),
      onSayCall: (roundId, summary) => roundView.onSayCall(String(roundId), summary),
      onSituationBrief: (roundId, brief) => roundView.onSituationBrief?.(String(roundId), brief),
      readGroupStream: (roundId, args) => groupStreamHost.readForRound(roundId, args),
      grepGroupStream: (roundId, args) => groupStreamHost.grepForRound(roundId, args),
      streamMsgIdsOf: (roundId) => groupStreamHost.allowedMsgIdsOf(roundId),
      onLongWork: (tool, submissionId) => {
        const round = submissionId === undefined || submissionId === null ? "" : String(submissionId);
        const conv = round === "" ? undefined : roundView.roundConvOf(round);
        const text = workingTextOf(tool);
        if (!round || conv === undefined || !text) return;
        if (!shouldSendWorkingReceipt(roundView.triggerOf(round)?.kind, tool)) return;
        const family = DRAW_VARIANTS.has(tool) ? "draw" : tool;
        const sentTools = roundView.workingSent.get(round);
        if (sentTools?.has(family)) return;
        if (sentTools) sentTools.add(family);
        else roundView.workingSent.set(round, new Set([family]));
        const payload = {
          items: [text],
          at: Date.now(),
          key: `working:${family}:${round}`,
        };
        const fish = getFish();
        if (tool === "restart") {
          return (async () => {
            try {
              await fish.enqueue(conv.id, payload);
              await drainLoop();
            } catch (error) {
              console.error("[fish] working send failed", error instanceof Error ? error.message : error);
            }
          })();
        }
        void fish.enqueue(conv.id, payload)
          .then(() => drainLoop())
          .catch((error: unknown) => console.error("[fish] working drain failed", error instanceof Error ? error.message : error));
      },
      onDrawStage: (round, stage) => {
        const key = String(round);
        const conv = round === undefined || round === null ? undefined : roundView.roundConvOf(key);
        const text = drawStageTextOf(stage);
        if (!key || conv === undefined || !text) return;
        if (!shouldSendWorkingReceipt(roundView.triggerOf(key)?.kind, "draw")) return;
        const sent = roundView.drawStageSent.get(key);
        if (sent?.has(stage)) return;
        if (sent) sent.add(stage);
        else roundView.drawStageSent.set(key, new Set([stage]));
        void getFish().enqueue(conv.id, { items: [text], at: Date.now(), key: `stage:draw:${key}:${stage}` })
          .then(() => drainLoop())
          .catch((error: unknown) => console.error("[fish] draw stage send failed", error instanceof Error ? error.message : error));
      },
      onOutboundEnqueued: () => {
        void drainLoop().catch(() => {});
      },
      drainableOf: (conversationId) => conversationDrainable(Number(conversationId)),
      groupMembersOf: async (conversationId) => {
        const chatKey = chatKeyFor(conversationId);
        if (!chatKey || !isGroupChatKey(chatKey)) return [];
        return registry.forChatKey(chatKey)?.groupMembers?.(chatKey, 10_000) ?? [];
      },
      bypassOf: (roundId) => roundView.bypassOf(String(roundId)),
      workspaceRoot: config.workspaceRoot,
      compact: {
        model: mainModel,
        maxTokens: compactTokenLimitOf(fishConfig().config.compact, modelSelection.main.providerId, modelSelection.main.modelId),
        // 阈值与换页 / 记忆抽取模型按会话现解析（models.byGroup）：按当前实际生效模型计算阈值
        limits: (conversationId) => {
          const chatKey = conversationId === undefined ? undefined : chatKeyFor(conversationId);
          const main = modelsForChat(chatKey).main;
          const active = effectiveMainForChat(chatKey) ?? main;
         return { maxTokens: compactTokenLimitOf(fishConfig().config.compact, active.providerId, active.modelId) };
       },
        // 群聊按事件流读取条数直接起新页（零摘要）；私聊返回 undefined，保持 token 阈值 + 摘要换页不变
        groupPagePolicy: (conversationId) => {
          const chatKey = conversationId === undefined ? undefined : chatKeyFor(conversationId);
          if (!chatKey || !isGroupChatKey(chatKey)) return undefined;
          return {
            readCount: groupStreamHost.readCountInPage(chatKey),
            maxReadMessages: fishConfig().config.compact.groupReadMessages,
            onReset: () => groupStreamHost.resetPageReadCount(chatKey),
            takeMemoryTranscript: () => {
              const snap = groupStreamHost.snapshotEventsForMemory(chatKey);
              return {
                transcript: renderMemoryTranscriptFromStreamEvents(chatKey, snap.events, getFish().prompts.messages),
                commit: () => groupStreamHost.markExtractedUpTo(chatKey, snap.upToSeq),
              };
            },
          };
        },
        modelOf: (conversationId) => {
          const chatKey = chatKeyFor(conversationId);
          const groupKey = chatKey ? modelsGroupOverrideKey(chatKey) : undefined;
          const overrideMain = groupKey ? modelSelection.byGroup?.[groupKey]?.main : undefined;
          return overrideMain ? modelRefOf(overrideMain) : undefined;
        },
        fallbacksOf: (conversationId) => modelsForChat(chatKeyFor(conversationId)).fallbacks.main.map(modelRefOf),
        publicizeFallbacks: modelSelection.fallbacks.main.map(modelRefOf),
      },
      emit: createEmit({
        sentStore,
        chatKeys,
        registry,
        mediaRoot: config.mediaRoot,
        sandboxRoot: config.sandboxRoot,
        chatlog,
      }),
      react: createReact({
        getFish,
        chatKeys,
        registry,
      }),
    };

    const fish = await openFish(runtimeRegistry.collectFishOptions(baseOptions));
    if (replayHooks) {
      validateReplayToolPolicyNames(replayHooks.policy, fish.toolNames);
    }
    setFish(fish);
    onFishOpened?.(fish);

    await runtimeRegistry.runAfterOpenFish();

    const chats = await fish.harness.snapshot(ChatsDoc, ctx);
    for (const [chatKey, conversationId] of Object.entries(chats?.chats ?? {})) {
      const idKey = String(conversationId);
      if (!chatKeys.has(idKey)) chatKeys.set(idKey, baseChatKey(chatKey));
      if (!mappingKeys.has(idKey)) mappingKeys.set(idKey, chatKey);
    }
    await loadActiveWatches(
      chats,
      fish.personas,
      (conversationId) => fish.harness.snapshot(WatchDoc, conversationId as never, ctx),
      (chatKey, people) => applyWatched(chatKey, people),
    );
  };
}
