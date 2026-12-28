/**
 * 语音出口：say_voice 工具包。
 *
 * 用假合成桩跑完整路径（不联网、不碰真 TTS），覆盖：
 *  - 没配音色 → 拒绝
 *  - 正常：payload 带 voice、文本气泡为空、文件落盘
 *  - 长句 / 本轮已发过附件 → 拒绝
 *  - drain 把 voice 透传给 emit（漏字段 = 语音凭空消失）
 *  - 语气 / 拟声标签：gpt-sovits 剥离、qwen-tts 归一化 + 幻觉标签剔除、纯标签拒收、出站摘要只记纯台词
 *  - qwen-tts hot_fix：voiceHotFix / voices.<人格>.hotFix 校验与合并、input.hot_fix 透传
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createSayVoiceTool } from "../src/tools/say_voice/tool.ts";
import { chargeSayRound, SAY_ROUND_LIMIT, SAY_SUMMARY_MAX } from "../src/tools/say-shared.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { personaOf, pickVoice } from "../src/qq/voice-route.ts";
import {
  QWEN_TTS_ALL_TAGS,
  QWEN_TTS_CONTROL_TAGS,
  QWEN_TTS_NONVERBAL_TAGS,
  fixWavHeader,
  guardAudioDownloadUrl,
  mergeVoiceHotFix,
  sanitizeQwenTtsText,
  stripVoiceTags,
  synthesizeToMedia,
  type TtsConfig,
  type TtsDnsLookup,
} from "../src/tts.ts";
import { FISH_CONFIG_FIELDS, loadFishConfig } from "../src/fish-config.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));

interface Captured {
  items: string[];
  media?: string;
  voice?: string;
}

function setup(over: { tts?: boolean; capabilitiesOf?: (conversationId: string) => { voice?: boolean } | undefined } = {}) {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-voice-"));
  mkdirSync(join(mediaRoot, "voice"), { recursive: true });
  const prompts = loadPrompts(PROMPTS);
  // 与 loader 同款合并：把各工具 TOOL.md 的 tool-messages 并进全局 messages 视图
  // （线上由 loadToolSurface 完成，这里手工拼 deps 也要拿到同一份合并视图）
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  // 出站队列：say 在 commit 里 push 进 OutboxDoc
  const outbox: { items: string[]; media?: string; voice?: string }[] = [];
  const counters = { synth: 0, sayCalls: 0 };
  // 喂给 TTS 的原文与交给宿主的出站摘要（验证标签只到 TTS、不污染上下文）
  const captured: { synthTexts: string[]; summaries: string[] } = { synthTexts: [], summaries: [] };

  const say = createSayVoiceTool(
    // 说明与参数 Schema 唯一来自 TOOL.md manifest（加载 src/tools/ 下的工具包清单）
    manifests.get("say_voice")!,
    {
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      prompts,
      now: () => 1_000,
      ...(over.tts === false ? {} : { ttsOf: () => ({ url: "http://127.0.0.1:9/tts" }) }),
      ...(over.capabilitiesOf ? { capabilitiesOf: over.capabilitiesOf } : {}),
      // 出口计数：与宿主 onSayCall 同款，每次进入 say_* 的 execute 就 +1（平台能力闸必须在它之前）；
      // 成功入队后还会再带 summary 回调一次（出站摘要，只记摘要不计数），这里只数不带 summary 的
      onSayCall: (_roundId, summary) => {
        if (summary === undefined) counters.sayCalls += 1;
        else captured.summaries.push(summary);
      },
      // 假合成：写一个真文件，返回相对引用
      ttsSynthesize: async (_config, text, root) => {
        counters.synth += 1;
        captured.synthTexts.push(text);
        const file = `voice/${text.length}-test.wav`;
        writeFileSync(join(root, file), Buffer.alloc(4096, 1));
        return { bytes: Buffer.alloc(4096, 1), ref: file };
      },
    },
  )!;

  const api = {
    conversationId: "1",
    callId: "call_test",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [42] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        doc: async () => ({ queue: outbox }),
        appendEntry: async () => ({ id: 1 }),
      }),
  } as never;

  return { say, api, mediaRoot, outbox, prompts, counters, captured };
}

test("没配音色：say_voice 直接被拒", async () => {
  const { say, api } = setup({ tts: false });
  await assert.rejects(
    () => say.execute({ text: "晚安" } as never, api, ctx),
    /还没有语音能力/,
  );
});

test("微信私聊调 say_voice：以 platform_unsupported_voice 显式拒绝，不耗 TTS 也不占开口额度", async () => {
  // 会话 1 = 微信私聊（voice:false）；会话 2 = QQ（能力齐全）
  let wechatVoice = false;
  const { say, api, outbox, prompts, counters } = setup({
    capabilitiesOf: (conversationId) => (conversationId === "1" ? { voice: wechatVoice } : { voice: true }),
  });
  const unsupported = prompts.messages["platform_unsupported_voice"];
  assert.ok(unsupported, "prompt/messages.md 必须有 platform_unsupported_voice 文案");
  await assert.rejects(
    () => say.execute({ text: "晚安" } as never, api, ctx),
    (error: unknown) => error instanceof Error && error.message === unsupported,
    "拒绝文案必须是 platform_unsupported_voice（不是 voice_off 也不是 TypeError）",
  );
  assert.equal(counters.synth, 0, "没走到合成，不耗 TTS");
  assert.equal(counters.sayCalls, 0, "平台能力闸在 onSayCall 之前，不占开口额度");
  assert.equal(outbox.length, 0, "什么都没入队");

  // 同一会话能力恢复（或换成 QQ 会话）：同一轮仍能正常发语音，证明刚才没被扣额度
  wechatVoice = true;
  const result = (await say.execute({ text: "晚安" } as never, api, ctx)) as { output: { type: string; text: string }[] };
  assert.match(result.output[0]?.text ?? "", /已发到群里/);
  assert.equal(counters.synth, 1);
  assert.equal(counters.sayCalls, 1, "成功的这次才计出口");
  assert.equal(outbox.length, 1);
  assert.ok(outbox[0]?.voice);
});

test("能力未声明（capabilitiesOf 缺省 / 返回 undefined）的会话保持既有语音行为", async () => {
  const undeclared = setup();
  const result = (await undeclared.say.execute({ text: "在" } as never, undeclared.api, ctx)) as { output: { text: string }[] };
  assert.match(result.output[0]?.text ?? "", /已发到群里/);
});

test("正常路径：payload 带 voice、不发文字气泡、音频落盘", async () => {
  const { say, api, mediaRoot, outbox } = setup();
  const result = (await say.execute({ text: "晚安啦" } as never, api, ctx)) as {
    output: { type: string; text: string }[];
  };
  assert.match(result.output[0]?.text ?? "", /已发到群里/);

  const file = join(mediaRoot, "voice/3-test.wav");
  assert.ok(existsSync(file), "音频应写进 media/voice/");

  assert.equal(outbox.length, 1, "应入队一条");
  assert.ok(outbox[0]?.voice, "payload 必须带 voice");
  assert.deepEqual(outbox[0]?.items, [], "语音消息不再发文字气泡");
});

test("超过 200 字：拒绝并提示改文字", async () => {
  const { say, api } = setup();
  // 独立会话号：避免前置用例的轮级状态串进本用例
  const longApi = { ...api, conversationId: "conv-long" } as never;
  const long = "啊".repeat(201);
  await assert.rejects(
    () => say.execute({ text: long } as never, longApi, ctx),
    /voice_too_long|太长/,
  );
});

test("drain 把 voice 透传给 emit（漏字段会让整条语音消失）", async () => {
  const outbox: { items: string[]; voice?: string }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "yg-voice-drain-"));
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: provider.provider.id, modelId: provider.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: dir,
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-ws-")),
    emit: (_id, payload) => {
      outbox.push({ items: payload.items, ...(payload.voice ? { voice: payload.voice } : {}) });
    },
    react: () => {},
    master: "1",
  });
  try {
    const conv = await fish.group("qq:group:9");
    await fish.enqueue(conv.id, {
      items: [],
      voice: "voice/test.wav",
      quote: false,
      at: Date.now(),
      key: "test:voice:1",
    });
    const sent = await fish.drain();
    assert.equal(sent, 1);
    assert.equal(outbox[0]?.voice, "voice/test.wav", "voice 必须透传到 emit");
  } finally {
    await fish.close();
  }
});

test("音色按人格隔离：没配音色的人格拿不到别人的声音", () => {
  const voices = { 爱莉希雅: { url: "http://127.0.0.1:9880" } };

  // 长征机群：映射键带 #长征机，voices 里没有 → 没有语音能力（不能回落到爱莉）
  assert.equal(pickVoice(voices, "qq:group:5278#长征机"), undefined);

  // 爱莉群：正常命中
  assert.deepEqual(pickVoice(voices, "qq:group:5915#爱莉希雅"), { url: "http://127.0.0.1:9880" });

  // 默认人格（没有 # 后缀）也没有配置 → 没有语音（曾经的 .env 兜底就是这么串音的）
  assert.equal(pickVoice(voices, "qq:private:2928390812"), undefined);

  assert.equal(personaOf("qq:group:5278#长征机"), "长征机");
  assert.equal(personaOf("qq:private:2928390812"), "默认");
});

test("TTS 单实例按模型与参考音频串行热切", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-tts-hot-"));
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let active = 0;
  let maxActive = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      calls.push({ path: new URL(url).pathname, body });
      if (url.endsWith("/set_model")) {
        if (body.gpt_model_path === "/fail.ckpt") {
          return new Response(JSON.stringify({ code: 1, message: "bad model" }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, message: "Success" }), { status: 200 });
      }
      if (url.endsWith("/change_refer")) return new Response(JSON.stringify({ code: 0, message: "Success" }), { status: 200 });
      return new Response(Buffer.alloc(4096, 1), { status: 200 });
    } finally {
      active--;
    }
  }) as typeof fetch;

  const a: TtsConfig = {
    url: "http://tts-hot-switch.test",
    gptModel: "/a.ckpt",
    sovitsModel: "/a.pth",
    referWav: "/a.wav",
    referText: "甲",
  };
  const b: TtsConfig = {
    ...a,
    gptModel: "/b.ckpt",
    sovitsModel: "/b.pth",
    referWav: "/b.wav",
    referText: "乙",
  };

  try {
    await Promise.all([
      synthesizeToMedia(a, "第一句", mediaRoot),
      synthesizeToMedia(b, "第二句", mediaRoot),
    ]);
    assert.equal(maxActive, 1, "同一 TTS 服务的切模和合成必须串行");
    assert.deepEqual(calls.slice(0, 6).map((call) => call.path), [
      "/set_model", "/change_refer", "/", "/set_model", "/change_refer", "/",
    ]);
    assert.equal(calls[0]?.body.gpt_model_path, "/a.ckpt");
    assert.equal(calls[3]?.body.gpt_model_path, "/b.ckpt");
    assert.equal(calls[1]?.body.refer_wav_path, "/a.wav");
    assert.equal(calls[4]?.body.refer_wav_path, "/b.wav");

    let before = calls.length;
    await synthesizeToMedia(b, "第三句", mediaRoot);
    assert.equal(calls.slice(before).filter((call) => call.path === "/set_model").length, 0, "同模型不应重复加载");

    before = calls.length;
    await assert.rejects(
      () => synthesizeToMedia({ ...a, gptModel: "/fail.ckpt" }, "失败", mediaRoot),
      /tts_control_failed/,
    );
    assert.equal(calls.slice(before).filter((call) => call.path === "/").length, 0, "切模失败不得继续合成");
    await assert.rejects(
      () => synthesizeToMedia({ url: a.url } as TtsConfig, "缺配置", mediaRoot),
      /tts_profile_incomplete/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** 构造带占位长度（0x7FFFFFFF）的流式 WAV 缓冲，复现 Qwen-Audio-TTS 真实响应。 */
