import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { localDay } from "../src/records/usage.ts";
import { buildSlangReport, formatSlangReport, type SlangReport } from "../src/slang/report.ts";
import { SlangStore } from "../src/slang/store.ts";
import { createEmptyTokenSummary, type SlangSyncLogRecord } from "../src/slang/sync-log.ts";
import type { SlangEntryInput } from "../src/slang/types.ts";

const WORK = mkdtempSync(join(tmpdir(), "yg-slang-report-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const NOW = Date.now();

/** 本地时区今天偏移 offset 天的 h:m 时刻（毫秒）。 */
function dayAt(offset: number, h: number, m = 0): number {
  const [y, mo, d] = localDay(NOW).split("-").map(Number);
  return new Date(y!, mo! - 1, d! + offset, h, m).getTime();
}

const HINT_HEADER = "[热梗参考]（宿主自动补充的背景提示，仅供参考，自然接话即可，不必生硬科普）：";

function hintBlock(entries: string[]): string {
  return `${HINT_HEADER}\n${entries.join("\n")}`;
}

function entryInput(id: string, name: string, overrides: Partial<SlangEntryInput> = {}): SlangEntryInput {
  return {
    id,
    canonicalName: name,
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: `${name}的释义`,
    usageHint: "用法",
    volatility: "evergreen",
    confidence: 0.9,
    sourceKind: "seed",
    ...overrides,
  };
}

interface FishRow {
  conversationId: number;
  msg: Record<string, unknown>;
}

/** 建一个只含 pi-durable entries 表的临时 fish.db（列结构与线上一致）。 */
function createFishDb(path: string, rows: FishRow[]): void {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT`);
  const insert = db.prepare(
    "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)",
  );
  rows.forEach((row, i) => {
    insert.run(i + 1, row.conversationId, i + 1, JSON.stringify({ model: [row.msg] }));
  });
  db.close();
}

function userMsg(at: number, content: unknown): Record<string, unknown> {
  return { role: "user", content, timestamp: at };
}

function assistantCalls(
  at: number,
  calls: { id: string; name: string; arguments: Record<string, unknown> }[],
): Record<string, unknown> {
  return {
    role: "assistant",
    content: [
      { type: "text", text: "我查一下" },
      ...calls.map((c) => ({ type: "toolCall", ...c })),
    ],
    timestamp: at,
  };
}

function lookupResult(
  at: number,
  toolCallId: string,
  text: string,
  isError = false,
): Record<string, unknown> {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "slang_lookup",
    content: [{ type: "text", text }],
    isError,
    timestamp: at,
  };
}

/** 造评估用的临时 slang.db + fish.db + sync jsonl，返回路径。 */
function buildFixture(name: string): { fishDbPath: string; slangDbPath: string; syncLogPath: string } {
  const dir = join(WORK, name);
  const slangDbPath = join(dir, "slang.db");
  const fishDbPath = join(dir, "fish.db");
  const syncLogPath = join(dir, "slang-sync.jsonl");

  let clock = NOW;
  const store = new SlangStore(slangDbPath, { now: () => clock });
  const vec = new Float32Array([1, 0, 0, 0]);
  store.upsertEntry(entryInput("a", "泰酷辣", { entities: ["演唱会", "名场面"] }), {
    entity_alias: vec,
    association: vec,
    meaning: vec,
  });
  store.upsertEntry(entryInput("b", "尊嘟假嘟", { sourceKind: "wiki", entities: ["名场面"] }), {
    entity_alias: vec,
    meaning: vec,
  });
  store.upsertEntry(entryInput("c", "半成品梗", { sourceKind: "wiki" }));
  store.upsertEntry(entryInput("d", "过气老梗"));

  // miss_log：今天 2 条（pending + ingested）、昨天 1 条（ignored）、10 天前 1 条（pending，窗口外）
  clock = dayAt(0, 8);
  store.appendMissLog({ entities: [], clues: [], query: "今天新梗1", searchQueries: [], snippets: [] });
  const m2 = store.appendMissLog({ entities: [], clues: [], query: "今天新梗2", searchQueries: [], snippets: [] });
  store.markMissStatus(m2, "ingested", dayAt(0, 9));
  clock = dayAt(-1, 8);
  const m3 = store.appendMissLog({ entities: [], clues: [], query: "昨天新梗", searchQueries: [], snippets: [] });
  store.markMissStatus(m3, "ignored", dayAt(-1, 9));
  clock = dayAt(-10, 8);
  store.appendMissLog({ entities: [], clues: [], query: "远古新梗", searchQueries: [], snippets: [] });
  store.setMeta("embedding_model", "test-embed");
  store.close();

  // 测试自有的临时库：直接 SQL 调整归档位与关联边，构造确定的底盘口径
  const adj = new DatabaseSync(slangDbPath);
  adj.prepare("UPDATE entries SET archived = 1 WHERE id = 'd'").run();
  adj.prepare("INSERT INTO entry_edges (src_id, dst_id, kind, weight) VALUES ('a', 'b', 'shared_entity', 1)").run();
  adj.prepare("INSERT INTO entry_edges (src_id, dst_id, kind, weight) VALUES ('b', 'a', 'shared_entity', 1)").run();
  adj.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  adj.close();

  const longBody = `第一行\n${"字".repeat(200)}`;
  const rows: FishRow[] = [
    // ── 今天 conv=1：预匹配 2 条 + 同轮双 lookup（high 已桥接 / medium 无需桥接+降级）──
    {
      conversationId: 1,
      msg: userMsg(
        dayAt(0, 10, 0),
        `${longBody}\n${hintBlock(["- 泰酷辣：太酷了的谐音（夸人时甩一句）", "- 尊嘟假嘟：真的假的的卖萌说法（表示惊讶）"])}`,
      ),
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(0, 10, 1), [
        { id: "call-1", name: "slang_lookup", arguments: { entities: ["泰酷辣"], clues: ["演唱会"] } },
        { id: "call-2", name: "slang_lookup", arguments: { query: "尊嘟假嘟" } },
      ]),
    },
    {
      conversationId: 1,
      msg: lookupResult(
        dayAt(0, 10, 2),
        "call-1",
        "热梗百科命中（置信度：high，桥接：已桥接）：\n1. 泰酷辣（slang）\n   别名：太酷辣\n   释义：太酷了\n   玩法：夸人",
      ),
    },
    {
      conversationId: 1,
      msg: lookupResult(
        dayAt(0, 10, 3),
        "call-2",
        "热梗百科命中（置信度：medium，桥接：无需桥接，向量已降级为词面检索）：\n1. 尊嘟假嘟（slang）\n   释义：真的假的",
      ),
    },
    // ── 今天 conv=1 第二轮：预匹配 1 条 + 4 次 lookup（none/error/other/low 未桥接）+ search ──
    {
      conversationId: 1,
      msg: userMsg(dayAt(0, 11, 0), `这梗啥意思\n${hintBlock(["- 泰酷辣：太酷了的谐音"])}`),
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(0, 11, 1), [{ id: "call-s1", name: "search", arguments: { query: "泰酷辣 出处" } }]),
    },
    {
      conversationId: 1,
      msg: {
        role: "toolResult",
        toolCallId: "call-s1",
        toolName: "search",
        content: [{ type: "text", text: "搜索结果（不应计入 lookup 分档）" }],
        isError: false,
        timestamp: dayAt(0, 11, 1),
      },
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(0, 11, 2), [
        { id: "call-4", name: "slang_lookup", arguments: { query: "神秘新梗" } },
        { id: "call-5", name: "slang_lookup", arguments: { query: "坏掉的梗" } },
        { id: "call-6", name: "slang_lookup", arguments: { query: "怪回执梗" } },
        { id: "call-7", name: "slang_lookup", arguments: { query: "低置信梗" } },
      ]),
    },
    { conversationId: 1, msg: lookupResult(dayAt(0, 11, 3), "call-4", "热梗百科未直接闭环（置信度：none）。") },
    {
      conversationId: 1,
      msg: lookupResult(dayAt(0, 11, 4), "call-5", "热梗百科暂时不可用（本地库未就绪）", true),
    },
    { conversationId: 1, msg: lookupResult(dayAt(0, 11, 5), "call-6", "一段解析不出置信度的回执") },
    {
      conversationId: 1,
      msg: lookupResult(dayAt(0, 11, 6), "call-7", "热梗百科命中（置信度：low，桥接：未桥接）：\n1. 某梗（slang）\n   释义：略"),
    },
    // ── 今天 conv=2：无预匹配的普通轮 ──
    { conversationId: 2, msg: userMsg(dayAt(0, 12, 0), "今天天气不错") },
    // ── 昨天 conv=1：无预匹配 + 1 次 lookup（high 无需桥接）+ 1 次 search ──
    {
      conversationId: 1,
      msg: userMsg(dayAt(-1, 9, 0), [{ type: "text", text: "尊嘟假嘟？" }]),
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(-1, 9, 1), [{ id: "call-y1", name: "slang_lookup", arguments: { query: "尊嘟假嘟" } }]),
    },
    {
      conversationId: 1,
      msg: lookupResult(dayAt(-1, 9, 2), "call-y1", "热梗百科命中（置信度：high，桥接：无需桥接）：\n1. 尊嘟假嘟（slang）\n   释义：真的假的"),
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(-1, 9, 3), [{ id: "call-y2", name: "search", arguments: { query: "昨天热榜" } }]),
    },
    // ── 10 天前：窗口外，必须整体排除 ──
    {
      conversationId: 1,
      msg: userMsg(dayAt(-10, 9, 0), `老话重提\n${hintBlock(["- 泰酷辣：太酷了的谐音"])}`),
    },
    {
      conversationId: 1,
      msg: assistantCalls(dayAt(-10, 9, 1), [{ id: "call-old", name: "slang_lookup", arguments: { query: "泰酷辣" } }]),
    },
    {
      conversationId: 1,
      msg: lookupResult(dayAt(-10, 9, 2), "call-old", "热梗百科命中（置信度：high，桥接：已桥接）：\n1. 泰酷辣（slang）"),
    },
  ];
  createFishDb(fishDbPath, rows);

  // sync 日志 4 条：报表只取最近 3 条（新 → 旧）
  const syncRecords: SlangSyncLogRecord[] = [1, 2, 3, 4].map((i) => ({
    at: dayAt(0, 3, i),
    day: localDay(dayAt(0, 3, i)),
    trigger: i % 2 === 0 ? "scheduled" : "cli",
    ok: true,
    durationMs: 1000 * i,
    tokens: createEmptyTokenSummary(),
  }));
  writeFileSync(syncLogPath, syncRecords.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  return { fishDbPath, slangDbPath, syncLogPath };
}

test("buildSlangReport：按天切分 userRounds / 预匹配 / lookup 分档 / search / multiLookupTurns / miss_log", () => {
  const { fishDbPath, slangDbPath, syncLogPath } = buildFixture("full");
  const report = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath, days: 3, now: NOW });

  assert.equal(report.days, 3);
  assert.equal(report.window.toDay, localDay(NOW));
  assert.equal(report.window.fromDay, localDay(dayAt(-2, 12)));
  assert.equal(report.daily.length, 3);

  const today = report.daily[2]!;
  const yesterday = report.daily[1]!;
  const twoDaysAgo = report.daily[0]!;
  assert.equal(today.day, localDay(NOW));

  // 今天：3 个用户轮（conv1 两轮 + conv2 一轮），2 轮预匹配共 3 条
  assert.equal(today.userRounds, 3);
  assert.equal(today.prematchRounds, 2);
  assert.equal(today.prematchEntries, 3);
  // 今天 lookup：toolCall 6 次；分档 high/medium/low/none/error/other 各 1
  assert.equal(today.lookupCalls, 6);
  assert.deepEqual(today.lookupLevels, { high: 1, medium: 1, low: 1, none: 1, error: 1, other: 1 });
  assert.deepEqual(today.bridge, { matched: 1, unmatched: 1, notNeeded: 1 });
  assert.equal(today.degradedLookups, 1);
  assert.equal(today.searchCalls, 1);
  // 同轮 ≥2 次 lookup：第一轮 2 次 + 第二轮 4 次 = 2 个多查轮
  assert.equal(today.multiLookupTurns, 2);
  assert.equal(today.missNew, 2);
  assert.deepEqual(today.missNewByStatus, { pending: 1, ingested: 1 });

  // 昨天：1 用户轮、无预匹配、1 次 high lookup、1 次 search、1 条 ignored miss
  assert.equal(yesterday.userRounds, 1);
  assert.equal(yesterday.prematchRounds, 0);
  assert.equal(yesterday.lookupCalls, 1);
  assert.equal(yesterday.lookupLevels.high, 1);
  assert.equal(yesterday.bridge.notNeeded, 1);
  assert.equal(yesterday.degradedLookups, 0);
  assert.equal(yesterday.searchCalls, 1);
  assert.equal(yesterday.multiLookupTurns, 0);
  assert.equal(yesterday.missNew, 1);
  assert.deepEqual(yesterday.missNewByStatus, { ignored: 1 });

  // 前天：全零；10 天前的轮次与 miss 不入窗口
  assert.equal(twoDaysAgo.userRounds, 0);
  assert.equal(twoDaysAgo.missNew, 0);
  assert.equal(report.totals.userRounds, 4);
  assert.equal(report.totals.prematchEntries, 3);
  assert.equal(report.totals.lookupCalls, 7);
  assert.equal(report.totals.searchCalls, 2);
  assert.equal(report.totals.multiLookupTurns, 2);
  assert.equal(report.totals.missNew, 3);
  assert.deepEqual(report.totals.missNewByStatus, { pending: 1, ingested: 1, ignored: 1 });

  // 预匹配词频与最近上下文抽样
  const taikula = report.prematchTerms.find((t) => t.term === "泰酷辣")!;
  assert.equal(taikula.count, 2);
  assert.equal(taikula.lastAt, dayAt(0, 11, 0));
  assert.equal(taikula.sample, "这梗啥意思");
  const zundu = report.prematchTerms.find((t) => t.term === "尊嘟假嘟")!;
  assert.equal(zundu.count, 1);
  assert.equal([...zundu.sample].length, 120, "上下文抽样截断 120 字");
  assert.ok(!zundu.sample.includes("\n"), "上下文抽样去换行");
  assert.ok(zundu.sample.startsWith("第一行 字"), `抽样应取 hint 块前正文，实际：${zundu.sample.slice(0, 20)}`);

  // lookup 明细：入参按 toolCallId 关联、首行 header、命中词名
  assert.equal(report.lookups.length, 7);
  const first = report.lookups.find((l) => l.toolCallId === "call-1")!;
  assert.deepEqual(first.args, { entities: ["泰酷辣"], clues: ["演唱会"] });
  assert.equal(first.matchLevel, "high");
  assert.equal(first.bridge, "已桥接");
  assert.deepEqual(first.hits, ["泰酷辣"]);
  assert.equal(first.header, "热梗百科命中（置信度：high，桥接：已桥接）：");
  assert.equal(first.conversationId, 1);
  const degraded = report.lookups.find((l) => l.toolCallId === "call-2")!;
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.matchLevel, "medium");
  const errored = report.lookups.find((l) => l.toolCallId === "call-5")!;
  assert.equal(errored.isError, true);
  assert.equal(errored.matchLevel, "error");
  assert.equal(report.lookups.find((l) => l.toolCallId === "call-6")!.matchLevel, "other");

  // search 明细
  assert.deepEqual(
    report.searches.map((s) => s.query),
    ["昨天热榜", "泰酷辣 出处"],
  );
  assert.equal(report.searches[1]!.conversationId, 1);

  // 词库底盘
  const lib = report.library;
  assert.equal(lib.totalEntries, 4);
  assert.equal(lib.activeEntries, 3);
  assert.equal(lib.archivedEntries, 1);
  assert.deepEqual(lib.sourceKinds, { seed: 1, wiki: 2 });
  assert.equal(lib.vectorizedEntries, 2);
  assert.equal(lib.vectorCount, 5);
  assert.deepEqual(lib.viewCoverage, { entity_alias: 2, association: 1, meaning: 2 });
  assert.equal(lib.edgeCount, 2);
  assert.equal(lib.entriesWithEdges, 2);
  assert.deepEqual(lib.missLog, { pending: 2, ingested: 1, ignored: 1 });
  assert.equal(lib.embeddingModel, "test-embed");

  // 最近 3 条 sync（新 → 旧）
  assert.equal(report.syncRecent.length, 3);
  assert.equal(report.syncRecent[0]!.durationMs, 4000);
  assert.equal(report.syncRecent[2]!.durationMs, 2000);
});

test("buildSlangReport：days=1 只含今天，窗口外统计全部排除", () => {
  const { fishDbPath, slangDbPath, syncLogPath } = buildFixture("days1");
  const report = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath, days: 1, now: NOW });
  assert.equal(report.daily.length, 1);
  assert.equal(report.daily[0]!.day, localDay(NOW));
  assert.equal(report.totals.userRounds, 3);
  assert.equal(report.totals.missNew, 2);
  assert.equal(report.lookups.length, 6);
});

test("buildSlangReport：严格只读，不改任何 DB 文件字节", () => {
  const { fishDbPath, slangDbPath, syncLogPath } = buildFixture("readonly");
  const fishBefore = readFileSync(fishDbPath);
  const slangBefore = readFileSync(slangDbPath);
  buildSlangReport({ fishDbPath, slangDbPath, syncLogPath, days: 3, now: NOW });
  assert.deepEqual(readFileSync(fishDbPath), fishBefore, "fish.db 字节不得变化");
  assert.deepEqual(readFileSync(slangDbPath), slangBefore, "slang.db 字节不得变化");
});

test("buildSlangReport：缺库与非法 days 明确报错", () => {
  const { fishDbPath, slangDbPath } = buildFixture("errors");
  assert.throws(
    () => buildSlangReport({ fishDbPath: join(WORK, "errors", "no-fish.db"), slangDbPath }),
    /fish\.db 不存在/,
  );
  assert.throws(
    () => buildSlangReport({ fishDbPath, slangDbPath: join(WORK, "errors", "no-slang.db") }),
    /slang\.db 不存在/,
  );
  for (const days of [0, 31, 1.5, Number.NaN]) {
    assert.throws(() => buildSlangReport({ fishDbPath, slangDbPath, days }), /--days 需要 1–30 的整数/);
  }
});

test("formatSlangReport：文本报表包含全部段落与关键指标", () => {
  const { fishDbPath, slangDbPath, syncLogPath } = buildFixture("format");
  const report: SlangReport = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath, days: 3, now: NOW });
  const text = formatSlangReport(report);
  for (const section of [
    "热梗百科召回评估（近 3 天",
    "【词库底盘】",
    "【按天召回总览】",
    "【高频预匹配词与上下文抽样】",
    "【窗口内 slang_lookup 明细】",
    "【窗口内 search 明细】",
    "【最近 sync 记录】",
  ]) {
    assert.ok(text.includes(section), `缺少段落：${section}`);
  }
  assert.ok(text.includes("泰酷辣 ×2"), "应含词频");
  assert.ok(text.includes("这梗啥意思"), "应含上下文抽样");
  assert.ok(text.includes("1/1/1/1/1/1"), "应含 high/med/low/none/err/other 分档行");
  assert.ok(text.includes("query=\"泰酷辣 出处\""), "应含 search 明细");
});

test("buildSlangReport：sync 日志缺失或含坏行时静默降级", () => {
  const { fishDbPath, slangDbPath, syncLogPath } = buildFixture("synclog");
  const missing = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath: join(WORK, "synclog", "absent.jsonl") });
  assert.deepEqual(missing.syncRecent, []);
  writeFileSync(syncLogPath, "{坏行}\n" + JSON.stringify({ at: 1, day: "2026-01-01", trigger: "cli", ok: false, durationMs: 5, tokens: createEmptyTokenSummary() }) + "\n", "utf8");
  const partial = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath });
  assert.equal(partial.syncRecent.length, 1);
  assert.equal(partial.syncRecent[0]!.ok, false);
});

test("buildSlangReport：解析 [热梗参考] 在空行截断，不吞入紧随其后的 [记忆参考] 段落", () => {
  const dir = join(WORK, "mem-boundary");
  const fishDbPath = join(dir, "fish.db");
  const slangDbPath = join(dir, "slang.db");
  const syncLogPath = join(dir, "sync.jsonl");
  const store = new SlangStore(slangDbPath);
  store.upsertEntry(entryInput("tkl", "泰酷辣"));
  store.close();

  const contentWithMemory = [
    "> 消息起始\n[m:1] 群友：泰酷辣\n> 消息结束",
    hintBlock(["- 泰酷辣：太酷啦"]),
    "[记忆参考] 下面是按本轮在场人物与话题召回的长期记忆：\n关于在场的人\n- 🍤甜筒爱丽丝🍦哈基迷：爱玩原神\n群里的说法\n- 本鱼/大肥鱼：鱼缸商标法\n你还记得\n- （2026-12）上次约火锅",
  ].join("\n\n");

  createFishDb(fishDbPath, [{ conversationId: 1, msg: userMsg(dayAt(0, 12, 0), contentWithMemory) }]);
  const report = buildSlangReport({ fishDbPath, slangDbPath, syncLogPath, days: 1, now: NOW });
  assert.equal(report.totals.prematchRounds, 1);
  assert.equal(report.totals.prematchEntries, 1, "只能计入 [热梗参考] 的 1 条，不得吞入 [记忆参考]");
  assert.deepEqual(report.prematchTerms.map((t) => t.term), ["泰酷辣"]);
});