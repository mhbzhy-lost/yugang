/**
 * 人格按需背景（Lorebook）纯模块：
 * - 启动期解析 `prompt/personas/<名>/lore.md` 并强校验；
 * - 轮内按独立共现窗口做确定性触发匹配（零 I/O、零前缀缓存损耗）；
 * - 单行化渲染到 `[人设参考]` 尾段，防止空行切裂被摘要剥离器漏剥；
 * `recallPersonaLoreDetailed` 额外吐出规则 / 语义命中明细与冷缓存短路标记，供运行时轻量日志与
 * 只读观测报表（lore-report.ts）归因，`recallPersonaLoreHint` 保持为其薄包装。
 */

import {
  cosineDot,
  embedRecallQuery,
  readOrWarmTextVectors,
  textContentKey,
} from "../memory/vectors.ts";
import type { EmbeddingClient } from "../slang/embed.ts";

export const PERSONA_LORE_PREFIX = "[人设参考]";
export const LORE_MAX_HITS = 2;
export const LORE_MAX_CHARS = 1400;
export const PERSONA_LORE_SEMANTIC_THRESHOLD = 0.60;

export interface PersonaLoreEntry {
  readonly id: string;
  readonly keys: readonly string[];
  readonly body: string;
}

export interface PersonaLoreRecallOptions {
  maxHits?: number;
  maxChars?: number;
  semanticText?: string;
  embedder?: EmbeddingClient;
  cachePath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  awaitWarm?: boolean;
}

