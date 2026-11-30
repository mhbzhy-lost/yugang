import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  SlangStore,
  buildSafeFtsQuery,
  normalizeTerm,
  tokenizeForFts,
} from "../src/slang/store.ts";
import type { SlangEntryInput, SlangVectorView } from "../src/slang/types.ts";

const DAY_MS = 86_400_000;
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-store-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

function makeDbPath(name: string): string {
  return join(WORK, `${name}.db`);
}

function l2(values: number[]): Float32Array {
  let sum = 0;
  for (const v of values) sum += v * v;
  const norm = Math.sqrt(sum) || 1;
  return new Float32Array(values.map((v) => v / norm));
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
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

test("建库 WAL/busy_timeout/6 表与重开实例 Float32Array BLOB 还原精度 < 1e-6 (M7)", () => {
  const dbPath = makeDbPath("m7-roundtrip");
  const store1 = new SlangStore(dbPath);

  const vecEntity = l2([0.81, -0.32, 0.14, 0.45, -0.11, 0.27, -0.63, 0.09]);
  const vecAssoc = l2([0.12, 0.77, -0.44, 0.19, 0.52, -0.28, 0.31, -0.15]);
  const vecMean = l2([-0.25, 0.18, 0.66, -0.41, 0.33, 0.59, 0.08, -0.22]);

  const vectors: Record<SlangVectorView, Float32Array> = {
    entity_alias: vecEntity,
    association: vecAssoc,
    meaning: vecMean,
  };

  store1.upsertEntry(
    makeEntry({
      id: "korea-sun",
      canonicalName: "朝鲜太阳梗",
      aliases: ["Kim", "将军的恩情"],
      entities: ["金正恩", "朝鲜"],
      associations: ["太阳", "升温", "放晴", "恩情"],
      meaning: "网民常将朝鲜领导人与太阳、升温、放晴等意象做反讽关联",
      usageHint: "将朝鲜领导人新闻与升温/放晴新闻拼图调侃",
      sourceKind: "seed",
      volatility: "evergreen",
    }),
    vectors,
    "seed",
  );

  store1.upsertEntry(
    makeEntry({
      id: "huabei-weather",
      canonicalName: "华北气象",
      entities: ["华北"],
      associations: ["冷空气", "降雪"],
      meaning: "普通天气科普词条",
    }),
    {
      entity_alias: l2([-0.5, 0.1, -0.2, 0.3, 0.4, -0.6, 0.1, 0.2]),
      association: l2([0.3, -0.4, 0.5, -0.1, -0.2, 0.4, -0.3, 0.5]),
      meaning: l2([0.1, -0.2, -0.3, 0.4, -0.5, 0.2, 0.6, -0.1]),
    },
    "seed",
  );

  const queryVec = l2([0.15, 0.74, -0.4, 0.22, 0.5, -0.3, 0.28, -0.12]);
  const expectedScore = cosine(queryVec, vecAssoc);
  const hits1 = store1.searchVectors(queryVec, 5);
  assert.equal(hits1[0]?.entryId, "korea-sun");
  assert.equal(hits1[0]?.bestView, "association");
  assert.ok(Math.abs(hits1[0]!.score - expectedScore) < 1e-6);

  store1.close();

  // 检查 WAL、busy_timeout 与 6 张表结构
  const rawDb = new DatabaseSync(dbPath);
  const journalRow = rawDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  assert.equal(journalRow.journal_mode.toLowerCase(), "wal");
  const tables = rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
    .all() as { name: string }[];
  const tableNames = new Set(tables.map((t) => t.name));
  for (const required of ["entries", "entry_vectors", "entries_fts", "entry_history", "miss_log", "meta"]) {
    assert.ok(tableNames.has(required), `缺少表 ${required}`);
  }
  rawDb.close();

  // 重开新 SlangStore 实例，从磁盘 BLOB 还原 Float32Array
  const store2 = new SlangStore(dbPath);
  const timeoutRow = store2.getMeta("schema_version");
  assert.equal(timeoutRow, "1");

  const hits2 = store2.searchVectors(queryVec, 5);
  assert.equal(hits2[0]?.entryId, "korea-sun");
  assert.equal(hits2[0]?.bestView, "association");
  assert.ok(
    Math.abs(hits2[0]!.score - expectedScore) < 1e-6,
    `磁盘还原余弦偏差过大: got ${hits2[0]!.score}, expected ${expectedScore}`,
  );

  assert.equal(normalizeTerm("  ＫＩＭ  "), "kim");
  const byEntity = store2.findByEntityOrAlias(["金正恩"]);
  assert.equal(byEntity.length, 1);
  assert.equal(byEntity[0]!.id, "korea-sun");

  const byAliasNorm = store2.findByEntityOrAlias(["  ＫＩＭ  "]);
  assert.equal(byAliasNorm.length, 1);
  assert.equal(byAliasNorm[0]!.id, "korea-sun");

  const byName = store2.findByCanonicalName("朝鲜太阳梗");
  assert.equal(byName?.id, "korea-sun");

  const stats = store2.stats();
  assert.equal(stats.totalEntries, 2);
  assert.equal(stats.activeEntries, 2);
  assert.equal(stats.archivedEntries, 0);
  assert.equal(stats.vectorizedEntries, 2);
  assert.equal(stats.vectorCount, 6);

  store2.close();
});

test("回滚与无向量合并一致性防漂移 (C4)", () => {
  const dbPath = makeDbPath("c4-drift");
  const store = new SlangStore(dbPath);

  const v1Vec = l2([1, 0, 0, 0]);
  const v3Vec = l2([0, 1, 0, 0]);
  const rollbackVec = l2([0, 0, 1, 0]);

  // v1 带向量写入
  store.upsertEntry(
    makeEntry({
      id: "entry-1",
      canonicalName: "初版热梗",
      meaning: "初版释义阿尔法",
      associations: ["太阳"],
    }),
    { meaning: v1Vec },
    "init",
  );
  const rev1 = Number(store.getMeta("vectors_rev"));
  assert.ok(rev1 >= 1);
  assert.equal(store.searchVectors(v1Vec, 5).length, 1);

  // v2 修改文本字段但不传 vectors -> 必须清空旧向量并留存 v1 快照
  store.upsertEntry(
    makeEntry({
      id: "entry-1",
      canonicalName: "二版热梗",
      meaning: "二版释义贝塔",
      associations: ["升温"],
    }),
    undefined,
    "merge_no_embed",
  );
  const rev2 = Number(store.getMeta("vectors_rev"));
  assert.equal(rev2, rev1 + 1);
  assert.equal(store.getEntry("entry-1")?.meaning, "二版释义贝塔");
  assert.equal(store.searchVectors(v1Vec, 5).length, 0, "文本变更且无向量时旧向量必须清空");

  // v3 带新向量写入
  store.upsertEntry(
    makeEntry({
      id: "entry-1",
      canonicalName: "三版热梗",
      meaning: "三版释义伽马",
      associations: ["放晴"],
    }),
    { meaning: v3Vec },
    "update_v3",
  );
  const rev3 = Number(store.getMeta("vectors_rev"));
  assert.equal(rev3, rev2 + 1);
  assert.equal(store.searchVectors(v3Vec, 5).length, 1);
  assert.equal(store.searchFts(["伽马"]).length, 1);

  // 回滚到 v2（不传 vectors）-> 恢复 v2 文本与 FTS5，且清空 entry_vectors
  const rolledToV2 = store.rollbackEntry("entry-1");
  assert.equal(rolledToV2?.canonicalName, "二版热梗");
  assert.equal(rolledToV2?.meaning, "二版释义贝塔");
  const rev4 = Number(store.getMeta("vectors_rev"));
  assert.equal(rev4, rev3 + 1);
  assert.equal(store.searchVectors(v3Vec, 5).length, 0, "无向量回滚必须清空 entry_vectors");
  assert.equal(store.searchFts(["伽马"]).length, 0, "回滚后 FTS5 应清除 v3 文本");
  assert.equal(store.searchFts(["贝塔"]).length, 1, "回滚后 FTS5 应命中 v2 文本");

  // 再次回滚到 v1（传入新向量）-> 恢复 v1 文本并写入新向量
  const rolledToV1 = store.rollbackEntry("entry-1", { meaning: rollbackVec });
  assert.equal(rolledToV1?.canonicalName, "初版热梗");
  assert.equal(rolledToV1?.meaning, "初版释义阿尔法");
  const rev5 = Number(store.getMeta("vectors_rev"));
  assert.equal(rev5, rev4 + 1);
  const hitsRollback = store.searchVectors(rollbackVec, 5);
  assert.equal(hitsRollback.length, 1);
  assert.equal(hitsRollback[0]!.entryId, "entry-1");
  assert.equal(store.searchFts(["阿尔法"]).length, 1);

  // 无更多历史时返回 undefined
  assert.equal(store.rollbackEntry("entry-1"), undefined);

  store.close();
});

test("FTS5 特殊字符安全防崩溃与 CJK 2-gram 子串命中 (Review Focus #4)", () => {
  const dbPath = makeDbPath("fts5-safe");
  const store = new SlangStore(dbPath);

  assert.equal(tokenizeForFts("梗"), "梗");
  assert.equal(tokenizeForFts("华北普遍升温"), "华北 北普 普遍 遍升 升温");
  assert.equal(tokenizeForFts("C++ 太阳"), "c 太阳");
  assert.equal(buildSafeFtsQuery(["???", "", '"""']), undefined);

  store.upsertEntry(
    makeEntry({
      id: "sun",
      canonicalName: "太阳升温梗",
      meaning: "华北普遍升温与太阳意象关联",
      associations: ["太阳", "升温"],
    }),
  );
  store.upsertEntry(
    makeEntry({
      id: "cpp",
      canonicalName: "C++梗",
      aliases: ["a:b", 'foo"bar*'],
      meaning: "包含特殊符号的测试词条",
    }),
  );

  // 含各种 FTS5 危险字符不抛错且能命中含“太阳”的词条
  const hits = store.searchFts(["C++", "a:b", 'foo"bar*', "???", '"unclosed', "AND OR NOT NEAR", "太阳"]);
  assert.ok(hits.some((h) => h.entryId === "sun"));

  // 中文 2-gram 子串命中
  const subHits = store.searchFts(["升温"]);
  assert.equal(subHits.length, 1);
  assert.equal(subHits[0]!.entryId, "sun");

  // 纯符号/空串绝不抛 SQL 异常
  assert.deepEqual(store.searchFts(["???", "", '"""', ":::", "***()"]), []);

  store.close();
});

test("archiveStale Auto-TTL、recordHit 保活与 miss_log 清理及 pending 上限 200 (S6)", () => {
  const dbPath = makeDbPath("ttl-and-miss");
  let now = 1_700_000_000_000;
  const store = new SlangStore(dbPath, { now: () => now });

  store.upsertEntry(
    makeEntry({
      id: "eph-idle",
      canonicalName: "短命闲置梗",
      volatility: "ephemeral",
      sourceKind: "web_feedback",
    }),
  );
  store.upsertEntry(
    makeEntry({
      id: "eph-hit",
      canonicalName: "短命命中梗",
      volatility: "ephemeral",
      sourceKind: "hotlist",
    }),
  );
  store.upsertEntry(
    makeEntry({
      id: "sea-idle",
      canonicalName: "季节性梗",
      volatility: "seasonal",
      sourceKind: "wiki",
    }),
  );
  store.upsertEntry(
    makeEntry({
      id: "ever-idle",
      canonicalName: "常青梗",
      volatility: "evergreen",
      sourceKind: "manual",
    }),
  );
  store.upsertEntry(
    makeEntry({
      id: "seed-idle",
      canonicalName: "种子永生梗",
      volatility: "ephemeral",
      sourceKind: "seed",
    }),
  );

  // miss_log：2 条已处理 + 1 条 pending
  const mIngested = store.appendMissLog({
    entities: ["实体1"],
    clues: ["线索1"],
    query: "q1",
    searchQueries: ["sq1"],
    snippets: ["snip1"],
  });
  const mIgnored = store.appendMissLog({
    entities: ["实体2"],
    clues: [],
    query: "q2",
    searchQueries: ["sq2"],
    snippets: ["snip2"],
  });
  const mPending = store.appendMissLog({
    entities: ["实体3"],
    clues: [],
    query: "q3",
    searchQueries: ["sq3"],
    snippets: ["snip3"],
  });
  store.markMissStatus(mIngested, "ingested", now);
  store.markMissStatus(mIgnored, "ignored", now);

  // 第 10 天：eph-hit 命中续命
  now += 10 * DAY_MS;
  store.recordHit("eph-hit", now);
  assert.equal(store.getEntry("eph-hit")?.hitCount, 1);
  assert.equal(store.getEntry("eph-hit")?.lastHitAt, now);

  // 第 31 天（距创建 31 天，距 eph-hit 上次命中 21 天）
  now += 21 * DAY_MS;
  const res31 = store.archiveStale(now);
  assert.deepEqual(res31.archivedIds, ["eph-idle"]);
  assert.equal(res31.purgedMisses, 2);

  // 已归档词条不得再被任何检索接口返回
  assert.equal(store.listActiveEntries().some((e) => e.id === "eph-idle"), false);
  assert.equal(store.findByCanonicalName("短命闲置梗"), undefined);
  assert.equal(store.searchFts(["短命闲置梗"]).some((h) => h.entryId === "eph-idle"), false);
  assert.equal(store.searchFts(["闲置"]).length, 0);
  assert.equal(store.listPendingMisses(10).map((m) => m.id).includes(mPending), true);

  // 第 181 天：eph-hit 与 sea-idle 到期归档，evergreen 与 seed 永不归档
  now += 150 * DAY_MS;
  const res181 = store.archiveStale(now);
  assert.deepEqual(res181.archivedIds.sort(), ["eph-hit", "sea-idle"]);
  const activeIds = store.listActiveEntries().map((e) => e.id).sort();
  assert.deepEqual(activeIds, ["ever-idle", "seed-idle"]);

  // pending 上限 200 条超出淘汰最旧
  for (let i = 1; i <= 205; i++) {
    now += 1;
    store.appendMissLog({
      entities: [],
      clues: [],
      query: `pending-${i}`,
      searchQueries: [],
      snippets: [],
    });
  }
  const pendingAll = store.listPendingMisses(300);
  assert.equal(pendingAll.length, 200);
  assert.equal(pendingAll[0]!.query, "pending-6");
  assert.equal(pendingAll[199]!.query, "pending-205");

  store.close();
});

test("miss_log 状态流转与第二连接 BEGIN IMMEDIATE 并发锁行为 (S11)", async () => {
  const dbPath = makeDbPath("concurrent-lock");
  const store = new SlangStore(dbPath);

  const id1 = store.appendMissLog({
    entities: ["金正恩"],
    clues: ["升温"],
    query: "金正恩 升温",
    searchQueries: ["金正恩 升温 什么梗"],
    snippets: ["网友调侃太阳与升温"],
  });
  const pending1 = store.listPendingMisses(10);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0]!.id, id1);
  assert.equal(pending1[0]!.status, "pending");

  store.markMissStatus(id1, "ingested", 123456);
  assert.equal(store.listPendingMisses(10).length, 0);

  // 第二连接在 Worker 线程持有 BEGIN IMMEDIATE 短锁 150ms 后释放，主连接 appendMissLog 在 busy_timeout=5000 内等待并成功
  const workerScript = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.dbPath, { timeout: 5000 });
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => {
      db.exec("COMMIT");
      db.close();
      parentPort.postMessage("committed");
    }, workerData.holdMs);
  `;

  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(workerScript, {
      eval: true,
      workerData: { dbPath, holdMs: 150 },
    });
    worker.on("error", reject);
    worker.on("message", (msg) => {
      if (msg === "locked") {
        try {
          const id2 = store.appendMissLog({
            entities: ["测试锁"],
            clues: [],
            query: "lock-ok",
            searchQueries: [],
            snippets: [],
          });
          assert.ok(id2 > id1);
        } catch (err) {
          reject(err);
        }
      } else if (msg === "committed") {
        resolve();
      }
    });
  });

  // 反向：主连接持长事务时，短 timeout 的第二连接 BEGIN IMMEDIATE 应抛出可捕获的 lock 错误
  const rawDb = new DatabaseSync(dbPath, { timeout: 50 });
  const rawDb2 = new DatabaseSync(dbPath, { timeout: 50 });
  rawDb.exec("BEGIN IMMEDIATE");
  assert.throws(() => {
    rawDb2.exec("BEGIN IMMEDIATE");
  }, /locked|busy/i);
  rawDb.exec("COMMIT");
  rawDb.close();
  rawDb2.close();

  store.close();
});

test("跨连接写入后 meta.vectors_rev 自动触发热刷新向量与索引", () => {
  const dbPath = makeDbPath("hot-reload");
  const store1 = new SlangStore(dbPath);
  const store2 = new SlangStore(dbPath);

  const vecA = l2([1, 0, 0, 0]);
  const vecB = l2([0, 1, 0, 0]);

  store1.upsertEntry(
    makeEntry({ id: "a", canonicalName: "梗A", entities: ["实体A"] }),
    { entity_alias: vecA },
    "seed",
  );
  const beforeHits = store1.searchVectors(vecB, 5);
  assert.equal(beforeHits.some((h) => h.entryId === "b"), false);

  // store2 写入带向量的梗B 与 无向量的梗C（--no-embed）
  store2.upsertEntry(
    makeEntry({ id: "b", canonicalName: "梗B", entities: ["实体B"] }),
    { entity_alias: vecB },
    "sync",
  );
  store2.upsertEntry(
    makeEntry({ id: "c", canonicalName: "梗C", entities: ["实体C"] }),
    undefined,
    "no-embed",
  );

  // store1 未手动调用 reloadVectors，searchVectors 与 findByEntityOrAlias 均应自动热刷新命中
  const vecHits = store1.searchVectors(vecB, 5);
  assert.equal(vecHits[0]?.entryId, "b");
  assert.ok(vecHits[0]!.score > 0.99);

  const entityHits = store1.findByEntityOrAlias(["实体C"]);
  assert.equal(entityHits.length, 1);
  assert.equal(entityHits[0]!.id, "c");

  store1.close();
  store2.close();
});

test("M2: canonicalIndex 优先保留 seed 条目，不被更新的 auto-* 词条抢占", () => {
  const dbPath = makeDbPath("m2-seed-priority");
  let now = 1_700_000_000_000;
  const store = new SlangStore(dbPath, { now: () => now });
  try {
    store.upsertEntry(
      makeEntry({
        id: "seed-canonical",
        canonicalName: "同名热梗",
        sourceKind: "seed",
        volatility: "evergreen",
      }),
    );
    now += 10_000;
    store.upsertEntry(
      makeEntry({
        id: "auto-canonical",
        canonicalName: "同名热梗",
        sourceKind: "hotlist",
        volatility: "ephemeral",
      }),
    );

    const matched = store.findByCanonicalName("同名热梗");
    assert.equal(matched?.id, "seed-canonical");
    assert.equal(matched?.sourceKind, "seed");
  } finally {
    store.close();
  }
});
