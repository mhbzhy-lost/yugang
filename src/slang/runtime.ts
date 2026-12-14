/**
 * 热梗百科运行时子系统（实现 RuntimeModule）。
 *
 * 零加载期副作用：不打开 SQLite、不创建调度器、不读环境变量；
 * 所有状态封闭在 createSlangModule() 实例内。
 */
import type { Fish, FishOptions, ModelRef } from "../harness.ts";
import type { FishModels } from "../model/models.ts";
import type { ResolvedEmbeddingConfig } from "../model/config.ts";
import type { RuntimeModule } from "../app/module.ts";
import { createScheduler, jobsHandleOf, nodeTimers, type Scheduler } from "../external/scheduler.ts";
import { localDay, type UsageSnapshot } from "../records/usage.ts";
import { SlangStore } from "./store.ts";
import { SlangPreMatcher, formatSlangPreMatchHint } from "./prematch.ts";
import { createEmbeddingClient, type EmbeddingClient, type EmbeddingUsageEvent } from "./embed.ts";
import { retrieveSlang } from "./retrieve.ts";
import { createSlangFeedbackTracker, type SlangFeedbackTracker } from "./feedback.ts";
import { runSlangSync, type SlangSyncReport } from "./etl.ts";
import {
  addEmbedUsage,
  addLlmUsage,
  appendSlangSyncLog,
  createEmptyTokenSummary,
  formatSyncLogLine,
  type SlangSyncLogRecord,
} from "./sync-log.ts";
import type { HotlistSource } from "./hotlist.ts";
import { buildCandidateChain, runWithModelFallback, type ModelCircuitBreaker } from "../model/fallback.ts";

const SLANG_JOB_TIMEOUT_MS = 10 * 60_000;
const SLANG_EXTRACT_TIMEOUT_MS = 180_000;
const SLANG_STOP_TIMEOUT_MS = 5_000;

/** 容错打开热梗百科库：损坏或权限异常仅打告警并返回 undefined，绝不阻断鱼缸主服务启动（C5）。 */
export function tryOpenSlangStore(
  dbPath: string,
  warn: (message: string) => void = (message) => console.warn(message),
): SlangStore | undefined {
  try {
    return new SlangStore(dbPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`[鱼缸] 热梗百科库打开失败（已降级，主服务照常启动）：${dbPath} — ${detail}`);
    return undefined;
  }
}

export interface SlangRuntimeConfig {
  enabled: boolean;
  syncSlots: readonly string[];
  hotlistSources: readonly HotlistSource[];
  maxMissPerSync: number;
}

export interface SlangModuleDeps {
  dbPath: string;
  syncLogPath: string;
  getSlangConfig: () => SlangRuntimeConfig;
  getFish: () => Pick<Fish, "prompts" | "harness">;
  models: Pick<FishModels, "getModel" | "streamSimple">;
  mainModel: ModelRef;
  mainFallbacks?: readonly ModelRef[];
  circuit?: ModelCircuitBreaker;
  embeddingConfig: ResolvedEmbeddingConfig | undefined;
  appendUsage: (chat: string, snap: UsageSnapshot, at: number, key: string) => void;
  getApi60sRoot?: () => string | undefined;
  warn?: (message: string) => void;
}

export interface SlangJsonExtractorDeps {
  models: Pick<FishModels, "getModel" | "streamSimple">;
  mainModel: ModelRef;
  mainFallbacks?: readonly ModelRef[];
  circuit?: ModelCircuitBreaker;
  appendUsage: (chat: string, snap: UsageSnapshot, at: number, key: string) => void;
  getStopSignal?: () => AbortSignal | undefined;
}

