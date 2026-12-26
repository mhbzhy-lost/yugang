/**
 * fish.config.json —— 可让鱼自己调的行为参数。
 *
 * 与 .env 的分工：
 *   .env            机器/身份/凭据/安全边界（MASTER_QQ、GROUPS、token、路径、模型选择），鱼无权改
 *   fish.config.json 纯行为调参（随机门概率、思考档、换页阈值、周报群），鱼可以读写
 *
 * 热生效：每次取值都 stat mtime，文件变了就重读，改完下一轮即生效，不需要重启。
 * 校验：数值越界/枚举不对时保留旧值（或默认值）并打一行告警，绝不让鱼把自己调成刷屏机器。
 * 优先级：fish.config.json > .env > 内置默认（旧 env 仍认，避免线上配置一夜失效）。
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./lib/fs.ts";
import { checkNewsTopics, NEWS_DEFAULTS, NEWS_SOURCES, NEWS_TOPIC_OUTPUT_MAX, type NewsConfig, type NewsTopicConfig } from "./news-config.ts";
import { checkDownloadConfigBlock, DEFAULT_DOWNLOAD_CONFIG, type DownloadConfig } from "./fish-config-download.ts";
export { NEWS_DEFAULTS, NEWS_SOURCES, NEWS_TOPIC_OUTPUT_MAX, type NewsConfig, type NewsTopicConfig, DEFAULT_DOWNLOAD_CONFIG, type DownloadConfig };
import { FISH_CONFIG_PATH } from "./paths.ts";
import { baseChatKey, parseChatAddress } from "./channel/address.ts";
import { CONFIGURABLE_DRAW_BACKEND_IDS, DEFAULT_DRAW_BACKEND, DRAW_BACKEND_IDS } from "./tools/draw/backends/ids.ts";
import { arr, bool, compile, int, map, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  checkBySchema,
  checkSoftField,
  checkSoftObjectBlock,
  coerceNumericInput,
  findCredentialKey,
  isPlainObject,
  trimStringInput,
  type SoftFieldSpec,
} from "./fish-config-schema.ts";

/** 搭话模式标记（兼容 harness 的 runtime 裁剪）：next = 开窗两态；free = 自由活动模式
 *  （专用白名单群恒可搭话、60 秒一拍合并）；非群会话（私聊 / worker）标 legacy 以裁掉
 *  runtime 的窗口协议小节（行为与历史一致），不再有开关语义。 */
export type EngagementMode = "legacy" | "free";

/** 搭话参数（2026-11-06 合并：自由活动模式唯一，开窗两态已退役）；逐字段校验，非法告警保留缺省，热生效。 */
export interface EngageConfig {
  /** 自由活动模式的拍长（秒，15–3600，缺省 60）：一拍把这段时间内全部发送者的非 @ 消息合成一轮。 */
  freeSeconds: number;
  /** 纯安静非禁言状态下每小时期望自主开口次数（0–12，缺省 1，允许小数不取整）：按 ±30% 抖动间隔均匀触发，
   *  群聊活跃时顺手重置静默计时，禁言时段暂停不欠账；0 = 恒关。 */
  freeBrowsePerHour: number;
  /** 单拍提交上限（条，1–200，缺省 50）：超出留最近 N 条、丢弃最旧并计数留日志——唯一收集器有损点。 */
  freeBatchMax: number;
  /** @ 轮背景条数（1–100，可选）：不设 = 全量未读（补到 lastmsg flag，recent 30 条天然上限）；
   *  设了 = 锚点前最近 N 条再剔已读，截断外的未读按主人裁定视为已读丢弃。已读标记本身
   *  不受它影响（每次唤醒轮无条件推满到最新消息）。 */
  answerContextSize?: number;
  /** @ 轮额外补读 @ 发起者本人的最近 N 条历史（0–20，可选）：0/不设 = 不补读；补读不受
   *  answerContextSize 截断影响，但同受已读标记过滤（不输入早于 flag 的消息），与群背景
   *  去重后按真实到达顺序合并进同一条时间线。 */
  answerSenderHistorySize?: number;
  /** 按群覆盖（群号 → 差异化参数）：命中键覆盖全局缺省，未命中键/群用全局值。
   *  大群降频的专用旋钮（如 freeSeconds 拉到 1200 = 20 分钟看一眼）。 */
  byGroup?: Record<string, EngageGroupOverride>;
}

/** engage.byGroup 的单群覆盖形状：全部可选，只覆盖显式给出的键。 */
export interface EngageGroupOverride {
  freeSeconds?: number;
  freeBrowsePerHour?: number;
  freeBatchMax?: number;
  answerContextSize?: number;
  answerSenderHistorySize?: number;
}

/** engage 参数的运行侧合并视图（消费点统一走它，不各自读 config.engage）。 */
export interface EngageSettings {
  freeSeconds: number;
  freeBrowsePerHour: number;
  freeBatchMax: number;
  answerContextSize?: number;
  answerSenderHistorySize?: number;
}

/** byGroup 的键：QQ 群保持裸群号（存量配置零迁移）；其他平台为 `<platform>:<id>`（config 加载器校验键为纯数字群号，本期只会命中 QQ）。 */
export function engageGroupOverrideKey(chatKey: string): string | undefined {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.kind !== "group") return undefined;
  return address.platform === "qq" ? address.id : `${address.platform}:${address.id}`;
}

/** chatKey（含 #人格 后缀也认前缀）→ engage 参数：按群覆盖命中优先，未命中用全局缺省。 */
export function engageSettingsOf(config: { engage: EngageConfig }, chatKey: string): EngageSettings {
  const overrideKey = engageGroupOverrideKey(chatKey);
  const override = overrideKey !== undefined ? config.engage.byGroup?.[overrideKey] : undefined;
  return {
    freeSeconds: override?.freeSeconds ?? config.engage.freeSeconds,
    freeBrowsePerHour: override?.freeBrowsePerHour ?? config.engage.freeBrowsePerHour,
    freeBatchMax: override?.freeBatchMax ?? config.engage.freeBatchMax,
    ...(override?.answerContextSize !== undefined || config.engage.answerContextSize !== undefined
      ? { answerContextSize: override?.answerContextSize ?? config.engage.answerContextSize }
      : {}),
    ...(override?.answerSenderHistorySize !== undefined || config.engage.answerSenderHistorySize !== undefined
      ? { answerSenderHistorySize: override?.answerSenderHistorySize ?? config.engage.answerSenderHistorySize }
      : {}),
  };
}

export const ENGAGE_DEFAULTS: EngageConfig = {
  freeSeconds: 60,
  freeBrowsePerHour: 1,
  freeBatchMax: 50,
};

/**
 * B 站弹药管线（外部计划 E1–E5）的行为参数：逛轮时点、硬截止、随机门、TTL、预算与空库补货目标。
 * 逐字段校验，非法告警保留缺省，热生效。
 * 【2026-11-04 模型输入计划 T3】弹药管线已停用：这些字段保留为兼容配置（config 工具仍受理），
 * 不再驱动 worker 逛轮/分享；仅 dailyBudget 在 video.dailyBudget 缺省时作回退。
 */
export interface AmmoConfig {
  /** 每天逛 B 站的时点表（HH:MM，去重保序；24:00 = 当天末尾）。 */
  slots: string[];
  /** 单次逛轮的硬截止（分钟）：watchdog 到点收束，未提交候选丢弃。 */
  browseMinutes: number;
  /** 弹药入库后的存活时长（小时），过期惰性清理。 */
  ttlHours: number;
  /** bili-client 每日请求总预算（次），跨重启持久计数。 */
  dailyBudget: number;
  /** 单次逛轮最多入库的弹药条数。 */
  maxPicksPerRun: number;
  /** 空库自动补货目标（0–20）：库内可分享条目为 0 时自动起一轮逛轮，maxPicks 定格为该值；0 = 关闭。 */
  refillTarget: number;
}

export const AMMO_DEFAULTS: AmmoConfig = {
  // 缺省空表（2026-11-04 计划 T1）：不按时刻起轮，逛轮由空库事件驱动补货（maybeRefillAmmo）触发
  slots: [],
  browseMinutes: 10,
  ttlHours: 48,
  dailyBudget: 60,
  maxPicksPerRun: 3,
  refillTarget: 5,
};

/**
 * 视频浏览管线的行为参数：单轮观看上限、B 站每日预算与音轨转写开关。逐字段校验，非法告警保留缺省，
 * 热生效。自主行动频率在 engage.freeBrowsePerHour（2026-11-06 开窗两态退役，
 * 旧开窗门概率已删）；取代已停用的 ammo 管线：旧 ammo.dailyBudget 仅在
 * video.dailyBudget 缺省时作回退（见 loadFishConfig）。
 */
export interface VideoConfig {
  /** 单个 browse 轮内实际观看视频的次数上限（缺省 5；T4 的 video 工具消费）。 */
  browseMaxViewsPerRound: number;
  /** bili-client 每日请求总预算（次，缺省 60），跨重启持久计数；取代 ammo.dailyBudget。 */
  dailyBudget: number;
  /** 看视频（B 站 / QQ 群视频）时是否启用音轨语音转写（缺省 true）：false 时跳过音轨下载 / 提取 / 转写，热生效。 */
  audioEnabled: boolean;
  /** 单个视频最多转写开头多少秒音轨（整数 15–300，缺省 180）：超出部分不转写，返回里明确标注覆盖范围。 */
  audioMaxSeconds: number;
}

/** video.audioMaxSeconds 的合法区间（闭区间两端）：上限对齐云端 ASR 单次 300s。 */
export const VIDEO_AUDIO_MAX_SECONDS_MIN = 15;
export const VIDEO_AUDIO_MAX_SECONDS_MAX = 300;

export const VIDEO_DEFAULTS: VideoConfig = {
  browseMaxViewsPerRound: 5,
  dailyBudget: 60,
  audioEnabled: true,
  audioMaxSeconds: 180,
};

/** news 相关常量与类型唯一定义在 src/news-config.ts（供零第三方依赖部署脚本复用），此处已原地 re-export。 */

export interface CompactConfig {
  /** 默认单次请求上下文阈值（tokens）；完整轮次结束后才换页，不截断消息。 */
  maxTokens: number;
  /** provider 或 provider/model → token 阈值；精确模型键优先于 provider 键。 */
  byModel: Record<string, number>;
}

/** 当前主模型实际使用的换页阈值：精确 provider/model 覆盖优先，其次 provider，最后默认。 */
export function compactTokenLimitOf(config: CompactConfig, provider: string, modelId: string): number {
  return config.byModel[`${provider}/${modelId}`] ?? config.byModel[provider] ?? config.maxTokens;
}

export type BurstBrakeMode = "off" | "normal" | "strict";

export interface StyleModelTuning {
  readonly streakOffset?: number;
  readonly burstBrake?: BurstBrakeMode;
  readonly rhythmCooldownTicks?: number;
}

export interface StyleConfig {
  readonly streakOffset: number;
  readonly burstBrake: BurstBrakeMode;
  readonly rhythmCooldownTicks: number;
  readonly byModel: Record<string, StyleModelTuning>;
}

export interface ResolvedStyleTuning {
  readonly streakOffset: number;
  readonly burstBrake: BurstBrakeMode;
  readonly rhythmCooldownTicks: number;
}

export const STYLE_DEFAULTS: StyleConfig = {
  streakOffset: 0,
  burstBrake: "normal",
  rhythmCooldownTicks: 2,
  byModel: {},
};

