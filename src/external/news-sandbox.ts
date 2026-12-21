/**
 * 新闻源料 → 沙盒工作区 `news/` 目录：给新闻编辑子代理一份能 `sandbox_grep` / `sandbox_read` 自主翻阅的原始料
 * （2026-12-17 新闻编辑升级：容器拉回什么就落什么，编辑自己在沙盒里翻、筛、核，而不是对着宿主塞死的一份清单传声）。
 *
 *  - 源料按 topic 落 `news/topic-<n>.md`，单文件超过 NEWS_SANDBOX_MAX_FILE_BYTES 按 UTF-8 字节安全切分成 `-p1` / `-p2` …
 *    （与 browser 抓包落盘同一把切分刀，对齐 sandbox_read 单次读取上限）；
 *  - 另写 `news/index.md`：播报日期、每 topic 上限、各文件路径 / 条数 / 日期范围 / 来源分布 / 日期未知条目，供编辑定位；
 *  - 每条与内联清单同源（`formatNewsCandidateLine`）：`[ref] (来源 · 日期) 标题 — 简介`，**绝不写 URL**
 *    （出站链接唯一由宿主 `index.get(sourceRef).url` 渲染，零洗白风险）；
 *  - 纯落盘：零 LLM、零 DB；写入失败直接抛错，由 news-agent 决定降级为内联清单。
 */
import { splitUtf8ByBytes } from "../browser/sandbox-sink.ts";
import { sanitizeSandboxOutput, type SandboxClient } from "../sandbox/client.ts";
import { sandboxSessionIdOf } from "../tools/sandbox-shared.ts";
import {
  NEWS_DAY_HEADER_PREFIX,
  formatNewsCandidateLine,
  newsDateLabelOf,
  newsPriorityHintOf,
  topicOutputLimitOf,
  type NewsCandidateEntry,
  type NewsCandidateInput,
} from "./news-broadcast.ts";
import { newsSourceLabelOf, type NewsItem } from "./news-client.ts";

/** 单文件 UTF-8 字节上限（与 browser 抓包一致，对齐 sandbox_read 单次 16K 字符读取上限）。 */
export const NEWS_SANDBOX_MAX_FILE_BYTES = 15_000;
/** 沙盒模式下每个 topic 的候选池上限：放大到单源上限量级，让沙盒里拿到更全的容器原始料（内联模式仍用配置值）。 */
export const NEWS_SANDBOX_PER_TOPIC_INPUT = 60;
/** 单 topic 源料文件的字符封顶（仅防内存失控；正常 60–200 条远达不到）。 */
const NEWS_SANDBOX_TOPIC_MAX_CHARS = 400_000;

export interface NewsSandboxFile {
  /** 沙盒工作区内的相对路径（如 `news/topic-2-p1.md`）。 */
  readonly path: string;
  /** 该文件内的条数。 */
  readonly count: number;
}

export interface NewsSandboxTopic {
  /** topic 名（与提交 sections 的 `topic` 逐字一致）。 */
  readonly topic: string;
  /** 在提交顺序里的序号（1 起）。 */
  readonly order: number;
  readonly files: readonly NewsSandboxFile[];
  /** 该 topic 的候选条数（各文件之和）。 */
  readonly count: number;
  /** 日期范围（`YYYY-MM-DD`，按 +08:00）；全部日期未知时省略。 */
  readonly dateFrom?: string;
  readonly dateTo?: string;
  /** 源未给日期的条目编号：热榜类常见，拿不准时间线可 search 核实。 */
  readonly unknownDateRefs: readonly string[];
  /** 来源分布：按来源 id 原样（渲染时经 newsSourceLabelOf 转中文）。 */
  readonly sources: ReadonlyMap<string, number>;
}

export interface NewsSandboxLayout {
  /** 索引文件路径（恒为 `news/index.md`）。 */
  readonly indexFile: string;
  readonly localDay: string | undefined;
  readonly topics: readonly NewsSandboxTopic[];
  /** 落盘总条数。 */
  readonly total: number;
}

export interface NewsSandboxWriteOptions {
  /** 播报日期（YYYY-MM-DD）。 */
  readonly localDay?: string;
  /** 未单独标注上限的板块的缺省输出上限（写进索引，提醒编辑宁缺毋滥）。 */
  readonly perTopicOutput?: number;
  /** 各板块独立输出上限（`news.topics[].maxOutput`）：写在索引各板块下；未登记的板块回落 perTopicOutput。 */
  readonly topicLimits?: ReadonlyMap<string, number>;
  /** 各板块重点来源（`news.topics[].prioritySources`）：写在索引各板块下，提示编辑优先翻看。 */
  readonly prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>;
  readonly signal?: AbortSignal;
}

