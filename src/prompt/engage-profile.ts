/**
 * 人格开口分寸与离线观测目标：`prompt/personas/<名>/engage.md` 顶部可选 frontmatter → `PersonaStyleProfile`。
 *
 * 约定：
 *  - 正文作为「开口分寸」融入群聊 system prompt（私聊不注入），frontmatter 绝不进模型；
 *  - frontmatter 仅保留长短句、修辞、比喻与招牌词等离线观测目标（`length_p50` / `long_ratio` /
 *    `short_ratio` / `tiny_ratio` / `multi_msg_ratio`（亦兼容 `multi_ratio`）/ `rhetoric_ratio` /
 *    `metaphor_ratio` / `signature_ratio` / `signature_tokens` / `tiny_tokens`），不再含外置 planner move 五比例；
 *  - 宽容忽略历史遗留的 `react_ratio` / `ask_ratio` / `chime_ratio` / `riff_ratio` / `answer_ratio` 等未知键，
 *    仅在空文档、缺闭合 `---`、重复键、数值越界、`signature_tokens` / `tiny_tokens` 超上限或剥离后正文为空时抛错；
 *  - `signatureTokens` 与 `tinyTokens` 只供离线风格统计（`hitSignatureTokens`），运行时零滑窗强制干预；
 *    其余量化字段仅供离线观测 `scripts/style-eval.ts` 与 `scripts/itbed/chatlog-replay.ts` 红绿灯打分。
 *
 * 本模块零副作用、零文件 IO：只解析字符串，路径与读取由 src/prompt/index.ts 负责。
 */

/** 常规闲聊「偏长」阈值（Unicode 码点）：超出即计入 long_ratio 分子。 */
export const LONG_MSG_THRESHOLD_CHARS = 28;
/** 常规闲聊「短句」阈值（Unicode 码点）：不超过即计入 short_ratio 分子。 */
export const SHORT_MSG_THRESHOLD_CHARS = 10;
/** 常规闲聊「极短词/单标点」阈值（Unicode 码点）：不超过即计入 tiny_ratio 分子。 */
export const TINY_MSG_THRESHOLD_CHARS = 5;

export const SIGNATURE_TOKENS_MAX = 12;
export const DEFAULT_STREAK_LIMIT = 3;

const STREAK_LIMIT_MIN = 1;
const STREAK_LIMIT_MAX = 10;

const EMOTIONAL_ENERGY_RE =
  /[！!]|[?？]{2,}|[?？][!！]|[!！][?？]|哈哈|噗|嘻嘻|嘿嘿|哼哼|笑死|乐死|QAQ|TvT|T_T|QwQ|OwO|UwU|orz|OTZ|:\)|:D|\b[xX][dD]\b|\^_\^|\^\^|>_<|≧▽≦|ヽ\([^)\n]*\)ﾉ|\p{Extended_Pictographic}/u;

const NON_PARTICLE_WORDS_RE = /拿捏|捏造|捏脸|捏碎|咯血|咯吱|呐喊|唢呐|啰嗦|吆喝/g;
const SOFT_PARTICLE_RE = /[呀啦咯捏嗷呐嘛哦哟诶欸♪]|(?<!\d)[～~]|[～~](?!\d)/;

/** 检测文本是否带显性情绪张力信号（不含普通单问号，避免将冷静追问误计为高张力）。 */
export function hasEmotionalEnergy(text: string): boolean {
  return EMOTIONAL_ENERGY_RE.test(text);
}

/** 检测文本是否带软语气词/尾音（剔除常见非语气实词与数字区间波浪号）。 */
export function hasSoftParticle(text: string): boolean {
  const cleaned = text.replace(NON_PARTICLE_WORDS_RE, "");
  return SOFT_PARTICLE_RE.test(cleaned);
}

/** 离线观测用的人格风格目标（不依赖 EngageReplyMove，不参与运行时强制干预）。 */
export interface PersonaStyleProfile {
  /** 常规闲聊字数中位数目标（码点，5..120；可选）。 */
  readonly lengthP50?: number;
  /** 超过 `LONG_MSG_THRESHOLD_CHARS` 的常规消息占比目标（[0, 1]；可选）。 */
  readonly longRatio?: number;
  /** 不超过 `SHORT_MSG_THRESHOLD_CHARS`（≤10 字）的短句占比目标（[0, 1]；可选）。 */
  readonly shortRatio?: number;
  /** 不超过 `TINY_MSG_THRESHOLD_CHARS`（≤5 字）的极短词占比目标（[0, 1]；可选）。 */
  readonly tinyRatio?: number;
  /** 单轮拆发多条（`spokeCount >= 2`）轮次占比目标（[0, 1]；可选）。 */
  readonly multiMsgRatio?: number;
  /** 八股修辞占比预算上限（[0, 1]；可选）。 */
  readonly rhetoricRatio?: number;
  /** 硬造比喻占比预算上限（[0, 1]；可选）。 */
  readonly metaphorRatio?: number;
  /** 带招牌口吻的消息占比目标（[0, 1]；可选）。 */
  readonly signatureRatio?: number;
  /** 带显性情绪张力的消息占比目标（[0, 1]；可选）。 */
  readonly energyRatio?: number;
  /** 带软语气词/尾音的消息占比目标（[0, 1]；可选）。 */
  readonly particleRatio?: number;
  /** 自由拍开口率目标（[0, 1]；可选）。 */
  readonly speakRate?: number;
  /** 连续发言耐受拍数上限（1..10 整数；可选，缺省 DEFAULT_STREAK_LIMIT）。 */
  readonly streakLimit?: number;
  /** 招牌口吻词（中英文逗号切分、trim、去空、按 `~`/`～` 归一去重；可为空）。 */
  readonly signatureTokens: readonly string[];
  /** 极短拍口癖词（1–5 字例词，供 `style_hint_tiny` 按人格渲染；可为空）。 */
  readonly tinyTokens?: readonly string[];
}

