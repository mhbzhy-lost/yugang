/**
 * 热梗百科召回效果评估报表（严格只读）。
 *
 * 背景：预匹配 / slang_lookup / miss_log 反哺这条召回链路的效果散落在 fish.db 的
 * transcript 与 slang.db 的词库里，人工翻库既慢又容易手滑写库。这里把核心聚合抽成
 * 纯读取函数，供 `scripts/slang.ts --report` 与单测复用：
 * - 两库一律 `new DatabaseSync(path, { readOnly: true })` 打开，绝不创建 / 写入 / 改 WAL；
 * - 切日统一走本地时区 `localDay()`，`days` 覆盖从今天往前共 N 个自然日（含今天）；
 * - 输出是给宿主运维看的中文报表（同 sync-log.ts 先例），不进模型 prompt。
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { localDay } from "../records/usage.ts";
import { formatSyncLogLine, type SlangSyncLogRecord } from "./sync-log.ts";

export const SLANG_REPORT_DEFAULT_DAYS = 3;
export const SLANG_REPORT_MAX_DAYS = 30;

/** slang_lookup 回执置信度分档（error = 工具报错，other = 回执解析不出置信度）。 */
export type SlangLookupLevel = "high" | "medium" | "low" | "none" | "error" | "other";
const LOOKUP_LEVELS: readonly SlangLookupLevel[] = ["high", "medium", "low", "none", "error", "other"];

const PREMATCH_MARKER = "[热梗参考";
const PREMATCH_TERM_RE = /^-\s*([^：:（(\n]+)/;
const LOOKUP_LEVEL_RE = /置信度：(high|medium|low|none)/;
const LOOKUP_BRIDGE_RE = /桥接：(已桥接|未桥接|无需桥接)/;
const LOOKUP_HIT_RE = /^\s*\d+\.\s*([^（\n]+)（/;
const CONTEXT_SAMPLE_CHARS = 120;

export interface SlangReportOptions {
  fishDbPath: string;
  slangDbPath: string;
  /** 同步历史 jsonl（可选；不存在时 syncRecent 为空）。 */
  syncLogPath?: string;
  /** 窗口天数：1–30 的整数，默认 3（含今天）。 */
  days?: number;
  /** 报表基准时刻（默认 Date.now()，单测可注入）。 */
  now?: number;
}

export interface SlangLookupBridgeStats {
  matched: number;
  unmatched: number;
  notNeeded: number;
}

export interface SlangReportDayStats {
  day: string;
  userRounds: number;
  prematchRounds: number;
  prematchEntries: number;
  /** assistant 侧 slang_lookup toolCall 次数。 */
  lookupCalls: number;
  /** toolResult 侧按置信度分档（与 lookupCalls 在窗口边缘可能差 1–2 条，属正常）。 */
  lookupLevels: Record<SlangLookupLevel, number>;
  bridge: SlangLookupBridgeStats;
  degradedLookups: number;
  searchCalls: number;
  /** 同一会话单轮内 slang_lookup toolCall ≥ 2 的轮数（观察 1 跳关联边追查）。 */
  multiLookupTurns: number;
  missNew: number;
  missNewByStatus: Record<string, number>;
}

export interface SlangPrematchTermStat {
  term: string;
  count: number;
  lastAt: number;
  /** 最近一次触发时的上下文摘录（hint 块之前的正文，去换行、截断 120 字）。 */
  sample: string;
}

export interface SlangLookupDetail {
  at: number;
  day: string;
  conversationId: number;
  toolCallId: string;
  /** 按 toolCallId 关联到的入参（找不到为 null）。 */
  args: unknown;
  header: string;
  matchLevel: SlangLookupLevel;
  bridge?: string;
  degraded: boolean;
  hits: string[];
  isError: boolean;
}

export interface SlangSearchDetail {
  at: number;
  day: string;
  conversationId: number;
  query: string;
}

export interface SlangLibraryStats {
  totalEntries: number;
  activeEntries: number;
  archivedEntries: number;
  /** 活跃词条的 source_kind 分布。 */
  sourceKinds: Record<string, number>;
  /** 有三视图向量的活跃词条数与向量总条数。 */
  vectorizedEntries: number;
  vectorCount: number;
  /** 活跃词条按 view 的向量条数。 */
  viewCoverage: Record<string, number>;
  edgeCount: number;
  entriesWithEdges: number;
  /** miss_log 全量累计按 status 分布。 */
  missLog: Record<string, number>;
  vectorsRev?: string;
  embeddingModel?: string;
  lastSyncAt?: number;
}

export interface SlangReport {
  generatedAt: number;
  days: number;
  window: { fromDay: string; toDay: string; sinceMs: number };
  paths: { fishDb: string; slangDb: string; syncLog?: string };
  library: SlangLibraryStats;
  daily: SlangReportDayStats[];
  totals: Omit<SlangReportDayStats, "day">;
  /** 按频次降序的预匹配触发词（含最近上下文抽样）。 */
  prematchTerms: SlangPrematchTermStat[];
  /** 窗口内 slang_lookup toolResult 明细（时间升序）。 */
  lookups: SlangLookupDetail[];
  /** 窗口内 search 调用明细（时间升序）。 */
  searches: SlangSearchDetail[];
  /** 最近 3 条 sync 记录（新 → 旧）。 */
  syncRecent: SlangSyncLogRecord[];
}

function emptyLevels(): Record<SlangLookupLevel, number> {
  return { high: 0, medium: 0, low: 0, none: 0, error: 0, other: 0 };
}

function emptyDay(day: string): SlangReportDayStats {
  return {
    day,
    userRounds: 0,
    prematchRounds: 0,
    prematchEntries: 0,
    lookupCalls: 0,
    lookupLevels: emptyLevels(),
    bridge: { matched: 0, unmatched: 0, notNeeded: 0 },
    degradedLookups: 0,
    searchCalls: 0,
    multiLookupTurns: 0,
    missNew: 0,
    missNewByStatus: {},
  };
}

/** 本地时区某天的 00:00 毫秒值（day 形如 YYYY-MM-DD）。 */
function dayStartMs(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y!, m! - 1, d!).getTime();
}

