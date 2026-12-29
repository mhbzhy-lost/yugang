/**
 * 鱼缸开支测算（固化脚本，2026-12-24）。
 *
 * 双源只读采集：
 * - 主鱼对话：`<dataDir>/fish.db` 的 `entries` 表，逐条 assistant 消息的 `usage` 精确到 `provider/model`；
 * - 辅助模块 + 对账：`<dataDir>/usage/<day>/usage.jsonl`（`src/records/usage.ts` 的增量账）。
 *
 * 不变量：
 * - 全程只读：fish.db 以 `DatabaseSync(path, { readOnly: true })` 打开，绝不写入任何数据文件；
 *   绝不读取 `config/auth.json` 与 `.env`（单价只来自内置表 / `--prices` / `config/models.json` 的 `cost`）；
 * - 零外部 npm 依赖，仅 Node 内置模块；路径基准唯一从 `../src/paths.ts` 导入；
 * - 入口 `isMain` 守卫，核心函数全部导出供 `test/cost-script.test.ts` 直接单测。
 *
 * 用法：
 *   node scripts/cost.ts                       # 近 7 天
 *   node scripts/cost.ts --month 2026-12
 *   node scripts/cost.ts --from 2026-12-20 --to 2026-12-22T12:00 --hourly
 *   node scripts/cost.ts --commits abc1234..def5678
 *   node scripts/cost.ts --around 2026-12-21T10:00 --window-hours 48
 *   node scripts/cost.ts --split abc1234,2026-12-22,def5678 --daily
 *   node scripts/cost.ts --chat qq:group:659976571 --json
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_HOME, MODELS_CONFIG_PATH, REPO_ROOT } from "../src/paths.ts";
import { dbHasTables, openFishDbReadOnly, querySessionDocs } from "../src/records/fish-db-readonly.ts";

// ---------------------------------------------------------------------------
// 核心数据结构
// ---------------------------------------------------------------------------

/** 单价（每百万 tokens）。 */
export interface PriceEntry {
  input: number;
  cacheRead: number;
  output: number;
  currency: "CNY" | "USD";
}

export interface TokenAgg {
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  totalTokens: number;
}

/** 一次已计价的调用（主鱼一条 assistant 消息，或 usage.jsonl 的一行辅助用量）。 */
export interface PricedCall extends TokenAgg {
  at: number;
  source: "main" | "aux";
  /** 主鱼：`provider/model`；辅助：计价模型。 */
  model: string;
  /** 辅助模块名（主鱼为空串）。 */
  module: string;
  cny: number;
  usd: number;
}

export interface CostFigures {
  cny: number;
  usd: number;
}

export interface ModelRow extends TokenAgg, CostFigures {
  model: string;
  hitRate: number;
  share: number;
  perCallCny: number;
}

export interface AuxRow extends TokenAgg, CostFigures {
  module: string;
  pricedModel: string;
  hitRate: number;
  share: number;
}

export interface StageRow extends CostFigures {
  name: string;
  fromMs: number;
  toMs: number;
  hours: number;
  days: number;
  perDayCny: number;
  perHourCny: number;
  calls: number;
  hitRate: number;
  perCallCny: number;
  dominantModel: string;
  mainShare: number;
}

export interface BucketRow extends CostFigures, TokenAgg {
  key: string;
  hitRate: number;
}

export interface Reconciliation {
  fishDbTokens: number;
  usageJsonlTokens: number;
  /** 吻合率（0–100）；两侧皆 0 记 100，仅一侧为 0 记 0。 */
  matchRate: number;
}

export interface CliOptions {
  fromMs: number;
  toMs: number;
  windowExplicit: boolean;
  around?: string;
  aroundMs?: number;
  split: string[];
  splitMs: number[];
  windowHours: number;
  chat?: string;
  daily: boolean;
  hourly: boolean;
  usdRate: number;
  pricesPath?: string;
  json: boolean;
  dataDir: string;
  help: boolean;
}

export interface CostReport {
  fromMs: number;
  toMs: number;
  hours: number;
  days: number;
  generatedAt: number;
  usdRate: number;
  total: CostFigures;
  perDayCny: number;
  perHourCny: number;
  main: CostFigures & { calls: number };
  aux: CostFigures & { calls: number };
  mainShare: number;
  reconciliation: Reconciliation;
  chatFilter?: string;
  chatFilterSource: "fish.chats" | "unavailable";
  stages: StageRow[];
  models: ModelRow[];
  auxModules: AuxRow[];
  daily: BucketRow[];
  hourly: BucketRow[];
  unpricedModels: string[];
  warnings: string[];
  priceOverrides: string[];
}

export class CostCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CostCliError";
  }
}

// ---------------------------------------------------------------------------
// 单价表
// ---------------------------------------------------------------------------

export const DEFAULT_USD_RATE = 7.1;
const CNY = "CNY" as const;
const USD = "USD" as const;

function price(input: number, cacheRead: number, output: number, currency: "CNY" | "USD"): PriceEntry {
  return { input, cacheRead, output, currency };
}

/** 内置默认单价（每百万 tokens），键为裸模型名或 `*` 通配前缀。 */
export const DEFAULT_PRICES: Readonly<Record<string, PriceEntry>> = {
  "gemini-helium": price(1.5, 0.075, 7.5, USD),
  "gemini-4-hydrogen": price(1.5, 0.075, 7.5, USD),
  "glm-5.4": price(8, 2, 28, CNY),
  "glm-5.3": price(8, 2, 28, CNY),
  "glm-5.3-flash": price(0.8, 0.23, 2.8, CNY),
  "glm-5.3-flashx": price(2, 0.57, 7, CNY),
  "qwen4-max": price(10, 0.5, 30, CNY),
  "qwen3.8-flash": price(0.8, 0.1, 2.7, CNY),
  "deepseek-v4.1-flash*": price(0.3, 0.006, 1.2, USD),
  "deepseek-flash": price(0.3, 0.006, 1.2, USD),
  "text-embedding-v4": price(0.5, 0, 0, CNY),
  embedding: price(0.5, 0, 0, CNY),
  "magnitude-local/*": price(0, 0, 0, CNY),
  "local": price(0, 0, 0, CNY),
  "local:*": price(0, 0, 0, CNY),
};

