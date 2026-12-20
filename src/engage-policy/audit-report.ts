/**
 * Planner 决策审计的只读统计与 case 抽样（`scripts/planner.ts` 的纯函数半边）。
 *
 * 职责：把 `<PLANNER_LOG_DIR>/<YYYY-MM-DD>.jsonl` 里的 `decision` / `outcome` 两类记录读出来，
 *  - `--report`：总览（模式分布 / planner 通过率 / 拒绝率 / 降级率 / 放行后开口率 / silent_allow / 异常轮 failed_round /
 *    裁判耗时 P50·P95 / 首包时延 TTFT P50·P95 / token）+ 按天明细 + 按群明细（主要人格、Top 拒绝 / 降级原因）；
 *  - `--cases <skip|allow|fallback|silent_allow|failed_round|all>`：按时间倒序抽具体拍，展示判决、耗时、模型、客观场感、本拍群友原话、
 *    Planner reason / 焦点与关联的 outcome（异常轮单独成类，不混进 silent_allow）。
 * 跨午夜关联：outcome 按 `beatId` 在整个多天窗口内关联 decision（前一天 23:59 放行、次日 00:00 回报也能对上）。
 *
 * 红线：严格只读——只用 `readFileSync` / `openSync`+`readSync` / `existsSync`，不写任何文件、不碰 `fish.db`；目录不存在 / 坏行安全降级并附 `warnings`；
 * 日文件按固定大小分块流式按行解析（不整文件读入内存、不一次性 split 全量行）；
 * 切日统一走本地时区 `localDay()`（与 chatlog / usage / 审计写入一致）。输出是给宿主运维看的中文报表，不进模型 prompt。
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { localDay } from "../records/usage.ts";
import { formatPlannerAuditTime } from "./audit-log.ts";
import type { PlannerAuditMode, PlannerAuditRecord, PlannerDecisionRecord, PlannerOutcomeRecord } from "./audit-log.ts";

export const PLANNER_REPORT_DEFAULT_DAYS = 7;
export const PLANNER_REPORT_MAX_DAYS = 30;
export const PLANNER_CASES_DEFAULT_DAYS = 3;
export const PLANNER_CASES_DEFAULT_LIMIT = 20;
export const PLANNER_CASES_MAX_LIMIT = 100;
export const PLANNER_CASE_KINDS = ["skip", "allow", "fallback", "silent_allow", "failed_round", "all"] as const;
export type PlannerCaseKind = (typeof PLANNER_CASE_KINDS)[number];
export const PLANNER_AUDIT_MODES: readonly PlannerAuditMode[] = ["planner", "guide", "guide_fallback", "off"];
/** 按群明细里 Top 拒绝 / 降级原因的条数。 */
export const PLANNER_TOP_REASONS = 3;
/** 报表里原因列的展示截断（码点）。 */
const REASON_DISPLAY_MAX = 40;
/** 日文件流式读取的块大小（字节）：内存占用与文件大小无关，只保留当前未完结的半行。 */
export const PLANNER_READ_CHUNK_BYTES = 64 * 1024;

export interface PlannerAuditLoad {
  /** 窗口内全部记录（decision + outcome），按 ts 升序。 */
  readonly records: readonly PlannerAuditRecord[];
  /** 实际读到的日文件（`YYYY-MM-DD`，升序）。 */
  readonly files: readonly string[];
  readonly warnings: readonly string[];
}

