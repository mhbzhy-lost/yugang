/**
 * 新闻成品校验、渲染与 durable 账本 CAS 回归（状态机 / Agent / 发布路径见 test/news-agent.test.ts）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNewsCandidateInput,
  NEWS_BROADCAST_MAX_CHARS,
  renderNewsBroadcast,
  validateNewsDigest,
} from "../src/external/news-broadcast.ts";
import {
  NEWS_MAX_ATTEMPTS,
  NEWS_RECOVERY_WINDOW_MS,
  newsRunKeyOf,
  type NewsRunRecord,
} from "../src/external/news-runs.ts";
import { createNewsClient, type NewsTopicFeed } from "../src/external/news-client.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createNewsRunStore } from "../src/external/news-runs.ts";

const DAY = "2026-11-07";
const GROUP = "10001";
const CHAT = `qq:group:${GROUP}`;
const FEEDS: NewsTopicFeed[] = [{
  topic: "AI",
  items: [{ title: "虚构模型发布", url: "https://example.com/ai", source: "ithome", publishedAt: "2026-11-07T00:00:00Z" }],
}];

/** 跨 topic 归类与连坐截断专用夹具：AI=[0]、军事=[1]。 */
const MULTI_FEEDS: NewsTopicFeed[] = [
  {
    topic: "AI",
    items: [{ title: "虚构模型发布", url: "https://example.com/ai", source: "ithome", publishedAt: "2026-11-07T00:00:00Z" }],
  },
  {
    topic: "军事",
    items: [{ title: "虚构军情通报", url: "https://example.com/mil", source: "ithome", publishedAt: "2026-11-07T00:00:00Z" }],
  },
];

const BROADCAST_MESSAGES = {
  news_header: "「{{date}} 新闻速递」",
  news_topic: "▸ {{topic}}",
  news_item: "· {{summary}}（{{source}}）{{url}}",
  news_closing: "——{{closing}}",
};

/** 断言校验拒绝并取出中文错因，供逐条定位断言复用。 */
function reasonOf(result: ReturnType<typeof validateNewsDigest>): string {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unreachable");
  return result.reason;
}

function feedOf(topic: string, urls: readonly string[]): NewsTopicFeed {
  return {
    topic,
    items: urls.map((url, i) => ({ title: `${topic}标题${i}`, url, source: "ithome", publishedAt: "2026-11-07T00:00:00Z" })),
  };
}

test("新闻配置已无准备窗口；候选成品校验与渲染合同不变", () => {
  const config = loadFishConfig().config.news as Record<string, unknown>;
  assert.ok(!("preparationMinutes" in config), "10 分钟准备窗口已随独立 Agent 拆除");
  const input = buildNewsCandidateInput(FEEDS);
  const valid = validateNewsDigest({
    sections: [{ topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] }],
    closing: "今天先聊这些",
  }, FEEDS, input, 5);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    const rendered = renderNewsBroadcast(DAY, valid.digest, input.index, BROADCAST_MESSAGES);
    assert.ok(rendered.text.length <= NEWS_BROADCAST_MAX_CHARS);
    assert.deepEqual(rendered.links, ["https://example.com/ai"]);
  }
  const unknownRef = reasonOf(validateNewsDigest({
    sections: [{ topic: "AI", items: [{ summary: "引用了不存在的编号", sourceRef: "1" }] }], closing: "今天先聊这些",
  }, FEEDS, input, 5));
  assert.ok(unknownRef.includes("1") && unknownRef.includes("AI"), unknownRef);
});

