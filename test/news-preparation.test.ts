import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildNewsCandidateInput,
  NEWS_BROADCAST_MAX_CHARS,
  renderNewsBroadcast,
  validateNewsDigest,
} from "../src/external/news-broadcast.ts";
import { createNewsFreeze, NewsFrozenError, splitNewsBurst } from "../src/external/news-freeze.ts";
import { createNewsJob, newsScheduledStartAt, type NewsJobDeps } from "../src/external/news-job.ts";
import {
  NEWS_MAX_ATTEMPTS,
  NEWS_RECOVERY_WINDOW_MS,
  newsOutboxKeyOf,
  newsRunKeyOf,
  type NewsFailStatus,
  type NewsPrepareStatus,
  type NewsPublishStatus,
  type NewsRunRecord,
  type NewsRunStore,
} from "../src/external/news-runs.ts";
import { createNewsClient, type NewsTopicFeed } from "../src/external/news-client.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createNewsRunStore } from "../src/external/news-runs.ts";

const DAY = "2026-11-07";
const GROUP = "10001";
const CHAT = `qq:group:${GROUP}`;
const RUN_ID = newsRunKeyOf(DAY, GROUP);
const START = newsScheduledStartAt(DAY, "10:30", Date.now());
const PUBLISH = START + 10 * 60_000;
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

interface Box { key: string; status: "queued" | "sending"; at: number }

class MemoryRuns implements NewsRunStore {
  runs = new Map<string, NewsRunRecord>();
  boxes = new Map<string, Box[]>();
  beforePublish?: () => void;
  afterPublish?: () => void;
  readHook?: () => Promise<void>;

  async read(day: string, group: string) {
    await this.readHook?.();
    const run = this.runs.get(newsRunKeyOf(day, group));
    return run ? structuredClone(run) : undefined;
  }
  async list() { return [...this.runs.values()].map((run) => structuredClone(run)); }
  async create(run: NewsRunRecord) {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    if (this.runs.has(key)) return false;
    this.runs.set(key, structuredClone(run));
    return true;
  }
  async claim(day: string, group: string, now: number) {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "preparing" || run.publishAt === undefined || run.attempts === undefined) return undefined;
    if (run.attempts >= NEWS_MAX_ATTEMPTS || now >= run.publishAt) return undefined;
    run.attempts++;
    return structuredClone(run);
  }
  async prepare(input: { day: string; group: string; attempt: number; conversationId: string; now: number; broadcast: { text: string; links: string[] } }): Promise<NewsPrepareStatus> {
    const run = this.runs.get(newsRunKeyOf(input.day, input.group));
    if (!run || run.state === "done" || run.state === "failed") return "terminal";
    if (run.state === "prepared" || run.attempts !== input.attempt || run.conversationId !== input.conversationId) return "stale";
    if (run.state !== "preparing") return "terminal";
    if (run.publishAt !== undefined && input.now >= run.publishAt) return "expired";
    run.state = "prepared";
    run.preparedAt = input.now;
    run.broadcast = structuredClone(input.broadcast);
    return "prepared";
  }
  async fail(day: string, group: string, reason: string, now: number): Promise<NewsFailStatus> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run) return "stale";
    if (run.state === "prepared") return "prepared";
    if (run.state === "done") return "done";
    if (run.state !== "preparing" && run.state !== "running") return "stale";
    run.state = "failed";
    run.error = reason;
    run.finishedAt = now;
    return "failed";
  }
  async miss(day: string, group: string, now: number): Promise<NewsFailStatus> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "prepared" || run.publishAt === undefined) return "stale";
    if (now - run.publishAt <= NEWS_RECOVERY_WINDOW_MS) return "prepared";
    run.state = "failed";
    run.error = "missed_window";
    run.finishedAt = now;
    return "failed";
  }
  async publish(day: string, group: string, now: number): Promise<NewsPublishStatus> {
    this.beforePublish?.();
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run) return "missing";
    if (run.state === "done") return "already_done";
    if (run.state !== "prepared" || !run.broadcast || !run.conversationId) return "not_prepared";
    const box = this.boxes.get(run.conversationId) ?? [];
    this.boxes.set(run.conversationId, box);
    const key = newsOutboxKeyOf(day, group);
    if (!box.some((item) => item.key === key)) box.push({ key, status: "queued", at: now });
    run.state = "done";
    run.finishedAt = now;
    this.afterPublish?.();
    return "done";
  }
}

