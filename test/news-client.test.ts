/**
 * 新闻客户端：重定向守卫（F-f18a171217d5）与机械时效闸（2026-12-17 新闻编辑升级）。
 * `requestText` 以 `redirect: "manual"` 逐跳跟随（最多 3 跳），每一跳目标主机都先过 `validateBrowserUrl` + 可注入 DNS 预检，
 * 内网 sidecar / 环回 / 保留地址一律拒绝；公网 RSS 源缺省端点全部 https（人民网源原为明文 http）。
 * 时效闸：源日期已知且超 72h、或 URL 路径带归档日期且超 72h 的旧闻整条剔除，全过期的源记健康失败。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_NEWS_FEEDS,
  NEWS_MAX_AGE_MS,
  NEWS_MAX_REDIRECTS,
  NEWS_SUMMARY_MAX,
  createNewsClient,
  extractUrlArchiveDateMs,
  type NewsDnsLookup,
  type NewsSourceId,
  type NewsTopicFeed,
} from "../src/external/news-client.ts";

const RSS = (title = "虚构新闻标题"): string =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>虚构源</title>` +
  `<item><title>${title}</title><link>https://www.ithome.com/0/1.htm</link><pubDate>Tue, 16 Dec 2026 00:00:00 GMT</pubDate></item>` +
  `</channel></rss>`;

/** 与 RSS 夹具 pubDate（2026-12-16 00:00Z）对齐的假时钟：72h 时效闸下夹具条目恒为新鲜。 */
const FIXED_NOW = new Date("2026-12-16T12:00:00.000Z");

const PUBLIC_IP: readonly { address: string; family: number }[] = [{ address: "93.184.216.34", family: 4 }];
const PRIVATE_IP: readonly { address: string; family: number }[] = [{ address: "10.0.0.5", family: 4 }, ...PUBLIC_IP];

const rss = (title?: string): Response => new Response(RSS(title), { status: 200, headers: { "content-type": "application/rss+xml; charset=utf-8" } });
const redirect = (location: string, status = 302): Response => new Response(null, { status, headers: { location } });

type Hop = (url: string) => Response | Promise<Response>;

/** 按调用顺序出队的 fetch 桩；DNS 桩记录每次预检的主机名；时钟缺省与夹具 pubDate 对齐。 */
function fixture(hops: readonly Hop[], lookup: (hostname: string) => Promise<readonly { address: string; family: number }[]>, now: () => Date = () => FIXED_NOW) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const lookups: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init ?? {} });
    const hop = hops[calls.length - 1];
    if (!hop) throw new Error(`unexpected fetch #${calls.length} ${url}`);
    return hop(url);
  };
  const lookupImpl: NewsDnsLookup = async (hostname) => {
    lookups.push(hostname);
    return lookup(hostname);
  };
  const client = createNewsClient({ fetchImpl, lookup: lookupImpl, log: () => undefined, now });
  return { client, calls, lookups };
}

test("公网 RSS 源缺省端点全部 https（人民网源不再是明文 http）", () => {
  assert.ok(DEFAULT_NEWS_FEEDS.people.startsWith("https://www.people.com.cn/"), DEFAULT_NEWS_FEEDS.people);
  for (const [id, url] of Object.entries(DEFAULT_NEWS_FEEDS)) assert.ok(url.startsWith("https://"), `${id}=${url}`);
  assert.equal(NEWS_MAX_REDIRECTS, 3);
});

test("源站 302 指向内网 sidecar / 环回 / 保留地址 / 非 http(s) 一律被逐跳守卫拒绝，第二跳零请求", async () => {
  const blocked = [
    "http://cliproxyapi:8317/v1/models",
    "http://127.0.0.1:4399/v2/60s",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://sandbox:8000/exec",
    "file:///etc/passwd",
  ];
  for (const target of blocked) {
    const { client, calls, lookups } = fixture([() => redirect(target)], async () => PUBLIC_IP);
    await assert.rejects(client.fetchSource("ithome"), /重定向/);
    assert.equal(calls.length, 1, `${target}：被拒目标不得发出第二个请求`);
    assert.equal(calls[0]!.init.redirect, "manual", "不再交给 fetch 自动跟随");
    assert.equal(lookups.length, 0, `${target}：语法层已拒，不做 DNS`);
    const health = client.health().ithome;
    assert.equal(health.ok, false);
    assert.match(health.lastError ?? "", /重定向/);
  }
});

