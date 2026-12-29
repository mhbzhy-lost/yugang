/**
 * 隔离浏览器子代理执行循环（models.browser）：
 *
 * 1. 基于 `pi-ai` `streamSimple` + `agents/browser/{system.md,tools.json}` 驱动多步浏览器操作；
 * 2. 每步将全量保留换行的单轨抓包（`content` + `contentKind`：snapshot / markdown）写入 `BrowserSandboxSink`，同时把喂给子代理模型的当步观测截断在 ≤ 24KB；
 *    送模前对历史 toolResult 做非破坏性滑动窗口投影：仅最近 2 条保留原图、最近 3 条保留完整正文，更早的折叠为元信息头；
 * 3. 每步生成脱敏的 `BrowserAuditStep`（截断 params、脱敏 URL、≤ 2KB observationExcerpt）并触发 `onStep` 供渐进持久化；
 * 4. 仅收集经 `validateBrowserUrl` 守卫核验通过且不含敏感凭据的原始 `verifiedFinalUrls`；
 * 5. 遇 abort / 超时 / 异常时清理调用 `client.abort(runId)`、保留已完成步骤并写入 `index.json`；轮末 `client.close(runId)` 由 `createBrowserTool` 的 finally 负责。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ImageContent, Models, TextContent, Tool, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { shrinkForModelAsync } from "../media/shrink-image.ts";
import { buildCandidateChain, modelKey, runWithModelFallback, type ModelCircuitBreaker } from "../model/fallback.ts";
import { requireMessage, renderPromptMessage, type PromptSet } from "../prompt/index.ts";
import { awaitEventStreamResult } from "../subagents/liveness.ts";

/** 无 messages 注入：任务帧 / 观测提示 / 保底摘要统一读 prompt/messages/subagents.jsonc（t 为 renderPromptMessage 别名）。 */
const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(undefined, key, vars);
import type { BrowserActionResult, BrowserClient, BrowserContentKind } from "./client.ts";
import {
  hasSensitiveUrlCredentials,
  redactAuditUrl,
  sanitizeBrowserCaptureText,
  type BrowserSandboxSink,
  type BrowserStepCaptureMeta,
} from "./sandbox-sink.ts";
import { validateBrowserUrl, validateRunId } from "./ssrf.ts";

const DEFAULT_MAX_STEPS = 12;
/** 当步观测送模上限（UTF-8 字节）；完整内容始终直落沙盒。 */
const MAX_LLM_OBSERVATION_BYTES = 24_576;
/** 历史工具结果里仍保留原图（ImageContent）的最近条数。 */
export const RECENT_SCREENSHOT_RESULTS = 2;
/** 历史工具结果里仍保留完整正文的最近条数。 */
export const RECENT_FULL_OBSERVATIONS = 3;
const MAX_AUDIT_EXCERPT_BYTES = 2048;
const MAX_AUDIT_PARAM_JSON_BYTES = 1024;
const CLEANUP_TIMEOUT_MS = 5_000;
/** 域名围栏命中时的机械错误文案（工具观测 / 审计步骤 / 终止原因共用）。 */
const URL_BLOCKED_ERROR = requireMessage(undefined, "browser_url_blocked");

export type BrowserSubagentErrorCode = "model_missing" | "invalid_schema";

export class BrowserSubagentError extends Error {
  readonly code: BrowserSubagentErrorCode;
  constructor(code: BrowserSubagentErrorCode, message: string) {
    super(message);
    this.name = "BrowserSubagentError";
    this.code = code;
  }
}

export interface BrowserAuditStep {
  readonly step: number;
  readonly action: string;
  readonly params?: Record<string, unknown>;
  readonly requestUrl?: string;
  readonly finalUrl?: string;
  readonly title?: string;
  readonly status?: number;
  readonly observationExcerpt?: string;
  readonly sandboxFiles?: string[];
  /** 本步抓包类型（与 `sandboxFiles` 扩展名对应：snapshot → .txt，markdown → .md）。 */
  readonly contentKind?: BrowserContentKind;
  readonly durationMs: number;
  readonly error?: string;
}

