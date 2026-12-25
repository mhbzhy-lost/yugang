import type { SessionEntry, TokenUsage } from "./ports.ts";

export const DEFAULT_COMPACT_MAX_TOKENS = 100_000;
export const MAX_PROFILE_THREADS = 5;
export const MAX_PROFILE_PROMISES = 5;
export const MAX_QUOTE_LENGTH = 40;
export const MAX_MOOD_LENGTH = 30;
export const MAX_CARD_RENDER_LENGTH = 300;
export const MAX_TAIL_ENTRIES = 50;
export const MAX_ACTIVE_MEMBERS = 5;

const ANCHOR_RE = /^\[m:\d+\]$/;
const JSON_FENCE_RE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

export interface CompactThresholdConfig {
  maxTokens?: number;
  byModel?: Readonly<Record<string, number>>;
}

export type ProfileItemStatus = "open" | "done";

export interface ProfileThread {
  quote: string;
  anchor: string;
  status: ProfileItemStatus;
}

export interface ProfilePromise {
  quote: string;
  status: ProfileItemStatus;
}

export interface ProfileCard {
  threads: ProfileThread[];
  promises: ProfilePromise[];
  mood: string;
}

export interface CompactionMeta {
  count: number;
  start: string;
  end: string;
  members?: readonly string[];
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveCompactThreshold(
  provider: string,
  model: string,
  compactConfig?: CompactThresholdConfig,
): number {
  const byModel = compactConfig?.byModel;
  if (byModel) {
    const exact = byModel[`${provider}/${model}`];
    if (isPositiveFinite(exact)) return exact;
    const byProvider = byModel[provider];
    if (isPositiveFinite(byProvider)) return byProvider;
  }
  if (isPositiveFinite(compactConfig?.maxTokens)) {
    return compactConfig.maxTokens;
  }
  return DEFAULT_COMPACT_MAX_TOKENS;
}

export function shouldTriggerCompaction(
  usage: TokenUsage | null | undefined,
  threshold: number,
  force: boolean,
): boolean {
  if (force) return true;
  if (!usage) return false;
  if (!Number.isFinite(usage.input) || !Number.isFinite(usage.cacheRead)) return false;
  return usage.input + usage.cacheRead >= threshold;
}

function hitAnyText(quote: string, texts: readonly string[]): boolean {
  return texts.some((text) => text.includes(quote));
}

function buildPrevQuotes(prevCard: ProfileCard | null): string[] {
  if (!prevCard) return [];
  return [
    ...prevCard.threads.map((item) => item.quote),
    ...prevCard.promises.map((item) => item.quote),
  ];
}

function parseJsonObject(rawJson: string): Record<string, unknown> | null {
  const trimmed = rawJson.trim();
  const fenced = JSON_FENCE_RE.exec(trimmed);
  const candidate = fenced?.[1] ? fenced[1].trim() : trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseAndVerifyProfileCard(
  rawJson: string,
  pageTexts: readonly string[],
  prevCard: ProfileCard | null,
): ProfileCard | null {
  const parsed = parseJsonObject(rawJson);
  if (!parsed) return null;

  const rawThreads = parsed.threads;
  const rawPromises = parsed.promises;
  const rawMood = parsed.mood;
  if (!Array.isArray(rawThreads) || !Array.isArray(rawPromises) || typeof rawMood !== "string") {
    return null;
  }

  const allowedTexts = [...pageTexts, ...buildPrevQuotes(prevCard)];
  const threadMap = new Map<string, ProfileThread>();
  for (const item of rawThreads) {
    if (!isRecord(item)) continue;
    if (typeof item.quote !== "string" || typeof item.anchor !== "string") continue;
    if (item.status !== "open" && item.status !== "done") continue;
    const quote = item.quote.trim();
    const anchor = item.anchor.trim();
    if (quote.length === 0 || quote.length > MAX_QUOTE_LENGTH) continue;
    if (!ANCHOR_RE.test(anchor)) continue;
    if (!hitAnyText(quote, allowedTexts)) continue;
    threadMap.set(quote, { quote, anchor, status: item.status });
  }

  const promiseMap = new Map<string, ProfilePromise>();
  for (const item of rawPromises) {
    if (!isRecord(item)) continue;
    if (typeof item.quote !== "string") continue;
    if (item.status !== "open" && item.status !== "done") continue;
    const quote = item.quote.trim();
    if (quote.length === 0 || quote.length > MAX_QUOTE_LENGTH) continue;
    if (!hitAnyText(quote, allowedTexts)) continue;
    promiseMap.set(quote, { quote, status: item.status });
  }

  if (rawThreads.length > 0 && threadMap.size === 0) return null;
  if (rawPromises.length > 0 && promiseMap.size === 0) return null;

  // Merge surviving open items from prevCard (evict old open items with zero hits on current page).
  if (prevCard) {
    for (const oldThread of prevCard.threads) {
      if (oldThread.status !== "open") continue;
      if (threadMap.has(oldThread.quote)) continue;
      if (hitAnyText(oldThread.quote, pageTexts)) {
        threadMap.set(oldThread.quote, { ...oldThread });
      }
    }
    for (const oldPromise of prevCard.promises) {
      if (oldPromise.status !== "open") continue;
      if (promiseMap.has(oldPromise.quote)) continue;
      if (hitAnyText(oldPromise.quote, pageTexts)) {
        promiseMap.set(oldPromise.quote, { ...oldPromise });
      }
    }
  }

  const mood = (rawMood ?? "").trim().slice(0, MAX_MOOD_LENGTH);
  return {
    threads: Array.from(threadMap.values()).slice(0, MAX_PROFILE_THREADS),
    promises: Array.from(promiseMap.values()).slice(0, MAX_PROFILE_PROMISES),
    mood,
  };
}

function formatCardLines(card: ProfileCard, meta: CompactionMeta): string {
  const lines: string[] = [`（前情 ${meta.count} 条 · ${meta.start} ~ ${meta.end}）`];
  const members = (meta.members ?? []).slice(0, MAX_ACTIVE_MEMBERS);
  if (members.length > 0) {
    lines.push(`活跃成员：${members.join("、")}`);
  }
  if (card.threads.length > 0) {
    lines.push("进行中的话头/梗：");
    for (const thread of card.threads) {
      const label = thread.status === "open" ? "进行中" : "已完结";
      lines.push(`- 「${thread.quote}」${thread.anchor}（${label}）`);
    }
  }
  if (card.promises.length > 0) {
    lines.push("你的未完话头与承诺：");
    for (const promise of card.promises) {
      const label = promise.status === "open" ? "未兑现" : "已兑现";
      lines.push(`- 「${promise.quote}」（${label}）`);
    }
  }
  if (card.mood.length > 0) {
    lines.push(`氛围：${card.mood}`);
  }
  return lines.join("\n");
}

function dropLastWhere<T>(items: T[], predicate: (item: T) => boolean): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined && predicate(item)) {
      items.splice(i, 1);
      return true;
    }
  }
  return false;
}

