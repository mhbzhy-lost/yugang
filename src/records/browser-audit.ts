/**
 * 隔离浏览器（browser）工具的只读审计查询与格式化。
 *
 * 从 pi-durable 的 SQLite（var/fish.db）只读抽取 `pi.tool-result`（toolName === "browser"）记录，
 * 并兼容联表读取 `fish.chats` 文档（`document_revisions` 或 `documents.record`）补全群/人格信息：
 * - 严格使用 `new DatabaseSync(dbPath, { readOnly: true })` 打开，绝不写库；
 * - 直接扫描 `entries` 表，不按 `head` 截断，完整保留换页（reset）前的历史记录；
 * - 切日口径统一使用本地时区 `localDay()`。
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { BrowserToolAuditDetails } from "../tools/browser/tool.ts";
import { localDay } from "./usage.ts";

export const BROWSER_AUDIT_DEFAULT_DAYS = 7;
export const BROWSER_AUDIT_DEFAULT_LIMIT = 20;
const DEFAULT_PERSONA = "默认";

export interface BrowserAuditQueryOptions {
  /** 窗口天数（含今天，本地自然日）；未指定且未传 runId 时默认 7。 */
  days?: number;
  /** 按群/私聊 chatKey（或裸群号/QQ号）筛选。 */
  chatKey?: string;
  /** 按人格名筛选。 */
  persona?: string;
  /** 按 runId 精确筛选（未同时传 days 时不限天数窗口）。 */
  runId?: string;
  /** 最大返回条数，默认 20。 */
  limit?: number;
  /** 基准时间戳（默认 Date.now()，供单测注入）。 */
  now?: number;
}

/**
 * 审计库里的单步记录：当前写入形状为 `BrowserToolAuditDetails["steps"][number]`（单轨 `contentKind`），
 * 另兼容计划 B 之前落库的历史记录（含可选 `screenshotRelPath`）。
 */
export type BrowserAuditStepEntry = BrowserToolAuditDetails["steps"][number] & {
  readonly screenshotRelPath?: string;
};

export interface BrowserAuditEntry {
  entryId: number;
  conversationId: number;
  toolCallId: string;
  timestamp: number;
  day: string;
  durationMs?: number;
  isError: boolean;
  runId: string;
  chatKey: string;
  persona: string;
  triggeredBy: string;
  task: string;
  stepCount: number;
  aborted: boolean;
  error?: string;
  warnings: string[];
  sandboxFiles: string[];
  indexFile?: string;
  steps: BrowserAuditStepEntry[];
  outputText?: string;
}

interface ChatMapping {
  chatKey: string;
  persona: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isPlainObject(block) && block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    }
  }
  return parts.join("\n");
}

function windowStartMs(now: number, days: number): number {
  const [ty, tm, td] = localDay(now).split("-").map(Number);
  const fromDate = new Date(ty!, tm! - 1, td! - (days - 1));
  const [fy, fm, fd] = localDay(fromDate.getTime()).split("-").map(Number);
  return new Date(fy!, fm! - 1, fd!).getTime();
}

function formatLocalDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "(未知时间)";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${localDay(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 轻量应用 chord delta 对 `chats` / `personas` 对象的 `s`（设值）与 `d`（删键）操作。 */
function applySimpleChatsDelta(state: Record<string, unknown>, wireOps: unknown): void {
  if (!Array.isArray(wireOps)) return;
  const pathTable = new Map<number, unknown[]>();
  let prevPath: unknown[] | undefined;

  for (const op of wireOps) {
    if (!Array.isArray(op) || typeof op[0] !== "string") continue;
    const tag = op[0];
    if (tag === "#") {
      if (typeof op[1] === "number" && Array.isArray(op[2])) pathTable.set(op[1], op[2]);
      continue;
    }
    if (tag === "r") {
      pathTable.clear();
      prevPath = undefined;
      continue;
    }

    const isShort = (tag === "d" && op.length === 1) || (tag !== "d" && op.length === 2);
    let path: unknown[] | undefined;
    if (isShort) {
      path = prevPath;
    } else if (typeof op[1] === "number") {
      path = pathTable.get(op[1]);
    } else if (Array.isArray(op[1])) {
      path = op[1];
    }
    if (!path || path.length === 0) continue;
    prevPath = path;

    if (tag !== "s" && tag !== "d") continue;
    let cur: Record<string, unknown> = state;
    let valid = true;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = String(path[i]);
      if (!isPlainObject(cur[seg])) {
        if (tag === "s") cur[seg] = {};
        else {
          valid = false;
          break;
        }
      }
      cur = cur[seg] as Record<string, unknown>;
    }
    if (!valid) continue;
    const leaf = String(path[path.length - 1]);
    if (tag === "s") {
      cur[leaf] = isShort ? op[1] : op[2];
    } else {
      delete cur[leaf];
    }
  }
}

function extractChatsStateFromRecord(record: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(record)) return undefined;
  for (const candidate of [record["value"], record["content"], record["data"], record]) {
    if (isPlainObject(candidate) && isPlainObject(candidate["chats"])) {
      return candidate;
    }
  }
  return undefined;
}