/** engage.md 解析结果：剥离 frontmatter 后的正文 + 招牌词列表 + 极短拍口癖列表 + 可选离线观测目标。 */
export interface ParsedEngageDoc {
  readonly body: string;
  readonly signatureTokens: readonly string[];
  readonly tinyTokens: readonly string[];
  readonly profile?: PersonaStyleProfile;
}

const OBSERVATION_KEYS = new Set([
  "length_p50",
  "long_ratio",
  "short_ratio",
  "tiny_ratio",
  "multi_msg_ratio",
  "multi_ratio",
  "rhetoric_ratio",
  "metaphor_ratio",
  "signature_ratio",
  "energy_ratio",
  "particle_ratio",
  "speak_rate",
  "streak_limit",
  "signature_tokens",
  "tiny_tokens",
]);

const LENGTH_P50_MIN = 5;
const LENGTH_P50_MAX = 120;
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const KEY_VALUE_RE = /^([A-Za-z0-9_]+):\s*(.*)$/;
const TOKEN_SPLIT_RE = /[,，]/;

/** 招牌词匹配归一：全角波浪号归半角、英文不区分大小写（文本与 token 两侧同一规则）。 */
/** 文本是否命中任一招牌词（`~` / `～` 归一、英文不区分大小写）；白名单为空恒 false。仅供离线风格统计。 */
export function hitSignatureTokens(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normalizeSignatureText(text);
  return tokens.some((token) => {
    const needle = normalizeSignatureText(token);
    return needle.length > 0 && haystack.includes(needle);
  });
}

export function normalizeSignatureText(text: string): string {
  return text.replace(/～/g, "~").toLowerCase();
}

function parseLengthP50(raw: string, sourceLabel: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < LENGTH_P50_MIN || value > LENGTH_P50_MAX) {
    throw new Error(`${sourceLabel} frontmatter 的 length_p50 必须是 ${LENGTH_P50_MIN}..${LENGTH_P50_MAX} 的整数，收到「${raw}」`);
  }
  return value;
}

