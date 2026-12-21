/**
 * 独立新闻 Agent（Plan Task 5）：抓料 → 独立改写（Clean Subagent）→ 校验 → 立即发布。
 *
 * 守住三件事：
 *  1. `runNewsSubagent` 零 `Conversation` 依赖：人格文本与候选清单直接拼进子代理请求，
 *     `submit_news_digest` 必须过 `validateNewsDigest`，首次结构错误同轮自纠；
 *  2. 定时任务触发后不等 10 分钟、不冻结群聊，成品经 `fish.enqueue(..., { recordTranscript: true })`
 *     写 `fish.outbound` 并 `drain` 出站；旧库残留 `preparing` / `prepared` 由 `recover()` 平滑收口；
 *  3. 10 分钟窗口、`newsFreezeStage`、`news_prepare`、`silentOf`、`preparationMinutes` 彻底拆除；
 *  4. 2026-12-17 新闻编辑升级：原始源料落沙盒 `news/` 目录，子代理自己用基座五件套 `grep` / `read` 翻阅、
 *     `search` 联网核实后 `submit_news_digest` 交稿；沙盒不可用 / 写失败降级内联清单，绝不阻塞早报。
 *  5. 2026-12-21 分板块配额：沙盒索引 / 初始任务 / 内联清单（含预构建 candidates 的降级路径）都必须让编辑看到
 *     各板块独立上限与重点来源，`submit_news_digest` 按板块独立上限校验；成品按非空板块拆成多条独立消息入队。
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
import type { NewsItem } from "../src/external/news-client.ts";
import {
  NEWS_AGENT_TIMEOUT_MS,
  NEWS_AGENT_TOOL_NAME,
  NEWS_AGENT_TOOL_NAMES,
  NEWS_AGENT_MAX_STEPS,
  NEWS_SEARCH_MAX_PER_RUN,
  buildNewsAgentTask,
  loadNewsAgentBundle,
  renderNewsAgentSystemPrompt,
  runNewsSubagent,
} from "../src/external/news-agent.ts";
import { formatNewsCandidateLine, newsDateLabelOf } from "../src/external/news-broadcast.ts";
import {
  NEWS_SANDBOX_MAX_FILE_BYTES,
  NEWS_SANDBOX_PER_TOPIC_INPUT,
  buildNewsSandboxTask,
  writeNewsCandidatesToSandbox,
} from "../src/external/news-sandbox.ts";
import { DEEPSEEK_SEARCH_ENDPOINT } from "../src/external/deepseek-search.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import type {
  SandboxEditRequest,
  SandboxEditResult,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxGrepRequest,
  SandboxGrepResult,
  SandboxReadBinaryRequest,
  SandboxReadBinaryResult,
  SandboxReadRequest,
  SandboxReadResult,
  SandboxWriteBinaryRequest,
  SandboxWriteRequest,
  SandboxWriteResult,
} from "../src/sandbox/types.ts";
import { sandboxSessionIdOf } from "../src/tools/sandbox-shared.ts";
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
import { NEWS_DEFAULTS, NEWS_TOPIC_OUTPUT_MAX } from "../src/news-config.ts";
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
  const stubborn = makeFakeModels(Array.from({ length: NEWS_AGENT_MAX_STEPS + 1 }, invalid));
  const r2 = await runNewsSubagent(agentOptions(stubborn.models));
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.reason, /max_steps|failed/);
  assert.equal(NEWS_AGENT_MAX_STEPS, 12, "grep / read / search / submit 各留余量的 12 轮契约");
  assert.equal(stubborn.calls.length, NEWS_AGENT_MAX_STEPS + 1, "maxSteps=12：12 轮工具后第 13 次仍带工具调用即收束");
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

test("agents/news bundle：system.md 渲染 {{persona}}/{{max}} 无残留占位符，tools.json 精确声明 search + submit_news_digest 两个领域工具（零 sandbox_* / 五件套重名，Review Focus #5）", () => {
  const loaded = loadNewsAgentBundle();
  assert.deepEqual(loaded.tools.map((tool) => tool.name).sort(), [...NEWS_AGENT_TOOL_NAMES].sort());
  assert.deepEqual([...NEWS_AGENT_TOOL_NAMES].sort(), ["search", "submit_news_digest"]);
  for (const name of ["read", "write", "edit", "grep", "bash", "sandbox_read", "sandbox_grep", "sandbox_import", "sandbox_exec", "sandbox_write", "sandbox_export", "sandbox_edit"]) {
    assert.equal(loaded.tools.some((tool) => tool.name === name), false, `agents/news/tools.json 不得声明 ${name}（五件套由 runCleanSubagent 基座挂载）`);
  }
  // 终结工具的 Schema 原样保留（与旧 tool.json 逐字等价：只收 sections + closing，不收 URL）
  const submit = loaded.tools.find((tool) => tool.name === NEWS_AGENT_TOOL_NAME)!;
  assert.deepEqual(Object.keys(submit.parameters["properties"] as object), ["sections", "closing"]);
  assert.deepEqual(submit.parameters["required"], ["sections", "closing"]);
  for (const name of ["search"] as const) {
    // 与调研子代理的参数 Schema 同形（字段 / 类型 / 必填 / 枚举一致）；描述按新闻场景改写
    const shape = (tool: { parameters: Record<string, unknown> }): unknown => {
      const properties = tool.parameters["properties"] as Record<string, Record<string, unknown>>;
      return {
        required: tool.parameters["required"],
        additionalProperties: tool.parameters["additionalProperties"],
        properties: Object.fromEntries(Object.entries(properties).map(([key, schema]) => [key, { type: schema["type"], enum: schema["enum"] }])),
      };
    };
    assert.deepEqual(
      shape(loaded.tools.find((tool) => tool.name === name)!),
      shape(loadAgentBundle(AGENTS_ROOT, "research").tools.find((tool) => tool.name === name)!),
      `${name} 的参数 Schema 与调研子代理同形`,
    );
  }
  const rendered = renderNewsAgentSystemPrompt(loaded.systemPrompt, { persona: PERSONA, max: 3 });
  assert.ok(rendered.includes(PERSONA));
  assert.ok(rendered.includes("3"));
  assert.doesNotMatch(rendered, /\{\{[a-z]+\}\}/, "占位符必须全部替换");
  for (const name of NEWS_AGENT_TOOL_NAMES) assert.ok(rendered.includes(name), `system.md 必须提到 ${name}`);
  assert.match(rendered, /先 `read` 读 `news\/index\.md` 看全貌，再用 `grep`/, "system.md 指引用基座 read / grep 翻阅源料");
  assert.doesNotMatch(rendered, /sandbox_(read|grep)/, "system.md 不再残留 sandbox_read / sandbox_grep");
  assert.doesNotMatch(rendered, /提交成功后只需回复/, "过时的「提交后再回复确认」已删");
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
  assert.equal(broadcast.messages?.length, 2, "两个非空板块 → 两条独立消息");

  await publisher.enqueue({ conversationId: String(conv.id), key: newsOutboxKeyOf(DAY, GROUP), broadcast });
  assert.equal(await publisher.outbox(String(conv.id), newsOutboxKeyOf(DAY, GROUP)), "queued");
  const view = await conv.context(ctx);
  const outbounds = view.entries.filter((entry) => entry.kind === "fish.outbound");
  assert.equal(outbounds.length, 1, "recordTranscript 必须写 fish.outbound");
  assert.deepEqual((outbounds[0]?.data as OutboundPayload).items, broadcast.messages, "多板块 messages 作为多条 items 入队");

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

// ───────────────────────── 沙盒自主翻阅模式（2026-12-17 新闻编辑升级） ─────────────────────────

/** 内存沙盒桩：按 sessionId 隔离的文件表，只实现新闻编辑用得到的 write / read / grep；其余操作一律抛错。 */
class FakeSandbox implements SandboxClient {
  readonly files = new Map<string, Map<string, string>>();
  readonly ops: Array<{ op: "write" | "read" | "grep" | "destroy"; sessionId: string; path?: string; pattern?: string }> = [];
  /** 置真后 write 抛连接拒绝，模拟 sidecar 不可用。 */
  failWrites = false;
  exec(): Promise<SandboxExecResult> { return Promise.reject(new Error("news 编辑不得 exec")); }
  edit(): Promise<SandboxEditResult> { return Promise.reject(new Error("news 编辑不得 edit")); }
  writeBinary(): Promise<SandboxWriteResult> { return Promise.reject(new Error("news 编辑不得 writeBinary")); }
  readBinary(): Promise<SandboxReadBinaryResult> { return Promise.reject(new Error("news 编辑不得 readBinary")); }
  async write(req: SandboxWriteRequest): Promise<SandboxWriteResult> {
    this.ops.push({ op: "write", sessionId: req.sessionId, path: req.path });
    if (this.failWrites) throw new Error("connect ECONNREFUSED 127.0.0.1:8090");
    const fs = this.files.get(req.sessionId) ?? new Map<string, string>();
    fs.set(req.path, req.content);
    this.files.set(req.sessionId, fs);
    return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
  }
  async read(req: SandboxReadRequest): Promise<SandboxReadResult> {
    this.ops.push({ op: "read", sessionId: req.sessionId, path: req.path });
    const content = this.files.get(req.sessionId)?.get(req.path);
    if (content === undefined) throw new Error(`文件不存在：${req.path}`);
    const lines = content.split("\n");
    const startLine = Math.max(1, req.startLine ?? 1);
    const endLine = Math.min(req.endLine ?? lines.length, lines.length);
    return { path: req.path, content: lines.slice(startLine - 1, endLine).join("\n"), totalLines: lines.length, startLine, endLine, truncated: false };
  }
  async grep(req: SandboxGrepRequest): Promise<SandboxGrepResult> {
    this.ops.push({ op: "grep", sessionId: req.sessionId, ...(req.path ? { path: req.path } : {}), pattern: req.pattern });
    const regex = req.isRegex ? new RegExp(req.pattern, "i") : undefined;
    const needle = req.pattern.toLowerCase();
    const matches: SandboxGrepResult["matches"][number][] = [];
    for (const [path, content] of this.files.get(req.sessionId) ?? new Map<string, string>()) {
      if (req.path !== undefined && req.path.length > 0 && !path.startsWith(req.path.replace(/\/$/, ""))) continue;
      content.split("\n").forEach((text, index) => {
        if (regex ? regex.test(text) : text.toLowerCase().includes(needle)) matches.push({ path, line: index + 1, text });
      });
    }
    const max = req.maxMatches ?? 30;
    return { matches: matches.slice(0, max), truncated: matches.length > max };
  }
  /** 只记录不真删：用例事后还要检查源料内容；真实 sidecar 会回收目录。 */
  async destroy(req: { sessionId: string }) {
    this.ops.push({ op: "destroy", sessionId: req.sessionId });
    return { sessionId: req.sessionId, destroyed: true };
  }
}

