/**
 * 共享 Danbooru CSV 检索模块：供主鱼 `tags` 工具与本地 `/draw`（`local-draw`）共用。
 *
 * 加载期只保留 cat=0（通用，热度 >= MIN_GENERAL_DANBOORU_COUNT）、cat=1（画师）、cat=3（作品）、cat=4（角色）；
 * cat=5（meta 元信息）仍在加载期直接丢弃。
 */
import { existsSync, readFileSync } from "node:fs";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";

export const MIN_GENERAL_DANBOORU_COUNT = 1000;

export type DanbooruCategory = "general" | "artist" | "copyright" | "character";

export interface DanbooruRow {
  name: string;
  nameLower: string;
  category: number;
  count: number;
  aliases: string;
  aliasesLower: string;
}

export const ALLOWED_CATEGORIES: ReadonlySet<number> = new Set([0, 1, 3, 4]);

export const CATEGORY_CODES: Readonly<Record<DanbooruCategory, number>> = {
  general: 0,
  artist: 1,
  copyright: 3,
  character: 4,
};

/** Danbooru 分类展示名（进模型）：文案来自 tags/messages.json 的 tags_category_*。 */
export function categoryLabel(category: number, messages: Readonly<Record<string, string>> | undefined): string {
  switch (category) {
    case 0: return requireMessage(messages, "tags_category_general");
    case 1: return requireMessage(messages, "tags_category_artist");
    case 3: return requireMessage(messages, "tags_category_copyright");
    case 4: return requireMessage(messages, "tags_category_character");
    default: return "?";
  }
}

export const MAX_KEYWORD_LENGTH = 200;
export const MAX_BATCH_ITEMS = 10;
export const MAX_BATCH_ITEM_LENGTH = 80;
export const SINGLE_DANBOORU_LIMIT = 10;
export const BATCH_DANBOORU_LIMIT = 5;

const cache = new Map<string, DanbooruRow[]>();

/** 读取 danbooru.csv（`name,category,count,aliases`），加载期按白名单与通用词热度门槛过滤，按路径缓存。 */
export function load(csvPath: string): DanbooruRow[] {
  const cached = cache.get(csvPath);
  if (cached) return cached;
  if (!existsSync(csvPath)) return [];
  try {
    const rows: DanbooruRow[] = [];
    for (const line of readFileSync(csvPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const m = line.match(/^([^,]+),(\d+),(\d+),(.*)$/);
      if (!m) continue;
      const category = Number(m[2]);
      if (!ALLOWED_CATEGORIES.has(category)) continue;
      const count = Number(m[3]);
      if (category === 0 && count < MIN_GENERAL_DANBOORU_COUNT) continue;
      const name = m[1];
      const aliases = m[4].replace(/^"|"$/g, "");
      rows.push({
        name,
        nameLower: name.toLowerCase(),
        category,
        count,
        aliases,
        aliasesLower: aliases.toLowerCase(),
      });
    }
    cache.set(csvPath, rows);
    return rows;
  } catch {
    return [];
  }
}

/** 按热度取前 k（小 k 线性插入，避免全量排序）。 */
function topByCount(rows: readonly DanbooruRow[], k: number): DanbooruRow[] {
  if (k <= 0 || rows.length === 0) return [];
  if (rows.length <= k) return [...rows].sort((a, b) => b.count - a.count);
  const top: DanbooruRow[] = [];
  for (const row of rows) {
    if (top.length < k || row.count > top[top.length - 1]!.count) {
      let idx = top.length;
      while (idx > 0 && top[idx - 1]!.count < row.count) idx--;
      top.splice(idx, 0, row);
      if (top.length > k) top.pop();
    }
  }
  return top;
}

/** 查询词规范化：strip 前导 `@`（画师词 Anima 写法）→ 小写 → 空白统一成下划线。 */
export function normalizeKeyword(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase().replace(/\s+/g, "_");
}

/**
 * Danbooru 召回：按 精确 / 词段边界（按非字母数字切开后的完整词段）/ 前缀 / 子串或别名 / 多词全包含 分桶，
 * 每桶按热度取前 N 补足，避免全量排序。category 给了就只在该分类内召回（加载期已不含 meta）。
 */
export function related(
  rows: readonly DanbooruRow[],
  keyword: string,
  limit: number,
  category?: DanbooruCategory,
): DanbooruRow[] {
  const kw = normalizeKeyword(keyword);
  if (!kw || limit <= 0) return [];
  const categoryCode = category === undefined ? undefined : CATEGORY_CODES[category];
  const tokens = Array.from(new Set(kw.split(/[ _():,]+/).filter(Boolean)));
  const useMultiToken = tokens.length >= 2;
  const exact: DanbooruRow[] = [];
  const wordBoundary: DanbooruRow[] = [];
  const prefix: DanbooruRow[] = [];
  const contains: DanbooruRow[] = [];
  const tokenMatch: DanbooruRow[] = [];
  for (const row of rows) {
    if (categoryCode !== undefined && row.category !== categoryCode) continue;
    if (row.nameLower === kw) exact.push(row);
    else if (row.nameLower.includes(kw) && row.nameLower.split(/[^a-z0-9]+/).includes(kw)) wordBoundary.push(row);
    else if (row.nameLower.startsWith(kw)) prefix.push(row);
    else if (row.nameLower.includes(kw) || row.aliasesLower.includes(kw)) contains.push(row);
    else if (useMultiToken && tokens.every((t) => row.nameLower.includes(t) || row.aliasesLower.includes(t))) {
      tokenMatch.push(row);
    }
  }
  const out: DanbooruRow[] = [];
  const fill = (bucket: readonly DanbooruRow[]): void => {
    if (out.length >= limit || bucket.length === 0) return;
    for (const row of topByCount(bucket, limit - out.length)) out.push(row);
  };
  fill(exact);
  fill(wordBoundary);
  fill(prefix);
  fill(contains);
  fill(tokenMatch);
  return out;
}

/** 词条展示名：画师（cat=1）一律带 `@` 前缀（Anima 系模型画师词必须 `@name` 才生效），其余原样。 */
export function displayTag(row: Pick<DanbooruRow, "name" | "category">): string {
  return row.category === 1 ? `@${row.name}` : row.name;
}

/** 用模板渲染 Danbooru 命中行（`count` 按是否格式化决定；主鱼用千分位，本地 LLM 用纯数字）。 */
export function renderDanbooruRows(
  template: string,
  rows: readonly DanbooruRow[],
  formatCount: (n: number) => string = (n) => n.toLocaleString(),
  messages?: Readonly<Record<string, string>>,
): string {
  return rows
    .map((r) => renderTemplate(template, {
      tag: displayTag(r),
      category: categoryLabel(r.category, messages),
      count: formatCount(r.count),
    }))
    .join("\n");
}

/** category 运行时校验：缺省 / 空串 = 不过滤；其余必须是四个合法值之一（大小写不敏感），meta 一律拒绝。 */
export function parseDanbooruCategory(
  raw: unknown,
): { ok: true; value: DanbooruCategory | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false };
  const text = raw.trim().toLowerCase();
  if (text === "") return { ok: true, value: undefined };
  if (!Object.hasOwn(CATEGORY_CODES, text)) return { ok: false };
  return { ok: true, value: text as DanbooruCategory };
}

