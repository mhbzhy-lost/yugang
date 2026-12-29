/**
 * 全一次性（One-Shot）缓存稳定 Worker 运行器：
 * - 无 history、无 epoch，每回合空白启动；
 * - 入口冻结 currentDate 与 tools JSON，跨步字节级一致以最大化前缀缓存命中；
 * - 100% 兼容真实 `@earendil-works/pi-ai` `streamSimple` 协议（`text_delta.delta`、`toolcall_end.toolCall`、
 *   `done.message`、`error.error`、`AssistantMessage`、`ToolResultMessage(role: "toolResult")`），
 *   同时兼容单测注入的轻量 `streamFn` 事件；
 * - 候选链按调用方传入顺序（coding → research → worker → main）降级，一旦执行过任意工具即严禁 failover；
 * - 跑满 `maxSteps` 未结束时严格返回 `status: "failed", error: "max_steps"`；
 * - 全部输出与错误经 sanitizeSubagentSummary + redactSecrets(extraSecrets) 脱敏。
 */
import type { AssistantMessage, Message, ModelThinkingLevel, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { isEhDomainUrl } from "../subagents/eh/url.ts";
import { sanitizeSubagentSummary } from "../external/sanitize.ts";
import { redactSecrets } from "../lib/redact.ts";
import { renderPromptMessage, loadPromptText, renderTemplate } from "../prompt/index.ts";
import {
  DEFAULT_TOOL_STALL_IDLE_MS,
  StreamIdleError,
  ToolStallError,
  isSseIdleTimeoutMessage,
  runWithActivityWatchdog,
  withStreamIdleWatchdog,
} from "../subagents/liveness.ts";
import type { SubagentInlineImage, SubagentTool, SubagentToolResult, SubagentUsageEntry } from "../subagents/types.ts";
import type { WorkerRunInput, WorkerRunResult } from "./types.ts";

const DEFAULT_MAX_STEPS = 40;
const VERIFIED_URL_SOURCES = new Set(["search", "bili_search", "x_search", "image_search", "browser_browse"]);
/** 单次 Worker 运行内允许滞留在上下文里的 inline 图块总数上限（滑动裁剪最早的带图 toolResult）。 */
export const WORKER_MAX_INLINE_IMAGES = 10;

interface StreamEventLike {
  readonly type?: string;
  readonly id?: string;
  readonly name?: string;
  readonly args?: Record<string, unknown>;
  readonly text?: string;
  readonly delta?: string;
  readonly toolCall?: ToolCall;
  readonly message?: AssistantMessage;
  readonly error?: unknown;
  readonly usage?: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

function redactText(raw: string, extraSecrets?: readonly string[]): string {
  return redactSecrets(raw, extraSecrets);
}

function buildFrozenSystemPrompt(template: string, currentDate: string): string {
  if (!template.includes("{{currentDate}}")) return template;
  return renderTemplate(template, { currentDate });
}

function textFromAssistantMessage(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function toolCallsFromAssistantMessage(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((b): b is ToolCall => b.type === "toolCall");
}

function makeToolResultMessage(
  callId: string,
  toolName: string,
  text: string,
  isError: boolean,
  images?: readonly SubagentInlineImage[],
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [
      { type: "text", text },
      ...(images ?? []).map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })),
    ],
    isError,
    timestamp: Date.now(),
  } as ToolResultMessage;
}

/** 统计 messages 里所有 toolResult 的 image 块总数。 */
function countInlineImageBlocks(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role !== "toolResult") continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if ((block as { type?: unknown })?.type === "image") total += 1;
    }
  }
  return total;
}

/**
 * 滑动图片裁剪：总图块数超 WORKER_MAX_INLINE_IMAGES 时，从最早的带图 toolResult 起原地剥掉它的 image 块
 * （保留全部 text 块），直至总数回到上限内。不超上限时绝不改动历史消息，保前缀缓存。
 */
function trimInlineImageBlocks(messages: Message[]): void {
  let total = countInlineImageBlocks(messages);
  if (total <= WORKER_MAX_INLINE_IMAGES) return;
  for (const msg of messages) {
    if (total <= WORKER_MAX_INLINE_IMAGES) break;
    if (msg.role !== "toolResult") continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const images = content.filter((block) => (block as { type?: unknown })?.type === "image");
    if (images.length === 0) continue;
    (msg as { content: unknown }).content = content.filter((block) => (block as { type?: unknown })?.type !== "image");
    total -= images.length;
  }
}