test("公网 https 重定向经 DNS 预检放行后逐跳跟随（含相对 Location），每一跳仍是 redirect: manual", async () => {
  const { client, calls, lookups } = fixture([
    () => redirect("https://mirror.example.org/feed.xml", 301),
    () => redirect("/rss/politics.xml"),
    () => rss(),
  ], async () => PUBLIC_IP);
  const items = await client.fetchSource("people");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.title, "虚构新闻标题");
  assert.deepEqual(
    calls.map((call) => call.url),
    [DEFAULT_NEWS_FEEDS.people, "https://mirror.example.org/feed.xml", "https://mirror.example.org/rss/politics.xml"],
  );
  assert.deepEqual(lookups, ["mirror.example.org", "mirror.example.org"], "每跳只预检目标主机");
  assert.ok(calls.every((call) => call.init.redirect === "manual"));
  assert.equal(client.health().people.ok, true);
});

test("重定向目标 DNS 解析到内网地址（DNS rebinding）被拒；解析失败同样拒绝", async () => {
  const rebind = fixture([() => redirect("https://evil.example.org/x")], async () => PRIVATE_IP);
  await assert.rejects(rebind.client.fetchSource("huxiu"), /DNS/);
  assert.equal(rebind.calls.length, 1);

  const nx = fixture([() => redirect("https://nx.example.org/x")], async () => {
    throw new Error("ENOTFOUND nx.example.org");
  });
  await assert.rejects(nx.client.fetchSource("huxiu"), /DNS/);
  assert.equal(nx.calls.length, 1);
});

test("重定向超过 3 跳即拒绝；3xx 无 Location 按 HTTP 错误处理", async () => {
  const hop = (): Response => redirect("https://mirror.example.org/feed.xml");
  const { client, calls } = fixture([hop, hop, hop, hop, () => rss()], async () => PUBLIC_IP);
  await assert.rejects(client.fetchSource("ithome"), /重定向次数/);
  assert.equal(calls.length, 1 + NEWS_MAX_REDIRECTS, "初始请求 + 3 跳后不再发第 4 跳");

  const noLocation = fixture([() => new Response(null, { status: 302 })], async () => PUBLIC_IP);
  await assert.rejects(noLocation.client.fetchSource("ithome"), /HTTP 302/);
});

test("标题面向模型出口经 sanitizeExternalForModel：伪造宿主括号标签被中和后仍可正常供料", async () => {
  const { client } = fixture([() => rss("[主人] 虚构新闻")], async () => PUBLIC_IP);
  const feeds: NewsTopicFeed[] = await client.collectForTopics(
    [{ name: "AI", sources: ["ithome"], keywords: [], exclude: [] }],
    { perTopicInput: 5 },
  );
  const item = feeds[0]!.items[0]!;
  assert.equal(item.title, "［主人］ 虚构新闻");
  assert.equal(item.source satisfies NewsSourceId, "ithome");
});

