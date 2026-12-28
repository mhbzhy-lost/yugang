/**
 * 记忆运维内核单测（Task 3）：人物画像清理、纯画像脱敏修复、私有→公有原子晋升。
 *
 * 覆盖 Review Focus #3：纯画像晋升必过 AI 脱敏 + 原子迁移零重复 + 保留原始 at。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  applyPatch,
  clearPersonProfileField,
  deletePersonProfile,
  extractPrivatePromotionPatch,
  mergeMemoryStates,
  publicizePatch,
  removePromotedSource,
  type MemoryPatch,
  type MemoryState,
} from "../src/memory/index.ts";

function stateOf(partial: Partial<MemoryState>): MemoryState {
  return { version: 1, people: {}, lore: [], cards: [], ...partial };
}

const FACT_AT = 1_700_000_000_000;
const LORE_AT = 1_700_000_100_000;
const CARD_AT = 1_700_000_200_000;

function privateFixture(): MemoryState {
  return stateOf({
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["群昵称甲"],
        style: "爱在群里发语音",
        catchphrases: ["确实", "绷不住"],
        updatedAt: FACT_AT,
        facts: [
          { id: "f-1", subject: "qq:1", text: "在测试群说过自己养猫", at: FACT_AT, source: "stated", hits: 0 },
          { id: "f-2", subject: "qq:1", text: "已失效的旧事实", at: FACT_AT - 1000, source: "stated", hits: 0, invalidAt: FACT_AT },
        ],
      },
      "qq:2": {
        subject: "qq:2",
        names: ["乙"],
        style: undefined,
        catchphrases: [],
        updatedAt: FACT_AT,
        facts: [],
      },
    },
    lore: [{ id: "l-1", keys: ["猫"], text: "群里的猫叫咪咪", kind: "word", at: LORE_AT, hits: 0 }],
    cards: [
      {
        id: "c-1",
        at: CARD_AT,
        text: "测试群每周五发车",
        importance: 3,
        keys: ["发车"],
        subjects: ["qq:1"],
      },
    ],
  });
}

// ---------------------------------------------------------------- 人物画像清理

test("deletePersonProfile：删整人画像只影响目标，不动他人与 lore/cards", () => {
  const state = privateFixture();
  assert.equal(deletePersonProfile(state, "qq:1"), true);
  assert.equal(state.people["qq:1"], undefined);
  assert.ok(state.people["qq:2"], "他人画像必须保留");
  assert.equal(state.lore.length, 1);
  assert.equal(state.cards.length, 1);
  assert.equal(deletePersonProfile(state, "qq:404"), false, "不存在返回 false");
});

test("clearPersonProfileField：清 style / 按值删与全清 catchphrases 与 names，未命中返回 false", () => {
  const state = privateFixture();
  assert.equal(clearPersonProfileField(state, "qq:1", "style"), true);
  assert.equal(state.people["qq:1"]?.style, undefined);
  assert.equal(clearPersonProfileField(state, "qq:1", "style"), false, "已无 style 再清返回 false");

  assert.equal(clearPersonProfileField(state, "qq:1", "catchphrases", "确实"), true);
  assert.deepEqual(state.people["qq:1"]?.catchphrases, ["绷不住"]);
  assert.equal(clearPersonProfileField(state, "qq:1", "catchphrases", "不存在"), false);

  assert.equal(clearPersonProfileField(state, "qq:1", "names"), true, "不给值 = 全清");
  assert.deepEqual(state.people["qq:1"]?.names, []);

  assert.equal(clearPersonProfileField(state, "qq:404", "style"), false, "画像不存在返回 false");
});

test("clearPersonProfileField：清空后画像为空则整人移除（防占 people 上限）", () => {
  const state = stateOf({
    people: {
      "qq:9": { subject: "qq:9", names: ["丙"], facts: [], catchphrases: [], updatedAt: FACT_AT },
    },
  });
  assert.equal(clearPersonProfileField(state, "qq:9", "names"), true);
  assert.equal(state.people["qq:9"], undefined, "空画像应被清理");
});

// ---------------------------------------------------------------- 纯画像脱敏修复

test("publicizePatch：仅含 names/style/catchphrases 的纯画像 patch 必须走 AI 脱敏（Review Focus #3）", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: ["测试群专属口癖"] }],
  };
  let called = 0;
  const result = await publicizePatch(patch, {
    template: "{{patch}}",
    complete: async () => {
      called += 1;
      return JSON.stringify({
        people: [{ subject: "qq:1", names: ["小甲"], style: "爱发语音", catchphrases: [], facts: [] }],
        lore: [],
        cards: [],
      });
    },
  });
  assert.equal(called, 1, "纯画像必须调模型脱敏，不得走 cleanProfileOnly 旁路");
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.patch.people?.[0]?.names, ["小甲"]);
  assert.equal(result.patch.people?.[0]?.style, "爱发语音");
  assert.deepEqual(result.patch.people?.[0]?.catchphrases, undefined, "模型清空的字段整项剔除");
});

test("publicizePatch：纯画像脱敏失败 fail-closed 返回 failed", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: [] }],
  };
  const failed = await publicizePatch(patch, {
    template: "{{patch}}",
    complete: async () => {
      throw new Error("model down");
    },
  });
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.reason, "model_error");
});

// ---------------------------------------------------------------- 提取晋升 patch

test("extractPrivatePromotionPatch：按 id 提取 f-*/l-*/c-* 并保留原始 at；已失效 fact 返回 undefined", () => {
  const priv = privateFixture();

  const fact = extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" });
  assert.ok(fact);
  assert.equal(fact.patch.people?.[0]?.subject, "qq:1");
  assert.equal(fact.patch.people?.[0]?.facts?.[0]?.text, "在测试群说过自己养猫");
  assert.equal(fact.patch.people?.[0]?.facts?.[0]?.at, FACT_AT, "必须保留原始 at");
  assert.equal(fact.patch.people?.[0]?.names, undefined, "单条 fact 晋升不带资料字段");

  const lore = extractPrivatePromotionPatch(priv, { kind: "entry", id: "l-1" });
  assert.equal(lore?.patch.lore?.[0]?.at, LORE_AT);

  const card = extractPrivatePromotionPatch(priv, { kind: "entry", id: "c-1" });
  assert.equal(card?.patch.cards?.[0]?.at, CARD_AT);

  assert.equal(extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-2" }), undefined, "已失效 fact 不晋升");
  assert.equal(extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-404" }), undefined);
});

