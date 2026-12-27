/**
 * installToolSurface：扫描工具包、合并文案、校验必需 key、给每个工具套
 * 超时与链接登记包装（2026-11-05 从 harness.ts 拆出）。
 *
 * 这是装配链第一步：后面的 extensions / harness 都要消费 `tools` 与 `surface.manifests`。
 */
import { LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireMessage } from "../prompt/index.ts";
import { recordTurnSecret } from "../egress/absorb.ts";
import { REJECTION_CODES } from "../egress/policy.ts";
import { researchRefsOfChain as subagentRefsOfChain } from "../subagents/research/dispatch-tool.ts";
import { BASE_SANDBOX_TOOL_NAMES } from "../tools/sandbox-shared.ts";
import { loadToolSurface, type ToolSurface } from "../tools/loader.ts";
import { withSeenLinkHarvest, withToolTimeout } from "../tools/timeout.ts";
import { baseChatKey } from "../channel/address.ts";
import type { RecentChatMessage } from "../channel/debounce.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import type { FishBase } from "./base.ts";
import type { SubagentModelRole } from "../model/config.ts";
import type { SubagentModelRef } from "../subagents/types.ts";

/**
 * 跳过通用 withSeenLinkHarvest 的工具（安全红线，防外链洗白）：
 *  - 隔离工作区五件套（read / write / edit / grep / bash）/ browser / eh_browse 产出的文本可能来自网页 / 群友输入 / 脚本打印，
 *    仅各自 tool.ts 内对校验通过的网址显式 recordSeenLinks；
 *  - video（2026-12-16 审查修复 F-7c3aa87ad91c）：返回文本里的简介 / 热评 / 动态正文 / 图文描述都可能夹带第三方 URL，
 *    card 核实模式还会吐出未真正观看的 BV 信息——只有 watch 模式真正看完的视频 / 图文动态才由 tool.ts 显式登记
 *    canonical 链接，否则「分享前必须真正看过」的硬闸可被一张卡片绕过；
 *  - dispatch_*（四个异步派单入口：draw / coding 专家直发出站，research / meme-ingest 结论走回注轮）同步只回「已受理 / 被拒」短回执，其 seen-links 只认协调器显式登记的 verifiedUrls；
 *  - job_control 只回内存里的任务简述（外部文本清洗过），不做链接收集。
 *  - look / meme（2026-12-17 审查修复 F-493e7a68ff93）：视觉描述与表情包 caption 都可能夹带图里 OCR 出的第三方 URL，
 *    各自 tool.ts 内过 sanitizeExternalText 基础清洗，但不做链接登记；
 *  - remind（F-8d79c1cd6b27）：回执原样回显模型写入的 note / by / target（源头是群聊），其中的 URL 不得洗进白名单。
  *  - react（2026-12-21 恢复）：回执只含表情 label 与标准 id（faces.ts 真源表），错误码文案来自工具自己的 messages.json；
  *    同样没有任何可登记的 URL，跳过无意义的快照扫描。
 *  - screenshot_messages（2026-12-19 Phase 2）：回执只含 ref 与条数，错误码文案来自工具自己的 messages.json；
 *    渲染服务 / 取材层的任何错误文本都不得洗进白名单（与 dispatch_* 同款结构化豁免）。
 *  - recall_messages（2026-12-22 回溯瘦身）：返回的是 `<untrusted_chat_history>` 围栏内的历史原话，正文逐行清洗 + 中和；
 *    群友过去贴过的 URL 不得借回溯洗进本轮出站白名单。
 * 返回文本里出现的 URL 一律不进本轮 say_* 出站白名单。
 */
