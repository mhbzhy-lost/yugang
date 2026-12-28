/**
 * 动态召回纯向量模式（规则硬匹配已淘汰）。
 *
 * 覆盖：语义相似度入选与阈值、词面/人物规则硬匹配彻底失效、上限与综合打分、
 * 无 embedder / 缺 cachePath / query 过短 / embed 故障 / 向量未就绪一律静默 undefined。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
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
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

/** 关键词 → 单位向量（按插入顺序取首个命中）；未命中落到 fallback 桶。 */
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

function tempCachePath(tag: string): string {
  return join(mkdtempSync(join(tmpdir(), `mem-recall-${tag}-`)), "memory-vectors.json");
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

test("纯向量召回：语义相似条目入选，低于阈值不召回，ambient 预算收紧到 350 字", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("sem");
  try {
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
    assert.equal(hint.includes("石油勘探打井梗"), true, "语义相似条目应召回");
    assert.equal(hint.includes("测试AI生图数鸡蛋翻车"), true);
    assert.equal(hint.includes("低相似度噪声"), false, "低于阈值不得召回");
    assert.equal(hint.includes("字面命中说法"), false, "词面命中但语义无关不得召回（规则硬匹配已淘汰）");
    assert.ok(hint.split("\n").slice(1).join("\n").length <= 600);

    // ambient 模式预算 ≤ 350 字
    const ambientHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, mode: "ambient", awaitWarm: true },
    );
    assert.ok(ambientHint);
    assert.equal(ambientHint.includes("石油勘探打井梗"), true);
    assert.ok(ambientHint.split("\n").slice(1).join("\n").length <= 350);
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("无 embedder / 缺 cachePath / query 过短 / embed 故障 / 向量未就绪：一律静默 undefined", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("degrade");
  try {
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["火锅"], text: "火锅要配油碟", kind: "word", at: 100, hits: 1 }],
    };
    const scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "今晚吃火锅" };

    // 1. 无 embedder
    assert.equal(await recallDynamicMemoryHint(state, scope, MESSAGES, { cachePath }), undefined);
    // 2. 无 cachePath
    assert.equal(await recallDynamicMemoryHint(state, scope, MESSAGES, { embedder: makeVectorEmbedder({}) }), undefined);
    // 3. 无 scope
    assert.equal(await recallDynamicMemoryHint(state, undefined, MESSAGES, { embedder: makeVectorEmbedder({}), cachePath }), undefined);

    // 4. query 过短（< 2 码点）：不得发起任何 embedding 请求
    let embedCalls = 0;
    const spy: EmbeddingClient = {
      modelId: "spy-short",
      dimensions: 3,
      async embedTexts(texts) {
        embedCalls += 1;
        return texts.map(() => new Float32Array([1, 0, 0]));
      },
      async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
    };
    assert.equal(
      await recallDynamicMemoryHint(state, { speakers: [], text: "啊" }, MESSAGES, { embedder: spy, cachePath, awaitWarm: true }),
      undefined,
    );
    assert.equal(embedCalls, 0, "过短 query 不应发起 embedding 请求");

    // 5. 向量尚未算好（awaitWarm=false 且缓存为空）：静默 undefined，不阻塞当轮
    assert.equal(
      await recallDynamicMemoryHint(state, scope, MESSAGES, { embedder: spy, cachePath, awaitWarm: false }),
      undefined,
    );

    // 6. embedder 故障：静默 undefined（不再退回规则硬匹配）
    assert.equal(
      await recallDynamicMemoryHint(state, scope, MESSAGES, { embedder: makeVectorEmbedder({}, true), cachePath, awaitWarm: true }),
      undefined,
    );
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("keys 词面命中与在场人物规则硬匹配已彻底淘汰", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("norule");
  try {
    const state: MemoryState = {
      ...emptyMemory(),
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["小明"],
          facts: [{ id: "f-1", subject: "qq:1", text: "在场人物事实", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
          catchphrases: [],
          updatedAt: 100,
        },
      },
      lore: [{ id: "l-keys", keys: ["火锅"], text: "火锅要配油碟", kind: "word", at: 100, hits: 1 }],
      cards: [
        { id: "c-subject", at: Date.UTC(2026, 10, 1), text: "与在场人物相关的卡片", importance: 5, keys: [], subjects: ["qq:1"] },
      ],
    };

    let embedCalls = 0;
    const embedder: EmbeddingClient = {
      modelId: "spy-norule",
      dimensions: 3,
      async embedTexts(texts) {
        embedCalls += 1;
        return texts.map((t) => (t.includes("今晚") ? new Float32Array([1, 0, 0]) : new Float32Array([0, 1, 0])));
      },
      async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
    };

    const hint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:1", name: "小明" }], text: "今晚吃火锅" },
      MESSAGES,
      { embedder, cachePath, awaitWarm: true },
    );
    assert.equal(hint, undefined, "keys 命中与在场人物都不得再触发召回");
    assert.ok(embedCalls > 0, "必须真实走完向量路径，而不是提前短路");
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("lore 上限 5、cards 上限 2，cards 按 0.7*sim + 0.3*impNorm 综合排序", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("caps");
  try {
    const lore = Array.from({ length: 7 }, (_, i) => ({
      id: `l-${i + 1}`,
      keys: ["主题"],
      text: `说法${i + 1}`,
      kind: "word" as const,
      at: 700 - i * 10,
      hits: 1,
    }));
    const state: MemoryState = {
      ...emptyMemory(),
      lore,
      cards: [
        { id: "c-a", at: Date.UTC(2026, 10, 1), text: "甲卡", importance: 5, keys: ["弱相关"], subjects: [] },
        { id: "c-b", at: Date.UTC(2026, 10, 2), text: "乙卡", importance: 1, keys: ["强相关"], subjects: [] },
        { id: "c-c", at: Date.UTC(2026, 10, 3), text: "丙卡", importance: 5, keys: ["不相关"], subjects: [] },
      ],
    };

    const embedder = makeVectorEmbedder({
      "主题": [1, 0, 0],
      "强相关": [0.9, 0.4359, 0],
      "弱相关": [0.6, 0.8, 0],
      "不相关": [0.5, 0.866, 0],
    });

    const hint = await recallDynamicMemoryHint(
      state,
      { speakers: [], text: "主题提问" },
      MESSAGES,
      { embedder, cachePath, awaitWarm: true },
    );
    assert.ok(hint);
    // lore：全部 sim=1，按 at 降序取前 5
    assert.equal(hint.includes("说法1"), true);
    assert.equal(hint.includes("说法5"), true);
    assert.equal(hint.includes("说法6"), false);
    assert.equal(hint.includes("说法7"), false);
    // cards：c-a(0.7*0.6+0.3*1=0.72) 与 c-b(0.7*0.9+0.3*0.2=0.69) 入选，c-c 低于阈值
    assert.equal(hint.includes("甲卡"), true);
    assert.equal(hint.includes("乙卡"), true);
    assert.equal(hint.includes("丙卡"), false);
    assert.ok(hint.indexOf("甲卡") < hint.indexOf("乙卡"), "综合分高的卡片排前");
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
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

test("全水话 burst 返回空 semanticText 时跳过 embedding 请求且不召回（Review Focus #3）", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("lowsig");
  try {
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
    assert.equal(hint, undefined, "无有效语义查询时不得退回规则硬匹配");
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
  }
});

test("语义向量查询优先用 scope.semanticText，scope.text 仅作兜底", async () => {
  resetMemoryVectorCacheForTest();
  const cachePath = tempCachePath("semtext");
  try {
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
        { id: "l-sem", keys: ["钻井"], text: "石油勘探语义命中", kind: "meme", at: 200, hits: 1 },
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
    assert.equal(hint.includes("石油勘探语义命中"), true, "语义召回应基于精炼 semanticText");
    assert.equal(hint.includes("背景词面命中"), false, "词面命中不再触发召回");
    assert.equal(recordedQueries.includes("最近石油价格走势如何"), true);
    assert.equal(recordedQueries.some((q) => q.includes("水话一堆")), false);
  } finally {
    rmSync(join(cachePath, ".."), { recursive: true, force: true });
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
  assert.equal(scope.text.includes("哈哈哈哈哈"), true, "scope.text 保持原样");
  assert.equal(scope.semanticText, "今晚要不要一起联机打黑神话");
});