/** 创建带多级兜底与共享熔断的热梗百科提炼调用器。 */
export function createSlangJsonExtractor(deps: SlangJsonExtractorDeps) {
  let usageSeq = 0;
  const candidates = buildCandidateChain(deps.mainModel, deps.mainFallbacks ?? []);
  return async function extractSlangJson(
    prompt: string,
    signal?: AbortSignal,
    onUsage?: (usage: UsageSnapshot) => void,
  ): Promise<string> {
    const stopSignal = deps.getStopSignal?.();
    const callerSignals = [
      ...(signal ? [signal] : []),
      ...(stopSignal && stopSignal !== signal ? [stopSignal] : []),
    ];
    const callerSignal = callerSignals.length > 1
      ? AbortSignal.any(callerSignals)
      : callerSignals[0];

    const { value } = await runWithModelFallback(
      {
        role: "main",
        candidates,
        circuit: deps.circuit,
        signal: callerSignal,
        label: "slang",
      },
      async (ref) => {
        const model = deps.models.getModel(ref.provider, ref.modelId);
        if (!model) throw new Error(`找不到热梗提炼用的模型：${ref.provider}/${ref.modelId}`);

        const timeoutSignal = AbortSignal.timeout(SLANG_EXTRACT_TIMEOUT_MS);
        const mergedSignal = callerSignal
          ? AbortSignal.any([timeoutSignal, callerSignal])
          : timeoutSignal;

        const stream = deps.models.streamSimple(
          model,
          { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
          { signal: mergedSignal },
        );
        const message = await stream.result();
        if (message.usage) {
          const input = message.usage.input ?? 0;
          const output = message.usage.output ?? 0;
          const cacheRead = message.usage.cacheRead ?? 0;
          const cacheWrite = message.usage.cacheWrite ?? 0;
          const total = message.usage.totalTokens ?? input + output;
          const cost = message.usage.cost?.total ?? 0;
          deps.appendUsage(
            "system:slang",
            { input, output, cacheRead, cacheWrite, total, cost },
            Date.now(),
            `slang-${Date.now()}-${++usageSeq}`,
          );
          onUsage?.({ input, output, cacheRead, cacheWrite, total, cost });
        }
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          if (callerSignal?.aborted) {
            throw callerSignal.reason instanceof Error
              ? callerSignal.reason
              : new DOMException("Aborted", "AbortError");
          }
          if (timeoutSignal.aborted) {
            throw new Error(`SSE 首包无响应超时（${SLANG_EXTRACT_TIMEOUT_MS / 1000}s）`);
          }
          const detail = message.errorMessage ? `: ${message.errorMessage}` : "";
          const err = new Error(`slang_extract_${message.stopReason}${detail}`);
          if (message.stopReason === "aborted") err.name = "AbortError";
          throw err;
        }
        return message.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("\n");
      },
    );
    return value;
  };
}

export interface SlangModule extends RuntimeModule {
  preMatchHint(texts: readonly (string | undefined)[]): string | undefined;
}

