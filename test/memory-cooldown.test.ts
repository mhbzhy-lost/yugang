import test from "node:test";
import assert from "node:assert/strict";
import { MemoryRecallCooldown, DEFAULT_MEMORY_COOLDOWN_TURNS } from "../src/memory/cooldown.ts";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";

const MESSAGES: Record<string, string> = {
  memory_recall_header: "[记忆参考] 以下仅供参考",
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

test("基础冷却窗口：第 1 轮注入，第 2–5 轮跳过，第 6 轮恢复，reset 立即清零", async () => {
  assert.equal(DEFAULT_MEMORY_COOLDOWN_TURNS, 4);
  const cooldown = new MemoryRecallCooldown();
  const state: MemoryState = {
    ...emptyMemory(),
    lore: [{ id: "l-1", keys: ["火锅"], text: "群里约饭固定项目", kind: "word", at: 100, hits: 1 }],
    cards: [{ id: "c-1", at: Date.UTC(2026, 10, 1), text: "上次吃火锅下雨", importance: 4, keys: ["火锅"], subjects: ["qq:1"] }],
  };
  const scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "今晚吃火锅" };

  // 第 1 轮命中
  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r1?.includes("群里约饭固定项目"));
  assert.ok(r1?.includes("上次吃火锅下雨"));

  // 第 2–5 轮全部冷却跳过
  for (let round = 2; round <= 5; round++) {
    const r = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
    assert.equal(r, undefined, `第 ${round} 轮仍在冷却期内应跳过`);
  }

  // 第 6 轮冷却到期恢复
  const r6 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r6?.includes("群里约饭固定项目"));
  assert.ok(r6?.includes("上次吃火锅下雨"));

  // reset 立即清零，下一轮立刻恢复
  cooldown.reset();
  const afterReset = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(afterReset?.includes("群里约饭固定项目"));
});

test("冷却腾出槽位：7 条规则命中 lore 第 1 轮出前 5 条，第 2 轮后 2 条自动顶上", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const lore = Array.from({ length: 7 }, (_, i) => ({
    id: `l-${i + 1}`,
    keys: ["开黑"],
    text: `开黑说法编号${i + 1}`,
    kind: "word" as const,
    at: 700 - i * 10,
    hits: 1,
  }));
  const state: MemoryState = { ...emptyMemory(), lore };
  const scope = { speakers: [], text: "今晚开黑吗" };

  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r1);
  assert.equal(r1.includes("开黑说法编号1"), true);
  assert.equal(r1.includes("开黑说法编号5"), true);
  assert.equal(r1.includes("开黑说法编号6"), false);

  const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r2, "第 2 轮应由第 6、7 条候补顶上");
  assert.equal(r2.includes("开黑说法编号1"), false);
  assert.equal(r2.includes("开黑说法编号6"), true);
  assert.equal(r2.includes("开黑说法编号7"), true);
});

test("尾裁丢弃的条目不得误记冷却，下一轮预算腾出后正常召回（Review Focus #1）", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const state: MemoryState = {
    ...emptyMemory(),
    lore: [
      { id: "l-1", keys: ["团建"], text: `团建传统说明甲${"补".repeat(45)}`, kind: "word", at: 300, hits: 1 },
      { id: "l-2", keys: ["团建"], text: `团建传统说明乙${"补".repeat(45)}`, kind: "word", at: 200, hits: 1 },
      { id: "l-3", keys: ["团建"], text: `团建传统说明丙${"补".repeat(45)}`, kind: "word", at: 100, hits: 1 },
    ],
    cards: [
      { id: "c-1", at: Date.UTC(2026, 9, 20), text: `上次团建搭帐篷${"长".repeat(70)}`, importance: 5, keys: ["团建"], subjects: [] },
      { id: "c-tail", at: Date.UTC(2026, 9, 15), text: `全员落汤鸡回忆${"长".repeat(70)}`, importance: 4, keys: ["团建"], subjects: [] },
    ],
  };
  const scope = { speakers: [], text: "今年还搞团建吗" };

  // ambient 预算 350 字：lore 占约 180 字 + c-1 占约 95 字 + 标题，c-tail 应被尾裁丢掉
  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "ambient", cooldown });
  assert.ok(r1);
  assert.equal(r1.includes("团建传统说明甲"), true);
  assert.equal(r1.includes("全员落汤鸡回忆"), false, "第 1 轮末尾卡片应被 ambient 350 字预算尾裁");

  // 第 2 轮：前序 lore 与 c-1 已进入冷却，第 1 轮被尾裁的 c-tail 未记冷却，本轮立刻成功展示
  const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "ambient", cooldown });
  assert.ok(r2);
  assert.equal(r2.includes("全员落汤鸡回忆"), true, "上一轮被尾裁的卡片不得被误记冷却");
});

test("完整渲染内容指纹变更时立刻穿透冷却（lore 更新）（Review Focus #2）", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const state: MemoryState = {
    ...emptyMemory(),
    lore: [{ id: "l-1", keys: ["暗语"], text: "旧版本含义", kind: "word", at: 100, hits: 1 }],
  };

  const r1 = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:1", name: "阿强" }], text: "聊聊暗语" },
    MESSAGES,
    { cooldown },
  );
  assert.ok(r1?.includes("旧版本含义"));

  const updatedState: MemoryState = {
    ...state,
    lore: [{ id: "l-1", keys: ["暗语"], text: "新版本含义", kind: "word", at: 200, hits: 2 }],
  };
  const r2 = await recallDynamicMemoryHint(
    updatedState,
    { speakers: [{ subject: "qq:1", name: "阿强" }], text: "聊聊暗语" },
    MESSAGES,
    { cooldown },
  );
  assert.ok(r2?.includes("新版本含义"), "lore 内容变更应穿透冷却");
});

test("ambient 模式推进轮次衰减冷却", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const state: MemoryState = {
    ...emptyMemory(),
    lore: [{ id: "l-1", keys: ["拿铁"], text: "早上必喝拿铁", kind: "word", at: 100, hits: 1 }],
  };
  const hitScope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "来杯拿铁" };
  const idleScope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "早上好" };

  const a1 = await recallDynamicMemoryHint(state, hitScope, MESSAGES, { mode: "answer", cooldown });
  assert.ok(a1?.includes("早上必喝拿铁"));

  // 经过 4 次 ambient 轮次后，answer 轮冷却到期自动恢复
  for (let i = 0; i < 4; i++) {
    await recallDynamicMemoryHint(state, idleScope, MESSAGES, { mode: "ambient", cooldown });
  }
  const a2 = await recallDynamicMemoryHint(state, hitScope, MESSAGES, { mode: "answer", cooldown });
  assert.ok(a2?.includes("早上必喝拿铁"));
});
