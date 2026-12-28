/**
 * 公共批准 AI 脱敏（publicizePatch）单测：hasTexts 判定口径。
 *
 * 关键红线：纯人物画像（只有 names / style / catchphrases、无 facts）晋升公有层时
 * 必须过 LLM 脱敏，不得走 cleanProfileOnly 机械旁路（Review Focus #3）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { publicizePatch, type MemoryPatch } from "../src/memory/index.ts";

const TEMPLATE = "{{patch}}";

function depsReturning(output: string, onCall?: () => void) {
  return {
    template: TEMPLATE,
    complete: async () => {
      onCall?.();
      return output;
    },
  };
}

test("空 patch / 仅 supersede 不调模型，直接 ok", async () => {
  let called = 0;
  const result = await publicizePatch({ supersede: [{ subject: "qq:1", ids: ["f-1"] }] }, {
    template: TEMPLATE,
    complete: async () => {
      called += 1;
      return "{}";
    },
  });
  assert.equal(called, 0);
  assert.equal(result.status, "ok");
});

test("纯 names 画像必须调模型", async () => {
  let called = 0;
  const patch: MemoryPatch = { people: [{ subject: "qq:1", names: ["测试群小甲"] }] };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", names: ["小甲"], facts: [] }], lore: [], cards: [] }), () => {
      called += 1;
    }),
  );
  assert.equal(called, 1);
  assert.equal(result.status, "ok");
});

test("纯 style 画像必须调模型", async () => {
  let called = 0;
  const patch: MemoryPatch = { people: [{ subject: "qq:1", style: "在测试群爱发语音" }] };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", style: "爱发语音", facts: [] }], lore: [], cards: [] }), () => {
      called += 1;
    }),
  );
  assert.equal(called, 1);
  assert.equal(result.status, "ok");
});

test("纯 catchphrases 画像必须调模型", async () => {
  let called = 0;
  const patch: MemoryPatch = { people: [{ subject: "qq:1", catchphrases: ["测试群专属口癖"] }] };
  const result = await publicizePatch(
    patch,
    depsReturning(
      JSON.stringify({ people: [{ subject: "qq:1", catchphrases: ["口癖"], facts: [] }], lore: [], cards: [] }),
      () => {
        called += 1;
      },
    ),
  );
  assert.equal(called, 1);
  assert.equal(result.status, "ok");
});

test("纯画像模型输出非 JSON → failed（fail closed）", async () => {
  const patch: MemoryPatch = { people: [{ subject: "qq:1", names: ["测试群小甲"], catchphrases: ["口癖"] }] };
  const result = await publicizePatch(patch, depsReturning("抱歉，我无法处理"));
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "no_json");
});

test("纯画像模型凭空新增字段 → shape_mismatch", async () => {
  const patch: MemoryPatch = { people: [{ subject: "qq:1", names: ["测试群小甲"] }] };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", names: ["小甲"], style: "凭空新增", facts: [] }], lore: [], cards: [] })),
  );
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "shape_mismatch");
});
test("模型省略输入已有的 style → shape_mismatch（绝不静默回退私有原文）", async () => {
  const patch: MemoryPatch = { people: [{ subject: "qq:1", names: ["小甲"], style: "在测试群爱发语音" }] };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", names: ["小甲"], facts: [] }], lore: [], cards: [] })),
  );
  assert.deepEqual(result, { status: "failed", reason: "shape_mismatch" });
});

test("模型省略输入已有的 names → shape_mismatch", async () => {
  const patch: MemoryPatch = { people: [{ subject: "qq:1", names: ["测试群小甲"], facts: [{ text: "事实甲", source: "stated" }] }] };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", facts: ["公共甲"] }], lore: [], cards: [] })),
  );
  assert.deepEqual(result, { status: "failed", reason: "shape_mismatch" });
});

test("模型省略输入已有的 catchphrases → shape_mismatch", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", catchphrases: ["测试群专属口癖"], facts: [{ text: "事实甲", source: "stated" }] }],
  };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", facts: ["公共甲"] }], lore: [], cards: [] })),
  );
  assert.deepEqual(result, { status: "failed", reason: "shape_mismatch" });
});

test("模型显式返回清空值（空数组 / 空串）→ 正常放行并整项剔除", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: ["测试群专属口癖"] }],
  };
  const result = await publicizePatch(
    patch,
    depsReturning(
      JSON.stringify({ people: [{ subject: "qq:1", names: [], style: "", catchphrases: [], facts: [] }], lore: [], cards: [] }),
    ),
  );
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.patch.people?.[0]?.names, undefined);
  assert.equal(result.patch.people?.[0]?.style, undefined);
  assert.equal(result.patch.people?.[0]?.catchphrases, undefined);
});

test("模型显式返回脱敏改写值 → 正常放行", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: ["测试群专属口癖"] }],
  };
  const result = await publicizePatch(
    patch,
    depsReturning(
      JSON.stringify({
        people: [{ subject: "qq:1", names: ["小甲"], style: "爱发语音", catchphrases: ["口癖"], facts: [] }],
        lore: [],
        cards: [],
      }),
    ),
  );
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.patch.people?.[0]?.names, ["小甲"]);
  assert.equal(result.patch.people?.[0]?.style, "爱发语音");
  assert.deepEqual(result.patch.people?.[0]?.catchphrases, ["口癖"]);
});

test("输入资料字段为空（空数组 / 空串）时模型省略不算违规", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: [], style: "", catchphrases: [], facts: [{ text: "事实甲", source: "stated" }] }],
  };
  const result = await publicizePatch(
    patch,
    depsReturning(JSON.stringify({ people: [{ subject: "qq:1", facts: ["公共甲"] }], lore: [], cards: [] })),
  );
  assert.equal(result.status, "ok");
});