export interface BrowserSubagentOptions {
  readonly runId: string;
  readonly persona: string;
  readonly task: string;
  readonly startUrl?: string;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly models: Models;
  readonly modelRef: { readonly provider: string; readonly modelId: string };
  readonly fallbackModelRefs?: readonly { readonly provider: string; readonly modelId: string }[];
  readonly circuit?: ModelCircuitBreaker;
  readonly prompts: Pick<PromptSet, "browserAgent" | "browserToolsSchema">;
  readonly client: BrowserClient;
  readonly sandboxSink: BrowserSandboxSink;
  readonly extraSecrets?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onActivity?: () => void;
  readonly onStep?: (step: BrowserAuditStep, allSteps: readonly BrowserAuditStep[]) => Promise<void> | void;
  /**
   * 额外域名围栏（调用方按场景传入，如调研子代理传 isEhDomainUrl）：带 url 的动作（navigate）执行前与任意动作完成后的
   * finalUrl 命中即阻断——目标网址不发给侧车；已落进围栏域名的页面不进沙盒、不进核验清单，嵌套代理记一步错误后就地收口。
   */
  readonly blockedUrl?: (url: string) => boolean;
}

export interface BrowserSubagentResult {
  readonly runId: string;
  readonly persona: string;
  readonly summary: string;
  readonly steps: readonly BrowserAuditStep[];
  readonly verifiedFinalUrls: readonly string[];
  readonly sandboxFiles: readonly string[];
  readonly indexFile?: string;
  readonly warnings: readonly string[];
  readonly aborted: boolean;
  readonly error?: string;
  readonly usage?: Usage;
  /** 实际出结论的模型（含兜底链接管后）：主模型报错切到兜底时这里是兜底，供调用方按真实命中模型记账。 */
  readonly model?: { readonly provider: string; readonly modelId: string };
}

type AgentMessage = AssistantMessage | ToolResultMessage | { role: "user"; content: string; timestamp: number };

function finiteNum(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

function accumulateUsage(acc: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!next || typeof next !== "object") return acc;
  const cost = (next as { cost?: Record<string, unknown> }).cost;
  const total: Usage = acc ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  total.input += finiteNum(next.input);
  total.output += finiteNum(next.output);
  total.cacheRead += finiteNum(next.cacheRead);
  total.cacheWrite += finiteNum(next.cacheWrite);
  total.totalTokens += finiteNum(next.totalTokens);
  if (typeof next.cacheWrite1h === "number" && Number.isFinite(next.cacheWrite1h)) {
    total.cacheWrite1h = (total.cacheWrite1h ?? 0) + next.cacheWrite1h;
  }
  if (typeof next.reasoning === "number" && Number.isFinite(next.reasoning)) {
    total.reasoning = (total.reasoning ?? 0) + next.reasoning;
  }
  if (typeof next.imageOutput === "number" && Number.isFinite(next.imageOutput)) {
    total.imageOutput = (total.imageOutput ?? 0) + next.imageOutput;
  }
  if (cost && typeof cost === "object") {
    total.cost.input += finiteNum(cost["input"]);
    total.cost.output += finiteNum(cost["output"]);
    total.cost.cacheRead += finiteNum(cost["cacheRead"]);
    total.cost.cacheWrite += finiteNum(cost["cacheWrite"]);
    total.cost.total += finiteNum(cost["total"]);
  }
  return total;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按 UTF-8 字节上限安全截断（不劈开多字节字符或代理对）。 */
function truncateUtf8(text: string, maxBytes: number, suffix = ""): string {
  if (!text || maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  const suffixBytes = suffix ? Buffer.byteLength(suffix, "utf8") : 0;
  const budget = suffixBytes < maxBytes ? maxBytes - suffixBytes : maxBytes;
  const usedSuffix = suffixBytes < maxBytes ? suffix : "";

  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  return out + usedSuffix;
}

function loadBrowserTools(schema: Record<string, unknown>): Tool[] {
  const rawTools = schema["tools"];
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    throw new BrowserSubagentError("invalid_schema", "agents/browser/tools.json 缺少有效的 tools 数组");
  }
  const tools: Tool[] = [];
  for (const item of rawTools) {
    if (
      !isPlainRecord(item) ||
      typeof item["name"] !== "string" ||
      typeof item["description"] !== "string" ||
      !isPlainRecord(item["parameters"])
    ) {
      throw new BrowserSubagentError("invalid_schema", "agents/browser/tools.json 包含非法工具定义");
    }
    tools.push({
      name: item["name"],
      description: item["description"],
      parameters: item["parameters"] as Tool["parameters"],
    });
  }
  return tools;
}

function sanitizeAuditParams(
  params: Record<string, unknown>,
  extraSecrets: readonly string[],
): Record<string, unknown> | undefined {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return undefined;

  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (typeof v === "string") {
      if (k === "url" || k === "requestUrl" || k === "finalUrl") {
        out[k] = truncateUtf8(redactAuditUrl(v, extraSecrets), 512);
      } else {
        out[k] = truncateUtf8(sanitizeBrowserCaptureText(v, 300, extraSecrets), 512);
      }
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else {
      const serialized = JSON.stringify(v) ?? "";
      out[k] = truncateUtf8(sanitizeBrowserCaptureText(serialized, 300, extraSecrets), 512);
    }
  }

  const serialized = JSON.stringify(out);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_AUDIT_PARAM_JSON_BYTES) {
    return out;
  }
  return { truncated: true, preview: truncateUtf8(serialized, MAX_AUDIT_PARAM_JSON_BYTES - 64) };
}