/** 三层字段级合并：精确 provider/model > provider > 顶层默认。 */
export function styleTuningOf(config: StyleConfig, provider: string, modelId: string): ResolvedStyleTuning {
  const byModel = config.byModel;
  const prov = Object.hasOwn(byModel, provider) ? byModel[provider] : undefined;
  const fullKey = `${provider}/${modelId}`;
  const exact = Object.hasOwn(byModel, fullKey) ? byModel[fullKey] : undefined;
  return {
    streakOffset: exact?.streakOffset ?? prov?.streakOffset ?? config.streakOffset,
    burstBrake: exact?.burstBrake ?? prov?.burstBrake ?? config.burstBrake,
    rhythmCooldownTicks: exact?.rhythmCooldownTicks ?? prov?.rhythmCooldownTicks ?? config.rhythmCooldownTicks,
  };
}

export interface GptSovitsVoiceConfig {
  /** 引擎类型：省略或 gpt-sovits 走本地单实例热切。 */
  engine?: "gpt-sovits";
  /** 单实例热切服务地址。 */
  url: string;
  /** GPT 模型绝对路径；缺失时拒绝启用该音色。 */
  gptModel: string;
  /** SoVITS 模型绝对路径；缺失时拒绝启用该音色。 */
  sovitsModel: string;
  /** 参考音频绝对路径；缺失时拒绝启用该音色。 */
  referWav: string;
  /** 参考音频原文；缺失时拒绝启用该音色。 */
  referText: string;
  /** 参考音频语种，默认 zh。 */
  referLanguage?: string;
  /** 语速倍率（0.5–2.0），缺省原速。 */
  speed?: number;
}

/** 百炼 qwen-tts 热修正表（input.hot_fix）：pronunciation 拼音纠音、replace 合成前词替换；src/tts.ts re-export 同一类型。 */
export interface QwenTtsHotFix {
  /** 词语 → 拼音（如 { "露馅": "lou4 xian4" }），透传为 input.hot_fix.pronunciation。 */
  pronunciation?: Readonly<Record<string, string>>;
  /** 原词 → 合成前替换文本（如 { "B站": "哔哩哔哩" }），透传为 input.hot_fix.replace。 */
  replace?: Readonly<Record<string, string>>;
}

export interface QwenTtsVoiceConfig {
  /** 引擎类型：云端 Qwen-Audio-TTS（Token Plan / 百炼 SpeechSynthesizer）。 */
  engine: "qwen-tts";
  /** SpeechSynthesizer 完整接口地址（http/https）。 */
  url: string;
  /** 模型 ID（如 qwen-audio-3.0-tts-plus）。 */
  model: string;
  /** 音色 ID（系统音色、基础音色或 voice-enrollment 复刻音色 ID）。 */
  voice: string;
  /** 凭据 provider 名（对应 config/auth.json 键，缺省 qwen-token-plan-cn）。 */
  provider?: string;
  /** 合成目标语种提示，缺省 zh。 */
  language?: string;
  /** 自然语言风格控制指令（可选；缺省不传，保留复刻原声韵律）。 */
  instruction?: string;
  /** 语速倍率（0.5–2.0），透传为 input.rate，缺省原速。 */
  speed?: number;
  /** 音色级热修正（可选）：拼音纠音 pronunciation / 词替换 replace，同词覆盖全局 voiceHotFix。 */
  hotFix?: QwenTtsHotFix;
}

export type VoiceConfig = GptSovitsVoiceConfig | QwenTtsVoiceConfig;

/** 远程生图（draw_remote 工具）的通道标识：走哪条通道只由 fish.config.json 的 drawRemote.provider 决定，模型不传。 */
export type DrawRemoteProvider = "gpt" | "wan" | "qwen" | "gemini";

/**
 * 远程生图热配置（draw_remote 计划 Task 1，2026-11-25）：draw_remote 的总开关、当前通道与各通道模型名。
 * 这里只有行为参数——各通道的端点与凭据仍读 config/models.json 与 config/auth.json，这一块里不许出现凭据。
 */
export interface DrawRemoteConfig {
  /** 总开关：false 时 draw_remote 入口即拒（提交前再复核一次）。 */
  readonly enabled: boolean;
  /** 当前通道：gpt = 标准 OpenAI Images API（CLIProxyAPI / 官方），wan / qwen = 百炼 Token Plan 生图（万相 / Qwen Image），gemini = 标准 Gemini API（CLIProxyAPI / 官方）。 */
  readonly provider: DrawRemoteProvider;
  /** 通道 → 模型名；没显式配置的通道回落内置默认。 */
  readonly models: Readonly<Record<DrawRemoteProvider, string>>;
}

/** 受控通道清单：校验与文案里的枚举顺序都以它为准。 */
const DRAW_REMOTE_PROVIDERS: readonly DrawRemoteProvider[] = ["gpt", "wan", "qwen", "gemini"];

/**
 * 缺省值。外层与 models 都冻结：loadFishConfig 没有覆盖时直接把它交出去（全进程共享同一个对象），
 * 谁就地改它都会抛错，不会出现「缺省被改坏后波及全部会话」。
 */
export const DRAW_REMOTE_DEFAULTS: DrawRemoteConfig = Object.freeze<DrawRemoteConfig>({
  enabled: true,
  provider: "qwen",
  models: Object.freeze<Record<DrawRemoteProvider, string>>({
    gpt: "gpt-image-2.6-flare",
    wan: "wan2.7-image",
    qwen: "qwen-image-3.0-pro",
    gemini: "gemini-3.1-flash-image",
  }),
});

/** 互联网热梗百科（slang）热榜筛梗来源枚举。 */
export type SlangHotlistSourceId = "weibo_hot" | "baidu_hot" | "zhihu_hot" | "bili_hot";

export const SLANG_HOTLIST_SOURCES: readonly SlangHotlistSourceId[] = [
  "weibo_hot",
  "baidu_hot",
  "zhihu_hot",
  "bili_hot",
];

/** 互联网热梗百科（slang）热配置：总开关、同步时点、热榜来源与单次 miss_log 批量上限。 */
export interface SlangConfig {
  /** 总开关：false 时 slang_lookup 入口即拒，热生效。 */
  enabled: boolean;
  /** 每天定时同步时点（HH:MM 数组，空数组 = 关闭定时同步）。 */
  syncSlots: string[];
  /** 热榜筛梗来源（weibo_hot / baidu_hot / zhihu_hot / bili_hot）。 */
  hotlistSources: SlangHotlistSourceId[];
  /** 每次同步批量处理的 pending miss_log 上限（1–50）。 */
  maxMissPerSync: number;
}

export const SLANG_DEFAULTS: SlangConfig = Object.freeze<SlangConfig>({
  enabled: true,
  syncSlots: Object.freeze(["03:30"]) as unknown as string[],
  hotlistSources: Object.freeze([...SLANG_HOTLIST_SOURCES]) as unknown as SlangHotlistSourceId[],
  maxMissPerSync: 20,
});

/**
 * 语音转写（ASR）热配置：与 config/models.json 的 models.asr 及有效 apiKey 共同构成门控
 * （三者任一缺席 / 关闭即零 get_record / 零下载 / 零 ASR 请求，占位回落 [语音]）。改完下一条入站语音即按新值执行。
 * enabled 是全局 ASR 总开关：同时管控 QQ 入站语音与视频音轨转写（video 工具）；maxSeconds 只管入站语音时长，
 * 视频音轨的时长上限在 video.audioMaxSeconds，两者解耦。
 */
export interface AsrConfig {
  /** 总开关：false 时入站语音与视频音轨均不发起任何网络请求，热生效。 */
  enabled: boolean;
  /** 单条语音允许识别的最大秒数（整数 5–300）：超出严格拒收 too_long，不静默截断。 */
  maxSeconds: number;
}

/** asr.maxSeconds 的合法区间（闭区间两端），供 asr.ts 与 config 工具文案共用。 */
export const ASR_MAX_SECONDS_MIN = 5;
export const ASR_MAX_SECONDS_MAX = 300;

export const ASR_DEFAULTS: AsrConfig = Object.freeze<AsrConfig>({ enabled: true, maxSeconds: 60 });

/**
 * QQ 消息截图热配置（2026-12-19 Phase 2）：`/截图` 命令与 `screenshot_messages` 工具共用。
 * enabled 是总开关（false 时双入口均 fail-closed 拒绝）；maxMessages 限制单张图最多渲染多少条消息；
 * cooldownSeconds 为同一群两次截图之间的最短间隔（防刷屏）；defaultTheme 为未指定时的主题。
 * 端点与鉴权不在这里（RENDERER_URL / RENDERER_TOKEN 只读 .env，鱼无权改），写进来整块拒绝。
 */
export interface ScreenshotConfig {
  /** 总开关：false 时 `/截图` 与 `screenshot_messages` 一律拒绝，热生效。 */
  enabled: boolean;
  /** 单张截图最多渲染的消息条数（整数 1–15，缺省 12）。 */
  maxMessages: number;
  /** 同群两次截图最短间隔秒数（整数 0–600，缺省 30；0 = 不限）。 */
  cooldownSeconds: number;
  /** 缺省主题：light / dark（缺省 light）。 */
  defaultTheme: "light" | "dark";
}

export const SCREENSHOT_THEMES = ["light", "dark"] as const;
export const SCREENSHOT_MAX_MESSAGES_MIN = 1;
export const SCREENSHOT_MAX_MESSAGES_MAX = 15;
export const SCREENSHOT_COOLDOWN_MIN = 0;
export const SCREENSHOT_COOLDOWN_MAX = 600;

export const SCREENSHOT_DEFAULTS: ScreenshotConfig = Object.freeze<ScreenshotConfig>({
  enabled: true,
  maxMessages: 12,
  cooldownSeconds: 30,
  defaultTheme: "light",
});

/**
 * `/coding` 直通助手热配置（2026-12-21）：`/coding` 机械命令（回答直通、不进主鱼上下文与长期记忆）。
 * enabled 是总开关；cooldownSeconds 为非主人两次 `/coding` 之间的最短间隔（主人豁免）；
 * idleResetMinutes 为会话闲置多久后自动开新帖（换新沙盒 scopeKey）；defaultTheme 为 Markdown 卡片缺省主题。
 * 权限不在这里：主人任意会话可用，非主人仅 .env GROUPS 白名单 QQ 群可用。
 * 单次会话硬超时与内嵌图上限是代码常量（CODING_TIMEOUT_MS / MARKDOWN_MAX_IMAGES）。
 * 模型在 config/models.json 的 models.coding，凭据不在这里，块内出现凭据样键名整块拒绝。
 */
export interface CodingConfig {
  /** 总开关：false 时 `/coding` 一律回未开启提示，热生效。 */
  enabled: boolean;
  /** 非主人两次 `/coding` 最短间隔秒数（整数 0–600，缺省 30；0 = 不限，主人豁免）。 */
  cooldownSeconds: number;
  /** 会话闲置多少分钟后自动开新帖并销毁旧沙盒（整数 5–240，缺省 30）。 */
  idleResetMinutes: number;
  /** Markdown 卡片缺省主题：light / dark（缺省 dark）。 */
  defaultTheme: "light" | "dark";
}

export const CODING_COOLDOWN_MIN = 0;
export const CODING_COOLDOWN_MAX = 600;
export const CODING_IDLE_RESET_MIN = 5;
export const CODING_IDLE_RESET_MAX = 240;
export const CODING_THEMES = ["light", "dark"] as const;

export const DEFAULT_CODING_CONFIG: CodingConfig = Object.freeze<CodingConfig>({
  enabled: true,
  cooldownSeconds: 30,
  idleResetMinutes: 30,
  defaultTheme: "dark",
});

/**
 * 聊图极速模式热配置（2026-12-24）：按 baseChatKey 开启 10 秒本地单阶段出图伴随模式。
 * 凭据不在这里，块内出现凭据样键名整块拒绝。
 */
