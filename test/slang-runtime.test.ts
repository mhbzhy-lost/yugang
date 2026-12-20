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
import type { FishBase } from "../src/fish/base.ts";
import type { SlangLookupResult, SlangQueryInput } from "../src/slang/types.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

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
  AGENTS_ROOT: process.env.AGENTS_ROOT,
  MEDIA_ROOT: process.env.MEDIA_ROOT,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
};

process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.SLANG_DB_PATH = join(RT_HOME, "slang.db");
process.env.PROMPT_ROOT = PROMPTS;
// YUGANG_ROOT 指向没有 agents/ 的临时根，独立画图 Agent 必须显式指回仓库本体（loadPrompts 的缺省回落）
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");

const { openFish } = await import("../src/harness.ts");
const { createScheduler, jobKeyOf, jobsHandleOf, readJobs } = await import("../src/external/scheduler.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
const { installToolSurface } = await import("../src/fish/tool-surface.ts");
const { createSlangLookupTool } = await import("../src/tools/slang_lookup/tool.ts");
const { createSearchTool } = await import("../src/tools/search/tool.ts");
const { DEFAULT_LIMITS } = await import("../src/egress/policy.ts");
const { SlangStore } = await import("../src/slang/store.ts");
const { retrieveSlang } = await import("../src/slang/retrieve.ts");
const { createSlangFeedbackTracker } = await import("../src/slang/feedback.ts");
const { runSlangSync } = await import("../src/slang/etl.ts");
const { createEmbeddingClient } = await import("../src/slang/embed.ts");
const {
  addEmbedUsage,
  addLlmUsage,
  appendSlangSyncLog,
  createEmptyTokenSummary,
  formatSyncLogLine,
  readLastSlangSyncLog,
} = await import("../src/slang/sync-log.ts");
const { createUsageLedger, localDay } = await import("../src/records/usage.ts");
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

/** 子代理视图文案：中心 + 全部工具包 tool-messages（slang_lookup / search 的专属回执只住在各自 messages.json）。 */
function loadMergedPrompts() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

/** 直测内核用的最小 api：LiveDoc 快照给出本轮轮标识（slang_lookup 的同会话同轮配额与缺口归一都按它）。 */
function makeKernelApi(conversationId: string, round: unknown) {
  return {
    conversationId,
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  } as never;
}

test("1. FishOptions → ToolPackageDeps 透传 slang 回调与开关（调研子代理内核据此装配），主鱼面零 slang 且 system prompt 不含动态 slang section", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const lookupCalls: SlangQueryInput[] = [];
  const gapEvents: unknown[] = [];
  const searchEvents: unknown[] = [];
  let enabledFlag = true;
  const slangEnabled = (): boolean => enabledFlag;
  const slangLookup = async (input: SlangQueryInput): Promise<SlangLookupResult> => {
    lookupCalls.push(input);
    return {
      hits: [],
      matchLevel: "none",
      bridgeMatched: false,
      suggestedSearchQueries: ["测试 什么梗"],
      degraded: false,
    };
  };
  const onSlangLookupGap = (event: unknown): void => {
    gapEvents.push(event);
  };
  const onSearchSuccess = (event: unknown): void => {
    searchEvents.push(event);
  };
  const mediaRoot = mkdtempSync(join(WORK, "m1-"));
  const workspaceRoot = mkdtempSync(join(WORK, "w1-"));
  const options = {
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot,
    emit: () => {},
    react: () => {},
    slangEnabled,
    slangLookup,
    onSlangLookupGap,
    onSearchSuccess,
  };

  // 真实 openFish：slang_lookup 已下沉为子代理内部包（2026-12-21 起 exposeSubagentInternalTools 测试开关已删除），
  // 主鱼工具面零 slang、全静态 eager，system prompt 也不得注入动态 slang section
  const fish = await openFish(options);
  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    const sectionKeys = agent.sections.map((s) => s.key);
    assert.ok(
      !sectionKeys.some((k) => k.toLowerCase().includes("slang")),
      `system prompt 不得注入动态 slang section，实际 sections: ${JSON.stringify(sectionKeys)}`,
    );
    assert.ok(!agent.tools.some((t) => t.name === "slang_lookup"), "slang_lookup 是子代理内核，不得回到主鱼工具面（也没有测试开关能挂回去）");
    assert.deepEqual(agent.deferred, [], "全静态 eager：不得有任何 deferred 工具");
  } finally {
    await fish.close();
  }

  // 透传链路：FishOptions.slang* → installToolSurface 的 ToolPackageDeps（dispatch_research 的调研子代理内核从这份 deps 现读）
  const prompts = loadPrompts(PROMPTS);
  const { deps } = await installToolSurface({
    options,
    models,
    now: () => 0,
    mediaRoot,
    workspaceRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    prompts,
    ctx,
    memoryKeyByConversation: new Map(),
    personaByConversation: new Map(),
  } as FishBase);
  assert.equal(deps.slangEnabled, slangEnabled, "slangEnabled 必须原样透传");
  assert.equal(deps.slangLookup, slangLookup, "slangLookup 必须原样透传");
  assert.equal(deps.onSlangLookupGap, onSlangLookupGap, "onSlangLookupGap 必须原样透传");
  assert.equal(deps.onSearchSuccess, onSearchSuccess, "onSearchSuccess 必须原样透传");

  // 内核直测（factory 实例化 + 子代理视图文案）：回调与开关经 deps 接进 slang_lookup 内核
  const merged = loadMergedPrompts();
  const slangTool = createSlangLookupTool(merged.manifests.get("slang_lookup")!, { ...deps, prompts: merged.prompts } as ToolPackageDeps);
  const api = makeKernelApi("conv-slang-1", { r: 1 });

  await slangTool.execute({ query: "测试梗" } as never, api, ctx);
  assert.equal(lookupCalls.length, 1);
  assert.equal(gapEvents.length, 1);

  enabledFlag = false;
  await assert.rejects(
    () => slangTool.execute({ query: "测试梗" } as never, api, ctx),
    (err: unknown) => err instanceof Error && err.message === merged.prompts.messages["slang_disabled"],
  );
  assert.equal(searchEvents.length, 0);
});