function modelSupportsImage(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  const input = (model as { input?: unknown }).input;
  return Array.isArray(input) && input.includes("image");
}

const TEXT_MODEL_SCREENSHOT_HINT = requireMessage(undefined, "browser_text_model_screenshot_hint");

function stripImagesForTextModel(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return msg;
    if (!msg.content.some((b) => b.type === "image")) return msg;
    const kept = msg.content.filter((b) => b.type !== "image");
    return {
      ...msg,
      content: [...kept, { type: "text", text: TEXT_MODEL_SCREENSHOT_HINT }],
    };
  });
}

const FOLDED_SCREENSHOT_HINT = requireMessage(undefined, "browser_folded_screenshot_hint");
const FOLDED_OBSERVATION_MARK = requireMessage(undefined, "browser_folded_observation_mark");
/** 观测正文节名：出现即视为元信息头结束，之后的行都是可折叠正文。 */
const OBSERVATION_SECTION_RE = /^\[(Page Markdown|ARIA Snapshot|Tabs)\]$/;

/** 把单块观测文本折叠为「元信息头 + 节名 + 折叠标记」；没有正文节时原样返回。 */
function foldObservationText(text: string): string {
  const idx = text.split("\n").findIndex((line) => OBSERVATION_SECTION_RE.test(line));
  if (idx === -1) return text;
  const head = text.split("\n").slice(0, idx);
  while (head.length > 0 && head[head.length - 1] === "") head.pop();
  const section = text.split("\n")[idx]!;
  return [...head, section, FOLDED_OBSERVATION_MARK].join("\n");
}

/**
 * 送模前的滑动窗口投影（不改写原 `messages`）：
 *  - 含 ImageContent 的 toolResult 只保留最近 `RECENT_SCREENSHOT_RESULTS` 条的原图，更早的图块替换为文本占位；
 *  - toolResult 只保留最近 `RECENT_FULL_OBSERVATIONS` 条的完整正文，更早的正文折叠为元信息头。
 * 无需折叠的消息对象原样复用（零拷贝）。
 */