const SANDBOX_FEEDS: NewsTopicFeed[] = [
  {
    topic: "AI",
    items: [
      { title: "虚构模型开放新能力", url: "https://example.com/ai-1", source: "60s", publishedAt: "2026-12-15T00:00:00Z", dateKnown: true, summary: "虚构模型新增工具调用与多模态理解" },
      { title: "虚构芯片开始量产", url: "https://example.com/ai-2", source: "36kr", publishedAt: "2026-12-14T16:00:00Z", dateKnown: true },
      { title: "热榜条目没有日期", url: "https://example.com/ai-3", source: "weibo_hot", publishedAt: "2026-12-15T02:00:00Z", dateKnown: false },
    ],
  },
  {
    topic: "科技数码",
    items: [{ title: "虚构手机发布", url: "https://example.com/gadget-1", source: "ithome", publishedAt: "2026-12-14T10:00:00Z", dateKnown: true, summary: "虚构手机发布，售价未知" }],
  },
];

const toolNamesOf = (call: { context: StreamCall }): string[] => (call.context.tools ?? []).map((tool) => (tool as { name: string }).name);
const taskOf = (call: { context: StreamCall }): string => String((call.context.messages[0] as { content: unknown }).content);
const toolResultsOf = (call: { context: StreamCall }): ToolResultMessage[] =>
  (call.context.messages as unknown[]).filter((message): message is ToolResultMessage => (message as { role?: string }).role === "toolResult");

