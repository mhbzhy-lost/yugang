/**
 * 长期记忆规则 + 语义向量混合动态召回（路线 B）。
 *
 * - 与 render.ts 共用 selectRuleDynamicMemory / renderDynamicSelection 渲染核心；
 * - 块顺序：在场人物（answer 模式）→ 群里的说法（词面优先 + 语义补位）→ 你还记得（规则优先 + 语义补位）
 *   → 提到的其他人（提及字面优先 + 语义补位，最多 2 人，展示名取 names.at(-1)，无昵称跳过）；
 * - ambient（自由拍）模式跳过在场人物，正文预算收紧到 350 字，防止每分钟重复贴在场画像导致同页膨胀；
 * - 严格 fail-open：无 embedder / 短文本 / 超时 / 异常自动退回纯规则结果，且对记忆 doc 零写入。
 */
import type { EmbeddingClient } from "../slang/embed.ts";
import type { MemoryRecallCooldown } from "./cooldown.ts";
import { MEMORY_CAPS, type MemoryCard, type MemoryLore, type MemoryPerson, type MemoryState } from "./model.ts";
import {
  cardCooldownKey,
  loreCooldownKey,
  normalizeMatchText,
  personCooldownKey,
  renderDynamicSelectionWithKeys,
  selectRuleDynamicMemory,
} from "./render.ts";
import type { RoundScope } from "./scope.ts";
import { cosineDot, embedRecallQuery, readOrWarmMemoryVectors } from "./vectors.ts";

export const MEMORY_LORE_SEMANTIC_THRESHOLD = 0.56;
export const MEMORY_CARD_SEMANTIC_THRESHOLD = 0.54;
export const MEMORY_MENTION_NAME_MIN_CHARS = 2;
export const MEMORY_MENTIONED_PEOPLE_CAP = 2;
export const MEMORY_AMBIENT_RENDER_CHARS = 350;

const LORE_CAP = 5;
const CARDS_CAP = 2;

export interface HybridRecallOptions {
  embedder?: EmbeddingClient;
  cachePath?: string;
  mode?: "answer" | "ambient";
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 仅测试或显式预热使用：等待缺失条目向量补算完成后再打分。 */
  awaitWarm?: boolean;
  /** 可选同页跨轮冷却器：跳过近期刚注入过同内容的条目，并将真实展示出的条目记入冷却。 */
  cooldown?: MemoryRecallCooldown;
}