function makeStreamingWav(pcmLen: number, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(0x7fffffff, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(0x7fffffff, 40);
  return Buffer.concat([header, Buffer.alloc(pcmLen, 0x11)]);
}

test("fixWavHeader 把流式占位长度重写为真实 PCM 字节数并保留 fmt 参数", () => {
  const raw = makeStreamingWav(4800, 24000);
  const fixed = fixWavHeader(raw);
  assert.equal(fixed.length, 44 + 4800);
  assert.equal(fixed.readUInt32LE(4), 36 + 4800);
  assert.equal(fixed.readUInt32LE(24), 24000);
  assert.equal(fixed.readUInt32LE(40), 4800);
});

test("Qwen 云端 TTS：SpeechSynthesizer 合成、修复 WAV 头、透传参数与 fail closed", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-qwen-tts-"));
  const calls: { url: string; method: string; auth?: string; body?: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  let synthAttempts = 0;

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? "GET", auth: headers["authorization"], body });

    if (url.endsWith("/SpeechSynthesizer")) {
      synthAttempts++;
      if ((body?.input as Record<string, unknown>)?.text === "触发500") {
        return new Response("boom", { status: 500 });
      }
      if ((body?.input as Record<string, unknown>)?.text === "内联base64") {
        return new Response(
          JSON.stringify({ output: { audio: { data: makeStreamingWav(2048).toString("base64") } } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ output: { audio: { url: "https://oss.test/audio.wav" } } }),
        { status: 200 },
      );
    }
    if (url === "https://oss.test/audio.wav") {
      // 第一次返回空字节测试重试，之后返回带 0x7FFFFFFF 占位头的合法 WAV
      if (synthAttempts === 2) {
        return new Response(Buffer.alloc(100), { status: 200 });
      }
      return new Response(makeStreamingWav(4096), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const baseCfg: TtsConfig = {
    engine: "qwen-tts",
    url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    model: "qwen-audio-3.0-tts-plus",
    voice: "qwen-audio-3.0-tts-plus-elysia30s-demo",
    apiKey: "sk-sp-test-token",
    language: "zh",
    speed: 1.08,
  };

  try {
    // 1. 正常 URL 下载 + WAV 头修复 + 参数透传（无 instruction 时不发该字段）
    // 下载地址来自上游响应，必须过公网 HTTPS / DNS IP 守卫：这里注入公网解析桩（8.8.8.8），不打真 DNS
    const lookup: TtsDnsLookup = async () => [{ address: "8.8.8.8", family: 4 }];
    const res = await synthesizeToMedia(baseCfg, "欸嘿，早安呀！", mediaRoot, undefined, { lookup });
    assert.ok(existsSync(join(mediaRoot, res.ref)), "音频应落盘");
    assert.equal(res.bytes.readUInt32LE(4), 36 + 4096, "RIFF 长度应已修复");
    assert.equal(res.bytes.readUInt32LE(40), 4096, "data 长度应已修复");
    assert.equal(calls[0]?.auth, "Bearer sk-sp-test-token");
    assert.deepEqual(calls[0]?.body, {
      model: "qwen-audio-3.0-tts-plus",
      input: {
        text: "欸嘿，早安呀！",
        voice: "qwen-audio-3.0-tts-plus-elysia30s-demo",
        format: "wav",
        sample_rate: 24000,
        language_hints: ["zh"],
        rate: 1.08,
      },
    });

    // 2. 空音频自动重试一次（第 2 次 synth 返回 100B，第 3 次成功）
    const retryRes = await synthesizeToMedia(baseCfg, "重试测试", mediaRoot, undefined, { lookup });
    assert.equal(retryRes.bytes.length, 44 + 4096);
    assert.equal(synthAttempts, 3);

    // 3. 支持内联 base64 data 且透传 instruction
    const b64Res = await synthesizeToMedia({ ...baseCfg, instruction: "轻柔带笑意" }, "内联base64", mediaRoot);
    assert.equal(b64Res.bytes.length, 44 + 2048);
    assert.equal((calls.at(-1)?.body?.input as Record<string, unknown>)?.instruction, "轻柔带笑意");

    // 4. fail closed：缺 key / 缺 model / HTTP 500
    await assert.rejects(() => synthesizeToMedia({ ...baseCfg, apiKey: "" }, "缺key", mediaRoot), /tts_api_key_missing/);
    await assert.rejects(() => synthesizeToMedia({ ...baseCfg, model: "" }, "缺model", mediaRoot), /tts_profile_incomplete/);
    await assert.rejects(() => synthesizeToMedia(baseCfg, "触发500", mediaRoot), /tts_http_500/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("qwen-tts 下载守卫：audio.url 指向回环 / 容器内网服务名 / 非 https / DNS 解析到内网 / 解析失败 / 302 重定向一律拒绝，绝不发起下载", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-qwen-ssrf-"));
  const originalFetch = globalThis.fetch;
  const downloaded: { url: string; redirect?: RequestRedirect }[] = [];
  let audioUrl = "";
  const publicLookup: TtsDnsLookup = async () => [{ address: "8.8.8.8", family: 4 }];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/SpeechSynthesizer")) {
      return new Response(JSON.stringify({ output: { audio: { url: audioUrl } } }), { status: 200 });
    }
    downloaded.push({ url, redirect: init?.redirect });
    if (init?.redirect === "error") {
      // 模拟 undici 在 redirect:"error" 下收到 3xx 的真实行为（TypeError: fetch failed，cause: unexpected redirect）
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    }
    return new Response(makeStreamingWav(4096), { status: 200 });
  }) as typeof fetch;
  const cfg: TtsConfig = {
    engine: "qwen-tts",
    url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    model: "qwen-audio-3.0-tts-plus",
    voice: "elysia",
    apiKey: "sk-sp-test-token",
    language: "zh",
  };
  const cases: Array<{ name: string; url: string; lookup?: TtsDnsLookup; reason: string }> = [
    { name: "回环地址（cliproxyapi 内网端口）", url: "http://127.0.0.1:8317/audio.wav", reason: "tts_download_blocked:blocked_host" },
    { name: "容器内网服务名", url: "http://cliproxyapi:8317/audio.wav", reason: "tts_download_blocked:blocked_host" },
    { name: "https 回环", url: "https://127.0.0.1/audio.wav", reason: "tts_download_blocked:blocked_host" },
    { name: "公网域名解析到内网（DNS rebinding）", url: "https://audio.test/a.wav", lookup: async () => [{ address: "10.0.0.5", family: 4 }], reason: "tts_download_blocked:dns_blocked" },
    { name: "DNS 解析失败 fail closed", url: "https://audio.test/a.wav", lookup: async () => { throw new Error("ENOTFOUND audio.test"); }, reason: "tts_download_blocked:dns_lookup_failed" },
    { name: "非 https", url: "http://audio.test/a.wav", reason: "tts_download_blocked:blocked_scheme" },
    { name: "302 重定向", url: "https://audio.test/a.wav", reason: "tts_download_blocked:redirect" },
  ];
  try {
    for (const item of cases) {
      audioUrl = item.url;
      await assert.rejects(
        () => synthesizeToMedia(cfg, "守卫", mediaRoot, undefined, { lookup: item.lookup ?? publicLookup }),
        (error: unknown) => error instanceof Error && error.message.includes(item.reason),
        `${item.name} 必须拒绝（期望 ${item.reason}）`,
      );
    }
    // 只有过了守卫的公网 https 地址才真正发起下载（302 用例），且必须带 redirect: "error"
    assert.equal(downloaded.length, 1, "被守卫拒绝的地址绝不发起下载");
    assert.equal(downloaded[0]?.url, "https://audio.test/a.wav");
    assert.equal(downloaded[0]?.redirect, "error", "下载必须 redirect: 'error'，拒绝跟随到内网");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("qwen-tts 下载守卫：阿里云百炼公网 OSS http 链接安全升级为 https 下载，内网域名/伪造域名/带端口/带凭据/解析到内网仍拒绝", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-qwen-oss-upgrade-"));
  const originalFetch = globalThis.fetch;
  const downloaded: { url: string; redirect?: RequestRedirect }[] = [];
  const publicLookup: TtsDnsLookup = async () => [{ address: "47.95.10.20", family: 4 }];
  const ossHttpUrl = "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav?Expires=1&Signature=abc";
  const ossHttpsUrl = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav?Expires=1&Signature=abc";
  let upstreamUrl = "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav";

  // 1. 直接验证 guardAudioDownloadUrl 升级行为
  assert.equal(await guardAudioDownloadUrl(ossHttpUrl, publicLookup), ossHttpsUrl);

  // 2. 端到端通过 synthesizeToMedia 验证升级下载并修复 WAV 头
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/SpeechSynthesizer")) {
      return new Response(JSON.stringify({ output: { audio: { url: upstreamUrl } } }), { status: 200 });
    }
    downloaded.push({ url, redirect: init?.redirect });
    return new Response(makeStreamingWav(4096), { status: 200 });
  }) as typeof fetch;

  const cfg: TtsConfig = {
    engine: "qwen-tts",
    url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    model: "qwen-audio-3.0-tts-plus",
    voice: "elysia",
    apiKey: "sk-sp-test-token",
    language: "zh",
  };
  try {
    const ok = await synthesizeToMedia(cfg, "升级下载", mediaRoot, undefined, { lookup: publicLookup });
    assert.equal(ok.bytes.length, 44 + 4096);
    assert.equal(ok.bytes.readUInt32LE(4), 36 + 4096);
    assert.equal(downloaded.length, 1);
    assert.equal(downloaded[0]?.url, "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav");
    assert.equal(downloaded[0]?.redirect, "error");

    // 3. 边界用例全部拒绝且不发起任何下载
    const blockedCases: Array<{ name: string; url: string; lookup?: TtsDnsLookup; reason: string }> = [
      {
        name: "非默认端口",
        url: "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8080/a.wav",
        reason: "tts_download_blocked:blocked_scheme",
      },
      {
        name: "阿里云内网 OSS 域名",
        url: "http://dashscope-result-bj.oss-cn-beijing-internal.aliyuncs.com/a.wav",
        reason: "tts_download_blocked:blocked_scheme",
      },
      {
        name: "伪造后缀域名",
        url: "http://evil-aliyuncs.com/a.wav",
        reason: "tts_download_blocked:blocked_scheme",
      },
      {
        name: "OSS 域名解析到内网 IP",
        url: "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav",
        lookup: async () => [{ address: "10.0.0.5", family: 4 }],
        reason: "tts_download_blocked:dns_blocked",
      },
      {
        name: "带用户凭据",
        url: "http://user:pass@dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav",
        reason: "tts_download_blocked:blocked_credentials",
      },
    ];
    for (const item of blockedCases) {
      upstreamUrl = item.url;
      await assert.rejects(
        () => synthesizeToMedia(cfg, "拒绝", mediaRoot, undefined, { lookup: item.lookup ?? publicLookup }),
        (error: unknown) => error instanceof Error && error.message === item.reason,
        `${item.name} 必须精确拒绝（期望 ${item.reason}）`,
      );
    }
    assert.equal(downloaded.length, 1, "被拒绝的边界用例绝不发起任何下载");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GPT-SoVITS loadedModel 缓存带 5 分钟 TTL：TTL 内复用不重切，超过 TTL 重新 set_model（服务端重启后不再静默串音色）", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-tts-ttl-"));
  const calls: string[] = [];
  let clock = 1_000_000;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === "/set_model" || path === "/change_refer") {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    return new Response(Buffer.alloc(4096, 1), { status: 200 });
  }) as typeof fetch;
  const cfg: TtsConfig = { url: "http://tts-ttl.test", gptModel: "/a.ckpt", sovitsModel: "/a.pth", referWav: "/a.wav", referText: "甲" };
  const deps = { now: () => clock };
  try {
    await synthesizeToMedia(cfg, "第一句", mediaRoot, undefined, deps);
    assert.deepEqual(calls, ["/set_model", "/change_refer", "/"]);

    // TTL 内（+4 分钟）：复用已加载模型
    calls.length = 0;
    clock += 4 * 60_000;
    await synthesizeToMedia(cfg, "第二句", mediaRoot, undefined, deps);
    assert.deepEqual(calls, ["/change_refer", "/"], "TTL 内不重复 set_model");

    // 超过 TTL（累计 5 分 1 秒）：服务端可能已重启回到默认模型，必须重新 set_model
    calls.length = 0;
    clock += 61_000;
    await synthesizeToMedia(cfg, "第三句", mediaRoot, undefined, deps);
    assert.deepEqual(calls, ["/set_model", "/change_refer", "/"], "超过 TTL 必须重新 set_model");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fish.config voices 校验：支持 qwen-tts 与 gpt-sovits，禁止写入 apiKey", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-voice-cfg-"));
  const cfgPath = join(dir, "fish.config.json");

  // 合法的 qwen-tts 与 gpt-sovits 并存
  writeFileSync(cfgPath, JSON.stringify({
    voices: {
      爱莉希雅: {
        engine: "qwen-tts",
        url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        model: "qwen-audio-3.0-tts-plus",
        voice: "qwen-audio-3.0-tts-plus-elysia30s-demo",
        provider: "qwen-token-plan-cn",
        language: "zh",
        speed: 1.08,
      },
      凯尔希: {
        url: "http://host.docker.internal:9884",
        gptModel: "/a.ckpt",
        sovitsModel: "/a.pth",
        referWav: "/a.wav",
        referText: "原话",
        speed: 0.9,
      },
    },
  }));
  const ok = loadFishConfig({ path: cfgPath });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.config.voices["爱莉希雅"]?.engine, "qwen-tts");
  assert.equal(ok.config.voices["爱莉希雅"]?.speed, 1.08);
  assert.equal(ok.config.voices["凯尔希"]?.url, "http://host.docker.internal:9884");

  // 拒绝把 apiKey 写入 fish.config.json
  writeFileSync(cfgPath, JSON.stringify({
    voices: {
      爱莉希雅: {
        engine: "qwen-tts",
        url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        model: "qwen-audio-3.0-tts-plus",
        voice: "v1",
        apiKey: "sk-leak",
      },
    },
  }));
  const leak = loadFishConfig({ path: cfgPath });
  assert.equal(Object.keys(leak.config.voices).length, 0);
  assert.match(leak.problems.join(" "), /apiKey/);

  // 缺 voice / 非法 engine 整块 fail closed
  writeFileSync(cfgPath, JSON.stringify({
    voices: {
      爱莉希雅: {
        engine: "qwen-tts",
        url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        model: "qwen-audio-3.0-tts-plus",
      },
    },
  }));
  const missing = loadFishConfig({ path: cfgPath });
  assert.equal(Object.keys(missing.config.voices).length, 0);
  assert.match(missing.problems.join(" "), /voice 缺失/);
});

