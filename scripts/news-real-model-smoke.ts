/**
 * 新闻独立 Agent 真实模型 smoke：隔离 SQLite / 凭据副本，真实模型跑 `runNewsSubagent` 与完整作业
 * （抓料 → 改写 → fish.enqueue(recordTranscript) → drain），虚构新闻源与记录出口。
 * 用法：node scripts/news-real-model-smoke.ts [N1,N2,N3]（缺省全跑）。
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openFish, type Fish } from "../src/harness.ts";
import { loadFishModels } from "../src/model/config.ts";
import { createFishModels } from "../src/model/models.ts";
import { createNewsClient, type NewsTopicFeed } from "../src/external/news-client.ts";
import { buildNewsCandidateInput, renderNewsBroadcast, validateNewsDigest } from "../src/external/news-broadcast.ts";
import { runNewsSubagent } from "../src/external/news-agent.ts";
import { createNewsJob, newsScheduledStartAt } from "../src/external/news-job.ts";
import { createNewsRunStore, newsOutboxKeyOf, newsRunKeyOf, type NewsRunRecord } from "../src/external/news-runs.ts";
import { createNewsPublisher } from "../src/external/news-runtime.ts";
import { OutboxDoc } from "../src/store.ts";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const RUN_ID = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const ROOT = join(REPO, "var", "local-driver", `news-smoke-${RUN_ID}`);
const EVIDENCE = join(ROOT, "evidence.jsonl");
let scenarioHome = ROOT;
const DAY = "2026-11-07";
const GROUP = "900001";
const CHAT = `qq:group:${GROUP}`;
const OUT_KEY = newsOutboxKeyOf(DAY, GROUP);
const START = newsScheduledStartAt(DAY, "10:30", Date.now());
const ctx = BACKGROUND_CONTEXT;
const FEEDS: NewsTopicFeed[] = [{
  topic: "AI",
  items: [
    { title: "AI 虚构模型开放新能力", url: "https://example.com/ai-1", source: "60s", publishedAt: "2026-11-07T00:00:00Z" },
    { title: "AI 虚构芯片开始量产", url: "https://example.com/ai-2", source: "60s", publishedAt: "2026-11-07T00:01:00Z" },
    { title: "虚构社区发布机器人比赛", url: "https://example.com/ai-3", source: "60s", publishedAt: "2026-11-07T00:02:00Z" },
  ],
}];

mkdirSync(join(ROOT, "config"), { recursive: true });
mkdirSync(join(ROOT, "media"), { recursive: true });
mkdirSync(join(ROOT, "workspace"), { recursive: true });
const modelsPath = join(ROOT, "config", "models.json");
const authPath = join(ROOT, "config", "auth.json");
copyFileSync(join(REPO, "config", "models.json"), modelsPath);
if (existsSync(join(REPO, "config", "auth.json"))) copyFileSync(join(REPO, "config", "auth.json"), authPath);
const selection = loadFishModels({ modelsPath, credentialsPath: authPath });
const mainConfig = selection.main;
process.chdir(ROOT);

function evidence(value: Record<string, unknown>): void {
  const row = { at: new Date().toISOString(), ...value };
  appendFileSync(EVIDENCE, JSON.stringify(row) + "\n");
  console.log(JSON.stringify(row).slice(0, 700));
}

const verdicts = new Map<string, { status: "pass" | "fail"; expected: string; observed: string }>();
function verdict(name: string, ok: boolean, expected: string, observed: string): void {
  verdicts.set(name, { status: ok ? "pass" : "fail", expected, observed });
  evidence({ stage: "verdict", name, status: ok ? "pass" : "fail", expected, observed });
}

class Clock {
  now = START;
  private seq = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();
  setTimer = (callback: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + Math.max(0, ms), callback });
    return id;
  };
  clearTimer = (handle: unknown): void => { this.timers.delete(handle as number); };
  pending(): number { return this.timers.size; }
}

async function openHarness(): Promise<{
  fish: Fish;
  conversationId: number;
  clock: Clock;
  emitted: { key: string; items: string[] }[];
  job: ReturnType<typeof createNewsJob>;
  agentCalls: { count: number; steps: number[] };
  close(): Promise<void>;
}> {
  const clock = new Clock();
  const storage = await openNodeSqliteStorage(join(scenarioHome, "fish.db"));
  const emitted: { key: string; items: string[] }[] = [];
  const agentCalls = { count: 0, steps: [] as number[] };
  const models = createFishModels(mainConfig);
  const fish = await openFish({
    storage,
    models,
    model: { provider: mainConfig.providerId, modelId: mainConfig.modelId },
    promptRoot: join(REPO, "prompt"),
    mediaRoot: join(scenarioHome, "media"),
    workspaceRoot: join(scenarioHome, "workspace"),
    // 按会话持久沙盒根与夹具同目录隔离，绝不落入真实仓库 var/sandbox
    sandboxRoot: join(scenarioHome, "sandbox"),
    emit: (_conversationId, payload) => {
      emitted.push({ key: payload.key, items: [...payload.items] });
      return [emitted.length];
    },
    react: () => {},
  });
  const conv = await fish.group(CHAT, {
    groupId: GROUP,
    count: 2,
    master: "",
    members: [{ nickname: "虚构群友", userId: "10001" }],
  });
  const store = createNewsRunStore(fish.harness, ctx, () => clock.now);
  const publisher = createNewsPublisher({ ctx, getFish: () => fish });
  const newsClient = createNewsClient({
    // 72 小时机械时效闸按夹具虚拟时钟（DAY）判定，不受真实墙钟漂移影响
    now: () => new Date(clock.now),
    fetchImpl: async () => new Response(JSON.stringify({
      code: 200,
      data: { created_at: "2026-11-07 10:00:00", news: FEEDS[0]!.items.map((item) => ({ title: item.title, link: item.url })) },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const job = createNewsJob({
    store,
    now: () => clock.now,
    collect: () => newsClient.collectForTopics([{ name: "AI", sources: ["60s"], keywords: ["AI"], exclude: [] }], { perTopicInput: 20 }),
    candidates: buildNewsCandidateInput,
    bind: async () => ({ conversationId: String(conv.id), effectivePersona: "默认", mappingKey: CHAT }),
    bindExisting: async (run) => {
      const existing = await fish.harness.conversation(Number(run.conversationId), ctx);
      return existing ? { conversationId: String(existing.id), effectivePersona: run.effectivePersona ?? "默认", mappingKey: run.mappingKey ?? CHAT } : undefined;
    },
    agent: async ({ run, feeds, candidates, signal }) => {
      agentCalls.count++;
      const result = await runNewsSubagent({
        persona: fish.prompts.persona,
        feeds,
        perTopicOutput: 5,
        candidates,
        modelChain: [{ provider: mainConfig.providerId, modelId: mainConfig.modelId }],
        models,
        signal,
      });
      agentCalls.steps.push(result.steps);
      evidence({ stage: "agent", ok: result.ok, reason: result.ok ? undefined : result.reason, steps: result.steps, usage: result.usage.length, run: newsRunKeyOf(run.localDay, run.targetGroup) });
      if (!result.ok) return { ok: false, reason: result.reason };
      const broadcast = renderNewsBroadcast(run.localDay, result.digest, candidates.index, fish.prompts.messages);
      return { ok: true, broadcast };
    },
    enqueue: ({ run, broadcast }) => publisher.enqueue({ conversationId: run.conversationId, key: newsOutboxKeyOf(run.localDay, run.targetGroup), broadcast }),
    drain: (conversationId) => publisher.drain(conversationId),
    outbox: (conversationId, key) => publisher.outbox(conversationId, key),
    log: (message) => evidence({ stage: "job", message }),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return {
    fish,
    conversationId: conv.id,
    clock,
    emitted,
    job,
    agentCalls,
    close: async () => {
      job.stop();
      await fish.close();
      await (storage as unknown as { close?: () => Promise<void> }).close?.();
    },
  };
}

/** N1：独立 Agent 直跑：真实模型经 submit_news_digest 提交、过校验、成品可渲染。 */
async function scenarioN1(): Promise<void> {
  const h = await openHarness();
  try {
    const candidates = buildNewsCandidateInput(FEEDS);
    const result = await runNewsSubagent({
      persona: h.fish.prompts.persona,
      feeds: FEEDS,
      perTopicOutput: 5,
      candidates,
      modelChain: [{ provider: mainConfig.providerId, modelId: mainConfig.modelId }],
      models: createFishModels(mainConfig),
      timeoutMs: 180_000,
    });
    evidence({ stage: "N1", ok: result.ok, reason: result.ok ? undefined : result.reason, steps: result.steps, usage: result.usage });
    if (!result.ok) {
      verdict("N1", false, "agent ok", result.reason);
      return;
    }
    const rechecked = validateNewsDigest(result.digest, FEEDS, candidates, 5);
    const broadcast = renderNewsBroadcast(DAY, result.digest, candidates.index, h.fish.prompts.messages);
    const summaries = result.digest.sections.flatMap((section) => section.items.map((item) => item.summary));
    const ok = rechecked.ok
      && broadcast.text.length > 0
      && broadcast.links.length > 0
      && summaries.every((summary) => !/https?:\/\/|www\./i.test(summary) && [...summary].length <= 60);
    verdict("N1", ok, "结构校验通过、成品可渲染、摘要不含链接", JSON.stringify({ rechecked: rechecked.ok, links: broadcast.links.length, summaries }));
  } finally {
    await h.close();
  }
}

