import type { MemoryFactEntry } from "./ports_ext.ts";

export const PENDING_CAP = 200;

export const MEMORY_LIMITS = {
  PENDING_CAP,
  people: 12,
  factsPerPerson: 8,
  textPerPerson: 320,
  namesPerPerson: 5,
  styleChars: 120,
  catchphrasesPerPerson: 8,
  catchphraseChars: 24,
  lore: 40,
  loreKeysMax: 5,
  loreKeyCharsMax: 10,
  loreTextCharsMax: 60,
  cards: 60,
  cardKeysMax: 5,
  cardSubjectsMax: 8,
  cardTextCharsMax: 80,
  factMaxChars: 40,
  expireMaxPerPage: 5,
  expireQuoteMax: 60,
  recallCooldownRounds: 4,
  extractKnownInputMaxChars: 8000,
  compatTotalChars: 900,
} as const;

export function codePointLength(text: string): number {
  let count = 0;
  for (const _ch of text) count += 1;
  return count;
}

export function sliceCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let out = "";
  let count = 0;
  for (const ch of text) {
    if (count >= maxCodePoints) break;
    out += ch;
    count += 1;
  }
  return out;
}

export interface MemoryLimitsEnforcementResult {
  facts: MemoryFactEntry[];
  evictedIds: string[];
  truncatedIds: string[];
}

export function enforceMemoryLimits(
  facts: readonly MemoryFactEntry[],
): MemoryLimitsEnforcementResult {
  const evictedIds: string[] = [];
  const truncatedIds: string[] = [];
  const active: MemoryFactEntry[] = [];
  const expired: MemoryFactEntry[] = [];

  for (const raw of facts) {
    if (raw.expired) {
      expired.push(raw);
      continue;
    }
    const maxText =
      raw.doc === "people"
        ? MEMORY_LIMITS.factMaxChars
        : raw.doc === "lore"
          ? MEMORY_LIMITS.loreTextCharsMax
          : MEMORY_LIMITS.cardTextCharsMax;
    const text = sliceCodePoints(raw.text, maxText);
    const maxKeys = raw.doc === "lore" ? MEMORY_LIMITS.loreKeysMax : MEMORY_LIMITS.cardKeysMax;
    const keys = raw.keys
      ?.slice(0, maxKeys)
      .map((k) => (raw.doc === "lore" ? sliceCodePoints(k, MEMORY_LIMITS.loreKeyCharsMax) : k));
    const changed =
      text !== raw.text ||
      (raw.keys !== undefined && JSON.stringify(keys) !== JSON.stringify(raw.keys));
    if (changed) truncatedIds.push(raw.id);
    active.push({
      ...raw,
      text,
      ...(keys !== undefined ? { keys } : {}),
    });
  }

  const byPeople = new Map<string, MemoryFactEntry[]>();
  const lore: MemoryFactEntry[] = [];
  const cards: MemoryFactEntry[] = [];
  for (const f of active) {
    if (f.doc === "people") {
      const list = byPeople.get(f.subject) ?? [];
      list.push(f);
      byPeople.set(f.subject, list);
    } else if (f.doc === "lore") {
      lore.push(f);
    } else {
      cards.push(f);
    }
  }

  const keepFrom = (list: MemoryFactEntry[], cap: number): MemoryFactEntry[] => {
    const sorted = [...list].sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    if (sorted.length <= cap) return sorted;
    for (const d of sorted.slice(0, sorted.length - cap)) evictedIds.push(d.id);
    return sorted.slice(sorted.length - cap);
  };

  const keptPeople = [...byPeople.entries()]
    .map(([subject, list]) => {
      const capped = keepFrom(list, MEMORY_LIMITS.factsPerPerson);
      while (
        capped.length > 0 &&
        capped.reduce((n, f) => n + codePointLength(f.text), 0) > MEMORY_LIMITS.textPerPerson
      ) {
        const drop = capped.shift();
        if (drop) evictedIds.push(drop.id);
      }
      return { subject, list: capped, latest: capped.at(-1)?.updatedAtMs ?? 0 };
    })
    .filter((g) => g.list.length > 0)
    .sort((a, b) => a.latest - b.latest);

  if (keptPeople.length > MEMORY_LIMITS.people) {
    for (const d of keptPeople.slice(0, keptPeople.length - MEMORY_LIMITS.people)) {
      for (const f of d.list) evictedIds.push(f.id);
    }
    keptPeople.splice(0, keptPeople.length - MEMORY_LIMITS.people);
  }

  return {
    facts: [
      ...keptPeople.flatMap((g) => g.list),
      ...keepFrom(lore, MEMORY_LIMITS.lore),
      ...keepFrom(cards, MEMORY_LIMITS.cards),
      ...expired,
    ],
    evictedIds,
    truncatedIds,
  };
}