function trimCardToLimit(card: ProfileCard, meta: CompactionMeta): string {
  const working: ProfileCard = {
    threads: card.threads.map((item) => ({ ...item })),
    promises: card.promises.map((item) => ({ ...item })),
    mood: card.mood,
  };

  let rendered = formatCardLines(working, meta);
  while (rendered.length > MAX_CARD_RENDER_LENGTH) {
    if (dropLastWhere(working.threads, (item) => item.status === "done")) {
      rendered = formatCardLines(working, meta);
      continue;
    }
    if (dropLastWhere(working.promises, (item) => item.status === "done")) {
      rendered = formatCardLines(working, meta);
      continue;
    }
    if (working.threads.length > 0) {
      working.threads.pop();
      rendered = formatCardLines(working, meta);
      continue;
    }
    if (working.promises.length > 0) {
      working.promises.pop();
      rendered = formatCardLines(working, meta);
      continue;
    }
    if (working.mood.length > 0) {
      const overflow = rendered.length - MAX_CARD_RENDER_LENGTH;
      working.mood =
        overflow >= working.mood.length
          ? ""
          : working.mood.slice(0, working.mood.length - overflow);
      rendered = formatCardLines(working, meta);
      continue;
    }
    return rendered.slice(0, MAX_CARD_RENDER_LENGTH);
  }
  return rendered;
}

function formatTailEntry(entry: SessionEntry): string {
  const tag = entry.mediaTag ? ` ${entry.mediaTag}` : "";
  const prefix = entry.sender
    ? `${entry.sender}: `
    : entry.role === "assistant"
      ? "assistant: "
      : "";
  return `${prefix}${entry.text}${tag}`.trim();
}

export function renderCompactedPage(
  card: ProfileCard | null,
  meta: CompactionMeta,
  tailEntries: readonly SessionEntry[],
): string {
  const header =
    card === null
      ? `（前情 ${meta.count} 条 · ${meta.start} ~ ${meta.end}）`
      : trimCardToLimit(card, meta);
  const tailLines = tailEntries.slice(-MAX_TAIL_ENTRIES).map(formatTailEntry);
  if (tailLines.length === 0) return header;
  return `${header}\n\n${tailLines.join("\n")}`;
}
