/**
 * 新闻客户端：多源取数（60s 热榜 / RSS / 知乎日报 / DailyHotApi 社区聚合）+ 源探活降级 + topic 两层映射（外部计划 E6，决策 11/13）。
 *
 * 源与端点（决策 11 的 sources 枚举一一对应）：
 *   - 60s / weibo_hot / baidu_hot：自建 60s 服务（vikiboss/60s，Docker loopback 4399，
 *     部署属运维）——/v2/60s、/v2/weibo、/v2/baidu/hot；本机没起服务时请求失败，
 *     走单源降级（不阻断其它源），验证用注入的 fixture fetch；
 *   - jiemian / huxiu / ithome / people：RSS 2.0，fast-xml-parser 受限解析
 *     （决策 13：响应 ≤2MB、超时 10s、实体展开限制，只取 title/link/pubDate/description≤200）；
 *   - zhihu_daily：知乎日报官方 API。
 *   - 36kr / geekpark / ifanr / sspai / thepaper / qq_news / sina_news / toutiao / yystv /
 *     bilibili_hot / zhihu_hot：自建 DailyHotApi 聚合服务（Docker loopback 6688，部署属运维），
 *     每源一路由；code≠200、data 非数组或空数组均判单源失败；条目主 url 非法时回退 mobileUrl；
 *
 * 源探活冗余：健康状态只在内存（每次进程重启重探），单源失败降内容不阻断，
 * 状态翻转才落日志（一次性）；一次收集的全部源都失败才抛 NewsAllSourcesDownError。
 *
 * topic 两层映射（collectForTopics）：sources 取数 → keywords 命中优先 →
 * 未命中兜底（防关键词太窄空供料；命中层与兜底层各自按源轮转，防单一高频源垄断前排）→
 * exclude 标题黑名单（命中即丢）→ 去重 → prioritySources 高权重直通源整体提到最前排
 * （占比最多 floor(perTopicInput/2)、下限 1，普通源不足时回填）→ 截 perTopicInput。输出统一 {title,url,source,publishedAt}，
 * 全部字段过 sanitizeExternalForModel / sanitizeUrl（E1）。
 *
 * 重定向守卫：请求一律 `redirect: "manual"`，最多跟随 NEWS_MAX_REDIRECTS 跳，每一跳目标先过
 * `validateBrowserUrl`（仅公网 http(s)、拒内网服务名 / 环回 / 保留地址字面量）再做 DNS 预检（防 rebinding），
 * 源站 302 指向内网 sidecar 一律拒绝；初始端点来自运维配置（含 loopback 自建服务），不做公网校验。
 *
 * 时钟、超时、fetch 全部可注入；不透传原始 JSON、不使用 any。
 */
import { XMLParser } from "fast-xml-parser";
import { lookup as dnsLookup } from "node:dns/promises";
import { isBlockedIp, validateBrowserUrl } from "../browser/ssrf.ts";
import { readBytesCapped, ResponseTooLargeError } from "../lib/http.ts";
import { sanitizeExternalForModel, sanitizeUrl } from "./sanitize.ts";
import { DEFAULT_DAILYHOT_API_ROOT, DEFAULT_60S_API_ROOT, DAILYHOT_ROUTES, type DailyHotSourceId } from "./news-services.ts";

// 服务根地址缺省与 DailyHotApi 路由的唯一定义在 news-services.ts（零第三方依赖，供部署脚本引用）；此处原地 re-export 保持对外 API 不变。
export { DEFAULT_DAILYHOT_API_ROOT, DEFAULT_60S_API_ROOT, DAILYHOT_ROUTES } from "./news-services.ts";
export type { DailyHotSourceId } from "./news-services.ts";

/** 知乎日报官方 API（最新一期 stories）。 */
export const DEFAULT_ZHIHU_DAILY_API = "https://news-at.zhihu.com/api/4/news/latest";

/** RSS 源的缺省端点（RSS 2.0）；结构体可在构造时按源覆盖（如镜像/自建转发）。 */
export const DEFAULT_NEWS_FEEDS: Readonly<Record<RssSourceId, string>> = {
  // 界面已停官方 RSS：该地址恢复即自动可用；失效时按单源降级，可经 feeds 覆盖
  jiemian: "https://www.jiemian.com/rss/",
  huxiu: "https://rss.huxiu.com/",
  ithome: "https://www.ithome.com/rss/",
  people: "https://www.people.com.cn/rss/politics.xml",
};

/** 单源请求超时（决策 13：10s）。 */
export const NEWS_FETCH_TIMEOUT_MS = 10_000;

/** 单响应体量上限（决策 13：≤2MB）。 */
export const NEWS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** 实体展开限制：全文实体引用总数上限（含 DTD 实体声明直接拒绝）。 */
export const NEWS_MAX_ENTITY_REFS = 20_000;

/** 单源条目上限（热榜/RSS 都远超每 topic 需要的池子，截住防内存膨胀）。 */
export const NEWS_MAX_ITEMS_PER_SOURCE = 60;