test("2. C5 坏库容错：tryOpenSlangStore 遇损坏文件打告警返回 undefined，openFish 降级照常启动且 slang_lookup 内核执行期报 slang_unavailable", async () => {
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

  // store 为 undefined 时不传 slangLookup / onSlangLookupGap / onSearchSuccess：鱼照常启动，主鱼工具面零 slang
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
  });
  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    assert.ok(!agent.tools.some((t) => t.name === "slang_lookup"), "slang_lookup 是子代理内核，降级态也不得回到主鱼工具面");

    // 降级态内核直测（factory 实例化 + 子代理视图文案）：缺 slangLookup 时执行期回中心视图的中文 slang_unavailable
    const merged = loadMergedPrompts();
    const slangTool = createSlangLookupTool(merged.manifests.get("slang_lookup")!, {
      ...merged,
      slangEnabled: () => true,
    } as ToolPackageDeps);
    const api = makeKernelApi("conv-degraded", { r: 1 });
    await assert.rejects(
      () => slangTool.execute({ query: "哈基米" } as never, api, ctx),
      (err: unknown) => err instanceof Error && err.message === fish.prompts.messages["slang_unavailable"],
    );
  } finally {
    await fish.close();
  }
});

test("2b. 生产态 slang_unavailable 文案（F-7a56249313d7）：中心视图拿得到中文文案，不退化为裸 key", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  // 生产配置：内部包的 tool-messages 不并入中心视图（没有任何测试开关能把内部包挂回主鱼面）
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "m2b-")),
    workspaceRoot: mkdtempSync(join(WORK, "w2b-")),
    emit: () => {},
    react: () => {},
    slangEnabled: () => true,
  });
  try {
    const text = fish.prompts.messages["slang_unavailable"];
    assert.equal(typeof text, "string", "生产态中心视图必须定义 slang_unavailable");
    assert.ok((text ?? "").length > 0 && text !== "slang_unavailable", `不得退化为裸 key：${text}`);
    assert.match(text!, /热梗百科/);
    // 中心 prompt/messages.md 是唯一来源：内部包 messages.json 不得再定义同名 key（否则 40 包 mergeToolMessages 撞车拒启）
    const manifests = loadToolManifests(join(TOOL_ROOT), { memeTags: fish.prompts.memeTags });
    assert.equal("slang_unavailable" in (manifests.get("slang_lookup")!.messages as Record<string, string>), false, "slang_lookup/messages.json 不得再定义 slang_unavailable");
    const merged: Record<string, string> = {};
    assert.doesNotThrow(() => mergeToolMessages(manifests, merged), "40 包全量 mergeToolMessages 零冲突");
    assert.equal(merged["slang_unavailable"], undefined, "工具包视图里没有 slang_unavailable（它住中心）");
    // 生产态 slang_lookup 内核缺 deps.slangLookup 时，经中心视图现读的也是中文文案
    const { createSlangLookupTool } = await import("../src/tools/slang_lookup/tool.ts");
    const tool = createSlangLookupTool(manifests.get("slang_lookup")!, { prompts: fish.prompts } as never);
    const api = {
      conversationId: "conv-2b",
      callId: "call-2b",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ r: 1 }] } } : undefined),
    } as never;
    await assert.rejects(() => tool.execute({ query: "哈基米" } as never, api, ctx), (err: unknown) => err instanceof Error && err.message === text);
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
    const jobs = jobsHandleOf(fish.harness, undefined, () => clock.now().getTime());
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

