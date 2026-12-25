import { MEMORY_LIMITS, codePointLength } from "./memory_policy.ts";
import type { MemoryFactEntry } from "./ports_ext.ts";

export const HEADER_SNAPSHOT_TITLE = "## 长期记忆（人物）";
export const HEADER_SNAPSHOT_MAX_CHARS = 2500;
export const HEADER_FACTS_PER_PERSON = 5;
export const HEADER_CHARS_PER_PERSON = 300;

export const DYNAMIC_RECALL_TITLE = "[记忆参考]";
export const DYNAMIC_RECALL_BODY_MAX_CHARS = 600;
export const DYNAMIC_LORE_BUDGET_CHARS = 200;
export const DYNAMIC_LORE_MAX_ITEMS = 5;
export const DYNAMIC_CARDS_BUDGET_CHARS = 240;
export const DYNAMIC_CARDS_MAX_ITEMS = 2;

const SUBHEADING_LORE = "### 设定";
const SUBHEADING_CARDS = "### 卡片";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function trimLinesToBudget(lines: readonly string[], maxChars: number): string[] {
  const kept = [...lines];
  while (kept.length > 0 && codePointLength(kept.join("\n")) > maxChars) {
    kept.pop();
  }
  return kept;
}

function cleanupOrphanSubheadings(lines: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    if (line.startsWith("### ")) {
      const next = lines[i + 1];
      if (next === undefined || next.startsWith("### ")) {
        continue;
      }
    }
    result.push(line);
  }
  return result;
}

export function renderMemoryHeaderSnapshot(
  people: readonly MemoryFactEntry[],
  maxTotalChars = HEADER_SNAPSHOT_MAX_CHARS,
): string {
  const groups = new Map<string, MemoryFactEntry[]>();
  for (const entry of people) {
    if (entry.doc !== "people" || entry.expired) continue;
    const list = groups.get(entry.subject) ?? [];
    list.push(entry);
    groups.set(entry.subject, list);
  }
  if (groups.size === 0) return "";

  const ranked = [...groups.entries()]
    .map(([subject, entries]) => {
      const sorted = [...entries].sort(
        (a, b) => b.updatedAtMs - a.updatedAtMs || compareText(a.id, b.id),
      );
      const latestAt = sorted[0]?.updatedAtMs ?? 0;
      return { subject, entries: sorted, latestAt };
    })
    .sort((a, b) => b.latestAt - a.latestAt || compareText(a.subject, b.subject));

  const lines: string[] = [HEADER_SNAPSHOT_TITLE];
  for (const person of ranked) {
    const chosen: string[] = [];
    const prefix = `- ${person.subject}：`;
    for (const fact of person.entries) {
      if (chosen.length >= HEADER_FACTS_PER_PERSON) break;
      const candidate = [...chosen, fact.text].join("；");
      if (codePointLength(`${prefix}${candidate}`) > HEADER_CHARS_PER_PERSON) {
        continue;
      }
      chosen.push(fact.text);
    }
    if (chosen.length > 0) {
      lines.push(`${prefix}${chosen.join("；")}`);
    }
  }

  if (lines.length === 1) return "";
  const trimmed = trimLinesToBudget(lines, maxTotalChars);
  if (trimmed.length <= 1) return "";
  return trimmed.join("\n");
}

function matchScore(entry: MemoryFactEntry, queryLower: string, senderLower: string): number {
  let score = 0;
  const subjectLower = entry.subject.toLowerCase();
  if (subjectLower && (senderLower === subjectLower || queryLower.includes(subjectLower))) {
    score += 3;
  }
  if (entry.keys) {
    for (const key of entry.keys) {
      const keyLower = key.trim().toLowerCase();
      if (keyLower && queryLower.includes(keyLower)) {
        score += 2;
      }
    }
  }
  return score;
}

function isOnCooldown(
  id: string,
  roundIndex: number,
  cooldownMap: ReadonlyMap<string, number>,
  cooldownRounds: number,
): boolean {
  const lastRound = cooldownMap.get(id);
  if (lastRound === undefined) return false;
  return roundIndex - lastRound < cooldownRounds;
}

interface TaggedLine {
  line: string;
  id?: string;
}