/** N2：定时触发后不等 10 分钟：抓料 → 独立改写 → 入队写 fish.outbound → drain 出站，零定时器残留。 */
async function scenarioN2(): Promise<void> {
  const h = await openHarness();
  try {
    await h.job.start("10:30", DAY, CHAT);
    const box = await h.fish.harness.snapshot(OutboxDoc, h.conversationId, ctx);
    const sent = h.emitted.find((item) => item.key === OUT_KEY);
    const outbox = box?.queue.find((item) => item.key === OUT_KEY)?.status ?? "absent";
    const ok = !!sent && outbox === "absent" && h.agentCalls.count === 1 && h.clock.pending() === 0;
    evidence({ stage: "N2", agentCalls: h.agentCalls.count, emitted: h.emitted, outbox, timers: h.clock.pending() });
    verdict("N2", ok, "立即发布且 outbox 清空", JSON.stringify({ emitted: h.emitted.length, outbox, timers: h.clock.pending() }));
  } finally {
    await h.close();
  }
}

/** N3：升级后旧库残留 prepared 成品经 recover() 直接补发；超窗的 missed_window 不补发。 */
async function scenarioN3(): Promise<void> {
  const h = await openHarness();
  try {
    const legacy: NewsRunRecord = {
      localDay: DAY,
      targetGroup: GROUP,
      state: "prepared",
      scheduledStartAt: START,
      startedAt: START,
      publishAt: START + 60_000,
      attempts: 1,
      conversationId: String(h.conversationId),
      effectivePersona: "默认",
      mappingKey: CHAT,
      preparedAt: START,
      broadcast: { text: "旧版已渲染早报", links: [] },
    };
    const store = createNewsRunStore(h.fish.harness, ctx, () => h.clock.now);
    await store.create(legacy);
    // pi-durable 严格 JSON：显式 `broadcast: undefined` 会报「non-JSON undefined」，超窗的 prepared 成品必须整个省略该字段
    const { broadcast: _drop, ...legacyWithoutBroadcast } = legacy;
    await store.create({ ...legacyWithoutBroadcast, localDay: "2026-11-06", targetGroup: "900002", publishAt: START - 3 * 60 * 60_000 });
    await h.job.recover((group) => `qq:group:${group}`);
    const fresh = await store.read(DAY, GROUP);
    const stale = await store.read("2026-11-06", "900002");
    const ok = fresh?.state === "done" && stale?.state === "failed" && stale?.error === "missed_window" && h.emitted.length === 1 && h.agentCalls.count === 0;
    evidence({ stage: "N3", fresh, stale: { state: stale?.state, error: stale?.error }, emitted: h.emitted });
    verdict("N3", ok, "窗口内旧成品补发、超窗不补发", JSON.stringify({ fresh: fresh?.state, stale: stale?.state, emitted: h.emitted.length }));
  } finally {
    await h.close();
  }
}

const scenarios: Record<string, () => Promise<void>> = { N1: scenarioN1, N2: scenarioN2, N3: scenarioN3 };
const selected = (process.argv[2] ?? "N1,N2,N3").split(",").map((name) => name.trim().toUpperCase()).filter(Boolean);
for (const name of selected) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  scenarioHome = join(ROOT, name.toLowerCase());
  mkdirSync(join(scenarioHome, "media"), { recursive: true });
  mkdirSync(join(scenarioHome, "workspace"), { recursive: true });
  try {
    await scenario();
  } catch (error) {
    verdict(name, false, "scenario completes", error instanceof Error ? error.message : String(error));
  }
}

for (const name of selected) {
  const result = verdicts.get(name) ?? { status: "fail" as const, expected: "executed", observed: "not-run" };
  console.log(`${name}: ${result.status} | ${result.observed}`);
}
const failed = [...verdicts].filter(([, result]) => result.status !== "pass");
evidence({ stage: "summary", runId: RUN_ID, root: ROOT, verdicts: Object.fromEntries(verdicts), failed: failed.map(([name]) => name) });
if (failed.length > 0 || verdicts.size !== selected.length || selected.some((name) => !verdicts.has(name))) process.exitCode = 1;
