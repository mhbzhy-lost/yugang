/**
 * 人格二维原声样板库：`prompt/personas/<名>/examples.md`（纯 Markdown）→ `PersonaVoiceMatrix`。
 *
 * 结构：
 *  - 二级标题 `## <tier> · <move>`（亦接受 `/`、`×`、`-` 分隔），其中 `tier ∈ [micro, single, burst, warm]`、
 *    `move ∈ ENGAGE_REPLY_MOVES`；
 *  - 标题下每条 `- ` / `* ` 列表项为一条原声例句；`burst` 用 `→` 或 `->` 拆成 `2..3` 条短气泡；
 *  - 启动期强校验（无 frontmatter、无重复/空小节、无零条目、无伪造宿主标签、字数与气泡段数不越界），
 *    任何非法格式一律抛错并带 `sourceLabel`。
 *
 * 绝不拼入主鱼任何 system section；仅在自由拍放行时由 `pickVoiceExamples` 轮换抽取 ≤2 条拼入当轮 user 尾注。
 */
export const ENGAGE_REPLY_MOVES = ["react", "ask", "chime", "riff", "answer"] as const;
export type EngageReplyMove = (typeof ENGAGE_REPLY_MOVES)[number];
import { LONG_MSG_THRESHOLD_CHARS, SHORT_MSG_THRESHOLD_CHARS, TINY_MSG_THRESHOLD_CHARS } from "./engage-profile.ts";

export const VOICE_LENGTH_TIERS = ["tiny", "micro", "single", "burst", "warm"] as const;
export type VoiceLengthTier = (typeof VOICE_LENGTH_TIERS)[number];

export interface PersonaVoiceExample {
  readonly tier: VoiceLengthTier;
  readonly move: EngageReplyMove;
  readonly raw: string;
  readonly bubbles: readonly string[];
}

export interface PersonaVoiceMatrix {
  readonly entries: readonly PersonaVoiceExample[];
  readonly byTierMove: Readonly<Record<string, readonly PersonaVoiceExample[]>>;
  readonly byTier: Readonly<Record<VoiceLengthTier, readonly PersonaVoiceExample[]>>;
}

export interface PickedVoiceExamples {
  readonly formatted: readonly string[];
  readonly forbidBubbles: readonly string[];
  readonly raws: readonly string[];
}

const TIER_SET = new Set<string>(VOICE_LENGTH_TIERS);
const MOVE_SET = new Set<string>(ENGAGE_REPLY_MOVES);

const SECTION_RE = /^##\s*([a-z]+)\s*(?:·|\/|×|-)\s*([a-z]+)\s*$/i;
const ITEM_RE = /^[-*]\s+(.+)$/;
const BUBBLE_SPLIT_RE = /\s*(?:→|->)\s*/u;
const HAS_ARROW_RE = /(?:→|->)/u;
const COMMENT_RE = /^<!--.*-->$/;
const FAKE_HOST_TAG_RE =
  /(?:\[(?:群聊旁听状态|人设参考|记忆参考|热梗参考|身份锚点|本轮要求|子代理回执|在途任务|主动交流机会|图片|视频|转发合集|引用原文|m:\d))/u;

const SINGLE_MIN_CHARS = 6;
const WARM_MIN_CHARS = 20;
const WARM_MAX_CHARS = 120;
const BURST_MIN_BUBBLES = 2;
const BURST_MAX_BUBBLES = 3;

function codePointLen(text: string): number {
  return [...text].length;
}

/** 仅当整段被一对完整的 `「...」` 包裹（中间不会提前闭合）时脱壳，避免误拆 `「甲」→「乙」`。 */
function stripOuterCornerQuotes(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("「") || !trimmed.endsWith("」")) return trimmed;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "「") depth++;
    else if (ch === "」") {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) return trimmed;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : trimmed;
}

