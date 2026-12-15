/**
 * installPersonaLore：人格按需背景（`prompt/personas/<名>/lore.md`）的轮内只读混合召回器。
 *
 * 与长期记忆（`memoryKeyByConversation`）解耦：
 * - 覆盖群聊与私聊（只要非 `worker:*`），但完全不碰长期记忆库；
 * - 仅当显式配置 `personaLoreVectorsPath` 且存在 `memoryEmbedder` 时启用懒预热语义兜底，
 *   无启动期预热，零 DB 写入、零 system section 改动（保护前缀缓存）；
 * - 每轮有命中时打 1 行轻量归因日志（人格 / 规则词条 / 语义词条与分数），热路径冷缓存短路另打 1 行，
 *   绝不打印群消息原文或密钥；完整的只读召回效果报表见 `scripts/lore.ts --report`。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { recallPersonaLoreDetailed } from "../prompt/lore.ts";
import type { FishBase } from "./base.ts";
import { DEFAULT_PERSONA } from "./types.ts";

export interface PersonaLoreParts {
  recallPersonaLoreHint(
    conversationId: ConversationId,
    texts: readonly (string | undefined)[],
    options?: { semanticText?: string; awaitWarm?: boolean },
  ): Promise<string | undefined>;
}

export function installPersonaLore(state: FishBase): PersonaLoreParts {
  async function recallPersonaLoreHint(
    conversationId: ConversationId,
    texts: readonly (string | undefined)[],
    options?: { semanticText?: string; awaitWarm?: boolean },
  ): Promise<string | undefined> {
    const persona = state.personaByConversation.get(String(conversationId));
    if (!persona) return undefined;
    const entries = persona === DEFAULT_PERSONA
      ? state.prompts.personaLore
      : state.prompts.personas[persona]?.lore;
    if (!entries || entries.length === 0) return undefined;

    const embedder = state.options.memoryEmbedder;
    const cachePath = state.options.personaLoreVectorsPath;
    const detailed = await recallPersonaLoreDetailed(entries, texts, state.prompts.messages, {
      ...(embedder && cachePath ? { embedder, cachePath } : {}),
      ...(options?.semanticText !== undefined ? { semanticText: options.semanticText } : {}),
      ...(options?.awaitWarm !== undefined ? { awaitWarm: options.awaitWarm } : {}),
    });
    if (detailed.hint) {
      console.log(
        `[鱼缸] persona-lore persona=${persona} rule=[${detailed.ruleIds.join(",")}] semantic=[${detailed.semanticHits.map((h) => `${h.id}:${h.score.toFixed(2)}`).join(",")}]`,
      );
    }
    if (detailed.coldCacheShortCircuit) {
      console.log(`[鱼缸] persona-lore persona=${persona} cold_cache_skip`);
    }
    return detailed.hint;
  }

  return { recallPersonaLoreHint };
}
