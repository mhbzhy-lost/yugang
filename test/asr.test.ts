/**
 * Task 3：统一 ASR 底座单测（src/asr.ts）。
 *
 * 全部注入 mock fetch / mock 探测与转码实现，不依赖本机 ffmpeg、不发真实外网请求：
 *  - 魔数识别（wav / mp3 ID3 与 MPEG sync / ogg / flac / m4a / amr / silk）与纯 JS WAV 时长解析；
 *  - 协议请求形状：<baseUrl>/chat/completions、Bearer 鉴权、仅单条 user input_audio 消息（绝无 system 消息）、
 *    asr_options.enable_itn 严格取自 config.enableItn、language 入参覆盖配置；
 *  - 输出清洗（零宽 / bidi / 控制字符、按码点截断）与空语音 empty 标记；
 *  - 严格时长校验（无绕过、不静默截断）：超 12 MiB 拒绝、WAV / 探测时长超限拒绝、探测失败必落转码复核；
 *  - ffmpeg / ffprobe 参数白名单（-protocol_whitelist file,pipe、-enable_drefs 0、-use_absolute_path 0、无 -t）
 *    与临时目录在异常时必被清理；
 *  - 错误与安全边界：no_key 零请求、silk 快速失败、HTTP 错误体脱敏、超限响应 bad_response、超时、网络异常、
 *    AbortSignal 取消（排队中 / 进行中）原样抛 AbortError、并发信号量严格封顶。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AsrModelConfig } from "../src/model/config.ts";
import {
  AsrUnavailableError,
  MAX_REQUEST_TIMEOUT_MS,
  buildFfmpegToMp3Args,
  buildFfmpegToWavArgs,
  buildFfprobeArgs,
  createAsrClient,
  resolveRequestTimeoutMs,
  sniffAudioFormat,
  wavDurationSeconds,
  type AsrUsageEvent,
} from "../src/asr.ts";

const TEST_KEY = "sk-asr-secret-test-0123456789abcdef";
const MIB = 1024 * 1024;

function makeConfig(overrides: Partial<AsrModelConfig> = {}): AsrModelConfig {
  return {
    provider: "dashscope",
    modelId: "qwen3-asr-flash",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: TEST_KEY,
    enableItn: true,
    ...overrides,
  };
}

interface WavSpec {
  sampleRate?: number;
  channels?: number;
  bits?: number;
  seconds?: number;
}

/** 构造 44 字节标准头的 PCM WAV。 */
function makeWav(spec: WavSpec = {}): Buffer {
  const sampleRate = spec.sampleRate ?? 16000;
  const channels = spec.channels ?? 1;
  const bits = spec.bits ?? 16;
  const bytesPerSecond = sampleRate * channels * (bits / 8);
  const dataBytes = Math.ceil((spec.seconds ?? 3) * bytesPerSecond);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(bytesPerSecond, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

function withMagic(magic: string | Uint8Array | readonly number[], fill = 64): Uint8Array {
  const head =
    typeof magic === "string" ? Uint8Array.from(magic, (c) => c.charCodeAt(0)) : Uint8Array.from(magic as ArrayLike<number>);
  const out = new Uint8Array(head.byteLength + fill);
  out.set(head, 0);
  for (let i = head.byteLength; i < out.byteLength; i++) out[i] = (i * 7) & 0xff;
  return out;
}

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), "yg-asr-test-"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: {
    model: string;
    messages: { role: string; content: unknown }[];
    stream?: boolean;
    asr_options?: Record<string, unknown>;
  };
  signal: AbortSignal | null | undefined;
}

function recordFetch(
  responder: (call: RecordedCall) => Response | Promise<Response>,
): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body ? (JSON.parse(String(init.body)) as RecordedCall["body"]) : undefined!,
      signal: init?.signal,
    };
    calls.push(call);
    return await responder(call);
  };
  return { calls, fetchImpl };
}

function okResponse(content: unknown, usage?: Record<string, number>): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content } }], ...(usage ? { usage } : {}) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function inputAudioOf(call: RecordedCall): { data: string; format: string } {
  const message = call.body.messages[0]!;
  assert.equal(message.role, "user");
  assert.ok(Array.isArray(message.content));
  const part = (message.content as { type: string; input_audio?: unknown }[])[0]!;
  assert.equal(part.type, "input_audio");
  return part.input_audio as { data: string; format: string };
}

async function assertUnavailable(promise: Promise<unknown>, reason: string): Promise<AsrUnavailableError> {
  let captured: AsrUnavailableError | undefined;
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AsrUnavailableError, `应为 AsrUnavailableError，实际 ${String(error)}`);
    assert.equal(error.reason, reason);
    captured = error;
    return true;
  });
  return captured!;
}

