/**
 * 人格 Lorebook（`prompt/personas/<名>/lore.md`）召回效果观测报表（严格只读）。
 *
 * 背景：轮内 `[人设参考]` 尾段是宿主按 `fish.recallPersonaLoreHint` 的结果拼进 user 消息的，
 * 哪些词条被召回、多久召一次、哪些词条从没触发过，散落在 fish.db 的 transcript 里，人工翻库
 * 既慢又容易手滑写库。这里把聚合抽成纯读取函数，供 `scripts/lore.ts --report` 与单测复用：
 * - fish.db 一律 `new DatabaseSync(path, { readOnly: true })` 打开，向量缓存只 `readFileSync`，
 *   库 / 缓存不存在或损坏都安全降级并附 `warnings`，绝不创建 / 写入 / 改 WAL；
 * - 切日统一走本地时区 `localDay()`，`days` 覆盖从今天往前共 N 个自然日（含今天）；
 * - 输出是给宿主运维看的中文报表（同 slang/report.ts 先例），不进模型 prompt。
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { listDbConversations } from "../fish/prompt-inspect.ts";
import { DEFAULT_PERSONA } from "../fish/types.ts";
import { textContentKey } from "../memory/vectors.ts";
import { localDay } from "../records/usage.ts";
import { loadPrompts } from "./index.ts";
import { PERSONA_LORE_PREFIX, buildPersonaLoreEmbedText, type PersonaLoreEntry } from "./lore.ts";

export const LORE_REPORT_DEFAULT_DAYS = 7;
export const LORE_REPORT_MAX_DAYS = 30;
/** 最近命中抽样上限（新 → 旧）。 */
export const LORE_REPORT_RECENT_HITS = 20;
/** 上下文抽样截断码点数。 */
const CONTEXT_SAMPLE_CHARS = 120;
/** 词条行：`- <entryId>：<body>`（entryId 可含全角冒号，故优先按已知词条 id 最长前缀匹配）。 */
const LORE_LINE_FALLBACK_RE = /^-\s+(.+?)：/;
/** `[人设参考]` 之前可能拼入的其它宿主尾段，抽样时剔除，只留群友 / 主人真正的正文。 */
const HOST_TAIL_BEFORE_LORE_RE = /\n\s*\n(?=\[(?:热梗参考|记忆参考)[^\]\n]*\])/;
const ENTRY_STAT_KEY_SEP = "\u0000";

export type LoreReportChatKind = "group" | "private" | "unknown";
const LORE_REPORT_CHAT_KINDS: readonly LoreReportChatKind[] = ["group", "private", "unknown"];

/** 无 fish.chats 映射的会话在报表里的归属桶（人格不可考，不参与 0 命中清单）。 */
export const LORE_REPORT_UNKNOWN_PERSONA = "(未映射人格)";

export interface LoreReportOptions {
  fishDbPath: string;
  promptRoot: string;
  vectorsPath: string;
  /** 窗口天数：1–30 的整数，默认 7（含今天）。 */
  days?: number;
  /** 仅统计该人格会话（词条底盘与向量覆盖仍盘点全部人格）。 */
  persona?: string;
  /** 报表基准时刻（默认 Date.now()，单测可注入）。 */
  now?: number;
}

export interface LoreInventoryEntry {
  readonly entry: PersonaLoreEntry;
  /** 与运行时向量缓存一致的键：`textContentKey("persona-lore", buildPersonaLoreEmbedText(entry))`。 */
  readonly key: string;
}

export interface LorePersonaInventory {
  readonly persona: string;
  readonly entries: readonly LoreInventoryEntry[];
}

export interface LoreVectorCacheFile {
  exists: boolean;
  modelId?: string;
  dimensions?: number;
  /** 文件里的 key 总数（含失效 / 孤儿 key）。 */
  cachedKeys: number;
  /** key → 有效向量（长度等于文件声明的 dimensions 且全为有限数）。 */
  vectors: ReadonlyMap<string, readonly number[]>;
  /** 文件里存在但向量无效（维度不符 / 非数字）的 key，升序。 */
  invalidKeys: readonly string[];
  warnings: readonly string[];
}

