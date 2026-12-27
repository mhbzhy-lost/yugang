import { renderPromptMessage, renderTemplate, requireMessage } from "../prompt/index.ts";
/**
 * 统一 Subagent 运行器（Spec §3.2）：进程内、无写库的多步工具循环，基于 `deps.models.streamSimple` 抽象。
 *
 * 两种模式：
 *  1. Clean（`runCleanSubagent`）：独立 system prompt + 内部工具表 + 用户任务；模型候选链经 `runWithModelFallback`
 *     与进程级共享 `modelCircuit` 熔断；每轮 LLM 用量逐条落 `usage`；工具显式返回的 `verifiedUrls` / `mediaPaths`
 *     去重聚合；最终文本经 `sanitizeSubagentSummary` 清洗（保留换行 + 脱敏 + 中和伪造宿主标签 + 不可信边界包裹）。
 *     超过 `maxSteps` 的工具轮不执行直接 `failed`；外部 abort / 超时一律 `aborted`。
 * 通用终结早退：任一工具返回 `{ stop: true }`（且非 isError）即视为已自行交付——先回填该条 toolResult 再截断
 * 同轮剩余调用，并以 `status: "ok"` 直接收口（`terminalSummary` 经清洗作 summary，缺省空串），不再发下一轮 LLM。
 * 每步模型流的首包时延经 `getStreamTiming` 落进 `usage[i].ttftMs`，`outcome.ttftMs` 取首个有效值。
 *  2. Context-Fork（`runForkSubagent`）：严格以 `[...snapshot.trimmedMessages, taskUserMessage]` 直传 `streamSimple`
 *     以完整复用主鱼上一轮请求的 Prompt Cache 前缀——**绝不**再传 `systemPrompt` / `tools`（`normalizeContext` 会
 *     重复插一条 `SystemMessage` 直接打穿前缀缓存），也绝不走兜底链（换模型即换前缀）。模型若调用主鱼工具
 *     （不在 `allowedTools` 白名单内，缺省空集），执行层绝不触达宿主，机械返回 `{ isError: true, text: "fork_tool_blocked" }`
 *     促使其直接输出结构化结果；`summary` 保留模型原始文本由调用方校验 / 解析。
 */
