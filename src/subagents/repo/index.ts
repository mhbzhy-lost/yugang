/**
 * 代码助理子代理（Clean 模式；Spec §2.2 / §3.2，Plan Wave 3 Task 10）：`agents/repo/{system.md,tools.json}` 经
 * `loadAgentBundle` 装配，内部工具表由 `./tools.ts` 收拢 read / grep / tree / write 四个仓库文件操作，运行交给统一 `runCleanSubagent`。
 *
 * 交付只有一种形态——**异步回注主鱼开新轮**（结论 + /tmp/yugang 草稿路径），派单入口（`./dispatch-tool.ts`）只做机械分发：
 *  - 成功：`failure` 为空 → `settle(outcome, "inject")`，由 AsyncJobCoordinator 在会话空闲时回注主鱼；
 *  - 失败（非停机 / 非取消中止）：`failure` = 运行器错误（或超时的机械文案），经 cleanUpstreamText 脱敏清洗 ≤500 字，
 *    `outcome` 改写为 `status: "failed"` + `summary: failure` → 同样回注主鱼；
 *  - 停机 / cancel 中止：`failure` 为空且 status 保持 aborted → 不回注。
 *
 * 任务帧（user 消息）只装要求文本；要求来自主鱼的工具参数（经主人转述），进代码助理前中和伪造宿主标签并剔除 bidi / 零宽字符，
 * 绝不拼进 system prompt。
 */
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import type { RoundTrigger, ToolPackageDeps } from "../../tools/types.ts";
import { runCleanSubagent } from "../runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import { createRepoSubagentTools } from "./tools.ts";

export { REPO_SUBAGENT_TOOL_NAMES, createRepoSubagentTools, type RepoSubagentToolName } from "./tools.ts";

/** 异步任务 kind（AsyncJobCoordinator 按 (chatKey, kind) 单飞：一群同时最多一个代码任务）。 */
export const REPO_SUBAGENT_KIND = "repo";
/** 代码助理最多 12 个工具轮：tree → grep → read×N → write → 复核，留足余量。 */
export const REPO_SUBAGENT_MAX_STEPS = 12;
/** 运行器硬超时：10 分钟；短于派单层的作业硬超时，超时才能按失败回注而非被当作停机中止。 */
export const REPO_SUBAGENT_TIMEOUT_MS = 600_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const REPO_SUBAGENT_FAILURE_MAX = 500;
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 代码助理子代理入参。 */
export interface RepoSubagentInput {
  readonly conversationId: string;
  /** 异步任务 id（内核 scopeKey / round）。 */
  readonly jobId: string;
  readonly task: string;
  /** 任务所属轮的 trigger（派单入口同步冻结；内核据此二次核对主人身份）。 */
  readonly trigger: RoundTrigger | undefined;
  readonly signal: AbortSignal;
  /** 工具包依赖（主人配置 / chatKeyOf / 文案）。 */
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "repo")` 的系统提示词与工具声明。 */
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  /** repo 角色的有序候选链（宿主经 resolveSubagentModelChain(…, "repo") 预解析）。 */
  readonly candidates: readonly SubagentModelRef[];
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
}

export interface RepoSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary: failure`（可直接交给协调器回注）。verifiedUrls / mediaPaths 恒空。 */
  readonly outcome: SubagentOutcome;
  /** 失败回注摘要（已脱敏清洗 ≤500 字）；成功或停机 / 取消中止时缺省。 */
  readonly failure?: string;
}

/** 任务帧：只装要求文本。 */
export function renderRepoTask(input: { readonly task: string }): string {
  const task = neutralizeSpoofedHostTags(input.task).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  return ["代码任务", "要求：", task].join("\n");
}

/**
 * 失败回注摘要：停机 / 取消中止（aborted 且非超时）不回注；其余按「运行器超时 → 运行器错误 → 无产出」取第一条，
 * 脱敏清洗后截到 ≤500 字。
 */
function failureSummaryOf(outcome: SubagentOutcome, messages: Readonly<Record<string, string>>): string | undefined {
  if (outcome.status === "ok") return undefined;
  if (outcome.status === "aborted" && outcome.error !== RUNNER_TIMEOUT) return undefined;
  const noOutput = messages["dispatch_repo_no_output"] ?? "dispatch_repo_no_output";
  const raw = outcome.status === "aborted" ? (messages["dispatch_repo_timeout"] ?? "dispatch_repo_timeout") : (outcome.error ?? noOutput);
  return cleanUpstreamText(raw, [], REPO_SUBAGENT_FAILURE_MAX) || noOutput;
}

/** 跑一次代码助理：装配 4 个内部工具 → runCleanSubagent → 结算回注。 */
export async function runRepoSubagent(input: RepoSubagentInput): Promise<RepoSubagentResult> {
  const tools = createRepoSubagentTools({
    deps: input.deps,
    specs: input.specs,
    conversationId: input.conversationId,
    trigger: input.trigger,
  });
  const raw = await runCleanSubagent({
    agentName: REPO_SUBAGENT_KIND,
    role: "repo",
    systemPrompt: input.systemPrompt,
    tools,
    task: renderRepoTask({ task: input.task }),
    candidates: input.candidates,
    models: input.models,
    ...(input.circuit ? { circuit: input.circuit } : {}),
    maxSteps: input.maxSteps ?? REPO_SUBAGENT_MAX_STEPS,
    timeoutMs: input.timeoutMs ?? REPO_SUBAGENT_TIMEOUT_MS,
    signal: input.signal,
  });
  // 代码助理不核验任何 URL：seen-links 只认工具显式 verifiedUrls，这里机械清空，杜绝仓库文本里的链接被洗白成可发链接
  const outcome: SubagentOutcome = { ...raw, verifiedUrls: [] };
  const failure = failureSummaryOf(outcome, input.deps.prompts.messages);
  if (failure === undefined) return { outcome };
  return { outcome: { ...outcome, status: "failed", summary: failure }, failure };
}
