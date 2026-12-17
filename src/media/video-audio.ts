/**
 * 视频音轨提取与转写：QQ 群视频（本地已下载文件）与 B 站视频（DASH 独立音轨）共用同一条
 * 「容器魔数 → 隔离 ffprobe → 隔离 ffmpeg 有界提取 MP3 → 统一 asrClient」管线，输出结构化 VideoAudioResult。
 *
 * 安全边界（任何一条都不能松）：
 *  - 外部 URL 绝不进 ffmpeg / ffprobe：只处理本地文件，先读前 16 字节验 4 类独立容器魔数
 *    （mov / matroska / avi / m4v，与 scripts/video-frames.py 一致），不匹配直接 failed 且零子进程；
 *  - 子进程参数由纯函数构造：显式 `-f <format>`（不靠内容嗅探，HLS 改名 .mp4 也进不去）+
 *    `-protocol_whitelist file,pipe`，MOV 私有隔离选项（-enable_drefs 0 -use_absolute_path 0）仅 mov 容器传；
 *  - 有界截取只在本模块发生：extractSeconds = min(配置, 298)、asrMaxSeconds = min(300, extract + 2)，
 *    既遵守 video.audioMaxSeconds 配额，又给 MP3 LAME padding 留余量避开 src/asr.ts 的严格 too_long；
 *    覆盖范围与截断按 computeVideoAudioCoverage 显式回传，调用方照实标注「完整 / 仅前 M:SS，共 M:SS」；
 *  - B 站音轨：清单经回调 fetchPlayurlAudio 取（本模块零反向依赖 bili-client.ts），URL 先过
 *    isAllowedBiliAudioUrl（https + 443 + 白名单域名），下载走 video-download.ts 的 DNS 固定安全内核，
 *    长视频用 Range 前缀（416 / 206 本地前缀解码或提取失败才回退整轨一次；ASR / 网络 / 超时 / 配额 /
 *    凭据类失败直接定局，绝不整轨重下、绝不二次调 ASR），每候选独立文件名且用后即删；
 *  - 转写文本再过一遍 sanitizeExternalText，超过 VIDEO_AUDIO_MAX_CHARS 码点被截掉尾部时 textTruncated=true，
 *    调用方改口「正文已达长度上限」而不是「完整」；任何提取 / 下载 / ASR 失败都降级为 VideoAudioResult，
 *    只有外部 AbortSignal 取消原样抛 AbortError。
 */
import { closeSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AsrTranscribeInput, AsrTranscribeResult } from "../asr.ts";
import { toAbortError } from "../lib/abort.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { BILI_AUDIO_MAX_BYTES, downloadBiliAudioToFile, isAllowedBiliAudioUrl, type BiliAudioDownloadOptions, type BiliAudioDownloadResult } from "./video-download.ts";
import { spawnCapture } from "./spawn-capture.ts";

export type VideoAudioResult =
  | { kind: "ok"; text: string; textTruncated: boolean; coveredSeconds: number; totalDurationSeconds?: number; truncated: boolean }
  | { kind: "no_audio" }
  | { kind: "empty" }
  | { kind: "failed"; reason: string };

/** 允许进入 ffmpeg 的四类独立容器（与 scripts/video-frames.py 的白名单一致）。 */
export type StandaloneVideoContainer = "mov" | "matroska" | "avi" | "m4v";