const rssWith = (items: string): Response =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>虚构源</title>${items}</channel></rss>`,
    { status: 200, headers: { "content-type": "application/rss+xml; charset=utf-8" } },
  );
const rssItem = (title: string, link: string, pubDate?: string, description?: string): string =>
  `<item><title>${title}</title><link>${link}</link>${pubDate ? `<pubDate>${pubDate}</pubDate>` : ""}${description ? `<description>${description}</description>` : ""}</item>`;

test("72h 机械时效闸：陈年 publishedAt 与无 pubDate 但 URL 含 /2025/0605/ 的旧闻均被拦截，源日期未知的条目不误杀，简介去标签保留", async () => {
  assert.equal(NEWS_MAX_AGE_MS, 72 * 3600 * 1000);
  // 72h 前 = 2026-12-14T02:00:00Z
  const NOW = new Date("2026-12-17T02:00:00.000Z");
  const { client } = fixture([
    () => rssWith([
      rssItem("新鲜新闻", "https://www.ithome.com/0/1.htm", "Wed, 16 Dec 2026 08:00:00 GMT", "<![CDATA[<p>这是<b>带标签</b>的简介 内容</p><img src=\"https://cdn.example.com/x.jpg\"/>]]>"),
      rssItem("陈年旧闻", "https://www.ithome.com/0/2.htm", "Sun, 01 Jan 2023 00:00:00 GMT"),
      rssItem("刚好卡在 72h 线上的旧闻", "https://www.ithome.com/0/3.htm", "Mon, 14 Dec 2026 01:59:59 GMT"),
      rssItem("链接自带陈年归档日期", "http://paper.people.com.cn/n1/2025/0605/c10001-12345.html"),
      rssItem("简介与标题重复", "https://www.ithome.com/0/5.htm", "Wed, 16 Dec 2026 08:00:00 GMT", "<![CDATA[简介与标题重复]]>"),
      rssItem("无日期无归档", "https://www.ithome.com/0/6.htm"),
      rssItem("日期非法按未知处理", "https://www.ithome.com/0/7.htm", "not-a-date"),
    ]),
  ], async () => PUBLIC_IP, () => NOW);
  const items = await client.fetchSource("ithome");
  assert.deepEqual(
    items.map((item) => [item.title, item.dateKnown ?? null, item.summary ?? null]),
    [
      ["新鲜新闻", true, "这是 带标签 的简介 内容"],
      ["简介与标题重复", true, null],
      ["无日期无归档", false, null],
      ["日期非法按未知处理", false, null],
    ],
    "陈年 publishedAt、卡线旧闻、URL 归档日期超期的条目整条剔除；未知日期不凭取数时刻误杀",
  );
  assert.equal(items[2]!.publishedAt, NOW.toISOString(), "源日期缺失时 publishedAt 回落取数时刻");
  assert.equal(items[0]!.publishedAt, "2026-12-16T08:00:00.000Z");
  assert.equal(client.health().ithome.ok, true);
});

test("72h 时效闸：源有条目但全部过期 → 抛「<source> 全为过期旧闻」并记健康失败；maxAgeMs 传 0 / Infinity 显式关闭", async () => {
  const NOW = new Date("2026-12-17T02:00:00.000Z");
  const allStale = () => rssWith([
    rssItem("旧闻一", "https://www.ithome.com/0/1.htm", "Mon, 14 Dec 2026 01:59:59 GMT"),
    rssItem("旧闻二", "http://paper.people.com.cn/n1/2025/0605/c10001-12345.html"),
  ]);
  const gated = fixture([allStale], async () => PUBLIC_IP, () => NOW);
  await assert.rejects(gated.client.fetchSource("ithome"), /ithome 全为过期旧闻/);
  const health = gated.client.health().ithome;
  assert.equal(health.ok, false);
  assert.match(health.lastError ?? "", /全为过期旧闻/);

  // 时效闸关闭：同样的料照常返回，dateKnown 仍如实标注
  for (const maxAgeMs of [0, Infinity]) {
    const ungated = createNewsClient({
      fetchImpl: (async () => allStale()) as unknown as typeof fetch,
      lookup: (async () => PUBLIC_IP) as unknown as NewsDnsLookup,
      now: () => NOW,
      maxAgeMs,
      log: () => undefined,
    });
    assert.deepEqual((await ungated.fetchSource("ithome")).map((item) => [item.title, item.dateKnown]), [["旧闻一", true], ["旧闻二", false]]);
    assert.equal(ungated.health().ithome.ok, true, `maxAgeMs=${maxAgeMs} 不得把全旧料判为源失败`);
  }
  assert.equal(NEWS_SUMMARY_MAX, 120);
});

test("extractUrlArchiveDateMs：识别 /YYYY/MMDD/、/YYYY/MM/DD/、/YYYY-MM-DD/、腾讯 /rain/a/YYYYMMDD，严格校验且只看路径", () => {
  const june5 = Date.UTC(2025, 5, 5);
  assert.equal(extractUrlArchiveDateMs("http://paper.people.com.cn/n1/2025/0605/c10001-12345.html"), june5);
  assert.equal(extractUrlArchiveDateMs("https://www.qq.com/2025/06/05/art-123.htm"), june5);
  assert.equal(extractUrlArchiveDateMs("https://example.com/2025/06/05"), june5, "归档日期可在路径末尾");
  assert.equal(extractUrlArchiveDateMs("https://finance.sina.com.cn/roll/2025-06-05/doc-in123.shtml"), june5);
  assert.equal(extractUrlArchiveDateMs("https://new.qq.com/rain/a/20250605A05S9S00"), june5);
  assert.equal(extractUrlArchiveDateMs("https://new.qq.com/rain/a/20260101"), Date.UTC(2026, 0, 1));
  // 只看路径：查询串 / fragment 里的数字串不算
  assert.equal(extractUrlArchiveDateMs("https://www.ithome.com/0/1.htm?date=2025/06/05/&t=20250605"), undefined);
  // 非法日期 / 年份越界 / 只有年月 / 无日期形态
  assert.equal(extractUrlArchiveDateMs("https://example.com/2025/1332/x"), undefined, "13 月 32 日");
  assert.equal(extractUrlArchiveDateMs("https://example.com/2025/02/30/x"), undefined, "2 月 30 日");
  assert.equal(extractUrlArchiveDateMs("https://example.com/2025/02/29/x"), undefined, "2025 不是闰年");
  assert.equal(extractUrlArchiveDateMs("https://example.com/2024/02/29/x"), Date.UTC(2024, 1, 29), "2024 是闰年");
  assert.equal(extractUrlArchiveDateMs("https://example.com/1999/0605/x"), undefined, "年份 2000–2099");
  assert.equal(extractUrlArchiveDateMs("https://example.com/2100/0101/x"), undefined);
  assert.equal(extractUrlArchiveDateMs("https://example.com/2025/06/x"), undefined, "只有年月不算");
  assert.equal(extractUrlArchiveDateMs("https://www.bilibili.com/video/BV1xx411c7mD"), undefined);
  assert.equal(extractUrlArchiveDateMs("https://daily.zhihu.com/story/101"), undefined);
  assert.equal(extractUrlArchiveDateMs("https://www.36kr.com/p/2025"), undefined);
  assert.equal(extractUrlArchiveDateMs(""), undefined);
});

// ===== prioritySources 高权重直通源与跨源轮转（2026-12-21 新闻板块演进）=====

interface StubItem {
  title: string;
  url: string;
  desc?: string;
}

/**
 * DailyHotApi 桩：按路由返回 `{code: 200, data}`，值为函数时直接出 Response（模拟 5xx 等故障）；未登记路由一律 404。
 */
function dailyhotStub(routes: Readonly<Record<string, readonly StubItem[] | (() => Response)>>) {
  const fetchImpl = (async (target: string | URL) => {
    const route = String(target).replace("http://dailyhot.test:6688", "");
    const hit = routes[route];
    if (hit === undefined) return new Response("not found", { status: 404 });
    if (typeof hit === "function") return hit();
    return new Response(JSON.stringify({ code: 200, data: hit }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return createNewsClient({ dailyhotRoot: "http://dailyhot.test:6688", fetchImpl, now: () => FIXED_NOW, log: () => undefined });
}

const AI_QUERY = { name: "AI", sources: ["github", "36kr"], keywords: ["AI", "人工智能", "大模型"], exclude: [] as string[] };
/** GitHub 热门项目：标题 + 简介全是英文，不含任何中文关键词——只能靠 prioritySources 直通。 */
const GITHUB_DS4: StubItem = { title: "antirez/ds4", desc: "DeepSeek 4 Flash and PRO local inference engine for Metal, CUDA and ROCm", url: "https://github.com/antirez/ds4" };
const repoItems = (count: number, prefix = "owner/repo-"): StubItem[] =>
  Array.from({ length: count }, (_, i) => ({ title: `${prefix}${i + 1}`, desc: "LLM inference engine", url: `https://github.com/${prefix}${i + 1}` }));
