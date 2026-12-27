import { loadDefaultMessages, renderPromptMessage } from "../prompt/index.ts";
import type { RoundScope } from "./scope.ts";
import {
  MEMORY_CAPS,
  stripInvisible,
  type MemoryCard,
  type MemoryLore,
  type MemoryPerson,
  type MemoryState,
} from "./model.ts";
import { memoryCooldownKey } from "./cooldown.ts";

/** 渲染段预算：群里的说法 ≤200，卡片 ≤240。 */
const LORE_BUDGET = 200;
const CARDS_BUDGET = 240;

/** 轮内动态召回段落（[记忆参考]）的固定前缀；compact.ts 据此剥离该尾段，文案 key
 *  memory_recall_header 必须以它开头。 */
export const MEMORY_RECALL_PREFIX = "[记忆参考]";

const TRAILING_MONTH_ANCHOR_RE = /[（(]\d{4}-\d{2}[）)]$/;

export interface DynamicMemorySelection {
  lore: readonly MemoryLore[];
  cards: readonly MemoryCard[];
}

/** 规则/提及匹配统一归一化：全半角 NFKC + 小写折叠。 */
export function normalizeMatchText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export function formatLoreLine(item: MemoryLore): string {
  return `- ${item.keys.map(sectionSafe).join("/")}：${sectionSafe(item.text)}`;
}

export function formatCardLine(card: MemoryCard): string {
  return `- （${monthAnchor(card.at)}）${sectionSafe(card.text)}`;
}

export function loreCooldownKey(item: MemoryLore): string {
  return memoryCooldownKey("lore", item.id, formatLoreLine(item));
}

export function cardCooldownKey(card: MemoryCard): string {
  return memoryCooldownKey("card", card.id, formatCardLine(card));
}

export interface RuleSelectionOptions {
  /** 可选冷却过滤谓词：在 slice 截断前跳过冷却中条目，使候补条目可顶上槽位。 */
  isCooling?: (key: string) => boolean;
}

/** 纯规则匹配：词面 lore（≤5）、规则 cards（≤2）；供 renderDynamicMemoryHint 与混合召回共用。 */
export function selectRuleDynamicMemory(
  state: MemoryState,
  scope: RoundScope,
  options?: RuleSelectionOptions,
): DynamicMemorySelection {
  const isCooling = options?.isCooling;
  const normalizedText = normalizeMatchText(scope.text);

  const loreMatched = state.lore
    .filter((item) => item.keys.some((key) => hitNormalized(normalizedText, key)))
    .sort((a, b) => recencyRank(b) - recencyRank(a) || b.at - a.at || b.hits - a.hits);
  const lore = (isCooling ? loreMatched.filter((item) => !isCooling(loreCooldownKey(item))) : loreMatched).slice(0, 5);

  const speakerSubjects = new Set(scope.speakers.map((speaker) => speaker.subject));
  const cardsMatched = state.cards
    .filter((card) => card.keys.some((key) => hitNormalized(normalizedText, key)) || card.subjects.some((subject) => speakerSubjects.has(subject)))
    .sort((a, b) => b.importance - a.importance || b.at - a.at);
  const cards = (isCooling ? cardsMatched.filter((card) => !isCooling(cardCooldownKey(card))) : cardsMatched).slice(0, 2);

  return { lore, cards };
}

interface RenderedEntry {
  text: string;
  cooldownKey?: string;
  isHeader?: boolean;
}

