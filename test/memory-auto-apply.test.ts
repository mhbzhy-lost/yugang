import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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
import { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function makeFact(id: string, subject: string, text: string, at = 1_700_000_000_000) {
  return { id, subject, text, at, source: "stated" as const, hits: 0 };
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

test("auto_apply_end_to_end_private_auto_and_public_fail_closed: 端到端仅纯新进待审，私有自动更，公共脱敏失败 fail closed", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chatKey = "qq:group:100";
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
  });
  try {
    const conv = await open.group(chatKey);
    const privKey = privateMemoryKeyOf("默认", chatKey);

    // 预置私有记忆（f-priv1 待替代、f-priv2 待淘汰）与公共记忆（f-pub1 待替代，脱敏将故意失败）
    await open.harness.commit(async (tx) => {
      const priv = await tx.doc(MemoryPrivateDoc, privKey, privKey);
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
      const pub = await tx.doc(MemoryDoc, "默认", "默认");
      pub.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [makeFact("f-pub111111111", "qq:1001", "住在杭州")],
        catchphrases: [],
        updatedAt: 1,
      };
    }, ctx);

    // 写入一条群友原话（用于 EXPIRE 逐字校验）与鱼的回复
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["记下了"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好了"),
    ]);
    await (
      await conv.submit(
        {
          type: "input",
          content: "> 消息起始\n[m:1] 小明(1001): 我改学 Go 了，早不玩机械动力了，现在搬去上海了，还养了一只橘猫\n> 消息结束",
          entry: {
            kind: "fish.inbound",
            data: {
              chatKey,
              userId: "1001",
              nickname: "小明",
              text: "我改学 Go 了，早不玩机械动力了，现在搬去上海了，还养了一只橘猫",
            },
          },
        },
        ctx,
      )
    ).wait(ctx);

    // 换页响应顺序：1) 剖面摘要；2) 记忆抽取；3) 公共层脱敏（故意返回非 JSON 触发 fail closed）
    faux.setResponses([
      fauxAssistantMessage('{"threads":[],"promises":[{"quote":"记下了","status":"open"}],"mood":"闲聊"}'),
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
      fauxAssistantMessage("NOT_JSON_PUBLICIZE_FAIL"),
    ]);

    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);

    // 1. 私有库自动完成 SUPERSEDE 与 EXPIRE
    const privAfter = await open.harness.snapshot(MemoryPrivateDoc, privKey, ctx);
    const privFacts = privAfter?.people["qq:1001"]?.facts ?? [];
    const oldRust = privFacts.find((f) => f.id === "f-priv11111111");
    const newGo = privFacts.find((f) => f.text === "改学 Go 了");
    const oldCreate = privFacts.find((f) => f.id === "f-priv22222222");
    assert.ok(oldRust?.invalidAt !== undefined, "私有旧事实应自动置失效");
    assert.ok(newGo, "私有新替代事实应自动落库");
    assert.equal(oldRust?.supersededBy, newGo?.id, "supersededBy 应精确指向新替代事实");
    assert.ok(oldCreate?.invalidAt !== undefined, "私有 EXPIRE 应自动置失效");
    assert.equal(oldCreate?.expiredReason, "早不玩机械动力了");
    assert.equal(privFacts.some((f) => f.text === "养了一只橘猫"), false, "纯新 ADD 绝不能越闸进私有库");

    // 2. 公共库因脱敏失败 fail closed：旧条保持有效、未脱敏新文本不落公共库
    const pubAfter = await open.harness.snapshot(MemoryDoc, "默认", ctx);
    const pubFacts = pubAfter?.people["qq:1001"]?.facts ?? [];
    const oldHz = pubFacts.find((f) => f.id === "f-pub111111111");
    assert.equal(oldHz?.invalidAt, undefined, "脱敏失败时公共旧条不得被置失效");
    assert.equal(pubFacts.some((f) => f.text === "搬去上海了"), false, "脱敏失败时未脱敏文本不得落公共库");

    // 3. 待审队列仅保留那 1 条纯新 ADD，且 signals 不虚报已自动消化的 conflict
    const pendingAfter = await open.harness.snapshot(MemoryPendingDoc, "默认", ctx);
    assert.equal(pendingAfter?.entries.length, 1);
    const entry = pendingAfter!.entries[0]!;
    assert.equal(entry.items?.length, 1);
    assert.equal(entry.items?.[0]?.patch.people?.[0]?.facts?.[0]?.text, "养了一只橘猫");
    assert.equal(entry.signals?.conflict ?? 0, 0);
  } finally {
    await open.close();
  }
});