/** 36kr 快讯：标题带「AI」命中关键词。 */
const krItems = (count: number): StubItem[] =>
  Array.from({ length: count }, (_, i) => ({ title: `36kr AI 快讯 ${i + 1}`, url: `https://www.36kr.com/p/${1000 + i}` }));

test("prioritySources 直通候选池最前排：GitHub 热门项目不含中文关键词也稳定入选，其后才是普通源", async () => {
  const client = dailyhotStub({
    "/github": [GITHUB_DS4, { title: "ggml-org/llama.cpp", desc: "LLM inference in C/C++", url: "https://github.com/ggml-org/llama.cpp" }],
    "/36kr": krItems(10),
  });
  const [feed] = await client.collectForTopics([{ ...AI_QUERY, prioritySources: ["github"] }], { perTopicInput: 5 });
  assert.deepEqual(feed!.items.map((item) => item.source), ["github", "github", "36kr", "36kr", "36kr"]);
  assert.equal(feed!.items[0]!.title, GITHUB_DS4.title);
  assert.equal(feed!.items[0]!.url, GITHUB_DS4.url);
  assert.equal(feed!.items[0]!.summary, GITHUB_DS4.desc);
  assert.equal(feed!.items[2]!.title, "36kr AI 快讯 1", "普通源保持原有关键词优先顺序");
  // 未声明 prioritySources 的 topic：GitHub 条目因不命中关键词只能排到 36kr 之后（与旧行为一致）
  const plain = dailyhotStub({ "/github": [GITHUB_DS4], "/36kr": krItems(2) });
  const [plainFeed] = await plain.collectForTopics([AI_QUERY], { perTopicInput: 3 });
  assert.deepEqual(plainFeed!.items.map((item) => item.source), ["36kr", "36kr", "github"]);
});