test("sniffAudioFormat 按魔数识别常见音频容器，未知二进制返回 null", () => {
  assert.equal(sniffAudioFormat(makeWav()), "wav");
  assert.equal(sniffAudioFormat(withMagic("ID3\x04\x00\x00\x00\x00\x00\x00")), "mp3");
  assert.equal(sniffAudioFormat(withMagic([0xff, 0xfb, 0x90, 0x64])), "mp3");
  assert.equal(sniffAudioFormat(withMagic([0xff, 0xf1, 0x50, 0x80])), "aac", "ADTS AAC（layer 位为 00）与 MP3 帧头区分");
  assert.equal(sniffAudioFormat(withMagic("OggS\x00\x02")), "ogg");
  assert.equal(sniffAudioFormat(withMagic("fLaC")), "flac");
  assert.equal(sniffAudioFormat(withMagic([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])), "m4a");
  assert.equal(sniffAudioFormat(withMagic("#!AMR\n")), "amr");
  assert.equal(sniffAudioFormat(withMagic("#!SILK_V3")), "silk");
  assert.equal(sniffAudioFormat(withMagic("\x02#!SILK_V3")), "silk");
  assert.equal(sniffAudioFormat(withMagic("\x00\x00\x01\xba")), null);
  assert.equal(sniffAudioFormat(new Uint8Array(0)), null);
});

test("sniffAudioFormat 魔数无法识别时才采纳格式提示，魔数优先于提示", () => {
  const unknown = withMagic([0x01, 0x02, 0x03, 0x04]);
  assert.equal(sniffAudioFormat(unknown, "mp3"), "mp3");
  assert.equal(sniffAudioFormat(unknown, ".WAV"), "wav");
  assert.equal(sniffAudioFormat(unknown, "audio/x-m4a"), "m4a");
  assert.equal(sniffAudioFormat(unknown, "xyz"), null);
  assert.equal(sniffAudioFormat(makeWav(), "mp3"), "wav", "魔数优先于提示");
});

test("wavDurationSeconds 精确解析 16kHz 单声道 16-bit PCM 时长，畸形 WAV 返回 undefined", () => {
  assert.equal(wavDurationSeconds(makeWav({ seconds: 3 })), 3);
  assert.equal(wavDurationSeconds(makeWav({ sampleRate: 48000, channels: 2, bits: 24, seconds: 2.5 })), 2.5);
  assert.equal(wavDurationSeconds(makeWav({ seconds: 0 })), 0);

  const truncated = makeWav({ seconds: 1 }).subarray(0, 100);
  assert.equal(wavDurationSeconds(truncated), (100 - 44) / 32000, "data 块被截断时按实际字节计算");

  assert.equal(wavDurationSeconds(withMagic("RIFX")), undefined);
  assert.equal(wavDurationSeconds(withMagic("RIFF\x00\x00\x00\x00WAVE")), undefined, "缺 fmt / data 块");
  assert.equal(wavDurationSeconds(new Uint8Array(0)), undefined);

  const noData = Buffer.from(makeWav({ seconds: 1 }));
  noData.write("junk", 36);
  assert.equal(wavDurationSeconds(noData), undefined, "没有 data 块");

  // IEEE Float (wFormatTag = 3) 且 byteRate 与采样率匹配：合法解析
  const floatWav = Buffer.from(makeWav({ sampleRate: 16000, channels: 1, bits: 32, seconds: 2 }));
  floatWav.writeUInt16LE(3, 20);
  assert.equal(wavDurationSeconds(floatWav), 2);

  // 非 PCM 压缩 WAV（ADPCM 0x0011 / MP3-in-WAV 0x0055）：拒绝直接信任，交由隔离 ffmpeg 复核
  const adpcm = Buffer.from(makeWav({ seconds: 2 }));
  adpcm.writeUInt16LE(0x0011, 20);
  assert.equal(wavDurationSeconds(adpcm), undefined, "非 PCM 压缩 WAV 必须返回 undefined");
  const mp3Wav = Buffer.from(makeWav({ seconds: 2 }));
  mp3Wav.writeUInt16LE(0x0055, 20);
  assert.equal(wavDurationSeconds(mp3Wav), undefined, "MP3-in-WAV 必须返回 undefined");

  // 篡改头部 byteRate（真实 32000，谎报 320000 企图把 90s 伪装成 9s）：必须返回 undefined
  const tampered = Buffer.from(makeWav({ seconds: 2 }));
  tampered.writeUInt32LE(320000, 28);
  assert.equal(wavDurationSeconds(tampered), undefined, "byteRate 与采样率×声道×位深不一致必须返回 undefined");

  // byteRate 为 0 但 PCM 参数完整：按计算值正常解析
  const zeroRate = Buffer.from(makeWav({ seconds: 2 }));
  zeroRate.writeUInt32LE(0, 28);
  assert.equal(wavDurationSeconds(zeroRate), 2);
});

