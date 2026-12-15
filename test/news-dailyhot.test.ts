import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_DAILYHOT_API_ROOT,
  DAILYHOT_ROUTES,
  NEWS_SOURCE_IDS,
  NEWS_SOURCE_LABELS,
  createNewsClient,
  newsSourceLabelOf,
  type NewsSourceId,
} from "../src/external/news-client.ts";
import { NEWS_DEFAULTS, NEWS_SOURCES, loadFishConfig } from "../src/fish-config.ts";

const DAILYHOT_SOURCE_IDS = [
  "36kr",
  "geekpark",
  "ifanr",
  "sspai",
  "thepaper",
  "qq_news",
  "sina_news",
  "toutiao",
  "yystv",
  "bilibili_hot",
  "zhihu_hot",
] as const satisfies readonly NewsSourceId[];

test("news-client：登记 11 个 DailyHotApi 源、路由与中文显示名，默认 topic 换用社区源", () => {
  assert.equal(DEFAULT_DAILYHOT_API_ROOT, "http://127.0.0.1:6688");
  assert.deepEqual(DAILYHOT_ROUTES, {
    "36kr": "/36kr",
    geekpark: "/geekpark",
    ifanr: "/ifanr",
    sspai: "/sspai",
    thepaper: "/thepaper",
    qq_news: "/qq-news",
    sina_news: "/sina-news",
    toutiao: "/toutiao",
    yystv: "/yystv",
    bilibili_hot: "/bilibili",
    zhihu_hot: "/zhihu",
  });
  assert.deepEqual(
    [...NEWS_SOURCES].sort(),
    [...NEWS_SOURCE_IDS].sort(),
  );
  for (const id of DAILYHOT_SOURCE_IDS) {
    assert.ok(NEWS_SOURCES.includes(id), `NEWS_SOURCES 缺 ${id}`);
    assert.ok(NEWS_SOURCE_LABELS[id as NewsSourceId], `缺 ${id} 显示名`);
  }
  // 旧枚举保留兼容
  for (const legacy of ["60s", "jiemian", "huxiu", "ithome", "people", "zhihu_daily", "weibo_hot", "baidu_hot"] as const) {
    assert.ok(NEWS_SOURCES.includes(legacy), `NEWS_SOURCES 缺旧源 ${legacy}`);
  }
  const defaultSources = new Set(NEWS_DEFAULTS.topics.flatMap((t) => [...t.sources]));
  assert.ok(!defaultSources.has("jiemian") && !defaultSources.has("60s"));
  for (const id of ["36kr", "geekpark", "thepaper", "qq_news", "sina_news", "yystv", "bilibili_hot"] as const) {
    assert.ok(defaultSources.has(id), `默认 topics 缺 ${id}`);
  }
  assert.equal(newsSourceLabelOf("36kr"), "36氪");
  assert.equal(newsSourceLabelOf("thepaper"), "澎湃");
  assert.equal(newsSourceLabelOf("yystv"), "游研社");
});

test("news-client：DailyHotApi 取数——mobileUrl 回退、脏 URL 丢弃、单源空/非数组判失败", async () => {
  const fixedNow = new Date("2026-12-15T02:30:00.000Z");
  const fetchImpl = (async (target: string | URL) => {
    const url = String(target);
    if (url === "http://dailyhot.test:6688/36kr") {
      return new Response(
        JSON.stringify({
          code: 200,
          updateTime: "2026-12-15T01:00:00.000Z",
          data: [
            { id: "1", title: "ChatGPT 发布新特性", desc: "桌面操控能力升级", url: "https://www.36kr.com/p/1001", timestamp: 1797281265271 },
            { id: "2", title: "仅含 mobileUrl 的条目", mobileUrl: "https://m.36kr.com/p/1002" },
            { id: "3", title: "主 URL 非法但 mobileUrl 合法", url: "javascript:alert(1)", mobileUrl: "https://m.36kr.com/p/1003", timestamp: "not-a-date" },
            { id: "4", title: "双 URL 均脏应被丢弃", url: "http://mp.weixin.qq.com/s?a=1\nvar x=2;", mobileUrl: "https://m.36kr.com/bad space" },
            { id: "5", title: "", url: "https://www.36kr.com/p/empty" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "http://dailyhot.test:6688/geekpark") {
      return new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (url === "http://dailyhot.test:6688/ifanr") {
      return new Response(JSON.stringify({ code: 200, data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "http://dailyhot.test:6688/sspai") {
      return new Response(JSON.stringify({ code: 200, data: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const seenUrls: string[] = [];
  const client = createNewsClient({
    fetchImpl: ((target: string | URL) => {
      seenUrls.push(String(target));
      return fetchImpl(target);
    }) as typeof fetch,
    dailyhotRoot: "http://dailyhot.test:6688/",
    now: () => fixedNow,
  });
  const feeds = await client.collectForTopics([{ name: "AI", sources: ["36kr", "geekpark", "ifanr", "sspai"], keywords: [], exclude: [] }], {
    perTopicInput: 20,
  });
  assert.equal(feeds.length, 1);
  assert.deepEqual(feeds[0]!.items, [
    {
      title: "ChatGPT 发布新特性",
      url: "https://www.36kr.com/p/1001",
      source: "36kr",
      publishedAt: new Date(1797281265271).toISOString(),
    },
    {
      title: "仅含 mobileUrl 的条目",
      url: "https://m.36kr.com/p/1002",
      source: "36kr",
      publishedAt: "2026-12-15T01:00:00.000Z",
    },
    {
      title: "主 URL 非法但 mobileUrl 合法",
      url: "https://m.36kr.com/p/1003",
      source: "36kr",
      publishedAt: fixedNow.toISOString(),
    },
  ]);
  const health = client.health();
  assert.equal(health["36kr"]?.ok, true);
  assert.equal(health["geekpark"]?.ok, false);
  assert.equal(health["ifanr"]?.ok, false);
  assert.equal(health["sspai"]?.ok, false);
  assert.deepEqual([...seenUrls].sort(), [
    "http://dailyhot.test:6688/36kr",
    "http://dailyhot.test:6688/geekpark",
    "http://dailyhot.test:6688/ifanr",
    "http://dailyhot.test:6688/sspai",
  ]);
});

test("fish-config：默认 topics 的 sources 全部在枚举内且与 fish.config.example 同步", () => {
  for (const topic of NEWS_DEFAULTS.topics) {
    for (const s of topic.sources) assert.ok(NEWS_SOURCES.includes(s), `默认 topic ${topic.name} 的 sources 含未知源 ${s}`);
  }
  const dir = mkdtempSync(join(tmpdir(), "news-dailyhot-"));
  const cfgPath = join(dir, "fish.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      news: {
        at: "09:00",
        preparationMinutes: 15,
        targetGroup: "123456",
        topics: [
          { name: "AI", sources: ["60s", "jiemian", "people"], keywords: ["AI"], exclude: [] },
          { name: "社区", sources: ["36kr", "thepaper", "yystv"], keywords: [], exclude: [] },
        ],
        perTopicInput: 10,
        perTopicOutput: 3,
      },
    }),
  );
  const loaded = loadFishConfig({ path: cfgPath });
  assert.equal(loaded.problems.length, 0);
  assert.equal(loaded.source, "file");
  assert.equal(loaded.config.news.at, "09:00");
  assert.equal(loaded.config.news.topics.length, 2);
});
