import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmbeddingUnavailableError, l2Normalize, type EmbeddingClient } from "../src/slang/embed.ts";
import { isSlangLookupGap } from "../src/slang/feedback.ts";
import { retrieveSlang, suggestSearchQueries } from "../src/slang/retrieve.ts";
import { SlangStore } from "../src/slang/store.ts";
import type { SlangEntryInput, SlangVectorView } from "../src/slang/types.ts";

const DAY_MS = 86_400_000;
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-retrieve-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

function makeDbPath(name: string): string {
  return join(WORK, `${name}.db`);
}

function makeEntry(overrides: Partial<SlangEntryInput> & { id: string; canonicalName: string }): SlangEntryInput {
  return {
    kind: "entity_trope",
    aliases: [],
    entities: [],
    associations: [],
    meaning: "测试释义",
    usageHint: "测试用法",
    volatility: "seasonal",
    firstSeen: "2024",
    confidence: 0.9,
    sourceKind: "manual",
    ...overrides,
  };
}

function makeFakeEmbedder(
  handler: (texts: readonly string[], signal?: AbortSignal) => Promise<Float32Array[]> | Float32Array[],
  dimensions = 4,
): EmbeddingClient {
  return {
    modelId: "text-embedding-v4",
    dimensions,
    async embedTexts(texts, signal) {
      return await handler(texts, signal);
    },
    async probe() {
      return { ok: true, dimensions, latencyMs: 1 };
    },
  };
}

function seedKoreaSunAndDistractor(store: SlangStore, vectors?: Partial<Record<SlangVectorView, Float32Array>>): void {
  store.upsertEntry(
    makeEntry({
      id: "korea-sun",
      canonicalName: "朝鲜太阳梗",
      kind: "entity_trope",
      aliases: ["将军的恩情", "太阳梗"],
      entities: ["金正恩", "朝鲜"],
      associations: ["太阳", "升温", "放晴", "恩情"],
      meaning: "网民常将朝鲜领导人与太阳、升温、放晴等意象做反讽关联",
      usageHint: "将朝鲜领导人新闻与升温/放晴新闻拼图调侃",
      volatility: "evergreen",
      sourceKind: "seed",
    }),
    vectors,
    "seed",
  );

  store.upsertEntry(
    makeEntry({
      id: "huabei-weather",
      canonicalName: "华北气象",
      kind: "event",
      aliases: [],
      entities: ["华北"],
      associations: ["冷空气", "降雪"],
      meaning: "普通天气科普词条",
      usageHint: "气象预报相关",
      volatility: "seasonal",
      sourceKind: "manual",
    }),
    undefined,
    "seed",
  );
}

test("核心端到端案例：金正恩访华 + 华北升温命中朝鲜太阳梗 high 并递增 hitCount", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("korea-sun-e2e"), { now: () => baseNow });
  try {
    seedKoreaSunAndDistractor(store);
    const embedder = makeFakeEmbedder((texts) =>
      texts.map(() => l2Normalize([1, 0, 0, 0])),
    );

    const hitTime = baseNow + 5_000;
    const res = await retrieveSlang(
      store,
      embedder,
      {
        entities: ["金正恩"],
        clues: ["访华", "升温"],
        query: "金正恩访华 华北普遍升温",
      },
      { now: () => hitTime },
    );

    assert.equal(res.degraded, false);
    assert.equal(res.matchLevel, "high");
    assert.equal(res.bridgeMatched, true);
    assert.deepEqual(res.suggestedSearchQueries, []);
    assert.ok(res.hits.length >= 1);

    const top1 = res.hits[0]!;
    assert.equal(top1.entry.id, "korea-sun");
    assert.equal(top1.entry.canonicalName, "朝鲜太阳梗");
    assert.equal(top1.entityMatched, true);
    assert.equal(top1.bridgeMatched, true);
    assert.ok(top1.matchedAssociations.includes("升温"));
    assert.ok(top1.sources.includes("entity"));
    assert.ok(top1.sources.includes("association"));

    const persisted = store.getEntry("korea-sun")!;
    assert.equal(persisted.hitCount, 1);
    assert.equal(persisted.lastHitAt, hitTime);
  } finally {
    store.close();
  }
});

