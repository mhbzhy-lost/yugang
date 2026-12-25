import type { HotlistItem } from "./ports_ext.ts";

export const NEWS_SECTION_SPACING_MS = 3000;
export const NEWS_SUMMARY_MAX_CODEPOINTS = 60;
export const NEWS_DEFAULT_MAX_OUTPUT = 5;
export const NEWS_HARD_MAX_OUTPUT = 10;
export const NEWS_DEFAULT_CLOSING = "以上为今日早报，明天见。";

const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const INLINE_URL_RE = /https?:\/\/\S+/gi;
const CASE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function formatShanghaiDate(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "日期未知";
  const z = Math.floor((ms + SHANGHAI_OFFSET_MS) / 86_400_000) + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function stripUrls(text: string): string {
  return text.replace(INLINE_URL_RE, "").replace(/\s+/g, " ").trim();
}

export function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxCodePoints) return chars.join("");
  return chars.slice(0, Math.max(0, maxCodePoints)).join("");
}

export function formatNewsCandidates(items: readonly HotlistItem[], broadcastDate: string): string {
  const lines = [`播报日期：${broadcastDate}`];
  for (const item of items) {
    const dateLabel = formatShanghaiDate(item.publishedAtMs);
    const title = stripUrls(item.title);
    const summary = item.summary ? stripUrls(item.summary) : "";
    const body = summary ? `${title} — ${summary}` : title;
    lines.push(`[${item.ref}] (${item.source} · ${dateLabel}) ${body}`);
  }
  return lines.join("\n");
}

export interface NewsDraftItem {
  summary: string;
  sourceRef: string;
}

export interface NewsDraftSection {
  topic: string;
  items: readonly NewsDraftItem[];
}

export interface AssembledNewsItem {
  summary: string;
  sourceRef: string;
  url: string;
  source: string;
}

export interface AssembledNewsSection {
  topic: string;
  text: string;
  items: readonly AssembledNewsItem[];
  links: readonly string[];
}

export interface AssembledNewsDigest {
  messages: readonly string[];
  links: readonly string[];
  sections: readonly AssembledNewsSection[];
  spacingMs: number;
}

function lookupSource(
  sourceMap: ReadonlyMap<string, HotlistItem> | Readonly<Record<string, HotlistItem>>,
  ref: string,
): HotlistItem | undefined {
  if (sourceMap instanceof Map) return sourceMap.get(ref);
  return Object.hasOwn(sourceMap, ref)
    ? (sourceMap as Readonly<Record<string, HotlistItem>>)[ref]
    : undefined;
}

function resolveTopicMaxOutput(
  topic: string,
  limits?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): number {
  const raw = !limits
    ? NEWS_DEFAULT_MAX_OUTPUT
    : limits instanceof Map
      ? (limits.get(topic) ?? NEWS_DEFAULT_MAX_OUTPUT)
      : Object.hasOwn(limits, topic)
        ? ((limits as Readonly<Record<string, number>>)[topic] ?? NEWS_DEFAULT_MAX_OUTPUT)
        : NEWS_DEFAULT_MAX_OUTPUT;
  if (!Number.isFinite(raw)) return NEWS_DEFAULT_MAX_OUTPUT;
  return Math.min(NEWS_HARD_MAX_OUTPUT, Math.max(1, Math.floor(raw)));
}

export function assembleNewsSections(
  draftSections: readonly NewsDraftSection[],
  sourceMap: ReadonlyMap<string, HotlistItem> | Readonly<Record<string, HotlistItem>>,
  broadcastDate: string,
  closing = NEWS_DEFAULT_CLOSING,
  maxOutputByTopic?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): AssembledNewsDigest {
  const validSections: { topic: string; items: AssembledNewsItem[] }[] = [];

  for (const section of draftSections) {
    const topic = section.topic.trim();
    if (!topic) continue;
    const cap = resolveTopicMaxOutput(topic, maxOutputByTopic);
    const assembledItems: AssembledNewsItem[] = [];
    for (const draft of section.items) {
      if (assembledItems.length >= cap) break;
      const ref = draft.sourceRef.trim();
      if (!ref) continue;
      const src = lookupSource(sourceMap, ref);
      if (!src || !src.url || !/^https?:\/\//i.test(src.url)) continue;
      const summary = truncateCodePoints(stripUrls(draft.summary), NEWS_SUMMARY_MAX_CODEPOINTS);
      if (!summary) continue;
      assembledItems.push({ summary, sourceRef: ref, url: src.url, source: src.source });
    }
    if (assembledItems.length > 0) {
      validSections.push({ topic, items: assembledItems });
    }
  }

  if (validSections.length === 0) {
    return { messages: [], links: [], sections: [], spacingMs: NEWS_SECTION_SPACING_MS };
  }

  const allLinks: string[] = [];
  const messages: string[] = [];
  const sections: AssembledNewsSection[] = [];
  const trimmedClosing = closing.trim();

  for (let i = 0; i < validSections.length; i++) {
    const sec = validSections[i];
    if (!sec) continue;
    const lines: string[] = [];
    if (i === 0) lines.push(`播报日期：${broadcastDate}`);
    lines.push(`【${sec.topic}】`);
    const secLinks: string[] = [];
    for (const item of sec.items) {
      lines.push(`- ${item.summary} (${item.url})`);
      secLinks.push(item.url);
      allLinks.push(item.url);
    }
    if (i === validSections.length - 1 && trimmedClosing) {
      lines.push(trimmedClosing);
    }
    const text = lines.join("\n");
    messages.push(text);
    sections.push({ topic: sec.topic, text, items: sec.items, links: secLinks });
  }

  return { messages, links: allLinks, sections, spacingMs: NEWS_SECTION_SPACING_MS };
}

export type SmokeNewsArgs = { ok: true; cases: string[] | null } | { ok: false; error: string };

export function parseSmokeNewsArgs(argv: readonly string[]): SmokeNewsArgs {
  if (argv.length === 0) return { ok: true, cases: null };
  let raw: string | undefined;
  if (argv.length === 1 && !argv[0]?.startsWith("-")) {
    raw = argv[0];
  } else if (argv.length === 2 && argv[0] === "--cases") {
    raw = argv[1];
  } else {
    return { ok: false, error: "用法：smoke:news [N1,N2,...] 或 --cases N1,N2,..." };
  }
  const cases = (raw ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (cases.length === 0) return { ok: false, error: "子集参数不能为空" };
  for (const id of cases) {
    if (!CASE_ID_RE.test(id)) return { ok: false, error: `非法用例编号：${id}` };
  }
  return { ok: true, cases: [...new Set(cases)] };
}