export type PriceSource = "custom" | "builtin" | "models.json";
export type ResolvedPrice = { price: PriceEntry; source: PriceSource } | { price: undefined; source: "none" };

/** 辅助模块 → 默认计价模型。 */
export const AUX_PRICED_MODEL: Readonly<Record<string, string>> = {
  planner: "deepseek-v4.1-flash",
  router: "deepseek-v4.1-flash",
  worker: "deepseek-v4.1-flash",
  "meme-suggest": "deepseek-v4.1-flash",
  embedding: "text-embedding-v4",
  slang: "deepseek-v4.1-flash",
  eh: "local",
  coding: "glm-5.4",
  default: "deepseek-v4.1-flash",
};

function keyMatches(key: string, candidate: string): boolean {
  if (key.endsWith("*")) return candidate.startsWith(key.slice(0, -1));
  return key === candidate;
}

function candidatesOf(modelKey: string): string[] {
  // `a/b/c` → [`a/b/c`, `b/c`, `c`]：逐层剥 provider 前缀，兼容 `provider/org/model` 形态。
  const parts = modelKey.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join("/"));
  return out;
}

function lookupInTable(table: Readonly<Record<string, PriceEntry>>, modelKey: string): PriceEntry | undefined {
  const candidates = candidatesOf(modelKey);
  for (const candidate of candidates) {
    for (const [key, entry] of Object.entries(table)) {
      if (keyMatches(key, candidate)) return entry;
    }
  }
  return undefined;
}

/** `config/models.json` 的 `models[].cost`（USD / 百万 tokens，字段缺省为 0）铺平成裸模型名 → 单价。 */
export function pricesFromModelsConfig(config: unknown): Record<string, PriceEntry> {
  const out: Record<string, PriceEntry> = {};
  const providers = (config as { providers?: unknown } | undefined)?.providers;
  if (providers === null || typeof providers !== "object") return out;
  for (const provider of Object.values(providers as Record<string, unknown>)) {
    const models = (provider as { models?: unknown } | undefined)?.models;
    if (!Array.isArray(models)) continue;
    for (const model of models as Array<{ id?: unknown; cost?: unknown }>) {
      if (typeof model?.id !== "string" || model.cost === null || typeof model.cost !== "object") continue;
      const cost = model.cost as { input?: unknown; output?: unknown; cacheRead?: unknown };
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      const entry = price(num(cost.input), num(cost.cacheRead), num(cost.output), USD);
      if (entry.input === 0 && entry.cacheRead === 0 && entry.output === 0) continue;
      out[model.id] = entry;
    }
  }
  return out;
}

/**
 * 单价匹配：用户 `--prices`（完整 `provider/model` 或裸 `model`，精确 / `*` 前缀）→ 内置表 → `models.json` 非零 cost → 未命中。
 */
export function resolvePrice(modelKey: string, tables: { custom?: Record<string, PriceEntry>; modelsConfig?: Record<string, PriceEntry> } = {}): ResolvedPrice {
  const custom = tables.custom ? lookupInTable(tables.custom, modelKey) : undefined;
  if (custom) return { price: custom, source: "custom" };
  const builtin = lookupInTable(DEFAULT_PRICES, modelKey);
  if (builtin) return { price: builtin, source: "builtin" };
  const fromConfig = tables.modelsConfig ? lookupInTable(tables.modelsConfig, modelKey) : undefined;
  if (fromConfig) return { price: fromConfig, source: "models.json" };
  return { price: undefined, source: "none" };
}

export function readPricesOverride(path: string): Record<string, PriceEntry> {
  if (!existsSync(path)) throw new CostCliError(`单价覆盖文件不存在：${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CostCliError(`单价覆盖文件不是合法 JSON：${path}（${error instanceof Error ? error.message : String(error)}）`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CostCliError(`单价覆盖文件须为对象：${path}`);
  }
  const out: Record<string, PriceEntry> = {};
  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
    const entry = raw as { input?: unknown; cacheRead?: unknown; output?: unknown; currency?: unknown } | null;
    const input = num(entry?.input);
    const cacheRead = num(entry?.cacheRead);
    const output = num(entry?.output);
    if (input === undefined || cacheRead === undefined || output === undefined) {
      throw new CostCliError(`单价覆盖文件 ${path} 的 "${key}" 缺少非负数字 input / cacheRead / output`);
    }
    const currency = entry?.currency ?? "CNY";
    if (currency !== "CNY" && currency !== "USD") {
      throw new CostCliError(`单价覆盖文件 ${path} 的 "${key}" currency 只能是 CNY 或 USD`);
    }
    out[key] = price(input, cacheRead, output, currency);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 时间 / 格式化工具
// ---------------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

function validDateParts(y: number, m: number, d: number, hh: number, mm: number, ss: number): boolean {
  if (m < 1 || m > 12 || hh > 23 || mm > 59 || ss > 59) return false;
  const date = new Date(y, m - 1, d, hh, mm, ss);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

/** `YYYY-MM-DD`（本地 00:00:00.000）或 `YYYY-MM-DD[THH:MM[:SS]]`（本地精确时间）→ epoch ms。 */
export function parseDateTime(input: string): number {
  const text = input.trim();
  const dt = DATE_TIME_RE.exec(text);
  if (dt) {
    const [y, m, d, hh, mm, ss] = dt.slice(1).map((v) => Number(v ?? 0));
    if (!validDateParts(y!, m!, d!, hh!, mm!, ss!)) throw new CostCliError(`无效时间：${input}`);
    return new Date(y!, m! - 1, d!, hh!, mm!, ss!).getTime();
  }
  const d = DATE_RE.exec(text);
  if (d) {
    const [y, m, dd] = d.slice(1).map(Number);
    if (!validDateParts(y!, m!, dd!, 0, 0, 0)) throw new CostCliError(`无效日期：${input}`);
    return new Date(y!, m! - 1, dd!).getTime();
  }
  throw new CostCliError(`无法识别的日期 / 时间：${input}（支持 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM）`);
}

/** `--to` 的日期形态按本地 23:59:59.999。 */
export function parseDateTimeEnd(input: string): number {
  return DATE_RE.test(input.trim()) ? parseDateTime(input) + 86_399_999 : parseDateTime(input);
}

export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatShort(ms: number): string {
  return formatDateTime(ms).slice(5);
}

/** 本地日 `YYYY-MM-DD`（与 `src/records/usage.ts` 的 localDay 同口径）。 */
export function localDayOf(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localHourKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${localDayOf(ms)} ${pad(d.getHours())}:00`;
}

function* localDaysBetween(fromMs: number, toMs: number): Generator<string> {
  const start = new Date(fromMs);
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const end = new Date(toMs);
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
  while (cursor.getTime() <= last) {
    yield localDayOf(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
  }
}

const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtNum = (n: number, digits = 2) => n.toFixed(digits);
const fmtMoney = (n: number) => (Math.abs(n) > 0 && Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2));
const fmtPct = (n: number) => `${(n * 100).toFixed(1)}%`;
const pad2 = (n: number) => String(n).padStart(2, "0");

function formatDuration(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const d = Math.floor(totalMinutes / 1440);
  const h = Math.floor((totalMinutes % 1440) / 60);
  const m = totalMinutes % 60;
  if (d > 0) return `${d}天${h}小时`;
  if (h > 0) return `${h}小时${pad2(m)}分`;
  return `${m}分`;
}

// ---------------------------------------------------------------------------
// Git commit 时间
// ---------------------------------------------------------------------------

export type GitRunner = (args: string[]) => string;

/** 默认 git 执行器：按顺序尝试 `git1` / `git`（cwd = REPO_ROOT）。 */
export function defaultGitRunner(cwd: string = REPO_ROOT): (ref: string) => { at: number; hash: string; subject: string } {
  const candidates = ["git1", "git"];
  let binary: string | undefined;
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      binary = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        binary = candidate;
        break;
      }
    }
  }
  if (binary === undefined) {
    return (ref) => {
      throw new CostCliError(`容器内无 git，请在宿主机用 \`git show -s --format=%ci ${ref}\` 换算为 \`YYYY-MM-DDTHH:MM\` 后传入`);
    };
  }
  return (ref) => {
    let stdout: string;
    try {
      stdout = execFileSync(binary, ["show", "-s", "--format=%ct%x09%h%x09%s", ref], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.toString().trim();
      throw new CostCliError(`解析 git ref 失败：${ref}${stderr ? `（${stderr}）` : ""}`);
    }
    const [ct, hash, subject] = stdout.trim().split("\t");
    const seconds = Number(ct);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new CostCliError(`git ref ${ref} 未返回有效提交时间`);
    return { at: seconds * 1000, hash: hash ?? "", subject: subject ?? "" };
  };
}

