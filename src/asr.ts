/**
 * 统一 ASR 底座：任意音频字节流 → 文本（OpenAI 兼容 `chat/completions` + `input_audio`）。
 *
 * 同时服务本期 QQ 入站语音与后续 B 站 / QQ 视频音轨，调用方只给字节与格式提示：
 *  - 魔数识别（魔数优先，识别不出才采纳提示）；原生 SILK（协议端未转码）快速失败，绝不挂起；
 *  - 严格时长校验、无绕过、不静默截断：WAV 纯 JS 解时长，MP3 经隔离 `ffprobe`，其余格式先探测再
 *    转码并以输出 WAV 实测时长复核；探测失败一律落转码路径，超限统一 `too_long`；
 *  - ffmpeg / ffprobe 全部经 `spawnCapture` 传参数组（无 shell），强制 `-protocol_whitelist file,pipe`
 *    与 `-enable_drefs 0 -use_absolute_path 0`（禁止容器内嵌外部 URL / 本地路径引用 / HLS 播放列表），
 *    输出用 `-fs 20M` 防磁盘写爆而**不传 `-t`**；独立 `mkdtempSync(tmpdir()/yg-asr-*)`，`finally` 必清理；
 *  - 字节硬上限：原始音频 12 MiB；规范化后音频 7 MiB（≈9.3 MiB Base64，安全低于 10 MiB 网关上限），
 *    超体积的合规 WAV 再压 64kbps MP3，仍超限拒绝；
 *  - 请求只发单条 `user` `input_audio` 消息，**不接受也不拼接任何外部文本到 `system` role**；
 *    `asr_options.enable_itn` 严格取自 `config.enableItn`，`language` 入参优先、配置兜底；
 *  - 错误体经 `redactSecrets` → `sanitizeExternalText` → `redactSecrets` 双遍清洗，绝不泄露 apiKey；
 *  - 并发信号量（缺省 3），排队期间响应 `AbortSignal`；单次请求默认超时 20s；响应体封顶 2 MiB。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AsrModelConfig } from "./model/config.ts";
import { sanitizeExternalText } from "./external/sanitize.ts";
import { readBodyCapped, ResponseTooLargeError } from "./lib/http.ts";
import { toAbortError } from "./lib/abort.ts";
import { redactSecrets } from "./lib/redact.ts";
import { createProxyFetch } from "./media/proxy-fetch.ts";
import { spawnCapture } from "./media/spawn-capture.ts";

export type AsrAudioFormat = "wav" | "mp3" | "m4a" | "ogg" | "flac" | "aac";

export type AsrUnavailableReason =
  | "no_key"
  | "unsupported_format"
  | "too_large"
  | "too_long"
  | "transcode_failed"
  | "http_error"
  | "bad_response"
  | "timeout"
  | "network";

export class AsrUnavailableError extends Error {
  readonly reason: AsrUnavailableReason;

  constructor(reason: AsrUnavailableReason, message: string) {
    super(message);
    this.name = "AsrUnavailableError";
    this.reason = reason;
  }
}

export interface AsrTranscribeInput {
  bytes: Uint8Array;
  /** 可选格式提示（魔数识别优先，魔数无法识别时仅作辅助）。 */
  formatHint?: string;
  /** 允许识别的最大时长（秒），默认 60；超出严格拒绝（reason: "too_long"）。 */
  maxSeconds?: number;
  /** 清洗后的最大输出码点数，默认 500（视频音轨调用方可传入更大值如 4000）。 */
  maxChars?: number;
  /** 覆盖默认语种提示（入参优先、配置兜底）。 */
  language?: string;
  /**
   * 本次 HTTP 请求的超时（毫秒），仅覆盖这一次转写：缺省沿用 createAsrClient 的 timeoutMs（默认 20_000）；
   * 正有限数采用并封顶 MAX_REQUEST_TIMEOUT_MS，非正数 / NaN / Infinity 回落客户端默认（视频音轨等长音频传入 30_000）。
   */
  timeoutMs?: number;
}