function usageFromMessage(
  provider: string,
  modelId: string,
  rawUsage: Record<string, unknown> | undefined,
  ttftMs: number | undefined,
): SubagentUsageEntry | undefined {
  if (!rawUsage) return undefined;
  const num = (k: string): number => (typeof rawUsage[k] === "number" && Number.isFinite(rawUsage[k]) ? (rawUsage[k] as number) : 0);
  return {
    provider,
    model: modelId,
    input: num("input"),
    output: num("output"),
    cacheRead: num("cacheRead"),
    cacheWrite: num("cacheWrite"),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
  };
}

export async function runWorkerTurn(input: WorkerRunInput): Promise<WorkerRunResult> {
  const startedAt = Date.now();
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  const frozenSystemPrompt = buildFrozenSystemPrompt(input.systemPrompt, input.currentDate);
  const frozenTools = input.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const toolMap = new Map<string, SubagentTool>(input.tools.map((t) => [t.name, t]));
  const usage: SubagentUsageEntry[] = [];
  const verifiedUrls = new Set<string>();
  const mediaPaths = new Set<string>();
  const filePaths = new Set<string>();
  const drawDeliveredPaths = new Set<string>();
  let firstParagraphSent = false;
  let steps = 0;
  let ttftMs: number | undefined;
  let anyToolExecuted = false;

  const mkResult = (
    status: WorkerRunResult["status"],
    rawText: string,
    error?: string,
  ): WorkerRunResult => {
    const clean = redactText(rawText.trim(), input.extraSecrets);
    return {
      status,
      summary: clean ? sanitizeSubagentSummary(clean, { secrets: input.extraSecrets }) : "",
      rawText: clean,
      verifiedUrls: [...verifiedUrls],
      mediaPaths: [...mediaPaths],
      filePaths: [...filePaths],
      drawDeliveredPaths: [...drawDeliveredPaths],
      ehFiles: [],
      ehPasswords: [],
      usage,
      ...(error ? { error: redactText(error, input.extraSecrets) } : {}),
      steps,
      durationMs: Date.now() - startedAt,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      firstParagraphSent,
    };
  };

  const candidates = input.candidateModels;
  if (candidates.length === 0) {
    return mkResult("failed", "", "worker_no_candidate_models");
  }

  let lastError = "worker_failed";
  for (let candIdx = 0; candIdx < candidates.length; candIdx += 1) {
    const candidate = candidates[candIdx]!;
    if (input.signal.aborted) return mkResult("aborted", "", "aborted");

    const model = input.models.getModel(candidate.provider, candidate.id);
    const modelSupportsImage =
      Array.isArray((model as { input?: unknown })?.input) &&
      ((model as { input: readonly unknown[] }).input.includes("image"));
    const messages: Message[] = [
      { role: "user", content: input.task, timestamp: Date.now() } as Message,
    ];
    let finalText = "";
    let failedBeforeTools = false;
    let completedCleanly = false;
    let stalledAfterTools = false;

    const openWatchedStream = (
      streamTools: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
      reasoning: ModelThinkingLevel | undefined,
    ): AsyncIterable<unknown> =>
      withStreamIdleWatchdog(
        (stepSignal) =>
          input.streamFn
            ? input.streamFn(model, { systemPrompt: frozenSystemPrompt, tools: streamTools, messages }, { signal: stepSignal, reasoning })
            : (input.models.streamSimple as unknown as (
                m: unknown,
                ctx: unknown,
                opts?: unknown,
              ) => AsyncIterable<unknown>)(
                model,
                { systemPrompt: frozenSystemPrompt, tools: streamTools, messages },
                { signal: stepSignal, reasoning },
              ),
        {
          outerSignal: input.signal,
          ttftIdleMs: input.streamTtftIdleMs,
          chunkIdleMs: input.streamChunkIdleMs,
        },
      );

    const consumeStepStream = async (
      step: number,
      reasoning: ModelThinkingLevel | undefined,
    ): Promise<{
      toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
      assistantText: string;
      doneMessage: AssistantMessage | undefined;
    }> => {
      const stepStart = Date.now();
      const stream = openWatchedStream(frozenTools, reasoning);
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
      let assistantText = "";
      let doneMessage: AssistantMessage | undefined;
      let sawFirst = false;

      for await (const rawEv of stream) {
        const ev = rawEv as StreamEventLike;
        if (!sawFirst && (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "done" || ev.type === "tool_call" || ev.type === "toolcall_end")) {
          sawFirst = true;
          if (ttftMs === undefined) ttftMs = Date.now() - stepStart;
        }
        if (ev.type === "text_delta") {
          if (typeof ev.delta === "string") assistantText += ev.delta;
          else if (typeof ev.text === "string") assistantText += ev.text;
        } else if (ev.type === "toolcall_end" && ev.toolCall) {
          toolCalls.push({
            id: ev.toolCall.id,
            name: ev.toolCall.name,
            args: (ev.toolCall.arguments ?? {}) as Record<string, unknown>,
          });
        } else if (ev.type === "tool_call" && ev.name) {
          toolCalls.push({
            id: ev.id ?? `tc-${step}-${toolCalls.length}`,
            name: ev.name,
            args: ev.args ?? {},
          });
        } else if (ev.type === "error") {
          const errObj = ev.error as { errorMessage?: string; message?: string } | undefined;
          throw new Error(errObj?.errorMessage ?? errObj?.message ?? String(ev.error ?? "upstream_error"));
        } else if (ev.type === "done") {
          if (ev.message) {
            doneMessage = ev.message;
            if (ev.message.stopReason === "error") {
              const entry = usageFromMessage(candidate.provider, candidate.id, ev.message.usage as unknown as Record<string, unknown>, ttftMs);
              if (entry) {
                usage.push(entry);
                input.onUsage?.(entry);
              }
              throw new Error(ev.message.errorMessage ?? "upstream_error");
            }
            const msgText = textFromAssistantMessage(ev.message);
            if (msgText.length > 0) assistantText = msgText;
            if (toolCalls.length === 0) {
              for (const tc of toolCallsFromAssistantMessage(ev.message)) {
                toolCalls.push({
                  id: tc.id,
                  name: tc.name,
                  args: (tc.arguments ?? {}) as Record<string, unknown>,
                });
              }
            }
            const entry = usageFromMessage(candidate.provider, candidate.id, ev.message.usage as unknown as Record<string, unknown>, ttftMs);
            if (entry) {
              usage.push(entry);
              input.onUsage?.(entry);
            }
          } else {
            if (typeof ev.text === "string" && ev.text.length > 0) assistantText = ev.text;
            const entry = usageFromMessage(candidate.provider, candidate.id, ev.usage as unknown as Record<string, unknown>, ttftMs);
            if (entry) {
              usage.push(entry);
              input.onUsage?.(entry);
            }
          }
        }
      }
      return { toolCalls, assistantText, doneMessage };
    };

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        if (input.signal.aborted) return mkResult("aborted", "", "aborted");

        const reasoning = candidate.thinkingLevel === "off" ? undefined : candidate.thinkingLevel;
        let stepOut:
          | {
              toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
              assistantText: string;
              doneMessage: AssistantMessage | undefined;
            }
          | undefined;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            stepOut = await consumeStepStream(step, reasoning);
            break;
          } catch (streamErr) {
            if (input.signal.aborted) return mkResult("aborted", "", "aborted");
            const isIdle =
              streamErr instanceof StreamIdleError ||
              (streamErr instanceof Error && isSseIdleTimeoutMessage(streamErr.message));
            if (!isIdle) throw streamErr;
            if (attempt === 0) continue;
            if (anyToolExecuted) {
              stalledAfterTools = true;
              break;
            }
            throw streamErr;
          }
        }
        if (stalledAfterTools || !stepOut) break;
        const { toolCalls, assistantText, doneMessage } = stepOut;

        if (toolCalls.length === 0) {
          finalText = assistantText;
          completedCleanly = true;
          break;
        }

        steps += 1;
        if (!firstParagraphSent && input.deliveryMode === "direct" && input.onFirstParagraph && assistantText.trim()) {
          const firstPara = assistantText.trim().split(/\n\s*\n/)[0]?.trim();
          if (firstPara) {
            firstParagraphSent = true;
            await input.onFirstParagraph(redactText(firstPara, input.extraSecrets));
          }
        }

        const assistantEntry: Message = doneMessage ?? ({
          role: "assistant",
          content: [
            ...(assistantText ? [{ type: "text" as const, text: assistantText }] : []),
            ...toolCalls.map((tc) => ({
              type: "toolCall" as const,
              id: tc.id,
              name: tc.name,
              arguments: tc.args,
            })),
          ],
          stopReason: "toolUse",
          provider: candidate.provider,
          model: candidate.id,
          api: "openai-completions",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(),
        } as unknown as Message);
        messages.push(assistantEntry);

        let stoppedByTool = false;
        for (const tc of toolCalls) {
          anyToolExecuted = true;
          const tool = toolMap.get(tc.name);
          let res: SubagentToolResult;
          if (!tool) {
            res = { isError: true, text: `unknown_tool:${tc.name}` };
          } else {
            try {
              const idleMs = tool.stallIdleMs ?? input.toolStallIdleMs ?? DEFAULT_TOOL_STALL_IDLE_MS;
              res = await runWithActivityWatchdog(
                ({ signal, heartbeat }) => Promise.resolve(tool.execute(tc.args, { signal, step, heartbeat, supportsImage: modelSupportsImage })),
                { outerSignal: input.signal, idleMs },
              );
            } catch (err) {
              if (input.signal.aborted) return mkResult("aborted", "", "aborted");
              if (err instanceof ToolStallError) {
                res = {
                  isError: true,
                  text: renderPromptMessage(undefined, "worker_tool_stalled", {
                    tool: tc.name,
                    seconds: String(Math.max(1, Math.round(err.idleMs / 1000))),
                  }),
                };
              } else {
                res = {
                  isError: true,
                  text: redactText(err instanceof Error ? err.message : String(err), input.extraSecrets),
                };
              }
            }
          }
          if (!res.isError) {
            if (VERIFIED_URL_SOURCES.has(tc.name)) {
              for (const u of res.verifiedUrls ?? []) {
                const trimmed = u.trim();
                if (/^https?:\/\//i.test(trimmed) && !isEhDomainUrl(trimmed)) verifiedUrls.add(trimmed);
              }
            }
            for (const p of res.mediaPaths ?? []) mediaPaths.add(p);
          }
          messages.push(
            makeToolResultMessage(tc.id, tc.name, redactText(res.text, input.extraSecrets), res.isError === true, res.images),
          );
          if (res.images && res.images.length > 0) trimInlineImageBlocks(messages);
          if (res.stop && !res.isError) {
            finalText = res.terminalSummary ?? res.text;
            stoppedByTool = true;
            completedCleanly = true;
            break;
          }
        }
        if (stoppedByTool) break;
      }

      if (!completedCleanly) {
        if (input.signal.aborted) return mkResult("aborted", "", "aborted");
        if (anyToolExecuted) {
          messages.push({
            role: "user",
            content: loadPromptText("frames/worker-max-turns.md"),
            timestamp: Date.now(),
          } as Message);
          let wrapText = "";
          try {
            const reasoning = candidate.thinkingLevel === "off" ? undefined : candidate.thinkingLevel;
            const wrapStream = openWatchedStream([], reasoning);
            for await (const rawEv of wrapStream) {
              const ev = rawEv as StreamEventLike;
              if (ev.type === "text_delta") {
                if (typeof ev.delta === "string") wrapText += ev.delta;
                else if (typeof ev.text === "string") wrapText += ev.text;
              } else if (ev.type === "error") {
                const errObj = ev.error as { errorMessage?: string; message?: string } | undefined;
                throw new Error(errObj?.errorMessage ?? errObj?.message ?? String(ev.error ?? "upstream_error"));
              } else if (ev.type === "done") {
                if (ev.message) {
                  const entry = usageFromMessage(candidate.provider, candidate.id, ev.message.usage as unknown as Record<string, unknown>, ttftMs);
                  if (entry) {
                    usage.push(entry);
                    input.onUsage?.(entry);
                  }
                  if (ev.message.stopReason === "error") {
                    throw new Error(ev.message.errorMessage ?? "upstream_error");
                  }
                  const msgText = textFromAssistantMessage(ev.message);
                  if (msgText.length > 0) wrapText = msgText;
                } else {
                  if (typeof ev.text === "string" && ev.text.length > 0) wrapText = ev.text;
                  const entry = usageFromMessage(candidate.provider, candidate.id, ev.usage as unknown as Record<string, unknown>, ttftMs);
                  if (entry) {
                    usage.push(entry);
                    input.onUsage?.(entry);
                  }
                }
              }
            }
          } catch {
            if (input.signal.aborted) return mkResult("aborted", "", "aborted");
            wrapText = "";
          }
          if (input.signal.aborted) return mkResult("aborted", "", "aborted");
          if (wrapText.trim().length > 0) {
            return mkResult("ok", wrapText);
          }
        }
        return mkResult(
          "failed",
          "",
          stalledAfterTools
            ? renderPromptMessage(undefined, "worker_stream_stalled", {})
            : renderPromptMessage(undefined, "worker_max_steps", { maxSteps: String(maxSteps) }),
        );
      }
      return mkResult("ok", finalText);
    } catch (err) {
      if (input.signal.aborted) return mkResult("aborted", "", "aborted");
      lastError = redactText(err instanceof Error ? err.message : String(err), input.extraSecrets);
      if (anyToolExecuted) {
        return mkResult("failed", "", lastError);
      }
      failedBeforeTools = true;
    }

    if (!failedBeforeTools) break;
  }

  return mkResult("failed", "", lastError);
}