/** 标题与 description 的清洗上限（description≤200 属决策 13 解析范围）。 */
export const NEWS_TEXT_MAX = 200;

/** 简介（源 desc 去标签清洗后）保留给编辑看的上限（码点）。 */
export const NEWS_SUMMARY_MAX = 120;

/**
 * 机械时效闸（缺省 72 小时）：源给出的真实日期、或 URL 路径里的归档日期超过该时长的旧闻在客户端即剔除，
 * 不进候选池；`NewsClientOptions.maxAgeMs` 传 `0` 或 `Infinity` 可显式关闭。
 */
export const NEWS_MAX_AGE_MS = 72 * 3600 * 1000;

/** 重定向最多跟随的跳数；超出即整源失败。 */
export const NEWS_MAX_REDIRECTS = 3;

/** 视为重定向的响应状态（300 多选项 / 304 未修改不算）。 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const PINNED_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 与 fish-config 的 NEWS_SOURCES 同集的窄类型（配置侧是 string，消费处再窄化）。DailyHotApi 子集见 news-services.ts。 */
export type NewsSourceId =
  | "60s"
  | "jiemian"
  | "huxiu"
  | "ithome"
  | "people"
  | "zhihu_daily"
  | "weibo_hot"
  | "baidu_hot"
  | DailyHotSourceId;

export const NEWS_SOURCE_IDS: readonly NewsSourceId[] = [
  "60s",
  "jiemian",
  "huxiu",
  "ithome",
  "people",
  "zhihu_daily",
  "weibo_hot",
  "baidu_hot",
  "36kr",
  "geekpark",
  "ifanr",
  "sspai",
  "thepaper",
  "qq_news",
  "sina_news",
  "toutiao",
  "yystv",
  "bilibili_hot",
  "zhihu_hot",
  "acfun",
  "ngabbs",
  "miyoushe",
  "genshin",
  "starrail",
  "honkai",
  "github",
  "dgtle",
];

type RssSourceId = "jiemian" | "huxiu" | "ithome" | "people";

/**
 * 来源署名的中文显示名（decisions §5.7）：宿主渲染新闻成品时用这份映射，模型不写来源名。
 * 枚举 id 只用于配置/取数与审计，不进模型可见文本。
 */
export const NEWS_SOURCE_LABELS: Readonly<Record<NewsSourceId, string>> = {
  "60s": "60秒",
  jiemian: "界面",
  huxiu: "虎嗅",
  ithome: "IT之家",
  people: "人民网",
  zhihu_daily: "知乎日报",
  weibo_hot: "微博热搜",
  baidu_hot: "百度热搜",
  "36kr": "36氪",
  geekpark: "极客公园",
  ifanr: "爱范儿",
  sspai: "少数派",
  thepaper: "澎湃",
  qq_news: "腾讯新闻",
  sina_news: "新浪新闻",
  toutiao: "今日头条",
  yystv: "游研社",
  bilibili_hot: "B站热搜",
  zhihu_hot: "知乎热榜",
  acfun: "AcFun",
  ngabbs: "NGA",
  miyoushe: "米游社",
  genshin: "原神",
  starrail: "星穹铁道",
  honkai: "崩坏3",
  github: "GitHub",
  dgtle: "数字尾巴",
};

/** 来源显示名：未知枚举原样回退（旧配置/新增源的兼容路径），不抛错。 */
export function newsSourceLabelOf(source: string): string {
  return (NEWS_SOURCE_LABELS as Readonly<Record<string, string>>)[source] ?? source;
}

export function isNewsSourceId(value: string): value is NewsSourceId {
  return (NEWS_SOURCE_IDS as readonly string[]).includes(value);
}

/** 统一输出条目：四个字段全部过 sanitize（title 清洗、url 只留 http/https）。 */
export interface NewsItem {
  title: string;
  url: string;
  source: NewsSourceId;
  /** ISO 8601（UTC）；源没有日期时用取数时刻。 */
  publishedAt: string;
  /** 简介（源 desc 去标签 + 面向模型清洗，≤ NEWS_SUMMARY_MAX 码点）；源没给、为空或与标题重复时省略。旧字面构造可缺省。 */
  summary?: string;
  /** `publishedAt` 是否来自源的真实日期；`false` = 源缺失/非法、已回落取数时刻（时效闸不据此判定）。旧字面构造可缺省。 */
  dateKnown?: boolean;
}

/** 内部形态：多带一层 matchText（标题+简介小写化）供两层映射匹配，不出客户端。 */
interface CollectedItem extends NewsItem {
  dateKnown: boolean;
  matchText: string;
}

/** 单源健康状态（内存态，重启重探）。 */
export interface SourceHealth {
  ok: boolean;
  lastOkAt?: string;
  lastError?: string;
  failureStreak: number;
}

/** topic 供料入参：与 fish-config 的 NewsTopicConfig 结构同形。 */
export interface NewsTopicQuery {
  name: string;
  sources: readonly string[];
  /** 高权重直通源（可选）：必须是 sources 的子集，其它静默忽略；条目不经关键词命中直接进候选池最前排。 */
  prioritySources?: readonly string[];
  keywords: readonly string[];
  exclude: readonly string[];
}

