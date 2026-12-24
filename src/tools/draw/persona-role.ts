/**
 * 主鱼人格名 → 本地画图 LoRA 角色 key 映射（仅聊图极速模式自动注入当前出镜人格使用）。
 */
import { CHARACTERS } from "../characters.ts";

export const PERSONA_DRAW_ROLE_MAP: Readonly<Record<string, string>> = Object.freeze({
  claude: "claude",
  gemini: "gemini",
  grok: "grok",
  qwen: "qwen",
  "鲸鱼娘": "deepseek",
  "爱莉希雅": "elysia",
  "凯尔希": "kaltsit",
});

const CHARACTER_BY_KEY = new Map(CHARACTERS.map((entry) => [entry.key, entry]));

export interface PersonaDrawRole {
  readonly persona: string;
  readonly characterKey?: string;
  readonly label?: string;
}

export function resolvePersonaDrawRole(personaName: string | undefined): PersonaDrawRole {
  const persona = (personaName ?? "").trim() || "默认";
  const characterKey = PERSONA_DRAW_ROLE_MAP[persona];
  if (!characterKey) return { persona };
  const entry = CHARACTER_BY_KEY.get(characterKey);
  if (!entry) return { persona };
  return { persona, characterKey: entry.key, label: entry.name };
}
