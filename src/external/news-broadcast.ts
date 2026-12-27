/** 新闻成品与任务输入渲染：宿主和权威模板机械测试共用的无副作用入口。 */
import type { NewsTopicConfig } from "../news-config.ts";
import { renderPromptMessage, renderTemplate, requireMessage } from "../prompt/index.ts";
import type { MessageTable } from "../qq/model-input.ts";
import type { NewsItem, NewsTopicFeed } from "./news-client.ts";
import { newsSourceLabelOf } from "./news-client.ts";
import { sanitizeExternalText } from "./sanitize.ts";

/** 单条摘要硬上限（按码点）：validateNewsDigest 与 agents/news/system.md 的提示词同口径。 */
export const NEWS_ITEM_SUMMARY_MAX_CHARS = 60;
/** 多板块独立消息之间的固定发送间隔：发布器以此给整批出站排槽（OneBot `itemIntervalMs`），不被全局配速拉长。 */
export const NEWS_SECTION_INTERVAL_MS = 3_000;

export interface NewsDigestItem { summary: string; sourceRef: string }
export interface NewsDigestSection { topic: string; items: NewsDigestItem[] }
export interface NewsDigest { sections: NewsDigestSection[]; closing: string }

/** 某板块的输出上限：topicLimits 里登记的正整数优先，否则回落全局 perTopicOutput（非法值一律回落）。 */
export function topicOutputLimitOf(topic: string, fallback: number, topicLimits?: ReadonlyMap<string, number>): number {
  const limit = topicLimits?.get(topic);
  return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 ? limit : fallback;
}

/** 从 news.topics 抽出「板块名 → 独立输出上限」（`maxOutput`）；未配的板块不挂键，运行时回落 perTopicOutput。 */
export function topicLimitsOf(topics: readonly Pick<NewsTopicConfig, "name" | "maxOutput">[]): Map<string, number> {
  const limits = new Map<string, number>();
  for (const topic of topics) {
    if (topic.maxOutput !== undefined) limits.set(topic.name, topic.maxOutput);
  }
  return limits;
}

/** 从 news.topics 抽出「板块名 → 重点来源」（`prioritySources`）；未配或空数组的板块不挂键。 */
export function prioritySourcesByTopicOf(
  topics: readonly Pick<NewsTopicConfig, "name" | "prioritySources">[],
): Map<string, readonly string[]> {
  const byTopic = new Map<string, readonly string[]>();
  for (const topic of topics) {
    if (topic.prioritySources && topic.prioritySources.length > 0) byTopic.set(topic.name, [...topic.prioritySources]);
  }
  return byTopic;
}

/** 重点来源导览片段（内联清单与沙盒任务共用）：如 `AI 优先看 GitHub 的条目（已置顶）`。 */
export function newsPriorityHintOf(topic: string, sources: readonly string[]): string {
  return renderPromptMessage(undefined, "news_priority_hint", { topic, sources: sources.map(newsSourceLabelOf).join(" / ") });
}

export interface NewsBroadcastRender {
  /** 全文：各板块消息以空行相连（账本 / 摘要与旧消费方使用）。 */
  text: string;
  /** 每个非空板块一条独立消息：首板块顶部带日期头，末板块底部带收尾语（无总篇幅硬截断）。 */
  messages: string[];
  links: string[];
}

const emptyBroadcast = (): NewsBroadcastRender => ({ text: "", messages: [], links: [] });

/**
 * 按非空板块逐块组装独立消息，链接只从宿主 sourceRef 索引渲染；没有总篇幅截断，
 * sourceRef 失效只跳过该条，一条有效条目都没有的板块整个跳过（不留孤立板块标题）。
 */
