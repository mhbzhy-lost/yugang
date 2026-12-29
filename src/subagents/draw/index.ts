/**
 * 画师子代理（Clean 模式；Spec §2.2 / §3.2，Plan Wave 1 Task 4）：`agents/draw/{system.md,tools.json}` 经
 * `loadAgentBundle` 装配，内部工具表由 `./tools.ts` 收拢 7 个工具（前置 tags / look / search + 生图 draw / qwen_draw /
 * draw_remote / wan_gif），运行交给统一 `runCleanSubagent`。二级云端规划器已拍平：`draw` 的双轨参数由画师自己写，
 * 内核零 LLM 校验（`prepareCloudDrawArgs`），校验报错落 isError 允许同轮自纠。
 *
 * 双态交付（Review Focus #5）由这里的返回值决定，派单入口（`./dispatch-tool.ts`）只做机械分发：
 *  - 成功：交付工具内部已经 `deliverOutbound` 直发（fish.outbound + outbox）并返回 `stop: true`，运行器回填观测后早退
 *    （不再发收尾轮），`failure` 为空 → 派单入口 `settle(outcome, "none")` 零主鱼回注轮，用量照常入账；
 *  - 失败（非停机 / 非取消中止）：`failure` = 最近一次工具错误（或超时 / 无产出的机械文案），经 cleanUpstreamText
 *    脱敏清洗 ≤500 字，`outcome` 改写为 `status: "failed"` + `summary: failure` → 派单入口 `settle(outcome, "inject")`
 *    由 AsyncJobCoordinator 在会话空闲时回注主鱼开新轮；
 *  - 停机 / cancel 中止：`failure` 为空且 status 保持 aborted → 不回注。
 *
 * 任务帧（user 消息）装模式 / 参考图 / 比例 / 要求四个字段，再按需拼入两段宿主附注：无卡角色 LoRA 按需召回块、
 * 本会话 `drawSessions` 历史上下文块。要求文本来自主鱼的工具参数（经群聊转述），
 * 进画师前中和伪造宿主标签并剔除 bidi / 零宽字符，绝不拼进 system prompt；底模写法段 `{{drawBackendSection}}` 与角色卡库
 * `{{characterCards}}` 在装配时渲染进静态 systemPrompt（磁盘目录 / 帧模板，任务期不变，保护前缀缓存）。
 */
import { loadPromptText, renderPromptMessage, renderTemplate, requireMessage, type AgentToolSpec } from "../../prompt/index.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import { renderContextEnvelopeBlock, type DispatchContextEnvelope } from "../context-envelope.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { formatCardCatalogForDrawer, loadAvailableCharacterCards } from "../../tools/draw/character-cards.ts";
import { getDrawBackend } from "../../tools/draw/backends/registry.ts";
import {
  MAIN_DRAW_BACKEND_ID,
  buildDrawHistoryBlock,
  buildRoleRecallBlock,
  drawModelKeyOfBackend,
  normalizeRefInput,
} from "../../tools/draw/cloud-args.ts";
import { renderDrawModelGuideLines } from "../../tools/draw/models.ts";
import { activeMainDrawBackendId, snapshotDrawSession } from "../../tools/draw/tool.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import { runCleanSubagent } from "../runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import {
  createDrawSubagentTools,
  drawToolNamesForMode,
  probeDrawChannels,
  type DrawDeliverOutbound,
  type DrawDispatchMode,
  type DrawRoundSnapshot,
  type DrawSubagentToolName,
} from "./tools.ts";

export {
  DRAW_DISPATCH_ASPECT_RATIOS,
  DRAW_DISPATCH_MODES,
  DRAW_SUBAGENT_TOOL_NAMES,
  drawToolNamesForMode,
  probeDrawChannels,
  type DrawChannelAvailability,
  type DrawDeliverOutbound,
  type DrawDispatchMode,
  type DrawRoundSnapshot,
  type DrawSubagentToolName,
} from "./tools.ts";

/** 异步任务 kind（AsyncJobCoordinator 按 (chatKey, kind) 单飞：一群同时最多一张在画）。 */
export const DRAW_SUBAGENT_KIND = "draw";
/**
 * 画师最多 8 个工具轮：前置 tags / look / search（各 ≤2 次）→ 生图（交付成功即早退）→（参数报错修正后）再生图
 * → 收尾（只在一件都没交付时才会跑到）。
 */
