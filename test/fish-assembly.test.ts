/**
 * 装配器（src/fish/assembly.ts）的机械测试。
 *
 * 语义与 `app.use` 不同：install 只记录，build 才按注册顺序执行，每步返回值浅合并
 * 进累计状态。这里咬住顺序、合并、异步、抛错四件事。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFishAssembly } from "../src/fish/assembly.ts";
import { makeFishExtension } from "../src/fish/extension.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineEntry, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCompactor } from "../src/compact.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { openFish, type Fish } from "../src/harness.ts";
import { type MemoryInbound, type PendingMemoryEntry } from "../src/memory/index.ts";
import { MEMORY_RECALL_PREFIX } from "../src/memory/render.ts";
import { PERSONA_LORE_PREFIX } from "../src/prompt/lore.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { resetMemoryVectorCacheForTest } from "../src/memory/vectors.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";
import { ChatsDoc, MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc, MemorySnapshotDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const GROUP = "qq:group:42";
const PERSONA = "默认";
const INBOUND_KIND = "fish.inbound";
const ENGAGE_KIND = "fish.engage_tick";

async function boot(options: {
  dbPath?: string;
  promptRoot?: string;
  compact?: { maxTokens: number };
  memoryEmbedder?: EmbeddingClient;
  memoryVectorsPath?: string;
  personaLoreVectorsPath?: string;
} = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fish = openFish({
    storage: options.dbPath ? await openNodeSqliteStorage(options.dbPath) : new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: options.promptRoot ?? PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-fa-media-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-fa-work-")),
    ...(options.compact ? { compact: options.compact } : {}),
    ...(options.memoryEmbedder ? { memoryEmbedder: options.memoryEmbedder } : {}),
    ...(options.memoryVectorsPath ? { memoryVectorsPath: options.memoryVectorsPath } : {}),
    ...(options.personaLoreVectorsPath ? { personaLoreVectorsPath: options.personaLoreVectorsPath } : {}),
    emit: () => {},
    react: () => {},
  });
  return { faux, fish };
}

async function seed(fish: Fish, entry: PendingMemoryEntry): Promise<void> {
  await fish.harness.commit(async (tx) => {
    const pending = await tx.doc(MemoryPendingDoc, PERSONA, PERSONA);
    pending.entries.push(entry);
  }, ctx);
}

/** 经扩展的 memory section 渲染（read.snapshot 代理到 fish.harness.snapshot）。 */
async function renderMemorySection(fish: Fish, conversationId: Fish["harness"] extends never ? never : Awaited<ReturnType<Fish["group"]>>["id"]): Promise<string | undefined> {
  const section = fish.settings.extensions[0]!.sections.find((s) => s.key === "memory");
  assert.ok(section, "没有 memory section");
  return section.render(
    { conversationId, read: { snapshot: (doc: never, key: never) => fish.harness.snapshot(doc, key, ctx) } } as never,
    ctx as never,
  ) as Promise<string | undefined>;
}

async function snapshotOf(fish: Fish, conversationId: Awaited<ReturnType<Fish["group"]>>["id"]) {
  return fish.harness.snapshot(MemorySnapshotDoc, conversationId, ctx);
}

/** 群会话里跑一轮：群友原话写 fish.inbound，faux 回 say_words + 文本。 */
async function chatRound(fish: Fish, faux: ReturnType<typeof fauxProvider>, conversation: Awaited<ReturnType<Fish["group"]>>, text: string, inbound?: Partial<MemoryInbound>): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("say_words", { text: "在的" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("好了"),
  ]);
  await (await conversation.submit(
    { type: "input", content: `> 消息起始\n[m:1] 群友: ${text}\n> 消息结束`, entry: { kind: INBOUND_KIND, data: { chatKey: GROUP, userId: "10001", nickname: "小明", text, ...inbound } } },
    ctx,
  )).wait(ctx);
}

test("Fish 暴露 recallMemoryHint 接口", async () => {
  const { fish } = await boot();
  const open = await fish;
  try {
    assert.equal(typeof open.recallMemoryHint, "function");
  } finally {
    await open.close();
  }
});