test("合法 WAV 零转码直传：URL、Bearer、单条 user input_audio、enable_itn 严格取自配置、解析 usage", async () => {
  const wav = makeWav({ seconds: 2 });
  const { calls, fetchImpl } = recordFetch(() =>
    okResponse("你好，世界", { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127 }),
  );
  const usage: AsrUsageEvent[] = [];
  const client = createAsrClient(makeConfig({ baseUrl: "https://asr.example.com/v1/" }), {
    fetchImpl,
    onUsage: (event) => usage.push(event),
  });

  const result = await client.transcribeAudio({ bytes: wav });

  assert.equal(result.text, "你好，世界");
  assert.equal(result.empty, false);
  assert.equal(result.format, "wav");
  assert.equal(result.durationSeconds, 2);
  assert.equal(result.promptTokens, 120);
  assert.equal(result.completionTokens, 7);
  assert.equal(result.totalTokens, 127);
  assert.ok(result.latencyMs >= 0);

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, "https://asr.example.com/v1/chat/completions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("authorization"), `Bearer ${TEST_KEY}`);
  assert.equal(call.headers.get("content-type"), "application/json");
  assert.equal(call.body.model, "qwen3-asr-flash");
  assert.equal(call.body.stream, false);
  assert.deepEqual(call.body.messages.map((m) => m.role), ["user"], "只有一条 user 消息，绝无 system 消息");
  const audio = inputAudioOf(call);
  assert.equal(audio.format, "wav");
  assert.ok(audio.data.startsWith("data:audio/wav;base64,"));
  assert.equal(audio.data.slice("data:audio/wav;base64,".length), Buffer.from(wav).toString("base64"));

  assert.deepEqual(call.body.asr_options, { enable_itn: true });
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.provider, "dashscope");
  assert.equal(usage[0]!.modelId, "qwen3-asr-flash");
  assert.equal(usage[0]!.format, "wav");
  assert.equal(usage[0]!.durationSeconds, 2);
  assert.equal(usage[0]!.totalTokens, 127);
  assert.equal(usage[0]!.promptTokens, 120);
  assert.equal(usage[0]!.completionTokens, 7);
});

test("baseUrl 已以 /chat/completions 结尾时不重复拼接", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const client = createAsrClient(makeConfig({ baseUrl: "https://asr.example.com/v1/chat/completions/" }), { fetchImpl });
  await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) });
  assert.equal(calls[0]!.url, "https://asr.example.com/v1/chat/completions");
});

test("asr_options.enable_itn 严格反映 config.enableItn=false，language 入参覆盖配置", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const client = createAsrClient(makeConfig({ enableItn: false, language: "zh" }), { fetchImpl });
  await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) });
  assert.deepEqual(calls[0]!.body.asr_options, { enable_itn: false, language: "zh" });

  await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }), language: "en" });
  assert.deepEqual(calls[1]!.body.asr_options, { enable_itn: false, language: "en" }, "入参覆盖配置");

  const noLang = createAsrClient(makeConfig({ enableItn: false }), { fetchImpl });
  await noLang.transcribeAudio({ bytes: makeWav({ seconds: 1 }) });
  assert.deepEqual(calls[2]!.body.asr_options, { enable_itn: false }, "无 language 时整个键省略");
});

test("响应 content 兼容 [{ type: text, text }] 数组形态，onUsage 抛错不影响主返回", async () => {
  const { fetchImpl } = recordFetch(() =>
    okResponse([{ type: "text", text: "数组形态" }, { type: "ignore" }], { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }),
  );
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    onUsage: () => {
      throw new Error("记账失败");
    },
  });
  const result = await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) });
  assert.equal(result.text, "数组形态");
  assert.equal(result.totalTokens, 4);
  assert.equal(result.completionTokens, 1);
});

test("返回正文经 sanitizeExternalText 清洗并按 maxChars 码点截断，纯空白返回 empty", async () => {
  const { fetchImpl } = recordFetch(() => okResponse("你\u200B好\u202E，\u2060世\x01\x02界"));
  const client = createAsrClient(makeConfig(), { fetchImpl });
  assert.equal((await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) })).text, "你好，世 界");

  const { fetchImpl: fetch2 } = recordFetch(() => okResponse("你\u200B好\u202E，世界"));
  const client2 = createAsrClient(makeConfig(), { fetchImpl: fetch2 });
  assert.equal((await client2.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 3 })).text, "你好，");

  const { fetchImpl: fetch3 } = recordFetch(() => okResponse("  \u200B \n\x07 "));
  const client3 = createAsrClient(makeConfig(), { fetchImpl: fetch3 });
  const empty = await client3.transcribeAudio({ bytes: makeWav({ seconds: 1 }) });
  assert.equal(empty.text, "");
  assert.equal(empty.empty, true);
});

