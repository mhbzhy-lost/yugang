/**
 * 新闻成品校验、渲染与 durable 账本 CAS 回归（状态机 / Agent / 发布路径见 test/news-agent.test.ts）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNewsCandidateInput,
  NEWS_ITEM_SUMMARY_MAX_CHARS,
  NEWS_SECTION_INTERVAL_MS,
  prioritySourcesByTopicOf,
  renderNewsBroadcast,
  topicLimitsOf,
  topicOutputLimitOf,
  validateNewsDigest,
} from "../src/external/news-broadcast.ts";
import {
  NEWS_MAX_ATTEMPTS,
  NEWS_RECOVERY_WINDOW_MS,
  newsRunKeyOf,
  type NewsRunRecord,
} from "../src/external/news-runs.ts";
import { createNewsClient, newsSourceLabelOf, type NewsTopicFeed } from "../src/external/news-client.ts";
import { NEWS_DEFAULTS } from "../src/news-config.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createNewsRunStore } from "../src/external/news-runs.ts";
import { createNewsJob, type NewsJobDeps } from "../src/external/news-job.ts";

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
    assert.deepEqual(rendered.messages, [rendered.text], "单板块成品就是一条独立消息");
    assert.ok(rendered.text.startsWith(`「${DAY} 新闻速递」\n▸ AI\n· 模型发布新能力（`) && rendered.text.endsWith("\n——今天先聊这些"), rendered.text);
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

test("validateNewsDigest 支持按 topic 独立上限：topicLimits 优先，未登记板块回落 perTopicOutput", () => {
  assert.equal(NEWS_ITEM_SUMMARY_MAX_CHARS, 60);
  assert.equal(NEWS_SECTION_INTERVAL_MS, 3_000, "多板块独立消息之间固定 3 秒间隔");
  const topicLimits = new Map([["AI", 4], ["军事", 2]]);
  const urlsOf = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `https://example.com/${prefix}/${i}`);
  const feeds = [feedOf("AI", urlsOf("ai", 5)), feedOf("军事", urlsOf("mil", 3)), feedOf("时政", urlsOf("pol", 6))];
  const input = buildNewsCandidateInput(feeds);
  const sectionsOf = (counts: Record<string, number>) =>
    feeds.map((feed) => ({
      topic: feed.topic,
      items: [...input.refsByTopic.get(feed.topic)!].slice(0, counts[feed.topic] ?? 0).map((sourceRef) => ({ summary: `摘要 ${sourceRef}`, sourceRef })),
    }));
  const check = (counts: Record<string, number>) =>
    validateNewsDigest({ sections: sectionsOf(counts), closing: "今天先聊这些" }, feeds, input, 5, topicLimits);

  // AI 专属上限 4：4 条通过、5 条拒绝；军事专属上限 2：2 条通过、3 条拒绝
  const ok = check({ AI: 4, 军事: 2 });
  assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);
  const aiFive = reasonOf(check({ AI: 5, 军事: 1 }));
  assert.ok(aiFive.includes("AI") && aiFive.includes("上限") && aiFive.includes("4"), aiFive);
  const milThree = reasonOf(check({ AI: 1, 军事: 3 }));
  assert.ok(milThree.includes("军事") && milThree.includes("2"), milThree);

  // 未登记在 topicLimits 的板块回落 perTopicOutput（5）：时政 5 条通过、6 条拒绝
  assert.equal(check({ AI: 1, 军事: 1, 时政: 5 }).ok, true);
  const polSix = reasonOf(check({ 时政: 6 }));
  assert.ok(polSix.includes("时政") && polSix.includes("5"), polSix);
  // 不传 topicLimits 时所有板块统一按 perTopicOutput
  assert.equal(validateNewsDigest({ sections: sectionsOf({ AI: 5 }), closing: "" }, feeds, input, 5).ok, true);

  // 单条 summary 超 60 字仍被拒绝，错因定位到板块与条序
  const longSummary = reasonOf(validateNewsDigest({
    sections: [{ topic: "AI", items: [{ summary: "长".repeat(NEWS_ITEM_SUMMARY_MAX_CHARS + 1), sourceRef: "0" }] }],
    closing: "",
  }, feeds, input, 5, topicLimits));
  assert.ok(longSummary.includes("AI") && longSummary.includes("第 1 条"), longSummary);

  // 非法 / 缺失的上限一律回落，不放大也不锁死
  assert.equal(topicOutputLimitOf("军事", 5, topicLimits), 2);
  assert.equal(topicOutputLimitOf("时政", 5, topicLimits), 5);
  assert.equal(topicOutputLimitOf("AI", 5), 5);
  assert.equal(topicOutputLimitOf("AI", 5, new Map([["AI", 0], ["军事", 2.5], ["时政", Number.NaN]])), 5);

  // 缺省配置：五个板块的 maxOutput 与 AI 的重点来源进映射，未配置的板块不挂键
  assert.deepEqual([...topicLimitsOf(NEWS_DEFAULTS.topics)], [["AI", 4], ["科技数码", 2], ["时政", 2], ["军事", 2], ["趣闻二次元", 2]]);
  assert.deepEqual([...prioritySourcesByTopicOf(NEWS_DEFAULTS.topics)], [["AI", ["github"]]]);
  assert.equal(topicLimitsOf([{ name: "甲", sources: [] }]).size, 0);
  assert.equal(prioritySourcesByTopicOf([{ name: "甲", sources: [], prioritySources: [] }]).size, 0, "空数组不挂键");
});

test("renderNewsBroadcast：sourceRef 无效的条目跳过、无条目板块不留孤立标题，全部无效返回空三元组", () => {
  const feeds = [
    feedOf("AI", ["https://example.com/ai"]),
    feedOf("军事", ["https://example.com/mil"]),
    feedOf("趣闻", ["https://example.com/fun"]),
  ];
  const index = buildNewsCandidateInput(feeds).index;

  // 1. 中间板块唯一条目 sourceRef 无效：整个板块跳过且不留孤立「▸ 军事」，日期头落首板块、收尾语落末板块
  const rendered = renderNewsBroadcast(DAY, {
    sections: [
      { topic: "AI", items: [{ summary: "模型发布新能力", sourceRef: "0" }] },
      { topic: "军事", items: [{ summary: "引用了无效编号", sourceRef: "999" }] },
      { topic: "趣闻", items: [{ summary: "趣闻一则", sourceRef: "2" }] },
    ],
    closing: "今天先聊这些",
  }, index, BROADCAST_MESSAGES);
  assert.equal(rendered.messages.length, 2, rendered.text);
  assert.ok(rendered.messages[0]!.startsWith(`「${DAY} 新闻速递」\n▸ AI\n· 模型发布新能力（`), rendered.text);
  assert.equal(rendered.messages[0]!.includes("——"), false, rendered.text);
  assert.ok(rendered.messages[1]!.startsWith("▸ 趣闻\n· 趣闻一则（") && rendered.messages[1]!.endsWith("\n——今天先聊这些"), rendered.text);
  assert.equal(rendered.text.includes("▸ 军事"), false, rendered.text);
  assert.deepEqual(rendered.links, ["https://example.com/ai", "https://example.com/fun"]);

  // 2. 同板块第 1 条无效、第 2 条有效：板块标题与第 2 条都要保留
  const sameSection = renderNewsBroadcast(DAY, {
    sections: [{ topic: "军事", items: [{ summary: "无效引用", sourceRef: "999" }, { summary: "短讯", sourceRef: "1" }] }],
    closing: "",
  }, buildNewsCandidateInput([feedOf("军事", ["https://example.com/mil", "https://example.com/short"])]).index, BROADCAST_MESSAGES);
  assert.deepEqual(sameSection.messages, [`「${DAY} 新闻速递」\n▸ 军事\n· 短讯（${newsSourceLabelOf("ithome")}）https://example.com/short`]);

  // 3. 全部 sourceRef 无效：返回空三元组，不发只有头部与收尾的空早报
  const empty = renderNewsBroadcast(DAY, {
    sections: [{ topic: "军事", items: [{ summary: "无效引用", sourceRef: "999" }] }],
    closing: "今天先聊这些",
  }, buildNewsCandidateInput([feedOf("军事", ["https://example.com/mil"])]).index, BROADCAST_MESSAGES);
  assert.deepEqual(empty, { text: "", messages: [], links: [] });
});

test("renderNewsBroadcast 取消总长截断并按非空板块输出独立 messages", () => {
  const quota: Record<string, number> = { AI: 4, 科技数码: 2, 时政: 2, 军事: 2, 趣闻二次元: 2 };
  let seq = 0;
  const url = () => `https://example.com/news/${seq}/` + "n".repeat(90);
  const feeds = Object.keys(quota).map((topic) => feedOf(topic, Array.from({ length: quota[topic]! }, url)));
  const input = buildNewsCandidateInput(feeds);
  let ref = 0;
  const raw = {
    sections: feeds.map((feed) => ({
      topic: feed.topic,
      items: feed.items.map((_, i) => ({ summary: `${feed.topic}摘要${i}`.padEnd(50, "字"), sourceRef: String(ref++) })),
    })),
    closing: "今天先聊这些",
  };
  // 先过校验：每条摘要均 ≤60 字、板块条数在各自上限内
  const checked = validateNewsDigest(raw, feeds, input, 5, topicLimitsOf(NEWS_DEFAULTS.topics));
  assert.equal(checked.ok, true, checked.ok ? "" : checked.reason);
  if (!checked.ok) return;

  const rendered = renderNewsBroadcast(DAY, checked.digest, input.index, BROADCAST_MESSAGES);
  assert.ok(rendered.text.length > 1800, `夹具总字数应远超旧 1200 上限：${rendered.text.length}`);
  assert.equal(rendered.messages.length, 5, "5 个非空板块 → 5 条独立消息，全部完整保留");
  assert.equal(rendered.links.length, 12);
  assert.deepEqual(rendered.links, feeds.flatMap((feed) => feed.items.map((item) => item.url)));
  // 首板块：日期头 + 板块标题 + 4 条，不带收尾语
  assert.ok(rendered.messages[0]!.startsWith(`「${DAY} 新闻速递」\n▸ AI\n`), rendered.messages[0]);
  assert.equal(rendered.messages[0]!.includes("——"), false, rendered.messages[0]);
  assert.equal(rendered.messages[0]!.split("\n").length, 1 + 1 + 4);
  // 中间板块：只含自己的板块标题与 2 条，不带日期头也不带收尾语
  for (const [index, topic] of [[1, "科技数码"], [2, "时政"], [3, "军事"]] as const) {
    const message = rendered.messages[index]!;
    assert.ok(message.startsWith(`▸ ${topic}\n`), message);
    assert.equal(message.includes("新闻速递"), false, message);
    assert.equal(message.includes("——"), false, message);
    assert.equal(message.split("\n").length, 1 + 2, message);
  }
  // 末板块：板块标题 + 2 条 + 收尾语
  assert.ok(rendered.messages[4]!.startsWith("▸ 趣闻二次元\n") && rendered.messages[4]!.endsWith("\n——今天先聊这些"), rendered.messages[4]);
  // text 就是各板块消息以空行相连
  assert.equal(rendered.text, rendered.messages.join("\n\n"));

  // 仅有 1 个非空板块：一条消息同时含日期头与收尾语
  const single = renderNewsBroadcast(DAY, { sections: [checked.digest.sections[0]!], closing: "今天先聊这些" }, input.index, BROADCAST_MESSAGES);
  assert.equal(single.messages.length, 1);
  assert.ok(single.messages[0]!.startsWith(`「${DAY} 新闻速递」\n▸ AI\n`) && single.messages[0]!.endsWith("\n——今天先聊这些"), single.text);

  // 全空 / 全部 sourceRef 无效 / 缺核心模板：空三元组
  assert.deepEqual(renderNewsBroadcast(DAY, { sections: [], closing: "今天先聊这些" }, input.index, BROADCAST_MESSAGES), { text: "", messages: [], links: [] });
  assert.deepEqual(
    renderNewsBroadcast(DAY, { sections: [{ topic: "AI", items: [{ summary: "无效引用", sourceRef: "999" }] }], closing: "" }, input.index, BROADCAST_MESSAGES),
    { text: "", messages: [], links: [] },
  );
  assert.deepEqual(renderNewsBroadcast(DAY, checked.digest, input.index, { ...BROADCAST_MESSAGES, news_header: "" }), { text: "", messages: [], links: [] });
  assert.deepEqual(renderNewsBroadcast(DAY, checked.digest, input.index, { ...BROADCAST_MESSAGES, news_topic: "" }), { text: "", messages: [], links: [] });
  assert.deepEqual(renderNewsBroadcast(DAY, checked.digest, input.index, { ...BROADCAST_MESSAGES, news_item: "" }), { text: "", messages: [], links: [] });
  // 收尾模板缺失只是不渲染收尾语，其余板块照常
  const noClosing = renderNewsBroadcast(DAY, checked.digest, input.index, { ...BROADCAST_MESSAGES, news_closing: "" });
  assert.equal(noClosing.messages.length, 5);
  assert.equal(noClosing.text.includes("——"), false);
});

test("news-client：!res.ok 与 content-length 超限均 cancel body；parseRss 混合节点 textOf 与 GBK 编码解码", async () => {
  // 1. !res.ok 与 content-length 超限均 cancel body（不 abort 信号，与超时语义解耦）
  {
    let errCancelled = false;
    let overCancelled = false;
    let call = 0;
    const client = createNewsClient({
      fetchImpl: (async () => {
        call += 1;
        if (call === 1) {
          return new Response(new ReadableStream({ start() {}, cancel() { errCancelled = true; } }), { status: 503 });
        }
        return new Response(new ReadableStream({ start() {}, cancel() { overCancelled = true; } }), {
          status: 200,
          headers: { "content-length": String(5_000_000) },
        });
      }) as unknown as typeof fetch,
    });
    await assert.rejects(client.fetchSource("ithome"), /HTTP 503/);
    assert.equal(errCancelled, true, "!res.ok 应 cancel body");
    await assert.rejects(client.fetchSource("ithome"), /响应超限/);
    assert.equal(overCancelled, true, "content-length 超限应 cancel body");
  }

  // 2. parseRss 混合节点 textOf（含子节点 / 数组）与 GBK XML encoding（人民网 RSS）
  {
    const gbkBytes = Buffer.from([
      ...Buffer.from('<?xml version="1.0" encoding="GBK"?><rss><channel><item><title>'),
      0xd6, 0xd0, 0xce, 0xc4, // "中文" in GBK
      ...Buffer.from('<b>新闻</b></title><link>https://example.com/gbk</link><link>https://example.com/dup</link><description>简介<i>补充</i></description></item></channel></rss>'),
    ]);
    const client = createNewsClient({
      fetchImpl: (async () =>
        new Response(gbkBytes, {
          status: 200,
          headers: { "content-type": "application/rss+xml" },
        })) as unknown as typeof fetch,
    });
    const items = await client.fetchSource("people");
    assert.equal(items.length, 1);
    assert.ok(items[0]!.title.includes("中文"), `GBK 标题应正确解码，实际: ${items[0]!.title}`);
    assert.equal(items[0]!.url, "https://example.com/gbk", "多个 link 节点取第一个");
  }
});

/** news-job 守卫用的假时钟（setTimer / clearTimer 可推进）。 */
class FakeClock {
  readonly start: number;
  now: number;
  seq = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  constructor(start: number) {
    this.start = start;
    this.now = start;
  }
  setTimer = (callback: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + Math.max(0, ms), callback });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  async advanceTo(at: number): Promise<void> {
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= at).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      due[1].callback();
      await flush();
    }
    this.now = Math.max(this.now, at);
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function jobFixture(clock: FakeClock, collect: NewsJobDeps["collect"], agent?: NewsJobDeps["agent"]): { job: ReturnType<typeof createNewsJob>; store: ReturnType<typeof createNewsRunStore>; calls: { agent: number } } {
  const session = createSession(new MemoryStorage());
  const store = createNewsRunStore(session, BACKGROUND_CONTEXT, () => clock.now);
  const calls = { agent: 0 };
  const deps: NewsJobDeps = {
    store,
    now: () => clock.now,
    collect,
    candidates: buildNewsCandidateInput,
    bind: async () => ({ conversationId: "7", effectivePersona: "默认", mappingKey: CHAT }),
    bindExisting: async () => undefined,
    agent: async () => {
      calls.agent += 1;
      return agent ? agent() : { ok: true, broadcast: { text: "早报", links: ["https://example.com/ai"] } };
    },
    enqueue: async () => {},
    drain: async () => 1,
    outbox: async () => "sent",
    log: () => {},
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  };
  return { job: createNewsJob(deps), store, calls };
}