export interface LoreVectorCoveragePersona {
  totalEntries: number;
  coveredEntries: number;
  /** 无有效缓存向量的词条 id（从未预热、key 已随正文变更失效或向量无效），按 lore.md 声明顺序。 */
  uncoveredEntries: string[];
  /** 该人格词条在缓存文件里留有 key 但向量无效的键，升序。 */
  staleKeys: string[];
}

export interface LoreVectorCoverage {
  exists: boolean;
  modelId?: string;
  dimensions?: number;
  cachedKeys: number;
  totalEntries: number;
  coveredEntries: number;
  /** 文件里存在但已不对应任何当前词条有效向量的 key（旧版 lore.md 改了正文 / 删了词条 / 向量无效），升序。 */
  staleKeys: string[];
  byPersona: Record<string, LoreVectorCoveragePersona>;
}

export interface LoreReportDayStats {
  day: string;
  userRounds: number;
  /** user 消息含宿主 `[人设参考]` 尾段的轮数。 */
  hitRounds: number;
  /** `[人设参考]` 段内解析出的词条行总数。 */
  hitEntries: number;
}

export interface LorePersonaStats {
  persona: string;
  /** lore.md 词条数；0 表示该人格未配置 lore.md。 */
  loreEntries: number;
  userRounds: number;
  groupRounds: number;
  privateRounds: number;
  unknownRounds: number;
  hitRounds: number;
  hitEntries: number;
  /** 窗口内 0 命中的词条 id（仅对配置了 lore.md 且 userRounds > 0 的人格计算，其余为空数组）。 */
  zeroHitEntries: string[];
}

export interface LoreEntryStat {
  persona: string;
  entryId: string;
  count: number;
  lastAt: number;
  /** 最近一次命中时 `[人设参考]` 之前的用户正文（扁平化、剔除其它宿主尾段、截断 120 码点）。 */
  sample: string;
}

export interface LoreRecentHit {
  at: number;
  day: string;
  persona: string;
  kind: LoreReportChatKind;
  conversationId: number;
  entryIds: string[];
  sample: string;
}

export interface LoreReportTotals {
  userRounds: number;
  hitRounds: number;
  hitEntries: number;
  byKind: Record<LoreReportChatKind, { userRounds: number; hitRounds: number }>;
}

export interface PersonaLoreReport {
  generatedAt: number;
  days: number;
  persona?: string;
  window: { fromDay: string; toDay: string; sinceMs: number; untilMs: number };
  paths: { fishDb: string; promptRoot: string; vectors: string };
  /** 配置了 lore.md 的人格及词条底盘（含向量缓存键）。 */
  inventory: LorePersonaInventory[];
  vectors: LoreVectorCoverage;
  daily: LoreReportDayStats[];
  totals: LoreReportTotals;
  /** 词条底盘里的人格在前（按底盘顺序），窗口内出现过轮次的其它人格按名称排序在后。 */
  personas: LorePersonaStats[];
  /** 按命中次数降序的词条排行。 */
  topEntries: LoreEntryStat[];
  /** 最近命中抽样（按时间新 → 旧，最多 LORE_REPORT_RECENT_HITS 条）。 */
  recentHits: LoreRecentHit[];
  warnings: string[];
}

/** 与运行时向量缓存键严格一致：任何一侧改动都必须同步 `src/memory/vectors.ts` 的调用点。 */
export function loreEntryCacheKey(entry: PersonaLoreEntry): string {
  return textContentKey("persona-lore", buildPersonaLoreEmbedText(entry));
}

/** 与 `lore.ts` 的 `collapseSingleLine` 同构：渲染进 `[人设参考]` 的词条 id 是单行折叠后的。 */
function collapseLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** 盘点全部配置了 lore.md 的人格与词条（默认人格取 `prompts.personaLore`）；传 persona 时仅保留该人格。 */
export function loadPersonaLoreInventory(promptRoot: string, persona?: string): LorePersonaInventory[] {
  const prompts = loadPrompts(promptRoot);
  const books: { persona: string; entries?: readonly PersonaLoreEntry[] }[] = [
    { persona: DEFAULT_PERSONA, entries: prompts.personaLore },
    ...Object.entries(prompts.personas)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, book]) => ({ persona: name, entries: book.lore })),
  ];
  const inventory: LorePersonaInventory[] = [];
  for (const book of books) {
    if (!book.entries || book.entries.length === 0) continue;
    if (persona !== undefined && book.persona !== persona) continue;
    inventory.push({
      persona: book.persona,
      entries: book.entries.map((entry) => ({ entry, key: loreEntryCacheKey(entry) })),
    });
  }
  return inventory;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 兼容裸 `number[]`（运行时真实格式）与 `{ vec: number[] }` 包装两种缓存值。 */