const LOOKS_LIKE_DATE = (text: string) => DATE_RE.test(text) || DATE_TIME_RE.test(text);

/** 节点（git ref、`YYYY-MM-DD[THH:MM]` 或 `label@YYYY-MM-DD[THH:MM]`）→ epoch ms。 */
export function resolveNodeTime(node: string, gitAt: (ref: string) => { at: number }): number {
  const text = node.trim();
  const atIdx = text.indexOf("@");
  if (atIdx > 0) {
    const rhs = text.slice(atIdx + 1).trim();
    if (LOOKS_LIKE_DATE(rhs)) return parseDateTime(rhs);
  }
  return LOOKS_LIKE_DATE(text) ? parseDateTime(text) : gitAt(text).at;
}

// ---------------------------------------------------------------------------
// CLI 参数解析
// ---------------------------------------------------------------------------

export const HELP_TEXT = `鱼缸开支测算（只读 fish.db + usage.jsonl）

用法：node scripts/cost.ts [选项]

时间范围（四选一，缺省近 7 天）：
  --from <YYYY-MM-DD|YYYY-MM-DDTHH:MM>   起始（日期按本地 00:00:00.000）
  --to <YYYY-MM-DD|YYYY-MM-DDTHH:MM>     结束（日期按本地 23:59:59.999）
  --days <N>                             含今天的近 N 个自然日（缺省 7）
  --month <YYYY-MM>                      整月（月末与当前时间取较小者）
  --commits <ref1>..<ref2>               按提交时间（<ref2> 省略表示到现在）
节点分段对比（可与时间范围组合）：
  --around <ref>                         以节点切 Before / After；未指定范围时取前后各 --window-hours 小时
  --split <n1,n2,...>                    多节点切成多个连续阶段
  --window-hours <H>                     --around 的窗口小时数（缺省 48）
过滤与展示：
  --chat <chatKey>                       只统计指定会话（如 qq:group:659976571）
  --daily / --no-daily                   按天明细（跨度 > 1 天且未传 --hourly 时默认开启）
  --hourly                               按小时明细
  --usd-rate <rate>                      美元兑人民币汇率（缺省 7.1）
  --prices <path>                        自定义单价 JSON 覆盖文件
  --json                                 输出结构化 JSON
  --data-dir <path>                      覆盖数据目录（缺省 DATA_HOME）
  --help, -h                             显示本帮助`;

export interface ParseContext {
  now?: Date;
  dataDir?: string;
  gitAt?: (ref: string) => { at: number };
}

