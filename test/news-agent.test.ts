/**
 * 独立新闻 Agent（Plan Task 5）：抓料 → 独立改写（Clean Subagent）→ 校验 → 立即发布。
 *
 * 守住三件事：
 *  1. `runNewsSubagent` 零 `Conversation` 依赖：人格文本与候选清单直接拼进子代理请求，
 *     `submit_news_digest` 必须过 `validateNewsDigest`，首次结构错误同轮自纠；
 *  2. 定时任务触发后不等 10 分钟、不冻结群聊，成品经 `fish.enqueue(..., { recordTranscript: true })`
 *     写 `fish.outbound` 并 `drain` 出站；旧库残留 `preparing` / `prepared` 由 `recover()` 平滑收口；
 *  3. 10 分钟窗口、`newsFreezeStage`、`news_prepare`、`silentOf`、`preparationMinutes` 彻底拆除。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  buildNewsCandidateInput,
  renderNewsBroadcast,
  validateNewsDigest,
  type NewsCandidateInput,
  type NewsTopicFeed,
} from "../src/external/news-broadcast.ts";
import {
  NEWS_AGENT_TIMEOUT_MS,
  NEWS_AGENT_TOOL_NAME,
  buildNewsAgentTask,
  loadNewsAgentBundle,
  renderNewsAgentSystemPrompt,
  runNewsSubagent,
} from "../src/external/news-agent.ts";
import {
  NEWS_JOB_TIMEOUT_MS,
  createNewsJob,
  newsScheduledStartAt,
  type NewsJobDeps,
} from "../src/external/news-job.ts";
import {
  NEWS_MAX_ATTEMPTS,
  NEWS_RECOVERY_WINDOW_MS,
  newsOutboxKeyOf,
  newsRunKeyOf,
  type NewsBroadcast,
  type NewsRunRecord,
  type NewsRunStore,
} from "../src/external/news-runs.ts";
import { createNewsPublisher } from "../src/external/news-runtime.ts";
import { AGENTS_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadAgentBundle, loadPrompts } from "../src/prompt/index.ts";
import { NEWS_DEFAULTS } from "../src/news-config.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { OutboxDoc } from "../src/store.ts";
import { openFish } from "../src/harness.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const ctx = BACKGROUND_CONTEXT;
const DAY = "2026-12-15";
const GROUP = "900001";
const CHAT = `qq:group:${GROUP}`;
const KEY = newsRunKeyOf(DAY, GROUP);
const PERSONA = "你是鱼缸里的测试人格，说话简短。";
const FEEDS: NewsTopicFeed[] = [
  {
    topic: "AI",
    items: [
      { title: "虚构模型开放新能力", url: "https://example.com/ai-1", source: "60s", publishedAt: "2026-12-15T00:00:00Z" },
      { title: "虚构芯片开始量产", url: "https://example.com/ai-2", source: "60s", publishedAt: "2026-12-15T00:01:00Z" },
    ],
  },
  {
    topic: "科技数码",
    items: [
      { title: "虚构手机发布", url: "https://example.com/gadget-1", source: "ithome", publishedAt: "2026-12-15T00:02:00Z" },
    ],
  },
];

const VALID_DIGEST = {
  sections: [
    { topic: "AI", items: [{ summary: "新模型来了，能力更多", sourceRef: "0" }] },
    { topic: "科技数码", items: [{ summary: "新手机开卖", sourceRef: "2" }] },
  ],
  closing: "今天就聊到这",
};

// ───────────────────────── fake 模型面（与 subagent-runner.test 同构） ─────────────────────────

type StreamCall = { systemPrompt?: string; messages: Message[]; tools?: unknown[] };

type Reply =
  | AssistantMessage
  | ((call: { index: number; context: StreamCall; signal?: AbortSignal | undefined }) => Promise<AssistantMessage> | AssistantMessage);

const REF = { provider: "faux", modelId: "faux-1" };

function asst(content: unknown, stopReason: string, u?: Usage): AssistantMessage {
  return { role: "assistant", content, stopReason, api: "faux", provider: "faux", model: "faux-1", usage: u, timestamp: 1_700_000_000_000 } as unknown as AssistantMessage;
}

function toolCall(id: string, name: string, args: unknown, u?: Usage): AssistantMessage {
  return asst([{ type: "toolCall", id, name, arguments: args }], "toolUse", u);
}

function textMsg(text: string, u?: Usage): AssistantMessage {
  return asst([{ type: "text", text }], "stop", u);
}

function usageOf(input: number, output: number): Usage {
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } as unknown as Usage;
}

function makeFakeModels(replies: Reply[]) {
  const calls: Array<{ context: StreamCall; options: Record<string, unknown> | undefined }> = [];
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === REF.provider && modelId === REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    streamSimple: (model: { id: string; provider: string }, context: StreamCall, options?: Record<string, unknown>) => {
      const index = calls.length;
      calls.push({ context, options });
      return {
        result: async () => {
          const reply = replies[index];
          if (!reply) throw new Error(`unexpected extra LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, context, signal: options?.signal as AbortSignal | undefined }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls };
}

function agentOptions(models: unknown, signal?: AbortSignal) {
  return {
    persona: PERSONA,
    feeds: FEEDS,
    perTopicOutput: 3,
    modelChain: [REF],
    models,
    ...(signal ? { signal } : {}),
  };
}

// ───────────────────────── runNewsSubagent ─────────────────────────

test("runNewsSubagent：人格与候选清单直达子代理，submit_news_digest 过 validateNewsDigest，首次结构错误同轮自纠一次，校验通过即终结早退", async () => {
  const bad = toolCall("c1", NEWS_AGENT_TOOL_NAME, {
    sections: [{ topic: "AI", items: [{ summary: "看 https://example.com/ai-1", sourceRef: "0" }] }, { topic: "科技数码", items: [] }],
    closing: VALID_DIGEST.closing,
  }, usageOf(10, 1));
  const good = toolCall("c2", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(11, 2));
  const done = textMsg("已提交", usageOf(12, 3));
  const { models, calls } = makeFakeModels([bad, good, done]);

  const result = await runNewsSubagent(agentOptions(models));

  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  if (!result.ok) return;
  assert.deepEqual(result.digest, VALID_DIGEST);
  assert.equal(calls.length, 2, "失败一次 → 修正一次即终结早退：不再多跑一轮收尾文本");
  assert.equal(result.usage.length, 2);
  assert.deepEqual(result.usage.map((entry) => [entry.input, entry.output]), [[10, 1], [11, 2]]);
  assert.equal(result.steps, 2);

  // 首次请求：system prompt 已渲染人格，user task 就是候选清单（URL 不出现）
  const first = calls[0]!.context;
  assert.ok(typeof first.systemPrompt === "string" && first.systemPrompt.includes(PERSONA), "人格文本必须注入 system prompt");
  assert.ok(first.systemPrompt!.includes(NEWS_AGENT_TOOL_NAME), "system prompt 必须提到提交工具");
  assert.equal((first.messages[0] as { content: unknown }).content, buildNewsCandidateInput(FEEDS).prompt);
  assert.ok(!(first.messages[0] as { content: string }).content.includes("https://"), "候选清单不 leak URL");
  assert.deepEqual(first.tools?.map((tool) => (tool as { name: string }).name), [NEWS_AGENT_TOOL_NAME], "子代理只带一个提交工具");

  // 第二次请求：工具回执带 isError 且含校验原因，模型据此修正
  const second = calls[1]!.context.messages as ToolResultMessage[];
  const toolResult = second.find((message) => message.role === "toolResult") as ToolResultMessage | undefined;
  assert.equal(toolResult?.isError, true);
  assert.match((toolResult?.content?.[0] as { text: string } | undefined)?.text ?? "", /summary|sourceRef|链接/);

  // 校验通过即终结：不再有第 3 次模型调用；宿主回执只给校验原因，不 leak URL
  assert.equal(calls[2], undefined, "校验通过后早退，不多跑收尾轮");
  const receipts = (calls[1]!.context.messages as ToolResultMessage[]).filter((message) => message.role === "toolResult");
  assert.equal(receipts.length, 1);
  assert.ok(!JSON.stringify(receipts).includes("https://"), "工具回执不 leak URL");
});

test("runNewsSubagent：模型不调工具只说话 → ok:false（no_digest）；一直提交非法结构 → 达 maxSteps 失败且不发布", async () => {
  const chatty = makeFakeModels([textMsg("我挑好了：模型发布新能力", usageOf(1, 1))]);
  const r1 = await runNewsSubagent(agentOptions(chatty.models));
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.match(r1.reason, /^no_digest/);
  assert.equal(r1.usage.length, 1);

  const invalid = () => toolCall("x", NEWS_AGENT_TOOL_NAME, { sections: [], closing: "x" }, usageOf(1, 1));
  const stubborn = makeFakeModels([invalid(), invalid(), invalid(), invalid(), invalid(), invalid(), invalid(), invalid()]);
  const r2 = await runNewsSubagent(agentOptions(stubborn.models));
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.reason, /max_steps|failed/);
  assert.equal(stubborn.calls.length, 4 + 1, "maxSteps=4：4 轮工具后第 5 次仍带工具调用即收束");
});

test("runNewsSubagent：缺 news 模型链 → ok:false model_missing；超时/中止信号透传且零发布", async () => {
  const { models } = makeFakeModels([async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return textMsg("late"); }]);
  const r = await runNewsSubagent({
    ...agentOptions(models),
    modelChain: [{ provider: "faux", modelId: "not-mounted" }],
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /model_missing/);
  assert.equal(models.streamSimple === undefined, false);

  const controller = new AbortController();
  const hanging = makeFakeModels([({ signal }) => new Promise<AssistantMessage>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })]);
  const pending = runNewsSubagent(agentOptions(hanging.models, controller.signal));
  controller.abort();
  const r2 = await pending;
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.reason, /abort/i);
  assert.equal(NEWS_AGENT_TIMEOUT_MS, 180_000, "单次硬超时 180s 契约");
});

test("agents/news bundle：system.md 渲染 {{persona}}/{{max}} 无残留占位符，tool.json 唯一工具为 submit_news_digest", () => {
  const bundle = loadNewsAgentBundle();
  assert.equal(bundle.tool.name, NEWS_AGENT_TOOL_NAME);
  assert.deepEqual(loadAgentBundle(AGENTS_ROOT, "news").tools[0]!.name, bundle.tool.name);
  const rendered = renderNewsAgentSystemPrompt(bundle.systemPrompt, { persona: PERSONA, max: 3 });
  assert.ok(rendered.includes(PERSONA));
  assert.ok(rendered.includes("3"));
  assert.doesNotMatch(rendered, /\{\{[a-z]+\}\}/, "占位符必须全部替换");
  assert.equal(buildNewsAgentTask(buildNewsCandidateInput(FEEDS)), buildNewsCandidateInput(FEEDS).prompt);
});

// ───────────────────────── 内存账本（新状态机 CAS） ─────────────────────────

class MemoryRuns implements NewsRunStore {
  runs = new Map<string, NewsRunRecord>();
  boxes = new Map<string, { key: string; status: "queued" | "sending" | "sent"; at: number }[]>();
  beforeComplete?: () => void;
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
  async claim(day: string, group: string, _now: number): Promise<NewsRunRecord | undefined> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "running") return undefined;
    if ((run.attempts ?? 0) >= NEWS_MAX_ATTEMPTS) return undefined;
    run.attempts = (run.attempts ?? 0) + 1;
    return structuredClone(run);
  }
  async complete(input: { day: string; group: string; attempt: number; conversationId: string; now: number; broadcast: NewsBroadcast }): Promise<"done" | "stale" | "terminal"> {
    this.beforeComplete?.();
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
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state === "done") return run ? "done" : "stale";
    if (run.state !== "running" && run.state !== "preparing" && run.state !== "prepared") return "stale";
    run.state = "failed";
    run.finishedAt = now;
    run.error = reason.slice(0, 120);
    return "failed";
  }
  async miss(day: string, group: string, now: number): Promise<"failed" | "prepared" | "done" | "stale"> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "prepared" || typeof run.publishAt !== "number") return "stale";
    if (now - run.publishAt <= NEWS_RECOVERY_WINDOW_MS) return "prepared";
    run.state = "failed";
    run.finishedAt = now;
    run.error = "missed_window";
    return "failed";
  }
  async publish(day: string, group: string, now: number): Promise<"done" | "already_done" | "not_prepared" | "missing"> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run) return "missing";
    if (run.state === "done") return "already_done";
    if (run.state !== "prepared" || !run.broadcast) return "not_prepared";
    run.state = "done";
    run.finishedAt = now;
    run.error = undefined;
    return "done";
  }
  async revive(day: string, group: string, now: number): Promise<NewsRunRecord | undefined> {
    const run = this.runs.get(newsRunKeyOf(day, group));
    if (!run || run.state !== "preparing") return undefined;
    run.state = "running";
    run.attempts = 0;
    delete run.publishAt;
    run.startedAt = now;
    return structuredClone(run);
  }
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
  clearTimer = (handle: unknown): void => { this.timers.delete(handle as number); };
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

async function flush(): Promise<void> {
  for (let index = 0; index < 60; index++) await Promise.resolve();
}

const BROADCAST: NewsBroadcast = { text: `虚构早报\n${FEEDS[0]!.items[0]!.title}`, links: [FEEDS[0]!.items[0]!.url] };

function legacyRun(state: "preparing" | "prepared", publishAt: number, day = DAY, group = GROUP): NewsRunRecord {
  return {
    localDay: day,
    targetGroup: group,
    state,
    scheduledStartAt: publishAt - 10 * 60_000,
    startedAt: publishAt - 10 * 60_000,
    publishAt,
    attempts: 1,
    conversationId: "7",
    effectivePersona: "人格A",
    mappingKey: `${CHAT}#人格A`,
    ...(state === "prepared" ? { preparedAt: publishAt - 60_000, broadcast: BROADCAST } : {}),
  };
}

function fixture(options: {
  store?: MemoryRuns;
  clock?: Clock;
  agent?: NewsJobDeps["agent"];
  collect?: NewsJobDeps["collect"];
} = {}) {
  const store = options.store ?? new MemoryRuns();
  const clock = options.clock ?? new Clock();
  const calls = { collect: 0, agent: 0, enqueue: [] as Array<{ key: string; broadcast: NewsBroadcast }>, drain: [] as string[], abort: 0, agentSignal: [] as (AbortSignal | undefined)[] };
  const logs: string[] = [];
  const deps: NewsJobDeps = {
    store,
    now: () => clock.now,
    collect: options.collect ?? (async () => { calls.collect++; return structuredClone(FEEDS); }),
    candidates: buildNewsCandidateInput,
    bind: async () => ({ conversationId: "7", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` }),
    bindExisting: async (run) => (run.conversationId && run.conversationId !== "404" && run.effectivePersona && run.mappingKey
      ? { conversationId: run.conversationId, effectivePersona: run.effectivePersona, mappingKey: run.mappingKey }
      : undefined),
    agent: options.agent ?? (async ({ signal }) => {
      calls.agent++;
      calls.agentSignal.push(signal);
      return { ok: true, broadcast: BROADCAST };
    }),
    enqueue: async ({ broadcast }) => {
      calls.enqueue.push({ key: newsOutboxKeyOf(DAY, GROUP), broadcast });
      const box = store.boxes.get("7") ?? [];
      box.push({ key: newsOutboxKeyOf(DAY, GROUP), status: "queued", at: clock.now });
      store.boxes.set("7", box);
    },
    drain: async (conversationId) => { calls.drain.push(conversationId); return 1; },
    outbox: async (conversationId, key) => store.boxes.get(conversationId)?.find((item) => item.key === key)?.status ?? "absent",
    log: (message) => logs.push(message),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  };
  return { store, clock, calls, logs, deps, job: createNewsJob(deps) };
}

// ───────────────────────── 状态机：立即发布，不等 10 分钟 ─────────────────────────

test("定时触发后立即抓料→独立改写→CAS done→enqueue→drain，零等待零冻结", async () => {
  const { store, clock, calls, job, logs } = fixture();
  await job.start("10:30", DAY, CHAT);

  const run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "done");
  assert.equal(run?.attempts, 1);
  assert.equal(run?.publishAt, undefined, "新账本不再有 10 分钟 publishAt");
  assert.deepEqual(run?.broadcast, BROADCAST);
  assert.equal(calls.collect, 1);
  assert.equal(calls.agent, 1);
  assert.equal(calls.enqueue.length, 1, "成品恰好入队一次");
  assert.deepEqual(calls.drain, ["7"], "入队后立即 drain");
  assert.equal(clock.timers.size, 0, "发布后不留任何定时器");
  assert.ok(logs.some((line) => line.includes("已发布") || line.includes("已入队")), logs.join("\n"));
  // 同日重复触发：已 done 直接跳过，不再抓料
  await job.start("10:30", DAY, CHAT);
  assert.equal(calls.collect, 1);
  assert.equal(calls.enqueue.length, 1);
});

test("Agent 失败按次数退避重试，耗尽后 failed(attempts_exhausted)；collect 抛错同样退避不丢期", async () => {
  const { store, clock, calls, job } = fixture({
    agent: async () => { calls.agent++; return { ok: false, reason: "model_error" }; },
  });
  const started = job.start("10:30", DAY, CHAT);
  await flush();
  let run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "running", "首次失败后退避等待，不立即终态");
  assert.equal(run?.attempts, 1);
  assert.equal(calls.enqueue.length, 0);
  assert.equal(clock.timers.size, 2, "在途期间只有看门狗 + 一次退避定时器");

  await clock.advanceTo(clock.now + 15_001);
  run = await store.read(DAY, GROUP);
  assert.equal(run?.attempts, 2);
  assert.equal(run?.state, "running");

  await clock.advanceTo(clock.now + 30_001);
  run = await store.read(DAY, GROUP);
  assert.equal(run?.attempts, 3);
  await clock.advanceTo(clock.now + 30_001);
  await started;
  run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "failed");
  assert.equal(run?.error, "attempts_exhausted");
  assert.equal(calls.agent, NEWS_MAX_ATTEMPTS);
  assert.equal(clock.timers.size, 0);

  // collect 抛错：退避一次后成功
  const store2 = new MemoryRuns();
  let thrown = false;
  const f2 = fixture({
    store: store2,
    collect: async () => {
      if (!thrown) { thrown = true; throw new Error("dailyhot_down"); }
      return structuredClone(FEEDS);
    },
  });
  const started2 = f2.job.start("10:30", DAY, CHAT);
  await flush();
  let r2 = await store2.read(DAY, GROUP);
  assert.equal(r2?.state, "running");
  assert.equal(f2.calls.enqueue.length, 0);
  await f2.clock.advanceTo(f2.clock.now + 15_001);
  await started2;
  r2 = await store2.read(DAY, GROUP);
  assert.equal(r2?.state, "done");
  assert.equal(f2.calls.enqueue.length, 1);
  assert.equal(f2.calls.agent, 1, "取料失败不消耗改写调用");
});

test("硬超时看门狗：Agent 卡死到 NEWS_JOB_TIMEOUT_MS 即 failed(news_timeout) 并中止在途请求", async () => {
  const { store, clock, job } = fixture({
    agent: ({ signal }) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }), { once: true });
    }),
  });
  void job.start("10:30", DAY, CHAT);
  await flush();
  assert.equal(clock.timers.size, 1, "在途期间只挂一个作业硬超时定时器");
  await clock.advanceTo(clock.now + NEWS_JOB_TIMEOUT_MS + 1);
  const run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "failed");
  assert.equal(run?.error, "news_timeout");
  assert.equal(clock.timers.size, 0);
});

test("stop()：中止在途 Agent、清定时器、不发布；同日再次 start 从 running 账继续到 done", async () => {
  const { store, clock, job, calls } = fixture({
    agent: async ({ signal }) => {
      calls.agent++;
      calls.agentSignal.push(signal);
      if (calls.agent === 1) {
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }), { once: true });
        });
      }
      return { ok: true, broadcast: BROADCAST };
    },
  });
  void job.start("10:30", DAY, CHAT);
  await flush();
  assert.equal(calls.agent, 1);
  const signal = calls.agentSignal[0];
  assert.equal(signal?.aborted, false);
  job.stop();
  await flush();
  assert.equal(signal?.aborted, true, "stop 必须中止在途 Agent");
  assert.equal(clock.timers.size, 0);
  let run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "running", "stop 不改账本状态，留给下次 recover / start");
  assert.equal(calls.enqueue.length, 0);
  assert.equal(NEWS_JOB_TIMEOUT_MS, 15 * 60_000);

  await job.start("10:30", DAY, CHAT);
  run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "done");
  assert.equal(calls.agent, 2);
  assert.equal(calls.enqueue.length, 1);
});

test("start() 命中存量 running 账：先走 bindExisting 核验会话有效再跑改写；会话已丢按 conversation_missing 落账、零 Agent 调用", async () => {
  // 修复前：直接 execute(prior, chatKey, true) 拿存量账里的旧绑定跑，会话被回收 / 移出白名单后仍向已失效会话改写并发布
  const clock = new Clock();
  const store = new MemoryRuns();
  store.runs.set(newsRunKeyOf(DAY, GROUP), { localDay: DAY, targetGroup: GROUP, state: "running", startedAt: clock.now - 60_000, attempts: 0, conversationId: "404", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` });
  const { job, calls, logs } = fixture({ store, clock });
  await job.start("10:30", DAY, CHAT);
  const run = await store.read(DAY, GROUP);
  assert.equal(run?.state, "failed", "会话已丢不得续跑");
  assert.equal(run?.error, "conversation_missing");
  assert.equal(calls.agent, 0, "零 Agent 调用");
  assert.equal(calls.collect, 0, "零取料");
  assert.equal(calls.enqueue.length, 0, "零发布");
  assert.ok(logs.some((line) => line.includes("conversation_missing")), `日志记原因：${logs.join(" | ")}`);
  assert.equal(clock.timers.size, 0, "不留定时器");
  // 会话有效：按 bindExisting 返回的绑定续跑（以它为准，不信存量账里的旧字段）
  const okStore = new MemoryRuns();
  okStore.runs.set(newsRunKeyOf(DAY, GROUP), { localDay: DAY, targetGroup: GROUP, state: "running", startedAt: clock.now - 60_000, attempts: 0, conversationId: "9", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` });
  const { job: okJob, calls: okCalls } = fixture({ store: okStore, clock });
  await okJob.start("10:30", DAY, CHAT);
  assert.equal((await okStore.read(DAY, GROUP))?.state, "done");
  assert.equal(okCalls.agent, 1);
  assert.equal(okCalls.enqueue.length, 1);
});

// ───────────────────────── recover()：旧库残留平滑收口 ─────────────────────────

test("recover()：旧 prepared 在窗口内直接发布，超窗 missed_window；旧 preparing 窗口内复活重跑、超窗 news_timeout；旧 running 收口 failed", async () => {
  const clock = new Clock();
  const store = new MemoryRuns();
  const now = clock.now;
  // 旧 prepared（窗口内）：直接发已渲染成品
  store.runs.set(newsRunKeyOf("2026-12-14", "880001"), legacyRun("prepared", now - 30 * 60_000, "2026-12-14", "880001"));
  // 旧 prepared（超窗）：missed_window
  store.runs.set(newsRunKeyOf("2026-12-13", "880002"), legacyRun("prepared", now - NEWS_RECOVERY_WINDOW_MS - 1, "2026-12-13", "880002"));
  // 旧 preparing（窗口内）：复活后走新 Agent
  store.runs.set(newsRunKeyOf("2026-12-14", "880003"), legacyRun("preparing", now - 5 * 60_000, "2026-12-14", "880003"));
  // 旧 preparing（超窗）：news_timeout
  store.runs.set(newsRunKeyOf("2026-12-13", "880004"), legacyRun("preparing", now - NEWS_RECOVERY_WINDOW_MS - 1, "2026-12-13", "880004"));
  // 更早版本的 running（无 conversationId）：legacy_running
  store.runs.set(newsRunKeyOf("2026-12-12", "880005"), { localDay: "2026-12-12", targetGroup: "880005", state: "running", startedAt: now - 3 * 86_400_000 });
  // 旧 prepared 但会话已丢：conversation_missing
  const orphan = legacyRun("prepared", now - 10 * 60_000, "2026-12-14", "880006");
  orphan.conversationId = "404";
  store.runs.set(newsRunKeyOf("2026-12-14", "880006"), orphan);
  // 新账本 running（升级重启）：绑定后继续
  store.runs.set(newsRunKeyOf(DAY, GROUP), { localDay: DAY, targetGroup: GROUP, state: "running", startedAt: now - 60_000, attempts: 0, conversationId: "7", effectivePersona: "人格A", mappingKey: `${CHAT}#人格A` });

  const { job, calls } = fixture({ store, clock });
  await job.recover((group) => `qq:group:${group}`);

  assert.equal((await store.read("2026-12-14", "880001"))?.state, "done", "窗口内旧 prepared 直接发布");
  assert.deepEqual((await store.read("2026-12-14", "880001"))?.broadcast, BROADCAST);
  assert.equal((await store.read("2026-12-13", "880002"))?.state, "failed");
  assert.equal((await store.read("2026-12-13", "880002"))?.error, "missed_window");
  const revived = await store.read("2026-12-14", "880003");
  assert.equal(revived?.state, "done", "窗口内旧 preparing 复活后经新 Agent 发布");
  assert.equal(revived?.publishAt, undefined);
  assert.equal((await store.read("2026-12-13", "880004"))?.state, "failed");
  assert.equal((await store.read("2026-12-13", "880004"))?.error, "news_timeout");
  assert.equal((await store.read("2026-12-12", "880005"))?.error, "legacy_running");
  assert.equal((await store.read("2026-12-14", "880006"))?.error, "conversation_missing");
  assert.equal((await store.read(DAY, GROUP))?.state, "done", "新账本 running 继续到 done");

  assert.equal(calls.enqueue.length, 3, "三条发布：旧 prepared×1 + 复活×1 + 新 running×1");
  assert.equal(calls.drain.length, 3);
  assert.equal(calls.agent, 2, "只有复活与继续两条走 Agent");
  assert.equal(calls.collect, 2);
  assert.equal(clock.timers.size, 0);
});

test("recover()：旧 prepared 缺 broadcast 不得发布（failed prepared_incomplete）；done/failed 不再触碰", async () => {
  const clock = new Clock();
  const store = new MemoryRuns();
  const broken = legacyRun("prepared", clock.now - 60_000, "2026-12-14", "880007");
  delete broken.broadcast;
  store.runs.set(newsRunKeyOf("2026-12-14", "880007"), broken);
  store.runs.set(newsRunKeyOf("2026-12-14", "880008"), { localDay: "2026-12-14", targetGroup: "880008", state: "done", startedAt: clock.now, finishedAt: clock.now, conversationId: "9", effectivePersona: "x", mappingKey: "y" });
  const { job, calls } = fixture({ store, clock });
  await job.recover((group) => `qq:group:${group}`);
  assert.equal((await store.read("2026-12-14", "880007"))?.error, "prepared_incomplete");
  assert.equal((await store.read("2026-12-14", "880008"))?.state, "done");
  assert.equal(calls.enqueue.length, 0);
  assert.equal(calls.agent, 0);
});

// ───────────────────────── 真实 fish：enqueue(recordTranscript) → fish.outbound → drain ─────────────────────────

test("发布走 fish.enqueue(..., { recordTranscript: true })：同事务写 fish.outbound，drain 出站且 outbox 清空", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-news-m-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-news-w-"));
  t.after(() => {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: join(REPO_ROOT, "prompt"),
    mediaRoot,
    workspaceRoot,
    emit: () => [1],
    react: () => {},
  });
  t.after(async () => { await fish.close(); });
  const conv = await fish.group(CHAT);
  const publisher = createNewsPublisher({
    ctx,
    getFish: () => fish,
    conversationDrainable: () => true,
  });

  const broadcast = renderNewsBroadcast(DAY, VALID_DIGEST, buildNewsCandidateInput(FEEDS).index, loadPrompts(join(REPO_ROOT, "prompt")).messages);
  assert.ok(broadcast.text.length > 0 && broadcast.links.length === 2);

  await publisher.enqueue({ conversationId: String(conv.id), key: newsOutboxKeyOf(DAY, GROUP), broadcast });
  assert.equal(await publisher.outbox(String(conv.id), newsOutboxKeyOf(DAY, GROUP)), "queued");
  const view = await conv.context(ctx);
  const outbounds = view.entries.filter((entry) => entry.kind === "fish.outbound");
  assert.equal(outbounds.length, 1, "recordTranscript 必须写 fish.outbound");
  assert.deepEqual((outbounds[0]?.data as OutboundPayload).items, [broadcast.text]);

  const sent = await publisher.drain(String(conv.id));
  assert.equal(sent, 1);
  assert.equal(await publisher.outbox(String(conv.id), newsOutboxKeyOf(DAY, GROUP)), "absent", "发送后出队");
  const box = await fish.harness.snapshot(OutboxDoc, conv.id, ctx);
  assert.equal(box?.queue.length ?? 0, 0);
});

// ───────────────────────── 拆除守卫 ─────────────────────────

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test("彻底拆除：preparationMinutes / newsFreezeStage / news_prepare / silentOf / news-freeze 零残留", (t) => {
  assert.ok(!("preparationMinutes" in NEWS_DEFAULTS), "news-config 缺省不得再有 preparationMinutes");
  const cfgDir = mkdtempSync(join(tmpdir(), "yg-news-cfg-"));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const cfgPath = join(cfgDir, "fish.config.json");
  writeFileSync(cfgPath, JSON.stringify({ news: { preparationMinutes: 7, perTopicOutput: 3 } }));
  const loaded = loadFishConfig({ path: cfgPath }).config.news as Record<string, unknown>;
  assert.ok(!("preparationMinutes" in loaded), "旧字段 preparationMinutes 不再被识别");
  assert.equal(loaded.perTopicOutput, 3);
  assert.ok(!existsSync(join(REPO_ROOT, "prompt", "news-digest.md")));
  assert.ok(!existsSync(join(REPO_ROOT, "src", "external", "news-freeze.ts")));
  assert.ok(!existsSync(join(REPO_ROOT, "src", "tools", "news_prepare")));
  assert.ok(!existsSync(join(REPO_ROOT, "scripts", "news-runtime-smoke.ts")), "冻结竞态 smoke 随冻结闸一并退役");

  const banned = /newsFreezeStage|assertNewsAdmission|holdBurstForNews|silentOf|newsPrepare|NewsFrozenError|NewsDeadlineError|news-freeze|news_freeze|newsFreeze|preparationMinutes|news_preparing|say_silent|newsRunId|newsAttempt|submitNewsRound|includeNewsPrepare/;
  for (const file of walk(join(REPO_ROOT, "src"))) {
    if (file.endsWith(".ts")) assert.doesNotMatch(readFileSync(file, "utf8"), banned, file);
  }
  for (const file of walk(join(REPO_ROOT, "scripts"))) {
    if (file.endsWith(".ts")) assert.doesNotMatch(readFileSync(file, "utf8"), banned, file);
  }
  const index = readFileSync(join(REPO_ROOT, "src", "index.ts"), "utf8");
  assert.doesNotMatch(index, /app\.use\(news/);
  const messages = readFileSync(join(REPO_ROOT, "prompt", "messages.md"), "utf8");
  assert.doesNotMatch(messages, /news_preparing_reply|say_silent/);
  for (const key of ["news_header", "news_topic", "news_item", "news_closing"]) assert.match(messages, new RegExp(`^${key}: `, "m"), key);
  const example = readFileSync(join(REPO_ROOT, "fish.config.example"), "utf8");
  assert.doesNotMatch(example, /preparationMinutes/);
  const toolDoc = readFileSync(join(REPO_ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.doesNotMatch(toolDoc, /preparationMinutes/);
  const loader = readFileSync(join(REPO_ROOT, "src", "tools", "loader.ts"), "utf8");
  assert.doesNotMatch(loader, /news_prepare/);
});