/** 从 fromDay 起共 days 个本地自然日的 YYYY-MM-DD 列表（升序）。 */
function buildDayList(fromDay: string, days: number): string[] {
  const [y, m, d] = fromDay.split("-").map(Number);
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const dt = new Date(y!, m! - 1, d! + i);
    out.push(localDay(dt.getTime()));
  }
  return out;
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateChars(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** pi-ai 消息 content → 纯文本（string 或 blocks 数组）。 */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

function readRecentSyncLogs(logPath: string | undefined, limit: number): SlangSyncLogRecord[] {
  if (!logPath || !existsSync(logPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  const records: SlangSyncLogRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as SlangSyncLogRecord);
    } catch {
      // 坏行静默跳过：日志是 append-only 观测数据，不因个别坏行拒绝整份报表
    }
  }
  return records.slice(-limit).reverse();
}

function collectLibrary(db: DatabaseSync): SlangLibraryStats {
  const hasEntries = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries'")
    .get();
  if (!hasEntries) {
    throw new Error("slang.db 缺少 entries 表（不是有效的热梗百科库）");
  }
  const counts = db
    .prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN archived != 0 THEN 1 ELSE 0 END) AS archived FROM entries",
    )
    .get() as { total: number; active: number | null; archived: number | null };
  const sourceKinds: Record<string, number> = {};
  for (const row of db
    .prepare("SELECT source_kind AS k, COUNT(*) AS cnt FROM entries WHERE archived = 0 GROUP BY source_kind")
    .all() as { k: string; cnt: number }[]) {
    sourceKinds[row.k] = row.cnt;
  }
  const viewCoverage: Record<string, number> = {};
  let vectorCount = 0;
  for (const row of db
    .prepare(
      "SELECT v.view AS v, COUNT(*) AS cnt FROM entry_vectors v JOIN entries e ON e.id = v.entry_id WHERE e.archived = 0 GROUP BY v.view",
    )
    .all() as { v: string; cnt: number }[]) {
    viewCoverage[row.v] = row.cnt;
    vectorCount += row.cnt;
  }
  const vectorized = db
    .prepare(
      "SELECT COUNT(DISTINCT v.entry_id) AS cnt FROM entry_vectors v JOIN entries e ON e.id = v.entry_id WHERE e.archived = 0",
    )
    .get() as { cnt: number };
  const edges = db.prepare("SELECT COUNT(*) AS cnt FROM entry_edges").get() as { cnt: number };
  const edgeEntries = db.prepare("SELECT COUNT(DISTINCT src_id) AS cnt FROM entry_edges").get() as { cnt: number };
  const missLog: Record<string, number> = {};
  for (const row of db
    .prepare("SELECT status AS s, COUNT(*) AS cnt FROM miss_log GROUP BY status")
    .all() as { s: string; cnt: number }[]) {
    missLog[row.s] = row.cnt;
  }
  const meta = new Map<string, string>();
  for (const row of db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]) {
    meta.set(row.key, row.value);
  }
  const lastSyncRaw = meta.get("last_sync_at");
  const lastSyncAt = lastSyncRaw !== undefined && Number.isFinite(Number(lastSyncRaw)) ? Number(lastSyncRaw) : undefined;
  return {
    totalEntries: counts.total,
    activeEntries: counts.active ?? 0,
    archivedEntries: counts.archived ?? 0,
    sourceKinds,
    vectorizedEntries: vectorized.cnt,
    vectorCount,
    viewCoverage,
    edgeCount: edges.cnt,
    entriesWithEdges: edgeEntries.cnt,
    missLog,
    ...(meta.get("vectors_rev") !== undefined ? { vectorsRev: meta.get("vectors_rev") } : {}),
    ...(meta.get("embedding_model") !== undefined ? { embeddingModel: meta.get("embedding_model") } : {}),
    ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
  };
}

