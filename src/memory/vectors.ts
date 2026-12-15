/**
 * 长期记忆独立语义向量缓存层（与 var/fish.db 物理隔离）。
 *
 * 设计要点：
 * - 内容寻址键 `${kind}:${sha256(embedText).slice(0, 24)}`：不同会话同 subject 的私有事实
 *   各自独立缓存，绝不互相覆盖（thrash）或跨会话串用私有信号；
 * - 纯缓存命中零写盘：`touchedAt` 仅存内存，仅在新增向量、模型/维度切换重建或超软上限裁剪时
 *   才原子写盘（tmp + rename）；
 * - 严格 fail-open 与短超时：热路径仅使用已缓存条目向量 + 单次 query 向量（默认 1500ms），
 *   缺失条目在后台 fire-and-forget 增量补算；仅调用方外部 `signal?.aborted` 上抛 AbortError，
 *   内部超时与上游异常一律限频记账并静默降级。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { EmbeddingUnavailableError, type EmbeddingClient } from "../slang/embed.ts";
import type { MemoryCard, MemoryLore, MemoryState } from "./model.ts";

export const MEMORY_RECALL_EMBED_TIMEOUT_MS = 1_500;
export const MEMORY_VECTOR_CACHE_MAX_ITEMS = 4_000;
const BG_WARM_TIMEOUT_MS = 10_000;
const EMBED_BATCH_SIZE = 10;
const WARN_THROTTLE_MS = 10 * 60 * 1_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1_000;
const QUERY_VEC_TTL_MS = 5_000;
const QUERY_VEC_CACHE_MAX = 32;

export type MemoryVectorKind = "lore" | "card";

export interface TextVectorEntry {
  readonly id: string;
  readonly key: string;
  readonly text: string;
}

export interface MemoryVectorSnapshot {
  readonly lore: ReadonlyMap<string, readonly number[]>;
  readonly cards: ReadonlyMap<string, readonly number[]>;
}

interface VectorCacheFile {
  version: 1;
  modelId: string;
  dimensions: number;
  items: Record<string, number[]>;
}

const memoryCaches = new Map<string, VectorCacheFile>();
const touchedMaps = new Map<string, Map<string, number>>();
const vectorLocks = new Map<string, Promise<unknown>>();
const warnThrottle = new Map<string, { lastAt: number; suppressed: number }>();
let circuitStates = new WeakMap<EmbeddingClient, { failures: number; openUntil: number }>();
let queryVecCache = new WeakMap<EmbeddingClient, Map<string, { vec: Float32Array; expiresAt: number }>>();
let queryInFlight = new WeakMap<EmbeddingClient, Map<string, Promise<Float32Array | undefined>>>();

function isCircuitOpen(embedder: EmbeddingClient): boolean {
  const st = circuitStates.get(embedder);
  if (!st || st.openUntil === 0) return false;
  if (Date.now() >= st.openUntil) {
    st.openUntil = 0;
    st.failures = Math.max(0, CIRCUIT_FAILURE_THRESHOLD - 1);
    return false;
  }
  return true;
}

function recordEmbedSuccess(embedder: EmbeddingClient): void {
  circuitStates.delete(embedder);
}

function recordEmbedFailure(embedder: EmbeddingClient): void {
  const st = circuitStates.get(embedder) ?? { failures: 0, openUntil: 0 };
  st.failures += 1;
  if (st.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    st.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  }
  circuitStates.set(embedder, st);
}

function withVectorLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = vectorLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  vectorLocks.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

function logDegradedThrottled(reason: string): void {
  const now = Date.now();
  const entry = warnThrottle.get(reason);
  if (!entry || now - entry.lastAt >= WARN_THROTTLE_MS) {
    const extra = entry && entry.suppressed > 0 ? `（此前静默 ${entry.suppressed} 次）` : "";
    console.warn(`[鱼缸] 记忆语义召回降级 reason=${reason}${extra}`);
    warnThrottle.set(reason, { lastAt: now, suppressed: 0 });
  } else {
    entry.suppressed += 1;
  }
}

function classifyErrorReason(err: unknown, timedOut: boolean): string {
  if (timedOut) return "timeout";
  if (err instanceof EmbeddingUnavailableError) return err.reason;
  if (err instanceof Error && err.name === "AbortError") return "timeout";
  return "error";
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(typeof reason === "string" && reason.length > 0 ? reason : "Aborted");
  err.name = "AbortError";
  return err;
}

function roundVec(vec: Float32Array): number[] {
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.round(vec[i]! * 1e6) / 1e6;
  }
  return out;
}

export function cosineDot(a: Float32Array, b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i]! * b[i]!;
  return sum;
}

export function textContentKey(namespace: string, embedText: string): string {
  const hash = createHash("sha256").update(`${namespace}\0${embedText}`).digest("hex").slice(0, 24);
  return `${namespace}:${hash}`;
}

export function memoryContentKey(kind: MemoryVectorKind, embedText: string): string {
  return textContentKey(kind, embedText);
}

export function buildLoreEmbedText(item: MemoryLore): string {
  const keys = item.keys.map((k) => k.trim()).filter(Boolean).join(" ");
  const text = item.text.trim();
  return [keys, text].filter(Boolean).join(" ");
}

export function buildCardEmbedText(card: MemoryCard): string {
  const keys = card.keys.map((k) => k.trim()).filter(Boolean).join(" ");
  const text = card.text.trim();
  return [keys, text].filter(Boolean).join(" ");
}

function getTouchedMap(cacheKey: string): Map<string, number> {
  let map = touchedMaps.get(cacheKey);
  if (!map) {
    map = new Map<string, number>();
    touchedMaps.set(cacheKey, map);
  }
  return map;
}

function loadVectorCache(cacheKey: string, modelId: string, dimensions: number): VectorCacheFile {
  const cached = memoryCaches.get(cacheKey);
  if (cached && cached.modelId === modelId && cached.dimensions === dimensions) {
    return cached;
  }
  if (existsSync(cacheKey)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheKey, "utf8")) as Partial<VectorCacheFile>;
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.modelId === modelId &&
        parsed.dimensions === dimensions &&
        parsed.items &&
        typeof parsed.items === "object"
      ) {
        const cleanItems: Record<string, number[]> = {};
        for (const [k, v] of Object.entries(parsed.items)) {
          // 兼容旧磁盘缓存：忽略已退役的遗留 person: 向量键（不触发空写盘，下次正常写盘自然清理）
          if (k.startsWith("person:")) continue;
          if (Array.isArray(v) && v.length === dimensions && v.every((n) => typeof n === "number" && Number.isFinite(n))) {
            cleanItems[k] = v;
          }
        }
        const clean: VectorCacheFile = { version: 1, modelId, dimensions, items: cleanItems };
        memoryCaches.set(cacheKey, clean);
        return clean;
      }
    } catch {
      // 缓存损坏或格式不兼容：忽略并重建
    }
  }
  const fresh: VectorCacheFile = { version: 1, modelId, dimensions, items: {} };
  memoryCaches.set(cacheKey, fresh);
  return fresh;
}

function writeVectorCacheAtomic(cacheKey: string, data: VectorCacheFile): void {
  const tmp = `${cacheKey}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(cacheKey), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(data)}\n`);
    renameSync(tmp, cacheKey);
  } catch {
    // 落盘失败不影响当次检索（fail-open）
  } finally {
    rmSync(tmp, { force: true });
  }
}

function evictOverflow(cache: VectorCacheFile, touched: Map<string, number>): boolean {
  const keys = Object.keys(cache.items);
  if (keys.length <= MEMORY_VECTOR_CACHE_MAX_ITEMS) return false;
  const excess = keys.length - MEMORY_VECTOR_CACHE_MAX_ITEMS;
  keys.sort((a, b) => (touched.get(a) ?? 0) - (touched.get(b) ?? 0));
  for (let i = 0; i < excess; i++) {
    const k = keys[i]!;
    delete cache.items[k];
    touched.delete(k);
  }
  return true;
}

interface PendingEntry extends TextVectorEntry {
  kind: MemoryVectorKind;
}

function collectStateEntries(state: MemoryState): PendingEntry[] {
  const list: PendingEntry[] = [];
  for (const item of state.lore) {
    const text = buildLoreEmbedText(item);
    if (!text) continue;
    list.push({ kind: "lore", id: item.id, key: memoryContentKey("lore", text), text });
  }
  for (const card of state.cards) {
    const text = buildCardEmbedText(card);
    if (!text) continue;
    list.push({ kind: "card", id: card.id, key: memoryContentKey("card", text), text });
  }
  return list;
}

function buildSnapshotFromCache(
  entries: readonly PendingEntry[],
  cache: VectorCacheFile,
  touched: Map<string, number>,
  dimensions: number,
): { snapshot: MemoryVectorSnapshot; missing: PendingEntry[] } {
  const lore = new Map<string, readonly number[]>();
  const cards = new Map<string, readonly number[]>();
  const missing: PendingEntry[] = [];
  const seenMissing = new Set<string>();
  const now = Date.now();

  for (const entry of entries) {
    const vec = cache.items[entry.key];
    if (vec && vec.length === dimensions) {
      touched.set(entry.key, now);
      if (entry.kind === "lore") lore.set(entry.id, vec);
      else cards.set(entry.id, vec);
    } else if (!seenMissing.has(entry.key)) {
      seenMissing.add(entry.key);
      missing.push(entry);
    }
  }
  return { snapshot: { lore, cards }, missing };
}

async function runWithTimeout<T>(
  fn: (combinedSignal: AbortSignal) => Promise<T>,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error?: unknown }> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const ac = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => ac.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error("memory_embed_timeout"));
  }, Math.max(1, options.timeoutMs));
  try {
    const value = await fn(ac.signal);
    return { ok: true, value };
  } catch (err) {
    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    return { ok: false, timedOut, error: err };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function warmMissingEntries(
  cacheKey: string,
  missing: readonly TextVectorEntry[],
  embedder: EmbeddingClient,
  options: { signal?: AbortSignal; deadline: number },
): Promise<void> {
  await withVectorLock(cacheKey, async () => {
    const cache = loadVectorCache(cacheKey, embedder.modelId, embedder.dimensions);
    const touched = getTouchedMap(cacheKey);
    const toCompute = missing.filter((entry) => {
      const existing = cache.items[entry.key];
      return !(existing && existing.length === embedder.dimensions);
    });
    if (toCompute.length === 0) return;

    let added = false;
    for (let i = 0; i < toCompute.length; i += EMBED_BATCH_SIZE) {
      if (isCircuitOpen(embedder)) break;
      const remaining = options.deadline - Date.now();
      if (remaining <= 0) {
        logDegradedThrottled("timeout");
        recordEmbedFailure(embedder);
        break;
      }
      const batch = toCompute.slice(i, i + EMBED_BATCH_SIZE);
      const result = await runWithTimeout(
        (sig) => embedder.embedTexts(batch.map((b) => b.text), sig),
        { signal: options.signal, timeoutMs: remaining },
      );
      if (!result.ok) {
        logDegradedThrottled(classifyErrorReason(result.error, result.timedOut));
        recordEmbedFailure(embedder);
        break;
      }
      const now = Date.now();
      let dimMismatch = false;
      for (let j = 0; j < batch.length; j++) {
        const vec = result.value[j];
        if (vec && vec.length === embedder.dimensions) {
          cache.items[batch[j]!.key] = roundVec(vec);
          touched.set(batch[j]!.key, now);
          added = true;
        } else {
          dimMismatch = true;
        }
      }
      if (dimMismatch) {
        logDegradedThrottled("dimension_mismatch");
        recordEmbedFailure(embedder);
        break;
      }
      recordEmbedSuccess(embedder);
    }
    if (added) {
      evictOverflow(cache, touched);
      writeVectorCacheAtomic(cacheKey, cache);
    }
  });
}

function buildTextMapFromCache(
  entries: readonly TextVectorEntry[],
  cache: VectorCacheFile,
  touched: Map<string, number>,
  dimensions: number,
): { vectors: Map<string, readonly number[]>; missing: TextVectorEntry[] } {
  const vectors = new Map<string, readonly number[]>();
  const missing: TextVectorEntry[] = [];
  const seenMissing = new Set<string>();
  const now = Date.now();

  for (const entry of entries) {
    const vec = cache.items[entry.key];
    if (vec && vec.length === dimensions) {
      touched.set(entry.key, now);
      vectors.set(entry.id, vec);
    } else if (!seenMissing.has(entry.key)) {
      seenMissing.add(entry.key);
      missing.push(entry);
    }
  }
  return { vectors, missing };
}

/**
 * 通用文本向量读取与懒预热：
 * - 默认热路径（awaitWarm=false）：立即返回已有缓存映射，缺失条目后台 fire-and-forget 预热；
 * - awaitWarm=true（测试或显式预热）：在 timeoutMs 预算内等待补算后返回最新映射。
 */
