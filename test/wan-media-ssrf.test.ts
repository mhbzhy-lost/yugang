/**
 * wan-image / wan-video 上游下载 URL 的 SSRF 守卫（F-b1d78cdf364a）：上游响应里给的图片 / 视频 URL 一律当不可信——
 * 非 http(s)、带凭据、端口 0、内网服务名 / 私网 / 环回 / 链路本地字面量直接拒；与配置的 API baseUrl **同源** 的下载地址
 * 视为运营者已信任的上游放行，其余主机还要过 DNS 公网解析校验（可注入 lookup）；下载一律 redirect: "error"，3xx 拒收。
 * 全部零外网：fetch 与 DNS 均注入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateWanImage, type WanImageRequest } from "../src/media/wan-image.ts";
import { generateWanGif, type WanGifRequest } from "../src/media/wan-video.ts";

/** 1 KiB 出头的 PNG（过 wan_image_too_small 的 1024 字节门槛）。 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1024, 7)]);
const PUBLIC_IP = "93.184.216.34";
const API = "https://dashscope.example.test";
const GENERATION_PATH = "/api/v1/services/aigc/multimodal-generation/generation";

type Lookup = NonNullable<WanImageRequest["lookup"]>;
type Call = { url: string; init: RequestInit | undefined };

function lookupTo(address: string): Lookup {
  return async () => [{ address, family: address.includes(":") ? 6 : 4 }];
}
const PUBLIC = lookupTo(PUBLIC_IP);
const ENOTFOUND: Lookup = async () => {
  throw Object.assign(new Error("getaddrinfo ENOTFOUND cdn.example.test"), { code: "ENOTFOUND" });
};

/** 记录 DNS 查询主机的解析器包装。 */
function spying(lookup: Lookup): { lookup: Lookup; hosts: string[] } {
  const hosts: string[] = [];
  return { hosts, lookup: async (host, options) => { hosts.push(host); return lookup(host, options); } };
}