interface PendingLookupRound {
  count: number;
  lastDay: string;
}

function collectFish(
  db: DatabaseSync,
  sinceMs: number,
  dayStats: Map<string, SlangReportDayStats>,
): {
  prematchTerms: SlangPrematchTermStat[];
  lookups: SlangLookupDetail[];
  searches: SlangSearchDetail[];
} {
  const terms = new Map<string, SlangPrematchTermStat>();
  const lookups: SlangLookupDetail[] = [];
  const searches: SlangSearchDetail[] = [];
  /** toolCallId → slang_lookup 入参（跨行关联 assistant toolCall 与 toolResult）。 */
  const lookupArgs = new Map<string, unknown>();
  /** conversationId → 当前轮 slang_lookup 计数（user 消息开新轮）。 */
  const pendingRounds = new Map<number, PendingLookupRound>();

  const flushRound = (pending: PendingLookupRound | undefined): void => {
    if (pending && pending.count >= 2) {
      const stat = dayStats.get(pending.lastDay);
      if (stat) stat.multiLookupTurns += 1;
    }
  };

  // JSON path 用参数绑定传入，避免 SQLite 把双引号字符串当标识符的语法坑。
  const rows = db
    .prepare(
      "SELECT id, conversation_id, record FROM entries WHERE json_extract(record, ?) >= ? ORDER BY id ASC",
    )
    .all("$.model[0].timestamp", sinceMs) as { id: number; conversation_id: number; record: string }[];

  for (const row of rows) {
    let model: unknown;
    try {
      model = (JSON.parse(row.record) as { model?: unknown }).model;
    } catch {
      continue;
    }
    if (!Array.isArray(model)) continue;
    for (const msg of model) {
      if (!msg || typeof msg !== "object") continue;
      const m = msg as {
        role?: string;
        content?: unknown;
        timestamp?: number;
        toolName?: string;
        toolCallId?: string;
        isError?: boolean;
      };
      const at = typeof m.timestamp === "number" ? m.timestamp : sinceMs;
      const day = localDay(at);
      const stat = dayStats.get(day);
      if (!stat) continue;

      if (m.role === "user") {
        flushRound(pendingRounds.get(row.conversation_id));
        pendingRounds.delete(row.conversation_id);
        stat.userRounds += 1;
        const text = extractText(m.content);
        const hintIdx = text.indexOf(PREMATCH_MARKER);
        if (hintIdx < 0) continue;
        stat.prematchRounds += 1;
        const sample = truncateChars(flatten(text.slice(0, hintIdx)), CONTEXT_SAMPLE_CHARS);
        // 只截取 [热梗参考] 所在单段（在空行处截断，防止吞入紧随其后的 [记忆参考] 段落）
        const hintSegment = text.slice(hintIdx).split(/\n\s*\n/, 1)[0] ?? "";
        const blockLines = hintSegment.split("\n").slice(1);
        for (const line of blockLines) {
          const match = PREMATCH_TERM_RE.exec(line);
          if (!match) continue;
          const term = match[1]!.trim();
          if (!term) continue;
          stat.prematchEntries += 1;
          const prev = terms.get(term);
          if (!prev) {
            terms.set(term, { term, count: 1, lastAt: at, sample });
          } else {
            prev.count += 1;
            if (at >= prev.lastAt) {
              prev.lastAt = at;
              prev.sample = sample;
            }
          }
        }
      } else if (m.role === "assistant") {
        if (!Array.isArray(m.content)) continue;
        for (const block of m.content) {
          if (!block || typeof block !== "object") continue;
          const b = block as { type?: string; id?: string; name?: string; arguments?: unknown };
          if (b.type !== "toolCall" || typeof b.name !== "string") continue;
          if (b.name === "slang_lookup") {
            stat.lookupCalls += 1;
            if (typeof b.id === "string") lookupArgs.set(b.id, b.arguments ?? null);
            const pending = pendingRounds.get(row.conversation_id) ?? { count: 0, lastDay: day };
            pending.count += 1;
            pending.lastDay = day;
            pendingRounds.set(row.conversation_id, pending);
          } else if (b.name === "search") {
            stat.searchCalls += 1;
            const args = (b.arguments ?? {}) as { query?: unknown };
            searches.push({
              at,
              day,
              conversationId: row.conversation_id,
              query: typeof args.query === "string" ? args.query : "",
            });
          }
        }
      } else if (m.role === "toolResult" && m.toolName === "slang_lookup") {
        const text = extractText(m.content);
        const isError = m.isError === true;
        let level: SlangLookupLevel = isError ? "error" : "other";
        if (!isError) {
          const levelMatch = LOOKUP_LEVEL_RE.exec(text);
          if (levelMatch) level = levelMatch[1] as SlangLookupLevel;
        }
        stat.lookupLevels[level] += 1;
        const bridgeMatch = LOOKUP_BRIDGE_RE.exec(text);
        const bridge = bridgeMatch?.[1];
        if (bridge === "已桥接") stat.bridge.matched += 1;
        else if (bridge === "未桥接") stat.bridge.unmatched += 1;
        else if (bridge === "无需桥接") stat.bridge.notNeeded += 1;
        const degraded = text.includes("降级");
        if (degraded) stat.degradedLookups += 1;
        const hits: string[] = [];
        const lines = text.split("\n");
        for (const line of lines) {
          const hitMatch = LOOKUP_HIT_RE.exec(line);
          if (hitMatch) hits.push(hitMatch[1]!.trim());
        }
        lookups.push({
          at,
          day,
          conversationId: row.conversation_id,
          toolCallId: typeof m.toolCallId === "string" ? m.toolCallId : "",
          args: typeof m.toolCallId === "string" ? (lookupArgs.get(m.toolCallId) ?? null) : null,
          header: flatten(lines[0] ?? ""),
          matchLevel: level,
          ...(bridge !== undefined ? { bridge } : {}),
          degraded,
          hits,
          isError,
        });
      }
    }
  }
  for (const pending of pendingRounds.values()) flushRound(pending);

  const prematchTerms = [...terms.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt);
  lookups.sort((a, b) => a.at - b.at);
  searches.sort((a, b) => a.at - b.at);
  return { prematchTerms, lookups, searches };
}

