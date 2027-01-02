/**
 * 宿主侧热梗本地词典反向预匹配（零延迟、纯内存）：用活跃词条的词面（主词/别名/实体/关联
 * 意象）在本轮新消息文本里做子串反查，把高置信命中格式化成消息尾段 `[热梗参考]`。
 *
 * 不分词、不调远程 embedding；每轮只扫本轮新消息正文与引用原文（不扫旧背景）。
 * 防误报三档：
 *   1. 长词直出：主词/别名长度 ≥ 3（非纯 ASCII）或纯 ASCII 长度 ≥ 4 且带词边界；
 *   2. 双元素共现：同词条 ≥ 1 个实体 + ≥ 1 个关联意象同时出现；
 *   3. 短词 + 线索：长度 ≤ 2 的主词/别名必须与同词条实体/关联意象（长度 ≥ 2）共现。
 * 另叠加四道防噪：宿主占位标签/URL/B 站标题后缀先剥离；裸扩展名永不直出；泛化平台/
 * 元描述 tag 不入索引；非主词别名全库 DF 过热不直出；共现线索必须词面独立（非子串重叠）。
 * 面向模型的说明文案不在这里硬编码：首行 header 由 prompt/messages.md 的 slang_hint_header 传入。
 */
import { isBareFileExtension, isBroadSlangTag } from "./broad-tags.ts";
import { normalizeTerm, type SlangStore } from "./store.ts";
import type { SlangEntry } from "./types.ts";

export const SLANG_PREMATCH_MAX_HITS = 3;
export const SLANG_PREMATCH_MIN_CONFIDENCE = 0.6;
export const SLANG_PREMATCH_LINE_MAX_CHARS = 120;
/** 非主词别名的全库文档频次兜底阈值：df ≥ 该值的别名不再无条件直出。 */
export const SLANG_PREMATCH_ALIAS_DF_LIMIT = 25;

const LONG_TERM_MIN_CHARS = 3;
const ASCII_TERM_MIN_CHARS = 4;
const SHORT_TERM_MAX_CHARS = 2;
const CLUE_MIN_CHARS = 2;
const ASCII_WORD_CHAR_RE = /[a-z0-9]/;

/** 宿主合成占位标签（非贪婪，不跨右括号）与链接/B 站分享标题后缀噪声。 */
const HOST_PLACEHOLDER_RE = /\[(?:图片|视频|语音|文件|B站视频卡片|转发合集)[^\]]*\]/gi;
const HOST_URL_RE = /https?:\/\/\S+/gi;
const BILI_TITLE_SUFFIX_RE = /-哔哩哔哩】| - 哔哩哔哩/g;

/**
 * 在 match() 归一化前清洗宿主合成标记与链接噪声：占位标签里的文件名/卡片文案、
 * URL 路径与 B 站分享标题后缀都不是群友真实用词，不得参与预匹配。
 */
export function stripHostNoise(text: string): string {
  return text
    .replace(HOST_PLACEHOLDER_RE, " ")
    .replace(HOST_URL_RE, " ")
    .replace(BILI_TITLE_SUFFIX_RE, " ");
}

/** 命中档位：数值越小优先级越高（长词直出 > 实体+线索共现 > 短词+线索共现）。 */
export type SlangPreMatchLevel = "term" | "pair" | "short";

const LEVEL_RANK: Record<SlangPreMatchLevel, number> = { term: 0, pair: 1, short: 2 };

export interface SlangPreMatchHit {
  entry: SlangEntry;
  level: SlangPreMatchLevel;
}

function charLength(term: string): number {
  return Array.from(term).length;
}

function isPureAscii(term: string): boolean {
  return /^[\x00-\x7f]+$/.test(term);
}

/** 归一化后的文本里，ASCII 词是否带词边界地出现（前后都不能是 [a-z0-9]）。 */
function containsAsciiWord(text: string, term: string): boolean {
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(term, from);
    if (index < 0) return false;
    const end = index + term.length;
    const before = index > 0 ? text[index - 1]! : "";
    const after = end < text.length ? text[end]! : "";
    if (!ASCII_WORD_CHAR_RE.test(before) && !ASCII_WORD_CHAR_RE.test(after)) return true;
    from = index + 1;
  }
  return false;
}