export async function readOrWarmTextVectors(options: {
  cachePath: string;
  entries: readonly TextVectorEntry[];
  embedder: EmbeddingClient;
  signal?: AbortSignal;
  timeoutMs?: number;
  awaitWarm?: boolean;
}): Promise<ReadonlyMap<string, readonly number[]>> {
  if (options.signal?.aborted) throw toAbortError(options.signal.reason);
  const cacheKey = resolve(options.cachePath);
  const cache = loadVectorCache(cacheKey, options.embedder.modelId, options.embedder.dimensions);
  const touched = getTouchedMap(cacheKey);
  const initial = buildTextMapFromCache(options.entries, cache, touched, options.embedder.dimensions);

  if (initial.missing.length === 0) {
    return initial.vectors;
  }

  if (options.awaitWarm) {
    const budget = options.timeoutMs ?? MEMORY_RECALL_EMBED_TIMEOUT_MS;
    await warmMissingEntries(cacheKey, initial.missing, options.embedder, {
      signal: options.signal,
      deadline: Date.now() + budget,
    });
    const refreshed = loadVectorCache(cacheKey, options.embedder.modelId, options.embedder.dimensions);
    return buildTextMapFromCache(options.entries, refreshed, touched, options.embedder.dimensions).vectors;
  }

  void warmMissingEntries(cacheKey, initial.missing, options.embedder, {
    deadline: Date.now() + BG_WARM_TIMEOUT_MS,
  }).catch(() => undefined);
  return initial.vectors;
}