export function parseCliArgs(argv: readonly string[], ctx: ParseContext = {}): CliOptions {
  const now = ctx.now ?? new Date();
  const git = ctx.gitAt ?? defaultGitRunner();

  const raw = new Map<string, string[]>();
  const flags = new Set<string>();
  const VALUE_OPTS = new Set([
    "from", "to", "days", "month", "commits", "around", "split", "window-hours", "chat", "usd-rate", "prices", "data-dir",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-") || arg === "-") throw new CostCliError(`无法识别的参数：${arg}`);
    if (arg === "-h") {
      flags.add("help");
      continue;
    }
    if (!arg.startsWith("--")) throw new CostCliError(`未知参数：${arg}（用 --help 查看用法）`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === "h" || name === "help") {
      flags.add("help");
      continue;
    }
    if (VALUE_OPTS.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined || value === "" || (!inline && value.startsWith("--"))) {
        throw new CostCliError(`--${name} 需要一个值`);
      }
      const list = raw.get(name) ?? [];
      list.push(value);
      raw.set(name, list);
      continue;
    }
    if (name === "daily" || name === "no-daily" || name === "hourly" || name === "json") {
      flags.add(name);
      continue;
    }
    throw new CostCliError(`未知参数：${arg}（用 --help 查看用法）`);
  }

  const one = (name: string): string | undefined => {
    const list = raw.get(name);
    if (list === undefined) return undefined;
    if (list.length > 1) throw new CostCliError(`--${name} 只能传一次`);
    return list[0];
  };

  const opts: CliOptions = {
    fromMs: 0,
    toMs: 0,
    windowExplicit: false,
    split: [],
    splitMs: [],
    windowHours: 48,
    daily: false,
    hourly: flags.has("hourly"),
    usdRate: DEFAULT_USD_RATE,
    json: flags.has("json"),
    dataDir: ctx.dataDir ?? DATA_HOME,
    help: flags.has("help"),
  };
  if (opts.help) return opts;

  if (flags.has("daily") && flags.has("no-daily")) throw new CostCliError("--daily 与 --no-daily 不能同时传");

  const from = one("from");
  const to = one("to");
  const days = one("days");
  const month = one("month");
  const commits = one("commits");
  const rangeChoices = [from, to, days, month, commits].filter((v) => v !== undefined).length;
  if (rangeChoices > 1 && !(rangeChoices === 2 && from !== undefined && to !== undefined)) {
    throw new CostCliError("--from/--to、--days、--month、--commits 只能四选一");
  }
  if ((from === undefined) !== (to === undefined)) {
    throw new CostCliError("--from 与 --to 必须成对出现");
  }

  if (from !== undefined && to !== undefined) {
    opts.fromMs = parseDateTime(from);
    opts.toMs = parseDateTimeEnd(to);
    opts.windowExplicit = true;
  } else if (days !== undefined) {
    if (!/^\d+$/.test(days) || Number(days) < 1) throw new CostCliError(`--days 须为正整数：${days}`);
    const n = Number(days);
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    opts.fromMs = startOfToday - (n - 1) * 86_400_000;
    opts.toMs = now.getTime();
    opts.windowExplicit = true;
  } else if (month !== undefined) {
    const m = MONTH_RE.exec(month);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new CostCliError(`--month 须为 YYYY-MM：${month}`);
    opts.fromMs = new Date(Number(m[1]), Number(m[2]) - 1, 1).getTime();
    opts.toMs = Math.min(new Date(Number(m[1]), Number(m[2]), 1).getTime() - 1, now.getTime());
    opts.windowExplicit = true;
  } else if (commits !== undefined) {
    const [ref1, ref2, ...rest] = commits.split("..");
    if (!ref1 || rest.length > 0) throw new CostCliError(`--commits 须为 <ref1>..<ref2>：${commits}`);
    opts.fromMs = resolveNodeTime(ref1, git);
    opts.toMs = ref2 ? resolveNodeTime(ref2, git) : now.getTime();
    opts.windowExplicit = true;
  } else {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    opts.fromMs = startOfToday - 6 * 86_400_000;
    opts.toMs = now.getTime();
  }

  const around = one("around");
  const split = one("split");
  if (around !== undefined && split !== undefined) throw new CostCliError("--around 与 --split 不能同时传");
  if (around !== undefined) {
    opts.around = around.trim();
    opts.aroundMs = resolveNodeTime(around, git);
  }
  if (split !== undefined) {
    opts.split = split.split(",").map((s) => s.trim()).filter(Boolean);
    if (opts.split.length === 0) throw new CostCliError("--split 需要至少一个节点");
    opts.splitMs = opts.split.map((node) => resolveNodeTime(node, git));
    for (let i = 1; i < opts.splitMs.length; i++) {
      if (opts.splitMs[i]! <= opts.splitMs[i - 1]!) throw new CostCliError(`--split 节点须按时间升序：${split}`);
    }
  }
  const windowHours = one("window-hours");
  if (windowHours !== undefined) {
    const h = Number(windowHours);
    if (!Number.isFinite(h) || h <= 0) throw new CostCliError(`--window-hours 须为正数：${windowHours}`);
    opts.windowHours = h;
  }
  if (!opts.windowExplicit && opts.aroundMs !== undefined) {
    const half = opts.windowHours * 3_600_000;
    opts.fromMs = opts.aroundMs - half;
    opts.toMs = opts.aroundMs + half;
  }

  if (opts.fromMs >= opts.toMs) {
    throw new CostCliError(`时间范围起止倒置或为空：${formatDateTime(opts.fromMs)} → ${formatDateTime(opts.toMs)}`);
  }

  opts.chat = one("chat");
  const usdRate = one("usd-rate");
  if (usdRate !== undefined) {
    const r = Number(usdRate);
    if (!Number.isFinite(r) || r <= 0) throw new CostCliError(`--usd-rate 须为正数：${usdRate}`);
    opts.usdRate = r;
  }
  opts.pricesPath = one("prices");

  const spanDays = (opts.toMs - opts.fromMs) / 86_400_000;
  opts.daily = flags.has("daily") || (!flags.has("no-daily") && !opts.hourly && spanDays > 1);
  return opts;
}

// ---------------------------------------------------------------------------
// 阶段切分
// ---------------------------------------------------------------------------

export interface Stage {
  name: string;
  fromMs: number;
  toMs: number;
}

/** `--around` / `--split` → 连续阶段（覆盖完整 `[fromMs, toMs]`，各段 `[from, to)` 仅末段闭合）；无节点时返回单个整段。 */
export function buildStages(opts: Pick<CliOptions, "fromMs" | "toMs" | "around" | "aroundMs" | "split" | "splitMs">): Stage[] {
  const { fromMs, toMs } = opts;
  if (opts.aroundMs !== undefined && opts.around !== undefined) {
    const at = opts.aroundMs;
    return [
      { name: `Before ${opts.around}`, fromMs, toMs: Math.max(fromMs, Math.min(at, toMs)) },
      { name: `After ${opts.around}`, fromMs: Math.max(fromMs, Math.min(at, toMs)), toMs },
    ];
  }
  if (opts.splitMs.length > 0) {
    const nodes = opts.splitMs
      .map((at, i) => ({ at, label: opts.split[i] ?? String(i) }))
      .filter((node) => node.at > fromMs && node.at < toMs);
    const stages: Stage[] = [];
    let cursor = fromMs;
    nodes.forEach((node, i) => {
      stages.push({ name: `阶段${i + 1}（至 ${node.label}）`, fromMs: cursor, toMs: node.at });
      cursor = node.at;
    });
    stages.push({ name: `阶段${nodes.length + 1}`, fromMs: cursor, toMs });
    return stages;
  }
  return [{ name: "全程", fromMs, toMs }];
}

