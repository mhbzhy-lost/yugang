
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import {
  applyPatch,
  emptyMemory,
  emptyPendingMemory,
  fingerprintPatch,
  publicizePatch,
  reconcileExtractedPatch,
  replacePendingItem,
  splitPendingPatch,
  type MemoryPatch,
  type MemoryState,
  type PendingMemoryState,
} from "../src/memory/index.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { buildCardEmbedText, buildLoreEmbedText, resetMemoryVectorCacheForTest } from "../src/memory/vectors.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";
import { splitMemoryWriteTargets } from "../src/fish/compactor.ts";
import { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function makeFact(id: string, subject: string, text: string, at = 1_700_000_000_000) {
  return { id, subject, text, at, source: "stated" as const, hits: 0 };
}

async function boot(options: { memoryEmbedder?: EmbeddingClient; memoryVectorsPath?: string } = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    compact: { maxTokens: 1 },
    emit: () => {},
    react: () => {},
    ...(options.memoryEmbedder ? { memoryEmbedder: options.memoryEmbedder } : {}),
    ...(options.memoryVectorsPath ? { memoryVectorsPath: options.memoryVectorsPath } : {}),
  });
  return { faux, open };
}

type FishOpen = Awaited<ReturnType<typeof boot>>["open"];

/**
 * durable 的 doc token / draft 在 strict 下是 JsonObject 宽类型；测试侧统一收口成具体状态类型，
 * 避免新增 strict 债务（棘轮只减不增）。
 */
async function snapshotDoc<T>(open: FishOpen, token: unknown, key: unknown): Promise<T | undefined> {
  const harness = open.harness as unknown as {
    snapshot(token: unknown, key: unknown, context: unknown): Promise<unknown>;
  };
  return (await harness.snapshot(token, key, ctx)) as T | undefined;
}

async function commitDocs(open: FishOpen, mutate: (doc: <T>(token: unknown, key: string) => Promise<T>) => Promise<void>): Promise<void> {
  const harness = open.harness as unknown as {
    commit(
      fn: (tx: { doc(token: unknown, key: string, seed?: string): Promise<unknown> }) => Promise<void>,
      context: unknown,
    ): Promise<void>;
  };
  await harness.commit(async (tx) => {
    await mutate(<T>(token: unknown, key: string) => tx.doc(token, key, key) as Promise<T>);
  }, ctx);
}

/** 跑一轮群友入站 + 鱼回复（消费 2 个 faux 响应）。 */
async function runInboundTurn(
  open: Awaited<ReturnType<typeof boot>>["open"],
  faux: Awaited<ReturnType<typeof boot>>["faux"],
  chatKey: string,
  text: string,
): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["记下了"] }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("好了"),
  ]);
  const conv = await open.group(chatKey);
  await (
    await conv.submit(
      {
        type: "input",
        content: `> 消息起始\n[m:1] 小明(1001): ${text}\n> 消息结束`,
        entry: { kind: "fish.inbound", data: { chatKey, userId: "1001", nickname: "小明", text } },
      },
      ctx,
    )
  ).wait(ctx);
  return;
}

function fakeEmbedder(calls: string[][]): EmbeddingClient {
  return {
    modelId: "test-emb-v1",
    dimensions: 3,
    async embedTexts(texts) {
      calls.push([...texts]);
      return texts.map((t) => {
        let h = 0;
        for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 997;
        return new Float32Array([1, h / 1000, 0]);
      });
    },
    async probe() {
      return { ok: true, dimensions: 3, latencyMs: 1 };
    },
  };
}