test("news-job：collect 返回空料触发 15s → 30s 退避而非零延迟紧循环；退避期 stop() 立即唤醒 start() 收尾、零 Agent 调用", async () => {
  // 1. 空候选退避：第 1 次 0s 空料 → 15s 后第 2 次仍空 → 30s 后第 3 次有料 → 改写 → done
  {
    const clock = new FakeClock(new Date(`${DAY}T10:30:00+08:00`).getTime());
    const times: number[] = [];
    let attempt = 0;
    const { job, store, calls } = jobFixture(clock, async () => {
      times.push(clock.now - clock.start);
      attempt += 1;
      if (attempt <= 2) return [];
      return structuredClone(FEEDS);
    });
    const starting = job.start("10:30", DAY, CHAT);
    await flush();
    assert.deepEqual(times, [0], "启动只触发第 1 次 collect，不得零延迟紧循环");
    assert.equal(calls.agent, 0, "空料不起 Agent");
    await clock.advanceTo(clock.start + 14_000);
    assert.deepEqual(times, [0], "14s 仍未重试");
    await clock.advanceTo(clock.start + 15_000);
    assert.deepEqual(times, [0, 15_000], "第 1 次空料退避 15s");
    await clock.advanceTo(clock.start + 44_000);
    assert.deepEqual(times, [0, 15_000], "第 2 次空料退避 30s（44s 仍未重试）");
    await clock.advanceTo(clock.start + 45_000);
    assert.deepEqual(times, [0, 15_000, 45_000], "45s 触发第 3 次 collect 并成功");
    await starting;
    assert.equal(calls.agent, 1);
    assert.equal((await store.read(DAY, GROUP))?.state, "done");
    assert.equal(clock.timers.size, 0, "发布后不留定时器");
  }

  // 2. 退避期 stop()：唤醒在途 start() 立即收尾，不留悬挂的作业 promise；零 Agent 调用；账本保持 running
  {
    const clock = new FakeClock(new Date(`${DAY}T10:30:00+08:00`).getTime());
    let collects = 0;
    const { job, store, calls } = jobFixture(clock, async () => {
      collects += 1;
      return [];
    });
    const starting = job.start("10:30", DAY, CHAT);
    await flush();
    assert.equal(collects, 1);
    assert.equal(clock.timers.size, 2, "在途期间只有看门狗 + 一次退避定时器");
    job.stop();
    await Promise.race([starting, new Promise((_, reject) => setTimeout(() => reject(new Error("stop() 后 start() 仍悬挂，退避未被唤醒")), 1_000))]);
    assert.equal(collects, 1, "stop() 后不再重试 collect");
    assert.equal(calls.agent, 0, "零 Agent 调用");
    assert.equal(clock.timers.size, 0, "stop() 清空全部定时器");
    const run = await store.read(DAY, GROUP);
    assert.equal(run?.state, "running", "stop 不改账本状态，留给下次 recover / start");
  }
});