test("建会话初始化记忆快照包含已批准人物画像，页内批准新记忆保持冻结", async () => {
  const { faux, fish } = await boot();
  const open = await fish;
  try {
    // 先写入一位已批准人物
    await open.harness.commit(async (tx) => {
      const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      mem.people["qq:10001"] = {
        subject: "qq:10001",
        names: ["小明"],
        facts: [{ id: "f-1", subject: "qq:10001", text: "爱吃火锅", at: Date.UTC(2026, 11, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 10,
      };
    }, ctx);

    const conv = await open.group(GROUP);
    const snap = await snapshotOf(open, conv.id);
    assert.ok(snap && snap.refreshedAt > 0, "建会话时应初始化快照");
    assert.equal(snap.schema, 2, "新建快照应写入 schema = 2");
    assert.match(snap.text, /小明（qq:10001）：爱吃火锅/);
    const rendered = await renderMemorySection(open, conv.id);
    assert.equal(rendered, snap.text);

    // 页内新增已批准人物记忆，不换页则头部快照严格冻结（保护前缀缓存）
    await open.harness.commit(async (tx) => {
      const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      mem.people["qq:10002"] = {
        subject: "qq:10002",
        names: ["小红"],
        facts: [{ id: "f-2", subject: "qq:10002", text: "喜欢画画", at: Date.UTC(2026, 11, 2), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 20,
      };
    }, ctx);

    await chatRound(open, faux, conv, "今晚吃什么");
    const after = await snapshotOf(open, conv.id);
    assert.equal(after?.refreshedAt, snap.refreshedAt, "聊天后未换页仍应冻结");
    assert.doesNotMatch(after?.text ?? "", /小红/, "页内未换页不得刷新头部快照");
  } finally {
    await open.close();
  }
});

test("存量旧版快照（无 schema）经 ensureMemorySnapshot 一次性迁移并写 schema=2，之后冻结", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-fa-migrate-"));
  const dbPath = join(dir, "fish.db");
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      // 模拟升级前旧库：已有 refreshedAt > 0、无 schema、残留旧空串或旧 feedback 文本，且已有已批准人物
      await open.harness.commit(async (tx) => {
        const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
        mem.people["qq:10001"] = {
          subject: "qq:10001",
          names: ["小明"],
          facts: [{ id: "f-1", subject: "qq:10001", text: "爱吃火锅", at: Date.UTC(2026, 11, 1), source: "stated", hits: 1 }],
          catchphrases: [],
          updatedAt: 10,
        };
        const snap = await tx.doc(MemorySnapshotDoc, conv.id);
        snap.text = "旧版残留评价文本";
        snap.refreshedAt = 12345;
        delete (snap as { schema?: number }).schema;
      }, ctx);
    } finally {
      await open.close();
    }
  }
  // 重启后启动期预热会调用 ensureMemorySnapshot，一次性迁移为 schema=2
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      const snap = await snapshotOf(open, conv.id);
      assert.equal(snap?.schema, 2, "迁移后应写入 schema = 2");
      assert.match(snap?.text ?? "", /小明（qq:10001）：爱吃火锅/);
      assert.doesNotMatch(snap?.text ?? "", /旧版残留评价文本/);
      const migratedAt = snap!.refreshedAt;

      // 再次调用 group()（内部走 ensureMemorySnapshot）不得覆盖已迁移快照
      await open.harness.commit(async (tx) => {
        const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
        mem.people["qq:10009"] = {
          subject: "qq:10009",
          names: ["新成员"],
          facts: [{ id: "f-9", subject: "qq:10009", text: "不应立刻进快照", at: Date.UTC(2026, 11, 3), source: "stated", hits: 1 }],
          catchphrases: [],
          updatedAt: 30,
        };
      }, ctx);
      await open.group(GROUP);
      const snap2 = await snapshotOf(open, conv.id);
      assert.equal(snap2?.refreshedAt, migratedAt, "schema=2 后 ensureMemorySnapshot 不得再覆盖");
      assert.doesNotMatch(snap2?.text ?? "", /新成员/);
    } finally {
      await open.close();
    }
  }
});

test("compact 正常剖面换页后刷新记忆快照并出现新人物画像", async () => {
  const { faux, fish } = await boot({ compact: { maxTokens: 1 } });
  const open = await fish;
  try {
    const conv = await open.group(GROUP);
    const before = await snapshotOf(open, conv.id);
    assert.ok(before && before.refreshedAt > 0);
    await chatRound(open, faux, conv, "今晚吃什么");

    // 页内写入新人物，换页前不可见
    await open.harness.commit(async (tx) => {
      const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      mem.people["qq:10003"] = {
        subject: "qq:10003",
        names: ["阿强"],
        facts: [{ id: "f-3", subject: "qq:10003", text: "会修电脑", at: Date.UTC(2026, 11, 2), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 20,
      };
    }, ctx);

    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[{"quote":"在的","status":"open"}],"mood":"闲聊"}')]);
    const done = await open.compact(conv, true);
    assert.equal(done.compacted, true, JSON.stringify(done));
    assert.equal(done.fallback, undefined, "正常路径不应回退");

    const snap = await snapshotOf(open, conv.id);
    assert.ok(snap && snap.refreshedAt >= before.refreshedAt, "快照应已刷新");
    assert.equal(snap.schema, 2);
    assert.match(snap.text, /阿强（qq:10003）：会修电脑/, "换页后新页应出现新人物画像");
  } finally {
    await open.close();
  }
});

test("compact 无文本降级换页与剖面失败降级换页后同样刷新快照", async () => {
  // 分支一：页里只有 engage_tick（无文本）→ no_summary_text 降级
  {
    const { fish } = await boot({ compact: { maxTokens: 1 } });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      await open.harness.commit(async (tx) => {
        const snap = await tx.doc(MemorySnapshotDoc, conv.id);
        snap.refreshedAt = 1;
        await tx.appendEntry(defineEntry(ENGAGE_KIND), conv.id, { model: [{ role: "user", content: "", timestamp: 1 }] });
      }, ctx);
      const done = await open.compact(conv, true);
      assert.equal(done.compacted, true, JSON.stringify(done));
      assert.equal(done.fallback, true);
      assert.equal(done.detail, "no_summary_text");
      assert.ok(((await snapshotOf(open, conv.id))?.refreshedAt ?? 0) > 1);
    } finally {
      await open.close();
    }
  }
  // 分支二：剖面有界重试全败 → 机械降级
  {
    const { faux, fish } = await boot({ compact: { maxTokens: 1 } });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      await open.harness.commit(async (tx) => {
        const snap = await tx.doc(MemorySnapshotDoc, conv.id);
        snap.refreshedAt = 1;
      }, ctx);
      await chatRound(open, faux, conv, "随便聊聊");
      faux.setResponses([fauxAssistantMessage("不是 JSON"), fauxAssistantMessage("还是不行"), fauxAssistantMessage("{}")]);
      const done = await open.compact(conv, true);
      assert.equal(done.compacted, true, JSON.stringify(done));
      assert.equal(done.fallback, true);
      assert.ok(((await snapshotOf(open, conv.id))?.refreshedAt ?? 0) > 1);
    } finally {
      await open.close();
    }
  }
});

