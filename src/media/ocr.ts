import { readFile, realpath, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { extname } from "node:path";
import { neutralizeControlTags } from "@yugang/context";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";

export interface OcrRawResult {
  readonly text: string;
  readonly lines: readonly string[];
  readonly charCount: number;
  readonly lineCount: number;
  readonly width: number;
  readonly height: number;
  readonly textCoverage: number;
  readonly meanConfidence: number;
  readonly lowConfidenceRatio: number;
  readonly faceCount: number;
  readonly nonTextVisualRatio: number;
  readonly durationMs?: number;
}

export interface OcrClassification {
  readonly routerExcerpt?: string;
  readonly pureText: boolean;
  readonly inlineText: string;
  readonly truncated: boolean;
  readonly cleanedCharCount: number;
  readonly lineCount: number;
  readonly meanConfidence: number;
  /** 混合图（非纯文本）的有界辅助 OCR 文字：仅 !pureText 且过阈值时填充，绝不代替看图。 */
  readonly supplementText?: string;
  /** 辅助文字是否被逐行 LINE_CLEAN_MAX 或 600 码点总上限截断（不劈代理对）。 */
  readonly supplementTruncated?: boolean;
}

export interface OcrCache {
  readonly enabled: boolean;
  markSkip(filePath: string): void;
  isSkipped(filePath: string): boolean;
  prewarm(filePath: string): void;
  get(
    filePath: string,
    opts?: { readonly waitMs?: number; readonly onDemand?: boolean; readonly signal?: AbortSignal },
  ): Promise<OcrClassification | undefined>;
  stats(): { readonly size: number; readonly inflight: number; readonly queued: number; readonly skipped: number };
}

const MAX_LINES = 500;
const LINE_CLEAN_MAX = 600;
const INLINE_TEXT_MAX_CODE_POINTS = 3000;
const ROUTER_EXCERPT_MAX_CODE_POINTS = 180;
const ROUTER_MIN_CLEANED_CHARS = 15;
const PURE_TEXT_MIN_CLEANED_CHARS = 50;
const PURE_TEXT_MIN_LINES = 4;
const PURE_TEXT_MIN_COVERAGE = 0.12;
const PURE_TEXT_MAX_NON_TEXT_RATIO = 0.15;
const TALL_RATIO = 2.2;
const TALL_MIN_CLEANED_CHARS = 50;
const TALL_MIN_LINES = 5;
const TALL_MAX_NON_TEXT_RATIO = 0.24;
/** Apple Vision 中文 .accurate 模式的正常清晰截图均值在 0.40–0.65，仅拦截明显模糊/乱码图（< 0.35）。 */
const PURE_TEXT_MIN_MEAN_CONFIDENCE = 0.35;
/** 混合图辅助 OCR 的最小有效字数（低于此视为小水印，不给辅助文字）。 */
export const SUPPLEMENT_MIN_CLEANED_CHARS = 20;
/** 混合图辅助 OCR 的最小平均置信度。 */
export const SUPPLEMENT_MIN_MEAN_CONFIDENCE = 0.35;
/** 单张混合图辅助 OCR 文字的码点上限。 */
export const SUPPLEMENT_TEXT_MAX_CODE_POINTS = 600;

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_SKIP_ENTRIES = 1024;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_QUEUE = 16;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 2000;

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function parseOcrRawResult(value: unknown): OcrRawResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.text !== "string") return undefined;
  if (!Array.isArray(obj.lines) || obj.lines.length > MAX_LINES) return undefined;
  if (!obj.lines.every((l) => typeof l === "string")) return undefined;
  if (!isFiniteNonNeg(obj.charCount)) return undefined;
  if (!isFiniteNonNeg(obj.lineCount)) return undefined;
  if (!isFiniteNonNeg(obj.width) || obj.width <= 0) return undefined;
  if (!isFiniteNonNeg(obj.height) || obj.height <= 0) return undefined;
  if (!isFiniteNonNeg(obj.textCoverage) || obj.textCoverage > 1.5) return undefined;
  if (!isFiniteNonNeg(obj.meanConfidence) || obj.meanConfidence > 1.0) return undefined;
  if (!isFiniteNonNeg(obj.lowConfidenceRatio) || obj.lowConfidenceRatio > 1.0) return undefined;
  if (!isFiniteNonNeg(obj.faceCount)) return undefined;
  if (!isFiniteNonNeg(obj.nonTextVisualRatio) || obj.nonTextVisualRatio > 1.0) return undefined;
  if (obj.durationMs !== undefined && !isFiniteNonNeg(obj.durationMs)) return undefined;

  return {
    text: obj.text,
    lines: obj.lines,
    charCount: obj.charCount,
    lineCount: obj.lineCount,
    width: obj.width,
    height: obj.height,
    textCoverage: obj.textCoverage,
    meanConfidence: obj.meanConfidence,
    lowConfidenceRatio: obj.lowConfidenceRatio,
    faceCount: obj.faceCount,
    nonTextVisualRatio: obj.nonTextVisualRatio,
    ...(obj.durationMs !== undefined ? { durationMs: obj.durationMs } : {}),
  };
}

