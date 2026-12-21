/**
 * `var/fish.db`（pi-durable SQLite）只读查询共享层（2026-12-21 瘦身计划 Task 5）。
 *
 * 此前 `prompt-inspect.ts` / `memory/report.ts` / `scripts/memory.ts` / `lore-report.ts` /
 * `slang/report.ts` / `browser-audit.ts` 各自手写同一批 `new DatabaseSync(path, { readOnly: true })`、
 * `sqlite_master` 表存在性探测与 `documents` + `document_revisions` 最新 base 版本 JOIN，这里收口为
 * 零外部依赖（仅 `node:sqlite`）的纯函数，供离线报表 / 观测脚本与单测复用。
 *
 * 不变量：
 * - **绝不创建、绝不写入、绝不改 WAL**：`openFishDbReadOnly` 只是 `readOnly: true` 打开的薄封装，
 *   不做 `existsSync`、不吞「库不存在」异常、不建空库——缺文件该报错还是降级，由各调用方自己决定
 *   （`browser-audit` / `slang report` / `memory report` 直接抛错：前两者先 `existsSync` 再抛带路径的说明，memory report 由 `node:sqlite`
 *   抛 `SQLITE_CANTOPEN`；`lore-report` / `prompt-inspect` 先 `existsSync` 探测后附 warnings 降级）；
 * - **缺表降级只限文档查询**：`querySessionDocs` / `queryConversationDoc` / `queryAllConversationDocs`
 *   遇缺 `documents` / `document_revisions` 表安全返回 `[]` / `undefined`（保留 memory/report 的降级语义）；
 *   `queryWindowEntries` 不吞缺 `entries` 表的错，由调用方按各自语义先探测；
 * - **索引字符串编码只在这里收口**：pi-durable 1.7 把 `kind` / `key_value` 等「索引字符串」列存为
 *   JSON 编码文本（`encodeIndexedString === JSON.stringify`，规避 SQLite binding 吞孤立代理项），
 *   将来升 1.8+ schema v3 只改 `encodeIndexedText` / `decodeIndexedText` 两处。
 *
 * 各模块专属 SQL（`browser-audit` 的 `json_each`、`slang/report` 的 `slang.db` 词库统计等）不在此处收口。
 */
import { DatabaseSync } from "node:sqlite";

