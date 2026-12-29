/**
 * 群聊自由拍节奏（确定性干涸计数，零随机数）：仅群聊未被 @ 的日常聊天轮（非子代理回注 / 非 worker 轮）判定，
 * 私聊、@ 必答轮、回注轮、worker 轮一律不判。
 *
 * 统一策略：把「预期占比 expectedRate」换算成干涸阈值 droughtThresholdOf(expectedRate)，再看尾部连续不达标的
 * 非空气泡条数（原始干涸）是否达到阈值；触发一次后由宿主把对应游标钉到当前出站计数（sentCount），
 * 有效干涸 = min(raw, totalEmitted - lastHintAt)，因此即使模型没听话或潜水，也至少再发满阈值条才可能再提示（绝不连炸）。
 *
 * 三个维度各自独立判定、各自独立推进游标：
 *  - 极短句 short_opener：达标 len <= 5（码点）；热配 shortOpenerProbability；
 *  - 短句 concise_reply：达标 5 < len < 18（码点 6..17，极短句不算短句达标）；热配 conciseReplyProbability；
 *  - 同拍互斥、极短优先：两档同拍均达标时只生效 short_opener，且结算只推进 short 游标。
 * 只有 short_opener 会钉 trigger.shortOpener（say_words 机械拆气泡兼容）；concise_reply 纯正向引导、零硬校验。
 */
import type { RoundKind } from "../tools/types.ts";
import { renderTemplate } from "../prompt/index.ts";

export type FreeSpeakPacingKind = "none" | "short_opener" | "concise_reply";

/** 极短句达标上限（含）：1..5 码点。 */
const SHORT_MAX = 5;
/** 短句达标区间（严格）：> 5 且 < 18，即 6..17 码点。 */
const CONCISE_MIN_EXCLUSIVE = 5;
const CONCISE_MAX_EXCLUSIVE = 18;

/** 各维度上次触发 hint 时的出站计数（ledger.sentCount）；undefined = 从未触发。 */
export interface PacingHintCursors {
  short?: number;
  concise?: number;
  catchphrase?: number;
}

/**
 * 统一干涸阈值：预期占比 → 尾部连续不达标条数阈值。
 *  - 非有限数或 <= 0：undefined（关闭，永不触发）；
 *  - >= 1：0（每拍必触发，保留单测确定性必中语义）；
 *  - (0, 1)：max(0, ceil(1 / rate - 1e-9) - 1)，即 0.1 -> 9、0.2 -> 4、0.25 -> 3、0.3 -> 3、0.5 -> 1。
 */
export function droughtThresholdOf(expectedRate: number): number | undefined {
  if (!Number.isFinite(expectedRate) || expectedRate <= 0) return undefined;
  if (expectedRate >= 1) return 0;
  return Math.max(0, Math.ceil(1 / expectedRate - 1e-9) - 1);
}

/** 有效干涸：从未触发过取原始干涸；触发过则被「触发后新出站条数」封顶。 */
export function effectiveDrought(raw: number, totalEmitted: number, lastHintAt: number | undefined): number {
  return lastHintAt === undefined ? raw : Math.min(raw, Math.max(0, totalEmitted - lastHintAt));
}

const codePoints = (text: string) => [...text.trim()].length;
const nonEmptyTexts = (recentTexts: readonly string[]) => recentTexts.map((text) => text.trim()).filter((text) => text.length > 0);

/** 尾部连续不达标（非空）气泡条数：遇第一条达标即停。 */
function rawDroughtOf(texts: readonly string[], hit: (len: number) => boolean): number {
  let drought = 0;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (hit(codePoints(texts[i]!))) break;
    drought += 1;
  }
  return drought;
}

const isShortLen = (len: number) => len <= SHORT_MAX;
const isConciseLen = (len: number) => len > CONCISE_MIN_EXCLUSIVE && len < CONCISE_MAX_EXCLUSIVE;

export interface FreeSpeakPacingDecision {
  readonly kind: FreeSpeakPacingKind;
  /** 是否属于判定范围（群聊未被 @ 的日常聊天自由拍）；范围外各观测量为 0。 */
  readonly eligible: boolean;
  /** 有效干涸（已按游标封顶）。 */
  readonly shortDrought: number;
  readonly conciseDrought: number;
  readonly shortThreshold: number | undefined;
  readonly conciseThreshold: number | undefined;
  readonly historyCount: number;
}

