/**
 * 长期记忆纯语义向量动态召回（规则硬匹配已淘汰）。
 *
 * - 只按语义向量余弦相似度选条目：lore（≥ MEMORY_LORE_SEMANTIC_THRESHOLD，上限 5）与
 *   cards（≥ MEMORY_CARD_SEMANTIC_THRESHOLD，综合分 0.7*sim + 0.3*importance 归一，上限 2）；
 *   keys 词面命中与在场人物规则硬匹配一律不再触发召回；
 * - 人物画像已迁入头部冻结快照（renderStableMemorySection），轮内动态召回不渲染人物；
 * - ambient（自由拍）模式正文预算收紧到 350 字，防止同页膨胀；
 * - 保留每页 cooldown（同页跨轮去重）与 ambient 预算；
 * - 严格 fail-open：无 embedder / 缺 cachePath / query 过短 / 向量未就绪 / 超时 / 熔断 / 异常
 *   一律静默返回 undefined，且对记忆 doc 零写入。
 */
import type { EmbeddingClient } from "../slang/embed.ts";
import type { MemoryRecallCooldown } from "./cooldown.ts";
import { MEMORY_CAPS, type MemoryCard, type MemoryLore, type MemoryState } from "./model.ts";
import { cardCooldownKey, loreCooldownKey, renderDynamicSelectionWithKeys } from "./render.ts";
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

  const opts: HybridRecallOptions = options ?? {};
  const mode = opts.mode ?? "answer";
  const cooldown = opts.cooldown;
  // 轮次必须先推进：空闲轮（无命中 / 无 embedder）也要衰减同页冷却窗口
  const currentTurn = cooldown ? cooldown.nextTurn() : 0;
  const isCooling = cooldown ? (key: string) => cooldown.isCooling(key, currentTurn) : undefined;

  const embedder = opts.embedder;
  const cachePath = opts.cachePath;
  if (embedder === undefined || cachePath === undefined) return undefined;

  const queryText = (scope.semanticText !== undefined ? scope.semanticText : scope.text).trim();
  if ([...queryText].length < 2) return undefined;
  if (!hasAnySemanticCandidate(state)) return undefined;

  const lore: MemoryLore[] = [];
  const cards: MemoryCard[] = [];

  try {
    const [vecSnap, queryVec] = await Promise.all([
      readOrWarmMemoryVectors({
        cachePath,
        state,
        embedder,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        awaitWarm: opts.awaitWarm,
      }),
      embedRecallQuery(queryText, embedder, {
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
      }),
    ]);

    if (!queryVec) return undefined;

    if (vecSnap.lore.size > 0) {
      const semLore: { item: MemoryLore; score: number }[] = [];
      for (const item of state.lore) {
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

    if (vecSnap.cards.size > 0) {
      const semCards: { card: MemoryCard; score: number }[] = [];
      for (const card of state.cards) {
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
  } catch {
    // 超时 / 熔断 / 上游异常一律静默降级：绝不退回规则硬匹配
    return undefined;
  }

  if (lore.length === 0 && cards.length === 0) return undefined;

  const budgetChars = mode === "ambient" ? MEMORY_AMBIENT_RENDER_CHARS : MEMORY_CAPS.dynamicRenderChars;
  const rendered = renderDynamicSelectionWithKeys({ lore, cards }, messages, budgetChars);
  if (!rendered) return undefined;
  if (cooldown) cooldown.markEmitted(rendered.emittedKeys, currentTurn);
  return rendered.text;
}