/** 区间常量本地自包含（不导入 fish-config.ts，严守 tsconfig strict 闭包）：与 VIDEO_AUDIO_MAX_SECONDS_* 同值。 */
export const VIDEO_AUDIO_MAX_SECONDS_MIN = 15;
export const VIDEO_AUDIO_MAX_SECONDS_MAX = 300;
export const VIDEO_AUDIO_DEFAULT_MAX_SECONDS = 180;
/** 提取上限比配置上限少 2s：LAME 每帧 padding 可让 300s 产物探测成 300.0xs，298s 留出余量仍 ≤ 300s。 */
const EXTRACT_CEILING_SECONDS = 298;
/** 转写正文最大码点数（asr.ts 缺省 500 对口播太短）。 */
export const VIDEO_AUDIO_MAX_CHARS = 2400;
/** 单次 ASR 请求超时：位于 35s 视频音频总预算内，高于 asr.ts 缺省 20s 以容纳 3–5 分钟音频上传 + 识别。 */
export const VIDEO_ASR_REQUEST_TIMEOUT_MS = 30_000;
/** video 工具音频分支（下载 + 提取 + 转写）的独立总预算，由调用方经 AbortSignal.timeout 施加。 */
export const VIDEO_AUDIO_BUDGET_MS = 35_000;
/** 提取产物上限与 asr.ts MAX_INLINE_AUDIO_BYTES 对齐（180s 64kbps 单声道约 1.44 MiB）。 */
const MAX_INLINE_AUDIO_BYTES = 7 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const EXTRACT_TIMEOUT_MS = 15_000;
const PROBE_OUTPUT_MAX_BYTES = 64 * 1024;
const FFMPEG_OUTPUT_MAX_BYTES = 256 * 1024;
const FFMPEG_OUTPUT_SIZE_LIMIT = "6M";
const MP3_BITRATE = "64k";
const MIB = 1024 * 1024;
const BILI_AUDIO_MAX_CANDIDATES = 2;
const BILI_AUDIO_RANGE_MIN_BYTES = 2 * MIB;
const BILI_AUDIO_PREFIX_FULL_TRACK_BYTES = 6 * MIB;
const BILI_AUDIO_PREFIX_MARGIN_BYTES = 512 * 1024;
const BILI_AUDIO_PREFIX_PAD_SECONDS = 30;
const BILI_AUDIO_PREFIX_SHORT_TAIL_SECONDS = 15;
const BILI_AUDIO_PREFIX_SAFETY = 1.5;

/** DASH 音轨清单（与 bili-client.ts 的 BiliPlayurlAudio 同形；这里零 import，由类型级契约保证可互换）。 */
export interface BiliPlayurlAudioTrack {
  baseUrl: string;
  backupUrls: string[];
  bandwidth: number;
  mimeType?: string;
  codec?: string;
  id?: number;
}

export interface BiliPlayurlAudio {
  tracks: BiliPlayurlAudioTrack[];
  timelengthMs?: number;
}

/** B 站 playurl 音轨清单的窄回调（生产接 BiliClient.playurlAudio；计入日预算 / buvid3 / 熔断都在客户端那一侧）。 */
export type FetchPlayurlAudio = (bvid: string, cid: string, signal: AbortSignal) => Promise<BiliPlayurlAudio>;

export interface VideoAudioProbe {
  hasAudio: boolean;
  durationSeconds?: number;
}

export type VideoAudioProbeImpl = (inputPath: string, format: StandaloneVideoContainer, signal: AbortSignal) => Promise<VideoAudioProbe>;

export type VideoAudioExtractImpl = (
  inputPath: string,
  outputPath: string,
  format: StandaloneVideoContainer,
  extractSeconds: number,
  signal: AbortSignal,
) => Promise<void>;

export type BiliAudioDownloadImpl = (
  raw: string,
  file: string,
  options: BiliAudioDownloadOptions,
  signal: AbortSignal | undefined,
) => Promise<BiliAudioDownloadResult>;

/** 转写所需的最窄 ASR 面（生产传 state.ts 的 asrClient 单例）。 */
export type VideoAudioTranscriber = (input: AsrTranscribeInput, signal?: AbortSignal) => Promise<AsrTranscribeResult>;

export interface VideoAudioDeps {
  asrClient: { transcribeAudio: VideoAudioTranscriber };
  /** B 站链路必需；缺省时直接 failed playurl_unavailable。 */
  fetchPlayurlAudio?: FetchPlayurlAudio;
  /** 以下三个测试注入点缺省走 ffprobe / ffmpeg / downloadBiliAudioToFile 本体。 */
  probe?: VideoAudioProbeImpl;
  extract?: VideoAudioExtractImpl;
  download?: BiliAudioDownloadImpl;
}

