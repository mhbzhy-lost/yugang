export type DrawRemoteProvider = "gpt" | "wan" | "qwen" | "gemini";
export type VoiceEngine = "gpt-sovits" | "qwen-tts";
export type HotlistSource = "weibo_hot" | "baidu_hot" | "zhihu_hot" | "bili_hot";

export const DRAW_MAIN_BACKENDS = (
  "anima3.8b-wan,anima3.8b,anima2.9b,miaomiao-2.9b,nova-2.9b,hooch-2.9b,anima2b," +
  "anima2b-v30,anima3.8b-v30e25,anima2b-v30e25,krea2,glossline-3.8b,nova-reorange-2.9b,anima3.8b-q35"
).split(",");
export type DrawMainBackend = string;

export const DEFAULT_DRAW_REMOTE_MODELS: Readonly<Record<DrawRemoteProvider, string>> = {
  gpt: "gpt-image-1",
  wan: "wanx2.1-t2i-turbo",
  qwen: "qwen-image",
  gemini: "gemini-2.0-flash-exp-image-generation",
};

export const HOTLIST_SOURCES = ["weibo_hot", "baidu_hot", "zhihu_hot", "bili_hot"] as const;
const NEWS_SOURCES =
  "github,36kr,ithome,sspai,geekpark,dgtle,ifanr,thepaper,qq_news,sina_news,toutiao,weibo_hot,bilibili_hot,acfun,ngabbs,yystv,miyoushe,genshin,starrail,honkai,zhihu_hot,baidu_hot,zhihu_daily,60s";
export const NEWS_SOURCE_IDS = NEWS_SOURCES.split(",");

export interface DrawRemoteConfig {
  enabled: boolean;
  provider: DrawRemoteProvider;
  models: Record<DrawRemoteProvider, string>;
}
export interface VoicePersonaConfig {
  engine: VoiceEngine;
  speed?: number;
  url?: string;
  hotFix?: Record<string, string>;
}
export interface SlangConfig {
  enabled: boolean;
  syncSlots: string[];
  hotlistSources: HotlistSource[];
  maxMissPerSync: number;
}
export interface NewsTopicConfig {
  name: string;
  sources: string[];
  prioritySources?: string[];
  keywords?: string[];
  exclude?: string[];
  maxOutput?: number;
}
export interface NewsConfig {
  at: string;
  targetGroup: string;
  perTopicInput: number;
  perTopicOutput: number;
  topics: NewsTopicConfig[];
}
export interface VideoConfig {
  browseMaxViewsPerRound: number;
  dailyBudget: number;
  audioEnabled: boolean;
  audioMaxSeconds: number;
}

export const DEFAULT_NEWS_TOPICS: readonly NewsTopicConfig[] = [
  {
    name: "AI",
    maxOutput: 4,
    sources: "github,36kr,ithome,sspai,geekpark".split(","),
    prioritySources: ["github"],
    exclude: "财报,IPO,股价,融资,估值".split(","),
  },
  { name: "科技数码", maxOutput: 2, sources: "dgtle,ifanr,ithome,sspai,geekpark,36kr".split(",") },
  { name: "时政", maxOutput: 2, sources: "thepaper,qq_news,sina_news".split(",") },
  {
    name: "军事",
    maxOutput: 2,
    sources: "thepaper,qq_news,sina_news,toutiao,weibo_hot".split(","),
  },
  {
    name: "趣闻二次元",
    maxOutput: 2,
    sources: "bilibili_hot,acfun,ngabbs,yystv,miyoushe,genshin,starrail,honkai,weibo_hot".split(
      ",",
    ),
    exclude: "明星,综艺,出轨,官宣恋情,红毯,颁奖礼,八卦,热搜第一".split(","),
  },
];

export const DEFAULT_DRAW_REMOTE_CONFIG: DrawRemoteConfig = {
  enabled: true,
  provider: "qwen",
  models: { ...DEFAULT_DRAW_REMOTE_MODELS },
};
export const DEFAULT_SLANG_CONFIG: SlangConfig = {
  enabled: true,
  syncSlots: ["03:30"],
  hotlistSources: [...HOTLIST_SOURCES],
  maxMissPerSync: 20,
};
export const DEFAULT_NEWS_CONFIG: NewsConfig = {
  at: "10:30",
  targetGroup: "",
  perTopicInput: 20,
  perTopicOutput: 5,
  topics: DEFAULT_NEWS_TOPICS.map((t) => ({
    ...t,
    sources: [...t.sources],
    ...(t.prioritySources ? { prioritySources: [...t.prioritySources] } : {}),
    ...(t.exclude ? { exclude: [...t.exclude] } : {}),
  })),
};
export const DEFAULT_VIDEO_CONFIG: VideoConfig = {
  browseMaxViewsPerRound: 5,
  dailyBudget: 60,
  audioEnabled: true,
  audioMaxSeconds: 180,
};

