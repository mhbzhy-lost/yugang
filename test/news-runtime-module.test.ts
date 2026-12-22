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
import { localDay } from "../src/records/usage.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";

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

test("createNewsPublisher：enqueue 走 recordTranscript，多板块附 itemIntervalMs=3000、单条 / 旧账本不附，drain 只冲目标会话，outbox 缺省 absent", async () => {
  const calls: string[] = [];
  const payloads: { key: string; items: string[]; itemIntervalMs?: number }[] = [];
  let drained: number[] = [];
  const fish = {
    enqueue: async (conversationId: number, payload: { key: string; items: string[]; itemIntervalMs?: number }, options?: { recordTranscript?: boolean }) => {
      calls.push(`enqueue:${conversationId}:${payload.key}:${payload.items.join("|")}:${options?.recordTranscript === true}`);
      payloads.push(payload);
    },
    drain: async (ids?: readonly number[]) => { drained = [...(ids ?? [])]; return ids?.length ?? 0; },
    harness: { snapshot: async () => undefined },
  } as unknown as Fish;
  const publisher = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => true });
  await publisher.enqueue({ conversationId: "7", key: "news:2026-12-15:100", broadcast: { text: "早报", links: ["https://example.com/a"] } });
  assert.deepEqual(calls, ["enqueue:7:news:2026-12-15:100:早报:true"], "旧账本只有 text + links 时回退单条");
  assert.equal(payloads.at(-1)?.itemIntervalMs, undefined, "单条（旧账本回退）不附 itemIntervalMs");
  // 多板块成品：messages 原样作为多条 items 入队
  const messages = ["「速递」", "▸ 趣闻"];
  await publisher.enqueue({
    conversationId: "7",
    key: "news:2026-12-16:100",
    broadcast: { text: "「速递」\n\n▸ 趣闻", messages, links: ["https://example.com/a"] },
  });
  assert.equal(calls.at(-1), "enqueue:7:news:2026-12-16:100:「速递」|▸ 趣闻:true");
  assert.deepEqual(payloads.at(-1)?.items, messages, "多板块成品：messages 原样作为多条 items 入队");
  assert.equal(payloads.at(-1)?.itemIntervalMs, 3000, "多板块附 3 秒固定间隔（NEWS_SECTION_INTERVAL_MS）");
  // 空 messages 视同未提供，回退 text
  await publisher.enqueue({ conversationId: "7", key: "news:2026-12-17:100", broadcast: { text: "空消息回退", messages: [], links: [] } });
  assert.equal(calls.at(-1), "enqueue:7:news:2026-12-17:100:空消息回退:true");
  assert.equal(payloads.at(-1)?.itemIntervalMs, undefined, "回退单条不附 itemIntervalMs");
  assert.equal(await publisher.drain("7"), 1);
  assert.deepEqual(drained, [7]);
  assert.equal(await publisher.outbox("7", "news:2026-12-15:100"), "absent");

  const gated = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => false });
  assert.equal(await gated.drain("7"), 0, "会话不可 drain 时直接返回 0 不调用 fish.drain");
  assert.deepEqual(drained, [7]);
});