test("桥接断裂（Bridge Gap）：实体命中但线索未桥接 -> medium、返回 2 条搜索词且绝不刷新 last_hit_at (S5)", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("bridge-gap"), { now: () => baseNow });
  try {
    seedKoreaSunAndDistractor(store, {
      entity_alias: l2Normalize([1, 0, 0, 0]),
      association: l2Normalize([0, 1, 0, 0]),
      meaning: l2Normalize([0, 0, 1, 0]),
    });

    // 即便 query 向量与 entity_alias 极高相似，只要 clues 向量与词条无桥接（< 0.68）且词面未命中，仍属桥接断裂 medium
    const embedder = makeFakeEmbedder((texts) =>
      texts.map((text) => {
        if (text.includes("联名鞋")) {
          return l2Normalize([0, 0, 0, 1]);
        }
        return l2Normalize([1, 0, 0, 0]);
      }),
    );

    const res = await retrieveSlang(
      store,
      embedder,
      {
        entities: ["金正恩"],
        clues: ["最新某未知联名鞋"],
      },
      { now: () => baseNow + 10_000 },
    );

    assert.equal(res.matchLevel, "medium");
    assert.equal(res.bridgeMatched, false);
    assert.equal(res.hits[0]?.entry.id, "korea-sun");
    assert.equal(res.hits[0]?.entityMatched, true);
    assert.equal(res.hits[0]?.bridgeMatched, false);
    assert.deepEqual(res.suggestedSearchQueries, [
      "金正恩 最新某未知联名鞋 什么梗",
      "金正恩 外号 梗 调侃",
    ]);

    const persisted = store.getEntry("korea-sun")!;
    assert.equal(persisted.hitCount, 0);
    assert.equal(persisted.lastHitAt, null);
  } finally {
    store.close();
  }
});

test("完全未收录新梗：matchLevel === none、hits 为空且返回搜索建议", async () => {
  const store = new SlangStore(makeDbPath("unknown-slang"));
  try {
    seedKoreaSunAndDistractor(store);
    const res = await retrieveSlang(store, undefined, { query: "某全新抽象词" });

    assert.equal(res.matchLevel, "none");
    assert.equal(res.hits.length, 0);
    assert.equal(res.bridgeMatched, false);
    assert.deepEqual(res.suggestedSearchQueries, ["某全新抽象词 什么梗 出处"]);
  } finally {
    store.close();
  }
});