export function projectHistoryForModel(messages: readonly AgentMessage[]): AgentMessage[] {
  const toolMsgIdx: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === "toolResult") toolMsgIdx.push(i);
  }
  const withImages = toolMsgIdx.filter((i) => {
    const content = (messages[i] as ToolResultMessage).content;
    return Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "image");
  });
  const keepImageFrom = withImages.length - RECENT_SCREENSHOT_RESULTS;
  const keepTextFrom = toolMsgIdx.length - RECENT_FULL_OBSERVATIONS;

  return messages.map((msg, i) => {
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((b) => {
      const block = b as TextContent | ImageContent;
      if (block.type === "image") {
        if (withImages.indexOf(i) < keepImageFrom) {
          changed = true;
          return { type: "text", text: FOLDED_SCREENSHOT_HINT } as TextContent;
        }
        return block;
      }
      if (block.type === "text" && toolMsgIdx.indexOf(i) < keepTextFrom) {
        const folded = foldObservationText(block.text);
        if (folded !== block.text) {
          changed = true;
          return { ...block, text: folded } as TextContent;
        }
      }
      return block;
    });
    return changed ? ({ ...msg, content } as ToolResultMessage) : msg;
  });
}

async function compressScreenshotForModel(pngBytes: Buffer, signal?: AbortSignal): Promise<ImageContent | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "yg-bs-img-"));
  const file = join(dir, "shot.png");
  try {
    writeFileSync(file, pngBytes);
    const shrunk = await shrinkForModelAsync({ file, signal });
    if (!shrunk.ok) return undefined;
    return {
      type: "image",
      data: shrunk.buffer.toString("base64"),
      mimeType: shrunk.mimeType,
    };
  } catch {
    return undefined;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

function buildObservationExcerpt(res: BrowserActionResult, extraSecrets: readonly string[]): string | undefined {
  const parts: string[] = [];
  if (!res.ok) {
    const errText = sanitizeBrowserCaptureText(res.error, 500, extraSecrets);
    if (errText) parts.push(`error: ${errText}`);
  } else if (res.contentKind === "screenshot") {
    parts.push(`[Screenshot] ${res.imageBytes ?? 0} bytes (${res.mimeType ?? "image/png"})`);
  } else if (res.content) {
    const body = sanitizeBrowserCaptureText(res.content, 2500, extraSecrets);
    if (body) parts.push(`${res.contentKind === "markdown" ? "[Markdown]" : "[ARIA]"}\n${body}`);
  }
  if (parts.length === 0) return undefined;
  return truncateUtf8(parts.join("\n"), MAX_AUDIT_EXCERPT_BYTES, "\n...(truncated)");
}

function formatLlmObservation(
  res: BrowserActionResult,
  sandboxFiles: readonly string[],
  extraSecrets: readonly string[],
  atMaxSteps: boolean,
): string {
  const lines: string[] = [`action: ${sanitizeBrowserCaptureText(res.action, 64, extraSecrets)} (${res.ok ? "ok" : "error"})`];
  if (res.status !== undefined) lines.push(`status: ${res.status}`);
  if (res.finalUrl) lines.push(`finalUrl: ${redactAuditUrl(res.finalUrl, extraSecrets)}`);
  if (res.title) lines.push(`title: ${sanitizeBrowserCaptureText(res.title, 200, extraSecrets)}`);
  if (!res.ok) lines.push(`error: ${sanitizeBrowserCaptureText(res.error, 300, extraSecrets)}`);
  if (sandboxFiles.length > 0) lines.push(`sandboxFiles: ${sandboxFiles.join(", ")}`);
  if (atMaxSteps) lines.push(t("browser_max_steps_note"));

  if (res.ok && res.tabs && res.tabs.length > 0) {
    lines.push("", "[Tabs]");
    for (const tab of res.tabs.slice(0, 20)) {
      const marker = tab.active ? "*" : " ";
      const tabUrl = redactAuditUrl(tab.url, extraSecrets);
      const tabTitle = sanitizeBrowserCaptureText(tab.title, 120, extraSecrets);
      lines.push(`${marker}[${tab.index}] ${tabTitle} (${tabUrl})`);
    }
  }

  // 单轨：一份 content，按 contentKind 标注节名
  if (res.ok && res.content) {
    const body = sanitizeBrowserCaptureText(res.content, 24_000, extraSecrets);
    if (body) {
      lines.push("", res.contentKind === "markdown" ? "[Page Markdown]" : "[ARIA Snapshot]", body);
    }
  }

  return truncateUtf8(lines.join("\n"), MAX_LLM_OBSERVATION_BYTES, `\n${t("browser_obs_truncated")}`);
}

function buildInitialUserMessage(
  task: string,
  startUrl: string | undefined,
  maxSteps: number,
  extraSecrets: readonly string[],
): string {
  const safeTask = sanitizeBrowserCaptureText(task, 4000, extraSecrets);
  const parts = [t("browser_task", { task: safeTask })];
  const safeUrl = startUrl?.trim() ? sanitizeBrowserCaptureText(startUrl.trim(), 2000, extraSecrets) : "";
  if (startUrl?.trim()) parts.push(t("browser_start_url", { url: safeUrl }));
  parts.push(t("browser_max_steps", { max: String(maxSteps) }));
  return parts.join("\n");
}

/** 最终汇总被截断（stopReason=length 且无文本）时的保底摘要：说明已完成步数并列出沙盒文件，供上层直接 read / grep。 */
function buildTruncatedSummary(steps: readonly BrowserAuditStep[], sandboxFiles: readonly string[]): string {
  const lines = [t("browser_truncated_summary", { steps: String(steps.length) })];
  if (sandboxFiles.length > 0) lines.push(t("browser_sandbox_files_header"), ...sandboxFiles.map((f) => `- ${f}`));
  else lines.push(t("browser_no_sandbox_files"));
  return lines.join("\n");
}

/** 运行隔离浏览器子代理多步循环，逐步同步沙盒抓包与审计信息。 */
export async function runBrowserSubagent(opts: BrowserSubagentOptions): Promise<BrowserSubagentResult> {
  const safeRunId = validateRunId(opts.runId);
  const tools = loadBrowserTools(opts.prompts.browserToolsSchema);
  const allCandidates = buildCandidateChain(opts.modelRef, opts.fallbackModelRefs ?? []);
  let activeCandidates = allCandidates.filter((c) => Boolean(opts.models.getModel(c.provider, c.modelId)));
  if (activeCandidates.length === 0) {
    throw new BrowserSubagentError(
      "model_missing",
      `browser 模型未挂载：${opts.modelRef.provider}/${opts.modelRef.modelId}`,
    );
  }
  const allowedTools = new Set(tools.map((t) => t.name));
  const extraSecrets = opts.extraSecrets ?? [];
  const maxSteps = Math.max(1, Math.min(30, Math.floor(opts.maxSteps ?? DEFAULT_MAX_STEPS)));
  const timeoutSignal = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? AbortSignal.timeout(Math.max(1_000, Math.floor(opts.timeoutMs))) : undefined;
  const runSignal = timeoutSignal ? (opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal) : (opts.signal ?? new AbortController().signal);

  const messages: AgentMessage[] = [
    {
      role: "user",
      content: buildInitialUserMessage(opts.task, opts.startUrl, maxSteps, extraSecrets),
      timestamp: Date.now(),
    },
  ];

  const steps: BrowserAuditStep[] = [];
  const verifiedFinalUrls: string[] = [];
  const sandboxFiles: string[] = [];
  const warnings: string[] = [];

  let summary = "";
  let aborted = false;
  let needRemoteAbort = false;
  let finalError: string | undefined;
  let totalUsage: Usage | undefined;
  let usedModel: { provider: string; modelId: string } | undefined;

  const maxLlmTurns = maxSteps + 4;
  let llmTurns = 0;

  while (llmTurns < maxLlmTurns) {
    if (runSignal.aborted) {
      aborted = true;
      needRemoteAbort = true;
      finalError = requireMessage(undefined, "browser_aborted");
      break;
    }

    llmTurns += 1;
    let message: AssistantMessage;
    try {
      const res = await runWithModelFallback(
        {
          role: "browser",
          candidates: activeCandidates,
          circuit: opts.circuit,
          signal: runSignal,
          label: "browser",
        },
        async (ref) => {
          const activeModel = opts.models.getModel(ref.provider, ref.modelId);
          if (!activeModel) {
            throw new BrowserSubagentError("model_missing", `browser 模型未挂载：${ref.provider}/${ref.modelId}`);
          }
          const projected = projectHistoryForModel(messages);
          const outboundMessages = modelSupportsImage(activeModel) ? projected : stripImagesForTextModel(projected);
          const msg = await awaitEventStreamResult(
            (stepSignal) => opts.models.streamSimple(activeModel, { systemPrompt: opts.prompts.browserAgent, messages: outboundMessages as never, tools }, { signal: stepSignal }),
            { outerSignal: runSignal, onActivity: opts.onActivity },
          );
          if (runSignal.aborted || msg.stopReason === "aborted") {
            // 中止 / 超时前先把这次已消耗的用量记上：调用方在 abort 分支也要归集，不能因取消漏账
            totalUsage = accumulateUsage(totalUsage, msg.usage);
            const abortErr = new Error("浏览器子代理执行已中止或超时");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          if (msg.stopReason === "error") {
            const rawErr = msg.errorMessage ?? "browser subagent upstream error";
            const safeErr = sanitizeBrowserCaptureText(rawErr, 300, extraSecrets) || "browser subagent upstream error";
            console.error(`[fish] browser subagent stopReason=error ${safeErr}`);
            const err = new Error(rawErr);
            (err as { safeMessage?: string }).safeMessage = safeErr;
            throw err;
          }
          return msg;
        },
      );
      message = res.value;
      opts.onActivity?.();
      totalUsage = accumulateUsage(totalUsage, message.usage);
      usedModel = { provider: res.model.provider, modelId: res.model.modelId };
      if (res.usedFallback) {
        const idx = activeCandidates.findIndex((c) => modelKey(c) === modelKey(res.model));
        if (idx > 0) activeCandidates = activeCandidates.slice(idx);
      }
    } catch (err) {
      aborted = true;
      needRemoteAbort = true;
      const safe = (err as { safeMessage?: string } | null)?.safeMessage;
      const rawMsg = safe ?? (err instanceof Error ? err.message : String(err));
      finalError = runSignal.aborted
        ? requireMessage(undefined, "browser_aborted")
        : sanitizeBrowserCaptureText(rawMsg, 300, extraSecrets) || "browser subagent request failed";
      break;
    }

    const toolCalls = message.content.filter(
      (b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall",
    );

    if (toolCalls.length === 0) {
      const rawText = message.content
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      summary = sanitizeBrowserCaptureText(rawText, 16_000, extraSecrets);
      if (message.stopReason === "length" && !summary) {
        if (steps.length === 0) {
          aborted = true;
          finalError = "browser subagent response truncated";
        } else {
          // 已有成果：不因最终汇总被截断而整轮作废，给上层一份可直接翻沙盒的保底摘要
          warnings.push("browser_summary_truncated");
          summary = buildTruncatedSummary(steps, sandboxFiles);
        }
      }
      break;
    }

    messages.push(message);
    let stopLoop = false;

    for (const call of toolCalls) {
      if (runSignal.aborted) {
        aborted = true;
        needRemoteAbort = true;
        finalError = requireMessage(undefined, "browser_aborted");
        stopLoop = true;
        break;
      }

      if (call.argumentsError || !allowedTools.has(call.name)) {
        const errDetail = call.argumentsError
          ? renderPromptMessage(undefined, "browser_bad_tool_args", { detail: sanitizeBrowserCaptureText(call.argumentsError, 200, extraSecrets) })
          : renderPromptMessage(undefined, "browser_unknown_tool", { name: sanitizeBrowserCaptureText(call.name, 64, extraSecrets) });
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: errDetail }],
          isError: true,
          timestamp: Date.now(),
        } as ToolResultMessage);
        continue;
      }

      const params = isPlainRecord(call.arguments) ? call.arguments : {};
      // 域名围栏（执行前）：带 url 的动作（navigate）目标命中即机械拒绝——不发给侧车、不计步，回 isError 观测让模型换站点
      if (typeof params["url"] === "string" && opts.blockedUrl?.(params["url"]) === true) {
        warnings.push(`${URL_BLOCKED_ERROR}（${call.name}）`);
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: URL_BLOCKED_ERROR }],
          isError: true,
          timestamp: Date.now(),
        } as ToolResultMessage);
        continue;
      }

      if (steps.length >= maxSteps) {
        aborted = true;
        finalError = renderPromptMessage(undefined, "browser_agent_max_steps", { maxSteps: String(maxSteps) });
        stopLoop = true;
        break;
      }

      const stepNo = steps.length + 1;
      const startedAt = Date.now();

      let actionRes: BrowserActionResult;
      try {
        actionRes = await opts.client.action(
          {
            runId: safeRunId,
            step: stepNo,
            action: call.name,
            params,
          },
          runSignal,
        );
      } catch (err) {
        aborted = true;
        needRemoteAbort = true;
        const rawMsg = err instanceof Error ? err.message : String(err);
        finalError = runSignal.aborted
          ? requireMessage(undefined, "browser_aborted")
          : sanitizeBrowserCaptureText(rawMsg, 300, extraSecrets) || "browser action failed";
        stopLoop = true;
        break;
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      // 域名围栏（执行后）：任意动作（navigate / click / 重定向）落进被禁域名 → 页面不进沙盒、不进核验清单，记一步错误后就地收口
      const blockedFinal = actionRes.finalUrl !== "about:blank" && opts.blockedUrl?.(actionRes.finalUrl) === true;
      const captureMeta: BrowserStepCaptureMeta = {
        action: call.name,
        ...(actionRes.requestUrl ? { requestUrl: actionRes.requestUrl } : {}),
        ...(actionRes.finalUrl ? { finalUrl: actionRes.finalUrl } : {}),
        ...(actionRes.title ? { title: actionRes.title } : {}),
        ...(actionRes.status !== undefined ? { status: actionRes.status } : {}),
      };

      const isScreenshot = actionRes.ok && actionRes.contentKind === "screenshot" && typeof actionRes.imageBase64 === "string" && actionRes.imageBase64.length > 0;
      const pngBytes = isScreenshot && !blockedFinal ? Buffer.from(actionRes.imageBase64!, "base64") : undefined;

      const sinkRes = blockedFinal
        ? { files: [] as string[], warning: undefined }
        : pngBytes
          ? await opts.sandboxSink.saveScreenshot(
              stepNo,
              captureMeta,
              pngBytes,
              AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
            )
          : await opts.sandboxSink.saveStepCapture(
              stepNo,
              captureMeta,
              actionRes.ok ? actionRes.content : undefined,
              actionRes.ok ? actionRes.contentKind : undefined,
              AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
            );
      if (sinkRes.warning) warnings.push(sinkRes.warning);
      if (sinkRes.files.length > 0) sandboxFiles.push(...sinkRes.files);

      if (actionRes.ok && actionRes.finalUrl && actionRes.finalUrl !== "about:blank") {
        if (blockedFinal) {
          warnings.push(URL_BLOCKED_ERROR);
        } else {
          const urlCheck = validateBrowserUrl(actionRes.finalUrl);
          if (
            urlCheck.ok &&
            !hasSensitiveUrlCredentials(urlCheck.url, extraSecrets) &&
            !verifiedFinalUrls.includes(urlCheck.url)
          ) {
            verifiedFinalUrls.push(urlCheck.url);
          }
        }
      }

      const sanitizedParams = sanitizeAuditParams(params, extraSecrets);
      const safeRequestUrl = actionRes.requestUrl ? redactAuditUrl(actionRes.requestUrl, extraSecrets) : undefined;
      const safeFinalUrl = actionRes.finalUrl ? redactAuditUrl(actionRes.finalUrl, extraSecrets) : undefined;
      const safeTitle = actionRes.title ? sanitizeBrowserCaptureText(actionRes.title, 300, extraSecrets) : undefined;
      // 落进围栏的页面：审计摘录与模型观测都只有机械错误，不带任何页面内容
      const observationExcerpt = blockedFinal ? undefined : buildObservationExcerpt(actionRes, extraSecrets);
      const safeStepError = !actionRes.ok ? sanitizeBrowserCaptureText(actionRes.error, 300, extraSecrets) : undefined;

      const auditStep: BrowserAuditStep = {
        step: stepNo,
        action: call.name,
        ...(sanitizedParams !== undefined ? { params: sanitizedParams } : {}),
        ...(safeRequestUrl ? { requestUrl: safeRequestUrl } : {}),
        ...(safeFinalUrl ? { finalUrl: safeFinalUrl } : {}),
        ...(safeTitle ? { title: safeTitle } : {}),
        ...(actionRes.status !== undefined ? { status: actionRes.status } : {}),
        ...(observationExcerpt ? { observationExcerpt } : {}),
        ...(sinkRes.files.length > 0 ? { sandboxFiles: sinkRes.files } : {}),
        ...(actionRes.ok && actionRes.contentKind ? { contentKind: actionRes.contentKind } : {}),
        durationMs,
        ...(safeStepError ? { error: safeStepError } : {}),
        ...(blockedFinal ? { error: URL_BLOCKED_ERROR } : {}),
      };

      steps.push(auditStep);
      opts.onActivity?.();
      if (opts.onStep) {
        try {
          await opts.onStep(auditStep, [...steps]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`onStep_failed: ${sanitizeBrowserCaptureText(msg, 200, extraSecrets)}`);
        }
      }

      const llmObs = blockedFinal ? URL_BLOCKED_ERROR : formatLlmObservation(actionRes, sinkRes.files, extraSecrets, steps.length >= maxSteps);
      const toolContent: Array<TextContent | ImageContent> = [{ type: "text", text: llmObs }];
      if (pngBytes && sinkRes.files.length > 0 && !blockedFinal) {
        const supportsVision = activeCandidates.some((c) => modelSupportsImage(opts.models.getModel(c.provider, c.modelId)));
        if (supportsVision) {
          const imgBlock = await compressScreenshotForModel(pngBytes, runSignal);
          if (imgBlock) toolContent.push(imgBlock);
        } else {
          toolContent.push({ type: "text", text: TEXT_MODEL_SCREENSHOT_HINT });
        }
      }
      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: toolContent,
        isError: blockedFinal || !actionRes.ok,
        timestamp: Date.now(),
      } as ToolResultMessage);
      if (blockedFinal) {
        aborted = true;
        finalError = URL_BLOCKED_ERROR;
        stopLoop = true;
        break;
      }
    }

    if (stopLoop) break;
  }

  if (!aborted && !summary && llmTurns >= maxLlmTurns) {
    aborted = true;
    finalError = renderPromptMessage(undefined, "browser_max_turns", { maxLlmTurns: String(maxLlmTurns) });
  }

  if (needRemoteAbort) {
    try {
      await opts.client.abort(safeRunId, AbortSignal.timeout(CLEANUP_TIMEOUT_MS));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`client_abort_failed: ${sanitizeBrowserCaptureText(msg, 200, extraSecrets)}`);
    }
  }

  if (!summary) {
    if (aborted) {
      summary = finalError ? t("browser_summary_incomplete", { error: finalError }) : t("browser_summary_aborted");
    } else if (steps.length > 0) {
      summary = t("browser_summary_done");
    }
  }

  const indexRes = await opts.sandboxSink.saveIndex(
    {
      runId: safeRunId,
      task: sanitizeBrowserCaptureText(opts.task, 2000, extraSecrets),
      persona: sanitizeBrowserCaptureText(opts.persona, 200, extraSecrets),
      steps,
      summary,
      aborted,
    },
    AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
  );
  if (indexRes.warning) warnings.push(indexRes.warning);

  return {
    runId: safeRunId,
    persona: opts.persona,
    summary,
    steps,
    verifiedFinalUrls,
    sandboxFiles,
    ...(indexRes.indexFile ? { indexFile: indexRes.indexFile } : {}),
    warnings,
    aborted,
    ...(finalError ? { error: finalError } : {}),
    ...(totalUsage ? { usage: totalUsage } : {}),
    ...(usedModel ? { model: usedModel } : {}),
  };
}