export interface AsrTranscribeResult {
  text: string;
  /** 转写正文清洗后超出 maxChars 被截断时为 true：调用方不得再把它标成「完整」（视频音轨据此改口「正文已达长度上限」）。 */
  textTruncated?: boolean;
  empty: boolean;
  format: AsrAudioFormat;
  durationSeconds?: number;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** 单次成功转写的 token 消耗事件（供调用方记账；回调异常绝不影响主返回）。 */
export interface AsrUsageEvent {
  provider: string;
  modelId: string;
  format: AsrAudioFormat;
  durationSeconds?: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AsrClient {
  readonly provider: string;
  readonly modelId: string;
  transcribeAudio(input: AsrTranscribeInput, signal?: AbortSignal): Promise<AsrTranscribeResult>;
}

/** 时长探测实现：返回秒数；无法解析出有效时长返回 undefined（调用方必落转码复核）。 */
export type AsrProbeDurationImpl = (inputPath: string, signal: AbortSignal) => Promise<number | undefined>;

/** 转码实现：按 outputPath 扩展名产出 `.wav`（16kHz 单声道 16-bit PCM）或 `.mp3`（64kbps）。 */
export type AsrTranscodeImpl = (inputPath: string, outputPath: string, signal: AbortSignal) => Promise<void>;

export interface AsrClientOptions {
  fetchImpl?: typeof fetch;
  /** 单次请求超时（毫秒），缺省 20_000。 */
  timeoutMs?: number;
  /** 客户端内部最大并发，缺省 3。 */
  maxConcurrency?: number;
  onUsage?: (event: AsrUsageEvent) => void;
  probeDurationImpl?: AsrProbeDurationImpl;
  transcodeImpl?: AsrTranscodeImpl;
  /** 单次 ffprobe / ffmpeg 的超时（毫秒），缺省 15_000；超时按 transcode_failed 处理。 */
  transcodeTimeoutMs?: number;
  /** 转码临时目录的父目录（缺省 os.tmpdir()），仅供测试观测清理。 */
  tempRoot?: string;
}

/** 原始音频字节硬上限。 */
export const MAX_RAW_AUDIO_BYTES = 12 * 1024 * 1024;
/** 规范化后音频（Base64 编码前）硬上限：≈9.3 MiB Base64，安全低于 10 MiB 网关上限。 */
export const MAX_INLINE_AUDIO_BYTES = 7 * 1024 * 1024;
/** 上游响应体封顶。 */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 20_000;
/** 单次 HTTP 请求超时的绝对上限（毫秒）：单次覆盖的 input.timeoutMs 最多只能到它（客户端默认不受影响）。 */
export const MAX_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_SECONDS = 60;
export const DEFAULT_MAX_CHARS = 500;
export const DEFAULT_MAX_CONCURRENCY = 3;
export const DEFAULT_TRANSCODE_TIMEOUT_MS = 15_000;

const ERROR_SNIPPET_MAX = 300;
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const FFPROBE_OUTPUT_MAX_BYTES = 64 * 1024;
const FFMPEG_OUTPUT_MAX_BYTES = 256 * 1024;
const FFMPEG_OUTPUT_SIZE_LIMIT = "20M";
const MP3_BITRATE = "64k";

const MIME_BY_FORMAT: Record<AsrAudioFormat, string> = {
  wav: "wav",
  mp3: "mpeg",
  m4a: "mp4",
  ogg: "ogg",
  flac: "flac",
  aac: "aac",
};

const FORMAT_HINT_ALIASES: Record<string, AsrAudioFormat | "amr" | "silk"> = {
  mpeg: "mp3",
  wave: "wav",
  opus: "ogg",
};

// ---------------------------------------------------------------------------
// 魔数识别与 WAV 时长
// ---------------------------------------------------------------------------

function asciiAt(bytes: Uint8Array, offset: number): number {
  const value = bytes[offset];
  return value === undefined ? Number.NaN : value;
}

function startsWithAscii(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (bytes.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (asciiAt(bytes, offset + i) !== text.charCodeAt(i)) return false;
  }
  return true;
}

function formatFromHint(formatHint: string | undefined): AsrAudioFormat | "amr" | "silk" | null {
  if (typeof formatHint !== "string") return null;
  let name = formatHint.trim().toLowerCase();
  const slash = name.lastIndexOf("/");
  if (slash >= 0) name = name.slice(slash + 1);
  if (name.startsWith(".")) name = name.slice(1);
  if (name.startsWith("x-")) name = name.slice(2);
  const resolved = FORMAT_HINT_ALIASES[name] ?? name;
  if (resolved === "amr" || resolved === "silk") return resolved;
  return resolved in MIME_BY_FORMAT ? (resolved as AsrAudioFormat) : null;
}

/**
 * 按魔数识别音频容器：RIFF/WAVE、ID3 或 MPEG 帧同步（mp3）、ADTS（aac）、OggS、fLaC、ISO BMFF ftyp（m4a）、
 * `#!AMR`、`#!SILK_V3` / `\x02#!SILK_V3`（silk）。魔数识别不出时才采纳 `formatHint`，仍不认识返回 null。
 */
export function sniffAudioFormat(bytes: Uint8Array, formatHint?: string): AsrAudioFormat | "amr" | "silk" | null {
  if (bytes && bytes.byteLength >= 2) {
    if (startsWithAscii(bytes, "RIFF") && startsWithAscii(bytes, "WAVE", 8)) return "wav";
    if (startsWithAscii(bytes, "ID3")) return "mp3";
    const b0 = asciiAt(bytes, 0);
    const b1 = asciiAt(bytes, 1);
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
      // 11/12 位同步字之后是 2 位 layer：ADTS AAC 的 layer 恒为 00，MPEG 音频帧非零
      return (b1 & 0x06) === 0 ? "aac" : "mp3";
    }
    if (startsWithAscii(bytes, "OggS")) return "ogg";
    if (startsWithAscii(bytes, "fLaC")) return "flac";
    if (startsWithAscii(bytes, "ftyp", 4)) return "m4a";
    if (startsWithAscii(bytes, "#!AMR")) return "amr";
    if (startsWithAscii(bytes, "#!SILK_V3")) return "silk";
    if (startsWithAscii(bytes, "#!SILK_V3", 1)) return "silk";
  }
  return formatFromHint(formatHint);
}

/**
 * 纯 JS 解析 PCM / IEEE Float WAV 时长（秒）：校验 `fmt ` 块为线性 PCM（1）或 IEEE Float（3），
 * 按 `sampleRate * channels * bitsPerSample / 8` 核验字节率（头部 `byteRate` 非零且不一致时一律拒信），
 * 与 `data` 块实际可读字节数求商；非 PCM 压缩 WAV / 缺块 / 头部篡改 / 参数非法一律返回 undefined，
 * 交由调用方落入隔离 ffmpeg 转码并按实测 PCM WAV 复核时长。
 */
export function wavDurationSeconds(bytes: Uint8Array): number | undefined {
  if (!bytes || bytes.byteLength < 12 || !startsWithAscii(bytes, "RIFF") || !startsWithAscii(bytes, "WAVE", 8)) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let audioFormat = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let byteRate = 0;
  let hasFmt = false;
  let dataBytes: number | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      asciiAt(bytes, offset),
      asciiAt(bytes, offset + 1),
      asciiAt(bytes, offset + 2),
      asciiAt(bytes, offset + 3),
    );
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    const available = bytes.byteLength - bodyStart;
    if (id === "fmt " && size >= 16 && available >= 16) {
      audioFormat = view.getUint16(bodyStart, true);
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      byteRate = view.getUint32(bodyStart + 8, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
      hasFmt = true;
    } else if (id === "data") {
      dataBytes = Math.min(size, available);
    }
    if (size > available) break;
    // RIFF 块按 2 字节对齐，奇数长度块尾随 1 个填充字节
    offset = bodyStart + size + (size & 1);
  }
  if (!hasFmt || dataBytes === undefined) return undefined;
  const isPcm = audioFormat === 1 && bitsPerSample >= 8 && bitsPerSample <= 64 && bitsPerSample % 8 === 0;
  const isFloat = audioFormat === 3 && (bitsPerSample === 32 || bitsPerSample === 64);
  if (!isPcm && !isFloat) return undefined;
  if (!(channels >= 1) || !(sampleRate >= 1)) return undefined;
  const expectedRate = (sampleRate * channels * bitsPerSample) / 8;
  if (!(expectedRate > 0) || !Number.isFinite(expectedRate)) return undefined;
  if (byteRate !== 0 && byteRate !== expectedRate) return undefined;
  const duration = dataBytes / expectedRate;
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

// ---------------------------------------------------------------------------
// ffmpeg / ffprobe 参数构造（纯函数，便于单测直接断言安全参数）
// ---------------------------------------------------------------------------

/** 通用输入隔离选项（AVFormatContext 级）：只开 file / pipe 协议。 */
const COMMON_INPUT_ISOLATION_ARGS = ["-protocol_whitelist", "file,pipe"] as const;
/** MOV / ISO BMFF demuxer 私有隔离选项：关闭外部数据引用与绝对路径（仅 MOV/M4A 输入可传，非 MOV 传会被 CLI 拒绝）。 */
const MOV_INPUT_ISOLATION_ARGS = ["-enable_drefs", "0", "-use_absolute_path", "0"] as const;
const MOV_CONTAINER_EXT_RE = /\.(?:m4a|mp4|mov|3gp|3g2|mj2)$/i;

function inputIsolationArgsFor(inputPath: string): readonly string[] {
  return MOV_CONTAINER_EXT_RE.test(inputPath)
    ? [...COMMON_INPUT_ISOLATION_ARGS, ...MOV_INPUT_ISOLATION_ARGS]
    : COMMON_INPUT_ISOLATION_ARGS;
}

/** ffprobe 只取 format=duration（秒），禁用日志与交互。 */
export function buildFfprobeArgs(inputPath: string): string[] {
  return [
    "-v",
    "error",
    ...inputIsolationArgsFor(inputPath),
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    inputPath,
  ];
}

/** ffmpeg 转码为 16kHz 单声道 16-bit PCM WAV：`-fs 20M` 防磁盘写爆，**不传 `-t`**（严禁静默截断）。 */
export function buildFfmpegToWavArgs(inputPath: string, outputPath: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputIsolationArgsFor(inputPath),
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-acodec",
    "pcm_s16le",
    "-f",
    "wav",
    "-fs",
    FFMPEG_OUTPUT_SIZE_LIMIT,
    "-y",
    outputPath,
  ];
}