/**
 * 读取当前 state 已缓存的向量；若有缺失条目：
 * - 默认热路径（awaitWarm=false）：立即返回已有缓存快照，缺失条目后台 fire-and-forget 预热；
 * - awaitWarm=true（测试或显式预热）：在 timeoutMs 预算内等待补算后返回最新快照。
 */
export async function readOrWarmMemoryVectors(options: {
  cachePath: string;
  state: MemoryState;
  embedder: EmbeddingClient;
  signal?: AbortSignal;
  timeoutMs?: number;
  awaitWarm?: boolean;
}): Promise<MemoryVectorSnapshot> {
  if (options.signal?.aborted) throw toAbortError(options.signal.reason);
  const cacheKey = resolve(options.cachePath);
  const entries = collectStateEntries(options.state);
  const cache = loadVectorCache(cacheKey, options.embedder.modelId, options.embedder.dimensions);
  const touched = getTouchedMap(cacheKey);
  const initial = buildSnapshotFromCache(entries, cache, touched, options.embedder.dimensions);

  if (initial.missing.length === 0) {
    return initial.snapshot;
  }

  if (options.awaitWarm) {
    const budget = options.timeoutMs ?? MEMORY_RECALL_EMBED_TIMEOUT_MS;
    await warmMissingEntries(cacheKey, initial.missing, options.embedder, {
      signal: options.signal,
      deadline: Date.now() + budget,
    });
    const refreshed = loadVectorCache(cacheKey, options.embedder.modelId, options.embedder.dimensions);
    return buildSnapshotFromCache(entries, refreshed, touched, options.embedder.dimensions).snapshot;
  }

  // 热路径：不阻塞当轮回复，缺失条目走后台预热
  void warmMissingEntries(cacheKey, initial.missing, options.embedder, {
    deadline: Date.now() + BG_WARM_TIMEOUT_MS,
  }).catch(() => undefined);
  return initial.snapshot;
}

