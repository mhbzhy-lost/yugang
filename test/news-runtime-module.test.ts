/**
 * 新闻运行时模块：构造零副作用、不冻结群聊、不再向主鱼注入 news_prepare；
 * 发布器只是 fish.enqueue(recordTranscript) + drain 的薄封装。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Fish } from "../src/harness.ts";
import { createNewsModule, createNewsPublisher } from "../src/external/news-runtime.ts";
import { newsRunKeyOf, type NewsRunRecord } from "../src/external/news-runs.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";

test("createNewsModule 导入与构造无副作用：无 freezes / assertAdmission / holdBurstForNews，fishOptions 不注入 newsPrepare，未启动时 onStop 幂等", async () => {
  const mod = createNewsModule({
    ctx: {} as never,
    getFish: () => {
      throw new Error("should not call getFish on construct");
    },
    getNewsConfig: () => ({
      topics: [{ name: "科技", sources: ["ithome"], keywords: ["AI"], exclude: [] }],
      perTopicInput: 10,
      perTopicOutput: 3,
      at: "08:30",
      targetGroup: "",
    }),
    qqGroupAllowed: () => true,
    conversationFor: async () => {
      throw new Error("unused");
    },
    personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
    conversations: new Map(),
    chatKeys: new Map(),
    mappingKeys: new Map(),
    conversationDrainable: () => true,
    models: { getModel: () => undefined, streamSimple: () => { throw new Error("unused"); } } as never,
    chainOf: () => [],
    recordUsage: () => {},
  });

  assert.equal(mod.name, "news");
  assert.equal("freezes" in mod, false);
  assert.equal("assertAdmission" in mod, false);
  assert.equal("holdBurstForNews" in mod, false);
  const options = mod.fishOptions?.() ?? {};
  assert.ok(!("newsPrepare" in options), "主鱼工具面不再有 news_prepare");

  // 未 onStart 时调用 onStop 安全幂等
  await mod.onStop?.();
});

test("createNewsPublisher：enqueue 走 recordTranscript，drain 只冲目标会话，outbox 缺省 absent", async () => {
  const calls: string[] = [];
  let drained: number[] = [];
  const fish = {
    enqueue: async (conversationId: number, payload: { key: string; items: string[] }, options?: { recordTranscript?: boolean }) => {
      calls.push(`enqueue:${conversationId}:${payload.key}:${payload.items.join("|")}:${options?.recordTranscript === true}`);
    },
    drain: async (ids?: readonly number[]) => { drained = [...(ids ?? [])]; return ids?.length ?? 0; },
    harness: { snapshot: async () => undefined },
  } as unknown as Fish;
  const publisher = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => true });
  await publisher.enqueue({ conversationId: "7", key: "news:2026-12-15:100", broadcast: { text: "早报", links: ["https://example.com/a"] } });
  assert.deepEqual(calls, ["enqueue:7:news:2026-12-15:100:早报:true"]);
  assert.equal(await publisher.drain("7"), 1);
  assert.deepEqual(drained, [7]);
  assert.equal(await publisher.outbox("7", "news:2026-12-15:100"), "absent");

  const gated = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => false });
  assert.equal(await gated.drain("7"), 0, "会话不可 drain 时直接返回 0 不调用 fish.drain");
  assert.deepEqual(drained, [7]);
});

test("onStart 非阻塞：存量账恢复在后台异步进行，启动立即返回；onStop 能中止恢复中任务；恢复期调度器不与恢复撞车", async () => {
  const session = createSession(new MemoryStorage());
  const DAY = "2026-12-16";
  const prompts = loadPrompts(PROMPT_ROOT);
  let now = new Date(`${DAY}T10:00:00+08:00`).getTime();
  const seed: NewsRunRecord[] = [
    { localDay: DAY, targetGroup: "10001", state: "running", startedAt: now - 60_000, attempts: 0, conversationId: "7", effectivePersona: "默认", mappingKey: "qq:group:10001" },
    { localDay: DAY, targetGroup: "10002", state: "running", startedAt: now - 60_000, attempts: 0, conversationId: "8", effectivePersona: "默认", mappingKey: "qq:group:10002" },
  ];
  await session.commit(async (tx) => {
    const doc = await tx.doc((await import("../src/external/news-runs.ts")).NewsRunsDoc);
    doc.runs = Object.fromEntries(seed.map((run) => [newsRunKeyOf(run.localDay, run.targetGroup), run]));
  }, BACKGROUND_CONTEXT);
  // 第 1 个群的会话查找悬挂（模拟恢复期改写 / 查库耗时），直到放行
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  let conversationLookups = 0;
  const base = session as unknown as { snapshot: (...a: unknown[]) => Promise<unknown>; commit: (...a: unknown[]) => Promise<unknown> };
  const harness = {
    snapshot: base.snapshot.bind(session),
    commit: base.commit.bind(session),
    // 模块 bindExisting 只需 conversation(id) 非空；这里给个桩（恢复不会真的跑改写：停机在先）
    conversation: async (id: number) => {
      conversationLookups += 1;
      if (id === 7) await gate;
      return { id } as never;
    },
  } as unknown as Fish["harness"];
  const mod = createNewsModule({
    ctx: BACKGROUND_CONTEXT,
    getFish: () => ({
      harness,
      prompts,
      personas: [],
      enqueue: async () => {},
      drain: async () => 0,
    } as unknown as Fish),
    getNewsConfig: () => ({ topics: [{ name: "科技", sources: ["ithome"], keywords: ["AI"], exclude: [] }], perTopicInput: 10, perTopicOutput: 3, at: "08:30", targetGroup: "" }),
    qqGroupAllowed: (groupId) => groupId === "10001" || groupId === "10002",
    conversationFor: async () => {
      throw new Error("恢复期不得新建会话");
    },
    personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
    conversations: new Map(),
    chatKeys: new Map(),
    mappingKeys: new Map(),
    conversationDrainable: () => true,
    models: { getModel: () => undefined, streamSimple: () => { throw new Error("unused"); } } as never,
    chainOf: () => [],
    recordUsage: () => {},
  });
  // 修复前：onStart 同步 await newsJob.recover(...)，第 1 个群的会话查找悬挂会把整个启动卡死
  await mod.afterOpenFish!();
  const started = await Promise.race([
    mod.onStart!().then(() => "returned"),
    new Promise((resolve) => setTimeout(() => resolve("blocked"), 200)),
  ]);
  assert.equal(started, "returned", "onStart 必须立即返回，不等恢复");
  assert.equal(conversationLookups, 1, "恢复已在后台开跑（第 1 个群的会话查找已发出）");
  await new Promise((resolve) => setTimeout(resolve, 20));
  // 停机能中止恢复：onStop 后放行闸门，恢复不得继续处理（零改写、不再查第 2 个群的会话）
  await mod.onStop!();
  openGate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(conversationLookups, 1, "停机后恢复不得继续处理第 2 个群（修复前放行后会继续查第 2 个群并跑改写）");
  const store = (await import("../src/external/news-runs.ts")).createNewsRunStore(harness as never, BACKGROUND_CONTEXT);
  assert.equal((await store.read(DAY, "10001"))?.state, "running", "停机不改账本状态（留给下次 recover / start）");
  assert.equal((await store.read(DAY, "10002"))?.state, "running");
});

test("bindExisting 先校验 GROUPS 白名单：移出白名单的群拒绝绑定返回 undefined，不查会话、不改写、不向群外发早报", async () => {
  const session = createSession(new MemoryStorage());
  const DAY = "2026-12-16";
  const prompts = loadPrompts(PROMPT_ROOT);
  const now = new Date(`${DAY}T10:00:00+08:00`).getTime();
  const outsider: NewsRunRecord = { localDay: DAY, targetGroup: "888001", state: "running", startedAt: now - 60_000, attempts: 0, conversationId: "7", effectivePersona: "默认", mappingKey: "qq:group:888001" };
  await session.commit(async (tx) => {
    const doc = await tx.doc((await import("../src/external/news-runs.ts")).NewsRunsDoc);
    doc.runs = { [newsRunKeyOf(DAY, "888001")]: outsider };
  }, BACKGROUND_CONTEXT);
  let lookups = 0;
  const base = session as unknown as { snapshot: (...a: unknown[]) => Promise<unknown>; commit: (...a: unknown[]) => Promise<unknown> };
  const harness = {
    snapshot: base.snapshot.bind(session),
    commit: base.commit.bind(session),
    conversation: async (id: number) => {
      lookups += 1;
      return { id } as never;
    },
  } as unknown as Fish["harness"];
  const mod = createNewsModule({
    ctx: BACKGROUND_CONTEXT,
    getFish: () => ({ harness, prompts, personas: [], enqueue: async () => {}, drain: async () => 0 }) as unknown as Fish,
    getNewsConfig: () => ({ topics: [{ name: "科技", sources: ["ithome"], keywords: ["AI"], exclude: [] }], perTopicInput: 10, perTopicOutput: 3, at: "08:30", targetGroup: "888001" }),
    // 888001 已移出 GROUPS：即使 fish.config 的 targetGroup 还指着它也不得发
    qqGroupAllowed: () => false,
    conversationFor: async () => { throw new Error("不得新建会话"); },
    personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
    conversations: new Map(),
    chatKeys: new Map(),
    mappingKeys: new Map(),
    conversationDrainable: () => true,
    models: { getModel: () => undefined, streamSimple: () => { throw new Error("unused"); } } as never,
    chainOf: () => [],
    recordUsage: () => {},
  });
  // 调度器：onJob 走 newsJob.start（今日存量 running）→ bindExisting 必须按白名单拒绝；
  // 这里走 onStart 的后台恢复：存量 running → recover → bindExisting（模块内同一实现）
  await mod.afterOpenFish!();
  await mod.onStart!();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await mod.onStop!();
  assert.equal(lookups, 0, "白名单外的群不得查会话（修复前会直接绑定并继续改写）");
  // 存量账必须被收口为 conversation_missing，而不是悬在 running 等下次再撞
  const store = (await import("../src/external/news-runs.ts")).createNewsRunStore(harness as never, BACKGROUND_CONTEXT);
  const after = await store.read(DAY, "888001");
  assert.equal(after?.state, "failed", `白名单外存量 running 必须收口：${JSON.stringify(after)}`);
  assert.equal(after?.error, "conversation_missing");
});