/** ffmpeg 把 WAV 压成 64kbps MP3（超 7 MiB 的合规 WAV 二次压缩，输入恒为 WAV，不传 MOV 私有选项），同样不传 `-t`。 */
export function buildFfmpegToMp3Args(inputPath: string, outputPath: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...COMMON_INPUT_ISOLATION_ARGS,
    "-i",
    inputPath,
    "-vn",
    "-acodec",
    "libmp3lame",
    "-b:a",
    MP3_BITRATE,
    "-fs",
    FFMPEG_OUTPUT_SIZE_LIMIT,
    "-y",
    outputPath,
  ];
}

const defaultProbeDuration: AsrProbeDurationImpl = async (inputPath, signal) => {
  const result = await spawnCapture("ffprobe", buildFfprobeArgs(inputPath), {
    timeoutMs: 0,
    signal,
    maxBytes: FFPROBE_OUTPUT_MAX_BYTES,
  });
  if (signal.aborted) throw toAbortError(signal.reason);
  if (result.status !== 0) return undefined;
  const value = Number.parseFloat(result.stdout.toString("utf8").trim());
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const defaultTranscode: AsrTranscodeImpl = async (inputPath, outputPath, signal) => {
  const toMp3 = outputPath.toLowerCase().endsWith(".mp3");
  const args = toMp3 ? buildFfmpegToMp3Args(inputPath, outputPath) : buildFfmpegToWavArgs(inputPath, outputPath);
  const result = await spawnCapture("ffmpeg", args, { timeoutMs: 0, signal, maxBytes: FFMPEG_OUTPUT_MAX_BYTES });
  if (signal.aborted) throw toAbortError(signal.reason);
  if (result.status === null) throw new Error("ffmpeg 未正常结束（超时 / 被取消 / 输出超限）");
  if (result.status !== 0) {
    const stderr = result.stderr.toString("utf8").trim();
    throw new Error(stderr ? `ffmpeg 退出码 ${result.status}: ${stderr}` : `ffmpeg 退出码 ${result.status}`);
  }
  if (!existsSync(outputPath)) throw new Error("ffmpeg 未产生输出文件");
};

// ---------------------------------------------------------------------------
// 错误脱敏与输出清洗
// ---------------------------------------------------------------------------

/** 上游错误体出境前的双遍通道：脱敏 → 清洗（bidi / 零宽 / 控制字符 / 截断）→ 再脱敏。 */
function cleanErrorDetail(raw: string, apiKey: string): string {
  const secrets = apiKey ? [apiKey] : [];
  const firstPass = redactSecrets(raw, secrets);
  const sanitized = sanitizeExternalText(firstPass, { maxLen: ERROR_SNIPPET_MAX });
  return redactSecrets(sanitized, secrets);
}

/**
 * 转写正文清洗：去 bidi / 零宽 / 控制字符并收敛空白，按码点截断到 maxChars。
 * 先按 `maxChars + 1` 清洗再判定：清洗后的码点数超过 maxChars 才算截断（而不是看原始串长度），
 * 截断时显式回传 `textTruncated: true`，调用方不会再把被截掉尾部的正文标成「完整」。
 */
function cleanTranscript(raw: string, maxChars: number): { text: string; textTruncated: boolean } {
  const cleaned = sanitizeExternalText(raw, { maxLen: maxChars + 1 }).replace(/\s+/g, " ").trim();
  const textTruncated = [...cleaned].length > maxChars;
  return { text: textTruncated ? [...cleaned].slice(0, maxChars).join("") : cleaned, textTruncated };
}

function isAbortOrTimeoutName(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 本次请求实际生效的超时：单次入参为正有限数时采用并封顶 MAX_REQUEST_TIMEOUT_MS，否则原样回落客户端默认
 * （口径与 createAsrClient 的 positiveNumberOr 一致，非正数 / NaN / Infinity / 非数字都算未指定）。
 */
export function resolveRequestTimeoutMs(value: unknown, clientDefaultMs: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(MAX_REQUEST_TIMEOUT_MS, value) : clientDefaultMs;
}

/** `<baseUrl>` 去尾斜杠；已以 `/chat/completions` 结尾则原样使用，不重复拼接。 */
export function chatCompletionsEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

const DASHSCOPE_MULTIMODAL_PATH = "/api/v1/services/aigc/multimodal-generation/generation";
const DASHSCOPE_MULTIMODAL_ASR_MODEL_RE = /^(?:qwen-audio-3\.\d+-asr-|fun-asr-flash)/i;

/** 是否走 DashScope 原生多模态生成协议（qwen-audio-3.x-asr-* / fun-asr-flash* 或显式 multimodal-generation 端点）。 */
export function isDashScopeMultimodalAsr(modelId: string, baseUrl: string): boolean {
  const trimmedModel = modelId.trim();
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "");
  return DASHSCOPE_MULTIMODAL_ASR_MODEL_RE.test(trimmedModel) || trimmedBase.endsWith(DASHSCOPE_MULTIMODAL_PATH);
}

/** 从 provider 的 baseUrl（常见为 `.../compatible-mode/v1`）派生 DashScope 多模态生成端点。 */
export function dashScopeMultimodalEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith(DASHSCOPE_MULTIMODAL_PATH)) return base;
  const origin = base.replace(/\/compatible-mode\/v1$/i, "").replace(/\/api\/v1$/i, "");
  return `${origin}${DASHSCOPE_MULTIMODAL_PATH}`;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