export interface PlannerLatency {
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

/** 一组拍的可聚合指标（总览 / 按天 / 按群共用同一形状）。 */
export interface PlannerAggregate {
  /** 总拍数（decision 记录数）。 */
  readonly beats: number;
  readonly modes: Readonly<Record<PlannerAuditMode, number>>;
  /** `mode === "planner"` 的拍数（通过率的分母）。 */
  readonly plannerBeats: number;
  /** planner 判 reply 的放行拍数。 */
  readonly plannerAllow: number;
  /** plannerAllow / plannerBeats（百分数，分母 0 为 null）。 */
  readonly plannerAllowRate: number | null;
  readonly skip: number;
  /** skip / beats。 */
  readonly skipRate: number | null;
  /** `mode === "guide_fallback"` 的拍数。 */
  readonly fallback: number;
  /** fallback / (planner + guide_fallback)。 */
  readonly fallbackRate: number | null;
  readonly allow: number;
  /** 放行拍中已关联到 outcome 的数量。 */
  readonly allowWithOutcome: number;
  /** 放行后主鱼实际开口（正常结束的轮里 outcome.spokeCount > 0）。 */
  readonly spoke: number;
  /** 放行却沉默（正常结束的轮里 outcome.spokeCount === 0）；异常轮不计入。 */
  readonly silentAllow: number;
  /** 异常轮：outcome.status 为 error（模型报错 / 轮前异常）或 aborted（被中止），不论是否开口；不计入 silent_allow 与开口率分母。 */
  readonly failedRound: number;
  /** 放行后尚无 outcome 记录（在途 / 未落盘）。 */
  readonly pendingOutcome: number;
  /** spoke / allowWithOutcome（分母只含正常结束的轮）。 */
  readonly speakRate: number | null;
  /** 裁判耗时（毫秒）：只统计触碰裁判的拍（planner + guide_fallback），nearest-rank 分位。 */
  readonly latency: PlannerLatency;
  /** 裁判模型流首包时延 TTFT（毫秒）：只统计带 `ttftMs` 观测的拍，nearest-rank 分位。 */
  readonly ttft: PlannerLatency;
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  /** model → 拍数。 */
  readonly models: Readonly<Record<string, number>>;
  /** planner 判 skip 的 reason 原文 → 次数。 */
  readonly skipReasons: Readonly<Record<string, number>>;
  /** 降级原因（`planner_failed:<…>` 取冒号前前缀）→ 次数。 */
  readonly fallbackReasons: Readonly<Record<string, number>>;
}

export interface PlannerDayRow extends PlannerAggregate {
  readonly day: string;
}

export interface PlannerGroupRow extends PlannerAggregate {
  readonly chatKey: string;
  /** 主要人格（该群 decision 记录里出现最多的 `persona`；全部缺省为「(未知)」）。 */
  readonly persona: string;
}

export interface PlannerReport {
  readonly window: { readonly fromDay: string; readonly toDay: string; readonly days: number; readonly fromTs: number; readonly toTs: number };
  /** 群过滤（群号或 chatKey 原样），未过滤时省略。 */
  readonly group?: string;
  readonly dir?: string;
  readonly files: readonly string[];
  readonly warnings: readonly string[];
  readonly overview: PlannerAggregate;
  readonly days: readonly PlannerDayRow[];
  readonly groups: readonly PlannerGroupRow[];
}

export interface PlannerCase {
  readonly decision: PlannerDecisionRecord;
  readonly outcome?: PlannerOutcomeRecord;
}

// ───────────────────────── 读取 ─────────────────────────

/** 从今天往前共 days 个本地自然日的 `YYYY-MM-DD` 列表（升序，含今天）。 */
export function plannerWindowDays(now: number, days: number): string[] {
  const [ty, tm, td] = localDay(now).split("-").map(Number);
  const list: string[] = [];
  for (let i = days - 1; i >= 0; i--) list.push(localDay(new Date(ty!, tm! - 1, td! - i).getTime()));
  return list;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 最小形态校验：只认 `v === 1` 且关键字段类型正确的记录，其余按坏行跳过。 */
function parseAuditRecord(line: string): PlannerAuditRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed["v"] !== 1) return undefined;
  const kind = parsed["kind"];
  if (kind !== "decision" && kind !== "outcome") return undefined;
  if (typeof parsed["beatId"] !== "string" || typeof parsed["ts"] !== "number" || typeof parsed["chatKey"] !== "string") return undefined;
  if (kind === "decision") {
    const mode = parsed["mode"];
    const action = parsed["action"];
    if (mode !== "planner" && mode !== "guide" && mode !== "guide_fallback" && mode !== "off") return undefined;
    if (action !== "allow" && action !== "skip") return undefined;
    if (!isRecord(parsed["snapshot"])) return undefined;
    // off 模式精简省略 items（旧日志 / 其它模式恒为数组）；给了却不是数组按坏行跳过
    if (parsed["items"] !== undefined && !Array.isArray(parsed["items"])) return undefined;
    if (parsed["ttftMs"] !== undefined && typeof parsed["ttftMs"] !== "number") return undefined;
    return parsed as unknown as PlannerDecisionRecord;
  }
  if (typeof parsed["spokeCount"] !== "number") return undefined;
  const status = parsed["status"];
  if (status !== undefined && status !== "done" && status !== "error" && status !== "aborted") return undefined;
  return parsed as unknown as PlannerOutcomeRecord;
}