/**
 * 面向本地 `/draw`（`local-draw`）的 Danbooru 查表纯函数。
 * 非法参数不抛未捕获异常，直接返回简短错误文本作为 tool result。
 */
export function lookupDanbooruTags(
  csvPath: string,
  rawArgs: unknown,
  messages: Record<string, string> = {},
): string {
  const texts = {
    line: requireMessage(messages, "tags_local_line"),
    none: requireMessage(messages, "tags_local_none"),
    argsInvalid: requireMessage(messages, "tags_local_args_invalid"),
    noKeyword: requireMessage(messages, "tags_local_no_keyword"),
    keywordsInvalid: requireMessage(messages, "tags_keywords_invalid"),
    keywordTooLong: requireMessage(messages, "tags_keyword_too_long"),
    tooManyKeywords: requireMessage(messages, "tags_too_many_keywords"),
    categoryInvalid: requireMessage(messages, "tags_category_invalid"),
    empty: requireMessage(messages, "tags_empty"),
    batchHead: requireMessage(messages, "tags_batch_head"),
  };

  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return texts.argsInvalid;
  }
  const obj = rawArgs as Record<string, unknown>;

  if (obj.keyword !== undefined && obj.keyword !== null && typeof obj.keyword !== "string") {
    return texts.argsInvalid;
  }
  const single = typeof obj.keyword === "string" ? obj.keyword.trim() : "";
  if ([...single].length > MAX_KEYWORD_LENGTH) return texts.keywordTooLong;

  let batch: string[] | undefined;
  if (obj.keywords !== undefined && obj.keywords !== null) {
    if (!Array.isArray(obj.keywords) || obj.keywords.length === 0) return texts.keywordsInvalid;
    batch = [];
    for (const item of obj.keywords as readonly unknown[]) {
      if (typeof item !== "string") return texts.keywordsInvalid;
      const text = item.trim();
      if (!text) return texts.keywordsInvalid;
      if ([...text].length > MAX_BATCH_ITEM_LENGTH) return texts.keywordTooLong;
      batch.push(text);
    }
  }

  const parsedCategory = parseDanbooruCategory(obj.category);
  if (!parsedCategory.ok) return texts.categoryInvalid;
  const category = parsedCategory.value;

  if (!single && batch === undefined) return texts.noKeyword;

  const rows = load(csvPath);
  if (rows.length === 0) return texts.empty;

  if (batch === undefined) {
    const top = related(rows, single, SINGLE_DANBOORU_LIMIT, category);
    if (top.length === 0) return texts.none;
    return renderDanbooruRows(texts.line, top, (n) => String(n), messages);
  }

  const list: string[] = [];
  const seen = new Set<string>();
  const push = (text: string): void => {
    const key = text.toLowerCase().replace(/\s+/g, " ").trim();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(text);
  };
  if (single) push(single);
  for (const item of batch) push(item);
  if (list.length > MAX_BATCH_ITEMS) return texts.tooManyKeywords;

  const sections: string[] = [];
  for (const item of list) {
    sections.push(renderTemplate(texts.batchHead, { keyword: item }));
    const top = related(rows, item, BATCH_DANBOORU_LIMIT, category);
    sections.push(top.length > 0 ? renderDanbooruRows(texts.line, top, (n) => String(n), messages) : texts.none);
  }
  return sections.join("\n");
}