/** 假 fetch：生成接口回给定图片 URL；图片下载按 download 回应（缺省回 PNG）。记录每次调用。 */
function imageFetch(opts: { api: string; image: string; download?: (call: Call) => Response }): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call = { url, init };
    calls.push(call);
    if (url === `${opts.api}${GENERATION_PATH}`) {
      return new Response(
        JSON.stringify({ output: { choices: [{ message: { content: [{ image: opts.image }] } }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return opts.download ? opts.download(call) : new Response(new Uint8Array(PNG), { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

/** 假 fetch（视频）：提交回 task_id，轮询一回即 SUCCEEDED 并给 video_url；视频下载按 download 回应。 */
function videoFetch(opts: { api: string; video: string; download?: (call: Call) => Response }): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call = { url, init };
    calls.push(call);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") return json({ output: { task_id: "t-1" } });
    if (url === `${opts.api}/api/v1/tasks/t-1`) return json({ output: { task_status: "SUCCEEDED", video_url: opts.video } });
    return opts.download ? opts.download(call) : new Response("no", { status: 500 });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function tempRoot(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "yg-wan-ssrf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function expectRejected(run: () => Promise<unknown>, pattern: RegExp, label: string, stage?: string): Promise<void> {
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof Error, `${label}: 应抛 Error（实际 ${String(error)}）`);
    assert.match(error.message, pattern, `${label}: 错误码不符`);
    if (stage !== undefined) assert.equal((error as { stage?: string }).stage, stage, `${label}: 错误阶段`);
    return true;
  });
}

const BLOCKED = /wan_image_download_url_blocked/;

test("wan-image：上游返回私网 / 环回 / 链路本地 / 内网服务名 / 非 http(s) / 带凭据的图片 URL 一律拒下载（零下载请求、零落盘）", async (t) => {
  const mediaRoot = tempRoot(t);
  const blocked = [
    "http://127.0.0.1:8317/x.png",
    "http://10.0.0.5/x.png",
    "http://192.168.1.10:8317/v1/x.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/x.png",
    "http://cliproxyapi:8317/x.png",
    "http://sandbox/x.png",
    "http://host.docker.internal/x.png",
    "http://localhost/x.png",
    "ftp://cdn.example.test/x.png",
    "file:///etc/passwd",
    "https://user:pw@cdn.example.test/x.png",
    "http://cdn.example.test:0/x.png",
    "not a url",
  ];
  for (const image of blocked) {
    const fetch = imageFetch({ api: API, image });
    const dns = spying(PUBLIC);
    await expectRejected(
      () => generateWanImage({ apiKey: "k", baseUrl: API, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: dns.lookup }),
      BLOCKED,
      image,
      "download",
    );
    assert.equal(fetch.calls.length, 1, `${image}：只发生成请求，不得发下载请求`);
    assert.deepEqual(dns.hosts, [], `${image}：URL 层面被拒，不该查 DNS`);
  }
  assert.deepEqual(readdirSync(mediaRoot), []);
});

test("wan-image：非同源主机要过 DNS 公网解析校验——解析到私网 / 环回 / 映射地址 / 解析失败一律拒；公网放行、下载带 redirect: error 落盘", async (t) => {
  const mediaRoot = tempRoot(t);
  const image = "https://cdn.example.test/out.png";
  for (const lookup of [lookupTo("10.1.2.3"), lookupTo("127.0.0.1"), lookupTo("::ffff:10.0.0.1"), lookupTo("169.254.169.254"), lookupTo("fd00::1"), ENOTFOUND]) {
    const fetch = imageFetch({ api: API, image });
    const dns = spying(lookup);
    await expectRejected(
      () => generateWanImage({ apiKey: "k", baseUrl: API, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: dns.lookup }),
      BLOCKED,
      `lookup=${lookup === ENOTFOUND ? "ENOTFOUND" : "private"}`,
      "download",
    );
    assert.deepEqual(dns.hosts, ["cdn.example.test"], "每个下载主机查一次 DNS");
    assert.equal(fetch.calls.length, 1, "被拒的下载不发请求");
  }
  assert.deepEqual(readdirSync(mediaRoot), []);

  // 公网：放行；下载请求显式 redirect: "error"
  const fetch = imageFetch({ api: API, image });
  const dns = spying(PUBLIC);
  const files = await generateWanImage({
    apiKey: "k",
    baseUrl: API,
    model: "wan2.6-image",
    prompt: "猫",
    mediaRoot,
    fetchImpl: fetch.fetch,
    lookup: dns.lookup,
  });
  assert.equal(files.length, 1);
  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[1]!.url, image);
  assert.equal(fetch.calls[1]!.init?.redirect, "error", "下载必须禁跟随重定向");
  assert.deepEqual(readdirSync(join(mediaRoot, "gen")), files);
});

test("wan-image：上游 302 重定向一律拒收（redirect: error + 3xx 显式拒绝），不落到内网目标", async (t) => {
  const mediaRoot = tempRoot(t);
  const fetch = imageFetch({
    api: API,
    image: "https://cdn.example.test/out.png",
    download: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8317/x.png" } }),
  });
  await expectRejected(
    () => generateWanImage({ apiKey: "k", baseUrl: API, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: PUBLIC }),
    /wan_image_download_redirect/,
    "302",
    "download",
  );
  assert.equal(fetch.calls[1]!.init?.redirect, "error");
  assert.deepEqual(fetch.calls.map((c) => c.url), [`${API}${GENERATION_PATH}`, "https://cdn.example.test/out.png"], "不会再去请求 Location 指向的地址");
  assert.deepEqual(readdirSync(mediaRoot), []);
});

test("wan-image：与配置的 API baseUrl 同源的下载地址视为运营者已信任的上游（内网反代场景）放行", async (t) => {
  const mediaRoot = tempRoot(t);
  const api = "http://127.0.0.1:8317";
  const fetch = imageFetch({ api, image: `${api}/x.png` });
  const dns = spying(PUBLIC);
  const files = await generateWanImage({ apiKey: "k", baseUrl: `${api}/`, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: dns.lookup });
  assert.equal(files.length, 1);
  assert.deepEqual(dns.hosts, [], "同源不查 DNS");
  assert.deepEqual(fetch.calls.map((c) => c.url), [`${api}${GENERATION_PATH}`, `${api}/x.png`]);
  // 同源但 scheme 不同（http → https）不算同源
  const cross = imageFetch({ api, image: "https://127.0.0.1:8317/x.png" });
  await expectRejected(
    () => generateWanImage({ apiKey: "k", baseUrl: `${api}/`, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: cross.fetch, lookup: PUBLIC }),
    BLOCKED,
    "scheme 不同",
    "download",
  );
});

test("wan-image：gen 目录为软链时拒绝落盘且不写穿到外部目录", async (t) => {
  const base = tempRoot(t);
  const mediaRoot = join(base, "chat");
  const outside = join(base, "outside");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(mediaRoot, "gen"));
  const fetch = imageFetch({ api: API, image: "https://cdn.example.test/out.png" });
  await assert.rejects(
    () => generateWanImage({ apiKey: "k", baseUrl: API, model: "wan2.6-image", prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: PUBLIC }),
    /symlink|non-directory/i,
  );
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(existsSync(join(outside, "out.png")), false);
});

test("wan-video：上游 video_url 为私网 / 内网服务名 / DNS 解析到私网时拒下载；302 拒收；同源放行到传输层", async (t) => {
  const mediaRoot = tempRoot(t);

  /** 用假定时器推进 15s 轮询，直到视频下载请求发出或 promise 落定。 */
  const runUntilDownload = async (p: Promise<string>, fetch: { calls: Call[] }): Promise<void> => {
    for (let i = 0; i < 6 && !fetch.calls.some((c) => c.init?.method !== "POST" && !c.url.includes("/api/v1/")); i++) {
      t.mock.timers.tick(15_000);
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setImmediate(r));
  };

  const cases: Array<{ label: string; video: string; lookup: Lookup; pattern: RegExp }> = [
    { label: "环回", video: "http://127.0.0.1:8317/v.mp4", lookup: PUBLIC, pattern: /wan_gif_download_url_blocked/ },
    { label: "云元数据", video: "http://169.254.169.254/latest/meta-data/", lookup: PUBLIC, pattern: /wan_gif_download_url_blocked/ },
    { label: "内网服务名", video: "http://cliproxyapi:8317/v.mp4", lookup: PUBLIC, pattern: /wan_gif_download_url_blocked/ },
    { label: "DNS 解析到私网", video: "https://cdn.example.test/v.mp4", lookup: lookupTo("10.0.0.9"), pattern: /wan_gif_download_url_blocked/ },
    { label: "302", video: "https://cdn.example.test/v.mp4", lookup: PUBLIC, pattern: /wan_gif_download_redirect/ },
  ];
  for (const c of cases) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fetch = videoFetch({
      api: API,
      video: c.video,
      download: (call) => {
        assert.equal(call.init?.redirect, "error", `${c.label}: 下载必须禁跟随重定向`);
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8317/v.mp4" } });
      },
    });
    const request: WanGifRequest = { apiKey: "k", baseUrl: API, prompt: "猫", mediaRoot, fetchImpl: fetch.fetch, lookup: c.lookup };
    const p = generateWanGif(request);
    // 守卫可能在首个 await 之前就拒绝：先标记已处理，稍后再用 assert.rejects 核对错误码
    p.catch(() => {});
    await runUntilDownload(p, fetch);
    await expectRejected(() => p, c.pattern, `wan-video ${c.label}`);
    assert.ok(!fetch.calls.some((call) => call.url.includes("127.0.0.1")), `${c.label}: 不得向 Location / 私网目标发请求`);
    t.mock.timers.reset();
  }
  assert.deepEqual(readdirSync(mediaRoot), []);

  // 同源（运营者把 API 反代到内网）：守卫放行，请求真正到达传输层（这里回 500 以终止，不跑 ffmpeg）
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const api = "http://127.0.0.1:8317";
  const ok = videoFetch({ api, video: `${api}/v.mp4`, download: () => new Response("nope", { status: 500 }) });
  const p = generateWanGif({ apiKey: "k", baseUrl: api, prompt: "猫", mediaRoot, fetchImpl: ok.fetch, lookup: PUBLIC });
  p.catch(() => {});
  await runUntilDownload(p, ok);
  await expectRejected(() => p, /wan_gif_download_500/, "同源放行");
  assert.ok(ok.calls.some((call) => call.url === `${api}/v.mp4`), "同源下载请求已发出");
  t.mock.timers.reset();
});