test("say_voice 额度已满时在 ttsSynthesize 之前拒并零落盘；入队失败清理生成的 .wav", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-voice-cap-"));
  mkdirSync(join(mediaRoot, "voice"), { recursive: true });
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  let synthCalls = 0;
  let shouldFailCommit = false;
  const say = createSayVoiceTool(manifests.get("say_voice")!, {
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    prompts,
    now: () => 1_000,
    ttsOf: () => ({ url: "http://127.0.0.1:9/tts" }),
    ttsSynthesize: async (_config, _text, root) => {
      synthCalls++;
      const file = `voice/synth-${synthCalls}.wav`;
      writeFileSync(join(root, file), Buffer.alloc(4096, 1));
      return { bytes: Buffer.alloc(4096, 1), ref: file };
    },
  })!;

  const convId = "conv-voice-cap";
  const round = "round-cap";
  const api = {
    conversationId: convId,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      if (shouldFailCommit) throw new Error("commit_failed");
      await fn({ doc: async () => ({ queue: [] }), appendEntry: async () => ({ id: 1 }) });
    },
  } as never;

  // 1. 满 SAY_ROUND_LIMIT 次熔断上限后调用 say_voice：必须在 ttsSynthesize 前抛 say_once
  for (let i = 0; i < SAY_ROUND_LIMIT; i++) {
    chargeSayRound(convId, round, prompts.messages["say_once"]!);
  }
  await assert.rejects(
    () => say.execute({ text: "超额那句" } as never, api, ctx),
    new RegExp(prompts.messages["say_once"]!),
  );
  assert.equal(synthCalls, 0, "熔断后不得调 ttsSynthesize");
  assert.equal(readdirSync(join(mediaRoot, "voice")).length, 0, "不得残留 .wav");

  // 2. 新一轮但 enqueueOutbound 失败：刚生成的 .wav 必须被清理
  shouldFailCommit = true;
  const api2 = { ...api, conversationId: "conv-voice-cleanup" } as never;
  await assert.rejects(() => say.execute({ text: "要清理" } as never, api2, ctx), /commit_failed/);
  assert.equal(synthCalls, 1);
  assert.equal(readdirSync(join(mediaRoot, "voice")).length, 0, "入队失败必须删除刚生成的 .wav");
});