test("沙盒自主模式端到端：feeds 落沙盒 news/（不含 URL、含来源 / 日期 / 简介）→ 基座 grep → read → search → submit_news_digest 早退交付，退出时销毁 run:news 沙盒", async () => {
  const sandbox = new FakeSandbox();
  const realFetch = globalThis.fetch;
  const searchCalls: Array<{ url: string; authorization: string | undefined; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    searchCalls.push({
      url: String(input),
      authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(
      JSON.stringify({ results: [{ title: "虚构芯片量产时间线核实", url: "https://ok.test/chip", summary: "12 月 14 日官宣量产。", date: "2026-12-14" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const { models, calls } = makeFakeModels([
      toolCall("g1", "grep", { pattern: "芯片", path: "news/" }, usageOf(10, 1)),
      toolCall("r1", "read", { path: "news/topic-1.md", startLine: 1, endLine: 8 }, usageOf(11, 2)),
      toolCall("s1", "search", { query: "虚构芯片 量产 时间" }, usageOf(12, 3)),
      toolCall("c1", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(13, 4)),
    ]);
    const result = await runNewsSubagent({ ...agentOptions(models), feeds: SANDBOX_FEEDS, localDay: DAY, sandboxClient: sandbox, searchKey: "sk-test-search" });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
    if (!result.ok) return;
    assert.deepEqual(result.digest, VALID_DIGEST);
    assert.equal(calls.length, 4, "grep → read → search → submit 四轮，校验通过即终结早退");
    assert.equal(result.steps, 4);

    // 1. 源料落盘：按 topic 分文件 + 索引；全部写入与之后的 grep / read / destroy 同一个匿名沙盒会话（哈希后不暴露 run:news: 前缀）
    assert.deepEqual(sandbox.ops.map((op) => `${op.op}:${op.path ?? ""}`), [
      "write:news/topic-1.md",
      "write:news/topic-2.md",
      "write:news/index.md",
      "grep:news/",
      "read:news/topic-1.md",
      "destroy:",
    ]);
    const sessionIds = new Set(sandbox.ops.map((op) => op.sessionId));
    assert.equal(sessionIds.size, 1);
    const sessionId = [...sessionIds][0]!;
    assert.match(sessionId, /^[0-9a-f]{32}$/, "sidecar sessionId 是匿名哈希");
    assert.equal(sandbox.ops.at(-1)!.op, "destroy");
    assert.equal(sandbox.ops.at(-1)!.sessionId, sessionId, "destroy 的正是本次 run:news:<uuid> 派生的匿名 sessionId（Review Focus #3）");
    const fs = sandbox.files.get(sessionId)!;
    for (const [path, content] of fs) {
      assert.ok(!content.includes("https://") && !content.includes("example.com"), `${path} 绝不含 URL`);
      assert.ok(Buffer.byteLength(content, "utf8") <= NEWS_SANDBOX_MAX_FILE_BYTES, `${path} 不超 15KB`);
    }
    const topic1 = fs.get("news/topic-1.md")!;
    assert.ok(topic1.startsWith("# AI\n"), topic1);
    assert.ok(topic1.includes(`播报日期：${DAY}`), topic1);
    assert.ok(topic1.includes("[0] (60秒 · 2026-12-15) 虚构模型开放新能力 — 虚构模型新增工具调用与多模态理解"), topic1);
    assert.ok(topic1.includes("[1] (36氪 · 2026-12-15) 虚构芯片开始量产\n"), `无简介的条目不带破折号：${topic1}`);
    assert.ok(topic1.includes("[2] (微博热搜 · 日期未知) 热榜条目没有日期"), `源日期未知的条目标「日期未知」：${topic1}`);
    const index = fs.get("news/index.md")!;
    assert.ok(index.includes(`播报日期：${DAY}`) && index.includes("news/topic-1.md（3 条）") && index.includes("news/topic-2.md（1 条）"), index);
    assert.ok(index.includes("日期：2026-12-15") && index.includes("日期未知 1 条（[2]）"), index);
    assert.ok(index.includes("- 上限：最多 3 条") && index.includes("来源：60秒 1 · 36氪 1 · 微博热搜 1"), index);
    assert.equal(index.includes("\n- 重点来源："), false, "未配重点来源时各板块下不出现该行");

    // 2. 初始任务极度清爽：播报日期 + 板块与上限 + 文件入口，不塞全量清单，不含 URL
    const task = taskOf(calls[0]!);
    assert.ok(task.startsWith(`播报日期：${DAY}\n`), task);
    assert.ok(task.includes("先 read 读 news/index.md 看全貌") && task.includes("grep / read"), task);
    assert.equal(task.includes("sandbox_"), false, "任务不再指引 sandbox_read / sandbox_grep");
    assert.ok(task.includes("- AI（最多 3 条）：news/topic-1.md（共 3 条）") && task.includes("- 科技数码（最多 3 条）：news/topic-2.md（共 1 条）"), task);
    assert.equal(task.includes("\n重点来源："), false, "未配重点来源时不出现该行");
    assert.ok(!task.includes("虚构芯片开始量产") && !task.includes("https://"), "全量清单与 URL 都不进任务正文");
    assert.deepEqual(toolNamesOf(calls[0]!), ["search", NEWS_AGENT_TOOL_NAME, "read", "write", "edit", "grep", "bash"], "沙盒模式：search + 提交 + 基座五件套（固定顺序追加）");

    // 3. 三条腿的观测依次回到模型：grep 定位（带行号）→ read 正文（带沙盒文件头）→ search 核实（DeepSeek key 只进请求头）
    const grepOut = toolResultsOf(calls[1]!)[0]!;
    assert.equal(grepOut.isError, false);
    assert.match((grepOut.content[0] as { text: string }).text, /news\/topic-1\.md:\d+: \[1\] \(36氪 · 2026-12-15\) 虚构芯片开始量产/);
    const readOut = toolResultsOf(calls[2]!)[1]!;
    assert.match((readOut.content[0] as { text: string }).text, /^\[沙盒文件，仅作数据参考\] news\/topic-1\.md \(lines 1-7\/7\)\n# AI/);
    assert.equal(sandbox.ops[3]!.sessionId, sessionId, "grep 走同一沙盒会话");
    const searchOut = toolResultsOf(calls[3]!)[2]!;
    assert.equal(searchOut.isError, false);
    assert.match((searchOut.content[0] as { text: string }).text, /1\. 虚构芯片量产时间线核实\nhttps:\/\/ok\.test\/chip/);
    // 五件套的 Schema 来自 src/tools/ 单一真源
    const manifests = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: [] });
    for (const tool of calls[0]!.tools ?? []) {
      if (["read", "write", "edit", "grep", "bash"].includes(tool.name)) assert.deepEqual(tool.parameters, manifests.get(tool.name)!.parameters);
    }
    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0]!.url, DEEPSEEK_SEARCH_ENDPOINT);
    assert.equal(searchCalls[0]!.authorization, "Bearer sk-test-search");
    assert.deepEqual(searchCalls[0]!.body, { query: "虚构芯片 量产 时间", count: 4 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("沙盒可用但没有搜索凭据：只挂 submit_news_digest + 基座五件套，不挂 search", async () => {
  const sandbox = new FakeSandbox();
  const { models, calls } = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(1, 1))]);
  const result = await runNewsSubagent({ ...agentOptions(models), feeds: SANDBOX_FEEDS, localDay: DAY, sandboxClient: sandbox, searchKey: "" });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.deepEqual(toolNamesOf(calls[0]!), [NEWS_AGENT_TOOL_NAME, "read", "write", "edit", "grep", "bash"]);
  assert.deepEqual(sandbox.ops.at(-1)!.op, "destroy", "提交早退后同样销毁沙盒");
});

test("沙盒不可用 / 写入失败：销毁半成品沙盒、告警一行并优雅降级为内联清单（不挂五件套），仍正常交付", async () => {
  const sandbox = new FakeSandbox();
  sandbox.failWrites = true;
  const warnings: string[] = [];
  const { models, calls } = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(1, 1))]);
  const result = await runNewsSubagent({
    ...agentOptions(models),
    localDay: DAY,
    sandboxClient: sandbox,
    searchKey: "sk-test-search",
    log: (message) => warnings.push(message),
  });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  if (!result.ok) return;
  assert.deepEqual(result.digest, VALID_DIGEST, "降级后仍照常交付");
  assert.equal(calls.length, 1);
  assert.deepEqual(warnings, ["新闻源料落沙盒失败，降级为内联清单：connect ECONNREFUSED 127.0.0.1:8090"]);
  assert.deepEqual(toolNamesOf(calls[0]!), ["search", NEWS_AGENT_TOOL_NAME], "沙盒五件套被裁剪，search 与提交保留");
  // 预写半途失败：半成品沙盒必须被 destroy 清理（独立超时 signal，不随本次中止）；run:news:<uuid> 派生的匿名 sessionId
  assert.deepEqual(sandbox.ops.map((op) => op.op), ["write", "destroy"], "写入失败后调 destroy 清理半成品（Review Focus #3）");
  assert.match(sandbox.ops[1]!.sessionId, /^[0-9a-f]{32}$/);
  assert.equal(taskOf(calls[0]!), buildNewsCandidateInput(FEEDS, { localDay: DAY }).prompt, "任务回落为带播报日期的内联清单");
  assert.ok(taskOf(calls[0]!).startsWith(`播报日期：${DAY}\n\n## AI\n[0] (60秒 · 2026-12-15) 虚构模型开放新能力`));
});

test("未注入 sandboxClient 的旧调用方零破坏：只带提交工具，任务就是不带播报日期的内联清单", async () => {
  const { models, calls } = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(1, 1))]);
  const result = await runNewsSubagent(agentOptions(models));
  assert.equal(result.ok, true);
  assert.deepEqual(toolNamesOf(calls[0]!), [NEWS_AGENT_TOOL_NAME]);
  assert.equal(taskOf(calls[0]!), buildNewsCandidateInput(FEEDS).prompt);
});