/**
 * 分块流式按行读 JSONL（严格只读）：固定 `PLANNER_READ_CHUNK_BYTES` 块 + `StringDecoder` 处理跨块的多字节字符，
 * 只保留当前未完结的半行，内存占用与文件大小无关。读失败抛错由调用方降级为 warning。
 */
function forEachJsonlLine(file: string, onLine: (line: string) => void): void {
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(PLANNER_READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    for (;;) {
      const bytes = readSync(fd, chunk, 0, chunk.length, null);
      if (bytes <= 0) break;
      pending += bytes === chunk.length ? decoder.write(chunk) : decoder.write(chunk.subarray(0, bytes));
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        onLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    pending += decoder.end();
    if (pending.length > 0) onLine(pending);
  } finally {
    closeSync(fd);
  }
}

/** 读窗口内全部日文件（严格只读）：目录不存在 / 文件读失败 / 坏行一律安全降级并附 warnings。 */
export function loadPlannerAuditRecords(dir: string, options: { readonly days?: number; readonly now?: number } = {}): PlannerAuditLoad {
  const now = options.now ?? Date.now();
  const days = options.days ?? PLANNER_REPORT_DEFAULT_DAYS;
  if (!existsSync(dir)) {
    return { records: [], files: [], warnings: [`日志目录不存在：${dir}（鱼尚未产生 Planner 审计日志）`] };
  }
  const records: PlannerAuditRecord[] = [];
  const files: string[] = [];
  const warnings: string[] = [];
  for (const day of plannerWindowDays(now, days)) {
    const file = join(dir, `${day}.jsonl`);
    if (!existsSync(file)) continue;
    let bad = 0;
    const before = records.length;
    try {
      forEachJsonlLine(file, (line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        const record = parseAuditRecord(trimmed);
        if (record === undefined) {
          bad += 1;
          return;
        }
        records.push(record);
      });
    } catch (err) {
      // 读到一半失败：丢弃本文件已入列的部分记录，按整文件读失败降级
      records.length = before;
      warnings.push(`${day}.jsonl 读取失败：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    files.push(day);
    if (bad > 0) warnings.push(`${day}.jsonl 有 ${bad} 行无法解析，已跳过`);
  }
  records.sort((a, b) => a.ts - b.ts);
  return { records, files, warnings };
}

/** `--group` 过滤：接受群号（`…:<群号>` 后缀匹配）或完整 chatKey；剥离 `#人格` 后缀；空过滤匹配一切。 */
export function matchesPlannerGroupFilter(chatKey: string, filter: string | undefined): boolean {
  const trimmed = filter?.trim() ?? "";
  if (!trimmed) return true;
  const hash = trimmed.lastIndexOf("#");
  const normalized = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  if (!normalized) return true;
  if (chatKey === normalized) return true;
  return !normalized.includes(":") && chatKey.endsWith(`:${normalized}`);
}

// ───────────────────────── 聚合 ─────────────────────────

function pct(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : (numerator / denominator) * 100;
}

/** nearest-rank 分位（p ∈ [0, 100]）：升序排序后取第 ceil(p% × n) 个；空集为 null。 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

function bump(table: Record<string, number>, key: string): void {
  table[key] = (table[key] ?? 0) + 1;
}

/** 降级原因归并：`planner_failed:<detail>` / `planner_aborted:<…>` / `planner_no_decision: …` 按冒号前前缀聚合。 */
function reasonKey(reason: string): string {
  const idx = reason.indexOf(":");
  return idx > 0 ? reason.slice(0, idx).trim() : reason;
}

function emptyAggregate(): PlannerAggregate {
  return {
    beats: 0,
    modes: { planner: 0, guide: 0, guide_fallback: 0, off: 0 },
    plannerBeats: 0,
    plannerAllow: 0,
    plannerAllowRate: null,
    skip: 0,
    skipRate: null,
    fallback: 0,
    fallbackRate: null,
    allow: 0,
    allowWithOutcome: 0,
    spoke: 0,
    silentAllow: 0,
    failedRound: 0,
    pendingOutcome: 0,
    speakRate: null,
    latency: { count: 0, p50: null, p95: null, max: null },
    ttft: { count: 0, p50: null, p95: null, max: null },
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    models: {},
    skipReasons: {},
    fallbackReasons: {},
  };
}

/** 对一组 decision 记录按 beatId 关联 outcome 后聚合。 */
export function aggregatePlannerDecisions(
  decisions: readonly PlannerDecisionRecord[],
  outcomeByBeat: ReadonlyMap<string, PlannerOutcomeRecord>,
): PlannerAggregate {
  const modes: Record<PlannerAuditMode, number> = { planner: 0, guide: 0, guide_fallback: 0, off: 0 };
  const models: Record<string, number> = {};
  const skipReasons: Record<string, number> = {};
  const fallbackReasons: Record<string, number> = {};
  const elapsed: number[] = [];
  const ttft: number[] = [];
  let plannerBeats = 0;
  let plannerAllow = 0;
  let skip = 0;
  let fallback = 0;
  let allow = 0;
  let allowWithOutcome = 0;
  let spoke = 0;
  let silentAllow = 0;
  let failedRound = 0;
  let pendingOutcome = 0;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  for (const d of decisions) {
    modes[d.mode] += 1;
    if (d.mode === "planner") {
      plannerBeats += 1;
      if (d.action === "allow") plannerAllow += 1;
    }
    if (d.action === "skip") {
      skip += 1;
      bump(skipReasons, d.reason);
    }
    if (d.mode === "guide_fallback") {
      fallback += 1;
      bump(fallbackReasons, reasonKey(d.reason));
    }
    if (d.action === "allow") {
      allow += 1;
      const outcome = outcomeByBeat.get(d.beatId);
      if (outcome === undefined) pendingOutcome += 1;
      else if (isFailedOutcome(outcome)) failedRound += 1;
      else {
        allowWithOutcome += 1;
        if (outcome.spokeCount > 0) spoke += 1;
        else silentAllow += 1;
      }
    }
    if (d.mode === "planner" || d.mode === "guide_fallback") elapsed.push(d.elapsedMs);
    if (typeof d.ttftMs === "number" && Number.isFinite(d.ttftMs)) ttft.push(d.ttftMs);
    if (d.usage !== undefined) {
      tokens.input += d.usage.input;
      tokens.output += d.usage.output;
      tokens.cacheRead += d.usage.cacheRead;
      tokens.cacheWrite += d.usage.cacheWrite;
    }
    if (d.model !== undefined) bump(models, d.model);
  }

  return {
    beats: decisions.length,
    modes,
    plannerBeats,
    plannerAllow,
    plannerAllowRate: pct(plannerAllow, plannerBeats),
    skip,
    skipRate: pct(skip, decisions.length),
    fallback,
    fallbackRate: pct(fallback, plannerBeats + fallback),
    allow,
    allowWithOutcome,
    spoke,
    silentAllow,
    failedRound,
    pendingOutcome,
    speakRate: pct(spoke, allowWithOutcome),
    latency: { count: elapsed.length, p50: percentile(elapsed, 50), p95: percentile(elapsed, 95), max: elapsed.length === 0 ? null : Math.max(...elapsed) },
    ttft: { count: ttft.length, p50: percentile(ttft, 50), p95: percentile(ttft, 95), max: ttft.length === 0 ? null : Math.max(...ttft) },
    tokens,
    models,
    skipReasons,
    fallbackReasons,
  };
}

/** 异常轮判定：outcome 带非 `done` 的 `status`（模型报错 / 轮前异常 / 被中止）；缺省（旧日志）视为正常结束。 */
export function isFailedOutcome(outcome: PlannerOutcomeRecord): boolean {
  return outcome.status !== undefined && outcome.status !== "done";
}

/** outcome 按 beatId 建索引（同 beatId 多条时保最后一条）。 */
export function indexOutcomes(records: readonly PlannerAuditRecord[]): Map<string, PlannerOutcomeRecord> {
  const map = new Map<string, PlannerOutcomeRecord>();
  for (const r of records) if (r.kind === "outcome") map.set(r.beatId, r);
  return map;
}

function topReasons(table: Readonly<Record<string, number>>, limit = PLANNER_TOP_REASONS): string {
  const entries = Object.entries(table).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return "—";
  return entries.slice(0, limit).map(([reason, n]) => `${truncate(reason, REASON_DISPLAY_MAX)} ×${n}`).join("；");
}

function mainPersona(decisions: readonly PlannerDecisionRecord[]): string {
  const counts: Record<string, number> = {};
  for (const d of decisions) if (d.persona !== undefined && d.persona.length > 0) bump(counts, d.persona);
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return top === undefined ? "(未知)" : top[0];
}

/** 构建报表：窗口内 decision 记录（可按群过滤）→ 总览 + 按天 + 按群；outcome 全量参与关联，不受群过滤影响（beatId 本身按群唯一）。 */
export function buildPlannerReport(
  load: PlannerAuditLoad,
  options: { readonly days: number; readonly now: number; readonly group?: string; readonly dir?: string },
): PlannerReport {
  const days = options.days;
  const windowDays = plannerWindowDays(options.now, days);
  const outcomeByBeat = indexOutcomes(load.records);
  const decisions = load.records.filter(
    (r): r is PlannerDecisionRecord => r.kind === "decision" && matchesPlannerGroupFilter(r.chatKey, options.group),
  );
  const byDay = new Map<string, PlannerDecisionRecord[]>();
  const byGroup = new Map<string, PlannerDecisionRecord[]>();
  const push = (table: Map<string, PlannerDecisionRecord[]>, key: string, d: PlannerDecisionRecord): void => {
    const list = table.get(key);
    if (list) list.push(d);
    else table.set(key, [d]);
  };
  for (const d of decisions) {
    push(byDay, localDay(d.ts), d);
    push(byGroup, d.chatKey, d);
  }
  const dayRows: PlannerDayRow[] = windowDays
    .filter((day) => byDay.has(day))
    .map((day) => ({ day, ...aggregatePlannerDecisions(byDay.get(day)!, outcomeByBeat) }));
  const groupRows: PlannerGroupRow[] = [...byGroup.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([chatKey, list]) => ({ chatKey, persona: mainPersona(list), ...aggregatePlannerDecisions(list, outcomeByBeat) }));
  const [ty, tm, td] = windowDays[0]!.split("-").map(Number);
  return {
    window: { fromDay: windowDays[0]!, toDay: windowDays[windowDays.length - 1]!, days, fromTs: new Date(ty!, tm! - 1, td!).getTime(), toTs: options.now },
    ...(options.group !== undefined && options.group.trim().length > 0 ? { group: options.group.trim() } : {}),
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    files: load.files,
    warnings: load.warnings,
    overview: aggregatePlannerDecisions(decisions, outcomeByBeat),
    days: dayRows,
    groups: groupRows,
  };
}

// ───────────────────────── 文本渲染 ─────────────────────────

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

function fmtRate(rate: number | null): string {
  return rate === null ? "—" : `${rate.toFixed(1)}%`;
}

function fmtMs(value: number | null): string {
  return value === null ? "—" : `${value}ms`;
}

function fmtModes(modes: Readonly<Record<PlannerAuditMode, number>>): string {
  return PLANNER_AUDIT_MODES.map((m) => `${m} ${modes[m]}`).join(" / ");
}

function fmtTokens(tokens: PlannerAggregate["tokens"]): string {
  return `输入 ${tokens.input} / 输出 ${tokens.output} / cacheRead ${tokens.cacheRead}`;
}

function fmtModels(models: Readonly<Record<string, number>>): string {
  const entries = Object.entries(models).sort((a, b) => b[1] - a[1]);
  return entries.length === 0 ? "—" : entries.map(([m, n]) => `${m} ×${n}`).join("；");
}

export function formatPlannerReport(report: PlannerReport): string {
  const lines: string[] = [];
  const scope = report.group !== undefined ? `；群过滤：${report.group}` : "";
  lines.push(`Planner 决策审计（近 ${report.window.days} 天：${report.window.fromDay} ~ ${report.window.toDay}，本地时区切日${scope}）`);
  if (report.dir !== undefined) lines.push(`日志目录：${report.dir}；日文件 ${report.files.length} 个${report.files.length > 0 ? `（${report.files.join(", ")}）` : ""}`);
  for (const w of report.warnings) lines.push(`告警：${w}`);

  const o = report.overview;
  lines.push("");
  lines.push("## 总览");
  lines.push("| 指标 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 总拍数 | ${o.beats} |`);
  lines.push(`| 模式分布 | ${fmtModes(o.modes)} |`);
  lines.push(`| planner 通过 | ${o.plannerAllow} / ${o.plannerBeats}（${fmtRate(o.plannerAllowRate)}） |`);
  lines.push(`| 拒绝 | ${o.skip} / ${o.beats}（${fmtRate(o.skipRate)}） |`);
  lines.push(`| 降级 | ${o.fallback}（guide_fallback / (planner + guide_fallback) = ${fmtRate(o.fallbackRate)}） |`);
  lines.push(`| 放行后开口 | ${o.spoke} / ${o.allowWithOutcome} 已回报（${fmtRate(o.speakRate)}）；放行却沉默 silent_allow ${o.silentAllow}；异常轮 failed_round ${o.failedRound}；未回报 ${o.pendingOutcome}（放行共 ${o.allow}） |`);
  lines.push(`| 裁判耗时 | P50 ${fmtMs(o.latency.p50)} / P95 ${fmtMs(o.latency.p95)} / 最大 ${fmtMs(o.latency.max)}（${o.latency.count} 拍） |`);
  lines.push(`| TTFT | P50 ${fmtMs(o.ttft.p50)} / P95 ${fmtMs(o.ttft.p95)} / 最大 ${fmtMs(o.ttft.max)}（${o.ttft.count} 拍） |`);
  lines.push(`| token | ${fmtTokens(o.tokens)}（cacheWrite ${o.tokens.cacheWrite}） |`);
  lines.push(`| 模型 | ${fmtModels(o.models)} |`);

  lines.push("");
  lines.push("## 按天明细");
  if (report.days.length === 0) {
    lines.push("（窗口内无记录）");
  } else {
    lines.push("| 日期 | 拍数 | planner 通过 | 拒绝 | 降级 | guide | off | 开口 | silent_allow | failed_round | 未回报 | P50 | P95 | TTFT P50 / P95 | in / out / cacheRead |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const d of report.days) {
      lines.push(`| ${d.day} | ${d.beats} | ${d.plannerAllow} / ${d.plannerBeats}（${fmtRate(d.plannerAllowRate)}） | ${d.skip}（${fmtRate(d.skipRate)}） | ${d.fallback}（${fmtRate(d.fallbackRate)}） | ${d.modes.guide} | ${d.modes.off} | ${d.spoke} / ${d.allowWithOutcome} | ${d.silentAllow} | ${d.failedRound} | ${d.pendingOutcome} | ${fmtMs(d.latency.p50)} | ${fmtMs(d.latency.p95)} | ${fmtMs(d.ttft.p50)} / ${fmtMs(d.ttft.p95)} | ${d.tokens.input} / ${d.tokens.output} / ${d.tokens.cacheRead} |`);
    }
  }

  lines.push("");
  lines.push("## 按群明细");
  if (report.groups.length === 0) {
    lines.push("（窗口内无记录）");
  } else {
    lines.push("| 群 | 主要人格 | 拍数 | planner 通过率 | 拒绝率 | 降级率 | 开口率 | silent_allow | failed_round | 模式分布 | Top 拒绝原因 | Top 降级原因 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const g of report.groups) {
      lines.push(`| ${g.chatKey} | ${g.persona} | ${g.beats} | ${fmtRate(g.plannerAllowRate)}（${g.plannerAllow}/${g.plannerBeats}） | ${fmtRate(g.skipRate)}（${g.skip}） | ${fmtRate(g.fallbackRate)}（${g.fallback}） | ${fmtRate(g.speakRate)}（${g.spoke}/${g.allowWithOutcome}） | ${g.silentAllow} | ${g.failedRound} | ${fmtModes(g.modes)} | ${topReasons(g.skipReasons)} | ${topReasons(g.fallbackReasons)} |`);
    }
  }
  return lines.join("\n");
}

// ───────────────────────── case 抽样 ─────────────────────────

function caseMatches(d: PlannerDecisionRecord, kind: Exclude<PlannerCaseKind, "all">, outcome: PlannerOutcomeRecord | undefined): boolean {
  switch (kind) {
    case "skip":
      return d.action === "skip";
    case "allow":
      return d.action === "allow" && d.mode === "planner";
    case "fallback":
      return d.mode === "guide_fallback";
    case "silent_allow":
      // 真正的「放行却沉默」：异常轮（报错 / 中止）单独成类，不混进来
      return d.action === "allow" && outcome !== undefined && !isFailedOutcome(outcome) && outcome.spokeCount === 0;
    case "failed_round":
      return d.action === "allow" && outcome !== undefined && isFailedOutcome(outcome);
  }
}

/** 按类型抽 case（时间倒序），`--limit` 默认 20 上限 100；outcome 在整个窗口内按 beatId 关联（跨午夜无碍）。 */
export function selectPlannerCases(
  load: PlannerAuditLoad,
  kind: PlannerCaseKind,
  options: { readonly limit?: number; readonly group?: string } = {},
): PlannerCase[] {
  const limit = Math.min(PLANNER_CASES_MAX_LIMIT, Math.max(1, options.limit ?? PLANNER_CASES_DEFAULT_LIMIT));
  const outcomeByBeat = indexOutcomes(load.records);
  const cases: PlannerCase[] = [];
  for (const r of load.records) {
    if (r.kind !== "decision") continue;
    if (!matchesPlannerGroupFilter(r.chatKey, options.group)) continue;
    const outcome = outcomeByBeat.get(r.beatId);
    if (kind !== "all" && !caseMatches(r, kind, outcome)) continue;
    cases.push({ decision: r, ...(outcome !== undefined ? { outcome } : {}) });
  }
  cases.sort((a, b) => b.decision.ts - a.decision.ts);
  return cases.slice(0, limit);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function fmtOutcome(outcome: PlannerOutcomeRecord | undefined, action: PlannerDecisionRecord["action"]): string {
  if (action === "skip") return "未触发(skip)";
  if (outcome === undefined) return "未回报（放行后尚无 outcome 记录：可能在途、零出口未回报或尚未落盘）";
  if (isFailedOutcome(outcome)) {
    return `异常轮(${outcome.status}，${outcome.spokeCount}次)${outcome.spokeCount > 0 && outcome.firstSpoken !== undefined ? `: ${oneLine(outcome.firstSpoken)}` : ""}（${formatPlannerAuditTime(outcome.ts)}）`;
  }
  if (outcome.spokeCount === 0) return "主鱼沉默(0次)";
  return `主鱼已开口(${outcome.spokeCount}次)${outcome.firstSpoken !== undefined ? `: ${oneLine(outcome.firstSpoken)}` : ""}（${formatPlannerAuditTime(outcome.ts)}）`;
}

export function formatPlannerCases(cases: readonly PlannerCase[], kind: PlannerCaseKind = "all"): string {
  if (cases.length === 0) return `没有符合条件的 case（${kind}）`;
  const lines: string[] = [`Planner case 抽样（${kind}，共 ${cases.length} 条，时间倒序）`];
  for (const [i, c] of cases.entries()) {
    const d = c.decision;
    const s = d.snapshot;
    const since = s.msSinceLastBotSpeak === undefined ? "本进程尚无发言记录" : `${Math.round(s.msSinceLastBotSpeak / 60_000)} 分钟前`;
    const tokens = d.usage !== undefined ? ` | tokens in ${d.usage.input} / out ${d.usage.output} / cacheRead ${d.usage.cacheRead}` : "";
    // off 模式精简省略 items（旧日志 / 其它模式恒为数组）
    const items = d.items ?? [];
    lines.push("");
    lines.push(
      `[${i + 1}] ${d.at} | ${d.chatKey}${d.persona !== undefined ? ` (人格: ${d.persona})` : ""} | 判决: ${d.action} [${d.mode}] | 耗时 ${d.elapsedMs}ms${d.ttftMs !== undefined ? ` | TTFT ${d.ttftMs}ms` : ""}${d.model !== undefined ? ` | 模型=${d.model}` : " | 模型=—"}${tokens}`,
    );
    const soloTag = (s.soloExchangeTurns ?? 0) > 0 ? ` | 1v1:${s.soloExchangeTurns}轮` : "";
    lines.push(
      `  客观场感: 近10分钟 鱼${s.botSpeaksInWindow}/群友${s.peerMsgsInWindow} (占${s.botSharePercent}%) | 距上次发言: ${since} | 连续未开口 ${s.consecutiveQuietBeats} 拍 | 上次发言后群友 ${s.peerMsgsSinceLastBotSpeak} 条${soloTag} | 本拍 ${d.items !== undefined ? `${items.length} 条` : "(off 精简)"} / 近期 ${d.recentCount} 条`,
    );
    if (items.length === 0) lines.push("  群友原话: (无)");
    else {
      lines.push("  群友原话:");
      for (const item of items) {
        lines.push(`    ${item.messageId !== undefined ? `[m:${item.messageId}] ` : "- "}${item.nickname || item.userId}: ${oneLine(item.text)}`);
      }
    }
    lines.push(`  Planner reason: ${oneLine(d.reason)}`);
    if (d.action === "allow") {
      const focus = [d.targetMsgId !== undefined ? `[m:${d.targetMsgId}]` : undefined, d.angle !== undefined ? `angle: ${oneLine(d.angle)}` : undefined].filter(Boolean);
      if (focus.length > 0) lines.push(`  焦点: ${focus.join(" | ")}`);
    }
    lines.push(`  结果: ${fmtOutcome(c.outcome, d.action)}`);
  }
  return lines.join("\n");
}

// ───────────────────────── CLI 参数 ─────────────────────────

export interface PlannerCliArgs {
  readonly mode: "report" | "cases" | "help";
  /** 窗口天数（1–30）；report 默认 7，cases 默认 3。 */
  readonly days?: number;
  readonly group?: string;
  readonly dir?: string;
  readonly json?: boolean;
  readonly cases?: PlannerCaseKind;
  /** case 条数上限（1–100，默认 20），仅 cases 模式。 */
  readonly limit?: number;
}

/** 解析 CLI 参数：非法值直接抛错（调用方转成退出码 1），`--help` 短路。 */
export function parsePlannerCliArgs(args: readonly string[]): PlannerCliArgs {
  let mode: "report" | "cases" | "help" | undefined;
  let cases: PlannerCaseKind | undefined;
  let days: number | undefined;
  let group: string | undefined;
  let dir: string | undefined;
  let limit: number | undefined;
  let json = false;
  const seen = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = (): string => {
      const raw = inline !== undefined ? inline : args[i + 1];
      if (raw === undefined || raw.length === 0) throw new Error(`参数 ${flag} 缺少值`);
      if (inline === undefined) i += 1;
      return raw;
    };
    if (seen.has(flag) && flag !== "--json") throw new Error(`参数重复：${flag}`);
    switch (flag) {
      case "--help":
      case "-h":
        return { mode: "help" };
      case "--report":
        if (mode !== undefined) throw new Error("--report 与 --cases 互斥，一次只能执行一个");
        mode = "report";
        break;
      case "--cases": {
        if (mode !== undefined) throw new Error("--report 与 --cases 互斥，一次只能执行一个");
        const raw = takeValue();
        if (!(PLANNER_CASE_KINDS as readonly string[]).includes(raw)) {
          throw new Error(`--cases 只能是 ${PLANNER_CASE_KINDS.join("|")}，收到：${raw}`);
        }
        mode = "cases";
        cases = raw as PlannerCaseKind;
        break;
      }
      case "--days": {
        const raw = takeValue();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > PLANNER_REPORT_MAX_DAYS) throw new Error(`--days 需要 1–${PLANNER_REPORT_MAX_DAYS} 的整数，收到：${raw}`);
        days = n;
        break;
      }
      case "--group":
        group = takeValue().trim();
        break;
      case "--dir":
        dir = takeValue();
        break;
      case "--limit": {
        const raw = takeValue();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > PLANNER_CASES_MAX_LIMIT) throw new Error(`--limit 需要 1–${PLANNER_CASES_MAX_LIMIT} 的整数，收到：${raw}`);
        limit = n;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
    seen.add(flag);
  }

  if (mode === undefined) mode = "report";
  const scope = {
    ...(group !== undefined && group.length > 0 ? { group } : {}),
    ...(dir !== undefined ? { dir } : {}),
    json,
  };
  if (mode === "report") {
    return { mode, days: days ?? PLANNER_REPORT_DEFAULT_DAYS, ...scope };
  }
  return { mode, cases: cases!, days: days ?? PLANNER_CASES_DEFAULT_DAYS, limit: limit ?? PLANNER_CASES_DEFAULT_LIMIT, ...scope };
}
