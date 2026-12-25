export const CODING_DEFAULT_COOLDOWN_SECONDS = 30;
export const CODING_COOLDOWN_MIN_SECONDS = 0;
export const CODING_COOLDOWN_MAX_SECONDS = 600;
export const CODING_DEFAULT_IDLE_RESET_MINUTES = 30;
export const CODING_IDLE_RESET_MIN_MINUTES = 5;
export const CODING_IDLE_RESET_MAX_MINUTES = 240;
export const CODING_DEFAULT_THEME = "dark" as const;
export const CODING_OBSERVATION_MAX_CODEPOINTS = 16_000;

export const CODING_USAGE_TEXT =
  "用法：/coding <问题或代码>（或 /coding new 重置会话）。也可以引用消息或附带图片（如报错截图）再发 /coding 让它分析。";
export const CODING_RESET_TEXT = "已重置本会话的 /coding 上下文，下一条从全新会话开始。";
export const CODING_DISABLED_TEXT = "/coding 直通助手已关闭，暂不可用。";
export const CODING_BUSY_TEXT = "这个会话的 /coding 还在跑，等它回完再发。";
export const CODING_EMPTY_OUTPUT_TEXT = "这次 /coding 没有拿到可发送的回答，换个问法再试。";

export const CODING_STATUS_EMOJI = {
  thinking: "托腮",
  tooling: "闪电",
  rendering: "茶",
  done: "OK",
  error: "晕",
} as const;
export type CodingStatusPhase = keyof typeof CODING_STATUS_EMOJI;

export const CODING_FAILURE_REASONS = {
  timeout: "超时了，没跑完",
  max_steps: "步数超限，问题太复杂",
  aborted: "被中止了",
  no_model: "没有可用的模型",
  internal: "出了点问题",
} as const;
export type CodingFailureCode = keyof typeof CODING_FAILURE_REASONS;

export const CODING_IDEMPOTENCY_SUFFIXES = {
  lead: "-lead",
  card: "-card",
  text: "-text",
} as const;
export type CodingDeliveryPart = keyof typeof CODING_IDEMPOTENCY_SUFFIXES;

export interface CodingConfig {
  readonly enabled: boolean;
  readonly cooldownSeconds: number;
  readonly idleResetMinutes: number;
  readonly defaultTheme: "light" | "dark";
}

export type ParsedCodingCommand =
  | { readonly kind: "usage" }
  | { readonly kind: "reset" }
  | { readonly kind: "prompt"; readonly prompt: string };

export interface CodingAccessInput {
  readonly platform: string;
  readonly chatKind: "group" | "private";
  readonly groupId?: string;
  readonly isMaster: boolean;
  readonly allowedGroups: readonly string[];
}

export type CodingAccessDecision =
  | {
      readonly action: "allow";
      readonly exemptCooldown: boolean;
      readonly nextCooldownUntilMs: number;
    }
  | { readonly action: "silent" }
  | {
      readonly action: "reply";
      readonly code: "disabled" | "busy" | "cooldown";
      readonly text: string;
    };

const LEADING_PREFIX_RE = /^(?:\s+|@[^\s@]+\s*|\[图片[^\]]*\]\s*|\[CQ:image,[^\]]*\]\s*)+/i;
const CODING_CMD_RE = /^\/coding(?:\s+([\s\S]*)|$)/i;
const RESET_ARG_RE = /^(?:new|reset)$/i;

function stripInvisibleControls(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isC0Control = code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    const isInvisible =
      isC0Control ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff;
    if (!isInvisible) {
      out += ch;
    }
  }
  return out;
}

const SECRET_RULES: readonly { readonly re: RegExp; readonly replacement: string }[] = [
  { re: /\bsk-[A-Za-z0-9_-]{8,}/g, replacement: "[REDACTED]" },
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{10,}/gi, replacement: "Bearer [REDACTED]" },
  { re: /\bey[A-Za-z0-9._-]{10,}/g, replacement: "[REDACTED]" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, replacement: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: "[REDACTED]" },
  {
    re: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[=:]\s*["']?)[^\s"'`,;]{6,}/gi,
    replacement: "$1[REDACTED]",
  },
];

function stripLeadingPrefixes(rawText: string): string {
  return rawText.replace(LEADING_PREFIX_RE, "");
}

function redactSecrets(text: string): string {
  let out = text;
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.re, rule.replacement);
  }
  return out;
}

export function parseCodingCommand(rawText: string): ParsedCodingCommand | null {
  const cleaned = stripLeadingPrefixes(rawText).trimStart();
  const match = CODING_CMD_RE.exec(cleaned);
  if (!match) {
    return null;
  }
  const arg = (match[1] ?? "").trim();
  const argWithoutImgs = arg.replace(/\[图片[^\]]*\]/g, "").trim();
  if (argWithoutImgs.length === 0) {
    return { kind: "usage" };
  }
  if (RESET_ARG_RE.test(arg)) {
    return { kind: "reset" };
  }
  return { kind: "prompt", prompt: arg };
}

export function evaluateCodingAccess(
  input: CodingAccessInput,
  config: CodingConfig,
  nowMs: number,
  cooldownUntilMs: number,
  inFlight: boolean,
): CodingAccessDecision {
  if (!input.isMaster) {
    if (input.platform !== "qq" || input.chatKind !== "group") {
      return { action: "silent" };
    }
    if (!input.groupId || !input.allowedGroups.includes(input.groupId)) {
      return { action: "silent" };
    }
  }

  if (!config.enabled) {
    return { action: "reply", code: "disabled", text: CODING_DISABLED_TEXT };
  }

  if (inFlight) {
    return { action: "reply", code: "busy", text: CODING_BUSY_TEXT };
  }

  if (!input.isMaster && cooldownUntilMs > nowMs) {
    const remainingSeconds = Math.ceil((cooldownUntilMs - nowMs) / 1000);
    return {
      action: "reply",
      code: "cooldown",
      text: `/coding 太频繁了，${remainingSeconds} 秒后再试。`,
    };
  }

  const nextCooldownUntilMs = input.isMaster
    ? cooldownUntilMs
    : nowMs + config.cooldownSeconds * 1000;

  return {
    action: "allow",
    exemptCooldown: input.isMaster,
    nextCooldownUntilMs,
  };
}

export function shouldIdleReset(
  lastActiveMs: number,
  nowMs: number,
  idleResetMinutes: number,
): boolean {
  if (!Number.isFinite(lastActiveMs) || lastActiveMs <= 0) {
    return true;
  }
  return nowMs - lastActiveMs >= Math.max(0, idleResetMinutes) * 60_000;
}

export function scrubCodingObservation(text: string): string {
  const withoutControls = stripInvisibleControls(text);
  const scrubbedBefore = redactSecrets(withoutControls);
  const chars = Array.from(scrubbedBefore);
  const truncated =
    chars.length > CODING_OBSERVATION_MAX_CODEPOINTS
      ? chars.slice(0, CODING_OBSERVATION_MAX_CODEPOINTS).join("")
      : scrubbedBefore;
  return redactSecrets(truncated);
}

export function formatCodingFailure(code: CodingFailureCode): string {
  return `/coding 没跑成：${CODING_FAILURE_REASONS[code]}`;
}

export function makeCodingIdempotencyKey(baseKey: string, part: CodingDeliveryPart): string {
  return `${baseKey}${CODING_IDEMPOTENCY_SUFFIXES[part]}`;
}