test("auto_apply_lore_update_merges_keys_and_updates_text: applyPatch 支持 loreUpdates 合并 keys 与更新 text", () => {
  const before: MemoryState = {
    ...emptyMemory(),
    lore: [{ id: "l-1", keys: ["崩铁"], text: "旧释义", kind: "word", at: 1, hits: 2 }],
  };
  const after = applyPatch(
    before,
    { loreUpdates: [{ id: "l-1", keys: ["崩铁", "星铁"], text: "新释义（2026-12）" }] },
    100,
  );
  assert.equal(after.lore.length, 1);
  assert.deepEqual(after.lore[0]?.keys, ["崩铁", "星铁"]);
  assert.equal(after.lore[0]?.text, "新释义（2026-12）");
  assert.equal(after.lore[0]?.hits, 3);
});

test("auto_apply_publicize_lore_updates_keeps_three_key_protocol: publicizePatch 保持三键协议并正确还原 loreUpdates", async () => {
  let capturedPrompt = "";
  const outcome = await publicizePatch(
    {
      loreUpdates: [{ id: "l-1", keys: ["崩铁", "星铁"], text: "张三群里叫崩坏星穹铁道" }],
    },
    {
      template: "PATCH:\n{{patch}}",
      complete: async (prompt) => {
        capturedPrompt = prompt;
        const parsed = JSON.parse(prompt.replace(/^PATCH:\n/, "")) as Record<string, unknown>;
        assert.deepEqual(Object.keys(parsed).sort(), ["cards", "lore", "people"], "送给模型的 JSON 必须保持三键协议");
        return JSON.stringify({
          people: [],
          lore: [{ keys: ["崩铁", "星铁"], text: "崩坏：星穹铁道简称" }],
          cards: [],
        });
      },
    },
  );
  assert.equal(outcome.status, "ok");
  assert.ok(capturedPrompt.includes("崩坏星穹铁道"));
  assert.equal(outcome.patch.loreUpdates?.length, 1);
  assert.equal(outcome.patch.loreUpdates?.[0]?.id, "l-1");
  assert.equal(outcome.patch.loreUpdates?.[0]?.text, "崩坏：星穹铁道简称");
  assert.equal(outcome.patch.lore, undefined);
});

test("auto_apply_replace_pending_item_handles_legacy_and_fingerprint: replacePendingItem 支持旧无 items 条目与指纹乐观锁", () => {
  const oldPatch: MemoryPatch = {
    people: [{ subject: "qq:1001", facts: [{ text: "在学 Rust", source: "stated" }] }],
  };
  // 模拟存量无 items 字段的旧条目
  const pending: PendingMemoryState = {
    version: 1,
    entries: [{ id: "p-legacy", originChatKey: "qq:group:100", at: 1, patch: oldPatch }],
  };
  const derivedItems = splitPendingPatch("p-legacy", oldPatch);
  const fp = fingerprintPatch(derivedItems[0]!.patch);

  // 指纹不匹配应返回 false
  const mismatch = replacePendingItem(pending, {
    entryId: "p-legacy",
    itemId: "p-legacy#01",
    expectedFingerprint: "bad-fp",
    patch: { people: [{ subject: "qq:1001", facts: [{ text: "在学 Rust 和 Go", source: "stated" }] }] },
  });
  assert.equal(mismatch, false);

  // 指纹匹配应原地替换并同步更新 entry.patch
  const ok = replacePendingItem(pending, {
    entryId: "p-legacy",
    itemId: "p-legacy#01",
    expectedFingerprint: fp,
    patch: { people: [{ subject: "qq:1001", facts: [{ text: "在学 Rust 和 Go", source: "stated" }] }] },
  });
  assert.equal(ok, true);
  assert.equal(pending.entries.length, 1);
  assert.equal(pending.entries[0]?.items?.[0]?.patch.people?.[0]?.facts?.[0]?.text, "在学 Rust 和 Go");
  assert.equal(pending.entries[0]?.patch.people?.[0]?.facts?.[0]?.text, "在学 Rust 和 Go");
});