const INDEX_FILE = "news/index.md";
const UNKNOWN_DATE_LABEL = "日期未知";

interface TopicGroup {
  readonly topic: string;
  readonly order: number;
  readonly entries: readonly NewsCandidateEntry[];
}

function groupByTopic(entries: readonly NewsCandidateEntry[]): TopicGroup[] {
  const groups = new Map<string, NewsCandidateEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.topic);
    if (list) list.push(entry);
    else groups.set(entry.topic, [entry]);
  }
  // Map 保插入序：topic 先后 = feeds 顺序 = 提交 sections 的顺序
  return [...groups.entries()].map(([topic, list], index) => ({ topic, order: index + 1, entries: list }));
}

/** 文件名只用序号：topic 名是主人配置的自由文本（可含中文 / 空格 / 斜杠），绝不拼进沙盒路径。 */
function topicFilePath(order: number, part: number | undefined): string {
  return part === undefined ? `news/topic-${order}.md` : `news/topic-${order}-p${part}.md`;
}

function dateRangeOf(items: readonly NewsItem[]): { from: string; to: string } | undefined {
  const labels = items.map(newsDateLabelOf).filter((label) => label !== UNKNOWN_DATE_LABEL).sort();
  return labels.length > 0 ? { from: labels[0]!, to: labels[labels.length - 1]! } : undefined;
}

function countBy(items: readonly NewsItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.source, (counts.get(item.source) ?? 0) + 1);
  return counts;
}

/** 单 topic 源料正文：标题行 + 播报日期 / 条数 + 逐条候选行（不含链接）。 */
function renderTopicFile(group: TopicGroup, localDay: string | undefined): string {
  const head = [`# ${group.topic}`];
  const meta = [
    localDay ? `${NEWS_DAY_HEADER_PREFIX}${localDay}` : "",
    `本板块共 ${group.entries.length} 条`,
  ].filter(Boolean);
  if (meta.length > 0) head.push(...meta);
  return [...head, "", ...group.entries.map((entry) => formatNewsCandidateLine(entry.item, entry.ref))].join("\n");
}

/** 索引正文：每个 topic 的文件 / 专属上限 / 重点来源 / 日期范围 / 来源分布 / 日期未知条目。 */
function renderIndexFile(layout: Omit<NewsSandboxLayout, "indexFile">, options: NewsSandboxWriteOptions): string {
  // 上限未知（既没登记也没给缺省值）时不写上限行，绝不写成「最多 0 条」误导编辑
  const limitOf = (topic: string): number | undefined => {
    const limit = topicOutputLimitOf(topic, options.perTopicOutput ?? Number.NaN, options.topicLimits);
    return Number.isInteger(limit) && limit >= 1 ? limit : undefined;
  };
  const lines = ["# 新闻源料索引"];
  if (layout.localDay) lines.push(`${NEWS_DAY_HEADER_PREFIX}${layout.localDay}`);
  lines.push(
    [
      `每条格式：[编号] (来源 · 日期) 标题 — 简介；共 ${layout.total} 条，本目录不含链接。`,
      "条目排序：配置了重点来源的板块优先置顶该来源条目，其余普通来源按关键词命中优先并跨源轮转兜底。",
    ].join(" "),
  );
  for (const topic of layout.topics) {
    lines.push("", `## ${topic.order}. ${topic.topic}`);
    lines.push(`- 文件：${topic.files.map((file) => `${file.path}（${file.count} 条）`).join("、")}`);
    const limit = limitOf(topic.topic);
    if (limit !== undefined) lines.push(`- 上限：最多 ${limit} 条`);
    const priority = options.prioritySourcesByTopic?.get(topic.topic);
    if (priority && priority.length > 0) lines.push(`- 重点来源：${priority.map(newsSourceLabelOf).join(" / ")}`);
    if (topic.dateFrom !== undefined && topic.dateTo !== undefined) {
      const unknown = topic.unknownDateRefs.length > 0
        ? `；日期未知 ${topic.unknownDateRefs.length} 条（${topic.unknownDateRefs.map((ref) => `[${ref}]`).join(" ")}），拿不准时间线可 search 核实`
        : "";
      lines.push(`- 日期：${topic.dateFrom === topic.dateTo ? topic.dateFrom : `${topic.dateFrom} ~ ${topic.dateTo}`}${unknown}`);
    } else if (topic.unknownDateRefs.length > 0) {
      lines.push(`- 日期：全部未知（${topic.unknownDateRefs.length} 条），拿不准时间线可 search 核实`);
    }
    const sources = [...topic.sources.entries()].map(([source, count]) => `${newsSourceLabelOf(source)} ${count}`).join(" · ");
    if (sources.length > 0) lines.push(`- 来源：${sources}`);
  }
  return lines.join("\n");
}

