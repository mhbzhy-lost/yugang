import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCardEmbedText,
  buildLoreEmbedText,
  embedRecallQuery,
  memoryContentKey,
  readOrWarmMemoryVectors,
  resetMemoryVectorCacheForTest,
} from "../src/memory/vectors.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

function fakeEmbedder(calls: string[][], opts?: { fail?: boolean; delayMs?: number }): EmbeddingClient {
  return {
    modelId: "test-emb-v1",
    dimensions: 3,
    async embedTexts(texts, signal) {
      calls.push([...texts]);
      if (opts?.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      if (opts?.fail) throw new Error("upstream boom");
      return texts.map((t) => {
        let h = 0;
        for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 997;
        return new Float32Array([1, h / 1000, 0]);
      });
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

test("内容寻址缓存：同 id 不同 lore/card 内容交替调用不互删不 thrash，纯命中零写盘，且跳过 person 向量化", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);

    const stateA: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["钻井"], text: "群A的钻井说法", kind: "meme", at: 100, hits: 1 }],
      cards: [{ id: "c-1", text: "群A团建记忆卡片", importance: 4, keys: ["团建"], subjects: [], at: 100 }],
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["岚月"],
          facts: [
            { id: "f-1", subject: "qq:1", text: "群A的钻井事实", at: 100, source: "stated", hits: 0 },
          ],
          catchphrases: [],
          updatedAt: 100,
        },
      },
    };
    const stateB: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["美股"], text: "群B的美股说法", kind: "word", at: 200, hits: 1 }],
    };

    const snapA1 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    assert.equal(snapA1.lore.has("l-1"), true);
    assert.equal(snapA1.cards.has("c-1"), true);
    assert.equal("people" in snapA1, false, "快照不再携带未消费的 people 向量");
    assert.equal(calls.length, 1);
    assert.equal(
      calls.flat().some((t) => t.includes("群A的钻井事实") || t.includes("岚月")),
      false,
      "person 文本不应送入 embedTexts",
    );

    const snapB1 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(snapB1.lore.has("l-1"), true);
    assert.equal(calls.length, 2);
    // 两个不同内容的同 id lore 向量不同，且互不覆盖
    assert.notDeepEqual(snapA1.lore.get("l-1"), snapB1.lore.get("l-1"));

    const mtimeBefore = statSync(cachePath).mtimeMs;
    // 交替再读 A 和 B：全部命中缓存，calls 不再增长，且零磁盘写盘
    const snapA2 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    const snapB2 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(snapA2.lore.get("l-1"), snapA1.lore.get("l-1"));
    assert.deepEqual(snapA2.cards.get("c-1"), snapA1.cards.get("c-1"));
    assert.deepEqual(snapB2.lore.get("l-1"), snapB1.lore.get("l-1"));
    assert.equal(statSync(cachePath).mtimeMs, mtimeBefore);

    const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as { items: Record<string, unknown> };
    assert.ok(persisted.items[memoryContentKey("lore", buildLoreEmbedText(stateA.lore[0]!))]);
    assert.ok(persisted.items[memoryContentKey("lore", buildLoreEmbedText(stateB.lore[0]!))]);
    assert.ok(persisted.items[memoryContentKey("card", buildCardEmbedText(stateA.cards[0]!))]);
    assert.equal(Object.keys(persisted.items).some((k) => k.startsWith("person:")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("加载含遗留 person: 键的旧缓存文件时静默忽略且不触发空写盘，下次写盘自然清理", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-legacy-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);

    const loreItem = { id: "l-1", keys: ["钻井"], text: "岚月挖煤梗", kind: "meme" as const, at: 100, hits: 1 };
    const loreKey = memoryContentKey("lore", buildLoreEmbedText(loreItem));
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        modelId: embedder.modelId,
        dimensions: embedder.dimensions,
        items: {
          "person:deadbeef0123456789abcdef": [1, 0, 0],
          [loreKey]: [0.6, 0.8, 0],
        },
      }),
    );
    const mtimeBefore = statSync(cachePath).mtimeMs;

    const stateOnlyLore: MemoryState = { ...emptyMemory(), lore: [loreItem] };
    const snap = await readOrWarmMemoryVectors({ cachePath, state: stateOnlyLore, embedder, awaitWarm: true });
    assert.deepEqual(snap.lore.get("l-1"), [0.6, 0.8, 0]);
    assert.equal(calls.length, 0, "已有 lore 命中缓存不应触发 embedTexts");
    assert.equal(statSync(cachePath).mtimeMs, mtimeBefore, "仅加载过滤遗留键不应触发空写盘");

    // 新增一条 card 触发正常原子写盘后，落盘文件中不再包含遗留 person: 键
    const stateWithCard: MemoryState = {
      ...stateOnlyLore,
      cards: [{ id: "c-new", text: "新卡片", importance: 3, keys: ["卡片"], subjects: [], at: 200 }],
    };
    const snap2 = await readOrWarmMemoryVectors({ cachePath, state: stateWithCard, embedder, awaitWarm: true });
    assert.equal(snap2.cards.has("c-new"), true);
    assert.equal(calls.length, 1);
    const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as { items: Record<string, unknown> };
    assert.equal(Object.keys(persisted.items).some((k) => k.startsWith("person:")), false);
    assert.ok(persisted.items[loreKey]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内部超时与上游异常 fail-open（不抛 AbortError），外部 abort 原样上抛，损坏缓存自动重建", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-err-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    writeFileSync(cachePath, "{broken json");
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["测试"], text: "正文", kind: "word", at: 100, hits: 0 }],
    };

    // Review Focus #2: 内部超时不抛异常，返回 undefined / 空快照
    const slow = fakeEmbedder([], { delayMs: 200 });
    assert.equal(await embedRecallQuery("测试查询", slow, { timeoutMs: 30 }), undefined);
    const slowSnap = await readOrWarmMemoryVectors({ cachePath, state, embedder: slow, timeoutMs: 30, awaitWarm: true });
    assert.equal(slowSnap.lore.size, 0);

    // 外部 abort 上抛 AbortError
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => embedRecallQuery("测试查询", slow, { signal: ac.signal }), { name: "AbortError" });

    // 上游异常 fail-open
    const broken = fakeEmbedder([], { fail: true });
    assert.equal(await embedRecallQuery("测试查询", broken), undefined);

    // 损坏缓存后正常 embedder 自动重建
    const ok = fakeEmbedder([]);
    const recovered = await readOrWarmMemoryVectors({ cachePath, state, embedder: ok, awaitWarm: true });
    assert.equal(recovered.lore.has("l-1"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("维度不匹配与连续失败触发熔断冷却，避免每轮反复重算或空等", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-cb-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const calls: string[][] = [];
    const mismatchEmbedder: EmbeddingClient = {
      modelId: "bad-dim-v1",
      dimensions: 3,
      async embedTexts(texts) {
        calls.push([...texts]);
        // 故意返回错误维度（2 维 != 3 维）
        return texts.map(() => new Float32Array([1, 0]));
      },
      async probe() { return { ok: true, dimensions: 2, latencyMs: 1 }; },
    };
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["测试"], text: "正文", kind: "word", at: 100, hits: 0 }],
    };

    // 触发 3 次维度不匹配后进入熔断冷却
    for (let i = 0; i < 3; i++) {
      assert.equal(await embedRecallQuery("测试查询", mismatchEmbedder), undefined);
    }
    const callsAfterTrip = calls.length;
    // 熔断期内不再发远端请求
    assert.equal(await embedRecallQuery("测试查询", mismatchEmbedder), undefined);
    await readOrWarmMemoryVectors({ cachePath, state, embedder: mismatchEmbedder, awaitWarm: true });
    assert.equal(calls.length, callsAfterTrip);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
