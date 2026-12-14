/**
 * 通用模型兜底链、错误分类与进程级共享熔断器。
 *
 * 所有 LLM 角色（main / vision / drawer / browser）共享同一个进程级熔断实例：
 *   - 熔断键为 `${provider}/${modelId}`；同一本地或网关服务被多角色引用时，一次硬失败即可全链路共享熔断状态；
 *   - 硬不可用（连接拒绝 / DNS / 首包超时 / 502-504 / 520-524 / 401-403 / 欠费）1 次即打开熔断；
 *   - 瞬态异常（429 / 1302 / 500 / 501 / 505 / overloaded / 流中中断 / 一般 model_error）连续失败达阈值打开熔断；
 *   - 内容审核与能力不匹配走当次兜底但不熔断健康服务；
 *   - 冷却到期后通过单探针租约只放行 1 个请求试探主模型，租约在 finally 释放防死锁；
 *   - 全链熔断时按 openUntil 最早顺序降级尝试，绝不全部拒发。
 */
import type { FallbackModelRole } from "./config.ts";

export const DEFAULT_FALLBACK_COOLDOWN_MS = 180_000;
export const DEFAULT_FALLBACK_FAILURE_THRESHOLD = 2;

export type FallbackTripWeight = "immediate" | "normal" | "none";

export interface FallbackErrorClassification {
  readonly failover: boolean;
  readonly tripWeight: FallbackTripWeight;
  readonly kind:
    | "aborted"
    | "unavailable"
    | "rate_limited"
    | "content_filtered"
    | "capability_mismatch"
    | "context_overflow"
    | "upstream"
    | "non_retryable";
}

export interface FallbackModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export interface SelectedCandidate<T> {
  readonly candidate: T;
  readonly isFallback: boolean;
  readonly isHalfOpenProbe: boolean;
  readonly releaseProbe: () => void;
}

export interface ModelCircuitBreaker {
  selectCandidates<T extends FallbackModelRef>(chain: readonly T[]): SelectedCandidate<T>[];
  peekActive<T extends FallbackModelRef>(chain: readonly T[]): T | undefined;
  recordSuccess(ref: FallbackModelRef): void;
  recordFailure(ref: FallbackModelRef, classification: FallbackErrorClassification, detail?: string): void;
  snapshot(ref: FallbackModelRef): {
    state: "closed" | "open" | "half_open";
    failures: number;
    openUntil?: number;
    probing: boolean;
  };
  reset(): void;
}

export interface RunWithModelFallbackOptions<TRef extends FallbackModelRef> {
  role: FallbackModelRole;
  candidates: readonly TRef[];
  circuit?: ModelCircuitBreaker;
  signal?: AbortSignal;
  label?: string;
  classifyError?: (err: unknown) => FallbackErrorClassification;
  onFallback?: (info: {
    from: TRef;
    to: TRef;
    reason: string;
    kind: FallbackErrorClassification["kind"];
  }) => void;
}

interface CircuitEntry {
  failures: number;
  openUntil?: number;
  probing: boolean;
  probeToken?: symbol;
}

const IMMEDIATE_STATUSES = new Set([401, 402, 403, 502, 503, 504, 520, 521, 522, 523, 524]);
const TRANSIENT_UPSTREAM_STATUSES = new Set([500, 501, 505]);
const NON_RETRYABLE_4XX_STATUSES = new Set([400, 404, 422]);

function noop(): void {}

function isTimeoutMessage(detail: string): boolean {
  return /SSE 首包无响应超时|SSE 流中断|ETIMEDOUT|timed?\s*out/i.test(detail);
}

