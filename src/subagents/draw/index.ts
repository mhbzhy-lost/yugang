/**
 * 画师子代理（Clean 模式；Spec §2.2 / §3.2，Plan Wave 2 Task 6）：`agents/draw/{system.md,tools.json}` 经
 * `loadAgentBundle` 装配，内部工具表由 `./tools.ts` 收拢 5 个生图 / 词表工具，运行交给统一 `runCleanSubagent`。
 *
 * 双态交付（Review Focus #5）由这里的返回值决定，派单入口（`./dispatch-tool.ts`）只做机械分发：
 *  - 成功：交付工具内部已经 `deliverOutbound` 直发（fish.outbound + outbox）并返回 `stop: true`，运行器回填观测后早退
 *    （不再发收尾轮），`failure` 为空 → 派单入口 `settle(outcome, "none")` 零主鱼回注轮，用量照常入账；
 *  - 失败（非停机 / 非取消中止）：`failure` = 最近一次工具错误（或超时 / 无产出的机械文案），经 cleanUpstreamText
 *    脱敏清洗 ≤500 字，`outcome` 改写为 `status: "failed"` + `summary: failure` → 派单入口 `settle(outcome, "inject")`
 *    由 AsyncJobCoordinator 在会话空闲时回注主鱼开新轮；
 *  - 停机 / cancel 中止：`failure` 为空且 status 保持 aborted → 不回注。
 *
 * 任务帧（user 消息）只装模式 / 参考图 / 比例 / 要求四个字段；要求文本来自主鱼的工具参数（经群聊转述），
 * 进画师前中和伪造宿主标签并剔除 bidi / 零宽字符，绝不拼进 system prompt。
 */
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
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
/** 画师最多 4 个工具轮：tags → 生图（交付成功即早退）→ （报错修正后）再生图一次 → 收尾（只在一件都没交付时才会跑到）。 */
export const DRAW_SUBAGENT_MAX_STEPS = 4;
/** 运行器硬超时：与 draw_remote 后台作业同款 660s；短于派单层的作业硬超时，超时才能按失败回注而非被当作停机中止。 */
export const DRAW_SUBAGENT_TIMEOUT_MS = 660_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const DRAW_SUBAGENT_FAILURE_MAX = 500;
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 画师子代理入参。 */
export interface DrawSubagentInput {
  readonly conversationId: string;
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
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
}

export interface DrawSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary: failure`（可直接交给协调器回注）。 */
  readonly outcome: SubagentOutcome;
  /** 已经 deliverOutbound 直发的作品（`gen/…`）；非空即为成功直发。 */
  readonly delivered: readonly string[];
  /** 失败回注摘要（已脱敏清洗 ≤500 字）；成功直发或停机 / 取消中止时缺省。 */
  readonly failure?: string;
}

/** 任务帧：模式 / 参考图 / 比例 / 要求；gif 不吃比例，没给参考图 / 比例就不出对应行。 */
export function renderDrawTask(input: {
  readonly prompt: string;
  readonly mode: DrawDispatchMode;
  readonly refs: readonly string[];
  readonly aspectRatio?: string;
}): string {
  const prompt = neutralizeSpoofedHostTags(input.prompt).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  const lines = ["画图任务", `模式：${input.mode}`];
  if (input.refs.length > 0) lines.push(`参考图：${input.refs.join("、")}`);
  if (input.aspectRatio !== undefined && input.mode !== "gif") lines.push(`比例：${input.aspectRatio}`);
  lines.push("要求：", prompt);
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

/** 跑一次画师：装配可见工具（按模式与热开关现探）→ runCleanSubagent → 结算双态交付。 */
export async function runDrawSubagent(input: DrawSubagentInput): Promise<DrawSubagentResult> {
  const availability = probeDrawChannels(input.deps, input.conversationId);
  const visibleTools = drawToolNamesForMode(input.mode, availability);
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
  });
  const outcome = await runCleanSubagent({
    agentName: DRAW_SUBAGENT_KIND,
    role: "drawer",
    systemPrompt: input.systemPrompt,
    tools,
    task: renderDrawTask({ prompt: input.prompt, mode: input.mode, refs: input.refs, ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}) }),
    candidates: input.candidates,
    models: input.models,
    ...(input.circuit ? { circuit: input.circuit } : {}),
    maxSteps: input.maxSteps ?? DRAW_SUBAGENT_MAX_STEPS,
    timeoutMs: input.timeoutMs ?? DRAW_SUBAGENT_TIMEOUT_MS,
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