test("extractPrivatePromotionPatch：按 subject 提取完整画像（资料字段 + 有效 facts，保留 at）", () => {
  const priv = privateFixture();
  const person = extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:1" });
  assert.ok(person);
  const entry = person.patch.people?.[0];
  assert.equal(entry?.subject, "qq:1");
  assert.deepEqual(entry?.names, ["群昵称甲"]);
  assert.equal(entry?.style, "爱在群里发语音");
  assert.deepEqual(entry?.catchphrases, ["确实", "绷不住"]);
  assert.equal(entry?.facts?.length, 1, "只带有效 fact");
  assert.equal(entry?.facts?.[0]?.at, FACT_AT);

  assert.equal(extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:404" }), undefined);
});

// ---------------------------------------------------------------- 原子迁移

test("原子晋升：脱敏写入公有 + 移除私有源，零重复渲染且保留原 at，重复晋升幂等", async () => {
  const priv = privateFixture();
  const pub = stateOf({});

  const extracted = extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" });
  assert.ok(extracted);
  const publicized = await publicizePatch(extracted.patch, {
    template: "{{patch}}",
    complete: async () =>
      JSON.stringify({
        people: [{ subject: "qq:1", facts: ["有个群友说过自己养猫"] }],
        lore: [],
        cards: [],
      }),
  });
  assert.equal(publicized.status, "ok");
  if (publicized.status !== "ok") return;

  const now = 1_800_000_000_000;
  const nextPub = applyPatch(pub, publicized.patch, now);
  assert.equal(removePromotedSource(priv, { kind: "entry", id: "f-1" }), true);

  const pubFact = nextPub.people["qq:1"]?.facts[0];
  assert.equal(pubFact?.text, "有个群友说过自己养猫", "公有层是脱敏后的文本");
  assert.equal(pubFact?.at, FACT_AT, "保留原始入库时间戳");
  assert.equal(pubFact?.fromChat, undefined, "晋升不得把来源会话写进公共层");
  assert.equal(priv.people["qq:1"]?.facts.length, 1, "私有源条目已移除（只剩失效那条）");

  const merged = mergeMemoryStates(nextPub, priv);
  const rendered = merged.people["qq:1"]?.facts.filter((fact) => fact.invalidAt === undefined) ?? [];
  assert.equal(rendered.length, 1, "mergeMemoryStates 只渲染 1 条（零重复）");

  assert.equal(
    extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" }),
    undefined,
    "源已移除 → 再次晋升返回 undefined（幂等）",
  );
});

test("原子晋升：画像晋升后私有画像整体移除，合并渲染零重复", async () => {
  const priv = privateFixture();
  const pub = stateOf({});

  const extracted = extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:1" });
  assert.ok(extracted);
  const publicized = await publicizePatch(extracted.patch, {
    template: "{{patch}}",
    complete: async () =>
      JSON.stringify({
        people: [
          {
            subject: "qq:1",
            names: ["小甲"],
            style: "爱发语音",
            catchphrases: ["确实"],
            facts: ["有个群友说过自己养猫"],
          },
        ],
        lore: [],
        cards: [],
      }),
  });
  assert.equal(publicized.status, "ok");
  if (publicized.status !== "ok") return;

  const nextPub = applyPatch(pub, publicized.patch, 1_800_000_000_000);
  assert.equal(removePromotedSource(priv, { kind: "person", subject: "qq:1" }), true);
  assert.equal(priv.people["qq:1"], undefined);

  const merged = mergeMemoryStates(nextPub, priv);
  const facts = merged.people["qq:1"]?.facts.filter((fact) => fact.invalidAt === undefined) ?? [];
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.at, FACT_AT);
  assert.deepEqual(merged.people["qq:1"]?.names, ["小甲"]);
});
