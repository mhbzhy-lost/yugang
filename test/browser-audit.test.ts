import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildBrowserAuditQuery,
  formatBrowserAudit,
  parseBrowserAuditCliArgs,
  queryBrowserAudit,
} from "../src/records/browser-audit.ts";
import { localDay } from "../src/records/usage.ts";
import type { BrowserToolAuditDetails } from "../src/tools/browser/tool.ts";

const WORK = mkdtempSync(join(tmpdir(), "yg-browser-audit-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const NOW = new Date(2026, 11, 8, 15, 30, 0).getTime();

function dayAt(offsetDays: number, hour = 12, minute = 0): number {
  const [y, m, d] = localDay(NOW).split("-").map(Number);
  return new Date(y!, m! - 1, d! + offsetDays, hour, minute, 0).getTime();
}

function makeDetails(overrides: Partial<BrowserToolAuditDetails> = {}): BrowserToolAuditDetails {
  return {
    runId: "run-default",
    chatKey: "qq:group:100",
    persona: "默认",
    triggeredBy: "10001",
    task: "打开示例页面",
    stepCount: 1,
    aborted: false,
    warnings: [],
    sandboxFiles: [],
    steps: [
      {
        step: 1,
        action: "goto",
        params: { url: "https://example.com" },
        requestUrl: "https://example.com/",
        finalUrl: "https://example.com/landing",
        title: "Example Landing",
        status: 200,
        observationExcerpt: "示例正文第一行",
        sandboxFiles: ["browser/run-default/step-01-p1.txt"],
        screenshotRelPath: "run-default/step-01.png",
        durationMs: 320,
      },
    ],
    ...overrides,
  };
}

function createFullPiDurableDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      family INTEGER NOT NULL CHECK (family IN (0, 1)),
      key_value TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
      owner_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      retired_at INTEGER,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
    CREATE TABLE document_revisions (
      document_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
      version INTEGER NOT NULL,
      content TEXT NOT NULL CHECK (json_valid(content)),
      PRIMARY KEY (document_id, seq)
    ) STRICT;
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      head INTEGER,
      commit_seq INTEGER NOT NULL,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
  `);

  db.prepare(
    `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
     VALUES (?, ?, 0, '""', 'session', 0, 1, NULL, ?)`,
  ).run(
    1,
    JSON.stringify("fish.chats"),
    JSON.stringify({ id: 1, kind: "fish.chats", scope: { kind: "session" }, version: 1, createdAt: 1 }),
  );

  // 故意保留一份 fish.chats 映射（conv 20 → qq:group:200#凯尔希）：审计查询已不再读取它，用例必须证明映射被忽略
  db.prepare(
    `INSERT INTO document_revisions (document_id, seq, kind, version, content)
     VALUES (?, ?, 'base', 1, ?)`,
  ).run(
    1,
    1,
    JSON.stringify({
      chats: {
        "qq:group:100": 10,
        "qq:group:1000": 11,
        "qq:group:200#凯尔希": 20,
      },
      personas: {
        "qq:group:200": "凯尔希",
      },
    }),
  );

  const insertEntry = db.prepare(
    "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)",
  );

  // 1) 10 天前（窗口外），且在 reset 之前：用于验证 --days 过滤与 --run 跨窗查历史
  insertEntry.run(
    1,
    10,
    null,
    1,
    JSON.stringify({
      type: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-old",
          toolName: "browser",
          content: [{ type: "text", text: "旧记录" }],
          details: makeDetails({
            runId: "run-old",
            chatKey: "qq:group:100",
            persona: "默认",
            triggeredBy: "10002",
            task: "十天前的历史任务",
          }),
          isError: false,
          durationMs: 410,
          timestamp: dayAt(-10, 9, 15),
        },
      ],
      data: { diagnostics: [] },
    }),
  );

  // 2) 非 browser 工具结果与普通消息，必须跳过
  insertEntry.run(
    2,
    10,
    null,
    2,
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-search",
          toolName: "search",
          content: [{ type: "text", text: "search result" }],
          isError: false,
          durationMs: 120,
          timestamp: dayAt(-1, 10, 0),
        },
      ],
      data: { diagnostics: [] },
    }),
  );

  // 3) 2 天前（换页 reset 之前），details 故意缺省 chatKey/persona：fish.chats 映射已不再读取，直接回退 conversation_id=20 与「默认」
  insertEntry.run(
    3,
    20,
    null,
    3,
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-kalsit",
          toolName: "browser",
          content: [{ type: "text", text: "凯尔希调研完毕" }],
          details: {
            runId: "run-kalsit-pre-reset",
            chatKey: "",
            persona: "",
            triggeredBy: "20001",
            task: "调研罗德岛公开资料",
            stepCount: 2,
            aborted: true,
            error: "子代理超时",
            warnings: ["沙盒写入降级", "单步文本已截断"],
            sandboxFiles: ["browser/run-kalsit-pre-reset/step-01-p1.txt"],
            indexFile: "browser/run-kalsit-pre-reset/index.json",
            steps: [
              {
                step: 1,
                action: "goto",
                params: { url: "https://rhodes.example/docs" },
                requestUrl: "https://rhodes.example/docs",
                finalUrl: "https://rhodes.example/docs/v2",
                title: "Rhodes Docs",
                status: 200,
                observationExcerpt: "第一段摘要",
                sandboxFiles: ["browser/run-kalsit-pre-reset/step-01-p1.txt"],
                screenshotRelPath: "run-kalsit-pre-reset/step-01.png",
                durationMs: 500,
              },
              {
                step: 2,
                action: "click",
                params: { ref: "e12" },
                requestUrl: "https://rhodes.example/docs/v2",
                finalUrl: "https://rhodes.example/docs/v2#sec",
                observationExcerpt: "点击后展开详情",
                screenshotRelPath: "run-kalsit-pre-reset/step-02.png",
                durationMs: 650,
                error: "等待元素超时",
              },
            ],
          },
          isError: true,
          durationMs: 1200,
          timestamp: dayAt(-2, 18, 45),
        },
      ],
      data: { diagnostics: [] },
    }),
  );

  // 4) 换页标记（pi.reset）：不能隐藏 entry #1 / #3
  insertEntry.run(
    4,
    20,
    4,
    4,
    JSON.stringify({
      kind: "pi.reset",
      head: 4,
      model: [{ role: "user", content: "handoff summary", timestamp: dayAt(-1, 8, 0) }],
    }),
  );

  // 5) 今天，qq:group:1000（用于校验 --chat qq:group:100 不会误匹配 1000）
  insertEntry.run(
    5,
    11,
    null,
    5,
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-1000",
          toolName: "browser",
          content: [{ type: "text", text: "ok" }],
          details: makeDetails({
            runId: "run-1000",
            chatKey: "qq:group:1000",
            persona: "默认",
            triggeredBy: "10009",
            task: "干扰群任务",
          }),
          isError: false,
          durationMs: 200,
          timestamp: dayAt(0, 11, 0),
        },
      ],
      data: { diagnostics: [] },
    }),
  );

  // 6) 今天最新，qq:group:100
  insertEntry.run(
    6,
    10,
    null,
    6,
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-latest",
          toolName: "browser",
          content: [{ type: "text", text: "完成" }],
          details: makeDetails({
            runId: "run-latest",
            chatKey: "qq:group:100",
            persona: "默认",
            triggeredBy: "10001",
            task: "查看最新公告",
          }),
          isError: false,
          durationMs: 350,
          timestamp: dayAt(0, 14, 20),
        },
      ],
      data: { diagnostics: [] },
    }),
  );

  db.close();
}

test("queryBrowserAudit 只读打开真实 pi-durable 库、保留 reset 前条目并准确筛选与倒序输出", () => {
  const dir = join(WORK, "full");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "fish.db");
  createFullPiDurableDb(dbPath);

  // 设为只读文件，验证全程绝不写库（也不会建 WAL/journal）
  chmodSync(dbPath, 0o444);

  // 默认 7 天窗口：包含 #6, #5, #3（含 reset 前的 #3），不包含 #1（10 天前）和 #2（search）
  const recent = queryBrowserAudit(dbPath, { now: NOW });
  assert.deepEqual(
    recent.map((e) => e.runId),
    ["run-latest", "run-1000", "run-kalsit-pre-reset"],
  );

  // #3 details 里 chatKey/persona 为空：不再联表 fish.chats，直接回退 conversation_id 与「默认」
  const kalsit = recent[2]!;
  assert.equal(kalsit.chatKey, "20");
  assert.equal(kalsit.persona, "默认");
  assert.equal(kalsit.conversationId, 20);
  assert.equal(kalsit.aborted, true);
  assert.equal(kalsit.isError, true);
  assert.equal(kalsit.steps.length, 2);

  // fish.chats 里的「凯尔希」人格映射被彻底忽略
  assert.deepEqual(queryBrowserAudit(dbPath, { persona: "凯尔希", now: NOW }), []);
  const byPersona = queryBrowserAudit(dbPath, { persona: "默认", now: NOW });
  assert.deepEqual(
    byPersona.map((e) => e.runId),
    ["run-latest", "run-1000", "run-kalsit-pre-reset"],
  );

  // 按 chatKey 精确筛选（qq:group:100 不得匹配 qq:group:1000）
  const byChat = queryBrowserAudit(dbPath, { chatKey: "qq:group:100", now: NOW });
  assert.deepEqual(
    byChat.map((e) => e.runId),
    ["run-latest"],
  );

  // 按 runId 筛选：未传 days 时可跨过 7 天找到 10 天前的记录
  const byRun = queryBrowserAudit(dbPath, { runId: "run-old", now: NOW });
  assert.deepEqual(
    byRun.map((e) => e.runId),
    ["run-old"],
  );

  // days=15 时按 limit=2 截断
  const limited = queryBrowserAudit(dbPath, { days: 15, limit: 2, now: NOW });
  assert.deepEqual(
    limited.map((e) => e.runId),
    ["run-latest", "run-1000"],
  );

  // 裸群号 --chat 100：按 `:100` 后缀命中 qq:group:100（含窗口外的 run-old），绝不误命中 qq:group:1000
  const bare100 = queryBrowserAudit(dbPath, { chatKey: "100", days: 15, now: NOW });
  assert.deepEqual(
    bare100.map((e) => e.runId),
    ["run-latest", "run-old"],
  );
  assert.deepEqual(
    queryBrowserAudit(dbPath, { chatKey: "1000", days: 15, now: NOW }).map((e) => e.runId),
    ["run-1000"],
  );
  // 带 #人格 后缀的筛选值只按群号部分匹配
  assert.deepEqual(
    queryBrowserAudit(dbPath, { chatKey: "100#默认", days: 15, now: NOW }).map((e) => e.runId),
    ["run-latest", "run-old"],
  );

  chmodSync(dbPath, 0o644);
});

test("queryBrowserAudit 兼容 { type: 'pi.tool-result' } 格式，缺 details.chatKey 回退 conversation_id 且忽略 documents.record 内嵌的 fish.chats", () => {
  const dir = join(WORK, "compat");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "fish.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      head INTEGER,
      commit_seq INTEGER NOT NULL,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
  `);
  // 故意写入一份指向 conv 30 的 fish.chats 映射：审计必须忽略它
  db.prepare("INSERT INTO documents (id, kind, record) VALUES (1, 'fish.chats', ?)").run(
    JSON.stringify({
      kind: "fish.chats",
      value: { chats: { "qq:private:999#凯尔希": 30 } },
    }),
  );
  db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (1, 30, NULL, 1, ?)").run(
    JSON.stringify({
      type: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "tc-priv",
          toolName: "browser",
          content: [{ type: "text", text: "已读取" }],
          details: {
            runId: "run-priv",
            triggeredBy: "999",
            task: "查私聊链接",
            stepCount: 1,
            aborted: false,
            warnings: [],
            sandboxFiles: [],
            steps: [
              {
                step: 1,
                action: "goto",
                params: { url: "https://docs.example" },
                requestUrl: "https://docs.example/",
                finalUrl: "https://docs.example/guide",
                observationExcerpt: "文档正文摘录",
                durationMs: 180,
              },
            ],
          },
          isError: false,
          durationMs: 210,
          timestamp: dayAt(0, 10, 0),
        },
      ],
      data: {},
    }),
  );
  db.close();

  const items = queryBrowserAudit(dbPath, { now: NOW });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.chatKey, "30");
  assert.equal(items[0]!.persona, "默认");
  assert.equal(items[0]!.runId, "run-priv");
  assert.deepEqual(queryBrowserAudit(dbPath, { persona: "凯尔希", now: NOW }), []);
});

