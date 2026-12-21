/**
 * `src/records/fish-db-readonly.ts` 只读 SQLite 共享层单测。
 *
 * 锁定瘦身计划 Review Focus #4「存在性策略不被一刀切破坏」：
 * - `openFishDbReadOnly` 绝不吞掉「库不存在」异常、绝不创建空库或 `-wal` / `-shm`（缺失策略留给各调用方）；
 * - 文档查询在缺 `documents` / `document_revisions` 表时安全返回 `[]` / `undefined`（保留 memory/report 的降级语义）；
 * - 只读连接上任何写入一律抛错，库文件字节不变。
 *
 * 夹具 DDL 与 `@earendil-works/pi-durable@1.7` 的 `storage/sqlite/migrations.js` 保持一致（STRICT 表）；
 * 夹具里的 `kind` / `key_value` 直接按 pi-durable 的 `encodeIndexedString === JSON.stringify` 写入，
 * 不复用被测的 `encodeIndexedText`，避免自证。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  dbHasTables,
  decodeIndexedText,
  encodeIndexedText,
  openFishDbReadOnly,
  queryAllConversationDocs,
  queryConversationDoc,
  querySessionDocs,
  queryWindowEntries,
} from "../src/records/fish-db-readonly.ts";

const WORK = mkdtempSync(join(tmpdir(), "yg-fish-db-ro-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

/** pi-durable 1.7 核心表（与 node_modules/@earendil-works/pi-durable/dist/storage/sqlite/migrations.js 一致）。 */
const PI_DURABLE_DDL = `
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY,
    owner_conversation_id INTEGER,
    owner_task_id INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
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
`;

/** 只建部分 pi-durable 表（缺表的降级场景）。 */
function createPartialDb(name: string, ddl: string): string {
  const dbPath = join(WORK, `${name}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    if (ddl.length > 0) db.exec(ddl);
  } finally {
    db.close();
  }
  return dbPath;
}

interface DocSeed {
  id: number;
  kind: string;
  family: 0 | 1;
  /** family 0 的无键文档传 `null`，pi-durable 存 `JSON.stringify("")`（解码后是空串，不是 SQL NULL）。 */
  key: string | null;
  scopeKind: "session" | "conversation";
  ownerId: number;
  retiredAt?: number;
  /** 省略表示该文档没有任何 revision（应被 JOIN 排除）。 */
  revisions?: Array<{ seq: number; kind: "base" | "delta"; content: unknown }>;
}

function seedDocument(db: DatabaseSync, seed: DocSeed): void {
  db.prepare(
    `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    seed.id,
    JSON.stringify(seed.kind),
    seed.family,
    JSON.stringify(seed.key ?? ""),
    seed.scopeKind,
    seed.ownerId,
    seed.retiredAt ?? null,
    JSON.stringify({ id: seed.id, kind: seed.kind, scope: { kind: seed.scopeKind } }),
  );
  const rev = db.prepare(
    "INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, ?, 1, ?)",
  );
  for (const r of seed.revisions ?? []) {
    rev.run(seed.id, r.seq, r.kind, JSON.stringify(r.content));
  }
}

function seedEntry(db: DatabaseSync, id: number, conversationId: number, record: unknown): void {
  db
    .prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)")
    .run(id, conversationId, id, JSON.stringify(record));
}

function siblingsOf(dbPath: string): string[] {
  const dir = join(dbPath, "..");
  const base = dbPath.slice(dir.length + 1);
  return readdirSync(dir).filter((f) => f.startsWith(`${base}-`));
}

function userEntry(timestamp: number): { kind: string; model: Array<{ role: string; content: string; timestamp: number }> } {
  return { kind: "pi.user", model: [{ role: "user", content: `t=${timestamp}`, timestamp }] };
}