function selectSectionLines(
  entries: readonly MemoryFactEntry[],
  expectedDoc: "lore" | "cards",
  queryLower: string,
  senderLower: string,
  roundIndex: number,
  cooldownMap: ReadonlyMap<string, number>,
  cooldownRounds: number,
  maxItems: number,
  budgetChars: number,
): TaggedLine[] {
  const candidates: { entry: MemoryFactEntry; score: number }[] = [];
  for (const entry of entries) {
    if (entry.doc !== expectedDoc || entry.expired) continue;
    if (isOnCooldown(entry.id, roundIndex, cooldownMap, cooldownRounds)) continue;
    const score = matchScore(entry, queryLower, senderLower);
    if (score > 0) {
      candidates.push({ entry, score });
    }
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.entry.updatedAtMs - a.entry.updatedAtMs ||
      compareText(a.entry.id, b.entry.id),
  );

  const lines: TaggedLine[] = [];
  let usedChars = 0;
  for (const { entry } of candidates) {
    if (lines.length >= maxItems) break;
    const line = `- ${entry.subject}：${entry.text}`;
    const cost = codePointLength(line) + (lines.length > 0 ? 1 : 0);
    if (usedChars + cost > budgetChars) continue;
    lines.push({ line, id: entry.id });
    usedChars += cost;
  }
  return lines;
}

export interface DynamicRecallOptions {
  cooldownRounds?: number;
  bodyMaxChars?: number;
  loreBudgetChars?: number;
  loreMaxItems?: number;
  cardsBudgetChars?: number;
  cardsMaxItems?: number;
}

export interface DynamicRecallResult {
  text: string;
  recalledIds: string[];
}

export function renderDynamicMemoryRecall(
  lore: readonly MemoryFactEntry[],
  cards: readonly MemoryFactEntry[],
  queryText: string,
  sender: string,
  roundIndex: number,
  cooldownMap: ReadonlyMap<string, number>,
  opts: DynamicRecallOptions = {},
): DynamicRecallResult {
  const cooldownRounds = opts.cooldownRounds ?? MEMORY_LIMITS.recallCooldownRounds;
  const bodyMaxChars = opts.bodyMaxChars ?? DYNAMIC_RECALL_BODY_MAX_CHARS;
  const loreBudget = opts.loreBudgetChars ?? DYNAMIC_LORE_BUDGET_CHARS;
  const loreMax = opts.loreMaxItems ?? DYNAMIC_LORE_MAX_ITEMS;
  const cardsBudget = opts.cardsBudgetChars ?? DYNAMIC_CARDS_BUDGET_CHARS;
  const cardsMax = opts.cardsMaxItems ?? DYNAMIC_CARDS_MAX_ITEMS;

  const queryLower = queryText.toLowerCase();
  const senderLower = sender.trim().toLowerCase();

  const loreLines = selectSectionLines(
    lore,
    "lore",
    queryLower,
    senderLower,
    roundIndex,
    cooldownMap,
    cooldownRounds,
    loreMax,
    loreBudget,
  );
  const cardLines = selectSectionLines(
    cards,
    "cards",
    queryLower,
    senderLower,
    roundIndex,
    cooldownMap,
    cooldownRounds,
    cardsMax,
    cardsBudget,
  );

  const tagged: TaggedLine[] = [];
  if (loreLines.length > 0) {
    tagged.push({ line: SUBHEADING_LORE });
    tagged.push(...loreLines);
  }
  if (cardLines.length > 0) {
    tagged.push({ line: SUBHEADING_CARDS });
    tagged.push(...cardLines);
  }
  if (tagged.length === 0) {
    return { text: "", recalledIds: [] };
  }

  while (
    tagged.length > 0 &&
    codePointLength(tagged.map((item) => item.line).join("\n")) > bodyMaxChars
  ) {
    tagged.pop();
  }

  const cleanedLines = cleanupOrphanSubheadings(tagged.map((item) => item.line));
  if (cleanedLines.length === 0) {
    return { text: "", recalledIds: [] };
  }

  const recalledIds = tagged.flatMap((item) => (item.id ? [item.id] : []));

  return {
    text: `${DYNAMIC_RECALL_TITLE}\n${cleanedLines.join("\n")}`,
    recalledIds,
  };
}