test("auto_apply_pending_lore_replacement_keeps_target_kind: 待审 lore 原地更新沿用目标既有分类而非候选 kind", async () => {
  const chatKey = "qq:group:103";
  const pendingPatch: MemoryPatch = { lore: [{ keys: ["崩铁"], text: "旧释义", kind: "meme" }] };
  const plan = await reconcileExtractedPatch(
    { lore: [{ keys: ["崩铁", "星铁"], text: "新释义", kind: "word" }] },
    {
      publicState: emptyMemory(),
      privateState: emptyMemory(),
      pendingEntries: [{ id: "p-lore", patch: pendingPatch, items: splitPendingPatch("p-lore", pendingPatch), originChatKey: chatKey, at: 1 }],
      originChatKey: chatKey,
    },
    {
      template: "{{pairs}}",
      complete: async () => JSON.stringify({ decisions: [{ pairId: "pair-1", verdict: "UPDATE", targetId: "p-lore#01" }] }),
    },
  );
  assert.equal(plan.pendingReplacements.length, 1);
  assert.equal(plan.pendingReplacements[0]?.itemId, "p-lore#01");
  assert.deepEqual(plan.pendingReplacements[0]?.patch.lore, [{ keys: ["崩铁", "星铁"], text: "新释义", kind: "meme" }]);
  assert.equal(plan.autoPublic.loreUpdates, undefined);
  assert.equal(plan.pendingAdd.lore, undefined);
});

test("auto_apply_split_targets_private_direct_and_public_pending: 有私有层时私有直入、公有全转待审", () => {
  const autoPrivate: MemoryPatch = { supersede: [{ subject: "qq:1001", ids: ["f-aaaaaaaaaaaa"] }], people: [{ subject: "qq:1001", facts: [{ text: "改学 Go 了", source: "stated", supersedes: "f-aaaaaaaaaaaa" }] }] };
  const autoPublic: MemoryPatch = { loreUpdates: [{ id: "l-1", keys: ["崩铁"], text: "新释义" }] };
  const pendingAdd: MemoryPatch = { people: [{ subject: "qq:1001", facts: [{ text: "养了一只橘猫", source: "stated" }] }] };
  const fallbackAdds: MemoryPatch[] = [{ lore: [{ keys: ["星铁"], text: "回退条目", kind: "rule" }] }];
  const pendingFallback: MemoryPatch[] = [{ cards: [{ text: "待审替换失败退回", importance: 3, keys: ["退回"], subjects: [] }] }];

  const withPrivate = splitMemoryWriteTargets({
    autoPrivate,
    autoPublic,
    pendingAdd,
    fallbackAdds,
    pendingFallback,
    hasPrivate: true,
  });
  // 私有层：autoPrivate + pendingAdd + fallbackAdds + pendingFallback 全部直入（字段全保留）
  assert.equal(withPrivate.privatePatch.people?.length, 2);
  assert.equal(withPrivate.privatePatch.supersede?.length, 1);
  assert.equal(withPrivate.privatePatch.lore?.length, 1);
  assert.equal(withPrivate.privatePatch.cards?.length, 1);
  // 公有层：只进待审
  assert.equal(withPrivate.pendingPatch.loreUpdates?.length, 1);
  assert.equal(withPrivate.pendingPatch.people, undefined);
  assert.equal(withPrivate.pendingPatch.supersede, undefined);
});

test("auto_apply_split_targets_fail_closed_without_private: 无私有层时一切退回待审、私有 patch 为空", () => {
  const targets = splitMemoryWriteTargets({
    autoPrivate: { supersede: [{ subject: "qq:1001", ids: ["f-aaaaaaaaaaaa"] }] },
    autoPublic: { loreUpdates: [{ id: "l-1", keys: ["崩铁"], text: "新释义" }] },
    pendingAdd: { people: [{ subject: "qq:1001", facts: [{ text: "养了一只橘猫", source: "stated" }] }] },
    fallbackAdds: [{ lore: [{ keys: ["星铁"], text: "回退条目", kind: "rule" }] }],
    pendingFallback: [],
    hasPrivate: false,
  });
  assert.deepEqual(targets.privatePatch, {}, "无私有层时绝不产生私有写入");
  assert.equal(targets.pendingPatch.people?.length, 1);
  assert.equal(targets.pendingPatch.loreUpdates?.length, 1);
  assert.equal(targets.pendingPatch.supersede?.length, 1);
  assert.equal(targets.pendingPatch.lore?.length, 1);
});