test("formatBrowserAudit 渲染时间、群/人格回退值、触发人、任务、每步动作/参数/URL跳转/摘录/历史截图与告警", () => {
  const dir = join(WORK, "fmt");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "fish.db");
  createFullPiDurableDb(dbPath);

  const items = queryBrowserAudit(dbPath, { runId: "run-kalsit-pre-reset", now: NOW });
  const rendered = formatBrowserAudit(items);

  assert.match(rendered, /run-kalsit-pre-reset/);
  // 缺 details.chatKey/persona 时渲染回退值：conversation_id 与「默认」
  assert.match(rendered, /\| 20 \(默认\) \|/);
  assert.doesNotMatch(rendered, /qq:group:200|凯尔希/);
  assert.match(rendered, /20001/);
  assert.match(rendered, /调研罗德岛公开资料/);
  assert.match(rendered, /goto/);
  assert.match(rendered, /"url":"https:\/\/rhodes\.example\/docs"/);
  assert.match(rendered, /https:\/\/rhodes\.example\/docs → https:\/\/rhodes\.example\/docs\/v2/);
  assert.match(rendered, /第一段摘要/);
  assert.match(rendered, /run-kalsit-pre-reset\/step-01\.png/);
  assert.match(rendered, /沙盒写入降级/);
  assert.match(rendered, /子代理超时/);

  assert.match(formatBrowserAudit([]), /没有/);
});

