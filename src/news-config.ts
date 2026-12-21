/**
 * 新闻配置常量与 topics 校验（零第三方依赖）。
 *
 * 独立拆出原因：`scripts/lib/deps.ts` 必须在 `node_modules` 缺失时也能加载（`ensureNodeDeps` 的前提，
 * 见 `test/deps.test.ts` 守卫），而 `src/fish-config.ts` 依赖 `@earendil-works/pi-schema`，不能被部署脚本
 * 静态引用；因此新闻 topics 的结构常量与逐条校验单列于此，`fish-config.ts` 原地 re-export 并复用同一份校验函数，
 * 唯一事实源不分裂。
 */
import { readFileSync } from "node:fs";
import { FISH_CONFIG_PATH } from "./paths.ts";

/**
 * 新闻 topic 的来源枚举：与新闻客户端（外部计划 E6）的取数实现一一对应（60s 热榜 / RSS / 知乎日报 +
 * DailyHotApi 社区聚合 19 源，含 6 个二次元/二游源与 github / dgtle）。`people`（人民网 RSS）已停更，仅为兼容老配置保留在枚举内。
 */
export const NEWS_SOURCES: readonly string[] = [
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

/** 板块级输出上限 `maxOutput` 的上界（含）；未给时回落全局 `news.perTopicOutput`。 */
export const NEWS_TOPIC_OUTPUT_MAX = 10;

/** 单个新闻 topic：按 sources+keywords 取料，exclude 词表先过滤（如娱乐圈）。 */
export interface NewsTopicConfig {
  /** topic 名（播报分节标题）。 */
  name: string;
  /** 取料来源（NEWS_SOURCES 的非空子集）。 */
  sources: string[];
  /**
   * 高权重直通源（可选，必须是 `sources` 的子集）：这些源的条目不经关键词命中直接进候选池最前排，
   * 占比最多 floor(perTopicInput/2)（下限 1），其余名额留给普通源。缺省不挂键。
   */
  prioritySources?: string[];
  /** 关键词命中表（sources+keywords 两层映射的第一层）。 */
  keywords: string[];
  /** 排除词表（标题命中即剔除）。 */
  exclude: string[];
  /** 板块级输出条数上限（可选，1–NEWS_TOPIC_OUTPUT_MAX）；缺省回落全局 `news.perTopicOutput`。 */
  maxOutput?: number;
}

/** 新闻播报管线（外部计划 E6–E7）的行为参数。逐字段校验，非法告警保留缺省，热生效。 */
export interface NewsConfig {
  /** 每天开始备料时点（HH:MM）。 */
  at: string;
  /** 播报目标群号（纯数字）；空串 = 不启用。必须是 .env GROUPS 白名单内的群号——域校验在运行时消费处（E7），这里只做格式校验。 */
  targetGroup: string;
  /** 播报 topic 表；显式给 topics 就整体覆盖缺省五 topic。 */
  topics: NewsTopicConfig[];
  /** 每 topic 送模型的输入上限（条）。 */
  perTopicInput: number;
  /** 每 topic 输出的新闻条数上限（条）。 */
  perTopicOutput: number;
}

/**
 * 缺省五板块固定顺序与差异化配额：AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2（共 12 条）。
 * 缺省源以 DailyHotApi 社区聚合为主（界面 RSS 已停、人民网 RSS 停更已移出缺省、60s 退出缺省）；
 * AI 板块以 GitHub 热门项目为高权重直通源（英文仓库不命中中文关键词也能稳定入选），并轻度排除财报 / IPO /
 * 股价 / 融资 / 估值等纯商业财务噪音（不排「上市」这类技术/产品词）；科技数码并入数字尾巴；
 * 趣闻二次元并入 6 个二次元/二游源并保留微博热搜兼顾漫展/cos，带娱乐圈 exclude 词表，词表可热改。
 */
export const NEWS_DEFAULTS: NewsConfig = {
  at: "10:30",
  targetGroup: "",
  topics: [
    {
      name: "AI",
      sources: ["github", "36kr", "ithome", "sspai", "geekpark"],
      prioritySources: ["github"],
      keywords: ["AI", "人工智能", "大模型", "机器学习", "AIGC"],
      exclude: ["财报", "IPO", "股价", "融资", "估值"],
      maxOutput: 4,
    },
    {
      name: "科技数码",
      sources: ["dgtle", "ifanr", "ithome", "sspai", "geekpark", "36kr"],
      keywords: ["科技", "数码", "手机", "芯片", "发布会"],
      exclude: [],
      maxOutput: 2,
    },
    { name: "时政", sources: ["thepaper", "qq_news", "sina_news"], keywords: ["时政", "国内", "国际", "外交", "政策"], exclude: [], maxOutput: 2 },
    { name: "军事", sources: ["thepaper", "qq_news", "sina_news", "toutiao", "weibo_hot"], keywords: ["军事", "国防", "军演", "战机", "军舰"], exclude: [], maxOutput: 2 },
    {
      name: "趣闻二次元",
      sources: ["bilibili_hot", "acfun", "ngabbs", "yystv", "miyoushe", "genshin", "starrail", "honkai", "weibo_hot"],
      keywords: [
        "二次元", "动漫", "新番", "番剧", "漫画", "轻小说", "cos", "cosplay", "漫展", "手办",
        "二游", "原神", "星穹铁道", "崩坏", "明日方舟", "终末地", "绝区零", "鸣潮", "碧蓝档案", "蔚蓝档案",
        "热梗", "游戏", "趣闻",
      ],
      exclude: ["明星", "综艺", "出轨", "官宣恋情", "红毯", "颁奖礼", "八卦", "热搜第一"],
      maxOutput: 2,
    },
  ],
  perTopicInput: 20,
  perTopicOutput: 5,
};

const NEWS_TOPIC_KEYS: ReadonlySet<string> = new Set(["name", "sources", "prioritySources", "keywords", "exclude", "maxOutput"]);

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function nonBlankString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const item of raw) {
    if (typeof item !== "string") return undefined;
  }
  return raw as string[];
}

