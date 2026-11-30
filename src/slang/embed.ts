/**
 * 阿里云百炼（dashscope）OpenAI 兼容 `/embeddings` 客户端与降级封装。
 *
 * 约束：
 *  - 默认批上限 10 条（text-embedding-v4 单批上限）、请求超时 15_000ms；
 *  - 单条文本超 1000 码点安全截断，空串兜底为 `" "`；
 *  - apiKey 仅驻留内存，缺 key 立即抛 `EmbeddingUnavailableError("no_key")` 且不发请求；
 *  - 上游错误与网络异常正文必须显式抹除 `config.apiKey` 与常见凭据形态并过 `sanitizeExternalText`；
 *  - 外部 `AbortSignal` 取消原样抛 `AbortError`，`probe()` 永不抛异常且不泄露 key；
 *  - 若 `config.proxy` 非空，复用 `createProxyFetch`（绝不设进程级 `NODE_USE_ENV_PROXY`）。
 */
import { sanitizeExternalText } from "../external/sanitize.ts";
import { createProxyFetch } from "../media/proxy-fetch.ts";
import type { EmbeddingModelConfig } from "../model/config.ts";

export type EmbeddingUnavailableReason = "no_key" | "http_error" | "bad_response" | "timeout" | "network";

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TEXT_CODEPOINTS = 1000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const ERROR_SNIPPET_MAX = 200;
const ERROR_BODY_READ_LIMIT = 16 * 1024;

async function readErrorBodyBounded(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    return (await res.text()).slice(0, ERROR_BODY_READ_LIMIT);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = ERROR_BODY_READ_LIMIT - total;
    if (remaining <= 0) {
      await reader.cancel().catch(() => undefined);
      break;
    }
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export class EmbeddingUnavailableError extends Error {
  readonly reason: EmbeddingUnavailableReason;

  constructor(reason: EmbeddingUnavailableReason, message: string) {
    super(message);
    this.name = "EmbeddingUnavailableError";
    this.reason = reason;
  }
}

export interface EmbeddingClient {
  readonly modelId: string;
  readonly dimensions: number;
  embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
  probe(signal?: AbortSignal): Promise<{ ok: true; dimensions: number; latencyMs: number } | { ok: false; reason: string }>;
}

/** 单次 /embeddings 成功分片的 token 消耗事件（供调用方记账；回调异常绝不影响主返回）。 */
export interface EmbeddingUsageEvent {
  provider: string;
  modelId: string;
  batchCount: number;
  promptTokens: number;
  totalTokens: number;
}

export function l2Normalize(values: readonly number[]): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(values.length);
  if (norm > 0 && Number.isFinite(norm)) {
    for (let i = 0; i < values.length; i++) {
      out[i] = values[i]! / norm;
    }
  }
  return out;
}

function normalizeInputText(text: string): string {
  if (text.length === 0) return " ";
  if (text.length <= MAX_TEXT_CODEPOINTS) return text;
  const codepoints = [...text];
  if (codepoints.length <= MAX_TEXT_CODEPOINTS) return text;
  return codepoints.slice(0, MAX_TEXT_CODEPOINTS).join("");
}

function redactSecrets(text: string, apiKey: string): string {
  let out = text;
  const trimmedKey = apiKey.trim();
  const candidates = [apiKey, trimmedKey].filter((k, i, arr) => k.length >= 3 && arr.indexOf(k) === i);
  candidates.sort((a, b) => b.length - a.length);
  for (const secret of candidates) {
    out = out.split(secret).join("***");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  out = out.replace(/((?:api[_-]?key|authorization)\s*[:=]\s*)[^\s,;"]+/gi, "$1***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "***");
  return out;
}

function cleanErrorDetail(raw: string, apiKey: string): string {
  const firstPass = redactSecrets(raw, apiKey);
  const sanitized = sanitizeExternalText(firstPass, { maxLen: ERROR_SNIPPET_MAX });
  return redactSecrets(sanitized, apiKey);
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function isAbortOrTimeoutName(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    throw new EmbeddingUnavailableError("bad_response", `Embedding 响应超限(>${maxBytes}B)`);
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new EmbeddingUnavailableError("bad_response", `Embedding 响应超限(>${maxBytes}B)`);
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new EmbeddingUnavailableError("bad_response", `Embedding 响应超限(>${maxBytes}B)`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

function parseEmbeddingsResponse(
  bodyText: string,
  expectedCount: number,
): { vectors: Float32Array[]; promptTokens: number; totalTokens: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new EmbeddingUnavailableError("bad_response", "Embedding 响应不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EmbeddingUnavailableError("bad_response", "Embedding 响应根结构非法");
  }
  const rawData = (parsed as { data?: unknown }).data;
  if (!Array.isArray(rawData) || rawData.length !== expectedCount) {
    throw new EmbeddingUnavailableError("bad_response", "Embedding 响应 data 数量与请求不匹配");
  }

  const ordered = new Array<Float32Array>(expectedCount);
  const seen = new Set<number>();
  for (const item of rawData) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new EmbeddingUnavailableError("bad_response", "Embedding 响应条目结构非法");
    }
    const rec = item as { index?: unknown; embedding?: unknown };
    const index = rec.index;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expectedCount ||
      seen.has(index)
    ) {
      throw new EmbeddingUnavailableError("bad_response", "Embedding 响应 index 非法或重复");
    }
    const embedding = rec.embedding;
    if (
      !Array.isArray(embedding) ||
      embedding.length === 0 ||
      !embedding.every((v): v is number => typeof v === "number" && Number.isFinite(v))
    ) {
      throw new EmbeddingUnavailableError("bad_response", "Embedding 响应向量数据非法");
    }
    seen.add(index);
    ordered[index] = l2Normalize(embedding);
  }

  if (seen.size !== expectedCount) {
    throw new EmbeddingUnavailableError("bad_response", "Embedding 响应缺少部分 index");
  }

  // usage 为可选字段：只认非负有限数，缺 total_tokens 回退 prompt_tokens；缺失/非法一律记 0
  let promptTokens = 0;
  let totalTokens = 0;
  const rawUsage = (parsed as { usage?: unknown }).usage;
  if (rawUsage && typeof rawUsage === "object" && !Array.isArray(rawUsage)) {
    const usage = rawUsage as { prompt_tokens?: unknown; total_tokens?: unknown };
    if (typeof usage.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens) && usage.prompt_tokens >= 0) {
      promptTokens = usage.prompt_tokens;
    }
    totalTokens =
      typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens) && usage.total_tokens >= 0
        ? usage.total_tokens
        : promptTokens;
  }
  return { vectors: ordered, promptTokens, totalTokens };
}

