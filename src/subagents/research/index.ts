/**
 * 全网调研 & 浏览 Agent（Plan Wave 3 Task 7；Spec §2.2 / §3.2 / §3.3）。
 *
 * Clean 模式子代理：独立 system prompt（`agents/research/system.md`）+ 7 个内部工具（`./tools.ts`），
 * 多步循环「检索 / 查梗 → 按需浏览器深挖 → 只读翻沙盒分片 → 精炼结论」由 `runCleanSubagent` 驱动，
 * 候选模型链为 `resolveSubagentModelChain(…, "research")`（research → browser → worker → main）。
 *
 * 结局契约：
 *  - `status: "ok"`：summary 即经 `sanitizeSubagentSummary` 清洗的结论，`verifiedUrls` 只含工具显式核验过的链接
 *    （检索结构化来源 + 浏览器 verifiedFinalUrls），由协调器回注主鱼时注入 seen-links 白名单；
 *  - `failed` / 超时：summary 改写为脱敏失败摘要（≤500 字，文案取「最近一次工具错误 → 超时 → 运行器错误 → 无结论」），
 *    `verifiedUrls` 清空——失败回注里没有任何可供放行的链接；
 *  - 停机 / 取消中止：原样交回（协调器缺省不回注）。
 *
 * 零 `var/fish.db` 写入、零主鱼 api：浏览器抓包只落沙盒，bili 历史池为任务期内存表（dispatch_research 派单期用本群 fish.video_pool
 * 只读快照深拷贝初始化，命中仅标提示不阻断；宿主也可经 kernelOptions.biliPool 显式透传）。
 */
import { runCleanSubagent } from "../runner.ts";
import { chatSandboxDirOf, chatSandboxRoot, effectiveSandboxRoot } from "../../channel/chat-sandbox.ts";
import { resolveSandboxClient } from "../../tools/sandbox-shared.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import { renderContextEnvelopeBlock, type DispatchContextEnvelope } from "../context-envelope.ts";
import { requireMessage } from "../../prompt/index.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import {
  createResearchSubagentTools,
  probeResearchChannels,
  researchToolNamesOf,
  type ResearchKernelOptions,
  type ResearchSubagentToolName,
  type ResearchTracker,
} from "./tools.ts";

export {
  RESEARCH_SUBAGENT_TOOL_NAMES,
  probeResearchChannels,
  researchToolNamesOf,
  type ResearchChannels,
  type ResearchKernelOptions,
  type ResearchSubagentToolName,
  type ResearchTracker,
} from "./tools.ts";

export const RESEARCH_SUBAGENT_KIND = "research";
/** 最多 10 个工具轮：查梗 / 检索 2–3 轮 → 浏览器 1–2 轮 → 翻沙盒 2–3 轮 → 收尾，留出一次报错修正。 */
export const RESEARCH_SUBAGENT_MAX_STEPS = 10;
/** 运行器硬超时：短于派单层作业硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const RESEARCH_SUBAGENT_TIMEOUT_MS = 540_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const RESEARCH_SUBAGENT_FAILURE_MAX = 500;
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 派单同步快照：原轮在工具返回后即收尾，后台调研只能用这份只读副本。 */
export interface ResearchRoundSnapshot {
  /** 主鱼 LiveDoc 轮标识（仅审计 / 透传）。 */
  readonly round: unknown;
  /** 会话生效的人格（嵌套浏览器代理审计用）。 */
  readonly persona: string;
  /** 会话 chatKey（派单层已解析：sessionScopeOf → chatKeyOf → conversationId 兜底）。 */
  readonly chatKey: string;
}

/** 调研子代理入参。 */
export interface ResearchSubagentInput {
  readonly conversationId: string;
  /** 异步任务 id（内核 scopeKey / round；浏览器按它限额）。 */
  readonly jobId: string;
  readonly task: string;
  /** 上级 / 群友点名的起始网址（派单层已过 SSRF 守卫）；只渲染进任务帧，不进 seen-links。 */
  readonly urls: readonly string[];
  /** 宿主上下文信封（本轮引用原文 + 近期原话，派单同步阶段已抓取的只读副本）；缺省任务帧字节级不变。 */
  readonly contextEnvelope?: DispatchContextEnvelope;
  readonly snapshot: ResearchRoundSnapshot;
  readonly signal: AbortSignal;
  /** 工具包依赖（检索凭据 / 浏览器 / 沙盒 / 热配置 / 文案 / 模型面）。 */
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "research")` 的系统提示词与工具声明。 */
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  /** research 角色的有序候选链（宿主经 resolveSubagentModelChain(…, "research") 预解析）。 */
  readonly candidates: readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  /** 任务期内核选项（代理 / 搜索桩 / 去重表）。 */
  readonly kernelOptions?: ResearchKernelOptions;
  /** 显式可见工具名（缺省按通道探测裁剪）。 */
  readonly visibleTools?: readonly ResearchSubagentToolName[];
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
}

export interface ResearchSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary: failure` + 空 `verifiedUrls`（可直接交给协调器回注）。 */
  readonly outcome: SubagentOutcome;
  /** 任务期观察账（浏览器 runId / 核验网址 / 最近错误）。 */
  readonly tracker: ResearchTracker;
  /** 失败回注摘要（已脱敏清洗 ≤500 字）；成功或停机 / 取消中止时缺省。 */
  readonly failure?: string;
}