test("auto_apply_end_to_end_private_direct_public_pending: 端到端私有直入、公有文本更新转待审", async () => {
  const chatKey = "qq:group:100";
  const { faux, open } = await boot();
  try {
    const privKey = privateMemoryKeyOf("默认", chatKey);

    // 预置私有记忆（f-priv1 待替代、f-priv2 待淘汰）与公共记忆（f-pub1 待替代）
    await commitDocs(open, async (doc) => {
      const priv = await doc<MemoryState>(MemoryPrivateDoc, privKey);
      priv.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [
          makeFact("f-priv11111111", "qq:1001", "在学 Rust"),
          makeFact("f-priv22222222", "qq:1001", "在玩机械动力"),
        ],
        catchphrases: [],
        updatedAt: 1,
      };
      const pub = await doc<MemoryState>(MemoryDoc, "默认");
      pub.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [makeFact("f-pub111111111", "qq:1001", "住在杭州")],
        catchphrases: [],
        updatedAt: 1,
      };
    });

    await runInboundTurn(open, faux, chatKey, "我改学 Go 了，早不玩机械动力了，现在搬去上海了，还养了一只橘猫");

    // 换页零 LLM，仅异步记忆抽取链消费响应：只有 1 次抽取（公有层不再自动脱敏落库）
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [
            { action: "ADD", type: "fact", subject: "qq:1001", text: "养了一只橘猫", source: "stated", confidence: "high" },
            { action: "SUPERSEDE", type: "fact", factId: "f-priv11111111", text: "改学 Go 了", source: "stated", confidence: "high" },
            { action: "EXPIRE", type: "fact", factId: "f-priv22222222", quote: "早不玩机械动力了", confidence: "high" },
            { action: "SUPERSEDE", type: "fact", factId: "f-pub111111111", text: "搬去上海了", source: "stated", confidence: "high" },
          ],
          skipped: 0,
        }),
      ),
    ]);

    const conv = await open.group(chatKey);
    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);
    await open.drainCompactionExtracts();

    // 1. 私有库：SUPERSEDE / EXPIRE / 纯新 ADD 全部直入
    const privAfter = await snapshotDoc<MemoryState>(open, MemoryPrivateDoc, privKey);
    const privFacts = privAfter?.people["qq:1001"]?.facts ?? [];
    const oldRust = privFacts.find((f) => f.id === "f-priv11111111");
    const newGo = privFacts.find((f) => f.text === "改学 Go 了");
    const oldCreate = privFacts.find((f) => f.id === "f-priv22222222");
    assert.ok(oldRust?.invalidAt !== undefined, "私有旧事实应自动置失效");
    assert.ok(newGo, "私有新替代事实应自动落库");
    assert.equal(oldRust?.supersededBy, newGo?.id, "supersededBy 应精确指向新替代事实");
    assert.ok(oldCreate?.invalidAt !== undefined, "私有 EXPIRE 应自动置失效");
    assert.equal(oldCreate?.expiredReason, "早不玩机械动力了");
    assert.ok(privFacts.some((f) => f.text === "养了一只橘猫"), "纯新 ADD 应默认直入人格私有库");

    // 2. 公共库绝不被自动改写文本（只推进 lastExtractAt）
    const pubAfter = await snapshotDoc<MemoryState>(open, MemoryDoc, "默认");
    const pubFacts = pubAfter?.people["qq:1001"]?.facts ?? [];
    const oldHz = pubFacts.find((f) => f.id === "f-pub111111111");
    assert.equal(oldHz?.invalidAt, undefined, "公共旧条不得被自动置失效");
    assert.equal(pubFacts.some((f) => f.text === "搬去上海了"), false, "公共文本更新不得自动落库");
    assert.ok((pubAfter?.lastExtractAt ?? 0) > 0, "公共层仍推进 lastExtractAt");

    // 3. 公有更新统一转入待审队列
    const pendingAfter = await snapshotDoc<PendingMemoryState>(open, MemoryPendingDoc, "默认");
    assert.equal(pendingAfter?.entries.length, 1);
    const entry = pendingAfter!.entries[0]!;
    assert.equal(entry.items?.length, 1);
    assert.equal(entry.items?.[0]?.patch.people?.[0]?.facts?.[0]?.text, "搬去上海了");
    assert.equal(entry.items?.[0]?.patch.supersede?.[0]?.ids?.[0], "f-pub111111111");
  } finally {
    await open.close();
  }
});