// ---------------------------------------------------------------------------
// 音频规范化
// ---------------------------------------------------------------------------

interface NormalizedAudio {
  bytes: Uint8Array;
  format: AsrAudioFormat;
  durationSeconds?: number;
}

interface NormalizeDeps {
  probe: AsrProbeDurationImpl;
  transcode: AsrTranscodeImpl;
  tempRoot: string;
  transcodeTimeoutMs: number;
  externalSignal: AbortSignal | undefined;
  apiKey: string;
}

function tooLongError(durationSeconds: number, maxSeconds: number): AsrUnavailableError {
  return new AsrUnavailableError("too_long", `语音时长 ${durationSeconds.toFixed(1)}s 超过上限 ${maxSeconds}s`);
}

/** 把工具步骤（探测 / 转码）的异常按外部取消 / 内部超时 / 其它失败归一；`AbortError` 原样上抛。 */
async function runToolStep<T>(deps: NormalizeDeps, timeoutSignal: AbortSignal, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (deps.externalSignal?.aborted) throw toAbortError(deps.externalSignal.reason);
    if (timeoutSignal.aborted) {
      throw new AsrUnavailableError("transcode_failed", `音频转码超时（${deps.transcodeTimeoutMs}ms）`);
    }
    if (error instanceof AsrUnavailableError) throw error;
    const raw = error instanceof Error ? error.message : String(error);
    const detail = cleanErrorDetail(raw, deps.apiKey);
    throw new AsrUnavailableError("transcode_failed", detail ? `音频转码失败: ${detail}` : "音频转码失败");
  }
}

