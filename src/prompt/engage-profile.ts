/**
 * 人格量化资产：`prompt/personas/<名>/engage.md` 顶部 frontmatter（单行 `key: value`）→ `PersonaStyleProfile`。
 *
 * 契约（2026-12-20「半描述 + 半量化人格资产」）：
 *  - frontmatter 只有 9 个必填键：`length_p50` / `long_ratio` / `react_ratio` / `ask_ratio` / `chime_ratio` / `riff_ratio` /
 *    `answer_ratio` / `signature_ratio` / `signature_tokens`，以及 5 个正交可选控制键：`tiny_ratio` / `short_ratio` / `multi_msg_ratio` / `rhetoric_ratio` / `metaphor_ratio`。
 *    未知键、缺必填键、坏格式、越界、五个 move ratio 之和偏离 1、`short_ratio + long_ratio > 1`、
 *    缺闭合 `---` 一律抛错拒启（错误带 `sourceLabel`），绝不静默忽略；
 *  - 没有 frontmatter 的 engage.md 向后兼容：正文原样返回、不带 profile（人格差异零硬编码进 src/，全由各人格 frontmatter 驱动）；
 *  - frontmatter 绝不进主鱼 system prompt，也不把原始数字拼进裁判的 `{{engage}}`：剥离后只剩正文给旁听裁判读，
 *    数字只经 `personaStyleProfileOf()` 给滑窗偏差闭环（src/engage-policy/style-drift.ts）、事前风格尾注
 *    （src/egress/style-hint.ts 的招牌词白名单）与离线评测（scripts/style-eval.ts / scripts/style-replay.ts）消费。
 *
 * 本模块零副作用、零文件 IO：只解析字符串，路径与读取由 src/prompt/index.ts 负责。
 */
import { ENGAGE_REPLY_MOVES, type EngageReplyMove } from "../engage-policy/types.ts";

/** 常规闲聊「偏长」阈值（Unicode 码点）：超出即计入 long_ratio 分子。 */
export const LONG_MSG_THRESHOLD_CHARS = 28;
/** 常规闲聊「短句」阈值（Unicode 码点）：不超过即计入 short_ratio 分子。 */
export const SHORT_MSG_THRESHOLD_CHARS = 10;
/** 常规闲聊「极短词/单标点」阈值（Unicode 码点，如「？」「幸会」「散了散了」「我不知道啊」）：不超过即计入 tiny_ratio 分子。 */
export const TINY_MSG_THRESHOLD_CHARS = 5;

/** 五种说话动作倾向的目标占比（与 EngageReplyMove 一一对应，和为 1）。 */
export type PersonaMoveTargets = Readonly<Record<EngageReplyMove, number>>;

/** 一人格的量化风格资产（engage.md frontmatter 解析结果，全部只读）。 */
export interface PersonaStyleProfile {
  /** 常规闲聊字数中位数目标（码点，5..120）。 */
  readonly lengthP50: number;
  /** 超过 `LONG_MSG_THRESHOLD_CHARS` 的常规消息占比目标。 */
  readonly longRatio: number;
  /** 五种 move 的目标占比。 */
  readonly moves: PersonaMoveTargets;
  /** 带招牌口吻的消息占比目标。 */
  readonly signatureRatio: number;
  /** 招牌口吻词（中英文逗号切分、trim、去空、按 `~`/`～` 归一去重；可为空）。 */
  readonly signatureTokens: readonly string[];
  /** 可选：不超过 `TINY_MSG_THRESHOLD_CHARS`（≤5 字）的极短词/脱口反应占比目标（[0, 1]）。 */
  readonly tinyRatio?: number;
  /** 可选：不超过 `SHORT_MSG_THRESHOLD_CHARS`（≤10 字）的短句占比目标（[0, 1]）。 */
  readonly shortRatio?: number;
  /** 可选：单轮拆发多条（`spokeCount >= 2`）轮次占比目标（[0, 1]）。 */
  readonly multiMsgRatio?: number;
  /** 可选：评委修辞/鱼八股占比预算上限（[0, 1]，单向约束）。 */
  readonly rhetoricRatio?: number;
  /** 可选：比喻/打比方/设喻占比预算上限（[0, 1]，单向约束；0 表示首拍起常驻拦截明喻、对仗设喻与套路暗喻）。 */
  readonly metaphorRatio?: number;
}

/** engage.md 解析结果：剥离 frontmatter 后的正文 + 可选招牌口吻词列表。 */
export interface ParsedEngageDoc {
  readonly body: string;
  readonly signatureTokens: readonly string[];
}

