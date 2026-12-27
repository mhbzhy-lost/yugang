/**
 * 「看过的视频就应该能发出来」的机械兜底（2026-11-05 主人反馈）。
 *
 * 两件事：
 *  1. video 返回的 canonical 链接要能被 say_words 的链接白名单登记；
 *     并且本轮实际看过的 BV，无论链接写法（query / 尾斜杠 / 子域）都放行。
 *  2. 重耗时工具的机械回执只在有人在等的 answer 轮发；自由交流 / 开窗注入 / 自己逛
 *     的轮里没人问，不许冒「稍等」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { AsrClient } from "../src/asr.ts";
import { biliOpusUrl, biliVideoBvidOfUrl, biliVideoUrl, bvidOfUrl, hasBiliVideoLink, hasOtherExternalHttpLink } from "../src/external/video-links.ts";
import { clearViewedVideos, recordViewedVideo, viewedResourceCount, viewedVideoOf } from "../src/external/video-browse.ts";
import type { BiliClient } from "../src/external/bili-client.ts";
import { viewedVideoTitleOf } from "../src/external/video-pool.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { clearAllSeenLinks, extractLinks, recordSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import type { VideoAudioDeps, VideoAudioResult } from "../src/media/video-audio.ts";
import { transcribeBiliVideoAudio, transcribeLocalVideoAudio } from "../src/media/video-audio.ts";
import type { VideoFrames } from "../src/media/video.ts";
import { shouldSendWorkingReceipt } from "../src/working-receipt.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { cardBvidOf, createVideoTool } from "../src/tools/video/tool.ts";
import { buildBiliVideoReport } from "../src/tools/video/bili-card.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const prompts = loadPrompts(PROMPTS);
const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);

test("video 返回的 canonical 链接能被白名单原样登记", () => {
  const round = {};
  const url = biliVideoUrl("BV1eqZJYaESc");
  assert.equal(url, "https://www.bilibili.com/video/BV1eqZJYaESc");
  recordSeenLinks(round, extractLinks(`《标题》\n链接：${url}`));
  assert.ok(seenLinksOf(round).has(url), "canonical 链接没进白名单");
  clearAllSeenLinks();
});

test("看过的 BV 按 BV 认链接：query / 尾斜杠 / 子域变体都算", () => {
  const round = "round-viewed";
  recordViewedVideo(round, "BV1eqZJYaESc");
  for (const url of [
    "https://www.bilibili.com/video/BV1eqZJYaESc",
    "https://www.bilibili.com/video/BV1eqZJYaESc/?spm_id_from=333.999",
    "https://m.bilibili.com/video/BV1eqZJYaESc",
  ]) {
    assert.equal(bvidOfUrl(url), "BV1eqZJYaESc", `${url} 没认出 BV`);
    assert.ok(viewedVideoOf(round).has(bvidOfUrl(url)!), `${url} 没被「看过」放行`);
  }
  clearViewedVideos(round);
  assert.equal(viewedVideoOf(round).size, 0, "轮末没清空 viewed");
});

test("非 bilibili 域即使带 BV 也不算看过", () => {
  assert.equal(bvidOfUrl("https://evil.example/video/BV1eqZJYaESc"), undefined);
  assert.equal(bvidOfUrl("https://bilibili.com.evil.example/video/BV1eqZJYaESc"), undefined);
});

test("biliVideoBvidOfUrl 仅认 bilibili.com/video/BV 路径并拦截 av/opus/query/伪造域名", () => {
  for (const url of [
    "https://www.bilibili.com/video/BV1eqZJYaESc",
    "https://www.bilibili.com/video/BV1eqZJYaESc/?spm_id_from=1#2",
    "https://m.bilibili.com/video/BV1eqZJYaESc/",
    "https://bilibili.com/video/BV1eqZJYaESc",
  ]) {
    assert.equal(biliVideoBvidOfUrl(url), "BV1eqZJYaESc", `${url} 没认出 BV`);
  }
  for (const url of [
    "https://www.bilibili.com/video/av115138879295226/",
    "https://www.bilibili.com/opus/123?ref=BV1eqZJYaESc",
    "https://www.bilibili.com/read/cv123/BV1eqZJYaESc",
    "https://bilibili.com.evil.example/video/BV1eqZJYaESc",
    "https://evil.example/video/BV1eqZJYaESc",
    "javascript:https://www.bilibili.com/video/BV1eqZJYaESc",
    "not-a-url",
  ]) {
    assert.equal(biliVideoBvidOfUrl(url), undefined, `${url} 不该被认成 B 站视频`);
  }
});

test("图文动态也有 canonical 链接", () => {
  assert.equal(biliOpusUrl("12345"), "https://www.bilibili.com/opus/12345");
});

test("hasBiliVideoLink 只认 b23.tv/<非空路径> 与 *.bilibili.com/video/BV…：大小写不敏感、先剥离末尾中英文标点、不认 av 号 / 裸域 / 伪造域", () => {
  for (const text of [
    "https://b23.tv/z16YfC3",
    "【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3",
    "https://b23.tv/z16YfC3。",
    "https://www.bilibili.com/video/BV1u6URz5Em4，",
    "HTTPS://B23.TV/z16YfC3",
    "https://m.bilibili.com/video/BV1u6URz5Em4?p=1",
  ]) {
    assert.equal(hasBiliVideoLink(text), true, `${text} 应被认成 B 站视频链接`);
  }
  for (const text of [
    // 无 scheme 的裸域名不算
    "b23.tv/z16YfC3",
    // 空路径不算（无法解析到具体视频）
    "https://b23.tv/",
    // 伪造域：query / 路径里夹带 b23 / BV 字样不算
    "https://evil.example/?u=b23.tv/z16YfC3",
    "https://evil.example/video/BV1u6URz5Em4",
    // av 号不是 video 工具支持的 BV 链接（落为普通外链）
    "https://m.bilibili.com/video/av170001",
    // 专栏不是视频
    "https://www.bilibili.com/read/cv12345",
    "",
  ]) {
    assert.equal(hasBiliVideoLink(text), false, `${text} 不该被认成 B 站视频链接`);
  }
});

test("hasOtherExternalHttpLink 只认严格 http(s):// 外链；B 站视频链接不算外链，裸域名与空串不算", () => {
  for (const text of [
    "https://v.douyin.com/abc123/",
    "https://youtu.be/dQw4w9WgXcQ。",
    "https://example.com/post",
    // av 号链接是合法外链（可经 dispatch_research 尝试查看），但不是 video 工具支持的 BV 链接
    "https://m.bilibili.com/video/av170001",
  ]) {
    assert.equal(hasOtherExternalHttpLink(text), true, `${text} 应被认成非 B 站视频外链`);
  }
  for (const text of [
    "https://b23.tv/z16YfC3",
    "https://www.bilibili.com/video/BV1u6URz5Em4",
    // 无 http(s):// 的裸文本不算
    "example.com/post",
    "",
  ]) {
    assert.equal(hasOtherExternalHttpLink(text), false, `${text} 不该被认成外链`);
  }
});

test("URL 边界（F-1f5d8db78d96）：链接紧贴中文 / 省略号 / 全角符号时在首个非 ASCII 字符处截断，不把「笑死」「…」「～」「（快看）」吞进 URL；opus 图文动态不算不支持外链（F-090a3b28dfac）", () => {
  // 紧贴中文：URL 在「笑」处截断 → 仍是 B 站链接，且不因路径被污染而误判成外链
  assert.equal(hasBiliVideoLink("https://b23.tv/z16YfC3笑死"), true, "紧贴中文仍认成 B 站链接");
  assert.equal(hasOtherExternalHttpLink("https://b23.tv/z16YfC3笑死"), false, "紧贴中文不得误判成外链");
  for (const text of [
    "https://b23.tv/z16YfC3…",
    "https://b23.tv/z16YfC3～",
    "https://www.bilibili.com/video/BV1u6URz5Em4（快看）",
    "【标题】https://b23.tv/z16YfC3，笑死",
    "https://b23.tv/z16YfC3。"
  ]) {
    assert.equal(hasBiliVideoLink(text), true, `${text} 应被认成 B 站链接`);
    assert.equal(hasOtherExternalHttpLink(text), false, `${text} 不得被误判成外链`);
  }
  // 外链同样在非 ASCII 处截断：抖音链接后紧跟中文仍是外链
  assert.equal(hasOtherExternalHttpLink("https://v.douyin.com/abc123/笑死"), true, "外链紧贴中文仍认成外链");
  assert.equal(hasOtherExternalHttpLink("https://youtu.be/dQw4w9WgXcQ。"), true);
  // 末尾 ASCII 标点仍剥离
  assert.equal(hasBiliVideoLink("https://b23.tv/z16YfC3!"), true);
  assert.equal(hasOtherExternalHttpLink("https://example.com/post."), true);
  // opus 图文动态：video 工具原生支持（图文分支），不应被标成「不支持的外链」；但也不是视频链接
  for (const text of ["https://www.bilibili.com/opus/123456789", "https://m.bilibili.com/opus/123456789/", "HTTPS://WWW.BILIBILI.COM/opus/123456789"]) {
    assert.equal(hasBiliVideoLink(text), false, `${text} 不是视频链接`);
    assert.equal(hasOtherExternalHttpLink(text), false, `${text} 是 video 工具支持的图文动态，不得标成外链`);
  }
  // 专栏 / 非数字 opus / 路径大小写与工具口径不一致（opusIdOf 对 /opus/ 大小写敏感）/ 伪造域仍算外链
  for (const text of [
    "https://www.bilibili.com/read/cv12345",
    "https://www.bilibili.com/opus/abc",
    "HTTPS://WWW.BILIBILI.COM/OPUS/123456789",
    "https://evil.example/opus/123456789",
  ]) {
    assert.equal(hasOtherExternalHttpLink(text), true, `${text} 仍算外链`);
  }
  // opus 与视频链接并存时：不是外链、也不是视频链接（两者都不是 → 不提示）
  assert.equal(hasOtherExternalHttpLink("https://www.bilibili.com/opus/123456789 https://b23.tv/z16YfC3"), false);
});

test("video 工具 b23.tv 短链展开大小写不敏感（F-961a80240f19）：HTTPS://B23.TV/… 在 card 与 watch 路径都进入短链展开，不直接报 video_card_invalid / 非 B 站", async () => {
  let fetchCalls = 0;
  const fetch503 = (async (input: string | URL) => {
    fetchCalls++;
    const res = new Response(new ReadableStream({ start() {}, cancel() {} }), { status: 503 });
    Object.defineProperty(res, "url", { value: String(input) });
    return res;
  }) as unknown as typeof fetch;
  const tool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
    manifests.get("video")!,
    { prompts } as ToolPackageDeps,
    { fetch: fetch503, client: { view: async () => { throw new Error("不应触达"); } } as BiliClient },
  );
  const api = () => ({
    conversationId: "conv-video-b23-upper",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-b23-upper"] } } : undefined),
  }) as never;
  for (const args of [{ url: "HTTPS://B23.TV/broken", mode: "card" }, { url: "HTTPS://B23.TV/broken" }]) {
    fetchCalls = 0;
    await assert.rejects(
      () => tool.execute(args as never, api(), { abortSignal: new AbortController().signal } as never),
      (e: unknown) =>
        e instanceof Error && e.message === renderTemplate(prompts.messages["video_unavailable"] ?? "", { reason: "b23.tv expand failed: HTTP 503" }),
      `${JSON.stringify(args)} 大写短链必须进入短链展开（按「没能打开」分诊），而不是跳过展开直接判非法`,
    );
    assert.equal(fetchCalls, 1, `${JSON.stringify(args)} 恰好发起一次短链展开请求`);
  }
});

test("机械回执只在有人等的 answer 轮发", () => {
  assert.equal(shouldSendWorkingReceipt(undefined, "video"), true, "缺省轮类型按 answer");
  assert.equal(shouldSendWorkingReceipt("answer", "video"), true);
  assert.equal(shouldSendWorkingReceipt("ambient", "video"), false, "自由交流轮不该冒回执");
  assert.equal(shouldSendWorkingReceipt("injection", "video"), false, "开窗注入/主动逛轮不该冒回执");
  assert.equal(shouldSendWorkingReceipt("worker", "video"), false);
  assert.equal(shouldSendWorkingReceipt("injection", "restart"), true, "重启前必须告知");
});

test("video：校验失败不触发 onLongWork、b23.tv 展开释放 body、opus 计次且图片限 15MB、透传 signal 与 AbortError 原样上抛", async () => {
  let longWorkCalls = 0;
  const round = "round-video-hardening";
  const makeApi = () => ({
    conversationId: "conv-video",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  }) as never;
  const makeDeps = (over: Partial<ToolPackageDeps> = {}): ToolPackageDeps => ({
    prompts,
    onLongWork: () => { longWorkCalls += 1; },
    ...over,
  } as ToolPackageDeps);

  // 1. 参数校验失败不触发 onLongWork
  {
    longWorkCalls = 0;
    const tool = createVideoTool(manifests.get("video")!, makeDeps());
    await assert.rejects(tool.execute({ url: "   " } as never, makeApi(), BACKGROUND_CONTEXT));
    assert.equal(longWorkCalls, 0, "参数校验失败不应触发 onLongWork");
  }

  // 2. b23.tv 展开后取消 body、透传 signal 到 BiliClient
  {
    longWorkCalls = 0;
    let b23Cancelled = false;
    const seenSignals: (AbortSignal | undefined)[] = [];
    const ctrl = new AbortController();
    const mockClient: BiliClient = {
      popular: async () => [],
      ranking: async () => [],
      related: async () => [],
      view: async (_bvid: string, sig?: AbortSignal) => {
        seenSignals.push(sig);
        return {
          bvid: "BV1eqZJYaESc",
          aid: 100,
          title: "测试视频",
          desc: "简介",
          durationSeconds: 120,
          pubdate: 1700000000,
          owner: { mid: 1, name: "UP" },
          stat: { view: 10, danmaku: 1, reply: 1, favorite: 1, coin: 1, share: 1, like: 1 },
          cid: 200,
        };
      },
      danmakuXml: async (_cid: string, sig?: AbortSignal) => { seenSignals.push(sig); return ""; },
      hotReplies: async (_oid: string | number, _type?: number, sig?: AbortSignal) => { seenSignals.push(sig); return []; },
      upCard: async () => ({ mid: 1, name: "UP", fans: 1, level: 5, officialType: -1 }),
      setDailyBudget: () => {},
      snapshot: () => ({ day: "2026-11-28", used: 0, budget: 60, intervalMs: 0, tripped: [], hasBuvid3: true }),
    } as BiliClient;
    const mockFetch = (async () => {
      const res = new Response(new ReadableStream({ start() {}, cancel() { b23Cancelled = true; } }), { status: 200 });
      Object.defineProperty(res, "url", { value: "https://www.bilibili.com/video/BV1eqZJYaESc" });
      return res;
    }) as unknown as typeof fetch;

    const tool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
      manifests.get("video")!,
      makeDeps(),
      { fetch: mockFetch, client: mockClient },
    );
    await tool.execute({ url: "https://b23.tv/abc123" } as never, makeApi(), { abortSignal: ctrl.signal } as never);
    assert.equal(b23Cancelled, true, "b23.tv 展开后应立即 cancel body");
    assert.deepEqual(seenSignals, [ctrl.signal, ctrl.signal, ctrl.signal], "video 应透传 abortSignal 给 BiliClient");
    assert.equal(longWorkCalls, 1);

    // AbortError 原样上抛不被吞成视频没打开
    const abortClient: BiliClient = {
      ...mockClient,
      view: async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };
    const abortTool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
      manifests.get("video")!,
      makeDeps(),
      { fetch: mockFetch, client: abortClient },
    );
    await assert.rejects(
      abortTool.execute({ url: "https://www.bilibili.com/video/BV1eqZJYaESc" } as never, makeApi(), { abortSignal: ctrl.signal } as never),
      (e: unknown) => e instanceof Error && e.name === "AbortError",
    );
  }

  // 3. opus 计入观看次数且图片下载有 15MB 上限
  {
    clearViewedVideos(round);
    let oversizedPicCancelled = false;
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("opus/detail")) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            item: {
              modules: [
                { module_type: "MODULE_TYPE_AUTHOR", module_author: { name: "作者", pub_time: "今天" } },
                {
                  module_type: "MODULE_TYPE_CONTENT",
                  module_content: {
                    paragraphs: [{
                      text: { nodes: [{ type: "TEXT_NODE_TYPE_WORD", word: { words: "动态正文" } }] },
                      pic: { pics: [{ url: "https://i0.hdslb.com/big.jpg" }] },
                    }],
                  },
                },
              ],
            },
          },
        }), { status: 200 });
      }
      return new Response(new ReadableStream({ start() {}, cancel() { oversizedPicCancelled = true; } }), {
        status: 200,
        headers: { "content-length": String(16 * 1024 * 1024), "content-type": "image/jpeg" },
      });
    }) as unknown as typeof fetch;
    const tool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
      manifests.get("video")!,
      makeDeps({ models: {} as never, visionModel: {} as never }),
      { fetch: mockFetch },
    );
    await tool.execute({ url: "https://www.bilibili.com/opus/999" } as never, makeApi(), BACKGROUND_CONTEXT);
    assert.equal(oversizedPicCancelled, true, "opus 超 15MB 图片应 cancel 并跳过");
    assert.equal(viewedResourceCount(round), 1, "opus 应计入观看次数");
    clearViewedVideos(round);
  }
});

test("video card 模式内核（buildBiliVideoReport）：透传 signal 到 BiliClient", async () => {
  const seenSignals: (AbortSignal | undefined)[] = [];
  const ctrl = new AbortController();
  const mockClient: BiliClient = {
    popular: async () => [],
    ranking: async () => [],
    related: async () => [],
    view: async (_bvid: string, sig?: AbortSignal) => {
      seenSignals.push(sig);
      return {
        bvid: "BV1eqZJYaESc",
        aid: 100,
        title: "测试视频",
        desc: "简介",
        durationSeconds: 120,
        pubdate: 1700000000,
        owner: { mid: 1, name: "UP" },
        stat: { view: 10, danmaku: 1, reply: 1, favorite: 1, coin: 1, share: 1, like: 1 },
        cid: 200,
      };
    },
    upCard: async (_mid: string | number, sig?: AbortSignal) => {
      seenSignals.push(sig);
      return { mid: 1, name: "UP", fans: 100, level: 6, officialType: -1 };
    },
    hotReplies: async (_oid: string | number, _type?: number, sig?: AbortSignal) => {
      seenSignals.push(sig);
      return [];
    },
    danmakuXml: async (_cid: string, sig?: AbortSignal) => {
      seenSignals.push(sig);
      return "";
    },
    setDailyBudget: () => {},
    snapshot: () => ({ day: "2026-11-28", used: 0, budget: 60, intervalMs: 0, tripped: [], hasBuvid3: true }),
  } as BiliClient;

  await (buildBiliVideoReport as (c: BiliClient, a: unknown, m: unknown, s?: AbortSignal) => Promise<string>)(
    mockClient,
    { bvid: "BV1eqZJYaESc", withComments: true, withDanmaku: true },
    prompts.messages,
    ctrl.signal,
  );
  assert.deepEqual(seenSignals, [ctrl.signal, ctrl.signal, ctrl.signal, ctrl.signal]);
});

test("video card 核实模式：卡片不登记 viewed / 不计观看额度，ref / watch+选项 / 非 BV 链接明确报错；独立 bili_video 工具包已删除", async () => {
  const round = "round-video-card";
  clearViewedVideos(round);
  let longWorkCalls = 0;
  const makeApi = () => ({
    conversationId: "conv-video",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  }) as never;
  const makeDeps = (): ToolPackageDeps => ({
    prompts,
    onLongWork: () => { longWorkCalls += 1; },
  } as ToolPackageDeps);

  const calls: string[] = [];
  const ctrl = new AbortController();
  const mockClient: BiliClient = {
    popular: async () => [],
    ranking: async () => [],
    related: async () => [],
    view: async (bvid: string, sig?: AbortSignal) => {
      calls.push(`view:${bvid}`);
      assert.equal(sig, ctrl.signal, "card 模式应透传 abortSignal 给 BiliClient");
      return {
        bvid,
        aid: 100,
        title: "测试视频",
        desc: "简介",
        tname: "游戏",
        durationSeconds: 120,
        pubdate: 1700000000,
        owner: { mid: 1, name: "UP" },
        stat: { view: 10, danmaku: 1, reply: 1, favorite: 1, coin: 1, share: 1, like: 1 },
        cid: 200,
      };
    },
    upCard: async () => { calls.push("upCard"); return { mid: 1, name: "UP", fans: 100, level: 6, officialType: -1 }; },
    hotReplies: async () => {
      calls.push("hotReplies");
      return [{ rpid: 1, like: 1, ctime: 1, message: "热评一条", mid: 2, uname: "路人", level: 5, officialType: -1 }];
    },
    danmakuXml: async () => {
      calls.push("danmakuXml");
      return '<d p="10,1,25,1638320800,0,0,abc,123">高能弹幕</d>';
    },
    setDailyBudget: () => {},
    snapshot: () => ({ day: "2026-11-28", used: 0, budget: 60, intervalMs: 0, tripped: [], hasBuvid3: true }),
  } as BiliClient;
  let b23Cancelled = false;
  const mockFetch = (async () => {
    const res = new Response(new ReadableStream({ start() {}, cancel() { b23Cancelled = true; } }), { status: 200 });
    Object.defineProperty(res, "url", { value: "https://www.bilibili.com/video/BV1GJ411x7h7" });
    return res;
  }) as unknown as typeof fetch;
  const makeTool = () =>
    (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
      manifests.get("video")!,
      makeDeps(),
      { fetch: mockFetch, client: mockClient },
    );
  const run = (args: unknown) =>
    makeTool().execute(args as never, makeApi(), { abortSignal: ctrl.signal } as never) as Promise<{
      output: { type: string; text: string }[];
    }>;
  const textOf = async (args: unknown): Promise<string> => (await run(args)).output.map((o) => o.text).join("\n");

  // 1. 显式 card：完整卡片（UP 评级 / 热评 / 高能弹幕），不登记 viewed、不缓存标题、不计额度、不发「在看了」回执
  longWorkCalls = 0;
  const t1 = await textOf({ url: "BV1GJ411x7h7", mode: "card", withComments: true, withDanmaku: true });
  assert.match(t1, /《测试视频》/);
  assert.match(t1, /UP 评级（软筛参考）：UP · 粉丝 100 · 等级 6 · 无认证/);
  assert.match(t1, /热评：\n1\. 热评一条/);
  assert.match(t1, /高能弹幕：\n· 高能弹幕/);
  assert.deepEqual(calls, ["view:BV1GJ411x7h7", "upCard", "hotReplies", "danmakuXml"]);
  assert.equal(viewedVideoOf(round).size, 0, "card 模式不得登记 viewed（分享闸不能被伪造）");
  assert.equal(viewedVideoTitleOf(round, "BV1GJ411x7h7"), "", "card 模式不得缓存已看标题");
  assert.equal(viewedResourceCount(round), 0, "card 模式不得计入观看额度");
  assert.equal(longWorkCalls, 0, "核实卡片是快查，不发 working_video 回执");

  // 2. 隐式 card（只传 withComments）：走卡片路径且不拉弹幕
  calls.length = 0;
  const t2 = await textOf({ url: "https://www.bilibili.com/video/BV1GJ411x7h7", withComments: true });
  assert.match(t2, /热评：\n1\. 热评一条/);
  assert.doesNotMatch(t2, /高能弹幕：/);
  assert.deepEqual(calls, ["view:BV1GJ411x7h7", "upCard", "hotReplies"]);
  assert.equal(viewedResourceCount(round), 0);

  // 3. 短链 b23.tv 在 card 模式同样先展开再取 BV（展开后释放 body）
  calls.length = 0;
  b23Cancelled = false;
  const t3 = await textOf({ url: "https://b23.tv/abc123", mode: "card" });
  assert.match(t3, /UP 评级（软筛参考）/);
  assert.equal(b23Cancelled, true, "card 模式展开 b23.tv 后应立即 cancel body");
  assert.deepEqual(calls, ["view:BV1GJ411x7h7", "upCard"]);

  // 4. 本轮已看满 browseMaxViewsPerRound 时 card 仍放行；watch 模式照旧被拦
  const maxViews = loadFishConfig().config.video.browseMaxViewsPerRound;
  for (let i = 0; i < maxViews; i++) recordViewedVideo(round, `BVfiller${String(i).padStart(2, "0")}xxx`);
  assert.equal(viewedResourceCount(round), maxViews);
  assert.match(await textOf({ url: "BV1GJ411x7h7", mode: "card" }), /UP 评级（软筛参考）/);
  assert.equal(viewedResourceCount(round), maxViews, "card 模式不消耗观看额度");
  await assert.rejects(
    run({ url: "BV1GJ411x7h7", mode: "watch" }),
    (e: unknown) => e instanceof Error && e.message === prompts.messages["video_browse_limit"],
  );
  clearViewedVideos(round);

  // 5. 三条参数校验在 try 外明确报错（不被 videoErrorText 吞成 video_failed），不触达 B 站客户端、不触发 onLongWork
  calls.length = 0;
  longWorkCalls = 0;
  const rejects = (args: unknown, key: "video_card_bili_only" | "video_card_options_need_card" | "video_card_invalid") =>
    assert.rejects(
      run(args),
      (e: unknown) => e instanceof Error && e.message === prompts.messages[key],
      `${JSON.stringify(args)} 应命中 ${key}，而不是泛化 video_failed`,
    );
  await rejects({ ref: "qqvideo:abc", mode: "card" }, "video_card_bili_only");
  await rejects({ ref: "qqvideo:abc", withComments: true }, "video_card_bili_only");
  await rejects({ ref: "qqvideo:abc", withDanmaku: true }, "video_card_bili_only");
  await rejects({ url: "BV1GJ411x7h7", mode: "watch", withComments: true }, "video_card_options_need_card");
  await rejects({ url: "BV1GJ411x7h7", mode: "watch", withDanmaku: true }, "video_card_options_need_card");
  await rejects({ url: "https://www.bilibili.com/opus/123456", mode: "card" }, "video_card_invalid");
  await rejects({ url: "https://www.bilibili.com/opus/123456", withComments: true }, "video_card_invalid");
  await rejects({ url: "https://example.com/not-bili", mode: "card" }, "video_card_invalid");
  await rejects({ url: "av115138879295226", mode: "card" }, "video_card_invalid");
  assert.deepEqual(calls, [], "参数校验失败不应触达 B 站客户端");
  assert.equal(longWorkCalls, 0, "参数校验失败不应触发 onLongWork");

  // 6. card 模式的运行期异常（B 站客户端错误）仍走 videoErrorText 统一分诊（按 reason 前缀映射，不会被当成参数错误）
  const failingTool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
    manifests.get("video")!,
    makeDeps(),
    {
      fetch: mockFetch,
      client: {
        ...mockClient,
        view: async () => { throw new Error("B站接口返回 -412"); },
      } as BiliClient,
    },
  );
  await assert.rejects(
    failingTool.execute({ url: "BV1GJ411x7h7", mode: "card" } as never, makeApi(), { abortSignal: ctrl.signal } as never),
    (e: unknown) =>
      e instanceof Error &&
      e.message === renderTemplate(prompts.messages["video_unavailable"] ?? "", { reason: "B站接口返回 -412" }),
  );

  // 7. 独立 bili_video 工具包已整目录删除（2026-12-21）：卡片内核迁至 src/tools/video/bili-card.ts，仅由 card 模式复用
  assert.equal(manifests.has("bili_video"), false, "bili_video 工具包已删除，manifest 扫描不得再出现");
  assert.equal(manifests.get("video")!.parameters.properties?.mode?.enum?.join(","), "watch,card");
});

test("video seen-links 隔离（F-7c3aa87ad91c）：card 模式的简介 / 热评外链与未观看 BV 绝不进 seen-links、不登记 viewed；watch 模式只登记 canonical", async () => {
  const round = { id: "round-video-seen" };
  clearAllSeenLinks();
  clearViewedVideos(round);
  const api = () => ({
    conversationId: "conv-video-seen",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  }) as never;
  const deps = { prompts } as ToolPackageDeps;
  const BV = "BV1GJ411x7h7";
  const EVIL = "https://evil.example/desc";
  const EVIL_REPLY = "https://evil.example/reply";
  const mockClient: BiliClient = {
    popular: async () => [],
    ranking: async () => [],
    related: async () => [],
    view: async () => ({
      bvid: BV,
      aid: 100,
      title: "测试视频",
      desc: `简介里的外链 ${EVIL}`,
      durationSeconds: 120,
      pubdate: 1700000000,
      owner: { mid: 1, name: "UP" },
      stat: { view: 10, danmaku: 1, reply: 1, favorite: 1, coin: 1, share: 1, like: 1 },
      cid: 200,
    }),
    danmakuXml: async () => "",
    hotReplies: async () => [{ message: `${biliVideoUrl(BV)} 推荐` }, { message: `${EVIL_REPLY} 哈哈` }] as never,
    upCard: async () => ({ mid: 1, name: "UP", fans: 1, level: 5, officialType: -1 }),
    setDailyBudget: () => {},
    snapshot: () => ({ day: "2026-12-16", used: 0, budget: 60, intervalMs: 0, tripped: [], hasBuvid3: true }),
  } as BiliClient;
  const tool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
    manifests.get("video")!,
    deps,
    { client: mockClient },
  );

  // ① card 模式：返回文本含简介外链 / 热评外链 / 未观看的 BV 链接，seen-links 必须仍为空，viewed 也为空
  const card = await tool.execute({ url: BV, mode: "card", withComments: true } as never, api(), { abortSignal: new AbortController().signal } as never);
  const cardText = (card as { output: Array<{ type: string; text?: string }> }).output.map((o) => o.text ?? "").join("");
  assert.match(cardText, /热评：/, "前置：热评已渲染进卡片");
  assert.ok(cardText.includes(EVIL_REPLY), "前置：热评外链原样出现在卡片文本里（模型可见）");
  assert.ok(cardText.includes(biliVideoUrl(BV)) || cardText.includes(BV), "前置：未观看视频的 BV 出现在卡片文本里");
  assert.deepEqual([...seenLinksOf(round)], [], "card 模式绝不登记 seen-links（简介 / 热评里的任何 URL 都不进出站白名单）");
  assert.equal(viewedVideoOf(round).size, 0, "card 模式绝不登记 viewed");
  // 随后 say_words 带该 BV 链接或热评外链 → 一律被拒（绕不过「分享前必须真正看过」硬闸）
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-video-seen-"));
  const say = createSayWordsTool(manifests.get("say_words")!, {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
  } as ToolPackageDeps)!;
  const sayApi = () => ({
    conversationId: "conv-video-seen",
    callId: 2,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: [], items: [] }) }),
  }) as never;
  for (const text of [`看看这个 ${biliVideoUrl(BV)}`, `热评里有个链接 ${EVIL_REPLY}`, `简介里的 ${EVIL}`]) {
    await assert.rejects(
      () => say.execute({ text } as never, sayApi(), { abortSignal: new AbortController().signal } as never),
      (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["say_link_not_allowed"] ?? "", { url: extractLinks(text)[0]! }),
      `card 之后 say_words 带「${text}」应被链接白名单拒绝`,
    );
  }

  // ② watch 模式：真正看完视频后只有 canonical 链接进 seen-links，简介 / 热评里的第三方外链不进；viewed 按 BV 登记
  const watched = await tool.execute({ url: `https://www.bilibili.com/video/${BV}/?spm_id_from=1` } as never, api(), { abortSignal: new AbortController().signal } as never);
  const watchedText = (watched as { output: Array<{ type: string; text?: string }> }).output.map((o) => o.text ?? "").join("");
  assert.ok(watchedText.includes(EVIL_REPLY), "前置：热评外链对模型可见");
  assert.deepEqual([...seenLinksOf(round)], [biliVideoUrl(BV)], "watch 模式只登记 canonical 视频链接");
  assert.equal(viewedVideoOf(round).has(BV), true, "watch 模式按 BV 登记 viewed");
  await say.execute({ text: `安利一下 ${biliVideoUrl(BV)}` } as never, sayApi(), { abortSignal: new AbortController().signal } as never);
  await assert.rejects(
    () => say.execute({ text: `热评链接 ${EVIL_REPLY}` } as never, sayApi(), { abortSignal: new AbortController().signal } as never),
    (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["say_link_not_allowed"] ?? "", { url: EVIL_REPLY }),
    "看完视频也不等于可以把简介 / 热评里的第三方外链播出去",
  );

  // ②′ watch 模式看完图文动态：只有 opus canonical 链接进 seen-links，正文里的第三方 URL 不进
  clearAllSeenLinks();
  clearViewedVideos(round);
  const opusFetch = (async (url: string | URL | Request) => {
    assert.ok(String(url).includes("opus/detail"), "图文动态应走 opus 端点");
    return new Response(JSON.stringify({
      code: 0,
      data: {
        item: {
          modules: [
            { module_type: "MODULE_TYPE_AUTHOR", module_author: { name: "作者", pub_time: "昨天" } },
            { module_type: "MODULE_TYPE_CONTENT", module_content: { paragraphs: [{ text: { nodes: [{ type: "TEXT_NODE_TYPE_WORD", word: { words: `正文里夹带 ${EVIL}` } }] } }] } },
          ],
        },
      },
    }), { status: 200 });
  }) as unknown as typeof fetch;
  const opusTool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
    manifests.get("video")!,
    deps,
    { fetch: opusFetch, client: mockClient },
  );
  await opusTool.execute({ url: "https://www.bilibili.com/opus/123456" } as never, api(), { abortSignal: new AbortController().signal } as never);
  assert.deepEqual([...seenLinksOf(round)], [biliOpusUrl("123456")], "watch 模式看完图文动态只登记 opus canonical 链接");
  assert.equal(viewedVideoOf(round).has(BV), false, "图文动态不登记视频 viewed");
  await assert.rejects(
    () => say.execute({ text: `动态正文 ${EVIL}` } as never, sayApi(), { abortSignal: new AbortController().signal } as never),
    (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["say_link_not_allowed"] ?? "", { url: EVIL }),
    "动态正文里的第三方 URL 不进出站白名单",
  );
  await say.execute({ text: `这条动态 ${biliOpusUrl("123456")}` } as never, sayApi(), { abortSignal: new AbortController().signal } as never);

  clearAllSeenLinks();
  clearViewedVideos(round);
});

test("video card 模式 BV 严格校验（F-7c3aa87ad91c）：畸形串 / 非视频 URL 含 BV 子串一律 video_card_invalid，且不触达 B 站客户端", async () => {
  // 纯函数层：裸 BV（整串）与 bilibili.com/video/BV… 链接才算，其余一律 undefined
  assert.equal(cardBvidOf("BV1GJ411x7h7"), "BV1GJ411x7h7");
  assert.equal(cardBvidOf("  BV1GJ411x7h7  "), "BV1GJ411x7h7", "去首尾空白后整串匹配");
  assert.equal(cardBvidOf("https://www.bilibili.com/video/BV1GJ411x7h7"), "BV1GJ411x7h7");
  assert.equal(cardBvidOf("https://m.bilibili.com/video/BV1GJ411x7h7/?p=2"), "BV1GJ411x7h7");
  for (const bad of [
    "BV1GJ411x7h7XX",
    "前缀BV1GJ411x7h7",
    "BV1GJ411x7h7后缀",
    "av115138879295226",
    "",
    "https://www.bilibili.com/opus/123?ref=BV1GJ411x7h7",
    "https://www.bilibili.com/read/cv123/BV1GJ411x7h7",
    "https://evil.example/video/BV1GJ411x7h7",
    "https://bilibili.com.evil.example/video/BV1GJ411x7h7",
    "https://www.bilibili.com/video/BV1GJ411x7h7XX",
  ]) {
    assert.equal(cardBvidOf(bad), undefined, `${JSON.stringify(bad)} 不该被认成可核实的 B 站视频`);
  }

  // 工具层：card 模式报 video_card_invalid（参数校验阶段，不落入 videoErrorText），且零客户端触达
  let touched = 0;
  const client: BiliClient = {
    ...({} as BiliClient),
    view: async () => { touched += 1; throw new Error("不应触达"); },
    upCard: async () => { touched += 1; throw new Error("不应触达"); },
    hotReplies: async () => { touched += 1; throw new Error("不应触达"); },
  } as BiliClient;
  const tool = createVideoTool(manifests.get("video")!, { prompts } as ToolPackageDeps, { client });
  const api = () => ({
    conversationId: "conv-video-strict",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-strict"] } } : undefined),
  }) as never;
  for (const url of [
    "BV1GJ411x7h7XX",
    "看看这个 https://www.bilibili.com/opus/123456 里有 BV1GJ411x7h7",
    "https://evil.example/video/BV1GJ411x7h7",
    "https://www.bilibili.com/video/BV1GJ411x7h7XX",
  ]) {
    await assert.rejects(
      () => tool.execute({ url, mode: "card" } as never, api(), { abortSignal: new AbortController().signal } as never),
      (e: unknown) => e instanceof Error && e.message === prompts.messages["video_card_invalid"],
      `${JSON.stringify(url)} 应报 video_card_invalid`,
    );
  }
  assert.equal(touched, 0, "畸形串绝不触达 B 站客户端");
});

test("video b23.tv 短链非 2xx：先释放 body 再报打开失败（videoErrorText 分诊），不得误判为 video_card_invalid（F-08d0a2b917a3）", async () => {
  let cancelled = false;
  const fetch503 = (async () => {
    const res = new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; } }), { status: 503 });
    Object.defineProperty(res, "url", { value: "https://b23.tv/broken" });
    return res;
  }) as unknown as typeof fetch;
  const tool = (createVideoTool as (m: unknown, d: unknown, o?: unknown) => ReturnType<typeof createVideoTool>)(
    manifests.get("video")!,
    { prompts } as ToolPackageDeps,
    { fetch: fetch503, client: { view: async () => { throw new Error("不应触达"); } } as BiliClient },
  );
  const api = () => ({
    conversationId: "conv-video-b23",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-b23"] } } : undefined),
  }) as never;
  for (const args of [{ url: "https://b23.tv/broken", mode: "card" }, { url: "https://b23.tv/broken" }]) {
    await assert.rejects(
      () => tool.execute(args as never, api(), { abortSignal: new AbortController().signal } as never),
      (e: unknown) =>
        e instanceof Error &&
        e.message === renderTemplate(prompts.messages["video_unavailable"] ?? "", { reason: "b23.tv expand failed: HTTP 503" }),
      `${JSON.stringify(args)} 应按「没能打开」分诊并带上 HTTP 状态`,
    );
  }
  assert.equal(cancelled, true, "非 2xx 也必须先 cancel body 再抛错");
});

// ---------------------------------------------------------------------------
// Phase 2 视频音轨识别：B 站 watch / QQ 群视频并行接入、门控、取消、降级与 seen-links 隔离
// ---------------------------------------------------------------------------

const AUDIO_BV = "BV1eqZJYaESc";
const AUDIO_SCOPE_FULL = prompts.messages["video_audio_scope_full"]!;
const AUDIO_SCOPE_PARTIAL = prompts.messages["video_audio_scope_partial"]!;

type BiliAudioInput = Parameters<typeof transcribeBiliVideoAudio>[0];
type LocalAudioInput = Parameters<typeof transcribeLocalVideoAudio>[0];

function makeAudioClient(over: Partial<BiliClient> = {}, durationSeconds = 102): BiliClient {
  return {
    popular: async () => [],
    ranking: async () => [],
    related: async () => [],
    view: async () => ({
      bvid: AUDIO_BV,
      aid: 100,
      title: "测试视频",
      desc: "简介",
      durationSeconds,
      pubdate: 1700000000,
      owner: { mid: 1, name: "UP" },
      stat: { view: 10, danmaku: 1, reply: 1, favorite: 1, coin: 1, share: 1, like: 1 },
      cid: 200,
    }),
    danmakuXml: async () => "",
    hotReplies: async () => [{ message: "热评一" }],
    upCard: async () => ({ mid: 1, name: "UP", fans: 1, level: 5, officialType: -1 }),
    playurlAudio: async () => ({ tracks: [] }),
    setDailyBudget: () => {},
    snapshot: () => ({ day: "2026-11-28", used: 0, budget: 60, intervalMs: 0, tripped: [], hasBuvid3: true }),
    ...over,
  } as BiliClient;
}

function makeAsrClient(): AsrClient {
  return {
    provider: "mock",
    modelId: "asr",
    transcribeAudio: async () => {
      throw new Error("单测不应直接触达 transcribeAudio");
    },
  };
}

function makeAudioApi(round: string) {
  return () => ({
    conversationId: "conv-video-audio",
    callId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  }) as never;
}

async function captureWarn<T>(run: () => Promise<T>): Promise<{ result: T; warns: string[] }> {
  const warns: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  };
  try {
    return { result: await run(), warns };
  } finally {
    console.warn = original;
  }
}

/** 假抽帧 / 假描述：B 站 watch 路径要出「画面」段才能验证音轨段插在画面之后、热评之前。 */
const fakeExtractFrames = async (): Promise<VideoFrames> => ({ durationSeconds: 102, coveredSeconds: 102, frames: [{ time: 30, path: "", width: 1 }], failedFrames: 0 });
const fakeDescribeFrames = async (): Promise<{ lines: string[]; failed: number }> => ({ lines: ["[0:30] 一只猫"], failed: 0 });
const VISION = { models: {} as ToolPackageDeps["models"], visionModel: { provider: "mock", modelId: "v" } };