/** 临时目录上下文：输入已落盘，`signal` 为外部取消与转码超时的合并信号。 */
interface TempAudioContext {
  dir: string;
  inputPath: string;
  signal: AbortSignal;
  timeoutController: AbortController;
}

/**
 * 在独立 `mkdtempSync(<tempRoot>/yg-asr-*)` 目录中执行工具步骤：写入输入、合并外部取消与转码超时，
 * 无论成功、失败还是被取消，`finally` 必清理整个目录。
 */
async function withTempAudio<T>(
  bytes: Uint8Array,
  ext: string,
  deps: NormalizeDeps,
  fn: (ctx: TempAudioContext) => Promise<T>,
): Promise<T> {
  if (deps.externalSignal?.aborted) throw toAbortError(deps.externalSignal.reason);
  const dir = mkdtempSync(join(deps.tempRoot, "yg-asr-"));
  try {
    const inputPath = join(dir, `input.${ext}`);
    writeFileSync(inputPath, bytes);

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new DOMException(`音频转码超时（${deps.transcodeTimeoutMs}ms）`, "TimeoutError"));
    }, deps.transcodeTimeoutMs);
    timer.unref?.();
    const signal = deps.externalSignal
      ? AbortSignal.any([deps.externalSignal, timeoutController.signal])
      : timeoutController.signal;

    try {
      return await fn({ dir, inputPath, signal, timeoutController });
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 体积合规的 MP3 直传前探测时长：解不出有效时长返回 undefined（调用方必落转码复核）。 */
async function probeInlineMp3(bytes: Uint8Array, deps: NormalizeDeps): Promise<number | undefined> {
  return await withTempAudio(bytes, "mp3", deps, (ctx) =>
    runToolStep(deps, ctx.timeoutController.signal, () => deps.probe(ctx.inputPath, ctx.signal)),
  );
}

/**
 * 转码路径：隔离 `ffprobe` 探时长（明确超限直接拒绝）→ 隔离 `ffmpeg` 转 WAV → 以输出 WAV 实测时长复核
 * （探测失败也绕不过）→ 超 7 MiB 再压 64kbps MP3。
 */
async function transcodeToNormalizedAudio(
  bytes: Uint8Array,
  ext: string,
  maxSeconds: number,
  deps: NormalizeDeps,
): Promise<NormalizedAudio> {
  return await withTempAudio(bytes, ext, deps, async ({ dir, inputPath, signal, timeoutController }) => {
    const probed = await runToolStep(deps, timeoutController.signal, () => deps.probe(inputPath, signal));
    if (probed !== undefined && probed > maxSeconds) throw tooLongError(probed, maxSeconds);

    const wavPath = join(dir, "out.wav");
    await runToolStep(deps, timeoutController.signal, () => deps.transcode(inputPath, wavPath, signal));
    if (deps.externalSignal?.aborted) throw toAbortError(deps.externalSignal.reason);
    if (!existsSync(wavPath)) {
      throw new AsrUnavailableError("transcode_failed", "音频转码失败: 未产生输出文件");
    }
    const wavBytes = new Uint8Array(readFileSync(wavPath));
    const wavDuration = wavDurationSeconds(wavBytes);
    if (wavDuration === undefined) {
      throw new AsrUnavailableError("transcode_failed", "音频转码失败: 输出不是合法 WAV");
    }
    if (wavDuration > maxSeconds) throw tooLongError(wavDuration, maxSeconds);
    if (wavBytes.byteLength <= MAX_INLINE_AUDIO_BYTES) {
      return { bytes: wavBytes, format: "wav", durationSeconds: wavDuration };
    }

    const mp3Path = join(dir, "out.mp3");
    await runToolStep(deps, timeoutController.signal, () => deps.transcode(wavPath, mp3Path, signal));
    if (deps.externalSignal?.aborted) throw toAbortError(deps.externalSignal.reason);
    const mp3Bytes = new Uint8Array(readFileSync(mp3Path));
    if (mp3Bytes.byteLength > MAX_INLINE_AUDIO_BYTES) {
      throw new AsrUnavailableError(
        "too_large",
        `转码后音频 ${mp3Bytes.byteLength}B 仍超过 ${MAX_INLINE_AUDIO_BYTES}B 上限`,
      );
    }
    return { bytes: mp3Bytes, format: "mp3", durationSeconds: wavDuration };
  });
}

/**
 * 魔数识别 + 规范化：
 *  - 超过 12 MiB 原始字节直接 `too_large`；原生 SILK `unsupported_format` 快速失败；
 *  - 体积 ≤ 7 MiB 的 WAV / MP3 零转码直传（WAV 纯 JS 解时长，MP3 经 ffprobe），时长超限立即 `too_long`，
 *    时长解不出一律落转码路径复核；
 *  - 其余格式（amr / ogg / m4a / flac / aac / 超体积 wav / mp3）走转码路径。
 */
async function normalizeAudioForAsr(
  input: AsrTranscribeInput,
  maxSeconds: number,
  deps: NormalizeDeps,
): Promise<NormalizedAudio> {
  const bytes = input.bytes ?? new Uint8Array(0);
  if (bytes.byteLength > MAX_RAW_AUDIO_BYTES) {
    throw new AsrUnavailableError("too_large", `原始音频 ${bytes.byteLength}B 超过 ${MAX_RAW_AUDIO_BYTES}B 上限`);
  }
  const detected = sniffAudioFormat(bytes, input.formatHint);
  if (detected === null) {
    throw new AsrUnavailableError("unsupported_format", "无法识别音频格式");
  }
  if (detected === "silk") {
    throw new AsrUnavailableError("unsupported_format", "原生 SILK 需协议端先转码");
  }

  const inlineable = bytes.byteLength <= MAX_INLINE_AUDIO_BYTES;
  if (detected === "wav") {
    const duration = wavDurationSeconds(bytes);
    if (duration !== undefined) {
      if (duration > maxSeconds) throw tooLongError(duration, maxSeconds);
      if (inlineable) return { bytes, format: "wav", durationSeconds: duration };
    }
  } else if (detected === "mp3" && inlineable) {
    const duration = await probeInlineMp3(bytes, deps);
    if (duration !== undefined) {
      if (duration > maxSeconds) throw tooLongError(duration, maxSeconds);
      return { bytes, format: "mp3", durationSeconds: duration };
    }
  }
  return await transcodeToNormalizedAudio(bytes, detected, maxSeconds, deps);
}

// ---------------------------------------------------------------------------
// 并发信号量
// ---------------------------------------------------------------------------

/** 简单计数信号量：名额用尽时排队，排队期间响应 AbortSignal 立即退出并抛 AbortError。 */
function createSemaphore(limit: number): {
  acquire(signal?: AbortSignal): Promise<() => void>;
} {
  let active = 0;
  type Waiter = { grant: () => void; abort: (error: Error) => void };
  const queue: Waiter[] = [];
  const handOff = (): void => {
    const next = queue.shift();
    if (next) {
      active++;
      next.grant();
    }
  };
  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      handOff();
    };
  };
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
      if (active < limit) {
        active++;
        return Promise.resolve(makeRelease());
      }
      return new Promise<() => void>((resolve, reject) => {
        const waiter: Waiter = {
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve(makeRelease());
          },
          abort: (error) => {
            reject(error);
          },
        };
        const onAbort = (): void => {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          waiter.abort(toAbortError(signal?.reason));
        };
        queue.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 协议调用
// ---------------------------------------------------------------------------

interface ParsedTranscription {
  rawText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") out += rec.text;
    }
    return out;
  }
  return "";
}

function parseNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function parseDashScopeMultimodalTranscription(root: Record<string, unknown>): ParsedTranscription {
  const output = root.output && typeof root.output === "object" && !Array.isArray(root.output)
    ? (root.output as Record<string, unknown>)
    : undefined;
  const outSentence = output?.sentence && typeof output.sentence === "object" && !Array.isArray(output.sentence)
    ? (output.sentence as Record<string, unknown>)
    : undefined;
  const topSentence = root.sentence && typeof root.sentence === "object" && !Array.isArray(root.sentence)
    ? (root.sentence as Record<string, unknown>)
    : undefined;
  let rawText: string | undefined;
  if (typeof output?.text === "string") rawText = output.text;
  else if (typeof root.text === "string") rawText = root.text;
  else if (typeof outSentence?.text === "string") rawText = outSentence.text;
  else if (typeof topSentence?.text === "string") rawText = topSentence.text;
  else if (Array.isArray(output?.choices) && output.choices.length > 0 && output.choices[0] && typeof output.choices[0] === "object") {
    const msg = (output.choices[0] as { message?: unknown }).message;
    if (msg && typeof msg === "object") rawText = extractContentText((msg as { content?: unknown }).content);
  }
  if (rawText === undefined) {
    throw new AsrUnavailableError("bad_response", "ASR 多模态响应缺少转写文本");
  }
  const usage = root.usage && typeof root.usage === "object" && !Array.isArray(root.usage)
    ? (root.usage as Record<string, unknown>)
    : {};
  const promptTokens = parseNonNegativeInt(usage.input_tokens ?? usage.prompt_tokens);
  const completionTokens = parseNonNegativeInt(usage.output_tokens ?? usage.completion_tokens);
  const totalTokens =
    parseNonNegativeInt(usage.total_tokens) || (promptTokens > 0 || completionTokens > 0 ? promptTokens + completionTokens : 0);
  return { rawText, promptTokens, completionTokens, totalTokens };
}

