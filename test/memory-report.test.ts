import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { MEMORY_ENGAGE_KIND } from "../src/compact.ts";
import { openFish } from "../src/harness.ts";
import {
  MEMORY_INBOUND_KIND,
  MEMORY_RECALL_PREFIX,
  type MemoryInbound,
} from "../src/memory/index.ts";
import { buildMemoryReport, formatMemoryReport } from "../src/memory/report.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { buildCardEmbedText, buildLoreEmbedText, memoryContentKey } from "../src/memory/vectors.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { MemoryDoc, MemoryPrivateDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const SCRIPT_PATH = fileURLToPath(new URL("../scripts/memory.ts", import.meta.url));
const GROUP = "qq:group:42";
const PERSONA = "默认";

async function seedTestDb(dir: string, nowMs: number) {
  const dbPath = join(dir, "fish.db");
  const vectorsPath = join(dir, "memory-vectors.json");
  const prompts = loadPrompts(PROMPTS);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const open = await openFish({
    storage: await openNodeSqliteStorage(dbPath),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: join(dir, "media"),
    workspaceRoot: join(dir, "work"),
    emit: () => {},
    react: () => {},
  });

  const lore1 = { id: "l-pub", keys: ["火锅"], text: "群里固定约饭项目", kind: "word" as const, at: nowMs - 1000, hits: 2 };
  const lore2 = { id: "l-priv", keys: ["钻井"], text: "私有钻井梗", kind: "meme" as const, at: nowMs - 1000, hits: 1 };
  const card1 = { id: "c-1", at: nowMs - 1000, text: "上次约火锅下雨", importance: 4, keys: ["火锅"], subjects: ["qq:1001"] };

  let convId: number;
  try {
    const conv = await open.group(GROUP);
    convId = conv.id;
    await open.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      pub.lore.push(lore1);
      pub.cards.push(card1);
      const priv = await tx.doc(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, GROUP), privateMemoryKeyOf(PERSONA, GROUP));
      priv.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [{ id: "f-1", subject: "qq:1001", text: "无辣不欢", at: nowMs - 2000, source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: nowMs - 2000,
      };
      priv.lore.push(lore2);
    }, ctx);
  } finally {
    await open.close();
  }

  const recallHeader = prompts.messages["memory_recall_header"]!;
  const loreHeader = prompts.messages["memory_lore_header"]!;
  const cardsHeader = prompts.messages["memory_cards_header"]!;

  const hintBlock = [
    recallHeader,
    loreHeader,
    "- 火锅：群里固定约饭项目",
    cardsHeader,
    "- （2026-12）上次约火锅下雨",
  ].join("\n");

  const nearCapBlock = [
    recallHeader,
    loreHeader,
    `- 占位：${"长".repeat(550)}`,
  ].join("\n");

  const db = new DatabaseSync(dbPath);
  try {
    const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM entries").get() as { m: number };
    let nextId = maxRow.m + 1;
    const insert = db.prepare(
      "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)",
    );
    const pushInbound = (userText: string, modelContent: string, at: number) => {
      const data: MemoryInbound = { chatKey: GROUP, userId: "1001", nickname: "小明", text: userText };
      const record = { kind: MEMORY_INBOUND_KIND, model: [{ role: "user", content: modelContent, timestamp: at }], data };
      insert.run(nextId, convId, nextId, JSON.stringify(record));
      nextId += 1;
    };
    const pushEngage = (modelContent: string, at: number) => {
      const record = { kind: MEMORY_ENGAGE_KIND, model: [{ role: "user", content: modelContent, timestamp: at }] };
      insert.run(nextId, convId, nextId, JSON.stringify(record));
      nextId += 1;
    };

    // 窗口外旧轮次（10 天前，days=3 时不应计入）
    pushInbound("十天前吃火锅", `> 消息起始\n[m:0] 小明：十天前吃火锅\n> 消息结束\n\n${hintBlock}`, nowMs - 10 * 86_400_000);

    // 窗口内连续 3 轮 answer：第 1、2 轮带相同 [记忆参考]（触发相邻重复统计），第 3 轮近预算上限
    pushInbound("今晚吃火锅吗", `> 消息起始\n[m:1] 小明：今晚吃火锅吗\n> 消息结束\n\n${hintBlock}`, nowMs - 30_000);
    pushInbound("火锅去哪家", `> 消息起始\n[m:2] 小明：火锅去哪家\n> 消息结束\n\n${hintBlock}`, nowMs - 20_000);
    pushInbound("火锅配油碟", `> 消息起始\n[m:3] 小明：火锅配油碟\n> 消息结束\n\n${nearCapBlock}`, nowMs - 10_000);

    // 窗口内 1 轮 ambient（无 [记忆参考]）
    pushEngage("> 消息起始\n[m:4] 路人：哈哈\n> 消息结束", nowMs - 5_000);
  } finally {
    db.close();
  }

  // 写入向量缓存：覆盖 lore1 + card1，缺失 lore2，并带 1 个遗留 person: 键
  const lore1Key = memoryContentKey("lore", buildLoreEmbedText(lore1));
  const card1Key = memoryContentKey("card", buildCardEmbedText(card1));
  writeFileSync(
    vectorsPath,
    JSON.stringify({
      version: 1,
      modelId: "text-embedding-v4",
      dimensions: 3,
      items: {
        [lore1Key]: [1, 0, 0],
        [card1Key]: [0, 1, 0],
        "person:legacy1234567890abcdef": [0, 0, 1],
      },
    }),
  );

  return { dbPath, vectorsPath, messages: prompts.messages };
}

