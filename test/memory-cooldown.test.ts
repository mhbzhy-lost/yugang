import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryRecallCooldown, DEFAULT_MEMORY_COOLDOWN_TURNS } from "../src/memory/cooldown.ts";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";
import { resetMemoryVectorCacheForTest } from "../src/memory/vectors.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

const MESSAGES: Record<string, string> = {
  memory_recall_header: "[记忆参考] 以下仅供参考",
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

/**
 * 动态召回已切纯向量模式：冷却语义测试必须注入 embedder 与向量缓存路径。
 * uniform：一切文本同向量（全部条目过阈值，用于冷却/槽位/尾裁/指纹穿透）。
 * topic：按关键词分桶（用于区分命中轮与空闲轮）。
 */
function uniformEmbedder(): EmbeddingClient {
  return {
    modelId: "uniform-stub",
    dimensions: 3,
    async embedTexts(texts) {
      return texts.map(() => new Float32Array([1, 0, 0]));
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

function topicEmbedder(topics: readonly string[]): EmbeddingClient {
  return {
    modelId: `topic-stub-${topics.join("-")}`,
    dimensions: 3,
    async embedTexts(texts) {
      return texts.map((t) => (topics.some((topic) => t.includes(topic)) ? new Float32Array([1, 0, 0]) : new Float32Array([0, 1, 0])));
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

function tempCachePath(tag: string): string {
  return join(mkdtempSync(join(tmpdir(), `mem-cooldown-${tag}-`)), "memory-vectors.json");
}

test("基础冷却窗口：第 1 轮注入，第 2–5 轮跳过，第 6 轮恢复，reset 立即清零", async () => {
  assert.equal(DEFAULT_MEMORY_COOLDOWN_TURNS, 4);
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("basic");
  try {
    const cooldown = new MemoryRecallCooldown();
    const embedder = uniformEmbedder();
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["火锅"], text: "群里约饭固定项目", kind: "word", at: 100, hits: 1 }],
      cards: [{ id: "c-1", at: Date.UTC(2026, 10, 1), text: "上次吃火锅下雨", importance: 4, keys: ["火锅"], subjects: ["qq:1"] }],
    };
    const scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "今晚吃火锅" };
    const opts = { cooldown, embedder, cachePath, awaitWarm: true };

    // 第 1 轮命中
    const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r1?.includes("群里约饭固定项目"));
    assert.ok(r1?.includes("上次吃火锅下雨"));

    // 第 2–5 轮全部冷却跳过
    for (let round = 2; round <= 5; round++) {
      const r = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
      assert.equal(r, undefined, `第 ${round} 轮仍在冷却期内应跳过`);
    }

    // 第 6 轮冷却到期恢复
    const r6 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r6?.includes("群里约饭固定项目"));
    assert.ok(r6?.includes("上次吃火锅下雨"));

    // reset 立即清零，下一轮立刻恢复
    cooldown.reset();
    const afterReset = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(afterReset?.includes("群里约饭固定项目"));
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("冷却腾出槽位：7 条语义命中 lore 第 1 轮出前 5 条，第 2 轮后 2 条自动顶上", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("slots");
  try {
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
    const opts = { cooldown, embedder: uniformEmbedder(), cachePath, awaitWarm: true };

    const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r1);
    assert.equal(r1.includes("开黑说法编号1"), true);
    assert.equal(r1.includes("开黑说法编号5"), true);
    assert.equal(r1.includes("开黑说法编号6"), false);

    const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r2, "第 2 轮应由第 6、7 条候补顶上");
    assert.equal(r2.includes("开黑说法编号1"), false);
    assert.equal(r2.includes("开黑说法编号6"), true);
    assert.equal(r2.includes("开黑说法编号7"), true);
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("尾裁丢弃的条目不得误记冷却，下一轮预算腾出后正常召回（Review Focus #1）", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("tail");
  try {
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
    const opts = { mode: "ambient" as const, cooldown, embedder: uniformEmbedder(), cachePath, awaitWarm: true };

    // ambient 预算 350 字：lore 占约 180 字 + c-1 占约 95 字 + 标题，c-tail 应被尾裁丢掉
    const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r1);
    assert.equal(r1.includes("团建传统说明甲"), true);
    assert.equal(r1.includes("全员落汤鸡回忆"), false, "第 1 轮末尾卡片应被 ambient 350 字预算尾裁");

    // 第 2 轮：前序 lore 与 c-1 已进入冷却，第 1 轮被尾裁的 c-tail 未记冷却，本轮立刻成功展示
    const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, opts);
    assert.ok(r2);
    assert.equal(r2.includes("全员落汤鸡回忆"), true, "上一轮被尾裁的卡片不得被误记冷却");
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("完整渲染内容指纹变更时立刻穿透冷却（lore 更新）（Review Focus #2）", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("fingerprint");
  try {
    const cooldown = new MemoryRecallCooldown(4);
    const embedder = uniformEmbedder();
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["暗语"], text: "旧版本含义", kind: "word", at: 100, hits: 1 }],
    };

    const r1 = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:1", name: "阿强" }], text: "聊聊暗语" },
      MESSAGES,
      { cooldown, embedder, cachePath, awaitWarm: true },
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
      { cooldown, embedder, cachePath, awaitWarm: true },
    );
    assert.ok(r2?.includes("新版本含义"), "lore 内容变更应穿透冷却");
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("ambient 模式推进轮次衰减冷却", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("ambient");
  try {
    const cooldown = new MemoryRecallCooldown(4);
    const embedder = topicEmbedder(["拿铁"]);
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["拿铁"], text: "早上必喝拿铁", kind: "word", at: 100, hits: 1 }],
    };
    const hitScope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "来杯拿铁" };
    const idleScope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "早上好" };
    const opts = { cooldown, embedder, cachePath, awaitWarm: true };

    const a1 = await recallDynamicMemoryHint(state, hitScope, MESSAGES, { ...opts, mode: "answer" });
    assert.ok(a1?.includes("早上必喝拿铁"));

    // 经过 4 次 ambient 空闲轮（语义无关 → 不召回但推进冷却轮次）后，answer 轮冷却到期自动恢复
    for (let i = 0; i < 4; i++) {
      assert.equal(await recallDynamicMemoryHint(state, idleScope, MESSAGES, { ...opts, mode: "ambient" }), undefined);
    }
    const a2 = await recallDynamicMemoryHint(state, hitScope, MESSAGES, { ...opts, mode: "answer" });
    assert.ok(a2?.includes("早上必喝拿铁"));
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});
