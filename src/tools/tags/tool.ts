/**
 * tags —— 角色 / 画风 LoRA 词表（含可选服装名清单）+ Danbooru 实体名（画师 / 作品 / 角色）+ Anima 双人/遮挡构图速查。
 *
 * 单条查询的优先级（逐级短路）：
 * 1. 不带 keyword（或 lora/词表/列表）或直接给组名：平铺总表，模型据此挑 LoRA；
 * 2. 命中角色/风格条目（findCharacter）：返回 LoRA 文件名、建议权重、底模、来源与可选服装名清单；
 * 3. 命中构图主题词（lookupGuide，排在角色条目之后，绝不误拦角色/风格 key）：返回 Anima 双人/遮挡构图速查；
 * 4. Danbooru CSV：加载期只保留 cat=1 画师 / cat=3 作品 / cat=4 角色（cat=0 通用 tag 与 cat=5 元信息直接丢弃），
 *    按 精确 → 词段边界 → 前缀 → 子串/别名 → 多词全包含 分桶按热度补足；画师词条渲染为 `@<tag>`（Anima 系画师词
 *    必须带 @ 才生效），查询词带前导 @ 也会 strip 后命中；
 * 5. 仍无结果时给「相近的条目」候选（suggestCharacters），没有就回 tags_none，绝不死路。
 *
 * keywords 批量：逐项复用单条逻辑（Danbooru 每项最多 5 条），以【<词>】分段汇总；与 keyword 同传时
 * 合并去重（keyword 在最前，总数 ≤ 10）。
 * 参数在入口严格校验，失败以 tool 错误返回模型，不静默丢弃。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md / schema.json / messages.json（factory 只消费 manifest）。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { existsSync, readFileSync } from "node:fs";
import { renderTemplate } from "../../prompt/index.ts";
import {
  findCharacters,
  findShoeSection,
  isSameCharacterSkin,
  listCharacters,
  suggestCharacters,
  type CharacterEntry,
  type EntryGroup,
} from "../characters.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { lookupGuide } from "./guides.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface TagsArgs {
  keyword?: string;
  keywords?: readonly string[];
  category?: DanbooruCategory;
}

/** Danbooru 词表对外分类：只开放三类实体名（画师 / 作品 / 角色）；general 与 meta 在加载期已丢弃，不可查。 */
export type DanbooruCategory = "artist" | "copyright" | "character";

interface Row {
  name: string;
  nameLower: string;
  category: number;
  count: number;
  aliases: string;
  aliasesLower: string;
}

const CATEGORY_CODES: Readonly<Record<DanbooruCategory, number>> = { artist: 1, copyright: 3, character: 4 };
const CATEGORY: Record<number, string> = { 1: "画师", 3: "作品", 4: "角色" };
/** 加载期白名单：只保留这三类实体名；cat=0 通用 tag 与 cat=5 元信息不进索引。 */
const ALLOWED_CATEGORIES: ReadonlySet<number> = new Set([1, 3, 4]);

/** 总表触发词：模型想挑 LoRA 时不需要猜类别，直接查空或这些词。 */
const LIST_WORDS = new Set(["", "lora", "lora表", "词表", "列表", "list"]);
const GROUPS: readonly EntryGroup[] = ["aigirls", "honkai3rd", "bluearchive", "arknights", "zzz", "style"];
const SIBLING_LIMIT = 4;
const RELATED_LIMIT = 3;
const SINGLE_DANBOORU_LIMIT = 10;
const BATCH_DANBOORU_LIMIT = 5;
const cache = new Map<string, Row[]>();

/** 词表文件缺失（danbooru.csv 没读到）：单条查询直接抛给模型；批量查询只在对应分段里回执。 */
class TagsCsvMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TagsCsvMissingError";
  }
}