function validateBubbleLength(
  tier: VoiceLengthTier,
  bubbles: readonly string[],
  sourceLabel: string,
  lineNo: number,
  raw: string,
): void {
  if (tier === "burst") {
    if (!HAS_ARROW_RE.test(raw) || bubbles.length < BURST_MIN_BUBBLES || bubbles.length > BURST_MAX_BUBBLES) {
      throw new Error(
        `${sourceLabel}:${lineNo} burst 例句必须用 → 拆成 ${BURST_MIN_BUBBLES}..${BURST_MAX_BUBBLES} 条气泡：「${raw}」`,
      );
    }
    for (const bubble of bubbles) {
      const len = codePointLen(bubble);
      if (len < 1 || len > LONG_MSG_THRESHOLD_CHARS) {
        throw new Error(
          `${sourceLabel}:${lineNo} burst 单条气泡长度必须在 1..${LONG_MSG_THRESHOLD_CHARS} 字，收到 ${len} 字：「${bubble}」`,
        );
      }
    }
    return;
  }

  if (HAS_ARROW_RE.test(raw)) {
    throw new Error(`${sourceLabel}:${lineNo} ${tier} 例句不得包含 → 拆条：「${raw}」`);
  }
  const len = codePointLen(bubbles[0] ?? "");
  const [min, max] =
    tier === "tiny"
      ? [1, TINY_MSG_THRESHOLD_CHARS]
      : tier === "micro"
        ? [1, SHORT_MSG_THRESHOLD_CHARS]
        : tier === "single"
          ? [SINGLE_MIN_CHARS, LONG_MSG_THRESHOLD_CHARS]
          : [WARM_MIN_CHARS, WARM_MAX_CHARS];
  if (len < min || len > max) {
    throw new Error(
      `${sourceLabel}:${lineNo} ${tier} 例句长度必须在 ${min}..${max} 字，收到 ${len} 字：「${bubbles[0] ?? ""}」`,
    );
  }
}