export const DRAW_SUBAGENT_MAX_STEPS = 8;
/** 运行器硬超时：与 draw_remote 后台作业同款 660s；短于派单层的作业硬超时，超时才能按失败回注而非被当作停机中止。 */
export const DRAW_SUBAGENT_TIMEOUT_MS = 660_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const DRAW_SUBAGENT_FAILURE_MAX = 500;
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 画师子代理入参。 */
export interface DrawSubagentInput {
  readonly conversationId: string;
  /** 宿主上下文信封（本轮引用原文 + 近期原话，派单同步阶段已抓取的只读副本）；缺省任务帧字节级不变。 */
  readonly contextEnvelope?: DispatchContextEnvelope;
  /** 直发出口用的 pi-durable 会话 id（fish.enqueue 只认 brand number）；缺省由 conversationId 原样 cast。 */
  readonly deliverConversationId?: ConversationId;
  /** 出图时现解析当前活跃会话的数值 id；拿不到时退回 deliverConversationId。 */
  readonly resolveDeliverConversationId?: () => Promise<ConversationId | undefined>;
  /** 异步任务 id（内核 scopeKey / round）。 */
  readonly jobId: string;
  readonly prompt: string;
  readonly mode: DrawDispatchMode;
  readonly refs: readonly string[];
  readonly aspectRatio?: string;
  readonly snapshot: DrawRoundSnapshot;
  readonly signal: AbortSignal;
  /** 工具包依赖（媒体根 / ComfyUI / 热开关 / 文案 / 远程通道桩）。 */
  readonly deps: ToolPackageDeps;
  /** 成功直发出口（deliverDrawRemote 同款）。 */
  readonly deliverOutbound: DrawDeliverOutbound;
  /** `loadAgentBundle(agentsRoot, "draw")` 的系统提示词与工具声明。 */
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  /** drawer 角色的有序候选链（宿主经 resolveSubagentModelChain(…, "drawer") 预解析）。 */
  readonly candidates: readonly SubagentModelRef[];
  /** 底模专属写法指南（`agents/draw-model-guides.md`，按底模 key）；缺省不附非默认底模提示。 */
  readonly drawModelGuides?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly onActivity?: () => void;
}