test("onAfterReset 与 onError 同时抛错不触发二次 reset、不回退 failed", async () => {
  const { faux, fish } = await boot({ compact: { maxTokens: 1 } });
  const open = await fish;
  try {
    const conv = await open.group(GROUP);
    await chatRound(open, faux, conv, "随便聊聊");
    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[],"mood":"闲聊"}')]);
    let resets = 0;
    const reset = conv.reset.bind(conv);
    (conv as { reset: unknown }).reset = async (...args: Parameters<typeof conv.reset>) => {
      resets += 1;
      return reset(...args);
    };
    const errors: unknown[] = [];
    const compactor = createCompactor({
      models: open.models,
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      prompts: open.prompts,
      maxTokens: 1,
      onError: (error) => {
        errors.push(error);
        throw new Error("onError 自己也炸了");
      },
      onAfterReset: async () => {
        throw new Error("快照刷新失败");
      },
    });
    const done = await compactor.maybeCompact(conv, true);
    assert.deepEqual([done.compacted, done.fallback, resets], [true, undefined, 1], JSON.stringify({ done, resets }));
    assert.equal(errors.length, 1, "onAfterReset 的错误应交给 onError 记录一次");
  } finally {
    await open.close();
  }
});

test("存量会话首次复用幂等初始化快照，重启后已初始化快照不被覆盖", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "yg-fa-db-")), "fish.db");
  // 场景 A：旧库升级——会话已存在但快照 refreshedAt === 0
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      // 模拟旧会话：清掉快照（等价于升级前尚无 MemorySnapshotDoc）
      await open.harness.commit(async (tx) => {
        const snap = await tx.doc(MemorySnapshotDoc, conv.id);
        snap.text = "";
        snap.refreshedAt = 0;
      }, ctx);
      assert.equal(await renderMemorySection(open, conv.id), undefined);
      await open.close();
    } catch (error) {
      await open.close();
      throw error;
    }
  }
  let initializedAt = 0;
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      const snap = await snapshotOf(open, conv.id);
      assert.ok(snap && snap.refreshedAt > 0, "旧会话首次复用应初始化快照");
      initializedAt = snap.refreshedAt;
      await open.close();
    } catch (error) {
      await open.close();
      throw error;
    }
  }
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(GROUP);
      const after = await snapshotOf(open, conv.id);
      assert.ok(after, "快照丢失");
      assert.equal(after.refreshedAt, initializedAt, "重启复用不得覆盖已初始化快照");
    } finally {
      await open.close();
    }
  }
});

test("group() 内快照写入异常不拖垮本轮聊天", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "yg-fa-db-")), "fish.db");
  const open = await (await boot({ dbPath })).fish;
  const warnings: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    const commit = open.harness.commit.bind(open.harness);
    let snapshotCommits = 0;
    (open.harness as { commit: unknown }).commit = async (fn: unknown, c: unknown) => {
      if (String(fn).includes("MemorySnapshotDoc")) {
        snapshotCommits += 1;
        throw new Error("sqlite locked");
      }
      return commit(fn as never, c as never);
    };
    const conv = await open.group(GROUP);
    assert.ok(conv, "快照写入失败不得让 group() reject");
    assert.ok(snapshotCommits > 0, "新建会话路径应尝试初始化快照");
    assert.ok(warnings.some((args) => String(args[0]).includes("记忆快照")), "应 console.warn 提示快照初始化失败");
  } finally {
    console.warn = warn;
    await open.close();
  }
});

test("重启后未经 group() 的已登记会话仍能渲染快照与召回（启动期预热 ChatsDoc 映射）", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "yg-fa-db-")), "fish.db");
  const { faux, fish } = await boot({ dbPath, compact: { maxTokens: 1 } });
  const open = await fish;
  let convId: Awaited<ReturnType<Fish["group"]>>["id"];
  let workerId: Awaited<ReturnType<Fish["group"]>>["id"];
  try {
    await seed(open, { id: "p-lore", patch: { lore: [{ keys: ["火锅"], text: "火锅要配油碟", kind: "word" }] }, originChatKey: GROUP, at: 1 });
    const conv = await open.group(GROUP);
    assert.equal((await open.approveMemory("p-lore", "私有")).status, "ok");
    const worker = await open.group("worker:demo");
    await chatRound(open, faux, conv, "今晚吃什么");
    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[],"mood":"闲聊"}')]);
    assert.equal((await open.compact(conv, true)).compacted, true);
    convId = conv.id;
    workerId = worker.id;
  } finally {
    await open.close();
  }
  // 第二次 openFish：不调用 group()，直接用原 conversationId 访问
  const { fish: second } = await boot({ dbPath });
  const reopened = await second;
  try {
    const hint = await reopened.recallMemoryHint(convId, { speakers: [], text: "火锅" });
    assert.match(hint ?? "", /火锅要配油碟/, "未经 group() 的会话召回失效");
    // worker:* 与未登记 root 会话仍严格 undefined
    assert.equal(await renderMemorySection(reopened, workerId), undefined, "worker 会话不得注入");
    assert.equal(await reopened.recallMemoryHint(workerId, { speakers: [], text: "火锅" }), undefined);
    const root = await reopened.harness.root(ctx, { agent: { model: { provider: "x" as never, modelId: "y" } } });
    assert.equal(await reopened.recallMemoryHint(root.id, { speakers: [], text: "火锅" }), undefined);
    assert.equal(await renderMemorySection(reopened, root.id), undefined, "未登记 root 会话不得注入");
  } finally {
    await reopened.close();
  }
});