function truncateCodePoints(text: string, maxCodePoints: number): { text: string; truncated: boolean } {
  const chars = [...text];
  if (chars.length <= maxCodePoints) return { text, truncated: false };
  return { text: chars.slice(0, maxCodePoints).join(""), truncated: true };
}

function countNonWhitespaceCodePoints(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (!/\s/.test(ch)) count++;
  }
  return count;
}

/**
 * 清洗单行 OCR 原文。`truncated` 保留逐行 LINE_CLEAN_MAX 的截断信号：
 * sanitizeExternalText 会把超长行静默钳到 600 码点，若不留标记，单行 601 码点会被误判成「未截断」。
 */
function cleanOcrLine(line: string): { text: string; truncated: boolean } {
  const truncated = [...line].length > LINE_CLEAN_MAX;
  const text = neutralizeControlTags(
    neutralizeSpoofedHostTags(sanitizeExternalText(line, { maxLen: LINE_CLEAN_MAX })),
  ).trim();
  return { text, truncated };
}

export function classifyOcrResult(raw: OcrRawResult): OcrClassification {
  const sourceLines = raw.lines.length > 0 ? raw.lines : raw.text.split(/\r?\n/);
  const cleanedLines: string[] = [];
  let lineClamped = false;
  for (const line of sourceLines) {
    const cleaned = cleanOcrLine(line);
    if (cleaned.truncated) lineClamped = true;
    if (cleaned.text.length > 0) cleanedLines.push(cleaned.text);
  }

  const joined = cleanedLines.join("\n");
  const cleanedCharCount = countNonWhitespaceCodePoints(joined);
  const { text: inlineText, truncated } = truncateCodePoints(joined, INLINE_TEXT_MAX_CODE_POINTS);

  let routerExcerpt: string | undefined;
  if (cleanedCharCount >= ROUTER_MIN_CLEANED_CHARS) {
    const singleLine = cleanedLines.join(" ").replace(/\s+/g, " ").trim();
    routerExcerpt = truncateCodePoints(singleLine, ROUTER_EXCERPT_MAX_CODE_POINTS).text;
  }

  const aspect = raw.height / Math.max(1, raw.width);
  const effectiveLines = Math.max(raw.lineCount, cleanedLines.length);
  const meetsStandard =
    cleanedCharCount >= PURE_TEXT_MIN_CLEANED_CHARS &&
    effectiveLines >= PURE_TEXT_MIN_LINES &&
    raw.textCoverage >= PURE_TEXT_MIN_COVERAGE &&
    raw.nonTextVisualRatio <= PURE_TEXT_MAX_NON_TEXT_RATIO;
  const meetsTall =
    aspect >= TALL_RATIO &&
    cleanedCharCount >= TALL_MIN_CLEANED_CHARS &&
    effectiveLines >= TALL_MIN_LINES &&
    raw.nonTextVisualRatio <= TALL_MAX_NON_TEXT_RATIO;

  const pureText =
    (meetsStandard || meetsTall) &&
    raw.faceCount === 0 &&
    raw.meanConfidence >= PURE_TEXT_MIN_MEAN_CONFIDENCE;

  // 混合图（含有人脸的配图）给一份有界辅助文字：只看图容易漏小字，但绝不替代压缩图本身。
  let supplementText: string | undefined;
  let supplementTruncated = false;
  if (
    !pureText &&
    cleanedCharCount >= SUPPLEMENT_MIN_CLEANED_CHARS &&
    raw.meanConfidence >= SUPPLEMENT_MIN_MEAN_CONFIDENCE
  ) {
    const clipped = truncateCodePoints(joined, SUPPLEMENT_TEXT_MAX_CODE_POINTS);
    if (clipped.text.length > 0) {
      supplementText = clipped.text;
      supplementTruncated = lineClamped || clipped.truncated;
    }
  }

  return {
    ...(routerExcerpt !== undefined ? { routerExcerpt } : {}),
    ...(supplementText !== undefined ? { supplementText, supplementTruncated } : {}),
    pureText,
    inlineText,
    truncated,
    cleanedCharCount,
    lineCount: cleanedLines.length,
    meanConfidence: raw.meanConfidence,
  };
}