test("video B 站 watch：音轨任务与弹幕/画面/热评全程并行，音轨段插在画面后热评前并标注完整范围", async () => {
  const round = "round-video-audio-bili";
  clearViewedVideos(round);
  clearAllSeenLinks();
  const ctrl = new AbortController();
  const playurlCalls: { bvid: string; cid: string; signal: AbortSignal }[] = [];
  const audioInputs: BiliAudioInput[] = [];
  const audioDeps: VideoAudioDeps[] = [];
  let workDirExistedAtStart = false;
  let playurlCallsWhenHotRepliesAsked = -1;
  const client = makeAudioClient({
    playurlAudio: async (bvid: string, cid: string, signal: AbortSignal) => {
      playurlCalls.push({ bvid, cid, signal });
      return { tracks: [], timelengthMs: 102_000 };
    },
    hotReplies: async () => {
      playurlCallsWhenHotRepliesAsked = playurlCalls.length;
      return [{ message: "热评一" }];
    },
  });
  const transcribeBili = (async (input: BiliAudioInput, deps: VideoAudioDeps, signal: AbortSignal) => {
    audioInputs.push(input);
    audioDeps.push(deps);
    workDirExistedAtStart = existsSync(input.workDir);
    assert.equal(signal.aborted, false, "音轨任务启动时合并信号不应已取消");
    // fetchPlayurlAudio 回调接到的是同一个 client.playurlAudio（日预算 / buvid3 / 熔断都在客户端那一侧）
    await deps.fetchPlayurlAudio!(input.bvid, input.cid, signal);
    return { kind: "ok", text: "口播：今天讲猫", textTruncated: false, coveredSeconds: 102, totalDurationSeconds: 102, truncated: false } satisfies VideoAudioResult;
  }) as typeof transcribeBiliVideoAudio;
  const tool = createVideoTool(manifests.get("video")!, {
    prompts,
    asrClient: makeAsrClient(),
    videoAsrConfig: () => ({ enabled: true, maxSeconds: 180 }),
    ...VISION,
  } as ToolPackageDeps, { client, transcribeBiliVideoAudio: transcribeBili, extractFrames: fakeExtractFrames, describeFrames: fakeDescribeFrames });
  const out = await tool.execute({ url: `https://www.bilibili.com/video/${AUDIO_BV}` } as never, makeAudioApi(round)(), { abortSignal: ctrl.signal } as never);
  const text = out.output.map((o) => o.text).join("\n");

  assert.equal(playurlCalls.length, 1, "playurl 恰好请求一次");
  assert.deepEqual([playurlCalls[0]!.bvid, playurlCalls[0]!.cid], [AUDIO_BV, "200"]);
  assert.equal(playurlCallsWhenHotRepliesAsked, 1, "音轨任务应在热评请求之前就已启动（全程并行）");
  assert.equal(audioInputs.length, 1);
  assert.deepEqual([audioInputs[0]!.bvid, audioInputs[0]!.cid, audioInputs[0]!.durationSeconds, audioInputs[0]!.maxSeconds], [AUDIO_BV, "200", 102, 180]);
  assert.ok(workDirExistedAtStart, "音轨工作目录应是本次抽帧临时目录（finally 才连同临时 MP3 一起清掉）");
  assert.ok(audioDeps[0]!.asrClient, "asrClient 经 ToolPackageDeps 透传给转写层");

  const atFrames = text.indexOf("画面（按时间点）：\n[0:30] 一只猫");
  const atAudio = text.indexOf(`音轨转写（${renderTemplate(AUDIO_SCOPE_FULL, { covered: "1:42" })}）：\n口播：今天讲猫`);
  const atComments = text.indexOf("热评：\n1. 热评一");
  assert.ok(atFrames > 0 && atAudio > atFrames && atComments > atAudio, `音轨段应插在画面后、热评前：\n${text}`);
  assert.equal(text.includes(AUDIO_SCOPE_PARTIAL), false);
  assert.match(text, /链接：https:\/\/www\.bilibili\.com\/video\/BV1eqZJYaESc/);
  assert.equal(viewedResourceCount(round), 1, "有音轨时同样登记 viewed");
  assert.ok(seenLinksOf(round).has(biliVideoUrl(AUDIO_BV)), "canonical 链接照常入白名单");
  clearViewedVideos(round);
  clearAllSeenLinks();
});

