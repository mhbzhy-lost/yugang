import type { RoundScope } from "./scope.ts";
import {
  MEMORY_CAPS,
  stripInvisible,
  type FeedbackFactMeta,
  type MemoryCard,
  type MemoryFact,
  type MemoryLore,
  type MemoryPerson,
  type MemoryState,
} from "./model.ts";
import { memoryCooldownKey } from "./cooldown.ts";
import { byAgeHits } from "./patch.ts";

/** 渲染段预算：群里的说法 ≤200，单人 ≤240，卡片 ≤240，提到的其他人 ≤200，主人评价 ≤300。 */
const LORE_BUDGET = 200;
const PERSON_BUDGET = 240;
const CARDS_BUDGET = 240;
const MENTIONED_PEOPLE_BUDGET = 200;
const FEEDBACK_BUDGET = 300;

/** 在场画像最多渲染几位说话人（T10 画像在场优先）：scope.speakers 由宿主构造
 *  （锚点发送者 + 最近背景发言者，顺序即优先级），这里再机械封顶。 */
const PRESENCE_SPEAKERS_CAP = 5;

/** 轮内动态召回段落（[记忆参考]）的固定前缀；compact.ts 据此剥离该尾段，文案 key
 *  memory_recall_header 必须以它开头。 */
export const MEMORY_RECALL_PREFIX = "[记忆参考]";

/** 头部稳定块：只渲染有效 feedback（/评 批准落地的评价 fact）。机械加权置顶（at+hits
 *  排序：零命中沉底、更新的在前），≤ FEEDBACK_BUDGET。渲染只读（零写入）。 */
function renderFeedbackLines(state: MemoryState): string[] {
  const topFeedback = [...(state.feedback ?? [])]
    .filter((fact): fact is MemoryFact & { kind: "feedback"; meta: FeedbackFactMeta } =>
      fact.invalidAt === undefined && fact.kind === "feedback" && fact.meta !== undefined)
    .sort((a, b) => byAgeHits(b, a))
    .slice(0, MEMORY_CAPS.feedbackRender);
  const feedbackLines: string[] = [];
  for (const fact of topFeedback) {
    const line = `- 主人评价${fact.meta.direction}（${fact.meta.day}）：${sectionSafe(fact.text)}｜针对：${sectionSafe(fact.meta.targetSummary)}｜${sectionSafe(fact.meta.statsLine)}`;
    if (feedbackLines.join("\n").length + line.length + 1 > FEEDBACK_BUDGET) break;
    feedbackLines.push(line);
  }
  return feedbackLines;
}

export interface DynamicMemorySelection {
  presentPeople: readonly { person: MemoryPerson; display: string }[];
  lore: readonly MemoryLore[];
  cards: readonly MemoryCard[];
  mentionedPeople?: readonly { person: MemoryPerson; display: string }[];
}

/** 规则/提及匹配统一归一化：全半角 NFKC + 小写折叠。 */
export function normalizeMatchText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

const ASCII_STOPWORDS = new Set([
  "is", "am", "are", "to", "in", "on", "at", "of", "ok", "no", "hi", "by", "or",
  "an", "as", "it", "be", "do", "go", "so", "up", "my", "we", "he", "me",
]);

const CJK_STOPWORD_SPLIT_RE =
  /喜欢|讨厌|经常|平时|最近|一直|自己|大家|群里|目前|之前|以前|已经|觉得|非常|比较|真的|有点|没有|不是|可以|应该|需要|准备|开始|还是|或者|因为|所以|但是|虽然|如果|时候|东西|地方|问题|这个|那个|什么|怎么|为什么|[的了在是和与也都就很会能要把被给对从用来做说有个去上下中里]/g;

/**
 * 轻量 fact 话题相关性打分（零依赖、微秒级）：
 * - 英文/数字词元（≥2 字符，排除虚词）按词元精确匹配（+2）；
 * - 中文按标点与高频泛停用词切出 ≥2 字实义块：整块命中加 min(4, len)，否则 ≥3 字块按去重 2-gram 命中加分；
 * - 无有效命中返回 0（安全退回纯时间倒序）。
 */
