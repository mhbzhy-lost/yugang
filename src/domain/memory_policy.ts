import type { MemoryFactEntry, MemoryPendingItem } from "./ports_ext.ts";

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

const HEX18_RE = /^[0-9a-f]{18}$/i;
const PENDING_ID_RE = /^(p-[0-9a-f]{18})(?:#([0-9]{2,}))?$/;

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

export function makePendingId(hex18: string): string {
  const normalized = hex18.trim().toLowerCase();
  if (!HEX18_RE.test(normalized)) {
    throw new Error(`Invalid pending id hex18: ${hex18}`);
  }
  return `p-${normalized}`;
}

export function parsePendingId(id: string): { parentId: string; childIndex?: number } | null {
  const match = PENDING_ID_RE.exec(id.trim());
  if (!match) return null;
  const parentId = match[1];
  if (!parentId) return null;
  const childRaw = match[2];
  return childRaw !== undefined
    ? { parentId, childIndex: Number.parseInt(childRaw, 10) }
    : { parentId };
}

export function formatPendingChildId(parentId: string, seq: number): string {
  const parsed = parsePendingId(parentId);
  if (!parsed || parsed.childIndex !== undefined)
    throw new Error(`Invalid parent pending id: ${parentId}`);
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`Invalid pending child seq: ${seq}`);
  return `${parsed.parentId}#${String(seq).padStart(2, "0")}`;
}

export function allocatePendingChildIds(
  parentId: string,
  count: number,
  existingIds: readonly string[] = [],
): string[] {
  const parsedParent = parsePendingId(parentId);
  if (!parsedParent || parsedParent.childIndex !== undefined) {
    throw new Error(`Invalid parent pending id: ${parentId}`);
  }
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`Invalid child allocation count: ${count}`);
  }
  let maxIndex = 0;
  for (const raw of existingIds) {
    const parsed = parsePendingId(raw);
    if (
      parsed?.parentId === parsedParent.parentId &&
      parsed.childIndex &&
      parsed.childIndex > maxIndex
    ) {
      maxIndex = parsed.childIndex;
    }
  }
  return Array.from({ length: count }, (_, i) =>
    formatPendingChildId(parsedParent.parentId, maxIndex + i + 1),
  );
}