/** 任务帧：任务 + 起始网址清单 + 要求；文本中和伪造宿主标签并剔除不可见字符；没给网址就不出该行。 */
export function renderResearchTask(input: {
  readonly task: string;
  readonly urls: readonly string[];
  readonly contextEnvelope?: DispatchContextEnvelope;
  readonly messages?: Readonly<Record<string, string>>;
  readonly promptRoot?: string;
}): string {
  const task = neutralizeSpoofedHostTags(input.task).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  const urls = input.urls.map((url) => url.trim()).filter((url) => url.length > 0);
  const { messages, promptRoot } = input;
  const lines = [requireMessage(messages, "research_task_title", promptRoot)];
  if (urls.length > 0) {
    lines.push(requireMessage(messages, "research_start_urls_header", promptRoot));
    for (const url of urls) lines.push(`- ${url}`);
  }
  lines.push(requireMessage(messages, "task_request", promptRoot), task);
  const envelope = renderContextEnvelopeBlock(input.contextEnvelope, promptRoot);
  if (envelope) lines.push("", envelope);
  return lines.join("\n");
}

/**
 * 失败回注摘要：成功与停机 / 取消中止一律不回注；其余按
 * 「运行器超时 → 最近一次工具错误 → 运行器错误 → 无结论」取第一条，脱敏清洗后截到 ≤500 字。
 * 超时排在工具错误之前：硬超时才是任务没跑完的真因（此前某次报错后调研还在继续，被硬超时掐断），与 sandbox / eh 口径一致。
 */
function failureSummaryOf(
  outcome: SubagentOutcome,
  tracker: ResearchTracker,
  messages: Readonly<Record<string, string>>,
): string | undefined {
  if (outcome.status === "ok") return undefined;
  if (outcome.status === "aborted" && outcome.error !== RUNNER_TIMEOUT) return undefined;
  const noOutput = messages["research_dispatch_no_output"] ?? "research_dispatch_no_output";
  const raw =
    (outcome.status === "aborted" ? (messages["research_dispatch_timeout"] ?? "research_dispatch_timeout") : undefined) ??
    tracker.lastError ??
    outcome.error ??
    noOutput;
  return cleanUpstreamText(raw, [], RESEARCH_SUBAGENT_FAILURE_MAX) || noOutput;
}

/** 跑一次调研：装配可见工具（按通道与热开关现探）→ runCleanSubagent → 失败改写为脱敏回注摘要。 */
export async function runResearchSubagent(input: ResearchSubagentInput): Promise<ResearchSubagentResult> {
  const visibleTools = input.visibleTools ?? researchToolNamesOf(probeResearchChannels(input.deps, input.conversationId));
  const { tools, tracker } = createResearchSubagentTools({
    deps: input.deps,
    specs: input.specs,
    conversationId: input.conversationId,
    chatKey: input.snapshot.chatKey,
    jobId: input.jobId,
    visibleTools,
    ...(input.kernelOptions ? { kernelOptions: input.kernelOptions } : {}),
    persona: input.snapshot.persona,
  });
  const chatKey = input.snapshot.chatKey;
  const scopeDir = chatSandboxDirOf(chatKey);
  const chatRoot = chatSandboxRoot(effectiveSandboxRoot(input.deps.sandboxRoot, input.deps.mediaRoot), chatKey);
  const outcome = await runCleanSubagent({
    agentName: RESEARCH_SUBAGENT_KIND,
    role: "research",
    systemPrompt: input.systemPrompt,
    tools,
    task: renderResearchTask({
      task: input.task,
      urls: input.urls,
      ...(input.contextEnvelope ? { contextEnvelope: input.contextEnvelope } : {}),
      ...(input.deps.prompts.messages ? { messages: input.deps.prompts.messages } : {}),
    }),
    candidates: input.candidates,
    models: input.models,
    ...(input.circuit ? { circuit: input.circuit } : {}),
    maxSteps: input.maxSteps ?? RESEARCH_SUBAGENT_MAX_STEPS,
    timeoutMs: input.timeoutMs ?? RESEARCH_SUBAGENT_TIMEOUT_MS,
    signal: input.signal,
    // 同会话持久沙盒零拷贝共享：五件套与 browser 抓包/截图共享当前会话沙盒根；结算前只读收集总结中引用的产物
    sandbox: {
      client: resolveSandboxClient(input.deps),
      ...(scopeDir ? { scopeDir } : {}),
      ...(chatRoot ? { chatSandboxRoot: chatRoot } : {}),
      collectArtifacts: true,
    },
  });
  const failure = failureSummaryOf(outcome, tracker, input.deps.prompts.messages);
  // 嵌套浏览器代理的用量并入本任务账本（按浏览器模型 provider/model 区分），随 settle 统一写进 var/usage/<day>/
  const usage = tracker.browserUsage.length > 0 ? [...outcome.usage, ...tracker.browserUsage] : outcome.usage;
  if (failure === undefined) return { outcome: usage === outcome.usage ? outcome : { ...outcome, usage }, tracker };
  return {
    outcome: { ...outcome, status: "failed", summary: failure, verifiedUrls: [], usage },
    tracker,
    failure,
  };
}