/** 轮内动态块：按严格顺序渲染 群里的说法 → 你还记得（尾裁先丢后面的块）。 */
function renderBlockEntriesFromSelection(
  selection: DynamicMemorySelection,
  messages: Record<string, string>,
): RenderedEntry[][] {
  const loreHeader = sectionSafe(messages["memory_lore_header"] ?? "");
  const cardsHeader = sectionSafe(messages["memory_cards_header"] ?? "");
  const blocks: RenderedEntry[][] = [];

  const loreEntries: RenderedEntry[] = [];
  if (loreHeader) loreEntries.push({ text: loreHeader, isHeader: true });
  for (const item of selection.lore) {
    const line = formatLoreLine(item);
    const currentLen = loreEntries.map((e) => e.text).join("\n").length;
    if (currentLen + line.length + 1 > LORE_BUDGET) break;
    loreEntries.push({ text: line, cooldownKey: memoryCooldownKey("lore", item.id, line) });
  }
  if (loreEntries.length > (loreHeader ? 1 : 0)) blocks.push(loreEntries);

  const cardEntries: RenderedEntry[] = [];
  if (cardsHeader) cardEntries.push({ text: cardsHeader, isHeader: true });
  for (const card of selection.cards) {
    const line = formatCardLine(card);
    const currentLen = cardEntries.map((e) => e.text).join("\n").length;
    if (currentLen + line.length + 1 > CARDS_BUDGET) break;
    cardEntries.push({ text: line, cooldownKey: memoryCooldownKey("card", card.id, line) });
  }
  if (cardEntries.length > (cardsHeader ? 1 : 0)) blocks.push(cardEntries);

  return blocks;
}

function renderDynamicBlocks(state: MemoryState, scope: RoundScope, messages: Record<string, string>): string[][] {
  return renderBlockEntriesFromSelection(selectRuleDynamicMemory(state, scope), messages).map((block) =>
    block.map((entry) => entry.text),
  );
}

/** 小标题集合：裁剪后末尾若只剩孤立小标题则一并去掉，避免空 section。 */
function dynamicHeaders(messages: Record<string, string>): Set<string> {
  return new Set(
    ["memory_lore_header", "memory_cards_header"]
      .map((key) => sectionSafe(messages[key] ?? ""))
      .filter((line) => line.length > 0),
  );
}

/** 超预算按完整行从后往前裁（不截断行、不切碎标记），再清掉末尾孤立小标题。 */
function trimLinesFromTail(lines: string[], budget: number, headers: Set<string>): string[] {
  const kept = [...lines];
  while (kept.length > 0 && kept.join("\n").length > budget) kept.pop();
  while (kept.length > 0 && headers.has(kept[kept.length - 1]!)) kept.pop();
  return kept;
}

/** 超预算按完整条目从后往前裁（不截断行、不切碎标记），再清掉末尾孤立小标题。 */
function trimEntriesFromTail(entries: RenderedEntry[], budget: number): RenderedEntry[] {
  const kept = [...entries];
  while (kept.length > 0 && kept.map((e) => e.text).join("\n").length > budget) kept.pop();
  while (kept.length > 0 && kept[kept.length - 1]!.isHeader) kept.pop();
  return kept;
}

function latestDisplayName(person: MemoryPerson): string | undefined {
  for (let i = person.names.length - 1; i >= 0; i--) {
    const cleaned = sectionSafe(person.names[i] ?? "");
    if (cleaned.length > 0) return cleaned;
  }
  return undefined;
}

function formatFactWithAnchor(rawText: string, at: number): string | undefined {
  const safe = sectionSafe(rawText);
  if (!safe) return undefined;
  return TRAILING_MONTH_ANCHOR_RE.test(safe) ? safe : `${safe}（${monthAnchor(at)}）`;
}

function firstSeenAt(person: MemoryPerson): number {
  let earliest: number | undefined;
  for (const fact of person.facts) {
    if (earliest === undefined || fact.at < earliest) earliest = fact.at;
  }
  return earliest ?? person.updatedAt;
}