test("section(memory) 在映射尚未预热时回退查 ChatsDoc，worker 与未登记会话仍 undefined", async () => {
  const { fish } = await boot();
  const open = await fish;
  try {
    // 两个会话直接写进 ChatsDoc（不经 group()）：内存映射里没有它们，模拟预热尚未完成的过期任务触发
    const newId = () => open.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "x", modelId: "y" } } }, ctx);
    const chat = await newId();
    const worker = await newId();
    await open.harness.commit(async (tx) => {
      const chats = await tx.doc(ChatsDoc);
      chats.chats[GROUP] = chat.id;
      chats.chats["worker:demo"] = worker.id;
      const snap = await tx.doc(MemorySnapshotDoc, chat.id);
      snap.text = "登记会话的评价";
      snap.refreshedAt = 1;
      snap.schema = 2;
    }, ctx);
    const section = open.settings.extensions[0]!.sections.find((s) => s.key === "memory")!;
    const render = (id: unknown) => section.render({ conversationId: id, read: { snapshot: (doc: never, key: never) => open.harness.snapshot(doc, key, ctx) } } as never, ctx as never);
    assert.equal(await render(chat.id), "登记会话的评价", "应回退 ChatsDoc 放行已登记会话");
    assert.equal(await render("unregistered" as never), undefined, "未登记会话不得注入");
    assert.equal(await render(worker.id), undefined, "worker 会话即使登记在 ChatsDoc 也不得注入");
  } finally {
    await open.close();
  }
});

test("worker:* 会话 fail-closed；群会话 recallMemoryHint 合并公共层与本会话私有层且不泄露", async () => {
  const { fish } = await boot();
  const open = await fish;
  try {
    await seed(open, { id: "p-priv", patch: { lore: [{ keys: ["火锅"], text: "本群私有火锅说法", kind: "word" }] }, originChatKey: GROUP, at: 2 });
    await seed(open, { id: "p-other", patch: { lore: [{ keys: ["火锅"], text: "别群的私有说法", kind: "word" }] }, originChatKey: "qq:group:99", at: 3 });
    assert.equal((await open.approveMemory("p-priv", "私有")).status, "ok");
    assert.equal((await open.approveMemory("p-other", "私有")).status, "ok");

    const worker = await open.group("worker:demo");
    assert.equal(await renderMemorySection(open, worker.id), undefined, "worker 会话不注入 memory section");
    assert.equal(await open.recallMemoryHint(worker.id, { speakers: [{ subject: "10001", name: "小明" }], text: "火锅" }), undefined, "worker 会话不召回");

    const conv = await open.group(GROUP);
    const hint = await open.recallMemoryHint(conv.id, { speakers: [{ subject: "10001", name: "小明" }], text: "火锅" });
    assert.ok(hint?.startsWith(MEMORY_RECALL_PREFIX), hint);
    assert.match(hint ?? "", /本群私有火锅说法/);
    assert.doesNotMatch(hint ?? "", /别群的私有说法/);
    // 公共层：人格公共 doc 直接写入后可见
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      pub.lore.push({ id: "l-pub", keys: ["火锅"], text: "公共层说法", kind: "word", at: 5, hits: 1 });
    }, ctx);
    const merged = await open.recallMemoryHint(conv.id, { speakers: [], text: "火锅" });
    assert.match(merged ?? "", /公共层说法/);
    assert.doesNotMatch(merged ?? "", /别群的私有说法/);
    // 只读：调用前后 doc 字段不变
    const privBefore = await open.harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, GROUP), ctx);
    await open.recallMemoryHint(conv.id, { speakers: [{ subject: "10001", name: "小明" }], text: "火锅" });
    assert.deepEqual(await open.harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, GROUP), ctx), privBefore);
  } finally {
    await open.close();
  }
});

test("装配层透传 memoryEmbedder：支持语义召回、故障 fail-open 且不刷新头部冻结快照", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = join(mkdtempSync(join(tmpdir(), "yg-fa-vec-")), "memory-vectors.json");
  let failEmbed = false;
  const stubEmbedder: EmbeddingClient = {
    modelId: "stub-v1",
    dimensions: 3,
    async embedTexts(texts) {
      if (failEmbed) throw new Error("embed boom");
      return texts.map((t) => (t.includes("钻井") || t.includes("石油") ? new Float32Array([1, 0, 0]) : new Float32Array([0, 1, 0])));
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };

  const { fish } = await boot({ memoryEmbedder: stubEmbedder, memoryVectorsPath: cachePath });
  const open = await fish;
  try {
    const conv = await open.group(GROUP);
    const snapBefore = await open.harness.snapshot(MemorySnapshotDoc, conv.id, ctx);

    await seed(open, {
      id: "p-sem-lore",
      patch: { lore: [{ keys: ["钻井"], text: "岚月挖煤梗", kind: "meme" }] },
      originChatKey: GROUP,
      at: 10,
    });
    assert.equal((await open.approveMemory("p-sem-lore", "私有")).status, "ok");

    // 字面不命中“钻井”，语义命中“石油”
    const semHint = await open.recallMemoryHint(conv.id, { speakers: [], text: "最近石油价格" }, { awaitWarm: true });
    assert.ok(semHint?.startsWith(MEMORY_RECALL_PREFIX), semHint);
    assert.match(semHint ?? "", /岚月挖煤梗/);

    // embedder 故障时 fail-open 仍返回字面命中（绕过冷却以独立验证 embedder 降级）
    failEmbed = true;
    const fallbackHint = await open.recallMemoryHint(conv.id, { speakers: [], text: "聊聊钻井" }, { awaitWarm: true, bypassCooldown: true });
    assert.match(fallbackHint ?? "", /岚月挖煤梗/);

    // 头部冻结快照未被改动
    assert.deepEqual(await open.harness.snapshot(MemorySnapshotDoc, conv.id, ctx), snapBefore);
  } finally {
    await open.close();
  }
});

