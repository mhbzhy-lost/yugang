import type { ModelRef, ModelRole, ModelsConfig } from "./models_config.ts";

export type ModelErrorKind = "no_switch" | "switch_only" | "hard_trip" | "transient_trip";

export interface ModelErrorInfo {
  kind: ModelErrorKind;
  reason: string;
}

export interface CircuitStateSnapshot {
  state: "closed" | "open" | "half_open";
  openUntilMs: number;
  consecutiveFailures: number;
  probeInFlight: boolean;
}

export interface RecordResult {
  tripped: boolean;
  recovered: boolean;
  log?: string;
}

export const CIRCUIT_COOLDOWN_MS = 180_000;
export const TRANSIENT_TRIP_THRESHOLD = 2;

const HARD_STATUS_CODES = new Set([
  401, 402, 403, 404, 422, 502, 503, 504, 520, 521, 522, 523, 524,
]);
const TRANSIENT_STATUS_CODES = new Set([429, 500, 501, 505]);

const CANCEL_RE = /abort|cancel(l?ed)?|调用方取消|已取消/i;
const CONTEXT_OVERFLOW_RE =
  /context[_\s-]?(length|window)|too many tokens|prompt is too long|maximum context|上下文溢出|超过上下文/i;
const IMAGE_CAPABILITY_RE =
  /does not support image|image not supported|unsupported image|vision not supported|invalid image|multimodal|图片能力|不支持图片/i;
const CONTENT_FILTER_RE = /1301|content[_\s-]?filter|safety|moderation|内容审核|敏感内容|内容安全/i;
const HARD_NET_RE =
  /econnrefused|econnreset|enotfound|ehostunreach|enetunreach|etimedout|fetch failed|socket hang up|connection refused|unreachable|dns|timeout|timed out|sse 首包无响应|first byte|headers timeout|连接拒绝|不可达|连接重置|超时/i;
const HARD_QUOTA_RE = /insufficient_quota|余额不足|quota exceeded|credit balance|payment required/i;
const TRANSIENT_RE = /1302|rate[_\s-]?limit|overloaded|stream interrupted|sse.*中断|流中断/i;

function extractStatusAndMessage(err: unknown): { status?: number; name: string; message: string } {
  if (typeof err === "string") {
    const m = /\b([45]\d{2})\b/.exec(err);
    const status = m?.[1] ? Number.parseInt(m[1], 10) : undefined;
    return status !== undefined ? { status, name: "", message: err } : { name: "", message: err };
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    const message = typeof rec.message === "string" ? rec.message : String(err);
    let status: number | undefined;
    if (typeof rec.status === "number") status = rec.status;
    else if (typeof rec.statusCode === "number") status = rec.statusCode;
    else {
      const m = /\b([45]\d{2})\b/.exec(message);
      if (m?.[1]) status = Number.parseInt(m[1], 10);
    }
    const code = typeof rec.code === "string" ? ` ${rec.code}` : "";
    const fullMsg = `${message}${code}`;
    return status !== undefined ? { status, name, message: fullMsg } : { name, message: fullMsg };
  }
  return { name: "", message: String(err) };
}

export function classifyModelError(err: unknown): ModelErrorInfo {
  const { status, name, message } = extractStatusAndMessage(err);
  const is5xx = status !== undefined && status >= 500 && status <= 599;

  if (!is5xx && (name === "AbortError" || CANCEL_RE.test(message))) {
    return { kind: "no_switch", reason: "调用方取消" };
  }
  if (CONTEXT_OVERFLOW_RE.test(message)) {
    return { kind: "no_switch", reason: "上下文溢出" };
  }
  if (IMAGE_CAPABILITY_RE.test(message)) {
    return { kind: "switch_only", reason: "图片能力不匹配" };
  }
  if (CONTENT_FILTER_RE.test(message) || (status === 400 && /safety/i.test(message))) {
    return { kind: "switch_only", reason: "内容审核" };
  }
  if (status === 400) {
    return { kind: "no_switch", reason: "400 参数非法" };
  }
  if (status !== undefined && HARD_STATUS_CODES.has(status)) {
    return { kind: "hard_trip", reason: `HTTP ${status}` };
  }
  if (HARD_QUOTA_RE.test(message)) {
    return { kind: "hard_trip", reason: "额度不足" };
  }
  if (HARD_NET_RE.test(message)) {
    return { kind: "hard_trip", reason: "网络或超时错误" };
  }
  if (status !== undefined && TRANSIENT_STATUS_CODES.has(status)) {
    return { kind: "transient_trip", reason: `HTTP ${status}` };
  }
  if (TRANSIENT_RE.test(message)) {
    return { kind: "transient_trip", reason: "瞬态限流或流中断" };
  }
  return { kind: "transient_trip", reason: "未知错误" };
}

export function modelKey(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}

export class CircuitBreakerRegistry {
  private readonly states = new Map<string, CircuitStateSnapshot>();
  private readonly cooldownMs: number;
  private readonly transientThreshold: number;