/** topics 数组的逐条校验：非数组回默认；坏 topic 整条剔除并告警，合法 topic 照用。 */
export function checkNewsTopics(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: NewsTopicConfig[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是 topic 数组，已回默认`);
    return { valid: false };
  }
  const topics: NewsTopicConfig[] = [];
  raw.forEach((item, index) => {
    if (!isPlainObject(item)) {
      problems.push(`${prefix}[${index}] 必须是对象，已忽略`);
      return;
    }
    const t = item;
    const at = `${prefix}[${index}]`;
    // topic 内未知键同样显式告警（嵌套 topics 的 key 校验）
    for (const key of Object.keys(t)) {
      if (!NEWS_TOPIC_KEYS.has(key)) problems.push(`${at}.${key} 不是受控字段，已忽略`);
    }
    const name = nonBlankString(t["name"]);
    if (name === undefined) {
      problems.push(`${at}.name 必须是非空字符串，已忽略`);
      return;
    }
    const sourcesRaw = t["sources"];
    const sources = Array.isArray(sourcesRaw)
      ? [...new Set(sourcesRaw.filter((s): s is string => typeof s === "string" && NEWS_SOURCES.includes(s)))]
      : [];
    if (sources.length === 0) {
      problems.push(`${at}.sources 必须是来源枚举，该 topic 已忽略`);
      return;
    }
    if (Array.isArray(sourcesRaw) && sources.length < new Set(sourcesRaw).size) {
      problems.push(`${at}.sources 有来源不在枚举内，已剔除`);
    }
    const keywords = stringArray(t["keywords"]);
    if (keywords === undefined && t["keywords"] !== undefined) problems.push(`${at}.keywords 必须是字符串数组，已回空`);
    const exclude = stringArray(t["exclude"]);
    if (exclude === undefined && t["exclude"] !== undefined) problems.push(`${at}.exclude 必须是字符串数组，已回空`);
    const topic: NewsTopicConfig = { name, sources, keywords: keywords ?? [], exclude: exclude ?? [] };
    // 板块级输出上限：只认 1–NEWS_TOPIC_OUTPUT_MAX 的整数（数字串不兼容），非法只告警并忽略该字段、不剔整条 topic
    const maxOutput = t["maxOutput"];
    if (maxOutput !== undefined) {
      if (typeof maxOutput === "number" && Number.isInteger(maxOutput) && maxOutput >= 1 && maxOutput <= NEWS_TOPIC_OUTPUT_MAX) topic.maxOutput = maxOutput;
      else problems.push(`${at}.maxOutput 必须是 1–${NEWS_TOPIC_OUTPUT_MAX} 的整数，已忽略`);
    }
    // 高权重直通源：非字符串数组整字段忽略；数组内只保留本 topic sources 内的源并去重，全被剔除时不挂键
    const priorityRaw = t["prioritySources"];
    if (priorityRaw !== undefined) {
      const prioritySources = stringArray(priorityRaw);
      if (prioritySources === undefined) problems.push(`${at}.prioritySources 必须是字符串数组，已忽略`);
      else {
        const kept = [...new Set(prioritySources.filter((s) => sources.includes(s)))];
        if (kept.length < new Set(prioritySources).size) problems.push(`${at}.prioritySources 有来源不在本 topic 的 sources 内，已剔除`);
        if (kept.length > 0) topic.prioritySources = kept;
      }
    }
    topics.push(topic);
  });
  return { valid: true, value: topics };
}

/**
 * 读取当前生效的 news.topics（与 `loadFishConfig().config.news.topics` 同口径，零第三方依赖）：
 * 文件缺席、JSON 损坏、news 非对象或 topics 非法时回内置缺省，合法 topics 逐条剔除非法源后返回。
 */
export function readEffectiveNewsTopics(path: string = FISH_CONFIG_PATH): readonly NewsTopicConfig[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed["news"])) return NEWS_DEFAULTS.topics;
    const rawTopics = parsed["news"]["topics"];
    if (rawTopics === undefined) return NEWS_DEFAULTS.topics;
    const checked = checkNewsTopics(rawTopics, "news.topics", []);
    return checked.valid && checked.value !== undefined ? checked.value : NEWS_DEFAULTS.topics;
  } catch {
    return NEWS_DEFAULTS.topics;
  }
}
