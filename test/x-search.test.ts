/**
 * x_search —— X / Twitter 融合版检索（Gemini Google Search + Syndication 时间线 + FxTwitter 详情）。
 *
 * 全部注入 mock fetch / mock 文件，不发真实外网请求、不需要真实 key：
 *  - resolveXSearchProxy：X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 容器/宿主默认，非法值跳过；
 *  - parseXStatusUrl / parseXLink / normalizeXAuthor / buildXSearchQuery：主机白名单、路径形态、规范化与拒绝边界；
 *  - fetchFxTweet：字段清洗（正文无内嵌 URL、媒体只报数量）、业务码/HTTP/非 JSON 错误分类、取消；
 *  - fetchSyndicationTimeline：__NEXT_DATA__ 解析、字段清洗、错误分类、强制代理不直连；
 *  - resolveGeminiSearchConfig：优先 cliproxyapi-gemini、回退 google-generative-ai、缺 key / 坏文件返回 undefined；
 *  - geminiGoogleSearch：请求体含 google_search、summary 剥除 URL、grounding-api-redirect 经代理 manual 解真实 URL、statusRefs 提取；
 *  - createXSearchTool：直拉、author 时间线（无词 / 过滤 / 无命中降级）、关键词搜索（富化 / 摘要降级 / 缺配置）、
 *    每轮 3 次原子占位、缺轮标识 fail closed、参数校验、未注入 proxyFetch 时强制代理。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { SearchResponseError } from "../src/external/deepseek-search.ts";
import {
  FX_RESPONSE_MAX_BYTES,
  SYNDICATION_RESPONSE_MAX_BYTES,
  XSearchResponseError,
  buildXSearchQuery,
  extractNextDataJson,
  fetchFxTweet,
  fetchSyndicationTimeline,
  geminiGoogleSearch,
  normalizeXAuthor,
  normalizeXSearchQuery,
  parseSyndicationTimeline,
  parseXLink,
  parseXStatusUrl,
  resolveGeminiSearchConfig,
  resolveXSearchProxy,
  utc8DateTimeOf,
  type GeminiSearchConfig,
} from "../src/external/x-search.ts";
import {
  X_SEARCH_MAX_PER_ROUND,
  createXSearchTool,
  filterTimelineByQuery,
  renderGeminiFallback,
  renderXCandidate,
} from "../src/tools/x_search/tool.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { extractLinks } from "../src/egress/seen-links.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));

const prompts = loadPrompts(PROMPTS);
const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);

/** 固定时钟：UTC 2026-11-24T19:00Z = UTC+8 2026-11-25 03:00（跨日用例）。 */
const NOW = Date.parse("2026-11-25T03:00:00+08:00");

const GEMINI: GeminiSearchConfig = { baseUrl: "http://cliproxyapi:8317/v1beta", apiKey: "test-key", model: "gemini-3-flash" };

function makeDeps(over: Partial<ToolPackageDeps> = {}): ToolPackageDeps {
  return { prompts, now: () => NOW, geminiSearch: GEMINI, ...over } as ToolPackageDeps;
}

/** 假 api：LiveDoc 返回指定轮 inputs。 */
function makeApi(conversationId: string, inputs: unknown[] = [1]) {
  const api = {
    conversationId,
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? (inputs.length === 0 ? {} : { run: { inputs } }) : undefined),
    commit: async () => undefined,
  };
  return api as never;
}

const FX_BODY = {
  code: 200,
  message: "OK",
  tweet: {
    id: "1700000000000000001",
    url: "https://x.com/elonmusk/status/1700000000000000001?s=20",
    created_at: "Wed Oct 10 20:19:24 +0000 2018",
    created_timestamp: 1539205164,
    text: "看这个 https://t.co/abc123 很有意思 www.example.com/x 还有 \u200B零宽",
    author: { name: "Elon Musk", screen_name: "elonmusk", url: "https://x.com/elonmusk" },
    likes: 12345,
    retweets: 678,
    replies: 9,
    views: 1000000,
    media: { all: [], photos: [{ url: "https://pbs.twimg.com/media/a.jpg" }, { url: "https://pbs.twimg.com/media/b.jpg" }], videos: [] },
    quote: {
      id: "1700000000000000002",
      text: "被引用的推文 https://t.co/zzz",
      author: { name: "Someone", screen_name: "someone" },
    },
  },
};

/** Syndication __NEXT_DATA__ 两块：一条文本推、一条带图推、一条转推（无 tweet）。 */
const SYND_ENTRIES = [
  { content: { tweet: { id_str: "1800000000000000002", full_text: "第二条 GPT-5 发布了 https://t.co/x 看这个", created_at: "Fri Jun 21 10:00:00 +0000 2024", user: { name: "OpenAI", screen_name: "OpenAI" }, favorite_count: 50, retweet_count: 3, reply_count: 0, extended_entities: { media: [{ type: "photo", media_url_https: "https://pbs.twimg.com/a.jpg" }, { type: "photo" }, { type: "video" }] } } } },
  { content: { tweet: { id_str: "1800000000000000001", text: "第一条 纯文字 hello World", created_at: "Thu Jun 20 10:00:00 +0000 2024", user: { name: "OpenAI", screen_name: "OpenAI" }, favorite_count: 10, retweet_count: -1, reply_count: 1.5 } } },
  { content: { tweet: { id_str: "bad-id", text: "坏数据" } } },
  { content: { tweet: { id_str: "1800000000000000001", text: "重复" } } },
  { content: { other: 1 } },
];
const SYND_HTML = `<!DOCTYPE html><html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { timeline: { entries: SYND_ENTRIES } } } })}</script></head><body></body></html>`;

function geminiBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    candidates: [{
      content: { parts: [{ text: "OpenAI 发布了 GPT-5 https://x.com/OpenAI/status/1800000000000000002\n详见 vertexaisearch.cloud.google.com/grounding-api-redirect/xxx 与 www.fake.example/garbage" }], role: "model" },
      groundingMetadata: {
        groundingChunks: [
          { web: { title: "OpenAI on X", uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/QYHaiX9cTjCZbA" } },
          { web: { title: "OpenAI 官网", uri: "https://openai.com/index/gpt-5/" } },
          { web: { title: "javascript 坏链接", uri: "javascript:alert(1)" } },
        ],
      },
    }],
    ...over,
  });
}