test("转写正文超 maxChars 时 textTruncated=true（先按 maxChars+1 清洗判定再截到 maxChars，按码点不劈代理对）；未超时为 false（F-c89e44e0372a）", async () => {
  const { fetchImpl } = recordFetch(() => okResponse("你好，世界"));
  const client = createAsrClient(makeConfig(), { fetchImpl });
  const exact = await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 5 });
  assert.equal(exact.text, "你好，世界");
  assert.equal(exact.textTruncated, false, "恰好等于上限（5 码点）不算截断");
  const over = await client.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 4 });
  assert.equal(over.text, "你好，世");
  assert.equal(over.textTruncated, true, "超上限必须显式标注，不能让调用方误以为拿到了整段");
  assert.equal(over.empty, false);

  // 码点口径："a😀b" 是 3 个码点、4 个 UTF-16 单元；maxChars=2 时截成 "a😀"（不劈代理对）且标注截断
  const { fetchImpl: fetch2 } = recordFetch(() => okResponse("a😀b"));
  const client2 = createAsrClient(makeConfig(), { fetchImpl: fetch2 });
  const emoji = await client2.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 2 });
  assert.equal(emoji.text, "a😀");
  assert.equal(emoji.textTruncated, true);
  const emojiExact = await client2.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 3 });
  assert.equal(emojiExact.text, "a😀b");
  assert.equal(emojiExact.textTruncated, false);

  // 清洗后再判定：原始正文带零宽 / bidi 字符，清洗后不超上限则不算截断
  const { fetchImpl: fetch3 } = recordFetch(() => okResponse("你\u200B好\u202E"));
  const client3 = createAsrClient(makeConfig(), { fetchImpl: fetch3 });
  const cleaned = await client3.transcribeAudio({ bytes: makeWav({ seconds: 1 }), maxChars: 2 });
  assert.equal(cleaned.text, "你好");
  assert.equal(cleaned.textTruncated, false, "按清洗后的码点数判定，而不是原始串长度");
});

test("apiKey 为空直接抛 no_key 且不调 fetch；silk 魔数快速失败 unsupported_format", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const noKey = createAsrClient(makeConfig({ apiKey: "  " }), { fetchImpl });
  await assertUnavailable(noKey.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "no_key");

  const silk = createAsrClient(makeConfig(), { fetchImpl });
  await assertUnavailable(silk.transcribeAudio({ bytes: withMagic("\x02#!SILK_V3") }), "unsupported_format");
  await assertUnavailable(silk.transcribeAudio({ bytes: withMagic("#!SILK_V3") }), "unsupported_format");
  assert.equal(calls.length, 0);
});

test("原始字节超 12 MiB 抛 too_large；未知魔数抛 unsupported_format", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const client = createAsrClient(makeConfig(), { fetchImpl });
  const huge = new Uint8Array(12 * MIB + 1);
  huge.set([0x49, 0x44, 0x33], 0);
  await assertUnavailable(client.transcribeAudio({ bytes: huge }), "too_large");
  await assertUnavailable(client.transcribeAudio({ bytes: withMagic([0x01, 0x02, 0x03, 0x04]) }), "unsupported_format");
  assert.equal(calls.length, 0);
});

test("WAV 时长超 maxSeconds 直接 too_long；提高上限后零转码透传", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const probeCalls: string[] = [];
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async (path) => {
      probeCalls.push(path);
      return 999;
    },
  });
  const longWav = makeWav({ seconds: 61 });
  await assertUnavailable(client.transcribeAudio({ bytes: longWav }), "too_long");
  assert.equal(probeCalls.length, 0, "WAV 时长可解时纯 JS 判定，不探测");
  assert.equal(calls.length, 0);

  const result = await client.transcribeAudio({ bytes: longWav, maxSeconds: 90 });
  assert.equal(result.durationSeconds, 61);
  assert.equal(inputAudioOf(calls[0]!).format, "wav");
  assert.equal(probeCalls.length, 0);
});

test("MP3 经探测时长超限抛 too_long 且不转码；探测失败不绕过，转码 WAV 复核超限仍 too_long", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const mp3 = withMagic("ID3\x04\x00\x00\x00\x00\x00\x00");
  let probed: number | undefined = 61;
  let transcodeCalls = 0;
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => probed,
    transcodeImpl: async (_input, output) => {
      transcodeCalls++;
      writeFileSyncCompat(output, makeWav({ seconds: 61 }));
    },
  });

  await assertUnavailable(client.transcribeAudio({ bytes: mp3 }), "too_long");
  assert.equal(transcodeCalls, 0, "探测明确超限时直接拒绝，不转码");

  probed = undefined;
  await assertUnavailable(client.transcribeAudio({ bytes: mp3 }), "too_long");
  assert.equal(transcodeCalls, 1, "探测失败必落转码以实测 WAV 时长复核");
  assert.equal(calls.length, 0);
});

test("MP3 探测失败转码后输出合规 WAV，则按 WAV 发送请求", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const outWav = makeWav({ seconds: 4 });
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => undefined,
    transcodeImpl: async (_input, output) => writeFileSyncCompat(output, outWav),
  });
  const result = await client.transcribeAudio({ bytes: withMagic("ID3\x04\x00"), formatHint: "mp3" });
  assert.equal(result.format, "wav");
  assert.equal(result.durationSeconds, 4);
  const audio = inputAudioOf(calls[0]!);
  assert.equal(audio.format, "wav");
  assert.ok(audio.data.startsWith("data:audio/wav;base64,"));
  assert.equal(audio.data.slice("data:audio/wav;base64,".length), Buffer.from(outWav).toString("base64"));
});