function parseRatio(key: string, raw: string, sourceLabel: string): number {
  const value = Number(raw);
  if (!DECIMAL_RE.test(raw) || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${sourceLabel} frontmatter 的 ${key} 必须在 [0, 1]，收到「${raw}」`);
  }
  return value;
}

function parseStreakLimit(raw: string, sourceLabel: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < STREAK_LIMIT_MIN || value > STREAK_LIMIT_MAX) {
    throw new Error(`${sourceLabel} frontmatter 的 streak_limit 必须是 ${STREAK_LIMIT_MIN}..${STREAK_LIMIT_MAX} 的整数，收到「${raw}」`);
  }
  return value;
}

function parseTokenList(key: string, raw: string, sourceLabel: string): readonly string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(TOKEN_SPLIT_RE)) {
    const token = piece.trim();
    if (token.length === 0) continue;
    const norm = normalizeSignatureText(token);
    if (seen.has(norm)) continue;
    seen.add(norm);
    tokens.push(token);
  }
  if (tokens.length > SIGNATURE_TOKENS_MAX) {
    throw new Error(`${sourceLabel} frontmatter 的 ${key} 最多 ${SIGNATURE_TOKENS_MAX} 个，收到 ${tokens.length} 个`);
  }
  return tokens;
}

/**
 * 解析一份 engage.md：
 *  - 无顶部 `---` frontmatter → `{ body: raw.trim(), signatureTokens: [], tinyTokens: [] }`；
 *  - 有顶部 `---` frontmatter → 提取 `signature_tokens` / `tiny_tokens` 与可选长短句/修辞观测目标，宽容忽略已退役的 move 比例与未知旧键；
 *  - 空文档、缺闭合 `---`、重复观测键、越界数值、token 列表超上限或剥离后正文为空一律抛错。
 */
export function parseEngageDoc(raw: string, sourceLabel = "engage.md"): ParsedEngageDoc {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (text.length === 0) throw new Error(`${sourceLabel} 没有正文`);
  const lines = text.split(/\r?\n/);
  if (lines[0]!.trim() !== "---") return { body: text, signatureTokens: [], tinyTokens: [] };

  const closeIdx = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closeIdx === -1) throw new Error(`${sourceLabel} frontmatter 缺少闭合 ---`);
  const body = lines.slice(closeIdx + 1).join("\n").trim();
  if (body.length === 0) throw new Error(`${sourceLabel} 剥离 frontmatter 后没有正文`);

  const raws = new Map<string, string>();
  for (const line of lines.slice(1, closeIdx)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const kv = KEY_VALUE_RE.exec(trimmed);
    if (!kv) continue;
    const [, key, value] = kv as unknown as [string, string, string];
    if (!OBSERVATION_KEYS.has(key)) continue;
    if (raws.has(key)) {
      throw new Error(`${sourceLabel} frontmatter 键重复：「${key}」`);
    }
    raws.set(key, value.trim());
  }

  const signatureTokens = raws.has("signature_tokens") ? parseTokenList("signature_tokens", raws.get("signature_tokens")!, sourceLabel) : [];
  const tinyTokens = raws.has("tiny_tokens") ? parseTokenList("tiny_tokens", raws.get("tiny_tokens")!, sourceLabel) : [];
  if (raws.size === 0) return { body, signatureTokens, tinyTokens };

  const lengthP50 = raws.has("length_p50") ? parseLengthP50(raws.get("length_p50")!, sourceLabel) : undefined;
  const longRatio = raws.has("long_ratio") ? parseRatio("long_ratio", raws.get("long_ratio")!, sourceLabel) : undefined;
  const shortRatio = raws.has("short_ratio") ? parseRatio("short_ratio", raws.get("short_ratio")!, sourceLabel) : undefined;
  const tinyRatio = raws.has("tiny_ratio") ? parseRatio("tiny_ratio", raws.get("tiny_ratio")!, sourceLabel) : undefined;
  const multiRaw = raws.has("multi_msg_ratio") ? raws.get("multi_msg_ratio")! : raws.get("multi_ratio");
  const multiKey = raws.has("multi_msg_ratio") ? "multi_msg_ratio" : "multi_ratio";
  const multiMsgRatio = multiRaw !== undefined ? parseRatio(multiKey, multiRaw, sourceLabel) : undefined;
  const rhetoricRatio = raws.has("rhetoric_ratio") ? parseRatio("rhetoric_ratio", raws.get("rhetoric_ratio")!, sourceLabel) : undefined;
  const metaphorRatio = raws.has("metaphor_ratio") ? parseRatio("metaphor_ratio", raws.get("metaphor_ratio")!, sourceLabel) : undefined;
  const signatureRatio = raws.has("signature_ratio") ? parseRatio("signature_ratio", raws.get("signature_ratio")!, sourceLabel) : undefined;
  const energyRatio = raws.has("energy_ratio") ? parseRatio("energy_ratio", raws.get("energy_ratio")!, sourceLabel) : undefined;
  const particleRatio = raws.has("particle_ratio") ? parseRatio("particle_ratio", raws.get("particle_ratio")!, sourceLabel) : undefined;
  const speakRate = raws.has("speak_rate") ? parseRatio("speak_rate", raws.get("speak_rate")!, sourceLabel) : undefined;
  const streakLimit = raws.has("streak_limit") ? parseStreakLimit(raws.get("streak_limit")!, sourceLabel) : undefined;

  const hasMetrics =
    lengthP50 !== undefined
    || longRatio !== undefined
    || shortRatio !== undefined
    || tinyRatio !== undefined
    || multiMsgRatio !== undefined
    || rhetoricRatio !== undefined
    || metaphorRatio !== undefined
    || signatureRatio !== undefined
    || energyRatio !== undefined
    || particleRatio !== undefined
    || speakRate !== undefined
    || streakLimit !== undefined;

  if (!hasMetrics) return { body, signatureTokens, tinyTokens };

  const profile: PersonaStyleProfile = {
    ...(lengthP50 !== undefined ? { lengthP50 } : {}),
    ...(longRatio !== undefined ? { longRatio } : {}),
    ...(shortRatio !== undefined ? { shortRatio } : {}),
    ...(tinyRatio !== undefined ? { tinyRatio } : {}),
    ...(multiMsgRatio !== undefined ? { multiMsgRatio } : {}),
    ...(rhetoricRatio !== undefined ? { rhetoricRatio } : {}),
    ...(metaphorRatio !== undefined ? { metaphorRatio } : {}),
    ...(signatureRatio !== undefined ? { signatureRatio } : {}),
    ...(energyRatio !== undefined ? { energyRatio } : {}),
    ...(particleRatio !== undefined ? { particleRatio } : {}),
    ...(speakRate !== undefined ? { speakRate } : {}),
    ...(streakLimit !== undefined ? { streakLimit } : {}),
    signatureTokens,
    ...(tinyTokens.length > 0 ? { tinyTokens } : {}),
  };
  return { body, signatureTokens, tinyTokens, profile };
}