export function skipsSeenLinkHarvest(name: string): boolean {
  return (
    (BASE_SANDBOX_TOOL_NAMES as readonly string[]).includes(name) ||
    name === "dispatch" ||
    name.startsWith("dispatch_") ||
    name === "browser" ||
    name === "eh_browse" ||
    name === "job_control" ||
    name === "video" ||
    name === "look" ||
    name === "remind" ||
    name === "meme" ||
    name === "react" ||
    name === "screenshot_messages" ||
    name === "recall_messages" ||
    name === "read_stream" ||
    name === "grep_stream" ||
    name === "submit_situation_brief"
  );
}

export interface ToolSurfaceParts {
  surface: ToolSurface;
  /** name → 原始注册（未包超时/登记），核心工具校验用。 */
  registered: Map<string, ToolRegistration>;
  /** 实际挂给扩展的工具（已包超时 + 已包 seen-link 登记）。 */
  tools: readonly ToolRegistration[];
  /** 装配进各工具包的依赖（宿主接线透传的可观测面：单测据此核对 memeChainOf / roundMediaRefsOf / recentMessagesOf 等）。 */
  deps: ToolPackageDeps;
}

/**
 * Meme Manager 的「最近原话」只读视图（2026-12-17 表情包管理改造 Wave 0）：按 `recent.get(baseChatKey(chatKey))` 取桶
 * （人格后缀不隔离原话簿），取末尾 limit 条（缺省 15，夹在 1..30），逐行 `${nickname || userId || "群友"}: ${text}` 后过
 * `sanitizeExternalText(line, { maxLen: 300 })`；群聊 / 私聊通用、零 DB 读取。放在装配层（零全局状态）便于单测直接验证，
 * 宿主 bootRuntime 用 `createRecentMessagesOf(recent)` 注入 FishOptions.recentMessagesOf。
 */
export function createRecentMessagesOf(
  recent: ReadonlyMap<string, readonly RecentChatMessage[]>,
  messages: Readonly<Record<string, string>>,
): NonNullable<FishBase["options"]["recentMessagesOf"]> {
  const fallbackName = requireMessage(messages, "speaker_fallback_name");
  return (chatKey, limit = 15) => {
    const bucket = recent.get(baseChatKey(chatKey)) ?? [];
    const wanted = Number.isFinite(limit) ? Math.floor(limit) : 15;
    const size = Math.max(1, Math.min(30, wanted));
    return bucket
      .slice(-size)
      .map((item) => sanitizeExternalText(`${item.nickname || item.userId || fallbackName}: ${item.text}`, { maxLen: 300 }));
  };
}