// ---------------------------------------------------------------------------
// 数据采集
// ---------------------------------------------------------------------------

function emptyAgg(): TokenAgg {
  return { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 };
}

function addAgg(target: TokenAgg, src: TokenAgg): void {
  target.calls += src.calls;
  target.input += src.input;
  target.cacheRead += src.cacheRead;
  target.cacheWrite += src.cacheWrite;
  target.output += src.output;
  target.totalTokens += src.totalTokens;
}

function hitRateOf(input: number, cacheRead: number): number {
  const denom = input + cacheRead;
  return denom > 0 ? cacheRead / denom : 0;
}

function costOf(agg: TokenAgg, entry: PriceEntry): CostFigures {
  const total =
    (agg.input * entry.input + agg.cacheRead * entry.cacheRead + agg.cacheWrite * 0 + agg.output * entry.output) / 1_000_000;
  return entry.currency === "USD" ? { cny: 0, usd: total } : { cny: total, usd: 0 };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** 从 `entries.record` 中抽出窗口内的主鱼 assistant 用量（精确到 `provider/model`）。 */
export function extractAssistantUsage(record: unknown): Array<{ at: number; model: string; usage: TokenAgg }> {
  const rec = record as { model?: unknown; timestamp?: unknown } | null;
  if (!rec || !Array.isArray(rec.model)) return [];
  const out: Array<{ at: number; model: string; usage: TokenAgg }> = [];
  for (const raw of rec.model as unknown[]) {
    const msg = raw as { role?: unknown; usage?: unknown; timestamp?: unknown; provider?: unknown; model?: unknown } | null;
    if (!msg || msg.role !== "assistant" || msg.usage === null || typeof msg.usage !== "object") continue;
    const usage = msg.usage as Record<string, unknown>;
    const agg: TokenAgg = {
      calls: 1,
      input: num(usage.input),
      cacheRead: num(usage.cacheRead),
      cacheWrite: num(usage.cacheWrite),
      output: num(usage.output),
      totalTokens: num(usage.totalTokens) || num(usage.input) + num(usage.cacheRead) + num(usage.output),
    };
    const provider = typeof msg.provider === "string" ? msg.provider : "";
    const model = typeof msg.model === "string" ? msg.model : "";
    const ts = Number(msg.timestamp ?? rec.timestamp ?? 0);
    out.push({ at: Number.isFinite(ts) ? ts : 0, model: provider ? `${provider}/${model}` : model, usage: agg });
  }
  return out;
}

export interface ConversationMapping {
  /** conversationId → mappingKey（`chatKey` 或 `chatKey#人格`）。 */
  byId: Map<number, string>;
}

/** 会话级 `fish.chats` 文档（`chats: { mappingKey → conversationId }`）→ 反向映射；缺表返回空。 */
export function readChatMapping(db: ReturnType<typeof openFishDbReadOnly>): ConversationMapping {
  const byId = new Map<number, string>();
  if (!dbHasTables(db, ["documents", "document_revisions"])) return { byId };
  for (const doc of querySessionDocs(db, "fish.chats", 0)) {
    const chats = (doc.value as { chats?: unknown } | undefined)?.chats;
    if (chats === null || typeof chats !== "object") continue;
    for (const [mappingKey, id] of Object.entries(chats as Record<string, unknown>)) {
      if (typeof id === "number") byId.set(id, mappingKey);
    }
  }
  return { byId };
}

function mappingMatches(mappingKey: string, chat: string): boolean {
  return mappingKey === chat || mappingKey.startsWith(`${chat}#`);
}

export interface FishDbResult {
  calls: Array<{ at: number; model: string; usage: TokenAgg }>;
  chatSource: "fish.chats" | "unavailable";
  warnings: string[];
}

/** 只读读取 `fish.db` 的主鱼用量；库缺失 / 缺表降级为空并附告警。 */
export function readFishDbUsage(dbPath: string, fromMs: number, toMs: number, chat?: string): FishDbResult {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    return { calls: [], chatSource: "unavailable", warnings: [`fish.db 不存在：${dbPath}，主鱼对话按 0 计`] };
  }
  const db = openFishDbReadOnly(dbPath);
  try {
    if (!dbHasTables(db, ["entries"])) {
      return { calls: [], chatSource: "unavailable", warnings: [`fish.db 缺少 entries 表：${dbPath}，主鱼对话按 0 计`] };
    }
    let allowed: Set<number> | undefined;
    let chatSource: "fish.chats" | "unavailable" = "unavailable";
    if (chat !== undefined) {
      const { byId } = readChatMapping(db);
      allowed = new Set();
      for (const [id, mappingKey] of byId) if (mappingMatches(mappingKey, chat)) allowed.add(id);
      if (allowed.size === 0) {
        warnings.push(`fish.chats 映射中未找到会话 ${chat}：主鱼部分按 0 计（usage.jsonl 侧仍按 chat 过滤）`);
      } else {
        chatSource = "fish.chats";
      }
    }
    const DAY = 86_400_000;
    const rows = db
      .prepare("SELECT id, conversation_id, record FROM entries WHERE json_extract(record, '$.model[0].timestamp') >= ? AND json_extract(record, '$.model[0].timestamp') <= ? ORDER BY id ASC")
      .iterate(fromMs - DAY, toMs + DAY) as Iterable<{ conversation_id: number; record: string }>;
    const calls: FishDbResult["calls"] = [];
    for (const row of rows) {
      if (allowed !== undefined && !allowed.has(row.conversation_id)) continue;
      let record: unknown;
      try {
        record = JSON.parse(row.record);
      } catch {
        warnings.push(`entries#${row.id} record 非法 JSON，已跳过`);
        continue;
      }
      for (const call of extractAssistantUsage(record)) {
        if (call.at >= fromMs && call.at <= toMs) calls.push(call);
      }
    }
    return { calls, chatSource: chat === undefined ? "fish.chats" : chatSource, warnings };
  } finally {
    db.close();
  }
}

