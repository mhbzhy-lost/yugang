/**
 * 全一次性（One-Shot）缓存稳定 Worker 运行器：
 * - 无 history、无 epoch，每回合空白启动；
 * - 入口冻结 currentDate 与 tools JSON，跨步字节级一致以最大化前缀缓存命中；
 * - 候选链按调用方传入顺序（coding → research → worker → main）降级，一旦执行过任意工具即严禁 failover；
 * - 全部输出与错误经 sanitizeSubagentSummary + redactSecrets(extraSecrets) 脱敏。
 */
import { isEhDomainUrl } from "../subagents/eh/dispatch-tool.ts";
import { sanitizeSubagentSummary } from "../external/sanitize.ts";
import { redactSecrets } from "../lib/redact.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { SubagentTool, SubagentToolResult, SubagentUsageEntry } from "../subagents/types.ts";
import type { WorkerRunInput, WorkerRunResult } from "./types.ts";

const DEFAULT_MAX_STEPS = 16;
const VERIFIED_URL_SOURCES = new Set(["search", "bili_search", "x_search", "browser_browse"]);

interface StreamEventLike {
  readonly type?: string;
  readonly id?: string;
  readonly name?: string;
  readonly args?: Record<string, unknown>;
  readonly text?: string;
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

  const candidates = input.candidateModels;
  if (candidates.length === 0) {
    return {
      status: "failed",
      summary: "",
      rawText: "",
      verifiedUrls: [],
      mediaPaths: [],
      filePaths: [],
      drawDeliveredPaths: [],
      ehFiles: [],
      ehPasswords: [],
      usage,
      error: "worker_no_candidate_models",
      steps: 0,
      durationMs: Date.now() - startedAt,
      firstParagraphSent,
    };
  }

  let lastError = "worker_failed";
  for (let candIdx = 0; candIdx < candidates.length; candIdx += 1) {
    const candidate = candidates[candIdx]!;
    if (input.signal.aborted) {
      return {
        status: "aborted",
        summary: "",
        rawText: "",
        verifiedUrls: [...verifiedUrls],
        mediaPaths: [...mediaPaths],
        filePaths: [...filePaths],
        drawDeliveredPaths: [...drawDeliveredPaths],
        ehFiles: [],
        ehPasswords: [],
        usage,
        error: "aborted",
        steps,
        durationMs: Date.now() - startedAt,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        firstParagraphSent,
      };
    }

    const model = input.models.getModel(candidate.provider, candidate.id);
    const messages: Array<Record<string, unknown>> = [
      { role: "user", content: input.task },
    ];
    let finalText = "";
    let failedBeforeTools = false;

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        if (input.signal.aborted) {
          return {
            status: "aborted",
            summary: "",
            rawText: "",
            verifiedUrls: [...verifiedUrls],
            mediaPaths: [...mediaPaths],
            filePaths: [...filePaths],
            drawDeliveredPaths: [...drawDeliveredPaths],
            ehFiles: [],
            ehPasswords: [],
            usage,
            error: "aborted",
            steps,
            durationMs: Date.now() - startedAt,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            firstParagraphSent,
          };
        }

        const stepStart = Date.now();
        const stream = input.streamFn
          ? input.streamFn(model, { systemPrompt: frozenSystemPrompt, tools: frozenTools, messages }, { signal: input.signal })
          : (input.models.streamSimple as unknown as (
              m: unknown,
              ctx: unknown,
              opts?: unknown,
            ) => AsyncIterable<unknown>)(
              model,
              { systemPrompt: frozenSystemPrompt, tools: frozenTools, messages },
              { signal: input.signal, reasoning: candidate.thinkingLevel },
            );

        const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
        let assistantText = "";
        let sawFirst = false;

        for await (const rawEv of stream) {
          const ev = rawEv as StreamEventLike;
          if (!sawFirst && (ev.type === "text_delta" || ev.type === "done" || ev.type === "tool_call")) {
            sawFirst = true;
            if (ttftMs === undefined) ttftMs = Date.now() - stepStart;
          }
          if (ev.type === "text_delta" && typeof ev.text === "string") {
            assistantText += ev.text;
          } else if (ev.type === "tool_call" && ev.name) {
            toolCalls.push({
              id: ev.id ?? `tc-${step}-${toolCalls.length}`,
              name: ev.name,
              args: ev.args ?? {},
            });
          } else if (ev.type === "done") {
            if (typeof ev.text === "string" && ev.text.length > 0) assistantText = ev.text;
            if (ev.usage) {
              const entry: SubagentUsageEntry = {
                provider: candidate.provider,
                model: candidate.id,
                input: ev.usage.input ?? 0,
                output: ev.usage.output ?? 0,
                cacheRead: ev.usage.cacheRead ?? 0,
                cacheWrite: ev.usage.cacheWrite ?? 0,
                ...(ttftMs !== undefined ? { ttftMs } : {}),
              };
              usage.push(entry);
              input.onUsage?.(entry);
            }
          }
        }

        if (toolCalls.length === 0) {
          finalText = assistantText;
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

        messages.push({ role: "assistant", content: assistantText, toolCalls });

        for (const tc of toolCalls) {
          anyToolExecuted = true;
          const tool = toolMap.get(tc.name);
          let res: SubagentToolResult;
          if (!tool) {
            res = { isError: true, text: `unknown_tool:${tc.name}` };
          } else {
            try {
              res = await tool.execute(tc.args, { signal: input.signal, step });
            } catch (err) {
              res = {
                isError: true,
                text: redactText(err instanceof Error ? err.message : String(err), input.extraSecrets),
              };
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
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content: redactText(res.text, input.extraSecrets),
            ...(res.isError ? { isError: true } : {}),
          });
          if (res.stop && !res.isError) {
            finalText = res.terminalSummary ?? res.text;
            break;
          }
        }
      }

      const rawText = redactText(finalText.trim(), input.extraSecrets);
      const summary = rawText
        ? sanitizeSubagentSummary(rawText, { secrets: input.extraSecrets })
        : "";
      return {
        status: "ok",
        summary,
        rawText,
        verifiedUrls: [...verifiedUrls],
        mediaPaths: [...mediaPaths],
        filePaths: [...filePaths],
        drawDeliveredPaths: [...drawDeliveredPaths],
        ehFiles: [],
        ehPasswords: [],
        usage,
        steps,
        durationMs: Date.now() - startedAt,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        firstParagraphSent,
      };
    } catch (err) {
      lastError = redactText(err instanceof Error ? err.message : String(err), input.extraSecrets);
      if (anyToolExecuted) {
        // 工具已执行后严禁 failover，避免副作用重复执行
        return {
          status: "failed",
          summary: "",
          rawText: "",
          verifiedUrls: [...verifiedUrls],
          mediaPaths: [...mediaPaths],
          filePaths: [...filePaths],
          drawDeliveredPaths: [...drawDeliveredPaths],
          ehFiles: [],
          ehPasswords: [],
          usage,
          error: lastError,
          steps,
          durationMs: Date.now() - startedAt,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          firstParagraphSent,
        };
      }
      failedBeforeTools = true;
    }

    if (!failedBeforeTools) break;
  }

  return {
    status: "failed",
    summary: "",
    rawText: "",
    verifiedUrls: [...verifiedUrls],
    mediaPaths: [...mediaPaths],
    filePaths: [...filePaths],
    drawDeliveredPaths: [...drawDeliveredPaths],
    ehFiles: [],
    ehPasswords: [],
    usage,
    error: lastError,
    steps,
    durationMs: Date.now() - startedAt,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    firstParagraphSent,
  };
}
