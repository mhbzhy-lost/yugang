import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { createSlangFeedbackTracker, isSlangLookupGap } from "../src/slang/feedback.ts";
import { GROUP_ONLY_TOOL_NAMES } from "../src/tools/catalog.ts";
import { retrieveSlang } from "../src/slang/retrieve.ts";
import { SlangStore } from "../src/slang/store.ts";
import type { SlangLookupResult, SlangQueryInput } from "../src/slang/types.ts";
import { mergeToolMessages, SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createSearchTool } from "../src/tools/search/tool.ts";
import { createSlangLookupTool, execSlangLookupKernel, SLANG_MAX_PER_ROUND } from "../src/tools/slang_lookup/tool.ts";
import type { KernelScope } from "../src/tools/kernel-scope.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-lookup-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

let seq = 0;

function makeDbPath(name: string): string {
  return join(WORK, `${name}-${++seq}.db`);
}

function loadMerged() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

const convId = (n: number): ConversationId => n as unknown as ConversationId;

function makeApi(conversationId: string, round: unknown) {
  return {
    conversationId,
    callId: `call-${++seq}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: round === undefined ? [] : [round] } } : undefined),
  } as never;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("C1 注册契约：slang_lookup 已下沉为子代理内部包——主鱼 root 会话不注册、没有测试开关能挂回去；内核由 factory 静态注册供调研子代理装配；执行期抛 slang_unavailable / slang_disabled", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(WORK, "media-")),
    workspaceRoot: mkdtempSync(join(WORK, "ws-")),
    emit: () => {},
    react: () => {},
  });
  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    assert.ok(!agent.tools.some((t) => t.name === "slang_lookup"), "slang_lookup 已是子代理内核（2026-12-16 瘦身），不得回到主鱼工具面");
    assert.ok(!agent.deferred.some((t) => t.name === "slang_lookup"), "也不得在 deferred 中");
    assert.deepEqual(agent.deferred, [], "主鱼工具面全静态 eager");
  } finally {
    await fish.close();
  }

  const { prompts, manifests } = loadMerged();
  const manifest = manifests.get("slang_lookup")!;
  // 子代理视图（2026-12-21 起 exposeSubagentInternalTools 测试开关已删除）：slang_lookup 登记在 SUBAGENT_INTERNAL_TOOL_PACKAGES、
  // 四件套完整，factory 产出静态 eager 注册（无 deferred），由 dispatch_research 的调研子代理 bundle 装配
  //（test/subagent-research.test.ts 守卫 7 个内部工具齐全）；主鱼任何会话都拿不到它
  assert.equal(SUBAGENT_INTERNAL_TOOL_PACKAGES.has("slang_lookup"), true);
  const registered = createSlangLookupTool(manifest, {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    slangEnabled: () => true,
    slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: [], degraded: false }),
  });
  assert.equal(registered.name, "slang_lookup", "子代理视图：slang_lookup 内核必须能被 factory 静态注册");
  assert.notEqual(registered.deferred, true, "全静态 eager：slang_lookup 不得打 deferred");
  const api = makeApi("conv-c1", { r: 1 });

  const unavailTool = createSlangLookupTool(manifest, {
    prompts,
    mediaRoot: WORK,
    react: () => {},
  });
  await assert.rejects(
    () => unavailTool.execute({ query: "哈基米" } as never, api, ctx),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_unavailable"],
  );

  let lookupCalled = 0;
  const disabledTool = createSlangLookupTool(manifest, {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    slangEnabled: () => false,
    slangLookup: async () => {
      lookupCalled++;
      return { hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: [], degraded: false };
    },
  });
  await assert.rejects(
    () => disabledTool.execute({ query: "哈基米" } as never, api, ctx),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_disabled"],
  );
  assert.equal(lookupCalled, 0, "slangEnabled() === false 时不得调用 slangLookup");
});

test("参数校验、轮次标识缺失、同轮 3 次配额与并发占位释放", async () => {
  assert.equal(SLANG_MAX_PER_ROUND, 3);
  const { prompts, manifests } = loadMerged();
  const manifest = manifests.get("slang_lookup")!;

  let lookupCalls = 0;
  const gates = [deferred<SlangLookupResult>(), deferred<SlangLookupResult>(), deferred<SlangLookupResult>()];
  const emptyResult: SlangLookupResult = {
    hits: [],
    matchLevel: "none",
    bridgeMatched: false,
    suggestedSearchQueries: ["测试 什么梗 出处"],
    degraded: false,
  };

  let seenSignal: AbortSignal | undefined;
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    slangLookup: async (_input, signal) => {
      seenSignal = signal;
      const idx = lookupCalls++;
      if (idx < gates.length) return await gates[idx]!.promise;
      if (idx === 3) throw new Error("transient_fail");
      return emptyResult;
    },
  };
  const tool = createSlangLookupTool(manifest, deps);

  const round1 = { id: "r1" };
  const api = makeApi("conv-quota", round1);

  // 1. 空查询拒绝
  await assert.rejects(
    () => tool.execute({ entities: ["  "], clues: [], query: "   " } as never, api, ctx),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_empty_query"],
  );

  // 2. 缺轮标识拒绝
  await assert.rejects(
    () => tool.execute({ query: "哈基米" } as never, makeApi("conv-no-round", undefined), ctx),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_round_missing"],
  );

  // 3. 并发 4 次：前 3 次挂起占位，第 4 次在 await 前立即抛 slang_limit
  const p1 = tool.execute({ query: "q1" } as never, api, ctx);
  const p2 = tool.execute({ query: "q2" } as never, api, ctx);
  const p3 = tool.execute({ query: "q3" } as never, api, ctx);
  const p4 = tool.execute({ query: "q4" } as never, api, ctx);
  await assert.rejects(
    p4,
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"],
  );
  assert.equal(lookupCalls, 3);

  gates[0]!.resolve(emptyResult);
  gates[1]!.resolve(emptyResult);
  gates[2]!.reject(new Error("boom_2"));
  await p1;
  await p2;
  await assert.rejects(p3, /boom_2/);

  // 第 3 次失败已释放占位，第 4 次仍失败释放，第 5 次应可占用第 3 个成功名额
  await assert.rejects(() => tool.execute({ query: "q5" } as never, api, ctx), /transient_fail/);

  const ac = new AbortController();
  await tool.execute({ query: "q6" } as never, api, { abortSignal: ac.signal } as never);
  assert.equal(seenSignal, ac.signal);

  // 已成功 3 次，再调抛 slang_limit
  await assert.rejects(
    () => tool.execute({ query: "q7" } as never, api, ctx),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"],
  );

  // 切到新轮次恢复配额
  const apiRound2 = makeApi("conv-quota", { id: "r2" });
  await tool.execute({ query: "q8" } as never, apiRound2, ctx);
});

test("execSlangLookupKernel：零 LiveDoc，按 (conversationId, scopeKey) 计配额、maxPerScope 可覆盖、同 owner 不同 scopeKey 互不串台、失败释放占位", async () => {
  // 2026-12-17 表情包管理改造 Wave 0（Stage ① S1 吸收项）：子代理只有 jobId 没有 LiveDoc 轮，热梗检索内核必须能脱离 defineTool 直接调用
  const { prompts } = loadMerged();
  assert.equal(SLANG_MAX_PER_ROUND, 3);
  const entry = {
    id: "korea-sun", canonicalName: "朝鲜太阳梗", kind: "entity_trope", aliases: ["将军的恩情"], entities: [], associations: [],
    meaning: "网民将朝鲜领导人与太阳做反讽关联", usageHint: "拼图调侃", volatility: "evergreen", firstSeen: null, confidence: 0.9,
    sourceKind: "seed", archived: false, hitCount: 0, lastHitAt: null, createdAt: 0, updatedAt: 0,
  } as const;
  const hitResult: SlangLookupResult = {
    hits: [{ entry, score: 0.9 }] as unknown as SlangLookupResult["hits"],
    matchLevel: "high", bridgeMatched: true, suggestedSearchQueries: [], degraded: false,
  };
  const missResult: SlangLookupResult = { hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: ["太阳 什么梗"], degraded: false };
  const gates = [deferred<SlangLookupResult>(), deferred<SlangLookupResult>(), deferred<SlangLookupResult>()];
  const lookupCalls: string[] = [];
  const gaps: Array<{ conversationId: unknown; round: unknown }> = [];
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    slangEnabled: () => true,
    slangLookup: async (input) => {
      const q = input.query ?? "";
      lookupCalls.push(q);
      if (q.startsWith("gate")) return await gates[Number(q.slice(4))]!.promise;
      if (q === "fail") throw new Error("kernel_fail");
      return q === "miss" ? missResult : hitResult;
    },
    onSlangLookupGap: (ev) => gaps.push({ conversationId: ev.conversationId, round: ev.round }),
  };
  const scopeA: KernelScope = { conversationId: "conv-kernel", scopeKey: "job-a", round: "job-a" };
  const run = (query: string, scope: KernelScope = scopeA, extra: Partial<ToolPackageDeps> = {}, maxPerScope?: number) =>
    execSlangLookupKernel({ args: { query }, scope, deps: { ...deps, ...extra }, ...(maxPerScope === undefined ? {} : { maxPerScope }) });

  // 1. 前置校验与 LiveDoc 无关：空查询 / 未就绪 / 已关闭都不消耗配额也不查库
  await assert.rejects(() => run("   "), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_empty_query"]);
  await assert.rejects(() => run("x", scopeA, { slangLookup: undefined }), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_unavailable"]);
  await assert.rejects(() => run("x", scopeA, { slangEnabled: () => false }), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_disabled"]);
  assert.deepEqual(lookupCalls, []);

  // 2. 同 scopeKey 并发 3 次挂起占位，第 4 次在 await 前立即 slang_limit（纯 scopeKey 判定，零快照）
  const p1 = run("gate0");
  const p2 = run("gate1");
  const p3 = run("gate2");
  await assert.rejects(() => run("q4"), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"]);
  assert.equal(lookupCalls.length, 3, "超额调用不查库");
  gates[0]!.resolve(hitResult);
  gates[1]!.resolve(hitResult);
  gates[2]!.reject(new Error("boom"));
  const r1 = await p1;
  await p2;
  await assert.rejects(p3, /boom/);
  assert.deepEqual(r1.output.map((b) => b.type), ["text"]);
  assert.ok(r1.output[0]!.text.includes("朝鲜太阳梗") && r1.output[0]!.text.includes("将军的恩情"), `命中格式化照旧：${r1.output[0]!.text}`);

  // 3. 失败释放占位、成功占名额：再失败 1 次、成功 1 次 → 已成功 3 次 → 第 7 次 slang_limit
  await assert.rejects(() => run("fail"), /kernel_fail/);
  await run("ok");
  await assert.rejects(() => run("q7"), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"]);
  assert.equal(lookupCalls.length, 5, "fail 与 ok 各查库一次，q7 被配额拒绝不查库");

  // 4. 同 owner（同会话）不同 scopeKey（另一个任务）各有独立配额，不串台
  const scopeB: KernelScope = { conversationId: "conv-kernel", scopeKey: "job-b", round: "job-b" };
  await run("ok", scopeB);
  await run("ok", scopeB);
  await run("ok", scopeB);
  await assert.rejects(() => run("ok", scopeB), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"]);

  // 5. maxPerScope 覆盖缺省 3（子代理单任务可收紧）：scopeC 第 1 次成功，第 2 次即 slang_limit
  const scopeC: KernelScope = { conversationId: "conv-kernel", scopeKey: "job-c", round: "job-c" };
  await run("miss", scopeC, {}, 1);
  await assert.rejects(() => run("ok", scopeC, {}, 1), (err: unknown) => err instanceof Error && err.message === prompts.messages["slang_limit"]);
  // 未闭环回调带上 scope 的 conversationId / round（子代理 = jobId），供装配层无感收集后续 search 反哺
  assert.deepEqual(gaps, [{ conversationId: "conv-kernel", round: "job-c" }]);
});

test("命中格式化与未闭环 gap 诊断回调（含桥接断裂与异常隔离）", async () => {
  const { prompts, manifests } = loadMerged();
  const manifest = manifests.get("slang_lookup")!;
  const gaps: Array<{ conversationId: unknown; round: unknown; input: SlangQueryInput; result: SlangLookupResult }> = [];
  let mode: "high" | "entity_only_high" | "bridge_gap" | "miss" = "high";
  let throwInGapCb = false;

  const sampleEntry = {
    id: "korea-sun",
    canonicalName: "朝鲜太阳梗",
    kind: "entity_trope" as const,
    aliases: ["将军的恩情"],
    entities: ["金正恩", "朝鲜"],
    associations: ["太阳", "升温", "放晴"],
    meaning: "网民常将朝鲜领导人与太阳、升温、放晴等意象做反讽关联",
    usageHint: "将朝鲜领导人新闻与升温/放晴新闻拼图调侃",
    volatility: "evergreen" as const,
    firstSeen: "2020s",
    confidence: 0.95,
    sourceKind: "seed" as const,
    archived: false,
    hitCount: 1,
    lastHitAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  };

  const tool = createSlangLookupTool(manifest, {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    onSlangLookupGap: (ev) => {
      gaps.push(ev);
      if (throwInGapCb) throw new Error("gap cb boom");
    },
    slangLookup: async () => {
      if (mode === "high") {
        return {
          hits: [{ entry: sampleEntry, score: 0.9, entityMatched: true, bridgeMatched: true, matchedAssociations: ["升温"], sources: ["entity", "association"] }],
          matchLevel: "high",
          bridgeMatched: true,
          suggestedSearchQueries: [],
          degraded: false,
        };
      }
      if (mode === "entity_only_high") {
        return {
          hits: [{ entry: sampleEntry, score: 0.7, entityMatched: true, bridgeMatched: false, matchedAssociations: [], sources: ["entity"] }],
          matchLevel: "high",
          bridgeMatched: false,
          suggestedSearchQueries: [],
          degraded: true,
          degradedReason: "embedding_not_configured",
        };
      }
      if (mode === "bridge_gap") {
        return {
          hits: [{ entry: sampleEntry, score: 0.4, entityMatched: true, bridgeMatched: false, matchedAssociations: [], sources: ["entity"] }],
          matchLevel: "medium",
          bridgeMatched: false,
          suggestedSearchQueries: ["金正恩 未知联名鞋 什么梗", "金正恩 外号 梗 调侃"],
          degraded: true,
        };
      }
      return {
        hits: [],
        matchLevel: "none",
        bridgeMatched: false,
        suggestedSearchQueries: ["某全新抽象词 什么梗 出处"],
        degraded: false,
      };
    },
  });

  // 1. high 命中：不触发 onSlangLookupGap
  const resHigh = (await tool.execute(
    { entities: ["金正恩"], clues: ["升温"] } as never,
    makeApi("conv-fmt", { r: 1 }),
    ctx,
  )) as { output: { text: string }[] };
  assert.match(resHigh.output[0]!.text, /朝鲜太阳梗/);
  assert.match(resHigh.output[0]!.text, /将军的恩情/);
  assert.match(resHigh.output[0]!.text, /已桥接/);
  assert.equal(gaps.length, 0);

  // 2. 纯实体无 clues 的 high 命中：即使 bridgeMatched=false 也不触发 gap，且输出“无需桥接”与降级标记
  mode = "entity_only_high";
  const resEntityHigh = (await tool.execute(
    { entities: ["金正恩"] } as never,
    makeApi("conv-fmt", { r: 2 }),
    ctx,
  )) as { output: { text: string }[] };
  assert.match(resEntityHigh.output[0]!.text, /无需桥接/);
  assert.doesNotMatch(resEntityHigh.output[0]!.text, /未桥接/);
  assert.match(resEntityHigh.output[0]!.text, /向量已降级为词面检索/);
  assert.equal(gaps.length, 0);

  // 3. 桥接断裂：返回词条 + 推荐搜词，触发 onSlangLookupGap
  mode = "bridge_gap";
  const round3 = { r: 3 };
  const resGap = (await tool.execute(
    { entities: ["金正恩"], clues: ["未知联名鞋"] } as never,
    makeApi("conv-fmt", round3),
    ctx,
  )) as { output: { text: string }[] };
  assert.match(resGap.output[0]!.text, /未桥接/);
  assert.match(resGap.output[0]!.text, /金正恩 未知联名鞋 什么梗/);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]!.conversationId, "conv-fmt");
  assert.equal(gaps[0]!.round, round3);

  // 4. 完全未命中 + 回调抛错隔离
  mode = "miss";
  throwInGapCb = true;
  const resMiss = (await tool.execute(
    { query: "某全新抽象词" } as never,
    makeApi("conv-fmt", { r: 4 }),
    ctx,
  )) as { output: { text: string }[] };
  assert.match(resMiss.output[0]!.text, /未直接闭环/);
  assert.match(resMiss.output[0]!.text, /某全新抽象词 什么梗 出处/);
  assert.equal(gaps.length, 2);
});

test("Review Focus #5 createSlangFeedbackTracker：同会话同轮精准反哺、跨会话/跨轮隔离、清洗与 TTL/256 上限淘汰", () => {
  let now = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("feedback"), { now: () => now });
  try {
    const tracker = createSlangFeedbackTracker(store, { now: () => now });
    const roundA1 = { r: "A1" };
    const roundA2 = { r: "A2" };
    const missResult: SlangLookupResult = {
      hits: [],
      matchLevel: "none",
      bridgeMatched: false,
      suggestedSearchQueries: ["新梗 什么梗 出处"],
      degraded: false,
    };

    // 非 gap 结果忽略
    tracker.recordLookupGap({
      conversationId: convId(1),
      round: roundA1,
      input: { entities: ["金正恩"], clues: ["升温"] },
      result: { hits: [], matchLevel: "high", bridgeMatched: true, suggestedSearchQueries: [], degraded: false },
    });
    assert.equal(tracker.pendingGapCount(), 0);

    // 记录 conv-A roundA1 缺口（含不可见字符，验证入库清洗）
    tracker.recordLookupGap({
      conversationId: convId(1),
      round: roundA1,
      input: { entities: ["实体\u200B甲"], clues: ["线\u202E索"], query: "生造\n词" },
      result: missResult,
    });
    assert.equal(tracker.pendingGapCount(), 1);

    // 跨会话 conv-B 调 search：绝不写 miss_log
    tracker.onSearchSuccess({
      conversationId: convId(2),
      round: roundA1,
      query: "无关搜索",
      results: [{ title: "标题", url: "https://x.test/1", brief: "摘要" }],
    });
    assert.equal(store.listPendingMisses(10).length, 0);

    // 同会话跨轮 roundA2（与 roundA1 非 Object.is）调 search：绝不写 miss_log
    tracker.onSearchSuccess({
      conversationId: convId(1),
      round: roundA2,
      query: "下一轮普通搜索",
      results: [{ title: "标题", url: "https://x.test/2", brief: "摘要" }],
    });
    assert.equal(store.listPendingMisses(10).length, 0);

    // 重新记录 conv-A roundA1 并同轮命中：写入 1 条已清洗的 miss_log
    tracker.recordLookupGap({
      conversationId: convId(1),
      round: roundA1,
      input: { entities: ["实体\u200B甲"], clues: ["线\u202E索"], query: "生造\n词" },
      result: missResult,
    });
    tracker.onSearchSuccess({
      conversationId: convId(1),
      round: roundA1,
      query: "实体甲\u200B 线索 什么梗",
      results: [
        { title: "百科\u202E条目", url: "https://x.test/3", brief: "这是\u200B梗的\t解释" },
      ],
    });
    const misses = store.listPendingMisses(10);
    assert.equal(misses.length, 1);
    assert.deepEqual(misses[0]!.entities, ["实体甲"]);
    assert.deepEqual(misses[0]!.clues, ["线索"]);
    assert.equal(misses[0]!.query, "生造 词");
    assert.deepEqual(misses[0]!.searchQueries, ["实体甲 线索 什么梗"]);
    assert.ok(!misses[0]!.snippets[0]!.includes("\u200B"));
    assert.ok(!misses[0]!.snippets[0]!.includes("\u202E"));
    assert.match(misses[0]!.snippets[0]!, /百科条目.*这是梗的 解释/);

    // 15 分钟 TTL 淘汰
    now += 15 * 60_000 + 1;
    assert.equal(tracker.pendingGapCount(), 0);
    tracker.onSearchSuccess({
      conversationId: convId(1),
      round: roundA1,
      query: "过期后搜索",
      results: [{ title: "T", url: "https://x.test/4", brief: "B" }],
    });
    assert.equal(store.listPendingMisses(10).length, 1, "TTL 过期后不得再触发反哺");

    // 256 上限自动淘汰最旧记录
    for (let i = 0; i < 260; i++) {
      tracker.recordLookupGap({
        conversationId: convId(1000 + i),
        round: roundA1,
        input: { query: `q-${i}` },
        result: missResult,
      });
    }
    assert.equal(tracker.pendingGapCount(), 256);

    // 最旧的 0..3 已被淘汰，不写 miss_log；最新的 259 仍在表内，可写 miss_log
    tracker.onSearchSuccess({
      conversationId: convId(1000),
      round: roundA1,
      query: "被淘汰会话搜索",
      results: [{ title: "旧", url: "https://x.test/old", brief: "旧" }],
    });
    assert.equal(store.listPendingMisses(10).length, 1);

    tracker.onSearchSuccess({
      conversationId: convId(1259),
      round: roundA1,
      query: "保留会话搜索",
      results: [{ title: "新", url: "https://x.test/new", brief: "新" }],
    });
    assert.equal(store.listPendingMisses(10).length, 2);

    // C2 回归：isSlangLookupGap 收紧校验（medium 即使 bridgeMatched=true 也为缺口，无 clues 的 high 返回 false）
    assert.equal(
      isSlangLookupGap(
        { entities: ["金正恩"] },
        { hits: [], matchLevel: "high", bridgeMatched: false, suggestedSearchQueries: [], degraded: false },
      ),
      false,
    );
    assert.equal(
      isSlangLookupGap(
        { entities: ["马斯克"], clues: ["升温"], query: "马斯克 升温" },
        { hits: [], matchLevel: "medium", bridgeMatched: true, suggestedSearchQueries: [], degraded: false },
      ),
      true,
    );
  } finally {
    store.close();
  }
});

test("端到端集成：slang_lookup 未命中 → search 成功 → 自动落入 miss_log", async () => {
  const store = new SlangStore(makeDbPath("e2e"));
  try {
    const tracker = createSlangFeedbackTracker(store);
    const { prompts, manifests } = loadMerged();
    const round = { id: "e2e-r1" };
    const api = makeApi("conv-e2e", round);

    const deps: ToolPackageDeps = {
      prompts,
      mediaRoot: WORK,
      react: () => {},
      searchKey: "test-key",
      slangLookup: (input, signal) => retrieveSlang(store, undefined, input, { signal }),
      onSlangLookupGap: (ev) => tracker.recordLookupGap(ev),
      onSearchSuccess: (ev) => tracker.onSearchSuccess(ev),
    };

    const slangTool = createSlangLookupTool(manifests.get("slang_lookup")!, deps);
    const searchTool = createSearchTool(manifests.get("search")!, deps, {
      fetch: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: "https://meme.example/1",
                title: "某全新抽象词是什么意思",
                summary: "源于近期直播切片的调侃黑话",
                snippet: "",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await slangTool.execute({ query: "某全新抽象词" } as never, api, ctx);
    assert.equal(tracker.pendingGapCount(), 1);

    await searchTool.execute({ query: "某全新抽象词 什么梗 出处" } as never, api, ctx);
    const pending = store.listPendingMisses(10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.query, "某全新抽象词");
    assert.deepEqual(pending[0]!.searchQueries, ["某全新抽象词 什么梗 出处"]);
    assert.match(pending[0]!.snippets[0]!, /源于近期直播切片/);
  } finally {
    store.close();
  }
});

test("TOOL.md 与 prompt/runtime.md 文案契约检查", () => {
  const toolMd = readFileSync(join(TOOL_ROOT, "slang_lookup", "TOOL.md"), "utf8");
  assert.match(toolMd, /entities/);
  assert.match(toolMd, /clues/);
  assert.match(toolMd, /search/);
  assert.match(toolMd, /谐音梗/);

  const runtimeMd = readFileSync(join(PROMPTS, "runtime.md"), "utf8");
  const groupMd = readFileSync(join(PROMPTS, "scenes", "group.md"), "utf8");
  // 2026-12-16 瘦身：主鱼不再直调 slang_lookup，梗百科只经 dispatch_research 内部调用，runtime 不得再指引直调
  assert.doesNotMatch(runtimeMd, /slang_lookup/);
  // 2026-12-16 审查修复 F-c0b07eb4313f：runtime.md 是人格与场合无关的协议层，不得无条件点名群聊专属工具
  // （私聊静态剔除 dispatch_research / dispatch_sandbox，点名会让私聊链路指引调用不存在的工具）；
  // 具体派单指引下沉到 scenes/group.md，群聊 / 私聊两条链路各自自洽。dispatch_meme_ingest 自 2026-12-17 Wave 0 起对私聊开放，
  // runtime.md 暂不点名它（私聊场景指引由 Group A 按需落到 scenes/private.md）
  assert.doesNotMatch(runtimeMd, /dispatch_research|dispatch_sandbox|dispatch_meme_ingest/, "runtime.md 不得点名群聊专属工具");
  assert.match(runtimeMd, /联网调研类后台工具/, "runtime 用通用协议表述覆盖「有则派、无则直说不知道」");
  assert.match(groupMd, /dispatch_research[^。]*热梗百科/, "热梗派单指引住在群聊场合层");
  // 2026-12-21 统一沙盒基座：沙盒活改由主鱼在会话自带的隔离工作区里直接用五件套完成（群聊 / 私聊同样可用），派单 dispatch_sandbox 已删除
  assert.doesNotMatch(groupMd, /dispatch_sandbox/, "群聊场合层不得再指引已删除的 dispatch_sandbox");
  assert.match(groupMd, /dispatch_meme_ingest/, "表情包入库派单指引住在群聊场合层");
  const privateMd = readFileSync(join(PROMPTS, "scenes", "private.md"), "utf8");
  // 2026-12-17 Wave 0：GROUP_ONLY_TOOL_NAMES 只剩 3 个（remind / dispatch_research / screenshot_messages；watch 已于 2026-12-22 迁出为 /关注 机械命令），私聊场合层仍不得指引它们；
  // dispatch_meme_ingest 已开放给主人私聊，这里不再禁止它出现（是否写进 private.md 由 Group A 决定）
  assert.doesNotMatch(privateMd, /dispatch_research|dispatch_sandbox|\bremind\b|\bwatch\b/, "私聊场合层不得指引剩余 3 个群聊专属工具（watch 作为已迁出名字一并守卫）");
  assert.deepEqual(["remind", "dispatch_research"].filter((n) => !GROUP_ONLY_TOOL_NAMES.has(n)), [], "私聊场合层守卫的 2 个工具名与 GROUP_ONLY_TOOL_NAMES 对齐");
});