test("openFishDbReadOnly：路径不存在直接抛错，且不创建库文件、-wal / -shm 或父目录", () => {
  const missing = join(WORK, "not-created", "fish.db");
  assert.throws(
    () => openFishDbReadOnly(missing),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "ERR_SQLITE_ERROR",
    "库缺失必须原样抛错，由调用方决定降级 / 报错",
  );
  assert.equal(existsSync(missing), false, "绝不创建空库");
  assert.equal(existsSync(`${missing}-wal`), false);
  assert.equal(existsSync(`${missing}-shm`), false);
  assert.equal(existsSync(join(WORK, "not-created")), false, "连父目录都不创建");
});

test("openFishDbReadOnly：只读连接上任何写入都抛错，库字节不变且不留 -wal / -shm", () => {
  const dbPath = join(WORK, "readonly.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec(PI_DURABLE_DDL);
  seedEntry(writer, 1, 1, userEntry(1000));
  writer.close();
  const before = readFileSync(dbPath);

  const db = openFishDbReadOnly(dbPath);
  try {
    for (const sql of [
      "CREATE TABLE sneaky (x INTEGER)",
      "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (2, 1, NULL, 1, '{}')",
      "UPDATE entries SET head = 1 WHERE id = 1",
      "DELETE FROM entries",
      "DROP TABLE entries",
      "PRAGMA journal_mode = WAL",
    ]) {
      assert.throws(
        () => db.exec(sql),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "ERR_SQLITE_ERROR" &&
          /readonly/i.test(err.message),
        `${sql} 在只读连接上必须抛错`,
      );
    }
    // 读照常可用（node:sqlite 返回 null-prototype 行，投影成普通对象再比较）
    assert.deepEqual(
      db.prepare("SELECT id, conversation_id FROM entries ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: 1, conversation_id: 1 }],
    );
  } finally {
    db.close();
  }

  assert.deepEqual(readFileSync(dbPath), before, "库文件字节级不变");
  assert.deepEqual(siblingsOf(dbPath), [], "只读打开不产生 -wal / -shm");
});

test("dbHasTables：按 sqlite_master 精确判断单表 / 多表存在性，空库与任一缺表均为 false", () => {
  const empty = openFishDbReadOnly(createPartialDb("has-tables-empty", ""));
  try {
    assert.equal(dbHasTables(empty, ["entries"]), false);
    assert.equal(dbHasTables(empty, ["conversations", "entries", "documents", "document_revisions"]), false);
  } finally {
    empty.close();
  }

  const full = openFishDbReadOnly(createPartialDb("has-tables-full", PI_DURABLE_DDL));
  try {
    assert.equal(dbHasTables(full, ["entries"]), true, "单表");
    assert.equal(dbHasTables(full, ["documents"]), true);
    assert.equal(dbHasTables(full, ["document_revisions"]), true);
    assert.equal(dbHasTables(full, ["conversations", "entries", "documents", "document_revisions"]), true, "多表全部存在");
    assert.equal(dbHasTables(full, ["documents", "document_revisions", "no_such_table"]), false, "任一缺失即 false");
  } finally {
    full.close();
  }
});

test("encodeIndexedText / decodeIndexedText：收口 pi-durable 1.7 的 JSON 编码索引字符串", () => {
  assert.equal(encodeIndexedText("fish.memory"), '"fish.memory"');
  for (const value of ["", "默认", 'a"b\\c', "\ud83d\ude00", "line\nbreak", "\ud800"]) {
    assert.equal(decodeIndexedText(encodeIndexedText(value)), value);
  }
  assert.equal(decodeIndexedText(null), null);
  assert.equal(decodeIndexedText('""'), "");
});

test("querySessionDocs：同一 document 取最新 seq 的 base 版本，跳过已 retire / 异 scope / 异 family / 无 revision，并按 JSON 编码精确匹配 kind 与 key", () => {
  const dbPath = createPartialDb("session-docs", PI_DURABLE_DDL);
  const writer = new DatabaseSync(dbPath);
  try {
    // fish.chats：family 0 无键文档；seq 3 的 base 覆盖 seq 1 的 base，seq 2 的 delta 不参与
    seedDocument(writer, {
      id: 1,
      kind: "fish.chats",
      family: 0,
      key: null,
      scopeKind: "session",
      ownerId: 0,
      revisions: [
        { seq: 1, kind: "base", content: { chats: { a: 1 } } },
        { seq: 2, kind: "delta", content: { chats: { a: 9 } } },
        { seq: 3, kind: "base", content: { chats: { a: 2 } } },
      ],
    });
    // fish.memory：默认人格的旧 incarnation（已 retire）与当前 incarnation
    seedDocument(writer, {
      id: 2,
      kind: "fish.memory",
      family: 1,
      key: "默认",
      scopeKind: "session",
      ownerId: 0,
      retiredAt: 5,
      revisions: [{ seq: 1, kind: "base", content: { people: { old: 1 } } }],
    });
    seedDocument(writer, {
      id: 3,
      kind: "fish.memory",
      family: 1,
      key: "默认",
      scopeKind: "session",
      ownerId: 0,
      revisions: [{ seq: 1, kind: "base", content: { people: { now: 1 } } }],
    });
    // key 含引号与反斜杠：必须经 JSON 编码无损往返
    seedDocument(writer, {
      id: 4,
      kind: "fish.memory",
      family: 1,
      key: '凯尔希"x\\y',
      scopeKind: "session",
      ownerId: 0,
      revisions: [{ seq: 1, kind: "base", content: { people: { k: 1 } } }],
    });
    // conversation scope：不属于 session 文档
    seedDocument(writer, {
      id: 5,
      kind: "fish.memory",
      family: 1,
      key: "会话级",
      scopeKind: "conversation",
      ownerId: 7,
      revisions: [{ seq: 1, kind: "base", content: { people: { conv: 1 } } }],
    });
    // family 不匹配：查 family 1 时不返回
    seedDocument(writer, {
      id: 6,
      kind: "fish.memory",
      family: 0,
      key: null,
      scopeKind: "session",
      ownerId: 0,
      revisions: [{ seq: 1, kind: "base", content: { people: { f0: 1 } } }],
    });
    // 没有任何 revision 的文档：JOIN 天然排除
    seedDocument(writer, { id: 7, kind: "fish.memory", family: 1, key: "空壳", scopeKind: "session", ownerId: 0 });
    // kind 本身含引号：查询侧也必须经 JSON 编码再绑定
    seedDocument(writer, {
      id: 8,
      kind: 'fish."quoted"',
      family: 1,
      key: "q",
      scopeKind: "session",
      ownerId: 0,
      revisions: [{ seq: 1, kind: "base", content: { ok: true } }],
    });
  } finally {
    writer.close();
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    assert.deepEqual(querySessionDocs(db, "fish.chats", 0), [{ key: "", value: { chats: { a: 2 } } }]);
    assert.deepEqual(querySessionDocs(db, "fish.memory", 1), [
      { key: "默认", value: { people: { now: 1 } } },
      { key: '凯尔希"x\\y', value: { people: { k: 1 } } },
    ]);
    assert.deepEqual(querySessionDocs(db, 'fish."quoted"', 1), [{ key: "q", value: { ok: true } }]);
    assert.deepEqual(querySessionDocs(db, "fish.memory", 0), [{ key: "", value: { people: { f0: 1 } } }]);
    assert.deepEqual(querySessionDocs(db, "fish.memor", 1), [], "kind 精确匹配，无前缀匹配");
    assert.deepEqual(querySessionDocs(db, "fish.nothing", 1), []);
  } finally {
    db.close();
  }
});

test("querySessionDocs：兼容 key_value 为 SQL NULL 的手工 / 旧库（非 STRICT 表）", () => {
  const dbPath = createPartialDb(
    "session-docs-null-key",
    `CREATE TABLE documents (
       id INTEGER PRIMARY KEY, kind TEXT, family INTEGER, key_value TEXT, scope_kind TEXT,
       owner_id INTEGER, created_at INTEGER, retired_at INTEGER, record TEXT
     );
     CREATE TABLE document_revisions (document_id INTEGER, seq INTEGER, kind TEXT, version INTEGER, content TEXT);`,
  );
  const writer = new DatabaseSync(dbPath);
  try {
    writer
      .prepare(
        `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
         VALUES (1, ?, 1, NULL, 'session', 0, 0, NULL, '{}'), (2, ?, 1, ?, 'session', 0, 0, NULL, '{}')`,
      )
      .run(JSON.stringify("fish.memory"), JSON.stringify("fish.memory"), JSON.stringify("有键"));
    const rev = writer.prepare(
      "INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, 1, 'base', 1, ?)",
    );
    rev.run(1, JSON.stringify({ people: { nullKey: 1 } }));
    rev.run(2, JSON.stringify({ people: { withKey: 1 } }));
  } finally {
    writer.close();
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    assert.deepEqual(querySessionDocs(db, "fish.memory", 1), [
      { key: null, value: { people: { nullKey: 1 } } },
      { key: "有键", value: { people: { withKey: 1 } } },
    ]);
  } finally {
    db.close();
  }
});

test("querySessionDocs：缺 documents 或 document_revisions 表时安全返回 []（不抛 SQLite 缺表错）", () => {
  for (const [name, ddl] of [
    ["no-tables", ""],
    ["only-entries", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE entries"), PI_DURABLE_DDL.indexOf("CREATE TABLE documents"))],
    ["documents-without-revisions", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE documents"), PI_DURABLE_DDL.indexOf("CREATE TABLE document_revisions"))],
    ["revisions-without-documents", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE document_revisions"))],
  ] as const) {
    const db = openFishDbReadOnly(createPartialDb(`session-docs-${name}`, ddl));
    try {
      assert.deepEqual(querySessionDocs(db, "fish.chats", 0), [], name);
      assert.deepEqual(querySessionDocs(db, "fish.memory", 1), [], name);
    } finally {
      db.close();
    }
  }
});

test("queryConversationDoc / queryAllConversationDocs：只读 conversation scope 最新未 retire 的 family 0 文档及其最新 base 版本", () => {
  const dbPath = createPartialDb("conversation-docs", PI_DURABLE_DDL);
  const writer = new DatabaseSync(dbPath);
  try {
    // conv 5 的 pi.agent：base seq 2 覆盖 seq 1
    seedDocument(writer, {
      id: 10,
      kind: "pi.agent",
      family: 0,
      key: null,
      scopeKind: "conversation",
      ownerId: 5,
      revisions: [
        { seq: 1, kind: "base", content: { model: "a" } },
        { seq: 2, kind: "base", content: { model: "b" } },
      ],
    });
    // conv 5 已 retire 的旧 incarnation：即使 id 更大也不得命中
    seedDocument(writer, {
      id: 11,
      kind: "pi.agent",
      family: 0,
      key: null,
      scopeKind: "conversation",
      ownerId: 5,
      retiredAt: 9,
      revisions: [{ seq: 1, kind: "base", content: { model: "retired" } }],
    });
    seedDocument(writer, {
      id: 12,
      kind: "pi.agent",
      family: 0,
      key: null,
      scopeKind: "conversation",
      ownerId: 6,
      revisions: [{ seq: 1, kind: "base", content: { model: "c" } }],
    });
    // 同 kind 的 family 1（带 key）/ session scope 文档：都不属于 family 0 的 conversation 文档
    seedDocument(writer, {
      id: 13,
      kind: "pi.agent",
      family: 1,
      key: "x",
      scopeKind: "conversation",
      ownerId: 5,
      revisions: [{ seq: 1, kind: "base", content: { model: "keyed" } }],
    });
    seedDocument(writer, {
      id: 14,
      kind: "pi.agent",
      family: 0,
      key: null,
      scopeKind: "session",
      ownerId: 0,
      revisions: [{ seq: 1, kind: "base", content: { model: "session" } }],
    });
    // 其它 kind
    seedDocument(writer, {
      id: 15,
      kind: "fish.watch",
      family: 0,
      key: null,
      scopeKind: "conversation",
      ownerId: 5,
      revisions: [{ seq: 1, kind: "base", content: { people: [] } }],
    });
  } finally {
    writer.close();
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    assert.deepEqual(queryConversationDoc(db, "pi.agent", 5), { model: "b" });
    assert.deepEqual(queryConversationDoc(db, "pi.agent", 6), { model: "c" });
    assert.deepEqual(queryConversationDoc(db, "fish.watch", 5), { people: [] });
    assert.equal(queryConversationDoc(db, "pi.agent", 99), undefined, "无文档返回 undefined");
    assert.equal(queryConversationDoc(db, "pi.agent", 0), undefined, "session 文档不会被当成 conversation 文档");
    assert.equal(queryConversationDoc(db, "no.such.kind", 5), undefined);

    assert.deepEqual(queryAllConversationDocs(db, "pi.agent"), [
      { ownerId: 5, value: { model: "b" } },
      { ownerId: 6, value: { model: "c" } },
    ]);
    assert.deepEqual(queryAllConversationDocs(db, "no.such.kind"), []);
  } finally {
    db.close();
  }
});

test("queryConversationDoc / queryAllConversationDocs：缺 documents 或 document_revisions 表时分别安全返回 undefined / []", () => {
  for (const [name, ddl] of [
    ["no-tables", ""],
    ["only-entries", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE entries"), PI_DURABLE_DDL.indexOf("CREATE TABLE documents"))],
    ["documents-without-revisions", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE documents"), PI_DURABLE_DDL.indexOf("CREATE TABLE document_revisions"))],
    ["revisions-without-documents", PI_DURABLE_DDL.slice(PI_DURABLE_DDL.indexOf("CREATE TABLE document_revisions"))],
  ] as const) {
    const db = openFishDbReadOnly(createPartialDb(`conversation-docs-${name}`, ddl));
    try {
      assert.equal(queryConversationDoc(db, "pi.agent", 1), undefined, name);
      assert.deepEqual(queryAllConversationDocs(db, "pi.agent"), [], name);
    } finally {
      db.close();
    }
  }
});

test("queryWindowEntries：按 json_extract(record, '$.model[0].timestamp') >= sinceMs 过滤并按 id ASC 返回", () => {
  const dbPath = createPartialDb("window-entries", PI_DURABLE_DDL);
  const writer = new DatabaseSync(dbPath);
  try {
    // 故意乱序插入，验证结果按 id 升序而非插入顺序
    seedEntry(writer, 5, 2, { kind: "pi.system", model: [{ role: "system", content: "s" }] }); // 无 timestamp → 排除
    seedEntry(writer, 1, 1, userEntry(1000)); // 早于窗口 → 排除
    seedEntry(writer, 4, 1, { ...userEntry(2500), kind: "fish.inbound", data: { anchor: 1 } });
    seedEntry(writer, 2, 2, userEntry(2000)); // 恰好等于 sinceMs → 包含（>=）
    seedEntry(writer, 3, 1, userEntry(3000));
    seedEntry(writer, 6, 3, { kind: "pi.assistant" }); // 无 model → 排除
  } finally {
    writer.close();
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    const rows = queryWindowEntries(db, 2000);
    assert.deepEqual(
      rows.map((r) => [r.id, r.conversationId]),
      [[2, 2], [3, 1], [4, 1]],
    );
    assert.deepEqual(rows.map((r) => JSON.parse(r.record).model[0].timestamp), [2000, 3000, 2500]);
    assert.deepEqual(queryWindowEntries(db, 3000).map((r) => r.id), [3]);
    assert.deepEqual(queryWindowEntries(db, 9999), []);
  } finally {
    db.close();
  }
});