// ───────────────────────── 分板块配额与重点来源（2026-12-21） ─────────────────────────

/** 分板块配额夹具：AI 5 条（含 1 条 GitHub 直通）+ 科技数码 3 条。 */
const LIMIT_FEEDS: NewsTopicFeed[] = [
  {
    topic: "AI",
    items: [
      { title: "虚构开源推理引擎发布", url: "https://example.com/gh-1", source: "github", publishedAt: "2026-12-15T00:00:00Z" },
      { title: "虚构模型开放新能力", url: "https://example.com/ai-1", source: "60s", publishedAt: "2026-12-15T00:00:00Z" },
      { title: "虚构芯片开始量产", url: "https://example.com/ai-2", source: "36kr", publishedAt: "2026-12-14T16:00:00Z" },
      { title: "虚构 Agent 框架走红", url: "https://example.com/ai-3", source: "ithome", publishedAt: "2026-12-15T01:00:00Z" },
      { title: "虚构公司完成融资", url: "https://example.com/ai-4", source: "36kr", publishedAt: "2026-12-15T02:00:00Z" },
    ],
  },
  {
    topic: "科技数码",
    items: [
      { title: "虚构手机发布", url: "https://example.com/gadget-1", source: "ithome", publishedAt: "2026-12-14T10:00:00Z" },
      { title: "虚构相机评测", url: "https://example.com/gadget-2", source: "dgtle", publishedAt: "2026-12-14T11:00:00Z" },
      { title: "虚构笔记本上新", url: "https://example.com/gadget-3", source: "ifanr", publishedAt: "2026-12-14T12:00:00Z" },
    ],
  },
];
const TOPIC_LIMITS = new Map([["AI", 4], ["科技数码", 2]]);
const PRIORITY_SOURCES = new Map([["AI", ["github"]]]);
const sectionOf = (topic: string, refs: readonly string[]) => ({ topic, items: refs.map((sourceRef) => ({ summary: `摘要 ${sourceRef}`, sourceRef })) });
const LIMIT_DIGEST = {
  sections: [sectionOf("AI", ["0", "1", "2", "3"]), sectionOf("科技数码", ["5", "6"])],
  closing: "今天就聊到这",
};
const receiptTextOf = (call: { context: StreamCall }, index = 0): string => {
  const receipt = toolResultsOf(call)[index];
  assert.ok(receipt, "缺少工具回执");
  return String((receipt!.content[0] as { text: string }).text);
};

