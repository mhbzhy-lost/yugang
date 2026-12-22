/**
 * 语音出口：say_voice 工具包。
 *
 * 用假合成桩跑完整路径（不联网、不碰真 TTS），覆盖：
 *  - 没配音色 → 拒绝
 *  - 正常：payload 带 voice、文本气泡为空、文件落盘
 *  - 长句 / 本轮已发过附件 → 拒绝
 *  - drain 把 voice 透传给 emit（漏字段 = 语音凭空消失）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { mkdtempSync } from "node:fs";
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
import { chargeSayRound, SAY_ROUND_LIMIT } from "../src/tools/say-shared.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { personaOf, pickVoice } from "../src/qq/voice-route.ts";
import { fixWavHeader, guardAudioDownloadUrl, synthesizeToMedia, type TtsConfig, type TtsDnsLookup } from "../src/tts.ts";
import { loadFishConfig } from "../src/fish-config.ts";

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
      },
      // 假合成：写一个真文件，返回相对引用
      ttsSynthesize: async (_config, text, root) => {
        counters.synth += 1;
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

  return { say, api, mediaRoot, outbox, prompts, counters };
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
