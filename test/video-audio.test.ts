/**
 * 视频音轨提取与转写（src/media/video-audio.ts）：QQ 群视频本地文件与 B 站 DASH 音轨共用。
 *
 * 守卫的安全边界：
 *  - 外部 URL 绝不进 ffmpeg / ffprobe：只读本地文件前 16 字节验 4 类独立容器魔数，不匹配直接 failed（零子进程）；
 *  - 显式 `-f <format>` + `-protocol_whitelist file,pipe`，仅 mov 容器传 MOV 私有 drefs 选项，非 MOV 绝不传；
 *  - 有界截取只在提取器（extractSeconds ≤ 298、asrMaxSeconds = extract + 2），覆盖范围 / 截断判定按设计公式；
 *  - B 站音轨：回调取清单（零反向依赖 bili-client）、域名白名单过滤、按码率升序最多试 2 个候选、
 *    Range 前缀 416 / 206 解码失败回退整轨、临时文件用后即删；
 *  - 任何失败优雅降级为 VideoAudioResult，外部 AbortSignal 取消原样抛 AbortError。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsrUnavailableError, type AsrTranscribeInput, type AsrTranscribeResult } from "../src/asr.ts";
import type { BiliClient } from "../src/external/bili-client.ts";
import {
  VIDEO_AUDIO_BUDGET_MS,
  VIDEO_AUDIO_DEFAULT_MAX_SECONDS,
  VIDEO_AUDIO_MAX_CHARS,
  VIDEO_ASR_REQUEST_TIMEOUT_MS,
  biliAudioPrefixBytes,
  buildVideoAudioExtractArgs,
  buildVideoAudioProbeArgs,
  computeVideoAudioCoverage,
  detectStandaloneVideoContainer,
  transcribeBiliVideoAudio,
  transcribeLocalVideoAudio,
  videoAudioExtractSeconds,
  type BiliPlayurlAudio,
  type BiliPlayurlAudioTrack,
  type FetchPlayurlAudio,
  type VideoAudioDeps,
  type VideoAudioProbe,
  type VideoAudioResult,
  type VideoAudioTranscriber,
} from "../src/media/video-audio.ts";
import { BILI_AUDIO_MAX_BYTES, isAllowedBiliAudioUrl, type BiliAudioDownloadOptions, type BiliAudioDownloadResult } from "../src/media/video-download.ts";

// ─────────────────────────────────────────────────────────────────────────────
// 类型级契约：bili-client 的 playurlAudio 必须能直接当 fetchPlayurlAudio 回调用（两模块零 import 也形状一致）
// ─────────────────────────────────────────────────────────────────────────────
type Assert<T extends true> = T;
type _PlayurlAudioCompatible = Assert<NonNullable<BiliClient["playurlAudio"]> extends FetchPlayurlAudio ? true : false>;

const MIB = 1024 * 1024;

function ascii(text: string, fill = 16): Uint8Array {
  const out = new Uint8Array(fill);
  for (let i = 0; i < text.length && i < fill; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function withBytes(head: number[], fill = 16): Uint8Array {
  const out = new Uint8Array(fill);
  out.set(head.slice(0, fill), 0);
  return out;
}

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), "yg-va-test-"));
}

function fakeMp3(bytes = 32): Buffer {
  // ID3 魔数 + 填充，足以让「读回的字节原样交给 ASR」可断言
  const out = Buffer.alloc(bytes, 0x55);
  out.write("ID3\x04\x00", 0, "latin1");
  return out;
}

interface FakeAsrCall {
  input: AsrTranscribeInput;
  signal: AbortSignal | undefined;
}

interface FakeAsr {
  calls: FakeAsrCall[];
  deps: { provider: string; modelId: string; transcribeAudio: VideoAudioTranscriber };
}

/** 假 ASR：记录每次入参，按脚本回结果 / 抛错。 */
function fakeAsr(script: (call: FakeAsrCall, index: number) => Promise<AsrTranscribeResult>): FakeAsr {
  const calls: FakeAsrCall[] = [];
  const deps: FakeAsr["deps"] = {
    provider: "faux",
    modelId: "faux-asr",
    transcribeAudio: async (input, signal) => {
      const call = { input, signal };
      calls.push(call);
      return script(call, calls.length - 1);
    },
  };
  return { calls, deps };
}

interface ProbeCall {
  inputPath: string;
  format: string;
}

interface ExtractCall {
  inputPath: string;
  outputPath: string;
  format: string;
  extractSeconds: number;
  signal: AbortSignal | undefined;
}

/** 假 probe / extract：记录调用；extract 默认把 fakeMp3 写到 outputPath。 */
function fakeMedia(options: {
  probe?: (call: ProbeCall) => VideoAudioProbe | Promise<VideoAudioProbe>;
  extract?: (call: ExtractCall) => void | Promise<void>;
} = {}) {
  const probes: ProbeCall[] = [];
  const extracts: ExtractCall[] = [];
  const deps: Pick<VideoAudioDeps, "probe" | "extract"> = {
    probe: async (inputPath, format) => {
      const call = { inputPath, format };
      probes.push(call);
      return options.probe ? options.probe(call) : { hasAudio: true, durationSeconds: 200 };
    },
    extract: async (inputPath, outputPath, format, extractSeconds, signal) => {
      const call = { inputPath, outputPath, format, extractSeconds, signal };
      extracts.push(call);
      if (options.extract) return options.extract(call);
      writeFileSync(outputPath, fakeMp3());
    },
  };
  return { probes, extracts, deps };
}

interface DownloadCall {
  raw: string;
  file: string;
  options: BiliAudioDownloadOptions;
  signal: AbortSignal | undefined;
}