function parseTranscription(bodyText: string, dashScopeMultimodal: boolean): ParsedTranscription {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new AsrUnavailableError("bad_response", "ASR 响应不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AsrUnavailableError("bad_response", "ASR 响应根结构非法");
  }
  if (dashScopeMultimodal) {
    return parseDashScopeMultimodalTranscription(parsed as Record<string, unknown>);
  }
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0 || !choices[0] || typeof choices[0] !== "object") {
    throw new AsrUnavailableError("bad_response", "ASR 响应缺少 choices");
  }
  const message = (choices[0] as { message?: unknown }).message;
  if (!message || typeof message !== "object") {
    throw new AsrUnavailableError("bad_response", "ASR 响应缺少 message");
  }
  const rawText = extractContentText((message as { content?: unknown }).content);

  const usage = (parsed as { usage?: unknown }).usage;
  const usageRec = usage && typeof usage === "object" && !Array.isArray(usage) ? (usage as Record<string, unknown>) : {};
  const promptTokens = parseNonNegativeInt(usageRec.prompt_tokens);
  const completionTokens = parseNonNegativeInt(usageRec.completion_tokens);
  const totalTokens =
    parseNonNegativeInt(usageRec.total_tokens) || (promptTokens > 0 || completionTokens > 0 ? promptTokens + completionTokens : 0);
  return { rawText, promptTokens, completionTokens, totalTokens };
}

/** 封顶读 ASR 成功响应体，超限统一包成 bad_response；signal 让挂起的读流也能被超时 / 取消打断。 */
async function readAsrBodyText(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  try {
    return await readBodyCapped(res, maxBytes, { signal });
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new AsrUnavailableError("bad_response", `ASR 响应超限(>${maxBytes}B)`);
    }
    throw error;
  }
}

