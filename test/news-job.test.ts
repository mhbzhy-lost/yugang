/**
 * 新闻作业硬超时纪元（F-d44680d99feb）：布尔 `timedOut` 会被 `finish` 清空，硬超时落账失败后，
 * 尚未返回的取料一回来续跑便脱离 15 分钟硬超时继续循环。改为单调递增的 `timeoutEpoch`（只增不清）后，
 * 超时事件对本次 execute 永久可见；再次 start / recover 续跑会重新 arm 看门狗。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { NewsCandidateInput } from "../src/external/news-broadcast.ts";
import type { NewsTopicFeed } from "../src/external/news-client.ts";
import {
  NEWS_JOB_TIMEOUT_MS,
  createNewsJob,
  newsScheduledStartAt,
  type NewsBroadcast,
  type NewsJobDeps,
} from "../src/external/news-job.ts";
import {
  NEWS_MAX_ATTEMPTS,
  newsRunKeyOf,
  type NewsRunRecord,
  type NewsRunStore,
} from "../src/external/news-runs.ts";

const DAY = "2026-12-15";
const GROUP = "900001";
const CHAT = `qq:group:${GROUP}`;
const FEEDS: NewsTopicFeed[] = [
  { topic: "AI", items: [{ title: "虚构模型开放新能力", url: "https://example.com/ai-1", source: "60s", publishedAt: "2026-12-15T00:00:00Z" }] },
];
const BROADCAST: NewsBroadcast = { text: "虚构早报", links: ["https://example.com/ai-1"] };

async function flush(): Promise<void> {
  for (let index = 0; index < 60; index++) await Promise.resolve();
}

class Clock {
  now = newsScheduledStartAt(DAY, "10:30", Date.now());
  seq = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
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
    this.now = at;
    await flush();
  }
}

class MemoryRuns implements NewsRunStore {
  runs = new Map<string, NewsRunRecord>();
  /** 置值后下一次 fail 落账抛该错误（模拟 DB 锁 / 写失败），随后自动恢复。 */
  failError: Error | undefined;
  failCalls: string[] = [];
  async read(day: string, group: string): Promise<NewsRunRecord | undefined> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    return run ? structuredClone(run) : undefined;
  }
  async list(): Promise<NewsRunRecord[]> {
    return structuredClone([...this.runs.values()]);
  }
  async create(run: NewsRunRecord): Promise<boolean> {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    if (this.runs.has(key)) return false;
    this.runs.set(key, structuredClone(run));
    return true;
  }
  async claim(day: string, group: string): Promise<NewsRunRecord | undefined> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "running") return undefined;
    if ((run.attempts ?? 0) >= NEWS_MAX_ATTEMPTS) return undefined;
    run.attempts = (run.attempts ?? 0) + 1;
    return structuredClone(run);
  }
  async complete(input: { day: string; group: string; attempt: number; conversationId: string; now: number; broadcast: NewsBroadcast }): Promise<"done" | "stale" | "terminal"> {
    const run = this.runs.get(newsRunKeyOf(input.day, input.group));
    if (!run || run.state !== "running") return "terminal";
    if (run.attempts !== input.attempt || run.conversationId !== input.conversationId) return "stale";
    run.state = "done";
    run.broadcast = input.broadcast;
    run.finishedAt = input.now;
    run.error = undefined;
    return "done";
  }
  async fail(day: string, group: string, reason: string, now: number): Promise<"failed" | "done" | "stale"> {
    this.failCalls.push(reason);
    if (this.failError) {
      const error = this.failError;
      this.failError = undefined;
      throw error;
    }
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state === "done") return run ? "done" : "stale";
    if (run.state !== "running" && run.state !== "preparing" && run.state !== "prepared") return "stale";
    run.state = "failed";
    run.finishedAt = now;
    run.error = reason.slice(0, 120);
    return "failed";
  }
  async miss(): Promise<"failed" | "prepared" | "done" | "stale"> {
    return "stale";
  }
  async publish(): Promise<"done" | "already_done" | "not_prepared" | "missing"> {
    return "missing";
  }
  async revive(): Promise<NewsRunRecord | undefined> {
    return undefined;
  }
}

function fixture(store: MemoryRuns, clock: Clock, collect: NewsJobDeps["collect"], agent: NewsJobDeps["agent"]) {
  const calls = { collect: 0, agent: 0, enqueue: 0 };
  const logs: string[] = [];
  const deps: NewsJobDeps = {
    store,
    now: () => clock.now,
    collect: async () => {
      calls.collect++;
      return collect();
    },
    candidates: (feeds): NewsCandidateInput => ({ prompt: feeds.map((feed) => feed.items.map((item) => item.title).join("\n")).join("\n\n"), index: new Map(), refsByTopic: new Map() }),
    bind: async () => ({ conversationId: "7", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` }),
    bindExisting: async (run) => (run.conversationId && run.effectivePersona && run.mappingKey
      ? { conversationId: run.conversationId, effectivePersona: run.effectivePersona, mappingKey: run.mappingKey }
      : undefined),
    agent: async (input) => {
      calls.agent++;
      return agent(input);
    },
    enqueue: async () => {
      calls.enqueue++;
    },
    drain: async () => 1,
    outbox: async () => "sent",
    log: (message) => logs.push(message),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  };
  return { calls, logs, job: createNewsJob(deps) };
}

test("硬超时落账失败：取料在途时被超时打断，取料返回后续跑不得再起改写；再次 start 重新 arm 看门狗并发布", async () => {
  const clock = new Clock();
  const store = new MemoryRuns();
  store.failError = new Error("database is locked");
  let releaseCollect: (() => void) | undefined;
  const { calls, logs, job } = fixture(
    store,
    clock,
    () => new Promise<NewsTopicFeed[]>((resolve) => {
      releaseCollect = () => resolve(structuredClone(FEEDS));
    }),
    async () => ({ ok: true, broadcast: BROADCAST }),
  );
  const started = job.start("10:30", DAY, CHAT);
  await flush();
  assert.equal(calls.collect, 1);
  assert.equal(clock.timers.size, 1, "取料在途同样挂着看门狗");

  await clock.advanceTo(clock.now + NEWS_JOB_TIMEOUT_MS + 1);
  assert.ok(logs.some((line) => line.includes("新闻落账失败")), logs.join("\n"));
  assert.deepEqual(store.failCalls, ["news_timeout"]);
  assert.equal(clock.timers.size, 0);
  assert.equal((await store.read(DAY, GROUP))?.state, "running", "落账失败账本仍是 running，留给下次续跑");

  // 取料此时才返回（取料不受 abort 信号约束）：修复前 timedOut 已被 finish 清空，续跑会再 claim 并无看门狗地起改写
  releaseCollect!();
  await started;
  assert.equal(calls.agent, 0, "硬超时后即使落账失败，本次续跑也不得再起改写");
  assert.equal(calls.enqueue, 0);
  assert.equal((await store.read(DAY, GROUP))?.attempts, 1, "超时后不再 claim");

  // 再次 start：存量 running 账续跑，重新 arm 看门狗（全新 15 分钟预算）并最终发布
  const second = job.start("10:30", DAY, CHAT);
  await flush();
  assert.equal(calls.collect, 2);
  assert.equal(clock.timers.size, 1, "续跑重新挂上看门狗");
  releaseCollect!();
  await second;
  const run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "done");
  assert.equal(calls.agent, 1);
  assert.equal(calls.enqueue, 1);
  assert.equal(clock.timers.size, 0);
  assert.equal(NEWS_JOB_TIMEOUT_MS, 15 * 60_000);
});