// ---------------------------------------------------------------------------
// 纯函数：魔数 / 参数 / 预算 / 覆盖范围
// ---------------------------------------------------------------------------

const MOV_BRANDS = new Set(["ftyp", "styp", "moov", "mdat", "wide", "free", "skip"]);

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0);
  return out;
}

/** 独立容器魔数（前 16 字节）：mov（ftyp/styp/moov/mdat/wide/free/skip）、matroska（EBML）、avi（RIFF…AVI ）、m4v（MPEG-4 start code）。 */
export function detectStandaloneVideoContainer(head: Uint8Array): StandaloneVideoContainer | undefined {
  if (head.byteLength >= 8) {
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "matroska";
    if (MOV_BRANDS.has(asciiAt(head, 4, 4))) return "mov";
    if (head[0] === 0 && head[1] === 0 && head[2] === 1 && (head[3] === 0xb0 || head[3] === 0xb5)) return "m4v";
  }
  if (head.byteLength >= 12 && asciiAt(head, 0, 4) === "RIFF" && asciiAt(head, 8, 4) === "AVI ") return "avi";
  return undefined;
}

/** 只接受本地绝对路径：拒绝相对路径、任何带 scheme 的串与以 - 开头的串（防参数注入与网络协议）。 */
function assertLocalPath(path: string): void {
  if (!path || !isAbsolute(path) || path.includes("://") || path.startsWith("-")) throw new Error("invalid_path");
}

/** 通用输入隔离（AVFormatContext 级）：只开 file / pipe 协议；MOV / ISO BMFF 再关外部数据引用与绝对路径（非 MOV demuxer 不认，传了会报错）。 */
function inputIsolationArgsFor(format: StandaloneVideoContainer): readonly string[] {
  const common = ["-protocol_whitelist", "file,pipe"];
  return format === "mov" ? [...common, "-enable_drefs", "0", "-use_absolute_path", "0"] : common;
}

function assertExtractSeconds(extractSeconds: number): void {
  if (!Number.isInteger(extractSeconds) || extractSeconds < VIDEO_AUDIO_MAX_SECONDS_MIN || extractSeconds > VIDEO_AUDIO_MAX_SECONDS_MAX) {
    throw new Error("invalid_extract_seconds");
  }
}

/** ffprobe：只问「有没有音轨」与 format=duration，显式 -f 与隔离选项在前，输入路径在最后。 */
export function buildVideoAudioProbeArgs(inputPath: string, format: StandaloneVideoContainer): string[] {
  assertLocalPath(inputPath);
  return [
    "-v", "error",
    "-f", format,
    ...inputIsolationArgsFor(format),
    "-select_streams", "a:0",
    "-show_entries", "stream=codec_type:format=duration",
    "-of", "json",
    inputPath,
  ];
}

/** ffmpeg：只抽第一条音轨，-t 有界截取，16k 单声道 64kbps MP3，-fs 6M 防磁盘写爆。 */
export function buildVideoAudioExtractArgs(
  inputPath: string,
  outputPath: string,
  format: StandaloneVideoContainer,
  extractSeconds: number,
): string[] {
  assertLocalPath(inputPath);
  assertLocalPath(outputPath);
  assertExtractSeconds(extractSeconds);
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-f", format,
    ...inputIsolationArgsFor(format),
    "-i", inputPath,
    "-vn", "-sn", "-dn", "-map", "0:a:0", "-t", String(extractSeconds),
    "-ac", "1", "-ar", "16000", "-acodec", "libmp3lame", "-b:a", MP3_BITRATE, "-fs", FFMPEG_OUTPUT_SIZE_LIMIT,
    "-y", outputPath,
  ];
}