function latestDisplayName(person: MemoryPerson): string | undefined {
  for (let i = person.names.length - 1; i >= 0; i--) {
    const trimmed = person.names[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isNameMentioned(normalizedText: string, person: MemoryPerson): boolean {
  for (const rawName of person.names) {
    const normalized = normalizeMatchText(rawName).trim();
    if ([...normalized].length < MEMORY_MENTION_NAME_MIN_CHARS) continue;
    if (normalizedText.includes(normalized)) return true;
  }
  return false;
}

function hasAnySemanticCandidate(state: MemoryState): boolean {
  return state.lore.length > 0 || state.cards.length > 0;
}

export async function recallDynamicMemoryHint(
  state: MemoryState,
  scope: RoundScope | undefined,
  messages: Record<string, string>,
  options?: HybridRecallOptions,
): Promise<string | undefined> {
  if (!scope) return undefined;

  const mode = options?.mode ?? "answer";
  const cooldown = options?.cooldown;
  const currentTurn = cooldown ? cooldown.nextTurn() : 0;
  const isCooling = cooldown ? (key: string) => cooldown.isCooling(key, currentTurn) : undefined;

  const rule = selectRuleDynamicMemory(state, scope, isCooling ? { isCooling } : undefined);
  const presentPeople = mode === "ambient" ? [] : [...rule.presentPeople];
  const excludedSubjects = new Set<string>([
    ...rule.presentPeople.map((p) => p.person.subject),
    ...scope.speakers.map((s) => s.subject),
  ]);

  // 1. 提及未发言人物（字面命中 person.names，NFKC+小写归一化，≥2 码点，取最新昵称，无昵称跳过）
  const normalizedScopeText = normalizeMatchText(scope.text);
  const mentionedPeople: { person: MemoryPerson; display: string }[] = [];
  const mentionedSubjects = new Set<string>();
  const literalMentioned = Object.values(state.people)
    .filter((person) => !excludedSubjects.has(person.subject) && isNameMentioned(normalizedScopeText, person))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const person of literalMentioned) {
    if (mentionedPeople.length >= MEMORY_MENTIONED_PEOPLE_CAP) break;
    const display = latestDisplayName(person);
    if (!display) continue;
    if (isCooling) {
      const key = personCooldownKey(person, display, normalizedScopeText);
      if (key && isCooling(key)) continue;
    }
    mentionedPeople.push({ person, display });
    mentionedSubjects.add(person.subject);
  }

  const lore: MemoryLore[] = [...rule.lore];
  const cards: MemoryCard[] = [...rule.cards];

  // 2. 语义补位（fail-open）：仅对 lore/cards 做话题语义补位（「提到的其他人」严格仅限字面提及，防止跨群误标）
  const queryText = (scope.semanticText !== undefined ? scope.semanticText : scope.text).trim();
  const needSemantic =
    options?.embedder !== undefined &&
    options?.cachePath !== undefined &&
    [...queryText].length >= 2 &&
    hasAnySemanticCandidate(state) &&
    (lore.length < LORE_CAP || cards.length < CARDS_CAP);

  if (needSemantic) {
    const embedder = options.embedder!;
    const cachePath = options.cachePath!;
    const [vecSnap, queryVec] = await Promise.all([
      readOrWarmMemoryVectors({
        cachePath,
        state,
        embedder,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        awaitWarm: options.awaitWarm,
      }),
      embedRecallQuery(queryText, embedder, {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }),
    ]);

    if (queryVec) {
      // 2a. lore 语义补位（词面命中已在前）
      if (lore.length < LORE_CAP && vecSnap.lore.size > 0) {
        const pickedLore = new Set(lore.map((item) => item.id));
        const semLore: { item: MemoryLore; score: number }[] = [];
        for (const item of state.lore) {
          if (pickedLore.has(item.id)) continue;
          if (isCooling && isCooling(loreCooldownKey(item))) continue;
          const vec = vecSnap.lore.get(item.id);
          if (!vec) continue;
          const score = cosineDot(queryVec, vec);
          if (score >= MEMORY_LORE_SEMANTIC_THRESHOLD) semLore.push({ item, score });
        }
        semLore.sort((a, b) => b.score - a.score || b.item.at - a.item.at);
        for (const entry of semLore) {
          if (lore.length >= LORE_CAP) break;
          lore.push(entry.item);
        }
      }

      // 2b. cards 语义补位（规则命中已在前）
      if (cards.length < CARDS_CAP && vecSnap.cards.size > 0) {
        const pickedCards = new Set(cards.map((card) => card.id));
        const semCards: { card: MemoryCard; score: number }[] = [];
        for (const card of state.cards) {
          if (pickedCards.has(card.id)) continue;
          if (isCooling && isCooling(cardCooldownKey(card))) continue;
          const vec = vecSnap.cards.get(card.id);
          if (!vec) continue;
          const sim = cosineDot(queryVec, vec);
          if (sim < MEMORY_CARD_SEMANTIC_THRESHOLD) continue;
          const impNorm = Math.min(5, Math.max(0, card.importance)) / 5;
          semCards.push({ card, score: 0.7 * sim + 0.3 * impNorm });
        }
        semCards.sort((a, b) => b.score - a.score || b.card.at - a.card.at);
        for (const entry of semCards) {
          if (cards.length >= CARDS_CAP) break;
          cards.push(entry.card);
        }
      }
    }
  }

  const budgetChars = mode === "ambient" ? MEMORY_AMBIENT_RENDER_CHARS : MEMORY_CAPS.dynamicRenderChars;
  const rendered = renderDynamicSelectionWithKeys({ presentPeople, lore, cards, mentionedPeople }, messages, budgetChars, scope.text);
  if (!rendered) return undefined;
  if (cooldown) cooldown.markEmitted(rendered.emittedKeys, currentTurn);
  return rendered.text;
}