test("auto_apply_toctou_deleted_private_target_falls_back_to_private_add: 事务外窗口私有目标被删时降级为私有新增且沿用原分类", async () => {
  const chatKey = "qq:group:104";
  const { faux, open } = await boot();
  try {
    const privKey = privateMemoryKeyOf("默认", chatKey);
    await commitDocs(open, async (doc) => {
      const priv = await doc<MemoryState>(MemoryPrivateDoc, privKey);
      priv.lore.push({ id: "l-privdel111111", keys: ["崩铁"], text: "旧释义", kind: "rule", at: 1, hits: 0 });
    });

    await runInboundTurn(open, faux, chatKey, "崩铁现在叫星穹铁道");

    // 1) 抽取；2) 撞车裁判（裁判期间并发删除私有目标 lore，制造 TOCTOU 窗口）
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [{ action: "ADD", type: "lore", keys: ["崩铁", "星铁"], text: "星穹铁道的俗称", kind: "word", confidence: "high" }],
          skipped: 0,
        }),
      ),
      async () => {
        await commitDocs(open, async (doc) => {
          const priv = await doc<MemoryState>(MemoryPrivateDoc, privKey);
          priv.lore = [];
        });
        return fauxAssistantMessage(JSON.stringify({ decisions: [{ pairId: "pair-1", verdict: "UPDATE", targetId: "l-privdel111111" }] }));
      },
    ]);

    const conv = await open.group(chatKey);
    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);
    await open.drainCompactionExtracts();

    const privAfter = await snapshotDoc<MemoryState>(open, MemoryPrivateDoc, privKey);
    assert.equal(privAfter?.lore.length, 1, "目标已删时降级为私有新增，不复活旧 id");
    assert.deepEqual(privAfter?.lore[0]?.keys, ["崩铁", "星铁"]);
    assert.equal(privAfter?.lore[0]?.text, "星穹铁道的俗称");
    assert.equal(privAfter?.lore[0]?.kind, "rule", "沿用目标既有分类");
    const pendingAfter = await snapshotDoc<PendingMemoryState>(open, MemoryPendingDoc, "默认");
    assert.equal(pendingAfter?.entries.length ?? 0, 0, "私有回退不再进待审");
  } finally {
    await open.close();
  }
});