/** 假 B 站音轨下载：记录调用；默认回 200 整轨并落一个 fMP4 魔数文件。 */
function fakeDownload(script?: (call: DownloadCall) => BiliAudioDownloadResult | Promise<BiliAudioDownloadResult>) {
  const calls: DownloadCall[] = [];
  const deps: NonNullable<VideoAudioDeps["download"]> = async (raw, file, options, signal) => {
    const call = { raw, file, options, signal };
    calls.push(call);
    if (script) return script(call);
    writeFileSync(file, withBytes([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 32));
    return { statusCode: 200, bytesWritten: 32 };
  };
  return { calls, deps };
}

function track(baseUrl: string, bandwidth: number, backupUrls: string[] = [], extra: Partial<BiliPlayurlAudioTrack> = {}): BiliPlayurlAudioTrack {
  return { baseUrl, bandwidth, backupUrls, mimeType: "audio/mp4", codec: "mp4a.40.2", ...extra };
}

function fetchOf(manifest: BiliPlayurlAudio | Error, seen?: { bvid: string; cid: string; signal: AbortSignal | undefined }[]): FetchPlayurlAudio {
  return async (bvid, cid, signal) => {
    seen?.push({ bvid, cid, signal });
    if (manifest instanceof Error) throw manifest;
    return manifest;
  };
}

const OK_ASR: AsrTranscribeResult = {
  text: "大家好，今天聊聊这个视频。",
  empty: false,
  format: "mp3",
  durationSeconds: 180.036,
  latencyMs: 12,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
};

const BV = "BV1eqZJYaESc";

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数
// ─────────────────────────────────────────────────────────────────────────────

test("detectStandaloneVideoContainer：只认 mov / matroska / avi / m4v 四类独立容器魔数，HLS / HTML / 图片 / 音频 / 短文件一律 undefined", () => {
  for (const brand of ["ftyp", "styp", "moov", "mdat", "wide", "free", "skip"]) {
    const head = withBytes([0, 0, 0, 0x18]);
    for (let i = 0; i < 4; i++) head[4 + i] = brands(brand, i);
    assert.equal(detectStandaloneVideoContainer(head), "mov", `mov brand ${brand}`);
  }
  assert.equal(detectStandaloneVideoContainer(withBytes([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86, 0x81, 0x01])), "matroska", "MKV / WebM EBML 魔数");
  const avi = withBytes([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20]);
  assert.equal(detectStandaloneVideoContainer(avi), "avi");
  assert.equal(detectStandaloneVideoContainer(withBytes([0, 0, 1, 0xb0, 0x0a])), "m4v", "MPEG-4 VOS start code");
  assert.equal(detectStandaloneVideoContainer(withBytes([0, 0, 1, 0xb5, 0x0a])), "m4v", "MPEG-4 visual object start code");
  for (const [label, bytes] of [
    ["HLS 播放列表", ascii("#EXTM3U\n#EXT-X-VERSION:3")],
    ["HTML", ascii("<!DOCTYPE html>")],
    ["concat 文本", ascii("file '/etc/passwd'")],
    ["MP3", withBytes([0x49, 0x44, 0x33, 0x04, 0, 0])],
    ["WAV（RIFF 但不是 AVI）", withBytes([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])],
    ["RIFF 但不足 12 字节", withBytes([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x41, 0x56], 10)],
    ["OggS", ascii("OggS\x00\x02")],
    ["PNG", withBytes([0x89, 0x50, 0x4e, 0x47])],
    ["FLV", ascii("FLV\x01")],
    [" MPEG-TS 同步字节 0x47", withBytes([0x47, 0x40, 0x00, 0x10])],
    ["mov 魔数不足 8 字节", withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79], 7)],
    ["空", new Uint8Array(0)],
  ] as const) {
    assert.equal(detectStandaloneVideoContainer(bytes), undefined, label);
  }
});

function brands(brand: string, i: number): number {
  return brand.charCodeAt(i);
}