test("同页 recallMemoryHint 冷却去重，compact 换页后清零且跨会话互不干扰", async () => {
  const { faux, fish } = await boot({ compact: { maxTokens: 100_000 } });
  const open = await fish;
  try {
    const convA = await open.group(GROUP);
    const convB = await open.group("qq:group:99");
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      pub.lore.push({ id: "l-cool", keys: ["火锅"], text: "公共火锅说法", kind: "word", at: 10, hits: 1 });
    }, ctx);

    // 会话 A 第 1 次召回命中，第 2 次在同页内冷却跳过
    const a1 = await open.recallMemoryHint(convA.id, { speakers: [], text: "吃火锅" });
    assert.match(a1 ?? "", /公共火锅说法/);
    const a2 = await open.recallMemoryHint(convA.id, { speakers: [], text: "吃火锅" });
    assert.equal(a2, undefined, "同会话相邻轮次相同条目应被冷却去重");

    // 会话 B 独立冷却，不受会话 A 影响
    const b1 = await open.recallMemoryHint(convB.id, { speakers: [], text: "吃火锅" });
    assert.match(b1 ?? "", /公共火锅说法/);

    // 会话 A 走真实 compact 换页（onAfterReset -> refreshMemorySnapshot -> 重置冷却）
    await chatRound(open, faux, convA, "今晚吃什么");
    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[],"mood":"闲聊"}')]);
    assert.equal((await open.compact(convA, true)).compacted, true);

    const aAfterCompact = await open.recallMemoryHint(convA.id, { speakers: [], text: "吃火锅" });
    assert.match(aAfterCompact ?? "", /公共火锅说法/, "compact 换页后冷却应清零");
  } finally {
    await open.close();
  }
});

test("recallPersonaLoreHint：群聊与私聊均按人格召回、私聊长期记忆仍 fail-closed、worker 隔离且重启预热生效", async () => {
  const promptDir = mkdtempSync(join(tmpdir(), "yg-fa-lore-prompt-"));
  cpSync(PROMPTS, promptDir, { recursive: true });
  writeFileSync(
    join(promptDir, "personas", "qwen", "lore.md"),
    "## 子代理小千千\nkeys: 小千千, 双形态\n随身 Q 版小分身，图在 personas/qwen-mini.png。\n",
  );
  const dbPath = join(mkdtempSync(join(tmpdir(), "yg-fa-lore-db-")), "fish.db");
  const DM = "qq:private:2928390812";

  let groupConvId: number;
  let dmConvId: number;
  const first = await (await boot({ dbPath, promptRoot: promptDir })).fish;
  try {
    const groupConv = await first.group(GROUP, undefined, "qwen");
    const dmConv = await first.group(DM, undefined, "qwen");
    const defaultConv = await first.group("qq:group:43", undefined, "默认");
    const workerConv = await first.group("worker:news", undefined, "qwen");
    groupConvId = groupConv.id;
    dmConvId = dmConv.id;

    // 往 qwen 公共记忆库写入一条，验证私聊长期记忆仍严格 fail-closed
    await first.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, "qwen", "qwen");
      pub.lore.push({ id: "l-qwen", keys: ["小千千"], text: "群里公共记忆", kind: "word", at: 10, hits: 1 });
    }, ctx);

    const groupHit = await first.recallPersonaLoreHint(groupConv.id, ["叫小千千出来玩"]);
    assert.ok(groupHit?.startsWith(PERSONA_LORE_PREFIX), groupHit);
    assert.match(groupHit ?? "", /personas\/qwen-mini\.png/);
    assert.equal(await first.recallPersonaLoreHint(groupConv.id, ["今天中午吃什么"]), undefined);

    const dmHit = await first.recallPersonaLoreHint(dmConv.id, ["聊聊小千千"]);
    assert.ok(dmHit?.startsWith(PERSONA_LORE_PREFIX), dmHit);
    assert.match(dmHit ?? "", /随身 Q 版小分身/);
    assert.equal(
      await first.recallMemoryHint(dmConv.id, { speakers: [], text: "小千千" }),
      undefined,
      "私聊长期记忆必须保持 fail-closed",
    );

    assert.equal(await first.recallPersonaLoreHint(defaultConv.id, ["小千千"]), undefined);
    assert.equal(await first.recallPersonaLoreHint(workerConv.id, ["小千千"]), undefined);
  } finally {
    await first.close();
  }

  // 重启恢复：不经 fish.group() 直接用旧 conv.id 调 recallPersonaLoreHint，应由 warmMemoryMappings 预热生效
  const reopened = await (await boot({ dbPath, promptRoot: promptDir })).fish;
  try {
    assert.match((await reopened.recallPersonaLoreHint(groupConvId, ["双形态"])) ?? "", /随身 Q 版小分身/);
    assert.match((await reopened.recallPersonaLoreHint(dmConvId, ["双形态"])) ?? "", /随身 Q 版小分身/);
    assert.equal(
      await reopened.recallMemoryHint(dmConvId, { speakers: [], text: "小千千" }),
      undefined,
      "重启后私聊长期记忆仍必须 fail-closed",
    );
  } finally {
    await reopened.close();
  }
});