/** 五个 move ratio 的键（与 ENGAGE_REPLY_MOVES 同序）。 */
const MOVE_RATIO_KEYS: Readonly<Record<EngageReplyMove, string>> = {
  react: "react_ratio",
  ask: "ask_ratio",
  chime: "chime_ratio",
  riff: "riff_ratio",
  answer: "answer_ratio",
};

/** 合法必填键白名单（顺序即报错提示顺序）。 */
export const ENGAGE_PROFILE_KEYS: readonly string[] = [
  "length_p50",
  "long_ratio",
  ...ENGAGE_REPLY_MOVES.map((move) => MOVE_RATIO_KEYS[move]),
  "signature_ratio",
  "signature_tokens",
];

/** 正交可选控制键白名单（未声明者绝不出现在返回对象上）。 */
export const ENGAGE_PROFILE_OPTIONAL_KEYS: readonly string[] = [
  "tiny_ratio",
  "short_ratio",
  "multi_msg_ratio",
  "rhetoric_ratio",
  "metaphor_ratio",
];

const ALLOWED_KEYS = new Set<string>([...ENGAGE_PROFILE_KEYS, ...ENGAGE_PROFILE_OPTIONAL_KEYS]);
/** 五个 move ratio 之和的容差（两侧对称）。 */
const MOVE_RATIO_SUM_TOLERANCE = 0.011;
const LENGTH_P50_MIN = 5;
const LENGTH_P50_MAX = 120;
export const SIGNATURE_TOKENS_MAX = 12;

/** 非负有限小数（允许前导 0，不允许 `.5` / 负号 / 科学计数 / 十六进制等歧义写法）。 */
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const KEY_VALUE_RE = /^([A-Za-z0-9_]+):\s*(.*)$/;
const TOKEN_SPLIT_RE = /[,，]/;

/** 招牌词匹配归一：全角波浪号归半角、英文不区分大小写（文本与 token 两侧同一规则）。 */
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

function parseSignatureTokens(raw: string, sourceLabel: string): readonly string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(TOKEN_SPLIT_RE)) {
    const token = piece.trim();
    if (token.length === 0) continue;
    const key = normalizeSignatureText(token);
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }
  if (tokens.length > SIGNATURE_TOKENS_MAX) {
    throw new Error(`${sourceLabel} frontmatter 的 signature_tokens 最多 ${SIGNATURE_TOKENS_MAX} 个，收到 ${tokens.length} 个`);
  }
  return tokens;
}