/** 有界截取的两个数：requestedMax 夹到 [15, 300] 向下取整；extractSeconds ≤ 298；asrMaxSeconds = min(300, extract + 2)。 */
export function videoAudioExtractSeconds(maxSeconds: number): { extractSeconds: number; asrMaxSeconds: number } {
  const requestedMax = typeof maxSeconds === "number" && Number.isFinite(maxSeconds)
    ? Math.min(VIDEO_AUDIO_MAX_SECONDS_MAX, Math.max(VIDEO_AUDIO_MAX_SECONDS_MIN, Math.floor(maxSeconds)))
    : VIDEO_AUDIO_DEFAULT_MAX_SECONDS;
  const extractSeconds = Math.min(requestedMax, EXTRACT_CEILING_SECONDS);
  return { extractSeconds, asrMaxSeconds: Math.min(300, extractSeconds + 2) };
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface VideoAudioCoverageInput {
  extractSeconds: number;
  /** 调用方已知的源时长（B 站 timelengthMs / view 时长），优先于探测值。 */
  knownDurationSeconds?: number;
  probedDurationSeconds?: number;
  asrDurationSeconds?: number;
}

/**
 * 覆盖范围：truncated 当且仅当源时长 > extract + 0.5（298.4s 视频配 298s 提取算完整，298.6s 算截断）；
 * covered = min(ASR 实测时长 ?? 源时长与 extract 的较小者, 源时长, extract)，MP3 padding 溢出不会顶高显示值。
 */
export function computeVideoAudioCoverage(input: VideoAudioCoverageInput): { coveredSeconds: number; totalDurationSeconds: number | undefined; truncated: boolean } {
  const { extractSeconds } = input;
  const sourceDuration = positive(input.knownDurationSeconds) ?? positive(input.probedDurationSeconds);
  const truncated = sourceDuration !== undefined && sourceDuration > extractSeconds + 0.5;
  const rawCovered = positive(input.asrDurationSeconds) ?? (sourceDuration !== undefined ? Math.min(sourceDuration, extractSeconds) : extractSeconds);
  const coveredSeconds = sourceDuration !== undefined
    ? Math.min(rawCovered, sourceDuration, extractSeconds)
    : Math.min(rawCovered, extractSeconds);
  return { coveredSeconds, totalDurationSeconds: sourceDuration, truncated };
}

/**
 * 长视频前缀字节数（undefined = 整轨下载）：仅当 源时长 > extract + 15、bandwidth > 0 且预估整轨 > 6 MiB 才切；
 * prefix = ceil((bandwidth / 8) × (extract + 30) × 1.5) + 512 KiB，夹在 [2 MiB, 16 MiB]。
 */
export function biliAudioPrefixBytes(input: { bandwidth: number; durationSeconds: number | undefined; extractSeconds: number }): number | undefined {
  const durationSeconds = positive(input.durationSeconds);
  const bandwidth = positive(input.bandwidth);
  if (durationSeconds === undefined || bandwidth === undefined) return undefined;
  if (durationSeconds <= input.extractSeconds + BILI_AUDIO_PREFIX_SHORT_TAIL_SECONDS) return undefined;
  if ((bandwidth / 8) * durationSeconds <= BILI_AUDIO_PREFIX_FULL_TRACK_BYTES) return undefined;
  const prefixBytes = Math.ceil((bandwidth / 8) * (input.extractSeconds + BILI_AUDIO_PREFIX_PAD_SECONDS) * BILI_AUDIO_PREFIX_SAFETY) + BILI_AUDIO_PREFIX_MARGIN_BYTES;
  return Math.min(BILI_AUDIO_MAX_BYTES, Math.max(BILI_AUDIO_RANGE_MIN_BYTES, prefixBytes));
}

// ---------------------------------------------------------------------------
// 缺省实现：ffprobe / ffmpeg / 下载
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function numOf(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

const defaultProbe: VideoAudioProbeImpl = async (inputPath, format, signal) => {
  const result = await spawnCapture("ffprobe", buildVideoAudioProbeArgs(inputPath, format), { timeoutMs: PROBE_TIMEOUT_MS, signal, maxBytes: PROBE_OUTPUT_MAX_BYTES });
  if (signal.aborted) throw toAbortError(signal.reason);
  if (result.status !== 0) throw new Error("video_audio_probe_failed");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.toString("utf8"));
  } catch {
    throw new Error("video_audio_probe_failed");
  }
  const root = isRecord(parsed) ? parsed : {};
  const streams = Array.isArray(root["streams"]) ? root["streams"] : [];
  const hasAudio = streams.some((stream) => isRecord(stream) && stream["codec_type"] === "audio");
  const duration = numOf(isRecord(root["format"]) ? root["format"]["duration"] : undefined);
  return { hasAudio, ...(duration > 0 ? { durationSeconds: duration } : {}) };
};

