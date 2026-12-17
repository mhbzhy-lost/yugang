/** 新闻成品与任务输入渲染：宿主和权威模板机械测试共用的无副作用入口。 */
import { renderTemplate } from "../prompt/index.ts";
import type { MessageTable } from "../qq/model-input.ts";
import type { NewsItem, NewsTopicFeed } from "./news-client.ts";
import { newsSourceLabelOf } from "./news-client.ts";
import { sanitizeExternalText } from "./sanitize.ts";

export const NEWS_BROADCAST_MAX_CHARS = 1200;

export interface NewsDigestItem { summary: string; sourceRef: string }
export interface NewsDigestSection { topic: string; items: NewsDigestItem[] }
export interface NewsDigest { sections: NewsDigestSection[]; closing: string }

/** 按 topic 顺序裁剪到预算内，链接只从宿主 sourceRef 索引渲染；单条放不下只跳过该条。 */
export function renderNewsBroadcast(
  day: string,
  digest: NewsDigest,
  index: ReadonlyMap<string, NewsItem>,
  messages: MessageTable,
  budgetChars = NEWS_BROADCAST_MAX_CHARS,
): { text: string; links: string[] } {
  const headerTpl = messages["news_header"] ?? "";
  const topicTpl = messages["news_topic"] ?? "";
  const itemTpl = messages["news_item"] ?? "";
  const closingTpl = messages["news_closing"] ?? "";
  if (headerTpl.length === 0 || topicTpl.length === 0 || itemTpl.length === 0) return { text: "", links: [] };
  const closingLine = digest.closing.length > 0 && closingTpl.length > 0 ? renderTemplate(closingTpl, { closing: digest.closing }) : "";
  const lines: string[] = [];
  const links: string[] = [];
  let used = 0;
  const add = (line: string, limit: number): boolean => {
    if (line.length === 0) return false;
    const sep = lines.length > 0 ? 1 : 0;
    if (used + sep + line.length > limit) return false;
    lines.push(line);
    used += sep + line.length;
    return true;
  };
  if (!add(renderTemplate(headerTpl, { date: day }), budgetChars)) return { text: "", links: [] };
  const reserved = closingLine.length > 0 && used + 1 + closingLine.length <= budgetChars ? closingLine.length + 1 : 0;
  const itemBudget = budgetChars - reserved;
  for (const section of digest.sections) {
    const entries = section.items.flatMap((item) => {
      const news = index.get(item.sourceRef);
      return news ? [{ line: renderTemplate(itemTpl, { summary: item.summary, source: newsSourceLabelOf(news.source), url: news.url }), url: news.url }] : [];
    });
    if (entries.length === 0) continue;
    const topicLine = renderTemplate(topicTpl, { topic: section.topic });
    let topicAdded = false;
    for (const entry of entries) {
      if (!topicAdded) {
        // 板块标题与首条一起占预算；放不下就换下一条试，绝不连坐砍掉后续板块。
        const sep = lines.length > 0 ? 1 : 0;
        if (used + sep + topicLine.length + 1 + entry.line.length > itemBudget) continue;
        add(topicLine, itemBudget);
        topicAdded = true;
        add(entry.line, itemBudget);
        links.push(entry.url);
        continue;
      }
      if (!add(entry.line, itemBudget)) continue;
      links.push(entry.url);
    }
  }
  // 一条也放不下就不发只有头部和收尾的空早报。
  if (links.length === 0) return { text: "", links: [] };
  add(closingLine, budgetChars);
  return { text: lines.join("\n"), links };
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
export const NEWS_DAY_HEADER_PREFIX = "播报日期：";

/** 候选行日期标签：源给了真实日期 → `YYYY-MM-DD`（按 +08:00 读，与 news-client 解析裸日期同口径，不受宿主时区影响）；否则「日期未知」。 */
export function newsDateLabelOf(item: NewsItem): string {
  const ms = Date.parse(item.publishedAt);
  if (item.dateKnown === false || !Number.isFinite(ms)) return "日期未知";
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

/** 工具与确定性测试共用的严格结构校验；不采信模型提供的 URL。 */
export function validateNewsDigest(
  raw: unknown,
  feeds: readonly NewsTopicFeed[],
  candidates: NewsCandidateInput,
  perTopicOutput: number,
): NewsDigestValidation {
  const root = objectOf(raw);
  if (!root || !exactKeys(root, ["sections", "closing"]) || !Array.isArray(root["sections"])) {
    return { ok: false, reason: "顶层须为仅含 sections 与 closing 的对象" };
  }
  const byTopic = new Map<string, NewsDigestSection>();
  const usedRefs = new Set<string>();
  // 同篇识别键与 news-client 的 collect 去重同口径（url + title）：60s 多条共用一条日链，仅凭 url 会误判；
  // 共享同源的不同 topic 候选池会给同一篇新闻发不同 sourceRef，仅凭 sourceRef 会漏判。value = 首次引用的 sourceRef。
  const usedArticles = new Map<string, string>();
  for (const value of root["sections"]) {
    const section = objectOf(value);
    if (!section || !exactKeys(section, ["topic", "items"]) || !Array.isArray(section["items"])) {
      return { ok: false, reason: "sections 每项须为仅含 topic 与 items 的对象" };
    }
    const topic = typeof section["topic"] === "string" ? section["topic"] : "";
    if (!candidates.refsByTopic.has(topic) || byTopic.has(topic)) {
      return { ok: false, reason: `未知或重复板块「${topic}」` };
    }
    if (section["items"].length > perTopicOutput) {
      return { ok: false, reason: `板块「${topic}」条数超过上限 ${perTopicOutput}` };
    }
    const items: NewsDigestItem[] = [];
    for (let idx = 0; idx < section["items"].length; idx++) {
      const item = objectOf(section["items"][idx]);
      if (!item || !exactKeys(item, ["summary", "sourceRef"])) {
        return { ok: false, reason: `板块「${topic}」第 ${idx + 1} 条须为仅含 summary 与 sourceRef 的对象` };
      }
      const sourceRef = typeof item["sourceRef"] === "string" ? item["sourceRef"].trim() : "";
      const summary = cleanText(item["summary"], 60);
      if (!summary) {
        return { ok: false, reason: `板块「${topic}」第 ${idx + 1} 条 summary 须为 1–60 字且不含链接` };
      }
      // 允许把候选清单里任意条目归入任意板块；只禁全篇重复引用（同 sourceRef 与同篇两种口径）。
      const news = candidates.index.get(sourceRef);
      if (!news) {
        return { ok: false, reason: `板块「${topic}」第 ${idx + 1} 条引用了不存在的 sourceRef "${sourceRef}"` };
      }
      if (usedRefs.has(sourceRef)) {
        return { ok: false, reason: `板块「${topic}」第 ${idx + 1} 条重复引用了 sourceRef "${sourceRef}"` };
      }
      const articleKey = articleKeyOf(news);
      const firstRef = usedArticles.get(articleKey);
      if (firstRef !== undefined) {
        return {
          ok: false,
          reason: `板块「${topic}」第 ${idx + 1} 条 sourceRef "${sourceRef}" 与已引用的 sourceRef "${firstRef}" 是同一篇新闻，不得重复播报`,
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
    if (!section) return { ok: false, reason: `缺少板块「${feed.topic}」` };
    byTopic.delete(feed.topic);
    if (section.items.length > 0) sections.push(section);
  }
  if (byTopic.size > 0) return { ok: false, reason: `存在未知板块「${[...byTopic.keys()].join("」「")}」` };
  if (sections.length === 0) return { ok: false, reason: "至少需要保留 1 条新闻" };
  // closing 与 schema（无 minLength）及 renderNewsBroadcast（空串不渲染收尾行）对齐：
  // 只拒非字符串、超 30 字或含链接；空串 / 纯空白合法，清洗后为空串即不渲染收尾行。
  if (typeof root["closing"] !== "string") return { ok: false, reason: "closing 须为不超过 30 字且不含链接的字符串" };
  const closing = sanitizeExternalText(root["closing"], { maxLen: 30 });
  if ([...root["closing"]].length > 30 || /(?:https?:\/\/|www\.)/i.test(closing)) {
    return { ok: false, reason: "closing 超过 30 字或包含链接" };
  }
  return { ok: true, digest: { sections, closing } };
}

/** 同篇新闻识别键（url + title），与 news-client.collect 的去重键一致。 */
function articleKeyOf(news: NewsItem): string {
  return `${news.url}\n${news.title}`;
}