export function pickFreeSpeakPacingHint(input: {
  readonly isGroup: boolean;
  readonly isSubagentResult: boolean;
  readonly roundKind: RoundKind;
  readonly mentionsBot: boolean;
  readonly shortOpenerProbability: number;
  readonly conciseReplyProbability: number;
  readonly recentTexts: readonly string[];
  readonly totalEmitted: number;
  readonly cursors?: PacingHintCursors;
}): FreeSpeakPacingDecision {
  if (!input.isGroup || input.isSubagentResult || input.roundKind === "worker" || input.mentionsBot) {
    return { kind: "none", eligible: false, shortDrought: 0, conciseDrought: 0, shortThreshold: undefined, conciseThreshold: undefined, historyCount: 0 };
  }
  const texts = nonEmptyTexts(input.recentTexts);
  const shortThreshold = droughtThresholdOf(input.shortOpenerProbability);
  const conciseThreshold = droughtThresholdOf(input.conciseReplyProbability);
  const shortDrought = effectiveDrought(rawDroughtOf(texts, isShortLen), input.totalEmitted, input.cursors?.short);
  const conciseDrought = effectiveDrought(rawDroughtOf(texts, isConciseLen), input.totalEmitted, input.cursors?.concise);
  const base = { kind: "none" as FreeSpeakPacingKind, eligible: true, shortDrought, conciseDrought, shortThreshold, conciseThreshold, historyCount: texts.length };
  const shortHit = shortThreshold !== undefined && shortDrought >= shortThreshold;
  const conciseHit = conciseThreshold !== undefined && conciseDrought >= conciseThreshold;
  if (shortHit) return { ...base, kind: "short_opener" };
  if (conciseHit) return { ...base, kind: "concise_reply" };
  return base;
}

/** 口癖连发上限缺省：尾部连续 5 条出站带口癖才压制。 */
export const DEFAULT_CATCHPHRASE_MAX_STREAK = 5;
const normCatchphrase = (s: string) => s.replace(/～/g, "~").toLowerCase();

/** 与 scripts/style-eval.ts hitSignatureTokens 同口径：全角波浪归一为半角、小写后做子串匹配。 */
export function hasCatchphraseToken(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normCatchphrase(text);
  return tokens.some((t) => { const n = normCatchphrase(t); return n.length > 0 && haystack.includes(n); });
}

/** 非空出站条数 n 与尾部连续带口癖条数 streak（遇第一条未命中即停）。 */
export function observeCatchphraseStreak(recentTexts: readonly string[], tokens: readonly string[]): { n: number; streak: number } {
  const texts = nonEmptyTexts(recentTexts);
  let streak = 0;
  for (let i = texts.length - 1; i >= 0 && hasCatchphraseToken(texts[i]!, tokens); i -= 1) streak += 1;
  return { n: texts.length, streak };
}

export interface CatchphraseSuppressDecision {
  readonly suppressed: boolean;
  readonly eligible: boolean;
  /** 尾部连续带口癖条数（原始值，供观测日志）。 */
  readonly streak: number;
  /** 有效连发（已按游标封顶）。 */
  readonly effStreak: number;
  readonly historyCount: number;
  readonly maxStreak: number;
}

/**
 * 口癖负向控制（与长短句正交、独立推进 catchphrase 游标）：仅群聊未被 @ 的日常自由拍、且当前人格声明了口癖表时判定；
 * maxStreak <= 0 关闭；否则有效连发 >= maxStreak 才压制。压制一次后游标钉到当前出站计数，
 * 即使模型没听话继续带口癖，也至少再发满 maxStreak 条才会再次压制（绝不连炸）。
 */
export function pickCatchphraseSuppressHint(input: {
  readonly isGroup: boolean;
  readonly isSubagentResult: boolean;
  readonly roundKind: RoundKind;
  readonly mentionsBot: boolean;
  readonly maxStreak: number;
  readonly catchphrases: readonly string[];
  readonly recentTexts: readonly string[];
  readonly totalEmitted: number;
  readonly cursors?: PacingHintCursors;
}): CatchphraseSuppressDecision {
  const { catchphrases } = input;
  if (!input.isGroup || input.isSubagentResult || input.roundKind === "worker" || input.mentionsBot || catchphrases.length === 0) {
    return { suppressed: false, eligible: false, streak: 0, effStreak: 0, historyCount: 0, maxStreak: input.maxStreak };
  }
  const { n, streak } = observeCatchphraseStreak(input.recentTexts, catchphrases);
  const effStreak = effectiveDrought(streak, input.totalEmitted, input.cursors?.catchphrase);
  const suppressed = input.maxStreak > 0 && effStreak >= input.maxStreak;
  return { suppressed, eligible: true, streak, effStreak, historyCount: n, maxStreak: input.maxStreak };
}

/**
 * Router 侧发言层近况信号（群聊自由拍始终调用）：把机械节奏 / 口癖决策翻译成给 Router 的温和近况行，
 * 由 Router 融进 directive 转递发言层；宿主绝不向 Speaker 直注固定机械提示。空串一律过滤。
 */
export function formatRouterStyleSignals(input: {
  readonly pacing: FreeSpeakPacingDecision;
  readonly catchphrase: CatchphraseSuppressDecision;
  readonly catchphrases: readonly string[];
  readonly messages: Readonly<Record<string, string>>;
}): string[] {
  const { pacing, catchphrase, catchphrases, messages } = input;
  const lines: string[] = [];
  if (pacing.kind === "short_opener") lines.push(messages["router_style_signal_short_opener"] ?? "");
  if (pacing.kind === "concise_reply") lines.push(messages["router_style_signal_concise_reply"] ?? "");
  if (catchphrase.suppressed) {
    lines.push(renderTemplate(messages["router_style_signal_catchphrase"], { tokens: catchphrases.map((t) => `「${t}」`).join("、") }));
  }
  return lines.filter((line) => line.trim().length > 0);
}