const defaultExtract: VideoAudioExtractImpl = async (inputPath, outputPath, format, extractSeconds, signal) => {
  const result = await spawnCapture("ffmpeg", buildVideoAudioExtractArgs(inputPath, outputPath, format, extractSeconds), { timeoutMs: EXTRACT_TIMEOUT_MS, signal, maxBytes: FFMPEG_OUTPUT_MAX_BYTES });
  if (signal.aborted) throw toAbortError(signal.reason);
  if (result.status === null) throw new Error("ffmpeg 未正常结束（超时 / 被取消 / 输出超限）");
  if (result.status !== 0) throw new Error(`ffmpeg 退出码 ${result.status}`);
};

const defaultDownload: BiliAudioDownloadImpl = (raw, file, options, signal) => downloadBiliAudioToFile(raw, file, options, signal);

// ---------------------------------------------------------------------------
// 本地文件：魔数 → probe → extract → ASR
// ---------------------------------------------------------------------------

/** 只读打开并读前 16 字节；文件不存在 / 不可读抛错由调用方归为 failed。 */
function readContainerHead(inputPath: string): Uint8Array {
  const fd = openSync(inputPath, "r");
  try {
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** 取消原样上抛：只要调用方 signal 已中止，任何阶段抛出的错误都归一为 AbortError（在 catch 里调用）。 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw toAbortError(signal.reason);
}

/** 临时产物清理：只动本模块在 workDir 里创建的固定文件名；清理失败绝不掩盖转写主结果（调用方 tmp 目录整体回收兜底）。 */
function removeTemp(path: string): void {
  try {
    rmSync(path, { force: true, recursive: true });
  } catch {
    /* 忽略：产物路径被占成目录 / 权限漂移等罕见情形，交给外层 tmp 目录回收 */
  }
}

function asrFailureReason(error: unknown): string {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && /^[a-z_]{1,32}$/.test(reason) ? reason : "asr_failed";
}

/**
 * 转写正文的二次防御清洗：合并 ASR 层的截断标注与本层按 `maxChars + 1` 码点清洗后是否仍超长，
 * 超长才截到 maxChars（不劈代理对）。时长维度（truncated / 覆盖范围）与此无关，调用方据 textTruncated
 * 改口「正文已达长度上限」而不是「完整」。
 */
export function clipVideoTranscript(raw: string, maxChars: number, flaggedByAsr = false): { text: string; textTruncated: boolean } {
  const cleaned = sanitizeExternalText(raw, { maxLen: maxChars + 1 }).replace(/\s+/g, " ").trim();
  const textTruncated = flaggedByAsr || [...cleaned].length > maxChars;
  return { text: textTruncated ? [...cleaned].slice(0, maxChars).join("") : cleaned, textTruncated };
}

interface ExtractJob {
  inputPath: string;
  knownDurationSeconds?: number;
  maxSeconds: number;
  workDir: string;
}

/** 魔数 → ffprobe → ffmpeg 有界提取 → 读入内存并删产物 → asrClient → 清洗 → 覆盖范围。 */
async function extractAndTranscribe(job: ExtractJob, deps: VideoAudioDeps, signal?: AbortSignal): Promise<VideoAudioResult> {
  if (signal?.aborted) throw toAbortError(signal.reason);
  try {
    assertLocalPath(job.inputPath);
    assertLocalPath(job.workDir);
  } catch {
    return { kind: "failed", reason: "invalid_path" };
  }
  let format: StandaloneVideoContainer | undefined;
  try {
    format = detectStandaloneVideoContainer(readContainerHead(job.inputPath));
  } catch {
    return { kind: "failed", reason: "unreadable_input" };
  }
  if (!format) return { kind: "failed", reason: "unsupported_container" };

  const probe = deps.probe ?? defaultProbe;
  const extract = deps.extract ?? defaultExtract;
  const probeSignal = signal ?? new AbortController().signal;
  let probed: VideoAudioProbe;
  try {
    probed = await probe(job.inputPath, format, probeSignal);
  } catch {
    throwIfAborted(signal);
    return { kind: "failed", reason: "probe_failed" };
  }
  if (signal?.aborted) throw toAbortError(signal.reason);
  if (!probed.hasAudio) return { kind: "no_audio" };

  const { extractSeconds, asrMaxSeconds } = videoAudioExtractSeconds(job.maxSeconds);
  const outputPath = join(job.workDir, "audio-extract.mp3");
  let mp3: Buffer;
  try {
    try {
      await extract(job.inputPath, outputPath, format, extractSeconds, probeSignal);
    } catch {
      throwIfAborted(signal);
      return { kind: "failed", reason: "extract_failed" };
    }
    if (signal?.aborted) throw toAbortError(signal.reason);
    try {
      const stat = statSync(outputPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INLINE_AUDIO_BYTES) return { kind: "failed", reason: "extract_invalid_output" };
      mp3 = readFileSync(outputPath);
    } catch {
      return { kind: "failed", reason: "extract_invalid_output" };
    }
  } finally {
    removeTemp(outputPath);
  }

  let res: AsrTranscribeResult;
  try {
    res = await deps.asrClient.transcribeAudio(
      { bytes: mp3, formatHint: "mp3", maxSeconds: asrMaxSeconds, maxChars: VIDEO_AUDIO_MAX_CHARS, timeoutMs: VIDEO_ASR_REQUEST_TIMEOUT_MS },
      signal,
    );
  } catch (error) {
    throwIfAborted(signal);
    return { kind: "failed", reason: asrFailureReason(error) };
  }
  if (signal?.aborted) throw toAbortError(signal.reason);
  const transcript = clipVideoTranscript(res.text, VIDEO_AUDIO_MAX_CHARS, res.textTruncated === true);
  if (res.empty || !transcript.text) return { kind: "empty" };
  const coverage = computeVideoAudioCoverage({
    extractSeconds,
    knownDurationSeconds: job.knownDurationSeconds,
    probedDurationSeconds: probed.durationSeconds,
    asrDurationSeconds: res.durationSeconds,
  });
  return {
    kind: "ok",
    text: transcript.text,
    textTruncated: transcript.textTruncated,
    coveredSeconds: coverage.coveredSeconds,
    ...(coverage.totalDurationSeconds !== undefined ? { totalDurationSeconds: coverage.totalDurationSeconds } : {}),
    truncated: coverage.truncated,
  };
}

/** QQ 群视频（已安全落盘的本地文件）：调用方给 workDir 存临时 MP3，产物用后即删。 */
export async function transcribeLocalVideoAudio(
  input: { file: string; knownDurationSeconds?: number; maxSeconds: number; workDir: string },
  deps: VideoAudioDeps,
  signal?: AbortSignal,
): Promise<VideoAudioResult> {
  return extractAndTranscribe({ inputPath: input.file, knownDurationSeconds: input.knownDurationSeconds, maxSeconds: input.maxSeconds, workDir: input.workDir }, deps, signal);
}

// ---------------------------------------------------------------------------
// B 站 DASH 音轨：清单 → 候选 → 下载（Range 前缀 + 回退）→ 本地提取链路
// ---------------------------------------------------------------------------

interface BiliCandidate {
  url: string;
  bandwidth: number;
}

/** 按码率升序展开 [baseUrl, ...backupUrls]，去重并只留 https + 443 + 白名单域名的地址，最多 BILI_AUDIO_MAX_CANDIDATES 个。 */
export function biliAudioCandidatesOf(manifest: BiliPlayurlAudio): BiliCandidate[] {
  const tracks = [...manifest.tracks]
    .filter((track) => track && typeof track.baseUrl === "string")
    .sort((a, b) => (numOf(a.bandwidth) || Number.MAX_SAFE_INTEGER) - (numOf(b.bandwidth) || Number.MAX_SAFE_INTEGER));
  const seen = new Set<string>();
  const out: BiliCandidate[] = [];
  for (const track of tracks) {
    const bandwidth = numOf(track.bandwidth);
    for (const url of [track.baseUrl, ...(Array.isArray(track.backupUrls) ? track.backupUrls : [])]) {
      if (typeof url !== "string" || seen.has(url) || !isAllowedBiliAudioUrl(url)) continue;
      seen.add(url);
      out.push({ url, bandwidth });
      if (out.length >= BILI_AUDIO_MAX_CANDIDATES) return out;
    }
  }
  return out;
}

function downloadFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === "video_too_large") return "too_large";
  if (message === "video_source_invalid") return "source_invalid";
  return "download_failed";
}