export function createAsrClient(config: AsrModelConfig, options: AsrClientOptions = {}): AsrClient {
  const timeoutMs = positiveNumberOr(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxConcurrency =
    typeof options.maxConcurrency === "number" && Number.isInteger(options.maxConcurrency) && options.maxConcurrency >= 1
      ? options.maxConcurrency
      : DEFAULT_MAX_CONCURRENCY;
  const transcodeTimeoutMs = positiveNumberOr(options.transcodeTimeoutMs, DEFAULT_TRANSCODE_TIMEOUT_MS);
  const tempRoot = typeof options.tempRoot === "string" && options.tempRoot.trim() ? options.tempRoot.trim() : tmpdir();
  const probe = options.probeDurationImpl ?? defaultProbeDuration;
  const transcode = options.transcodeImpl ?? defaultTranscode;
  const proxyFetch = config.proxy?.trim() ? createProxyFetch(config.proxy) : undefined;
  const doFetch = options.fetchImpl ?? proxyFetch ?? fetch;
  const dashScopeMultimodal = isDashScopeMultimodalAsr(config.modelId, config.baseUrl);
  const endpoint = dashScopeMultimodal
    ? dashScopeMultimodalEndpoint(config.baseUrl)
    : chatCompletionsEndpoint(config.baseUrl);
  const semaphore = createSemaphore(maxConcurrency);

  const normalizeDeps: NormalizeDeps = {
    probe,
    transcode,
    tempRoot,
    transcodeTimeoutMs,
    externalSignal: undefined,
    apiKey: config.apiKey,
  };

  async function requestTranscription(
    audio: NormalizedAudio,
    maxChars: number,
    language: string | undefined,
    externalSignal: AbortSignal | undefined,
    reqTimeoutMs: number,
  ): Promise<ParsedTranscription & { text: string; textTruncated: boolean }> {
    if (externalSignal?.aborted) throw toAbortError(externalSignal.reason);

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new DOMException(`ASR 请求超时（${reqTimeoutMs}ms）`, "TimeoutError"));
    }, reqTimeoutMs);
    timer.unref?.();
    const reqSignal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : timeoutController.signal;

    // 请求体只有单条 user input_audio 消息：不接受、也不拼接任何外部文本到 system role
    const dataUri = `data:audio/${MIME_BY_FORMAT[audio.format]};base64,${toBase64(audio.bytes)}`;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;
    if (dashScopeMultimodal) {
      headers = {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
        "x-dashscope-sse": "disable",
      };
      const parameters: Record<string, unknown> = { format: audio.format };
      if (language) parameters.language_hints = [language];
      body = {
        model: config.modelId,
        input: {
          messages: [
            {
              role: "user",
              content: [{ type: "input_audio", input_audio: { data: dataUri } }],
            },
          ],
        },
        parameters,
      };
    } else {
      headers = {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      };
      const asrOptions: { enable_itn: boolean; language?: string } = { enable_itn: config.enableItn !== false };
      if (language) asrOptions.language = language;
      body = {
        model: config.modelId,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: {
                  data: dataUri,
                  format: audio.format,
                },
              },
            ],
          },
        ],
        stream: false,
        asr_options: asrOptions,
      };
    }

    try {
      const res = await doFetch(endpoint, {
        method: "POST",
        signal: reqSignal,
        headers,
        body: JSON.stringify(body),
      });

      const ok = typeof res.ok === "boolean" ? res.ok : res.status >= 200 && res.status < 300;
      if (!ok) {
        const rawBody = await readBodyCapped(res, ERROR_BODY_MAX_BYTES, { signal: reqSignal }).catch(() => "");
        if (externalSignal?.aborted) throw toAbortError(externalSignal.reason);
        if (timeoutController.signal.aborted) {
          throw new AsrUnavailableError("timeout", `ASR 请求超时（${reqTimeoutMs}ms）`);
        }
        const safeDetail = cleanErrorDetail(rawBody, config.apiKey);
        const suffix = safeDetail ? `: ${safeDetail}` : "";
        throw new AsrUnavailableError("http_error", `ASR HTTP ${res.status}${suffix}`);
      }

      const bodyText = await readAsrBodyText(res, MAX_RESPONSE_BYTES, reqSignal);
      const parsed = parseTranscription(bodyText, dashScopeMultimodal);
      return { ...parsed, ...cleanTranscript(parsed.rawText, maxChars) };
    } catch (error) {
      if (externalSignal?.aborted) throw toAbortError(externalSignal.reason);
      if (error instanceof AsrUnavailableError) throw error;
      if (timeoutController.signal.aborted || isAbortOrTimeoutName(error)) {
        throw new AsrUnavailableError("timeout", `ASR 请求超时（${reqTimeoutMs}ms）`);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = cleanErrorDetail(rawMessage, config.apiKey) || "请求失败";
      throw new AsrUnavailableError("network", `ASR 网络异常: ${safeMessage}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function transcribeAudio(input: AsrTranscribeInput, signal?: AbortSignal): Promise<AsrTranscribeResult> {
    const startedAt = Date.now();
    if (signal?.aborted) throw toAbortError(signal.reason);
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new AsrUnavailableError("no_key", "缺少 asr API key");
    }
    const bytes = input.bytes ?? new Uint8Array(0);
    if (bytes.byteLength > MAX_RAW_AUDIO_BYTES) {
      throw new AsrUnavailableError("too_large", `原始音频 ${bytes.byteLength}B 超过 ${MAX_RAW_AUDIO_BYTES}B 上限`);
    }
    const maxSeconds = positiveNumberOr(input.maxSeconds, DEFAULT_MAX_SECONDS);
    const maxChars =
      typeof input.maxChars === "number" && Number.isFinite(input.maxChars) && input.maxChars >= 1
        ? Math.trunc(input.maxChars)
        : DEFAULT_MAX_CHARS;
    const language = (input.language ?? config.language ?? "").trim() || undefined;

    const release = await semaphore.acquire(signal);
    try {
      const normalized = await normalizeAudioForAsr(
        { ...input, bytes },
        maxSeconds,
        { ...normalizeDeps, externalSignal: signal },
      );
      if (signal?.aborted) throw toAbortError(signal.reason);
      const reqTimeoutMs = resolveRequestTimeoutMs(input.timeoutMs, timeoutMs);
      const parsed = await requestTranscription(normalized, maxChars, language, signal, reqTimeoutMs);
      const latencyMs = Date.now() - startedAt;
      const result: AsrTranscribeResult = {
        text: parsed.text,
        textTruncated: parsed.textTruncated,
        empty: parsed.text.length === 0,
        format: normalized.format,
        durationSeconds: normalized.durationSeconds,
        latencyMs,
        promptTokens: parsed.promptTokens,
        completionTokens: parsed.completionTokens,
        totalTokens: parsed.totalTokens,
      };
      if (options.onUsage) {
        try {
          options.onUsage({
            provider: config.provider,
            modelId: config.modelId,
            format: normalized.format,
            durationSeconds: normalized.durationSeconds,
            latencyMs,
            promptTokens: parsed.promptTokens,
            completionTokens: parsed.completionTokens,
            totalTokens: parsed.totalTokens,
          });
        } catch {
          // 用量回调异常隔离：绝不影响转写主返回
        }
      }
      return result;
    } finally {
      release();
    }
  }

  return {
    provider: config.provider,
    modelId: config.modelId,
    transcribeAudio,
  };
}