test("Review Focus #1 无向量降级：embedder 缺失或抛 EmbeddingUnavailableError 时正常命中且不泄露异常", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("degraded"), { now: () => baseNow });
  try {
    seedKoreaSunAndDistractor(store);

    const resNoEmbedder = await retrieveSlang(
      store,
      undefined,
      {
        entities: ["金正恩"],
        clues: ["访华", "升温"],
        query: "金正恩访华 华北普遍升温",
      },
      { now: () => baseNow + 1_000 },
    );
    assert.equal(resNoEmbedder.degraded, true);
    assert.ok(resNoEmbedder.degradedReason);
    assert.equal(resNoEmbedder.matchLevel, "high");
    assert.equal(resNoEmbedder.bridgeMatched, true);
    assert.equal(resNoEmbedder.hits[0]?.entry.id, "korea-sun");

    const failingEmbedder = makeFakeEmbedder(async () => {
      throw new EmbeddingUnavailableError("http_error", "Embedding HTTP 403: forbidden");
    });

    const resErr = await retrieveSlang(
      store,
      failingEmbedder,
      {
        entities: ["金正恩"],
        clues: ["访华", "升温"],
        query: "金正恩访华 华北普遍升温",
      },
      { now: () => baseNow + 2_000 },
    );
    assert.equal(resErr.degraded, true);
    assert.ok(resErr.degradedReason?.includes("http_error"));
    assert.equal(resErr.matchLevel, "high");
    assert.equal(resErr.bridgeMatched, true);
    assert.equal(resErr.hits[0]?.entry.id, "korea-sun");

    const controller = new AbortController();
    const abortEmbedder = makeFakeEmbedder(async () => {
      controller.abort(new DOMException("cancelled", "AbortError"));
      throw new DOMException("cancelled", "AbortError");
    });
    await assert.rejects(
      () =>
        retrieveSlang(
          store,
          abortEmbedder,
          { entities: ["金正恩"], clues: ["升温"] },
          { signal: controller.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
  } finally {
    store.close();
  }
});

test("路 B 向量桥接（>= 0.68）与路 D 纯向量分档（high >= 0.72 / medium 0.55-0.72 / low < 0.55）", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("vector-thresholds"), { now: () => baseNow });
  try {
    store.upsertEntry(
      makeEntry({
        id: "korea-sun",
        canonicalName: "朝鲜太阳梗",
        entities: ["金正恩"],
        associations: ["太阳", "升温"],
        volatility: "evergreen",
        sourceKind: "seed",
      }),
      {
        entity_alias: l2Normalize([1, 0, 0, 0]),
        association: l2Normalize([0, 1, 0, 0]),
        meaning: l2Normalize([0, 0, 1, 0]),
      },
    );

    // 1. 路 B 语义向量桥接：clue "天气变暖" 未词面命中，但 clue 向量与 association 相似度 >= 0.68
    const bridgeVec = l2Normalize([0, 0.8, 0.6, 0]); // dot with [0,1,0,0] = 0.8 >= 0.68
    const bridgeEmbedder = makeFakeEmbedder((texts) =>
      texts.map((t) => (t === "天气变暖" ? bridgeVec : l2Normalize([0.5, 0.5, 0.5, 0]))),
    );
    const bridgeRes = await retrieveSlang(
      store,
      bridgeEmbedder,
      { entities: ["金正恩"], clues: ["天气变暖"] },
      { now: () => baseNow + 1_000 },
    );
    assert.equal(bridgeRes.bridgeMatched, true);
    assert.equal(bridgeRes.matchLevel, "high");
    assert.ok(bridgeRes.hits[0]?.sources.includes("association"));

    // 2. 路 D 纯向量 >= 0.72 -> high，刷新 hitCount
    const highVec = l2Normalize([0, 0, 0.8, 0.6]); // dot with meaning [0,0,1,0] = 0.8 >= 0.72
    const highEmbedder = makeFakeEmbedder((texts) => texts.map(() => highVec));
    const highRes = await retrieveSlang(
      store,
      highEmbedder,
      { query: "毫无词面重合的语义询问" },
      { now: () => baseNow + 2_000 },
    );
    assert.equal(highRes.matchLevel, "high");
    assert.equal(store.getEntry("korea-sun")!.hitCount, 2);

    // 3. 路 D 纯向量 0.55..0.72 -> medium，不刷新 lastHitAt
    const medVec = l2Normalize([0, 0, 0.6, 0.8]); // dot = 0.6
    const medEmbedder = makeFakeEmbedder((texts) => texts.map(() => medVec));
    const medRes = await retrieveSlang(
      store,
      medEmbedder,
      { query: "擦边语义询问" },
      { now: () => baseNow + 3_000 },
    );
    assert.equal(medRes.matchLevel, "medium");
    assert.equal(store.getEntry("korea-sun")!.hitCount, 2);
    assert.equal(store.getEntry("korea-sun")!.lastHitAt, baseNow + 2_000);

    // 4. 路 D 纯向量 < 0.55 且无精确锚定 -> low，生成推荐搜索词且不刷新 lastHitAt
    const lowVec = l2Normalize([0, 0, 0.4, Math.sqrt(1 - 0.16)]); // dot = 0.4 < 0.55
    const lowEmbedder = makeFakeEmbedder((texts) => texts.map(() => lowVec));
    const lowRes = await retrieveSlang(
      store,
      lowEmbedder,
      { query: "不相关长句询问" },
      { now: () => baseNow + 4_000 },
    );
    assert.equal(lowRes.matchLevel, "low");
    assert.deepEqual(lowRes.suggestedSearchQueries, ["不相关长句询问 什么梗 出处"]);
    assert.equal(store.getEntry("korea-sun")!.hitCount, 2);
  } finally {
    store.close();
  }
});

