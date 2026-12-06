import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPersonEmbedText,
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

test("内容寻址缓存：同 subject 不同私有事实交替调用不互删不 thrash，纯命中零写盘", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);

    const stateA: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["钻井"], text: "岚月挖煤梗", kind: "meme", at: 100, hits: 1 }],
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["岚月"],
          facts: [
            { id: "f-1", subject: "qq:1", text: "群A的钻井事实", at: 100, source: "stated", hits: 0 },
            { id: "f-old", subject: "qq:1", text: "已失效旧事实", at: 50, invalidAt: 90, source: "stated", hits: 0 },
          ],
          catchphrases: [],
          updatedAt: 100,
        },
      },
    };
    const stateB: MemoryState = {
      ...emptyMemory(),
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["岚月"],
          facts: [{ id: "f-2", subject: "qq:1", text: "群B的美股事实", at: 200, source: "stated", hits: 0 }],
          catchphrases: [],
          updatedAt: 200,
        },
      },
    };

    // Review Focus #4: 失效事实不进向量文本
    assert.equal(buildPersonEmbedText(stateA.people["qq:1"]!).includes("已失效旧事实"), false);

    const snapA1 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    assert.equal(snapA1.people.has("qq:1"), true);
    assert.equal(snapA1.lore.has("l-1"), true);
    assert.equal(calls.length, 1);

    const snapB1 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(snapB1.people.has("qq:1"), true);
    assert.equal(calls.length, 2);
    // Review Focus #1: 两个不同私有事实的向量不同，且互不覆盖
    assert.notDeepEqual(snapA1.people.get("qq:1"), snapB1.people.get("qq:1"));

    const mtimeBefore = statSync(cachePath).mtimeMs;
    // 交替再读 A 和 B：全部命中缓存，calls 不再增长，且零磁盘写盘
    const snapA2 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    const snapB2 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(snapA2.people.get("qq:1"), snapA1.people.get("qq:1"));
    assert.deepEqual(snapB2.people.get("qq:1"), snapB1.people.get("qq:1"));
    assert.equal(statSync(cachePath).mtimeMs, mtimeBefore);

    const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as { items: Record<string, unknown> };
    assert.ok(persisted.items[memoryContentKey("person", buildPersonEmbedText(stateA.people["qq:1"]!))]);
    assert.ok(persisted.items[memoryContentKey("person", buildPersonEmbedText(stateB.people["qq:1"]!))]);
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