test("buildVideoAudioProbeArgs / buildVideoAudioExtractArgs：显式 -f、file,pipe 白名单、仅 mov 传 drefs 选项、有界截取参数齐全且不含任何 URL", () => {
  const inMov = "/tmp/x/in.mp4";
  const out = "/tmp/x/audio-extract.mp3";
  const probeMov = buildVideoAudioProbeArgs(inMov, "mov");
  assert.deepEqual(probeMov, [
    "-v", "error", "-f", "mov", "-protocol_whitelist", "file,pipe", "-enable_drefs", "0", "-use_absolute_path", "0",
    "-select_streams", "a:0", "-show_entries", "stream=codec_type:format=duration", "-of", "json", inMov,
  ]);
  for (const format of ["matroska", "avi", "m4v"] as const) {
    const probe = buildVideoAudioProbeArgs("/tmp/x/in.bin", format);
    assert.deepEqual(probe, [
      "-v", "error", "-f", format, "-protocol_whitelist", "file,pipe",
      "-select_streams", "a:0", "-show_entries", "stream=codec_type:format=duration", "-of", "json", "/tmp/x/in.bin",
    ], `非 MOV 容器 ${format} 绝不传 MOV 私有选项`);
    assert.equal(probe.includes("-enable_drefs"), false);
    assert.equal(probe.includes("-use_absolute_path"), false);
  }

  const extractMov = buildVideoAudioExtractArgs(inMov, out, "mov", 180);
  assert.deepEqual(extractMov, [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-f", "mov", "-protocol_whitelist", "file,pipe", "-enable_drefs", "0", "-use_absolute_path", "0",
    "-i", inMov,
    "-vn", "-sn", "-dn", "-map", "0:a:0", "-t", "180",
    "-ac", "1", "-ar", "16000", "-acodec", "libmp3lame", "-b:a", "64k", "-fs", "6M",
    "-y", out,
  ]);
  const extractMkv = buildVideoAudioExtractArgs("/tmp/x/in.mkv", out, "matroska", 298);
  assert.deepEqual(extractMkv, [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-f", "matroska", "-protocol_whitelist", "file,pipe",
    "-i", "/tmp/x/in.mkv",
    "-vn", "-sn", "-dn", "-map", "0:a:0", "-t", "298",
    "-ac", "1", "-ar", "16000", "-acodec", "libmp3lame", "-b:a", "64k", "-fs", "6M",
    "-y", out,
  ]);
  for (const args of [probeMov, extractMov, extractMkv]) {
    assert.equal(args.some((a) => /:\/\//.test(a)), false, "参数里绝不出现 URL");
    assert.equal(args.includes("-t"), args !== probeMov, "有界 -t 只在提取参数里");
  }

  // 非绝对路径 / 带 scheme / 以 - 开头的路径直接拒绝（防参数注入与网络协议）
  for (const bad of ["relative/in.mp4", "https://evil.example/in.mp4", "-i", "file:///etc/passwd", ""]) {
    assert.throws(() => buildVideoAudioProbeArgs(bad, "mov"), /invalid_path/, bad);
    assert.throws(() => buildVideoAudioExtractArgs("/tmp/x/in.mp4", bad, "mov", 180), /invalid_path/, bad);
    assert.throws(() => buildVideoAudioExtractArgs(bad, "/tmp/x/out.mp3", "mov", 180), /invalid_path/, bad);
  }
  // extractSeconds 必须是 15–300 的整数
  for (const bad of [0, 14, 301, 60.5, NaN, -1]) {
    assert.throws(() => buildVideoAudioExtractArgs("/tmp/x/in.mp4", out, "mov", bad), /invalid_extract_seconds/, String(bad));
  }
});

test("videoAudioExtractSeconds：requestedMax 夹到 15–300 并向下取整，extractSeconds ≤ 298，asrMaxSeconds = min(300, extract + 2)", () => {
  assert.equal(VIDEO_AUDIO_DEFAULT_MAX_SECONDS, 180);
  assert.deepEqual(videoAudioExtractSeconds(180), { extractSeconds: 180, asrMaxSeconds: 182 });
  assert.deepEqual(videoAudioExtractSeconds(300), { extractSeconds: 298, asrMaxSeconds: 300 }, "300s 配额实际切 298s 给 LAME padding 留余量");
  assert.deepEqual(videoAudioExtractSeconds(299), { extractSeconds: 298, asrMaxSeconds: 300 });
  assert.deepEqual(videoAudioExtractSeconds(15), { extractSeconds: 15, asrMaxSeconds: 17 });
  assert.deepEqual(videoAudioExtractSeconds(1), { extractSeconds: 15, asrMaxSeconds: 17 }, "低于下限夹到 15");
  assert.deepEqual(videoAudioExtractSeconds(400), { extractSeconds: 298, asrMaxSeconds: 300 }, "超上限夹到 300 再受 298 封顶");
  assert.deepEqual(videoAudioExtractSeconds(60.9), { extractSeconds: 60, asrMaxSeconds: 62 }, "小数向下取整");
  for (const bad of [NaN, Infinity, -Infinity]) assert.deepEqual(videoAudioExtractSeconds(bad), { extractSeconds: 180, asrMaxSeconds: 182 }, `非法 ${String(bad)} 回缺省 180`);
});

test("computeVideoAudioCoverage：truncated = 源时长 > extract + 0.5；covered = min(ASR 时长, 源时长, extract)", () => {
  // 180s 视频配 180s → 完整 3:00（MP3 padding 的 180.036 不得把 covered 顶到 181 或误标截断）
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: 180, asrDurationSeconds: 180.036 }), { coveredSeconds: 180, totalDurationSeconds: 180, truncated: false });
  // 182s 视频 → 仅前 3:00，共 3:02
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: 182, asrDurationSeconds: 180.03 }), { coveredSeconds: 180, totalDurationSeconds: 182, truncated: true });
  // 300s 视频配 300s（extract=298）→ 仅前 4:58，共 5:00，绝不误标完整
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 298, knownDurationSeconds: 300, asrDurationSeconds: 298.05 }), { coveredSeconds: 298, totalDurationSeconds: 300, truncated: true });
  // 源时长 298.4（≤ extract + 0.5）视为完整；covered 仍被 extract 封顶到 298（显示 4:58 与总时长一致）
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 298, knownDurationSeconds: 298.4, asrDurationSeconds: 298.4 }), { coveredSeconds: 298, totalDurationSeconds: 298.4, truncated: false });
  // 源时长 298.6（> extract + 0.5）视为截断
  assert.equal(computeVideoAudioCoverage({ extractSeconds: 298, knownDurationSeconds: 298.6, asrDurationSeconds: 298.5 }).truncated, true);
  // 短视频（60s < extract）：完整 1:00
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: 60, asrDurationSeconds: 60.02 }), { coveredSeconds: 60, totalDurationSeconds: 60, truncated: false });
  // ASR 回的时长离谱地大：covered 仍被源时长与 extract 双重封顶
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: 500, asrDurationSeconds: 999 }), { coveredSeconds: 180, totalDurationSeconds: 500, truncated: true });
  // 无已知时长：退回探测时长；再无则 covered = extract、total 缺省、不标截断
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, probedDurationSeconds: 200, asrDurationSeconds: 180.04 }), { coveredSeconds: 180, totalDurationSeconds: 200, truncated: true });
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, probedDurationSeconds: 100 }), { coveredSeconds: 100, totalDurationSeconds: 100, truncated: false });
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180 }), { coveredSeconds: 180, totalDurationSeconds: undefined, truncated: false });
  // 已知时长优先于探测时长；非法值（0 / 负 / NaN）视同缺席
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: 0, probedDurationSeconds: 190, asrDurationSeconds: 0 }), { coveredSeconds: 180, totalDurationSeconds: 190, truncated: true });
  assert.deepEqual(computeVideoAudioCoverage({ extractSeconds: 180, knownDurationSeconds: NaN, probedDurationSeconds: -1 }), { coveredSeconds: 180, totalDurationSeconds: undefined, truncated: false });
});

test("biliAudioPrefixBytes：长视频才切前缀（时长 > extract + 15 且预估整轨 > 6 MiB 且 bandwidth > 0），夹在 2–16 MiB", () => {
  assert.equal(biliAudioPrefixBytes({ bandwidth: 320_000, durationSeconds: 120, extractSeconds: 180 }), undefined, "短视频整轨");
  assert.equal(biliAudioPrefixBytes({ bandwidth: 320_000, durationSeconds: 190, extractSeconds: 180 }), undefined, "时长 ≤ extract + 15 整轨");
  assert.equal(biliAudioPrefixBytes({ bandwidth: 0, durationSeconds: 3600, extractSeconds: 180 }), undefined, "无码率信息不切");
  assert.equal(biliAudioPrefixBytes({ bandwidth: 320_000, durationSeconds: undefined, extractSeconds: 180 }), undefined, "无时长不切");
  // (16000/8)*3600 = 7,200,000 B ≈ 6.87 MiB > 6 MiB → 切；前缀 (2000*210*1.5=630,000)+512 KiB = 1,154,288 → 夹到下限 2 MiB
  assert.equal(biliAudioPrefixBytes({ bandwidth: 16_000, durationSeconds: 3600, extractSeconds: 180 }), 2 * MIB);
  assert.equal(biliAudioPrefixBytes({ bandwidth: 8_000, durationSeconds: 3600, extractSeconds: 180 }), undefined, "预估整轨 3.6 MB ≤ 6 MiB 整轨");
  // (320000/8) * (180 + 30) * 1.5 = 12,600,000；+ 512 KiB = 13,124,288
  assert.equal(biliAudioPrefixBytes({ bandwidth: 320_000, durationSeconds: 600, extractSeconds: 180 }), 13_124_288);
  // 超大码率夹到 16 MiB
  assert.equal(biliAudioPrefixBytes({ bandwidth: 2_000_000, durationSeconds: 3600, extractSeconds: 180 }), BILI_AUDIO_MAX_BYTES);
});

// ─────────────────────────────────────────────────────────────────────────────
// 本地视频（QQ 群视频）
// ─────────────────────────────────────────────────────────────────────────────