test("tts.ts 音频下载超过 25MB 上限时拒绝并中止读取", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-tts-limit-"));
  const originalFetch = globalThis.fetch;
  let canceled = false;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/set_model") || url.endsWith("/change_refer")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    const stream = new ReadableStream({
      cancel() { canceled = true; },
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(26 * 1024 * 1024) },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => synthesizeToMedia({
        url: "http://tts-limit.test",
        gptModel: "/a.ckpt",
        sovitsModel: "/a.pth",
        referWav: "/a.wav",
        referText: "甲",
      }, "超长音频", mediaRoot),
      /tts_audio_too_large/,
    );
    assert.equal(canceled, true, "content-length 超限时应 cancel response body");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 直接测流式超限（无 content-length 头，body 超过 25MB）
  canceled = false;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/set_model") || url.endsWith("/change_refer")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    let sent = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= 64 * 1024 * 1024) { controller.close(); return; }
        sent += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() { canceled = true; },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => synthesizeToMedia({
        url: "http://tts-stream-limit.test",
        gptModel: "/a.ckpt",
        sovitsModel: "/a.pth",
        referWav: "/a.wav",
        referText: "甲",
      }, "流式超限", mediaRoot),
      /tts_audio_too_large/,
    );
    assert.equal(canceled, true, "流超限时应 cancel response body");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("synthesizeToMedia：gpt-sovits 与 qwen-tts 在 voice 目录为软链时均拒绝落盘且不写穿外部", async () => {
  const base = mkdtempSync(join(tmpdir(), "yg-voice-sym-"));
  const mediaRoot = join(base, "chat");
  const outside = join(base, "outside");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(mediaRoot, "voice"));
  const wav = Buffer.alloc(2048, 0);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVE", 8, "ascii");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/set_model") || url.endsWith("/change_refer")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    if (url.includes("qwen-tts-sym.test")) {
      return new Response(JSON.stringify({ output: { audio: { data: wav.toString("base64") } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(new Uint8Array(wav), { status: 200 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        synthesizeToMedia(
          {
            url: "http://tts-sym.test",
            gptModel: "/a.ckpt",
            sovitsModel: "/a.pth",
            referWav: "/a.wav",
            referText: "甲",
          },
          "测试",
          mediaRoot,
        ),
      /symlink|non-directory/i,
    );
    assert.deepEqual(readdirSync(outside), []);

    await assert.rejects(
      () =>
        synthesizeToMedia(
          {
            engine: "qwen-tts",
            url: "http://qwen-tts-sym.test/v1",
            apiKey: "k",
            model: "qwen-audio-3.0-tts-plus",
            voice: "v1",
          },
          "测试",
          mediaRoot,
        ),
      /symlink|non-directory/i,
    );
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(base, { recursive: true, force: true });
  }
});

/* ───────────── 语气 / 拟声标签护栏 + qwen-tts hot_fix（2026-12-23） ───────────── */

test("官方标签事实源：7 拟声 + 23 语气 = 30 个，stripVoiceTags 全剥、sanitizeQwenTtsText 全保留", () => {
  assert.equal(QWEN_TTS_NONVERBAL_TAGS.length, 7);
  assert.equal(QWEN_TTS_CONTROL_TAGS.length, 23);
  assert.equal(QWEN_TTS_ALL_TAGS.size, 30);
  for (const tag of QWEN_TTS_ALL_TAGS) {
    assert.ok(tag === tag.trim().toLowerCase() && !/\s{2,}/.test(tag), `事实源自身必须已归一化：${tag}`);
    assert.equal(stripVoiceTags(`前[${tag}]后`), "前后", `stripVoiceTags 必须剥离官方标签 [${tag}]`);
    assert.equal(sanitizeQwenTtsText(`前[${tag}]后`), `前[${tag}]后`, `sanitizeQwenTtsText 必须保留官方标签 [${tag}]`);
  }
});

test("标签归一化与幻觉剔除：大小写 / 多余空白折叠；表外纯小写英文标签两引擎都剔除；[AI] / [OK] / [GPT-5] / [m:123] 原样保留", () => {
  // 大小写与尾部多余空白：gpt-sovits 剥离，qwen-tts 归一化成官方小写单空格写法
  assert.equal(stripVoiceTags("嗯……[Laughing]那算了[Sighing   ]行吧"), "嗯……那算了行吧");
  assert.equal(sanitizeQwenTtsText("嗯……[Laughing]那算了[Sighing   ]行吧"), "嗯……[laughing]那算了[sighing]行吧");
  assert.equal(sanitizeQwenTtsText("[Deep And Loud Shouting]出去"), "[deep and loud shouting]出去");
  // 模型自造的表外纯小写英文标签（幻觉）：绝不能被念出来，两个引擎都剔除
  assert.equal(stripVoiceTags("好耶[disappointed]但没关系[happy]"), "好耶但没关系");
  assert.equal(sanitizeQwenTtsText("好耶[disappointed]但没关系[happy]"), "好耶但没关系");
  assert.equal(sanitizeQwenTtsText("[very disappointed]算了"), "算了");
  // 非标签方括号：大写缩写 / 带连字符数字 / 冒号 id / 中文，两函数都原样保留
  for (const keep of ["[AI]", "[OK]", "[GPT-5]", "[m:123]", "[嗯]", "[a1]"]) {
    assert.equal(stripVoiceTags(`看看${keep}吧`), `看看${keep}吧`, `stripVoiceTags 不得误伤 ${keep}`);
    assert.equal(sanitizeQwenTtsText(`看看${keep}吧`), `看看${keep}吧`, `sanitizeQwenTtsText 不得误伤 ${keep}`);
  }
  // 处理完的连续水平空白折叠成单空格，首尾 trim
  assert.equal(stripVoiceTags("  早啊 [giggles]  呀  "), "早啊 呀");
  assert.equal(sanitizeQwenTtsText("  早啊[disappointed]   呀\t\t"), "早啊 呀");
  // 纯标签 = 没有可念的台词
  assert.equal(stripVoiceTags("[giggles][sad]"), "");
  assert.equal(sanitizeQwenTtsText("[disappointed]"), "");
  assert.equal(stripVoiceTags("   "), "");
});

test("qwen-tts 合成：合法标签归一化保留、幻觉小写标签剔除、hotFix 透传单键对象数组、无 hotFix 不发 hot_fix、纯标签 tts_empty 零请求", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-qwen-tag-"));
  const inputs: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    inputs.push((JSON.parse(String(init?.body ?? "{}")) as { input: Record<string, unknown> }).input);
    return new Response(
      JSON.stringify({ output: { audio: { data: makeStreamingWav(2048).toString("base64") } } }),
      { status: 200 },
    );
  }) as typeof fetch;
  const cfg: TtsConfig = {
    engine: "qwen-tts",
    url: "https://tts-tag.test/api/v1/services/audio/tts/SpeechSynthesizer",
    model: "qwen-audio-3.0-tts-plus",
    voice: "qwen-audio-3.0-tts-plus-demo",
    apiKey: "sk-test",
  };
  try {
    // 1. 合法标签归一化（大写 → 小写、多余空白折叠）保留，幻觉小写标签剔除；未配 hotFix 时 payload 里没有 hot_fix 键
    await synthesizeToMedia(cfg, "[Sighing]那算了[disappointed]，[GIGGLES  ]行吧", mediaRoot);
    assert.deepEqual(inputs[0], {
      text: "[sighing]那算了，[giggles]行吧",
      voice: "qwen-audio-3.0-tts-plus-demo",
      format: "wav",
      sample_rate: 24000,
      language_hints: ["zh"],
    });
    // 2. hotFix 透传：百炼单键对象数组格式，只含非空子表
    await synthesizeToMedia(
      { ...cfg, hotFix: { pronunciation: { 露馅: "lou4 xian4", 行吧: "xing2 ba5" }, replace: { B站: "哔哩哔哩" } } },
      "露馅了吧，看B站",
      mediaRoot,
    );
    assert.deepEqual(inputs[1]?.hot_fix, {
      pronunciation: [{ 露馅: "lou4 xian4" }, { 行吧: "xing2 ba5" }],
      replace: [{ B站: "哔哩哔哩" }],
    });
    await synthesizeToMedia({ ...cfg, hotFix: { replace: { B站: "哔哩哔哩" } } }, "看B站", mediaRoot);
    assert.deepEqual(inputs[2]?.hot_fix, { replace: [{ B站: "哔哩哔哩" }] }, "只给一张表就只发该子键");
    // 3. 空表 / 全是空词条：不发 hot_fix
    await synthesizeToMedia({ ...cfg, hotFix: { pronunciation: {}, replace: { "  ": "lou4" } } }, "空表", mediaRoot);
    assert.equal("hot_fix" in inputs[3]!, false, "两张表都空不得发 hot_fix 键");
    // 4. 纯标签：没有可念的台词 → tts_empty，且不发请求
    const before = inputs.length;
    await assert.rejects(() => synthesizeToMedia(cfg, "[giggles][disappointed]", mediaRoot), /tts_empty/);
    assert.equal(inputs.length, before, "纯标签不得发起合成请求");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("gpt-sovits 合成：自动剥离全部标签（服务端与重试日志只看纯台词），纯标签 tts_empty 零请求", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-gptsovits-tag-"));
  const texts: string[] = [];
  const logs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/set_model") || url.endsWith("/change_refer")) return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    texts.push(body.text ?? "");
    // 第一次只给 100 字节触发 text_language=auto 重试，重试给合法 WAV
    return new Response(texts.length === 1 ? Buffer.alloc(100) : makeStreamingWav(2048), { status: 200 });
  }) as typeof fetch;
  const cfg: TtsConfig = { url: "http://gptsovits-tag.test", gptModel: "/a.ckpt", sovitsModel: "/a.pth", referWav: "/a.wav", referText: "甲" };
  try {
    await synthesizeToMedia(cfg, "[sighing]算了吧[disappointed]，[whispers]晚点说", mediaRoot);
    assert.deepEqual(texts, ["算了吧，晚点说", "算了吧，晚点说"], "两次尝试都只送剥离后的纯台词");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /\/ 7 chars/, "重试日志的台词长度按剥离后算");
    const before = texts.length;
    await assert.rejects(() => synthesizeToMedia(cfg, "[giggles]", mediaRoot), /tts_empty/);
    assert.equal(texts.length, before, "纯标签不得打到 gpt-sovits");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test("say_voice 纯标签输入：以 empty 拒收，不调 TTS、不入队、零落盘（拒绝纯标签空说话）", async () => {
  const { say, api, counters, outbox, prompts, mediaRoot } = setup();
  const emptyMsg = prompts.messages["empty"] ?? "empty";
  assert.notEqual(emptyMsg, "empty", "prompt/messages.md 必须有 empty 文案");
  for (const [i, text] of ["[giggles]", "[disappointed][happy]", "[sad]  [tired] ", "[Laughing]"].entries()) {
    await assert.rejects(
      () => say.execute({ text } as never, { ...api, conversationId: `conv-tag-only-${i}` } as never, ctx),
      (error: unknown) => error instanceof Error && error.message === emptyMsg,
      text,
    );
  }
  assert.equal(counters.synth, 0, "纯标签不调 TTS");
  assert.equal(outbox.length, 0, "什么都不入队");
  assert.equal(readdirSync(join(mediaRoot, "voice")).length, 0, "零落盘");
});

test("say_voice 带标签：TTS 拿原文、宿主出站摘要只记剥离后的纯台词", async () => {
  const { say, api, captured, outbox } = setup();
  const result = (await say.execute(
    { text: "[sighing]行吧，那就这样。[whispers]晚点再跟你说。" } as never,
    { ...api, conversationId: "conv-tag-pass" } as never,
    ctx,
  )) as { output: { text: string }[] };
  assert.match(result.output[0]?.text ?? "", /已发到群里/);
  assert.equal(captured.synthTexts.at(-1), "[sighing]行吧，那就这样。[whispers]晚点再跟你说。", "合成拿带标签的原文（由 tts.ts 按引擎归一化 / 剥离）");
  assert.equal(captured.summaries.at(-1), "行吧，那就这样。晚点再跟你说。", "出站摘要只记纯台词，标签不进上下文");
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0]?.items, []);
});