/** 下载内容本身不是合法容器的失败：换一个 CDN 地址可能就好，交给下一候选；不触发同地址的整轨回退（文件头不会变）。 */
const BAD_CONTENT_REASONS: ReadonlySet<string> = new Set(["unsupported_container", "unreadable_input", "invalid_path"]);

/**
 * 206 前缀下载成功后才允许回退整轨的失败白名单：只有「前缀字节本身不足以解码 / 提取」才值得整轨重来一次。
 * ASR（http_error / timeout / no_key / too_long / bad_response …）、网络、配额、凭据类失败换整轨结果一样，
 * 直接定局——绝不整轨重下、绝不二次调 ASR 重复计费。
 */
const PREFIX_DECODE_FAILURE_REASONS: ReadonlySet<string> = new Set(["probe_failed", "extract_failed", "extract_invalid_output"]);

/**
 * 单个候选：需要前缀时先带 Range 下载（416 → 无 Range 重试一次；206 → 提取失败则无 Range 整轨再试一次），
 * 每次下载到独立文件名并在 finally 清理。返回 undefined 表示本候选彻底失败（reason 记在 lastFailure）。
 */
async function tryBiliCandidate(
  candidate: BiliCandidate,
  index: number,
  job: { bvid: string; cid: string; sourceDurationSeconds: number | undefined; extractSeconds: number; maxSeconds: number; workDir: string },
  deps: VideoAudioDeps,
  signal: AbortSignal | undefined,
  lastFailure: { reason: string },
): Promise<VideoAudioResult | undefined> {
  const download = deps.download ?? defaultDownload;
  const file = join(job.workDir, `bili-audio-${index}.m4a`);
  const prefixBytes = biliAudioPrefixBytes({ bandwidth: candidate.bandwidth, durationSeconds: job.sourceDurationSeconds, extractSeconds: job.extractSeconds });
  const wantsPrefix = prefixBytes !== undefined;
  const optionsWith = (withRange: boolean): BiliAudioDownloadOptions => ({ maxBytes: BILI_AUDIO_MAX_BYTES, ...(withRange && prefixBytes !== undefined ? { rangeEnd: prefixBytes - 1 } : {}) });
  const local = (known: number | undefined): ExtractJob => ({ inputPath: file, knownDurationSeconds: known, maxSeconds: job.maxSeconds, workDir: job.workDir });

  /** 下载并提取一次；返回 undefined = 需要回退整轨（416 / 206 前缀解码失败），其它结局直接返回。 */
  const attempt = async (withRange: boolean): Promise<{ fallback: boolean; result?: VideoAudioResult; failure: string }> => {
    let downloaded: BiliAudioDownloadResult;
    try {
      downloaded = await download(candidate.url, file, optionsWith(withRange), signal);
    } catch (error) {
      throwIfAborted(signal);
      const message = error instanceof Error ? error.message : "";
      if (withRange && message === "bili_audio_range_not_satisfiable") return { fallback: true, failure: "range_not_satisfiable" };
      return { fallback: false, failure: downloadFailureReason(error) };
    }
    if (signal?.aborted) throw toAbortError(signal.reason);
    const result = await extractAndTranscribe(local(job.sourceDurationSeconds), deps, signal);
    if (withRange && downloaded.statusCode === 206 && result.kind === "failed" && PREFIX_DECODE_FAILURE_REASONS.has(result.reason)) return { fallback: true, failure: result.reason };
    return { fallback: false, result, failure: result.kind === "failed" ? result.reason : "" };
  };

  try {
    let outcome = await attempt(wantsPrefix);
    if (outcome.fallback) {
      removeTemp(file);
      outcome = await attempt(false);
    }
    // 下载到的字节本身不是合法容器：换 CDN 地址才可能不同，交给下一个候选；媒体层失败（无音轨 / 解码 / ASR）换地址也一样，直接定局
    if (!outcome.result || (outcome.result.kind === "failed" && BAD_CONTENT_REASONS.has(outcome.result.reason))) {
      lastFailure.reason = outcome.failure;
      return undefined;
    }
    if (outcome.result.kind === "failed") lastFailure.reason = outcome.result.reason;
    return outcome.result;
  } finally {
    removeTemp(file);
  }
}