export interface ChatDrawConfig {
  /** 开启聊图模式的 baseChatKey 列表（不含 #人格 后缀，如 qq:group:123456 / qq:private:789012）。 */
  readonly enabledChats: readonly string[];
  /** 允许非主人群友发 `/chat-draw` 开关本群聊图模式的 QQ 群号白名单（纯数字字符串数组，默认 []）。 */
  readonly allowedGroups: readonly string[];
}

export const CHAT_DRAW_DEFAULTS: ChatDrawConfig = Object.freeze<ChatDrawConfig>({
  enabledChats: Object.freeze([]),
  allowedGroups: Object.freeze([]),
});

export interface FishConfig {
  /** next 搭话开窗参数：closed/open 节拍、积压与背景上限、nudge 阈值。 */
  engage: EngageConfig;
  /** B 站弹药管线参数（已停用，兼容保留）：仅 dailyBudget 在 video.dailyBudget 缺省时作回退。 */
  ammo: AmmoConfig;
  /** 视频浏览管线参数：open 空窗主动门概率、单轮观看上限与 B 站每日预算。 */
  video: VideoConfig;
  /** 新闻备料管线参数：开始时点、准备窗口、目标群、topic 供料与输入/输出上限。 */
  news: NewsConfig;
  /** 出站配速（秒）：outbox drain 同会话相邻两次实际发送的最小间隔，防连珠炮（0 = 关闭）。 */
  sendPacingSeconds: number;
  /**
   * 思考开关（两态）：false = 关思考，true = 该模型的**最低可用档**。
   * 具体发什么字段由各 provider 的 thinkingLevelMap 映射（见 resolveThinking）。
   * 启动时写进会话 agent，改完重启才生效。
   */
  thinking: boolean;
  /** 换页阈值：按实际请求 tokens，支持按模型覆盖。 */
  compact: CompactConfig;
  /** 风格闭环阻尼参数：按模型覆盖连说偏移、拆条刹车强度与主动提示冷却拍数（热生效）。 */
  style: StyleConfig;
  /** 单次工具调用超时（秒）：某个工具卡住超过这么久就报错，不再干等。 */
  toolTimeoutSeconds: number;
  /** 表情包跨轮冷却（分钟）：同一群两次配图之间的最短间隔。 */
  memeCooldownMinutes: number;
  /**
   * GIF 自动收图豁免（2026-11-10 改配置）：true = 群里来的 inbound/ 动图允许鱼自己在
   * ambient 轮判断入库（行内双边收录标记引导）；false（缺省）= 动图同静态图，
   * 只有主人点头的轮才能收 meme_add。
   */
  gifAutoCollect: boolean;
  /**
   * 本地画图总开关（2026-11-11 新增，资源闸）：true（缺省）= draw 正常提交 ComfyUI；
   * false = draw 入口即拒、且真正 POST 前再次复核，热生效不重启。COMFYUI_URL 仍只作连接地址，
   * 不再兼作停用手段。G0/G1 实验期用它原子让出/收回鱼的 GPU 使用权。
   */
  drawEnabled: boolean;
  /**
   * 本地画图模型后端标识（2026-11-27 新增，热生效）：缺省 anima3.8b，仅用于 /draw 与 /draw-direct（10 个本地单轨底模）。
   * 每次画图现读，改完下一次生效不重启；同进程热切多套 ComfyUI 管线时可能出现显存驻留/it/s 漂移（ComfyUI dynamic VRAM 特性，见 AGENTS.md 排障规程）。
   */
  drawBackend: string;
  /**
   * 主鱼 draw 工具使用的 ComfyUI workflow 管线（热生效，缺省 anima3.8b-wan，与主模型完全解耦）。
   * 允许 DRAW_BACKEND_IDS 里的全部 11 个内置后端。
   */
  drawMainBackend: string;
  /**
   * 标记哪些主模型在群聊中启用开放尺度标准（conduct/group-uncensored.md）；未命中走默认标准（conduct/group-standard.md）。
   * 支持 provider/modelId、provider/* 或 provider；缺省 []，热生效。
   */
  uncensoredModels: string[];
  /**
   * 远程生图（draw_remote）热配置（2026-11-25）：总开关、当前通道与各通道模型名。每次调用现读，
   * 改完即生效不重启；端点与凭据不在这里（仍读 config/models.json 与 config/auth.json），写进来整块拒绝。
   */
  drawRemote: DrawRemoteConfig;
  /** 互联网热梗百科（slang）热配置：总开关、同步时点、热榜来源与单次 miss_log 批量上限。 */
  slang: SlangConfig;
  /** 语音转写（ASR）热配置：总开关与单条语音最大秒数；模型在 config/models.json 的 models.asr，凭据只读 config/auth.json。 */
  asr: AsrConfig;
  /** QQ 消息截图热配置：总开关、单张条数上限、同群冷却与缺省主题；渲染端点与令牌只读 .env。 */
  screenshot: ScreenshotConfig;
  /** `/coding` 直通助手热配置：总开关、非主人冷却、闲置自动开新帖与卡片缺省主题；模型在 models.coding，凭据不在这里。 */
  coding: CodingConfig;
  /** 聊图极速模式热配置：按 baseChatKey 开关，缺省 []（全关）。 */
  chatDraw: ChatDrawConfig;
  /** 下载子代理热配置：可配置下载目录（dir）。 */
  download: DownloadConfig;
  /** 隔离浏览器子代理总开关（2026-12-08 新增，热生效）：缺省 false；true 时允许 browser 工具调度 sidecar。 */
  browserEnabled: boolean;
  /** 浏览器子代理单次调用最大动作步数（1–30 的整数，缺省 12，热生效）。 */
  browserMaxSteps: number;
  /** 单轮内允许调用 browser 工具的最大次数（1–5 的整数，缺省 2，热生效）。 */
  browserMaxPerRound: number;
  /** 按人格配置的语音：人格名 → 单实例热切配置。缺字段时该音色 fail closed。 */
  voices: Record<string, VoiceConfig>;
  /** qwen-tts 全局热修正（所有 qwen-tts 音色共享，热生效）：拼音纠音 pronunciation / 词替换 replace；{} = 无。 */
  voiceHotFix: QwenTtsHotFix;
  /** 周报发到哪个群；空 = 不发。 */
  weeklyGroupId?: string;
  /** 允许私聊的非主人 QQ 号白名单（热生效，缺省 []）；仅放行基础聊天与有限自控命令，绝不提权为主人。 */
  privateWhitelist: string[];
}

export interface ConfigLoadResult {
  config: FishConfig;
  source: "file" | "default";
  problems: string[];
}

/** 受控字段生效语义：hot = fish.config.json 热加载（mtime 变了下一轮生效）；restart = 写盘后需重启进程。 */
export type FishConfigEffect = "hot" | "restart";

/** 单字段校验结果：ok 时 value 是规整后可直接写盘的值；失败 reason 是完整告警文案（不含结尾「，已忽略」）。
 *  ok 且 problems 非空 = 部分字段非法已回默认（终审 #5）：合法字段照用，逐字段告警由 parseFile / config 工具透出。
 *  默认泛型让无参引用等价于旧签名；带类型时 value 直接是该字段的类型。 */
export type FieldCheck<T = unknown> = { ok: true; value: T; problems?: string[] } | { ok: false; reason: string };

/** fish.config.json 受控字段规格：config 工具的白名单与 parseFile 共用这一份，别处不得另写校验。 */
export interface FishConfigFieldSpec {
  /** 顶层字段名（白名单 key）。 */
  name: string;
  /** 生效语义：config 工具的 read 清单与 set 回执按它标注。 */
  effect: FishConfigEffect;
  /** 校验并规整一个值。 */
  check: (raw: unknown) => FieldCheck;
}

/** 顶层布尔标量的校验（strict：只认 JSON true/false，"true" / 1 一律拒绝）。 */
function boolCheck(reason: string): (raw: unknown) => FieldCheck<boolean> {
  return checkBySchema(bool(), reason);
}

/** 区间数值的软校验规格（数字串兼容）；floor 为真时向下取整（条数/秒数/预算），概率类小数不取整。 */
function rangedField(label: string, lo: number, hi: number, suffix = "", floor = true): SoftFieldSpec<number> {
  return {
    schema: num({ minimum: lo, maximum: hi }),
    reason: `${label} 必须在 ${lo}–${hi}${suffix}`,
    preprocess: coerceNumericInput,
    ...(floor ? { normalize: Math.floor } : {}),
  };
}

/** 顶层区间数值的校验：不取整（配速 / 超时 / 冷却允许小数，沿用旧行为）。 */
function rangedCheck(label: string, lo: number, hi: number): (raw: unknown) => FieldCheck<number> {
  const { schema, reason, preprocess } = rangedField(label, lo, hi);
  return checkBySchema(schema, reason, { preprocess });
}

/** 顶层区间整数的校验（拒绝小数；数字串兼容）。 */
function integerCheck(label: string, lo: number, hi: number): (raw: unknown) => FieldCheck<number> {
  return checkBySchema(int({ minimum: lo, maximum: hi }), `${label} 必须是 ${lo}–${hi} 的整数`, { preprocess: coerceNumericInput });
}