test("5. 端到端闭环（内核直测）：slang_lookup 未命中 → search 查证 → miss_log 落库 → runSlangSync 入库 → 再次 slang_lookup 命中 high", async () => {
  const dbPath = join(WORK, "e2e-slang.db");
  const store = new SlangStore(dbPath);
  const feedback = createSlangFeedbackTracker(store);
  // 子代理视图文案 + 内核 factory 直测：slang_lookup / search 都是调研子代理的内部工具（2026-12-21 起没有测试开关能把它们挂回主鱼面），
  // 这里按 dispatch_research 内部的同一组 deps 接线，同一 mock api = 同会话同轮（缺口事件与 search 成功按它归一）
  const { prompts, manifests } = loadMergedPrompts();
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    searchKey: "test-deepseek-key",
    slangEnabled: () => true,
    slangLookup: (input, signal) => retrieveSlang(store, undefined, input, { signal }),
    onSlangLookupGap: (event) => feedback.recordLookupGap(event),
    onSearchSuccess: (event) => feedback.onSearchSuccess(event),
  };
  const searchFetch = (async () =>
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
  const slangTool = createSlangLookupTool(manifests.get("slang_lookup")!, deps);
  const searchTool = createSearchTool(manifests.get("search")!, deps, { fetch: searchFetch });

  try {
    // Round 1: slang_lookup 与 search 都是静态 eager 内核（同一轮标识），先查 slang_lookup 未命中，再调 search
    const api1 = makeKernelApi("qq:group:999", { id: "e2e-r1" });
    const miss = await slangTool.execute({ entities: ["金正恩"], clues: ["升温"], query: "金正恩 升温" } as never, api1, ctx);
    assert.doesNotMatch(JSON.stringify(miss), /置信度：high/, "首轮本地百科尚未收录");
    await searchTool.execute({ query: "金正恩 升温 什么梗" } as never, api1, ctx);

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
      promptTemplate: prompts.slangExtract,
      hotlistSources: [],
      maxMissPerSync: 20,
    });
    assert.equal(report.ingested, 1);
    assert.equal(store.listPendingMisses(10).length, 0);

    // Round 2: 再次调用 slang_lookup，应直接本地 high 命中
    const api2 = makeKernelApi("qq:group:999", { id: "e2e-r2" });
    const hit = await slangTool.execute({ entities: ["金正恩"], clues: ["升温"], query: "金正恩 升温" } as never, api2, ctx);
    const hitText = (hit as { output: { type: string; text?: string }[] }).output.map((item) => item.text ?? "").join("\n");
    assert.match(hitText, /置信度：high/);
    assert.match(hitText, /朝鲜太阳梗/);
  } finally {
    store.close();
  }
});