test("buildMemoryReport 严格只读、精准解析线上观测/库健康度与离线单锚点冷却回放", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-mem-report-"));
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  try {
    const { dbPath, vectorsPath, messages } = await seedTestDb(dir, nowMs);
    const mtimeBefore = statSync(dbPath).mtimeMs;

    const report = await buildMemoryReport({
      fishDbPath: dbPath,
      vectorsPath,
      messages,
      days: 3,
      now: nowMs,
      cooldownTurns: 4,
    });

    // 严格只读：fish.db 未被改写
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore);

    // 线上观测：3 轮 answer + 1 轮 ambient = 4 轮（10 天前的不计入）
    assert.equal(report.observed.totalRounds, 4);
    assert.equal(report.observed.answerRounds, 3);
    assert.equal(report.observed.ambientRounds, 1);
    assert.equal(report.observed.recalledRounds, 3);
    assert.equal(report.observed.sections.lore.rounds, 3);
    assert.equal(report.observed.sections.cards.rounds, 2);
    assert.equal(report.observed.nearCapRounds, 1, "第 3 轮 550+ 字应计为近预算上限");
    assert.equal(report.observed.adjacentDuplicateLines, 2, "第 2 轮与第 1 轮连续重复 2 条记忆行");
    assert.ok(report.observed.topInjectedLines.length > 0);
    assert.equal(report.observed.topInjectedLines[0]?.count, 2);

    // 记忆库与向量缓存健康度：2 条 lore 覆盖 1 条、1 条 card 覆盖 1 条、1 个遗留 person 向量
    assert.equal(report.library.people, 1);
    assert.equal(report.library.lore, 2);
    assert.equal(report.library.cards, 1);
    assert.equal(report.library.vectors.loreCovered, 1);
    assert.equal(report.library.vectors.loreTotal, 2);
    assert.equal(report.library.vectors.cardCovered, 1);
    assert.equal(report.library.vectors.cardTotal, 1);
    assert.equal(report.library.vectors.legacyPersonKeys, 1);

    // 纯离线单锚点规则 + 冷却近似回放对比
    assert.equal(report.replay.approximate, true);
    assert.equal(report.replay.totalRounds, 3);
    assert.equal(report.replay.withoutCooldown.recalledRounds, 3);
    assert.equal(report.replay.withCooldown.recalledRounds, 1);
    assert.equal(report.replay.cooldownSkippedRounds, 2);
    assert.ok(report.replay.savedChars > 0);

    // 中文报表渲染包含关键标注
    const text = formatMemoryReport(report);
    assert.ok(text.includes(MEMORY_RECALL_PREFIX) || text.includes("记忆召回"));
    assert.ok(text.includes("离线纯规则近似回放"));
    assert.ok(text.includes("遗留 person:"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/memory.ts --report CLI 子进程输出合法 JSON 且拦截冲突参数", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-mem-cli-"));
  const nowMs = Date.now();
  try {
    await seedTestDb(dir, nowMs);
    const out = execFileSync(process.execPath, [SCRIPT_PATH, "--report", "--days", "7", "--json"], {
      env: { ...process.env, YUGANG_HOME: dir },
      encoding: "utf8",
    });
    const parsed = JSON.parse(out) as { observed: { totalRounds: number }; replay: { approximate: boolean } };
    assert.equal(parsed.observed.totalRounds, 4);
    assert.equal(parsed.replay.approximate, true);

    // 冲突参数 --report --approve 必须非零退出
    assert.throws(() => {
      execFileSync(process.execPath, [SCRIPT_PATH, "--report", "--approve", "foo"], {
        env: { ...process.env, YUGANG_HOME: dir },
        stdio: "pipe",
      });
    });

    // 非法 --days 99 必须非零退出
    assert.throws(() => {
      execFileSync(process.execPath, [SCRIPT_PATH, "--report", "--days", "99"], {
        env: { ...process.env, YUGANG_HOME: dir },
        stdio: "pipe",
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/memory.ts 只读查看：空 SQLite 库（无任何表）不抛 no such table，缺表按 0 条处理并以退出码 0 收尾", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-mem-cli-empty-"));
  try {
    // 只有文件、没有任何表：从未被 pi-durable 初始化过的空库（部署首启 / 手工建错位置都会遇到）
    new DatabaseSync(join(dir, "fish.db")).close();
    const env = { ...process.env, YUGANG_HOME: dir };
    const view = spawnSync(process.execPath, [SCRIPT_PATH], { env, encoding: "utf8" });
    assert.equal(view.status, 0, `无参数只读查看应以退出码 0 结束：${view.stderr}`);
    assert.doesNotMatch(`${view.stdout}${view.stderr}`, /no such table/i, "空库只读查看不得抛 no such table");
    assert.match(view.stdout, /还没有任何人格的记忆/);
    const pending = spawnSync(process.execPath, [SCRIPT_PATH, "--pending"], { env, encoding: "utf8" });
    assert.equal(pending.status, 0, `--pending 应以退出码 0 结束：${pending.stderr}`);
    assert.doesNotMatch(`${pending.stdout}${pending.stderr}`, /no such table/i);
    assert.match(pending.stdout, /还没有任何待审记忆/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向量覆盖率拒绝维度不匹配、非有限数或非法 version 的无效缓存条目（F-22d35a0c0eeb）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-mem-vec-invalid-"));
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  try {
    const { dbPath, vectorsPath, messages } = await seedTestDb(dir, nowMs);
    const lore1Key = memoryContentKey("lore", buildLoreEmbedText({
      id: "l-pub", keys: ["火锅"], text: "群里固定约饭项目", kind: "word", at: nowMs - 1000, hits: 2,
    }));
    const card1Key = memoryContentKey("card", buildCardEmbedText({
      id: "c-1", at: nowMs - 1000, text: "上次约火锅下雨", importance: 4, keys: ["火锅"], subjects: ["qq:1001"],
    }));

    // 场景 1：dimensions=3，lore1 向量长度只有 1（运行时会被丢弃），card1 含非数值 null
    writeFileSync(
      vectorsPath,
      JSON.stringify({
        version: 1,
        modelId: "text-embedding-v4",
        dimensions: 3,
        items: {
          [lore1Key]: [1],
          [card1Key]: [0, null, 1],
          "person:legacy1234567890abcdef": [1, 0, 0],
        },
      }),
    );
    const r1 = await buildMemoryReport({ fishDbPath: dbPath, vectorsPath, messages, days: 3, now: nowMs });
    assert.equal(r1.library.vectors.loreCovered, 0, "长度不等于 dimensions 的向量不得计为 covered");
    assert.equal(r1.library.vectors.cardCovered, 0, "含非有限数的向量不得计为 covered");
    assert.equal(r1.library.vectors.legacyPersonKeys, 1, "遗留 person: 键仍需如实统计以便清理");

    // 场景 2：非法 version（version=2）整体不认作有效覆盖
    writeFileSync(
      vectorsPath,
      JSON.stringify({
        version: 2,
        modelId: "text-embedding-v4",
        dimensions: 3,
        items: {
          [lore1Key]: [1, 0, 0],
          [card1Key]: [0, 1, 0],
        },
      }),
    );
    const r2 = await buildMemoryReport({ fishDbPath: dbPath, vectorsPath, messages, days: 3, now: nowMs });
    assert.equal(r2.library.vectors.loreCovered, 0);
    assert.equal(r2.library.vectors.cardCovered, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildMemoryReport 排除私聊（qq:private:*）与 worker:* 会话，不计入 observed 也不计入 replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-mem-report-priv-"));
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  try {
    const { dbPath, vectorsPath, messages } = await seedTestDb(dir, nowMs);
    const prompts = loadPrompts(PROMPTS);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    let privConvId: number;
    const open = await openFish({
      storage: await openNodeSqliteStorage(dbPath),
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPTS,
      mediaRoot: join(dir, "media"),
      workspaceRoot: join(dir, "work"),
      emit: () => {},
      react: () => {},
    });
    try {
      const privConv = await open.group("qq:private:2928390812");
      privConvId = privConv.id;
    } finally {
      await open.close();
    }
    const db = new DatabaseSync(dbPath);
    try {
      const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM entries").get() as { m: number };
      const nextId = maxRow.m + 1;
      const data: MemoryInbound = { chatKey: "qq:private:2928390812", userId: "2928390812", nickname: "主人", text: "今晚吃火锅吗" };
      const record = {
        kind: MEMORY_INBOUND_KIND,
        model: [{ role: "user", content: "> 消息起始\n[m:9] 主人: 今晚吃火锅吗\n> 消息结束", timestamp: nowMs - 10_000 }],
        data,
      };
      db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)")
        .run(nextId, privConvId!, nextId, JSON.stringify(record));
    } finally {
      db.close();
    }

    const report = await buildMemoryReport({ fishDbPath: dbPath, vectorsPath, messages, days: 3, now: nowMs });
    assert.equal(report.observed.totalRounds, 4, "私聊会话不得计入 observed.totalRounds");
    assert.equal(report.observed.answerRounds, 3, "私聊会话不得计入 observed.answerRounds");
    assert.equal(report.replay.totalRounds, 3, "私聊会话不得计入 replay.totalRounds");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