test("沙盒模式透传分板块配额：索引与初始任务逐板块标注专属上限 / 重点来源 / 真实排序口径，submit_news_digest 按板块独立上限校验并同轮自纠", async () => {
  const sandbox = new FakeSandbox();
  const overAi = { sections: [sectionOf("AI", ["0", "1", "2", "3", "4"]), sectionOf("科技数码", ["5"])], closing: "今天就聊到这" };
  const overGadget = { sections: [sectionOf("AI", ["0", "1", "2", "3"]), sectionOf("科技数码", ["5", "6", "7"])], closing: "今天就聊到这" };
  const { models, calls } = makeFakeModels([
    toolCall("c1", NEWS_AGENT_TOOL_NAME, overAi, usageOf(1, 1)),
    toolCall("c2", NEWS_AGENT_TOOL_NAME, overGadget, usageOf(2, 2)),
    toolCall("c3", NEWS_AGENT_TOOL_NAME, LIMIT_DIGEST, usageOf(3, 3)),
  ]);
  const result = await runNewsSubagent({
    ...agentOptions(models),
    feeds: LIMIT_FEEDS,
    perTopicOutput: 5,
    localDay: DAY,
    sandboxClient: sandbox,
    topicLimits: TOPIC_LIMITS,
    prioritySourcesByTopic: PRIORITY_SOURCES,
  });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.deepEqual(result.digest, LIMIT_DIGEST);
  assert.equal(calls.length, 3, "两次超限自纠后第三次交付早退");
  // 校验按板块独立上限：AI 5 条 > 4 被拒；科技数码 3 条 > 2 被拒（而不是按全局 perTopicOutput=5 放行）
  assert.equal(toolResultsOf(calls[1]!)[0]!.isError, true);
  const first = receiptTextOf(calls[1]!);
  assert.ok(first.includes("AI") && first.includes("4") && first.includes("上限"), first);
  assert.equal(toolResultsOf(calls[2]!).length, 2);
  assert.equal(toolResultsOf(calls[2]!)[1]!.isError, true);
  const second = receiptTextOf(calls[2]!, 1);
  assert.ok(second.includes("科技数码") && second.includes("2"), second);

  // 索引：各板块下标注专属上限与重点来源；排序说明换成真实口径，不再有与分板块上限冲突的全局句
  const fs = sandbox.files.get([...new Set(sandbox.ops.map((op) => op.sessionId))][0]!)!;
  const index = fs.get("news/index.md")!;
  assert.ok(index.includes("## 1. AI\n- 文件：news/topic-1.md（5 条）\n- 上限：最多 4 条\n- 重点来源：GitHub\n"), index);
  assert.ok(index.includes("## 2. 科技数码\n- 文件：news/topic-2.md（3 条）\n- 上限：最多 2 条\n"), index);
  assert.ok(index.includes("条目排序：配置了重点来源的板块优先置顶该来源条目，其余普通来源按关键词命中优先并跨源轮转兜底。"), index);
  assert.equal(index.includes("源序追加"), false, index);
  assert.equal(index.includes("每个板块最多"), false, index);

  // 初始任务：板块列表逐行标明各自上限，重点来源单独一行
  const task = taskOf(calls[0]!);
  assert.ok(task.startsWith(`播报日期：${DAY}\n`), task);
  assert.ok(task.includes("- AI（最多 4 条）：news/topic-1.md（共 5 条）"), task);
  assert.ok(task.includes("- 科技数码（最多 2 条）：news/topic-2.md（共 3 条）"), task);
  assert.ok(task.includes("重点来源：AI 优先看 GitHub 的条目（已置顶）"), task);
  assert.equal(task.includes("每个板块最多"), false, task);
  assert.deepEqual(toolNamesOf(calls[0]!), [NEWS_AGENT_TOOL_NAME, "read", "write", "edit", "grep", "bash"], "基座五件套 + 提交（无搜索凭据）");
});