test("durable 账本 CAS：claim 有界且只认 running；complete 须 attempt+会话匹配；done/failed 不被覆盖", async () => {
  let now = 1_000;
  const session = createSession(new MemoryStorage());
  const store = createNewsRunStore(session, BACKGROUND_CONTEXT, () => now);
  const live: NewsRunRecord = { localDay: DAY, targetGroup: GROUP, state: "running", startedAt: now, attempts: 0, conversationId: "7", effectivePersona: "默认", mappingKey: CHAT };
  assert.equal(await store.create(live), true);
  assert.equal(await store.create(live), false, "同日同群只建一次");

  const first = await store.claim(DAY, GROUP, now);
  assert.equal(first?.attempts, 1);
  now += 1;
  assert.equal(await store.complete({ day: DAY, group: GROUP, attempt: 1, conversationId: "8", now, broadcast: { text: "x", links: [] } }), "stale", "会话不匹配不得落账");
  assert.equal(await store.complete({ day: DAY, group: GROUP, attempt: 0, conversationId: "7", now, broadcast: { text: "x", links: [] } }), "stale", "旧 attempt 不得覆盖");
  assert.equal(await store.complete({ day: DAY, group: GROUP, attempt: 1, conversationId: "7", now, broadcast: { text: "成品", links: ["https://example.com/ai"] } }), "done");
  assert.deepEqual((await store.read(DAY, GROUP))?.broadcast, { text: "成品", links: ["https://example.com/ai"] });
  assert.equal(await store.claim(DAY, GROUP, now), undefined, "done 后不得再 claim");
  assert.equal(await store.complete({ day: DAY, group: GROUP, attempt: 1, conversationId: "7", now, broadcast: { text: "y", links: [] } }), "terminal");
  assert.equal(await store.fail(DAY, GROUP, "late", now), "done", "done 不被 fail 覆盖");
  assert.equal((await store.read(DAY, GROUP))?.state, "done");

  // claim 有界：第 NEWS_MAX_ATTEMPTS 次后再认领返回 undefined，随后 fail 落账
  assert.equal(await store.create({ ...live, localDay: "2026-11-08", startedAt: now }), true);
  for (let attempt = 1; attempt <= NEWS_MAX_ATTEMPTS; attempt++) {
    assert.equal((await store.claim("2026-11-08", GROUP, now))?.attempts, attempt);
  }
  assert.equal(await store.claim("2026-11-08", GROUP, now), undefined);
  assert.equal(await store.fail("2026-11-08", GROUP, "attempts_exhausted", now), "failed");
  assert.equal((await store.read("2026-11-08", GROUP))?.error, "attempts_exhausted");
  assert.equal(await store.claim("2026-11-08", GROUP, now), undefined, "failed 不得再 claim");
});

test("durable 账本：旧 preparing 可 revive 为 running（attempts 归零、无 publishAt）；旧 prepared 只能 publish / miss", async () => {
  let now = 10_000;
  const session = createSession(new MemoryStorage());
  const store = createNewsRunStore(session, BACKGROUND_CONTEXT, () => now);
  const base = { scheduledStartAt: now - 600_000, startedAt: now - 600_000, publishAt: now + 60_000, attempts: 1, conversationId: "7", effectivePersona: "默认", mappingKey: CHAT };
  await store.create({ localDay: DAY, targetGroup: GROUP, state: "preparing", ...base });
  await store.create({ localDay: "2026-11-08", targetGroup: GROUP, state: "prepared", ...base, preparedAt: now, broadcast: { text: "旧成品", links: [] } });
  await store.create({ localDay: "2026-11-09", targetGroup: GROUP, state: "prepared", ...base, publishAt: now - NEWS_RECOVERY_WINDOW_MS - 1, preparedAt: now, broadcast: { text: "陈旧成品", links: [] } });
  assert.equal(await store.list().then((runs) => runs.length), 3);

  const revived = await store.revive(DAY, GROUP, now);
  assert.equal(revived?.state, "running");
  assert.equal(revived?.attempts, 0);
  assert.equal(revived?.publishAt, undefined);
  assert.equal(await store.revive(DAY, GROUP, now), undefined, "只收口 preparing 一次");
  assert.equal((await store.claim(DAY, GROUP, now))?.attempts, 1, "复活后可重新认领");

  assert.equal(await store.publish("2026-11-08", GROUP, now), "done");
  assert.equal(await store.publish("2026-11-08", GROUP, now), "already_done");
  assert.equal(await store.fail("2026-11-08", GROUP, "late", now), "done");
  assert.equal(await store.miss("2026-11-08", GROUP, now), "stale", "done 不再 miss");
  assert.equal(await store.miss("2026-11-09", GROUP, now), "failed");
  assert.equal((await store.read("2026-11-09", GROUP))?.error, "missed_window");
  assert.equal(await store.publish("2026-11-09", GROUP, now), "not_prepared");
  assert.equal(await store.publish("2026-11-10", GROUP, now), "missing");
  assert.equal(newsRunKeyOf(DAY, GROUP), `${DAY} ${GROUP}`);
});