export function renderNewsBroadcast(
  day: string,
  digest: NewsDigest,
  index: ReadonlyMap<string, NewsItem>,
  messages: MessageTable,
): NewsBroadcastRender {
  const headerTpl = messages["news_header"] ?? "";
  const topicTpl = messages["news_topic"] ?? "";
  const itemTpl = messages["news_item"] ?? "";
  const closingTpl = messages["news_closing"] ?? "";
  if (headerTpl.length === 0 || topicTpl.length === 0 || itemTpl.length === 0) return emptyBroadcast();
  const sections: Array<{ topicLine: string; entryLines: string[]; urls: string[] }> = [];
  for (const section of digest.sections) {
    const entryLines: string[] = [];
    const urls: string[] = [];
    for (const item of section.items) {
      const news = index.get(item.sourceRef);
      if (!news) continue;
      entryLines.push(renderTemplate(itemTpl, { summary: item.summary, source: newsSourceLabelOf(news.source), url: news.url }));
      urls.push(news.url);
    }
    // 一条有效条目都没有的板块整个跳过，不留孤立的板块标题
    if (entryLines.length === 0) continue;
    sections.push({ topicLine: renderTemplate(topicTpl, { topic: section.topic }), entryLines, urls });
  }
  // 一条有效内容都没有就不发只有头部和收尾的空早报。
  if (sections.length === 0) return emptyBroadcast();
  const headerLine = renderTemplate(headerTpl, { date: day });
  if (headerLine.length === 0) return emptyBroadcast();
  const closingLine = digest.closing.length > 0 && closingTpl.length > 0 ? renderTemplate(closingTpl, { closing: digest.closing }) : "";
  const last = sections.length - 1;
  const sectionMessages = sections.map((section, position) => [
    ...(position === 0 ? [headerLine] : []),
    section.topicLine,
    ...section.entryLines,
    ...(position === last && closingLine.length > 0 ? [closingLine] : []),
  ].join("\n"));
  return { text: sectionMessages.join("\n\n"), messages: sectionMessages, links: sections.flatMap((section) => section.urls) };
}

export interface NewsCandidateEntry {
  readonly ref: string;
  readonly topic: string;
  readonly item: NewsItem;
}

export interface NewsCandidateInput {
  prompt: string;
  index: Map<string, NewsItem>;
  refsByTopic: Map<string, Set<string>>;
  /** 按 feeds 顺序连号的扁平条目（内联清单与沙盒源料共用同一套编号）。 */
  entries: readonly NewsCandidateEntry[];
}

export interface NewsCandidateOptions {
  /** 播报日期（YYYY-MM-DD）：给了就在内联清单顶部标一行，供编辑对照剔除旧闻。 */
  localDay?: string;
}

const NEWS_DATE_OFFSET_MS = 8 * 3600 * 1000;

/** 内联清单 / 沙盒任务顶部的播报日期行前缀。 */
export const NEWS_DAY_HEADER_PREFIX = requireMessage(undefined, "news_day_header_prefix");
/** 候选行与索引里日期缺失的占位（文案表 news_date_unknown）。 */
export const UNKNOWN_DATE_LABEL = requireMessage(undefined, "news_date_unknown");

