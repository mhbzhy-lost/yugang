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
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { biliOpusUrl, biliVideoBvidOfUrl, biliVideoUrl, bvidOfUrl } from "../src/external/video-links.ts";
import { clearViewedVideos, recordViewedVideo, viewedResourceCount, viewedVideoOf } from "../src/external/video-browse.ts";
import type { BiliClient } from "../src/external/bili-client.ts";
import { viewedVideoTitleOf } from "../src/external/video-pool.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { clearAllSeenLinks, extractLinks, recordSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { shouldSendWorkingReceipt } from "../src/working-receipt.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { cardBvidOf, createVideoTool } from "../src/tools/video/tool.ts";
import { buildBiliVideoReport, createBiliVideoTool } from "../src/tools/bili_video/tool.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { DISABLED_TOOL_PACKAGES, mergeToolMessages } from "../src/tools/loader.ts";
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

test("bili_video：透传 signal 到 BiliClient", async () => {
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

  await (buildBiliVideoReport as (c: BiliClient, a: unknown, s?: AbortSignal) => Promise<string>)(
    mockClient,
    { bvid: "BV1eqZJYaESc", withComments: true, withDanmaku: true },
    ctrl.signal,
  );
  assert.deepEqual(seenSignals, [ctrl.signal, ctrl.signal, ctrl.signal, ctrl.signal]);
  void createBiliVideoTool;
});

test("video card 核实模式：卡片不登记 viewed / 不计观看额度，ref / watch+选项 / 非 BV 链接明确报错，bili_video 停用", async () => {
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

  // 7. bili_video 退出主鱼工具面（目录与内核保留，card 模式复用 buildBiliVideoReport）
  assert.equal(DISABLED_TOOL_PACKAGES.has("bili_video"), true);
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
        e.message === renderTemplate(prompts.messages["video_unavailable"] ?? "", { reason: "B站短链展开失败：HTTP 503" }),
      `${JSON.stringify(args)} 应按「没能打开」分诊并带上 HTTP 状态`,
    );
  }
  assert.equal(cancelled, true, "非 2xx 也必须先 cancel body 再抛错");
});