test("amr / ogg 走 ffprobe + ffmpeg 转 WAV 再发请求；临时目录成功与异常后均被清理", async () => {
  const tempRoot = makeTempRoot();
  try {
    const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
    const probed: string[] = [];
    const transcoded: { input: string; output: string }[] = [];
    const outWav = makeWav({ seconds: 5 });
    const client = createAsrClient(makeConfig(), {
      fetchImpl,
      tempRoot,
      probeDurationImpl: async (path) => {
        probed.push(path);
        return 5;
      },
      transcodeImpl: async (input, output) => {
        transcoded.push({ input, output });
        writeFileSyncCompat(output, outWav);
      },
    });

    const ogg = withMagic("OggS\x00\x02");
    const amr = withMagic("#!AMR\n");
    const r1 = await client.transcribeAudio({ bytes: ogg });
    const r2 = await client.transcribeAudio({ bytes: amr });
    assert.equal(r1.format, "wav");
    assert.equal(r1.durationSeconds, 5);
    assert.equal(r2.format, "wav");
    assert.equal(probed.length, 2);
    assert.ok(probed[0]!.includes(join(tempRoot, "yg-asr-")), "输入落在独立 mkdtemp 目录");
    assert.ok(probed[0]!.endsWith(".ogg"));
    assert.ok(probed[1]!.endsWith(".amr"));
    assert.equal(transcoded.length, 2);
    assert.ok(transcoded[0]!.output.endsWith(".wav"));
    assert.equal(inputAudioOf(calls[0]!).format, "wav");
    assert.deepEqual(readdirSync(tempRoot), [], "成功路径临时目录已清理");

    // 异常路径：转码实现抛错 → transcode_failed，目录仍被清理
    const failing = createAsrClient(makeConfig(), {
      fetchImpl,
      tempRoot,
      probeDurationImpl: async () => 3,
      transcodeImpl: async () => {
        throw new Error("ffmpeg boom");
      },
    });
    await assertUnavailable(failing.transcribeAudio({ bytes: ogg }), "transcode_failed");
    assert.deepEqual(readdirSync(tempRoot), [], "异常路径临时目录已清理");

    // 转码输出不是合法 WAV → transcode_failed
    const garbage = createAsrClient(makeConfig(), {
      fetchImpl,
      tempRoot,
      probeDurationImpl: async () => 3,
      transcodeImpl: async (_input, output) => writeFileSyncCompat(output, withMagic("junk")),
    });
    await assertUnavailable(garbage.transcribeAudio({ bytes: ogg }), "transcode_failed");
    assert.deepEqual(readdirSync(tempRoot), []);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("其它格式探测明确超限直接 too_long 不转码", async () => {
  const { fetchImpl } = recordFetch(() => okResponse("ok"));
  let transcodeCalls = 0;
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => 75,
    transcodeImpl: async () => {
      transcodeCalls++;
    },
  });
  await assertUnavailable(client.transcribeAudio({ bytes: withMagic("OggS") }), "too_long");
  assert.equal(transcodeCalls, 0);
});

test("超 7 MiB 的合规 WAV 先转码：输出 WAV 仍超 7 MiB 则压 64kbps MP3，MP3 仍超限抛 too_large", async () => {
  const bigWav = makeWav({ sampleRate: 48000, channels: 2, seconds: 41 });
  assert.ok(bigWav.byteLength > 7 * MIB);
  const mp3Payload = withMagic("ID3\x04\x00");

  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const outputs: string[] = [];
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => 41,
    transcodeImpl: async (_input, output) => {
      outputs.push(output);
      writeFileSyncCompat(output, output.endsWith(".mp3") ? mp3Payload : bigWav);
    },
  });
  const result = await client.transcribeAudio({ bytes: withMagic("OggS") });
  assert.equal(result.format, "mp3");
  assert.equal(result.durationSeconds, 41);
  assert.deepEqual(outputs.map((p) => p.slice(-4)), [".wav", ".mp3"]);
  const audio = inputAudioOf(calls[0]!);
  assert.equal(audio.format, "mp3");
  assert.ok(audio.data.startsWith("data:audio/mpeg;base64,"));
  assert.equal(audio.data.slice("data:audio/mpeg;base64,".length), Buffer.from(mp3Payload).toString("base64"));

  const stillBig = new Uint8Array(7 * MIB + 1);
  stillBig.set([0x49, 0x44, 0x33], 0);
  const { fetchImpl: fetch2 } = recordFetch(() => okResponse("ok"));
  const client2 = createAsrClient(makeConfig(), {
    fetchImpl: fetch2,
    probeDurationImpl: async () => 41,
    transcodeImpl: async (_input, output) => {
      writeFileSyncCompat(output, output.endsWith(".mp3") ? stillBig : bigWav);
    },
  });
  await assertUnavailable(client2.transcribeAudio({ bytes: withMagic("OggS") }), "too_large");
  assert.equal(calls.length, 1);
});

