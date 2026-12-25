import { describe, expect, it } from "vitest";
import { HttpHotlistClient } from "../src/adapters/http_hotlist_client.ts";
import {
  HttpRemoteDrawClient,
  RemoteDrawHttpError,
} from "../src/adapters/http_remote_draw_client.ts";
import { HttpSandboxClient } from "../src/adapters/http_sandbox_client.ts";
import { HttpAsrClient, HttpTtsClient } from "../src/adapters/http_voice_client.ts";
import { classifyRemoteDrawFailure } from "../src/domain/draw_remote_policy.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0]);

function abortAwareFetch(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as typeof fetch;
}

describe("HttpHotlistClient", () => {
  it("规范化 dailyhot 与 sixty 响应并过滤非法 URL", async () => {
    const calls: { url: string; redirect?: RequestRedirect }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
      if (url.startsWith("http://dailyhot:6688/weibo")) {
        const data = [
          { title: "热搜1", desc: "摘要1", url: "https://ex.com/1", timestamp: 1700000000 },
          { title: "坏链接", url: "javascript:alert(1)" },
          { title: "热搜2", mobileUrl: "https://ex.com/2" },
          { title: "超限", url: "https://ex.com/3" },
        ];
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      const payload = { data: { link: "https://60s.ex/today", news: ["早报条目A"] } };
      return new Response(JSON.stringify(payload), { status: 200 });
    };

    const client = new HttpHotlistClient({ fetchImpl });
    const weibo = await client.fetchSource("weibo_hot", 2);
    expect(weibo).toHaveLength(2);
    expect(weibo[0]).toEqual({
      ref: "weibo_hot:1",
      source: "weibo_hot",
      title: "热搜1",
      summary: "摘要1",
      url: "https://ex.com/1",
      publishedAtMs: 1700000000000,
    });
    expect(weibo[1]?.url).toBe("https://ex.com/2");
    expect(calls[0]?.redirect).toBe("error");
    const sixty = await client.fetchSource("sixty_news", 5);
    expect(sixty).toEqual([
      {
        ref: "sixty_news:1",
        source: "sixty_news",
        title: "早报条目A",
        url: "https://60s.ex/today#item-1",
      },
    ]);
  });

  it("支持超时与未知热榜源报错", async () => {
    const client = new HttpHotlistClient({ timeoutMs: 20, fetchImpl: abortAwareFetch() });
    await expect(client.fetchSource("weibo_hot", 3)).rejects.toThrow(/超时/);
    await expect(client.fetchSource("nope", 3)).rejects.toThrow(/未知热榜源/);
  });
});

describe("HttpAsrClient & HttpTtsClient", () => {
  it("ASR multipart/json 模式与错误脱敏、超时", async () => {
    let seenJson = false;
    const asr = new HttpAsrClient({
      baseUrl: "https://asr.example",
      apiKey: "sk-secret12345678",
      fetchImpl: async (_url, init) => {
        expect(init?.redirect).toBe("error");
        expect(init?.body instanceof FormData).toBe(true);
        return new Response(JSON.stringify({ text: "  你好世界  " }), { status: 200 });
      },
    });
    expect(await asr.transcribe(WAV, "wav", { maxSeconds: 30, timeoutMs: 500 })).toBe("你好世界");
    const asrJson = new HttpAsrClient({
      baseUrl: "https://asr.example",
      mode: "json",
      fetchImpl: async (_url, init) => {
        seenJson = typeof init?.body === "string" && init.body.includes("audio_base64");
        return new Response("bad key sk-leak98765432 Bearer tok.abc.def", { status: 401 });
      },
    });
    await expect(
      asrJson.transcribe(MP3, "mp3", { maxSeconds: 30, timeoutMs: 500 }),
    ).rejects.toThrow(/\[REDACTED\]/);
    expect(seenJson).toBe(true);
    const slowAsr = new HttpAsrClient({
      baseUrl: "https://asr.example",
      fetchImpl: abortAwareFetch(),
    });
    await expect(slowAsr.transcribe(WAV, "wav", { maxSeconds: 10, timeoutMs: 20 })).rejects.toThrow(
      /超时/,
    );
  });

  it("TTS 魔数校验、体积上限与多引擎调用", async () => {
    const tts = new HttpTtsClient({
      gptSovitsUrl: "http://sovits:9880/tts",
      qwenTtsUrl: "http://qwen-tts:8000/tts",
      maxAudioBytes: 32,
      fetchImpl: async (url) =>
        new Response(String(url).includes("sovits") ? WAV : MP3, { status: 200 }),
    });
    expect((await tts.synthesize({ engine: "gpt-sovits", text: "测试", speed: 1.1 })).mime).toBe(
      "audio/wav",
    );
    expect((await tts.synthesize({ engine: "qwen-tts", text: "测试" })).mime).toBe("audio/mpeg");
    const badMagic = new HttpTtsClient({
      gptSovitsUrl: "http://sovits:9880/tts",
      fetchImpl: async () => new Response("<html>err</html>", { status: 200 }),
    });
    await expect(badMagic.synthesize({ engine: "gpt-sovits", text: "hi" })).rejects.toThrow(/魔数/);
    const tooLarge = new HttpTtsClient({
      qwenTtsUrl: "http://qwen-tts:8000/tts",
      fetchImpl: async () =>
        new Response(MP3, {
          status: 200,
          headers: { "content-length": String(26 * 1024 * 1024) },
        }),
    });
    await expect(tooLarge.synthesize({ engine: "qwen-tts", text: "hi" })).rejects.toThrow(/超限/);
  });
});