test("6. 同步日志：formatSyncLogLine 成功/失败格式与 appendSlangSyncLog 落盘留痕、写失败仅 warn 不抛错", () => {
  const tokens = createEmptyTokenSummary();
  addLlmUsage(tokens, { input: 1600, output: 240, cacheRead: 0, cacheWrite: 0, total: 1840, cost: 0.001 });
  addLlmUsage(tokens, { input: 1600, output: 240, cacheRead: 0, cacheWrite: 0, total: 1840, cost: 0.001 });
  addEmbedUsage(tokens, { provider: "dashscope", modelId: "text-embedding-v4", batchCount: 6, promptTokens: 185, totalTokens: 185 });
  assert.equal(tokens.llm.requests, 2);
  assert.equal(tokens.llm.total, 3680);
  assert.equal(tokens.embed.texts, 6);
  assert.equal(tokens.embed.totalTokens, 185);

  const okRecord = {
    at: 1764400000000,
    day: "2026-11-30",
    trigger: "scheduled" as const,
    ok: true,
    durationMs: 4210,
    llmModel: "mock/mock-1",
    embedModel: "dashscope/text-embedding-v4",
    report: { missesProcessed: 1, hotlistFetched: 24, ingested: 2, merged: 0, rejected: 0, archived: 0 },
    tokens,
  };
  const okLine = formatSyncLogLine(okRecord);
  assert.match(okLine, /slang sync 完成：miss=1 hotlist=24 \+2 ~0 -0 archived=0/);
  assert.match(okLine, /llm\(req=2 in=3200 out=480 cache=0 total=3680\)/);
  assert.match(okLine, /embed\(req=1 texts=6 tokens=185\)/);
  assert.match(okLine, /4210ms$/);

  const failRecord = {
    at: 1764400004210,
    day: "2026-11-30",
    trigger: "scheduled" as const,
    ok: false,
    durationMs: 120,
    tokens: createEmptyTokenSummary(),
    error: "slang_extract_error",
  };
  const failLine = formatSyncLogLine(failRecord);
  assert.match(failLine, /slang sync 失败：slang_extract_error/);
  assert.match(failLine, /llm\(req=0 in=0 out=0 cache=0 total=0\) embed\(req=0 texts=0 tokens=0\) 120ms$/);

  // 成功与失败都追加留痕（目录自动创建）
  const logPath = join(WORK, "sync-log", "slang-sync.jsonl");
  appendSlangSyncLog(logPath, okRecord);
  appendSlangSyncLog(logPath, failRecord);
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].trigger, "scheduled");
  assert.equal(lines[0].ok, true);
  assert.equal(lines[0].tokens.llm.total, 3680);
  assert.equal(lines[0].tokens.embed.totalTokens, 185);
  assert.equal(lines[0].report.ingested, 2);
  assert.equal(lines[1].ok, false);
  assert.equal(lines[1].error, "slang_extract_error");

  // readLastSlangSyncLog：取最后一条；缺失文件静默 undefined
  const last = readLastSlangSyncLog(logPath);
  assert.equal(last?.ok, false);
  assert.equal(readLastSlangSyncLog(join(WORK, "no-such-sync-log.jsonl")), undefined);

  // 写失败（父目录是普通文件）只 warn，不抛错阻断主流程
  const blocker = join(WORK, "sync-log-blocker");
  writeFileSync(blocker, "not-a-dir");
  appendSlangSyncLog(join(blocker, "sub", "slang-sync.jsonl"), okRecord);
});