/** 直接可见的词面（主词/别名）：按长度与字符集决定能否直出；单字与裸扩展名永不参与预匹配。 */
function directTermKind(term: string): "long" | "short" | "never" {
  if (isBareFileExtension(term)) return "never";
  const length = charLength(term);
  if (length < 2) return "never";
  if (isPureAscii(term)) {
    if (length >= ASCII_TERM_MIN_CHARS) return "long";
    return length <= SHORT_TERM_MAX_CHARS ? "short" : "never";
  }
  if (length >= LONG_TERM_MIN_CHARS) return "long";
  return length <= SHORT_TERM_MAX_CHARS ? "short" : "never";
}

function containsTerm(text: string, term: string): boolean {
  if (isPureAscii(term)) return containsAsciiWord(text, term);
  return text.includes(term);
}

/** 实体/关联意象线索：长度 ≥ 2 才算，纯 ASCII 走词边界。 */
function containsClue(text: string, clue: string): boolean {
  if (charLength(clue) < CLUE_MIN_CHARS) return false;
  return containsTerm(text, clue);
}

function normalizeClues(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const norm = normalizeTerm(value);
    if (norm.length === 0 || isBroadSlangTag(norm)) continue;
    out.push(norm);
  }
  return out;
}

interface IndexedEntry {
  entry: SlangEntry;
  longTerms: string[];
  shortTerms: string[];
  entities: string[];
  associations: string[];
}

interface PreMatchIndex {
  rev: string | undefined;
  entries: IndexedEntry[];
}

export class SlangPreMatcher {
  private readonly store: SlangStore;
  private readonly maxHits: number;
  private readonly minConfidence: number;
  private readonly aliasDfLimit: number;
  private cache: PreMatchIndex | undefined;

  constructor(
    store: SlangStore,
    options?: { maxHits?: number; minConfidence?: number; aliasDfLimit?: number },
  ) {
    this.store = store;
    this.maxHits = options?.maxHits ?? SLANG_PREMATCH_MAX_HITS;
    this.minConfidence = options?.minConfidence ?? SLANG_PREMATCH_MIN_CONFIDENCE;
    this.aliasDfLimit = options?.aliasDfLimit ?? SLANG_PREMATCH_ALIAS_DF_LIMIT;
  }