/** 候选行日期标签：源给了真实日期 → `YYYY-MM-DD`（按 +08:00 读，与 news-client 解析裸日期同口径，不受宿主时区影响）；否则「日期未知」。 */
export function newsDateLabelOf(item: NewsItem): string {
  const ms = Date.parse(item.publishedAt);
  if (item.dateKnown === false || !Number.isFinite(ms)) return UNKNOWN_DATE_LABEL;
  const d = new Date(ms + NEWS_DATE_OFFSET_MS);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 候选行（内联清单与沙盒源料文件共用同一格式）：`[ref] (来源 · 日期) 标题 — 简介`；绝不带 URL。 */
export function formatNewsCandidateLine(item: NewsItem, ref: string): string {
  return `[${ref}] (${newsSourceLabelOf(item.source)} · ${newsDateLabelOf(item)}) ${item.title}${item.summary ? ` — ${item.summary}` : ""}`;
}

/** 内联清单顶部可选的播报日期行；清单已自带时不重复。 */
export function withNewsDayHeader(prompt: string, localDay: string | undefined): string {
  if (!localDay || prompt.startsWith(`${NEWS_DAY_HEADER_PREFIX}${localDay}`)) return prompt;
  return `${NEWS_DAY_HEADER_PREFIX}${localDay}\n\n${prompt}`;
}

/** 标题级候选输入：URL 只在宿主索引里，模型只看 sourceRef、来源、日期、标题与简介。 */
export function buildNewsCandidateInput(
  feeds: readonly NewsTopicFeed[],
  options: NewsCandidateOptions = {},
): NewsCandidateInput {
  const index = new Map<string, NewsItem>();
  const refsByTopic = new Map<string, Set<string>>();
  const entries: NewsCandidateEntry[] = [];
  const blocks: string[] = [];
  let seq = 0;
  for (const feed of feeds) {
    const lines: string[] = [];
    const refs = new Set<string>();
    for (const item of feed.items) {
      const ref = String(seq++);
      index.set(ref, item);
      refs.add(ref);
      entries.push({ ref, topic: feed.topic, item });
      lines.push(formatNewsCandidateLine(item, ref));
    }
    refsByTopic.set(feed.topic, refs);
    blocks.push([`## ${feed.topic}`, ...lines].join("\n"));
  }
  return {
    prompt: withNewsDayHeader(blocks.join("\n\n"), options.localDay),
    index,
    refsByTopic,
    entries,
  };
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || [...value].length > max) return undefined;
  const cleaned = sanitizeExternalText(value, { maxLen: max });
  if (!cleaned || /(?:https?:\/\/|www\.)/i.test(cleaned)) return undefined;
  return cleaned;
}

export type NewsDigestValidation =
  | { ok: true; digest: NewsDigest }
  | { ok: false; reason: string };

/** 校验错因里的「板块「X」第 N 条」公共变量。 */
function itemVars(topic: string, idx: number): { topic: string; index: string } {
  return { topic, index: String(idx + 1) };
}