type MockResponse = Response | Error | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>);

/** 记录调用的 mock fetch；responses 逐次弹出，耗尽后重复最后一个。 */
function mockFetch(responses: MockResponse[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  let index = 0;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const resp = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    if (resp instanceof Error) throw resp;
    if (typeof resp === "function") return resp(input, init);
    return resp instanceof Response ? resp.clone() : resp;
  }) as typeof fetch;
  return { fn, calls };
}

/** 按目标主机分发的 mock fetch：fxtwitter / syndication / cliproxyapi / grounding-redirect。 */
function routeFetch(routes: { fx?: MockResponse; syndication?: MockResponse; gemini?: MockResponse; redirect?: MockResponse }) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const resp = url.includes("fxtwitter") ? routes.fx : url.includes("syndication.twitter.com") ? routes.syndication : url.includes("grounding-api-redirect") ? routes.redirect : routes.gemini;
    if (resp === undefined) throw new Error(`unexpected fetch ${url}`);
    if (resp instanceof Error) throw resp;
    if (typeof resp === "function") return resp(input, init);
    return resp instanceof Response ? resp.clone() : resp;
  }) as typeof fetch;
  return { fn, calls };
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const html = (value: string, status = 200): Response => new Response(value, { status, headers: { "content-type": "text/html" } });

function makeTool(deps: ToolPackageDeps, routes: Parameters<typeof routeFetch>[0], proxyUrl = "http://127.0.0.1:7897") {
  const fetchMock = routeFetch(routes);
  const tool = createXSearchTool(manifests.get("x_search")!, deps, {
    proxyFetch: fetchMock.fn,
    proxyUrl,
    now: () => NOW,
  });
  return { tool, calls: fetchMock.calls };
}

