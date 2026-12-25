import type { VoiceEngine, VoicePersonaConfig } from "./fish_config_ext.ts";

export const ASR_MAX_SECONDS_DEFAULT = 60,
  ASR_MAX_SECONDS_MIN = 5,
  ASR_MAX_SECONDS_MAX = 300,
  ASR_RAW_MAX_BYTES = 12 * 1024 * 1024,
  ASR_INLINE_MAX_BYTES = 7 * 1024 * 1024,
  ASR_MAX_CONCURRENCY = 3,
  ASR_TOTAL_BUDGET_MS = 15_000,
  ASR_FETCH_TIMEOUT_MS = 6_000,
  ASR_MAIN_QUOTA = 2,
  ASR_QUOTE_QUOTA = 1,
  ASR_QUOTE_MAX_CODEPOINTS = 200,
  ASR_FORWARD_QUOTA = 2,
  ASR_TEXT_MAX_CHARS_DEFAULT = 500,
  ASR_FALLBACK_PLACEHOLDER = "[语音]";

export const SAY_VOICE_MAX_PLAIN_CHARS = 200,
  SAY_VOICE_MAX_RAW_CHARS = 260,
  SAY_VOICE_MAX_AUDIO_BYTES = 25 * 1024 * 1024,
  VOICE_UNAVAILABLE_REPLY = "现在还没有语音能力",
  VOICE_WITH_MEDIA_REPLY = "语音不能和图片、表情包一起发，选一个",
  VOICE_SYNTH_FAILED_REPLY = "语音没合成出来，改用文字说吧";

export type AsrScope = "main" | "quote" | "forward";

export type AsrGateInput = {
  readonly enabled: boolean;
  readonly hasModel: boolean;
  readonly hasCreds: boolean;
  readonly maxSeconds?: number;
};
export type AsrGateResult =
  | { readonly allowed: true; readonly maxSeconds: number }
  | {
      readonly allowed: false;
      readonly reason: "disabled" | "no_model" | "no_creds";
      readonly maxSeconds: number;
    };
export interface AsrFetchStep {
  readonly format: "wav" | "mp3";
  readonly timeoutMs: number;
}
export interface AsrSegmentInput {
  readonly index: number;
  readonly text?: string | null;
}
export interface SayVoiceRequest {
  readonly text: string;
  readonly hasImageOrMeme?: boolean;
  readonly audioBytes?: number;
}

export type SayVoiceValidationResult =
  | {
      readonly ok: true;
      readonly consumeQuota: true;
      readonly engine: VoiceEngine;
      readonly text: string;
      readonly plainLength: number;
      readonly rawLength: number;
      readonly speed?: number;
      readonly url?: string;
      readonly hotFix?: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly consumeQuota: false;
      readonly reason:
        | "platform_unsupported"
        | "no_voice_profile"
        | "media_conflict"
        | "empty_text"
        | "too_long"
        | "audio_too_large";
      readonly error: string;
    };

export type SandboxPathResult =
  | { readonly ok: true; readonly relPath: string }
  | { readonly ok: false; readonly reason: string };

const VOICE_TAG_RE = /\[[^[\]]*\]|（[^（）]*）|\([^()]*\)|<[^<>]*>/g;
const LEGACY_MEDIA_ROOT_RE = /^(?:media[-_]cache|legacy|global|shared|7d)(?:\/|$)/i;
const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const VOICE_ENGINES = new Set<string>(["gpt-sovits", "qwen-tts"]);

const codePointLen = (s: string): number => Array.from(s).length;
const truncateCodePoints = (s: string, max: number): string => Array.from(s).slice(0, max).join("");

export function normalizeAsrMaxSeconds(raw: number | undefined): number {
  if (raw === undefined || !Number.isInteger(raw)) return ASR_MAX_SECONDS_DEFAULT;
  return raw < ASR_MAX_SECONDS_MIN || raw > ASR_MAX_SECONDS_MAX ? ASR_MAX_SECONDS_DEFAULT : raw;
}

export function evaluateAsrGate(input: AsrGateInput): AsrGateResult {
  const maxSeconds = normalizeAsrMaxSeconds(input.maxSeconds);
  if (!input.enabled) return { allowed: false, reason: "disabled", maxSeconds };
  if (!input.hasModel) return { allowed: false, reason: "no_model", maxSeconds };
  if (!input.hasCreds) return { allowed: false, reason: "no_creds", maxSeconds };
  return { allowed: true, maxSeconds };
}