function renderStablePersonLine(person: MemoryPerson): string | undefined {
  const safeSubject = sectionSafe(person.subject);
  if (!safeSubject) return undefined;
  const display = latestDisplayName(person);
  const label = display && display !== safeSubject ? `${display}（${safeSubject}）` : safeSubject;

  const activeFacts = person.facts
    .filter((fact) => fact.invalidAt === undefined)
    .sort((a, b) => b.at - a.at)
    .slice(0, MEMORY_CAPS.stableFactsPerPerson)
    .sort((a, b) => a.at - b.at);

  const metaSegments: string[] = [];
  if (person.style) {
    const safeStyle = sectionSafe(person.style);
    if (safeStyle) metaSegments.push(renderPromptMessage(loadDefaultMessages(), "memory_person_style", { text: safeStyle }));
  }
  if (person.catchphrases.length > 0) {
    const phrases = person.catchphrases.map(sectionSafe).filter((p) => p.length > 0);
    if (phrases.length > 0) metaSegments.push(renderPromptMessage(loadDefaultMessages(), "memory_person_catchphrases", { items: phrases.join(" / ") }));
  }

  const factSegments: string[] = [];
  for (const fact of activeFacts) {
    const line = formatFactWithAnchor(fact.text, fact.at);
    if (line !== undefined) factSegments.push(line);
  }
  if (metaSegments.length === 0 && factSegments.length === 0) return undefined;

  const prefix = `- ${label}：`;
  const allSegments = () => [...metaSegments, ...factSegments];
  const total = () => prefix.length + allSegments().join("；").length;
  // 超单人预算时优先整条淘汰最旧事实（保持其余事实升序且风格/口头禅稳定在段首以吃前缀缓存）
  while (total() > MEMORY_CAPS.stableCharsPerPerson && factSegments.length > 1) {
    factSegments.shift();
  }
  while (total() > MEMORY_CAPS.stableCharsPerPerson && metaSegments.length > 0 && factSegments.length + metaSegments.length > 1) {
    metaSegments.pop();
  }
  const segments = allSegments();
  if (total() > MEMORY_CAPS.stableCharsPerPerson) {
    const sliceCodePoints = (text: string, maxLen: number): string => {
      const chars = [...text];
      let len = 0;
      let count = 0;
      for (const ch of chars) {
        if (count > 0 && len + ch.length > maxLen) break;
        len += ch.length;
        count += 1;
      }
      return chars.slice(0, Math.max(1, count)).join("");
    };
    const remaining = MEMORY_CAPS.stableCharsPerPerson - prefix.length;
    if (remaining <= 0) {
      return sliceCodePoints(`${prefix}${segments[0]!}`, MEMORY_CAPS.stableCharsPerPerson);
    }
    segments[0] = sliceCodePoints(segments[0]!, remaining);
  }
  return `${prefix}${segments.join("；")}`;
}

/**
 * 末尾稳定记忆 section（置于 system prompt 绝对最末，仅在建会话与 compact 换页后刷新）：
 * 仅渲染 state.people；先按 updatedAt 降序（同值按 subject 字典序）选出预算内最新活跃人物集合
 * （整块含标题 ≤ MEMORY_CAPS.stableRenderChars = 2500 字），再按首次出现时间 firstSeenAt 升序排列
 * （老人物钉在前面字节不动，新增人物严格追加在末尾，最大化 KV 前缀缓存复用）。
 */
export function renderStableMemorySection(state: MemoryState, messages: Record<string, string>): string | undefined {
  const candidates = Object.values(state.people).sort(
    (a, b) => b.updatedAt - a.updatedAt || a.subject.localeCompare(b.subject),
  );
  const header = sectionSafe(messages["memory_section_header"] ?? "");
  let usedChars = header ? header.length : 0;
  const selected: { person: MemoryPerson; line: string }[] = [];

  for (const person of candidates) {
    const line = renderStablePersonLine(person);
    if (!line) continue;
    const cost = (usedChars > 0 ? 1 : 0) + line.length;
    if (usedChars + cost > MEMORY_CAPS.stableRenderChars) break;
    selected.push({ person, line });
    usedChars += cost;
  }
  if (selected.length === 0) return undefined;

  selected.sort(
    (a, b) => firstSeenAt(a.person) - firstSeenAt(b.person) || a.person.subject.localeCompare(b.person.subject),
  );
  const lines = selected.map((item) => item.line);
  return header ? [header, ...lines].join("\n") : lines.join("\n");
}