test("7. 端到端同步 token 统计：llm/embed 精确累计并写入 system:slang 与 system:slang-embed 桶，与日常 lookup embedding 分账", async () => {
  const dbPath = join(WORK, "token-sync.db");
  const store = new SlangStore(dbPath);
  const usageRoot = join(WORK, "token-usage");
  const usage = createUsageLedger(usageRoot);
  const tokens = createEmptyTokenSummary();
  let usageSeq = 0;

  const embedConfig = {
    provider: "dashscope",
    modelId: "text-embedding-v4",
    baseUrl: "https://dashscope.example.invalid/compatible-mode/v1",
    apiKey: "sk-token-sync-test",
    dimensions: 4,
  };
  const fakeFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { input: string[] };
    return new Response(
      JSON.stringify({
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })),
        usage: { prompt_tokens: parsed.input.length * 5, total_tokens: parsed.input.length * 5 },
      }),
      { status: 200 },
    );
  };
  const appendEmbed = (event: { promptTokens: number; totalTokens: number }): void => {
    usage.append(
      "system:slang-embed",
      { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
      Date.now(),
      `slang-embed-${Date.now()}-${++usageSeq}`,
    );
  };
  // 本次 sync 专属 client（累加 + 记账）与日常 lookup client（只记账）——同一配置两个实例
  const syncEmbedder = createEmbeddingClient(embedConfig, {
    fetch: fakeFetch,
    onUsage: (event) => {
      addEmbedUsage(tokens, event);
      appendEmbed(event);
    },
  });
  const dailyEmbedder = createEmbeddingClient(embedConfig, { fetch: fakeFetch, onUsage: appendEmbed });

  try {
    const missId = store.appendMissLog({
      entities: ["金正恩"],
      clues: ["升温"],
      query: "金正恩 升温",
      searchQueries: ["金正恩 太阳 什么梗"],
      snippets: ["金正恩与升温太阳梗拼贴"],
    });

    // 日常 slang_lookup 的 embedding 消耗发生在 sync 之前：只进日账本，不得混入本次 tokens
    await dailyEmbedder.embedTexts(["日常查询"]);
    assert.equal(tokens.embed.requests, 0);
    assert.equal(tokens.embed.totalTokens, 0);

    const report = await runSlangSync({
      store,
      embedder: syncEmbedder,
      extractJson: async () => {
        // 模拟 runtime extractSlangJson 的单次 LLM usage 快照：累加本次 tokens + 写 system:slang 桶
        const snapshot = { input: 1600, output: 240, cacheRead: 0, cacheWrite: 0, total: 1840, cost: 0.001 };
        addLlmUsage(tokens, snapshot);
        usage.append("system:slang", snapshot, Date.now(), `slang-${Date.now()}-${++usageSeq}`);
        return JSON.stringify({
          entries: [
            {
              miss_id: missId,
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
        });
      },
      promptTemplate: loadPrompts(PROMPTS).slangExtract,
      hotlistSources: [],
      maxMissPerSync: 20,
    });
    assert.equal(report.ingested, 1);

    // 本次 sync 精确消耗：1 次 LLM 请求；三视图 3 条文本一个 embedding 分片（5 token/条）
    assert.equal(tokens.llm.requests, 1);
    assert.equal(tokens.llm.input, 1600);
    assert.equal(tokens.llm.output, 240);
    assert.equal(tokens.llm.total, 1840);
    assert.equal(tokens.embed.requests, 1);
    assert.equal(tokens.embed.texts, 3);
    assert.equal(tokens.embed.promptTokens, 15);
    assert.equal(tokens.embed.totalTokens, 15);

    const at = Date.now();
    const record = {
      at,
      day: localDay(at),
      trigger: "scheduled" as const,
      ok: true,
      durationMs: 5,
      llmModel: "mock/mock-1",
      embedModel: "dashscope/text-embedding-v4",
      report,
      tokens,
    };
    const logPath = join(WORK, "token-sync-log", "slang-sync.jsonl");
    appendSlangSyncLog(logPath, record);
    const persisted = JSON.parse(readFileSync(logPath, "utf8").trim());
    assert.equal(persisted.tokens.llm.total, 1840);
    assert.equal(persisted.tokens.embed.totalTokens, 15);
    assert.equal(persisted.report.ingested, 1);

    // 日账本：system:slang 1 条 1840；system:slang-embed 2 条（日常 5 + sync 15），互不混账
    const usageFile = join(usageRoot, localDay(at), "usage.jsonl");
    const rows = readFileSync(usageFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const slangRows = rows.filter((r) => r.chat === "system:slang");
    const embedRows = rows.filter((r) => r.chat === "system:slang-embed");
    assert.equal(slangRows.length, 1);
    assert.equal(slangRows[0].total, 1840);
    assert.equal(slangRows[0].input, 1600);
    assert.equal(embedRows.length, 2);
    assert.deepEqual(embedRows.map((r) => r.total).sort((a, b) => a - b), [5, 15]);
    assert.equal(embedRows.reduce((sum, r) => sum + r.total, 0), 20);
  } finally {
    store.close();
  }
});

test("8. createSlangModule 无加载期副作用：坏库降级、禁用态 enrichRound 返回 undefined、onStart/onStop 安全空转", async () => {
  const { createSlangModule } = await import("../src/slang/runtime.ts");
  const warnings: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "yg-slang-mod-"));
  const badPath = join(dir, "broken.sqlite");
  writeFileSync(badPath, "not-a-sqlite-db");

  const mod = createSlangModule({
    dbPath: badPath,
    syncLogPath: join(dir, "sync.jsonl"),
    getSlangConfig: () => ({ enabled: false, syncSlots: [], hotlistSources: [], maxMissPerSync: 10 }),
    getFish: () => {
      throw new Error("should not access fish when disabled/degraded");
    },
    models: {
      getModel: () => undefined,
      streamSimple: () => {
        throw new Error("unused");
      },
    } as never,
    mainModel: { provider: "mock", modelId: "mock" },
    embeddingConfig: undefined,
    appendUsage: () => {},
    warn: (msg) => warnings.push(msg),
  });

  assert.equal(mod.name, "slang");
  assert.equal(warnings.length, 0, "构造时不得打开数据库");

  await mod.beforeOpenFish?.();
  assert.equal(warnings.length, 1, "坏库应告警降级而非抛错");
  assert.equal(mod.preMatchHint(["测试梗"]), undefined);
  assert.equal(await mod.enrichRound?.({ kind: "burst", chatKey: "qq:group:1", texts: ["测试梗"] }), undefined);
  await mod.onStart?.();
  await mod.onStop?.();
});