export function checkAsrDuration(
  durationSeconds: number,
  maxSeconds: number = ASR_MAX_SECONDS_DEFAULT,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "too_long" | "invalid_duration" } {
  const cap = normalizeAsrMaxSeconds(maxSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
    return { ok: false, reason: "invalid_duration" };
  }
  return durationSeconds > cap ? { ok: false, reason: "too_long" } : { ok: true };
}

export function checkAsrPayloadSize(
  rawBytes: number,
  inlineBytes?: number,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "raw_too_large" | "inline_too_large" } {
  if (rawBytes > ASR_RAW_MAX_BYTES) return { ok: false, reason: "raw_too_large" };
  if (inlineBytes !== undefined && inlineBytes > ASR_INLINE_MAX_BYTES) {
    return { ok: false, reason: "inline_too_large" };
  }
  return { ok: true };
}

export const checkAsrConcurrency = (activeCount: number): boolean =>
  activeCount < ASR_MAX_CONCURRENCY;

export function planAsrFetchFormats(
  elapsedMs: number,
  failedFormats: readonly ("wav" | "mp3")[] = [],
): AsrFetchStep | null {
  const remaining = ASR_TOTAL_BUDGET_MS - Math.max(0, elapsedMs);
  if (remaining <= 0) return null;
  const timeoutMs = Math.min(ASR_FETCH_TIMEOUT_MS, remaining);
  if (!failedFormats.includes("wav")) return { format: "wav", timeoutMs };
  if (!failedFormats.includes("mp3")) return { format: "mp3", timeoutMs };
  return null;
}

export const getAsrSegmentQuota = (scope: AsrScope): number =>
  scope === "quote" ? ASR_QUOTE_QUOTA : scope === "forward" ? ASR_FORWARD_QUOTA : ASR_MAIN_QUOTA;

export function formatAsrResult(
  text: string | null | undefined,
  scope: AsrScope,
  maxChars: number = ASR_TEXT_MAX_CHARS_DEFAULT,
): string {
  const cleaned = (text ?? "").trim();
  if (cleaned.length === 0) return ASR_FALLBACK_PLACEHOLDER;
  const cap = scope === "quote" ? Math.min(maxChars, ASR_QUOTE_MAX_CODEPOINTS) : maxChars;
  return `${ASR_FALLBACK_PLACEHOLDER} ${truncateCodePoints(cleaned, cap)}`;
}

export function applyAsrSegments(
  segments: readonly AsrSegmentInput[],
  scope: AsrScope,
  maxChars: number = ASR_TEXT_MAX_CHARS_DEFAULT,
): string[] {
  const quota = getAsrSegmentQuota(scope);
  return segments.map((seg, idx) =>
    idx < quota ? formatAsrResult(seg.text, scope, maxChars) : ASR_FALLBACK_PLACEHOLDER,
  );
}

export function isForbiddenLocalRecordPath(raw: string): boolean {
  const s = raw.trim();
  if (s.length === 0) return false;
  return !/^(?:https?:\/\/|data:)/i.test(s);
}

export const stripVoiceTags = (raw: string): string => raw.replace(VOICE_TAG_RE, "").trim();

export const formatVoiceTooLongReply = (length: number): string =>
  `这句话太长了（${length} 字），语音只适合短句，长的用文字说`;

export function applyVoiceHotFix(text: string, hotFix?: Readonly<Record<string, string>>): string {
  if (!hotFix) return text;
  const entries = Object.entries(hotFix)
    .filter(([k]) => k.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [from, to] of entries) out = out.split(from).join(to);
  return out;
}

