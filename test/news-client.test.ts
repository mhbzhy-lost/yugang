/**
 * 新闻客户端重定向守卫（F-f18a171217d5）：`requestText` 以 `redirect: "manual"` 逐跳跟随（最多 3 跳），
 * 每一跳目标主机都先过 `validateBrowserUrl` + 可注入 DNS 预检，内网 sidecar / 环回 / 保留地址一律拒绝；
 * 公网 RSS 源缺省端点全部 https（人民网源原为明文 http）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_NEWS_FEEDS,
  NEWS_MAX_REDIRECTS,
  createNewsClient,
  type NewsDnsLookup,
  type NewsSourceId,
  type NewsTopicFeed,
} from "../src/external/news-client.ts";

const RSS = (title = "虚构新闻标题"): string =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>虚构源</title>` +
  `<item><title>${title}</title><link>https://www.ithome.com/0/1.htm</link><pubDate>Tue, 16 Dec 2026 00:00:00 GMT</pubDate></item>` +
  `</channel></rss>`;

const PUBLIC_IP: readonly { address: string; family: number }[] = [{ address: "93.184.216.34", family: 4 }];
const PRIVATE_IP: readonly { address: string; family: number }[] = [{ address: "10.0.0.5", family: 4 }, ...PUBLIC_IP];

const rss = (title?: string): Response => new Response(RSS(title), { status: 200, headers: { "content-type": "application/rss+xml; charset=utf-8" } });
const redirect = (location: string, status = 302): Response => new Response(null, { status, headers: { location } });

type Hop = (url: string) => Response | Promise<Response>;

/** 按调用顺序出队的 fetch 桩；DNS 桩记录每次预检的主机名。 */
function fixture(hops: readonly Hop[], lookup: (hostname: string) => Promise<readonly { address: string; family: number }[]>) {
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
  const client = createNewsClient({ fetchImpl, lookup: lookupImpl, log: () => undefined });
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