  /** 以 store 的 vectors_rev 为版本号：词条增改/回滚/归档都会自增，命中计数不会，故不必每条消息全表扫描。 */
  private index(): PreMatchIndex {
    const rev = this.store.getMeta("vectors_rev");
    if (this.cache && this.cache.rev === rev) return this.cache;
    const active = this.store.listActiveEntries();
    // 全库活跃词条的归一化词面文档频次（across aliases/entities/associations，每词条计 1 次）
    const df = new Map<string, number>();
    for (const entry of active) {
      const terms = new Set<string>();
      for (const raw of [...entry.aliases, ...entry.entities, ...entry.associations]) {
        const norm = normalizeTerm(raw);
        if (norm.length > 0) terms.add(norm);
      }
      for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1);
    }
    const entries: IndexedEntry[] = [];
    for (const entry of active) {
      if (entry.archived || entry.confidence < this.minConfidence) continue;
      const canonicalNorm = normalizeTerm(entry.canonicalName);
      const longTerms: string[] = [];
      const shortTerms: string[] = [];
      const seen = new Set<string>();
      for (const raw of [entry.canonicalName, ...entry.aliases]) {
        const norm = normalizeTerm(raw);
        if (norm.length === 0 || seen.has(norm)) continue;
        seen.add(norm);
        // 泛化平台/元描述 tag 不作为无条件直出词（仍可经主动 slang_lookup 查到）
        if (isBroadSlangTag(norm)) continue;
        // 非主词别名的 DF 兜底：全库过热的别名不再无条件直出
        if (norm !== canonicalNorm && (df.get(norm) ?? 0) >= this.aliasDfLimit) continue;
        const kind = directTermKind(norm);
        if (kind === "long") longTerms.push(norm);
        else if (kind === "short") shortTerms.push(norm);
      }
      entries.push({
        entry,
        longTerms,
        shortTerms,
        entities: normalizeClues(entry.entities),
        associations: normalizeClues(entry.associations),
      });
    }
    this.cache = { rev, entries };
    return this.cache;
  }

  /** 丢弃缓存（测试或外部直写库后调用；正常链路靠 vectors_rev 自动失效）。 */
  invalidate(): void {
    this.cache = undefined;
  }

  /** texts：本轮新消息正文与引用原文（已归一化或原文皆可）；空数组直接返回空。 */
  match(texts: readonly string[]): SlangPreMatchHit[] {
    const text = texts
      .filter((item) => item.length > 0)
      .map((item) => stripHostNoise(item).normalize("NFKC").toLowerCase())
      .join("\n");
    if (text.trim().length === 0) return [];
    const hits: SlangPreMatchHit[] = [];
    for (const indexed of this.index().entries) {
      const level = this.levelOf(indexed, text);
      if (level) hits.push({ entry: indexed.entry, level });
    }
    const byId = new Map<string, SlangPreMatchHit>();
    for (const hit of hits) {
      const prev = byId.get(hit.entry.id);
      if (!prev || LEVEL_RANK[hit.level] < LEVEL_RANK[prev.level]) byId.set(hit.entry.id, hit);
    }
    return Array.from(byId.values())
      .sort(
        (a, b) =>
          LEVEL_RANK[a.level] - LEVEL_RANK[b.level] ||
          b.entry.confidence - a.entry.confidence ||
          a.entry.canonicalName.localeCompare(b.entry.canonicalName),
      )
      .slice(0, this.maxHits);
  }

  private levelOf(indexed: IndexedEntry, text: string): SlangPreMatchLevel | undefined {
    if (indexed.longTerms.some((term) => containsTerm(text, term))) return "term";
    const matchedEntities = indexed.entities.filter((clue) => containsClue(text, clue));
    const matchedAssociations = indexed.associations.filter((clue) => containsClue(text, clue));
    // 两个线索必须是独立词面：同词或子串包含（如「B站」与「B站视频」）只算一个线索
    const independent = (a: string, b: string): boolean => a !== b && !a.includes(b) && !b.includes(a);
    if (matchedEntities.some((e) => matchedAssociations.some((a) => independent(e, a)))) return "pair";
    const matchedClues = [...matchedEntities, ...matchedAssociations];
    if (
      indexed.shortTerms.some(
        (term) => containsTerm(text, term) && matchedClues.some((clue) => independent(term, clue)),
      )
    ) {
      return "short";
    }
    return undefined;
  }
}

function cleanLine(text: string, maxChars: number): string {
  // 不做 NFKC：释义原文里的全角标点应原样保留，只压平换行与多余空白
  const flat = text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

/**
 * 把命中渲染成单行参考条目：header（文案归 prompt/messages/*.jsonc）后接
 * `主词：释义（玩法）`，多条用「；」连接。无命中返回空串（调用方据此不插条，不留空行）。
 */
export function formatSlangPreMatchHint(hits: readonly SlangPreMatchHit[], header: string): string {
  if (hits.length === 0) return "";
  const parts: string[] = [];
  for (const { entry } of hits.slice(0, SLANG_PREMATCH_MAX_HITS)) {
    let line = `${cleanLine(entry.canonicalName, SLANG_PREMATCH_LINE_MAX_CHARS)}：${cleanLine(entry.meaning, SLANG_PREMATCH_LINE_MAX_CHARS)}`;
    const usageHint = cleanLine(entry.usageHint, SLANG_PREMATCH_LINE_MAX_CHARS);
    if (usageHint.length > 0) line += `（${usageHint}）`;
    parts.push(line);
  }
  return `${header.trim()}${parts.join("；")}`;
}
