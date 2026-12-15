/**
 * 沙盒工程师子代理（Clean 模式；Spec §2.2 / §3.2，Plan Wave 3 Task 9）：`agents/sandbox/{system.md,tools.json}` 经
 * `loadAgentBundle` 装配，内部工具表由 `./tools.ts` 收拢 7 个 `sandbox_*` 操作（全部薄封装主鱼同一份内核
 * `execSandboxOpKernel`），运行交给统一 `runCleanSubagent`。
 *
 * 与画师的双态交付不同，沙盒工程师**总是回注主鱼**（Spec §2.2：精炼结论 + `mediaRoot/sandbox/` 成品路径）：
 *  - 成功：`outcome.status = "ok"`，摘要为模型结论（已由运行器 sanitizeSubagentSummary 清洗）；派单入口 `settle(outcome)` 走缺省
 *    inject，由 AsyncJobCoordinator 在会话空闲时回注主鱼开新轮，成品经 `outcome.mediaPaths` 上报给宿主；
 *  - 失败（非停机 / 非取消）：`failure` = 超时文案 / 最近一次工具错误 / 运行器错误 / 无结论的机械文案，经 cleanUpstreamText
 *    脱敏清洗 ≤500 字，`outcome` 改写为 `status: "failed"` + `summary: failure` → 同样回注；
 *  - 停机 / cancel 中止：`failure` 为空且 status 保持 aborted → 不回注。
 *
 * 任务帧（user 消息）只装输入文件 / 要求两个字段；文本来自主鱼的工具参数（经群聊转述），进子代理前中和伪造宿主标签并
 * 剔除 bidi / 零宽字符，绝不拼进 system prompt。`verifiedUrls` 整组工具恒为空：脚本打印或文件里的 URL 绝不洗白。
 */
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { SUBAGENT_RESULT_CLOSE_TAG, SUBAGENT_RESULT_OPEN_TAG } from "../../external/sanitize.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import { runCleanSubagent } from "../runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import type { SandboxClient } from "../../sandbox/client.ts";
import { createSandboxSubagentTools, type SandboxToolTracker } from "./tools.ts";

export {
  SANDBOX_SUBAGENT_TOOL_NAMES,
  createSandboxSubagentTools,
  exportedMediaRefOf,
  sanitizeSandboxToolText,
  type SandboxSubagentToolName,
  type SandboxToolTracker,
} from "./tools.ts";

/** 异步任务 kind（AsyncJobCoordinator 按 (chatKey, kind) 单飞：一群同时最多一个沙盒任务）。 */
export const SANDBOX_SUBAGENT_KIND = "sandbox";
/** 最多 12 个工具轮：导入 → 写脚本 → 跑 → 读报错 → 改 → 再跑 → 导出，留足一次自修与一次导出重试。 */
export const SANDBOX_SUBAGENT_MAX_STEPS = 12;
/** 运行器硬超时：与协调器缺省作业超时同款 10 分钟；短于派单层的作业硬超时，超时才能按失败回注而非被当作停机中止。 */
export const SANDBOX_SUBAGENT_TIMEOUT_MS = 600_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const SANDBOX_SUBAGENT_FAILURE_MAX = 500;
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 沙盒工程师子代理入参。 */
export interface SandboxSubagentInput {
  /** 任务所属会话：原样透传内核派生匿名 sessionId（= 主鱼 sandbox_* 工具的沙盒工作区）。 */
  readonly conversationId: string;
  readonly task: string;
  /** 任务帧里的输入文件（媒体根相对路径；只是提示，真正的导入与封禁由子代理调 sandbox_import 走内核）。 */
  readonly inputFiles: readonly string[];
  readonly signal: AbortSignal;
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "sandbox")` 的系统提示词与工具声明。 */
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  /** sandbox 角色的有序候选链（宿主经 resolveSubagentModelChain(…, "sandbox") 预解析）。 */
  readonly candidates: readonly SubagentModelRef[];
  /** 缺省 resolveSandboxClient(deps)。 */
  readonly client?: SandboxClient | undefined;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
}

export interface SandboxSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary: failure`（可直接交给协调器回注）。 */
  readonly outcome: SubagentOutcome;
  /** 失败回注摘要（已脱敏清洗 ≤500 字）；成功或停机 / 取消中止时缺省。 */
  readonly failure?: string;
  /** sandbox_export 落盘的媒体根绝对路径。 */
  readonly exported: readonly string[];
}

