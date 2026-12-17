/**
 * 隔离浏览器（browser）工具的只读审计查询与格式化。
 *
 * 从 pi-durable 的 SQLite（var/fish.db）只读抽取 `pi.tool-result`（toolName === "browser"）记录：
 * - 严格使用 `new DatabaseSync(dbPath, { readOnly: true })` 打开，绝不写库；
 * - 只读 `entries` 表、不按 `head` 截断，完整保留换页（reset）前的历史记录；不读取 `pi.session-doc` /
 *   `documents.record` 的 `fish.chats` 映射，也不再手工重放 pi-durable 的 delta 编码；
 * - 群 / 人格信息只取审计条目自带的 `details.chatKey` / `details.persona`，缺省直接回退 `conversation_id` 与「默认」；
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

function parseBrowserEntry(row: { id: number; conversation_id: number; record: string }): BrowserAuditEntry[] {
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
    // 计划 B 起不再联表 fish.chats：历史条目缺 details.chatKey / persona 时直接回退 conversation_id 与「默认」
    const chatKey = rawChatKey || String(row.conversation_id);
    const persona = rawPersona || DEFAULT_PERSONA;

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

/** 审计查询 SQL 的构造输入（纯函数，便于单测核对时间窗 / LIMIT / 预筛参数）。 */
export interface BrowserAuditSqlInput {
  /** 时间窗起点（本地自然日）；未传 = 不限窗口。 */
  sinceMs?: number;
  /** 最多返回条数。 */
  limit: number;
  runId?: string;
  persona?: string;
  chatKey?: string;
}

/**
 * 把时间窗与数量上限下推到 SQL（2026-12-17 全仓审查 F-969736bd0477）：原先对 entries 全表 json_extract 并 `.all()`
 * 全量载入内存后才在 JS 侧做窗口与 limit 过滤。
 *  - 行级只保留真正含 `browser` toolResult 的记录（json_each 展开 model 数组），时间窗直接在 SQL 里比较 timestamp；
 *  - 无二次筛选（persona / chatKey / runId 都没传）时行级 `LIMIT` 与 limit 同值：每行至少 1 条窗口内 browser 结果，
 *    最新 limit 行必然覆盖最新 limit 条；
 *  - 有二次筛选时精确匹配只能在 JS 侧完成，不加行级 LIMIT，改为流式扫描 + 攒够 limit 条即停（内存仍有界）；
 *  - runId 用 `instr(record, runId)` 做超集预筛（details.runId 与 outputText 兜底两种形态都含该字面量）。
 */
export function buildBrowserAuditQuery(input: BrowserAuditSqlInput): { sql: string; params: Array<number | string> } {
  const params: Array<number | string> = [];
  const secondary = input.runId !== undefined || input.persona !== undefined || input.chatKey !== undefined;
  let sql = `SELECT id, conversation_id, record
        FROM entries
        WHERE (json_extract(record, '$.kind') = 'pi.tool-result'
               OR json_extract(record, '$.type') = 'pi.tool-result')
          AND EXISTS (SELECT 1 FROM json_each(record, '$.model')
                      WHERE json_extract(value, '$.role') = 'toolResult'
                        AND json_extract(value, '$.toolName') = 'browser'`;
  if (input.sinceMs !== undefined) {
    sql += `
                        AND json_extract(value, '$.timestamp') >= ?`;
    params.push(input.sinceMs);
  }
  sql += `)`;
  if (input.runId !== undefined) {
    sql += `
          AND instr(record, ?) > 0`;
    params.push(input.runId);
  }
  sql += `
        ORDER BY id DESC`;
  if (!secondary) {
    sql += `
        LIMIT ?`;
    params.push(input.limit);
  }
  return { sql, params };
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

    const items: BrowserAuditEntry[] = [];
    const { sql, params } = buildBrowserAuditQuery({
      sinceMs,
      limit,
      runId: opts.runId,
      persona: opts.persona,
      chatKey: opts.chatKey,
    });
    // 流式按行读取（append-only 日志按 id 倒序 ≈ 按时间倒序）：二次筛选时攒够 limit 条即停，不再整表载入
    const rows = db.prepare(sql).iterate(...params) as Iterable<{ id: number; conversation_id: number; record: string }>;
    for (const row of rows) {
      for (const entry of parseBrowserEntry(row)) {
        if (sinceMs !== undefined && entry.timestamp < sinceMs) continue;
        if (opts.runId !== undefined && entry.runId !== opts.runId) continue;
        if (opts.persona !== undefined && entry.persona !== opts.persona) continue;
        if (opts.chatKey !== undefined && !matchesChatFilter(entry.chatKey, opts.chatKey)) continue;
        items.push(entry);
      }
      if (items.length >= limit) break;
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
