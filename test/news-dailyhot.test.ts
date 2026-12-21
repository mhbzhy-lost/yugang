import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { REPO_ROOT } from "../src/paths.ts";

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
  "acfun",
  "ngabbs",
  "miyoushe",
  "genshin",
  "starrail",
  "honkai",
  "github",
  "dgtle",
] as const satisfies readonly NewsSourceId[];

/** 2026-12-17 接入的 6 个二次元 / 二游源（生产 yugang-dailyhot:6688 实测）。 */
const ACG_SOURCE_IDS = ["acfun", "ngabbs", "miyoushe", "genshin", "starrail", "honkai"] as const satisfies readonly NewsSourceId[];
/** 2026-12-21 新闻板块演进接入的 2 个源：GitHub 热门项目（AI 板块高权重直通源）与数字尾巴（科技数码）。 */
const NEWS_EVOLUTION_SOURCE_IDS = ["github", "dgtle"] as const satisfies readonly NewsSourceId[];

test("news-client：登记 19 个 DailyHotApi 源（含 6 个二次元/二游源与 github / dgtle）、路由与中文显示名，默认 topic 换用社区源", () => {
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
    acfun: "/acfun",
    ngabbs: "/ngabbs",
    miyoushe: "/miyoushe",
    genshin: "/genshin",
    starrail: "/starrail",
    honkai: "/honkai",
    github: "/github",
    dgtle: "/dgtle",
  });
  assert.equal(Object.keys(DAILYHOT_ROUTES).length, 19);
  assert.deepEqual(
    [...NEWS_SOURCES].sort(),
    [...NEWS_SOURCE_IDS].sort(),
  );
  for (const id of DAILYHOT_SOURCE_IDS) {
    assert.ok(NEWS_SOURCES.includes(id), `NEWS_SOURCES 缺 ${id}`);
    assert.ok(NEWS_SOURCE_LABELS[id as NewsSourceId], `缺 ${id} 显示名`);
  }
  // 旧枚举保留兼容（people 人民网已停更，仅兼容老配置）
  for (const legacy of ["60s", "jiemian", "huxiu", "ithome", "people", "zhihu_daily", "weibo_hot", "baidu_hot"] as const) {
    assert.ok(NEWS_SOURCES.includes(legacy), `NEWS_SOURCES 缺旧源 ${legacy}`);
  }
  const defaultSources = new Set(NEWS_DEFAULTS.topics.flatMap((t) => [...t.sources]));
  assert.ok(!defaultSources.has("jiemian") && !defaultSources.has("60s") && !defaultSources.has("people"), "停更的人民网与已退役源不在缺省里");
  for (const id of ["36kr", "geekpark", "thepaper", "qq_news", "sina_news", "yystv", "bilibili_hot"] as const) {
    assert.ok(defaultSources.has(id), `默认 topics 缺 ${id}`);
  }
  for (const id of ACG_SOURCE_IDS) assert.ok(defaultSources.has(id), `默认趣闻二次元缺二次元/二游源 ${id}`);
  for (const id of NEWS_EVOLUTION_SOURCE_IDS) {
    assert.ok(NEWS_SOURCES.includes(id), `NEWS_SOURCES 缺 ${id}`);
    assert.ok(NEWS_SOURCE_LABELS[id], `缺 ${id} 显示名`);
    assert.ok(defaultSources.has(id), `默认 topics 缺 ${id}`);
  }
  assert.equal(NEWS_SOURCE_IDS.length, 27, "NEWS_SOURCE_IDS 共 27 源");
  assert.equal(newsSourceLabelOf("github"), "GitHub");
  assert.equal(newsSourceLabelOf("dgtle"), "数字尾巴");

  // 缺省五板块固定顺序与差异化配额：AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2（共 12 条）
  assert.deepEqual(
    NEWS_DEFAULTS.topics.map((t) => [t.name, t.maxOutput]),
    [["AI", 4], ["科技数码", 2], ["时政", 2], ["军事", 2], ["趣闻二次元", 2]],
  );
  const ai = NEWS_DEFAULTS.topics.find((t) => t.name === "AI")!;
  assert.equal(ai.sources[0], "github", "AI 板块 github 列首位");
  assert.deepEqual(ai.prioritySources, ["github"], "AI 板块以 github 为高权重直通源");
  assert.deepEqual(ai.sources, ["github", "36kr", "ithome", "sspai", "geekpark"]);
  // AI 板块轻度排除纯财报 / IPO / 股价 / 融资 / 估值等商业财务噪音，但不得误伤「上市」这类技术/产品词
  for (const word of ["财报", "IPO", "股价", "融资", "估值"]) assert.ok(ai.exclude.includes(word), `AI 板块 exclude 缺 ${word}`);
  assert.ok(!ai.exclude.includes("上市"), "AI 板块 exclude 不得含「上市」");
  const tech = NEWS_DEFAULTS.topics.find((t) => t.name === "科技数码")!;
  assert.ok(tech.sources.includes("dgtle"), "科技数码板块并入数字尾巴");
  assert.deepEqual(tech.sources, ["dgtle", "ifanr", "ithome", "sspai", "geekpark", "36kr"]);
  assert.equal(tech.prioritySources, undefined, "科技数码无高权重直通源");
  assert.deepEqual(NEWS_DEFAULTS.topics.find((t) => t.name === "时政")!.sources, ["thepaper", "qq_news", "sina_news"]);
  assert.deepEqual(NEWS_DEFAULTS.topics.find((t) => t.name === "军事")!.sources, ["thepaper", "qq_news", "sina_news", "toutiao", "weibo_hot"]);
  const acg = NEWS_DEFAULTS.topics.find((t) => t.name === "趣闻二次元")!;
  assert.ok(acg.sources.includes("weibo_hot"), "保留微博热搜兼顾漫展 / cos（同时维持 sixty + dailyhot 双服务探测契约）");
  for (const keyword of ["cos", "cosplay", "漫展", "手办", "二游", "原神", "星穹铁道", "崩坏", "明日方舟", "终末地", "绝区零", "鸣潮", "碧蓝档案", "蔚蓝档案"]) {
    assert.ok(acg.keywords.includes(keyword), `趣闻二次元关键词缺 ${keyword}`);
  }
  assert.deepEqual(acg.exclude, ["明星", "综艺", "出轨", "官宣恋情", "红毯", "颁奖礼", "八卦", "热搜第一"]);
  assert.equal(acg.keywords.length, 23, "趣闻二次元保留既有 23 个关键词");
  assert.equal(acg.sources.length, 9, "趣闻二次元保留既有 9 源");
  assert.equal(newsSourceLabelOf("36kr"), "36氪");
  assert.equal(newsSourceLabelOf("thepaper"), "澎湃");
  assert.equal(newsSourceLabelOf("yystv"), "游研社");
  assert.deepEqual(ACG_SOURCE_IDS.map((id) => newsSourceLabelOf(id)), ["AcFun", "NGA", "米游社", "原神", "星穹铁道", "崩坏3"]);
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
      dateKnown: true,
      summary: "桌面操控能力升级",
    },
    {
      title: "仅含 mobileUrl 的条目",
      url: "https://m.36kr.com/p/1002",
      source: "36kr",
      publishedAt: "2026-12-15T01:00:00.000Z",
      dateKnown: true,
    },
    {
      title: "主 URL 非法但 mobileUrl 合法",
      url: "https://m.36kr.com/p/1003",
      source: "36kr",
      publishedAt: fixedNow.toISOString(),
      dateKnown: false,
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

test("news-client：6 个二次元/二游源（AcFun / NGA / 米游社 / 原神 / 星穹铁道 / 崩坏3）按各自路由取数，带简介与日期已知标记", async () => {
  const fixedNow = new Date("2026-12-17T02:30:00.000Z");
  const seen: string[] = [];
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const entry = (id: number, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ id: String(id), title, url: `https://acg.test/${id}`, timestamp: 1797281265271, ...extra });
  const data: Record<string, unknown[]> = {
    acfun: [entry(1, "AcFun 番剧区新番讨论"), entry(2, "AcFun 无时间戳条目", { timestamp: undefined })],
    ngabbs: [entry(3, "NGA 新版讨论", { desc: "玩家社区热帖" })],
    miyoushe: [entry(7, "米游社 官方公告")],
    genshin: [entry(4, "原神 新版本前瞻直播汇总", { desc: "<p>新角色 <b>实装</b>时间确定</p>" })],
    starrail: [entry(5, "星穹铁道 版本更新公告")],
    honkai: [entry(6, "崩坏3 往世乐土复刻")],
  };
  const fetchImpl = (async (target: string | URL) => {
    const url = String(target);
    seen.push(url);
    const id = Object.keys(DAILYHOT_ROUTES).find((key) => `http://dailyhot.test:6688${DAILYHOT_ROUTES[key as NewsSourceId]}` === url) as NewsSourceId | undefined;
    return id && data[id] ? json({ code: 200, updateTime: "2026-12-17T01:00:00.000Z", data: data[id] }) : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const client = createNewsClient({ dailyhotRoot: "http://dailyhot.test:6688", fetchImpl, now: () => fixedNow });

  const feeds = await client.collectForTopics(
    [{ name: "趣闻二次元", sources: [...ACG_SOURCE_IDS], keywords: ["新番", "原神"], exclude: [] }],
    { perTopicInput: 20 },
  );
  assert.equal(feeds.length, 1);
  // 两层映射：命中关键词的在前（acfun → genshin），其余按源顺序兜底
  assert.deepEqual(
    feeds[0]!.items.map((item) => [item.source, item.title, item.dateKnown, item.summary ?? null]),
    [
      ["acfun", "AcFun 番剧区新番讨论", true, null],
      ["genshin", "原神 新版本前瞻直播汇总", true, "新角色 实装 时间确定"],
      ["acfun", "AcFun 无时间戳条目", true, null],
      ["ngabbs", "NGA 新版讨论", true, "玩家社区热帖"],
      ["miyoushe", "米游社 官方公告", true, null],
      ["starrail", "星穹铁道 版本更新公告", true, null],
      ["honkai", "崩坏3 往世乐土复刻", true, null],
    ],
  );
  assert.equal(feeds[0]!.items[2]!.publishedAt, "2026-12-17T01:00:00.000Z", "条目无时间戳时回落榜单 updateTime 且视为日期已知");
  assert.deepEqual([...seen].sort(), [...ACG_SOURCE_IDS].map((id) => `http://dailyhot.test:6688${DAILYHOT_ROUTES[id]}`).sort());
  for (const id of ACG_SOURCE_IDS) assert.equal(client.health()[id]?.ok, true, `${id} 应健康`);
});

test("fish-config：默认 topics 的 sources 全部在枚举内且与 fish.config.example 同步", () => {
  for (const topic of NEWS_DEFAULTS.topics) {
    for (const s of topic.sources) assert.ok(NEWS_SOURCES.includes(s), `默认 topic ${topic.name} 的 sources 含未知源 ${s}`);
  }
  // 四处同步之一：模板里的 news.topics 必须与 NEWS_DEFAULTS 逐字一致（含停更的 people 已移出、6 个二次元/二游源已并入）
  const example = JSON.parse(readFileSync(join(REPO_ROOT, "fish.config.example"), "utf8")) as { news: { topics: unknown } };
  assert.deepEqual(example.news.topics, NEWS_DEFAULTS.topics);
  const dir = mkdtempSync(join(tmpdir(), "news-dailyhot-"));
  const cfgPath = join(dir, "fish.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      news: {
        at: "09:00",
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