/** 为本轮查询文本生成归一化向量；内部超时或异常一律 fail-open 返回 undefined。 */
export async function embedRecallQuery(
  text: string,
  embedder: EmbeddingClient,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Float32Array | undefined> {
  if (options?.signal?.aborted) throw toAbortError(options.signal.reason);
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;

  const now = Date.now();
  const cachedMap = queryVecCache.get(embedder);
  const cached = cachedMap?.get(trimmed);
  if (cached) {
    if (now < cached.expiresAt) return cached.vec;
    cachedMap!.delete(trimmed);
  }

  if (isCircuitOpen(embedder)) return undefined;
  const timeoutMs = Math.max(1, options?.timeoutMs ?? MEMORY_RECALL_EMBED_TIMEOUT_MS);

  const runEmbed = async (): Promise<Float32Array | undefined> => {
    const result = await runWithTimeout(
      (sig) => embedder.embedTexts([trimmed], sig),
      { signal: options?.signal, timeoutMs },
    );
    if (!result.ok) {
      logDegradedThrottled(classifyErrorReason(result.error, result.timedOut));
      recordEmbedFailure(embedder);
      return undefined;
    }
    const vec = result.value[0];
    if (!vec || vec.length !== embedder.dimensions) {
      logDegradedThrottled("dimension_mismatch");
      recordEmbedFailure(embedder);
      return undefined;
    }
    recordEmbedSuccess(embedder);
    let map = queryVecCache.get(embedder);
    if (!map) {
      map = new Map();
      queryVecCache.set(embedder, map);
    }
    map.delete(trimmed);
    map.set(trimmed, { vec, expiresAt: Date.now() + QUERY_VEC_TTL_MS });
    while (map.size > QUERY_VEC_CACHE_MAX) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
    return vec;
  };

  if (options?.signal) {
    return runEmbed();
  }

  let inFlightMap = queryInFlight.get(embedder);
  if (!inFlightMap) {
    inFlightMap = new Map();
    queryInFlight.set(embedder, inFlightMap);
  }
  const inFlightKey = `${timeoutMs}\0${trimmed}`;
  const existing = inFlightMap.get(inFlightKey);
  if (existing) return existing;

  const promise = runEmbed().finally(() => {
    inFlightMap.delete(inFlightKey);
  });
  inFlightMap.set(inFlightKey, promise);
  return promise;
}

export function resetMemoryVectorCacheForTest(): void {
  memoryCaches.clear();
  touchedMaps.clear();
  vectorLocks.clear();
  warnThrottle.clear();
  circuitStates = new WeakMap();
  queryVecCache = new WeakMap();
  queryInFlight = new WeakMap();
}