export interface NewsTopicFeed {
  topic: string;
  items: NewsItem[];
}

/** 全部需要的源都失败（决策 12：当日不发）——与普通单源错误可区分。 */
export class NewsAllSourcesDownError extends Error {
  readonly failed: string[];
  constructor(failed: string[]) {
    super(`新闻全源失败：${failed.join(" | ")}`);
    this.name = "NewsAllSourcesDownError";
    this.failed = failed;
  }
}

export interface NewsTimers {
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

const nodeTimers: NewsTimers = {
  setTimer: (callback, ms) => setTimeout(callback, ms).unref?.(),
  clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** 按 url+title 联合键去重并保留首次出现（60s 全天共用一篇 canonical 链接，纯 url 会把一天的十几条误杀成一条）。 */
function dedupeByKey(items: readonly CollectedItem[]): CollectedItem[] {
  const seen = new Set<string>();
  const out: CollectedItem[] = [];
  for (const item of items) {
    const key = `${item.url}\n${item.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 跨源轮转（round-robin）：按 sources 顺序每源各取一条、再取第二条……某源取空即跳过，
 * 防单一高频源垄断候选池前排；不在 sources 内的源（理论上不会出现）按出现顺序排在末尾，保证不丢条目。
 */
function interleaveBySource(items: readonly CollectedItem[], sources: readonly NewsSourceId[]): CollectedItem[] {
  const buckets = new Map<NewsSourceId, CollectedItem[]>();
  for (const item of items) {
    const bucket = buckets.get(item.source);
    if (bucket !== undefined) bucket.push(item);
    else buckets.set(item.source, [item]);
  }
  const order = [
    ...sources.filter((source) => buckets.has(source)),
    ...[...buckets.keys()].filter((source) => !sources.includes(source)),
  ];
  const out: CollectedItem[] = [];
  while (buckets.size > 0) {
    for (const source of order) {
      const bucket = buckets.get(source);
      if (bucket === undefined) continue;
      const item = bucket.shift();
      if (item === undefined) {
        buckets.delete(source);
        continue;
      }
      out.push(item);
      if (bucket.length === 0) buckets.delete(source);
    }
  }
  return out;
}

/** `dns.lookup(hostname, { all: true })` 的窄签名；重定向目标的 DNS 预检用，测试可注入桩。 */
export type NewsDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<readonly { address: string; family: number }[]>;

export interface NewsClientOptions {
  /** 60s 服务根地址；缺省环境变量 SIXTY_BASE_URL，未设置/空值回退 loopback 4399。 */
  api60sRoot?: string;
  /** DailyHotApi 服务根地址；缺省环境变量 DAILYHOT_BASE_URL，未设置/空值回退 loopback 6688。 */
  dailyhotRoot?: string;
  /** RSS 端点覆盖（按源）。 */
  feeds?: Partial<Record<RssSourceId, string>>;
  /** 知乎日报 API 覆盖。 */
  zhihuDailyApi?: string;
  /** 单请求超时 ms；缺省 NEWS_FETCH_TIMEOUT_MS。 */
  timeoutMs?: number;
  /** 响应上限字节；缺省 NEWS_MAX_RESPONSE_BYTES。 */
  maxResponseBytes?: number;
  /** fetch 注入（缺省全局 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 重定向目标的 DNS 预检注入（缺省 node:dns/promises lookup）。 */
  lookup?: NewsDnsLookup;
  /** 时钟注入（无日期源的 publishedAt 与健康时间戳用它）。 */
  now?: () => Date;
  /** 时效闸（ms）：超过它的旧闻整条剔除；缺省 NEWS_MAX_AGE_MS（72h），`0` 或 `Infinity` 关闭。 */
  maxAgeMs?: number;
  /** 定时器注入（超时用；缺省 unref 的 node 定时器）。 */
  timers?: NewsTimers;
  log?: (message: string) => void;
}

export interface NewsClient {
  /** 单源取数（含健康记账）；失败抛错，由调用方决定降级。 */
  fetchSource(source: NewsSourceId): Promise<NewsItem[]>;
  /** 健康状态快照（只含已探测过的源）。 */
  health(): Record<string, SourceHealth>;
  /** 按 topic 两层映射供料；一次收集内同源只取一次。全源失败抛 NewsAllSourcesDownError。 */
  collectForTopics(
    topics: readonly NewsTopicQuery[],
    limits: { perTopicInput: number },
  ): Promise<NewsTopicFeed[]>;
}

// ===== 原始 JSON 的窄化工具（同 bili-client 的套路，不透传原始结构） =====

interface RawRecord {
  [key: string]: unknown;
}

function rec(value: unknown): RawRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RawRecord) : {};
}

function numOf(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function strOf(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function arrOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** RSS 值节点可能是字符串、数字、混合内容对象（取 #text）或数组（取首项）。 */
function textOf(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? textOf(value[0]) : "";
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value !== null && typeof value === "object") return textOf(rec(value)["#text"]);
  return "";
}

function decodeResponseBytes(bytes: Uint8Array, contentType: string | null): string {
  let encoding: string | undefined;
  const ctMatch = contentType?.match(/charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
  if (ctMatch) {
    encoding = (ctMatch[1] ?? ctMatch[2] ?? ctMatch[3] ?? "").trim();
  }
  if (!encoding) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 512));
    const xmlMatch = head.match(/<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i);
    if (xmlMatch) encoding = xmlMatch[1]?.trim();
  }
  if (encoding) {
    try {
      return new TextDecoder(encoding).decode(bytes);
    } catch {
      // 不支持的编码回退 utf-8
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** 简介里的 HTML 标签换成空格（之后的简介既参与关键词匹配，也可能作为 summary 留给编辑）。 */
function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, " ");
}

// ===== 日期规整：全部归一成 UTC ISO =====

/**
 * 解析源日期；缺失/非法返回 undefined（调用方回落取数时刻并标 dateKnown=false）。中国媒体源的裸日期
 * （YYYY-MM-DD[ HH:MM[:SS]] 与知乎 YYYYMMDD）按 +08:00 读，避免宿主时区漂移；RFC822 由 Date 原生解析。
 */
function parseNewsDate(value: unknown): Date | undefined {
  let parsed: Date | undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    parsed = new Date(value > 1e12 ? value : value * 1000);
  } else if (typeof value === "string" && value.trim().length > 0) {
    const s = value.trim();
    let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) {
      parsed = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00+08:00`);
    } else if ((m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/.exec(s))) {
      const time = m[2] === undefined ? "00:00:00" : m[2].length === 5 ? `${m[2]}:00` : m[2];
      parsed = new Date(`${m[1]}T${time}+08:00`);
    } else {
      const t = new Date(s);
      parsed = Number.isNaN(t.getTime()) ? undefined : t;
    }
  }
  return parsed !== undefined && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
}