test("say_voice 长度闸：纯台词 ≤200 且原文 ≤260 放行；纯台词 >200 或原文 >260 拒收", async () => {
  const { say, api, captured, counters } = setup();
  const run = (conversationId: string, text: string) => say.execute({ text } as never, { ...api, conversationId } as never, ctx);

  // 纯台词恰好 200 字 + 2 个标签（原文 219）：放行，标签不占台词额度
  const full = `[giggles]${"啊".repeat(100)}[laughing]${"啊".repeat(100)}`;
  assert.equal(full.length, 219);
  await run("conv-len-ok", full);
  assert.equal(captured.synthTexts.at(-1), full);
  // 出站摘要 = 剥离标签后的纯台词，再经 say-shared 的 SAY_SUMMARY_MAX 截断（带标签原文的前 120 字会含 [laughing]）
  assert.equal(captured.summaries.at(-1), "啊".repeat(SAY_SUMMARY_MAX));

  // 纯台词 201 字：拒收，回执报纯台词长度
  await assert.rejects(
    () => run("conv-len-plain", "啊".repeat(201)),
    (error: unknown) => error instanceof Error && /201/.test(error.message) && /太长/.test(error.message),
  );
  // 纯台词 200 字但标签把原文顶到 263：拒收，回执报原文长度
  const bloated = `${"[giggles]".repeat(7)}${"啊".repeat(200)}`;
  assert.equal(bloated.length, 263);
  await assert.rejects(
    () => run("conv-len-raw", bloated),
    (error: unknown) => error instanceof Error && /263/.test(error.message) && /太长/.test(error.message),
  );
  assert.equal(counters.synth, 1, "超限的两次都没走到合成");
});