/** 只读打开 fish.db；路径不存在时由 `node:sqlite` 直接抛 `ERR_SQLITE_ERROR`（`SQLITE_CANTOPEN`）。 */
export function openFishDbReadOnly(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** `sqlite_master` 里 `type = 'table'` 的全部表名（视图 / 索引不算）。 */
function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

/** `tableNames` 全部存在才为真；空库 / 任一缺表均为假。 */
export function dbHasTables(db: DatabaseSync, tables: readonly string[]): boolean {
  const existing = tableNames(db);
  return tables.every((table) => existing.has(table));
}

/** pi-durable 索引字符串列（`documents.kind` / `documents.key_value` 等）的编码。 */
export function encodeIndexedText(value: string): string {
  return JSON.stringify(value);
}

/** pi-durable 索引字符串列的解码；SQL `NULL` 原样返回 `null`（手工 / 旧库形态）。 */
export function decodeIndexedText(raw: string | null): string | null {
  return raw === null ? null : (JSON.parse(raw) as string);
}

const DOCUMENT_TABLES = ["documents", "document_revisions"] as const;

/**
 * 文档当前值 = 最新 incarnation 的最新 `base` 版本：文档 checkpointWhen 恒真，最新 base 就是完整值，
 * 不需要回放 delta；没有任何 base 版本的文档被 JOIN 天然排除。
 */
const LATEST_BASE_REVISION_JOIN = `JOIN document_revisions r
         ON r.document_id = d.id AND r.kind = 'base'
         AND r.seq = (SELECT MAX(r2.seq) FROM document_revisions r2
                      WHERE r2.document_id = d.id AND r2.kind = 'base')`;

/**
 * session 级（owner 恒为 0）某 kind / family 下全部未 retire 文档的当前值，按 `documents.id` 升序。
 * `family` 0 为无键文档（pi-durable 存 `""`），1 为按 `key` 区分的文档族。
 * 缺 `documents` / `document_revisions` 表返回 `[]`。
 */
export function querySessionDocs(
  db: DatabaseSync,
  kind: string,
  family: number,
): Array<{ key: string | null; value: unknown }> {
  if (!dbHasTables(db, DOCUMENT_TABLES)) return [];
  const rows = db
    .prepare(
      `SELECT d.key_value AS key_value, r.content AS content
       FROM documents d
       ${LATEST_BASE_REVISION_JOIN}
       WHERE d.kind = ? AND d.scope_kind = 'session' AND d.owner_id = 0
         AND d.family = ? AND d.retired_at IS NULL
       ORDER BY d.id`,
    )
    .all(encodeIndexedText(kind), family) as { key_value: string | null; content: string }[];
  return rows.map((row) => ({ key: decodeIndexedText(row.key_value), value: JSON.parse(row.content) }));
}

/**
 * conversation 级某会话（`owner_id = conversationId`）某 kind 的 family 0 文档当前值；无文档返回 `undefined`。
 * 缺 `documents` / `document_revisions` 表同样返回 `undefined`。
 */
export function queryConversationDoc(db: DatabaseSync, kind: string, conversationId: number): unknown | undefined {
  if (!dbHasTables(db, DOCUMENT_TABLES)) return undefined;
  const row = db
    .prepare(
      `SELECT r.content AS content
       FROM documents d
       ${LATEST_BASE_REVISION_JOIN}
       WHERE d.kind = ? AND d.scope_kind = 'conversation' AND d.owner_id = ?
         AND d.family = 0 AND d.retired_at IS NULL
       ORDER BY d.id DESC
       LIMIT 1`,
    )
    .get(encodeIndexedText(kind), conversationId) as { content: string } | undefined;
  return row === undefined ? undefined : JSON.parse(row.content);
}

/**
 * conversation 级某 kind 的全部会话文档当前值，按 `documents.id` 升序（每行带 `ownerId` = conversationId）。
 * 缺 `documents` / `document_revisions` 表返回 `[]`。
 */
export function queryAllConversationDocs(db: DatabaseSync, kind: string): Array<{ ownerId: number; value: unknown }> {
  if (!dbHasTables(db, DOCUMENT_TABLES)) return [];
  const rows = db
    .prepare(
      `SELECT d.owner_id AS owner_id, r.content AS content
       FROM documents d
       ${LATEST_BASE_REVISION_JOIN}
       WHERE d.kind = ? AND d.scope_kind = 'conversation'
         AND d.family = 0 AND d.retired_at IS NULL
       ORDER BY d.id ASC`,
    )
    .all(encodeIndexedText(kind)) as { owner_id: number; content: string }[];
  return rows.map((row) => ({ ownerId: row.owner_id, value: JSON.parse(row.content) }));
}

/**
 * `entries` 表时间窗内的 transcript 记录（`record.model[0].timestamp >= sinceMs`），按 `id` 升序。
 * JSON path 用参数绑定传入，避免 SQLite 把双引号字符串当标识符的语法坑。
 * 不吞缺 `entries` 表的错——调用方按各自语义（告警降级 / 抛错）先探测。
 */
export function queryWindowEntries(
  db: DatabaseSync,
  sinceMs: number,
): Array<{ id: number; conversationId: number; record: string }> {
  const rows = db
    .prepare("SELECT id, conversation_id, record FROM entries WHERE json_extract(record, ?) >= ? ORDER BY id ASC")
    .all("$.model[0].timestamp", sinceMs) as { id: number; conversation_id: number; record: string }[];
  return rows.map((row) => ({ id: row.id, conversationId: row.conversation_id, record: row.record }));
}
