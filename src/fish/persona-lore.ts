/**
 * installPersonaLore：人格按需背景（`prompt/personas/<名>/lore.md`）的轮内只读召回器。
 *
 * 与长期记忆（`memoryKeyByConversation`）解耦：
 * - 覆盖群聊与私聊（只要非 `worker:*`），但完全不碰长期记忆库；
 * - 零 I/O、零 DB 写入、零 system section 改动（保护前缀缓存）。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { renderPersonaLoreHint } from "../prompt/lore.ts";
import type { FishBase } from "./base.ts";
import { DEFAULT_PERSONA } from "./types.ts";

export interface PersonaLoreParts {
  recallPersonaLoreHint(
    conversationId: ConversationId,
    texts: readonly (string | undefined)[],
  ): string | undefined;
}

export function installPersonaLore(state: FishBase): PersonaLoreParts {
  function recallPersonaLoreHint(
    conversationId: ConversationId,
    texts: readonly (string | undefined)[],
  ): string | undefined {
    const persona = state.personaByConversation.get(String(conversationId));
    if (!persona) return undefined;
    const entries = persona === DEFAULT_PERSONA
      ? state.prompts.personaLore
      : state.prompts.personas[persona]?.lore;
    if (!entries || entries.length === 0) return undefined;
    return renderPersonaLoreHint(entries, texts, state.prompts.messages);
  }

  return { recallPersonaLoreHint };
}