export function createSlangModule(deps: SlangModuleDeps): SlangModule {
  const {
    dbPath,
    syncLogPath,
    getSlangConfig,
    getFish,
    models,
    mainModel,
    embeddingConfig,
    appendUsage,
    getApi60sRoot = () => process.env.SIXTY_BASE_URL,
    warn = (message) => console.warn(message),
  } = deps;

  let slangStore: SlangStore | undefined;
  let slangPreMatcher: SlangPreMatcher | undefined;
  let slangEmbedder: EmbeddingClient | undefined;
  let slangFeedback: SlangFeedbackTracker | undefined;
  let slangScheduler: Scheduler | undefined;
  let slangSyncAbort: AbortController | undefined;
  let slangSyncInFlight: Promise<void> | undefined;
  let slangJobWriteInFlight: Promise<void> | undefined;
  let slangStopped = false;
  let slangUsageSeq = 0;

  function appendSlangEmbedUsage(event: EmbeddingUsageEvent): void {
    appendUsage(
      "system:slang-embed",
      { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
      Date.now(),
      `slang-embed-${Date.now()}-${++slangUsageSeq}`,
    );
  }

  /**
   * 本轮热梗预匹配尾段：仅 slang.enabled 开启且本地库可用时执行；只收本轮新消息正文与引用原文
   * （不扫旧背景）。任何异常只告警并返回 undefined，绝不阻断回话。
   */
  function preMatchHint(texts: readonly (string | undefined)[]): string | undefined {
    try {
      const matcher = slangStore && slangPreMatcher && !slangStopped ? slangPreMatcher : undefined;
      if (!matcher || !getSlangConfig().enabled) return undefined;
      const hits = matcher.match(texts.filter((item): item is string => typeof item === "string"));
      if (hits.length > 0) {
        console.log(`[鱼缸] slang prematch: ${hits.map((h) => `${h.entry.canonicalName}(${h.level})`).join(", ")}`);
      }
      const hint = formatSlangPreMatchHint(hits, getFish().prompts.messages["slang_hint_header"] ?? "");
      return hint.length > 0 ? hint : undefined;
    } catch (error) {
      warn(`[鱼缸] 热梗预匹配失败（已跳过）：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  const extractSlangJson = createSlangJsonExtractor({
    models,
    mainModel,
    mainFallbacks: deps.mainFallbacks,
    circuit: deps.circuit,
    appendUsage,
    getStopSignal: () => slangSyncAbort?.signal,
  });

  return {
    name: "slang",
    preMatchHint,

    beforeOpenFish() {
      slangStopped = false;
      slangStore = tryOpenSlangStore(dbPath, warn);
      slangPreMatcher = slangStore ? new SlangPreMatcher(slangStore) : undefined;
      slangEmbedder = embeddingConfig?.apiKey.trim()
        ? createEmbeddingClient(embeddingConfig, { onUsage: appendSlangEmbedUsage })
        : undefined;
      slangFeedback = slangStore ? createSlangFeedbackTracker(slangStore) : undefined;
    },

    fishOptions(): Partial<FishOptions> {
      return {
        slangEnabled: () => getSlangConfig().enabled,
        ...(slangStore
          ? {
              slangLookup: (input, signal) => {
                if (slangStopped || !slangStore) {
                  throw new Error(getFish().prompts.messages["slang_unavailable"] ?? "slang_unavailable");
                }
                return retrieveSlang(slangStore, slangEmbedder, input, { signal });
              },
              onSlangLookupGap: (event) => {
                if (!slangStopped) slangFeedback?.recordLookupGap(event);
              },
              onSearchSuccess: (event) => {
                if (!slangStopped) slangFeedback?.onSearchSuccess(event);
              },
            }
          : {}),
      };
    },

    enrichRound(input) {
      return preMatchHint(input.texts);
    },

    onStart() {
      if (!slangStore) return;
      slangStopped = false;
      if (!slangScheduler) {
        const baseJobs = jobsHandleOf(getFish().harness);
        const slangJobs = {
          read: () => baseJobs.read(),
          write: (record: Parameters<typeof baseJobs.write>[0]) => {
            const op = baseJobs.write(record)
              .catch((error: unknown) => {
                if (!slangStopped) throw error;
              })
              .finally(() => {
                if (slangJobWriteInFlight === op) slangJobWriteInFlight = undefined;
              });
            slangJobWriteInFlight = op;
            return op;
          },
        };
        slangScheduler = createScheduler({
          name: "slang",
          slots: () => (getSlangConfig().enabled ? [...getSlangConfig().syncSlots] : []),
          onJob: async () => {
            if (!slangStore || slangStopped) return;
            const controller = new AbortController();
            slangSyncAbort = controller;
            const jobTimeoutSignal = AbortSignal.timeout(SLANG_JOB_TIMEOUT_MS);
            const signal = AbortSignal.any([controller.signal, jobTimeoutSignal]);
            const cfg = getSlangConfig();
            let task!: Promise<void>;
            const runTask = async (): Promise<void> => {
              const startedAt = Date.now();
              const tokens = createEmptyTokenSummary();
              const syncEmbedder = embeddingConfig?.apiKey.trim()
                ? createEmbeddingClient(embeddingConfig, {
                    onUsage: (event) => {
                      addEmbedUsage(tokens, event);
                      appendSlangEmbedUsage(event);
                    },
                  })
                : undefined;
              let report: SlangSyncReport | undefined;
              let errorMessage: string | undefined;
              try {
                report = await runSlangSync({
                  store: slangStore!,
                  embedder: syncEmbedder,
                  extractJson: (prompt, sig) => extractSlangJson(prompt, sig, (u) => addLlmUsage(tokens, u)),
                  promptTemplate: getFish().prompts.slangExtract,
                  hotlistSources: [...cfg.hotlistSources],
                  maxMissPerSync: cfg.maxMissPerSync,
                  api60sRoot: getApi60sRoot(),
                  signal,
                });
              } catch (error) {
                errorMessage = error instanceof Error ? error.message : String(error);
                throw error;
              } finally {
                const at = Date.now();
                const record: SlangSyncLogRecord = {
                  at,
                  day: localDay(at),
                  trigger: "scheduled",
                  ok: report !== undefined,
                  durationMs: Math.max(0, at - startedAt),
                  llmModel: `${mainModel.provider}/${mainModel.modelId}`,
                  ...(embeddingConfig
                    ? { embedModel: `${embeddingConfig.provider}/${embeddingConfig.modelId}` }
                    : {}),
                  ...(report ? { report } : {}),
                  tokens,
                  ...(errorMessage !== undefined ? { error: errorMessage } : {}),
                };
                console.log(formatSyncLogLine(record));
                appendSlangSyncLog(syncLogPath, record);
                if (slangSyncAbort === controller) slangSyncAbort = undefined;
                if (slangSyncInFlight === task) slangSyncInFlight = undefined;
              }
            };
            task = runTask();
            slangSyncInFlight = task;
            await task;
          },
          now: () => new Date(),
          ...nodeTimers,
          jobs: slangJobs,
          jobTimeoutMs: () => SLANG_JOB_TIMEOUT_MS,
          log: (message) => console.log(`[鱼缸] slang ${message}`),
        });
      }
      slangScheduler.start();
    },

    async onStop() {
      slangStopped = true;
      slangScheduler?.stop();
      slangScheduler = undefined;
      slangSyncAbort?.abort(new DOMException("Slang stopped", "AbortError"));
      const pending = slangSyncInFlight;
      if (pending) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pending.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SLANG_STOP_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      await new Promise<void>((r) => setImmediate(r));
      if (slangJobWriteInFlight) {
        let writeTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          slangJobWriteInFlight.catch(() => {}),
          new Promise<void>((resolve) => {
            writeTimer = setTimeout(resolve, 1000);
            writeTimer.unref?.();
          }),
        ]);
        if (writeTimer !== undefined) clearTimeout(writeTimer);
      }
      const store = slangStore;
      slangStore = undefined;
      slangPreMatcher = undefined;
      slangFeedback = undefined;
      try {
        store?.close();
      } catch (error) {
        warn(`[鱼缸] 关闭热梗百科库失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