/**
 * 生成召回评估报表。两库必须已存在（只读，不创建）；days 必须是 1–30 的整数。
 */
export function buildSlangReport(options: SlangReportOptions): SlangReport {
  const days = options.days ?? SLANG_REPORT_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > SLANG_REPORT_MAX_DAYS) {
    throw new Error(`--days 需要 1–${SLANG_REPORT_MAX_DAYS} 的整数，收到：${options.days}`);
  }
  if (!existsSync(options.fishDbPath)) {
    throw new Error(`fish.db 不存在：${options.fishDbPath}（报表严格只读，不会创建库）`);
  }
  if (!existsSync(options.slangDbPath)) {
    throw new Error(`slang.db 不存在：${options.slangDbPath}（报表严格只读，不会创建库；先跑 --seed 冷启动）`);
  }
  const now = options.now ?? Date.now();
  const toDay = localDay(now);
  // 从 toDay 往前推 days-1 天得到窗口起点（本地自然日，含今天）
  const [ty, tm, td] = toDay.split("-").map(Number);
  const fromDate = new Date(ty!, tm! - 1, td! - (days - 1));
  const dayList = buildDayList(localDay(fromDate.getTime()), days);
  const sinceMs = dayStartMs(dayList[0]!);

  const dayStats = new Map<string, SlangReportDayStats>();
  for (const day of dayList) dayStats.set(day, emptyDay(day));

  const fishDb = new DatabaseSync(options.fishDbPath, { readOnly: true });
  let slangDb: DatabaseSync | undefined;
  try {
    slangDb = new DatabaseSync(options.slangDbPath, { readOnly: true });
    const library = collectLibrary(slangDb);
    for (const row of slangDb
      .prepare("SELECT created_at, status FROM miss_log WHERE created_at >= ?")
      .all(sinceMs) as { created_at: number; status: string }[]) {
      const stat = dayStats.get(localDay(row.created_at));
      if (!stat) continue;
      stat.missNew += 1;
      stat.missNewByStatus[row.status] = (stat.missNewByStatus[row.status] ?? 0) + 1;
    }
    const { prematchTerms, lookups, searches } = collectFish(fishDb, sinceMs, dayStats);

    const daily = dayList.map((day) => dayStats.get(day)!);
    const { day: _omit, ...totals } = emptyDay("");
    for (const d of daily) {
      totals.userRounds += d.userRounds;
      totals.prematchRounds += d.prematchRounds;
      totals.prematchEntries += d.prematchEntries;
      totals.lookupCalls += d.lookupCalls;
      for (const level of LOOKUP_LEVELS) totals.lookupLevels[level] += d.lookupLevels[level];
      totals.bridge.matched += d.bridge.matched;
      totals.bridge.unmatched += d.bridge.unmatched;
      totals.bridge.notNeeded += d.bridge.notNeeded;
      totals.degradedLookups += d.degradedLookups;
      totals.searchCalls += d.searchCalls;
      totals.multiLookupTurns += d.multiLookupTurns;
      totals.missNew += d.missNew;
      for (const [status, cnt] of Object.entries(d.missNewByStatus)) {
        totals.missNewByStatus[status] = (totals.missNewByStatus[status] ?? 0) + cnt;
      }
    }

    return {
      generatedAt: now,
      days,
      window: { fromDay: dayList[0]!, toDay, sinceMs },
      paths: {
        fishDb: options.fishDbPath,
        slangDb: options.slangDbPath,
        ...(options.syncLogPath !== undefined ? { syncLog: options.syncLogPath } : {}),
      },
      library,
      daily,
      totals,
      prematchTerms,
      lookups,
      searches,
      syncRecent: readRecentSyncLogs(options.syncLogPath, 3),
    };
  } finally {
    try {
      fishDb.close();
    } catch {
      // 关闭失败不掩盖主流程结果
    }
    try {
      slangDb?.close();
    } catch {
      // 同上
    }
  }
}

function fmtTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${localDay(at)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtCounts(record: Record<string, number>): string {
  const entries = Object.entries(record);
  if (entries.length === 0) return "(无)";
  return entries.map(([k, v]) => `${k}=${v}`).join(" ");
}

function fmtLevels(levels: Record<SlangLookupLevel, number>): string {
  return LOOKUP_LEVELS.map((l) => levels[l]).join("/");
}

/** 人类可读的中文文本报表（宿主运维视角，不进模型 prompt）。 */
export function formatSlangReport(report: SlangReport): string {
  const lines: string[] = [];
  const lib = report.library;
  const coverage = lib.activeEntries > 0 ? ((lib.vectorizedEntries / lib.activeEntries) * 100).toFixed(1) : "0.0";
  lines.push(
    `热梗百科召回评估（近 ${report.days} 天：${report.window.fromDay} ~ ${report.window.toDay}，本地时区切日）`,
  );
  lines.push(`fish.db: ${report.paths.fishDb}`);
  lines.push(`slang.db: ${report.paths.slangDb}`);
  lines.push("");
  lines.push("【词库底盘】");
  lines.push(
    `词条：活跃 ${lib.activeEntries} / 归档 ${lib.archivedEntries}（共 ${lib.totalEntries}）；来源：${fmtCounts(lib.sourceKinds)}`,
  );
  lines.push(
    `向量覆盖：${lib.vectorizedEntries}/${lib.activeEntries} (${coverage}%)，向量 ${lib.vectorCount} 条；views: ${fmtCounts(lib.viewCoverage)}`,
  );
  lines.push(`关联边：${lib.edgeCount} 条，有边词条 ${lib.entriesWithEdges} 个`);
  lines.push(`miss_log 累计：${fmtCounts(lib.missLog)}`);
  if (lib.embeddingModel) lines.push(`embedding: ${lib.embeddingModel}（vectorsRev=${lib.vectorsRev ?? "?"}）`);
  lines.push("");
  lines.push("【按天召回总览】");
  lines.push(
    "日期        用户轮  预匹配轮/条  lookup  high/med/low/none/err/other  桥接(已/未/无需)  降级  search  多查轮  miss新增",
  );
  const row = (label: string, d: Omit<SlangReportDayStats, "day">): string =>
    `${label.padEnd(10)}  ${String(d.userRounds).padStart(4)}  ${(d.prematchRounds + "/" + d.prematchEntries).padStart(9)}  ${String(d.lookupCalls).padStart(6)}  ${fmtLevels(d.lookupLevels).padStart(27)}  ${(d.bridge.matched + "/" + d.bridge.unmatched + "/" + d.bridge.notNeeded).padStart(14)}  ${String(d.degradedLookups).padStart(4)}  ${String(d.searchCalls).padStart(6)}  ${String(d.multiLookupTurns).padStart(6)}  ${d.missNew}(${fmtCounts(d.missNewByStatus)})`;
  for (const d of report.daily) lines.push(row(d.day, d));
  lines.push(row("合计", report.totals));
  lines.push("");
  lines.push("【高频预匹配词与上下文抽样】（按频次降序，最多 15 个；抽样为触发轮正文，供人工判别误报）");
  if (report.prematchTerms.length === 0) {
    lines.push("(窗口内无预匹配触发)");
  } else {
    for (const t of report.prematchTerms.slice(0, 15)) {
      lines.push(`- ${t.term} ×${t.count}（最近 ${fmtTime(t.lastAt)}）：${t.sample || "(正文为空)"}`);
    }
  }
  lines.push("");
  lines.push(`【窗口内 slang_lookup 明细】（${report.lookups.length} 条）`);
  if (report.lookups.length === 0) {
    lines.push("(无)");
  } else {
    for (const l of report.lookups) {
      const args = l.args === null ? "?" : JSON.stringify(l.args);
      lines.push(
        `- ${fmtTime(l.at)} conv=${l.conversationId} [${l.matchLevel}${l.degraded ? "/降级" : ""}${l.bridge ? "/" + l.bridge : ""}] 入参=${args}`,
      );
      lines.push(`    ${l.header}`);
      if (l.hits.length > 0) lines.push(`    命中：${l.hits.join("、")}`);
    }
  }
  lines.push("");
  lines.push(`【窗口内 search 明细】（${report.searches.length} 条）`);
  if (report.searches.length === 0) {
    lines.push("(无)");
  } else {
    for (const s of report.searches) {
      lines.push(`- ${fmtTime(s.at)} conv=${s.conversationId} query=${JSON.stringify(s.query)}`);
    }
  }
  lines.push("");
  lines.push("【最近 sync 记录】（新 → 旧，最多 3 条）");
  if (report.syncRecent.length === 0) {
    lines.push("(无同步日志)");
  } else {
    for (const rec of report.syncRecent) lines.push(formatSyncLogLine(rec));
  }
  return lines.join("\n");
}