/** 任务帧：输入文件 / 要求；没给输入文件就不出对应行。 */
export function renderSandboxTask(input: { readonly task: string; readonly inputFiles?: readonly string[] }): string {
  const clean = (text: string): string => neutralizeSpoofedHostTags(text).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  const files = (input.inputFiles ?? []).map(clean).filter((file) => file.length > 0);
  const lines = ["沙盒任务"];
  if (files.length > 0) lines.push(`输入文件：${files.join("、")}`);
  lines.push("要求：", clean(input.task));
  return lines.join("\n");
}

/**
 * 协调器 settle 时会再做一次 sanitizeSubagentSummary 包裹边界；运行器成功摘要已经包过一层，这里先剥掉外层
 * （内容不变、协调器仍会重新脱敏），避免回注帧里出现嵌套的 <untrusted_subagent_result>。
 */
function unwrapSummary(summary: string): string {
  const open = `${SUBAGENT_RESULT_OPEN_TAG}\n`;
  const close = `\n${SUBAGENT_RESULT_CLOSE_TAG}`;
  if (summary.startsWith(open) && summary.endsWith(close)) return summary.slice(open.length, -close.length);
  return summary;
}

/**
 * 失败回注摘要：成功与停机 / 取消中止一律不回注；其余按
 * 「运行器超时 → 最近一次工具错误 → 运行器错误 → 无结论」取第一条，脱敏清洗后截到 ≤500 字。
 * 超时优先于工具错误：超时多半是模型流挂起或循环，报早先某次瞬时工具错误会误导上级。
 */
function failureSummaryOf(outcome: SubagentOutcome, tracker: SandboxToolTracker, messages: Readonly<Record<string, string>>): string | undefined {
  if (outcome.status === "ok") return undefined;
  if (outcome.status === "aborted" && outcome.error !== RUNNER_TIMEOUT) return undefined;
  const noOutput = messages["sandbox_dispatch_no_output"] ?? "sandbox_dispatch_no_output";
  const raw =
    (outcome.error === RUNNER_TIMEOUT ? messages["sandbox_dispatch_timeout"] : undefined) ??
    tracker.lastError ??
    outcome.error ??
    noOutput;
  return cleanUpstreamText(raw, [], SANDBOX_SUBAGENT_FAILURE_MAX) || noOutput;
}

/** 跑一次沙盒工程师：装配 7 个工具 → runCleanSubagent → 结算（成功 / 失败均回注，停机 / 取消不回注）。 */
export async function runSandboxSubagent(input: SandboxSubagentInput): Promise<SandboxSubagentResult> {
  const { tools, tracker } = createSandboxSubagentTools({
    deps: input.deps,
    specs: input.specs,
    conversationId: input.conversationId,
    ...(input.client !== undefined ? { client: input.client } : {}),
  });
  const outcome = await runCleanSubagent({
    agentName: SANDBOX_SUBAGENT_KIND,
    role: SANDBOX_SUBAGENT_KIND,
    systemPrompt: input.systemPrompt,
    tools,
    task: renderSandboxTask({ task: input.task, inputFiles: input.inputFiles }),
    candidates: input.candidates,
    models: input.models,
    ...(input.circuit ? { circuit: input.circuit } : {}),
    maxSteps: input.maxSteps ?? SANDBOX_SUBAGENT_MAX_STEPS,
    timeoutMs: input.timeoutMs ?? SANDBOX_SUBAGENT_TIMEOUT_MS,
    signal: input.signal,
  });
  const exported = [...tracker.exported];
  const failure = failureSummaryOf(outcome, tracker, input.deps.prompts.messages);
  if (failure !== undefined) {
    return { outcome: { ...outcome, status: "failed", summary: failure }, failure, exported };
  }
  if (outcome.status !== "ok") return { outcome, exported };
  return { outcome: { ...outcome, summary: unwrapSummary(outcome.summary) }, exported };
}