test("transcribeLocalVideoAudio：不支持容器直接 failed 且零 probe / 零 extract / 零 ASR", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "disguised.mp4");
    writeFileSync(file, "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:9,\nhttps://evil.example/a.ts\n");
    const asr = fakeAsr(async () => OK_ASR);
    const media = fakeMedia();
    const result = await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps });
    assert.deepEqual(result, { kind: "failed", reason: "unsupported_container" });
    assert.equal(media.probes.length, 0, "魔数不过关绝不启动 ffprobe");
    assert.equal(media.extracts.length, 0);
    assert.equal(asr.calls.length, 0);
    // 缺文件同样 failed（而不是抛 ENOENT）
    const missing = await transcribeLocalVideoAudio({ file: join(dir, "nope.mp4"), maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps });
    assert.equal(missing.kind, "failed");
    // 相对路径 / URL 形态的输入路径直接拒绝
    for (const bad of ["relative.mp4", "https://evil.example/x.mp4"]) {
      const r = await transcribeLocalVideoAudio({ file: bad, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps });
      assert.equal(r.kind, "failed", bad);
    }
    assert.equal(media.probes.length, 0);
    assert.equal(asr.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：probe 报无音轨 → no_audio 零 ffmpeg 零 ASR；probe 失败 → failed probe_failed 零 ffmpeg", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 64));
    const asr = fakeAsr(async () => OK_ASR);
    const silent = fakeMedia({ probe: () => ({ hasAudio: false, durationSeconds: 10 }) });
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...silent.deps }), { kind: "no_audio" });
    assert.equal(silent.probes.length, 1);
    assert.equal(silent.probes[0]!.format, "mov", "容器格式由魔数决定并显式传给 ffprobe");
    assert.equal(silent.extracts.length, 0);
    assert.equal(asr.calls.length, 0);

    const broken = fakeMedia({ probe: () => { throw new Error("ffprobe 退出码 1: Invalid data found"); } });
    const r = await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...broken.deps });
    assert.deepEqual(r, { kind: "failed", reason: "probe_failed" });
    assert.equal(broken.extracts.length, 0, "probe 失败不再启 ffmpeg");
    assert.equal(asr.calls.length, 0);
    assert.deepEqual(readdirSync(dir), ["v.mp4"], "不留任何临时文件");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：成功链路——提取参数 / ASR 入参 / 清洗 / 覆盖范围 / 临时文件用后即删", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x56, 0x20], 64));
    const mp3 = fakeMp3(48);
    const media = fakeMedia({ extract: (call) => { writeFileSync(call.outputPath, mp3); } });
    const asr = fakeAsr(async () => ({ ...OK_ASR, text: "  大家好\u202E，今天\u0007聊聊\u200B这个视频。\n\n第二句  " }));
    const caller = new AbortController();
    const result = await transcribeLocalVideoAudio({ file, knownDurationSeconds: 182.4, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps }, caller.signal);
    assert.deepEqual(result, {
      kind: "ok",
      text: "大家好，今天 聊聊这个视频。 第二句",
      textTruncated: false,
      coveredSeconds: 180,
      totalDurationSeconds: 182.4,
      truncated: true,
    });
    assert.equal(media.probes.length, 1);
    assert.equal(media.extracts.length, 1);
    const ex = media.extracts[0]!;
    assert.equal(ex.inputPath, file);
    assert.equal(ex.outputPath, join(dir, "audio-extract.mp3"), "输出落在调用方给的 workDir 固定文件名");
    assert.equal(ex.format, "mov");
    assert.equal(ex.extractSeconds, 180);
    assert.equal(ex.signal, caller.signal, "提取阶段带调用方 signal");
    assert.equal(asr.calls.length, 1);
    assert.deepEqual(
      { ...asr.calls[0]!.input, bytes: Buffer.from(asr.calls[0]!.input.bytes) },
      { bytes: mp3, formatHint: "mp3", maxSeconds: 182, maxChars: VIDEO_AUDIO_MAX_CHARS, timeoutMs: VIDEO_ASR_REQUEST_TIMEOUT_MS },
      "ASR 入参：mp3 提示、asrMaxSeconds = extract + 2、2400 字、30s 请求超时，字节原样",
    );
    assert.equal(VIDEO_AUDIO_MAX_CHARS, 2400);
    assert.equal(VIDEO_ASR_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(VIDEO_AUDIO_BUDGET_MS, 35_000);
    assert.equal(asr.calls[0]!.signal, caller.signal, "ASR 阶段带同一个调用方 signal");
    assert.equal(existsSync(join(dir, "audio-extract.mp3")), false, "临时 MP3 读入内存后立即删除");
    assert.deepEqual(readdirSync(dir), ["v.mp4"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：extract 失败 / 产物为空或超 7 MiB → failed，零 ASR，临时产物清理", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x56, 0x20], 64));
    const asr = fakeAsr(async () => OK_ASR);
    const mkv = join(dir, "v.mkv");
    writeFileSync(mkv, withBytes([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4], 64));

    const boom = fakeMedia({ extract: () => { throw new Error("ffmpeg 退出码 1: moov atom not found"); } });
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...boom.deps }), { kind: "failed", reason: "extract_failed" });
    const noFile = fakeMedia({ extract: () => undefined });
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...noFile.deps }), { kind: "failed", reason: "extract_invalid_output" }, "ffmpeg 没产物");
    const emptyOut = fakeMedia({ extract: (call) => { writeFileSync(call.outputPath, Buffer.alloc(0)); } });
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...emptyOut.deps }), { kind: "failed", reason: "extract_invalid_output" }, "0 字节产物");
    const huge = fakeMedia({ extract: (call) => { writeFileSync(call.outputPath, Buffer.alloc(7 * MIB + 1)); } });
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...huge.deps }), { kind: "failed", reason: "extract_invalid_output" }, "超 MAX_INLINE_AUDIO_BYTES");
    const asDir = fakeMedia({ extract: () => undefined });
    // 产物路径被占成目录：同样 invalid_output 而非 EISDIR 崩溃
    mkdirSync(join(dir, "audio-extract.mp3"));
    assert.deepEqual(await transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...asDir.deps }), { kind: "failed", reason: "extract_invalid_output" });
    rmSync(join(dir, "audio-extract.mp3"), { recursive: true, force: true });
    // 非 MOV 容器走全程：format=matroska 透传给 probe / extract
    const ok = fakeMedia();
    const r = await transcribeLocalVideoAudio({ file: mkv, knownDurationSeconds: 100, maxSeconds: 300, workDir: dir }, { asrClient: asr.deps, ...ok.deps });
    assert.equal(r.kind, "ok");
    assert.equal(ok.probes[0]!.format, "matroska");
    assert.equal(ok.extracts[0]!.format, "matroska");
    assert.equal(ok.extracts[0]!.extractSeconds, 298, "300s 配额实际切 298s");
    assert.equal(asr.calls.length, 1, "前面全部失败路径零 ASR，只有最后这条成功链路调了 1 次");
    assert.deepEqual(readdirSync(dir).sort(), ["v.mkv", "v.mp4"], "临时产物全部清理");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：ASR 返回空 → empty；ASR 抛 AsrUnavailableError → failed 带 reason；其它异常 → failed asr_failed；均清理临时产物", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x56, 0x20], 64));
    const media = fakeMedia();
    const run = (asr: FakeAsr) => transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps });

    const blank = fakeAsr(async () => ({ ...OK_ASR, text: "   \n ", empty: true }));
    assert.deepEqual(await run(blank), { kind: "empty" });
    const onlyControl = fakeAsr(async () => ({ ...OK_ASR, text: "\u200B\u202E\u202D", empty: false }));
    assert.deepEqual(await run(onlyControl), { kind: "empty" }, "清洗后为空同样 empty");
    const tooLong = fakeAsr(async () => { throw Object.assign(new Error("时长超限"), { name: "AsrUnavailableError", reason: "too_long" }); });
    assert.deepEqual(await run(tooLong), { kind: "failed", reason: "too_long" });
    const noKey = fakeAsr(async () => { throw Object.assign(new Error("缺少 key"), { name: "AsrUnavailableError", reason: "no_key" }); });
    assert.deepEqual(await run(noKey), { kind: "failed", reason: "no_key" });
    const weird = fakeAsr(async () => { throw new Error("ECONNRESET https://secret.example/?key=abc"); });
    const r = await run(weird);
    assert.deepEqual(r, { kind: "failed", reason: "asr_failed" }, "非 ASR 错误不把上游报错细节（可能含 URL / 凭据）带进 reason");
    assert.equal(existsSync(join(dir, "audio-extract.mp3")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：外部取消一律抛 AbortError（已取消零 probe / 提取中 / ASR 中），不降级成 failed", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x56, 0x20], 64));
    const asr = fakeAsr(async () => OK_ASR);
    const pre = new AbortController();
    pre.abort(new Error("pre_aborted"));
    const media = fakeMedia();
    await assert.rejects(
      transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps }, pre.signal),
      (error: Error) => error.name === "AbortError",
    );
    assert.equal(media.probes.length, 0, "已取消零 probe");

    // 提取中取消：extract 收到的 signal 被触发，调用方拿到 AbortError
    const ctrl = new AbortController();
    let extractSignal: AbortSignal | undefined;
    const hanging = fakeMedia({
      extract: (call) => new Promise<void>((_resolve, reject) => {
        extractSignal = call.signal ?? undefined;
        call.signal?.addEventListener("abort", () => reject(toAbort(call.signal)), { once: true });
      }),
    });
    const pendingExtract = transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...hanging.deps }, ctrl.signal);
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(extractSignal, "提取已启动");
    ctrl.abort(new Error("cancel_in_extract"));
    await assert.rejects(pendingExtract, (error: Error) => error.name === "AbortError");
    assert.equal(extractSignal!.aborted, true, "提取阶段的 signal 随调用方取消一起中止");
    assert.equal(asr.calls.length, 0);

    // ASR 中取消：asrClient 收到同一 signal 并以 AbortError 收口 → 原样上抛
    const ctrl2 = new AbortController();
    const hangingAsr = fakeAsr((call) => new Promise<AsrTranscribeResult>((_resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(toAbort(call.signal)), { once: true });
    }));
    const pendingAsr = transcribeLocalVideoAudio({ file, maxSeconds: 180, workDir: dir }, { asrClient: hangingAsr.deps, ...media.deps }, ctrl2.signal);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(hangingAsr.calls.length, 1, "ASR 已启动");
    ctrl2.abort(new Error("cancel_in_asr"));
    await assert.rejects(pendingAsr, (error: Error) => error.name === "AbortError");
    assert.equal(existsSync(join(dir, "audio-extract.mp3")), false, "取消后仍清理临时 MP3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function toAbort(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError");
}

