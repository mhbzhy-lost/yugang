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