test("onStart 非阻塞：存量账恢复在后台异步进行，启动立即返回；onStop 能中止恢复中任务；恢复期调度器不与恢复撞车", async () => {
  const session = createSession(new MemoryStorage());
  const prompts = loadPrompts(PROMPT_ROOT);
  // 账本日必须取真实今天：recover() 把非今日的 running 账判为 stale_day，写死日期隔天起就会误判
  let now = Date.now();
  const DAY = localDay(now);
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
  const prompts = loadPrompts(PROMPT_ROOT);
  const now = Date.now();
  const DAY = localDay(now);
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

test("沙盒模式接线：注入沙盒客户端后候选池放宽到 60 条、源料落沙盒 news/、播报日期与 search 凭据透传给编辑，成品照常发布", async () => {
  const session = createSession(new MemoryStorage());
  const prompts = loadPrompts(PROMPT_ROOT);
  // 时点取「现在 - 30 分钟」落在调度器 2h 补跑窗内（启动即补跑，不等真实定时）
  const nowDate = new Date();
  const slotDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), nowDate.getHours(), nowDate.getMinutes() - 30);
  const slot = `${String(slotDate.getHours()).padStart(2, "0")}:${String(slotDate.getMinutes()).padStart(2, "0")}`;
  const DAY = localDay(nowDate.getTime());
  const GROUP = "10001";

  // fetch 桩：/genshin 回 45 条（配置 perTopicInput=10；内联模式只拿得到 10 条，沙盒模式应放宽到 45 条）
  const realFetch = globalThis.fetch;
  const realDailyhot = process.env.DAILYHOT_BASE_URL;
  process.env.DAILYHOT_BASE_URL = "http://dailyhot.test:6688";
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url !== "http://dailyhot.test:6688/genshin") return new Response("not found", { status: 404 });
    return new Response(
      JSON.stringify({
        code: 200,
        updateTime: new Date().toISOString(),
        data: Array.from({ length: 45 }, (_, i) => ({ id: String(i), title: `原神热帖 ${i}`, url: `https://acg.test/${i}`, timestamp: Date.now() - i * 1000 })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const writes: Array<{ scopeDir: string; path: string; content: string }> = [];
  const sandboxClient = {
    write: async (req: { scopeDir: string; path: string; content: string }) => {
      writes.push(req);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
  } as unknown as SandboxClient;
  const enqueued: string[] = [];
  const llmCalls: Array<{ tools: string[]; task: string }> = [];
  const REF = { provider: "faux", modelId: "faux-news" };
  let searchDepsResolved = 0;
  try {
    const base = session as unknown as { snapshot: (...a: unknown[]) => Promise<unknown>; commit: (...a: unknown[]) => Promise<unknown> };
    const harness = {
      snapshot: base.snapshot.bind(session),
      commit: base.commit.bind(session),
      conversation: async (id: number) => ({ id }) as never,
    } as unknown as Fish["harness"];
    const fish = {
      harness,
      prompts,
      personas: [],
      enqueue: async (_id: number, payload: { items: string[] }) => { enqueued.push(...payload.items); },
      drain: async () => 1,
    } as unknown as Fish;
    const mod = createNewsModule({
      ctx: BACKGROUND_CONTEXT,
      getFish: () => fish,
      getNewsConfig: () => ({
        topics: [{ name: "原神", sources: ["genshin"], keywords: ["原神"], exclude: [], maxOutput: 2, prioritySources: ["genshin"] }],
        perTopicInput: 10,
        perTopicOutput: 3,
        at: slot,
        targetGroup: GROUP,
      }),
      qqGroupAllowed: () => true,
      conversationFor: async () => ({ id: 7 }) as never,
      personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
      conversations: new Map(),
      chatKeys: new Map(),
      mappingKeys: new Map(),
      conversationDrainable: () => true,
      models: {
        getModel: (provider: string, modelId: string) =>
          provider === REF.provider && modelId === REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
        streamSimple: (_model: unknown, context: { tools?: unknown[]; messages: Array<{ content: unknown }> }) => ({
          result: async () => {
            llmCalls.push({ tools: (context.tools ?? []).map((tool) => (tool as { name: string }).name), task: String(context.messages[0]!.content) });
            return {
              role: "assistant",
              content: [{ type: "toolCall", id: "c1", name: "submit_news_digest", arguments: { sections: [{ topic: "原神", items: [{ summary: "原神新版本热帖汇总", sourceRef: "0" }] }], closing: "就这些" } }],
              stopReason: "toolUse",
              api: "faux",
              provider: REF.provider,
              model: REF.modelId,
              timestamp: Date.now(),
            };
          },
        }),
      } as never,
      chainOf: () => [{ providerId: REF.provider, modelId: REF.modelId } as never],
      recordUsage: () => {},
      sandboxClient: () => sandboxClient,
      searchDeps: () => {
        searchDepsResolved += 1;
        return { searchKey: "sk-news-verify" };
      },
    });
    await mod.afterOpenFish!();
    await mod.onStart!();
    const store = (await import("../src/external/news-runs.ts")).createNewsRunStore(harness as never, BACKGROUND_CONTEXT);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await store.read(DAY, GROUP))?.state !== "done") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await mod.onStop!();
    assert.equal((await store.read(DAY, GROUP))?.state, "done", "沙盒模式成品照常落账发布");

    // 取料：沙盒模式把 perTopicInput 从 10 放宽到 NEWS_SANDBOX_PER_TOPIC_INPUT（60），45 条全部进候选池
    assert.deepEqual(seen, ["http://dailyhot.test:6688/genshin"]);
    assert.deepEqual(writes.map((write) => write.path), ["news/topic-1.md", "news/index.md"], "源料按 topic 落盘 + 索引");
    assert.equal(writes[0]!.content.split("\n").filter((line) => line.startsWith("[")).length, 45, "候选池放宽到 45 条而不是配置的 10 条");
    assert.ok(writes.every((write) => !write.content.includes("https://")), "沙盒源料绝不含 URL");
    assert.match(writes[0]!.scopeDir, /^_system_news_[0-9a-f]{16}$/);
    // 编辑任务：播报日期 + 工具面（search + submit + 基座五件套）
    assert.equal(llmCalls.length, 1);
    assert.ok(llmCalls[0]!.task.startsWith(`播报日期：${DAY}\n`), llmCalls[0]!.task);
    assert.ok(llmCalls[0]!.task.includes("- 原神（最多 2 条）：news/topic-1.md（共 45 条）"), `分板块上限透传到编辑任务：${llmCalls[0]!.task}`);
    assert.deepEqual(llmCalls[0]!.tools, ["search", "submit_news_digest", "read", "write", "edit", "grep", "bash"]);
    assert.ok(writes[1]!.content.includes("- 上限：最多 2 条") && writes[1]!.content.includes("- 重点来源：原神"), `索引标注上限与重点来源：${writes[1]!.content}`);
    assert.equal(searchDepsResolved, 1, "搜索凭据在改写期才解析一次");
    assert.equal(enqueued.length, 1);
    assert.ok(enqueued[0]!.includes("原神新版本热帖汇总（原神）") && enqueued[0]!.includes("https://acg.test/0"), `出站链接仍唯一由宿主索引渲染：${enqueued[0]}`);
  } finally {
    globalThis.fetch = realFetch;
    if (realDailyhot === undefined) delete process.env.DAILYHOT_BASE_URL;
    else process.env.DAILYHOT_BASE_URL = realDailyhot;
  }
});