test("validateNewsDigest：跨 topic 归类合法，重复/未知引用与格式错误给出精确中文错因", () => {
  const input = buildNewsCandidateInput(MULTI_FEEDS);
  const crossTopic = validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "军情通报改归 AI 板块", sourceRef: "1" }] },
      { topic: "军事", items: [] },
    ],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 5);
  assert.equal(crossTopic.ok, true);
  if (crossTopic.ok) {
    const rendered = renderNewsBroadcast(DAY, crossTopic.digest, input.index, BROADCAST_MESSAGES);
    assert.ok(rendered.text.includes("https://example.com/mil"), rendered.text);
    assert.deepEqual(rendered.links, ["https://example.com/mil"]);
  }

  const unknownRef = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "引用了不存在的编号", sourceRef: "999" }] },
      { topic: "军事", items: [] },
    ],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 5));
  assert.ok(unknownRef.includes("999") && unknownRef.includes("AI"), unknownRef);

  const duplicated = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
      { topic: "军事", items: [{ summary: "同一条被引用两次", sourceRef: "0" }] },
    ],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 5));
  assert.ok(duplicated.includes("重复") && duplicated.includes("0"), duplicated);

  for (const summary of ["长".repeat(61), "带链接的摘要 https://example.com/x"]) {
    const badSummary = reasonOf(validateNewsDigest({
      sections: [
        { topic: "AI", items: [{ summary, sourceRef: "0" }] },
        { topic: "军事", items: [] },
      ],
      closing: "今天先聊这些",
    }, MULTI_FEEDS, input, 5));
    assert.ok(badSummary.includes("AI") && badSummary.includes("第 1 条"), badSummary);
  }

  const badClosing = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
      { topic: "军事", items: [] },
    ],
    closing: "收".repeat(31),
  }, MULTI_FEEDS, input, 5));
  assert.ok(badClosing.includes("closing"), badClosing);

  const missingTopic = reasonOf(validateNewsDigest({
    sections: [{ topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] }],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 5));
  assert.ok(missingTopic.includes("军事"), missingTopic);

  const overLimit = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "第一条", sourceRef: "0" }, { summary: "第二条", sourceRef: "1" }] },
      { topic: "军事", items: [] },
    ],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 1));
  assert.ok(overLimit.includes("AI") && overLimit.includes("上限"), overLimit);

  const unknownTopic = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
      { topic: "军事", items: [] },
      { topic: "体育", items: [] },
    ],
    closing: "今天先聊这些",
  }, MULTI_FEEDS, input, 5));
  assert.ok(unknownTopic.includes("体育"), unknownTopic);
});