test("auto_apply_pending_replacement_failure_merges_into_private: 待审原地替换失败时并入私有直入而非丢弃", async () => {
  const chatKey = "qq:group:105";
  const { faux, open } = await boot();
  try {
    const privKey = privateMemoryKeyOf("默认", chatKey);
    const pendingPatch: MemoryPatch = { lore: [{ keys: ["崩铁"], text: "旧释义", kind: "meme" }] };
    await commitDocs(open, async (doc) => {
      const pending = await doc<PendingMemoryState>(MemoryPendingDoc, "默认");
      pending.entries.push({
        id: "p-lore",
        originChatKey: chatKey,
        at: 1,
        patch: pendingPatch,
        items: splitPendingPatch("p-lore", pendingPatch),
      });
    });

    await runInboundTurn(open, faux, chatKey, "崩铁现在叫星穹铁道");

    // 裁判期间并发篡改待审条目，使原地替换的指纹乐观锁失败
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [{ action: "ADD", type: "lore", keys: ["崩铁", "星铁"], text: "星穹铁道的俗称", kind: "word", confidence: "high" }],
          skipped: 0,
        }),
      ),
      async () => {
        await commitDocs(open, async (doc) => {
          const pending = await doc<PendingMemoryState>(MemoryPendingDoc, "默认");
          pending.entries[0]!.items![0]!.patch = { lore: [{ keys: ["崩铁"], text: "被并发改过", kind: "meme" }] };
        });
        return fauxAssistantMessage(JSON.stringify({ decisions: [{ pairId: "pair-1", verdict: "UPDATE", targetId: "p-lore#01" }] }));
      },
    ]);

    const conv = await open.group(chatKey);
    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);
    await open.drainCompactionExtracts();

    const privAfter = await snapshotDoc<MemoryState>(open, MemoryPrivateDoc, privKey);
    assert.equal(privAfter?.lore.length, 1, "替换失败的候选应并入私有直入");
    assert.equal(privAfter?.lore[0]?.text, "星穹铁道的俗称");
    assert.equal(privAfter?.lore[0]?.kind, "meme", "沿用待审目标既有分类");

    const pendingAfter = await snapshotDoc<PendingMemoryState>(open, MemoryPendingDoc, "默认");
    assert.equal(pendingAfter?.entries.length, 1);
    assert.equal(pendingAfter?.entries[0]?.items?.[0]?.patch.lore?.[0]?.text, "被并发改过", "待审条目不被覆盖");
  } finally {
    await open.close();
  }
});

test("auto_apply_warms_vectors_on_private_ingest: 私有库落库后立即算向量（入库即算向量）", async () => {
  resetMemoryVectorCacheForTest();
  const chatKey = "qq:group:106";
  const dir = mkdtempSync(join(tmpdir(), "yg-vec-"));
  const cachePath = join(dir, "memory-vectors.json");
  const calls: string[][] = [];
  const { faux, open } = await boot({ memoryEmbedder: fakeEmbedder(calls), memoryVectorsPath: cachePath });
  try {
    const privKey = privateMemoryKeyOf("默认", chatKey);
    await runInboundTurn(open, faux, chatKey, "崩铁是崩坏星穹铁道的简称，上次看图失败被群友笑了");

    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [
            { action: "ADD", type: "lore", keys: ["崩铁"], text: "崩坏：星穹铁道的简称", kind: "word", confidence: "high" },
            {
              action: "ADD",
              type: "card",
              text: "上次看图连续失败被群友笑，后来查出是视觉 provider 没注册。",
              importance: 4,
              keys: ["看图失败"],
              subjects: ["qq:1001"],
              confidence: "high",
            },
          ],
          skipped: 0,
        }),
      ),
    ]);

    const conv = await open.group(chatKey);
    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);
    await open.drainCompactionExtracts();

    const privAfter = await snapshotDoc<MemoryState>(open, MemoryPrivateDoc, privKey);
    assert.equal(privAfter?.lore.length, 1);
    assert.equal(privAfter?.cards.length, 1);

    // 事务提交后已同步算好向量：embedder 被调用过且覆盖 lore 与 card 的嵌入文本
    const flat = calls.flat();
    const loreText = buildLoreEmbedText(privAfter!.lore[0]!);
    const cardText = buildCardEmbedText(privAfter!.cards[0]!);
    assert.ok(flat.some((text) => text === loreText), "应已嵌入 lore 文本");
    assert.ok(flat.some((text) => text === cardText), "应已嵌入 card 文本");
    assert.ok(existsSync(cachePath), "向量缓存应已落盘");
  } finally {
    await open.close();
  }
});