// ─────────────────────────────────────────────────────────────────────────────
// B 站 DASH 音轨
// ─────────────────────────────────────────────────────────────────────────────

test("transcribeBiliVideoAudio：缺 fetchPlayurlAudio → playurl_unavailable；取清单失败 → playurl_failed；空清单 → no_audio；全部 URL 不合法 → no_allowed_audio_url（均零下载）", async () => {
  const dir = makeTempRoot();
  try {
    const asr = fakeAsr(async () => OK_ASR);
    const media = fakeMedia();
    const dl = fakeDownload();
    const base = { bvid: BV, cid: "123", durationSeconds: 120, maxSeconds: 180, workDir: dir };

    assert.deepEqual(await transcribeBiliVideoAudio(base, { asrClient: asr.deps, ...media.deps, download: dl.deps }), { kind: "failed", reason: "playurl_unavailable" });
    assert.deepEqual(await transcribeBiliVideoAudio(base, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetchOf(new Error("B站日预算已用尽")) }), { kind: "failed", reason: "playurl_failed" });
    assert.deepEqual(await transcribeBiliVideoAudio(base, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetchOf({ tracks: [] }) }), { kind: "no_audio" }, "老 FLV 整包视频无 dash.audio 优雅跳过");
    assert.deepEqual(await transcribeBiliVideoAudio(base, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetchOf({ tracks: [], timelengthMs: 90_000 }) }), { kind: "no_audio" });
    const dirty = fetchOf({
      tracks: [
        track("http://upos-sz-mirrorcos.bilivideo.com/a.m4s", 64_000),
        track("https://evil.example/a.m4s", 64_000),
        track("https://upos-sz-mirrorcos.bilivideo.com:4480/a.m4s", 64_000),
        track("https://user:pw@upos-sz-mirrorcos.bilivideo.com/a.m4s", 64_000),
        track("https://127.0.0.1/a.m4s", 64_000),
      ],
    });
    assert.deepEqual(await transcribeBiliVideoAudio(base, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: dirty }), { kind: "failed", reason: "no_allowed_audio_url" });
    assert.equal(dl.calls.length, 0, "以上全部零下载");
    assert.equal(media.probes.length, 0);
    assert.equal(asr.calls.length, 0);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeBiliVideoAudio：按码率升序、baseUrl+backupUrls 去重、白名单过滤后最多试 2 个候选；短视频整轨下载带固定头与 16 MiB 封顶；文件用后即删", async () => {
  const dir = makeTempRoot();
  try {
    const asr = fakeAsr(async () => ({ ...OK_ASR, durationSeconds: 120.02 }));
    const media = fakeMedia({ probe: () => ({ hasAudio: true, durationSeconds: 120 }) });
    const dl = fakeDownload();
    const seen: { bvid: string; cid: string; signal: AbortSignal | undefined }[] = [];
    const hi = "https://upos-sz-mirrorcos.bilivideo.com/hi.m4s?og=audio";
    const lo = "https://upos-sz-mirrorcos.bilivideo.com/lo.m4s?og=audio";
    const backup = "https://cn-zj.bilivideo.cn/lo.m4s?og=audio";
    const fetch = fetchOf({
      tracks: [
        track(hi, 320_000, [hi, "http://insecure.example/hi.m4s", "https://upos-hz-mirrorakam.akamaized.net/hi.m4s"]),
        track(lo, 64_000, [backup, lo]),
      ],
      timelengthMs: 120_000,
    }, seen);
    const result = await transcribeBiliVideoAudio(
      { bvid: BV, cid: "123", durationSeconds: 120, maxSeconds: 180, workDir: dir },
      { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch },
    );
    assert.deepEqual(result, { kind: "ok", text: OK_ASR.text, textTruncated: false, coveredSeconds: 120, totalDurationSeconds: 120, truncated: false });
    assert.deepEqual(seen.map(({ bvid, cid }) => ({ bvid, cid })), [{ bvid: BV, cid: "123" }], "回调拿到 bvid / cid");
    assert.ok(seen[0]!.signal, "回调拿到 signal");
    assert.equal(dl.calls.length, 1, "首个候选成功即止");
    assert.equal(dl.calls[0]!.raw, lo, "最低码率优先");
    assert.equal(dl.calls[0]!.file, join(dir, "bili-audio-0.m4a"), "落盘到 workDir 的独立文件名");
    assert.deepEqual(dl.calls[0]!.options, { maxBytes: BILI_AUDIO_MAX_BYTES }, "短视频不切 Range，封顶 16 MiB");
    assert.equal(media.probes[0]!.inputPath, join(dir, "bili-audio-0.m4a"), "下载后直接复用本地提取链路");
    assert.equal(media.probes[0]!.format, "mov");
    assert.equal(asr.calls[0]!.input.maxSeconds, 182);
    assert.deepEqual(readdirSync(dir), [], "音轨临时文件用后即删");

    // 首个候选下载失败 → 顺延到第 2 个候选（扁平去重后的下一个 = lo 的备份地址）；最多 2 个，hi 及其备份不再试
    const dl2 = fakeDownload((call) => {
      if (call.raw === lo) throw new Error("ECONNRESET");
      writeFileSync(call.file, withBytes([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70], 32));
      return { statusCode: 200, bytesWritten: 32 };
    });
    const r2 = await transcribeBiliVideoAudio(
      { bvid: BV, cid: "123", durationSeconds: 120, maxSeconds: 180, workDir: dir },
      { asrClient: asr.deps, ...media.deps, download: dl2.deps, fetchPlayurlAudio: fetch },
    );
    assert.equal(r2.kind, "ok");
    assert.deepEqual(dl2.calls.map((c) => [c.raw, c.file]), [[lo, join(dir, "bili-audio-0.m4a")], [backup, join(dir, "bili-audio-1.m4a")]], "候选顺序：lo → lo 的备份；hi / akamaized 不再试");
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeBiliVideoAudio：长视频 Range 前缀——206 解码失败回退整轨；416 退回整轨；200 整轨不回退；整轨超限 → failed too_large", async () => {
  const dir = makeTempRoot();
  try {
    const hi = "https://upos-sz-mirrorcos.bilivideo.com/hi.m4s";
    const manifest: BiliPlayurlAudio = { tracks: [track(hi, 320_000)], timelengthMs: 600_000 };
    const fetch = fetchOf(manifest);
    const input = { bvid: BV, cid: "9", durationSeconds: 600, maxSeconds: 180, workDir: dir };
    const fmp4 = withBytes([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 32);

    // 前缀体积：(320000/8) * (180 + 30) * 1.5 + 512 KiB = 13,124,288 → rangeEnd = 13,124,287
    const prefixEnd = 13_124_288 - 1;

    // 1. 206 前缀 → 本地 probe 失败（容器边界）→ 不带 Range 整轨重试 → 成功
    {
      const asr = fakeAsr(async () => ({ ...OK_ASR, durationSeconds: 180.05 }));
      let probeCount = 0;
      const media = fakeMedia({
        probe: () => {
          probeCount += 1;
          if (probeCount === 1) throw new Error("moov atom not found");
          return { hasAudio: true, durationSeconds: 600 };
        },
      });
      const dl = fakeDownload((call) => {
        writeFileSync(call.file, fmp4);
        return call.options.rangeEnd === undefined ? { statusCode: 200, bytesWritten: 32 } : { statusCode: 206, bytesWritten: 16 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.deepEqual(r, { kind: "ok", text: OK_ASR.text, textTruncated: false, coveredSeconds: 180, totalDurationSeconds: 600, truncated: true }, "timelengthMs 优先作为源时长");
      assert.deepEqual(dl.calls.map((c) => [c.raw, c.options.rangeEnd, c.options.maxBytes]), [[hi, prefixEnd, BILI_AUDIO_MAX_BYTES], [hi, undefined, BILI_AUDIO_MAX_BYTES]], "先 Range 前缀再无 Range 整轨");
      assert.equal(media.extracts.length, 1, "只有整轨那次真正走到了 ffmpeg");
      assert.deepEqual(readdirSync(dir), []);
    }
    // 2. 206 前缀 → ffmpeg 提取失败（probe 通过）→ 回退整轨 → 成功
    {
      const asr = fakeAsr(async () => ({ ...OK_ASR, durationSeconds: 180.05 }));
      let extractCount = 0;
      const media = fakeMedia({
        extract: (call) => {
          extractCount += 1;
          if (extractCount === 1) throw new Error("ffmpeg 退出码 1: Invalid data found when processing input");
          writeFileSync(call.outputPath, fakeMp3());
        },
      });
      const dl = fakeDownload((call) => {
        writeFileSync(call.file, fmp4);
        return call.options.rangeEnd === undefined ? { statusCode: 200, bytesWritten: 32 } : { statusCode: 206, bytesWritten: 16 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.equal(r.kind, "ok");
      assert.equal(extractCount, 2, "前缀一次失败、整轨一次成功");
      assert.equal(dl.calls.length, 2);
      assert.equal(asr.calls.length, 1);
    }
    // 3. 416 → 不带 Range 重试一次 → 200 整轨 → 成功
    {
      const asr = fakeAsr(async () => OK_ASR);
      const media = fakeMedia();
      const dl = fakeDownload((call) => {
        if (call.options.rangeEnd !== undefined) throw new Error("bili_audio_range_not_satisfiable");
        writeFileSync(call.file, fmp4);
        return { statusCode: 200, bytesWritten: 32 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.equal(r.kind, "ok");
      assert.deepEqual(dl.calls.map((c) => c.options.rangeEnd), [prefixEnd, undefined]);
    }
    // 4. 服务端忽略 Range 回 200 整轨：直接提取成功，不回退再下
    {
      const asr = fakeAsr(async () => OK_ASR);
      const media = fakeMedia();
      const dl = fakeDownload((call) => {
        writeFileSync(call.file, fmp4);
        return { statusCode: 200, bytesWritten: 32 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.equal(r.kind, "ok");
      assert.equal(dl.calls.length, 1, "200 整轨不触发回退");
      assert.equal(dl.calls[0]!.options.rangeEnd, prefixEnd, "请求仍带 Range");
    }
    // 5. 206 前缀解码失败 → 整轨下载超 16 MiB → failed too_large（不再往下）
    {
      const asr = fakeAsr(async () => OK_ASR);
      const media = fakeMedia({ probe: () => { throw new Error("moov atom not found"); } });
      const dl = fakeDownload((call) => {
        if (call.options.rangeEnd === undefined) throw new Error("video_too_large");
        writeFileSync(call.file, fmp4);
        return { statusCode: 206, bytesWritten: 16 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.deepEqual(r, { kind: "failed", reason: "too_large" });
      assert.equal(dl.calls.length, 2);
      assert.equal(asr.calls.length, 0);
      assert.deepEqual(readdirSync(dir), []);
    }
    // 6. 前缀与整轨都解码失败 → failed extract_failed
    {
      const asr = fakeAsr(async () => OK_ASR);
      const media = fakeMedia({ probe: () => { throw new Error("moov atom not found"); } });
      const dl = fakeDownload((call) => {
        writeFileSync(call.file, fmp4);
        return call.options.rangeEnd === undefined ? { statusCode: 200, bytesWritten: 32 } : { statusCode: 206, bytesWritten: 16 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
      assert.deepEqual(r, { kind: "failed", reason: "probe_failed" }, "回退整轨仍失败时以最后一次提取失败的原因为准");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 审查修复 F-63bd82d926bd / F-c89e44e0372a：206 前缀回退白名单与转写正文截断标注
// ─────────────────────────────────────────────────────────────────────────────

test("transcribeBiliVideoAudio：206 前缀 probe / extract 成功但 ASR 失败（http_error / no_key / timeout / too_long / network）→ 直接定局 failed，不整轨重下、不二次调 ASR", async () => {
  const dir = makeTempRoot();
  try {
    const hi = "https://upos-sz-mirrorcos.bilivideo.com/hi.m4s";
    const manifest: BiliPlayurlAudio = { tracks: [track(hi, 320_000)], timelengthMs: 600_000 };
    const input = { bvid: BV, cid: "9", durationSeconds: 600, maxSeconds: 180, workDir: dir };
    const fmp4 = withBytes([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 32);
    const prefixEnd = 13_124_288 - 1;
    for (const reason of ["http_error", "no_key", "timeout", "too_long", "network", "bad_response"] as const) {
      const asr = fakeAsr(async () => {
        throw new AsrUnavailableError(reason, "mock");
      });
      const media = fakeMedia();
      const dl = fakeDownload((call) => {
        writeFileSync(call.file, fmp4);
        return call.options.rangeEnd === undefined ? { statusCode: 200, bytesWritten: 32 } : { statusCode: 206, bytesWritten: 16 };
      });
      const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetchOf(manifest) });
      assert.deepEqual(r, { kind: "failed", reason }, `${reason}：ASR 侧失败原样定局`);
      assert.deepEqual(dl.calls.map((c) => c.options.rangeEnd), [prefixEnd], `${reason}：只下载 1 次 Range 前缀，绝不整轨重下`);
      assert.equal(asr.calls.length, 1, `${reason}：只调一次 ASR，不重复计费`);
      assert.equal(media.probes.length, 1, `${reason}：前缀本地提取只做一次`);
      assert.deepEqual(readdirSync(dir), [], "临时文件用后即删");
    }
    // 白名单内的本地前缀提取失败（产物缺失 / 为空 / 超限）才允许回退整轨一次
    let extractCount = 0;
    const asr = fakeAsr(async () => ({ ...OK_ASR, durationSeconds: 180.05 }));
    const media = fakeMedia({ extract: (call) => {
      extractCount += 1;
      if (extractCount === 1) return; // 前缀那次 ffmpeg 没落产物 → extract_invalid_output
      writeFileSync(call.outputPath, fakeMp3());
    } });
    const dl = fakeDownload((call) => {
      writeFileSync(call.file, fmp4);
      return call.options.rangeEnd === undefined ? { statusCode: 200, bytesWritten: 32 } : { statusCode: 206, bytesWritten: 16 };
    });
    const r = await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetchOf(manifest) });
    assert.equal(r.kind, "ok", "extract_invalid_output 属本地前缀解码失败：整轨重下一次后成功");
    assert.deepEqual(dl.calls.map((c) => c.options.rangeEnd), [prefixEnd, undefined]);
    assert.equal(asr.calls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeLocalVideoAudio：短音频未超时长上限但转写正文超 2400 码点 → textTruncated=true 且正文截到 2400 码点；未超时 false（F-c89e44e0372a）", async () => {
  const dir = makeTempRoot();
  try {
    const file = join(dir, "v.mp4");
    writeFileSync(file, withBytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x56, 0x20], 64));
    const media = fakeMedia({ probe: () => ({ hasAudio: true, durationSeconds: 95 }) });
    // ① ASR 层没截（未带 textTruncated）但正文 2401 码点：本层二次防御清洗必须截到 2400 并标注
    const long = "字".repeat(VIDEO_AUDIO_MAX_CHARS + 1);
    const asrLong = fakeAsr(async () => ({ ...OK_ASR, text: long, durationSeconds: 95 }));
    const r1 = await transcribeLocalVideoAudio({ file, knownDurationSeconds: 95, maxSeconds: 180, workDir: dir }, { asrClient: asrLong.deps, ...media.deps });
    assert.equal(r1.kind, "ok");
    if (r1.kind !== "ok") return;
    assert.equal(r1.text, "字".repeat(VIDEO_AUDIO_MAX_CHARS), "正文截到 2400 码点");
    assert.equal(r1.textTruncated, true, "本层清洗发生了截断必须标注");
    assert.equal(r1.truncated, false, "音频时长未超上限：时长维度仍是完整");
    assert.equal(r1.coveredSeconds, 95);
    // ② ASR 层已截（textTruncated=true）且本层不再截：合并后仍为 true
    const asrFlagged = fakeAsr(async () => ({ ...OK_ASR, text: "字".repeat(VIDEO_AUDIO_MAX_CHARS), textTruncated: true, durationSeconds: 95 }));
    const r2 = await transcribeLocalVideoAudio({ file, knownDurationSeconds: 95, maxSeconds: 180, workDir: dir }, { asrClient: asrFlagged.deps, ...media.deps });
    assert.equal(r2.kind, "ok");
    if (r2.kind !== "ok") return;
    assert.equal(r2.textTruncated, true, "ASR 层的 textTruncated 原样合并");
    assert.equal(r2.text, "字".repeat(VIDEO_AUDIO_MAX_CHARS));
    // ③ 恰好 2400 码点：未截断
    const asrExact = fakeAsr(async () => ({ ...OK_ASR, text: "字".repeat(VIDEO_AUDIO_MAX_CHARS), durationSeconds: 95 }));
    const r3 = await transcribeLocalVideoAudio({ file, knownDurationSeconds: 95, maxSeconds: 180, workDir: dir }, { asrClient: asrExact.deps, ...media.deps });
    assert.deepEqual(r3, { kind: "ok", text: "字".repeat(VIDEO_AUDIO_MAX_CHARS), textTruncated: false, coveredSeconds: 95, totalDurationSeconds: 95, truncated: false });
    assert.deepEqual(readdirSync(dir), ["v.mp4"], "临时产物用后即删");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeBiliVideoAudio：两个候选都下载失败 → failed download_failed；外部取消抛 AbortError；ASR 空结果 → empty", async () => {
  const dir = makeTempRoot();
  try {
    const a = "https://upos-sz-mirrorcos.bilivideo.com/a.m4s";
    const b = "https://cn-zj.bilivideo.cn/b.m4s";
    const fetch = fetchOf({ tracks: [track(a, 64_000), track(b, 128_000)], timelengthMs: 60_000 });
    const input = { bvid: BV, cid: "1", durationSeconds: 60, maxSeconds: 180, workDir: dir };
    const asr = fakeAsr(async () => OK_ASR);
    const media = fakeMedia();

    const dead = fakeDownload(() => { throw new Error("ECONNREFUSED"); });
    assert.deepEqual(await transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dead.deps, fetchPlayurlAudio: fetch }), { kind: "failed", reason: "download_failed" });
    assert.equal(dead.calls.length, 2);
    assert.deepEqual(dead.calls.map((c) => c.file), [join(dir, "bili-audio-0.m4a"), join(dir, "bili-audio-1.m4a")]);

    // 取消：在取清单阶段取消 → AbortError 原样上抛，零下载
    const pre = new AbortController();
    pre.abort(new Error("stop"));
    await assert.rejects(
      transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: dead.deps, fetchPlayurlAudio: fetch }, pre.signal),
      (error: Error) => error.name === "AbortError",
    );
    assert.equal(dead.calls.length, 2);

    // 取消：下载阶段 signal 贯穿 → 下载抛 AbortError → 原样上抛
    const ctrl = new AbortController();
    const aborting = fakeDownload((call) => new Promise<BiliAudioDownloadResult>((_resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(toAbort(call.signal)), { once: true });
    }));
    const pending = transcribeBiliVideoAudio(input, { asrClient: asr.deps, ...media.deps, download: aborting.deps, fetchPlayurlAudio: fetch }, ctrl.signal);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(aborting.calls.length, 1);
    ctrl.abort(new Error("cancel_in_download"));
    await assert.rejects(pending, (error: Error) => error.name === "AbortError");
    assert.equal(media.probes.length, 0);

    // ASR 空结果 → empty（不算 failed）
    const blank = fakeAsr(async () => ({ ...OK_ASR, text: "", empty: true }));
    const dl = fakeDownload();
    assert.deepEqual(await transcribeBiliVideoAudio(input, { asrClient: blank.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch }), { kind: "empty" });
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeBiliVideoAudio：下载到的文件魔数不是四类独立容器 → failed unsupported_container，零 probe，并顺延下一候选", async () => {
  const dir = makeTempRoot();
  try {
    const a = "https://upos-sz-mirrorcos.bilivideo.com/a.m4s";
    const b = "https://cn-zj.bilivideo.cn/b.m4s";
    const fetch = fetchOf({ tracks: [track(a, 64_000), track(b, 128_000)] });
    const asr = fakeAsr(async () => OK_ASR);
    const media = fakeMedia();
    const dl = fakeDownload((call) => {
      writeFileSync(call.file, call.raw === a ? "#EXTM3U\n" : withBytes([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0], 32));
      return { statusCode: 200, bytesWritten: 8 };
    });
    const r = await transcribeBiliVideoAudio({ bvid: BV, cid: "1", maxSeconds: 180, workDir: dir }, { asrClient: asr.deps, ...media.deps, download: dl.deps, fetchPlayurlAudio: fetch });
    assert.equal(r.kind, "ok", "第二个候选是 matroska 魔数文件，提取成功");
    assert.equal(media.probes.length, 1, "HLS 文本那个候选零 probe");
    assert.equal(media.probes[0]!.format, "matroska");
    assert.equal(dl.calls.length, 2);
    assert.equal(isAllowedBiliAudioUrl(a), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 真实 ffmpeg 冒烟（本机有 ffprobe + ffmpeg 才跑；缺任一自动跳过）
// ─────────────────────────────────────────────────────────────────────────────

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((bin) => spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0);

test("真实 ffmpeg 冒烟：合成 3s 正弦波 M4A → 魔数 mov → ffprobe 有音轨 → 有界提取 16k 单声道 MP3 并清理", { skip: hasFfmpeg ? false : "本机缺 ffmpeg / ffprobe" }, async () => {
  const dir = makeTempRoot();
  try {
    const src = join(dir, "sine.m4a");
    const gen = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", "-y", src], { stdio: "ignore" });
    assert.equal(gen.status, 0, "ffmpeg 合成样本失败");
    const head = readFileSync(src).subarray(0, 16);
    assert.equal(detectStandaloneVideoContainer(head), "mov");
    const asr = fakeAsr(async () => ({ ...OK_ASR, durationSeconds: 3 }));
    const result = await transcribeLocalVideoAudio({ file: src, maxSeconds: 180, workDir: dir }, { asrClient: asr.deps });
    assert.equal(result.kind, "ok", JSON.stringify(result));
    assert.equal(asr.calls.length, 1);
    assert.equal(asr.calls[0]!.input.formatHint, "mp3");
    assert.ok(asr.calls[0]!.input.bytes.byteLength > 400, "3s @64kbps MP3 约 24 KiB");
    // 产物确为 MP3（ID3 或帧同步）
    const bytes = Buffer.from(asr.calls[0]!.input.bytes);
    assert.ok(bytes.subarray(0, 3).toString("latin1") === "ID3" || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0), "提取产物应为 MP3");
    assert.equal(existsSync(join(dir, "audio-extract.mp3")), false);
    assert.deepEqual(readdirSync(dir), ["sine.m4a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