function loadChatsMapping(db: DatabaseSync, tables: Set<string>): Map<number, ChatMapping> {
  const result = new Map<number, ChatMapping>();
  if (!tables.has("documents")) return result;

  const docCols = new Set(
    (db.prepare("PRAGMA table_info(documents)").all() as { name: string }[]).map((c) => c.name),
  );
  const whereClauses = ["(kind = ? OR kind = ? OR json_extract(record, '$.kind') = ?)"];
  if (docCols.has("retired_at")) whereClauses.push("retired_at IS NULL");
  const orderBy = docCols.has("created_at") ? "created_at DESC, id DESC" : "id DESC";

  const docRow = db
    .prepare(`SELECT id, record FROM documents WHERE ${whereClauses.join(" AND ")} ORDER BY ${orderBy} LIMIT 1`)
    .get(JSON.stringify("fish.chats"), "fish.chats", "fish.chats") as { id: number; record: string } | undefined;
  if (!docRow) return result;

  let state: Record<string, unknown> | undefined;

  if (tables.has("document_revisions")) {
    const baseRow = db
      .prepare(
        "SELECT seq, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1",
      )
      .get(docRow.id) as { seq: number; content: string } | undefined;
    if (baseRow) {
      try {
        const parsed = JSON.parse(baseRow.content);
        if (isPlainObject(parsed)) {
          state = parsed;
          const deltas = db
            .prepare("SELECT content FROM document_revisions WHERE document_id = ? AND kind = 'delta' AND seq > ? ORDER BY seq ASC")
            .all(docRow.id, baseRow.seq) as { content: string }[];
          for (const d of deltas) {
            try {
              applySimpleChatsDelta(state, JSON.parse(d.content));
            } catch {
              // 单条 delta 异常不影响已有 base 解析
            }
          }
        }
      } catch {
        state = undefined;
      }
    }
  }

  if (!state) {
    try {
      state = extractChatsStateFromRecord(JSON.parse(docRow.record));
    } catch {
      state = undefined;
    }
  }

  if (!state || !isPlainObject(state["chats"])) return result;

  for (const [mapKey, convId] of Object.entries(state["chats"])) {
    if (typeof convId !== "number" || !Number.isFinite(convId)) continue;
    const hash = mapKey.lastIndexOf("#");
    const chatKey = hash >= 0 ? mapKey.slice(0, hash) : mapKey;
    const persona = hash >= 0 ? mapKey.slice(hash + 1) || DEFAULT_PERSONA : DEFAULT_PERSONA;
    result.set(convId, { chatKey, persona });
  }
  return result;
}

function normalizeSteps(raw: unknown): BrowserAuditStepEntry[] {
  if (!Array.isArray(raw)) return [];
  const steps: BrowserAuditStepEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const stepNo = typeof item["step"] === "number" ? item["step"] : steps.length + 1;
    const action = typeof item["action"] === "string" ? item["action"] : "unknown";
    const durationMs = typeof item["durationMs"] === "number" ? item["durationMs"] : 0;
    const entry: BrowserAuditStepEntry = {
      step: stepNo,
      action,
      durationMs,
      ...(isPlainObject(item["params"]) ? { params: item["params"] } : {}),
      ...(typeof item["requestUrl"] === "string" ? { requestUrl: item["requestUrl"] } : {}),
      ...(typeof item["finalUrl"] === "string" ? { finalUrl: item["finalUrl"] } : {}),
      ...(typeof item["title"] === "string" ? { title: item["title"] } : {}),
      ...(typeof item["status"] === "number" ? { status: item["status"] } : {}),
      ...(typeof item["observationExcerpt"] === "string" ? { observationExcerpt: item["observationExcerpt"] } : {}),
      ...(Array.isArray(item["sandboxFiles"])
        ? { sandboxFiles: item["sandboxFiles"].filter((f): f is string => typeof f === "string") }
        : {}),
      ...(typeof item["screenshotRelPath"] === "string" ? { screenshotRelPath: item["screenshotRelPath"] } : {}),
      ...(typeof item["error"] === "string" ? { error: item["error"] } : {}),
    };
    steps.push(entry);
  }
  return steps;
}

function matchesChatFilter(actualChatKey: string, filter: string): boolean {
  const trimmed = filter.trim();
  if (!trimmed) return true;
  const hash = trimmed.lastIndexOf("#");
  const normalized = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  if (!normalized) return true;
  if (actualChatKey === normalized) return true;
  if (!normalized.includes(":") && actualChatKey.endsWith(`:${normalized}`)) return true;
  return false;
}