/** HH:MM 时点：00:00–23:59，另认 24:00（当天末尾）。 */
const TIME_OF_DAY_SCHEMA = str({ pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$|^24:00$" });

/** HH:MM 时点校验（数组逐项用）：合法时返回 trim 后的原样字符串。 */
function checkTimeOfDay(label: string): (raw: unknown) => FieldCheck<string> {
  return checkBySchema(TIME_OF_DAY_SCHEMA, `${label} 必须是 HH:MM 时点`, { preprocess: trimStringInput });
}

/** 群号（纯数字）或空串（= 不启用）：先 trim 再校验。 */
const GROUP_ID_SCHEMA = str({ pattern: "^(?:\\d+)?$" });

const COMPACT_MODEL_KEY_VALIDATOR = compile(str({ pattern: "^[^\\s/]+(?:\\/[^\\s/]+)?$" }));
const checkCompactTokens = checkBySchema(num({ minimum: 1_000, maximum: 1_000_000 }), "compact.maxTokens 必须在 1000–1000000", {
  preprocess: coerceNumericInput,
  normalize: Math.floor,
});

export const DEFAULT_COMPACT_MAX_TOKENS = 35_000;

function checkCompact(raw: unknown): FieldCheck {
  if (!isPlainObject(raw)) return { ok: false, reason: "compact 必须是对象" };
  const c = raw;
  const problems: string[] = [];
  for (const legacy of ["maxEntries", "maxChars"]) {
    if (c[legacy] !== undefined) problems.push(`compact.${legacy} 已停用，换页只按 tokens`);
  }
  const maxTokens = c["maxTokens"] === undefined ? { ok: true, value: DEFAULT_COMPACT_MAX_TOKENS } as FieldCheck<number> : checkCompactTokens(c["maxTokens"]);
  if (!maxTokens.ok) return { ok: false, reason: "compact.maxTokens 必须在 1000–1000000" };
  const byModel: Record<string, number> = {};
  const rawOverrides = c["byModel"];
  if (rawOverrides !== undefined && !isPlainObject(rawOverrides)) {
    return { ok: false, reason: "compact.byModel 必须是 provider/model 到 token 阈值的对象" };
  }
  for (const [key, rawLimit] of Object.entries(rawOverrides ?? {})) {
    const limit = checkCompactTokens(rawLimit);
    if (!COMPACT_MODEL_KEY_VALIDATOR.check(key) || !limit.ok) {
      problems.push(`compact.byModel.${key || "(空键)"} 非法，已忽略`);
      continue;
    }
    byModel[key] = limit.value;
  }
  for (const key of Object.keys(c)) {
    if (!["maxTokens", "byModel", "maxEntries", "maxChars"].includes(key)) problems.push(`compact.${key} 不是受控字段，已忽略`);
  }
  return {
    ok: true,
    value: {
      maxTokens: maxTokens.value,
      ...(rawOverrides !== undefined ? { byModel } : {}),
    },
    ...(problems.length > 0 ? { problems } : {}),
  };
}

const STYLE_BURST_MODES = new Set<string>(["off", "normal", "strict"]);
const STYLE_TUNING_KEYS = new Set<string>(["streakOffset", "burstBrake", "rhythmCooldownTicks"]);
const STYLE_UNSAFE_KEYS = new Set<string>(["__proto__", "prototype", "constructor"]);
const STYLE_MODEL_KEY_RE = /^\S+$/;

function checkStyleTuningObject(
  raw: Record<string, unknown>,
  prefix: string,
  problems: string[],
  allowByModel: boolean,
): StyleModelTuning & { credentialProblem?: string } {
  const out: { streakOffset?: number; burstBrake?: BurstBrakeMode; rhythmCooldownTicks?: number } = {};
  if (raw["streakOffset"] !== undefined) {
    const v = coerceNumericInput(raw["streakOffset"]);
    if (typeof v === "number" && Number.isInteger(v) && v >= -3 && v <= 5) {
      out.streakOffset = v;
    } else {
      problems.push(`${prefix}.streakOffset 必须是 -3..5 的整数，已忽略`);
    }
  }
  if (raw["burstBrake"] !== undefined) {
    if (typeof raw["burstBrake"] === "string" && STYLE_BURST_MODES.has(raw["burstBrake"])) {
      out.burstBrake = raw["burstBrake"] as BurstBrakeMode;
    } else {
      problems.push(`${prefix}.burstBrake 仅支持 off / normal / strict，已忽略`);
    }
  }
  if (raw["rhythmCooldownTicks"] !== undefined) {
    const v = coerceNumericInput(raw["rhythmCooldownTicks"]);
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10) {
      out.rhythmCooldownTicks = v;
    } else {
      problems.push(`${prefix}.rhythmCooldownTicks 必须是 0..10 的整数，已忽略`);
    }
  }
  for (const key of Object.keys(raw)) {
    if (STYLE_TUNING_KEYS.has(key)) continue;
    if (allowByModel && key === "byModel") continue;
    // 只查调优对象自身的属性键（byModel 下的模型键名如 qwen-token-plan-cn 不在此列）：凭据绝不进 fish.config.json
    if (findCredentialKey({ [key]: raw[key] }, prefix) !== undefined) {
      return { ...out, credentialProblem: `${prefix}.${key} 形似凭据键，style 不接受凭据` };
    }
    problems.push(`${prefix}.${key} 不是受控字段，已忽略`);
  }
  return out;
}

function checkStyle(raw: unknown): FieldCheck {
  if (!isPlainObject(raw)) return { ok: false, reason: "style 必须是对象" };
  const problems: string[] = [];
  const top = checkStyleTuningObject(raw, "style", problems, true);
  const credentialProblem = top.credentialProblem;
  const byModel: Record<string, StyleModelTuning> = {};
  const rawOverrides = raw["byModel"];
  if (rawOverrides !== undefined) {
    if (!isPlainObject(rawOverrides)) {
      problems.push("style.byModel 必须是对象，已忽略");
    } else {
      for (const [key, entry] of Object.entries(rawOverrides)) {
        if (!STYLE_MODEL_KEY_RE.test(key) || STYLE_UNSAFE_KEYS.has(key)) {
          problems.push(`style.byModel.${key || "(空键)"} 非法，已忽略`);
          continue;
        }
        if (!isPlainObject(entry)) {
          problems.push(`style.byModel.${key} 必须是对象，已忽略`);
          continue;
        }
        const tuning = checkStyleTuningObject(entry, `style.byModel.${key}`, problems, false);
        if (tuning.credentialProblem !== undefined) return { ok: false, reason: tuning.credentialProblem };
        byModel[key] = tuning;
      }
    }
  }
  if (credentialProblem !== undefined) return { ok: false, reason: credentialProblem };
  // 全非法 / 空对象不得 ok:true 静默把存量 style / byModel 抹成默认值
  const hasValidTop = Object.keys(top).some((key) => STYLE_TUNING_KEYS.has(key));
  const hasValidByModel = Object.values(byModel).some((entry) => Object.keys(entry).length > 0);
  if (!hasValidTop && !hasValidByModel && (problems.length > 0 || Object.keys(raw).length === 0)) {
    return { ok: false, reason: problems[0] ?? "style 没有任何有效的调优字段" };
  }
  return {
    ok: true,
    value: {
      streakOffset: top.streakOffset ?? STYLE_DEFAULTS.streakOffset,
      burstBrake: top.burstBrake ?? STYLE_DEFAULTS.burstBrake,
      rhythmCooldownTicks: top.rhythmCooldownTicks ?? STYLE_DEFAULTS.rhythmCooldownTicks,
      byModel,
    },
    ...(problems.length > 0 ? { problems } : {}),
  };
}

export function checkDrawMainBackend(raw: unknown): FieldCheck {
  return checkBySchema(oneOf(DRAW_BACKEND_IDS), `drawMainBackend 仅支持 ${DRAW_BACKEND_IDS.join(" / ")}`)(raw);
}

const UNCENSORED_MODEL_ENTRY_RE = /^[^\s/]+(?:\/[^\s/]+)?$/;

export function checkUncensoredModels(raw: unknown): FieldCheck {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: "uncensoredModels 必须是字符串数组（支持 provider / provider/* / provider/modelId）" };
  }
  if (raw.length === 0) return { ok: true, value: [] };
  const valid: string[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      problems.push(`uncensoredModels 含非字符串项（${String(item)}），已忽略`);
      continue;
    }
    const trimmed = item.trim();
    if (!UNCENSORED_MODEL_ENTRY_RE.test(trimmed)) {
      problems.push(`uncensoredModels 含非法模型键「${item}」（仅支持 provider / provider/* / provider/modelId），已忽略`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  if (valid.length === 0) {
    return { ok: false, reason: "uncensoredModels 全部项非法（仅支持 provider / provider/* / provider/modelId）" };
  }
  return { ok: true, value: valid, ...(problems.length > 0 ? { problems } : {}) };
}

/** 判定当前主模型是否命中 uncensoredModels（支持 provider/modelId、provider/* 或 provider）。 */
export function isUncensoredModel(
  list: readonly string[],
  provider: string | undefined,
  modelId?: string,
): boolean {
  if (!provider || list.length === 0) return false;
  for (const entry of list) {
    if (entry === provider || entry === `${provider}/*`) return true;
    if (modelId && entry === `${provider}/${modelId}`) return true;
  }
  return false;
}

const PRIVATE_WHITELIST_ID_RE = /^[1-9][0-9]{0,23}$/;

export function checkPrivateWhitelist(raw: unknown): FieldCheck {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: "privateWhitelist 必须是 QQ 号字符串数组" };
  }
  if (raw.length === 0) return { ok: true, value: [] };
  const valid: string[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") {
      problems.push(`privateWhitelist 含非法项（${String(item)}），已忽略`);
      continue;
    }
    const trimmed = String(item).trim();
    if (!PRIVATE_WHITELIST_ID_RE.test(trimmed)) {
      problems.push(`privateWhitelist 含非法 QQ 号「${String(item)}」（仅支持纯数字），已忽略`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  if (valid.length === 0) {
    return { ok: false, reason: "privateWhitelist 全部项非法（仅支持纯数字 QQ 号）" };
  }
  return { ok: true, value: valid, ...(problems.length > 0 ? { problems } : {}) };
}

/** drawRemote 的局部覆盖（checkSoftObjectBlock 的解析中间态）：只有写到的字段才有值。 */
interface DrawRemoteOverride {
  enabled?: boolean;
  provider?: DrawRemoteProvider;
  models?: Readonly<Partial<Record<DrawRemoteProvider, string>>>;
}

/**
 * 把局部覆盖并到缺省上（checkDrawRemote 与 loadFishConfig 共用）：models 是浅合并默认表，
 * 只写一个通道不会冲掉其余通道的默认值；没有任何覆盖时直接返回冻结的共享默认对象。
 */
function mergeDrawRemote(override: DrawRemoteOverride | undefined): DrawRemoteConfig {
  if (override === undefined) return DRAW_REMOTE_DEFAULTS;
  const { enabled, provider, models } = override;
  if (enabled === undefined && provider === undefined && models === undefined) return DRAW_REMOTE_DEFAULTS;
  return Object.freeze<DrawRemoteConfig>({
    enabled: enabled ?? DRAW_REMOTE_DEFAULTS.enabled,
    provider: provider ?? DRAW_REMOTE_DEFAULTS.provider,
    models: models === undefined
      ? DRAW_REMOTE_DEFAULTS.models
      : Object.freeze<Record<DrawRemoteProvider, string>>({ ...DRAW_REMOTE_DEFAULTS.models, ...models }),
  });
}

/** drawRemote.models 的逐通道校验：非对象回默认；未知通道 / 空模型名剔除并告警，合法通道照用。 */
function checkDrawRemoteModels(
  raw: unknown,
  prefix: string,
  problems: string[],
): { valid: boolean; value?: Readonly<Partial<Record<DrawRemoteProvider, string>>> } {
  if (!isPlainObject(raw)) {
    problems.push(`${prefix} 必须是对象`);
    return { valid: false };
  }
  const models: Partial<Record<DrawRemoteProvider, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(DRAW_REMOTE_PROVIDERS as readonly string[]).includes(key)) {
      problems.push(`${prefix}.${key} 不是受控通道，已忽略`);
      continue;
    }
    const model = nonBlankText(value);
    if (model === undefined) {
      problems.push(`${prefix}.${key} 必须是非空字符串`);
      continue;
    }
    models[key as DrawRemoteProvider] = model;
  }
  // 空对象也是显式合法值（计数为有效字段），只是没有可合并的通道
  return Object.keys(models).length > 0 ? { valid: true, value: models } : { valid: true };
}

/**
 * drawRemote 块的校验（config 工具 set 与 parseFile 共用这一份，语义同 engage / video 等块）：
 *  - 凭据红线先于一切形状校验：块内任何一层出现凭据样键名就整块拒绝，不当「未知键」放过；
 *  - 再逐项校验 enabled / provider / models：非法子值告警并回默认、同块合法子值照用，
 *    一个合法字段都没有才整块拒绝；
 *  - 每条告警字面带完整点路径（drawRemote.xxx / drawRemote.models.xxx）。config 工具靠
 *    「告警包含这次写入的目标路径」判定 set 是否命中非法值（tool.ts 的 targetProblem 子串匹配），
 *    文案里的路径不能省，否则非法值会被静默回默认后照常落盘。
 * 导出只为能单独测试；运行时消费方（config 工具 / parseFile）一律经 FISH_CONFIG_FIELDS 取用。
 */
export const checkDrawRemote: (raw: unknown) => FieldCheck<DrawRemoteConfig> = checkSoftObjectBlock<DrawRemoteOverride, DrawRemoteConfig>("drawRemote", {
  enabled: { schema: bool(), reason: "drawRemote.enabled 必须是 true/false" },
  provider: { schema: oneOf(DRAW_REMOTE_PROVIDERS), reason: "drawRemote.provider 仅支持 gpt / wan / qwen / gemini" },
  models: { schema: map(str()), reason: "drawRemote.models 必须是对象" },
}, {
  finalize: mergeDrawRemote,
  requireAtLeastOne: {
    emptyReason: "drawRemote 至少要有一个合法字段（enabled / provider / models）",
    withProblemsPrefix: "drawRemote 至少要有一个合法字段",
  },
  scanCredentials: true,
  customFields: { models: checkDrawRemoteModels },
});