export function scoreFactRelevance(factText: string, normalizedQuery: string): number {
  if (!normalizedQuery.trim()) return 0;
  const normFact = normalizeMatchText(factText);
  let score = 0;

  const factAscii = normFact.match(/[a-z0-9]{2,}/g);
  if (factAscii) {
    const queryAscii = new Set(normalizedQuery.match(/[a-z0-9]{2,}/g) ?? []);
    const seenAscii = new Set<string>();
    for (const token of factAscii) {
      if (ASCII_STOPWORDS.has(token) || seenAscii.has(token)) continue;
      seenAscii.add(token);
      if (queryAscii.has(token)) score += 2;
    }
  }

  const cjkRuns = normFact.match(/[\p{Script=Han}]+/gu);
  if (cjkRuns) {
    const seenBlocks = new Set<string>();
    const seenBigrams = new Set<string>();
    for (const run of cjkRuns) {
      for (const rawBlock of run.split(CJK_STOPWORD_SPLIT_RE)) {
        const block = rawBlock.trim();
        if (block.length < 2 || seenBlocks.has(block)) continue;
        seenBlocks.add(block);
        if (normalizedQuery.includes(block)) {
          score += Math.min(4, block.length);
          continue;
        }
        if (block.length >= 3) {
          for (let i = 0; i <= block.length - 2; i++) {
            const bi = block.slice(i, i + 2);
            if (seenBigrams.has(bi)) continue;
            seenBigrams.add(bi);
            if (normalizedQuery.includes(bi)) score += 1;
          }
        }
      }
    }
  }
  return score;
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

export function personCooldownKey(
  person: MemoryPerson,
  display: string,
  normalizedQuery?: string,
): string | undefined {
  const line = personBlock(person, display, normalizedQuery);
  return line ? memoryCooldownKey("person", person.subject, line) : undefined;
}

export interface RuleSelectionOptions {
  /** 可选冷却过滤谓词：在 slice 截断前跳过冷却中条目，使候补条目可顶上槽位。 */
  isCooling?: (key: string) => boolean;
}

/** 纯规则匹配：在场人物（≤5）、词面 lore（≤5）、规则 cards（≤2）；供 renderDynamicMemoryHint 与混合召回共用。 */
export function selectRuleDynamicMemory(
  state: MemoryState,
  scope: RoundScope,
  options?: RuleSelectionOptions,
): DynamicMemorySelection {
  const isCooling = options?.isCooling;
  const normalizedText = normalizeMatchText(scope.text);
  const speakers = scope.speakers.slice(0, PRESENCE_SPEAKERS_CAP);
  const presentPeople: { person: MemoryPerson; display: string }[] = [];
  for (const speaker of speakers) {
    const person = matchPerson(state.people, speaker);
    if (!person) continue;
    if (isCooling) {
      const key = personCooldownKey(person, speaker.name, normalizedText);
      if (key && isCooling(key)) continue;
    }
    presentPeople.push({ person, display: speaker.name });
  }

  const loreMatched = state.lore
    .filter((item) => item.keys.some((key) => hitNormalized(normalizedText, key)))
    .sort((a, b) => recencyRank(b) - recencyRank(a) || b.at - a.at || b.hits - a.hits);
  const lore = (isCooling ? loreMatched.filter((item) => !isCooling(loreCooldownKey(item))) : loreMatched).slice(0, 5);

  const speakerSubjects = new Set(scope.speakers.map((speaker) => speaker.subject));
  const cardsMatched = state.cards
    .filter((card) => card.keys.some((key) => hitNormalized(normalizedText, key)) || card.subjects.some((subject) => speakerSubjects.has(subject)))
    .sort((a, b) => b.importance - a.importance || b.at - a.at);
  const cards = (isCooling ? cardsMatched.filter((card) => !isCooling(cardCooldownKey(card))) : cardsMatched).slice(0, 2);

  return { presentPeople, lore, cards };
}

interface RenderedEntry {
  text: string;
  cooldownKey?: string;
  isHeader?: boolean;
}

/** 轮内动态块：按严格顺序渲染 在场人物 → 群里的说法 → 你还记得 → 提到的其他人（尾裁先丢后面的块）。 */
function renderBlockEntriesFromSelection(
  selection: DynamicMemorySelection,
  messages: Record<string, string>,
  normalizedQuery?: string,
): RenderedEntry[][] {
  const loreHeader = sectionSafe(messages["memory_lore_header"] ?? "");
  const peopleHeader = sectionSafe(messages["memory_people_header"] ?? "");
  const mentionedHeader = sectionSafe(messages["memory_mentioned_people_header"] ?? "");
  const cardsHeader = sectionSafe(messages["memory_cards_header"] ?? "");
  const blocks: RenderedEntry[][] = [];

  const peopleEntries: RenderedEntry[] = [];
  if (peopleHeader) peopleEntries.push({ text: peopleHeader, isHeader: true });
  for (const { person, display } of selection.presentPeople) {
    const block = personBlock(person, display, normalizedQuery);
    if (block) {
      peopleEntries.push({ text: block, cooldownKey: memoryCooldownKey("person", person.subject, block) });
    }
  }
  if (peopleEntries.length > (peopleHeader ? 1 : 0)) blocks.push(peopleEntries);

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

  if (selection.mentionedPeople && selection.mentionedPeople.length > 0) {
    const mentionedEntries: RenderedEntry[] = [];
    if (mentionedHeader) mentionedEntries.push({ text: mentionedHeader, isHeader: true });
    for (const { person, display } of selection.mentionedPeople) {
      const block = personBlock(person, display, normalizedQuery);
      if (!block) continue;
      const currentLen = mentionedEntries.map((e) => e.text).join("\n").length;
      if (currentLen + block.length + 1 > MENTIONED_PEOPLE_BUDGET) break;
      mentionedEntries.push({ text: block, cooldownKey: memoryCooldownKey("person", person.subject, block) });
    }
    if (mentionedEntries.length > (mentionedHeader ? 1 : 0)) blocks.push(mentionedEntries);
  }
  return blocks;
}

function renderDynamicBlocks(state: MemoryState, scope: RoundScope, messages: Record<string, string>): string[][] {
  return renderBlockEntriesFromSelection(selectRuleDynamicMemory(state, scope), messages, normalizeMatchText(scope.text)).map((block) =>
    block.map((entry) => entry.text),
  );
}

/** 小标题集合：裁剪后末尾若只剩孤立小标题则一并去掉，避免空 section。 */
function dynamicHeaders(messages: Record<string, string>): Set<string> {
  return new Set(
    ["memory_lore_header", "memory_people_header", "memory_mentioned_people_header", "memory_cards_header"]
      .map((key) => sectionSafe(messages[key] ?? ""))
      .filter((line) => line.length > 0),
  );
}

/** 超预算按完整行从后往前裁（不截断行、不切碎标记），再清掉末尾孤立小标题。 */
function trimLinesFromTail(lines: string[], budget: number, headers: Set<string>): string[] {
  const kept = [...lines];
  while (kept.length > 0 && kept.join("\n").length > budget) kept.pop();
  while (kept.length > 0 && headers.has(kept[kept.length - 1])) kept.pop();
  return kept;
}

/** 超预算按完整条目从后往前裁（不截断行、不切碎标记），再清掉末尾孤立小标题。 */
function trimEntriesFromTail(entries: RenderedEntry[], budget: number): RenderedEntry[] {
  const kept = [...entries];
  while (kept.length > 0 && kept.map((e) => e.text).join("\n").length > budget) kept.pop();
  while (kept.length > 0 && kept[kept.length - 1]!.isHeader) kept.pop();
  return kept;
}

/** 头部稳定记忆 section（整页冻结，仅在建会话与 compact 换页后刷新，保护前缀缓存）：
 *  只有有效 feedback 时才返回，否则 undefined。 */
export function renderStableMemorySection(state: MemoryState, messages: Record<string, string>): string | undefined {
  const feedbackLines = renderFeedbackLines(state);
  if (feedbackLines.length === 0) return undefined;
  const header = messages["memory_section_header"] ?? "";
  return [header, ...feedbackLines].filter((line) => line.length > 0).join("\n");
}

/** 共享动态尾段渲染入口（含真实保留下来的冷却键，被尾裁丢弃的条目不会进入 emittedKeys）。 */
export function renderDynamicSelectionWithKeys(
  selection: DynamicMemorySelection,
  messages: Record<string, string>,
  budgetChars: number = MEMORY_CAPS.dynamicRenderChars,
  queryText?: string,
): { text: string; emittedKeys: string[] } | undefined {
  const normalizedQuery = queryText ? normalizeMatchText(queryText) : undefined;
  const kept = trimEntriesFromTail(renderBlockEntriesFromSelection(selection, messages, normalizedQuery).flat(), budgetChars);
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
  queryText?: string,
): string | undefined {
  return renderDynamicSelectionWithKeys(selection, messages, budgetChars, queryText)?.text;
}

/** 轮内动态召回（[记忆参考]）：只渲染命中 scope 的 people/lore/cards，不含 feedback。
 *  正文总预算 MEMORY_CAPS.dynamicRenderChars（按完整行从后往前裁，在场人物优先保住），
 *  裁完后再拼 memory_recall_header。无 scope 或无命中返回 undefined。 */
export function renderDynamicMemoryHint(
  state: MemoryState,
  scope: RoundScope | undefined,
  messages: Record<string, string>,
): string | undefined {
  if (!scope) return undefined;
  return renderDynamicSelection(selectRuleDynamicMemory(state, scope), messages, MEMORY_CAPS.dynamicRenderChars, scope.text);
}

/** 兼容入口：稳定块（feedback，不带 section 标题）+ 轮内动态块，总长受 MEMORY_CAPS.renderChars。 */
export function renderMemory(state: MemoryState, scope: RoundScope | undefined, messages: Record<string, string>): string | undefined {
  if (!scope) return undefined;
  const headers = dynamicHeaders(messages);
  const lines = trimLinesFromTail(
    [renderFeedbackLines(state), ...renderDynamicBlocks(state, scope, messages)].flat(),
    MEMORY_CAPS.renderChars,
    headers,
  );
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}

/** 人物匹配：先按 subject 精确匹配；没有精确 QQ 人物才按 name:<名> 归一化匹配，同名多于一个宁可不注入。 */
function matchPerson(people: Record<string, MemoryPerson>, speaker: { subject: string; name: string }): MemoryPerson | undefined {
  const exact = people[speaker.subject];
  if (exact) return exact;
  const normalizedName = normalizeMatchText(speaker.name).trim();
  if (!normalizedName) return undefined;
  const byName = Object.values(people).filter(
    (person) => person.subject.startsWith("name:") && normalizeMatchText(person.subject.slice(5)).trim() === normalizedName,
  );
  return byName.length === 1 ? byName[0] : undefined;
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

/** 单人一行：事实在前（按本轮话题相关性优先，再按时间倒序取前 3 条，带 YYYY-MM 锚点），风格与口头禅在后；超预算时从后往前丢整段。 */
function personBlock(person: MemoryPerson, display: string, normalizedQuery?: string): string | undefined {
  const safeDisplay = sectionSafe(display);
  const activeFacts = person.facts.filter((fact) => fact.invalidAt === undefined);
  const facts = normalizedQuery
    ? activeFacts
        .map((fact) => ({ fact, relevance: scoreFactRelevance(fact.text, normalizedQuery) }))
        .sort((a, b) => b.relevance - a.relevance || b.fact.at - a.fact.at)
        .slice(0, 3)
        .map((entry) => entry.fact)
    : activeFacts.sort((a, b) => b.at - a.at).slice(0, 3);
  const segments: string[] = [];
  const factText = facts
    .map((fact) => ({ text: sectionSafe(fact.text), at: fact.at }))
    .filter((fact) => fact.text.length > 0)
    .map((fact) => `${fact.text}（${monthAnchor(fact.at)}）`)
    .join("；");
  if (factText) segments.push(factText);
  if (person.style) segments.push(`风格：${sectionSafe(person.style)}`);
  if (person.catchphrases.length > 0) segments.push(`口头禅：${person.catchphrases.map(sectionSafe).join(" / ")}`);
  if (segments.length === 0) return undefined;
  const prefix = `- ${safeDisplay}：`;
  const total = () => prefix.length + segments.join("；").length;
  while (total() > PERSON_BUDGET && segments.length > 1) segments.pop();
  if (total() > PERSON_BUDGET) {
    // 单段仍超预算：按码点截断该段（保持完整行且不切碎 UTF-16 代理对）
    const budget = Math.max(1, PERSON_BUDGET - prefix.length);
    const chars = [...segments[0]];
    let len = 0;
    let count = 0;
    for (const ch of chars) {
      if (count > 0 && len + ch.length > budget) break;
      len += ch.length;
      count += 1;
    }
    segments[0] = chars.slice(0, Math.max(1, count)).join("");
  }
  return `${prefix}${segments.join("；")}`;
}

/** 命中判定：归一化正文里出现归一化 key（忽略首尾空白）即算命中。 */
function hitNormalized(normalizedText: string, key: string): boolean {
  const needle = normalizeMatchText(key).trim();
  return needle.length > 0 && normalizedText.includes(needle);
}

/**
 * section 整体（兼容入口，标题 + 稳定块 + 动态块）：body 为空或没有 scope 时不注入（undefined）。
 * 生产装配已改走 renderStableMemorySection（快照）+ renderDynamicMemoryHint（尾段）；
 * 标题拼装仍只在本文件，四处文案 key 的引用都留在这里，messages.md 不会出现死文案。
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