function parseBrowserEntry(
  row: { id: number; conversation_id: number; record: string },
  chatByConvId: Map<number, ChatMapping>,
): BrowserAuditEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.record);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed)) return [];
  if (parsed["kind"] !== "pi.tool-result" && parsed["type"] !== "pi.tool-result") return [];

  const model = parsed["model"];
  if (!Array.isArray(model)) return [];

  const fallback = chatByConvId.get(row.conversation_id);
  const out: BrowserAuditEntry[] = [];

  for (const msg of model) {
    if (!isPlainObject(msg)) continue;
    if (msg["role"] !== "toolResult" || msg["toolName"] !== "browser") continue;

    const timestamp = typeof msg["timestamp"] === "number" && Number.isFinite(msg["timestamp"]) ? msg["timestamp"] : 0;
    const outputText = extractText(msg["content"]).trim() || undefined;
    const details = isPlainObject(msg["details"]) ? msg["details"] : undefined;

    let runId = typeof details?.["runId"] === "string" ? details["runId"] : "";
    if (!runId && outputText) {
      const m = /\brunId=([a-zA-Z0-9-]+)/.exec(outputText);
      if (m) runId = m[1]!;
    }

    const rawChatKey = typeof details?.["chatKey"] === "string" ? details["chatKey"].trim() : "";
    const rawPersona = typeof details?.["persona"] === "string" ? details["persona"].trim() : "";
    const chatKey = rawChatKey || fallback?.chatKey || String(row.conversation_id);
    const persona = rawPersona || fallback?.persona || DEFAULT_PERSONA;

    const triggeredBy =
      typeof details?.["triggeredBy"] === "string" && details["triggeredBy"].trim()
        ? details["triggeredBy"].trim()
        : "unknown";
    const task = typeof details?.["task"] === "string" ? details["task"] : "";
    const steps = normalizeSteps(details?.["steps"]);
    const stepCount = typeof details?.["stepCount"] === "number" ? details["stepCount"] : steps.length;
    const aborted = details?.["aborted"] === true;
    const error = typeof details?.["error"] === "string" ? details["error"] : undefined;
    const warnings = Array.isArray(details?.["warnings"])
      ? details["warnings"].filter((w): w is string => typeof w === "string")
      : [];
    const sandboxFiles = Array.isArray(details?.["sandboxFiles"])
      ? details["sandboxFiles"].filter((f): f is string => typeof f === "string")
      : [];
    const indexFile = typeof details?.["indexFile"] === "string" ? details["indexFile"] : undefined;
    const durationMs = typeof msg["durationMs"] === "number" ? msg["durationMs"] : undefined;

    out.push({
      entryId: row.id,
      conversationId: row.conversation_id,
      toolCallId: typeof msg["toolCallId"] === "string" ? msg["toolCallId"] : "",
      timestamp,
      day: timestamp > 0 ? localDay(timestamp) : "",
      ...(durationMs !== undefined ? { durationMs } : {}),
      isError: msg["isError"] === true,
      runId,
      chatKey,
      persona,
      triggeredBy,
      task,
      stepCount,
      aborted,
      ...(error !== undefined ? { error } : {}),
      warnings,
      sandboxFiles,
      ...(indexFile !== undefined ? { indexFile } : {}),
      steps,
      ...(outputText !== undefined ? { outputText } : {}),
    });
  }

  return out;
}

/**
 * 只读查询 fish.db 中全部 `browser` 工具执行审计记录，按时间倒序返回。
 */
export function queryBrowserAudit(dbPath: string, opts: BrowserAuditQueryOptions = {}): BrowserAuditEntry[] {
  if (opts.days !== undefined && (!Number.isInteger(opts.days) || opts.days < 1)) {
    throw new Error(`--days 需要正整数，收到：${opts.days}`);
  }
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
    throw new Error(`--limit 需要正整数，收到：${opts.limit}`);
  }
  if (!existsSync(dbPath)) {
    throw new Error(`fish.db 不存在：${dbPath}（审计查询严格只读，不会创建库）`);
  }

  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? BROWSER_AUDIT_DEFAULT_LIMIT;
  const effectiveDays = opts.days ?? (opts.runId ? undefined : BROWSER_AUDIT_DEFAULT_DAYS);
  const sinceMs = effectiveDays !== undefined ? windowStartMs(now, effectiveDays) : undefined;

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
    );
    if (!tables.has("entries")) {
      throw new Error(`fish.db 缺少 entries 表：${dbPath}`);
    }

    const chatByConvId = loadChatsMapping(db, tables);
    const rows = db
      .prepare(
        `SELECT id, conversation_id, record
         FROM entries
         WHERE json_extract(record, '$.kind') = 'pi.tool-result'
            OR json_extract(record, '$.type') = 'pi.tool-result'
         ORDER BY id DESC`,
      )
      .all() as { id: number; conversation_id: number; record: string }[];

    const items: BrowserAuditEntry[] = [];
    for (const row of rows) {
      for (const entry of parseBrowserEntry(row, chatByConvId)) {
        if (sinceMs !== undefined && entry.timestamp < sinceMs) continue;
        if (opts.runId !== undefined && entry.runId !== opts.runId) continue;
        if (opts.persona !== undefined && entry.persona !== opts.persona) continue;
        if (opts.chatKey !== undefined && !matchesChatFilter(entry.chatKey, opts.chatKey)) continue;
        items.push(entry);
      }
    }

    items.sort((a, b) => b.timestamp - a.timestamp || b.entryId - a.entryId);
    return items.slice(0, limit);
  } finally {
    db.close();
  }
}