test("畸形 WAV（算不出时长）落 ffprobe/转码校验", async () => {
  const { calls, fetchImpl } = recordFetch(() => okResponse("ok"));
  const probed: string[] = [];
  const outWav = makeWav({ seconds: 2 });
  const client = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async (path) => {
      probed.push(path);
      return 2;
    },
    transcodeImpl: async (_input, output) => writeFileSyncCompat(output, outWav),
  });
  const malformed = Buffer.from(makeWav({ seconds: 1 }));
  malformed.write("junk", 36);
  assert.equal(wavDurationSeconds(malformed), undefined);

  const result = await client.transcribeAudio({ bytes: malformed });
  assert.equal(probed.length, 1);
  assert.equal(result.format, "wav");
  assert.equal(result.durationSeconds, 2);
  assert.equal(inputAudioOf(calls[0]!).format, "wav");
});

test("ffprobe / ffmpeg 参数强制安全白名单（仅 MOV/M4A 传私有 drefs 选项）且不含 -t 静默截断", () => {
  // 非 MOV/M4A 容器：严禁传 MOV 私有选项 -enable_drefs / -use_absolute_path（否则真实 CLI 报 Option not found）
  const probeOgg = buildFfprobeArgs("/tmp/in.ogg");
  assert.deepEqual(sliceFlag(probeOgg, "-protocol_whitelist"), ["file,pipe"]);
  assert.equal(probeOgg.includes("-enable_drefs"), false, "非 M4A 禁止传 MOV 私有选项");
  assert.equal(probeOgg.includes("-use_absolute_path"), false, "非 M4A 禁止传 MOV 私有选项");
  assert.equal(probeOgg.includes("-t"), false);
  assert.ok(probeOgg.includes("-show_entries"));
  assert.equal(probeOgg.at(-1), "/tmp/in.ogg");

  // M4A/MOV 容器：必须附带 -enable_drefs 0 与 -use_absolute_path 0 防止外部数据引用
  for (const movInput of ["/tmp/in.m4a", "/tmp/in.M4A", "/tmp/in.mp4", "/tmp/in.mov"]) {
    const probeMov = buildFfprobeArgs(movInput);
    assert.deepEqual(sliceFlag(probeMov, "-protocol_whitelist"), ["file,pipe"]);
    assert.deepEqual(sliceFlag(probeMov, "-enable_drefs"), ["0"]);
    assert.deepEqual(sliceFlag(probeMov, "-use_absolute_path"), ["0"]);
    const toWavMov = buildFfmpegToWavArgs(movInput, "/tmp/out.wav");
    assert.deepEqual(sliceFlag(toWavMov, "-protocol_whitelist"), ["file,pipe"]);
    assert.deepEqual(sliceFlag(toWavMov, "-enable_drefs"), ["0"]);
    assert.deepEqual(sliceFlag(toWavMov, "-use_absolute_path"), ["0"]);
  }

  for (const args of [buildFfmpegToWavArgs("/tmp/in.amr", "/tmp/out.wav"), buildFfmpegToMp3Args("/tmp/out.wav", "/tmp/out.mp3")]) {
    assert.deepEqual(sliceFlag(args, "-protocol_whitelist"), ["file,pipe"]);
    assert.equal(args.includes("-enable_drefs"), false, "amr/wav 输入禁止传 MOV 私有选项");
    assert.equal(args.includes("-use_absolute_path"), false, "amr/wav 输入禁止传 MOV 私有选项");
    assert.equal(args.includes("-t"), false, "不传 -t，严禁静默截断");
    assert.deepEqual(sliceFlag(args, "-fs"), ["20M"]);
    assert.ok(args.includes("-nostdin"));
    assert.ok(args.includes("-i"));
  }
  const toWav = buildFfmpegToWavArgs("/tmp/in.amr", "/tmp/out.wav");
  assert.deepEqual(sliceFlag(toWav, "-ar"), ["16000"]);
  assert.deepEqual(sliceFlag(toWav, "-ac"), ["1"]);
  assert.deepEqual(sliceFlag(toWav, "-acodec"), ["pcm_s16le"]);
  assert.equal(toWav.at(-1), "/tmp/out.wav");
  const toMp3 = buildFfmpegToMp3Args("/tmp/out.wav", "/tmp/out.mp3");
  assert.deepEqual(sliceFlag(toMp3, "-b:a"), ["64k"]);
  assert.equal(toMp3.at(-1), "/tmp/out.mp3");
});

function sliceFlag(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) out.push(args[i + 1]!);
  }
  return out;
}