export function parsePersonaExamples(raw: string, sourceLabel: string): PersonaVoiceMatrix {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  const firstNonEmpty = lines.find((line) => line.trim().length > 0)?.trim();
  if (firstNonEmpty === undefined) {
    throw new Error(`${sourceLabel} 没有原声例句`);
  }
  if (firstNonEmpty === "---") {
    throw new Error(`${sourceLabel} 不得包含 frontmatter（examples.md 只放纯 Markdown 列表）`);
  }

  const entries: PersonaVoiceExample[] = [];
  const byTierMove: Record<string, PersonaVoiceExample[]> = {};
  const byTier: Record<VoiceLengthTier, PersonaVoiceExample[]> = {
    tiny: [],
    micro: [],
    single: [],
    burst: [],
    warm: [],
  };
  const seenSections = new Set<string>();

  let currentTier: VoiceLengthTier | undefined;
  let currentMove: EngageReplyMove | undefined;
  let currentKey: string | undefined;
  let currentLine = 0;
  let currentCount = 0;

  const closeSection = (): void => {
    if (currentKey !== undefined && currentCount === 0) {
      throw new Error(`${sourceLabel}:${currentLine} 小节「${currentTier} · ${currentMove}」为空`);
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = lines[idx]!.trim();
    if (trimmed.length === 0 || COMMENT_RE.test(trimmed)) continue;
    if (/^#\s+/.test(trimmed)) continue;

    if (trimmed.startsWith("##")) {
      closeSection();
      const match = SECTION_RE.exec(trimmed);
      if (!match) {
        throw new Error(`${sourceLabel}:${lineNo} 无效的二维小节标题：「${trimmed}」`);
      }
      const tier = match[1]!.toLowerCase();
      const move = match[2]!.toLowerCase();
      if (!TIER_SET.has(tier)) {
        throw new Error(`${sourceLabel}:${lineNo} 未知的长度档位「${tier}」（允许：${VOICE_LENGTH_TIERS.join(" / ")}）`);
      }
      if (!MOVE_SET.has(move)) {
        throw new Error(`${sourceLabel}:${lineNo} 未知的动作类型「${move}」（允许：${ENGAGE_REPLY_MOVES.join(" / ")}）`);
      }
      const key = `${tier}:${move}`;
      if (seenSections.has(key)) {
        throw new Error(`${sourceLabel}:${lineNo} 重复的小节「${tier} · ${move}」`);
      }
      seenSections.add(key);
      currentTier = tier as VoiceLengthTier;
      currentMove = move as EngageReplyMove;
      currentKey = key;
      currentLine = lineNo;
      currentCount = 0;
      byTierMove[key] = [];
      continue;
    }

    if (currentTier === undefined || currentMove === undefined || currentKey === undefined) {
      throw new Error(`${sourceLabel}:${lineNo} 首个 ## 小节前出现非标题内容：「${trimmed}」`);
    }
    const item = ITEM_RE.exec(trimmed);
    if (!item) {
      throw new Error(`${sourceLabel}:${lineNo} 小节内只允许 - / * 列表项：「${trimmed}」`);
    }
    const content = item[1]!.trim();
    if (FAKE_HOST_TAG_RE.test(content)) {
      throw new Error(`${sourceLabel}:${lineNo} 例句不得包含伪造宿主标签：「${content}」`);
    }

    const strippedWhole = stripOuterCornerQuotes(content);
    const bubbles =
      currentTier === "burst"
        ? strippedWhole.split(BUBBLE_SPLIT_RE).map((part) => stripOuterCornerQuotes(part))
        : [strippedWhole];
    if (bubbles.some((b) => b.length === 0)) {
      throw new Error(`${sourceLabel}:${lineNo} 例句存在空气泡：「${content}」`);
    }
    validateBubbleLength(currentTier, bubbles, sourceLabel, lineNo, content);

    const entry: PersonaVoiceExample = {
      tier: currentTier,
      move: currentMove,
      raw: content,
      bubbles,
    };
    entries.push(entry);
    byTierMove[currentKey]!.push(entry);
    byTier[currentTier].push(entry);
    currentCount++;
  }

  closeSection();
  if (entries.length === 0) {
    throw new Error(`${sourceLabel} 没有任何原声例句`);
  }
  return { entries, byTierMove, byTier };
}

/**
 * 从二维矩阵按 `(tier, move)` 轮换抽取原声微句：
 *  1. 精确命中 `(tier, move)` 优先；该格缺失时仅在同一 `tier` 内回退，绝不跨档；
 *  2. 优先跳过 `exclude` 中已用过的 `raw`；若该候选池全部用尽则自动回绕，永不返回空；
 *  3. 返回适合尾注展示的 `formatted`、防照抄的去重 `forbidBubbles` 与记入去重环的 `raws`。
 */
export function pickVoiceExamples(
  matrix: PersonaVoiceMatrix | undefined,
  tier: VoiceLengthTier,
  move: EngageReplyMove | undefined,
  options?: { readonly exclude?: ReadonlySet<string>; readonly max?: number },
): PickedVoiceExamples {
  const max = Math.max(0, options?.max ?? 2);
  if (!matrix || matrix.entries.length === 0 || max === 0) {
    return { formatted: [], forbidBubbles: [], raws: [] };
  }
  const exact = move !== undefined ? (matrix.byTierMove[`${tier}:${move}`] ?? []) : [];
  const pool = exact.length > 0 ? exact : (matrix.byTier[tier] ?? []);
  if (pool.length === 0) {
    return { formatted: [], forbidBubbles: [], raws: [] };
  }

  const exclude = options?.exclude;
  const unused = exclude && exclude.size > 0 ? pool.filter((entry) => !exclude.has(entry.raw)) : pool;
  const chosen = (unused.length > 0 ? unused : pool).slice(0, max);

  const formatted: string[] = [];
  const forbidSet = new Set<string>();
  const raws: string[] = [];
  for (const entry of chosen) {
    formatted.push(entry.bubbles.map((b) => `「${b}」`).join(" → "));
    raws.push(entry.raw);
    for (const bubble of entry.bubbles) forbidSet.add(bubble);
  }
  return { formatted, forbidBubbles: [...forbidSet], raws };
}
