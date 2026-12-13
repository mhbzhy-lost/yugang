/**
 * 长期记忆规则 + 语义向量混合动态召回（路线 B）。
 *
 * - 与 render.ts 共用 selectRuleDynamicMemory / renderDynamicSelectionWithKeys 渲染核心；
 * - 块顺序：群里的说法（词面优先 + 语义补位）→ 你还记得（规则优先 + 语义补位）；
 *   人物画像已迁入头部冻结快照（renderStableMemorySection），轮内动态召回不再渲染人物；
 * - ambient（自由拍）模式正文预算收紧到 350 字，防止同页膨胀；
 * - 严格 fail-open：无 embedder / 短文本 / 超时 / 异常自动退回纯规则结果，且对记忆 doc 零写入。
 */
import type { EmbeddingClient } from "../slang/embed.ts";
import type { MemoryRecallCooldown } from "./cooldown.ts";
import { MEMORY_CAPS, type MemoryCard, type MemoryLore, type MemoryState } from "./model.ts";
import {
  cardCooldownKey,
  loreCooldownKey,
  renderDynamicSelectionWithKeys,
  selectRuleDynamicMemory,
} from "./render.ts";
import type { RoundScope } from "./scope.ts";
import { cosineDot, embedRecallQuery, readOrWarmMemoryVectors } from "./vectors.ts";

export const MEMORY_LORE_SEMANTIC_THRESHOLD = 0.56;
export const MEMORY_CARD_SEMANTIC_THRESHOLD = 0.54;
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
  const lore: MemoryLore[] = [...rule.lore];
  const cards: MemoryCard[] = [...rule.cards];

  // 语义补位（fail-open）：仅对 lore/cards 做话题语义补位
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
      // lore 语义补位（词面命中已在前）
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

      // cards 语义补位（规则命中已在前）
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
  const rendered = renderDynamicSelectionWithKeys({ lore, cards }, messages, budgetChars);
  if (!rendered) return undefined;
  if (cooldown) cooldown.markEmitted(rendered.emittedKeys, currentTurn);
  return rendered.text;
}