test("seasonal 超过 90 天零命中乘以 0.85 衰减，同分下新词条排在前面", async () => {
  const createdOld = 1_750_000_000_000;
  const createdFresh = createdOld + 95 * DAY_MS;
  const queryNow = createdOld + 100 * DAY_MS;

  const dbPath = makeDbPath("seasonal-decay");
  const storeOld = new SlangStore(dbPath, { now: () => createdOld });
  storeOld.upsertEntry(
    makeEntry({
      id: "old-seasonal",
      canonicalName: "测试季节梗旧",
      aliases: ["共指梗"],
      entities: ["测试实体"],
      associations: ["共指线索"],
      volatility: "seasonal",
      confidence: 0.9,
    }),
  );
  storeOld.close();

  const storeFresh = new SlangStore(dbPath, { now: () => createdFresh });
  storeFresh.upsertEntry(
    makeEntry({
      id: "fresh-seasonal",
      canonicalName: "测试季节梗新",
      aliases: ["共指梗"],
      entities: ["测试实体"],
      associations: ["共指线索"],
      volatility: "seasonal",
      confidence: 0.9,
    }),
  );

  try {
    const beforeDecayRes = await retrieveSlang(
      storeFresh,
      undefined,
      { entities: ["测试实体"], clues: ["共指线索"] },
      { now: () => createdOld + 10 * DAY_MS },
    );
    const oldScoreBefore = beforeDecayRes.hits.find((h) => h.entry.id === "old-seasonal")!.score;

    const res = await retrieveSlang(
      storeFresh,
      undefined,
      { entities: ["测试实体"], clues: ["共指线索"] },
      { now: () => queryNow },
    );

    assert.equal(res.hits.length, 2);
    assert.equal(res.hits[0]!.entry.id, "fresh-seasonal");
    assert.equal(res.hits[1]!.entry.id, "old-seasonal");
    const ratio = res.hits[1]!.score / oldScoreBefore;
    assert.ok(Math.abs(ratio - 0.85) < 1e-9, `expected 0.85 ratio, got ${ratio}`);
  } finally {
    storeFresh.close();
  }
});

test("纯词面规范名/别名直查 high、纯弱 FTS 低分、已归档过滤与 suggestSearchQueries 去重截断", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("misc-contracts"), { now: () => baseNow });
  try {
    store.upsertEntry(
      makeEntry({
        id: "hakimi",
        canonicalName: "哈基米",
        kind: "slang",
        aliases: ["基米"],
        meaning: "原本指蜂蜜水后演变为对可爱小动物的代称",
        volatility: "evergreen",
        sourceKind: "seed",
      }),
    );
    store.upsertEntry(
      makeEntry({
        id: "huabei-weather",
        canonicalName: "华北气象",
        entities: ["华北"],
        associations: ["冷空气"],
        meaning: "普通天气科普词条",
      }),
    );
    store.upsertEntry(
      makeEntry({
        id: "stale-ephemeral",
        canonicalName: "过期热梗",
        entities: ["过期实体"],
        volatility: "ephemeral",
        sourceKind: "hotlist",
      }),
    );
    store.archiveStale(baseNow + 31 * DAY_MS);

    const exactAliasRes = await retrieveSlang(
      store,
      undefined,
      { query: "群友发的哈基米是什么意思" },
      { now: () => baseNow + 100 },
    );
    assert.equal(exactAliasRes.matchLevel, "high");
    assert.equal(exactAliasRes.hits[0]?.entry.id, "hakimi");

    const weakFtsRes = await retrieveSlang(
      store,
      undefined,
      { query: "华北普遍升温" },
      { now: () => baseNow + 200 },
    );
    assert.equal(weakFtsRes.matchLevel, "low");
    assert.deepEqual(weakFtsRes.suggestedSearchQueries, ["华北普遍升温 什么梗 出处"]);
    assert.equal(store.getEntry("huabei-weather")!.hitCount, 0);

    const archivedRes = await retrieveSlang(store, undefined, { entities: ["过期实体"] });
    assert.equal(archivedRes.matchLevel, "none");
    assert.equal(archivedRes.hits.length, 0);

    const q1 = suggestSearchQueries({ entities: ["甲方", "甲方"], clues: ["画饼"], query: "甲方画饼" });
    assert.ok(q1.length <= 2);
    assert.deepEqual(q1, ["甲方 画饼 什么梗", "甲方 外号 梗 调侃"]);
    assert.deepEqual(suggestSearchQueries({}), []);
  } finally {
    store.close();
  }
});