test("recallPersonaLoreHint 复用 memoryEmbedder 语义兜底：显式缓存路径隔离、同 query 与 recallMemoryHint 共享一次嵌入且故障 fail-open", async () => {
  resetMemoryVectorCacheForTest();
  const tempRoot = mkdtempSync(join(tmpdir(), "yg-fa-lore-sem-"));
  const promptDir = join(tempRoot, "prompt");
  cpSync(PROMPTS, promptDir, { recursive: true });
  writeFileSync(
    join(promptDir, "personas", "qwen", "lore.md"),
    "## 子代理小千千\nkeys: 小千千, 双形态\n随身 Q 版小分身，擅长端茶倒水。\n",
  );
  const memoryVectorsPath = join(tempRoot, "memory-vectors.json");
  const personaLoreVectorsPath = join(tempRoot, "persona-lore-vectors.json");
  const DM = "qq:private:2928390812";

  const embedCalls: string[][] = [];
  let failEmbed = false;
  const memoryEmbedder: EmbeddingClient = {
    modelId: "stub-fish-lore-emb",
    dimensions: 3,
    async embedTexts(texts) {
      embedCalls.push([...texts]);
      if (failEmbed) throw new Error("embedder boom");
      return texts.map((t) => {
        if (t.includes("端茶倒水")) return new Float32Array([1, 0, 0]);
        if (t.includes("公共火锅")) return new Float32Array([0, 1, 0]);
        if (t.includes("共享语义查询")) return new Float32Array([0.85, 0.75, 0]);
        return new Float32Array([0, 0, 1]);
      });
    },
    async probe() {
      return { ok: true, dimensions: 3, latencyMs: 1 };
    },
  };

  // 1) 显式传入 personaLoreVectorsPath + memoryEmbedder
  const open = await (await boot({
    promptRoot: promptDir,
    memoryEmbedder,
    memoryVectorsPath,
    personaLoreVectorsPath,
  })).fish;

  try {
    const groupConv = await open.group(GROUP, undefined, "qwen");
    const dmConv = await open.group(DM, undefined, "qwen");
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, "qwen", "qwen");
      pub.lore.push({ id: "l-pot", keys: ["火锅暗号"], text: "公共火锅约饭暗号", kind: "word", at: 10, hits: 1 });
    }, ctx);

    // 1.1 群聊与私聊对未命中 keys: 的语义查询均返回 [人设参考]；私聊长期记忆仍 fail-closed
    const groupSem = await open.recallPersonaLoreHint(groupConv.id, ["随便聊聊"], {
      semanticText: "共享语义查询第一轮",
      awaitWarm: true,
    });
    assert.ok(groupSem?.startsWith(PERSONA_LORE_PREFIX));
    assert.match(groupSem ?? "", /随身 Q 版小分身/);

    const dmSem = await open.recallPersonaLoreHint(dmConv.id, ["随便聊聊"], {
      semanticText: "共享语义查询私聊",
      awaitWarm: true,
    });
    assert.ok(dmSem?.startsWith(PERSONA_LORE_PREFIX));
    assert.match(dmSem ?? "", /随身 Q 版小分身/);
    assert.equal(
      await open.recallMemoryHint(dmConv.id, { speakers: [], text: "x", semanticText: "共享语义查询私聊" }, { awaitWarm: true }),
      undefined,
      "私聊长期记忆必须保持 fail-closed",
    );

    // 1.2 先预热 memoryVectorsPath，再在群聊同轮 Promise.all 并发召回同一 sharedQuery，应共享 1 次 query 嵌入
    await open.recallMemoryHint(groupConv.id, { speakers: [], text: "x", semanticText: "预热条目" }, { awaitWarm: true });
    resetMemoryVectorCacheForTest();
    const callsBeforeShared = embedCalls.length;
    const sharedQuery = "共享语义查询同轮去重";
    const [memHint, loreHint] = await Promise.all([
      open.recallMemoryHint(groupConv.id, { speakers: [], text: "x", semanticText: sharedQuery }, { awaitWarm: true }),
      open.recallPersonaLoreHint(groupConv.id, ["x"], { semanticText: sharedQuery, awaitWarm: true }),
    ]);
    assert.match(memHint ?? "", /公共火锅约饭暗号/);
    assert.match(loreHint ?? "", /随身 Q 版小分身/);
    const queryCalls = embedCalls.slice(callsBeforeShared).filter((batch) => batch.length === 1 && batch[0] === sharedQuery);
    assert.equal(queryCalls.length, 1, `同轮相同 sharedQuery 只能嵌入 1 次，实际：${JSON.stringify(embedCalls.slice(callsBeforeShared))}`);

    // 1.3 embedder 故障时 fail-open 退回纯 keys: 规则命中，不抛错
    resetMemoryVectorCacheForTest();
    failEmbed = true;
    const ruleFallback = await open.recallPersonaLoreHint(groupConv.id, ["叫小千千出来"], {
      semanticText: "故障触发查询",
      awaitWarm: true,
    });
    assert.match(ruleFallback ?? "", /随身 Q 版小分身/);
    assert.equal(
      await open.recallPersonaLoreHint(groupConv.id, ["无关消息"], {
        semanticText: "故障触发查询",
        awaitWarm: true,
      }),
      undefined,
    );
  } finally {
    await open.close();
  }

  // 2) 未传 personaLoreVectorsPath 时即使传了 memoryEmbedder 也仅走纯规则且不触发语义嵌入
  resetMemoryVectorCacheForTest();
  failEmbed = false;
  const callsBeforeNoPath = embedCalls.length;
  const noPathFish = await (await boot({
    promptRoot: promptDir,
    memoryEmbedder,
    memoryVectorsPath,
  })).fish;
  try {
    const conv = await noPathFish.group("qq:group:99", undefined, "qwen");
    assert.equal(
      await noPathFish.recallPersonaLoreHint(conv.id, ["无关消息"], {
        semanticText: "共享语义查询无路径",
        awaitWarm: true,
      }),
      undefined,
    );
    assert.equal(embedCalls.length, callsBeforeNoPath, "未传 personaLoreVectorsPath 不应调用 embedder");
    assert.match((await noPathFish.recallPersonaLoreHint(conv.id, ["双形态"])) ?? "", /随身 Q 版小分身/);
  } finally {
    await noPathFish.close();
    resetMemoryVectorCacheForTest();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("install 只登记，build 才按顺序执行并合并返回值", async () => {
  const log: string[] = [];
  const state = await createFishAssembly({ seed: 1 })
    .install((s) => {
      log.push("a");
      assert.equal(s.seed, 1);
      return { a: "A" };
    })
    .install(async (s) => {
      log.push("b");
      assert.equal(s.a, "A");
      return { b: "B" };
    })
    .install((s) => {
      log.push("c");
      assert.equal(s.b, "B");
      return { c: "C" };
    })
    .build();

  assert.deepEqual(log, ["a", "b", "c"], "install 阶段不该执行，build 也没按顺序跑");
  assert.deepEqual(state, { seed: 1, a: "A", b: "B", c: "C" });
});

test("后一步可以覆盖前一步的同名字段（工具包装这类替换）", async () => {
  const state = await createFishAssembly({ tools: ["raw"] })
    .install(() => ({ tools: ["wrapped"] }))
    .build();
  assert.deepEqual(state.tools, ["wrapped"]);
});

test("某一步抛错会中止后续步骤并原样上抛", async () => {
  const log: string[] = [];
  await assert.rejects(
    () => createFishAssembly({})
      .install(() => {
        log.push("a");
        return { a: 1 };
      })
      .install(() => {
        log.push("b");
        throw new Error("boom");
      })
      .install(() => {
        log.push("never");
        return { c: 3 };
      })
      .build(),
    /boom/,
  );
  assert.deepEqual(log, ["a", "b"]);
});

test("base 不会被 installer 原地改写", async () => {
  const base = { seed: 1 };
  const state = await createFishAssembly(base)
    .install((s) => {
      (s as { seed: number }).seed = 99;
      return { added: true };
    })
    .build();
  assert.equal(base.seed, 1, "base 被原地改写了");
  assert.equal(state.seed, 99);
  assert.equal(state.added, true);
});

test("私聊会话创建与复用不写 MemorySnapshotDoc，且 section(memory) 与 recallMemoryHint 均返回 undefined", async () => {
  const PRIVATE = "qq:private:2928390812";
  const { fish } = await boot({});
  const open = await fish;
  try {
    // 预先写入同人格公共记忆与该私聊历史私有记忆，验证私聊绝不读取也不建快照
    await open.harness.commit(async (tx) => {
      const mem = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      mem.people["qq:10001"] = {
        subject: "qq:10001",
        names: ["小明"],
        facts: [{ id: "f-1", subject: "qq:10001", text: "爱吃火锅", at: Date.UTC(2026, 11, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 10,
      };
      mem.lore.push({ id: "l-1", keys: ["暗号"], text: "群里老梗", at: 10, kind: "word", hits: 1 });
      const privKey = privateMemoryKeyOf(PERSONA, PRIVATE);
      const priv = await tx.doc(MemoryPrivateDoc, privKey, privKey);
      priv.lore.push({ id: "pl-1", keys: ["私聊词"], text: "历史私聊记忆", at: 10, kind: "word", hits: 1 });
    }, ctx);

    const conv = await open.group(PRIVATE);
    const snap = await snapshotOf(open, conv.id);
    assert.equal(snap, undefined, "私聊会话创建不得写入 MemorySnapshotDoc");

    const hint = await open.recallMemoryHint(conv.id, {
      speakers: [{ subject: "qq:2928390812", name: "主人" }],
      text: "暗号 私聊词",
    });
    assert.equal(hint, undefined, "私聊 recallMemoryHint 必须返回 undefined");

    // 验证 extension 的 section("memory") 与 section("scene")
    const ext = makeFishExtension("fish", open.prompts.personas[PERSONA] ?? { body: open.prompts.persona }, {
      tools: [],
      prompts: open.prompts,
      manifests: [],
      memoryKeyOf: () => undefined,
      chatKeyOf: () => PRIVATE,
      engagementOf: () => "free",
    });
    const memSec = ext.sections.find((s) => s.key === "memory")!;
    const sceneSec = ext.sections.find((s) => s.key === "scene")!;
    const read = {
      snapshot: (doc: unknown, keyOrCtx?: unknown, maybeCtx?: unknown) =>
        maybeCtx === undefined
          ? open.harness.snapshot(doc as never, keyOrCtx as never)
          : open.harness.snapshot(doc as never, keyOrCtx as never, maybeCtx as never),
    };
    assert.equal(await memSec.render({ conversationId: conv.id, read } as never, ctx), undefined);
    const sceneText = await sceneSec.render({ conversationId: conv.id, read } as never, ctx);
    assert.ok(typeof sceneText === "string" && sceneText.length > 0, "私聊仍应正常注入 scenes/private.md");
  } finally {
    await open.close();
  }
});

test("旧库残留私聊 MemorySnapshotDoc 重启预热后 section(memory) 与 recallMemoryHint 仍严格返回 undefined", async () => {
  const PRIVATE = "qq:private:2928390812";
  const dir = mkdtempSync(join(tmpdir(), "yg-fa-priv-legacy-"));
  const dbPath = join(dir, "fish.db");
  let convId: number;
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(PRIVATE);
      convId = conv.id;
      await open.harness.commit(async (tx) => {
        const snap = await tx.doc(MemorySnapshotDoc, conv.id);
        snap.text = "残留私聊快照文本";
        snap.refreshedAt = 9999;
        snap.schema = 2;
      }, ctx);
    } finally {
      await open.close();
    }
  }
  {
    const { fish } = await boot({ dbPath });
    const open = await fish;
    try {
      const conv = await open.group(PRIVATE);
      assert.equal(conv.id, convId!);
      const hint = await open.recallMemoryHint(conv.id, {
        speakers: [{ subject: "qq:2928390812", name: "主人" }],
        text: "测试",
      });
      assert.equal(hint, undefined);

      // 即使 memoryKeyOf 误返回非空（模拟旧逻辑或兜底路径），section("memory") 也必须靠 chatKey 拦住私聊
      const ext = makeFishExtension("fish", open.prompts.personas[PERSONA] ?? { body: open.prompts.persona }, {
        tools: [],
        prompts: open.prompts,
        manifests: [],
        memoryKeyOf: () => PERSONA,
        chatKeyOf: () => PRIVATE,
        engagementOf: () => "free",
      });
      const memSec = ext.sections.find((s) => s.key === "memory")!;
      const read = {
        snapshot: (doc: unknown, keyOrCtx?: unknown, maybeCtx?: unknown) =>
          maybeCtx === undefined
            ? open.harness.snapshot(doc as never, keyOrCtx as never)
            : open.harness.snapshot(doc as never, keyOrCtx as never, maybeCtx as never),
      };
      assert.equal(await memSec.render({ conversationId: conv.id, read } as never, ctx), undefined);
    } finally {
      await open.close();
    }
  }
});

test("私聊会话触发 compact 换页：handoff 正常成功，但不抽取记忆且不写 pending/private/snapshot", async () => {
  const PRIVATE = "qq:private:2928390812";
  const { faux, fish } = await boot({ compact: { maxTokens: 1 } });
  const open = await fish;
  try {
    const conv = await open.group(PRIVATE);
    await chatRound(open, faux, conv, "我平时特别喜欢喝冰美式");
    // 只提供 1 次响应给 handoff；如果误触发记忆抽取，第二次调用会耗尽响应或写入 pending
    const beforeCalls = faux.state.callCount;
    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[{"quote":"在的","status":"open"}],"mood":"私聊"}')]);
    const done = await open.compact(conv, true);
    assert.equal(done.compacted, true, JSON.stringify(done));
    assert.equal(done.fallback, undefined, "私聊 handoff 应正常完成");
    assert.equal(faux.state.callCount - beforeCalls, 1, "私聊换页只能调用 1 次 handoff，不得触发记忆抽取");

    const pending = await open.harness.snapshot(MemoryPendingDoc, PERSONA, ctx);
    assert.equal(pending?.entries.length ?? 0, 0, "私聊换页不得写入 MemoryPendingDoc");
    const priv = await open.harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, PRIVATE), ctx);
    assert.equal(priv, undefined, "私聊换页不得写入 MemoryPrivateDoc");
    const snap = await snapshotOf(open, conv.id);
    assert.equal(snap, undefined, "私聊换页不得写入 MemorySnapshotDoc");
  } finally {
    await open.close();
  }
});