function writeFileSyncCompat(path: string, data: Uint8Array): void {
  writeFileSync(path, data);
}

test("转码超时按 transcode_failed 处理；外部取消在转码阶段原样抛 AbortError", async () => {
  const { fetchImpl } = recordFetch(() => okResponse("ok"));
  const hanging: AsrTranscodeImplLike = async (_input, _output, signal) => {
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const slow = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => 3,
    transcodeImpl: hanging,
    transcodeTimeoutMs: 20,
  });
  await assertUnavailable(slow.transcribeAudio({ bytes: withMagic("OggS") }), "transcode_failed");

  const controller = new AbortController();
  const abortable = createAsrClient(makeConfig(), {
    fetchImpl,
    probeDurationImpl: async () => 3,
    transcodeImpl: hanging,
  });
  const pending = abortable.transcribeAudio({ bytes: withMagic("OggS") }, controller.signal);
  await sleep(5);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => (error as Error).name === "AbortError");
});

type AsrTranscodeImplLike = (inputPath: string, outputPath: string, signal: AbortSignal) => Promise<void>;

test("上游 HTTP 500 回显 apiKey 时错误消息双遍脱敏，不含明文 key", async () => {
  const { fetchImpl } = recordFetch(
    () =>
      new Response(
        JSON.stringify({ error: { message: `bad key ${TEST_KEY}\u200B Authorization: Bearer ${TEST_KEY}` } }),
        { status: 500, headers: { "content-type": "application/json" } },
      ),
  );
  const client = createAsrClient(makeConfig(), { fetchImpl });
  const err = await assertUnavailable(client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "http_error");
  assert.match(err.message, /HTTP 500/);
  assert.equal(err.message.includes(TEST_KEY), false, "不含明文 key");
  assert.equal(err.message.includes("\u200B"), false, "零宽字符被清洗");
  assert.ok(err.message.includes("***"), "通用凭证形态也被掩码");
});

test("响应体超 2 MiB、非法 JSON、缺 choices 均 bad_response", async () => {
  const big = recordFetch(() => new Response("x".repeat(2 * MIB + 1), { status: 200 }));
  await assertUnavailable(createAsrClient(makeConfig(), { fetchImpl: big.fetchImpl }).transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "bad_response");

  const notJson = recordFetch(() => new Response("<html>oops</html>", { status: 200 }));
  await assertUnavailable(createAsrClient(makeConfig(), { fetchImpl: notJson.fetchImpl }).transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "bad_response");

  const noChoices = recordFetch(() => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
  await assertUnavailable(createAsrClient(makeConfig(), { fetchImpl: noChoices.fetchImpl }).transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "bad_response");
});

test("请求超时抛 timeout；网络异常脱敏后抛 network", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  await assertUnavailable(
    createAsrClient(makeConfig(), { fetchImpl: hanging, timeoutMs: 20 }).transcribeAudio({ bytes: makeWav({ seconds: 1 }) }),
    "timeout",
  );

  const { fetchImpl } = recordFetch(() => {
    throw new Error(`ECONNREFUSED ${TEST_KEY}`);
  });
  const client = createAsrClient(makeConfig(), { fetchImpl });
  await assert.rejects(client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), (error: unknown) => {
    assert.ok(error instanceof AsrUnavailableError);
    assert.equal(error.reason, "network");
    assert.equal(error.message.includes(TEST_KEY), false);
    return true;
  });
});