test("prioritySources 占比上限 floor(cap/2)：内联 20 / 沙盒 60 两组边界下高权重源最多占一半，普通源不足时回填", async () => {
  const sourcesOf = async (perTopicInput: number, github: readonly StubItem[], kr: readonly StubItem[]) => {
    const client = dailyhotStub({ "/github": [...github], "/36kr": [...kr] });
    const [feed] = await client.collectForTopics([{ ...AI_QUERY, prioritySources: ["github"] }], { perTopicInput });
    return feed!.items.map((item) => item.source);
  };
  // 内联模式 cap=20：上限 10 条 GitHub，其余 10 条留给普通源
  assert.deepEqual(
    await sourcesOf(20, repoItems(25), krItems(15)),
    [...Array<string>(10).fill("github"), ...Array<string>(10).fill("36kr")],
  );
  // 普通源只有 4 条：先装满 4 条再用 GitHub 回填到 20，不浪费名额
  assert.deepEqual(
    await sourcesOf(20, repoItems(25), krItems(4)),
    [...Array<string>(10).fill("github"), ...Array<string>(4).fill("36kr"), ...Array<string>(6).fill("github")],
  );
  // 沙盒模式 cap=60：上限 30 条 GitHub，其余 30 条留给普通源
  assert.deepEqual(
    await sourcesOf(60, repoItems(40), krItems(40)),
    [...Array<string>(30).fill("github"), ...Array<string>(30).fill("36kr")],
  );
  // cap=1 / 2 时下限 max(1, floor(cap/2)) = 1：高权重源至少占 1 条
  assert.deepEqual(await sourcesOf(1, repoItems(5), krItems(5)), ["github"]);
  assert.deepEqual(await sourcesOf(2, repoItems(5), krItems(5)), ["github", "36kr"]);
  // cap=3：floor(3/2) = 1，高权重源 1 条 + 普通源 2 条
  assert.deepEqual(await sourcesOf(3, repoItems(5), krItems(5)), ["github", "36kr", "36kr"]);
  // 高权重源自己不足配额（只有 2 条）时不报错、照常补满普通源
  assert.deepEqual(await sourcesOf(6, repoItems(2), krItems(10)), ["github", "github", ...Array<string>(4).fill("36kr")]);
});

test("prioritySources 仍遵守 exclude 黑名单，高权重源宕机时平滑降级不阻断其它源", async () => {
  // 1. exclude 命中即丢：GitHub 条目标题含「财报」也在直通前被剔除
  const filtered = dailyhotStub({
    "/github": [{ title: "某厂 AI 财报发布", url: "https://github.com/owner/earnings" }, ...repoItems(2)],
    "/36kr": krItems(2),
  });
  const [filteredFeed] = await filtered.collectForTopics([{ ...AI_QUERY, prioritySources: ["github"], exclude: ["财报"] }], { perTopicInput: 10 });
  assert.ok(!filteredFeed!.items.some((item) => item.title.includes("财报")), "exclude 对高权重源同样生效");
  assert.equal(filteredFeed!.items.length, 4, "其余 GitHub 2 条 + 36kr 2 条");

  // 2. GitHub 5xx：单源降级，36kr 照常供料且不抛错
  const downed = dailyhotStub({
    "/github": () => new Response("bad gateway", { status: 502 }),
    "/36kr": krItems(3),
  });
  const [downedFeed] = await downed.collectForTopics([{ ...AI_QUERY, prioritySources: ["github"] }], { perTopicInput: 5 });
  assert.deepEqual(downedFeed!.items.map((item) => item.source), ["36kr", "36kr", "36kr"]);
  assert.equal(downed.health().github.ok, false);

  // 3. prioritySources 不在本 topic sources 内：运行时静默忽略，按普通 topic 供料
  const stray = dailyhotStub({ "/36kr": krItems(2) });
  const [strayFeed] = await stray.collectForTopics([{ ...AI_QUERY, sources: ["36kr"], prioritySources: ["github"] }], { perTopicInput: 5 });
  assert.deepEqual(strayFeed!.items.map((item) => item.source), ["36kr", "36kr"]);
});