test("C2 回归: 库外实体不误判 bridgeMatched 且路 B 仅比对 association 视图（不被 Top-20 截断）", async () => {
  const baseNow = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("c2-bridge"), { now: () => baseNow });
  try {
    seedKoreaSunAndDistractor(store, {
      entity_alias: l2Normalize([1, 0, 0, 0]),
      association: l2Normalize([0, 1, 0, 0]),
      meaning: l2Normalize([0, 0, 1, 0]),
    });

    // 1. 库外实体“马斯克”+ 库内关联词“升温”：不得因为词面命中升温而置 bridgeMatched = true
    const muskInput = { entities: ["马斯克"], clues: ["升温"], query: "马斯克 升温" };
    const muskRes = await retrieveSlang(store, undefined, muskInput, { now: () => baseNow + 100 });
    assert.equal(muskRes.bridgeMatched, false);
    assert.notEqual(muskRes.matchLevel, "high");
    assert.ok(muskRes.suggestedSearchQueries.length > 0, "必须返回推荐搜词");
    assert.equal(isSlangLookupGap(muskInput, muskRes), true, "缺口判定必须为 true");

    // 2. 实体/别名放在 clues 中（金正恩 + clues:["朝鲜"]），embed("朝鲜") 与 entity_alias 同向 [1,0,0,0]、与 association 正交：
    //    路 B 仅比对 association 视图，不得假阳性触发向量桥接
    const aliasInClueEmbedder = makeFakeEmbedder((texts) =>
      texts.map((t) => (t === "朝鲜" ? l2Normalize([1, 0, 0, 0]) : l2Normalize([0.5, 0, 0, 0.5]))),
    );
    const aliasInput = { entities: ["金正恩"], clues: ["朝鲜"] };
    const aliasRes = await retrieveSlang(store, aliasInClueEmbedder, aliasInput, { now: () => baseNow + 200 });
    assert.equal(aliasRes.bridgeMatched, false);
    assert.equal(aliasRes.matchLevel, "medium");
    assert.ok(aliasRes.suggestedSearchQueries.length > 0);
    assert.equal(isSlangLookupGap(aliasInput, aliasRes), true);

    // 3. 超过 20 条高分干扰词条占满全局 Top-20 时，已锚定实体候选仍应通过 scoreEntryView 命中 association 向量桥接
    const clueVec = l2Normalize([0, 0.8, 0.6, 0]); // 与 korea-sun association [0,1,0,0] 相似度 0.8 >= 0.68
    const distractorHigherVec = l2Normalize([0, 0.8, 0.6, 0]); // 与 clueVec 相似度 1.0 > 0.8
    for (let i = 0; i < 25; i++) {
      store.upsertEntry(
        makeEntry({
          id: `distractor-${i}`,
          canonicalName: `干扰词-${i}`,
          entities: [`干扰实体-${i}`],
          associations: [`干扰意象-${i}`],
        }),
        {
          entity_alias: l2Normalize([0, 0, 0, 1]),
          association: distractorHigherVec,
          meaning: l2Normalize([0, 0, 0, 1]),
        },
      );
    }
    // clueVec 与 distractor association 相似度 1.0，与 korea-sun association [0,1,0,0] 相似度 0.8 >= 0.68
    const top20BypassEmbedder = makeFakeEmbedder((texts) =>
      texts.map((t) => (t === "暖意袭来" ? clueVec : l2Normalize([0, 0, 0, 1]))),
    );
    const bypassRes = await retrieveSlang(
      store,
      top20BypassEmbedder,
      { entities: ["金正恩"], clues: ["暖意袭来"] },
      { now: () => baseNow + 300 },
    );
    assert.equal(bypassRes.hits[0]?.entry.id, "korea-sun");
    assert.equal(bypassRes.bridgeMatched, true);
    assert.equal(bypassRes.matchLevel, "high");
  } finally {
    store.close();
  }
});