/** 工具与确定性测试共用的严格结构校验；不采信模型提供的 URL。 */
export function validateNewsDigest(
  raw: unknown,
  feeds: readonly NewsTopicFeed[],
  candidates: NewsCandidateInput,
  perTopicOutput: number,
  topicLimits?: ReadonlyMap<string, number>,
  promptRoot?: string,
): NewsDigestValidation {
  const root = objectOf(raw);
  if (!root || !exactKeys(root, ["sections", "closing"]) || !Array.isArray(root["sections"])) {
    return { ok: false, reason: requireMessage(undefined, "news_validate_top_level", promptRoot) };
  }
  const byTopic = new Map<string, NewsDigestSection>();
  const usedRefs = new Set<string>();
  // 同篇识别键与 news-client 的 collect 去重同口径（url + title）：60s 多条共用一条日链，仅凭 url 会误判；
  // 共享同源的不同 topic 候选池会给同一篇新闻发不同 sourceRef，仅凭 sourceRef 会漏判。value = 首次引用的 sourceRef。
  const usedArticles = new Map<string, string>();
  for (const value of root["sections"]) {
    const section = objectOf(value);
    if (!section || !exactKeys(section, ["topic", "items"]) || !Array.isArray(section["items"])) {
      return { ok: false, reason: requireMessage(undefined, "news_validate_section_shape", promptRoot) };
    }
    const topic = typeof section["topic"] === "string" ? section["topic"] : "";
    if (!candidates.refsByTopic.has(topic) || byTopic.has(topic)) {
      return { ok: false, reason: renderPromptMessage(undefined, "news_validate_unknown_topic", { topic }, promptRoot) };
    }
    // 各板块独立上限（news.topics[].maxOutput）优先，未登记的板块回落全局 perTopicOutput
    const limit = topicOutputLimitOf(topic, perTopicOutput, topicLimits);
    if (section["items"].length > limit) {
      return { ok: false, reason: renderPromptMessage(undefined, "news_validate_topic_over_limit", { topic, limit: String(limit) }, promptRoot) };
    }
    const items: NewsDigestItem[] = [];
    for (let idx = 0; idx < section["items"].length; idx++) {
      const item = objectOf(section["items"][idx]);
      if (!item || !exactKeys(item, ["summary", "sourceRef"])) {
        return { ok: false, reason: renderPromptMessage(undefined, "news_validate_item_shape", itemVars(topic, idx), promptRoot) };
      }
      const sourceRef = typeof item["sourceRef"] === "string" ? item["sourceRef"].trim() : "";
      const summary = cleanText(item["summary"], NEWS_ITEM_SUMMARY_MAX_CHARS);
      if (!summary) {
        return { ok: false, reason: renderPromptMessage(undefined, "news_validate_item_summary", { ...itemVars(topic, idx), max: String(NEWS_ITEM_SUMMARY_MAX_CHARS) }, promptRoot) };
      }
      // 允许把候选清单里任意条目归入任意板块；只禁全篇重复引用（同 sourceRef 与同篇两种口径）。
      const news = candidates.index.get(sourceRef);
      if (!news) {
        return { ok: false, reason: renderPromptMessage(undefined, "news_validate_item_ref_missing", { ...itemVars(topic, idx), ref: sourceRef }, promptRoot) };
      }
      if (usedRefs.has(sourceRef)) {
        return { ok: false, reason: renderPromptMessage(undefined, "news_validate_item_ref_duplicated", { ...itemVars(topic, idx), ref: sourceRef }, promptRoot) };
      }
      const articleKey = articleKeyOf(news);
      const firstRef = usedArticles.get(articleKey);
      if (firstRef !== undefined) {
        return {
          ok: false,
          reason: renderPromptMessage(undefined, "news_validate_item_same_article", { ...itemVars(topic, idx), ref: sourceRef, first_ref: firstRef }, promptRoot),
        };
      }
      usedRefs.add(sourceRef);
      usedArticles.set(articleKey, sourceRef);
      items.push({ summary, sourceRef });
    }
    byTopic.set(topic, { topic, items });
  }
  const sections: NewsDigestSection[] = [];
  for (const feed of feeds) {
    const section = byTopic.get(feed.topic);
    if (!section) return { ok: false, reason: renderPromptMessage(undefined, "news_validate_missing_topic", { topic: feed.topic }, promptRoot) };
    byTopic.delete(feed.topic);
    if (section.items.length > 0) sections.push(section);
  }
  if (byTopic.size > 0) return { ok: false, reason: renderPromptMessage(undefined, "news_validate_unknown_topics", { topics: [...byTopic.keys()].join("」「") }, promptRoot) };
  if (sections.length === 0) return { ok: false, reason: requireMessage(undefined, "news_validate_empty_sections", promptRoot) };
  // closing 与 schema（无 minLength）及 renderNewsBroadcast（空串不渲染收尾行）对齐：
  // 只拒非字符串、超 30 字或含链接；空串 / 纯空白合法，清洗后为空串即不渲染收尾行。
  if (typeof root["closing"] !== "string") return { ok: false, reason: requireMessage(undefined, "news_validate_closing_type", promptRoot) };
  const closing = sanitizeExternalText(root["closing"], { maxLen: 30 });
  if ([...root["closing"]].length > 30 || /(?:https?:\/\/|www\.)/i.test(closing)) {
    return { ok: false, reason: requireMessage(undefined, "news_validate_closing_invalid", promptRoot) };
  }
  return { ok: true, digest: { sections, closing } };
}

/** 同篇新闻识别键（url + title），与 news-client.collect 的去重键一致。 */
function articleKeyOf(news: NewsItem): string {
  return `${news.url}\n${news.title}`;
}