export async function installToolSurface(base: FishBase): Promise<ToolSurfaceParts> {
  const { options, prompts, mediaRoot, limits, now, models } = base;

  // 最终 loader：扫描 src/tools/<name>/TOOL.md + tool.ts，严格一一对应后调 factory 注册；全部已启用工具静态 eager
  // （没有 deferred / tool_search / tool_catalog），会话级可见面由 sessionToolChangeFor 在建会话时落盘。依赖不满足（无 master、
  // 无出口限额等）的 factory 返回 undefined：不进 agent.tools / manifests。
  const packageDeps: ToolPackageDeps = {
    prompts,
    mediaRoot,
    sandboxRoot: base.sandboxRoot,
    ...(options.tagsCsv === undefined ? {} : { tagsCsv: options.tagsCsv }),
    limits,
    now,
    ...(models ? { models } : {}),
    ...(options.modelCircuit ? { modelCircuit: options.modelCircuit } : {}),
    visionModel: options.visionModel ?? options.model,
    ...(options.visionFallbackModel ? { visionFallbackModel: options.visionFallbackModel } : {}),
    ...(options.visionFallbacks ? { visionFallbacks: options.visionFallbacks } : {}),
    // 会话级角色现解析（models.byGroup）：回调按 conversationId 给出该会话生效的角色，未覆盖的群由宿主自己回落全局静态值
    ...(options.visionModelOf ? { visionModelOf: options.visionModelOf } : {}),
    ...(options.visionFallbackModelOf ? { visionFallbackModelOf: options.visionFallbackModelOf } : {}),
    ...(options.visionFallbacksOf ? { visionFallbacksOf: options.visionFallbacksOf } : {}),
    drawerModel: options.drawerModel ?? options.model,
    ...(options.drawerFallbacks ? { drawerFallbacks: options.drawerFallbacks } : {}),
    ...(options.drawerModelOf ? { drawerModelOf: options.drawerModelOf } : {}),
    ...(options.drawerFallbacksOf ? { drawerFallbacksOf: options.drawerFallbacksOf } : {}),
    ...(options.searchKey === undefined ? {} : { searchKey: options.searchKey }),
    // x_search 融合版：境外请求统一经 xSearchProxy（7897），关键词搜索走 Gemini Google Search 通道
    ...(options.xSearchProxy === undefined ? {} : { xSearchProxy: options.xSearchProxy }),
    ...(options.geminiSearch ? { geminiSearch: options.geminiSearch } : {}),
    ...(options.sauceNaoKey === undefined ? {} : { sauceNaoKey: options.sauceNaoKey }),
    ...(options.master === undefined ? {} : { master: options.master }),
    // 多平台主人映射与平台能力声明：工具面按会话平台取主人号（平台隔离），能力为 false 的调用显式拒绝
    ...(options.masters === undefined ? {} : { masters: options.masters }),
    ...(options.capabilitiesOf ? { capabilitiesOf: options.capabilitiesOf } : {}),
    ...(options.modelsPath === undefined ? {} : { modelsPath: options.modelsPath }),
    ...(options.chatKeyOf ? { chatKeyOf: options.chatKeyOf } : {}),
    // say_* 校验主动 @ 的目标（`/关注` 命令的名单校验由宿主 runtime 直接注入命令路由，不再经工具面）
    ...(options.groupMembersOf ? { groupMembersOf: options.groupMembersOf, membersOf: options.groupMembersOf } : {}),
    // 远程生图（draw_remote）：热配置现读 + 适配器本体 + 异步投递与停机信号；wanImage 通道留给 wan_gif（视频转 GIF）
    ...(options.drawRemote ? { drawRemote: options.drawRemote } : {}),
    ...(options.drawRemoteRun ? { drawRemoteRun: options.drawRemoteRun } : {}),
    ...(options.deliverDrawRemote ? { deliverDrawRemote: options.deliverDrawRemote } : {}),
    ...(options.drawRemoteSignal ? { drawRemoteSignal: options.drawRemoteSignal } : {}),
    ...(options.wanImage ? { wanImage: options.wanImage } : {}),
    ...(options.wanImageOf ? { wanImageOf: options.wanImageOf } : {}),
    ...(options.comfyUrl === undefined ? {} : { comfyUrl: options.comfyUrl }),
    ...(options.triggerOf ? { triggerOf: options.triggerOf } : {}),
    ...(options.downloadVideo ? { downloadVideo: options.downloadVideo } : {}),
    // 视频音轨转写（2026-12 Phase 2）：ASR 客户端单例 + 热配置门控，缺省不注入即整段跳过
    ...(options.asrClient ? { asrClient: options.asrClient } : {}),
    ...(options.videoAsrConfig ? { videoAsrConfig: options.videoAsrConfig } : {}),
    ...(options.bypassOf ? { bypassOf: options.bypassOf } : {}),
    // 末条自言禁言（决策 24）：宿主事实回调，say_* 的 ambient/injection 轮素材分享校验消费
    ...(options.ttsOf ? { ttsOf: options.ttsOf } : {}),
    ...(options.onSayCall ? { onSayCall: options.onSayCall } : {}),
    ...(options.onSituationBrief ? { onSituationBrief: options.onSituationBrief } : {}),
    ...(options.readGroupStream ? { readGroupStream: options.readGroupStream } : {}),
    ...(options.grepGroupStream ? { grepGroupStream: options.grepGroupStream } : {}),
    ...(options.streamMsgIdsOf ? { streamMsgIdsOf: options.streamMsgIdsOf } : {}),
    ...(options.onStyleGateRejected ? { onStyleGateRejected: options.onStyleGateRejected } : {}),
    ...(options.onLongWork ? { onLongWork: options.onLongWork } : {}),
    ...(options.onDrawStage ? { onDrawStage: options.onDrawStage } : {}),
    ...(options.onOutboundEnqueued ? { onOutboundEnqueued: options.onOutboundEnqueued } : {}),
    ...(options.memeCooldownMs !== undefined ? { memeCooldownMs: options.memeCooldownMs } : {}),
    ...(options.memeEmbedder ? { memeEmbedder: options.memeEmbedder } : {}),
    ...(options.resolveSuggestedMeme ? { resolveSuggestedMeme: options.resolveSuggestedMeme } : {}),
    ...(options.gifAutoCollect ? { gifAutoCollect: options.gifAutoCollect } : {}),
    ...(options.drawEnabled ? { drawEnabled: options.drawEnabled } : {}),
    ...(options.drawBackend ? { drawBackend: options.drawBackend } : {}),
    ...(options.drawMainBackend ? { drawMainBackend: options.drawMainBackend } : {}),
    ...(options.reminderTask ? { reminderTask: options.reminderTask } : {}),
    ...(options.inlineVisionOn ? { inlineVisionOn: options.inlineVisionOn } : {}),
    ...(options.roundInlineRefsOf ? { roundInlineRefsOf: options.roundInlineRefsOf } : {}),
    ...(options.noteRoundToolImage ? { noteRoundToolImage: options.noteRoundToolImage } : {}),
    ...(options.slangEnabled ? { slangEnabled: options.slangEnabled } : {}),
    ...(options.slangLookup ? { slangLookup: options.slangLookup } : {}),
    ...(options.onSlangLookupGap ? { onSlangLookupGap: options.onSlangLookupGap } : {}),
    ...(options.onSearchSuccess ? { onSearchSuccess: options.onSearchSuccess } : {}),
    ...(options.restartDataDir === undefined ? {} : { restartDataDir: options.restartDataDir }),
    ...(options.sandboxUrl === undefined ? {} : { sandboxUrl: options.sandboxUrl }),
    ...(options.sandboxClient ? { sandboxClient: options.sandboxClient } : {}),
    browserModel: options.browserModel ?? options.model,
    ...(options.browserFallbacks ? { browserFallbacks: options.browserFallbacks } : {}),
    ...(options.browserModelOf ? { browserModelOf: options.browserModelOf } : {}),
    ...(options.browserFallbacksOf ? { browserFallbacksOf: options.browserFallbacksOf } : {}),
    ...(options.browserServerUrl === undefined ? {} : { browserServerUrl: options.browserServerUrl }),
    ...(options.browserServerToken === undefined ? {} : { browserServerToken: options.browserServerToken }),
    ...(options.browserClient ? { browserClient: options.browserClient } : {}),
    ...(options.browserEnabled ? { browserEnabled: options.browserEnabled } : {}),
    ...(options.browserMaxSteps ? { browserMaxSteps: options.browserMaxSteps } : {}),
    ...(options.browserMaxPerRound ? { browserMaxPerRound: options.browserMaxPerRound } : {}),
    ...(options.sessionScopeOf ? { sessionScopeOf: options.sessionScopeOf } : {}),
    // 异步任务控制面（job_control）：宿主注入协调器窄接口，不传则 job_control 不进工具面
    ...(options.asyncJobs ? { asyncJobs: options.asyncJobs } : {}),
    // ── 异步派单入口（dispatch_*，Wave 4 Task 12）：协调器是 4 个 dispatch_* 入口的注册前提；各角色候选链由 subagentChainOf
    // 按会话现解析（FishModelConfig → SubagentModelRef 保序去重），生产与 job_control 共用同一个 AsyncJobCoordinator ──
    ...(options.asyncJobCoordinator ? { asyncJobCoordinator: options.asyncJobCoordinator } : {}),
    // dispatch_draw 成功直发出口：显式 deliverOutbound 优先，缺省回落 deliverDrawRemote（生产传同一实现）
    ...(options.deliverOutbound || options.deliverDrawRemote ? { deliverOutbound: options.deliverOutbound ?? options.deliverDrawRemote } : {}),
    // 画师直发会话现解析：生图期间 /切换人格 后成品落当前活跃会话
    ...(options.activeConversationIdOf ? { activeConversationIdOf: options.activeConversationIdOf } : {}),
    ...(options.subagentChainOf
      ? {
          drawerChainOf: chainRefsOf(options.subagentChainOf, "drawer"),
          researchChainOf: chainRefsOf(options.subagentChainOf, "research"),
          ehChainOf: chainRefsOf(options.subagentChainOf, "eh"),
          // Meme Manager（表情入库）走通用 worker 角色链：与 main 完全解耦，绝不以 main 作隐式回退
          memeChainOf: chainRefsOf(options.subagentChainOf, "worker"),
        }
      : {}),
    ...(options.gifRefsOf ? { gifRefsOf: options.gifRefsOf } : {}),
    // 2026-12-17 表情包管理改造 Wave 0：围栏后的本轮媒体凭据与最近原话只读视图（Meme Manager）
    ...(options.roundMediaRefsOf ? { roundMediaRefsOf: options.roundMediaRefsOf } : {}),
    ...(options.roundQuotedTextOf ? { roundQuotedTextOf: options.roundQuotedTextOf } : {}),
    ...(options.recentMessagesOf ? { recentMessagesOf: options.recentMessagesOf } : {}),
    // 历史消息回溯（2026-12-22）：原话簿 / 撤回墓碑根目录与轮级命中登记，缺省不注入即 fail-closed
    ...(options.chatlogRoot === undefined ? {} : { chatlogRoot: options.chatlogRoot }),
    ...(options.recallTombstonesRoot === undefined ? {} : { recallTombstonesRoot: options.recallTombstonesRoot }),
    ...(options.noteRecalledMessageIds ? { noteRecalledMessageIds: options.noteRecalledMessageIds } : {}),
    ...(options.recalledMessageIdsOf ? { recalledMessageIdsOf: options.recalledMessageIdsOf } : {}),
    ...(options.recentMessageIdsOf ? { recentMessageIdsOf: options.recentMessageIdsOf } : {}),
    // 消息截图（2026-12-19 Phase 2）：宿主按 RENDERER_URL 构造的服务、热配置懒取值与群名解析；缺省不注入即不注册
    ...(options.renderQqScreenshot ? { renderQqScreenshot: options.renderQqScreenshot } : {}),
    ...(options.screenshotConfig ? { screenshotConfig: options.screenshotConfig } : {}),
    ...(options.groupNameOf ? { groupNameOf: options.groupNameOf } : {}),
    ...(options.onDrawJobSettled ? { onDrawJobSettled: options.onDrawJobSettled } : {}),
    ...(options.chatDrawEnabledOf ? { chatDrawEnabledOf: options.chatDrawEnabledOf } : {}),
    ...(options.personaOfChat ? { personaOfChat: options.personaOfChat } : {}),
    ...(options.localDrawLlmUrl === undefined ? {} : { localDrawLlmUrl: options.localDrawLlmUrl }),
    ...(options.chatDrawTimeoutMs === undefined ? {} : { chatDrawTimeoutMs: options.chatDrawTimeoutMs }),
    ...(options.onResearchJobSettled ? { onResearchJobSettled: options.onResearchJobSettled } : {}),
    ...(options.onEhJobSettled ? { onEhJobSettled: options.onEhJobSettled } : {}),
    ...(options.onMemeIngestJobSettled ? { onMemeIngestJobSettled: options.onMemeIngestJobSettled } : {}),
    // dispatch_coding（2026-12-22 主鱼瘦身）：与 /coding 共享宿主依赖、专家直发出站与看门狗宽限；缺省不注入即执行期机械拒绝
    ...(options.onCodingJobSettled ? { onCodingJobSettled: options.onCodingJobSettled } : {}),
    ...(options.workerHost ? { workerHost: options.workerHost } : {}),
    ...(options.ehGroups ? { ehGroups: options.ehGroups } : {}),
    ...(options.codingHost ? { codingHost: options.codingHost } : {}),
    ...(options.deliverCodingOutbound ? { deliverCodingOutbound: options.deliverCodingOutbound } : {}),
    ...(options.codingLockGraceMs !== undefined ? { codingLockGraceMs: options.codingLockGraceMs } : {}),
    // 宿主侧贴表情实现：react 工具（2026-12-21 恢复）与 src/app/emit.ts 的宿主协议层共用，未注入时 createReactTool 返回 undefined
    react: options.react,
  };
  const surface = await loadToolSurface(packageDeps);

  // 启动必要 key 校验：作用于合并后的视图（中心 prompt/messages.md + 各工具 TOOL.md 的
  // tool-messages 块，loadToolSurface 已就地并入 prompts.messages），清单与迁移前一致
  for (const code of [
    ...REJECTION_CODES,
    "say_sent",
    "say_once",
    "busy_reply",
    "memory_section_header",
    "memory_lore_header",
    "memory_cards_header",
    "cmd_memory_group",
    "cmd_memory_usage",
    "cmd_memory_empty",
    "cmd_memory_list_header",
    "cmd_memory_entry",
    "cmd_memory_more",
    "cmd_memory_ok",
    "cmd_memory_missing",
    "cmd_memory_no_origin",
    "cmd_memory_rejected",
    "cmd_memory_rejected_all",
    "cmd_memory_deleted",
    "cmd_memory_delete_missing",
    "cmd_memory_supersede_note",
  ]) {
    if (!prompts.messages[code]) throw new Error(`缺少文案 key：${code}（中心或 TOOL.md）`);
  }

  const registered = new Map(surface.tools.map((tool) => [tool.name, tool]));
  // 四个出口是硬前提（react 按宿主是否注入 FishOptions.react 取舍，不算核心工具）
  for (const name of ["say_words", "say_media", "say_meme", "say_voice"]) {
    if (!registered.has(name)) throw new Error(`核心工具未注册：${name}`);
  }
  // 全静态 eager 守卫（Review Focus #1）：任何工具都不得打 deferred: true，也不得再有 tool_search
  if (registered.has("tool_search")) throw new Error("tool_search 已移除：主鱼工具面全静态 eager");
  for (const tool of registered.values()) {
    if (tool.deferred === true) throw new Error(`工具不得打 deferred: true（全静态 eager）：${tool.name}`);
  }

  // 单次工具调用超时（默认 30 秒）：卡住的通常是某一个工具，不是整轮。
  // withToolTimeout 用展开拷贝包装：callers / parameters / description 原样保留；
  // 每次 execute 造独立 AbortController，经 chord withAbortSignal 并进第三参数 context
  //（宿主取消与本次超时任一生效），超时先 abort 再报错，工具内的 HTTP/WS/子进程与
  // say_* 的 outbox 提交都消费合并后的 signal，晚到副作用被取消闸拦住。
  // withSeenLinkHarvest 在工具返回后把 URL 登记进本轮白名单（say_words 出口校验消费）。
  const toolTimeoutMs = (options.toolTimeoutSeconds ?? 30) * 1000;
  const toolTimeoutMessage = prompts.messages["tool_timeout"] ?? "tool_timeout";
  const tools: readonly ToolRegistration[] = surface.tools.map((tool) => {
    const override = options.toolTimeoutOverrides?.[tool.name];
    const wrapped = wrapSurfaceTool(tool, override === undefined ? toolTimeoutMs : override * 1000, toolTimeoutMessage);
    // 极薄包装钩子（离线回放 / 测试）：只包已注册工具的 execute，清单与静态隔离不变
    const hook = options.wrapToolExecute;
    return hook ? { ...wrapped, execute: hook(tool.name, wrapped.execute) } : wrapped;
  });

  return { surface, registered, tools, deps: packageDeps };
}