export interface DrawSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary: failure`（可直接交给协调器回注）。 */
  readonly outcome: SubagentOutcome;
  /** 已经 deliverOutbound 直发的作品（`gen/…`）；非空即为成功直发。 */
  readonly delivered: readonly string[];
  /** 失败回注摘要（已脱敏清洗 ≤500 字）；成功直发或停机 / 取消中止时缺省。 */
  readonly failure?: string;
}

/**
 * 画师可见的静态 systemPrompt：按当前活跃底模（热配置 `drawMainBackend`）把 `{{drawBackendSection}}` 渲染成
 * `prompt/frames/draw-backend-{wan,single}.md` 之一，并把 `{{characterCards}}` 渲染成磁盘角色卡目录。
 * 非 Wan 单轨底模顺带把 `agents/draw-model-guides.md` 的该底模指南并入帧模板（无指南回落 `draw_backend_guide_missing`）。
 * 调用方传入不含占位符的自定义 systemPrompt 时保持平滑兼容（不加载帧、不抛错）。
 */
export function renderDrawSystemPrompt(input: {
  readonly systemPrompt: string;
  readonly deps: ToolPackageDeps;
  readonly hasExplicitRef?: boolean;
  /** 底模专属写法指南（`agents/draw-model-guides.md`，按底模 key）；缺省回落 `deps.prompts.drawModelGuides`。 */
  readonly drawModelGuides?: Readonly<Record<string, string>>;
  readonly promptRoot?: string;
}): string {
  const backendId = activeMainDrawBackendId(input.deps);
  const backend = getDrawBackend(backendId, input.deps.drawBackends);
  const supportsCards = backend?.capabilities.characterCards === true;
  const catalog = supportsCards && input.hasExplicitRef !== true ? loadAvailableCharacterCards(input.deps.drawCardsRoot) : undefined;
  const characterCards = catalog
    ? formatCardCatalogForDrawer(catalog, { messages: input.deps.prompts.messages })
    : requireMessage(input.deps.prompts.messages, "draw_card_catalog_empty");
  let prompt = input.systemPrompt;
  if (prompt.includes("{{drawBackendSection}}")) {
    let section: string;
    if (backendId === MAIN_DRAW_BACKEND_ID) {
      section = loadPromptText("frames/draw-backend-wan.md", input.promptRoot);
    } else {
      const guideKey = drawModelKeyOfBackend(backendId);
      const guides = input.drawModelGuides ?? input.deps.prompts.drawModelGuides;
      const guideLines = renderDrawModelGuideLines(guideKey ?? backendId, guides);
      const backendGuide =
        guideLines.length > 0 ? guideLines.join("\n") : `  ${requireMessage(input.deps.prompts.messages, "draw_backend_guide_missing", input.promptRoot)}`;
      section = renderTemplate(loadPromptText("frames/draw-backend-single.md", input.promptRoot), {
        backend: guideKey ? `${guideKey}（${backendId}）` : backendId,
        backendGuide,
      });
    }
    prompt = prompt.replace(/\{\{drawBackendSection\}\}/g, () => section);
  }
  return prompt.replace(/\{\{characterCards\}\}/g, () => characterCards);
}

/**
 * 任务帧：模式 / 参考图 / 比例 / 要求；gif 不吃比例，没给参考图 / 比例就不出对应行。
 * 宿主附注（按需）：改图模式说明 → 无卡角色 LoRA 按需召回 → 历史上下文（含可引用的 gen/… 出图路径）。
 * 底模写法与底模专属指南一律进静态 systemPrompt（`renderDrawSystemPrompt`），任务帧不再重复附带。
 */
export function renderDrawTask(input: {
  readonly prompt: string;
  readonly mode: DrawDispatchMode;
  readonly refs: readonly string[];
  readonly aspectRatio?: string;
  readonly conversationId?: string;
  readonly deps?: ToolPackageDeps;
  /** @deprecated 底模指南已随 `renderDrawSystemPrompt` 进静态 systemPrompt，任务帧不再消费；仅为调用方类型兼容保留。 */
  readonly drawModelGuides?: Readonly<Record<string, string>>;
  readonly contextEnvelope?: DispatchContextEnvelope;
  readonly promptRoot?: string;
}): string {
  const prompt = neutralizeSpoofedHostTags(input.prompt).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  // 任务帧标签：deps 可达时走 deps.prompts.messages（中心视图），否则回落默认文案表（均登记在 prompt/messages/subagents.jsonc）
  const { promptRoot } = input;
  const messages = input.deps?.prompts.messages;
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars, promptRoot);
  const lines = [t("draw_task_title"), t("draw_task_mode", { mode: input.mode })];
  if (input.refs.length > 0) lines.push(t("draw_task_refs", { refs: input.refs.join("、") }));
  if (input.aspectRatio !== undefined && input.mode !== "gif") lines.push(t("draw_task_ratio", { ratio: input.aspectRatio }));
  lines.push(t("draw_task_request"), prompt);
  const { conversationId, deps } = input;
  const envelope = renderContextEnvelopeBlock(input.contextEnvelope, promptRoot);
  if (envelope) lines.push("", envelope);
  if (conversationId === undefined || deps === undefined) return lines.join("\n");

  const normalizedRefs = input.refs.map((ref) => normalizeRefInput(ref)).filter((ref): ref is string => ref !== undefined);
  const hasExplicitRef = normalizedRefs.length > 0;
  if (hasExplicitRef && input.mode !== "gif") {
    lines.push("", loadPromptText("frames/draw-edit-guidance.md", promptRoot));
  }
  const session = snapshotDrawSession(conversationId);
  const backendId = activeMainDrawBackendId(deps);
  const backend = getDrawBackend(backendId, deps.drawBackends);
  const cardCatalog = backend?.capabilities.characterCards === true && !hasExplicitRef ? loadAvailableCharacterCards(deps.drawCardsRoot) : undefined;
  const roleRecall = buildRoleRecallBlock(prompt, session.turns, backend, cardCatalog, hasExplicitRef, { messages, promptRoot });
  if (roleRecall) lines.push("", roleRecall);
  const history = buildDrawHistoryBlock(session.turns, { messages, promptRoot });
  if (history) lines.push("", history);
  return lines.join("\n");
}

/**
 * 失败回注摘要：成功直发（delivered 非空）与停机 / 取消中止一律不回注；其余按
 * 「运行器超时 → 最近一次工具错误 → 运行器错误 → 无产出」取第一条，脱敏清洗后截到 ≤500 字。
 * 超时排在工具错误之前：硬超时才是任务没跑完的真因（此前某次报错后画师还在修正，被硬超时掐断），与 sandbox / eh 口径一致。
 */
function failureSummaryOf(outcome: SubagentOutcome, tracker: { readonly delivered: readonly string[]; readonly lastError?: string }, messages: Readonly<Record<string, string>>): string | undefined {
  if (tracker.delivered.length > 0) return undefined;
  if (outcome.status === "aborted" && outcome.error !== RUNNER_TIMEOUT) return undefined;
  const noOutput = messages["draw_dispatch_no_output"] ?? "draw_dispatch_no_output";
  const raw =
    (outcome.status === "aborted" ? (messages["draw_dispatch_timeout"] ?? "draw_dispatch_timeout") : undefined) ??
    tracker.lastError ??
    outcome.error ??
    noOutput;
  return cleanUpstreamText(raw, [], DRAW_SUBAGENT_FAILURE_MAX) || noOutput;
}

/** 跑一次画师：装配可见工具（按模式与热开关现探）→ 渲染静态 systemPrompt 与任务帧 → runCleanSubagent → 结算双态交付。 */
export async function runDrawSubagent(input: DrawSubagentInput): Promise<DrawSubagentResult> {
  const availability = probeDrawChannels(input.deps, input.conversationId);
  const visibleTools = drawToolNamesForMode(input.mode, availability);
  const normalizedRefs = input.refs.map((ref) => normalizeRefInput(ref)).filter((ref): ref is string => ref !== undefined);
  const { tools, tracker } = createDrawSubagentTools({
    deps: input.deps,
    specs: input.specs,
    conversationId: input.conversationId,
    ...(input.deliverConversationId !== undefined ? { deliverConversationId: input.deliverConversationId } : {}),
    ...(input.resolveDeliverConversationId !== undefined ? { resolveDeliverConversationId: input.resolveDeliverConversationId } : {}),
    jobId: input.jobId,
    snapshot: input.snapshot,
    deliverOutbound: input.deliverOutbound,
    visibleTools,
    allowedRefs: normalizedRefs,
    userSummary: neutralizeSpoofedHostTags(input.prompt).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim(),
  });
  const outcome = await runCleanSubagent({
    agentName: DRAW_SUBAGENT_KIND,
    role: "drawer",
    systemPrompt: renderDrawSystemPrompt({
      systemPrompt: input.systemPrompt,
      deps: input.deps,
      hasExplicitRef: normalizedRefs.length > 0,
      ...(input.drawModelGuides !== undefined ? { drawModelGuides: input.drawModelGuides } : {}),
    }),
    tools,
    task: renderDrawTask({
      prompt: input.prompt,
      mode: input.mode,
      refs: normalizedRefs,
      ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
      conversationId: input.conversationId,
      deps: input.deps,
      ...(input.drawModelGuides !== undefined ? { drawModelGuides: input.drawModelGuides } : {}),
      ...(input.contextEnvelope ? { contextEnvelope: input.contextEnvelope } : {}),
    }),
    candidates: input.candidates,
    models: input.models,
    ...(input.circuit ? { circuit: input.circuit } : {}),
    maxSteps: input.maxSteps ?? DRAW_SUBAGENT_MAX_STEPS,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.onActivity ? { onActivity: input.onActivity } : {}),
    toolStallIdleMs: Infinity,
    signal: input.signal,
  });
  const failure = failureSummaryOf(outcome, tracker, input.deps.prompts.messages);
  if (failure === undefined) return { outcome, delivered: [...tracker.delivered] };
  return {
    outcome: { ...outcome, status: "failed", summary: failure },
    delivered: [...tracker.delivered],
    failure,
  };
}