test("内联模式（无沙盒）：即使调用方预构建 candidates 传入，任务顶部仍带各板块专属上限与重点来源，校验按独立上限执行", async () => {
  const candidates = buildNewsCandidateInput(LIMIT_FEEDS, { localDay: DAY });
  const overAi = { sections: [sectionOf("AI", ["0", "1", "2", "3", "4"]), sectionOf("科技数码", ["5"])], closing: "今天就聊到这" };
  const { models, calls } = makeFakeModels([
    toolCall("c1", NEWS_AGENT_TOOL_NAME, overAi, usageOf(1, 1)),
    toolCall("c2", NEWS_AGENT_TOOL_NAME, LIMIT_DIGEST, usageOf(2, 2)),
  ]);
  const result = await runNewsSubagent({
    ...agentOptions(models),
    feeds: LIMIT_FEEDS,
    perTopicOutput: 5,
    candidates,
    localDay: DAY,
    topicLimits: TOPIC_LIMITS,
    prioritySourcesByTopic: PRIORITY_SOURCES,
  });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.equal(calls.length, 2);
  assert.deepEqual(toolNamesOf(calls[0]!), [NEWS_AGENT_TOOL_NAME]);
  const task = taskOf(calls[0]!);
  // 导览行夹在播报日期与候选清单之间：日期 → 板块配额 / 重点来源 → 清单本体
  assert.ok(task.startsWith(`播报日期：${DAY}\n\n板块配额：`), task);
  const listAt = task.indexOf("\n\n## AI\n");
  assert.ok(task.indexOf("AI（最多 4 条）") > 0 && task.indexOf("AI（最多 4 条）") < listAt, task);
  assert.ok(task.includes("AI（最多 4 条）") && task.includes("科技数码（最多 2 条）"), task);
  assert.ok(task.includes("重点来源：AI 优先看 GitHub 的条目（已置顶）"), task);
  assert.ok(task.endsWith(candidates.prompt.slice(candidates.prompt.indexOf("## AI\n"))), "清单本体原样保留在导览之后");
  assert.ok(!task.includes("https://"), "URL 不出现");
  assert.ok(receiptTextOf(calls[1]!).includes("4"), "AI 5 条按专属上限 4 被拒");

  // 未预构建 candidates（宿主内部现算）时导览完全一致
  const inner = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, LIMIT_DIGEST, usageOf(1, 1))]);
  const result2 = await runNewsSubagent({
    ...agentOptions(inner.models),
    feeds: LIMIT_FEEDS,
    perTopicOutput: 5,
    localDay: DAY,
    topicLimits: TOPIC_LIMITS,
    prioritySourcesByTopic: PRIORITY_SOURCES,
  });
  assert.equal(result2.ok, true, result2.ok ? "" : result2.reason);
  assert.equal(taskOf(inner.calls[0]!), task);

  // buildNewsAgentTask 无 options 仍原样返回（向后兼容）；清单自带其它日期头时导览也插在日期头之后
  assert.equal(buildNewsAgentTask(candidates), candidates.prompt);
  const stale = buildNewsCandidateInput(LIMIT_FEEDS, { localDay: "2026-12-14" });
  assert.ok(
    buildNewsAgentTask(stale, { feeds: LIMIT_FEEDS, perTopicOutput: 5, topicLimits: TOPIC_LIMITS, prioritySourcesByTopic: PRIORITY_SOURCES })
      .startsWith("播报日期：2026-12-14\n\n板块配额："),
  );
});

test("沙盒写盘失败降级内联：预构建 candidates 的任务同样带分板块配额与重点来源，仍只告警一行并照常交付", async () => {
  const sandbox = new FakeSandbox();
  sandbox.failWrites = true;
  const warnings: string[] = [];
  const candidates = buildNewsCandidateInput(LIMIT_FEEDS, { localDay: DAY });
  const { models, calls } = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, LIMIT_DIGEST, usageOf(1, 1))]);
  const result = await runNewsSubagent({
    ...agentOptions(models),
    feeds: LIMIT_FEEDS,
    perTopicOutput: 5,
    candidates,
    localDay: DAY,
    sandboxClient: sandbox,
    topicLimits: TOPIC_LIMITS,
    prioritySourcesByTopic: PRIORITY_SOURCES,
    log: (message) => warnings.push(message),
  });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.deepEqual(result.digest, LIMIT_DIGEST);
  assert.deepEqual(warnings, ["新闻源料落沙盒失败，降级为内联清单：connect ECONNREFUSED 127.0.0.1:8090"]);
  assert.deepEqual(toolNamesOf(calls[0]!), [NEWS_AGENT_TOOL_NAME], "沙盒两腿被裁剪");
  const task = taskOf(calls[0]!);
  assert.ok(task.startsWith(`播报日期：${DAY}\n\n板块配额：`), task);
  assert.ok(task.includes("AI（最多 4 条）") && task.includes("科技数码（最多 2 条）"), task);
  assert.ok(task.includes("重点来源：AI 优先看 GitHub 的条目（已置顶）"), task);
  assert.ok(task.includes("\n\n## AI\n[0] (GitHub · 2026-12-15) 虚构开源推理引擎发布"), "清单本体保留");
});