function unwrapVec(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray((value as { vec?: unknown }).vec)) {
    return (value as { vec: unknown }).vec;
  }
  return undefined;
}

function isValidVec(vec: unknown, dimensions: number): vec is readonly number[] {
  return Array.isArray(vec) && vec.length === dimensions && vec.every((n) => typeof n === "number" && Number.isFinite(n));
}

/** 严格只读读取 persona-lore-vectors.json；不存在或损坏不抛错（`exists` / `warnings` 标记），绝不创建或改写。 */
export function readPersonaLoreVectorCache(vectorsPath: string): LoreVectorCacheFile {
  if (!existsSync(vectorsPath)) {
    return { exists: false, cachedKeys: 0, vectors: new Map(), invalidKeys: [], warnings: [] };
  }
  const empty = (warning: string): LoreVectorCacheFile => ({
    exists: true,
    cachedKeys: 0,
    vectors: new Map(),
    invalidKeys: [],
    warnings: [warning],
  });
  let raw: string;
  try {
    raw = readFileSync(vectorsPath, "utf8");
  } catch (err) {
    return empty(`向量缓存读取失败，按未覆盖处理：${vectorsPath}（${errMsg(err)}）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty(`向量缓存文件损坏（非 JSON），按未覆盖处理：${vectorsPath}`);
  }
  const file = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as {
    version?: unknown;
    modelId?: unknown;
    dimensions?: unknown;
    items?: unknown;
  };
  const dimensions = typeof file.dimensions === "number" && Number.isInteger(file.dimensions) && file.dimensions > 0
    ? file.dimensions
    : undefined;
  if (
    file.version !== 1
    || dimensions === undefined
    || typeof file.modelId !== "string"
    || !file.items
    || typeof file.items !== "object"
    || Array.isArray(file.items)
  ) {
    return empty(`向量缓存文件头无效（需 version=1 / modelId / dimensions / items），按未覆盖处理：${vectorsPath}`);
  }

  const vectors = new Map<string, readonly number[]>();
  const invalidKeys: string[] = [];
  for (const [key, value] of Object.entries(file.items as Record<string, unknown>)) {
    const vec = unwrapVec(value);
    if (isValidVec(vec, dimensions)) vectors.set(key, vec);
    else invalidKeys.push(key);
  }
  invalidKeys.sort();
  return {
    exists: true,
    modelId: file.modelId,
    dimensions,
    cachedKeys: vectors.size + invalidKeys.length,
    vectors,
    invalidKeys,
    warnings: [],
  };
}

/** 按 `textContentKey` 精确校验每条词条是否已有有效缓存向量，产出按人格与全局的覆盖统计。 */
export function buildPersonaLoreVectorCoverage(
  cache: LoreVectorCacheFile,
  inventory: readonly LorePersonaInventory[],
): LoreVectorCoverage {
  const invalidKeySet = new Set(cache.invalidKeys);
  const coveredKeys = new Set<string>();
  const byPersona: Record<string, LoreVectorCoveragePersona> = {};
  let totalEntries = 0;
  let coveredEntries = 0;
  for (const book of inventory) {
    const uncoveredEntries: string[] = [];
    const staleKeys: string[] = [];
    let covered = 0;
    for (const { entry, key } of book.entries) {
      totalEntries += 1;
      if (cache.vectors.has(key)) {
        covered += 1;
        coveredKeys.add(key);
        continue;
      }
      uncoveredEntries.push(entry.id);
      if (invalidKeySet.has(key)) staleKeys.push(key);
    }
    coveredEntries += covered;
    staleKeys.sort();
    byPersona[book.persona] = {
      totalEntries: book.entries.length,
      coveredEntries: covered,
      uncoveredEntries,
      staleKeys,
    };
  }
  // 全局 stale = 文件里存在但已不对应任何当前词条有效向量的 key（孤儿旧 key ∪ 向量无效 key）
  const staleKeys = [
    ...cache.invalidKeys,
    ...[...cache.vectors.keys()].filter((key) => !coveredKeys.has(key)),
  ].sort();
  return {
    exists: cache.exists,
    ...(cache.modelId !== undefined ? { modelId: cache.modelId } : {}),
    ...(cache.dimensions !== undefined ? { dimensions: cache.dimensions } : {}),
    cachedKeys: cache.cachedKeys,
    totalEntries,
    coveredEntries,
    staleKeys,
    byPersona,
  };
}

function emptyDay(day: string): LoreReportDayStats {
  return { day, userRounds: 0, hitRounds: 0, hitEntries: 0 };
}

function emptyPersona(persona: string, loreEntries: number): LorePersonaStats {
  return {
    persona,
    loreEntries,
    userRounds: 0,
    groupRounds: 0,
    privateRounds: 0,
    unknownRounds: 0,
    hitRounds: 0,
    hitEntries: 0,
    zeroHitEntries: [],
  };
}

function emptyTotals(): LoreReportTotals {
  return {
    userRounds: 0,
    hitRounds: 0,
    hitEntries: 0,
    byKind: {
      group: { userRounds: 0, hitRounds: 0 },
      private: { userRounds: 0, hitRounds: 0 },
      unknown: { userRounds: 0, hitRounds: 0 },
    },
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
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

/**
 * 截取宿主 `[人设参考]` 所在单段：必须位于段首（开头或空行之后；群友伪造的半角前缀已被
 * prompt-guard 中和成全角，不会落在这里），段尾在下一个空行处截断，防止吞入紧随其后的
 * `[记忆参考]` / `[身份锚点]` 等其它尾段。
 */
export function extractPersonaLoreSegment(text: string): { start: number; segment: string } | undefined {
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(PERSONA_LORE_PREFIX, from);
    if (idx < 0) return undefined;
    if (idx === 0 || /\n\s*\n$/.test(text.slice(0, idx))) {
      const rest = text.slice(idx);
      const segEnd = /\n\s*\n/.exec(rest);
      return { start: idx, segment: segEnd ? rest.slice(0, segEnd.index) : rest };
    }
    from = idx + PERSONA_LORE_PREFIX.length;
  }
  return undefined;
}

/** 解析 `[人设参考]` 段内每行 `- <entryId>：...`：已知词条 id 最长前缀匹配优先，否则按首个全角冒号回退。 */
export function parsePersonaLoreEntryIds(segment: string, knownIds: readonly string[] = []): string[] {
  const ids: string[] = [];
  for (const line of segment.split("\n").slice(1)) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("- ")) continue;
    let matched: string | undefined;
    for (const id of knownIds) {
      if (trimmed.startsWith(`- ${id}：`) && (matched === undefined || id.length > matched.length)) matched = id;
    }
    if (matched !== undefined) {
      ids.push(matched);
      continue;
    }
    const fallback = LORE_LINE_FALLBACK_RE.exec(trimmed);
    if (fallback && fallback[1]) ids.push(fallback[1].trim());
  }
  return ids;
}

interface ConversationMeta {
  /** `worker` 仅作排除标记，不进任何统计。 */
  kind: LoreReportChatKind | "worker";
  persona: string;
}

/** 复用只读 `listDbConversations` 建立 conversationId → { persona, kind }；`worker:*` 会话打标后由 collectFish 整体排除。 */
function buildConversationMeta(dbPath: string, warnings: string[]): Map<number, ConversationMeta> {
  const meta = new Map<number, ConversationMeta>();
  let listing: ReturnType<typeof listDbConversations>;
  try {
    listing = listDbConversations(dbPath);
  } catch (err) {
    warnings.push(`读取会话映射失败，全部会话按未映射处理：${dbPath}（${errMsg(err)}）`);
    return meta;
  }
  warnings.push(...listing.warnings);
  for (const conv of listing.conversations) {
    const kind: ConversationMeta["kind"] = conv.kind === "worker"
      ? "worker"
      : conv.kind === "group" || conv.kind === "private" ? conv.kind : "unknown";
    meta.set(conv.conversationId, {
      kind,
      persona: conv.persona ?? LORE_REPORT_UNKNOWN_PERSONA,
    });
  }
  return meta;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { name: string }
    | undefined;
  return row !== undefined;
}

function entryStatKey(persona: string, entryId: string): string {
  return `${persona}${ENTRY_STAT_KEY_SEP}${entryId}`;
}

interface CollectContext {
  sinceMs: number;
  untilMs: number;
  convMeta: ReadonlyMap<number, ConversationMeta>;
  dayStats: Map<string, LoreReportDayStats>;
  personaStats: Map<string, LorePersonaStats>;
  /** 人格 → 单行折叠后的词条 id（供段内行解析做最长前缀匹配）。 */
  knownIds: ReadonlyMap<string, readonly string[]>;
  entryStats: Map<string, LoreEntryStat>;
  hits: LoreRecentHit[];
  personaFilter?: string;
}

function collectFish(db: DatabaseSync, ctx: CollectContext): void {
  // JSON path 用参数绑定传入，避免 SQLite 把双引号字符串当标识符的语法坑（同 slang/report.ts）。
  const rows = db
    .prepare("SELECT id, conversation_id, record FROM entries WHERE json_extract(record, ?) >= ? ORDER BY id ASC")
    .all("$.model[0].timestamp", ctx.sinceMs) as { id: number; conversation_id: number; record: string }[];

  const UNMAPPED: ConversationMeta = { kind: "unknown", persona: LORE_REPORT_UNKNOWN_PERSONA };
  for (const row of rows) {
    const meta = ctx.convMeta.get(row.conversation_id) ?? UNMAPPED;
    if (meta.kind === "worker") continue;
    if (ctx.personaFilter !== undefined && meta.persona !== ctx.personaFilter) continue;

    let model: unknown;
    try {
      model = (JSON.parse(row.record) as { model?: unknown }).model;
    } catch {
      continue;
    }
    if (!Array.isArray(model)) continue;

    for (const msg of model) {
      if (!msg || typeof msg !== "object") continue;
      const m = msg as { role?: unknown; content?: unknown; timestamp?: unknown };
      if (m.role !== "user") continue;
      const at = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : ctx.sinceMs;
      if (at > ctx.untilMs) continue;
      const day = localDay(at);
      const dayStat = ctx.dayStats.get(day);
      if (!dayStat) continue;

      dayStat.userRounds += 1;
      let personaStat = ctx.personaStats.get(meta.persona);
      if (!personaStat) {
        personaStat = emptyPersona(meta.persona, 0);
        ctx.personaStats.set(meta.persona, personaStat);
      }
      personaStat.userRounds += 1;
      if (meta.kind === "group") personaStat.groupRounds += 1;
      else if (meta.kind === "private") personaStat.privateRounds += 1;
      else personaStat.unknownRounds += 1;
      const kind: LoreReportChatKind = meta.kind === "group" || meta.kind === "private" ? meta.kind : "unknown";

      const text = extractText(m.content);
      const found = extractPersonaLoreSegment(text);
      if (!found) continue;
      dayStat.hitRounds += 1;
      personaStat.hitRounds += 1;

      // 抽样只留 [人设参考] 之前的真正正文：剔除拼在它前面的 [热梗参考] / [记忆参考] 等宿主尾段
      const bodyBefore = text.slice(0, found.start);
      const tailIdx = HOST_TAIL_BEFORE_LORE_RE.exec(bodyBefore);
      const sample = truncateChars(flatten(tailIdx ? bodyBefore.slice(0, tailIdx.index) : bodyBefore), CONTEXT_SAMPLE_CHARS);

      const entryIds = parsePersonaLoreEntryIds(found.segment, ctx.knownIds.get(meta.persona) ?? []);
      for (const entryId of entryIds) {
        dayStat.hitEntries += 1;
        personaStat.hitEntries += 1;
        const key = entryStatKey(meta.persona, entryId);
        const prev = ctx.entryStats.get(key);
        if (!prev) {
          ctx.entryStats.set(key, { persona: meta.persona, entryId, count: 1, lastAt: at, sample });
        } else {
          prev.count += 1;
          if (at >= prev.lastAt) {
            prev.lastAt = at;
            prev.sample = sample;
          }
        }
      }
      ctx.hits.push({
        at,
        day,
        persona: meta.persona,
        kind,
        conversationId: row.conversation_id,
        entryIds,
        sample,
      });
    }
  }
}

/**
 * 生成人格 Lorebook 召回观测报表。fish.db 与向量缓存缺失 / 损坏均安全降级（附 warnings），
 * 全程只读不创建文件；`days` 必须是 1–30 的整数。
 */
export function buildPersonaLoreReport(options: LoreReportOptions): PersonaLoreReport {
  const warnings: string[] = [];
  const days = options.days ?? LORE_REPORT_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > LORE_REPORT_MAX_DAYS) {
    throw new Error(`--days 需要 1–${LORE_REPORT_MAX_DAYS} 的整数，收到：${options.days}`);
  }
  const persona = options.persona !== undefined && options.persona.trim().length > 0
    ? options.persona.trim()
    : undefined;
  const now = options.now ?? Date.now();
  const toDay = localDay(now);
  // 从 toDay 往前推 days-1 天得到窗口起点（本地自然日，含今天）
  const [ty, tm, td] = toDay.split("-").map(Number);
  const fromDate = new Date(ty!, tm! - 1, td! - (days - 1));
  const dayList = buildDayList(localDay(fromDate.getTime()), days);
  const sinceMs = dayStartMs(dayList[0]!);

  const inventory = loadPersonaLoreInventory(options.promptRoot);
  if (persona !== undefined && !inventory.some((book) => book.persona === persona)) {
    const where = persona === DEFAULT_PERSONA ? "默认人格" : `prompt/personas/${persona}/lore.md`;
    warnings.push(`人格 ${persona} 未配置 lore.md（${where}），词条底盘与 0 命中清单为空`);
  }
  const cache = readPersonaLoreVectorCache(options.vectorsPath);
  warnings.push(...cache.warnings);
  const vectors = buildPersonaLoreVectorCoverage(cache, inventory);

  const dayStats = new Map<string, LoreReportDayStats>();
  for (const day of dayList) dayStats.set(day, emptyDay(day));
  const personaStats = new Map<string, LorePersonaStats>();
  const inventoryRank = new Map<string, number>();
  const knownIds = new Map<string, readonly string[]>();
  inventory.forEach((book, index) => {
    inventoryRank.set(book.persona, index);
    personaStats.set(book.persona, emptyPersona(book.persona, book.entries.length));
    knownIds.set(book.persona, book.entries.map((item) => collapseLine(item.entry.id)));
  });
  const entryStats = new Map<string, LoreEntryStat>();
  const hits: LoreRecentHit[] = [];

  if (!existsSync(options.fishDbPath)) {
    warnings.push(`找不到数据库文件：${options.fishDbPath}（报表严格只读，不会创建库）`);
  } else {
    const convMeta = buildConversationMeta(options.fishDbPath, warnings);
    const db = new DatabaseSync(options.fishDbPath, { readOnly: true });
    try {
      if (!hasTable(db, "entries")) {
        warnings.push(`数据库缺少 entries 表：${options.fishDbPath}，按空窗口处理`);
      } else {
        collectFish(db, {
          sinceMs,
          untilMs: now,
          convMeta,
          dayStats,
          personaStats,
          knownIds,
          entryStats,
          hits,
          ...(persona !== undefined ? { personaFilter: persona } : {}),
        });
      }
    } finally {
      try {
        db.close();
      } catch {
        // 关闭失败不掩盖主流程结果
      }
    }
  }

  for (const book of inventory) {
    const stat = personaStats.get(book.persona)!;
    if (stat.userRounds === 0) continue;
    stat.zeroHitEntries = book.entries
      .filter((item) => !entryStats.has(entryStatKey(book.persona, collapseLine(item.entry.id))))
      .map((item) => item.entry.id);
  }

  const daily = dayList.map((day) => dayStats.get(day)!);
  const totals = emptyTotals();
  for (const d of daily) {
    totals.userRounds += d.userRounds;
    totals.hitRounds += d.hitRounds;
    totals.hitEntries += d.hitEntries;
  }
  for (const stat of personaStats.values()) {
    totals.byKind.group.userRounds += stat.groupRounds;
    totals.byKind.private.userRounds += stat.privateRounds;
    totals.byKind.unknown.userRounds += stat.unknownRounds;
  }
  for (const h of hits) totals.byKind[h.kind].hitRounds += 1;

  const personas = [...personaStats.values()].sort((a, b) =>
    (inventoryRank.get(a.persona) ?? Number.MAX_SAFE_INTEGER) - (inventoryRank.get(b.persona) ?? Number.MAX_SAFE_INTEGER)
    || a.persona.localeCompare(b.persona));
  const topEntries = [...entryStats.values()].sort((a, b) =>
    b.count - a.count
    || b.lastAt - a.lastAt
    || a.persona.localeCompare(b.persona)
    || a.entryId.localeCompare(b.entryId));
  // 最新 = 按时间戳降序（entry id 与时间戳在离线压缩 / 手工回放后可能不一致），同刻按会话与库序稳定排序
  const recentHits = hits
    .map((hit, seq) => ({ hit, seq }))
    .sort((a, b) => b.hit.at - a.hit.at || b.hit.conversationId - a.hit.conversationId || b.seq - a.seq)
    .slice(0, LORE_REPORT_RECENT_HITS)
    .map((item) => item.hit);

  return {
    generatedAt: now,
    days,
    ...(persona !== undefined ? { persona } : {}),
    window: { fromDay: dayList[0]!, toDay, sinceMs, untilMs: now },
    paths: { fishDb: options.fishDbPath, promptRoot: options.promptRoot, vectors: options.vectorsPath },
    inventory,
    vectors,
    daily,
    totals,
    personas,
    topEntries,
    recentHits,
    warnings,
  };
}

/** 显示宽度（CJK / 全角按 2 列），仅供报表对齐。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const wide = (cp >= 0x1100 && cp <= 0x115f)
      || (cp >= 0x2e80 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe30 && cp <= 0xfe4f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function padEnd(text: string, width: number): string {
  const gap = width - displayWidth(text);
  return gap > 0 ? `${text}${" ".repeat(gap)}` : text;
}

function padStart(text: string, width: number): string {
  const gap = width - displayWidth(text);
  return gap > 0 ? `${" ".repeat(gap)}${text}` : text;
}

function fmtTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${localDay(at)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function pct(n: number, d: number): string {
  return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "—";
}

/** 人类可读的中文文本报表（宿主运维视角，不进模型 prompt）。 */
export function formatPersonaLoreReport(report: PersonaLoreReport): string {
  const lines: string[] = [];
  const scope = report.persona !== undefined ? `，仅人格 ${report.persona}` : "";
  lines.push(
    `人格 Lorebook 召回观测（近 ${report.days} 天：${report.window.fromDay} ~ ${report.window.toDay}，本地时区切日${scope}）`,
  );
  lines.push(`生成时刻：${fmtTime(report.generatedAt)}`);
  lines.push(`fish.db: ${report.paths.fishDb}`);
  lines.push(`promptRoot: ${report.paths.promptRoot}`);
  lines.push(`向量缓存: ${report.paths.vectors}${report.vectors.exists ? "" : "（不存在）"}`);
  if (report.warnings.length > 0) {
    lines.push("告警：");
    for (const w of report.warnings) lines.push(`- ${w}`);
  }
  lines.push("");

  lines.push("【人格词条底盘与向量缓存覆盖】");
  if (report.inventory.length === 0) lines.push("(无配置 lore.md 的人格)");
  for (const book of report.inventory) {
    const cov = report.vectors.byPersona[book.persona];
    if (!cov) continue;
    const uncovered = cov.uncoveredEntries.length > 0 ? `（未覆盖：${cov.uncoveredEntries.join("、")}）` : "";
    lines.push(`- ${book.persona}：${cov.totalEntries} 条，向量覆盖 ${cov.coveredEntries}/${cov.totalEntries}${uncovered}`);
  }
  lines.push(
    `合计：${report.vectors.totalEntries} 条词条，向量缓存覆盖 ${report.vectors.coveredEntries}/${report.vectors.totalEntries}（${pct(report.vectors.coveredEntries, report.vectors.totalEntries)}）`,
  );
  if (report.vectors.exists) {
    const stale = report.vectors.staleKeys;
    lines.push(
      `缓存文件：model=${report.vectors.modelId ?? "?"} dim=${report.vectors.dimensions ?? "?"} key 总数=${report.vectors.cachedKeys} stale=${stale.length}${stale.length > 0 ? `（${stale.join(", ")}）` : ""}`,
    );
  }
  lines.push("");

  lines.push("【按天召回总览】");
  lines.push(`${padEnd("日期", 12)}${padStart("用户轮", 6)}${padStart("命中轮", 7)}${padStart("命中率", 8)}${padStart("命中词条", 9)}`);
  const dayRow = (label: string, d: { userRounds: number; hitRounds: number; hitEntries: number }): string =>
    `${padEnd(label, 12)}${padStart(String(d.userRounds), 6)}${padStart(String(d.hitRounds), 7)}${padStart(pct(d.hitRounds, d.userRounds), 8)}${padStart(String(d.hitEntries), 9)}`;
  for (const d of report.daily) lines.push(dayRow(d.day, d));
  lines.push(dayRow("合计", report.totals));
  lines.push(`按会话类型：${LORE_REPORT_CHAT_KINDS.map((k) => `${k} 用户轮 ${report.totals.byKind[k].userRounds} / 命中轮 ${report.totals.byKind[k].hitRounds}`).join("；")}`);
  lines.push("");

  lines.push("【按人格指标】");
  lines.push(`${padEnd("人格", 16)}${padStart("词条", 5)}${padStart("用户轮(群/私/未知)", 20)}${padStart("命中轮", 7)}${padStart("命中率", 8)}${padStart("命中词条", 9)}`);
  if (report.personas.length === 0) lines.push("(无)");
  for (const p of report.personas) {
    const rounds = `${p.userRounds}(${p.groupRounds}/${p.privateRounds}/${p.unknownRounds})`;
    lines.push(
      `${padEnd(p.persona, 16)}${padStart(String(p.loreEntries), 5)}${padStart(rounds, 20)}${padStart(String(p.hitRounds), 7)}${padStart(pct(p.hitRounds, p.userRounds), 8)}${padStart(String(p.hitEntries), 9)}`,
    );
  }
  lines.push("");

  lines.push(`【Top 命中词条】（按命中次数降序，共 ${report.topEntries.length} 个；抽样为触发轮正文，供人工判别误报）`);
  if (report.topEntries.length === 0) {
    lines.push("(窗口内无命中)");
  } else {
    report.topEntries.forEach((t, idx) => {
      lines.push(`${idx + 1}. ${t.persona}/${t.entryId} ×${t.count}（最近 ${fmtTime(t.lastAt)}）`);
      lines.push(`   上下文：${t.sample || "(正文为空)"}`);
    });
  }
  lines.push("");

  lines.push("【0 命中词条】（窗口内有轮次且配置了 lore.md 的人格）");
  const zeroHitPersonas = report.personas.filter((p) => p.loreEntries > 0 && p.userRounds > 0);
  if (zeroHitPersonas.length === 0) {
    lines.push("(无符合条件的人格)");
  } else {
    for (const p of zeroHitPersonas) {
      lines.push(
        p.zeroHitEntries.length > 0
          ? `- ${p.persona}（${p.loreEntries} 条，窗口内 0 命中 ${p.zeroHitEntries.length} 条）：${p.zeroHitEntries.join("、")}`
          : `- ${p.persona}（${p.loreEntries} 条）：全部词条均有命中`,
      );
    }
  }
  lines.push("");

  lines.push(`【最近命中抽样】（按时间新 → 旧，最多 ${LORE_REPORT_RECENT_HITS} 条）`);
  if (report.recentHits.length === 0) {
    lines.push("(窗口内无命中)");
  } else {
    for (const h of report.recentHits) {
      lines.push(`- ${fmtTime(h.at)} ${h.persona} [${h.kind}] conv=${h.conversationId} 词条：${h.entryIds.join("、") || "(未解析出)"}`);
      lines.push(`    上下文：${h.sample || "(正文为空)"}`);
    }
  }
  return lines.join("\n");
}