test("say_voice 模型可见文案：TOOL.md 只列官方 22 个精选标签，schema.json 仍只有 text / quote", () => {
  const toolMd = readFileSync(join(TOOL_ROOT, "say_voice/TOOL.md"), "utf8");
  const listed = new Set([...toolMd.matchAll(/`\[([a-z][a-z ]+)\]`/g)].map((match) => match[1]!));
  assert.deepEqual([...listed].sort(), [
    "giggles", "laughing", "sighing", "gasp", "snorts", "clears throat",
    "whispers", "excited", "mischievously", "empathetic", "curious", "amazed", "serious",
    "angry", "sad", "crying", "sarcastic", "scornful", "bored", "tired", "reluctantly", "panicked",
  ].sort());
  for (const tag of listed) assert.ok(QWEN_TTS_ALL_TAGS.has(tag), `TOOL.md 不得出现表外标签 [${tag}]`);
  assert.match(toolMd, /口语短句/);
  // 常驻「回应 [特别关注]/[主人] 优先语音」已删除，改由 voice_hints 按 voiceHintProbability 动态轻推
  assert.doesNotMatch(toolMd, /\[特别关注\]|\[主人\]|优先考虑语音/);
  assert.match(toolMd, /say_voice/);
  assert.doesNotMatch(toolMd, /支持语音|已配音色/);
  assert.doesNotMatch(toolMd, /开口额度|最多开口|3 次|留出额度/);
  const schema = JSON.parse(readFileSync(join(TOOL_ROOT, "say_voice/schema.json"), "utf8")) as {
    parameters: { properties: Record<string, { description?: string }>; required: string[] };
  };
  assert.deepEqual(Object.keys(schema.parameters.properties), ["text", "quote"], "不得新增参数");
  assert.deepEqual(schema.parameters.required, ["text"]);
  assert.match(schema.parameters.properties["text"]?.description ?? "", /口语/);
  assert.doesNotMatch(schema.parameters.properties["text"]?.description ?? "", /标签|200/, "拟声标签与 200 字规则只在 TOOL.md 写一次（去双写）");
});