const VOICE_ENGINE_VALIDATOR = compile(oneOf(["gpt-sovits", "qwen-tts"]));
const VOICE_HTTP_URL_VALIDATOR = compile(str({ pattern: "^https?:\\/\\/" }));
const NON_BLANK_TEXT_VALIDATOR = compile(str({ pattern: "\\S" }));
const VOICE_SPEED_SCHEMA = num({ minimum: 0.5, maximum: 2 });

/** trim 后非空的字符串；缺失 / 空白 / 非字符串返回 undefined。 */
function nonBlankText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  return NON_BLANK_TEXT_VALIDATOR.check(text) ? text : undefined;
}

/**
 * voices 的独立校验（硬拒边界不并入软校验块）：每个人格条目任一必填项缺失或类型不对即整块拒绝，
 * apiKey 拒收；engine / speed / url 走 pi-schema（速度区间 0.5–2，qwen-tts 的 url 必须是 http/https）。
 */
/**
 * voiceHotFix / voices.<人格>.hotFix 的严格校验（两处同源）：
 *  - 必须是对象，顶层只认 pronunciation / replace 两键，其它键（含 apiKey / key / token / secret）一律硬拒；
 *  - 两张表各自必须是对象、≤ HOT_FIX_MAX_ENTRIES 条；每条 key trim 后非空且不是原型链名，value 必须是非空字符串；
 *  - 词典内部不跑 findCredentialKey——用户可能就是要给 "token" / "key" 这类英文词纠音；
 *  - 规整后只保留非空子表；{} 合法（= 清空全局纠音表）。
 */
const HOT_FIX_SECTIONS = ["pronunciation", "replace"] as const;
const HOT_FIX_MAX_ENTRIES = 200;
const HOT_FIX_UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

export function checkHotFix(raw: unknown, prefix: string): FieldCheck<QwenTtsHotFix> {
  if (!isPlainObject(raw)) return { ok: false, reason: `${prefix} 必须是对象` };
  for (const key of Object.keys(raw)) {
    if (!(HOT_FIX_SECTIONS as readonly string[]).includes(key)) {
      return { ok: false, reason: `${prefix}.${key} 不是受控字段（仅支持 pronunciation / replace）` };
    }
  }
  const value: QwenTtsHotFix = {};
  for (const section of HOT_FIX_SECTIONS) {
    const table = raw[section];
    if (table === undefined) continue;
    const label = `${prefix}.${section}`;
    if (!isPlainObject(table)) return { ok: false, reason: `${label} 必须是对象` };
    const entries = Object.entries(table);
    if (entries.length > HOT_FIX_MAX_ENTRIES) return { ok: false, reason: `${label} 条目不得超过 ${HOT_FIX_MAX_ENTRIES} 条` };
    const dict: Record<string, string> = {};
    for (const [key, val] of entries) {
      if (key.trim() === "" || HOT_FIX_UNSAFE_KEYS.has(key)) return { ok: false, reason: `${label}.${key} 的键不得为空或是保留字` };
      if (typeof val !== "string" || val.trim() === "") return { ok: false, reason: `${label}.${key} 的值必须是非空字符串` };
      dict[key.trim()] = val.trim();
    }
    // 规整后只保留非空子表（{} 或全是空词条的表不挂键）
    if (Object.keys(dict).length > 0) value[section] = dict;
  }
  return { ok: true, value };
}