/** B 站视频音轨：清单经 fetchPlayurlAudio 取，音轨下载走 video-download.ts 的 DNS 固定安全内核，再复用本地提取链路。 */
export async function transcribeBiliVideoAudio(
  input: { bvid: string; cid: string; durationSeconds?: number; maxSeconds: number; workDir: string },
  deps: VideoAudioDeps,
  signal?: AbortSignal,
): Promise<VideoAudioResult> {
  if (signal?.aborted) throw toAbortError(signal.reason);
  const fetchPlayurlAudio = deps.fetchPlayurlAudio;
  if (!fetchPlayurlAudio) return { kind: "failed", reason: "playurl_unavailable" };
  const probeSignal = signal ?? new AbortController().signal;
  let manifest: BiliPlayurlAudio;
  try {
    manifest = await fetchPlayurlAudio(input.bvid, input.cid, probeSignal);
  } catch {
    throwIfAborted(signal);
    return { kind: "failed", reason: "playurl_failed" };
  }
  if (signal?.aborted) throw toAbortError(signal.reason);
  const tracks = Array.isArray(manifest?.tracks) ? manifest.tracks : [];
  if (!tracks.length) return { kind: "no_audio" };
  const candidates = biliAudioCandidatesOf(manifest);
  if (!candidates.length) return { kind: "failed", reason: "no_allowed_audio_url" };

  const { extractSeconds } = videoAudioExtractSeconds(input.maxSeconds);
  const sourceDurationSeconds = positive(positive(manifest.timelengthMs && manifest.timelengthMs / 1000) ?? input.durationSeconds);
  const lastFailure: { reason: string } = { reason: "download_failed" };
  for (const [index, candidate] of candidates.entries()) {
    const result = await tryBiliCandidate(candidate, index, { bvid: input.bvid, cid: input.cid, sourceDurationSeconds, extractSeconds, maxSeconds: input.maxSeconds, workDir: input.workDir }, deps, signal, lastFailure);
    if (result) return result;
    if (signal?.aborted) throw toAbortError(signal.reason);
  }
  return { kind: "failed", reason: lastFailure.reason };
}
