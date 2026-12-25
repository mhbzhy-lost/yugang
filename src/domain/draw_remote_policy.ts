import type { DrawRemoteConfig, DrawRemoteProvider } from "./fish_config_ext.ts";

export const DRAW_REMOTE_HTTP_TIMEOUT_MS = 600_000;
export const DRAW_REMOTE_TASK_TIMEOUT_MS = 660_000;
export const DRAW_REMOTE_MAX_PROMPT_CHARS = 4000;
export const DRAW_REMOTE_MAX_REF_BYTES = 10 * 1024 * 1024;
export const DRAW_REMOTE_GEMINI_TOTAL_REF_BYTES = 15 * 1024 * 1024;
export const DRAW_REMOTE_MAX_REFS_QWEN = 3;
export const DRAW_REMOTE_MAX_REFS_DEFAULT = 5;

export const DRAW_REMOTE_CHANNELS: Readonly<Record<DrawRemoteProvider, string>> = {
  gpt: "cliproxyapi-codex",
  wan: "qwen-token-plan-cn",
  qwen: "qwen-token-plan-cn",
  gemini: "cliproxyapi-gemini",
};

export const DRAW_REMOTE_ASPECT_RATIOS = ["1:1", "3:4", "4:3", "9:16", "16:9", "9:19.5"] as const;
const ASPECT_RATIO_SET = new Set<string>(DRAW_REMOTE_ASPECT_RATIOS);
const SAFE_REF_PATH_RE = /^(?:inbound|gen)\/[^\\:\0]+$/i;
const EXT_TO_FORMAT: Readonly<Record<string, ImageFormat>> = {
  png: "png",
  jpg: "jpg",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
};

export type ImageFormat = "png" | "jpg" | "webp" | "gif";

export const DRAW_REMOTE_MESSAGES = {
  disabled: "远程画图已被主人关闭，暂时用不了",
  groupBusy: "这个群还有一张远程画图正在画，等这张画完再提下一张",
  roundDuplicate: "这轮已经提交过远程画图任务了，不用再画",
  unsupportedAspectRatio: (provider: DrawRemoteProvider, aspectRatio: string): string =>
    `当前通道（${provider}）不支持 ${aspectRatio} 比例：gemini 通道不支持 9:19.5（手机竖屏壁纸），可改用 9:16，或让主人把通道换成 qwen / wan`,
  invalidRef: (ref: string): string =>
    `参考图 ${ref} 用不了：只能是媒体目录里的图片文件（png/jpg/webp/gif，部分通道不认 gif），单张 10MB 以内、最多 5 张（qwen 通道最多 3 张），不能是目录外的路径或链接`,
  accepted: (provider: DrawRemoteProvider): string =>
    `已交给在线画师（${provider}）后台绘制，画好会自动发到群里；现在用 say_words 简短告诉群友已经开始画了，不用等出图，也不要再调 say_media`,
} as const;

export interface RemoteRefImageInput {
  ref: string;
  sizeBytes?: number;
  bytes?: Uint8Array;
  isSymlink?: boolean;
}

export interface DrawRemotePrecheckInput {
  prompt: string;
  aspectRatio?: string;
  refs?: readonly RemoteRefImageInput[];
}

export interface DrawRemotePrecheckState {
  shuttingDown?: boolean;
  groupInFlight?: boolean;
  roundSubmitted?: boolean;
  hasCredentials?: boolean;
}

export type DrawRemoteFailCode =
  | "disabled"
  | "shutting_down"
  | "group_busy"
  | "round_duplicate"
  | "invalid_ref"
  | "invalid_prompt"
  | "unsupported_aspect_ratio"
  | "missing_model"
  | "missing_credentials";

export type DrawRemotePrecheckResult =
  | {
      ok: true;
      provider: DrawRemoteProvider;
      channel: string;
      model: string;
      prompt: string;
      aspectRatio?: string;
      refs: readonly RemoteRefImageInput[];
      message: string;
    }
  | {
      ok: false;
      code: DrawRemoteFailCode;
      message: string;
      submitted: false;
      locksRound: false;
    };

export function detectImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "gif";
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

const fail = (code: DrawRemoteFailCode, message: string): DrawRemotePrecheckResult => ({
  ok: false,
  code,
  message,
  submitted: false,
  locksRound: false,
});