class Clock {
  now = START;
  seq = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  setTimer = (callback: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + Math.max(0, ms), callback });
    return id;
  };
  clearTimer = (handle: unknown): void => { this.timers.delete(handle as number); };
  async advanceTo(at: number): Promise<void> {
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= at)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      due[1].callback();
      await flush();
    }
    this.now = at;
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}

function runRecord(state: "preparing" | "prepared" = "preparing"): NewsRunRecord {
  return {
    localDay: DAY,
    targetGroup: GROUP,
    state,
    scheduledStartAt: START,
    startedAt: START,
    publishAt: PUBLISH,
    attempts: state === "prepared" ? 1 : 0,
    conversationId: "7",
    effectivePersona: "人格A",
    mappingKey: `${CHAT}#人格A`,
    ...(state === "prepared" ? { broadcast: { text: "虚构新闻 https://example.com/ai", links: ["https://example.com/ai"] } } : {}),
  };
}

function fixture(options: {
  store?: MemoryRuns;
  clock?: Clock;
  submit?: NewsJobDeps["submit"];
  collect?: NewsJobDeps["collect"];
  waitIdle?: NewsJobDeps["waitIdle"];
  drain?: NewsJobDeps["drain"];
} = {}) {
  const store = options.store ?? new MemoryRuns();
  const clock = options.clock ?? new Clock();
  const freeze = createNewsFreeze(() => clock.now);
  const candidates = new Map<string, unknown>();
  const calls = { submit: 0, collect: 0, abort: 0, drain: 0, compact: 0 };
  const logs: string[] = [];
  const deps: NewsJobDeps = {
    store,
    now: () => clock.now,
    collect: options.collect ?? (async () => { calls.collect++; return structuredClone(FEEDS); }),
    candidates: buildNewsCandidateInput,
    bind: async () => ({ conversationId: "7", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` }),
    bindExisting: async (run) => ({
      conversationId: run.conversationId!,
      effectivePersona: run.effectivePersona!,
      mappingKey: run.mappingKey!,
    }),
    freeze: (chatKey, run) => freeze.freeze(chatKey, {
      runId: newsRunKeyOf(run.localDay, run.targetGroup),
      conversationId: run.conversationId!,
      attempt: run.attempts!,
      publishAt: run.publishAt!,
    }),
    attempt: freeze.attempt,
    expire: freeze.expire,
    unfreeze: freeze.unfreeze,
    setCandidates: (key, value) => { if (value) candidates.set(key, value); else candidates.delete(key); },
    submit: options.submit ?? (async ({ run, attempt }) => {
      calls.submit++;
      await store.prepare({
        day: run.localDay,
        group: run.targetGroup,
        attempt,
        conversationId: run.conversationId!,
        now: clock.now,
        broadcast: { text: "虚构新闻 https://example.com/ai", links: ["https://example.com/ai"] },
      });
      return "done";
    }),
    waitIdle: options.waitIdle ?? (async () => true),
    abort: async () => { calls.abort++; },
    drain: options.drain ?? (async () => { calls.drain++; return 0; }),
    outbox: async (conversationId, key) => store.boxes.get(conversationId)?.find((item) => item.key === key)?.status ?? "absent",
    log: (message) => logs.push(message),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  };
  return { store, clock, freeze, candidates, calls, logs, deps, job: createNewsJob(deps) };
}

test("R1 冻结与 ambient 竞态由最终闸拒绝并整拍回收", async () => {
  const freeze = createNewsFreeze(() => START);
  freeze.freeze(CHAT, { runId: RUN_ID, conversationId: "7", attempt: 1, publishAt: PUBLISH });
  assert.throws(() => freeze.assert(CHAT, "7", { kind: "ambient", mentionsBot: false }), NewsFrozenError);
  const batch = [{ id: 1 }, { id: 2 }];
  const recycled: number[] = [];
  try {
    freeze.assert(CHAT, "7", { kind: "ambient", mentionsBot: false });
  } catch (error) {
    assert.ok(error instanceof NewsFrozenError);
    recycled.push(...batch.map((item) => item.id));
  }
  assert.deepEqual(recycled, [1, 2]);
  freeze.attempt(CHAT, RUN_ID, 1);
  assert.doesNotThrow(() => freeze.assert(CHAT, "7", {
    kind: "news", mentionsBot: false, newsRunId: RUN_ID, newsAttempt: 1,
  }));
});

test("R2 混合 burst 拆成 @ 机械接待与非 @ 回收", () => {
  const split = splitNewsBurst([
    { id: 1, mentionsBot: true },
    { id: 2, mentionsBot: false },
    { id: 3, mentionsBot: true },
    { id: 4, mentionsBot: false },
  ]);
  assert.deepEqual(split.mentions.map((item) => item.id), [1, 3]);
  assert.deepEqual(split.nonMentions.map((item) => item.id), [2, 4]);
});

test("R3 取料越过 deadline 后不得起模型，超时解冻并落账", async () => {
  let release!: (feeds: NewsTopicFeed[]) => void;
  const pending = new Promise<NewsTopicFeed[]>((resolve) => { release = resolve; });
  const f = fixture({ collect: () => pending });
  const starting = f.job.start("10:30", DAY, CHAT, 10);
  await flush();
  await f.clock.advanceTo(PUBLISH);
  release(FEEDS);
  await starting;
  assert.equal(f.calls.submit, 0);
  assert.equal((await f.store.read(DAY, GROUP))?.error, "news_timeout");
  assert.equal(f.freeze.has(CHAT), false);
});

test("R4 第 4 次失败与成功并发只有一个终局，旧 attempt 不能覆盖", async () => {
  const f = fixture({ submit: async ({ run, attempt }) => {
    f.calls.submit++;
    if (attempt < NEWS_MAX_ATTEMPTS) return "done";
    const [prepared, failed] = await Promise.all([
      f.store.prepare({ day: DAY, group: GROUP, attempt, conversationId: "7", now: f.clock.now, broadcast: { text: "ok", links: ["https://example.com/ai"] } }),
      f.store.fail(DAY, GROUP, "attempts_exhausted", f.clock.now),
    ]);
    assert.equal(prepared, "prepared");
    assert.equal(failed, "prepared");
    assert.equal(await f.store.prepare({ day: DAY, group: GROUP, attempt: attempt - 1, conversationId: "7", now: f.clock.now, broadcast: { text: "stale", links: ["x"] } }), "stale");
    return "done";
  } });
  await f.job.start("10:30", DAY, CHAT, 10);
  assert.equal(f.calls.submit, NEWS_MAX_ATTEMPTS);
  assert.equal((await f.store.read(DAY, GROUP))?.state, "prepared");
  await f.clock.advanceTo(PUBLISH);
  assert.equal((await f.store.read(DAY, GROUP))?.state, "done");
});

test("R4 durable prepare 在 commit 内重取时间，截止后不能 prepared", async () => {
  let now = PUBLISH - 1;
  const session = createSession(new MemoryStorage());
  const store = createNewsRunStore(session, BACKGROUND_CONTEXT, () => now);
  await store.create(runRecord());
  await store.claim(DAY, GROUP, now);
  const input = {
    day: DAY,
    group: GROUP,
    attempt: 1,
    conversationId: "7",
    now,
    broadcast: { text: "过截止的成品", links: ["https://example.com/ai"] },
  };
  now = PUBLISH;
  assert.equal(await store.prepare(input), "expired");
  assert.equal((await store.read(DAY, GROUP))?.state, "preparing");
});

test("R5 prepared 与 timeout failed 并发时仍转发布", async () => {
  const store = new MemoryRuns();
  store.runs.set(RUN_ID, runRecord("prepared"));
  assert.equal(await store.fail(DAY, GROUP, "news_timeout", PUBLISH), "prepared");
  assert.equal(await store.publish(DAY, GROUP, PUBLISH), "done");
  assert.equal(store.boxes.get("7")?.length, 1);
});

test("R6 publish 与 recover 并发只入队一次", async () => {
  const store = new MemoryRuns();
  store.runs.set(RUN_ID, runRecord("prepared"));
  const f = fixture({ store });
  let concurrentRecovery: Promise<void> | undefined;
  store.beforePublish = () => {
    concurrentRecovery = f.job.recover((group) => `qq:group:${group}`);
  };
  await f.clock.advanceTo(PUBLISH);
  await f.job.recover((group) => `qq:group:${group}`);
  await concurrentRecovery;
  await f.job.recover((group) => `qq:group:${group}`);
  assert.equal(store.boxes.get("7")?.length, 1);
  assert.equal(f.calls.submit, 0);
});

test("R7 发布 commit 前后故障均可恢复且不重复入队", async () => {
  const store = new MemoryRuns();
  store.runs.set(RUN_ID, runRecord("prepared"));
  store.beforePublish = () => { throw new Error("before_commit"); };
  const first = fixture({ store });
  await first.job.recover((group) => `qq:group:${group}`);
  await first.clock.advanceTo(PUBLISH);
  assert.equal(store.boxes.size, 0);
  store.beforePublish = undefined;
  store.afterPublish = () => { throw new Error("after_commit"); };
  const second = fixture({ store });
  await second.job.recover((group) => `qq:group:${group}`);
  await second.clock.advanceTo(PUBLISH);
  await second.job.recover((group) => `qq:group:${group}`);
  assert.equal(store.boxes.get("7")?.length, 1);
});

test("R8 prepared 重启只发布；preparing 续剩余次数；陈旧成品不补发", async () => {
  const preparedStore = new MemoryRuns();
  preparedStore.runs.set(RUN_ID, runRecord("prepared"));
  const prepared = fixture({ store: preparedStore });
  await prepared.job.recover((group) => `qq:group:${group}`);
  await prepared.clock.advanceTo(PUBLISH);
  assert.equal(prepared.calls.submit, 0);
  assert.equal(preparedStore.boxes.get("7")?.length, 1);

  const preparingStore = new MemoryRuns();
  const preparingRun = runRecord();
  preparingRun.attempts = 2;
  preparingStore.runs.set(RUN_ID, preparingRun);
  const preparing = fixture({ store: preparingStore });
  await preparing.job.recover((group) => `qq:group:${group}`);
  assert.equal(preparing.calls.submit, 1);

  const staleStore = new MemoryRuns();
  staleStore.runs.set(RUN_ID, runRecord("prepared"));
  const stale = fixture({ store: staleStore });
  await stale.clock.advanceTo(PUBLISH + NEWS_RECOVERY_WINDOW_MS + 1);
  await stale.job.recover((group) => `qq:group:${group}`);
  assert.equal((await staleStore.read(DAY, GROUP))?.error, "missed_window");
  assert.equal(staleStore.boxes.size, 0);
});

test("R9 队首 sending 时新闻只排队，不跳过且冻结解除", async () => {
  const store = new MemoryRuns();
  store.runs.set(RUN_ID, runRecord("prepared"));
  store.boxes.set("7", [{ key: "old", status: "sending", at: START }]);
  const f = fixture({ store, drain: async () => 0 });
  await f.clock.advanceTo(PUBLISH);
  await f.job.recover((group) => `qq:group:${group}`);
  assert.deepEqual(store.boxes.get("7")?.map((item) => item.key), ["old", newsOutboxKeyOf(DAY, GROUP)]);
  assert.equal(store.boxes.get("7")?.[0]?.status, "sending");
  assert.equal(f.freeze.has(CHAT), false);
});

test("R10 冻结期切人格不改变 run 绑定，解冻后普通轮才走新会话", async () => {
  const f = fixture();
  await f.job.start("10:30", DAY, CHAT, 10);
  const run = await f.store.read(DAY, GROUP);
  assert.equal(run?.conversationId, "7");
  assert.equal(run?.effectivePersona, "人格A");
  assert.throws(() => f.freeze.assert(CHAT, "8", {
    kind: "news", mentionsBot: false, newsRunId: RUN_ID, newsAttempt: 1,
  }), NewsFrozenError);
  await f.clock.advanceTo(PUBLISH);
  assert.doesNotThrow(() => f.freeze.assert(CHAT, "8", { kind: "answer", mentionsBot: true }));
});

test("R11 新闻路径无 compact；其它群与私聊不受冻结影响", async () => {
  const f = fixture();
  await f.job.start("10:30", DAY, CHAT, 10);
  await f.clock.advanceTo(PUBLISH);
  const runtime = readFileSync(new URL("../src/app/rounds.ts", import.meta.url), "utf8");
  assert.ok(runtime.includes('if (roundKind === "news") return settled.status;'));
  assert.ok(runtime.includes('if (roundKind !== "news" && attempt === MAX_MODEL_ATTEMPTS'));
  assert.doesNotThrow(() => f.freeze.assert("qq:group:20002", "9", { kind: "ambient", mentionsBot: false }));
  assert.doesNotThrow(() => f.freeze.assert("qq:private:1", "10", { kind: "answer", mentionsBot: false }));
});

test("R12 存储悬挂时安全看门狗仍解冻且不伪造 durable 终态", async () => {
  const store = new MemoryRuns();
  let hang = false;
  store.readHook = async () => { if (hang) await new Promise<void>(() => {}); };
  const f = fixture({ store, submit: () => { f.calls.submit++; return new Promise<string>(() => {}); } });
  const starting = f.job.start("10:30", DAY, CHAT, 10);
  await flush();
  hang = true;
  await f.clock.advanceTo(PUBLISH + 5_000);
  assert.equal(f.freeze.has(CHAT), false);
  assert.equal(store.runs.get(RUN_ID)?.state, "preparing");
  await f.job.recover((group) => `qq:group:${group}`);
  assert.equal(f.calls.submit, 1, "看门狗只解冻，不释放执行权另起备料");
  void starting;
});

test("新闻配置与候选成品校验守住窗口合同", () => {
  const config = loadFishConfig().config.news;
  assert.equal(config.preparationMinutes, 10);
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

test("news-client：!res.ok 与 content-length 超限调用 body.cancel()；parseRss 走 textOf 并支持 GBK 编码", async () => {
  // 1. !res.ok 与 content-length 超限均 cancel body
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
    await assert.rejects(client.fetchSource("ithome"));
    assert.equal(errCancelled, true, "!res.ok 应 cancel body");
    await assert.rejects(client.fetchSource("ithome"));
    assert.equal(overCancelled, true, "content-length 超限应 cancel body");
  }

  // 2. parseRss 混合节点 textOf（含子节点/数组）与 GBK XML encoding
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
    assert.equal(items[0]!.url, "https://example.com/gbk");
  }
});

test("news-job：collect() 抛错或返回空数组时触发退避而非零延迟紧循环；stop() 重置 expired 与候选缓存", async () => {
  // 1. collect 抛错与返回空料均带 15s / 30s 退避
  {
    const times: number[] = [];
    let attempt = 0;
    const f = fixture({
      collect: async () => {
        times.push(f.clock.now - START);
        attempt += 1;
        if (attempt === 1) throw new Error("fetch_down");
        if (attempt === 2) return [];
        return structuredClone(FEEDS);
      },
    });
    const starting = f.job.start("10:30", DAY, CHAT, 10);
    await flush();
    // 刚启动时仅触发第 1 次 collect，未零延迟紧循环
    assert.deepEqual(times, [0]);
    // 推进 14s 仍未重试
    await f.clock.advanceTo(START + 14_000);
    assert.deepEqual(times, [0]);
    // 到 15s 触发第 2 次 collect（返回空数组）
    await f.clock.advanceTo(START + 15_000);
    assert.deepEqual(times, [0, 15_000]);
    // 第 2 次失败后退避 30s（到 15s+29s 仍未重试，15s+30s=45s 触发第 3 次并成功）
    await f.clock.advanceTo(START + 44_000);
    assert.deepEqual(times, [0, 15_000]);
    await f.clock.advanceTo(START + 45_000);
    assert.deepEqual(times, [0, 15_000, 45_000]);
    await starting;
    assert.equal((await f.store.read(DAY, GROUP))?.state, "prepared");
  }

  // 2. stop() 取消退避、清候选缓存与 expired
  {
    const f = fixture({
      collect: async () => {
        if (f.calls.collect === 0) {
          f.calls.collect += 1;
          return structuredClone(FEEDS);
        }
        return [];
      },
      submit: async () => {
        f.calls.submit += 1;
        return "retry";
      },
    });
    const starting = f.job.start("10:30", DAY, CHAT, 10);
    await flush();
    assert.equal(f.candidates.has(RUN_ID), true);
    f.job.stop();
    await starting;
    assert.equal(f.candidates.has(RUN_ID), false, "stop() 应清空候选缓存");
  }
});