test("parseBrowserAuditCliArgs 与异常/边界场景处理", () => {
  assert.deepEqual(
    parseBrowserAuditCliArgs(["--days", "3", "--chat=qq:group:100", "--persona", "凯尔希", "--run", "r1", "--limit=5"]),
    { days: 3, chatKey: "qq:group:100", persona: "凯尔希", runId: "r1", limit: 5 },
  );
  assert.deepEqual(parseBrowserAuditCliArgs(["--help"]), { help: true });
  assert.throws(() => parseBrowserAuditCliArgs(["--days", "0"]), /正整数/);
  assert.throws(() => parseBrowserAuditCliArgs(["--limit", "abc"]), /正整数/);
  assert.throws(() => parseBrowserAuditCliArgs(["--unknown"]), /未知参数/);

  assert.throws(() => queryBrowserAudit(join(WORK, "missing.db")), /不存在/);
});

test("queryBrowserAudit 仅凭 entries 表（无 documents / document_revisions）即可工作，裸群号 100 绝不误命中 1000", () => {
  const dir = join(WORK, "bare");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "fish.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      head INTEGER,
      commit_seq INTEGER NOT NULL,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
  `);
  const insert = db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)");
  const mk = (runId: string, chatKey: string, ts: number) =>
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: `tc-${runId}`,
          toolName: "browser",
          content: [{ type: "text", text: "ok" }],
          details: makeDetails({ runId, chatKey, persona: "默认" }),
          isError: false,
          timestamp: ts,
        },
      ],
    });
  insert.run(1, 10, 1, mk("run-g100", "qq:group:100", dayAt(0, 9, 0)));
  insert.run(2, 11, 2, mk("run-g1000", "qq:group:1000", dayAt(0, 9, 5)));
  insert.run(3, 12, 3, mk("run-g10000", "qq:group:10000", dayAt(0, 9, 10)));
  insert.run(4, 13, 4, mk("run-p100", "qq:private:100", dayAt(0, 9, 15)));
  db.close();

  // 裸群号按 `:<id>` 后缀匹配：qq:group:100 命中，qq:group:1000 / qq:group:10000 不命中
  assert.deepEqual(
    queryBrowserAudit(dbPath, { chatKey: "100", now: NOW }).map((e) => e.runId),
    ["run-p100", "run-g100"],
  );
  assert.deepEqual(
    queryBrowserAudit(dbPath, { chatKey: "qq:group:100", now: NOW }).map((e) => e.runId),
    ["run-g100"],
  );
  assert.deepEqual(
    queryBrowserAudit(dbPath, { chatKey: "1000", now: NOW }).map((e) => e.runId),
    ["run-g1000"],
  );
  assert.equal(queryBrowserAudit(dbPath, { chatKey: "10", now: NOW }).length, 0);
});

test("queryBrowserAudit 把时间窗与数量上限下推 SQL：buildBrowserAuditQuery 的 json_each 时间窗、行级 LIMIT 与 runId instr 预筛", () => {
  const [y, m, d] = localDay(NOW).split("-").map(Number);
  const since7 = new Date(y!, m! - 1, d! - 6).getTime();

  // 无二次筛选（persona / chatKey / runId）：时间窗走 json_each 下推，行级 LIMIT 与 limit 同值（每行至少 1 条窗口内 browser 结果）
  const plain = buildBrowserAuditQuery({ sinceMs: since7, limit: 7 });
  assert.match(plain.sql, /json_each\(record, '\$\.model'\)/);
  assert.match(plain.sql, /json_extract\(value, '\$\.timestamp'\) >= \?/, "时间窗必须下推到 SQL");
  assert.match(plain.sql, /ORDER BY id DESC\s+LIMIT \?/, "数量上限必须下推到 SQL");
  assert.deepEqual(plain.params, [since7, 7]);

  // 不限窗口（runId 单独传时）：没有时间参数，LIMIT 仍与 limit 同值
  const unwindowed = buildBrowserAuditQuery({ limit: 7 });
  assert.doesNotMatch(unwindowed.sql, /timestamp/, "不限窗口时不带时间参数");
  assert.deepEqual(unwindowed.params, [7]);

  // 显式 runId：以 instr(record, runId) 做超集预筛；与时间窗并存时参数顺序 = [sinceMs, runId]
  const byRun = buildBrowserAuditQuery({ limit: 7, runId: "run-old" });
  assert.match(byRun.sql, /instr\(record, \?\) > 0/);
  assert.doesNotMatch(byRun.sql, /LIMIT/, "runId 精确匹配在 JS 侧完成，行级 LIMIT 会把窗口外命中截掉");
  assert.deepEqual(byRun.params, ["run-old"]);
  assert.deepEqual(buildBrowserAuditQuery({ sinceMs: since7, limit: 7, runId: "run-old" }).params, [since7, "run-old"]);

  // chatKey / persona 二次筛选：不加行级 LIMIT，否则最新 N 行里没有命中时会把更早的命中截掉
  assert.doesNotMatch(buildBrowserAuditQuery({ sinceMs: since7, limit: 7, chatKey: "100" }).sql, /LIMIT/);
  assert.doesNotMatch(buildBrowserAuditQuery({ sinceMs: since7, limit: 7, persona: "默认" }).sql, /LIMIT/);
});

test("queryBrowserAudit 二次筛选流式扫描不因行级 LIMIT 截断：命中全在最新 20 行之外也能查全；无二次筛选时按 limit 截断且倒序", () => {
  const dir = join(WORK, "pushdown");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "fish.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      head INTEGER,
      commit_seq INTEGER NOT NULL,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
  `);
  const insert = db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)");
  const row = (i: number, chatKey: string) =>
    JSON.stringify({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: `tc-${i}`,
          toolName: "browser",
          content: [{ type: "text", text: "ok" }],
          details: makeDetails({ runId: `run-${String(i).padStart(3, "0")}`, chatKey, persona: "默认" }),
          isError: false,
          timestamp: dayAt(0, 8, 0) + i * 1000,
        },
      ],
    });
  // 30 行全部在窗口内：id 1..20 属于 qq:group:200（更早），id 21..30 属于 qq:group:100（更新）
  for (let i = 1; i <= 20; i++) insert.run(i, i, i, row(i, "qq:group:200"));
  for (let i = 21; i <= 30; i++) insert.run(i, i, i, row(i, "qq:group:100"));
  db.close();

  const byChat = queryBrowserAudit(dbPath, { now: NOW, chatKey: "qq:group:200" });
  assert.equal(byChat.length, 20, "命中行全部在最新 20 行之外，流式扫描必须全部返回");
  assert.equal(byChat[0]?.runId, "run-020", "倒序：最新的命中在前");
  assert.equal(byChat[19]?.runId, "run-001");

  const top = queryBrowserAudit(dbPath, { now: NOW, limit: 5 });
  assert.deepEqual(
    top.map((e) => e.runId),
    ["run-030", "run-029", "run-028", "run-027", "run-026"],
  );
  assert.equal(queryBrowserAudit(dbPath, { now: NOW, limit: 100 }).length, 30);
});
