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
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { biliOpusUrl, biliVideoBvidOfUrl, biliVideoUrl, bvidOfUrl } from "../src/external/video-links.ts";
import { clearViewedVideos, recordViewedVideo, viewedResourceCount, viewedVideoOf } from "../src/external/video-browse.ts";
import type { BiliClient } from "../src/external/bili-client.ts";
import { viewedVideoTitleOf } from "../src/external/video-pool.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { clearAllSeenLinks, extractLinks, recordSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { shouldSendWorkingReceipt } from "../src/working-receipt.ts";
import { createVideoTool } from "../src/tools/video/tool.ts";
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