export function createEmbeddingClient(
  config: EmbeddingModelConfig,
  options?: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    batchSize?: number;
    onUsage?: (event: EmbeddingUsageEvent) => void;
  },
): EmbeddingClient {
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const batchSize =
    typeof options?.batchSize === "number" && Number.isInteger(options.batchSize) && options.batchSize >= 1
      ? options.batchSize
      : DEFAULT_BATCH_SIZE;
  const proxyFetch = config.proxy?.trim() ? createProxyFetch(config.proxy) : undefined;
  const doFetch = options?.fetch ?? proxyFetch ?? fetch;
  const endpoint = `${config.baseUrl.trim().replace(/\/+$/, "")}/embeddings`;

  async function requestBatch(batch: readonly string[], externalSignal?: AbortSignal): Promise<Float32Array[]> {
    if (externalSignal?.aborted) {
      throw toAbortError(externalSignal.reason);
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new DOMException(`Embedding 请求超时（${timeoutMs}ms）`, "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();

    const reqSignal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const res = await doFetch(endpoint, {
        method: "POST",
        signal: reqSignal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.modelId,
          input: batch,
          dimensions: config.dimensions,
        }),
      });

      if (!res.ok) {
        const rawBody = await readErrorBodyBounded(res).catch(() => "");
        if (externalSignal?.aborted) throw toAbortError(externalSignal.reason);
        if (timeoutController.signal.aborted) {
          throw new EmbeddingUnavailableError("timeout", `Embedding 请求超时（${timeoutMs}ms）`);
        }
        const safeDetail = cleanErrorDetail(rawBody, config.apiKey);
        const suffix = safeDetail ? `: ${safeDetail}` : "";
        throw new EmbeddingUnavailableError("http_error", `Embedding HTTP ${res.status}${suffix}`);
      }

      const bodyText = await readResponseTextCapped(res, MAX_RESPONSE_BYTES);
      const { vectors, promptTokens, totalTokens } = parseEmbeddingsResponse(bodyText, batch.length);
      if (options?.onUsage && (promptTokens > 0 || totalTokens > 0)) {
        try {
          options.onUsage({
            provider: config.provider,
            modelId: config.modelId,
            batchCount: batch.length,
            promptTokens,
            totalTokens,
          });
        } catch {
          // 用量回调异常隔离：绝不影响向量主返回
        }
      }
      return vectors;
    } catch (error) {
      if (externalSignal?.aborted) {
        throw toAbortError(externalSignal.reason);
      }
      if (error instanceof EmbeddingUnavailableError) {
        throw error;
      }
      if (timeoutController.signal.aborted || isAbortOrTimeoutName(error)) {
        throw new EmbeddingUnavailableError("timeout", `Embedding 请求超时（${timeoutMs}ms）`);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = cleanErrorDetail(rawMessage, config.apiKey) || "请求失败";
      throw new EmbeddingUnavailableError("network", `Embedding 网络异常: ${safeMessage}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new EmbeddingUnavailableError("no_key", "缺少 embedding API key");
    }
    if (texts.length === 0) {
      return [];
    }

    const prepared = texts.map(normalizeInputText);
    const out: Float32Array[] = [];
    for (let i = 0; i < prepared.length; i += batchSize) {
      const batch = prepared.slice(i, i + batchSize);
      const batchVecs = await requestBatch(batch, signal);
      out.push(...batchVecs);
    }
    return out;
  }

  async function probe(
    signal?: AbortSignal,
  ): Promise<{ ok: true; dimensions: number; latencyMs: number } | { ok: false; reason: string }> {
    const started = Date.now();
    try {
      const vectors = await embedTexts(["probe"], signal);
      const first = vectors[0];
      if (!first) {
        return { ok: false, reason: "bad_response: 未返回向量" };
      }
      return {
        ok: true,
        dimensions: first.length,
        latencyMs: Math.max(0, Date.now() - started),
      };
    } catch (error) {
      if (error instanceof EmbeddingUnavailableError) {
        const safeMsg = cleanErrorDetail(error.message, config.apiKey);
        return { ok: false, reason: `${error.reason}: ${safeMsg}` };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMsg = cleanErrorDetail(rawMessage, config.apiKey) || "探测失败";
      return { ok: false, reason: safeMsg };
    }
  }

  return {
    modelId: config.modelId,
    dimensions: config.dimensions,
    embedTexts,
    probe,
  };
}