function oneLine(text: string): string {
  return text.replace(/\r?\n/g, " ↵ ").trim();
}

/**
 * 将浏览器审计记录格式化为运维可读的时间线文本。
 */
export function formatBrowserAudit(entries: readonly BrowserAuditEntry[]): string {
  if (entries.length === 0) {
    return "没有符合条件的浏览器审计记录";
  }

  const blocks: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const lines: string[] = [];
    const status = entry.isError ? "ERROR" : entry.aborted ? "ABORTED" : "OK";
    const duration = entry.durationMs !== undefined ? ` | 耗时=${entry.durationMs}ms` : "";

    lines.push(
      `[${i + 1}] ${formatLocalDateTime(entry.timestamp)} | run=${entry.runId || "(无runId)"} | ${entry.chatKey} (${entry.persona}) | 触发=${entry.triggeredBy} | 步数=${entry.stepCount}${duration} | 状态=${status}`,
    );
    lines.push(`  任务: ${oneLine(entry.task) || "(无)"}`);
    if (entry.error) {
      lines.push(`  错误: ${oneLine(entry.error)}`);
    }
    if (entry.indexFile) {
      lines.push(`  索引: ${entry.indexFile}`);
    }
    if (entry.sandboxFiles.length > 0) {
      lines.push(`  沙盒分片: ${entry.sandboxFiles.join(", ")}`);
    }
    if (entry.warnings.length > 0) {
      lines.push(`  告警(warnings): ${entry.warnings.map(oneLine).join("；")}`);
    }

    if (entry.steps.length > 0) {
      for (const step of entry.steps) {
        const http = step.status !== undefined ? ` HTTP ${step.status}` : "";
        const title = step.title ? ` 《${oneLine(step.title)}》` : "";
        const stepErr = step.error ? ` [ERR: ${oneLine(step.error)}]` : "";
        lines.push(`  - step ${step.step} [${step.action}] (${step.durationMs}ms)${http}${title}${stepErr}`);
        if (step.params && Object.keys(step.params).length > 0) {
          lines.push(`      params: ${JSON.stringify(step.params)}`);
        }
        if (step.requestUrl || step.finalUrl) {
          const urlLine =
            step.requestUrl && step.finalUrl ? `${step.requestUrl} → ${step.finalUrl}` : (step.requestUrl ?? step.finalUrl);
          lines.push(`      url: ${urlLine}`);
        }
        if (step.screenshotRelPath) {
          lines.push(`      截图: ${step.screenshotRelPath}`);
        }
        if (step.sandboxFiles && step.sandboxFiles.length > 0) {
          lines.push(`      分片: ${step.sandboxFiles.join(", ")}`);
        }
        if (step.observationExcerpt) {
          lines.push(`      摘要: ${oneLine(step.observationExcerpt)}`);
        }
      }
    } else if (entry.outputText) {
      lines.push(`  输出: ${oneLine(entry.outputText)}`);
    }

    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}

/** 解析 `ops browser` 子命令参数。 */
export function parseBrowserAuditCliArgs(args: readonly string[]): BrowserAuditQueryOptions & { help?: boolean } {
  const opts: BrowserAuditQueryOptions & { help?: boolean } = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      return opts;
    }

    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const takeValue = (): string => {
      if (eq >= 0) return arg.slice(eq + 1);
      const next = args[++i];
      if (next === undefined) {
        throw new Error(`参数 ${flag} 缺少值`);
      }
      return next;
    };

    if (flag === "--days") {
      const raw = takeValue();
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--days 需要正整数，收到：${raw}`);
      opts.days = n;
    } else if (flag === "--chat") {
      opts.chatKey = takeValue();
    } else if (flag === "--persona") {
      opts.persona = takeValue();
    } else if (flag === "--run") {
      opts.runId = takeValue();
    } else if (flag === "--limit") {
      const raw = takeValue();
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--limit 需要正整数，收到：${raw}`);
      opts.limit = n;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return opts;
}
