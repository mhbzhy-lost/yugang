import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { buildRecallQueryText, buildShardRecallScope } from "../src/memory/scope.ts";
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