function validateRefs(
  refs: readonly RemoteRefImageInput[],
  provider: DrawRemoteProvider,
): DrawRemotePrecheckResult | null {
  const maxRefs = provider === "qwen" ? DRAW_REMOTE_MAX_REFS_QWEN : DRAW_REMOTE_MAX_REFS_DEFAULT;
  if (refs.length > maxRefs) {
    return fail(
      "invalid_ref",
      DRAW_REMOTE_MESSAGES.invalidRef(refs[maxRefs]?.ref ?? refs[refs.length - 1]?.ref ?? ""),
    );
  }
  const banGif = provider === "wan" || provider === "gemini";
  let totalBytes = 0;
  for (const item of refs) {
    const { ref } = item;
    const dot = ref.lastIndexOf(".");
    const extFmt = dot >= 0 ? (EXT_TO_FORMAT[ref.slice(dot + 1).toLowerCase()] ?? null) : null;
    if (!ref || !SAFE_REF_PATH_RE.test(ref) || ref.includes("..") || item.isSymlink || !extFmt) {
      return fail("invalid_ref", DRAW_REMOTE_MESSAGES.invalidRef(ref));
    }
    if (banGif && extFmt === "gif")
      return fail("invalid_ref", DRAW_REMOTE_MESSAGES.invalidRef(ref));
    if (item.bytes !== undefined) {
      const magicFmt = detectImageFormat(item.bytes);
      if (!magicFmt || magicFmt !== extFmt || (banGif && magicFmt === "gif")) {
        return fail("invalid_ref", DRAW_REMOTE_MESSAGES.invalidRef(ref));
      }
    }
    const size = item.sizeBytes ?? item.bytes?.byteLength;
    if (size !== undefined) {
      if (!Number.isFinite(size) || size <= 0 || size > DRAW_REMOTE_MAX_REF_BYTES) {
        return fail("invalid_ref", DRAW_REMOTE_MESSAGES.invalidRef(ref));
      }
      totalBytes += size;
    }
  }
  if (provider === "gemini" && totalBytes > DRAW_REMOTE_GEMINI_TOTAL_REF_BYTES) {
    return fail("invalid_ref", DRAW_REMOTE_MESSAGES.invalidRef(refs[refs.length - 1]?.ref ?? ""));
  }
  return null;
}

export function precheckDrawRemote(
  input: DrawRemotePrecheckInput,
  config: DrawRemoteConfig,
  state: DrawRemotePrecheckState,
): DrawRemotePrecheckResult {
  // 1. 开关与停机态复核
  if (!config.enabled) return fail("disabled", DRAW_REMOTE_MESSAGES.disabled);
  if (state.shuttingDown) return fail("shutting_down", DRAW_REMOTE_MESSAGES.disabled);
  // 2. 群级单飞与同轮防重
  if (state.groupInFlight) return fail("group_busy", DRAW_REMOTE_MESSAGES.groupBusy);
  if (state.roundSubmitted) return fail("round_duplicate", DRAW_REMOTE_MESSAGES.roundDuplicate);
  // 3. 参考图围栏与通道限制
  const refs = input.refs ?? [];
  const refErr = validateRefs(refs, config.provider);
  if (refErr) return refErr;
  // 4. prompt 非空且 ≤ 4000 字
  const prompt = input.prompt.trim();
  const promptLen = Array.from(prompt).length;
  if (promptLen === 0 || promptLen > DRAW_REMOTE_MAX_PROMPT_CHARS) {
    return fail(
      "invalid_prompt",
      `prompt 去首尾空白后须非空且不超过 ${DRAW_REMOTE_MAX_PROMPT_CHARS} 字`,
    );
  }
  // 5. 比例校验（gpt 忽略；gemini 禁 9:19.5；wan/qwen 支持 6 比例）
  const rawAspect = input.aspectRatio?.trim();
  let effectiveAspect: string | undefined;
  if (rawAspect && config.provider !== "gpt") {
    if (
      (config.provider === "gemini" && rawAspect === "9:19.5") ||
      !ASPECT_RATIO_SET.has(rawAspect)
    ) {
      return fail(
        "unsupported_aspect_ratio",
        DRAW_REMOTE_MESSAGES.unsupportedAspectRatio(config.provider, rawAspect),
      );
    }
    effectiveAspect = rawAspect;
  }
  // 6. 模型配置与凭据存在性校验
  const model = config.models[config.provider]?.trim();
  if (!model) return fail("missing_model", `当前通道（${config.provider}）未配置有效模型`);
  if (state.hasCredentials === false) {
    return fail("missing_credentials", `当前通道（${config.provider}）缺少可用凭据`);
  }
  return {
    ok: true,
    provider: config.provider,
    channel: DRAW_REMOTE_CHANNELS[config.provider],
    model,
    prompt,
    ...(effectiveAspect ? { aspectRatio: effectiveAspect } : {}),
    refs,
    message: DRAW_REMOTE_MESSAGES.accepted(config.provider),
  };
}

export interface RemoteDrawFailureClassification {
  submitted: boolean;
  retryable: boolean;
  sanitizedMessage: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{6,}/gi,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\s*[:=]\s*["']?[^\s"',;}]+["']?/gi,
];

function sanitizeErrorText(raw: string): string {
  let out = raw.split(/\r?\n/)[0] ?? "";
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out.slice(0, 240).trim() || "remote_draw_failed";
}

export function classifyRemoteDrawFailure(err: unknown): RemoteDrawFailureClassification {
  const rec = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
  const status = typeof rec?.status === "number" ? rec.status : undefined;
  const code = typeof rec?.code === "string" ? rec.code.toUpperCase() : "";
  const rawMsg =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  const sanitizedMessage = sanitizeErrorText(rawMsg);
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    rec?.submitted === false ||
    code === "INVALID_ARGUMENT" ||
    code === "AUTH_ERROR" ||
    code === "UNAUTHORIZED"
  ) {
    return { submitted: false, retryable: true, sanitizedMessage };
  }
  return { submitted: true, retryable: false, sanitizedMessage };
}
