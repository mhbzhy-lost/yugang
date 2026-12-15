import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_60S_API_ROOT,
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

test("news-client：api60sRoot / dailyhotRoot 先 trim 再剥尾斜杠；入参或环境变量为空串/纯空白时回退缺省根地址", async () => {
  const fixedNow = new Date("2026-12-15T02:30:00.000Z");
  const seen: string[] = [];
  const fetchImpl = (async (target: string | URL) => {
    const url = String(target);
    seen.push(url);
    const body = url.endsWith("/v2/60s")
      ? { code: 200, data: { link: "https://example.com/60s/day", created_at: "2026-12-15", news: ["标题一"] } }
      : { code: 200, updateTime: "2026-12-15T01:00:00.000Z", data: [{ title: "标题一", url: "https://example.com/36kr" }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  // 1. 显式入参：首尾空白 + 尾斜杠 → 先 trim 再剥尾斜杠
  const explicit = createNewsClient({
    api60sRoot: "  http://sixty.test:4399/ \n",
    dailyhotRoot: "\thttp://dailyhot.test:6688// ",
    fetchImpl,
    now: () => fixedNow,
  });
  await explicit.fetchSource("60s");
  await explicit.fetchSource("36kr");
  assert.deepEqual(seen, ["http://sixty.test:4399/v2/60s", "http://dailyhot.test:6688/36kr"]);

  // 2. 入参纯空白 → 落到环境变量；环境变量纯空白 → 回退缺省根地址（环境变量首尾空白同样先 trim）
  const savedSixty = process.env["SIXTY_BASE_URL"];
  const savedDailyhot = process.env["DAILYHOT_BASE_URL"];
  process.env["SIXTY_BASE_URL"] = "   ";
  process.env["DAILYHOT_BASE_URL"] = " http://dailyhot.test:6688/ ";
  try {
    seen.length = 0;
    const viaEnv = createNewsClient({ api60sRoot: "", dailyhotRoot: "  ", fetchImpl, now: () => fixedNow });
    await viaEnv.fetchSource("60s");
    await viaEnv.fetchSource("36kr");
    assert.deepEqual(seen, [`${DEFAULT_60S_API_ROOT}/v2/60s`, "http://dailyhot.test:6688/36kr"]);
  } finally {
    if (savedSixty === undefined) delete process.env["SIXTY_BASE_URL"];
    else process.env["SIXTY_BASE_URL"] = savedSixty;
    if (savedDailyhot === undefined) delete process.env["DAILYHOT_BASE_URL"];
    else process.env["DAILYHOT_BASE_URL"] = savedDailyhot;
  }
});

test("news-client：60s / 热榜 / 知乎日报 主链非法时回退合法备用链，不被脏主链短路；全部合法时优先级不变", async () => {
  const fixedNow = new Date("2026-12-15T02:30:00.000Z");
  const ZHIHU_API = "https://zhihu.test/api/4/news/latest";
  const fetchImpl = (async (target: string | URL) => {
    const url = String(target);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "http://sixty.test:4399/v2/60s") {
      return json({
        code: 200,
        data: {
          link: "https://example.com/60s/day",
          created_at: "2026-12-15",
          news: [
            { title: "脏主链回退全天日链", link: "https://example.com/a b", description: "d" },
            { title: "合法主链照常保留", link: "https://example.com/own" },
          ],
        },
      });
    }
    if (url === "http://sixty.test:4399/v2/weibo") {
      return json({
        code: 200,
        data: [
          { title: "主链含空格回退 url_m", url: "https://weibo.com/x y", url_m: "https://m.weibo.cn/1" },
          { title: "url 与 url_m 皆脏回退 url_pc", url: "https://weibo.com/x y", url_m: "https://m.weibo.cn/a b", url_pc: "https://weibo.com/2" },
          { title: "全部候选皆脏应丢弃", url: "javascript:alert(1)", link: "https://weibo.com/1 2", url_m: "", url_pc: "https://weibo.com/3\t4" },
          { title: "全合法时优先 url", url: "https://weibo.com/u", link: "https://weibo.com/l", url_m: "https://weibo.com/m", url_pc: "https://weibo.com/p" },
          { title: "缺 url 时退 link", link: "https://weibo.com/l", url_m: "https://weibo.com/m" },
        ],
      });
    }
    if (url === ZHIHU_API) {
      return json({
        date: "20261215",
        stories: [
          { title: "知乎脏主链回退 story 链接", id: "123", url: "https://daily.zhihu.com/a b" },
          { title: "知乎合法主链照常保留", id: "124", url: "https://daily.zhihu.com/story/124" },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const client = createNewsClient({ api60sRoot: "http://sixty.test:4399", zhihuDailyApi: ZHIHU_API, fetchImpl, now: () => fixedNow });

  assert.deepEqual(
    (await client.fetchSource("60s")).map((item) => item.url),
    ["https://example.com/60s/day", "https://example.com/own"],
  );
  assert.deepEqual(
    (await client.fetchSource("weibo_hot")).map((item) => item.url),
    ["https://m.weibo.cn/1", "https://weibo.com/2", "https://weibo.com/u", "https://weibo.com/l"],
  );
  assert.deepEqual(
    (await client.fetchSource("zhihu_daily")).map((item) => item.url),
    ["https://daily.zhihu.com/story/123", "https://daily.zhihu.com/story/124"],
  );
  assert.deepEqual(
    (await client.fetchSource("60s")).map((item) => item.title),
    ["脏主链回退全天日链", "合法主链照常保留"],
  );
});