export function enqueuePendingItems(
  existing: readonly MemoryPendingItem[],
  incoming: readonly MemoryPendingItem[],
  cap = PENDING_CAP,
): { items: MemoryPendingItem[]; evictedIds: string[] } {
  const effectiveCap = Math.max(0, Math.floor(cap));
  const combined = [...existing, ...incoming];
  if (combined.length <= effectiveCap) {
    return { items: combined, evictedIds: [] };
  }
  const dropCount = combined.length - effectiveCap;
  const evicted = combined.slice(0, dropCount);
  return {
    items: combined.slice(dropCount),
    evictedIds: evicted.map((item) => item.id),
  };
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function canonicalPendingPayload(item: MemoryPendingItem): string {
  const keys = item.keys ? [...item.keys].join("\u001f") : "";
  return [
    item.id,
    item.parentId ?? "",
    item.persona,
    item.sourceSessionKey,
    item.doc,
    item.action,
    item.targetId ?? "",
    item.subject,
    item.text,
    keys,
    item.quote ?? "",
    String(item.createdAtMs),
  ].join("\u001e");
}

export function computePendingFingerprint(
  itemOrItems: MemoryPendingItem | readonly MemoryPendingItem[],
): string {
  const items = Array.isArray(itemOrItems)
    ? [...itemOrItems].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : [itemOrItems as MemoryPendingItem];
  const joined = items.map(canonicalPendingPayload).join("\u001d");
  const laneA = fnv1a32(joined, 0x811c9dc5);
  const laneB = fnv1a32(`b:${joined}`, 0x9e3779b9);
  return `fp-${laneA}${laneB}`;
}

export function checkPendingOptimisticLock(
  expectedFingerprint: string,
  currentItemOrItems: MemoryPendingItem | readonly MemoryPendingItem[] | undefined,
): { ok: boolean; actualFingerprint?: string } {
  if (
    !currentItemOrItems ||
    (Array.isArray(currentItemOrItems) && currentItemOrItems.length === 0)
  ) {
    return { ok: false };
  }
  const actualFingerprint = computePendingFingerprint(currentItemOrItems);
  return { ok: actualFingerprint === expectedFingerprint, actualFingerprint };
}

export type BatchTargetValidationResult =
  | { ok: true }
  | {
      ok: false;
      missingTargetId: string;
      itemId: string;
      action: "EXPIRE" | "SUPERSEDE";
      reason: string;
    };

export function validatePendingBatchTargets(
  batch: readonly MemoryPendingItem[],
  knownFacts: readonly MemoryFactEntry[],
): BatchTargetValidationResult {
  const activeById = new Map<string, MemoryFactEntry>();
  for (const fact of knownFacts) {
    if (!fact.expired) {
      activeById.set(fact.id, fact);
    }
  }
  for (const item of batch) {
    if (item.action !== "EXPIRE" && item.action !== "SUPERSEDE") {
      continue;
    }
    const targetId = item.targetId?.trim() ?? "";
    if (!targetId) {
      return {
        ok: false,
        missingTargetId: "",
        itemId: item.id,
        action: item.action,
        reason: `${item.action} 缺少目标 id`,
      };
    }
    const found = activeById.get(targetId);
    if (!found || found.doc !== item.doc) {
      return {
        ok: false,
        missingTargetId: targetId,
        itemId: item.id,
        action: item.action,
        reason: `目标 ${targetId} 不存在于对应层或已失效`,
      };
    }
  }
  return { ok: true };
}

export function validateExpireBatchLimit(items: readonly MemoryPendingItem[]): {
  ok: boolean;
  expireCount: number;
  invalidQuoteIds: string[];
} {
  let expireCount = 0;
  const invalidQuoteIds: string[] = [];
  for (const item of items) {
    if (item.action !== "EXPIRE") continue;
    expireCount += 1;
    if (item.quote !== undefined && codePointLength(item.quote) > MEMORY_LIMITS.expireQuoteMax) {
      invalidQuoteIds.push(item.id);
    }
  }
  return {
    ok: expireCount <= MEMORY_LIMITS.expireMaxPerPage && invalidQuoteIds.length === 0,
    expireCount,
    invalidQuoteIds,
  };
}

export interface PendingSignals {
  knownPeopleCount: number;
  factConflictCount: number;
  tags: string[];
}

export function computePendingSignals(
  items: readonly MemoryPendingItem[],
  knownFacts: readonly MemoryFactEntry[],
): PendingSignals {
  const activeFacts = knownFacts.filter((f) => !f.expired);
  const knownPeopleSubjects = new Set<string>();
  const activeByKey = new Map<string, MemoryFactEntry[]>();

  for (const fact of activeFacts) {
    if (fact.doc === "people") {
      knownPeopleSubjects.add(fact.subject);
    }
    const key = `${fact.doc}\u0000${fact.subject}`;
    const list = activeByKey.get(key) ?? [];
    list.push(fact);
    activeByKey.set(key, list);
  }

  let knownPeopleCount = 0;
  let factConflictCount = 0;
  const seenKnownPeople = new Set<string>();

  for (const item of items) {
    if (
      item.doc === "people" &&
      knownPeopleSubjects.has(item.subject) &&
      !seenKnownPeople.has(item.subject)
    ) {
      seenKnownPeople.add(item.subject);
      knownPeopleCount += 1;
    }
    if (item.action === "SUPERSEDE" || item.action === "EXPIRE") {
      factConflictCount += 1;
      continue;
    }
    const existing = activeByKey.get(`${item.doc}\u0000${item.subject}`);
    if (existing?.some((f) => f.text !== item.text)) factConflictCount += 1;
  }

  const tags: string[] = [];
  if (knownPeopleCount > 0) tags.push(`已知人物×${knownPeopleCount}`);
  if (factConflictCount > 0) tags.push(`事实冲突×${factConflictCount}`);
  return { knownPeopleCount, factConflictCount, tags };
}

export function formatPendingSignalsLabel(signals: PendingSignals): string {
  return signals.tags.join(" ");
}