/** URL 路径里可识别的归档日期形态：人民网式 `/YYYY/MMDD/`、`/YYYY/MM/DD/`、`/YYYY-MM-DD/`、腾讯 `/rain/a/YYYYMMDD`。 */
const URL_DATE_PATTERNS: readonly RegExp[] = [
  /\/(20\d{2})\/(\d{2})(\d{2})\//,
  /\/(20\d{2})\/(\d{2})\/(\d{2})(?:\/|$|[?#])/,
  /\/(20\d{2})-(\d{2})-(\d{2})(?:\/|$|[?#])/,
  /\/rain\/a\/(20\d{2})(\d{2})(\d{2})(?![0-9])/,
];

/** 年 2000–2099 / 月 1–12 / 日 1–31，且必须是真实存在的日历日（02-30、04-31 不算归档日期）。 */
function archiveDayMs(year: number, month: number, day: number): number | undefined {
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(year, month - 1, day);
  return new Date(ms).getUTCDate() === day ? ms : undefined;
}

/**
 * 抽取 URL 路径里的明确归档日期（UTC 零点毫秒数），供时效闸拦截「源日期缺失/被刷新、但链接本身是陈年旧文」的条目。
 * 只看路径段（query / hash 不参与），多种形态并存时取最先出现的一处；认不出返回 undefined。
 */
export function extractUrlArchiveDateMs(url: string): number | undefined {
  if (typeof url !== "string" || url.length === 0) return undefined;
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    // 非法 URL 按原串扫一遍即可
  }
  let best: { index: number; ms: number } | undefined;
  for (const pattern of URL_DATE_PATTERNS) {
    const match = pattern.exec(path);
    if (!match) continue;
    const ms = archiveDayMs(Number(match[1]), Number(match[2]), Number(match[3]));
    if (ms !== undefined && (best === undefined || match.index < best.index)) best = { index: match.index, ms };
  }
  return best?.ms;
}

// ===== RSS 受限解析（fast-xml-parser） =====

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  textNodeName: "#text",
  isArray: (name: string) => name === "item",
});

/** 解析前硬边界：拒绝 DTD 实体声明（billion laughs 载体），实体引用总数封顶。 */
function assertRssGuards(text: string): void {
  if (/<!ENTITY/i.test(text)) throw new Error("含 DTD 实体声明");
  const refs = text.match(/&[a-zA-Z#][a-zA-Z0-9]{0,10};g?/g) ?? [];
  if (refs.length > NEWS_MAX_ENTITY_REFS) throw new Error(`实体引用过多(${refs.length})`);
}

/** 只支持 RSS 2.0 的 rss.channel.item；字段只取 title/link/pubDate/description。 */
function parseRssRawItems(text: string): RawRecord[] {
  assertRssGuards(text);
  const parsed: unknown = xmlParser.parse(text);
  const channel = rec(rec(rec(parsed)["rss"])["channel"]);
  return arrOf(channel["item"]).filter((entry): entry is RawRecord => entry !== null && typeof entry === "object" && !Array.isArray(entry));
}

/** 服务根地址：入参与环境变量都先 trim，空串 / 纯空白逐级回退到缺省，最后剥尾斜杠。 */
function resolveRoot(explicit: string | undefined, env: string | undefined, fallback: string): string {
  return (explicit?.trim() || env?.trim() || fallback).replace(/\/+$/, "");
}

export function createNewsClient(options: NewsClientOptions = {}): NewsClient {
  const api60sRoot = resolveRoot(options.api60sRoot, process.env.SIXTY_BASE_URL, DEFAULT_60S_API_ROOT);
  const dailyhotRoot = resolveRoot(options.dailyhotRoot, process.env.DAILYHOT_BASE_URL, DEFAULT_DAILYHOT_API_ROOT);
  const feeds: Readonly<Record<RssSourceId, string>> = { ...DEFAULT_NEWS_FEEDS, ...options.feeds };
  const zhihuDailyApi = options.zhihuDailyApi ?? DEFAULT_ZHIHU_DAILY_API;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? NEWS_FETCH_TIMEOUT_MS));
  const maxBytes = Math.max(1, Math.floor(options.maxResponseBytes ?? NEWS_MAX_RESPONSE_BYTES));
  const doFetch = options.fetchImpl ?? fetch;
  const lookup: NewsDnsLookup = options.lookup ?? dnsLookup;
  const now = options.now ?? (() => new Date());
  const timers = options.timers ?? nodeTimers;
  const log = (message: string): void => {
    try {
      options.log?.(message);
    } catch {
      // 日志不许炸取数
    }
  };

  // ===== 带体量上限与超时的文本请求 =====

  /** 读响应体字节并封顶（超限即 cancel 下载，不再 abort 信号，避免与超时语义混淆），再按 content-type / XML 声明解码（人民网 GBK RSS）。 */
  async function readResponseBody(res: Response): Promise<string> {
    try {
      const bytes = await readBytesCapped(res, maxBytes);
      return decodeResponseBytes(bytes, res.headers.get("content-type"));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new Error(
          error.declaredBytes === undefined
            ? `响应超限(>${maxBytes}B)`
            : `响应超限(${error.declaredBytes}B > ${maxBytes}B)`,
        );
      }
      throw error;
    }
  }

  /**
   * 逐跳守卫：重定向目标必须是公网 http(s)——先 `validateBrowserUrl`（scheme / 内网服务名 / 环回与保留地址字面量），
   * 再对主机做 DNS 预检（任一解析结果命中内网 / 保留地址即拒，防 rebinding）。
   * 初始端点是运维配置（含 loopback 自建服务），不在此校验。
   */
  async function guardRedirectTarget(target: string): Promise<void> {
    const checked = validateBrowserUrl(target);
    if (!checked.ok) throw new Error(`重定向目标被拒(${checked.reason})`);
    let resolved: readonly { address: string; family: number }[];
    try {
      resolved = await lookup(checked.hostname, { all: true });
    } catch (error) {
      throw new Error(`重定向目标 DNS 解析失败(${messageOf(error)})`);
    }
    if (resolved.length === 0) throw new Error("重定向目标 DNS 解析失败(无记录)");
    const blocked = resolved.find((entry) => isBlockedIp(entry.address));
    if (blocked) throw new Error(`重定向目标 DNS 解析到内网/保留地址(${blocked.address})`);
  }

  /** 绝不交给 fetch 自动跟随（`redirect: "follow"` 会让源站 302 直达内网 sidecar）：每一跳都先过守卫再请求。 */
  async function fetchWithRedirectGuard(url: string, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const res = await doFetch(current, {
        headers: { "user-agent": PINNED_UA, accept: "application/rss+xml, application/xml;q=0.9, application/json;q=0.8, */*;q=0.8" },
        signal,
        redirect: "manual",
      });
      if (!REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      await Promise.resolve(res.body?.cancel()).catch(() => undefined);
      // 3xx 无 Location：原样交给调用方按 HTTP 错误处理（与 redirect:"follow" 下的报错口径一致）
      if (!location) return res;
      if (hop >= NEWS_MAX_REDIRECTS) throw new Error(`重定向次数过多(>${NEWS_MAX_REDIRECTS})`);
      let next: string;
      try {
        next = new URL(location, current).href;
      } catch {
        throw new Error("重定向目标被拒(invalid_url)");
      }
      await guardRedirectTarget(next);
      current = next;
    }
  }

  async function requestText(url: string): Promise<string> {
    const ctrl = new AbortController();
    const timer = timers.setTimer(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchWithRedirectGuard(url, ctrl.signal);
      if (!res.ok) {
        await Promise.resolve(res.body?.cancel()).catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
      }
      const declared = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) {
        await Promise.resolve(res.body?.cancel()).catch(() => undefined);
        throw new Error(`响应超限(${declared}B)`);
      }
      return await readResponseBody(res);
    } catch (error) {
      if (ctrl.signal.aborted) throw new Error(`超时(>${timeoutMs}ms)`);
      throw new Error(messageOf(error));
    } finally {
      timers.clearTimer(timer);
    }
  }

  async function requestJson(url: string): Promise<unknown> {
    const text = await requestText(url);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("响应不是 JSON");
    }
  }

  // ===== 清洗边界：所有源的字段在这里收口 =====

  function toItem(
    source: NewsSourceId,
    rawTitle: unknown,
    rawUrl: unknown,
    rawDate: unknown,
    rawDesc?: unknown,
  ): CollectedItem | undefined {
    const title = sanitizeExternalForModel(strOf(rawTitle), { maxLen: NEWS_TEXT_MAX });
    const url = sanitizeUrl(strOf(rawUrl));
    if (title.length === 0 || url === undefined) return undefined;
    const desc = sanitizeExternalForModel(stripTags(strOf(rawDesc)), { maxLen: NEWS_TEXT_MAX });
    // 源日期真实解析成功才标 dateKnown：回落取数时刻的条目不参与时效判定
    const parsedDate = parseNewsDate(rawDate);
    // 简介：为空或与标题重复就不留给编辑（重复的「简介」只是噪音）
    const summary = [...desc].slice(0, NEWS_SUMMARY_MAX).join("").trim();
    return {
      title,
      url,
      source,
      publishedAt: (parsedDate ?? now()).toISOString(),
      dateKnown: parsedDate !== undefined,
      ...(summary.length > 0 && summary !== title ? { summary } : {}),
      matchText: `${title} ${desc}`.toLowerCase(),
    };
  }

  function toPublic(item: CollectedItem): NewsItem {
    return {
      title: item.title,
      url: item.url,
      source: item.source,
      publishedAt: item.publishedAt,
      dateKnown: item.dateKnown,
      ...(item.summary !== undefined ? { summary: item.summary } : {}),
    };
  }

  // ===== 各源解析 =====

  /** 60s：data.news 为字符串或 {title,link} 混排；全天共用 data.link 这篇 canonical 文章。 */
  function parse60s(json: unknown): CollectedItem[] {
    const envelope = rec(json);
    if (numOf(envelope["code"]) !== 200) throw new Error(`60s code=${numOf(envelope["code"])}`);
    const data = rec(envelope["data"]);
    const dayLink = strOf(data["link"]);
    const date = data["created_at"] ?? data["date"];
    const out: CollectedItem[] = [];
    for (const entry of arrOf(data["news"])) {
      const item =
        typeof entry === "string"
          ? toItem("60s", entry, dayLink, date)
          // 与 parseDailyHot 同口径：逐个候选 sanitizeUrl，脏主链不短路合法备用链（全天日链）
          : toItem(
            "60s",
            rec(entry)["title"],
            sanitizeUrl(strOf(rec(entry)["link"])) ?? sanitizeUrl(dayLink),
            date,
            rec(entry)["description"],
          );
      if (item !== undefined) out.push(item);
      if (out.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
    }
    if (out.length === 0) throw new Error("60s 无可用条目");
    return out;
  }

  /** 热榜（/v2/weibo、/v2/baidu/hot）：字段名按各家宽容取，日期缺省取数时刻。 */
  function parseHotList(json: unknown, source: "weibo_hot" | "baidu_hot"): CollectedItem[] {
    const envelope = rec(json);
    if (numOf(envelope["code"]) !== 200) throw new Error(`${source} code=${numOf(envelope["code"])}`);
    const out: CollectedItem[] = [];
    for (const entry of arrOf(envelope["data"])) {
      const r = rec(entry);
      // 与 parseDailyHot 同口径：逐个候选 sanitizeUrl，脏主链不短路合法备用链
      const url =
        sanitizeUrl(strOf(r["url"])) ??
        sanitizeUrl(strOf(r["link"])) ??
        sanitizeUrl(strOf(r["url_m"])) ??
        sanitizeUrl(strOf(r["url_pc"]));
      const item = toItem(
        source,
        strOf(r["title"]) || strOf(r["word"]) || strOf(r["query"]),
        url ?? "",
        r["created_at"] ?? undefined,
        r["desc"] ?? r["detail"],
      );
      if (item !== undefined) out.push(item);
      if (out.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
    }
    if (out.length === 0) throw new Error(`${source} 无可用条目`);
    return out;
  }

  function parseRss(text: string, source: RssSourceId): CollectedItem[] {
    const out: CollectedItem[] = [];
    for (const entry of parseRssRawItems(text)) {
      const item = toItem(
        source,
        textOf(entry["title"]),
        textOf(entry["link"]),
        textOf(entry["pubDate"]) || entry["pubDate"],
        textOf(entry["description"]),
      );
      if (item !== undefined) out.push(item);
      if (out.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
    }
    if (out.length === 0) throw new Error(`${source} 无可用条目`);
    return out;
  }

  /** 知乎日报：stories[].url 缺失时退 daily.zhihu.com/story/{id}；date 为 YYYYMMDD。 */
  function parseZhihuDaily(json: unknown): CollectedItem[] {
    const root = rec(json);
    const date = root["date"];
    const out: CollectedItem[] = [];
    for (const entry of arrOf(root["stories"])) {
      const r = rec(entry);
      const id = strOf(r["id"]);
      // 与 parseDailyHot 同口径：脏主链不短路 canonical story 链接
      const url =
        sanitizeUrl(strOf(r["url"])) ??
        (id.length > 0 ? sanitizeUrl(`https://daily.zhihu.com/story/${id}`) : undefined);
      const item = toItem("zhihu_daily", r["title"], url ?? "", date, r["hint"]);
      if (item !== undefined) out.push(item);
      if (out.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
    }
    if (out.length === 0) throw new Error("zhihu_daily 无可用条目");
    return out;
  }

  /**
   * DailyHotApi 聚合源：{code, updateTime, data: [{title, url, mobileUrl, timestamp, desc}]}。
   * code≠200、data 非数组或无可用条目均判单源失败；主 url 非空但非法（javascript: / 脏多行）时
   * 回退合法的 mobileUrl，两者皆非法才丢弃；日期优先条目 timestamp，缺省回 envelope.updateTime。
   */
  function parseDailyHot(json: unknown, source: DailyHotSourceId): CollectedItem[] {
    const envelope = rec(json);
    if (numOf(envelope["code"]) !== 200) throw new Error(`${source} code=${numOf(envelope["code"])}`);
    const data = envelope["data"];
    if (!Array.isArray(data)) throw new Error(`${source} 无可用条目`);
    const out: CollectedItem[] = [];
    for (const entry of data) {
      const r = rec(entry);
      const url = sanitizeUrl(strOf(r["url"])) ?? sanitizeUrl(strOf(r["mobileUrl"]));
      const item = toItem(source, r["title"], url ?? "", r["timestamp"] ?? envelope["updateTime"], r["desc"]);
      if (item !== undefined) out.push(item);
      if (out.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
    }
    if (out.length === 0) throw new Error(`${source} 无可用条目`);
    return out;
  }

  // ===== 健康记账（内存 + 状态翻转一次性日志） =====

  interface HealthState {
    ok: boolean;
    lastOkAt?: string;
    lastError?: string;
    failureStreak: number;
  }

  const healthStates = new Map<NewsSourceId, HealthState>();

  function markOk(source: NewsSourceId): void {
    const prev = healthStates.get(source);
    if (prev !== undefined && !prev.ok) log(`新闻源 ${source} 恢复`);
    healthStates.set(source, { ok: true, lastOkAt: now().toISOString(), failureStreak: 0 });
  }

  function markDown(source: NewsSourceId, message: string): void {
    const prev = healthStates.get(source);
    const streak = (prev?.failureStreak ?? 0) + 1;
    // 翻转才报：连续失败只刷 streak，不刷屏
    if (prev === undefined || prev.ok) log(`新闻源 ${source} 不可用：${message}`);
    healthStates.set(source, { ok: false, lastError: message, failureStreak: streak });
  }

  /** 各源解析（不做时效过滤）。 */
  async function fetchSourceItems(source: NewsSourceId): Promise<CollectedItem[]> {
    switch (source) {
      case "60s":
        return parse60s(await requestJson(`${api60sRoot}/v2/60s`));
      case "weibo_hot":
        return parseHotList(await requestJson(`${api60sRoot}/v2/weibo`), "weibo_hot");
      case "baidu_hot":
        return parseHotList(await requestJson(`${api60sRoot}/v2/baidu/hot`), "baidu_hot");
      case "zhihu_daily":
        return parseZhihuDaily(await requestJson(zhihuDailyApi));
      case "jiemian":
      case "huxiu":
      case "ithome":
      case "people":
        return parseRss(await requestText(feeds[source]), source);
      default:
        return parseDailyHot(await requestJson(`${dailyhotRoot}${DAILYHOT_ROUTES[source]}`), source);
    }
  }

  /**
   * 机械时效闸：源日期已知且超期的、或 URL 路径带归档日期且超期的旧闻整条剔除（源日期未知的条目不凭取数时刻误杀）。
   * 原本有条目但过滤后剩 0 条 → 抛语义错（`<source> 全为过期旧闻`），由 fetchWithHealth 记健康失败，不污染候选池。
   */
  async function fetchRaw(source: NewsSourceId): Promise<CollectedItem[]> {
    const items = await fetchSourceItems(source);
    const maxAgeMs = options.maxAgeMs ?? NEWS_MAX_AGE_MS;
    // 0 / Infinity / 非正数 / NaN 一律视为关闭
    if (!(maxAgeMs > 0) || !Number.isFinite(maxAgeMs)) return items;
    const nowMs = now().getTime();
    const fresh = items.filter((item) => {
      if (item.dateKnown && nowMs - Date.parse(item.publishedAt) > maxAgeMs) return false;
      const urlDateMs = extractUrlArchiveDateMs(item.url);
      return urlDateMs === undefined || nowMs - urlDateMs <= maxAgeMs;
    });
    if (items.length > 0 && fresh.length === 0) throw new Error(`${source} 全为过期旧闻`);
    return fresh;
  }

  async function fetchWithHealth(source: NewsSourceId): Promise<CollectedItem[]> {
    try {
      const items = await fetchRaw(source);
      markOk(source);
      return items;
    } catch (error) {
      markDown(source, messageOf(error).slice(0, 80));
      throw error;
    }
  }

  // ===== topic 两层映射 =====

  const warnedUnknown = new Set<string>();

  /**
   * 高权重直通源占比闸：prioritySources 的条目整体提到最前排，但最多占 floor(cap/2)（下限 1），
   * 其余名额留给普通源；普通源不足时用直通源回填，不浪费名额。
   */
  function applyPriorityCap(items: readonly CollectedItem[], prioritySources: ReadonlySet<NewsSourceId>, cap: number): NewsItem[] {
    if (prioritySources.size === 0) return items.slice(0, cap).map(toPublic);
    const priority: CollectedItem[] = [];
    const regular: CollectedItem[] = [];
    for (const item of items) (prioritySources.has(item.source) ? priority : regular).push(item);
    const priorityCap = Math.min(priority.length, Math.max(1, Math.floor(cap / 2)));
    return [...priority.slice(0, priorityCap), ...regular, ...priority.slice(priorityCap)].slice(0, cap).map(toPublic);
  }

  async function collectForTopics(
    topics: readonly NewsTopicQuery[],
    limits: { perTopicInput: number },
  ): Promise<NewsTopicFeed[]> {
    const cap = Math.max(1, Math.floor(limits.perTopicInput));
    const queries = topics.map((topic) => {
      const sources: NewsSourceId[] = [];
      for (const raw of topic.sources) {
        const id = String(raw);
        if (isNewsSourceId(id)) {
          if (!sources.includes(id)) sources.push(id);
        } else if (!warnedUnknown.has(id)) {
          warnedUnknown.add(id);
          log(`未知新闻源，已忽略：${id}`);
        }
      }
      // 高权重直通源只认本 topic sources 内的合法源；其余静默忽略（配置侧已告警，运行时不重复刷日志）
      const prioritySources = new Set<NewsSourceId>();
      for (const raw of topic.prioritySources ?? []) {
        const id = String(raw);
        if (isNewsSourceId(id) && sources.includes(id)) prioritySources.add(id);
      }
      return {
        name: strOf(topic.name),
        sources,
        prioritySources,
        keywords: topic.keywords.map((k) => String(k).toLowerCase().trim()).filter((k) => k.length > 0),
        exclude: topic.exclude.map((k) => String(k).toLowerCase().trim()).filter((k) => k.length > 0),
      };
    });

    const needed = [...new Set(queries.flatMap((query) => query.sources))];
    const loaded = new Map<NewsSourceId, CollectedItem[]>();
    const failures: string[] = [];
    await Promise.all(
      needed.map(async (source) => {
        try {
          loaded.set(source, await fetchWithHealth(source));
        } catch (error) {
          failures.push(`${source}:${messageOf(error).slice(0, 60)}`);
        }
      }),
    );
    if (needed.length > 0 && loaded.size === 0) throw new NewsAllSourcesDownError(failures);

    return queries.map((query) => {
      const pool = query.sources.flatMap((source) => loaded.get(source) ?? []);
      // exclude 黑名单：标题命中即丢（简介不参与，误伤面更小）
      const kept = pool.filter((item) => !query.exclude.some((word) => item.title.toLowerCase().includes(word)));
      // 第一层：keywords 命中（标题+简介）优先；第二层：未命中按源轮转兜底
      const hits = kept.filter((item) => query.keywords.some((word) => item.matchText.includes(word)));
      const hitSet = new Set(hits);
      const fallback = kept.filter((item) => !hitSet.has(item));
      // 命中层与兜底层各自去重后跨源轮转，拼接后再做一次全局去重（F-fed91115ecb0 / F-377adb99abcc）：
      // 层内去重管不住跨层——同 url+title 的条目一条简介命中关键词进 hits、另一条不命中进 fallback（或同源不同简介），
      // 会跨层各占 1 个名额白白挤掉 perTopicInput 里的其余唯一候选；全局去重保留 hits 优先顺序，
      // 再施加高权重直通源占比闸并截 perTopicInput
      const items = dedupeByKey([
        ...interleaveBySource(dedupeByKey(hits), query.sources),
        ...interleaveBySource(dedupeByKey(fallback), query.sources),
      ]);
      return { topic: query.name, items: applyPriorityCap(items, query.prioritySources, cap) };
    });
  }

  return {
    async fetchSource(source: NewsSourceId): Promise<NewsItem[]> {
      if (!isNewsSourceId(source)) throw new Error(`未知新闻源：${source}`);
      return (await fetchWithHealth(source)).map(toPublic);
    },
    health(): Record<string, SourceHealth> {
      const out: Record<string, SourceHealth> = {};
      for (const [source, state] of healthStates) {
        out[source] = {
          ok: state.ok,
          failureStreak: state.failureStreak,
          ...(state.lastOkAt !== undefined ? { lastOkAt: state.lastOkAt } : {}),
          ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
        };
      }
      return out;
    },
    collectForTopics,
  };
}