/**
 * 把候选源料写进沙盒 `news/` 目录。`sessionId` 是本次独占的匿名会话标识（如 `news-<uuid>`），内部按
 * `sandboxSessionIdOf` 哈希成 sidecar sessionId——与之后 `sandbox_read` / `sandbox_grep` 走 `execSandboxOpKernel`
 * 时按同一 conversationId 派生的沙盒工作区完全一致。任一文件写失败即抛错（已写入的残留文件随会话工作区 TTL 回收）。
 */
export async function writeNewsCandidatesToSandbox(
  sandboxClient: SandboxClient,
  sessionId: string,
  candidates: NewsCandidateInput,
  options: NewsSandboxWriteOptions = {},
): Promise<NewsSandboxLayout> {
  const sidecarSessionId = sandboxSessionIdOf(sessionId);
  const write = async (path: string, content: string): Promise<void> => {
    await sandboxClient.write({ sessionId: sidecarSessionId, path, content }, options.signal);
  };

  const topics: NewsSandboxTopic[] = [];
  for (const group of groupByTopic(candidates.entries)) {
    const body = sanitizeSandboxOutput(renderTopicFile(group, options.localDay), NEWS_SANDBOX_TOPIC_MAX_CHARS);
    const chunks = splitUtf8ByBytes(body, NEWS_SANDBOX_MAX_FILE_BYTES);
    const files: NewsSandboxFile[] = [];
    for (let i = 0; i < chunks.length; i++) {
      // ≤ 15KB 单文件无 -p1 后缀；> 15KB 才按需分片 p1 / p2 …
      const part = chunks.length === 1 ? undefined : i + 1;
      const path = topicFilePath(group.order, part);
      const count = chunks[i]!.split("\n").filter((line) => line.startsWith("[")).length;
      await write(path, chunks[i]!);
      files.push({ path, count });
    }
    const items = group.entries.map((entry) => entry.item);
    const range = dateRangeOf(items);
    topics.push({
      topic: group.topic,
      order: group.order,
      files,
      count: group.entries.length,
      ...(range ? { dateFrom: range.from, dateTo: range.to } : {}),
      unknownDateRefs: group.entries.filter((entry) => newsDateLabelOf(entry.item) === UNKNOWN_DATE_LABEL).map((entry) => entry.ref),
      sources: countBy(items),
    });
  }

  const layout: NewsSandboxLayout = {
    indexFile: INDEX_FILE,
    localDay: options.localDay,
    topics,
    total: topics.reduce((sum, topic) => sum + topic.count, 0),
  };
  await write(INDEX_FILE, renderIndexFile(layout, options));
  return layout;
}

export interface NewsSandboxTaskOptions {
  /** 未单独标注上限的板块的缺省输出上限。 */
  readonly perTopicOutput: number;
  /** 各板块独立输出上限（`news.topics[].maxOutput`）：逐板块标在任务里；未登记的板块回落 perTopicOutput。 */
  readonly topicLimits?: ReadonlyMap<string, number>;
  /** 各板块重点来源（`news.topics[].prioritySources`）：单独一行提示编辑优先翻看。 */
  readonly prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>;
}

/** 沙盒模式下子代理的初始任务：只有播报日期、板块与各自上限、重点来源、文件入口——极度清爽，不塞全量清单。 */
export function buildNewsSandboxTask(layout: NewsSandboxLayout, options: NewsSandboxTaskOptions): string {
  const lines: string[] = [];
  if (layout.localDay) lines.push(`${NEWS_DAY_HEADER_PREFIX}${layout.localDay}`, "");
  lines.push(
    `今天的新闻原始源料已放进沙盒 news/ 目录（共 ${layout.total} 条）。先 sandbox_read 读 ${layout.indexFile} 看全貌，`,
    "再用 sandbox_grep / sandbox_read 按需翻阅筛选。",
    "",
    "板块（顺序即提交 sections 的顺序，括号内为该板块的条数上限）：",
  );
  for (const topic of layout.topics) {
    const limit = topicOutputLimitOf(topic.topic, options.perTopicOutput, options.topicLimits);
    lines.push(`- ${topic.topic}（最多 ${limit} 条）：${topic.files.map((file) => file.path).join("、")}（共 ${topic.count} 条）`);
  }
  const hints = layout.topics.flatMap((topic) => {
    const sources = options.prioritySourcesByTopic?.get(topic.topic);
    return sources && sources.length > 0 ? [newsPriorityHintOf(topic.topic, sources)] : [];
  });
  if (hints.length > 0) lines.push("", `重点来源：${hints.join("；")}。`);
  lines.push("", "选材改写好后调用 submit_news_digest 交稿。");
  return lines.join("\n");
}