test("validateNewsDigest：closing 允许空串与纯空白（渲染不出现收尾行），超长 / 含链接 / 非字符串仍被拒", () => {
  const input = buildNewsCandidateInput(MULTI_FEEDS);
  const sections = [
    { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
    { topic: "军事", items: [] },
  ];
  // schema 允许空串、renderNewsBroadcast 对空 closing 不渲染收尾行：校验不得误报
  for (const closing of ["", "   ", "\n\t "]) {
    const result = validateNewsDigest({ sections, closing }, MULTI_FEEDS, input, 5);
    assert.equal(result.ok, true, `closing=${JSON.stringify(closing)} 应放行：${result.ok ? "" : result.reason}`);
    if (!result.ok) continue;
    assert.equal(result.digest.closing, "", "空白收尾应归一为空串");
    const rendered = renderNewsBroadcast(DAY, result.digest, input.index, BROADCAST_MESSAGES);
    assert.ok(rendered.text.includes("https://example.com/ai"), rendered.text);
    assert.equal(rendered.text.includes("——"), false, `空收尾不得渲染收尾行：${rendered.text}`);
  }
  // 中间空白收敛、首尾空白去除后仍有内容的收尾照常保留
  const padded = validateNewsDigest({ sections, closing: "  今天 先聊 这些 \t" }, MULTI_FEEDS, input, 5);
  assert.equal(padded.ok, true, padded.ok ? "" : padded.reason);
  if (padded.ok) assert.equal(padded.digest.closing, "今天 先聊 这些");

  // 30 字恰好合法；31 字 / 含链接 / 非字符串一律拒绝并给出带 closing 的中文错因
  const thirty = validateNewsDigest({ sections, closing: "收".repeat(30) }, MULTI_FEEDS, input, 5);
  assert.equal(thirty.ok, true, thirty.ok ? "" : thirty.reason);
  for (const closing of ["收".repeat(31), "详见 https://example.com/x", "详见 www.example.com", "详见 HTTP://EXAMPLE.COM", 42, null, { text: "x" }, ["x"]]) {
    const reason = reasonOf(validateNewsDigest({ sections, closing }, MULTI_FEEDS, input, 5));
    assert.ok(reason.includes("closing"), `closing=${JSON.stringify(closing)} → ${reason}`);
  }
});

test("validateNewsDigest：不同 sourceRef 指向同篇新闻（同 url+title）跨板块重复时拒绝，错因指出重复与双方编号", () => {
  const shared = { title: "同源同篇新闻", url: "https://example.com/shared", source: "ithome", publishedAt: "2026-11-07T00:00:00Z" };
  const feeds: NewsTopicFeed[] = [
    { topic: "AI", items: [shared] },
    { topic: "军事", items: [{ ...shared }, { title: "军事独有", url: "https://example.com/mil", source: "thepaper", publishedAt: "2026-11-07T00:00:00Z" }] },
  ];
  const input = buildNewsCandidateInput(feeds);
  const reason = reasonOf(validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "首条", sourceRef: "0" }] },
      { topic: "军事", items: [{ summary: "换编号重复同篇", sourceRef: "1" }, { summary: "军事独有", sourceRef: "2" }] },
    ],
    closing: "今天先聊这些",
  }, feeds, input, 5));
  assert.ok(reason.includes("重复"), reason);
  assert.ok(reason.includes("军事") && reason.includes("第 1 条"), reason);
  assert.ok(reason.includes('"1"') && reason.includes('"0"'), reason);

  // 同标题不同链接（60s 共用日链）或同链接不同标题不算同篇，照常放行
  const nearFeeds: NewsTopicFeed[] = [
    { topic: "AI", items: [shared] },
    {
      topic: "军事",
      items: [
        { ...shared, url: "https://example.com/mil-same-title" },
        { ...shared, title: "同链接不同标题" },
        { title: "军事独有", url: "https://example.com/mil", source: "thepaper", publishedAt: "2026-11-07T00:00:00Z" },
      ],
    },
  ];
  const near = validateNewsDigest({
    sections: [
      { topic: "AI", items: [{ summary: "首条", sourceRef: "0" }] },
      { topic: "军事", items: [{ summary: "同题异链", sourceRef: "1" }, { summary: "同链异题", sourceRef: "2" }, { summary: "军事独有", sourceRef: "3" }] },
    ],
    closing: "今天先聊这些",
  }, nearFeeds, buildNewsCandidateInput(nearFeeds), 5);
  assert.equal(near.ok, true, near.ok ? "" : near.reason);
});