test("section(memory) 阻断 worker:* 即使库里残留快照，且拒绝未迁移的旧 schema 群快照", async () => {
  const { fish } = await boot({});
  const open = await fish;
  try {
    // 1. worker:* 会话即使库里存在 schema=2 快照，section(memory) 也必须返回 undefined
    const workerConv = await open.group("worker:bg-job");
    await open.harness.commit(async (tx) => {
      const snap = await tx.doc(MemorySnapshotDoc, workerConv.id);
      snap.text = "不应泄露给 worker 的记忆";
      snap.refreshedAt = 1000;
      snap.schema = 2;
    }, ctx);
    assert.equal(await renderMemorySection(open, workerConv.id), undefined, "worker:* 会话即使有快照也不得注入");

    // 2. 群会话存在旧版无 schema 或 schema=1 的快照（如旧 /评 评价），未经迁移前 section(memory) 返回 undefined
    const groupConv = await open.group(GROUP);
    await open.harness.commit(async (tx) => {
      const snap = await tx.doc(MemorySnapshotDoc, groupConv.id);
      snap.text = "旧版 /评 评价残留文本";
      snap.refreshedAt = 1000;
      snap.schema = undefined;
    }, ctx);
    assert.equal(await renderMemorySection(open, groupConv.id), undefined, "无 schema 的旧版群快照不得泄漏");

    await open.harness.commit(async (tx) => {
      const snap = await tx.doc(MemorySnapshotDoc, groupConv.id);
      snap.text = "旧版 schema=1 评价残留文本";
      snap.refreshedAt = 1000;
      snap.schema = 1;
    }, ctx);
    assert.equal(await renderMemorySection(open, groupConv.id), undefined, "schema=1 的旧版群快照不得泄漏");
  } finally {
    await open.close();
  }
});
