/**
 * Slang Wiki 运行时装配、调度命名空间隔离、embedding 只读展示、坏库降级与端到端闭环测试（Task 9）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-rt-"));

// 在首次 import runtime.ts / paths.ts 前将路径与凭据全部隔离到临时目录，绝不触碰真实工作区
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(RT_HOME, { recursive: true });
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: {
      main: { provider: "mock", model: "mock-1" },
      embedding: { provider: "dashscope", model: "text-embedding-v4", dimensions: 512 },
    },
    providers: {
      mock: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "mock-1" }] },
      dashscope: {
        api: "openai-completions",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        models: [{ id: "text-embedding-v4" }],
      },
    },
  }),
);
writeFileSync(
  join(RT_ROOT, "config", "auth.json"),
  JSON.stringify({ mock: { type: "api_key", key: "sk-mock-main" } }),
  { mode: 0o600 },
);

const savedEnv = {
  YUGANG_ROOT: process.env.YUGANG_ROOT,
  YUGANG_HOME: process.env.YUGANG_HOME,
  YUGANG_FISH_CONFIG: process.env.YUGANG_FISH_CONFIG,
  SLANG_DB_PATH: process.env.SLANG_DB_PATH,
  PROMPT_ROOT: process.env.PROMPT_ROOT,
  MEDIA_ROOT: process.env.MEDIA_ROOT,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
};

process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.SLANG_DB_PATH = join(RT_HOME, "slang.db");
process.env.PROMPT_ROOT = PROMPTS;
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");

const { openFish } = await import("../src/harness.ts");
const { createScheduler, jobKeyOf, jobsHandleOf, readJobs } = await import("../src/external/scheduler.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
const { SlangStore } = await import("../src/slang/store.ts");
const { retrieveSlang } = await import("../src/slang/retrieve.ts");
const { createSlangFeedbackTracker } = await import("../src/slang/feedback.ts");
const { runSlangSync } = await import("../src/slang/etl.ts");
const { tryOpenSlangStore } = await import("../src/app/runtime.ts");

for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

after(() => rmSync(WORK, { recursive: true, force: true }));

const ctx = BACKGROUND_CONTEXT;

class FakeClock {
  nowMs: number;
  seq = 0;
  timers = new Map<number, { at: number; cb: () => void }>();

  constructor(iso: string) {
    this.nowMs = new Date(iso).getTime();
  }

  now = (): Date => new Date(this.nowMs);
  setTimer = (cb: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.nowMs + Math.max(0, ms), cb });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  async flushMicrotasks(rounds = 16): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  }
  async advanceTo(iso: string): Promise<void> {
    const target = new Date(iso).getTime();
    for (;;) {
      const next = [...this.timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.nowMs = Math.max(this.nowMs, next[1].at);
      next[1].cb();
      await this.flushMicrotasks();
    }
    this.nowMs = target;
    await this.flushMicrotasks();
  }
}

test("1. openFish 透传 slang 回调与开关，且 system prompt 不含动态 slang section", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const lookupCalls: unknown[] = [];
  const gapEvents: unknown[] = [];
  const searchEvents: unknown[] = [];
  let enabledFlag = true;

  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "m1-")),
    workspaceRoot: mkdtempSync(join(WORK, "w1-")),
    emit: () => {},
    react: () => {},
    slangEnabled: () => enabledFlag,
    slangLookup: async (input) => {
      lookupCalls.push(input);
      return {
        hits: [],
        matchLevel: "none",
        bridgeMatched: false,
        suggestedSearchQueries: ["测试 什么梗"],
        degraded: false,
      };
    },
    onSlangLookupGap: (event) => gapEvents.push(event),
    onSearchSuccess: (event) => searchEvents.push(event),
  });

  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    const sectionKeys = agent.sections.map((s) => s.key);
    assert.ok(
      !sectionKeys.some((k) => k.toLowerCase().includes("slang")),
      `system prompt 不得注入动态 slang section，实际 sections: ${JSON.stringify(sectionKeys)}`,
    );
    assert.ok(!agent.tools.some((t) => t.name === "slang_lookup"), "slang_lookup 不得在 eager 工具面");
    const slangTool = agent.deferred.find((t) => t.name === "slang_lookup");
    assert.ok(slangTool, "slang_lookup 必须注册在 deferred 中");

    const api = {
      conversationId: root.id,
      callId: "call-1",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ r: 1 }] } } : undefined),
    } as never;

    await slangTool.execute({ query: "测试梗" } as never, api, ctx);
    assert.equal(lookupCalls.length, 1);
    assert.equal(gapEvents.length, 1);

    enabledFlag = false;
    await assert.rejects(
      () => slangTool.execute({ query: "测试梗" } as never, api, ctx),
      (err: unknown) => err instanceof Error && err.message === fish.prompts.messages["slang_disabled"],
    );
    assert.equal(searchEvents.length, 0);
  } finally {
    await fish.close();
  }
});

test("2. C5 坏库容错：tryOpenSlangStore 遇损坏文件打告警返回 undefined，openFish 降级照常启动且执行期报 slang_unavailable", async () => {
  const corruptDb = join(WORK, "corrupt-slang.db");
  writeFileSync(corruptDb, Buffer.from("not-a-valid-sqlite-database-random-garbage-bytes-0123456789"));

  const warnings: string[] = [];
  const store = tryOpenSlangStore(corruptDb, (msg) => warnings.push(msg));
  assert.equal(store, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /热梗百科库打开失败/);

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "m2-")),
    workspaceRoot: mkdtempSync(join(WORK, "w2-")),
    emit: () => {},
    react: () => {},
    slangEnabled: () => true,
    // store 为 undefined 时不传 slangLookup / onSlangLookupGap / onSearchSuccess
  });

  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    const slangTool = agent.deferred.find((t) => t.name === "slang_lookup");
    assert.ok(slangTool, "降级态仍恒注册 slang_lookup");

    const api = {
      conversationId: root.id,
      callId: "call-degraded",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ r: 1 }] } } : undefined),
    } as never;

    await assert.rejects(
      () => slangTool.execute({ query: "哈基米" } as never, api, ctx),
      (err: unknown) => err instanceof Error && err.message === fish.prompts.messages["slang_unavailable"],
    );
  } finally {
    await fish.close();
  }
});

test("3. S1 真 harness 调度器命名空间落账：slang: 前缀隔离且与无 name / 其它 name 互不撞 key", async () => {
  assert.equal(jobKeyOf("2026-11-30", "03:30"), "2026-11-30 03:30");
  assert.equal(jobKeyOf("2026-11-30", "03:30", "slang"), "slang:2026-11-30 03:30");

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "m3-")),
    workspaceRoot: mkdtempSync(join(WORK, "w3-")),
    emit: () => {},
    react: () => {},
  });

  try {
    const clock = new FakeClock("2026-11-30T03:35:00");
    const runs: string[] = [];
    const jobs = jobsHandleOf(fish.harness);
    const waitAll = Promise.all([
      new Promise<void>((resolve) => {
        const slangScheduler = createScheduler({
          name: "slang",
          slots: () => ["03:30"],
          onJob: async (slot, date) => {
            runs.push(`slang:${date} ${slot}`);
            resolve();
          },
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          jobTimeoutMs: () => 60_000,
          jobs,
        });
        slangScheduler.start();
        setImmediate(() => slangScheduler.stop());
      }),
      new Promise<void>((resolve) => {
        const defaultScheduler = createScheduler({
          slots: () => ["03:30"],
          onJob: async (slot, date) => {
            runs.push(`default:${date} ${slot}`);
            resolve();
          },
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          jobTimeoutMs: () => 60_000,
          jobs,
        });
        defaultScheduler.start();
        setImmediate(() => defaultScheduler.stop());
      }),
      new Promise<void>((resolve) => {
        const otherScheduler = createScheduler({
          name: "other",
          slots: () => ["03:30"],
          onJob: async (slot, date) => {
            runs.push(`other:${date} ${slot}`);
            resolve();
          },
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          jobTimeoutMs: () => 60_000,
          jobs,
        });
        otherScheduler.start();
        setImmediate(() => otherScheduler.stop());
      }),
    ]);

    await waitAll;
    let recorded = await readJobs(fish.harness);
    for (let i = 0; i < 40; i++) {
      if (
        recorded["slang:2026-11-30 03:30"]?.state === "done" &&
        recorded["2026-11-30 03:30"]?.state === "done" &&
        recorded["other:2026-11-30 03:30"]?.state === "done"
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
      recorded = await readJobs(fish.harness);
    }

    assert.deepEqual(runs.sort(), [
      "default:2026-11-30 03:30",
      "other:2026-11-30 03:30",
      "slang:2026-11-30 03:30",
    ]);

    assert.equal(recorded["slang:2026-11-30 03:30"]?.state, "done");
    assert.equal(recorded["2026-11-30 03:30"]?.state, "done");
    assert.equal(recorded["other:2026-11-30 03:30"]?.state, "done");
  } finally {
    await fish.close();
  }
});

test("4. S4 config 工具对 embedding 只读展示且禁止 models_switch 覆盖", async () => {
  const modelsPath = join(WORK, "cfg-models.json");
  const initialModels = {
    models: {
      main: { provider: "gw", model: "Fast" },
      vision: { provider: "gw", model: "Fast" },
      embedding: { provider: "dashscope", model: "text-embedding-v4", dimensions: 512 },
    },
    providers: {
      gw: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "Fast" }] },
      dashscope: {
        api: "openai-completions",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        models: [{ id: "text-embedding-v4" }],
      },
    },
  };
  writeFileSync(modelsPath, `${JSON.stringify(initialModels, null, 2)}\n`);

  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  const MASTER = "1";
  const PRIVATE_CONV = "conv-master-private";
  const configTool = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot: WORK,
    master: MASTER,
    chatKeyOf: (id) => (id === PRIVATE_CONV ? `qq:private:${MASTER}` : "qq:group:42"),
    triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
    modelsPath,
  })!;

  const api = {
    conversationId: PRIVATE_CONV,
    callId: "call-cfg",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  } as never;

  const listOut = (await configTool.execute({ action: "models_list" } as never, api, ctx)) as {
    output: { type: string; text: string }[];
  };
  const listText = listOut.output.map((b) => b.text).join("\n");
  assert.match(listText, /embedding=dashscope\/text-embedding-v4 \(dims 512\)/);

  const readOut = (await configTool.execute({ action: "read" } as never, api, ctx)) as {
    output: { type: string; text: string }[];
  };
  const readText = readOut.output.map((b) => b.text).join("\n");
  assert.match(readText, /embedding=dashscope\/text-embedding-v4 \(dims 512\)/);

  const before = readFileSync(modelsPath, "utf8");
  await assert.rejects(
    () =>
      configTool.execute(
        { action: "models_switch", role: "embedding", provider: "dashscope", model: "text-embedding-v4" } as never,
        api,
        ctx,
      ),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["models_bad_role"],
  );
  assert.equal(readFileSync(modelsPath, "utf8"), before, "models_switch 拒绝 embedding 后磁盘配置必须逐字节不变");
});

test("5. 端到端闭环：slang_lookup 未命中 → search 查证 → miss_log 落库 → runSlangSync 入库 → 再次 slang_lookup 命中 high", async () => {
  const dbPath = join(WORK, "e2e-slang.db");
  const store = new SlangStore(dbPath);
  const feedback = createSlangFeedbackTracker(store);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        results: [
          {
            url: "https://example.test/korea-sun",
            title: "金正恩与天气升温太阳梗出处",
            summary: "网友常将金正恩访问或朝鲜相关新闻与太阳、升温、放晴等天气新闻拼贴做反讽玩梗。",
            snippet: "金正恩 太阳 升温 梗",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "m5-")),
    workspaceRoot: mkdtempSync(join(WORK, "w5-")),
    searchKey: "test-deepseek-key",
    emit: () => {},
    react: () => {},
    slangEnabled: () => true,
    slangLookup: (input, signal) => retrieveSlang(store, undefined, input, { signal }),
    onSlangLookupGap: (event) => feedback.recordLookupGap(event),
    onSearchSuccess: (event) => feedback.onSearchSuccess(event),
  });

  try {
    const conv = await fish.group("qq:group:999");

    // Round 1: 模型先 tool_search 加载 slang_lookup 和 search，先查 slang_lookup 未命中，再调 search
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "slang_lookup search" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("slang_lookup", { entities: ["金正恩"], clues: ["升温"], query: "金正恩 升温" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("search", { query: "金正恩 升温 什么梗" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("查到了，原来是太阳梗"),
    ]);

    const r1 = await (await conv.submit({ type: "input", content: "金正恩访华 华北普遍升温 啥意思" }, ctx)).wait(ctx);
    assert.equal(r1.status, "done");

    const pending = store.listPendingMisses(10);
    assert.equal(pending.length, 1, "同会话同轮 gap + search 成功应写入 1 条 pending miss_log");
    assert.deepEqual(pending[0]!.entities, ["金正恩"]);
    assert.deepEqual(pending[0]!.clues, ["升温"]);

    // 触发一次夜间 ETL 同步（mock LLM 抽取）
    const report = await runSlangSync({
      store,
      extractJson: async () =>
        JSON.stringify({
          entries: [
            {
              miss_id: pending[0]!.id,
              canonical_name: "朝鲜太阳梗",
              kind: "entity_trope",
              aliases: ["将军的恩情"],
              entities: ["金正恩", "朝鲜"],
              associations: ["太阳", "升温", "放晴"],
              meaning: "将金正恩与太阳、升温、放晴等天气意象联动反讽玩梗",
              usage_hint: "将朝鲜新闻与天气升温新闻拼贴调侃",
              confidence: 0.9,
            },
          ],
        }),
      promptTemplate: fish.prompts.slangExtract,
      hotlistSources: [],
      maxMissPerSync: 20,
    });
    assert.equal(report.ingested, 1);
    assert.equal(store.listPendingMisses(10).length, 0);

    // Round 2: 再次调用 slang_lookup，应直接本地 high 命中
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("slang_lookup", { entities: ["金正恩"], clues: ["升温"], query: "金正恩 升温" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("现在本地百科直接能接住了"),
    ]);

    const r2 = await (await conv.submit({ type: "input", content: "又看到金正恩和华北升温拼图" }, ctx)).wait(ctx);
    assert.equal(r2.status, "done");

    const view = await conv.context(ctx);
    const toolResults = view.entries.filter((e) => e.kind === "pi.tool-result");
    const lastToolResultText = JSON.stringify(toolResults.at(-1)?.model ?? "");
    assert.match(lastToolResultText, /置信度：high/);
    assert.match(lastToolResultText, /朝鲜太阳梗/);
  } finally {
    globalThis.fetch = origFetch;
    await fish.close();
    store.close();
  }
});