const BACKEND_SET = new Set<string>(DRAW_MAIN_BACKENDS);
const REMOTE_PROVIDERS = new Set<string>(["gpt", "wan", "qwen", "gemini"]);
const VOICE_ENGINES = new Set<string>(["gpt-sovits", "qwen-tts"]);
const HOTLIST_SET = new Set<string>(HOTLIST_SOURCES);
const NEWS_SOURCE_SET = new Set<string>(NEWS_SOURCE_IDS);
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const DIGITS_RE = /^\d+$/;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const isStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function readBool(src: Record<string, unknown>, k: string, fb: boolean, p: string, w: string[]) {
  if (src[k] === undefined) return fb;
  if (typeof src[k] === "boolean") return src[k];
  w.push(`${p}.${k} 非布尔值，保留缺省`);
  return fb;
}
function readInt(
  src: Record<string, unknown>,
  k: string,
  fb: number,
  lo: number,
  hi: number,
  p: string,
  w: string[],
) {
  if (src[k] === undefined) return fb;
  if (isIntIn(src[k], lo, hi)) return src[k];
  w.push(`${p}.${k} 非法，保留缺省`);
  return fb;
}

export function parseDrawMainBackend(raw: unknown, w: string[]): DrawMainBackend {
  if (raw === undefined) return "anima3.8b-wan";
  if (typeof raw === "string" && BACKEND_SET.has(raw.trim())) return raw.trim() as DrawMainBackend;
  w.push(`drawMainBackend 非法（${String(raw)}），保留缺省 anima3.8b-wan`);
  return "anima3.8b-wan";
}

export function parseDrawRemoteBlock(
  blk: Record<string, unknown>,
  dst: DrawRemoteConfig,
  w: string[],
): void {
  dst.enabled = readBool(blk, "enabled", dst.enabled, "drawRemote", w);
  if (blk.provider !== undefined) {
    if (typeof blk.provider === "string" && REMOTE_PROVIDERS.has(blk.provider))
      dst.provider = blk.provider as DrawRemoteProvider;
    else w.push("drawRemote.provider 非法，保留缺省");
  }
  if (blk.models === undefined) return;
  if (!isObj(blk.models)) {
    w.push("drawRemote.models 不是对象，保留缺省");
    return;
  }
  const merged = { ...DEFAULT_DRAW_REMOTE_MODELS };
  for (const [k, v] of Object.entries(blk.models)) {
    if (!REMOTE_PROVIDERS.has(k)) w.push(`drawRemote.models.${k} 未知通道，已忽略`);
    else if (typeof v !== "string" || !v.trim()) w.push(`drawRemote.models.${k} 必须为非空字符串`);
    else merged[k as DrawRemoteProvider] = v.trim();
  }
  dst.models = merged;
}

export function parseVoicesBlock(
  blk: Record<string, unknown>,
  w: string[],
): Record<string, VoicePersonaConfig> {
  const out: Record<string, VoicePersonaConfig> = {};
  for (const [persona, raw] of Object.entries(blk)) {
    if (!isObj(raw) || typeof raw.engine !== "string" || !VOICE_ENGINES.has(raw.engine.trim())) {
      w.push(`voices.${persona} 非法（engine 仅支持 gpt-sovits/qwen-tts），已忽略`);
      continue;
    }
    const e: VoicePersonaConfig = { engine: raw.engine.trim() as VoiceEngine };
    if (
      typeof raw.speed === "number" &&
      Number.isFinite(raw.speed) &&
      raw.speed >= 0.5 &&
      raw.speed <= 2
    )
      e.speed = raw.speed;
    else if (raw.speed !== undefined) w.push(`voices.${persona}.speed 超出 0.5-2.0，已忽略`);
    if (typeof raw.url === "string" && raw.url.trim()) e.url = raw.url.trim();
    else if (raw.url !== undefined) w.push(`voices.${persona}.url 非法，已忽略`);
    if (isObj(raw.hotFix)) {
      const hf: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(raw.hotFix)) if (typeof hv === "string") hf[hk] = hv;
      e.hotFix = hf;
    } else if (raw.hotFix !== undefined) w.push(`voices.${persona}.hotFix 不是对象，已忽略`);
    out[persona] = e;
  }
  return out;
}