/** 解析 frontmatter 行（已去掉首尾 `---`）：逐行 `key: value`，忽略空行与 `#` 注释，返回完整的 9 键 profile。 */
function parseProfileFrontmatter(lines: readonly string[], firstLineIndex: number, sourceLabel: string): PersonaStyleProfile {
  const raws = new Map<string, string>();
  for (const [offset, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const kv = KEY_VALUE_RE.exec(trimmed);
    if (!kv) {
      throw new Error(`${sourceLabel} frontmatter 第 ${firstLineIndex + offset + 1} 行不是单行 key: value：「${trimmed}」`);
    }
    const [, key, value] = kv as unknown as [string, string, string];
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(
        `${sourceLabel} frontmatter 不认识的键「${key}」（只允许：${[...ENGAGE_PROFILE_KEYS, ...ENGAGE_PROFILE_OPTIONAL_KEYS].join(" / ")}）`,
      );
    }
    if (raws.has(key)) throw new Error(`${sourceLabel} frontmatter 键重复：「${key}」`);
    raws.set(key, value.trim());
  }
  const missing = ENGAGE_PROFILE_KEYS.filter((key) => !raws.has(key));
  if (missing.length > 0) throw new Error(`${sourceLabel} frontmatter 缺少键：${missing.join(" / ")}`);

  const moves = {} as { [K in EngageReplyMove]: number };
  let moveSum = 0;
  for (const move of ENGAGE_REPLY_MOVES) {
    const key = MOVE_RATIO_KEYS[move];
    moves[move] = parseRatio(key, raws.get(key)!, sourceLabel);
    moveSum += moves[move];
  }
  if (moveSum < 1 - MOVE_RATIO_SUM_TOLERANCE || moveSum > 1 + MOVE_RATIO_SUM_TOLERANCE) {
    throw new Error(
      `${sourceLabel} frontmatter 的五个 *_ratio 之和必须约为 1（容差 ±${MOVE_RATIO_SUM_TOLERANCE}），收到 ${moveSum.toFixed(3)}`,
    );
  }
  const longRatio = parseRatio("long_ratio", raws.get("long_ratio")!, sourceLabel);
  const tinyRatio = raws.has("tiny_ratio") ? parseRatio("tiny_ratio", raws.get("tiny_ratio")!, sourceLabel) : undefined;
  const shortRatio = raws.has("short_ratio") ? parseRatio("short_ratio", raws.get("short_ratio")!, sourceLabel) : undefined;
  const multiMsgRatio = raws.has("multi_msg_ratio")
    ? parseRatio("multi_msg_ratio", raws.get("multi_msg_ratio")!, sourceLabel)
    : undefined;
  const rhetoricRatio = raws.has("rhetoric_ratio")
    ? parseRatio("rhetoric_ratio", raws.get("rhetoric_ratio")!, sourceLabel)
    : undefined;
  const metaphorRatio = raws.has("metaphor_ratio")
    ? parseRatio("metaphor_ratio", raws.get("metaphor_ratio")!, sourceLabel)
    : undefined;
  if (tinyRatio !== undefined && tinyRatio + longRatio > 1 + 1e-9) {
    throw new Error(
      `${sourceLabel} frontmatter 的 tiny_ratio（${tinyRatio}）与 long_ratio（${longRatio}）之和不得超过 1`,
    );
  }
  if (shortRatio !== undefined && shortRatio + longRatio > 1 + 1e-9) {
    throw new Error(
      `${sourceLabel} frontmatter 的 short_ratio（${shortRatio}）与 long_ratio（${longRatio}）之和不得超过 1`,
    );
  }
  if (tinyRatio !== undefined && shortRatio !== undefined && tinyRatio > shortRatio + 1e-9) {
    throw new Error(
      `${sourceLabel} frontmatter 的 tiny_ratio（${tinyRatio}）不得大于 short_ratio（${shortRatio}）`,
    );
  }
  return {
    lengthP50: parseLengthP50(raws.get("length_p50")!, sourceLabel),
    longRatio,
    moves,
    signatureRatio: parseRatio("signature_ratio", raws.get("signature_ratio")!, sourceLabel),
    signatureTokens: parseSignatureTokens(raws.get("signature_tokens")!, sourceLabel),
    ...(tinyRatio !== undefined ? { tinyRatio } : {}),
    ...(shortRatio !== undefined ? { shortRatio } : {}),
    ...(multiMsgRatio !== undefined ? { multiMsgRatio } : {}),
    ...(rhetoricRatio !== undefined ? { rhetoricRatio } : {}),
    ...(metaphorRatio !== undefined ? { metaphorRatio } : {}),
  };
}

/**
 * 解析一份 engage.md：
 *  - 顶部 `---` frontmatter（可选）仅提取 `signature_tokens`，宽容忽略其他旧键直至清理完毕；
 *  - 无 frontmatter → `{ body: raw.trim(), signatureTokens: [] }`；
 *  - 空文档、缺闭合 `---`、重复 `signature_tokens`、招牌词超上限或剥离后正文为空一律抛错。
 */
export function parseEngageDoc(raw: string, sourceLabel = "engage.md"): ParsedEngageDoc {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (text.length === 0) throw new Error(`${sourceLabel} 没有正文`);
  const lines = text.split(/\r?\n/);
  if (lines[0]!.trim() !== "---") return { body: text, signatureTokens: [] };

  const closeIdx = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closeIdx === -1) throw new Error(`${sourceLabel} frontmatter 缺少闭合 ---`);
  const body = lines.slice(closeIdx + 1).join("\n").trim();
  if (body.length === 0) throw new Error(`${sourceLabel} 剥离 frontmatter 后没有正文`);

  let rawSignatureTokens: string | undefined;
  for (const line of lines.slice(1, closeIdx)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const kv = KEY_VALUE_RE.exec(trimmed);
    if (!kv) continue;
    const [, key, value] = kv as unknown as [string, string, string];
    if (key !== "signature_tokens") continue;
    if (rawSignatureTokens !== undefined) {
      throw new Error(`${sourceLabel} frontmatter 键重复：「signature_tokens」`);
    }
    rawSignatureTokens = value.trim();
  }
  const signatureTokens = rawSignatureTokens !== undefined ? parseSignatureTokens(rawSignatureTokens, sourceLabel) : [];
  return { body, signatureTokens };
}