function extractHttpStatus(detail: string): number | undefined {
  const match = /(?:^|[\s:(="'])([45]\d{2})(?=[\s:),}"']|$)/.exec(detail);
  return match ? Number(match[1]) : undefined;
}

/**
 * 统一对模型调用失败做语义分类：决定是否当轮切换兜底，以及对共享熔断器的记账权重。
 */
export function classifyFallbackError(
  detail: string,
  status?: number,
  opts?: { aborted?: boolean },
): FallbackErrorClassification {
  const timeout = isTimeoutMessage(detail);
  if (opts?.aborted && !timeout) {
    return { failover: false, tripWeight: "none", kind: "aborted" };
  }
  if (!timeout && /\b(?:aborted|AbortError)\b/i.test(detail)) {
    return { failover: false, tripWeight: "none", kind: "aborted" };
  }

  if (/context_length_exceeded|maximum context length|too many tokens/i.test(detail)) {
    return { failover: false, tripWeight: "none", kind: "context_overflow" };
  }

  if (/takes no image input|image input not supported|does not support image|vision is not supported|unsupported image/i.test(detail)) {
    return { failover: true, tripWeight: "none", kind: "capability_mismatch" };
  }

  const http = status ?? extractHttpStatus(detail);

  if (
    /"code"\s*:\s*"?1301"?/.test(detail)
    || /\bcontent_filter\b|content_management_policy/i.test(detail)
    || (http === 400 && /1301|safety|敏感/i.test(detail))
  ) {
    return { failover: true, tripWeight: "none", kind: "content_filtered" };
  }

  if (
    /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(detail)
    || /SSE 首包无响应超时/.test(detail)
    || (http !== undefined && IMMEDIATE_STATUSES.has(http))
    || /insufficient_quota|insufficient balance|余额不足/i.test(detail)
  ) {
    return { failover: true, tripWeight: "immediate", kind: "unavailable" };
  }

  if (
    /"code"\s*:\s*"?1302"?/.test(detail)
    || http === 429
    || /rate.?limit|too many requests/i.test(detail)
  ) {
    return { failover: true, tripWeight: "normal", kind: "rate_limited" };
  }

  if (
    (http !== undefined && TRANSIENT_UPSTREAM_STATUSES.has(http))
    || /overloaded|SSE 流中断/i.test(detail)
  ) {
    return { failover: true, tripWeight: "normal", kind: "upstream" };
  }

  if (http !== undefined && NON_RETRYABLE_4XX_STATUSES.has(http)) {
    return { failover: false, tripWeight: "none", kind: "non_retryable" };
  }

  return { failover: true, tripWeight: "normal", kind: "upstream" };
}

/** 进程级熔断键：同一 provider/modelId 跨角色与会话共享。 */
export function modelKey(ref: FallbackModelRef): string {
  return `${ref.provider}/${ref.modelId}`;
}

/** 构造去重保序的候选模型链（主模型在前，后续兜底去除与主模型或前项重复）。 */
export function buildCandidateChain<T extends FallbackModelRef>(
  primary: T,
  fallbacks: readonly T[] = [],
): T[] {
  const seen = new Set<string>([modelKey(primary)]);
  const out: T[] = [primary];
  for (const item of fallbacks) {
    const key = modelKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 创建进程级模型熔断器（支持可注入时钟与日志，便于确定性单测）。 */
export function createModelCircuitBreaker(opts: {
  cooldownMs?: number;
  failureThreshold?: number;
  now?: () => number;
  log?: (msg: string) => void;
} = {}): ModelCircuitBreaker {
  const cooldownMs = opts.cooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS;
  const failureThreshold = opts.failureThreshold ?? DEFAULT_FALLBACK_FAILURE_THRESHOLD;
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? ((msg: string) => console.warn(msg));
  const entries = new Map<string, CircuitEntry>();

  function getOrCreate(key: string): CircuitEntry {
    let entry = entries.get(key);
    if (!entry) {
      entry = { failures: 0, probing: false };
      entries.set(key, entry);
    }
    return entry;
  }

  function stateOf(entry: CircuitEntry | undefined, currentNow: number): "closed" | "open" | "half_open" {
    if (!entry || entry.openUntil === undefined) return "closed";
    return currentNow < entry.openUntil ? "open" : "half_open";
  }

  return {
    selectCandidates<T extends FallbackModelRef>(chain: readonly T[]): SelectedCandidate<T>[] {
      if (chain.length === 0) return [];
      const currentNow = now();
      const ready: SelectedCandidate<T>[] = [];
      const openPool: Array<{ candidate: T; index: number; openUntil: number }> = [];

      for (let i = 0; i < chain.length; i++) {
        const candidate = chain[i]!;
        const isFallback = i > 0;
        const entry = entries.get(modelKey(candidate));
        const st = stateOf(entry, currentNow);
        if (st === "closed") {
          ready.push({ candidate, isFallback, isHalfOpenProbe: false, releaseProbe: noop });
          continue;
        }
        if (st === "half_open" && entry && !entry.probing) {
          const token = Symbol("half-open-probe");
          entry.probing = true;
          entry.probeToken = token;
          let released = false;
          const releaseProbe = () => {
            if (released) return;
            released = true;
            if (entry.probeToken === token) {
              entry.probing = false;
              entry.probeToken = undefined;
            }
          };
          ready.push({ candidate, isFallback, isHalfOpenProbe: true, releaseProbe });
          continue;
        }
        openPool.push({ candidate, index: i, openUntil: entry?.openUntil ?? currentNow });
      }

      if (ready.length > 0) return ready;

      openPool.sort((a, b) => (a.openUntil - b.openUntil) || (a.index - b.index));
      return openPool.map(({ candidate, index }) => ({
        candidate,
        isFallback: index > 0,
        isHalfOpenProbe: false,
        releaseProbe: noop,
      }));
    },

    peekActive<T extends FallbackModelRef>(chain: readonly T[]): T | undefined {
      if (chain.length === 0) return undefined;
      const currentNow = now();
      let earliestOpen: { candidate: T; openUntil: number } | undefined;

      for (const candidate of chain) {
        const entry = entries.get(modelKey(candidate));
        const st = stateOf(entry, currentNow);
        if (st === "closed") return candidate;
        if (st === "half_open" && entry && !entry.probing) return candidate;
        const openUntil = entry?.openUntil ?? currentNow;
        if (!earliestOpen || openUntil < earliestOpen.openUntil) {
          earliestOpen = { candidate, openUntil };
        }
      }
      return earliestOpen?.candidate;
    },

    recordSuccess(ref: FallbackModelRef): void {
      const key = modelKey(ref);
      const entry = entries.get(key);
      if (!entry) return;
      const wasTripped = entry.openUntil !== undefined;
      entry.failures = 0;
      entry.openUntil = undefined;
      entry.probing = false;
      entry.probeToken = undefined;
      if (wasTripped) {
        log(`[鱼缸] 模型熔断恢复 ${key} -> closed`);
      }
    },

    recordFailure(ref: FallbackModelRef, classification: FallbackErrorClassification): void {
      if (classification.tripWeight === "none") return;
      const key = modelKey(ref);
      const entry = getOrCreate(key);
      const currentNow = now();
      const prevState = stateOf(entry, currentNow);

      entry.probing = false;
      entry.probeToken = undefined;

      if (classification.tripWeight === "immediate") {
        entry.failures = Math.max(entry.failures + 1, failureThreshold);
        entry.openUntil = currentNow + cooldownMs;
        if (prevState !== "open") {
          log(`[鱼缸] 模型熔断打开 ${key}（${classification.kind}，冷却 ${Math.round(cooldownMs / 1000)}s）`);
        }
        return;
      }

      if (prevState === "half_open") {
        entry.failures = Math.max(entry.failures + 1, failureThreshold);
        entry.openUntil = currentNow + cooldownMs;
        log(`[鱼缸] 模型探活失败，重新熔断 ${key}（${classification.kind}，冷却 ${Math.round(cooldownMs / 1000)}s）`);
        return;
      }

      entry.failures += 1;
      if (entry.failures >= failureThreshold) {
        entry.openUntil = currentNow + cooldownMs;
        if (prevState !== "open") {
          log(`[鱼缸] 模型熔断打开 ${key}（${classification.kind}，连续失败 ${entry.failures} 次，冷却 ${Math.round(cooldownMs / 1000)}s）`);
        }
      }
    },

    snapshot(ref: FallbackModelRef) {
      const entry = entries.get(modelKey(ref));
      const currentNow = now();
      return {
        state: stateOf(entry, currentNow),
        failures: entry?.failures ?? 0,
        ...(entry?.openUntil !== undefined ? { openUntil: entry.openUntil } : {}),
        probing: entry?.probing ?? false,
      };
    },

    reset(): void {
      entries.clear();
    },
  };
}

function defaultClassifyError(err: unknown, signal?: AbortSignal): FallbackErrorClassification {
  const detail = err instanceof Error ? err.message : String(err);
  const status = typeof (err as { status?: unknown } | null)?.status === "number"
    ? (err as { status: number }).status
    : undefined;
  const aborted = Boolean(signal?.aborted || (err instanceof Error && err.name === "AbortError"));
  return classifyFallbackError(detail, status, { aborted });
}

/**
 * 在候选模型链上按熔断状态依次尝试执行：成功即重置健康状态，失败按分类决定熔断记账与是否切换兜底。
 */
export async function runWithModelFallback<T, TRef extends FallbackModelRef>(
  options: RunWithModelFallbackOptions<TRef>,
  attempt: (ref: TRef, meta: { index: number; isFallback: boolean; isHalfOpenProbe: boolean }) => Promise<T>,
): Promise<{ value: T; model: TRef; usedFallback: boolean }> {
  if (options.signal?.aborted) {
    const abortErr = new Error(`${options.label ?? options.role} aborted`);
    abortErr.name = "AbortError";
    throw abortErr;
  }
  const [first, ...rest] = options.candidates;
  if (!first) {
    throw new Error(`${options.label ?? options.role}: 缺少可用候选模型`);
  }
  const chain = buildCandidateChain(first, rest);
  const selected = options.circuit
    ? options.circuit.selectCandidates(chain)
    : chain.map((candidate, idx) => ({
        candidate,
        isFallback: idx > 0,
        isHalfOpenProbe: false,
        releaseProbe: noop,
      }));

  try {
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i]!;
      try {
        if (options.signal?.aborted) {
          const abortErr = new Error(`${options.label ?? options.role} aborted`);
          abortErr.name = "AbortError";
          throw abortErr;
        }
        const value = await attempt(item.candidate, {
          index: i,
          isFallback: item.isFallback,
          isHalfOpenProbe: item.isHalfOpenProbe,
        });
        options.circuit?.recordSuccess(item.candidate);
        return { value, model: item.candidate, usedFallback: item.isFallback };
      } catch (err) {
        const classification = options.classifyError
          ? options.classifyError(err)
          : defaultClassifyError(err, options.signal);
        options.circuit?.recordFailure(item.candidate, classification);
        const next = selected[i + 1];
        if (!classification.failover || !next || options.signal?.aborted) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        options.onFallback?.({
          from: item.candidate,
          to: next.candidate,
          reason: detail,
          kind: classification.kind,
        });
        console.warn(
          `[鱼缸] ${options.label ?? options.role} 降级 ${modelKey(item.candidate)} -> ${modelKey(next.candidate)}（${classification.kind}）`,
        );
      } finally {
        item.releaseProbe();
      }
    }
  } finally {
    // 提前成功返回、不可切换抛错或取消退出时，确保所有剩余候选的半开探针租约全部释放（幂等）
    for (const item of selected) item.releaseProbe();
  }

  throw new Error(`${options.label ?? options.role}: 全部候选模型尝试失败`);
}