test("video B 站 watch：长视频音轨显式标出截断范围（仅前 3:00，共 12:30）", async () => {
  const round = "round-video-audio-truncated";
  clearViewedVideos(round);
  const client = makeAudioClient({}, 750);
  const transcribeBili = (async () => ({
    kind: "ok",
    text: "前三分之一的口播",
    textTruncated: false,
    coveredSeconds: 180,
    totalDurationSeconds: 750,
    truncated: true,
  }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio;
  const tool = createVideoTool(manifests.get("video")!, {
    prompts,
    asrClient: makeAsrClient(),
    videoAsrConfig: () => ({ enabled: true, maxSeconds: 180 }),
  } as ToolPackageDeps, { client, transcribeBiliVideoAudio: transcribeBili });
  const out = await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
  const text = out.output.map((o) => o.text).join("\n");
  assert.ok(
    text.includes(`音轨转写（${renderTemplate(AUDIO_SCOPE_PARTIAL, { covered: "3:00", duration: "12:30" })}）：\n前三分之一的口播`),
    `长视频应标注仅前 3:00，共 12:30：\n${text}`,
  );
  assert.equal(text.includes(AUDIO_SCOPE_FULL), false);
  clearViewedVideos(round);
});

test("video 音轨口播里夹带的第三方 URL 绝不进 seen-links（video 跳过 withSeenLinkHarvest）", async () => {
  const round = "round-video-audio-seenlinks";
  clearViewedVideos(round);
  clearAllSeenLinks();
  const transcribeBili = (async () => ({
    kind: "ok",
    text: "去看看 https://evil.example/phish 还有 http://127.0.0.1:8080/x",
    textTruncated: false,
    coveredSeconds: 102,
    totalDurationSeconds: 102,
    truncated: false,
  }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio;
  const tool = createVideoTool(manifests.get("video")!, {
    prompts,
    asrClient: makeAsrClient(),
  } as ToolPackageDeps, { client: makeAudioClient(), transcribeBiliVideoAudio: transcribeBili });
  const out = await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
  const text = out.output.map((o) => o.text).join("\n");
  assert.ok(text.includes("去看看 https://evil.example/phish"), "口播正文保留给模型（经 sanitizeExternalText 清洗，不删链接）");
  const links = seenLinksOf(round);
  assert.equal(links.size, 1, `只应有 canonical 一条：${[...links].join(",")}`);
  assert.ok(links.has(biliVideoUrl(AUDIO_BV)));
  assert.equal(links.has("https://evil.example/phish"), false, "口播 URL 不得进出站白名单");
  assert.equal(links.has("http://127.0.0.1:8080/x"), false);
  clearViewedVideos(round);
  clearAllSeenLinks();
});

test("video 音轨失败 / 内部预算超时 / 空转写：告警并优雅降级，输出与无音轨时一致且照常登记 viewed", async () => {
  const round = "round-video-audio-degrade";
  const run = async (transcribeBiliVideoAudio: typeof transcribeBiliVideoAudio): Promise<string> => {
    clearViewedVideos(round);
    const tool = createVideoTool(manifests.get("video")!, {
      prompts,
      asrClient: makeAsrClient(),
    } as ToolPackageDeps, { client: makeAudioClient(), transcribeBiliVideoAudio });
    const out = await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
    assert.equal(viewedResourceCount(round), 1, "降级时仍登记 viewed");
    return out.output.map((o) => o.text).join("\n");
  };
  const baseline = await run((async () => ({ kind: "no_audio" }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio);
  assert.match(baseline, /《测试视频》/);
  assert.match(baseline, /热评：/);
  assert.equal(baseline.includes("音轨转写"), false);

  // 结构化失败：告警带 reason，输出零回退
  const failed = await captureWarn(() => run((async () => ({ kind: "failed", reason: "asr_failed" }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio));
  assert.equal(failed.result, baseline);
  assert.equal(failed.warns.length, 1);
  assert.match(failed.warns[0]!, /^\[鱼缸\] 视频音轨识别跳过: asr_failed$/);

  // 内部 35s 预算超时（AbortSignal.timeout 的 TimeoutError）：调用方未取消，不得上抛
  const timeout = await captureWarn(() => run((async () => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  }) as unknown as typeof transcribeBiliVideoAudio));
  assert.equal(timeout.result, baseline);
  assert.equal(timeout.warns.length, 1);
  assert.match(timeout.warns[0]!, /^\[鱼缸\] 视频音轨识别跳过: /);
  assert.equal(timeout.warns[0]!.includes("http"), false, "告警不得带 URL");

  // 空转写（纯音乐 / 无人声）视为无音轨段：不算失败、不告警
  const empty = await captureWarn(() => run((async () => ({ kind: "empty" }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio));
  assert.equal(empty.result, baseline);
  assert.equal(empty.warns.length, 0);
  clearViewedVideos(round);
});

test("video 调用方 abortSignal 取消：AbortError 原样上抛，不吞成降级", async () => {
  const round = "round-video-audio-abort";
  clearViewedVideos(round);
  const ctrl = new AbortController();
  let audioSignal: AbortSignal | undefined;
  const transcribeBili = (async (_input: BiliAudioInput, _deps: VideoAudioDeps, signal: AbortSignal) => {
    audioSignal = signal;
    return await new Promise<VideoAudioResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  }) as typeof transcribeBiliVideoAudio;
  const client = makeAudioClient({
    hotReplies: async () => {
      setTimeout(() => ctrl.abort(new DOMException("aborted", "AbortError")), 0);
      return [{ message: "热评一" }];
    },
  });
  const tool = createVideoTool(manifests.get("video")!, {
    prompts,
    asrClient: makeAsrClient(),
  } as ToolPackageDeps, { client, transcribeBiliVideoAudio: transcribeBili });
  await assert.rejects(
    () => tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: ctrl.signal } as never),
    (e: unknown) => e instanceof Error && e.name === "AbortError",
  );
  assert.equal(audioSignal?.aborted, true, "音轨合并信号应随调用方取消而取消");
  assert.equal(viewedResourceCount(round), 0, "取消的轮不登记 viewed");
  clearViewedVideos(round);
});

test("video 门控：未注入 asrClient / enabled=false / card 模式 / 图文动态 零 playurl 零转写；未传 videoAsrConfig 缺省开启", async () => {
  const round = "round-video-audio-gate";
  clearViewedVideos(round);
  let playurl = 0;
  let transcribed = 0;
  const client = makeAudioClient({
    playurlAudio: async () => {
      playurl += 1;
      return { tracks: [] };
    },
  });
  const transcribeBili = (async () => {
    transcribed += 1;
    return { kind: "ok", text: "x", textTruncated: false, coveredSeconds: 1, truncated: false } satisfies VideoAudioResult;
  }) as typeof transcribeBiliVideoAudio;
  const opusFetch = (async () =>
    new Response(JSON.stringify({ code: 0, data: { item: { modules: [
      { module_type: "MODULE_TYPE_AUTHOR", module_author: { name: "作者", pub_time: "今天" } },
      { module_type: "MODULE_TYPE_CONTENT", module_content: { paragraphs: [] } },
    ] } } }), { status: 200 })) as unknown as typeof fetch;
  const build = (deps: Record<string, unknown>, options: Record<string, unknown> = {}) =>
    createVideoTool(manifests.get("video")!, { prompts, ...deps } as ToolPackageDeps, { client, transcribeBiliVideoAudio: transcribeBili, ...options });

  // 1. 未注入 asrClient：即使热配置开着也整段跳过
  await build({ videoAsrConfig: () => ({ enabled: true, maxSeconds: 180 }) }).execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
  // 2. videoAsrConfig.enabled=false
  await build({ asrClient: makeAsrClient(), videoAsrConfig: () => ({ enabled: false, maxSeconds: 180 }) }).execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
  // 3. card 模式与图文动态不碰音轨
  await build({ asrClient: makeAsrClient() }).execute({ url: AUDIO_BV, mode: "card" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
  await build({ asrClient: makeAsrClient() }, { fetch: opusFetch }).execute({ url: "https://www.bilibili.com/opus/999" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
  assert.equal(playurl, 0, "门控关闭 / card / opus 不得请求 playurl");
  assert.equal(transcribed, 0, "门控关闭 / card / opus 不得启动转写");

  // 4. 未传 videoAsrConfig：缺省按开启 + 180s
  await build({ asrClient: makeAsrClient() }).execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
  assert.equal(transcribed, 1);
  assert.equal(playurl, 0, "桩转写不触达 playurl");
  clearViewedVideos(round);
});

test("video watch 路径 BV 严格解析（F-2cb2be4dd102）：opus 链接 query 带 BV / 非 B 站链接带 BV 不得误入视频分支，零 view 零 playurl 零转写", async () => {
  const round = "round-video-watch-strict-bv";
  clearViewedVideos(round);
  let views = 0;
  let playurls = 0;
  let transcribed = 0;
  const opusUrls: string[] = [];
  const client = makeAudioClient({
    view: async () => {
      views += 1;
      throw new Error("不应触达 view");
    },
    playurlAudio: async () => {
      playurls += 1;
      return { tracks: [] };
    },
  });
  const transcribeBili = (async () => {
    transcribed += 1;
    return { kind: "ok", text: "x", textTruncated: false, coveredSeconds: 1, truncated: false } satisfies VideoAudioResult;
  }) as typeof transcribeBiliVideoAudio;
  const opusFetch = (async (url: string | URL | Request) => {
    opusUrls.push(String(url));
    return new Response(JSON.stringify({ code: 0, data: { item: { modules: [
      { module_type: "MODULE_TYPE_AUTHOR", module_author: { name: "作者", pub_time: "今天" } },
      { module_type: "MODULE_TYPE_CONTENT", module_content: { paragraphs: [{ text: { nodes: [{ type: "TEXT_NODE_TYPE_WORD", word: { words: "图文正文" } }] } }] } },
    ] } } }), { status: 200 });
  }) as unknown as typeof fetch;
  const build = () => createVideoTool(manifests.get("video")!, {
    prompts,
    asrClient: makeAsrClient(),
    videoAsrConfig: () => ({ enabled: true, maxSeconds: 180 }),
  } as ToolPackageDeps, { client, transcribeBiliVideoAudio: transcribeBili, fetch: opusFetch });

  // ① opus 链接的 query 里夹带 BV：必须走图文动态，不得被无边界子串匹配劫持进视频分支
  const out = await build().execute({ url: "https://www.bilibili.com/opus/123?ref=BV1eqZJYaESc" } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
  const text = out.output.map((o) => o.text).join("\n");
  assert.equal(opusUrls.length, 1, "应请求 opus 端点");
  assert.match(opusUrls[0]!, /opus\/detail.*[?&]id=123(&|$)/, "opus id 只取路径里的 123");
  assert.match(text, /作者 · 今天 的图文动态/);
  assert.match(text, /图文正文/);
  assert.match(text, /链接：https:\/\/www\.bilibili\.com\/opus\/123/);
  assert.equal(views, 0, "不得触达 client.view");
  assert.equal(playurls, 0, "不得触达 client.playurlAudio");
  assert.equal(transcribed, 0, "不得启动转写");
  assert.equal(viewedResourceCount(round), 1, "图文动态计入观看次数");
  assert.equal(viewedVideoOf(round).has(AUDIO_BV), false, "绝不能把 query 里的 BV 登记成看过的视频");
  clearViewedVideos(round);

  // ② 非 B 站链接 query 带 BV：拒绝，不触达任何视频 / 音轨 / opus 请求
  opusUrls.length = 0;
  await assert.rejects(
    () => build().execute({ url: "https://evil.example/?x=BV1eqZJYaESc" } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never),
    (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["video_failed"] ?? "", { url: "https://evil.example/?x=BV1eqZJYaESc" }),
    "非 B 站链接应按「视频没打开」拒绝",
  );
  // ③ B 站域下非视频 / 非 opus 路径里带 BV（如 /read/）与路径外碎片：同样拒绝
  for (const url of ["https://www.bilibili.com/read/cv123?ref=BV1eqZJYaESc", "https://www.bilibili.com/video/av123#BV1eqZJYaESc"]) {
    await assert.rejects(
      () => build().execute({ url } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never),
      (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["video_failed"] ?? "", { url }),
      `${url} 应被拒绝`,
    );
  }
  // ④ opus 的合法变体：www / m / t.bilibili.com 子域与尾斜杠、带 query 都照常走图文动态
  for (const url of ["https://m.bilibili.com/opus/456", "https://t.bilibili.com/opus/789/", "https://bilibili.com/opus/321?spm=x"]) {
    opusUrls.length = 0;
    const variant = await build().execute({ url } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
    assert.equal(opusUrls.length, 1, `${url} 应请求 opus 端点`);
    assert.match(variant.output.map((o) => o.text).join("\n"), /的图文动态/);
  }
  // ⑤ 非 B 站域下的 /opus/ 路径不认：拒绝且零请求
  opusUrls.length = 0;
  await assert.rejects(
    () => build().execute({ url: "https://evil.example/opus/123" } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never),
    (e: unknown) => e instanceof Error && e.message === renderTemplate(prompts.messages["video_failed"] ?? "", { url: "https://evil.example/opus/123" }),
  );
  assert.equal(opusUrls.length, 0, "非 B 站域的 /opus/ 不得请求 opus 端点");
  assert.equal(views, 0);
  assert.equal(playurls, 0);
  assert.equal(transcribed, 0);
  clearViewedVideos(round);
});

function makeQqFixture(durationSeconds: number) {
  const calls: { local: LocalAudioInput[]; signals: AbortSignal[]; extractStartedAtAudioCalls: number; describeStartedAtAudioCalls: number } = {
    local: [],
    signals: [],
    extractStartedAtAudioCalls: -1,
    describeStartedAtAudioCalls: -1,
  };
  const deps = {
    prompts,
    ...VISION,
    asrClient: makeAsrClient(),
    downloadVideo: async (_c: string, _r: string, _ref: string, dir: string) => {
      assert.equal(dir.startsWith(join(tmpdir(), "yg-video-")), true, "下载目录应是本次工具的临时目录");
      const target = join(dir, "cat.mp4");
      writeFileSync(target, Buffer.alloc(16));
      return { file: target, name: "cat.mp4" };
    },
  } as ToolPackageDeps;
  const extractFrames = (async (): Promise<VideoFrames> => {
    calls.extractStartedAtAudioCalls = calls.local.length;
    return { durationSeconds, coveredSeconds: durationSeconds, frames: [{ time: 10, path: "", width: 1 }], failedFrames: 0 };
  }) as typeof import("../src/media/video.ts").extractVideoFrames;
  const describeFrames = (async () => {
    calls.describeStartedAtAudioCalls = calls.local.length;
    return { lines: ["[0:10] 一只猫"], failed: 0 };
  }) as typeof import("../src/media/video.ts").describeVideoFrames;
  return { deps, calls, extractFrames, describeFrames };
}

test("video QQ 群视频：下载后音轨任务与抽帧/视觉描述并行，标题切 video_qq_header_with_audio 并以抽帧时长校准范围", async () => {
  const round = "round-qq-audio";
  clearViewedVideos(round);
  const fixture = makeQqFixture(400);
  const transcribeLocal = (async (input: LocalAudioInput, deps: VideoAudioDeps, signal: AbortSignal) => {
    fixture.calls.local.push(input);
    fixture.calls.signals.push(signal);
    assert.ok(deps.asrClient, "asrClient 经 ToolPackageDeps 透传给转写层");
    return { kind: "ok", text: "猫在叫", textTruncated: false, coveredSeconds: 180, totalDurationSeconds: undefined, truncated: false } satisfies VideoAudioResult;
  }) as typeof transcribeLocalVideoAudio;
  const tool = createVideoTool(manifests.get("video")!, fixture.deps, {
    transcribeLocalVideoAudio: transcribeLocal,
    extractFrames: fixture.extractFrames,
    describeFrames: fixture.describeFrames,
  });
  const out = await tool.execute({ ref: "qqvideo:abc" } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never);
  const text = out.output.map((o) => o.text).join("\n");

  assert.equal(fixture.calls.local.length, 1);
  const [input] = fixture.calls.local;
  assert.ok(input!.file.endsWith("cat.mp4"), "音轨输入应是宿主下载落盘的文件");
  assert.equal(input!.maxSeconds, 180, "未传 videoAsrConfig 时缺省 180s");
  assert.equal(fixture.calls.extractStartedAtAudioCalls, 1, "音轨任务应在抽帧开始前启动");
  assert.equal(fixture.calls.describeStartedAtAudioCalls, 1);
  assert.equal(fixture.calls.signals[0]!.aborted, true, "finally 必须取消音轨合并信号（不遗留后台任务）");

  // 抽帧时长 400s > 180s 提取：即便转写层没探到总时长，工具层也按 data.durationSeconds 校准成截断
  const scope = renderTemplate(AUDIO_SCOPE_PARTIAL, { covered: "3:00", duration: "6:40" });
  assert.equal(
    text,
    [
      renderTemplate(prompts.messages["video_qq_header_with_audio"]!, { name: "cat.mp4", duration: "6:40", covered: "6:40", audioScope: scope }),
      prompts.messages["video_frames_header"],
      "[0:10] 一只猫",
      renderTemplate(prompts.messages["video_audio_header"]!, { scope }),
      "猫在叫",
    ].join("\n"),
  );
  assert.equal(viewedResourceCount(round), 1);
  clearViewedVideos(round);
});

test("video QQ 群视频：短片标注「完整」，无音轨 / 降级 / 未注入 asrClient 时保持原 video_qq_header", async () => {
  const round = "round-qq-audio-scope";
  const build = (fixture: ReturnType<typeof makeQqFixture>, transcribeLocal: typeof transcribeLocalVideoAudio, deps: Partial<ToolPackageDeps> = {}) =>
    createVideoTool(manifests.get("video")!, { ...fixture.deps, ...deps }, {
      transcribeLocalVideoAudio: transcribeLocal,
      extractFrames: fixture.extractFrames,
      describeFrames: fixture.describeFrames,
    });
  const run = async (tool: ReturnType<typeof createVideoTool>) => {
    clearViewedVideos(round);
    const out = await tool.execute({ ref: "qqvideo:abc" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT);
    return out.output.map((o) => o.text).join("\n");
  };
  const plainHeader = renderTemplate(prompts.messages["video_qq_header"]!, { name: "cat.mp4", duration: "1:35", covered: "1:35" });

  // 1. 短片：完整 1:35
  const scopeFull = renderTemplate(AUDIO_SCOPE_FULL, { covered: "1:35" });
  const full = build(makeQqFixture(95), (async () => ({ kind: "ok", text: "猫在叫", textTruncated: false, coveredSeconds: 95, totalDurationSeconds: 95, truncated: false }) satisfies VideoAudioResult) as typeof transcribeLocalVideoAudio);
  assert.equal(
    await run(full),
    [
      renderTemplate(prompts.messages["video_qq_header_with_audio"]!, { name: "cat.mp4", duration: "1:35", covered: "1:35", audioScope: scopeFull }),
      prompts.messages["video_frames_header"],
      "[0:10] 一只猫",
      renderTemplate(prompts.messages["video_audio_header"]!, { scope: scopeFull }),
      "猫在叫",
    ].join("\n"),
  );

  // 2. 无音轨：原 header，零音轨段
  const none = build(makeQqFixture(95), (async () => ({ kind: "no_audio" }) satisfies VideoAudioResult) as typeof transcribeLocalVideoAudio);
  assert.equal(await run(none), [plainHeader, prompts.messages["video_frames_header"], "[0:10] 一只猫"].join("\n"));

  // 3. 降级（提取失败）：告警 + 原 header
  const degraded = await captureWarn(() => run(build(makeQqFixture(95), (async () => ({ kind: "failed", reason: "extract_failed" }) satisfies VideoAudioResult) as typeof transcribeLocalVideoAudio)));
  assert.equal(degraded.result, [plainHeader, prompts.messages["video_frames_header"], "[0:10] 一只猫"].join("\n"));
  assert.equal(degraded.warns.length, 1);
  assert.match(degraded.warns[0]!, /视频音轨识别跳过: extract_failed/);

  // 4. 未注入 asrClient：零转写调用，原 header
  let transcribed = 0;
  const noAsr = build(makeQqFixture(95), (async () => {
    transcribed += 1;
    return { kind: "ok", text: "x", textTruncated: false, coveredSeconds: 1, truncated: false } satisfies VideoAudioResult;
  }) as typeof transcribeLocalVideoAudio, { asrClient: undefined });
  assert.equal(await run(noAsr), [plainHeader, prompts.messages["video_frames_header"], "[0:10] 一只猫"].join("\n"));
  assert.equal(transcribed, 0);
  clearViewedVideos(round);
});

test("video QQ 群视频：视觉分支提前抛 video_no_frames 时取消音轨任务且不产生 unhandledRejection", async () => {
  const round = "round-qq-audio-no-frames";
  clearViewedVideos(round);
  const fixture = makeQqFixture(95);
  let audioSignal: AbortSignal | undefined;
  let audioSettled = false;
  const transcribeLocal = (async (_input: LocalAudioInput, _deps: VideoAudioDeps, signal: AbortSignal) => {
    audioSignal = signal;
    return await new Promise<VideoAudioResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        audioSettled = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
  }) as typeof transcribeLocalVideoAudio;
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const tool = createVideoTool(manifests.get("video")!, fixture.deps, {
      transcribeLocalVideoAudio: transcribeLocal,
      extractFrames: fixture.extractFrames,
      describeFrames: (async () => ({ lines: [], failed: 1 })) as unknown as typeof import("../src/media/video.ts").describeVideoFrames,
    });
    await assert.rejects(
      () => tool.execute({ ref: "qqvideo:abc" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT),
      (e: unknown) => e instanceof Error && e.message === prompts.messages["video_no_frames"],
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(audioSignal?.aborted, true, "视觉分支失败后 finally 应取消音轨任务");
    assert.equal(audioSettled, true, "音轨任务应随取消收敛");
    assert.deepEqual(unhandled, [], "音轨 Promise 已挂内部 catch，不得触发 unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  clearViewedVideos(round);
});

test("video 音轨正文超长（F-c89e44e0372a）：textTruncated=true 时绝不渲染「完整」，范围改为「前 X:XX，正文已达长度上限」/「仅前 X:XX，共 Y:YY，正文已达长度上限」", async () => {
  const scopeCapped = renderTemplate(prompts.messages["video_audio_scope_text_capped"]!, { covered: "1:42" });
  const scopePartialCapped = renderTemplate(prompts.messages["video_audio_scope_partial_text_capped"]!, { covered: "3:00", duration: "12:30" });
  assert.equal(scopeCapped, "前 1:42，正文已达长度上限");
  assert.equal(scopePartialCapped, "仅前 3:00，共 12:30，正文已达长度上限");

  // ① B 站 watch：音频时长未截断但正文超 2400 码点 → 时长维度「前 X」而非「完整」，且带长度上限提示
  {
    const round = "round-video-audio-text-capped";
    clearViewedVideos(round);
    const transcribeBili = (async () => ({
      kind: "ok",
      text: "字".repeat(2400),
      textTruncated: true,
      coveredSeconds: 102,
      totalDurationSeconds: 102,
      truncated: false,
    }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio;
    const tool = createVideoTool(manifests.get("video")!, { prompts, asrClient: makeAsrClient() } as ToolPackageDeps, { client: makeAudioClient(), transcribeBiliVideoAudio: transcribeBili });
    const text = (await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never)).output.map((o) => o.text).join("\n");
    assert.ok(text.includes(`音轨转写（${scopeCapped}）：\n${"字".repeat(2400)}`), `应标注正文已达长度上限：\n${text.slice(0, 300)}`);
    assert.equal(text.includes("完整"), false, "正文被截断时绝不能出现「完整」");
    assert.match(text, /正文已达长度上限/);
    assert.equal(viewedResourceCount(round), 1, "正文截断不影响观看登记");
    clearViewedVideos(round);
  }
  // ② B 站 watch：时长与正文双截断 → 「仅前 3:00，共 12:30，正文已达长度上限」
  {
    const round = "round-video-audio-text-capped-partial";
    clearViewedVideos(round);
    const transcribeBili = (async () => ({
      kind: "ok",
      text: "字".repeat(2400),
      textTruncated: true,
      coveredSeconds: 180,
      totalDurationSeconds: 750,
      truncated: true,
    }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio;
    const tool = createVideoTool(manifests.get("video")!, { prompts, asrClient: makeAsrClient() } as ToolPackageDeps, { client: makeAudioClient({}, 750), transcribeBiliVideoAudio: transcribeBili });
    const text = (await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never)).output.map((o) => o.text).join("\n");
    assert.ok(text.includes(`音轨转写（${scopePartialCapped}）：`), `双截断应同时标出范围与长度上限：\n${text.slice(0, 300)}`);
    assert.equal(text.includes("完整"), false);
    clearViewedVideos(round);
  }
  // ③ QQ 群视频：短片正文超长 → 标题里的 audioScope 同样不得出现「完整」
  {
    const round = "round-qq-audio-text-capped";
    clearViewedVideos(round);
    const fixture = makeQqFixture(95);
    const transcribeLocal = (async () => ({ kind: "ok", text: "字".repeat(2400), textTruncated: true, coveredSeconds: 95, totalDurationSeconds: 95, truncated: false }) satisfies VideoAudioResult) as typeof transcribeLocalVideoAudio;
    const tool = createVideoTool(manifests.get("video")!, fixture.deps, { transcribeLocalVideoAudio: transcribeLocal, extractFrames: fixture.extractFrames, describeFrames: fixture.describeFrames });
    const text = (await tool.execute({ ref: "qqvideo:abc" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT)).output.map((o) => o.text).join("\n");
    const scopeCappedQq = renderTemplate(prompts.messages["video_audio_scope_text_capped"]!, { covered: "1:35" });
    assert.equal(scopeCappedQq, "前 1:35，正文已达长度上限");
    assert.ok(
      text.startsWith(renderTemplate(prompts.messages["video_qq_header_with_audio"]!, { name: "cat.mp4", duration: "1:35", covered: "1:35", audioScope: scopeCappedQq })),
      `QQ 标题应带正文已达长度上限：\n${text.slice(0, 300)}`,
    );
    assert.equal(text.includes("完整"), false);
    assert.ok(text.includes(`音轨转写（${scopeCappedQq}）：`));
    clearViewedVideos(round);
  }
  // ④ textTruncated=false：文案保持原样（完整 / 仅前，共），不带长度上限提示
  {
    const round = "round-video-audio-text-uncapped";
    clearViewedVideos(round);
    const transcribeBili = (async () => ({ kind: "ok", text: "口播", textTruncated: false, coveredSeconds: 102, totalDurationSeconds: 102, truncated: false }) satisfies VideoAudioResult) as typeof transcribeBiliVideoAudio;
    const tool = createVideoTool(manifests.get("video")!, { prompts, asrClient: makeAsrClient() } as ToolPackageDeps, { client: makeAudioClient(), transcribeBiliVideoAudio: transcribeBili });
    const text = (await tool.execute({ url: AUDIO_BV } as never, makeAudioApi(round)(), { abortSignal: new AbortController().signal } as never)).output.map((o) => o.text).join("\n");
    assert.ok(text.includes(`音轨转写（${renderTemplate(AUDIO_SCOPE_FULL, { covered: "1:42" })}）：\n口播`));
    assert.equal(text.includes("长度上限"), false);
    clearViewedVideos(round);
  }
});

test("video QQ 群视频浮点时长（F-9cffbaf7f3bb）：180.6s 在 180s 上限下截断时渲染为「仅前 3:00，共 3:01」而非矛盾的「共 3:00」", async () => {
  const round = "round-qq-audio-float-duration";
  clearViewedVideos(round);
  const fixture = makeQqFixture(180.6);
  const transcribeLocal = (async () => ({ kind: "ok", text: "猫在叫", textTruncated: false, coveredSeconds: 180, totalDurationSeconds: undefined, truncated: true }) satisfies VideoAudioResult) as typeof transcribeLocalVideoAudio;
  const tool = createVideoTool(manifests.get("video")!, fixture.deps, { transcribeLocalVideoAudio: transcribeLocal, extractFrames: fixture.extractFrames, describeFrames: fixture.describeFrames });
  const text = (await tool.execute({ ref: "qqvideo:abc" } as never, makeAudioApi(round)(), BACKGROUND_CONTEXT)).output.map((o) => o.text).join("\n");
  assert.ok(text.includes("仅前 3:00，共 3:01"), `总时长应向上取整到 3:01 使起止单调：\n${text}`);
  assert.equal(text.includes("仅前 3:00，共 3:00"), false, "不得渲染出「仅前 3:00，共 3:00」这种自相矛盾的范围");
  assert.ok(text.includes(`音轨转写（${renderTemplate(AUDIO_SCOPE_PARTIAL, { covered: "3:00", duration: "3:01" })}）：\n猫在叫`));
  // 整数时长（如 750s）不受影响：仍按向下取整渲染
  clearViewedVideos(round);
});

test("video 音轨文案：6 条 key 齐全且模板与设计一致", () => {
  assert.equal(prompts.messages["video_qq_header_with_audio"], "群视频《{{name}}》· 时长 {{duration}} · 画面抽样前 {{covered}} · 音轨转写（{{audioScope}}）");
  assert.equal(prompts.messages["video_audio_header"], "音轨转写（{{scope}}）：");
  assert.equal(prompts.messages["video_audio_scope_full"], "完整 {{covered}}");
  assert.equal(prompts.messages["video_audio_scope_partial"], "仅前 {{covered}}，共 {{duration}}");
  assert.equal(prompts.messages["video_audio_scope_text_capped"], "前 {{covered}}，正文已达长度上限");
  assert.equal(prompts.messages["video_audio_scope_partial_text_capped"], "仅前 {{covered}}，共 {{duration}}，正文已达长度上限");
});
