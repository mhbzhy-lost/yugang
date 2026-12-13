import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { renderDynamicSelection } from "../src/memory/render.ts";
import {
  buildRecallQueryText,
  buildSemanticRecallQuery,
  buildShardRecallScope,
  MEMORY_SEMANTIC_QUERY_MAX_CHARS,
} from "../src/memory/scope.ts";
import { resetMemoryVectorCacheForTest } from "../src/memory/vectors.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

const MESSAGES: Record<string, string> = {
  memory_recall_header: "[记忆参考] 以下仅供参考",
  memory_people_header: "【关于在场的人】",
  memory_mentioned_people_header: "【提到的其他人】",
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

function makeVectorEmbedder(map: Record<string, number[]>, fail = false): EmbeddingClient {
  return {
    modelId: "stub-v1",
    dimensions: 3,
    async embedTexts(texts) {
      if (fail) throw new Error("embed down");
      return texts.map((t) => {
        for (const [kw, vec] of Object.entries(map)) {
          if (t.includes(kw)) return new Float32Array(vec);
        }
        return new Float32Array([0, 0, 1]);
      });
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

test("buildShardRecallScope 与 buildRecallQueryText：剥图标记、保留尾部 800 码点、speakers 倒序去重封顶 5 人", () => {
  const longOld = "旧".repeat(900);
  const query = buildRecallQueryText([longOld, "[图片 inbound/a.jpg] 最新聊到钻井"]);
  assert.equal(query.includes("最新聊到钻井"), true);
  assert.equal(query.includes("[图片"), false);
  assert.ok([...query].length <= 800);

  const items = [1, 2, 3, 4, 5, 6, 2].map((id) => ({
    userId: id,
    nickname: `人${id}`,
    text: `消息${id}`,
  }));
  const scope = buildShardRecallScope(items, (t) => t);
  assert.equal(scope.speakers.length, 5);
  assert.equal(scope.speakers[0]?.subject, "qq:2"); // 最新发言优先
  assert.equal(scope.speakers.some((s) => s.subject === "qq:1"), false);
});

test("混合召回：词面 lore 优先于语义补位，低于阈值不召回，embed 失败 fail-open，ambient 预算收紧到 350 字", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-recall-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const state: MemoryState = {
      ...emptyMemory(),
      people: {
        "qq:999": {
          subject: "qq:999",
          names: ["在场路人"],
          facts: [{ id: "f-live", subject: "qq:999", text: "在场人物事实", at: Date.UTC(2026, 11, 5), source: "stated", hits: 1 }],
          catchphrases: [],
          updatedAt: 500,
        },
      },
      lore: [
        { id: "l-exact", keys: ["月饼"], text: "字面命中说法", kind: "meme", at: 100, hits: 1 },
        { id: "l-sem", keys: ["钻井"], text: "石油勘探打井梗", kind: "meme", at: 200, hits: 0 },
        { id: "l-low", keys: ["无关"], text: "低相似度噪声", kind: "meme", at: 300, hits: 0 },
      ],
      cards: [
        { id: "c-sem", at: Date.UTC(2026, 10, 19), text: "测试AI生图数鸡蛋翻车", importance: 4, keys: ["鸡蛋"], subjects: ["qq:1"] },
      ],
    };

    const embedder = makeVectorEmbedder({
      "石油": [1, 0, 0],
      "钻井": [0.95, 0.31, 0],
      "数鸡蛋": [0.85, 0.52, 0],
      "无关": [0.1, 0.99, 0],
    });

    const hint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, awaitWarm: true },
    );
    assert.ok(hint);
    assert.equal(hint.includes("在场人物事实"), false, "人物画像已迁入头部，轮内不重复渲染");
    assert.equal(hint.includes("字面命中说法"), true);
    assert.equal(hint.includes("石油勘探打井梗"), true);
    assert.equal(hint.includes("测试AI生图数鸡蛋翻车"), true);
    assert.equal(hint.includes("低相似度噪声"), false);
    assert.ok(hint.indexOf("字面命中说法") < hint.indexOf("石油勘探打井梗"));
    assert.ok(hint.split("\n").slice(1).join("\n").length <= 600);

    // ambient 模式预算 ≤ 350 字
    const ambientHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, mode: "ambient", awaitWarm: true },
    );
    assert.ok(ambientHint);
    assert.equal(ambientHint.includes("字面命中说法"), true);
    assert.ok(ambientHint.split("\n").slice(1).join("\n").length <= 350);

    // embed 抛错时 fail-open 仍返回词面命中
    const brokenHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼" },
      MESSAGES,
      { embedder: makeVectorEmbedder({}, true), cachePath, awaitWarm: true },
    );
    assert.equal(brokenHint?.includes("字面命中说法"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("规则匹配支持大小写与全半角 NFKC 归一化（lore/cards）", async () => {
  const state: MemoryState = {
    ...emptyMemory(),
    lore: [
      { id: "l-comfy", keys: ["ComfyUI"], text: "本地生图后端", kind: "word", at: 100, hits: 1 },
    ],
    cards: [
      { id: "c-lora", at: Date.UTC(2026, 10, 10), text: "调参 LoRA 权重翻车", importance: 4, keys: ["LoRA"], subjects: [] },
    ],
  };

  const hint = await recallDynamicMemoryHint(
    state,
    {
      speakers: [{ subject: "qq:999", name: "alice" }],
      text: "聊聊 comfyui 和全角ＬｏＲＡ模型",
    },
    MESSAGES,
  );
  assert.ok(hint);
  assert.equal(hint.includes("本地生图后端"), true, "lore 应对小写 comfyui 命中");
  assert.equal(hint.includes("调参 LoRA 权重翻车"), true, "card 应对全角 ＬｏＲＡ 命中");
});

test("buildSemanticRecallQuery 过滤水话、锚点优先、短锚点才补上下文且单段长引用不淹没锚点", () => {
  const focused = buildSemanticRecallQuery(
    ["哈哈哈", "最近 ComfyUI 显存爆了怎么办"],
    ["666", "草", "今天中午吃啥"],
  );
  assert.equal(focused, "最近 ComfyUI 显存爆了怎么办");

  // 锚点过短（<12 码点）时，倒序从上下文补充非水话
  const supplemented = buildSemanticRecallQuery(
    ["这个怎么弄"],
    ["更早的无关闲聊内容", "666", "刚才讨论了如何给本地模型降显存"],
  );
  assert.equal(supplemented.includes("这个怎么弄"), true);
  assert.equal(supplemented.includes("如何给本地模型降显存"), true);
  assert.equal(supplemented.includes("666"), false);
  assert.ok([...supplemented].length <= MEMORY_SEMANTIC_QUERY_MAX_CHARS);

  // 长引用截断防淹没锚点问题
  const longQuote = "前文背景".repeat(120);
  const withLongQuote = buildSemanticRecallQuery(["这个报错怎么修？", longQuote]);
  assert.equal(withLongQuote.includes("这个报错怎么修？"), true);
  assert.ok([...withLongQuote].length <= MEMORY_SEMANTIC_QUERY_MAX_CHARS);
});

test("全水话 burst 返回空 semanticText 时跳过 embedding 请求但保留规则召回（Review Focus #3）", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-recall-lowsig-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    let embedCalls = 0;
    const spyEmbedder: EmbeddingClient = {
      modelId: "spy-v1",
      dimensions: 3,
      async embedTexts(texts) {
        embedCalls += 1;
        return texts.map(() => new Float32Array([1, 0, 0]));
      },
      async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
    };
    const state: MemoryState = {
      ...emptyMemory(),
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["小明"],
          facts: [{ id: "f-1", subject: "qq:1", text: "爱发表情包", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
          catchphrases: [],
          updatedAt: 100,
        },
      },
      lore: [
        { id: "l-cao", keys: ["草"], text: "群里常用感叹词", kind: "word", at: 100, hits: 1 },
        { id: "l-other", keys: ["石油"], text: "另一条说法", kind: "meme", at: 100, hits: 1 },
      ],
    };

    const semanticText = buildSemanticRecallQuery(["哈哈哈", "草", "666", "???"]);
    assert.equal(semanticText, "");

    const hint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:1", name: "小明" }], text: "哈哈哈 草 666", semanticText },
      MESSAGES,
      { embedder: spyEmbedder, cachePath, awaitWarm: true },
    );
    assert.equal(embedCalls, 0, "全水话不应发起任何 embedding 请求");
    assert.ok(hint);
    assert.equal(hint.includes("群里常用感叹词"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recallDynamicMemoryHint 规则扫 scope.text、语义向量优先用 scope.semanticText", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-recall-semtext-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const recordedQueries: string[] = [];
    const spyEmbedder: EmbeddingClient = {
      modelId: "spy-v2",
      dimensions: 3,
      async embedTexts(texts) {
        recordedQueries.push(...texts);
        return texts.map((t) =>
          t.includes("石油") || t.includes("钻井") ? new Float32Array([1, 0, 0]) : new Float32Array([0, 1, 0]),
        );
      },
      async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
    };
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [
        { id: "l-bg", keys: ["月饼"], text: "背景词面命中", kind: "word", at: 100, hits: 1 },
        { id: "l-sem", keys: ["钻井"], text: "石油勘探语义补位", kind: "meme", at: 200, hits: 1 },
      ],
    };

    const hint = await recallDynamicMemoryHint(
      state,
      {
        speakers: [],
        text: "哈哈哈哈 月饼 真好吃 水话一堆",
        semanticText: "最近石油价格走势如何",
      },
      MESSAGES,
      { embedder: spyEmbedder, cachePath, awaitWarm: true },
    );
    assert.ok(hint);
    assert.equal(hint.includes("背景词面命中"), true, "规则仍扫描完整 scope.text");
    assert.equal(hint.includes("石油勘探语义补位"), true, "语义补位应基于精炼 semanticText");
    assert.equal(recordedQueries.includes("最近石油价格走势如何"), true);
    assert.equal(recordedQueries.some((q) => q.includes("水话一堆")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildShardRecallScope 自动生成精炼 semanticText 过滤水话并保留规则全量 text", () => {
  const scope = buildShardRecallScope(
    [
      { userId: 1, nickname: "甲", text: "哈哈哈哈哈" },
      { userId: 2, nickname: "乙", text: "666" },
      { userId: 3, nickname: "丙", text: "今晚要不要一起联机打黑神话" },
    ],
    (t) => t,
  );
  assert.equal(scope.text.includes("哈哈哈哈哈"), true, "规则 text 保持原样");
  assert.equal(scope.semanticText, "今晚要不要一起联机打黑神话");
});