function normalizeSkipKey(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isGifPath(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".gif";
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string | undefined> {
  const lenHdr = res.headers.get("content-length");
  if (lenHdr !== null) {
    const parsed = Number(lenHdr);
    if (Number.isFinite(parsed) && parsed > maxBytes) return undefined;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : undefined;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function waitWithTimeoutAndSignal<T>(
  promise: Promise<T>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  if (waitMs <= 0) return Promise.resolve(undefined);

  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), waitMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (v) => finish(v),
      () => finish(undefined),
    );
  });
}

export function createOcrCache(deps: {
  readonly url?: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxEntries?: number;
  readonly maxSkipEntries?: number;
  readonly maxConcurrency?: number;
  readonly maxQueue?: number;
  readonly maxFileBytes?: number;
  readonly maxResponseBytes?: number;
  readonly defaultTimeoutMs?: number;
}): OcrCache {
  const baseUrl = (deps.url ?? "").trim().replace(/\/+$/, "");
  const token = (deps.token ?? "").trim();
  const enabled = baseUrl.length > 0 && token.length > 0;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxEntries = deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxSkipEntries = deps.maxSkipEntries ?? DEFAULT_MAX_SKIP_ENTRIES;
  const maxConcurrency = Math.max(1, deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
  const maxQueue = Math.max(0, deps.maxQueue ?? DEFAULT_MAX_QUEUE);
  const maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  const cache = new Map<string, OcrClassification>();
  const skipSet = new Map<string, true>();
  const inflight = new Map<string, Promise<OcrClassification | undefined>>();
  const inflightByPath = new Map<string, Promise<OcrClassification | undefined>>();
  const queue: Array<() => void> = [];
  let active = 0;

  const endpoint = `${baseUrl}/ocr`;

  const pump = () => {
    while (active < maxConcurrency && queue.length > 0) {
      const next = queue.shift();
      if (next) next();
    }
  };

  const resolveKey = async (filePath: string): Promise<{ key: string; real: string; size: number } | undefined> => {
    if (!filePath || isGifPath(filePath)) return undefined;
    if (skipSet.has(filePath)) return undefined;
    try {
      const real = await realpath(filePath);
      if (skipSet.has(real) || isGifPath(real)) return undefined;
      const st = await stat(real);
      if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) return undefined;
      return { key: `${real}:${st.size}:${st.mtimeMs}`, real, size: st.size };
    } catch {
      return undefined;
    }
  };

  const runJob = async (key: string, real: string): Promise<OcrClassification | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), defaultTimeoutMs);
    try {
      const data = await readFile(real);
      if (data.byteLength <= 0 || data.byteLength > maxFileBytes) return undefined;
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.byteLength),
        },
        body: data,
        signal: controller.signal,
      });
      if (!res.ok) return undefined;
      const bodyText = await readResponseTextBounded(res, maxResponseBytes);
      if (!bodyText) return undefined;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(bodyText);
      } catch {
        return undefined;
      }
      const raw = parseOcrRawResult(parsedJson);
      if (!raw) return undefined;
      const classified = classifyOcrResult(raw);
      touchLru(cache, key, classified, maxEntries);
      return classified;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  const enqueue = (key: string, real: string): Promise<OcrClassification | undefined> | undefined => {
    const existing = inflight.get(key);
    if (existing) return existing;

    if (active >= maxConcurrency && queue.length >= maxQueue) {
      return undefined;
    }

    let resolveOuter!: (v: OcrClassification | undefined) => void;
    const promise = new Promise<OcrClassification | undefined>((resolve) => {
      resolveOuter = resolve;
    });
    inflight.set(key, promise);

    const task = () => {
      active++;
      void runJob(key, real)
        .then(resolveOuter, () => resolveOuter(undefined))
        .finally(() => {
          active--;
          inflight.delete(key);
          pump();
        });
    };

    if (active < maxConcurrency) {
      task();
    } else {
      queue.push(task);
    }
    return promise;
  };

  const lookupCachedSync = (filePath: string): OcrClassification | undefined => {
    if (!filePath || isGifPath(filePath)) return undefined;
    if (skipSet.has(filePath)) return undefined;
    const real = normalizeSkipKey(filePath);
    if (skipSet.has(real) || isGifPath(real)) return undefined;
    for (const [key, value] of cache) {
      if (key.startsWith(`${real}:`)) {
        touchLru(cache, key, value, maxEntries);
        return value;
      }
    }
    return undefined;
  };

  return {
    enabled,
    markSkip(filePath: string): void {
      if (!filePath) return;
      const key = normalizeSkipKey(filePath);
      touchLru(skipSet, key, true, maxSkipEntries);
    },
    isSkipped(filePath: string): boolean {
      if (!filePath) return false;
      if (isGifPath(filePath)) return true;
      const key = normalizeSkipKey(filePath);
      return skipSet.has(filePath) || skipSet.has(key) || isGifPath(key);
    },
    prewarm(filePath: string): void {
      if (!enabled || !filePath || isGifPath(filePath)) return;
      if (skipSet.has(filePath) || inflightByPath.has(filePath)) return;
      const p = resolveKey(filePath)
        .then((resolved) => {
          if (!resolved) return undefined;
          const cached = cache.get(resolved.key);
          if (cached) return cached;
          return enqueue(resolved.key, resolved.real);
        })
        .catch(() => undefined)
        .finally(() => {
          inflightByPath.delete(filePath);
        });
      inflightByPath.set(filePath, p);
    },
    async get(
      filePath: string,
      opts?: { readonly waitMs?: number; readonly onDemand?: boolean; readonly signal?: AbortSignal },
    ): Promise<OcrClassification | undefined> {
      if (!enabled || !filePath || isGifPath(filePath)) return undefined;
      if (skipSet.has(filePath)) return undefined;
      const waitMs = opts?.waitMs ?? 0;
      const onDemand = opts?.onDemand ?? false;

      if (waitMs <= 0 && !onDemand) {
        return lookupCachedSync(filePath);
      }

      const byPath = inflightByPath.get(filePath);
      if (byPath) {
        return waitWithTimeoutAndSignal(byPath, waitMs, opts?.signal);
      }

      const resolved = await resolveKey(filePath);
      if (!resolved) return undefined;

      const hit = cache.get(resolved.key);
      if (hit) {
        touchLru(cache, resolved.key, hit, maxEntries);
        return hit;
      }

      let pending = inflight.get(resolved.key);
      if (!pending && onDemand) {
        pending = enqueue(resolved.key, resolved.real);
      }
      if (!pending) return undefined;
      return waitWithTimeoutAndSignal(pending, waitMs, opts?.signal);
    },
    stats() {
      return {
        size: cache.size,
        inflight: inflight.size,
        queued: queue.length,
        skipped: skipSet.size,
      };
    },
  };
}