test("auto_apply_toctou_deleted_target_falls_back_to_pending: 事务外窗口目标被删时退回待审不复活正式库", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chatKey = "qq:group:101";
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
  });
  try {
    const conv = await open.group(chatKey);
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, "默认", "默认");
      pub.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [makeFact("f-pubdel111111", "qq:1001", "住在杭州")],
        catchphrases: [],
        updatedAt: 1,
      };
    }, ctx);

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["记下了"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好了"),
    ]);
    await (
      await conv.submit(
        {
          type: "input",
          content: "> 消息起始\n[m:1] 小明(1001): 搬去上海了\n> 消息结束",
          entry: { kind: "fish.inbound", data: { chatKey, userId: "1001", nickname: "小明", text: "搬去上海了" } },
        },
        ctx,
      )
    ).wait(ctx);

    // 脱敏阶段（事务外）并发删除公共库中的 f-pubdel111111
    faux.setResponses([
      fauxAssistantMessage('{"threads":[],"promises":[{"quote":"记下了","status":"open"}],"mood":"闲聊"}'),
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [{ action: "SUPERSEDE", type: "fact", factId: "f-pubdel111111", text: "搬去上海了", source: "stated", confidence: "high" }],
          skipped: 0,
        }),
      ),
      () => {
        // 触发并发删除（在 publicize 返回前删掉旧条）
        void open.harness.commit(async (tx) => {
          const pub = await tx.doc(MemoryDoc, "默认", "默认");
          delete pub.people["qq:1001"];
        }, ctx);
        return fauxAssistantMessage(JSON.stringify({ people: [{ subject: "qq:1001", facts: ["搬去上海了"] }], lore: [], cards: [] }));
      },
    ]);

    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);

    // 公共库不应复活「搬去上海了」，而是退回待审队列
    const pubAfter = await open.harness.snapshot(MemoryDoc, "默认", ctx);
    assert.equal(pubAfter?.people["qq:1001"], undefined, "旧条已被删，新替代事实不得直接复活进公共库");
    const pendingAfter = await open.harness.snapshot(MemoryPendingDoc, "默认", ctx);
    assert.equal(pendingAfter?.entries.length, 1);
    assert.equal(pendingAfter?.entries[0]?.items?.[0]?.patch.people?.[0]?.facts?.[0]?.text, "搬去上海了");
  } finally {
    await open.close();
  }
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

test("auto_apply_toctou_deleted_lore_fallback_keeps_kind: lore 更新目标被并发删除退回待审时保留原分类", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chatKey = "qq:group:104";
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
  });
  try {
    const conv = await open.group(chatKey);
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, "默认", "默认");
      pub.lore.push({ id: "l-pubdel1111111", keys: ["崩铁"], text: "旧释义", kind: "rule", at: 1, hits: 0 });
    }, ctx);

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["记下了"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好了"),
    ]);
    await (
      await conv.submit(
        {
          type: "input",
          content: "> 消息起始\n[m:1] 小明(1001): 崩铁现在叫星穹铁道\n> 消息结束",
          entry: { kind: "fish.inbound", data: { chatKey, userId: "1001", nickname: "小明", text: "崩铁现在叫星穹铁道" } },
        },
        ctx,
      )
    ).wait(ctx);

    // 换页响应顺序：1) 剖面摘要；2) 记忆抽取（lore 候选与既有 lore key 重叠）；3) 撞车裁判判 UPDATE；
    // 4) 公共层脱敏（期间并发删除目标 lore，制造 TOCTOU 窗口）
    faux.setResponses([
      fauxAssistantMessage('{"threads":[],"promises":[{"quote":"记下了","status":"open"}],"mood":"闲聊"}'),
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [{ action: "ADD", type: "lore", keys: ["崩铁", "星铁"], text: "星穹铁道的俗称", kind: "word", confidence: "high" }],
          skipped: 0,
        }),
      ),
      fauxAssistantMessage(JSON.stringify({ decisions: [{ pairId: "pair-1", verdict: "UPDATE", targetId: "l-pubdel1111111" }] })),
      () => {
        void open.harness.commit(async (tx) => {
          const pub = await tx.doc(MemoryDoc, "默认", "默认");
          pub.lore = [];
        }, ctx);
        return fauxAssistantMessage(JSON.stringify({ people: [], lore: [{ keys: ["崩铁", "星铁"], text: "星穹铁道的俗称" }], cards: [] }));
      },
    ]);

    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);

    const pubAfter = await open.harness.snapshot(MemoryDoc, "默认", ctx);
    assert.equal(pubAfter?.lore.length ?? 0, 0, "目标已删，更新不得复活进公共库");
    const pendingAfter = await open.harness.snapshot(MemoryPendingDoc, "默认", ctx);
    assert.equal(pendingAfter?.entries.length, 1);
    assert.deepEqual(pendingAfter?.entries[0]?.items?.[0]?.patch.lore, [
      { keys: ["崩铁", "星铁"], text: "星穹铁道的俗称", kind: "rule" },
    ]);
  } finally {
    await open.close();
  }
});
