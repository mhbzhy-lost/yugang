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

test("提及人物归独立小节、取最新昵称、屏蔽单字昵称与无名人物", async () => {
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["旧名", "岚月"],
        facts: [{ id: "f-1", subject: "qq:1", text: "负责油田钻井", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
      "qq:2": {
        subject: "qq:2",
        names: ["一"],
        facts: [{ id: "f-2", subject: "qq:2", text: "单字昵称测试", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
      "qq:3": {
        subject: "qq:3",
        names: [],
        facts: [{ id: "f-3", subject: "qq:3", text: "无昵称人物", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
    },
  };

  const hint = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:999", name: "路人" }], text: "聊一下旧名和岚月" },
    MESSAGES,
  );
  assert.ok(hint?.includes("【提到的其他人】"));
  assert.equal(hint?.includes("【关于在场的人】"), false);
  assert.equal(hint?.includes("- 岚月："), true);
  assert.equal(hint?.includes("单字昵称测试"), false);
  assert.equal(hint?.includes("qq:3"), false);
});

test("混合召回：5 个高相似缺席人物不会挤掉词面 lore，低于阈值不召回，embed 失败 fail-open，ambient 模式不贴在场人物", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-recall-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const people: MemoryState["people"] = {};
    for (let i = 1; i <= 5; i++) {
      people[`qq:${i}`] = {
        subject: `qq:${i}`,
        names: [`缺席人${i}`],
        facts: [{ id: `f-${i}`, subject: `qq:${i}`, text: `石油高相关事实${i}，补充长度凑预算测试`, at: Date.UTC(2026, 11, i), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: i * 100,
      };
    }
    people["qq:999"] = {
      subject: "qq:999",
      names: ["在场路人"],
      facts: [{ id: "f-live", subject: "qq:999", text: "在场人物事实", at: Date.UTC(2026, 11, 5), source: "stated", hits: 1 }],
      catchphrases: [],
      updatedAt: 500,
    };

    const state: MemoryState = {
      ...emptyMemory(),
      people,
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
    assert.equal(hint.includes("在场人物事实"), true);
    assert.equal(hint.includes("字面命中说法"), true);
    assert.equal(hint.includes("石油勘探打井梗"), true);
    assert.equal(hint.includes("测试AI生图数鸡蛋翻车"), true);
    assert.equal(hint.includes("低相似度噪声"), false);
    // F-344748524ab1: 未字面提及的缺席人物不按话题相似度塞进「提到的其他人」
    assert.equal(hint.includes("【提到的其他人】"), false);
    assert.equal(hint.includes("缺席人1"), false);
    assert.ok(hint.indexOf("字面命中说法") < hint.indexOf("石油勘探打井梗"));
    assert.ok(hint.split("\n").slice(1).join("\n").length <= 600);

    // ambient 模式不贴在场发言者画像，且预算 ≤ 350 字
    const ambientHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, mode: "ambient", awaitWarm: true },
    );
    assert.ok(ambientHint);
    assert.equal(ambientHint.includes("在场人物事实"), false);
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

test("规则匹配支持大小写与全半角 NFKC 归一化（lore/cards/提及人物/name 兜底）", async () => {
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "name:Alice": {
        subject: "name:Alice",
        names: ["Alice"],
        facts: [{ id: "f-a", subject: "name:Alice", text: "会写前端脚本", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
      "qq:20": {
        subject: "qq:20",
        names: ["Bob"],
        facts: [{ id: "f-b", subject: "qq:20", text: "常画二次元图", at: Date.UTC(2026, 10, 2), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 200,
      },
    },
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
      text: "聊聊 comfyui 和全角ＬｏＲＡ模型，问问 ｂｏｂ 在不在",
    },
    MESSAGES,
  );
  assert.ok(hint);
  assert.equal(hint.includes("会写前端脚本"), true, "name:Alice 应对小写 alice 唯一命中");
  assert.equal(hint.includes("本地生图后端"), true, "lore 应对小写 comfyui 命中");
  assert.equal(hint.includes("调参 LoRA 权重翻车"), true, "card 应对全角 ＬｏＲＡ 命中");
  assert.equal(hint.includes("常画二次元图"), true, "提及人物应对全角 ｂｏｂ 命中");

  // 归一化后同名多于一个仍宁可不注入
  const conflictState: MemoryState = {
    ...state,
    people: {
      "name:Alice": state.people["name:Alice"]!,
      "name:ALICE": {
        subject: "name:ALICE",
        names: ["ALICE"],
        facts: [{ id: "f-a2", subject: "name:ALICE", text: "同名冲突人物", at: Date.UTC(2026, 10, 3), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 300,
      },
    },
  };
  const conflictHint = await recallDynamicMemoryHint(
    conflictState,
    { speakers: [{ subject: "qq:999", name: "alice" }], text: "打个招呼" },
    MESSAGES,
  );
  assert.equal(conflictHint?.includes("会写前端脚本") ?? false, false);
  assert.equal(conflictHint?.includes("同名冲突人物") ?? false, false);
});

test("单人多条 fact 按本轮话题相关性优先挑选并按最新时间补齐 3 条，且不传 queryText 保持最新 3 条兼容", async () => {
  const person = {
    subject: "qq:1",
    names: ["阿强"],
    facts: [
      { id: "f-1", subject: "qq:1", text: "常用 Mac Studio 跑模型", at: Date.UTC(2026, 1, 1), source: "stated" as const, hits: 1 },
      { id: "f-2", subject: "qq:1", text: "在杭州做 iOS 客户端", at: Date.UTC(2026, 2, 1), source: "stated" as const, hits: 1 },
      { id: "f-3", subject: "qq:1", text: "养了两只布偶猫", at: Date.UTC(2026, 3, 1), source: "stated" as const, hits: 1 },
      { id: "f-4", subject: "qq:1", text: "上个月去了趟重庆旅游", at: Date.UTC(2026, 9, 1), source: "stated" as const, hits: 1 },
      { id: "f-5", subject: "qq:1", text: "刚换了静电容键盘", at: Date.UTC(2026, 10, 1), source: "stated" as const, hits: 1 },
      { id: "f-6", subject: "qq:1", text: "本周在加班赶版本", at: Date.UTC(2026, 11, 1), source: "stated" as const, hits: 1 },
    ],
    catchphrases: [],
    updatedAt: Date.UTC(2026, 11, 1),
  };
  const state: MemoryState = { ...emptyMemory(), people: { "qq:1": person } };

  const hint = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:1", name: "阿强" }], text: "最近杭州天气真冷，ios 构建慢吗" },
    MESSAGES,
  );
  assert.ok(hint);
  assert.equal(hint.includes("在杭州做 iOS 客户端"), true, "命中话题的旧 fact 应被优先挑选");
  assert.equal(hint.includes("本周在加班赶版本"), true, "剩余名额按最新时间补齐");
  assert.equal(hint.includes("刚换了静电容键盘"), true, "剩余名额按最新时间补齐");
  assert.equal(hint.includes("上个月去了趟重庆旅游"), false, "第 4 条未命中话题不应挤进 3 条上限");
  assert.ok(hint.indexOf("在杭州做 iOS 客户端") < hint.indexOf("本周在加班赶版本"));

  // 向后兼容：renderDynamicSelection 不传 queryText 时保持纯最新 3 条
  const compat = renderDynamicSelection(
    { presentPeople: [{ person, display: "阿强" }], lore: [], cards: [] },
    MESSAGES,
  );
  assert.ok(compat);
  assert.equal(compat.includes("本周在加班赶版本"), true);
  assert.equal(compat.includes("刚换了静电容键盘"), true);
  assert.equal(compat.includes("上个月去了趟重庆旅游"), true);
  assert.equal(compat.includes("在杭州做 iOS 客户端"), false);
});

test("fact 相关性匹配不被高频停用词误触发（Review Focus #5）", async () => {
  const person = {
    subject: "qq:1",
    names: ["小美"],
    facts: [
      { id: "f-old", subject: "qq:1", text: "平时喜欢看电影", at: Date.UTC(2026, 1, 1), source: "stated" as const, hits: 1 },
      { id: "f-2", subject: "qq:1", text: "养了一只橘猫", at: Date.UTC(2026, 8, 1), source: "stated" as const, hits: 1 },
      { id: "f-3", subject: "qq:1", text: "最近在学法语", at: Date.UTC(2026, 9, 1), source: "stated" as const, hits: 1 },
      { id: "f-4", subject: "qq:1", text: "周六要去爬山", at: Date.UTC(2026, 10, 1), source: "stated" as const, hits: 1 },
      { id: "f-5", subject: "qq:1", text: "刚买了新耳机", at: Date.UTC(2026, 11, 1), source: "stated" as const, hits: 1 },
    ],
    catchphrases: [],
    updatedAt: Date.UTC(2026, 11, 1),
  };
  const state: MemoryState = { ...emptyMemory(), people: { "qq:1": person } };

  const hint = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:1", name: "小美" }], text: "我也喜欢这个，平时经常这样" },
    MESSAGES,
  );
  assert.ok(hint);
  assert.equal(hint.includes("平时喜欢看电影"), false, "高频停用词不得把无关旧 fact 误置顶");
  assert.equal(hint.includes("刚买了新耳机"), true);
  assert.equal(hint.includes("周六要去爬山"), true);
  assert.equal(hint.includes("最近在学法语"), true);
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
    assert.equal(hint.includes("爱发表情包"), true);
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