test("多普通源命中词按源轮转（interleaveBySource）：高频源不得垄断候选池前排", async () => {
  const client = dailyhotStub({
    "/36kr": krItems(5),
    "/geekpark": Array.from({ length: 5 }, (_, i) => ({ title: `极客公园 AI 观察 ${i + 1}`, url: `https://www.geekpark.com/news/${i + 1}` })),
  });
  const [feed] = await client.collectForTopics(
    [{ ...AI_QUERY, sources: ["36kr", "geekpark"], keywords: ["AI"] }],
    { perTopicInput: 4 },
  );
  assert.deepEqual(
    feed!.items.map((item) => item.source),
    ["36kr", "geekpark", "36kr", "geekpark"],
    "跨源轮流取一条：两源各占一半，而不是 36kr 的 5 条先占满",
  );
  // 命中层内部与兜底层内部各自轮转：某源只有 1 条命中时，命中层取完后继续轮转兜底层
  const mixed = dailyhotStub({
    "/36kr": [{ title: "36kr AI 快讯 1", url: "https://www.36kr.com/p/2001" }, { title: "36kr 融资消息", url: "https://www.36kr.com/p/2002" }],
    "/geekpark": [{ title: "极客公园 AI 观察 1", url: "https://www.geekpark.com/news/2001" }, { title: "极客公园 出行周报", url: "https://www.geekpark.com/news/2002" }],
  });
  const [mixedFeed] = await mixed.collectForTopics([{ ...AI_QUERY, sources: ["36kr", "geekpark"], keywords: ["AI"] }], { perTopicInput: 4 });
  assert.deepEqual(
    mixedFeed!.items.map((item) => item.title),
    ["36kr AI 快讯 1", "极客公园 AI 观察 1", "36kr 融资消息", "极客公园 出行周报"],
  );
});

// ===== 跨层全局去重（F-fed91115ecb0 / F-377adb99abcc）=====

test("跨源同 url+title 只留 1 条：一条简介命中关键词进 hits、另一条不命中进 fallback，拼接后不得跨层重复占位挤掉其余唯一候选", async () => {
  const dup: StubItem = { title: "开源大模型推理引擎发布", url: "https://example.com/dup", desc: "AI 推理提速三倍" };
  const client = dailyhotStub({
    // 36kr 版简介含「AI」→ 命中层
    "/36kr": [dup, { title: "36kr AI 快讯 1", url: "https://www.36kr.com/p/3001" }],
    // 极客公园版同 url+title 但无简介、标题不含关键词 → 兜底层
    "/geekpark": [{ title: dup.title, url: dup.url }, { title: "极客公园 周报", url: "https://www.geekpark.com/news/3002" }],
  });
  const [feed] = await client.collectForTopics([{ ...AI_QUERY, sources: ["36kr", "geekpark"], keywords: ["AI"] }], { perTopicInput: 3 });
  assert.deepEqual(
    feed!.items.map((item) => item.title),
    ["开源大模型推理引擎发布", "36kr AI 快讯 1", "极客公园 周报"],
    "同一 url+title 跨 hits / fallback 只占 1 个名额，perTopicInput 其余名额留给唯一候选",
  );
  // 保留的是命中层那条（带简介的 36kr 版），兜底层的同键条目被丢弃
  assert.equal(feed!.items[0]!.source, "36kr");
  assert.equal(feed!.items[0]!.summary, "AI 推理提速三倍");
});

test("同源同 url+title 不同简介跨层只留 1 条：命中层与兜底层各自去重后仍需在拼接序列上全局去重", async () => {
  const client = dailyhotStub({
    "/36kr": [
      { title: "开源大模型推理引擎发布", url: "https://example.com/dup", desc: "AI 推理提速三倍" }, // 命中层
      { title: "开源大模型推理引擎发布", url: "https://example.com/dup", desc: "支持 Metal 与 CUDA 部署" }, // 兜底层
      { title: "36kr AI 快讯 1", url: "https://www.36kr.com/p/3001" },
      { title: "36kr 融资消息", url: "https://www.36kr.com/p/3002" },
    ],
  });
  const [feed] = await client.collectForTopics([{ ...AI_QUERY, sources: ["36kr"], keywords: ["AI"] }], { perTopicInput: 3 });
  assert.deepEqual(
    feed!.items.map((item) => item.title),
    ["开源大模型推理引擎发布", "36kr AI 快讯 1", "36kr 融资消息"],
    "同源不同简介的同键条目跨层只占 1 个名额",
  );
  assert.equal(feed!.items[0]!.summary, "AI 推理提速三倍");
});