test("fish.config voiceHotFix：合法加载 / {} 清空 / 只留非空子表；未知键·非对象·空值·非字符串·原型键·超 200 条硬拒；登记为 hot", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-voice-hotfix-"));
  const cfgPath = join(dir, "fish.config.json");
  const write = (voiceHotFix: unknown) => {
    writeFileSync(cfgPath, JSON.stringify({ voiceHotFix }));
    return loadFishConfig({ path: cfgPath });
  };

  // 缺省 = 空表
  rmSync(cfgPath, { force: true });
  assert.deepEqual(loadFishConfig({ path: cfgPath }).config.voiceHotFix, {});

  // 合法：中英混排（英文词 token 纠音不得被凭据规则误杀）、词条 trim、子表可只给其一
  const ok = write({ pronunciation: { " 露馅 ": "lou4 xian4", token: " tou1 ken3 " }, replace: { B站: "哔哩哔哩" } });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.config.voiceHotFix, {
    pronunciation: { 露馅: "lou4 xian4", token: "tou1 ken3" },
    replace: { B站: "哔哩哔哩" },
  });
  const emptySub = write({ replace: {} });
  assert.deepEqual(emptySub.problems, []);
  assert.deepEqual(emptySub.config.voiceHotFix, {}, "空子表不挂键");
  assert.deepEqual(write({ pronunciation: { 露馅: "lou4 xian4" } }).config.voiceHotFix, { pronunciation: { 露馅: "lou4 xian4" } });
  assert.deepEqual(write({}).config.voiceHotFix, {}, "{} = 清空全局表");

  // 非对象
  for (const bad of ["lou4 xian4", 42, [], null, true]) {
    assert.match(write(bad).problems.join(" "), /voiceHotFix 必须是对象/, JSON.stringify(bad));
  }
  // 顶层未知键（含凭据样键）：出现即硬拒，回默认不落盘
  for (const bad of [{ apiKey: "sk-x" }, { key: "k" }, { token: "t" }, { secret: "s" }, { dict: { a: "b" } }]) {
    const rejected = write(bad);
    assert.equal(rejected.problems.length, 1, JSON.stringify(bad));
    assert.match(rejected.problems[0]!, /voiceHotFix\.[A-Za-z_]+ 不是受控字段（仅支持 pronunciation \/ replace）/);
    assert.deepEqual(rejected.config.voiceHotFix, {});
  }
  // 子表非对象 / 空键 / 原型键 / 非字符串值 / 空白值：逐条带点路径硬拒
  assert.match(write({ pronunciation: "lou4 xian4" }).problems[0]!, /voiceHotFix\.pronunciation 必须是对象/);
  assert.match(write({ replace: ["B站"] }).problems[0]!, /voiceHotFix\.replace 必须是对象/);
  assert.match(write({ pronunciation: { "   ": "lou4 xian4" } }).problems[0]!, /voiceHotFix\.pronunciation/);
  assert.match(write({ pronunciation: { 露馅: 4 } }).problems[0]!, /voiceHotFix\.pronunciation\.露馅 的值必须是非空字符串/);
  assert.match(write({ pronunciation: { 露馅: "   " } }).problems[0]!, /voiceHotFix\.pronunciation\.露馅 的值必须是非空字符串/);
  for (const proto of ["__proto__", "prototype", "constructor"]) {
    const table = JSON.parse(`{"${proto}": "x"}`) as Record<string, string>;
    assert.match(write({ pronunciation: table }).problems[0]!, new RegExp(`voiceHotFix\\.pronunciation\\.${proto} `));
  }
  // 单表 200 条合法，201 条超限
  const build = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`词${i}`, "pin1"]));
  assert.deepEqual(write({ pronunciation: build(200) }).problems, []);
  assert.match(write({ pronunciation: build(201) }).problems[0]!, /voiceHotFix\.pronunciation.*200/);
  assert.match(write({ replace: build(201) }).problems[0]!, /voiceHotFix\.replace.*200/);

  // FISH_CONFIG_FIELDS：登记为 hot，check 与整块校验同源
  const spec = FISH_CONFIG_FIELDS.find((field) => field.name === "voiceHotFix");
  assert.ok(spec, "voiceHotFix 必须登记在 FISH_CONFIG_FIELDS");
  assert.equal(spec.effect, "hot", "voiceHotFix 必须热生效");
  assert.equal(spec.check({ pronunciation: { 露馅: "" } }).ok, false);
  assert.equal(spec.check("x").ok, false);
  const good = spec.check({ pronunciation: { 露馅: "lou4 xian4" } });
  assert.equal(good.ok, true);
  assert.deepEqual(good.ok && good.value, { pronunciation: { 露馅: "lou4 xian4" } });
  rmSync(dir, { recursive: true, force: true });
});