export interface UsageRecord {
  at: number;
  day: string;
  chat: string;
  conv?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}

/** 读 `[fromMs - 1d, toMs + 1d]` 覆盖的本地日目录，再按每行 `at` 精确过滤 `[fromMs, toMs]`；可按 chat 过滤。 */
export function readUsageJsonl(usageRoot: string, fromMs: number, toMs: number, chat?: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const day of localDaysBetween(fromMs - 86_400_000, toMs + 86_400_000)) {
    const file = join(usageRoot, day, "usage.jsonl");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const text = line.trim();
      if (!text) continue;
      let rec: UsageRecord;
      try {
        rec = JSON.parse(text) as UsageRecord;
      } catch {
        continue;
      }
      if (typeof rec.at !== "number" || rec.at < fromMs || rec.at > toMs) continue;
      if (chat !== undefined && rec.chat !== chat) continue;
      out.push(rec);
    }
  }
  return out;
}

/** 主鱼行：非 `system:*` 桶且 conv 非 `system:*` / `subagent:*` / `coding*` / `router` / `worker`。 */
export function isMainUsageRow(rec: UsageRecord): boolean {
  const conv = rec.conv ?? "";
  return (
    !rec.chat.startsWith("system:") &&
    !conv.startsWith("system:") &&
    !conv.startsWith("subagent:") &&
    !conv.startsWith("coding") &&
    conv !== "router" &&
    conv !== "worker"
  );
}

export interface AuxClass {
  module: string;
  pricedModel: string;
}

/** 辅助模块归类并映射默认计价模型。 */
export function classifyAux(rec: UsageRecord): AuxClass {
  const conv = rec.conv ?? "";
  if (conv === "system:planner") return { module: "planner", pricedModel: AUX_PRICED_MODEL.planner! };
  if (conv === "router") return { module: "router", pricedModel: AUX_PRICED_MODEL.router! };
  if (conv === "worker" || conv.startsWith("subagent:worker")) return { module: "worker", pricedModel: AUX_PRICED_MODEL.worker! };
  if (conv === "system:meme-suggest") return { module: "meme-suggest", pricedModel: AUX_PRICED_MODEL["meme-suggest"]! };
  if (rec.chat.includes("-embed") || conv.includes("-embed")) return { module: "embedding", pricedModel: AUX_PRICED_MODEL.embedding! };
  if (rec.chat === "system:slang") return { module: "slang", pricedModel: AUX_PRICED_MODEL.slang! };
  if (conv.startsWith("subagent:eh")) return { module: "subagent:eh", pricedModel: "local" };
  if (conv.startsWith("coding") || conv.startsWith("subagent:coding")) return { module: "coding", pricedModel: AUX_PRICED_MODEL.coding! };
  if (conv.startsWith("subagent:")) {
    const parts = conv.split(":");
    // `subagent:research#<id>` → `subagent:research`（去掉 # 后缀的任务标签）
    const module = `subagent:${(parts[1] ?? "").split("#")[0] || conv}`;
    return { module, pricedModel: AUX_PRICED_MODEL.default! };
  }
  return { module: rec.chat.startsWith("system:") ? rec.chat : "aux:other", pricedModel: "" };
}

// ---------------------------------------------------------------------------
// 聚合
// ---------------------------------------------------------------------------

function aggOf(rec: UsageRecord): TokenAgg {
  return {
    calls: 1,
    input: rec.input,
    cacheRead: rec.cacheRead,
    cacheWrite: rec.cacheWrite,
    output: rec.output,
    totalTokens: rec.total || rec.input + rec.cacheRead + rec.output,
  };
}

function sumFigures(calls: readonly PricedCall[]): CostFigures {
  const total = { cny: 0, usd: 0 };
  for (const call of calls) {
    total.cny += call.cny;
    total.usd += call.usd;
  }
  return total;
}

function cnyOf(figures: CostFigures, rate: number): number {
  return figures.cny + figures.usd * rate;
}

function usdOf(figures: CostFigures, rate: number): number {
  return figures.usd + figures.cny / rate;
}

function aggregateRows<T extends string>(
  calls: readonly PricedCall[],
  keyOf: (call: PricedCall) => T,
): Array<{ key: T; agg: TokenAgg; figures: CostFigures; models: Map<string, number> }> {
  const map = new Map<T, { agg: TokenAgg; figures: CostFigures; models: Map<string, number> }>();
  for (const call of calls) {
    const key = keyOf(call);
    let row = map.get(key);
    if (!row) {
      row = { agg: emptyAgg(), figures: { cny: 0, usd: 0 }, models: new Map() };
      map.set(key, row);
    }
    addAgg(row.agg, call);
    row.figures.cny += call.cny;
    row.figures.usd += call.usd;
    row.models.set(call.model, (row.models.get(call.model) ?? 0) + 1);
  }
  return [...map.entries()].map(([key, row]) => ({ key, ...row }));
}

function bucketRows(calls: readonly PricedCall[], keyOf: (at: number) => string): BucketRow[] {
  const rows = aggregateRows(calls, (call) => keyOf(call.at));
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows.map((row) => ({
    key: row.key,
    ...row.agg,
    cny: row.figures.cny,
    usd: row.figures.usd,
    hitRate: hitRateOf(row.agg.input, row.agg.cacheRead),
  }));
}

export interface BuildContext {
  now?: Date;
  /** 测试注入：跳过 config/models.json 读取。 */
  modelsConfigPath?: string;
}