export function parseSlangBlock(blk: Record<string, unknown>, dst: SlangConfig, w: string[]): void {
  dst.enabled = readBool(blk, "enabled", dst.enabled, "slang", w);
  dst.maxMissPerSync = readInt(blk, "maxMissPerSync", dst.maxMissPerSync, 1, 50, "slang", w);
  if (blk.syncSlots !== undefined) {
    if (!Array.isArray(blk.syncSlots)) w.push("slang.syncSlots 不是数组，保留缺省");
    else if (blk.syncSlots.length === 0) dst.syncSlots = [];
    else {
      const valid = blk.syncSlots.filter(
        (s): s is string => typeof s === "string" && TIME_RE.test(s),
      );
      if (valid.length < blk.syncSlots.length) w.push("slang.syncSlots 含非法时刻，已剔除");
      dst.syncSlots = valid.length > 0 ? valid : ["03:30"];
      if (valid.length === 0) w.push('slang.syncSlots 全部非法，回退默认 ["03:30"]');
    }
  }
  if (blk.hotlistSources !== undefined) {
    if (!Array.isArray(blk.hotlistSources)) w.push("slang.hotlistSources 不是数组，保留缺省");
    else {
      const valid = blk.hotlistSources.filter(
        (s): s is HotlistSource => typeof s === "string" && HOTLIST_SET.has(s),
      );
      if (valid.length > 0) dst.hotlistSources = valid;
      else w.push("slang.hotlistSources 无有效源，保留缺省");
    }
  }
}

export function parseNewsBlock(blk: Record<string, unknown>, dst: NewsConfig, w: string[]): void {
  if (typeof blk.at === "string" && TIME_RE.test(blk.at)) dst.at = blk.at;
  else if (blk.at !== undefined) w.push("news.at 非法，保留缺省");
  if (
    typeof blk.targetGroup === "string" &&
    (blk.targetGroup === "" || DIGITS_RE.test(blk.targetGroup))
  )
    dst.targetGroup = blk.targetGroup;
  else if (blk.targetGroup !== undefined) w.push("news.targetGroup 非法，保留缺省");
  dst.perTopicInput = readInt(blk, "perTopicInput", dst.perTopicInput, 1, 100, "news", w);
  dst.perTopicOutput = readInt(blk, "perTopicOutput", dst.perTopicOutput, 1, 20, "news", w);
  if (blk.topics === undefined) return;
  if (!Array.isArray(blk.topics)) {
    w.push("news.topics 不是数组，保留缺省");
    return;
  }
  const parsed: NewsTopicConfig[] = [];
  for (const item of blk.topics) {
    if (
      !isObj(item) ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      !isStrArr(item.sources)
    )
      continue;
    const sources = item.sources.filter((s) => NEWS_SOURCE_SET.has(s));
    if (sources.length === 0) continue;
    const t: NewsTopicConfig = { name: item.name.trim(), sources };
    if (isStrArr(item.prioritySources))
      t.prioritySources = item.prioritySources.filter((s) => sources.includes(s));
    if (isStrArr(item.keywords)) t.keywords = [...item.keywords];
    if (isStrArr(item.exclude)) t.exclude = [...item.exclude];
    if (item.maxOutput !== undefined)
      t.maxOutput = readInt(item, "maxOutput", 5, 1, 10, `news.topics.${t.name}`, w);
    parsed.push(t);
  }
  if (parsed.length > 0) dst.topics = parsed;
  else w.push("news.topics 无有效板块，保留缺省");
}

export function parseVideoBlock(blk: Record<string, unknown>, dst: VideoConfig, w: string[]): void {
  dst.browseMaxViewsPerRound = readInt(
    blk,
    "browseMaxViewsPerRound",
    dst.browseMaxViewsPerRound,
    1,
    50,
    "video",
    w,
  );
  dst.dailyBudget = readInt(blk, "dailyBudget", dst.dailyBudget, 1, 1000, "video", w);
  dst.audioEnabled = readBool(blk, "audioEnabled", dst.audioEnabled, "video", w);
  dst.audioMaxSeconds = readInt(blk, "audioMaxSeconds", dst.audioMaxSeconds, 15, 300, "video", w);
}