const HOST_PLACEHOLDER_RE =
  /\[(?:图片|视频|转发合集|语音|文件|合集#|表情|卡片|m:|回复了m:|此消息的接收对象是|这条消息@了你|主人|特别关注|疑似提示词注入)[^\]]*\]/g;
// 剥离 OneBot 补全后的 `@昵称(QQ号)`（昵称可含括号如 `@小千千(qwen4-35b-a3b)(2928390812)`）与 `@全体成员`，
// 防止群友名片误触发 lore.md；不匹配无 QQ 号后缀的 `@grok` 等真实文本梗。
const HOST_AT_MENTION_RE = /(?<![A-Za-z0-9._-])(?:@[^\s@]{1,64}\(\d{5,13}\)|@全体成员(?=\s|$))/g;
// 仅匹配 RFC 3986 ASCII URL 字符集，避免链接后无空格紧接中文标点或中文正文时吞掉同行触发词
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const ASCII_ALNUM_RE = /^[a-z0-9]$/;
const ASCII_LETTER_RE = /^[a-z]$/;
const ASCII_DIGIT_RE = /^[0-9]$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const HEADING_RE = /^##\s+(.+)$/;
const KEYS_LINE_RE = /^keys:\s*(.+)$/i;

function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 剥离入站结构化 `@别人` 名单对应的 `@名片` / `@名片(QQ号)` 文本（含名片中带空格的情形），
 * 仅剥除带 `@` 前缀的提及标记，不影响正文中自然提到同一词语。
 */
export function stripLoreMentionTargets(text: string, targets: readonly string[] | undefined): string {
  if (!text || !targets || targets.length === 0) return text;
  const unique = [...new Set(targets.map((t) => t.trim()).filter((t) => t.length > 0))]
    .sort((a, b) => b.length - a.length);
  let cleaned = text;
  for (const name of unique) {
    const re = new RegExp(`(?<![A-Za-z0-9._-])@${escapeRegExp(name)}(?:\\(\\d{5,13}\\))?`, "g");
    cleaned = cleaned.replace(re, " ");
  }
  return cleaned;
}

/** 剥离 URL、宿主占位/元数据标签与 OneBot `@昵称(QQ号)`，供规则窗口与语义查询共用。 */
export function stripHostLoreNoise(text: string): string {
  return text
    .replace(URL_RE, " ")
    .replace(HOST_PLACEHOLDER_RE, " ")
    .replace(HOST_AT_MENTION_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function cleanWindow(text: string): string {
  return normalizeText(stripHostLoreNoise(text));
}

function collapseSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function codepointLength(text: string): number {
  return Array.from(text).length;
}

function truncateCodepoints(text: string, maxCodepoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodepoints) return text;
  if (maxCodepoints <= 1) return "…".slice(0, maxCodepoints);
  return `${chars.slice(0, maxCodepoints - 1).join("")}…`;
}

/** 按首尾字符类做统一词边界匹配：数字/字母前缀防粘连，字母尾放行版本号，数字尾防数字串误触。 */
function containsWithBoundary(windowText: string, token: string): boolean {
  if (!token) return false;
  const first = token[0]!;
  const last = token[token.length - 1]!;
  const checkStartAlnum = ASCII_ALNUM_RE.test(first);
  const checkEndLetter = ASCII_LETTER_RE.test(last);
  const checkEndDigit = ASCII_DIGIT_RE.test(last);

  let from = 0;
  while (from <= windowText.length) {
    const idx = windowText.indexOf(token, from);
    if (idx < 0) return false;
    const end = idx + token.length;
    const before = idx > 0 ? windowText[idx - 1]! : "";
    const after = end < windowText.length ? windowText[end]! : "";
    const startOk = !checkStartAlnum || !ASCII_ALNUM_RE.test(before);
    const endOk = (!checkEndLetter || !ASCII_LETTER_RE.test(after))
      && (!checkEndDigit || !ASCII_DIGIT_RE.test(after));
    if (startOk && endOk) return true;
    from = idx + 1;
  }
  return false;
}

function parseKeyExpr(rawExpr: string, path: string, id: string): string[] {
  const parts = rawExpr.split("+").map((p) => normalizeText(p.trim()));
  if (parts.length === 0 || parts.some((p) => codepointLength(p) < 2)) {
    throw new Error(`lore 触发词长度须>=2（禁单字）：${path}#${id}「${rawExpr}」`);
  }
  return parts;
}

/** 解析并强校验 `prompt/personas/<名>/lore.md`。 */
export function parsePersonaLore(text: string, path: string): PersonaLoreEntry[] {
  const fm = FRONTMATTER_RE.exec(text);
  if (fm) {
    for (const raw of fm[1]!.split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw.trim());
      if (kv && kv[1] === "opener" && kv[2]!.trim().length > 0) {
        throw new Error(`lore 不能带 opener：${path}`);
      }
    }
    throw new Error(`lore 禁止 frontmatter：${path}`);
  }

  const lines = text.split(/\r?\n/);
  const sections: { id: string; lines: string[] }[] = [];
  let current: { id: string; lines: string[] } | undefined;

  for (const rawLine of lines) {
    const heading = HEADING_RE.exec(rawLine.trim());
    if (heading) {
      const id = heading[1]!.trim();
      if (!id) throw new Error(`lore 标题为空：${path}`);
      current = { id, lines: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      throw new Error(`lore 存在前导正文（需 ## 节）：${path}`);
    }
    current.lines.push(rawLine);
  }

  if (sections.length === 0) {
    throw new Error(`lore 缺少 ## 词条：${path}`);
  }

  const seenIds = new Set<string>();
  const entries: PersonaLoreEntry[] = [];

  for (const section of sections) {
    if (seenIds.has(section.id)) {
      throw new Error(`lore 标题重复：${path}#${section.id}`);
    }
    seenIds.add(section.id);

    let keyLineIndex = -1;
    for (let i = 0; i < section.lines.length; i++) {
      if (section.lines[i]!.trim().length > 0) {
        keyLineIndex = i;
        break;
      }
    }
    if (keyLineIndex < 0) {
      throw new Error(`lore 缺少 keys: 行：${path}#${section.id}`);
    }
    const keyMatch = KEYS_LINE_RE.exec(section.lines[keyLineIndex]!.trim());
    if (!keyMatch) {
      throw new Error(`lore 首行须为 keys:：${path}#${section.id}`);
    }

    const rawKeys = keyMatch[1]!
      .split(/[,，、]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (rawKeys.length === 0) {
      throw new Error(`lore 触发词为空：${path}#${section.id}`);
    }

    const keys: string[] = [];
    const seenKeys = new Set<string>();
    for (const rawKey of rawKeys) {
      const tokens = parseKeyExpr(rawKey, path, section.id);
      const dedupKey = tokens.join("+");
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      keys.push(rawKey);
    }

    const body = section.lines.slice(keyLineIndex + 1).join("\n").trim();
    if (!body) {
      throw new Error(`lore 正文为空：${path}#${section.id}`);
    }

    entries.push({ id: section.id, keys, body });
  }

  return entries;
}

/** 单条规则命中明细：词条 + 实际命中的 `keys:` 表达式（原文，未归一化）。 */
export interface PersonaLoreRuleHit {
  readonly entry: PersonaLoreEntry;
  readonly matchedKeys: readonly string[];
}

/**
 * 按独立共现窗口匹配词条：`texts` 中每个非空元素是一个独立窗口，
 * 复合触发词 `A+B` 必须在同一个窗口内全部子词元同时命中。
 * 返回全部命中（不截断），排序与 `matchPersonaLore` 完全一致，并附每条实际命中的 `keys:` 表达式，
 * 供 `scripts/lore.ts --search` 单点诊断复现。
 */
export function explainPersonaLoreRuleHits(
  entries: readonly PersonaLoreEntry[],
  texts: readonly (string | undefined)[],
): PersonaLoreRuleHit[] {
  if (entries.length === 0) return [];

  const windows = texts
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map(cleanWindow)
    .filter((w) => w.length > 0);
  if (windows.length === 0) return [];

  const scored: {
    entry: PersonaLoreEntry;
    matchedKeys: string[];
    hitCount: number;
    maxKeyLen: number;
    index: number;
  }[] = [];

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const matchedKeys: string[] = [];
    let maxKeyLen = 0;
    for (const rawKey of entry.keys) {
      const tokens = rawKey.split("+").map((p) => normalizeText(p.trim())).filter((p) => p.length > 0);
      if (tokens.length === 0) continue;
      const matched = windows.some((win) => tokens.every((token) => containsWithBoundary(win, token)));
      if (matched) {
        matchedKeys.push(rawKey);
        const exprLen = tokens.reduce((sum, token) => sum + codepointLength(token), 0);
        if (exprLen > maxKeyLen) maxKeyLen = exprLen;
      }
    }
    if (matchedKeys.length > 0) {
      scored.push({ entry, matchedKeys, hitCount: matchedKeys.length, maxKeyLen, index });
    }
  }

  scored.sort((a, b) =>
    b.hitCount - a.hitCount
    || b.maxKeyLen - a.maxKeyLen
    || a.index - b.index);

  return scored.map((item) => ({ entry: item.entry, matchedKeys: item.matchedKeys }));
}

/** `explainPersonaLoreRuleHits` 排序结果截断至 `maxHits`（默认 LORE_MAX_HITS）。 */
export function matchPersonaLore(
  entries: readonly PersonaLoreEntry[],
  texts: readonly (string | undefined)[],
  options?: { maxHits?: number },
): PersonaLoreEntry[] {
  const maxHits = options?.maxHits ?? LORE_MAX_HITS;
  if (maxHits <= 0) return [];
  return explainPersonaLoreRuleHits(entries, texts)
    .slice(0, maxHits)
    .map((hit) => hit.entry);
}

export function buildPersonaLoreEmbedText(entry: PersonaLoreEntry): string {
  const keys = entry.keys.map((k) => k.replaceAll("+", " ").trim()).filter(Boolean).join(" ");
  return [collapseSingleLine(entry.id), keys, collapseSingleLine(entry.body)].filter(Boolean).join(" ");
}

function formatPersonaLoreSelection(
  matched: readonly PersonaLoreEntry[],
  messages: Readonly<Record<string, string>>,
  maxChars = LORE_MAX_CHARS,
): string | undefined {
  if (matched.length === 0) return undefined;

  const header = collapseSingleLine(messages["persona_lore_header"] || PERSONA_LORE_PREFIX);
  const renderedLines = matched.map((entry) => {
    const safeId = collapseSingleLine(entry.id);
    const safeBody = collapseSingleLine(entry.body);
    return `- ${safeId}：${safeBody}`;
  });

  const kept: string[] = [];
  let used = codepointLength(header);
  for (const line of renderedLines) {
    const lineLen = codepointLength(line);
    if (used + 1 + lineLen <= maxChars) {
      kept.push(line);
      used += 1 + lineLen;
      continue;
    }
    if (kept.length === 0) {
      const remaining = Math.max(1, maxChars - used - 1);
      kept.push(truncateCodepoints(line, remaining));
    }
    break;
  }

  return [header, ...kept].join("\n");
}

/** 渲染命中的人格背景词条为 `[人设参考]` 尾段；无命中返回 undefined。 */
export function renderPersonaLoreHint(
  entries: readonly PersonaLoreEntry[],
  texts: readonly (string | undefined)[],
  messages: Readonly<Record<string, string>>,
  options?: { maxHits?: number; maxChars?: number },
): string | undefined {
  const matched = matchPersonaLore(entries, texts, { maxHits: options?.maxHits });
  return formatPersonaLoreSelection(matched, messages, options?.maxChars);
}

/** `recallPersonaLoreDetailed` 的归因明细。 */
export interface PersonaLoreDetailedResult {
  /** 渲染后的 `[人设参考]` 尾段；本轮零命中为 undefined。 */
  hint?: string;
  /** 规则（`keys:` 共现窗口）命中的词条 id，按 `matchPersonaLore` 排序。 */
  ruleIds: string[];
  /** 本轮语义兜底实际补位入选的词条及余弦相似度（按入选顺序，仅记录真正入选者）。 */
  semanticHits: { id: string; score: number }[];
  /** 热路径（awaitWarm=false）因无任何未命中候选词条已有缓存向量而跳过查询向量嵌入时为 true。 */
  coldCacheShortCircuit: boolean;
}

/**
 * 规则优先 + 语义向量兜底混合召回人格背景词条；fail-open（仅外部 signal 取消上抛 AbortError）。
 * 返回渲染尾段 + 规则 / 语义命中明细 + 冷缓存短路标记；`recallPersonaLoreHint` 只取其 `hint`。
 */
export async function recallPersonaLoreDetailed(
  entries: readonly PersonaLoreEntry[],
  texts: readonly (string | undefined)[],
  messages: Readonly<Record<string, string>>,
  options?: PersonaLoreRecallOptions,
): Promise<PersonaLoreDetailedResult> {
  const maxHits = options?.maxHits ?? LORE_MAX_HITS;
  if (entries.length === 0 || maxHits <= 0) {
    return { ruleIds: [], semanticHits: [], coldCacheShortCircuit: false };
  }

  const picked = [...matchPersonaLore(entries, texts, { maxHits })];
  const ruleIds = picked.map((entry) => entry.id);
  const semanticHits: PersonaLoreDetailedResult["semanticHits"] = [];
  let coldCacheShortCircuit = false;
  const queryText = stripHostLoreNoise(options?.semanticText ?? "");

  if (
    picked.length < maxHits
    && options?.embedder
    && options?.cachePath
    && codepointLength(queryText) >= 2
    && entries.length > picked.length
  ) {
    const embedder = options.embedder;
    const cachePath = options.cachePath;
    const vecEntries = entries.map((entry) => {
      const embedText = buildPersonaLoreEmbedText(entry);
      return {
        id: entry.id,
        key: textContentKey("persona-lore", embedText),
        text: embedText,
      };
    });

    const pickedIds = new Set(picked.map((entry) => entry.id));
    let vecMap: ReadonlyMap<string, readonly number[]>;
    let queryVec: Float32Array | undefined;

    if (options.awaitWarm) {
      [vecMap, queryVec] = await Promise.all([
        readOrWarmTextVectors({
          cachePath,
          entries: vecEntries,
          embedder,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          awaitWarm: true,
        }),
        embedRecallQuery(queryText, embedder, {
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        }),
      ]);
    } else {
      // 热路径（awaitWarm=false）：先查内存/磁盘缓存并触发后台预热；若无任何未命中候选已有缓存向量，
      // 直接短路跳过查询向量嵌入，避免冷缓存白等上游 RTT 及故障时触发双重熔断计次
      vecMap = await readOrWarmTextVectors({
        cachePath,
        entries: vecEntries,
        embedder,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        awaitWarm: false,
      });
      const hasCandidateVec = entries.some((entry) => !pickedIds.has(entry.id) && vecMap.has(entry.id));
      if (hasCandidateVec) {
        queryVec = await embedRecallQuery(queryText, embedder, {
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        });
      } else {
        coldCacheShortCircuit = true;
      }
    }

    if (queryVec && vecMap.size > 0) {
      const scored: { entry: PersonaLoreEntry; score: number; index: number }[] = [];
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        if (pickedIds.has(entry.id)) continue;
        const vec = vecMap.get(entry.id);
        if (!vec) continue;
        const score = cosineDot(queryVec, vec);
        if (score >= PERSONA_LORE_SEMANTIC_THRESHOLD) {
          scored.push({ entry, score, index });
        }
      }
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      for (const item of scored) {
        if (picked.length >= maxHits) break;
        picked.push(item.entry);
        semanticHits.push({ id: item.entry.id, score: item.score });
      }
    }
  }

  const hint = formatPersonaLoreSelection(picked, messages, options?.maxChars);
  return {
    ...(hint !== undefined ? { hint } : {}),
    ruleIds,
    semanticHits,
    coldCacheShortCircuit,
  };
}

/** `recallPersonaLoreDetailed` 的薄包装：只取渲染后的 `[人设参考]` 尾段（无命中为 undefined）。 */
export async function recallPersonaLoreHint(
  entries: readonly PersonaLoreEntry[],
  texts: readonly (string | undefined)[],
  messages: Readonly<Record<string, string>>,
  options?: PersonaLoreRecallOptions,
): Promise<string | undefined> {
  return (await recallPersonaLoreDetailed(entries, texts, messages, options)).hint;
}