/**
 * installToolSurface 的单工具包装管线（唯一事实源）：withToolTimeout → 按 skipsSeenLinkHarvest 决定是否套
 * withSeenLinkHarvest → withTurnSecretHarvest。导出给内核集成单测（test/browser-tool / test/sandbox-tool）：
 * 单测直接实例化 factory 后显式套这一层（与经主鱼面触达时走同一条包装层），回归「超时砍断 / 外链不洗白 /
 * 轮内 secrets 收割」等宿主行为。
 */
export function wrapSurfaceTool<T extends ToolRegistration>(tool: T, timeoutMs: number, timeoutMessage: string): T {
  const wrapped = withToolTimeout(tool, timeoutMs, timeoutMessage);
  // 安全红线（skipsSeenLinkHarvest）：五件套 / dispatch_* / job_control / browser / eh_browse / video / look / remind / meme / react / screenshot_messages / recall_messages 的返回文本不进 seen-links 出站白名单；
  // 其余工具返回后把文本里的 URL 登记进本轮白名单（say_words 出口校验消费）。
  const linkHarvested = skipsSeenLinkHarvest(tool.name)
    ? wrapped
    : withSeenLinkHarvest(wrapped, async (api, context) => {
        const live = (await (api as { snapshot: (doc: unknown, id: string, c: unknown) => Promise<unknown>; conversationId: string })
          .snapshot(LiveDoc, (api as { conversationId: string }).conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
        return live?.run?.inputs?.[0];
      });
  return withTurnSecretHarvest(linkHarvested);
}

/** 增量把工具返回文本写入当轮 secrets，零额外 SQLite 读取即可防同轮抄写泄漏。 */
function withTurnSecretHarvest<T extends ToolRegistration>(tool: T): T {
  const original = tool.execute as (...args: unknown[]) => Promise<unknown>;
  return {
    ...tool,
    execute: (async (...args: unknown[]) => {
      const result = await original.apply(tool, args);
      try {
        const conversationId = (args[1] as { conversationId?: string | number } | undefined)?.conversationId;
        if (conversationId !== undefined) {
          const output = (result as { output?: unknown } | undefined)?.output;
          if (Array.isArray(output)) {
            const text = output
              .filter((block): block is { type?: unknown; text?: unknown } => typeof block === "object" && block !== null)
              .filter((block) => block.type === "text" && typeof block.text === "string")
              .map((block) => block.text as string)
              .join("\n");
            if (text.length > 0) recordTurnSecret(conversationId, text);
          }
        }
      } catch {
        // 记账异常不影响工具结果
      }
      return result;
    }) as T["execute"],
  };
}

/**
 * FishOptions.subagentChainOf → 某个角色（drawer / research / eh / sandbox / worker）的派单候选链解析器：
 * 每次派单现读该会话当前生效的 FishModelConfig 链，压成运行器要的 { provider, modelId }（保序去重，
 * research/dispatch-tool.ts 导出的通用适配器）。切人格 / 热改模型后下一次派单即生效，不在装配期冻结。
 */
function chainRefsOf(
  chainOf: NonNullable<FishBase["options"]["subagentChainOf"]>,
  role: SubagentModelRole,
): (conversationId: string) => readonly SubagentModelRef[] {
  return (conversationId) => subagentRefsOfChain(chainOf(conversationId, role));
}