import type { AssistantMessage, Message, Tool, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { isSupportedProviderApi, type FallbackModelRole } from "../model/config.ts";
import {
  classifyFallbackError,
  runWithModelFallback,
  type FallbackErrorClassification,
  type FallbackModelRef,
  type ModelCircuitBreaker,
} from "../model/fallback.ts";
import { sanitizeExternalText, sanitizeSubagentSummary, sanitizeUrl } from "../external/sanitize.ts";
import { BIDI_RE, CONTROL_KEEP_NEWLINE_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import { getStreamTiming } from "../model/models.ts";
import { collectReferencedSandboxArtifacts, prepareBaseSandbox } from "./sandbox-base.ts";
import { stripImagesFromMessages } from "../round-image-strip.ts";
import type {
  CleanSubagentSandboxOptions,
  ForkContextSnapshot,
  SubagentModelRef,
  SubagentModels,
  SubagentOutcome,
  SubagentStatus,
  SubagentTool,
  SubagentToolContext,
  SubagentToolResult,
  SubagentUsageEntry,
} from "./types.ts";

const DEFAULT_CLEAN_MAX_STEPS = 8;
const DEFAULT_CLEAN_TIMEOUT_MS = 600_000;
const DEFAULT_FORK_MAX_TURNS = 4;
const DEFAULT_FORK_TIMEOUT_MS = 300_000;
/** 单条工具观测回给子代理模型的上限（码点），防止整页网页 / 目录列表撑爆上下文。 */
const MAX_TOOL_RESULT_CHARS = 16_000;
/** Fork 原始文本上限（码点），仅防内存失控，不做内容清洗。 */
const MAX_FORK_SUMMARY_CHARS = 64_000;
const ERROR_TEXT_MAX = 300;

export const FORK_TOOL_BLOCKED_TEXT = "fork_tool_blocked";

export type SubagentRunnerErrorKind = "model_missing" | "aborted" | "max_steps" | "max_turns" | "upstream_error";

export class SubagentRunnerError extends Error {
  readonly kind: SubagentRunnerErrorKind;
  constructor(kind: SubagentRunnerErrorKind, message: string) {
    super(message);
    this.name = kind === "aborted" ? "AbortError" : "SubagentRunnerError";
    this.kind = kind;
  }
}

export interface CleanSubagentOptions {
  /** 仅用于日志 / 熔断标签。 */
  readonly agentName: string;
  /** 熔断与兜底角色（决定 `runWithModelFallback` 的 label / role），缺省 `worker`。 */
  readonly role?: FallbackModelRole;
  readonly systemPrompt: string;
  readonly tools: readonly SubagentTool[];
  /**
   * 用户任务：字符串自动包成 `UserMessage`；也可直接传完整 `UserMessage`（含 `text` + `image` 多模态块，
   * 2026-12-21 群聊裁判视觉直读）。多模态任务只在候选链里识图模型（`input` 含 `image`）上原样透传，
   * 切到纯文本兜底候选时自动剥离历史里的 image block（见 `activeModelSupportsImage`）。
   */
  readonly task: string | UserMessage;
  /** 有序候选链（自身 → fallbacks → 下一跳 → main），已由 `resolveSubagentModelChain` 去重。 */
  readonly candidates: readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly maxTokens?: number;
  readonly extraSecrets?: readonly string[];
  /** 统一五件套沙盒基座（可选）：给了 `sandbox.client` 即自动挂载 read / write / edit / grep / bash 并在退出时销毁任务沙盒。 */
  readonly sandbox?: CleanSubagentSandboxOptions;
}

export interface ForkSubagentOptions {
  readonly models: SubagentModels;
  readonly snapshot: ForkContextSnapshot;
  /** Fork 轮尾部任务消息（字符串自动包成 `UserMessage`）。 */
  readonly task: string | UserMessage;
  /** 允许在 Fork 轮执行的内部工具白名单，缺省空集；其余一律 `fork_tool_blocked`。 */
  readonly allowedTools?: readonly SubagentTool[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** 允许的最大工具轮数（含被拦截的），超出即 `failed`，缺省 4。 */
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly extraSecrets?: readonly string[];
}

interface RunContext {
  readonly startedAt: number;
  readonly secrets: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 候选模型是否识图：`api` 必须是受支持的标准协议、`input` 是数组且含 `"image"`。
 * `input` 缺失 / 非数组 / 协议不受支持一律按纯文本处理（fail-closed：宁可剥图也不把 base64 图发给收不了的通道）。
 */
export function activeModelSupportsImage(model: unknown): boolean {
  return isRecord(model) && isSupportedProviderApi(model.api) && Array.isArray(model.input) && model.input.includes("image");
}

/**
 * 纯文本兜底剥图时的任务帧降级（裁判 `[本拍附图]` 协议，F-2534c14bb205）：缩略图 block 已被剥离，正文里宿主渲染的
 * `[图片#N inbound/…]`（可带 `·GIFKf` 后缀）必须回退为裸 `[图片 inbound/…]`（裁判按「不可见」处理、不脑补），尾部
 * `\n\n[本拍附图]\n…` 段整体剥除——否则纯文本候选会看到指向不存在缩略图的编号标签与段落头。非裁判任务帧不含这些形态，零影响。
 */
export function downgradeStrippedImageTags(text: string): string {
  // 纯文本降级只在切换候选模型时发生：按需读中心文案表（裁判段头 + 引用图占位模板）
  const section = requireMessage(undefined, "engage_attach_section");
  const plainImage = requireMessage(undefined, "quoted_image");
  const refGroup = plainImage.split("{{ref}}");
  const tailRe = new RegExp(`\\n\\n${escapeRe(section)}\\n[\\s\\S]*$`);
  const refPattern = refGroup.length === 2
    ? `${escapeRe(refGroup[0]!.trimEnd())}#\\d+ (inbound\\/[^\\s\\]]+?)(?:\\s*·GIF\\d+f)?${escapeRe(refGroup[1]!)}`
    : "(inbound\\/[^\\s\\]]+?)(?:\\s*·GIF\\d+f)?\\]";
  const tagRe = new RegExp(refPattern, "g");
  return text.replace(tailRe, "").replace(tagRe, (_whole, ref) => renderTemplate(plainImage, { ref }));
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return [...text].slice(0, maxChars).join("");
}

function safeErrorText(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeExternalText(redactSecrets(raw, secrets), { maxLen: ERROR_TEXT_MAX }) || "unknown error";
}

function pushUnique(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

function collectEvidence(result: SubagentToolResult, verifiedUrls: string[], mediaPaths: string[]): void {
  for (const raw of result.verifiedUrls ?? []) {
    const url = sanitizeUrl(raw);
    if (url) pushUnique(verifiedUrls, url);
  }
  for (const raw of result.mediaPaths ?? []) {
    if (typeof raw === "string" && raw.length > 0) pushUnique(mediaPaths, raw);
  }
}

function usageEntryOf(ref: SubagentModelRef, message: AssistantMessage): SubagentUsageEntry {
  const usage: Record<string, unknown> = isRecord(message.usage) ? message.usage : {};
  const num = (key: string): number => {
    const value = usage[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const ttftMs = getStreamTiming(message)?.ttftMs;
  return {
    provider: ref.provider,
    model: ref.modelId,
    input: num("input"),
    output: num("output"),
    cacheRead: num("cacheRead"),
    cacheWrite: num("cacheWrite"),
    ...(typeof ttftMs === "number" && Number.isFinite(ttftMs) ? { ttftMs } : {}),
  };
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function combineSignal(external: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function abortOutcomeKind(runSignal: AbortSignal, external: AbortSignal | undefined): "aborted" | "timeout" {
  if (external?.aborted) return "aborted";
  return runSignal.reason instanceof Error && runSignal.reason.name === "TimeoutError" ? "timeout" : "aborted";
}

function buildToolDeclarations(tools: readonly SubagentTool[]): Tool[] {
  return tools.map(({ name, description, parameters }) => ({ name, description, parameters }) as Tool);
}

function toolResultMessage(call: ToolCall, toolName: string, text: string, isError: boolean): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  } as ToolResultMessage;
}

function reasoningOf(level: ForkContextSnapshot["thinkingLevel"]): CleanSubagentOptions["reasoning"] {
  return level === "off" ? undefined : level;
}

async function executeTool(
  tool: SubagentTool,
  args: Record<string, unknown>,
  ctx: SubagentToolContext,
  secrets: readonly string[],
): Promise<SubagentToolResult> {
  try {
    const result = await tool.execute(args, ctx);
    return { ...result, text: truncateChars(typeof result.text === "string" ? result.text : "", MAX_TOOL_RESULT_CHARS) };
  } catch (err) {
    return { text: safeErrorText(err, secrets), isError: true };
  }
}

interface ToolTurnResult {
  /** 本轮实际执行的（白名单内）工具数。 */
  readonly executed: number;
  /** 有工具发出终结信号（`stop: true` 且非 isError）：同轮剩余调用已被截断。 */
  readonly stopped: boolean;
  readonly terminalSummary?: string;
}

/**
 * 执行一轮工具调用并回填 toolResult 消息。任一工具返回 `stop: true`（且非 isError）时，先完成证据收集并回填
 * 该条 toolResult，再立即截断同轮剩余 toolCall（不再执行），由调用方直接收口。
 */
async function runToolTurn(
  calls: readonly ToolCall[],
  toolTable: ReadonlyMap<string, SubagentTool>,
  messages: Message[],
  step: number,
  run: RunContext,
  signal: AbortSignal,
  verifiedUrls: string[],
  mediaPaths: string[],
  blockedText: string,
): Promise<ToolTurnResult> {
  let executed = 0;
  const ctx: SubagentToolContext = { signal, step };
  for (const call of calls) {
    const tool = toolTable.get(call.name);
    if (!tool) {
      messages.push(toolResultMessage(call, call.name, blockedText, true));
      continue;
    }
    if (call.argumentsError) {
      messages.push(toolResultMessage(call, call.name, `invalid_arguments: ${safeErrorText(call.argumentsError, run.secrets)}`, true));
      continue;
    }
    executed += 1;
    const result = await executeTool(tool, isRecord(call.arguments) ? call.arguments : {}, ctx, run.secrets);
    collectEvidence(result, verifiedUrls, mediaPaths);
    messages.push(toolResultMessage(call, call.name, result.text, result.isError === true));
    if (result.isError !== true && result.stop === true) {
      return { executed, stopped: true, ...(typeof result.terminalSummary === "string" ? { terminalSummary: result.terminalSummary } : {}) };
    }
  }
  return { executed, stopped: false };
}

function finish(
  status: SubagentStatus,
  summary: string,
  verifiedUrls: string[],
  mediaPaths: string[],
  usage: SubagentUsageEntry[],
  steps: number,
  run: RunContext,
  error?: string,
): SubagentOutcome {
  const ttftMs = usage.find((u) => u.ttftMs !== undefined)?.ttftMs;
  return {
    status,
    summary,
    verifiedUrls,
    mediaPaths,
    usage,
    ...(error !== undefined ? { error } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    steps,
    durationMs: Math.max(0, Date.now() - run.startedAt),
  };
}

/**
 * Clean 模式：独立 system prompt 的多步工具循环（不含沙盒基座接入，入口见 `runCleanSubagent`）。
 */
async function runCleanLoop(options: CleanSubagentOptions): Promise<SubagentOutcome> {
  const run: RunContext = { startedAt: Date.now(), secrets: options.extraSecrets ?? [] };
  const maxSteps = Math.max(1, options.maxSteps ?? DEFAULT_CLEAN_MAX_STEPS);
  const runSignal = combineSignal(options.signal, options.timeoutMs ?? DEFAULT_CLEAN_TIMEOUT_MS);
  const toolTable = new Map(options.tools.map((tool) => [tool.name, tool] as const));
  const verifiedUrls: string[] = [];
  const mediaPaths: string[] = [];
  const usage: SubagentUsageEntry[] = [];
  const taskUserMessage: UserMessage =
    typeof options.task === "string" ? { role: "user", content: options.task, timestamp: Date.now() } : options.task;
  const messages: Message[] = [taskUserMessage];
  const declarations = buildToolDeclarations(options.tools);
  const reasoning = options.reasoning ?? "low";
  let candidates = [...options.candidates];
  let steps = 0;
  const role = options.role ?? "worker";
  const classify = (err: unknown): FallbackErrorClassification =>
    err instanceof SubagentRunnerError && err.kind === "model_missing"
      ? { failover: true, tripWeight: "none", kind: "capability_mismatch" }
      : classifyFallbackError(err instanceof Error ? err.message : String(err), undefined, { aborted: runSignal.aborted });

  while (true) {
    if (runSignal.aborted) {
      return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
    }
    let message: AssistantMessage;
    try {
      const res = await runWithModelFallback<AssistantMessage, SubagentModelRef>(
        { role, candidates, circuit: options.circuit, signal: runSignal, label: options.agentName, classifyError: classify },
        async (ref) => {
          const activeModel = options.models.getModel(ref.provider, ref.modelId);
          if (!activeModel) {
            throw new SubagentRunnerError("model_missing", renderPromptMessage(undefined, "subagent_model_missing", { provider: ref.provider, model: ref.modelId }));
          }
          // 多模态能力按候选模型实时判定（2026-12-21 群聊裁判视觉直读）：识图候选原样透传含 image block 的历史；
          // 切到纯文本兜底候选（input 无 image / 省略 input / 协议不受支持）时整条历史（含 messages[0] 的任务帧）
          // 剥离 image block 只留 text，并把裁判任务帧里的 `[图片#N inbound/…]` / `[本拍附图]` 段降级回裸占位（否则纯文本候选
          // 会看到指向不存在缩略图的编号标签）。只剥发给本次 streamSimple 的视图，循环内 `messages` 原样保留（不改写历史）。
          const outboundMessages: Message[] = activeModelSupportsImage(activeModel)
            ? [...messages]
            : stripImagesFromMessages(messages, { replaceText: downgradeStrippedImageTags }).messages;
          const msg = await options.models
            .streamSimple(
              activeModel as never,
              { systemPrompt: options.systemPrompt, messages: outboundMessages, tools: declarations } as never,
              { signal: runSignal, reasoning, ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}) } as never,
            )
            .result();
          if (msg.stopReason === "error") {
            // pi-ai 的 .result() 在 SSE 超时 / 上游 429 / 5xx 时会以 stopReason="error" 正常 resolve；
            // 先记该次尝试的用量，再抛出让 runWithModelFallback 记熔断并切换后续兜底候选，而非误判为成功。
            usage.push(usageEntryOf(ref, msg));
            throw new SubagentRunnerError("upstream_error", msg.errorMessage ?? "upstream error");
          }
          return msg;
        },
      );
      message = res.value;
      // 兜底成功后粘住该候选，后续步骤不再回头试探已熔断的上游
      if (res.usedFallback) {
        const idx = candidates.findIndex((c) => c.provider === res.model.provider && c.modelId === res.model.modelId);
        if (idx >= 0) candidates = candidates.slice(idx);
      }
      usage.push(usageEntryOf(res.model, message));
    } catch (err) {
      if (runSignal.aborted) {
        return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
      }
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, safeErrorText(err, run.secrets));
    }

    if (message.stopReason === "aborted" || runSignal.aborted) {
      return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
    }
    if (message.stopReason === "error") {
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, safeErrorText(message.errorMessage ?? "upstream error", run.secrets));
    }

    const calls = toolCallsOf(message);
    if (calls.length === 0) {
      const summary = sanitizeSubagentSummary(textOf(message), { secrets: run.secrets });
      if (!summary) {
        return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, requireMessage(undefined, "subagent_empty_summary"));
      }
      return finish("ok", summary, verifiedUrls, mediaPaths, usage, steps, run);
    }

    if (steps >= maxSteps) {
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, renderPromptMessage(undefined, "subagent_max_steps", { maxSteps: String(maxSteps) }));
    }
    steps += 1;
    messages.push(message);
    const turn = await runToolTurn(calls, toolTable, messages, steps, run, runSignal, verifiedUrls, mediaPaths, requireMessage(undefined, "subagent_unknown_tool"));
    if (turn.stopped) {
      // 工具已自行交付：不再发总结轮 LLM；缺省 summary 为空串而非 empty_summary 失败
      return finish("ok", turn.terminalSummary ? sanitizeSubagentSummary(turn.terminalSummary, { secrets: run.secrets }) : "", verifiedUrls, mediaPaths, usage, steps, run);
    }
  }
}

/**
 * Clean 模式入口：独立 system prompt 的多步工具循环 + 统一五件套沙盒基座。
 *  - 有 `sandbox.client` 时自动追加 `read` / `write` / `edit` / `grep` / `bash`（Schema 与说明单一真源是 src/tools/ 下五个工具包；
 *    领域工具与之重名直接抛 `sandbox_base_tool_conflict`），没有则整体裁剪，离线降级与纯领域单测零破坏；
 *  - 无论 ok / failed / aborted / 抛错，退出时 finally 必 `destroySandboxScope` 回收任务沙盒（`destroyOnExit` 缺省 true）；
 *  - `sandbox.harvestArtifacts` 开启（仅 eh / research）且本次调用过 write / edit / bash 并成功收口时，销毁前自动把沙盒成品
 *    提取落盘 `<mediaRoot>/sandbox/` 并回填 `mediaPaths` / `filePaths`，总结里的裸沙盒路径同步替换为导出路径。
 */
export async function runCleanSubagent(options: CleanSubagentOptions): Promise<SubagentOutcome> {
  const base = prepareBaseSandbox(options);
  const outcome = await runCleanLoop(base ? { ...options, tools: [...options.tools, ...base.tools] } : options);
  const sandbox = options.sandbox;
  if (!sandbox || sandbox.collectArtifacts !== true || outcome.status !== "ok" || !sandbox.chatSandboxRoot) {
    return outcome;
  }
  const collected = collectReferencedSandboxArtifacts(sandbox.chatSandboxRoot, outcome.summary);
  const mediaPaths = [...outcome.mediaPaths];
  for (const p of collected.mediaPaths) if (!mediaPaths.includes(p)) mediaPaths.push(p);
  const filePaths = [...(outcome.filePaths ?? [])];
  for (const p of collected.filePaths) if (!filePaths.includes(p)) filePaths.push(p);
  return {
    ...outcome,
    mediaPaths,
    ...(filePaths.length > 0 ? { filePaths } : {}),
  };
}

/**
 * Context-Fork 模式：复用主鱼完整前缀（只读快照）的纯推理轮，输出由调用方校验。
 */
export async function runForkSubagent(options: ForkSubagentOptions): Promise<SubagentOutcome> {
  const run: RunContext = { startedAt: Date.now(), secrets: options.extraSecrets ?? [] };
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_FORK_MAX_TURNS);
  const runSignal = combineSignal(options.signal, options.timeoutMs ?? DEFAULT_FORK_TIMEOUT_MS);
  const allowed = new Map((options.allowedTools ?? []).map((tool) => [tool.name, tool] as const));
  const taskUserMessage: UserMessage =
    typeof options.task === "string" ? { role: "user", content: options.task, timestamp: Date.now() } : options.task;
  const messages: Message[] = [...options.snapshot.trimmedMessages, taskUserMessage];
  const verifiedUrls: string[] = [];
  const mediaPaths: string[] = [];
  const usage: SubagentUsageEntry[] = [];
  const ref = options.snapshot.activeModel;
  let steps = 0;

  const activeModel = options.models.getModel(ref.provider, ref.modelId);
  if (!activeModel) {
    return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, renderPromptMessage(undefined, "subagent_model_missing", { provider: ref.provider, model: ref.modelId }));
  }
  const reasoning = reasoningOf(options.snapshot.thinkingLevel);

  while (true) {
    if (runSignal.aborted) {
      return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
    }
    let message: AssistantMessage;
    try {
      // 严格只传 messages：前缀 = [...trimmedMessages, ...fork 内存历史]，绝不传 systemPrompt / tools，也不走兜底链。
      message = (await options.models
        .streamSimple(
          activeModel as never,
          { messages: [...messages] } as never,
          {
            signal: runSignal,
            ...(reasoning !== undefined ? { reasoning } : {}),
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
          } as never,
        )
        .result());
    } catch (err) {
      if (runSignal.aborted) {
        return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
      }
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, safeErrorText(err, run.secrets));
    }
    usage.push(usageEntryOf(ref, message));

    if (message.stopReason === "aborted" || runSignal.aborted) {
      return finish("aborted", "", verifiedUrls, mediaPaths, usage, steps, run, abortOutcomeKind(runSignal, options.signal));
    }
    if (message.stopReason === "error") {
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, safeErrorText(message.errorMessage ?? "upstream error", run.secrets));
    }

    const calls = toolCallsOf(message);
    if (calls.length === 0) {
      // 原始文本：只剔不可见字符与 \r，不包裹边界标签，由调用方按自身 Schema 解析 / 校验后再渲染。
      const raw = textOf(message).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").replace(CONTROL_KEEP_NEWLINE_RE, "");
      return finish("ok", truncateChars(raw, MAX_FORK_SUMMARY_CHARS), verifiedUrls, mediaPaths, usage, steps, run);
    }
    if (steps >= maxTurns) {
      return finish("failed", "", verifiedUrls, mediaPaths, usage, steps, run, renderPromptMessage(undefined, "subagent_max_turns", { maxTurns: String(maxTurns) }));
    }
    steps += 1;
    messages.push(message);
    // 白名单（allowed）外的调用在 runToolTurn 里找不到工具 → 机械返回 fork_tool_blocked（零宿主触达）；白名单内的照常执行并聚合证据。
    const turn = await runToolTurn(calls, allowed, messages, steps, run, runSignal, verifiedUrls, mediaPaths, FORK_TOOL_BLOCKED_TEXT);
    if (turn.stopped) {
      return finish("ok", turn.terminalSummary ? sanitizeSubagentSummary(turn.terminalSummary, { secrets: run.secrets }) : "", verifiedUrls, mediaPaths, usage, steps, run);
    }
  }
}
