/**
 * `/人格` 智能匹配器：支持无空格、1..N 序号、精确匹配（大小写不敏感）、唯一前缀/子串匹配与歧义候选提示。
 */

export type PersonaMatchResult =
  | { readonly kind: "match"; readonly persona: string }
  | { readonly kind: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly kind: "none" };

export function formatNumberedPersonaList(personas: readonly string[]): string {
  return personas.map((p, i) => `${i + 1}. ${p}`).join("\n");
}

export function resolvePersonaQuery(
  rawQuery: string,
  personas: readonly string[],
): PersonaMatchResult {
  const query = rawQuery.trim();
  if (!query || personas.length === 0) return { kind: "none" };

  // 1. 纯数字序号 1..N
  if (/^\d+$/.test(query)) {
    const idx = Number.parseInt(query, 10);
    if (idx >= 1 && idx <= personas.length) {
      return { kind: "match", persona: personas[idx - 1]! };
    }
    return { kind: "none" };
  }

  const lower = query.toLowerCase();

  // 2. 精确匹配（大小写不敏感）
  const exact = personas.find((p) => p.toLowerCase() === lower);
  if (exact !== undefined) return { kind: "match", persona: exact };

  // 3. 唯一前缀匹配
  const prefixMatches = personas.filter((p) => p.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1) return { kind: "match", persona: prefixMatches[0]! };
  if (prefixMatches.length > 1) return { kind: "ambiguous", candidates: prefixMatches };

  // 4. 唯一子串匹配
  const subMatches = personas.filter((p) => p.toLowerCase().includes(lower));
  if (subMatches.length === 1) return { kind: "match", persona: subMatches[0]! };
  if (subMatches.length > 1) return { kind: "ambiguous", candidates: subMatches };

  return { kind: "none" };
}