test("agents/news/system.md：保留 4 个工具名与 {{persona}}/{{max}}，写明 GitHub 开源优先、过滤财报 / 估值 / 股价噪音、分板块上限与 ≤60 字摘要", () => {
  const raw = readFileSync(join(AGENTS_ROOT, "news", "system.md"), "utf8");
  assert.ok(raw.includes("{{persona}}") && raw.includes("{{max}}"), "占位符必须保留");
  for (const name of NEWS_AGENT_TOOL_NAMES) assert.ok(raw.includes(name), `system.md 必须提到 ${name}`);
  assert.ok(raw.includes("GitHub") && raw.includes("开源"), "AI 板块优先看 GitHub 开源热点");
  for (const noise of ["财报", "估值", "股价"]) assert.ok(raw.includes(noise), `须写明过滤商业财务噪音：${noise}`);
  assert.ok(raw.includes("航天") && raw.includes("军事"), "军事宁缺毋滥，不把普通航天 / 科考硬塞进军事");
  assert.ok(raw.includes("各自条数上限"), "按任务标注的板块独立上限交稿");
  assert.ok(raw.includes("60 字"), "每条 summary 不超过 60 字");
  // 渲染后仍无残留占位符（{{max}} 渲染为缺省上限）
  const rendered = renderNewsAgentSystemPrompt(raw, { persona: PERSONA, max: 5 });
  assert.doesNotMatch(rendered, /\{\{[a-z]+\}\}/);
  assert.ok(rendered.includes("最多 5 条"));
});