test("fish.config voices.<人格>.hotFix：qwen-tts 音色级热修正合法加载、{} 不挂空键、非法整块拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-voice-hotfix-persona-"));
  const cfgPath = join(dir, "fish.config.json");
  const qwen = {
    engine: "qwen-tts",
    url: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    model: "qwen-audio-3.0-tts-plus",
    voice: "demo",
  };
  const write = (voices: unknown) => {
    writeFileSync(cfgPath, JSON.stringify({ voices }));
    return loadFishConfig({ path: cfgPath });
  };

  const ok = write({
    爱莉希雅: { ...qwen, hotFix: { pronunciation: { 行吧: "xing2 ba5" }, replace: { B站: "哔哩哔哩" } } },
    凯尔希: { ...qwen, hotFix: {} },
  });
  assert.deepEqual(ok.problems, []);
  const elysia = ok.config.voices["爱莉希雅"];
  assert.ok(elysia?.engine === "qwen-tts");
  assert.deepEqual(elysia.hotFix, { pronunciation: { 行吧: "xing2 ba5" }, replace: { B站: "哔哩哔哩" } });
  assert.equal("hotFix" in ok.config.voices["凯尔希"]!, false, "{} 不挂空键");

  // 非法：回执带人格点路径，整块 voices fail closed
  for (const [bad, pattern] of [
    [{ apiKey: "sk-x" }, /voices\.爱莉希雅\.hotFix\.apiKey 不是受控字段/],
    [{ pronunciation: { 行吧: "" } }, /voices\.爱莉希雅\.hotFix\.pronunciation\.行吧 的值必须是非空字符串/],
    ["lou4", /voices\.爱莉希雅\.hotFix 必须是对象/],
  ] as const) {
    const rejected = write({ 爱莉希雅: { ...qwen, hotFix: bad } });
    assert.equal(Object.keys(rejected.config.voices).length, 0, JSON.stringify(bad));
    assert.match(rejected.problems.join(" "), pattern);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("mergeVoiceHotFix：音色表同词覆盖全局表、空词条过滤、两边皆空返回 undefined（英文词 token 纠音照常保留）", () => {
  const merged = mergeVoiceHotFix(
    { pronunciation: { 露馅: "lou4 xian4", token: "tou1 ken3", 空的: "   " }, replace: { B站: "哔哩哔哩", 哔哩: "" } },
    { pronunciation: { " 露馅 ": "lou4 xian4 ", 行吧: "xing2 ba5" }, replace: {} },
  );
  assert.deepEqual(merged, {
    pronunciation: { 露馅: "lou4 xian4", token: "tou1 ken3", 行吧: "xing2 ba5" },
    replace: { B站: "哔哩哔哩" },
  });
  assert.equal(mergeVoiceHotFix(undefined, undefined), undefined);
  assert.equal(mergeVoiceHotFix({}, {}), undefined);
  assert.equal(mergeVoiceHotFix({ pronunciation: {}, replace: {} }, { pronunciation: { " ": "x" } }), undefined);
  assert.deepEqual(mergeVoiceHotFix(undefined, { replace: { B站: "哔哩哔哩" } }), { replace: { B站: "哔哩哔哩" } });
  assert.deepEqual(mergeVoiceHotFix({ pronunciation: { token: "tou1 ken3" } }, undefined), { pronunciation: { token: "tou1 ken3" } });
  // 原型链名即使绕过配置校验混进来也不合并
  assert.equal(mergeVoiceHotFix(undefined, { pronunciation: JSON.parse('{"__proto__": "x"}') }), undefined);
});

test("voiceHotFix 四处同步：config TOOL.md / fish.config.example / config 工具对象字段白名单 / state.ts 合并链", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const toolMd = readFileSync(join(root, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.match(toolMd, /^\| voiceHotFix \| 对象 \| 热加载 \|/m, "TOOL.md 白名单表必须有 voiceHotFix 行且为热加载");
  const row = toolMd.split("\n").find((line) => line.startsWith("| voiceHotFix |")) ?? "";
  for (const must of ["pronunciation", "replace", "200", "hotFix"]) assert.ok(row.includes(must), `TOOL.md voiceHotFix 行必须说明 ${must}`);
  const voicesRow = toolMd.split("\n").find((line) => line.startsWith("| voices |")) ?? "";
  assert.match(voicesRow, /hotFix/, "voices 行须说明 qwen-tts 可选 hotFix");

  const example = JSON.parse(readFileSync(join(root, "fish.config.example"), "utf8")) as Record<string, unknown>;
  assert.ok("_voiceHotFix" in example, "fish.config.example 必须有 _voiceHotFix 注释");
  assert.deepEqual(example["voiceHotFix"], { pronunciation: { 露馅: "lou4 xian4" }, replace: { B站: "哔哩哔哩" } });

  const configToolSrc = readFileSync(join(root, "src", "tools", "config", "tool.ts"), "utf8");
  assert.match(configToolSrc, /OBJECT_CONFIG_FIELDS = new Set\(\[[\s\S]*?"voiceHotFix"[\s\S]*?\]\)/, "voiceHotFix 须支持点路径局部设置");

  const stateSrc = readFileSync(join(root, "src", "app", "state.ts"), "utf8");
  assert.match(stateSrc, /mergeVoiceHotFix\(\s*cfg\.voiceHotFix,\s*voice\.hotFix\s*\)/, "voiceConfigFor 必须把全局表与音色表合并后注入 TtsConfig");
});