/** 组装完整报表（不含任何写操作）。 */
export function buildReport(opts: CliOptions, ctx: BuildContext = {}): CostReport {
  const now = ctx.now ?? new Date();
  const rate = opts.usdRate;
  const warnings: string[] = [];
  const custom = opts.pricesPath ? readPricesOverride(opts.pricesPath) : undefined;
  const modelsConfigPath = ctx.modelsConfigPath ?? MODELS_CONFIG_PATH;
  let modelsConfig: Record<string, PriceEntry> = {};
  if (existsSync(modelsConfigPath)) {
    try {
      modelsConfig = pricesFromModelsConfig(JSON.parse(readFileSync(modelsConfigPath, "utf8")));
    } catch (error) {
      warnings.push(`config/models.json 解析失败，忽略其 cost：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const fish = readFishDbUsage(join(opts.dataDir, "fish.db"), opts.fromMs, opts.toMs, opts.chat);
  warnings.push(...fish.warnings);
  const usage = readUsageJsonl(join(opts.dataDir, "usage"), opts.fromMs, opts.toMs, opts.chat);

  const priced: PricedCall[] = [];
  const unpriced = new Set<string>();
  const priceOverrides = new Set<string>();
  const push = (at: number, source: "main" | "aux", model: string, module: string, agg: TokenAgg) => {
    const resolved = resolvePrice(model, { custom, modelsConfig });
    if (!resolved.price) {
      unpriced.add(model);
      return;
    }
    if (resolved.source === "custom") priceOverrides.add(model);
    priced.push({ at, source, model, module, ...agg, ...costOf(agg, resolved.price) });
  };
  for (const call of fish.calls) push(call.at, "main", call.model, "", call.usage);

  let fishDbTokens = 0;
  for (const call of fish.calls) fishDbTokens += call.usage.totalTokens;
  let usageJsonlTokens = 0;
  for (const rec of usage) {
    if (isMainUsageRow(rec)) {
      usageJsonlTokens += aggOf(rec).totalTokens;
      continue;
    }
    const aux = classifyAux(rec);
    push(rec.at, "aux", aux.pricedModel, aux.module, aggOf(rec));
  }
  const denom = Math.max(fishDbTokens, usageJsonlTokens);
  const matchRate = denom === 0 ? 1 : Math.min(fishDbTokens, usageJsonlTokens) / denom;

  const mainCalls = priced.filter((c) => c.source === "main");
  const auxCalls = priced.filter((c) => c.source === "aux");
  const total = sumFigures(priced);
  const mainFigures = sumFigures(mainCalls);
  const auxFigures = sumFigures(auxCalls);
  const totalCny = cnyOf(total, rate);
  const hours = Math.max((opts.toMs - opts.fromMs) / 3_600_000, 1e-9);
  const days = hours / 24;

  const stagesRaw = buildStages(opts);
  const stages = stagesRaw.map((stage): StageRow => {
    // 半开区间 [fromMs, toMs)，仅末段闭合到 toMs：边界点只归入后一阶段，不重复计。
    const last = stage === stagesRaw[stagesRaw.length - 1];
    const inStage = priced.filter((c) => c.at >= stage.fromMs && (last ? c.at <= stage.toMs : c.at < stage.toMs));
    const stageFigures = sumFigures(inStage);
    const stageMain = inStage.filter((c) => c.source === "main");
    const agg = emptyAgg();
    for (const call of stageMain) addAgg(agg, call);
    const models = new Map<string, number>();
    for (const call of stageMain) models.set(call.model, (models.get(call.model) ?? 0) + 1);
    const dominant = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "—";
    const stageHours = Math.max((stage.toMs - stage.fromMs) / 3_600_000, 1e-9);
    const stageCny = cnyOf(stageFigures, rate);
    return {
      name: stage.name,
      fromMs: stage.fromMs,
      toMs: stage.toMs,
      hours: stageHours,
      days: stageHours / 24,
      cny: stageFigures.cny,
      usd: stageFigures.usd,
      perDayCny: stageCny / (stageHours / 24),
      perHourCny: stageCny / stageHours,
      calls: agg.calls,
      hitRate: hitRateOf(agg.input, agg.cacheRead),
      perCallCny: agg.calls > 0 ? cnyOf(sumFigures(stageMain), rate) / agg.calls : 0,
      dominantModel: dominant,
      mainShare: stageCny > 0 ? cnyOf(sumFigures(stageMain), rate) / stageCny : 0,
    };
  });

  const modelRows: ModelRow[] = aggregateRows(mainCalls, (c) => c.model)
    .map((row) => ({
      model: row.key,
      ...row.agg,
      cny: row.figures.cny,
      usd: row.figures.usd,
      hitRate: hitRateOf(row.agg.input, row.agg.cacheRead),
      share: totalCny > 0 ? cnyOf(row.figures, rate) / totalCny : 0,
      perCallCny: row.agg.calls > 0 ? cnyOf(row.figures, rate) / row.agg.calls : 0,
    }))
    .sort((a, b) => cnyOf(b, rate) - cnyOf(a, rate));
  const auxTotalCny = cnyOf(auxFigures, rate);
  const auxRows: AuxRow[] = aggregateRows(auxCalls, (c) => c.module)
    .map((row) => ({
      module: row.key,
      pricedModel: [...row.models.keys()].join(","),
      ...row.agg,
      cny: row.figures.cny,
      usd: row.figures.usd,
      hitRate: hitRateOf(row.agg.input, row.agg.cacheRead),
      share: auxTotalCny > 0 ? cnyOf(row.figures, rate) / auxTotalCny : 0,
    }))
    .sort((a, b) => cnyOf(b, rate) - cnyOf(a, rate));

  return {
    fromMs: opts.fromMs,
    toMs: opts.toMs,
    hours,
    days,
    generatedAt: now.getTime(),
    usdRate: rate,
    total: { cny: totalCny, usd: usdOf(total, rate) },
    perDayCny: totalCny / days,
    perHourCny: totalCny / hours,
    main: { ...mainFigures, cny: cnyOf(mainFigures, rate), usd: usdOf(mainFigures, rate), calls: mainCalls.length },
    aux: { ...auxFigures, cny: auxTotalCny, usd: usdOf(auxFigures, rate), calls: auxCalls.length },
    mainShare: totalCny > 0 ? cnyOf(mainFigures, rate) / totalCny : 0,
    reconciliation: { fishDbTokens, usageJsonlTokens, matchRate },
    chatFilter: opts.chat,
    chatFilterSource: fish.chatSource,
    stages,
    models: modelRows,
    auxModules: auxRows,
    daily: opts.daily ? bucketRows(priced, localDayOf) : [],
    hourly: opts.hourly ? bucketRows(priced, localHourKey) : [],
    unpricedModels: [...unpriced].sort(),
    warnings,
    priceOverrides: [...priceOverrides].sort(),
  };
}

// ---------------------------------------------------------------------------
// Markdown 格式化
// ---------------------------------------------------------------------------

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const money = (cny: number, usd: number) => `¥${fmtMoney(cny)} / $${fmtMoney(usd)}`;

export function formatMarkdown(report: CostReport): string {
  const rate = report.usdRate;
  const lines: string[] = [];
  lines.push(`# 鱼缸开支测算`);
  lines.push("");
  lines.push(table(
    ["项目", "数值"],
    [
      ["时间范围", `${formatDateTime(report.fromMs)} → ${formatDateTime(report.toMs)}`],
      ["时长", `${formatDuration(report.hours)}（${fmtNum(report.hours, 1)} 小时 / ${fmtNum(report.days, 2)} 天）`],
      ["总等效开销", `¥${fmtMoney(report.total.cny)} / $${fmtMoney(report.total.usd)}（汇率 ${rate}）`],
      ["日均 / 每小时", `¥${fmtMoney(report.perDayCny)} / ¥${fmtMoney(report.perHourCny)}`],
      ["主鱼 vs 辅助", report.total.cny > 0
        ? `主鱼 ${fmtPct(report.mainShare)}（${fmtInt(report.main.calls)} 次）｜辅助 ${fmtPct(1 - report.mainShare)}（${fmtInt(report.aux.calls)} 行）`
        : "（窗口内无已计价用量）"],
      ["对账吻合度", `${fmtNum(report.reconciliation.matchRate * 100, 1)}%（fish.db ${fmtInt(report.reconciliation.fishDbTokens)} vs usage.jsonl ${fmtInt(report.reconciliation.usageJsonlTokens)} tokens）`],
      ...(report.chatFilter ? [[`会话过滤`, `${report.chatFilter}（fish.db 侧：${report.chatFilterSource === "fish.chats" ? "按 fish.chats 映射" : "映射不可用，仅按 usage.jsonl 过滤"}）`]] : []),
    ],
  ));
  lines.push("");
  lines.push(`> 口径：主鱼按 fish.db 逐条 assistant 用量精确计价；辅助模块按 usage.jsonl 行映射默认模型计价；usage.jsonl 的主鱼行仅用于对账，不重复计入。cacheWrite 未单独计价。`);
  lines.push("");

  if (report.stages.length > 1) {
    lines.push("## 阶段对比");
    lines.push("");
    lines.push(table(
      ["阶段", "起止", "时长", "总开销", "日均", "每小时", "主调用", "命中率", "单次均价", "主导模型"],
      report.stages.map((s) => [
        s.name,
        `${formatShort(s.fromMs)} → ${formatShort(s.toMs)}`,
        formatDuration(s.hours),
        money(s.cny, s.usd),
        `¥${fmtMoney(s.perDayCny)}`,
        `¥${fmtMoney(s.perHourCny)}`,
        fmtInt(s.calls),
        fmtPct(s.hitRate),
        `¥${fmtMoney(s.perCallCny)}`,
        s.dominantModel,
      ]),
    ));
    lines.push("");
  }

  lines.push("## 按模型拆解（主鱼对话）");
  lines.push("");
  lines.push(table(
    ["模型", "调用", "未命中输入", "缓存命中", "输出", "命中率", "等效开销", "占比", "单次均价"],
    report.models.length === 0 ? [["（无数据）", ...Array(8).fill("—")]] : report.models.map((m) => [
      m.model,
      fmtInt(m.calls),
      fmtInt(m.input),
      fmtInt(m.cacheRead),
      fmtInt(m.output),
      fmtPct(m.hitRate),
      money(m.cny, m.usd),
      fmtPct(m.share),
      `¥${fmtMoney(m.perCallCny)}`,
    ]),
  ));
  lines.push("");

  if (report.auxModules.length > 0) {
    lines.push("## 辅助模块拆解");
    lines.push("");
    lines.push(table(
      ["模块", "计价模型", "调用", "未命中输入", "缓存命中", "输出", "命中率", "等效开销", "占比"],
      report.auxModules.map((a) => [
        a.module,
        a.pricedModel,
        fmtInt(a.calls),
        fmtInt(a.input),
        fmtInt(a.cacheRead),
        fmtInt(a.output),
        fmtPct(a.hitRate),
        money(a.cny, a.usd),
        fmtPct(a.share),
      ]),
    ));
    lines.push("");
  }

  const bucketSection = (title: string, rows: BucketRow[], label: string) => {
    lines.push(`## ${title}`);
    lines.push("");
    lines.push(table(
      [label, "调用", "未命中输入", "缓存命中", "输出", "命中率", "等效开销"],
      rows.length === 0 ? [["（无数据）", ...Array(6).fill("—")]] : rows.map((b) => [
        b.key,
        fmtInt(b.calls),
        fmtInt(b.input),
        fmtInt(b.cacheRead),
        fmtInt(b.output),
        fmtPct(b.hitRate),
        money(b.cny, b.usd),
      ]),
    ));
    lines.push("");
  };
  if (report.hourly.length > 0) bucketSection("按小时明细", report.hourly, "小时");
  else if (report.daily.length > 0) bucketSection("按天明细", report.daily, "日期");

  if (report.unpricedModels.length > 0) {
    lines.push("## ⚠ 未定价模型");
    lines.push("");
    lines.push("以下模型未在 `--prices` / 内置表 / `config/models.json` 命中单价，**未计入**总开销：");
    lines.push("");
    for (const model of report.unpricedModels) lines.push(`- \`${model}\``);
    lines.push("");
  }
  if (report.priceOverrides.length > 0) {
    lines.push(`单价覆盖生效（--prices）：${report.priceOverrides.map((m) => `\`${m}\``).join("、")}`);
    lines.push("");
  }
  if (report.warnings.length > 0) {
    lines.push("## 说明");
    lines.push("");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/** CLI 入口：返回退出码；`ctx` 供测试注入 dataDir / now / models.json 路径。 */
export function main(
  argv: readonly string[],
  io: { stdout: (s: string) => void; stderr: (s: string) => void } = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) },
  ctx: ParseContext & BuildContext = {},
): number {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv, ctx);
    if (opts.help) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    const report = buildReport(opts, ctx);
    io.stdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdown(report));
    return 0;
  } catch (error) {
    io.stderr(error instanceof CostCliError ? `错误：${error.message}` : `错误：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return 1;
  }
}

export const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