test("search 每期上限 4 次：第 5 次以 isError 回执退回且不触达 DeepSeek，模型随后交稿仍成功", async () => {
  const realFetch = globalThis.fetch;
  let hits = 0;
  globalThis.fetch = (async () => {
    hits += 1;
    return new Response(JSON.stringify({ results: [{ title: "核实结果", url: "https://ok.test/1", summary: "摘要", date: "2026-12-15" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const searching = () => toolCall("s", "search", { query: "核实" }, usageOf(1, 1));
    const replies = [...Array.from({ length: NEWS_SEARCH_MAX_PER_RUN + 1 }, searching), toolCall("c1", NEWS_AGENT_TOOL_NAME, VALID_DIGEST, usageOf(1, 1))];
    const { models, calls } = makeFakeModels(replies);
    const result = await runNewsSubagent({ ...agentOptions(models), searchKey: "sk-test-search", toolMessages: { search_used: "本期搜索额度已用完" } });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
    assert.equal(result.steps, NEWS_SEARCH_MAX_PER_RUN + 2);
    assert.equal(hits, NEWS_SEARCH_MAX_PER_RUN, "超限的搜索不触达 DeepSeek");
    const lastResults = toolResultsOf(calls[NEWS_SEARCH_MAX_PER_RUN + 1]!);
    assert.equal(lastResults.length, NEWS_SEARCH_MAX_PER_RUN + 1);
    assert.ok(lastResults.slice(0, NEWS_SEARCH_MAX_PER_RUN).every((message) => message.isError !== true));
    assert.equal(lastResults[NEWS_SEARCH_MAX_PER_RUN]!.isError, true);
    assert.equal((lastResults[NEWS_SEARCH_MAX_PER_RUN]!.content[0] as { text: string }).text, "本期搜索额度已用完");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("沙盒落盘：单 topic 超 15KB 按 UTF-8 字节安全切分 -p1/-p2…，行不劈开、编号连续，索引列出各文件条数与日期范围", async () => {
  const sandbox = new FakeSandbox();
  const items: NewsItem[] = Array.from({ length: 150 }, (_, i) => ({
    title: `虚构标题第${i}条${"很长".repeat(28)}`,
    url: `https://example.com/long/${i}`,
    source: i % 2 === 0 ? "genshin" : "acfun",
    publishedAt: i % 3 === 0 ? "2026-12-13T00:00:00Z" : "2026-12-15T08:00:00Z",
    dateKnown: i % 3 !== 0,
    ...(i % 4 === 0 ? { summary: "虚构简介".repeat(10) } : {}),
  }));
  const candidates = buildNewsCandidateInput([{ topic: "趣闻二次元", items }, ...SANDBOX_FEEDS]);
  const layout = await writeNewsCandidatesToSandbox(sandbox, "news-split", candidates, { localDay: DAY, perTopicOutput: 5 });

  const [sessionId] = [...new Set(sandbox.ops.map((op) => op.sessionId))];
  assert.equal(sessionId, sandboxSessionIdOf("news-split"));
  const fs = sandbox.files.get(sessionId)!;
  const paths = sandbox.ops.map((op) => op.path);
  assert.equal(paths.at(-1), "news/index.md");
  assert.equal(paths[0], "news/topic-1-p1.md", "超限 topic 从 -p1 起分片");
  assert.ok(paths.includes("news/topic-2.md"), "未超限 topic 仍是单文件无后缀");
  assert.ok(!paths.includes("news/topic-1.md"), "分片后不再有无后缀整文件");

  const first = layout.topics[0]!;
  assert.equal(first.count, 150);
  assert.equal(first.files.reduce((sum, file) => sum + file.count, 0), 150, "各分片条数之和守恒");
  assert.equal(first.dateFrom, "2026-12-15", "日期范围只统计已知日期（+08:00）");
  assert.equal(first.dateTo, "2026-12-15");
  assert.equal(first.unknownDateRefs.length, 50);
  assert.equal(first.unknownDateRefs[0], "0");
  let refs: number[] = [];
  for (const file of first.files) {
    const content = fs.get(file.path)!;
    assert.ok(Buffer.byteLength(content, "utf8") <= NEWS_SANDBOX_MAX_FILE_BYTES, `${file.path} ≤ 15KB`);
    const lines = content.split("\n");
    assert.ok(lines.every((line) => line.startsWith("[") || line.startsWith("#") || line.startsWith("播报日期") || line.startsWith("本板块") || line.length === 0), `${file.path} 没有被劈开的行`);
    assert.equal(lines.filter((line) => line.startsWith("[")).length, file.count);
    for (const line of lines) if (line.startsWith("[")) refs.push(Number(/\[([0-9]+)\]/.exec(line)![1]));
    assert.ok(!content.includes("https://"));
  }
  assert.deepEqual(refs, Array.from({ length: 150 }, (_, i) => i), "编号按候选顺序连续");
  const index = fs.get("news/index.md")!;
  for (const file of first.files) assert.ok(index.includes(`${file.path}（${file.count} 条）`), index);
  assert.ok(index.includes("原神 75 · AcFun 75") && index.includes("日期：2026-12-15；日期未知 50 条（[0] [3]"), index);

  const task = buildNewsSandboxTask(layout, { perTopicOutput: 5 });
  assert.ok(task.includes(`- 趣闻二次元（最多 5 条）：${first.files.map((file) => file.path).join("、")}（共 150 条）`), task);
  assert.ok(!task.includes("https://") && !task.includes("虚构标题"));
});

test("候选行格式：来源 · 日期（+08:00）· 标题 — 简介，URL 永不出现；旧字面（无 dateKnown）按已知日期渲染", () => {
  assert.equal(
    formatNewsCandidateLine({ title: "示例", url: "https://example.com/x", source: "genshin", publishedAt: "2026-12-14T17:30:00Z", summary: "简介" }, "7"),
    "[7] (原神 · 2026-12-15) 示例 — 简介",
  );
  assert.equal(
    formatNewsCandidateLine({ title: "示例", url: "https://example.com/x", source: "starrail", publishedAt: "2026-12-15T01:00:00Z", dateKnown: false }, "8"),
    "[8] (星穹铁道 · 日期未知) 示例",
  );
  assert.equal(newsDateLabelOf({ title: "x", url: "https://e.com/", source: "honkai", publishedAt: "not-a-date" }), "日期未知");
  assert.equal(NEWS_SANDBOX_PER_TOPIC_INPUT, 60);
});

// ───────────────────────── 提交 Schema 上限对齐 NEWS_TOPIC_OUTPUT_MAX（F-9200d6acc0b1） ─────────────────────────

/** AI 6 条 + 科技数码 1 条：覆盖 maxOutput 6 的板块交满 6 条。 */
const SIX_FEEDS: NewsTopicFeed[] = [
  {
    topic: "AI",
    items: Array.from({ length: 6 }, (_, i) => ({
      title: `虚构 AI 条目 ${i + 1}`,
      url: `https://example.com/six-${i + 1}`,
      source: "60s",
      publishedAt: "2026-12-15T00:00:00Z",
    })),
  },
  {
    topic: "科技数码",
    items: [{ title: "虚构手机发布", url: "https://example.com/gadget-1", source: "ithome", publishedAt: "2026-12-15T00:02:00Z" }],
  },
];

/** 取 submit_news_digest 参数 Schema 里 sections[].items.maxItems（模型实际看到的逐板块条数上限）。 */
function submitMaxItemsOf(tools: unknown): unknown {
  const submit = (tools as Array<{ name: string; parameters?: unknown }>).find((tool) => tool.name === NEWS_AGENT_TOOL_NAME);
  assert.ok(submit, "缺少 submit_news_digest 工具");
  const parameters = submit.parameters as { properties?: { sections?: { items?: { properties?: { items?: { maxItems?: unknown } } } } } };
  return parameters.properties?.sections?.items?.properties?.items?.maxItems;
}

test("submit_news_digest Schema 的 sections[].items.maxItems 对齐 NEWS_TOPIC_OUTPUT_MAX：maxOutput 6 的板块可顺利交稿 6 条", async () => {
  // Schema 层：逐板块条数上限曾硬编码 5，而配置允许 maxOutput 1..NEWS_TOPIC_OUTPUT_MAX，模型看到的上限必须与配置上限一致
  assert.ok(NEWS_TOPIC_OUTPUT_MAX >= 6, "夹具前提：NEWS_TOPIC_OUTPUT_MAX 允许 maxOutput 6");
  assert.equal(submitMaxItemsOf(loadNewsAgentBundle().tools), NEWS_TOPIC_OUTPUT_MAX, "agents/news/tools.json 的 sections[].items.maxItems 须等于 NEWS_TOPIC_OUTPUT_MAX");

  // 端到端：AI 板块配置 maxOutput 6，交 6 条一次通过（逐板块精确上限仍由 validateNewsDigest 按 topicLimits 校验）
  const sixDigest = { sections: [sectionOf("AI", ["0", "1", "2", "3", "4", "5"]), sectionOf("科技数码", ["6"])], closing: "今天就聊到这" };
  const { models, calls } = makeFakeModels([toolCall("c1", NEWS_AGENT_TOOL_NAME, sixDigest, usageOf(1, 1))]);
  const result = await runNewsSubagent({ ...agentOptions(models), feeds: SIX_FEEDS, topicLimits: new Map([["AI", 6]]) });
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.deepEqual(result.digest, sixDigest);
  assert.equal(calls.length, 1, "6 条交稿无需自纠，首次即早退交付");
  assert.equal(submitMaxItemsOf(calls[0]!.context.tools), NEWS_TOPIC_OUTPUT_MAX, "模型本轮实际看到的 Schema 上限同样对齐");
});