test("renderNewsBroadcast：单条超预算只跳过该条，不连坐截断后续板块，无条目板块不留孤立标题", () => {
  const longUrl = "https://example.com/mil/" + "m".repeat(196);
  assert.equal(longUrl.length, 220);
  const feeds = [
    feedOf("AI", ["https://example.com/ai"]),
    feedOf("军事", [longUrl]),
    feedOf("趣闻", ["https://example.com/fun"]),
  ];
  const index = buildNewsCandidateInput(feeds).index;

  // 1. 第 2 板块唯一条目放不下：跳过它继续渲染第 3 板块，且不留孤立「▸ 军事」
  const rendered = renderNewsBroadcast(DAY, {
    sections: [
      { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
      { topic: "军事", items: [{ summary: "超长链接放不下", sourceRef: "1" }] },
      { topic: "趣闻", items: [{ summary: "趣闻一则", sourceRef: "2" }] },
    ],
    closing: "今天先聊这些",
  }, index, BROADCAST_MESSAGES, 260);
  assert.ok(rendered.text.includes("https://example.com/ai"), rendered.text);
  assert.ok(rendered.text.includes("https://example.com/fun"), rendered.text);
  assert.equal(rendered.text.includes("▸ 军事"), false, rendered.text);
  assert.deepEqual(rendered.links, ["https://example.com/ai", "https://example.com/fun"]);
  assert.ok(rendered.text.length <= 260, String(rendered.text.length));

  // 2. 同板块第 1 条超预算、第 2 条放得下：板块标题与第 2 条都要保留
  const sameSection = renderNewsBroadcast(DAY, {
    sections: [{ topic: "军事", items: [{ summary: "超长链接", sourceRef: "0" }, { summary: "短讯", sourceRef: "1" }] }],
    closing: "",
  }, buildNewsCandidateInput([feedOf("军事", [longUrl, "https://example.com/short"])]).index, BROADCAST_MESSAGES, 200);
  assert.ok(sameSection.text.includes("▸ 军事"), sameSection.text);
  assert.deepEqual(sameSection.links, ["https://example.com/short"]);

  // 3. 全篇一条也放不下：返回空成品，不发只有头部与收尾的空早报
  const empty = renderNewsBroadcast(DAY, {
    sections: [{ topic: "军事", items: [{ summary: "超长链接", sourceRef: "0" }] }],
    closing: "今天先聊这些",
  }, buildNewsCandidateInput([feedOf("军事", [longUrl])]).index, BROADCAST_MESSAGES, 60);
  assert.deepEqual(empty, { text: "", links: [] });
});

test("renderNewsBroadcast：默认预算放宽到 1200 字，多板块 6 条正常新闻不被旧 500 上限腰斩", () => {
  assert.equal(NEWS_BROADCAST_MAX_CHARS, 1200);
  const url = (n: number) => `https://example.com/news/${n}/` + "n".repeat(45);
  const feeds = [feedOf("AI", [url(1), url(2)]), feedOf("时政", [url(3), url(4)]), feedOf("趣闻", [url(5), url(6)])];
  const input = buildNewsCandidateInput(feeds);
  const digest = {
    sections: feeds.map((feed, s) => ({
      topic: feed.topic,
      items: feed.items.map((_, i) => ({ summary: `${feed.topic}摘要${s}${i}`.padEnd(50, "字"), sourceRef: String(s * 2 + i) })),
    })),
    closing: "今天先聊这些",
  };
  const rendered = renderNewsBroadcast(DAY, digest, input.index, BROADCAST_MESSAGES);
  assert.equal(rendered.links.length, 6);
  assert.deepEqual(rendered.links, feeds.flatMap((feed) => feed.items.map((item) => item.url)));
  assert.ok(rendered.text.length > 500, String(rendered.text.length));
  assert.ok(rendered.text.length <= NEWS_BROADCAST_MAX_CHARS, String(rendered.text.length));
});