function searchedSources(text: string): string[] {
  return text.split("\n").filter((line) => /^   https?:\/\//.test(line)).map((line) => line.trim());
}

function textOf(result: { output: { type: string; text?: string }[] }): string {
  return result.output.map((block) => block.text ?? "").join("\n");
}

// =====================================================================================
// 代理地址解析
// =====================================================================================

test("resolveXSearchProxy：X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认，非法值逐层跳过", () => {
  assert.equal(resolveXSearchProxy({}), "http://127.0.0.1:7897");
  assert.equal(resolveXSearchProxy({ YUGANG_CONTAINER: "1" }), "http://host.docker.internal:7897");
  assert.equal(resolveXSearchProxy({ YUGANG_CONTAINER: "0" }), "http://127.0.0.1:7897");
  assert.equal(resolveXSearchProxy({ X_SEARCH_PROXY: "http://a:1", HTTPS_PROXY: "http://b:2", https_proxy: "http://c:3" }), "http://a:1");
  assert.equal(resolveXSearchProxy({ HTTPS_PROXY: "http://b:2", https_proxy: "http://c:3" }), "http://b:2");
  assert.equal(resolveXSearchProxy({ https_proxy: "http://c:3" }), "http://c:3");
  assert.equal(resolveXSearchProxy({ X_SEARCH_PROXY: "socks5://127.0.0.1:1080", HTTPS_PROXY: "http://b:2" }), "http://b:2");
  assert.equal(resolveXSearchProxy({ X_SEARCH_PROXY: "   ", HTTPS_PROXY: "not a url", YUGANG_CONTAINER: "1" }), "http://host.docker.internal:7897");
  assert.equal(resolveXSearchProxy({ X_SEARCH_PROXY: "  http://a:1  " }), "http://a:1");
});

// =====================================================================================
// URL / 作者 / 查询词
// =====================================================================================

test("parseXStatusUrl：主机白名单、三种路径形态、http→https 规范化、非推文链接拒绝", () => {
  const ref = parseXStatusUrl("http://twitter.com/elonmusk/status/1700000000000000001?s=20#t");
  assert.deepEqual(ref, { handle: "elonmusk", tweetId: "1700000000000000001", canonicalUrl: "https://x.com/elonmusk/status/1700000000000000001" });
  assert.equal(parseXStatusUrl("https://www.x.com/Rao_Weilong/status/123456/")?.canonicalUrl, "https://x.com/Rao_Weilong/status/123456");
  assert.equal(parseXStatusUrl("https://mobile.x.com/i/web/status/987654321")?.handle, "i");
  assert.equal(parseXStatusUrl("https://x.com/i/web/status/987654321")?.canonicalUrl, "https://x.com/i/status/987654321");
  assert.equal(parseXStatusUrl("https://twitter.com/i/status/42")?.canonicalUrl, "https://x.com/i/status/42");
  assert.equal(parseXStatusUrl("https://t.co/abc"), undefined);
  assert.equal(parseXStatusUrl("https://x.com.evil.com/a/status/1"), undefined);
  assert.equal(parseXStatusUrl("https://x.com/elonmusk"), undefined);
  assert.equal(parseXStatusUrl("https://x.com/elonmusk/status/abc"), undefined);
  assert.equal(parseXStatusUrl("https://x.com/this_handle_is_way_too_long_for_x/status/1"), undefined);
  assert.equal(parseXStatusUrl("https://x.com/elonmusk/status/1/retweets"), undefined);
  assert.equal(parseXStatusUrl("javascript:alert(1)"), undefined);
  assert.equal(parseXStatusUrl("看这条推文 https://x.com/a/status/1"), undefined);
});

test("parseXLink：任何合法 x.com / twitter.com 链接规范化为 https", () => {
  assert.equal(parseXLink("http://twitter.com/elonmusk#x"), "https://twitter.com/elonmusk");
  assert.equal(parseXLink("https://x.com/search?q=a"), "https://x.com/search?q=a");
  assert.equal(parseXLink("https://zhihu.com/x"), undefined);
});

test("normalizeXAuthor / normalizeXSearchQuery / buildXSearchQuery / utc8DateTimeOf", () => {
  assert.equal(normalizeXAuthor(" @elon_musk "), "elon_musk");
  assert.equal(normalizeXAuthor("elonmusk"), "elonmusk");
  assert.equal(normalizeXAuthor("@this_is_way_too_long_handle"), undefined);
  assert.equal(normalizeXAuthor("有中文"), undefined);
  assert.equal(normalizeXAuthor(""), undefined);
  assert.equal(normalizeXSearchQuery("site:x.com -site:twitter.com after:2020-01-01崩坏3 爱莉希雅 before:2026-01-01"), "崩坏3 爱莉希雅");
  assert.equal(buildXSearchQuery("崩坏3 爱莉希雅", undefined, 30, NOW), "site:x.com 崩坏3 爱莉希雅 after:2026-10-26");
  assert.equal(buildXSearchQuery("崩坏3", "elonmusk", 0, NOW), "site:x.com/elonmusk/status 崩坏3");
  assert.equal(utc8DateTimeOf(Date.parse("2024-06-21T10:00:00Z")), "2024-06-21 18:00");
});

// =====================================================================================
// fetchFxTweet
// =====================================================================================

test("fetchFxTweet：字段清洗（正文/引用无内嵌 URL、媒体只报数量、UTC+8 时间）、请求头与端点", async () => {
  const fetchMock = mockFetch([json(FX_BODY)]);
  const detail = await fetchFxTweet({ handle: "elonmusk", tweetId: "1700000000000000001", fetch: fetchMock.fn, proxyUrl: "http://127.0.0.1:7897" });
  assert.equal(detail.tweetId, "1700000000000000001");
  assert.equal(detail.authorName, "Elon Musk");
  assert.equal(detail.authorHandle, "elonmusk");
  assert.equal(detail.canonicalUrl, "https://x.com/elonmusk/status/1700000000000000001");
  assert.equal(detail.text, "看这个 很有意思 还有 零宽");
  assert.equal(detail.createdAt, "2018-10-11 04:59");
  assert.deepEqual([detail.likes, detail.retweets, detail.replies, detail.views], [12345, 678, 9, 1000000]);
  assert.equal(detail.mediaSummary, "2 张图");
  assert.deepEqual(detail.quote, { authorHandle: "someone", text: "被引用的推文" });
  assert.equal(fetchMock.calls[0]!.url, "https://api.fxtwitter.com/elonmusk/status/1700000000000000001");
  const headers = new Headers(fetchMock.calls[0]!.init?.headers);
  assert.equal(headers.get("accept"), "application/json");
  assert.ok(headers.get("user-agent"));
  assert.equal(FX_RESPONSE_MAX_BYTES, 512 * 1024);
});

test("fetchFxTweet：缺字段兜底、非法互动数丢弃、作者 handle 回退入参、媒体形态", async () => {
  const fetchMock = mockFetch([
    json({
      tweet: {
        text: "纯文字",
        created_at: "不是日期",
        likes: -1,
        retweets: 1.5,
        views: "1000",
        author: { name: "Bad", screen_name: "非法 handle!" },
        media: { videos: [{}], animated_gif: [{}] },
        quote: { text: "只有引用正文" },
      },
    }),
  ]);
  const detail = await fetchFxTweet({ handle: "fallback", tweetId: "7", fetch: fetchMock.fn });
  assert.equal(detail.tweetId, "7");
  assert.equal(detail.authorHandle, "fallback");
  assert.equal(detail.authorName, "Bad");
  assert.equal(detail.createdAt, "不是日期");
  assert.equal(detail.likes, undefined);
  assert.equal(detail.retweets, undefined);
  assert.equal(detail.views, undefined);
  assert.equal(detail.mediaSummary, "视频/GIF");
  assert.deepEqual(detail.quote, { authorHandle: "unknown", text: "只有引用正文" });
  assert.equal(detail.canonicalUrl, "https://x.com/fallback/status/7");
});

test("fetchFxTweet：HTTP 非 2xx / 业务码非 200 / 非 JSON / 缺 tweet 是 XSearchResponseError；取消原样上抛；非法代理不直连", async () => {
  const base = { handle: "a", tweetId: "1", proxyUrl: "http://127.0.0.1:7897" };
  await assert.rejects(
    fetchFxTweet({ ...base, fetch: mockFetch([new Response("nope", { status: 404 })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && /HTTP 404/.test(error.message),
  );
  await assert.rejects(
    fetchFxTweet({ ...base, fetch: mockFetch([json({ code: 401, message: "Tweet is private" })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && error.message === "Tweet is private",
  );
  await assert.rejects(
    fetchFxTweet({ ...base, fetch: mockFetch([new Response("<html>", { status: 200 })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && /JSON/.test(error.message),
  );
  await assert.rejects(
    fetchFxTweet({ ...base, fetch: mockFetch([json({ code: 200 })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError,
  );
  assert.ok(new XSearchResponseError("x") instanceof SearchResponseError, "响应错误沿用 SearchResponseError 家族，调用方统一翻译");

  const network = new Error("ECONNREFUSED");
  await assert.rejects(fetchFxTweet({ ...base, fetch: mockFetch([network]).fn }), (error: unknown) => error === network);

  const ctrl = new AbortController();
  const reason = new Error("主人叫停");
  const hang = (async (_input: unknown, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
  }) as unknown as typeof fetch;
  setTimeout(() => ctrl.abort(reason), 5);
  await assert.rejects(fetchFxTweet({ ...base, fetch: hang, signal: ctrl.signal }), (error: unknown) => error === reason);
  const notCalled = mockFetch([json(FX_BODY)]);
  await assert.rejects(fetchFxTweet({ ...base, fetch: notCalled.fn, signal: ctrl.signal }), (error: unknown) => error === reason);
  assert.equal(notCalled.calls.length, 0);

  // 未注入 fetch + 非法代理：直接抛，不回落裸 fetch
  await assert.rejects(fetchFxTweet({ handle: "a", tweetId: "1", proxyUrl: "socks5://127.0.0.1:7897" }), /代理地址不合法/);
});

// =====================================================================================
// fetchSyndicationTimeline
// =====================================================================================

test("extractNextDataJson / parseSyndicationTimeline：只取 __NEXT_DATA__，坏条目跳过、按 tweetId 去重、字段清洗", () => {
  assert.equal(extractNextDataJson(SYND_HTML), JSON.stringify({ props: { pageProps: { timeline: { entries: SYND_ENTRIES } } } }));
  assert.equal(extractNextDataJson("<html><script>var a=1</script></html>"), undefined);
  assert.equal(extractNextDataJson('<script id="__NEXT_DATA__" type="application/json">{}'), undefined, "没有闭合 script 不认");
  assert.throws(() => parseSyndicationTimeline("not json", "OpenAI", 5), XSearchResponseError);
  assert.throws(() => parseSyndicationTimeline(JSON.stringify({ props: { pageProps: {} } }), "OpenAI", 5), XSearchResponseError);

  const list = parseSyndicationTimeline(extractNextDataJson(SYND_HTML)!, "OpenAI", 20);
  assert.deepEqual(list.map((d) => d.tweetId), ["1800000000000000002", "1800000000000000001"]);
  const [second, first] = list;
  assert.equal(second!.text, "第二条 GPT-5 发布了 看这个");
  assert.equal(second!.createdAt, "2024-06-21 18:00");
  assert.equal(second!.canonicalUrl, "https://x.com/OpenAI/status/1800000000000000002");
  assert.deepEqual([second!.likes, second!.retweets, second!.replies], [50, 3, 0]);
  assert.equal(second!.mediaSummary, "2 张图/视频");
  assert.equal(first!.mediaSummary, undefined);
  assert.deepEqual([first!.likes, first!.retweets, first!.replies], [10, undefined, undefined]);
  assert.deepEqual(parseSyndicationTimeline(extractNextDataJson(SYND_HTML)!, "OpenAI", 1).map((d) => d.tweetId), ["1800000000000000002"]);
});

test("fetchSyndicationTimeline：端点与请求头、字段清洗、缺 __NEXT_DATA__ / 非 2xx 是 XSearchResponseError、强制代理不直连", async () => {
  const fetchMock = mockFetch([html(SYND_HTML)]);
  const list = await fetchSyndicationTimeline({ handle: "OpenAI", limit: 1, fetch: fetchMock.fn, proxyUrl: "http://127.0.0.1:7897" });
  assert.equal(list.length, 1);
  assert.equal(fetchMock.calls[0]!.url, "https://syndication.twitter.com/srv/timeline-profile/screen-name/OpenAI");
  assert.ok(new Headers(fetchMock.calls[0]!.init?.headers).get("user-agent"));
  assert.equal(SYNDICATION_RESPONSE_MAX_BYTES, 2 * 1024 * 1024);

  await assert.rejects(
    fetchSyndicationTimeline({ handle: "a", fetch: mockFetch([html("<html></html>")]).fn }),
    (error: unknown) => error instanceof XSearchResponseError,
  );
  await assert.rejects(
    fetchSyndicationTimeline({ handle: "a", fetch: mockFetch([html("gone", 404)]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && /HTTP 404/.test(error.message),
  );
  const network = new Error("ECONNRESET");
  await assert.rejects(fetchSyndicationTimeline({ handle: "a", fetch: mockFetch([network]).fn }), (error: unknown) => error === network);
  await assert.rejects(fetchSyndicationTimeline({ handle: "a", proxyUrl: "nope" }), /代理地址不合法/);
});

// =====================================================================================
// resolveGeminiSearchConfig
// =====================================================================================

test("resolveGeminiSearchConfig：优先 cliproxyapi-gemini、回退首个 google-generative-ai、模型优先级、缺 key / 坏文件返回 undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-gemini-"));
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  const write = (models: unknown, auth: unknown): void => {
    writeFileSync(modelsPath, typeof models === "string" ? models : JSON.stringify(models));
    writeFileSync(authPath, typeof auth === "string" ? auth : JSON.stringify(auth));
  };
  const provider = (id: string, models: string[], extra: Record<string, unknown> = {}) => ({ api: "google-generative-ai", baseUrl: "http://x:1/v1beta/", models: models.map((m) => ({ id: m })), ...extra });

  write(
    { providers: { other: provider("other", ["gemini-2.5-pro"]), "cliproxyapi-gemini": { ...provider("cliproxyapi-gem", ["gemini-2.5-pro", "gemini-3-flash", "gemini-2.5-flash"]), proxy: "http://p:1" } } },
    { other: { key: "k-other" }, "cliproxyapi-gemini": { apiKey: " k-gemini " } },
  );
  assert.deepEqual(resolveGeminiSearchConfig(modelsPath, authPath), { baseUrl: "http://x:1/v1beta/", apiKey: "k-gemini", model: "gemini-3-flash", proxy: "http://p:1" });

  // 回退：无 cliproxyapi-gemini，取首个 google-generative-ai 且有 key 的；flash 优先于首个
  write({ providers: { nokey: provider("nokey", ["gemini-9"]), other: provider("other", ["gemini-2.5-pro", "gemini-2.5-flash"]), openai: { api: "openai-completions", baseUrl: "http://o", models: [{ id: "gemini" }] } } }, { nokey: { key: "" }, other: { key: "k" } });
  assert.deepEqual(resolveGeminiSearchConfig(modelsPath, authPath), { baseUrl: "http://x:1/v1beta/", apiKey: "k", model: "gemini-2.5-flash" });

  write({ providers: { other: provider("other", ["gemini-2.5-pro"]) } }, { other: { key: "k" } });
  assert.equal(resolveGeminiSearchConfig(modelsPath, authPath)?.model, "gemini-2.5-pro");

  // 缺 key / 坏 JSON / 缺文件 / 非法 proxy 忽略
  write({ providers: { other: provider("other", ["gemini-2.5-flash"]) } }, { other: { key: "" } });
  assert.equal(resolveGeminiSearchConfig(modelsPath, authPath), undefined);
  write("{ not json", { other: { key: "k" } });
  assert.equal(resolveGeminiSearchConfig(modelsPath, authPath), undefined);
  assert.equal(resolveGeminiSearchConfig(join(dir, "missing.json"), authPath), undefined);
  assert.equal(resolveGeminiSearchConfig(modelsPath, join(dir, "missing.json")), undefined);
  write({ providers: { other: provider("other", [], { proxy: "socks5://x" }) } }, { other: { key: "k" } });
  assert.equal(resolveGeminiSearchConfig(modelsPath, authPath), undefined);
});

// =====================================================================================
// geminiGoogleSearch
// =====================================================================================

test("geminiGoogleSearch：请求体含 google_search、summary 剥除 URL、redirect 经代理 manual 解真实 URL、statusRefs 提取", async () => {
  const fetchMock = mockFetch([json(JSON.parse(geminiBody()))]);
  const redirectMock = mockFetch([new Response(null, { status: 302, headers: { location: "https://x.com/OpenAI/status/1800000000000000002?s=20" } })]);
  const result = await geminiGoogleSearch({
    config: GEMINI,
    query: "GPT-5",
    days: 7,
    now: () => NOW,
    fetch: fetchMock.fn,
    redirectFetch: redirectMock.fn,
    proxyUrl: "http://127.0.0.1:7897",
  });
  const call = fetchMock.calls[0]!;
  assert.equal(call.url, "http://cliproxyapi:8317/v1beta/models/gemini-3-flash:generateContent");
  const headers = new Headers(call.init?.headers);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("x-goog-api-key"), "test-key");
  assert.equal(headers.get("authorization"), null);
  const body = JSON.parse(String(call.init?.body)) as { tools: unknown[]; contents: { parts: { text: string }[] }[] };
  assert.deepEqual(body.tools, [{ google_search: {} }]);
  assert.match(body.contents[0]!.parts[0]!.text, /GPT-5/);
  assert.match(body.contents[0]!.parts[0]!.text, /2026-11-18/);

  assert.equal(result.summary, "OpenAI 发布了 GPT-5 详见 与", "正文里的任何 URL（含裸域名）都剥掉");
  assert.doesNotMatch(result.summary, /https?:\/\/|x\.com|google\.com|fake\.example|grounding/);
  assert.deepEqual(result.sources, [
    { title: "OpenAI on X", url: "https://x.com/OpenAI/status/1800000000000000002" },
    { title: "OpenAI 官网", url: "https://openai.com/index/gpt-5/" },
  ]);
  assert.deepEqual(result.statusRefs.map((r) => r.canonicalUrl), ["https://x.com/OpenAI/status/1800000000000000002"]);
  // 解跳转：GET + redirect manual，经 7897（测试注入 redirectFetch），不带 apiKey
  const redirectCall = redirectMock.calls[0]!;
  assert.match(redirectCall.url, /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//);
  assert.equal(redirectCall.init?.method, "GET");
  assert.equal(redirectCall.init?.redirect, "manual");
  assert.equal(new Headers(redirectCall.init?.headers).get("x-goog-api-key"), null);
});

test("geminiGoogleSearch：解不开跳转就丢弃（不暴露 grounding 原始链接、不回退直连）；缺 candidates / 非 JSON 是响应错误", async () => {
  const hanging = new Response(null, { status: 302, headers: { location: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/again" } });
  const bad = mockFetch([
    new Response(null, { status: 302 }),
    new Error("redirect timed out"),
    hanging,
    new Response(null, { status: 200 }),
  ]);
  const result = await geminiGoogleSearch({
    config: GEMINI,
    query: "q",
    fetch: mockFetch([json(JSON.parse(geminiBody()))]).fn,
    redirectFetch: bad.fn,
  });
  assert.deepEqual(result.sources, [{ title: "OpenAI 官网", url: "https://openai.com/index/gpt-5/" }]);
  assert.deepEqual(result.statusRefs, []);

  const base = { config: GEMINI, query: "q", redirectFetch: mockFetch([]).fn };
  await assert.rejects(
    geminiGoogleSearch({ ...base, fetch: mockFetch([json({ candidates: [] })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError,
  );
  await assert.rejects(
    geminiGoogleSearch({ ...base, fetch: mockFetch([new Response("<html>", { status: 503 })]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && /HTTP 503/.test(error.message),
  );
  await assert.rejects(
    geminiGoogleSearch({ ...base, fetch: mockFetch([new Response("x")]).fn }),
    (error: unknown) => error instanceof XSearchResponseError && /JSON/.test(error.message),
  );
  const network = new Error("ECONNREFUSED");
  await assert.rejects(geminiGoogleSearch({ ...base, fetch: mockFetch([network]).fn }), (error: unknown) => error === network);
  // 外部 https 端点 + 非法 proxy：不直连直接抛
  await assert.rejects(
    geminiGoogleSearch({ config: { ...GEMINI, baseUrl: "https://gemini.example/v1beta", proxy: "bad" }, query: "q" }),
    /代理地址不合法/,
  );
});

// =====================================================================================
// createXSearchTool
// =====================================================================================

test("createXSearchTool：query 是推文链接时直拉详情，不调 Gemini / 时间线、不需要 geminiSearch", async () => {
  const { tool, calls } = makeTool(makeDeps({ geminiSearch: undefined }), { fx: json(FX_BODY) });
  const result = await tool.execute({ query: "https://twitter.com/elonmusk/status/1700000000000000001?s=20" } as never, makeApi("c1"), ctx) as never;
  const text = textOf(result);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /^https:\/\/api\.fxtwitter\.com\//);
  assert.match(text, /^1\. @elonmusk Elon Musk · 2018-10-11 04:59/);
  assert.match(text, /看这个 很有意思 还有 零宽/);
  assert.match(text, /引用 @someone：被引用的推文/);
  assert.match(text, /赞 12345 · 转 678 · 评 9 · 看 1000000 · 2 张图/);
  assert.deepEqual(extractLinks(text), ["https://x.com/elonmusk/status/1700000000000000001"]);
  assert.doesNotMatch(text, /t\.co|pbs\.twimg/);

  // 链接 + author：拒绝（不猜是直拉还是时间线）
  const again = makeTool(makeDeps(), { fx: json(FX_BODY) });
  await assert.rejects(again.tool.execute({ query: "https://x.com/a/status/1", author: "b" } as never, makeApi("c2"), ctx), /x_search_author|不要再传/);
  // 直拉失败翻译为 x_search_failed
  const bad = makeTool(makeDeps(), { fx: json({ code: 404, message: "Tweet not found" }) });
  await assert.rejects(bad.tool.execute({ query: "https://x.com/a/status/1" } as never, makeApi("c2b"), ctx), /X 检索没成功（x\.com\/a\/status\/1）：Tweet not found/);
});

test("createXSearchTool：author 时间线——不传 query 看最新推文；带 query 过滤；无命中附最新推文", async () => {
  const noQuery = makeTool(makeDeps({ geminiSearch: undefined }), { syndication: html(SYND_HTML) });
  const text = textOf(await noQuery.tool.execute({ author: "@OpenAI", limit: 5 } as never, makeApi("c3"), ctx) as never);
  assert.equal(noQuery.calls.length, 1);
  assert.match(noQuery.calls[0]!.url, /screen-name\/OpenAI$/);
  assert.match(text, /^1\. @OpenAI OpenAI · 2024-06-21 18:00\n   第二条 GPT-5 发布了 看这个\n   赞 50 · 转 3 · 评 0 · 2 张图\/视频\n   https:\/\/x\.com\/OpenAI\/status\/1800000000000000002/);
  assert.match(text, /^2\. @OpenAI OpenAI · 2024-06-20 18:00\n   第一条 纯文字 hello World\n   赞 10\n/m);
  assert.deepEqual(extractLinks(text), ["https://x.com/OpenAI/status/1800000000000000002", "https://x.com/OpenAI/status/1800000000000000001"]);

  // 关键词过滤：大小写不敏感子词
  const filtered = makeTool(makeDeps(), { syndication: html(SYND_HTML) });
  const text2 = textOf(await filtered.tool.execute({ author: "OpenAI", query: "hello world" } as never, makeApi("c4"), ctx) as never);
  assert.match(text2, /^1\. @OpenAI OpenAI · 2024-06-20 18:00\n   第一条 纯文字 hello World/);
  assert.doesNotMatch(text2, /GPT-5/);
  assert.equal(filtered.calls.length, 1);

  // 无命中：说明 + 附该账号最新推文
  const miss = makeTool(makeDeps(), { syndication: html(SYND_HTML) });
  const text3 = textOf(await miss.tool.execute({ author: "OpenAI", query: "马斯克", limit: 1 } as never, makeApi("c5"), ctx) as never);
  assert.match(text3, /^@OpenAI 最近没有提到「马斯克」的推文，以下是该账号最新推文：\n\n1\. @OpenAI OpenAI · 2024-06-21 18:00/);
  assert.doesNotMatch(text3, /^2\./m);

  // 空时间线：空结果提示、不占额度（可反复调）
  const empty = makeTool(makeDeps(), { syndication: html('<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"timeline":{"entries":[]}}}}</script>') });
  for (let i = 0; i < 4; i += 1) {
    assert.equal(textOf(await empty.tool.execute({ author: "OpenAI" } as never, makeApi("c6", ["r"]), ctx) as never), "@OpenAI 最近没有符合条件的推文");
  }
  // 时间线页坏掉：x_search_failed
  const broken = makeTool(makeDeps(), { syndication: html("<html></html>") });
  await assert.rejects(broken.tool.execute({ author: "OpenAI" } as never, makeApi("c7"), ctx), /X 检索没成功（@OpenAI）：响应格式不对/);
});

test("createXSearchTool：关键词搜索命中真实推文链接时自动 FxTwitter 富化；单条失败跳过；其它真实来源附在末尾", async () => {
  const fx = (_input: string | URL | Request): Response => json({ code: 200, tweet: { id: "1800000000000000002", text: "GPT-5 来了 https://evil.example/x", created_timestamp: 1719252000, author: { name: "OpenAI", screen_name: "OpenAI" }, likes: 99 } });
  const { tool, calls } = makeTool(makeDeps(), {
    gemini: json(JSON.parse(geminiBody())),
    redirect: new Response(null, { status: 302, headers: { location: "https://x.com/OpenAI/status/1800000000000000002?s=20" } }),
    fx,
  });
  const text = textOf(await tool.execute({ query: "GPT-5 OpenAI", days: 7 } as never, makeApi("c8"), ctx) as never);
  assert.deepEqual(calls.map((c) => (c.url.includes("fxtwitter") ? "fx" : c.url.includes("grounding") ? "redirect" : "gemini")), ["gemini", "redirect", "fx"]);
  assert.match(calls[2]!.url, /^https:\/\/api\.fxtwitter\.com\/OpenAI\/status\/1800000000000000002$/);
  assert.match(text, /^1\. @OpenAI OpenAI · 2024-06-25 02:00\n   GPT-5 来了\n   赞 99\n   https:\/\/x\.com\/OpenAI\/status\/1800000000000000002/);
  assert.match(text, /来源：\n1\. OpenAI 官网\n   https:\/\/openai\.com\/index\/gpt-5\//);
  assert.doesNotMatch(text, /evil\.example|fake\.example|grounding-api-redirect|vertexaisearch|OpenAI 发布了 GPT-5 详见/);
  assert.deepEqual(extractLinks(text), ["https://x.com/OpenAI/status/1800000000000000002", "https://openai.com/index/gpt-5/"]);

  // 推文全部拉不到（已删）：降级为摘要 + 真实来源链接，不含推文正文链接
  const gone = makeTool(makeDeps(), {
    gemini: json(JSON.parse(geminiBody())),
    redirect: new Response(null, { status: 302, headers: { location: "https://x.com/OpenAI/status/1800000000000000002" } }),
    fx: new Response("x", { status: 422 }),
  });
  const text2 = textOf(await gone.tool.execute({ query: "GPT-5" } as never, makeApi("c9"), ctx) as never);
  assert.match(text2, /^没检索到具体推文链接，以下是 Google Search 的检索摘要与真实来源（未拉取推文详情）：\nOpenAI 发布了 GPT-5 详见 与\n\n来源：\n1\. OpenAI on X\n   https:\/\/x\.com\/OpenAI\/status\/1800000000000000002\n2\. OpenAI 官网\n   https:\/\/openai\.com\/index\/gpt-5\//);
});

test("createXSearchTool：关键词搜索未命中推文链接 → 摘要 + 真实来源（每条 标题\\n   URL，最多 limit）；两者皆空 → 空结果不占额度；缺 geminiSearch 报 noconfig", async () => {
  const summaryOnly = JSON.stringify({
    candidates: [{
      content: { parts: [{ text: "要点一：OpenAI 发布了 GPT-5。\n要点二：x.com/OpenAI/status/1 这种裸链接也得剥掉。" }] },
      groundingMetadata: { groundingChunks: [
        { web: { title: "官网", uri: "https://openai.com/index/gpt-5/" } },
        { web: { title: "官网重复", uri: "https://openai.com/index/gpt-5/" } },
        { web: { title: "新闻", uri: "https://news.ycombinator.com/item?id=1" } },
        { web: { title: "X 主页（非推文）", uri: "https://x.com/OpenAI" } },
      ] },
    }],
  });
  const { tool, calls } = makeTool(makeDeps(), { gemini: json(JSON.parse(summaryOnly)) });
  const text = textOf(await tool.execute({ query: "GPT-5", limit: 2 } as never, makeApi("c10"), ctx) as never);
  assert.equal(calls.length, 1, "没有推文链接就不调 FxTwitter，也不调解跳转");
  assert.equal(text, "没检索到具体推文链接，以下是 Google Search 的检索摘要与真实来源（未拉取推文详情）：\n要点一：OpenAI 发布了 GPT-5。 要点二： 这种裸链接也得剥掉。\n\n来源：\n1. 官网\n   https://openai.com/index/gpt-5/\n2. 新闻\n   https://news.ycombinator.com/item?id=1");
  assert.deepEqual(extractLinks(text), ["https://openai.com/index/gpt-5/", "https://news.ycombinator.com/item?id=1"]);
  assert.equal(searchedSources(text).includes("x.com/OpenAI"), false, "limit 2 时第三条来源不输出");

  const nothing = makeTool(makeDeps(), { gemini: json({ candidates: [{ content: { parts: [] }, groundingMetadata: {} }] }) });
  for (let i = 0; i < 4; i += 1) {
    assert.match(textOf(await nothing.tool.execute({ query: "q" } as never, makeApi("c11", ["r"]), ctx) as never), /没搜到相关的推文/);
  }

  const noConfig = makeTool(makeDeps({ geminiSearch: undefined }), {});
  await assert.rejects(noConfig.tool.execute({ query: "q" } as never, makeApi("c12"), ctx), /没有配置 Gemini 搜索通道/);
  assert.equal(noConfig.calls.length, 0);

  // Gemini 响应错误翻译为 x_search_failed；网络错误同理
  const bad = makeTool(makeDeps(), { gemini: new Response("x", { status: 500 }) });
  await assert.rejects(bad.tool.execute({ query: "q" } as never, makeApi("c13"), ctx), /X 检索没成功（q）：HTTP 500/);
  const netErr = makeTool(makeDeps(), { gemini: new Error("proxy fetch timed out") });
  // 网络错误（代理不通）与 AbortError 原样透出，不包装
  const netError = new Error("proxy fetch timed out");
  const netTool = makeTool(makeDeps(), { gemini: netError });
  await assert.rejects(netTool.tool.execute({ query: "q" } as never, makeApi("c14"), ctx), (error: unknown) => error === netError);
});

test("createXSearchTool：富化阶段外部取消原样透出且不占额度", async () => {
  const ctrl = new AbortController();
  const reason = new Error("主人叫停");
  const { tool } = makeTool(makeDeps(), {
    gemini: json(JSON.parse(geminiBody())),
    redirect: new Response(null, { status: 302, headers: { location: "https://x.com/OpenAI/status/1800000000000000002" } }),
    fx: (async () => {
      ctrl.abort(reason);
      return json({});
    }) as never,
  });
  await assert.rejects(tool.execute({ query: "q" } as never, makeApi("c15"), { abortSignal: ctrl.signal } as never), (error: unknown) => error === reason);
  const again = makeTool(makeDeps(), { gemini: json({ candidates: [{ content: { parts: [] }, groundingMetadata: {} }] }) });
  assert.match(textOf(await again.tool.execute({ query: "q" } as never, makeApi("c15"), ctx) as never), /没搜到/);
});

test("createXSearchTool：每轮最多成功 3 次（并发同步占位），下一轮恢复", async () => {
  const { tool } = makeTool(makeDeps(), { syndication: html(SYND_HTML) });
  const api = makeApi("c16", ["round-1"]);
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => tool.execute({ author: "OpenAI" } as never, api, ctx) as Promise<never>));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, X_SEARCH_MAX_PER_ROUND);
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(rejected.length, 2);
  for (const r of rejected) assert.match(String((r as PromiseRejectedResult).reason?.message), /已经搜过三次/);
  assert.match(textOf(await tool.execute({ author: "OpenAI" } as never, makeApi("c16", ["round-2"]), ctx) as never), /@OpenAI/);
});

test("createXSearchTool：缺轮标识 fail closed（三条分支都在请求前拒绝）", async () => {
  const { tool, calls } = makeTool(makeDeps(), { fx: json(FX_BODY), syndication: html(SYND_HTML), gemini: json({}) });
  for (const args of [{ query: "https://x.com/a/status/1" }, { author: "a" }, { query: "q" }]) {
    await assert.rejects(tool.execute(args as never, makeApi("c17", []), ctx), /当前轮次不可用/);
  }
  assert.equal(calls.length, 0);
});

test("createXSearchTool：参数校验——query/author 至少一个、query 长度、author、days、limit", async () => {
  const { tool, calls } = makeTool(makeDeps(), {});
  const api = makeApi("c18");
  const exec = (args: Record<string, unknown>) => tool.execute(args as never, api, ctx);
  await assert.rejects(exec({}), /至少得给一个/);
  await assert.rejects(exec({ query: "   " }), /至少得给一个/);
  await assert.rejects(exec({ query: "site:x.com after:2020-01-01" }), /至少得给一个/);
  await assert.rejects(exec({ query: "鱼".repeat(81) }), /搜索词 1 到 80 字/);
  await assert.rejects(exec({ author: "a", query: "鱼".repeat(81) }), /搜索词 1 到 80 字/);
  await assert.rejects(exec({ query: "鱼".repeat(80), author: "有中文" }), /author 得是 X 用户名/);
  await assert.rejects(exec({ author: "@too_long_handle_x_y_z" }), /author 得是 X 用户名/);
  await assert.rejects(exec({ query: "q", days: -1 }), /days 必须是/);
  await assert.rejects(exec({ query: "q", days: 3651 }), /days 必须是/);
  await assert.rejects(exec({ query: "q", days: 1.5 }), /days 必须是/);
  await assert.rejects(exec({ author: "a", limit: 0 }), /limit 必须是/);
  await assert.rejects(exec({ query: "q", limit: 9 }), /limit 必须是/);
  await assert.rejects(exec({ query: "q", limit: "5" }), /limit 必须是/);
  assert.equal(calls.length, 0, "参数错误不发任何请求");
});

test("filterTimelineByQuery / renderXCandidate / renderGeminiFallback 纯函数边界", () => {
  const ref = parseXStatusUrl("https://x.com/a/status/1")!;
  const detail = (text: string): import("../src/external/x-search.ts").FxTweetDetail => ({ tweetId: "1", authorName: "N", authorHandle: "a", canonicalUrl: ref.canonicalUrl, text, createdAt: "时间未知" });
  assert.deepEqual(filterTimelineByQuery([detail("Hello World"), detail("bye")], "hello world").map((d) => d.text), ["Hello World"]);
  assert.deepEqual(filterTimelineByQuery([detail("x")], "  ").length, 1);
  assert.equal(renderXCandidate(3, { ref, detail: undefined }), "");
  assert.equal(renderXCandidate(3, { ref, detail: { ...detail(""), canonicalUrl: ref.canonicalUrl } }), "3. @a N · 时间未知\n   （无正文）\n   https://x.com/a/status/1");
  assert.equal(renderGeminiFallback("", [], 5), "");
  assert.equal(renderGeminiFallback("摘要", [{ title: "T", url: "https://a.b/" }], 5), "摘要\n\n来源：\n1. T\n   https://a.b/");
});

test("createXSearchTool：未注入 proxyFetch 时三条分支都强制走代理校验（不静默回退裸 fetch）", async () => {
  const manifest = manifests.get("x_search")!;
  const badProxy = makeDeps({ xSearchProxy: "socks5://127.0.0.1:7897" });
  const direct = createXSearchTool(manifest, badProxy);
  await assert.rejects(direct.execute({ query: "https://x.com/elonmusk/status/1700000000000000001" } as never, makeApi("c-proxy-1"), ctx), /代理地址不合法/);
  const timeline = createXSearchTool(manifest, badProxy);
  await assert.rejects(timeline.execute({ author: "elonmusk" } as never, makeApi("c-proxy-2"), ctx), /代理地址不合法/);
  // 关键词分支：境外 https 端点 + 非法代理 → 同样在请求前拒绝，不直连
  const keyword = createXSearchTool(manifest, { ...badProxy, geminiSearch: { ...GEMINI, baseUrl: "https://gemini.example/v1beta", proxy: "bad" } });
  await assert.rejects(keyword.execute({ query: "q" } as never, makeApi("c-proxy-3"), ctx), /Gemini 代理地址不合法/);
});

test("createSearchTool：内网 cn（DeepSeek）与外网 global（Google）双通道、共享 3 次额度与参数校验", async () => {
  const { createSearchTool } = await import("../src/tools/search/tool.ts");
  const searchManifest = manifests.get("search")!;
  const observed: unknown[] = [];
  let lastGeminiBody = "";
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("generateContent")) {
      lastGeminiBody = String(init?.body ?? "");
      return json({
        candidates: [{
          content: { parts: [{ text: "Rust 2026 新特性总结 https://fake.example/bad" }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { title: "Rust Blog", uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/r1" } },
            ],
          },
        }],
      });
    }
    return json({
      results: [{ title: "国内新闻", url: "https://news.example.cn/1", snippet: "摘要" }],
    });
  }) as typeof fetch;
  const mockRedirect = (async () => new Response(null, { status: 302, headers: { location: "https://blog.rust-lang.org/2026/" } })) as typeof fetch;

  const tool = createSearchTool(
    searchManifest,
    makeDeps({
      searchKey: "ds-key",
      geminiSearch: GEMINI,
      onSearchSuccess: (e) => observed.push(e),
    }),
    { fetch: mockFetch, redirectFetch: mockRedirect },
  );
  const api = makeApi("c-search-dual", "r-dual");

  // 1) 缺省走 cn（DeepSeek）
  const cnOut = textOf(await tool.execute({ query: "国内热点" } as never, api, ctx) as never);
  assert.match(cnOut, /国内新闻/);
  assert.match(cnOut, /https:\/\/news\.example\.cn\/1/);

  // 2) scope=global 走 Gemini Google Search（mode=web，不强偏 X），摘要剥 URL，来源解真链接
  const globalOut = textOf(await tool.execute({ query: "Rust 2026", scope: "global" } as never, api, ctx) as never);
  assert.doesNotMatch(lastGeminiBody, /X \(Twitter\)/);
  assert.match(globalOut, /Rust 2026 新特性总结/);
  assert.doesNotMatch(globalOut, /fake\.example/);
  assert.match(globalOut, /https:\/\/blog\.rust-lang\.org\/2026\//);
  assert.equal(observed.length, 2);

  // 3) 共享每轮 3 次上限：第 3 次成功，第 4 次拒
  await tool.execute({ query: "第三次", scope: "global" } as never, api, ctx);
  await assert.rejects(tool.execute({ query: "第四次", scope: "cn" } as never, api, ctx), /3 次/);

  // 4) 非法 scope 与缺 geminiSearch 校验
  await assert.rejects(tool.execute({ query: "q", scope: "mars" } as never, makeApi("c-search-bad"), ctx), /cn 或 global/);
  const noGlobal = createSearchTool(searchManifest, makeDeps({ searchKey: "ds-key", geminiSearch: undefined }), { fetch: mockFetch });
  await assert.rejects(noGlobal.execute({ query: "q", scope: "global" } as never, makeApi("c-search-noglobal"), ctx), /外网 Google 搜索通道/);
});