describe("HttpRemoteDrawClient", () => {
  const b64Png = Buffer.from(PNG).toString("base64");
  const providers = {
    gpt: { url: "https://draw.example/gpt", apiKey: "sk-gptsecret12345" },
    wan: { url: "https://draw.example/wan", apiKey: "sk-wansecret12345" },
    qwen: { url: "https://draw.example/qwen", apiKey: "sk-qwensecret12345" },
    gemini: { url: "https://draw.example/gemini", apiKey: "AIzaSecretKey123456" },
  };
  it("支持 gpt/wan/qwen/gemini 四通道并返回校验后的图像", async () => {
    const client = new HttpRemoteDrawClient({
      providers,
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe("error");
        const u = String(url);
        if (u.endsWith("/gpt")) {
          return new Response(JSON.stringify({ data: [{ b64_json: b64Png }] }), { status: 200 });
        }
        if (u.endsWith("/gemini")) {
          const body = { candidates: [{ content: { parts: [{ inlineData: { data: b64Png } }] } }] };
          return new Response(JSON.stringify(body), { status: 200 });
        }
        return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
      },
    });
    for (const provider of ["gpt", "wan", "qwen", "gemini"] as const) {
      const req = { provider, model: "m1", prompt: "cat", aspectRatio: "1:1" };
      const res = await client.generate(req);
      expect(res.mime).toBe("image/png");
      expect(res.imageBytes.byteLength).toBe(PNG.byteLength);
    }
  });

  it("区分 4xx(submitted:false) 与 5xx/超时(submitted:true) 并脱敏凭据", async () => {
    const client4xx = new HttpRemoteDrawClient({
      providers,
      fetchImpl: async () =>
        new Response("invalid sk-mysecret99999 Bearer secret.token", { status: 400 }),
    });
    const err4 = await client4xx
      .generate({ provider: "gpt", model: "m1", prompt: "cat" })
      .catch((e: unknown) => e);
    expect(err4).toBeInstanceOf(RemoteDrawHttpError);
    expect((err4 as RemoteDrawHttpError).submitted).toBe(false);
    expect((err4 as Error).message).not.toMatch(/sk-mysecret99999|secret\.token/);
    expect(classifyRemoteDrawFailure(err4).submitted).toBe(false);

    const client5xx = new HttpRemoteDrawClient({
      providers,
      fetchImpl: async () => new Response("server boom", { status: 502 }),
    });
    const err5 = await client5xx
      .generate({ provider: "wan", model: "m1", prompt: "dog" })
      .catch((e: unknown) => e);
    expect((err5 as RemoteDrawHttpError).submitted).toBe(true);

    const slow = new HttpRemoteDrawClient({
      providers,
      timeoutMs: 20,
      fetchImpl: abortAwareFetch(),
    });
    const errT = await slow
      .generate({ provider: "gemini", model: "m1", prompt: "sky" })
      .catch((e: unknown) => e);
    expect((errT as RemoteDrawHttpError).submitted).toBe(true);
    expect((errT as Error).message).toMatch(/超时/);
  });
});

describe("HttpSandboxClient", () => {
  it("执行 read/write/edit/grep/bash 并拦截越界与 meme-inbox", async () => {
    const client = new HttpSandboxClient({
      rootDir: "/sandbox",
      token: "tok-123",
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe("error");
        const u = String(url);
        if (u.endsWith("/exec/read")) return new Response(JSON.stringify({ content: "ok" }));
        if (u.endsWith("/exec/write")) return new Response(JSON.stringify({ ok: true }));
        if (u.endsWith("/exec/edit")) return new Response(JSON.stringify({ changed: true }));
        if (u.endsWith("/exec/grep")) return new Response(JSON.stringify({ matches: ["a.ts:1"] }));
        if (u.endsWith("/exec/bash")) {
          return new Response(JSON.stringify({ exitCode: 0, stdout: "hi\n", stderr: "" }));
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(await client.readFile("src/a.ts")).toBe("ok");
    await client.writeFile("src/a.ts", "new");
    expect(await client.editFile("src/a.ts", "a", "b")).toBe(true);
    expect(await client.grep("foo", "src")).toEqual(["a.ts:1"]);
    expect(await client.bash("echo hi", { timeoutMs: 1000 })).toEqual({
      exitCode: 0,
      stdout: "hi\n",
      stderr: "",
    });
    expect(() => client.resolveSafePath("../etc/passwd")).toThrow();
    expect(() => client.resolveSafePath("/etc/passwd")).toThrow();
    expect(() => client.resolveSafePath("assets/meme-inbox/1.png")).toThrow(/meme-inbox/);
    await expect(client.readFile("meme-inbox/secret.jpg")).rejects.toThrow(/meme-inbox/);

    const slow = new HttpSandboxClient({ timeoutMs: 20, fetchImpl: abortAwareFetch() });
    await expect(slow.bash("sleep 10")).rejects.toThrow(/超时/);
  });
});