test("AsrTranscribeInput.timeoutMs：单次覆盖客户端默认超时，非法值回落客户端默认，超 60_000 被夹到上限", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });

  // 纯函数：正有限数采用并封顶；0 / 负数 / NaN / Infinity / 非数字一律回落客户端默认（与 positiveNumberOr 同口径）
  assert.equal(MAX_REQUEST_TIMEOUT_MS, 60_000);
  assert.equal(resolveRequestTimeoutMs(60, 5_000), 60);
  assert.equal(resolveRequestTimeoutMs(60_000, 5_000), 60_000);
  assert.equal(resolveRequestTimeoutMs(999_999, 5_000), 60_000, "超上限夹到 60_000");
  for (const bad of [0, -1, NaN, Infinity, "60", null, undefined]) assert.equal(resolveRequestTimeoutMs(bad, 5_000), 5_000, `timeoutMs=${String(bad)} 应回落客户端默认`);

  // 单次 timeoutMs 覆盖客户端默认：客户端默认 5s，单次传 60ms → 按单次超时抛 timeout 且文案报单次毫秒
  const client = createAsrClient(makeConfig(), { fetchImpl: hanging, timeoutMs: 5_000 });
  const started = Date.now();
  const timedOut = await assertUnavailable(client.transcribeAudio({ bytes: makeWav({ seconds: 1 }), timeoutMs: 60 }), "timeout");
  assert.ok(Date.now() - started < 2_000, "单次 timeoutMs=60 应盖过客户端默认 5000ms");
  assert.match(timedOut.message, /（60ms）/);

  // 非法值回落客户端默认：客户端默认 20ms，传 0 / -1 / NaN → 仍按 20ms 超时（既不是永不超时，也不是被当成有效值）
  for (const bad of [0, -1, NaN]) {
    const quick = createAsrClient(makeConfig(), { fetchImpl: hanging, timeoutMs: 20 });
    const err = await assertUnavailable(quick.transcribeAudio({ bytes: makeWav({ seconds: 1 }), timeoutMs: bad }), "timeout");
    assert.match(err.message, /（20ms）/);
  }

  // 超上限：传 999_999 不会回落客户端默认 20ms（否则 20ms 就 timeout），而是夹到 60s；这里用外部取消在 40ms 收口，
  // 断言上抛的是调用方 AbortError 而非 AsrUnavailableError("timeout")
  const capped = createAsrClient(makeConfig(), { fetchImpl: hanging, timeoutMs: 20 });
  const ctrl = new AbortController();
  const pending = capped.transcribeAudio({ bytes: makeWav({ seconds: 1 }), timeoutMs: 999_999 }, ctrl.signal);
  setTimeout(() => ctrl.abort(new Error("caller_abort")), 40);
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.message === "caller_abort");

  // 不传 timeoutMs：客户端原有默认超时行为零变化（上一条测试已覆盖 20ms；这里再核一次客户端默认优先于一切）
  const untouched = createAsrClient(makeConfig(), { fetchImpl: hanging, timeoutMs: 20 });
  const err = await assertUnavailable(untouched.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }), "timeout");
  assert.match(err.message, /（20ms）/);
});

test("外部 AbortSignal 取消：请求进行中与信号量排队中均原样抛 AbortError", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  const client = createAsrClient(makeConfig(), { fetchImpl: hanging, maxConcurrency: 1, timeoutMs: 5_000 });

  // 进行中
  const inFlight = new AbortController();
  const first = client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }, inFlight.signal);
  await sleep(5);
  inFlight.abort();
  await assert.rejects(first, (error: unknown) => error === inFlight.signal.reason);

  // 排队中：第一条占住唯一名额并挂起，第二条排队后取消
  const holder = new AbortController();
  const holderCall = client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }, holder.signal);
  holderCall.catch(() => undefined);
  await sleep(5);
  const queued = new AbortController();
  const second = client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) }, queued.signal);
  await sleep(5);
  queued.abort();
  await assert.rejects(second, (error: unknown) => error === queued.signal.reason);
  holder.abort();
  await assert.rejects(holderCall, (error: unknown) => error === holder.signal.reason);
});

test("maxConcurrency: 2 下并发 4 个请求，同时在途数严格 <= 2 且全部成功", async () => {
  let inFlight = 0;
  let peak = 0;
  const { fetchImpl } = recordFetch(async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await sleep(15);
    inFlight--;
    return okResponse("ok");
  });
  const client = createAsrClient(makeConfig(), { fetchImpl, maxConcurrency: 2 });
  const results = await Promise.all(
    Array.from({ length: 4 }, () => client.transcribeAudio({ bytes: makeWav({ seconds: 1 }) })),
  );
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.text === "ok"));
  assert.ok(peak <= 2, `峰值在途 ${peak} 应 <= 2`);
});

test("qwen-audio-3.0-asr-flash 自动走 DashScope 多模态端点与请求/响应协议", async () => {
  const wav = makeWav({ seconds: 2 });
  const received: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    received.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({
        sentence: { sentence_id: 1, text: "晚上好呀，小狐狸。" },
        output: { text: "晚上好呀，小狐狸。", sentence: { text: "晚上好呀，小狐狸。" } },
        usage: { duration: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const client = createAsrClient(
    makeConfig({
      provider: "qwen-token-plan-cn",
      modelId: "qwen-audio-3.0-asr-flash",
      baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
      language: "zh",
    }),
    { fetchImpl },
  );
  const res = await client.transcribeAudio({ bytes: wav });
  assert.equal(res.text, "晚上好呀，小狐狸。");
  assert.equal(res.empty, false);
  assert.equal(res.totalTokens, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.url, "https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation");
  assert.equal(received[0]!.headers.get("x-dashscope-sse"), "disable");
  assert.deepEqual(received[0]!.body, {
    model: "qwen-audio-3.0-asr-flash",
    input: {
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: `data:audio/wav;base64,${Buffer.from(wav).toString("base64")}` } }],
        },
      ],
    },
    parameters: { format: "wav", language_hints: ["zh"] },
  });

  // 缺文本字段 → bad_response
  const badClient = createAsrClient(
    makeConfig({
      provider: "qwen-token-plan-cn",
      modelId: "qwen-audio-3.0-asr-flash",
      baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    }),
    { fetchImpl: async () => new Response(JSON.stringify({ output: {} }), { status: 200 }) },
  );
  await assertUnavailable(badClient.transcribeAudio({ bytes: wav }), "bad_response");
});
