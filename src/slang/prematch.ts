/**
 * 宿主侧热梗本地词典反向预匹配（零延迟、纯内存）：用活跃词条的词面（主词/别名/实体/关联
 * 意象）在本轮新消息文本里做子串反查，把高置信命中格式化成消息尾段 `[热梗参考]`。
 *
 * 不分词、不调远程 embedding；每轮只扫本轮新消息正文与引用原文（不扫旧背景）。
 * 防误报三档：
 *   1. 长词直出：主词/别名长度 ≥ 3（非纯 ASCII）或纯 ASCII 长度 ≥ 4 且带词边界；
 *   2. 双元素共现：同词条 ≥ 1 个实体 + ≥ 1 个关联意象同时出现；
 *   3. 短词 + 线索：长度 ≤ 2 的主词/别名必须与同词条实体/关联意象（长度 ≥ 2）共现。
 * 面向模型的说明文案不在这里硬编码：首行 header 由 prompt/messages.md 的 slang_hint_header 传入。
 */
import { normalizeTerm, type SlangStore } from "./store.ts";
import type { SlangEntry } from "./types.ts";

export const SLANG_PREMATCH_MAX_HITS = 3;
export const SLANG_PREMATCH_MIN_CONFIDENCE = 0.6;
export const SLANG_PREMATCH_LINE_MAX_CHARS = 120;

const LONG_TERM_MIN_CHARS = 3;
const ASCII_TERM_MIN_CHARS = 4;
const SHORT_TERM_MAX_CHARS = 2;
const CLUE_MIN_CHARS = 2;
const ASCII_WORD_CHAR_RE = /[a-z0-9]/;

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

/** 直接可见的词面（主词/别名）：按长度与字符集决定能否直出。 */
function directTermKind(term: string): "long" | "short" | "never" {
  const length = charLength(term);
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
    if (norm.length > 0) out.push(norm);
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
  private cache: PreMatchIndex | undefined;

  constructor(store: SlangStore, options?: { maxHits?: number; minConfidence?: number }) {
    this.store = store;
    this.maxHits = options?.maxHits ?? SLANG_PREMATCH_MAX_HITS;
    this.minConfidence = options?.minConfidence ?? SLANG_PREMATCH_MIN_CONFIDENCE;
  }

  /** 以 store 的 vectors_rev 为版本号：词条增改/回滚/归档都会自增，命中计数不会，故不必每条消息全表扫描。 */
  private index(): PreMatchIndex {
    const rev = this.store.getMeta("vectors_rev");
    if (this.cache && this.cache.rev === rev) return this.cache;
    const entries: IndexedEntry[] = [];
    for (const entry of this.store.listActiveEntries()) {
      if (entry.archived || entry.confidence < this.minConfidence) continue;
      const longTerms: string[] = [];
      const shortTerms: string[] = [];
      const seen = new Set<string>();
      for (const raw of [entry.canonicalName, ...entry.aliases]) {
        const norm = normalizeTerm(raw);
        if (norm.length === 0 || seen.has(norm)) continue;
        seen.add(norm);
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
      .map((item) => item.normalize("NFKC").toLowerCase())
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
    const entityHit = indexed.entities.some((clue) => containsClue(text, clue));
    const associationHit = indexed.associations.some((clue) => containsClue(text, clue));
    if (entityHit && associationHit) return "pair";
    if (indexed.shortTerms.some((term) => containsTerm(text, term)) && (entityHit || associationHit)) {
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
 * 把命中渲染成消息尾段：首行用传入的 header（文案归 prompt/messages.md），每条一行
 * `- 主词：释义（玩法）`。无命中返回空串（调用方据此不插段，不留空行）。
 */
export function formatSlangPreMatchHint(hits: readonly SlangPreMatchHit[], header: string): string {
  if (hits.length === 0) return "";
  const lines = [header.trim()];
  for (const { entry } of hits.slice(0, SLANG_PREMATCH_MAX_HITS)) {
    let line = `- ${cleanLine(entry.canonicalName, SLANG_PREMATCH_LINE_MAX_CHARS)}：${cleanLine(entry.meaning, SLANG_PREMATCH_LINE_MAX_CHARS)}`;
    const usageHint = cleanLine(entry.usageHint, SLANG_PREMATCH_LINE_MAX_CHARS);
    if (usageHint.length > 0) line += `（${usageHint}）`;
    lines.push(line);
  }
  return lines.join("\n");
}
