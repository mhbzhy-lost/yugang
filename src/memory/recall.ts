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
import { MEMORY_CAPS, type MemoryCard, type MemoryLore, type MemoryPerson, type MemoryState } from "./model.ts";
import { renderDynamicSelection, selectRuleDynamicMemory } from "./render.ts";
import type { RoundScope } from "./scope.ts";
import { cosineDot, embedRecallQuery, readOrWarmMemoryVectors } from "./vectors.ts";

export const MEMORY_PERSON_SEMANTIC_THRESHOLD = 0.58;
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
}

function latestDisplayName(person: MemoryPerson): string | undefined {
  for (let i = person.names.length - 1; i >= 0; i--) {
    const trimmed = person.names[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isNameMentioned(text: string, person: MemoryPerson): boolean {
  for (const rawName of person.names) {
    const trimmed = rawName.trim();
    if ([...trimmed].length < MEMORY_MENTION_NAME_MIN_CHARS) continue;
    if (text.includes(trimmed)) return true;
  }
  return false;
}

function hasAnyMemoryContent(state: MemoryState): boolean {
  return Object.keys(state.people).length > 0 || state.lore.length > 0 || state.cards.length > 0;
}

export async function recallDynamicMemoryHint(
  state: MemoryState,
  scope: RoundScope | undefined,
  messages: Record<string, string>,
  options?: HybridRecallOptions,
): Promise<string | undefined> {
  if (!scope) return undefined;

  const mode = options?.mode ?? "answer";
  const rule = selectRuleDynamicMemory(state, scope);
  const presentPeople = mode === "ambient" ? [] : [...rule.presentPeople];
  const excludedSubjects = new Set<string>([
    ...rule.presentPeople.map((p) => p.person.subject),
    ...scope.speakers.map((s) => s.subject),
  ]);

  // 1. 提及未发言人物（字面命中 person.names，≥2 码点，取最新昵称，无昵称跳过）
  const mentionedPeople: { person: MemoryPerson; display: string }[] = [];
  const mentionedSubjects = new Set<string>();
  const literalMentioned = Object.values(state.people)
    .filter((person) => !excludedSubjects.has(person.subject) && isNameMentioned(scope.text, person))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const person of literalMentioned) {
    if (mentionedPeople.length >= MEMORY_MENTIONED_PEOPLE_CAP) break;
    const display = latestDisplayName(person);
    if (!display) continue;
    mentionedPeople.push({ person, display });
    mentionedSubjects.add(person.subject);
  }

  const lore: MemoryLore[] = [...rule.lore];
  const cards: MemoryCard[] = [...rule.cards];

  // 2. 语义补位（fail-open）：仅当有 embedder、cachePath、非空记忆且查询文本 ≥2 码点时触发
  const queryText = scope.text.trim();
  const needSemantic =
    options?.embedder !== undefined &&
    options?.cachePath !== undefined &&
    [...queryText].length >= 2 &&
    hasAnyMemoryContent(state) &&
    (lore.length < LORE_CAP || cards.length < CARDS_CAP || mentionedPeople.length < MEMORY_MENTIONED_PEOPLE_CAP);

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

      // 2c. 缺席人物语义补位（独立「提到的其他人」小节，最多 2 人，不挤掉 lore/cards）
      if (mentionedPeople.length < MEMORY_MENTIONED_PEOPLE_CAP && vecSnap.people.size > 0) {
        const semPeople: { person: MemoryPerson; display: string; score: number }[] = [];
        for (const person of Object.values(state.people)) {
          if (excludedSubjects.has(person.subject) || mentionedSubjects.has(person.subject)) continue;
          const display = latestDisplayName(person);
          if (!display) continue;
          const vec = vecSnap.people.get(person.subject);
          if (!vec) continue;
          const score = cosineDot(queryVec, vec);
          if (score >= MEMORY_PERSON_SEMANTIC_THRESHOLD) semPeople.push({ person, display, score });
        }
        semPeople.sort((a, b) => b.score - a.score || b.person.updatedAt - a.person.updatedAt);
        for (const entry of semPeople) {
          if (mentionedPeople.length >= MEMORY_MENTIONED_PEOPLE_CAP) break;
          mentionedPeople.push({ person: entry.person, display: entry.display });
        }
      }
    }
  }

  const budgetChars = mode === "ambient" ? MEMORY_AMBIENT_RENDER_CHARS : MEMORY_CAPS.dynamicRenderChars;
  return renderDynamicSelection({ presentPeople, lore, cards, mentionedPeople }, messages, budgetChars);
}