  constructor(cooldownMs = CIRCUIT_COOLDOWN_MS, transientThreshold = TRANSIENT_TRIP_THRESHOLD) {
    this.cooldownMs = cooldownMs;
    this.transientThreshold = transientThreshold;
  }

  getState(key: string): CircuitStateSnapshot {
    const existing = this.states.get(key);
    if (existing) return { ...existing };
    return { state: "closed", openUntilMs: 0, consecutiveFailures: 0, probeInFlight: false };
  }

  private getOrCreate(key: string): CircuitStateSnapshot {
    let entry = this.states.get(key);
    if (!entry) {
      entry = { state: "closed", openUntilMs: 0, consecutiveFailures: 0, probeInFlight: false };
      this.states.set(key, entry);
    }
    return entry;
  }

  canAttempt(key: string, nowMs: number): boolean {
    const entry = this.getOrCreate(key);
    if (entry.state === "closed") return true;
    if (entry.state === "open") {
      if (nowMs < entry.openUntilMs) return false;
      entry.state = "half_open";
      entry.probeInFlight = true;
      return true;
    }
    if (entry.probeInFlight) return false;
    entry.probeInFlight = true;
    return true;
  }

  recordSuccess(key: string): RecordResult {
    const entry = this.getOrCreate(key);
    const wasOpen = entry.state === "open" || entry.state === "half_open";
    entry.state = "closed";
    entry.openUntilMs = 0;
    entry.consecutiveFailures = 0;
    entry.probeInFlight = false;
    if (wasOpen) {
      return { tripped: false, recovered: true, log: `[鱼缸] 模型熔断恢复 ${key}` };
    }
    return { tripped: false, recovered: false };
  }

  recordFailure(key: string, kind: ModelErrorKind, nowMs: number): RecordResult {
    const entry = this.getOrCreate(key);
    if (kind === "no_switch" || kind === "switch_only") {
      entry.probeInFlight = false;
      return { tripped: false, recovered: false };
    }
    const cooldownSec = Math.round(this.cooldownMs / 1000);
    if (entry.state === "half_open") {
      entry.state = "open";
      entry.openUntilMs = nowMs + this.cooldownMs;
      entry.probeInFlight = false;
      return {
        tripped: true,
        recovered: false,
        log: `[鱼缸] 模型探活失败，重新熔断 ${key}（${kind}，冷却 ${cooldownSec}s）`,
      };
    }
    if (kind === "hard_trip") {
      entry.state = "open";
      entry.openUntilMs = nowMs + this.cooldownMs;
      entry.consecutiveFailures += 1;
      entry.probeInFlight = false;
      return {
        tripped: true,
        recovered: false,
        log: `[鱼缸] 模型熔断打开 ${key}（${kind}，冷却 ${cooldownSec}s）`,
      };
    }
    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= this.transientThreshold) {
      entry.state = "open";
      entry.openUntilMs = nowMs + this.cooldownMs;
      entry.probeInFlight = false;
      return {
        tripped: true,
        recovered: false,
        log: `[鱼缸] 模型熔断打开 ${key}（${kind}，冷却 ${cooldownSec}s）`,
      };
    }
    return { tripped: false, recovered: false };
  }

  orderCandidates(candidates: readonly ModelRef[], nowMs: number): ModelRef[] {
    const available: ModelRef[] = [];
    const cooling: { ref: ModelRef; openUntilMs: number }[] = [];
    for (const ref of candidates) {
      const entry = this.states.get(modelKey(ref));
      if (!entry || entry.state === "closed" || nowMs >= entry.openUntilMs) {
        if (entry?.state === "half_open" && entry.probeInFlight) {
          cooling.push({ ref, openUntilMs: entry.openUntilMs });
        } else {
          available.push(ref);
        }
      } else {
        cooling.push({ ref, openUntilMs: entry.openUntilMs });
      }
    }
    cooling.sort((a, b) => a.openUntilMs - b.openUntilMs);
    return [...available, ...cooling.map((item) => item.ref)];
  }
}

const DEFAULT_TO_MAIN_ROLES = new Set<ModelRole>(["vision", "drawer", "browser", "subagent"]);

export function buildCandidateChain(
  role: ModelRole,
  groupId: string | undefined,
  modelsConfig: ModelsConfig,
): ModelRef[] {
  const { models } = modelsConfig;
  const scopeKey = groupId ?? "private";
  const groupOverride = models.byGroup?.[scopeKey]?.[role];
  const primary =
    groupOverride ?? models[role] ?? (DEFAULT_TO_MAIN_ROLES.has(role) ? models.main : undefined);
  const fallbacks = models.fallbacks?.[role] ?? [];

  const seen = new Set<string>();
  const chain: ModelRef[] = [];
  const push = (ref: ModelRef | undefined): void => {
    if (!ref) return;
    const key = modelKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    chain.push(ref);
  };

  push(primary);
  for (const fb of fallbacks) push(fb);
  if (role === "vision") push(models.vision_fallback);
  return chain;
}