/** 读取 danbooru.csv（`name,category,count,aliases`），加载期只保留画师 / 作品 / 角色三类，按路径缓存。 */
export function load(csvPath: string): Row[] {
  const cached = cache.get(csvPath);
  if (cached) return cached;
  if (!existsSync(csvPath)) return [];
  try {
    const rows: Row[] = [];
    for (const line of readFileSync(csvPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const m = line.match(/^([^,]+),(\d+),(\d+),(.*)$/);
      if (!m) continue;
      const category = Number(m[2]);
      if (!ALLOWED_CATEGORIES.has(category)) continue;
      const name = m[1];
      const aliases = m[4].replace(/^"|"$/g, "");
      rows.push({
        name,
        nameLower: name.toLowerCase(),
        category,
        count: Number(m[3]),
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
function topByCount(rows: readonly Row[], k: number): Row[] {
  if (k <= 0 || rows.length === 0) return [];
  if (rows.length <= k) return [...rows].sort((a, b) => b.count - a.count);
  const top: Row[] = [];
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
 * 每桶按热度取前 N 补足，避免全量排序。category 给了就只在该分类内召回（加载期已不含 general / meta）。
 */
function related(rows: readonly Row[], keyword: string, limit: number, category?: DanbooruCategory): Row[] {
  const kw = normalizeKeyword(keyword);
  if (!kw || limit <= 0) return [];
  const categoryCode = category === undefined ? undefined : CATEGORY_CODES[category];
  const tokens = Array.from(new Set(kw.split(/[ _():,]+/).filter(Boolean)));
  const useMultiToken = tokens.length >= 2;
  const exact: Row[] = [];
  const wordBoundary: Row[] = [];
  const prefix: Row[] = [];
  const contains: Row[] = [];
  const tokenMatch: Row[] = [];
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
  const out: Row[] = [];
  const fill = (bucket: readonly Row[]): void => {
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
export function displayTag(row: Pick<Row, "name" | "category">): string {
  return row.category === 1 ? `@${row.name}` : row.name;
}

function renderDanbooru(messages: Record<string, string>, rows: readonly Row[]): string {
  return rows
    .map((r) => renderTemplate(messages["tags_character_danbooru"] ?? "{{tag}}", {
      tag: displayTag(r),
      category: CATEGORY[r.category] ?? "?",
      count: r.count.toLocaleString(),
    }))
    .join("\n");
}

/** category 运行时校验：缺省 / 空串 = 不过滤；其余必须是三个合法值之一（大小写不敏感），general / meta 一律拒绝。 */
function parseCategory(raw: unknown, messages: Record<string, string>): DanbooruCategory | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error(messages["tags_category_invalid"] ?? "tags_category_invalid");
  const text = raw.trim().toLowerCase();
  if (text === "") return undefined;
  if (!Object.hasOwn(CATEGORY_CODES, text)) throw new Error(messages["tags_category_invalid"] ?? "tags_category_invalid");
  return text as DanbooruCategory;
}
const MAX_KEYWORD_LENGTH = 200;
const MAX_BATCH_ITEMS = 10;
const MAX_BATCH_ITEM_LENGTH = 80;

/** 平铺总表：完整列出全部受控词表条目（`key · name · weight`），按宽度折行，不做截断。 */
function renderList(deps: ToolPackageDeps, entries: readonly CharacterEntry[]): string {
  const head = renderTemplate(deps.prompts.messages["tags_list_head"] ?? "{{n}}", { n: String(entries.length) });
  const hint = deps.prompts.messages["tags_list_hint"] ?? "";
  const lines: string[] = [];
  let line = "";
  for (const entry of entries) {
    const item = `${entry.key} · ${entry.name} · ${entry.weight.toFixed(1)}`;
    if (line && line.length + item.length + 3 > 74) { lines.push(line); line = ""; }
    line = line ? `${line} | ${item}` : item;
  }
  if (line) lines.push(line);
  return [head, ...lines, hint].filter(Boolean).join("\n");
}

function pickSiblings(entry: CharacterEntry): CharacterEntry[] {
  const others = listCharacters(entry.group).filter((item) => item.key !== entry.key);
  const variants = others.filter((item) => isSameCharacterSkin(entry, item));
  if (variants.length >= SIBLING_LIMIT) return variants;
  const rest = others.filter((item) => !isSameCharacterSkin(entry, item)).slice(0, SIBLING_LIMIT - variants.length);
  return [...variants, ...rest];
}

function renderMultiSkins(
  deps: ToolPackageDeps,
  rows: readonly Row[],
  entries: readonly CharacterEntry[],
  keyword: string,
  category?: DanbooruCategory,
): string {
  const messages = deps.prompts.messages;
  const first = entries[0]!;
  const lines: string[] = [
    renderTemplate(messages["tags_multi_head"] ?? "{{keyword}} ({{n}})", { keyword, n: String(entries.length) }),
    renderTemplate(messages["tags_character_meta"] ?? "{{lora}}", { lora: first.lora, weight: first.weight.toFixed(1), base: first.base }),
  ];
  if (first.source) lines.push(renderTemplate(messages["tags_character_source"] ?? "{{source}}", { source: first.source }));
  for (const entry of entries) {
    const parts = findShoeSection(entry) ? "人物 / 衣服 / 鞋" : "人物 / 衣服";
    lines.push(`- ${entry.key} · ${entry.name}（${parts}）`);
  }
  for (const row of related(rows, keyword, RELATED_LIMIT, category)) {
    lines.push(renderTemplate(messages["tags_character_danbooru"] ?? "{{tag}}", {
      tag: displayTag(row),
      category: CATEGORY[row.category] ?? "?",
      count: row.count.toLocaleString(),
    }));
  }
  lines.push(renderTemplate(messages["tags_multi_hint"] ?? "{{key}}", { key: first.key }));
  return lines.join("\n");
}

function renderDetail(
  deps: ToolPackageDeps,
  rows: readonly Row[],
  entry: CharacterEntry,
  keyword: string,
  category?: DanbooruCategory,
): string {
  const messages = deps.prompts.messages;
  const isStyle = entry.group === "style";
  const kind = isStyle ? (messages["tags_kind_style"] ?? entry.group) : (messages["tags_kind_character"] ?? entry.group);
  const head = renderTemplate(messages["tags_character"] ?? "{{name}}", { kind, name: entry.name });
  const lines: string[] = [head];
  lines.push(renderTemplate(messages["tags_character_meta"] ?? "{{lora}}", { lora: entry.lora, weight: entry.weight.toFixed(1), base: entry.base }));
  if (entry.source) lines.push(renderTemplate(messages["tags_character_source"] ?? "{{source}}", { source: entry.source }));

  if (isStyle) {
    // 风格条目没有服装段概念，保持原样列出触发词段
    for (const section of entry.sections) {
      lines.push(`[${section.title}] ${section.tags.replace(/,\s*$/, "")}`);
    }
  } else {
    const parts = findShoeSection(entry) ? "人物 / 衣服 / 鞋" : "人物 / 衣服";
    lines.push(renderTemplate(messages["tags_character_parts"] ?? "{{parts}}", { parts }));
  }

  // 叠加最多 3 条 Danbooru 同名实体词条（画师 / 作品 / 角色）作参考；词表缺失时静默跳过
  for (const row of related(rows, keyword, RELATED_LIMIT, category)) {
    lines.push(renderTemplate(messages["tags_character_danbooru"] ?? "{{tag}}", {
      tag: displayTag(row),
      category: CATEGORY[row.category] ?? "?",
      count: row.count.toLocaleString(),
    }));
  }

  const hintKey = isStyle ? messages["tags_style_hint"] : messages["tags_character_hint"];
  lines.push(renderTemplate(hintKey ?? "{{key}}", { key: entry.key }));
  const siblings = pickSiblings(entry);
  if (siblings.length > 0) {
    lines.push(renderTemplate(messages["tags_siblings"] ?? "{{list}}", {
      list: siblings.map((item) => `${item.key} · ${item.name}`).join(" · "),
    }));
  }
  return lines.join("\n");
}

/**
 * 单条查询（keyword 已通过长度校验、已 trim）：总表 / 组名 → 角色 / 风格条目 → 构图速查
 * → Danbooru 实体名（画师 / 作品 / 角色）→ 相近条目 → 没有。
 * findCharacter 排在 lookupGuide 之前，已有角色 / 风格 key 绝不被构图主题词拦截。
 */
function queryOne(
  deps: ToolPackageDeps,
  rows: readonly Row[],
  keyword: string,
  danbooruLimit: number,
  category?: DanbooruCategory,
): string {
  const messages = deps.prompts.messages;
  const lowered = normalizeKeyword(keyword);

  // 1) 总表：不带 keyword、或 lora/词表/列表，或直接给组名。
  if (LIST_WORDS.has(lowered)) {
    return renderList(deps, listCharacters());
  }
  const group = GROUPS.find((item) => item === lowered);
  if (group) {
    const label = group === "aigirls"
      ? (messages["tags_group_aigirls"] ?? group)
      : group === "honkai3rd"
        ? (messages["tags_group_honkai3rd"] ?? group)
        : group === "bluearchive"
          ? (messages["tags_group_bluearchive"] ?? group)
          : group === "arknights"
            ? (messages["tags_group_arknights"] ?? group)
            : group === "zzz"
              ? (messages["tags_group_zzz"] ?? group)
              : (messages["tags_group_style"] ?? group);
    return `${label}\n${renderList(deps, listCharacters(group))}`;
  }

  // 2) 角色/风格条目（同角色多皮肤时一起列出）。
  const matched = findCharacters(keyword);
  if (matched.length > 1) {
    return renderMultiSkins(deps, rows, matched, keyword, category);
  }
  if (matched.length === 1) {
    return renderDetail(deps, rows, matched[0]!, keyword, category);
  }

  // 3) 构图主题：双人 / 多人 / 互动 / 遮挡 / 视角 / 构图 / 姿势 等 → Anima 双人/遮挡构图速查。
  const guide = lookupGuide(keyword);
  if (guide) return guide;

  // 4) Danbooru 实体名（画师 / 作品 / 角色）；仍无结果时给候选，不直接说「没有」。
  if (rows.length === 0) throw new TagsCsvMissingError(messages["tags_empty"] ?? "tags_empty");
  const top = related(rows, keyword, danbooruLimit, category);
  if (top.length > 0) return renderDanbooru(messages, top);
  const candidates = suggestCharacters(keyword);
  if (candidates.length > 0) {
    return renderTemplate(messages["tags_suggest"] ?? "{{keyword}}", {
      keyword,
      list: candidates.map((item) => `${item.name}（${item.key}）`).join(" · "),
    });
  }
  return renderTemplate(messages["tags_none"] ?? "tags_none", { keyword });
}

/** keywords 运行时校验：非空字符串数组，每项 trim 后非空且 ≤ 80 字符；缺省 = 不走批量。 */
function parseBatch(raw: unknown, messages: Record<string, string>): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const invalid = (): never => {
    throw new Error(messages["tags_keywords_invalid"] ?? "tags_keywords_invalid");
  };
  if (!Array.isArray(raw) || raw.length === 0) return invalid();
  const items: string[] = [];
  for (const item of raw as readonly unknown[]) {
    if (typeof item !== "string") return invalid();
    const text = item.trim();
    if (!text) return invalid();
    if ([...text].length > MAX_BATCH_ITEM_LENGTH) {
      throw new Error(messages["tags_keyword_too_long"] ?? "tags_keyword_too_long");
    }
    items.push(text);
  }
  return items;
}

export function createTagsTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<TagsArgs>(manifest),
    execute: async (args) => {
      const messages = deps.prompts.messages;
      const single = (args.keyword ?? "").trim();
      if ([...single].length > MAX_KEYWORD_LENGTH) {
        throw new Error(messages["tags_keyword_too_long"] ?? "tags_keyword_too_long");
      }
      const batch = parseBatch(args.keywords, messages);
      const category = parseCategory(args.category, messages);
      const rows = deps.tagsCsv === undefined ? [] : load(deps.tagsCsv);

      // 单条：保持原有路径与回执。
      if (batch === undefined) {
        return { output: [{ type: "text", text: queryOne(deps, rows, single, SINGLE_DANBOORU_LIMIT, category) }] };
      }

      // 批量：keyword 在最前，与 keywords 合并去重（大小写 / 空白不敏感），总数上限 10。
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
      if (list.length > MAX_BATCH_ITEMS) {
        throw new Error(messages["tags_too_many_keywords"] ?? "tags_too_many_keywords");
      }

      const sections: string[] = [];
      for (const item of list) {
        sections.push(renderTemplate(messages["tags_batch_head"] ?? "{{keyword}}", { keyword: item }));
        try {
          sections.push(queryOne(deps, rows, item, BATCH_DANBOORU_LIMIT, category));
        } catch (error) {
          // 词表缺失只影响走到 Danbooru 那一级的分段：在对应分段里如实回执，其余分段照常返回。
          if (!(error instanceof TagsCsvMissingError)) throw error;
          sections.push(error.message);
        }
      }
      return { output: [{ type: "text", text: sections.join("\n") }] };
    },
  });
}