/** 共享动态尾段渲染入口（含真实保留下来的冷却键，被尾裁丢弃的条目不会进入 emittedKeys）。 */
export function renderDynamicSelectionWithKeys(
  selection: DynamicMemorySelection,
  messages: Record<string, string>,
  budgetChars: number = MEMORY_CAPS.dynamicRenderChars,
): { text: string; emittedKeys: string[] } | undefined {
  const kept = trimEntriesFromTail(renderBlockEntriesFromSelection(selection, messages).flat(), budgetChars);
  if (kept.length === 0) return undefined;
  const emittedKeys: string[] = [];
  for (const entry of kept) {
    if (entry.cooldownKey) emittedKeys.push(entry.cooldownKey);
  }
  return {
    text: `${messages["memory_recall_header"] ?? ""}\n${kept.map((e) => e.text).join("\n")}`,
    emittedKeys,
  };
}

/** 共享动态尾段渲染入口：按预算从后往前裁行并拼装 [记忆参考] 标题。 */
export function renderDynamicSelection(
  selection: DynamicMemorySelection,
  messages: Record<string, string>,
  budgetChars: number = MEMORY_CAPS.dynamicRenderChars,
): string | undefined {
  return renderDynamicSelectionWithKeys(selection, messages, budgetChars)?.text;
}

/** 轮内动态召回（[记忆参考]）：只渲染命中 scope 的 lore/cards。
 *  正文总预算 MEMORY_CAPS.dynamicRenderChars（按完整行从后往前裁），
 *  裁完后再拼 memory_recall_header。无 scope 或无命中返回 undefined。 */
export function renderDynamicMemoryHint(
  state: MemoryState,
  scope: RoundScope | undefined,
  messages: Record<string, string>,
): string | undefined {
  if (!scope) return undefined;
  return renderDynamicSelection(selectRuleDynamicMemory(state, scope), messages, MEMORY_CAPS.dynamicRenderChars);
}

/** 兼容入口：轮内动态块，总长受 MEMORY_CAPS.renderChars。 */
export function renderMemory(state: MemoryState, scope: RoundScope | undefined, messages: Record<string, string>): string | undefined {
  if (!scope) return undefined;
  const headers = dynamicHeaders(messages);
  const lines = trimLinesFromTail(
    renderDynamicBlocks(state, scope, messages).flat(),
    MEMORY_CAPS.renderChars,
    headers,
  );
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}

/** 渲染排序的时效因子：零命中沉底（与淘汰方向相反），其余更新在前。 */
function recencyRank(item: { hits: number }): number {
  return item.hits === 0 ? 0 : 1;
}

/** 时间锚点：YYYY-MM（本地时区）。渲染 fact/卡片时附带，让模型分得清陈年旧事与近况；
 *  压缩链路的 known 事实行同款消费（T11）。 */
export function monthAnchor(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** 命中判定：归一化正文里出现归一化 key（忽略首尾空白）即算命中。 */
function hitNormalized(normalizedText: string, key: string): boolean {
  const needle = normalizeMatchText(key).trim();
  return needle.length > 0 && normalizedText.includes(needle);
}

/**
 * section 整体（兼容入口）：body 为空或没有 scope 时不注入（undefined）。
 * 生产装配已改走 renderStableMemorySection（快照）+ renderDynamicMemoryHint（尾段）。
 */
export function renderMemorySection(
  state: MemoryState,
  scope: RoundScope | undefined,
  messages: Record<string, string>,
): string | undefined {
  const body = renderMemory(state, scope, messages);
  if (!body) return undefined;
  const header = messages["memory_section_header"] ?? "";
  return [header, body].filter((line) => line.length > 0).join("\n");
}

/**
 * section-safe 处理：移除 bidi/零宽/BOM 不可见字符、控制字符、空字节与 `<...>` 标记。
 * 记忆内容不能闭合 `<memory>` 或伪造新的 section 标记。
 */
function sectionSafe(text: string): string {
  return stripInvisible(text)
    // 换行/制表折叠为空格：每条渲染行严格单行。群名片等外部文本若带 \n\n 会切裂 [记忆参考]
    // 段的空行分段，让 stripHostRecallTail / historyInputProjection 漏出后半段召回记忆
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/<[^<>]*>/g, "")
    .trim();
}