export function validateVoiceProfileConfig(
  persona: string,
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly profile: VoicePersonaConfig }
  | { readonly ok: false; readonly error: string } {
  if (Object.hasOwn(raw, "apiKey") && raw.apiKey !== undefined) {
    return { ok: false, error: `voices.${persona}.apiKey 不得写入明文凭据，请改用 provider 引用` };
  }
  const engine = typeof raw.engine === "string" ? raw.engine.trim() : "";
  if (!VOICE_ENGINES.has(engine)) {
    return { ok: false, error: `voices.${persona}.engine 仅支持 gpt-sovits 或 qwen-tts` };
  }
  const profile: VoicePersonaConfig = { engine: engine as VoiceEngine };
  if (raw.speed !== undefined) {
    if (
      typeof raw.speed !== "number" ||
      !Number.isFinite(raw.speed) ||
      raw.speed < 0.5 ||
      raw.speed > 2
    ) {
      return { ok: false, error: `voices.${persona}.speed 必须在 0.5–2.0 之间` };
    }
    profile.speed = raw.speed;
  }
  if (raw.url !== undefined) {
    if (typeof raw.url !== "string" || !raw.url.trim()) {
      return { ok: false, error: `voices.${persona}.url 必须为非空字符串` };
    }
    profile.url = raw.url.trim();
  }
  if (raw.hotFix !== undefined) {
    if (typeof raw.hotFix !== "object" || raw.hotFix === null || Array.isArray(raw.hotFix)) {
      return { ok: false, error: `voices.${persona}.hotFix 必须为字符串映射对象` };
    }
    const hf: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.hotFix)) {
      if (typeof v === "string") hf[k] = v;
    }
    profile.hotFix = hf;
  }
  return { ok: true, profile };
}

function applyHotFixOutsideTags(text: string, hotFix?: Readonly<Record<string, string>>): string {
  if (!hotFix) return text;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(VOICE_TAG_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out += applyVoiceHotFix(text.slice(last, idx), hotFix);
    out += m[0];
    last = idx + m[0].length;
  }
  return last < text.length ? out + applyVoiceHotFix(text.slice(last), hotFix) : out;
}

export function validateSayVoice(
  req: SayVoiceRequest,
  voiceCfg: VoicePersonaConfig | null | undefined,
  platformSupportsVoice: boolean,
): SayVoiceValidationResult {
  const fail = (
    reason: Extract<SayVoiceValidationResult, { ok: false }>["reason"],
    error: string,
  ): SayVoiceValidationResult => ({ ok: false, consumeQuota: false, reason, error });

  if (!platformSupportsVoice) return fail("platform_unsupported", "当前平台不支持语音发送");
  if (!voiceCfg) return fail("no_voice_profile", VOICE_UNAVAILABLE_REPLY);
  if (req.hasImageOrMeme) return fail("media_conflict", VOICE_WITH_MEDIA_REPLY);
  const fixedText = applyHotFixOutsideTags(req.text.trim(), voiceCfg.hotFix).trim();
  const plainText = stripVoiceTags(fixedText);
  if (plainText.length === 0) return fail("empty_text", "语音正文不能为空");
  const plainLength = codePointLen(plainText);
  if (plainLength > SAY_VOICE_MAX_PLAIN_CHARS)
    return fail("too_long", formatVoiceTooLongReply(plainLength));
  const rawLength = codePointLen(fixedText);
  if (rawLength > SAY_VOICE_MAX_RAW_CHARS)
    return fail("too_long", formatVoiceTooLongReply(rawLength));
  if (req.audioBytes !== undefined && req.audioBytes > SAY_VOICE_MAX_AUDIO_BYTES)
    return fail("audio_too_large", "单条语音音频超过 25 MiB 上限");
  return {
    ok: true,
    consumeQuota: true,
    engine: voiceCfg.engine,
    text: fixedText,
    plainLength,
    rawLength,
    ...(voiceCfg.speed !== undefined ? { speed: voiceCfg.speed } : {}),
    ...(voiceCfg.url !== undefined ? { url: voiceCfg.url } : {}),
    ...(voiceCfg.hotFix !== undefined ? { hotFix: voiceCfg.hotFix } : {}),
  };
}

export function validateInboundSandboxRelPath(raw: string): SandboxPathResult {
  const s = raw.trim();
  if (!s) return { ok: false, reason: "路径为空" };
  if (s.includes("\0") || s.includes("\\")) return { ok: false, reason: "路径含非法字符" };
  if (s.startsWith("/") || DRIVE_LETTER_RE.test(s) || URL_SCHEME_RE.test(s)) {
    return { ok: false, reason: "禁止绝对、盘符或协议路径" };
  }
  const parts = s.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return { ok: false, reason: "路径包含越界或空段" };
  }
  if (LEGACY_MEDIA_ROOT_RE.test(s)) return { ok: false, reason: "已移除旧 7 天全局媒体回退路径" };
  return { ok: true, relPath: parts.join("/") };
}