function checkVoices(raw: unknown): FieldCheck {
  if (!isPlainObject(raw)) return { ok: false, reason: "voices 必须是对象" };
  const voices: Record<string, VoiceConfig> = {};
  for (const [persona, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) return { ok: false, reason: `voices.${persona} 必须是对象` };
    const v = value;
    if (v["apiKey"] !== undefined) {
      return { ok: false, reason: `voices.${persona}.apiKey 不得写入 fish.config.json，凭据放 config/auth.json 并用 provider 引用` };
    }
    const engineRaw = v["engine"];
    if (engineRaw !== undefined && !VOICE_ENGINE_VALIDATOR.check(engineRaw)) {
      return { ok: false, reason: `voices.${persona}.engine 仅支持 gpt-sovits 或 qwen-tts` };
    }
    const url = nonBlankText(v["url"]);
    if (url === undefined) return { ok: false, reason: `voices.${persona}.url 缺失` };
    const speed = v["speed"] === undefined
      ? undefined
      : checkBySchema(VOICE_SPEED_SCHEMA, `voices.${persona}.speed 必须在 0.5–2.0`, { preprocess: coerceNumericInput })(v["speed"]);
    if (speed !== undefined && !speed.ok) return { ok: false, reason: speed.reason };
    const speedField = speed === undefined ? {} : { speed: speed.value };

    if (engineRaw === "qwen-tts") {
      if (!VOICE_HTTP_URL_VALIDATOR.check(url)) return { ok: false, reason: `voices.${persona}.url 必须是 http/https 地址` };
      const model = nonBlankText(v["model"]);
      if (model === undefined) return { ok: false, reason: `voices.${persona}.model 缺失` };
      const voice = nonBlankText(v["voice"]);
      if (voice === undefined) return { ok: false, reason: `voices.${persona}.voice 缺失` };
      const provider = nonBlankText(v["provider"]);
      const language = nonBlankText(v["language"]);
      const instruction = nonBlankText(v["instruction"]);
      let voiceHotFix: QwenTtsHotFix | undefined;
      if (v["hotFix"] !== undefined) {
        const hotFix = checkHotFix(v["hotFix"], `voices.${persona}.hotFix`);
        if (!hotFix.ok) return hotFix;
        if (hotFix.value.pronunciation !== undefined || hotFix.value.replace !== undefined) voiceHotFix = hotFix.value;
      }
      voices[persona] = {
        engine: "qwen-tts",
        url,
        model,
        voice,
        ...(provider !== undefined ? { provider } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(instruction !== undefined ? { instruction } : {}),
        ...(voiceHotFix ? { hotFix: voiceHotFix } : {}),
        ...speedField,
      };
      continue;
    }

    const gptModel = nonBlankText(v["gptModel"]);
    if (gptModel === undefined) return { ok: false, reason: `voices.${persona}.gptModel 缺失` };
    const sovitsModel = nonBlankText(v["sovitsModel"]);
    if (sovitsModel === undefined) return { ok: false, reason: `voices.${persona}.sovitsModel 缺失` };
    const referWav = nonBlankText(v["referWav"]);
    if (referWav === undefined) return { ok: false, reason: `voices.${persona}.referWav 缺失` };
    const referText = nonBlankText(v["referText"]);
    if (referText === undefined) return { ok: false, reason: `voices.${persona}.referText 缺失` };
    const referLanguage = nonBlankText(v["referLanguage"]);
    voices[persona] = {
      ...(engineRaw === "gpt-sovits" ? { engine: "gpt-sovits" as const } : {}),
      url,
      gptModel,
      sovitsModel,
      referWav,
      referText,
      ...(referLanguage !== undefined ? { referLanguage } : {}),
      ...speedField,
    };
  }
  return { ok: true, value: voices };
}

/** engage 数值字段的区间（全局块与 byGroup 覆盖共用）；freeBrowsePerHour 是按小时期望次数，允许小数不取整。 */
const ENGAGE_RANGES = {
  freeSeconds: [15, 3600],
  freeBrowsePerHour: [0, 12],
  freeBatchMax: [1, 200],
  answerContextSize: [1, 100],
  answerSenderHistorySize: [0, 20],
} as const satisfies Record<keyof EngageGroupOverride, readonly [number, number]>;
type EngageNumericKey = keyof typeof ENGAGE_RANGES;
const ENGAGE_OVERRIDE_KEYS: ReadonlySet<string> = new Set(Object.keys(ENGAGE_RANGES));
/** 各字段的告警片段（不带范围前缀）。 */
const ENGAGE_RANGE_TEXT: Record<EngageNumericKey, string> = {
  freeSeconds: "freeSeconds 必须在 15–3600",
  freeBrowsePerHour: "freeBrowsePerHour 必须在 0–12",
  freeBatchMax: "freeBatchMax 必须在 1–200",
  answerContextSize: "answerContextSize 必须在 1–100",
  answerSenderHistorySize: "answerSenderHistorySize 必须在 0–20",
};

/** engage 数值字段规格：`scope` 是点路径前缀（engage 或 engage.byGroup.<群号>），告警 = `${scope}.${片段}${suffix}`。 */
function engageNumericField(key: EngageNumericKey, scope: string, suffix: string): SoftFieldSpec<number> {
  const [lo, hi] = ENGAGE_RANGES[key];
  return {
    schema: num({ minimum: lo, maximum: hi }),
    reason: `${scope}.${ENGAGE_RANGE_TEXT[key]}${suffix}`,
    preprocess: coerceNumericInput,
    ...(key === "freeBrowsePerHour" ? {} : { normalize: Math.floor }),
  };
}

/**
 * engage.byGroup 的逐群校验：键必须纯数字群号，值按与全局同款范围逐键校验（非法键剔除并告警，
 * 覆盖块整体非法则丢弃该群覆盖）；废弃的 policy 键仅报废弃告警并忽略，不拒启。
 */
function checkEngageByGroup(
  rawBy: unknown,
  prefix: string,
  problems: string[],
): { valid: boolean; value?: Record<string, EngageGroupOverride>; sawDeprecated?: boolean } {
  if (!isPlainObject(rawBy)) {
    problems.push(`${prefix} 必须是对象（群号 → 参数覆盖）`);
    return { valid: false };
  }
  const kept: Record<string, EngageGroupOverride> = {};
  let sawDeprecated = false;
  for (const [group, rawOv] of Object.entries(rawBy)) {
    if (!/^\d+$/.test(group)) {
      problems.push(`${prefix}.${group} 不是群号，已剔除`);
      continue;
    }
    if (!isPlainObject(rawOv)) {
      problems.push(`${prefix}.${group} 必须是对象，已剔除`);
      continue;
    }
    const scope = `${prefix}.${group}`;
    const ov: Record<string, unknown> = {};
    for (const key of Object.keys(ENGAGE_RANGES) as EngageNumericKey[]) {
      const raw = rawOv[key];
      if (raw === undefined) continue;
      const r = checkSoftField(engageNumericField(key, scope, "，已剔除该键"), raw);
      if (r.ok) ov[key] = r.value;
      else problems.push(r.reason);
    }
    if (rawOv["policy"] !== undefined) {
      sawDeprecated = true;
      problems.push(`${scope}.policy 已废弃并忽略（群聊已改为主模型单跳自判）`);
    }
    for (const key of Object.keys(rawOv)) {
      if (key !== "policy" && !ENGAGE_OVERRIDE_KEYS.has(key)) problems.push(`${scope}.${key} 不是受控字段，已忽略`);
    }
    if (Object.keys(ov).length > 0) kept[group] = ov as EngageGroupOverride;
  }
  return Object.keys(kept).length > 0 ? { valid: true, value: kept, sawDeprecated } : { valid: false, sawDeprecated };
}

/**
 * engage 块的校验（config 工具 set 与 parseFile 共用这一份，区间以此处为准）：
 * 逐字段校验，非法字段回默认并记入 problems；废弃的 policy 键仅报废弃告警并忽略（即使块内仅有 policy 也不拒启）。
 */
function checkEngageBlock(raw: unknown): FieldCheck<EngageConfig> {
  if (!isPlainObject(raw)) return { ok: false, reason: "engage 必须是对象" };
  const problems: string[] = [];
  const partial: Partial<EngageConfig> = {};
  let validCount = 0;
  let sawDeprecated = false;

  if (raw["policy"] !== undefined) {
    sawDeprecated = true;
    problems.push("engage.policy 已废弃并忽略（群聊已改为主模型单跳自判）");
  }
  for (const key of Object.keys(ENGAGE_RANGES) as EngageNumericKey[]) {
    if (raw[key] === undefined) continue;
    const r = checkSoftField(engageNumericField(key, "engage", "，已回默认"), raw[key]);
    if (r.ok) {
      partial[key] = r.value;
      validCount += 1;
    } else {
      problems.push(r.reason);
    }
  }
  if (raw["byGroup"] !== undefined) {
    const r = checkEngageByGroup(raw["byGroup"], "engage.byGroup", problems);
    if (r.sawDeprecated) sawDeprecated = true;
    if (r.valid && r.value !== undefined) {
      partial.byGroup = r.value;
      validCount += 1;
    }
  }
  for (const key of Object.keys(raw)) {
    if (key !== "policy" && key !== "byGroup" && !ENGAGE_OVERRIDE_KEYS.has(key)) {
      problems.push(`engage.${key} 不是受控字段，已忽略`);
    }
  }
  if (validCount === 0 && !sawDeprecated) {
    return {
      ok: false,
      reason: problems.length > 0
        ? `engage 至少要有一个合法参数（${problems.join("；")}）`
        : "engage 至少要有一个合法参数",
    };
  }
  return {
    ok: true,
    value: { ...ENGAGE_DEFAULTS, ...partial },
    ...(problems.length > 0 ? { problems } : {}),
  };
}

/** ammo.slots 的逐项校验：非数组回默认；空表合法（纯事件驱动补货），坏时点剔除并告警，合法时点去重照用。 */
function checkAmmoSlots(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: string[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是 HH:MM 数组，已回默认`);
    return { valid: false };
  }
  const times: string[] = [];
  const check = checkTimeOfDay(prefix);
  for (const item of raw) {
    const r = check(item);
    if (r.ok) times.push(r.value);
    else problems.push(`${r.reason}，该时点已忽略`);
  }
  return { valid: true, value: [...new Set(times)] };
}

/**
 * ammo 块的校验（config 工具 set 与 parseFile 共用这一份，区间以此处为准）：
 * 逐字段校验，非法字段回默认并记入 problems（沿用 engage 的「非法回默认、合法照用」语义）；
 * slots 走自定义钩子；全部字段非法才整块拒绝。
 */
const checkAmmoBlock: (raw: unknown) => FieldCheck<AmmoConfig> = checkSoftObjectBlock<AmmoConfig, AmmoConfig>("ammo", {
  slots: { schema: arr(TIME_OF_DAY_SCHEMA), reason: "ammo.slots 必须是 HH:MM 数组，已回默认" },
  browseMinutes: rangedField("ammo.browseMinutes", 1, 60, "，已回默认"),
  ttlHours: rangedField("ammo.ttlHours", 1, 168, "，已回默认"),
  dailyBudget: rangedField("ammo.dailyBudget", 10, 500, "，已回默认"),
  maxPicksPerRun: rangedField("ammo.maxPicksPerRun", 1, 10, "，已回默认"),
  refillTarget: rangedField("ammo.refillTarget", 0, 20, "，已回默认"),
}, {
  finalize: (partial) => ({ ...AMMO_DEFAULTS, ...partial }),
  requireAtLeastOne: { emptyReason: "ammo 至少要有一个合法参数", withProblemsPrefix: "ammo 至少要有一个合法参数" },
  customFields: { slots: checkAmmoSlots },
});

/**
 * video 块的校验（config 工具 set 与 parseFile 共用这一份，区间以此处为准）：
 * 逐字段校验，非法字段回默认并记入 problems；全部字段非法才整块拒绝。
 * audioMaxSeconds 是时长安全闸：与 asr.maxSeconds 同款严格整数（小数视为非法回默认而非悄悄缩短）。
 */
const checkVideoBlock: (raw: unknown) => FieldCheck<VideoConfig> = checkSoftObjectBlock<VideoConfig, VideoConfig>("video", {
  browseMaxViewsPerRound: rangedField("video.browseMaxViewsPerRound", 1, 20, "，已回默认"),
  dailyBudget: rangedField("video.dailyBudget", 10, 500, "，已回默认"),
  audioEnabled: { schema: bool(), reason: "video.audioEnabled 必须是 true/false" },
  audioMaxSeconds: {
    schema: int({ minimum: VIDEO_AUDIO_MAX_SECONDS_MIN, maximum: VIDEO_AUDIO_MAX_SECONDS_MAX }),
    reason: `video.audioMaxSeconds 必须是 ${VIDEO_AUDIO_MAX_SECONDS_MIN}–${VIDEO_AUDIO_MAX_SECONDS_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
}, {
  finalize: (partial) => ({ ...VIDEO_DEFAULTS, ...partial }),
  requireAtLeastOne: { emptyReason: "video 至少要有一个合法参数", withProblemsPrefix: "video 至少要有一个合法参数" },
});

// 板块级可选键 maxOutput / prioritySources 的实际区间与剔除规则由 checkNewsTopics 钩子把关，这里的声明只作文档同步
const NEWS_TOPIC_SCHEMA = arr(obj({
  name: str(),
  sources: arr(str()),
  prioritySources: opt(arr(str())),
  keywords: arr(str()),
  exclude: arr(str()),
  maxOutput: opt(int({ minimum: 1, maximum: NEWS_TOPIC_OUTPUT_MAX })),
}, { open: true }));

/**
 * news 块的校验（config 工具 set 与 parseFile 共用这一份，区间以此处为准）：
 * 逐字段校验，非法字段回默认并记入 problems；targetGroup 只做格式校验（纯数字群号或空串），
 * GROUPS 白名单域校验在运行时消费处（E7）；topics 走自定义钩子；全部字段非法才整块拒绝。
 */
const checkNewsBlock: (raw: unknown) => FieldCheck<NewsConfig> = checkSoftObjectBlock<NewsConfig, NewsConfig>("news", {
  at: { schema: TIME_OF_DAY_SCHEMA, reason: "news.at 必须是 HH:MM 时点，已回默认", preprocess: trimStringInput },
  targetGroup: { schema: GROUP_ID_SCHEMA, reason: "news.targetGroup 必须是数字群号，已回默认", preprocess: trimStringInput },
  perTopicInput: rangedField("news.perTopicInput", 1, 20, "，已回默认"),
  perTopicOutput: rangedField("news.perTopicOutput", 1, 5, "，已回默认"),
  topics: { schema: NEWS_TOPIC_SCHEMA, reason: "news.topics 必须是 topic 数组，已回默认" },
}, {
  finalize: (partial) => ({ ...NEWS_DEFAULTS, ...partial }),
  requireAtLeastOne: { emptyReason: "news 至少要有一个合法参数", withProblemsPrefix: "news 至少要有一个合法参数" },
  customFields: { topics: checkNewsTopics },
});

function mergeSlang(override: Partial<SlangConfig> | undefined): SlangConfig {
  if (override === undefined) return SLANG_DEFAULTS;
  return Object.freeze<SlangConfig>({
    enabled: override.enabled ?? SLANG_DEFAULTS.enabled,
    syncSlots: Object.freeze([...(override.syncSlots ?? SLANG_DEFAULTS.syncSlots)]) as unknown as string[],
    hotlistSources: Object.freeze([...(override.hotlistSources ?? SLANG_DEFAULTS.hotlistSources)]) as unknown as SlangHotlistSourceId[],
    maxMissPerSync: override.maxMissPerSync ?? SLANG_DEFAULTS.maxMissPerSync,
  });
}

/** slang.syncSlots 的逐项校验：非数组回默认；[] = 关闭定时同步（合法）；全坏回默认（不置 []），部分坏剔除并告警。 */
function checkSlangSyncSlots(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: string[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是 HH:MM 数组，已回默认`);
    return { valid: false };
  }
  if (raw.length === 0) return { valid: true, value: [] };
  const times: string[] = [];
  const slotProblems: string[] = [];
  const check = checkTimeOfDay(prefix);
  for (const item of raw) {
    const r = check(item);
    if (r.ok) times.push(r.value);
    else slotProblems.push(`${r.reason}，该时点已忽略`);
  }
  if (times.length === 0) {
    problems.push(`${prefix} 必须是 HH:MM 时点，已回默认`);
    return { valid: false };
  }
  problems.push(...slotProblems);
  return { valid: true, value: [...new Set(times)] };
}

function isSlangHotlistSource(item: unknown): item is SlangHotlistSourceId {
  return typeof item === "string" && (SLANG_HOTLIST_SOURCES as readonly string[]).includes(item);
}

/** slang.hotlistSources 的逐项校验：非数组 / 全不在枚举内回默认，部分不在枚举内剔除并告警。 */
function checkSlangHotlistSources(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: SlangHotlistSourceId[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是来源枚举数组，已回默认`);
    return { valid: false };
  }
  const valid = [...new Set(raw.filter(isSlangHotlistSource))];
  if (valid.length === 0) {
    problems.push(`${prefix} 仅支持 weibo_hot / baidu_hot / zhihu_hot / bili_hot，已回默认`);
    return { valid: false };
  }
  if (raw.some((item) => !isSlangHotlistSource(item))) problems.push(`${prefix} 有来源不在枚举内，已剔除`);
  return { valid: true, value: valid };
}

/**
 * slang 块的校验（config 工具 set 与 parseFile 共用这一份）：
 *  - 凭据红线先于一切形状校验：块内任何一层出现凭据样键名就整块拒绝；
 *  - syncSlots 复用 HH:MM 校验，允许空数组 []（关闭定时同步）；
 *  - 非法子值告警并回默认（告警带完整点路径以配合 config 工具 targetProblem 拦截），全部非法才整块拒绝。
 * 导出只为能单独测试；运行时消费方（config 工具 / parseFile）一律经 FISH_CONFIG_FIELDS 取用。
 */
export const checkSlangBlock: (raw: unknown) => FieldCheck<SlangConfig> = checkSoftObjectBlock<SlangConfig, SlangConfig>("slang", {
  enabled: { schema: bool(), reason: "slang.enabled 必须是 true/false" },
  syncSlots: { schema: arr(TIME_OF_DAY_SCHEMA), reason: "slang.syncSlots 必须是 HH:MM 数组，已回默认" },
  hotlistSources: { schema: arr(oneOf(SLANG_HOTLIST_SOURCES)), reason: "slang.hotlistSources 必须是来源枚举数组，已回默认" },
  maxMissPerSync: rangedField("slang.maxMissPerSync", 1, 50, "，已回默认"),
}, {
  finalize: mergeSlang,
  requireAtLeastOne: {
    emptyReason: "slang 至少要有一个合法字段（enabled / syncSlots / hotlistSources / maxMissPerSync）",
    withProblemsPrefix: "slang 至少要有一个合法字段",
  },
  scanCredentials: true,
  customFields: { syncSlots: checkSlangSyncSlots, hotlistSources: checkSlangHotlistSources },
});

function mergeAsr(override: Partial<AsrConfig>): AsrConfig {
  return Object.freeze<AsrConfig>({
    enabled: override.enabled ?? ASR_DEFAULTS.enabled,
    maxSeconds: override.maxSeconds ?? ASR_DEFAULTS.maxSeconds,
  });
}

/**
 * asr 块（语音转写热配置）：enabled 布尔 strict，maxSeconds 整数 ASR_MAX_SECONDS_MIN..ASR_MAX_SECONDS_MAX
 * （不向下取整：时长上限是安全闸，小数视为非法回默认而非悄悄缩短）；未知键告警忽略，全部非法才整块拒绝。
 * 模型与凭据不在这里（models.asr 读 config/models.json，key 读 config/auth.json），块内任何一层出现凭据样键名整块拒绝。
 * 导出只为能单独测试；运行时消费方（config 工具 / parseFile）一律经 FISH_CONFIG_FIELDS 取用。
 */
export const checkAsrBlock: (raw: unknown) => FieldCheck<AsrConfig> = checkSoftObjectBlock<AsrConfig, AsrConfig>("asr", {
  enabled: { schema: bool(), reason: "asr.enabled 必须是 true/false" },
  maxSeconds: {
    schema: int({ minimum: ASR_MAX_SECONDS_MIN, maximum: ASR_MAX_SECONDS_MAX }),
    reason: `asr.maxSeconds 必须是 ${ASR_MAX_SECONDS_MIN}–${ASR_MAX_SECONDS_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
}, {
  finalize: mergeAsr,
  requireAtLeastOne: {
    emptyReason: "asr 至少要有一个合法字段（enabled / maxSeconds）",
    withProblemsPrefix: "asr 至少要有一个合法字段",
  },
  scanCredentials: true,
});

function mergeScreenshot(override: Partial<ScreenshotConfig>): ScreenshotConfig {
  return Object.freeze<ScreenshotConfig>({
    enabled: override.enabled ?? SCREENSHOT_DEFAULTS.enabled,
    maxMessages: override.maxMessages ?? SCREENSHOT_DEFAULTS.maxMessages,
    cooldownSeconds: override.cooldownSeconds ?? SCREENSHOT_DEFAULTS.cooldownSeconds,
    defaultTheme: override.defaultTheme ?? SCREENSHOT_DEFAULTS.defaultTheme,
  });
}

/**
 * screenshot 块（QQ 消息截图热配置）：enabled 布尔 strict，maxMessages 整数 1–15，cooldownSeconds 整数 0–600
 * （均为安全闸，小数视为非法回默认而非悄悄取整），defaultTheme 枚举 light / dark；未知键告警忽略，全部非法才整块拒绝。
 * RENDERER_URL / RENDERER_TOKEN 只读 .env，块内任何一层出现凭据样键名整块拒绝。
 * 导出只为能单独测试；运行时消费方（config 工具 / parseFile）一律经 FISH_CONFIG_FIELDS 取用。
 */
export const checkScreenshotBlock: (raw: unknown) => FieldCheck<ScreenshotConfig> = checkSoftObjectBlock<ScreenshotConfig, ScreenshotConfig>("screenshot", {
  enabled: { schema: bool(), reason: "screenshot.enabled 必须是 true/false" },
  maxMessages: {
    schema: int({ minimum: SCREENSHOT_MAX_MESSAGES_MIN, maximum: SCREENSHOT_MAX_MESSAGES_MAX }),
    reason: `screenshot.maxMessages 必须是 ${SCREENSHOT_MAX_MESSAGES_MIN}–${SCREENSHOT_MAX_MESSAGES_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
  cooldownSeconds: {
    schema: int({ minimum: SCREENSHOT_COOLDOWN_MIN, maximum: SCREENSHOT_COOLDOWN_MAX }),
    reason: `screenshot.cooldownSeconds 必须是 ${SCREENSHOT_COOLDOWN_MIN}–${SCREENSHOT_COOLDOWN_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
  defaultTheme: { schema: oneOf(SCREENSHOT_THEMES), reason: "screenshot.defaultTheme 仅支持 light / dark，已回默认" },
}, {
  finalize: mergeScreenshot,
  requireAtLeastOne: {
    emptyReason: "screenshot 至少要有一个合法字段（enabled / maxMessages / cooldownSeconds / defaultTheme）",
    withProblemsPrefix: "screenshot 至少要有一个合法字段",
  },
  scanCredentials: true,
});

function mergeCoding(override: Partial<CodingConfig>): CodingConfig {
  return Object.freeze<CodingConfig>({
    enabled: override.enabled ?? DEFAULT_CODING_CONFIG.enabled,
    cooldownSeconds: override.cooldownSeconds ?? DEFAULT_CODING_CONFIG.cooldownSeconds,
    idleResetMinutes: override.idleResetMinutes ?? DEFAULT_CODING_CONFIG.idleResetMinutes,
    defaultTheme: override.defaultTheme ?? DEFAULT_CODING_CONFIG.defaultTheme,
  });
}

/**
 * coding 块（`/coding` 直通助手热配置）：enabled 布尔 strict，cooldownSeconds 整数 0–600，idleResetMinutes 整数 5–240
 * （均为安全闸，小数视为非法回默认而非悄悄取整），defaultTheme 枚举 light / dark；未知键告警忽略，全部非法才整块拒绝。
 * 模型与凭据不在这里（models.coding 读 config/models.json，key 读 config/auth.json），块内任何一层出现凭据样键名整块拒绝。
 * 导出只为能单独测试；运行时消费方（config 工具 / parseFile）一律经 FISH_CONFIG_FIELDS 取用。
 */
export const checkCodingBlock: (raw: unknown) => FieldCheck<CodingConfig> = checkSoftObjectBlock<CodingConfig, CodingConfig>("coding", {
  enabled: { schema: bool(), reason: "coding.enabled 必须是 true/false" },
  cooldownSeconds: {
    schema: int({ minimum: CODING_COOLDOWN_MIN, maximum: CODING_COOLDOWN_MAX }),
    reason: `coding.cooldownSeconds 必须是 ${CODING_COOLDOWN_MIN}–${CODING_COOLDOWN_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
  idleResetMinutes: {
    schema: int({ minimum: CODING_IDLE_RESET_MIN, maximum: CODING_IDLE_RESET_MAX }),
    reason: `coding.idleResetMinutes 必须是 ${CODING_IDLE_RESET_MIN}–${CODING_IDLE_RESET_MAX} 的整数，已回默认`,
    preprocess: coerceNumericInput,
  },
  defaultTheme: { schema: oneOf(CODING_THEMES), reason: "coding.defaultTheme 仅支持 light / dark，已回默认" },
}, {
  finalize: mergeCoding,
  requireAtLeastOne: {
    emptyReason: "coding 至少要有一个合法字段（enabled / cooldownSeconds / idleResetMinutes / defaultTheme）",
    withProblemsPrefix: "coding 至少要有一个合法字段",
  },
  scanCredentials: true,
});

function mergeChatDraw(override: Partial<ChatDrawConfig> | undefined): ChatDrawConfig {
  if (override === undefined) return CHAT_DRAW_DEFAULTS;
  const enabledChats = override.enabledChats ?? CHAT_DRAW_DEFAULTS.enabledChats;
  const allowedGroups = override.allowedGroups ?? CHAT_DRAW_DEFAULTS.allowedGroups;
  return Object.freeze<ChatDrawConfig>({
    enabledChats: Object.freeze([...enabledChats]),
    allowedGroups: Object.freeze([...allowedGroups]),
  });
}

function checkChatDrawAllowedGroups(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: string[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是纯数字群号字符串数组，已回默认`);
    return { valid: false };
  }
  if (raw.length === 0) return { valid: true, value: [] };
  const valid: string[] = [];
  const seen = new Set<string>();
  const itemProblems: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      itemProblems.push(`${prefix} 含非字符串项（${String(item)}），已忽略`);
      continue;
    }
    const trimmed = item.trim();
    if (!/^\d{5,15}$/.test(trimmed)) {
      itemProblems.push(`${prefix} 含非法群号「${item}」，已忽略`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  problems.push(...itemProblems);
  if (valid.length === 0) {
    problems.push(`${prefix} 全部项非法，已回默认`);
    return { valid: false };
  }
  return { valid: true, value: valid };
}

function checkChatDrawEnabledChats(raw: unknown, prefix: string, problems: string[]): { valid: boolean; value?: string[] } {
  if (!Array.isArray(raw)) {
    problems.push(`${prefix} 必须是 baseChatKey 字符串数组，已回默认`);
    return { valid: false };
  }
  if (raw.length === 0) return { valid: true, value: [] };
  const valid: string[] = [];
  const seen = new Set<string>();
  const itemProblems: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      itemProblems.push(`${prefix} 含非字符串项（${String(item)}），已忽略`);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("#") || parseChatAddress(trimmed) === undefined) {
      itemProblems.push(`${prefix} 含非法 chatKey「${item}」（不含 #人格 后缀），已忽略`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  problems.push(...itemProblems);
  if (valid.length === 0) {
    problems.push(`${prefix} 全部项非法，已回默认`);
    return { valid: false };
  }
  return { valid: true, value: valid };
}

export const checkChatDrawBlock: (raw: unknown) => FieldCheck<ChatDrawConfig> = checkSoftObjectBlock<ChatDrawConfig, ChatDrawConfig>("chatDraw", {
  enabledChats: { schema: arr(str()), reason: "chatDraw.enabledChats 必须是 baseChatKey 字符串数组，已回默认" },
  allowedGroups: { schema: arr(str()), reason: "chatDraw.allowedGroups 必须是纯数字群号字符串数组，已回默认" },
}, {
  finalize: mergeChatDraw,
  requireAtLeastOne: {
    emptyReason: "chatDraw 至少要有一个合法字段（enabledChats / allowedGroups）",
    withProblemsPrefix: "chatDraw 至少要有一个合法字段",
  },
  scanCredentials: true,
  customFields: {
    enabledChats: checkChatDrawEnabledChats,
    allowedGroups: checkChatDrawAllowedGroups,
  },
});

export function isChatDrawGroupAllowed(
  config: ChatDrawConfig | undefined,
  groupId: string | number | undefined,
): boolean {
  if (!config || groupId === undefined || groupId === null) return false;
  const normalized = String(groupId).trim();
  return normalized.length > 0 && config.allowedGroups.includes(normalized);
}

export function isChatDrawEnabled(config: ChatDrawConfig | undefined, chatKey: string | undefined): boolean {
  if (!config || !chatKey) return false;
  const trimmed = chatKey.trim();
  if (!trimmed) return false;
  const base = baseChatKey(trimmed);
  return config.enabledChats.includes(base);
}

export function setChatDrawEnabledInConfig(filePath: string, chatKey: string, enabled: boolean): ChatDrawConfig {
  const normalized = baseChatKey(chatKey.trim());
  if (!normalized || parseChatAddress(normalized) === undefined) {
    throw new Error(`invalid chatKey for chatDraw: ${chatKey}`);
  }
  let doc: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!isPlainObject(parsed)) throw new Error("fish.config.json top-level must be a plain object");
    doc = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  const existingBlock = isPlainObject(doc["chatDraw"]) ? doc["chatDraw"] : {};
  const existingList = Array.isArray(existingBlock["enabledChats"])
    ? existingBlock["enabledChats"].filter((item): item is string => typeof item === "string")
    : [];
  const nextSet = new Set(
    existingList
      .map((item) => item.trim())
      .filter((item) => item && !item.includes("#") && parseChatAddress(item) !== undefined),
  );
  if (enabled) nextSet.add(normalized);
  else nextSet.delete(normalized);
  const nextBlock = { ...existingBlock, enabledChats: [...nextSet] };
  const checked = checkChatDrawBlock(nextBlock);
  if (!checked.ok) throw new Error(checked.reason);
  const nextDoc = { ...doc, chatDraw: checked.value };
  writeJsonAtomic(filePath, nextDoc, { indent: 2, trailingNewline: true });
  return checked.value;
}

/** 原子切换单个会话的 chatDraw 开关（直接读盘后翻转），返回切换后的状态与最新配置。 */
export function toggleChatDrawInConfig(
  filePath: string,
  chatKey: string,
): { readonly enabled: boolean; readonly config: ChatDrawConfig } {
  const normalized = baseChatKey(chatKey.trim());
  if (!normalized || parseChatAddress(normalized) === undefined) {
    throw new Error(`invalid chatKey for chatDraw: ${chatKey}`);
  }
  let currentlyEnabled = false;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!isPlainObject(parsed)) throw new Error("fish.config.json top-level must be a plain object");
    const block = isPlainObject(parsed["chatDraw"]) ? parsed["chatDraw"] : {};
    const list = Array.isArray(block["enabledChats"]) ? block["enabledChats"] : [];
    currentlyEnabled = list.some((item) => typeof item === "string" && item.trim() === normalized);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  const nextEnabled = !currentlyEnabled;
  const config = setChatDrawEnabledInConfig(filePath, normalized, nextEnabled);
  return { enabled: nextEnabled, config };
}

/**
 * 受控字段白名单（config 工具与 parseFile 的唯一来源）。
 * 逐字段的说明文案在 src/tools/config/TOOL.md 的字段表，两边必须同步改。
 * 顶层标量走 checkBySchema（布尔 strict、区间数值不取整但数字串兼容、browser* 为整数）；
 * drawBackend 枚举直接由 ids.ts 的清单生成，和 /draw 的热切换清单永远一致。
 */
export const FISH_CONFIG_FIELDS: readonly FishConfigFieldSpec[] = [
  { name: "engage", effect: "hot", check: checkEngageBlock },
  { name: "ammo", effect: "hot", check: checkAmmoBlock },
  // video：browseMaxViewsPerRound / dailyBudget / audioEnabled / audioMaxSeconds 四键，热生效
  { name: "video", effect: "hot", check: checkVideoBlock },
  { name: "news", effect: "hot", check: checkNewsBlock },
  { name: "sendPacingSeconds", effect: "hot", check: rangedCheck("sendPacingSeconds", 0, 60) },
  { name: "thinking", effect: "restart", check: boolCheck("thinking 必须是 true/false（false=关思考，true=该模型最低档）") },
  { name: "compact", effect: "hot", check: checkCompact },
  { name: "style", effect: "hot", check: checkStyle },
  { name: "toolTimeoutSeconds", effect: "restart", check: rangedCheck("toolTimeoutSeconds", 5, 600) },
  { name: "memeCooldownMinutes", effect: "hot", check: rangedCheck("memeCooldownMinutes", 0, 240) },
  { name: "gifAutoCollect", effect: "hot", check: boolCheck("gifAutoCollect 必须是 true/false") },
  { name: "drawEnabled", effect: "hot", check: boolCheck("drawEnabled 必须是 true/false") },
  {
    name: "drawBackend",
    effect: "hot",
    check: checkBySchema(oneOf(CONFIGURABLE_DRAW_BACKEND_IDS), `drawBackend 仅支持 ${CONFIGURABLE_DRAW_BACKEND_IDS.join(" / ")}`),
  },
  { name: "drawMainBackend", effect: "hot", check: checkDrawMainBackend },
  { name: "uncensoredModels", effect: "restart", check: checkUncensoredModels },
  { name: "drawRemote", effect: "hot", check: checkDrawRemote },
  { name: "slang", effect: "hot", check: checkSlangBlock },
  { name: "asr", effect: "hot", check: checkAsrBlock },
  { name: "screenshot", effect: "hot", check: checkScreenshotBlock },
  { name: "coding", effect: "hot", check: checkCodingBlock },
  { name: "chatDraw", effect: "hot", check: checkChatDrawBlock },
  { name: "download", effect: "hot", check: checkDownloadConfigBlock },
  { name: "browserEnabled", effect: "hot", check: boolCheck("browserEnabled 必须是 true/false") },
  { name: "browserMaxSteps", effect: "hot", check: integerCheck("browserMaxSteps", 1, 30) },
  { name: "browserMaxPerRound", effect: "hot", check: integerCheck("browserMaxPerRound", 1, 5) },
  { name: "voices", effect: "hot", check: checkVoices },
  { name: "voiceHotFix", effect: "hot", check: (raw) => checkHotFix(raw, "voiceHotFix") },
  { name: "weeklyGroupId", effect: "hot", check: checkBySchema(GROUP_ID_SCHEMA, "weeklyGroupId 必须是群号（纯数字）", { preprocess: trimStringInput }) },
  { name: "privateWhitelist", effect: "hot", check: checkPrivateWhitelist },
];

function parseFile(raw: unknown, problems: string[]): Partial<FishConfig> {
  if (!raw || typeof raw !== "object") {
    problems.push("fish.config.json 不是对象，整份忽略");
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: Partial<FishConfig> = {};
  if (src["salvagePlainReply"] !== undefined) {
    problems.push("salvagePlainReply 已退役：普通正文不会自动发送，可删除此键");
  }

  if (src["ambientChance"] !== undefined || src["ambientChanceByGroup"] !== undefined) {
    problems.push("ambientChance[/ByGroup] 已废弃: 限流模式, 可删除");
  }
  // legacy 搭话判定下线（2026-11）：旧配置里的四个字段不再受控，提醒清理而非静默忽略
  for (const gone of ["engagement", "ambientMinIntervalSeconds", "watchAmbientChance"]) {
    if (src[gone] !== undefined) problems.push(`${gone} 已随 legacy 搭话判定下线，可删除`);
  }
  // 思考档位改两态（2026-11-14）：七档抽象对群聊没意义，而且 off 在部分 provider 上
  // 是静默空档（映射为 null 时 SDK 不发字段，服务端按默认高档跑）。
  if (src["thinkingLevel"] !== undefined) {
    problems.push("thinkingLevel 已改为 thinking: true/false（false=关，true=最低档），可删除");
  }
  // 浏览器截屏功能随 agent-browser 迁移下线（2026-12-15）：截屏只落会话沙盒不再产出媒体文件，
  // 旧的按群直发开关失效；存量配置只提醒清理，不报错拒启
  if (src["browserScreenshotSend"] !== undefined) {
    problems.push("browserScreenshotSend 已随浏览器截屏功能下线，可删除");
  }

  // 白名单循环：不在 FISH_CONFIG_FIELDS 里的顶层键一律不认；字段校验与告警文案只有这一份
  for (const spec of FISH_CONFIG_FIELDS) {
    const rawValue = src[spec.name];
    if (rawValue === undefined) continue;
    const result = spec.check(rawValue);
    if (result.ok) {
      (out as Record<string, unknown>)[spec.name] = result.value;
      // 部分字段非法已回默认的（engage 块），逐字段告警照常透出（终审 #5）
      for (const problem of result.problems ?? []) problems.push(problem);
    } else problems.push(`${result.reason}，已忽略`);
  }
  return out;
}

const DEFAULTS: FishConfig = {
  engage: ENGAGE_DEFAULTS,
  ammo: AMMO_DEFAULTS,
  video: VIDEO_DEFAULTS,
  news: NEWS_DEFAULTS,
  sendPacingSeconds: 6,
  thinking: false,
  compact: { maxTokens: DEFAULT_COMPACT_MAX_TOKENS, byModel: {} },
  style: STYLE_DEFAULTS,
  memeCooldownMinutes: 8,
  voices: {},
  voiceHotFix: {},
  toolTimeoutSeconds: 30,
  gifAutoCollect: false,
  drawEnabled: true,
  drawBackend: DEFAULT_DRAW_BACKEND,
  drawMainBackend: "anima3.8b-wan",
  uncensoredModels: [],
  drawRemote: DRAW_REMOTE_DEFAULTS,
  slang: SLANG_DEFAULTS,
  asr: ASR_DEFAULTS,
  screenshot: SCREENSHOT_DEFAULTS,
  coding: DEFAULT_CODING_CONFIG,
  chatDraw: CHAT_DRAW_DEFAULTS, download: DEFAULT_DOWNLOAD_CONFIG,
  browserEnabled: false,
  browserMaxSteps: 12,
  browserMaxPerRound: 2,
  privateWhitelist: [],
};

/** 读一次（不缓存），供热加载与启动各取所需。 */
export function loadFishConfig(options: { path?: string } = {}): ConfigLoadResult {
  const path = options.path ?? FISH_CONFIG_PATH;
  const problems: string[] = [];

  // 行为参数不再认任何 env 变量（2026-11-06 清理）：全部走 fish.config.json / 缺省
  let fromFile: Partial<FishConfig> = {};
  let hasFile = false;
  try {
    fromFile = parseFile(JSON.parse(readFileSync(path, "utf8")), problems);
    hasFile = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      problems.push(`fish.config.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const config: FishConfig = {
    ...DEFAULTS,
    ...fromFile,
    compact: { ...DEFAULTS.compact, ...(fromFile.compact ?? {}) },
    style: {
      ...STYLE_DEFAULTS,
      ...(fromFile.style ?? {}),
      byModel: { ...(fromFile.style?.byModel ?? {}) },
    },
    engage: { ...DEFAULTS.engage, ...(fromFile.engage ?? {}) },
    ammo: { ...DEFAULTS.ammo, ...(fromFile.ammo ?? {}) },
    video: { ...DEFAULTS.video, ...(fromFile.video ?? {}) },
    news: { ...DEFAULTS.news, ...(fromFile.news ?? {}) },
    // drawRemote：块内没写的子字段与没写的通道回落默认（models 浅合并）；整块缺席时就是共享默认对象
    drawRemote: mergeDrawRemote(fromFile.drawRemote),
    slang: fromFile.slang ?? SLANG_DEFAULTS,
    screenshot: fromFile.screenshot ?? SCREENSHOT_DEFAULTS,
    coding: fromFile.coding ?? DEFAULT_CODING_CONFIG,
    chatDraw: fromFile.chatDraw ?? CHAT_DRAW_DEFAULTS, download: fromFile.download ?? DEFAULT_DOWNLOAD_CONFIG,
  };

  // 旧 ammo.dailyBudget 回退（2026-11-04 模型输入计划 T3）：文件里没给新的 video.dailyBudget
  // 而旧 ammo 块带了值时沿用旧值，避免线上存量配置一夜失效；新值在场时旧字段不再参与
  if (fromFile.video?.dailyBudget === undefined && fromFile.ammo?.dailyBudget !== undefined) {
    config.video = { ...config.video, dailyBudget: fromFile.ammo.dailyBudget };
  }

  const source: ConfigLoadResult["source"] = hasFile ? "file" : "default";
  return { config, source, problems };
}

function statMtime(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 热加载包装：mtime 变了就重读；读坏了保留上一份好的配置。
 * 每次调用都有一次 statSync（µs 级，不加 TTL），换取「改完立刻生效」。
 */
export function createConfigLoader(options: { path?: string; env?: NodeJS.ProcessEnv } = {}): () => ConfigLoadResult {
  const path = options.path ?? FISH_CONFIG_PATH;
  let current = loadFishConfig({ ...options, path });
  let mtime = statMtime(path);

  for (const problem of current.problems) console.warn(`[鱼缸] 配置 ${problem}`);
  console.log(`[鱼缸] 配置来源 ${current.source === "file" ? path : "内置默认"}`);

  return () => {
    const now = statMtime(path);
    if (now !== mtime) {
      mtime = now;
      const next = loadFishConfig({ ...options, path });
      for (const problem of next.problems) console.warn(`[鱼缸] 配置 ${problem}`);
      // 读坏了（解析失败）就沿用旧配置，避免鱼一次手抖把线上打崩
      if (next.problems.some((p) => p.includes("解析失败"))) return current;
      console.log(`[鱼缸] 配置已热更新（${next.source}）`);
      current = next;
    }
    return current;
  };
}
