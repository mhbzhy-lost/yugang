/**
 * 群聊自由拍节奏抽签（短话直给）：仅群聊未被 @ 的日常聊天轮（非子代理回注 / 非 worker 轮）抽签，
 * 私聊、@ 必答轮、回注轮、worker 轮一律不抽。用**同一次**随机数按 shortOpenerProbability → conciseReplyProbability
 * 顺序切成互斥区间，保证一轮至多注入一条节奏提示（缺省 0.2 + 0.25 = 20% 极短词起手 / 25% 十来个字 / 55% 自由发挥）。
 * 只有 short_opener 会钉 trigger.shortOpener（say_words 机械拆气泡兼容）；concise_reply 纯正向引导、零硬校验。
 * 概率先经 effectivePacingProbabilities 按最近真实出站句长做**温和**赤字纠偏（死区 + 0.5 增益 + 总干预上限），
 * 再由宿主按会话做 1 拍防连推冷却，避免把模型来回拉长拉短。
 */
import type { RoundKind } from "../tools/types.ts";
import { renderTemplate } from "../prompt/index.ts";

export type FreeSpeakPacingKind = "none" | "short_opener" | "concise_reply" | "cooldown";

/** 参与句长统计的最近出站气泡条数（账本 recent 容量 200，远大于此）。 */
export const PACING_HISTORY_WINDOW = 8;
/** 死区：|基准 - 实测| <= 0.05 视为健康区间，保持基准不抖动。 */
export const PACING_DEADBAND = 0.05;
/** 温和增益：只补赤字的一半，防过冲震荡。 */
export const PACING_GAIN = 0.5;
/** 单档上限 min(0.45, 基准 × 1.5)；总干预上限 max(0.55, min(0.9, 两档基准和))。 */
const SINGLE_CEIL = 0.45;
const SINGLE_FACTOR = 1.5;
const TOTAL_CAP_MIN = 0.55;
const TOTAL_CAP_MAX = 0.9;
const SHORT_MAX = 5;
const CONCISE_MIN = 6;
const CONCISE_MAX = 18;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 最近 W 条真实出站气泡的句长观测：极短（<= 5 字）与中短句（6..18 字）占比；空串不计。 */
export function observePacingHistory(recentTexts: readonly string[]): { n: number; obsShort: number; obsConcise: number } {
  const texts = recentTexts.slice(-PACING_HISTORY_WINDOW).map((text) => text.trim()).filter((text) => text.length > 0);
  let obsShort = 0;
  let obsConcise = 0;
  for (const text of texts) {
    const len = [...text].length;
    if (len <= SHORT_MAX) obsShort += 1;
    else if (len >= CONCISE_MIN && len <= CONCISE_MAX) obsConcise += 1;
  }
  return { n: texts.length, obsShort: texts.length === 0 ? 0 : obsShort / texts.length, obsConcise: texts.length === 0 ? 0 : obsConcise / texts.length };
}

/**
 * 温和阻尼后的有效概率：
 *  - 热配 0 彻底关闭（恒 0）；热配 1 必中（恒 1，不受历史与总上限影响，供单测确定性必中）；
 *  - 无历史（或历史全为空串）直接用基准；死区内保持基准；否则补赤字的 GAIN 倍，单档封顶 min(0.45, 基准 × 1.5)；
 *  - 两档均在 (0, 1) 内且之和超过总干预上限时等比缩放。
 */
export function effectivePacingProbabilities(
  baseShort: number,
  baseConcise: number,
  recentTexts: readonly string[],
): { short: number; concise: number; obsShort: number; obsConcise: number } {
  const { n, obsShort, obsConcise } = observePacingHistory(recentTexts);
  const pinned = (base: number) => (base <= 0 ? 0 : base >= 1 ? 1 : undefined);
  const shortPinned = pinned(baseShort);
  const concisePinned = pinned(baseConcise);
  if (shortPinned !== undefined && concisePinned !== undefined) return { short: shortPinned, concise: concisePinned, obsShort, obsConcise };
  if (shortPinned === 1 || concisePinned === 1) {
    return { short: shortPinned === 1 ? 1 : 0, concise: shortPinned === 1 ? 0 : 1, obsShort, obsConcise };
  }
  const adjust = (base: number, obs: number) => {
    if (Math.abs(base - obs) <= PACING_DEADBAND + 1e-9) return base;
    return clamp(base + PACING_GAIN * (base - obs), 0, Math.min(SINGLE_CEIL, base * SINGLE_FACTOR));
  };
  const shortBase = shortPinned === undefined ? baseShort : 0;
  const conciseBase = concisePinned === undefined ? baseConcise : 0;
  if (n === 0) return { short: shortBase, concise: conciseBase, obsShort, obsConcise };
  let short = adjust(shortBase, obsShort);
  let concise = adjust(conciseBase, obsConcise);
  const totalCap = Math.max(TOTAL_CAP_MIN, Math.min(TOTAL_CAP_MAX, baseShort + baseConcise));
  if (short + concise > totalCap) {
    const scale = totalCap / (short + concise);
    short *= scale;
    concise *= scale;
  }
  return { short, concise, obsShort, obsConcise };
}

export interface FreeSpeakPacingDecision {
  readonly kind: FreeSpeakPacingKind;
  readonly hints: readonly string[];
  /** 是否属于抽签范围（群聊未被 @ 的日常聊天自由拍）；范围外各观测量为 0。 */
  readonly eligible: boolean;
  readonly effShort: number;
  readonly effConcise: number;
  readonly obsShort: number;
  readonly obsConcise: number;
  readonly historyCount: number;
}

/**
 * 同拍单次抽签：cooledDown = 上一自由拍刚注入过节奏引导，此时（两档基准均 < 1）本拍直接 cooldown 跳过，
 * 保证绝不连续两拍轰炸节奏指令；任一档基准 >= 1 视为确定性必中，不受冷却阻塞。
 */
export function pickFreeSpeakPacingHint(
  isGroup: boolean,
  isSubagentResult: boolean,
  roundKind: RoundKind,
  mentionsBot: boolean,
  shortOpenerProb: number,
  conciseReplyProb: number,
  recentTexts: readonly string[],
  cooledDown: boolean,
  random: (() => number) | undefined,
  messages: Readonly<Record<string, string>>,
): FreeSpeakPacingDecision {
  if (!isGroup || isSubagentResult || roundKind === "worker" || mentionsBot) {
    return { kind: "none", hints: [], eligible: false, effShort: 0, effConcise: 0, obsShort: 0, obsConcise: 0, historyCount: 0 };
  }
  const eff = effectivePacingProbabilities(shortOpenerProb, conciseReplyProb, recentTexts);
  const base = { kind: "none" as FreeSpeakPacingKind, hints: [] as string[], eligible: true, effShort: eff.short, effConcise: eff.concise, obsShort: eff.obsShort, obsConcise: eff.obsConcise, historyCount: Math.min(recentTexts.length, PACING_HISTORY_WINDOW) };
  if (cooledDown && shortOpenerProb < 1 && conciseReplyProb < 1) return { ...base, kind: "cooldown" };
  const r = (random ?? Math.random)();
  if (eff.short > 0 && r < eff.short) {
    const line = messages["round_short_opener_hint"];
    return { ...base, kind: "short_opener", hints: line ? [line] : [] };
  }
  if (eff.concise > 0 && r < eff.short + eff.concise) {
    const line = messages["round_concise_reply_hint"];
    return { ...base, kind: "concise_reply", hints: line ? [line] : [] };
  }
  return base;
}

/** 节奏引导是否算「刚推过」：只有真正注入了提示的拍才进入 1 拍冷却。 */
export function isPacingGuided(kind: FreeSpeakPacingKind): boolean {
  return kind === "short_opener" || kind === "concise_reply";
}

/** 口癖连发上限缺省：尾部连续 3 条出站带口癖才压制。 */
export const DEFAULT_CATCHPHRASE_MAX_STREAK = 3;
const normCatchphrase = (s: string) => s.replace(/～/g, "~").toLowerCase();

/** 与 scripts/style-eval.ts hitSignatureTokens 同口径：全角波浪归一为半角、小写后做子串匹配。 */
export function hasCatchphraseToken(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normCatchphrase(text);
  return tokens.some((t) => { const n = normCatchphrase(t); return n.length > 0 && haystack.includes(n); });
}

/** 非空出站条数 n 与尾部连续带口癖条数 streak（遇第一条未命中即停）。 */
export function observeCatchphraseStreak(recentTexts: readonly string[], tokens: readonly string[]): { n: number; streak: number } {
  const texts = recentTexts.map((text) => text.trim()).filter((text) => text.length > 0);
  let streak = 0;
  for (let i = texts.length - 1; i >= 0 && hasCatchphraseToken(texts[i]!, tokens); i -= 1) streak += 1;
  return { n: texts.length, streak };
}

export interface CatchphraseSuppressDecision {
  readonly suppressed: boolean;
  readonly eligible: boolean;
  readonly hints: readonly string[];
  readonly streak: number;
  readonly historyCount: number;
  readonly maxStreak: number;
}

/**
 * 口癖负向控制：仅群聊未被 @ 的日常自由拍、且当前人格声明了口癖表时判定；确定性超标红线（零随机数）：
 * maxStreak <= 0 关闭；否则尾部连续 streak >= maxStreak 才压制（任一拍不带口癖 streak 立刻归 0，天然自复位）。
 */
export function pickCatchphraseSuppressHint(input: {
  isGroup: boolean;
  isSubagentResult: boolean;
  roundKind: RoundKind;
  mentionsBot: boolean;
  maxStreak: number;
  catchphrases: readonly string[];
  recentTexts: readonly string[];
  messages: Readonly<Record<string, string>>;
}): CatchphraseSuppressDecision {
  const { catchphrases } = input;
  if (!input.isGroup || input.isSubagentResult || input.roundKind === "worker" || input.mentionsBot || catchphrases.length === 0) {
    return { suppressed: false, eligible: false, hints: [], streak: 0, historyCount: 0, maxStreak: input.maxStreak };
  }
  const { n, streak } = observeCatchphraseStreak(input.recentTexts, catchphrases);
  const suppressed = input.maxStreak > 0 && streak >= input.maxStreak;
  const hints = suppressed ? [renderTemplate(input.messages["round_catchphrase_suppress_hint"], { tokens: catchphrases.map((t) => `「${t}」`).join("、") })] : [];
  return { suppressed, eligible: true, hints, streak, historyCount: n, maxStreak: input.maxStreak };
}

/**
 * Router 侧发言层近况信号（热配 routerReplyHint=true 的自由拍改道用）：把机械节奏 / 口癖决策翻译成给 Router 的
 * 温和近况行，由 Router 融进 hint 转递发言层，宿主不再向 Speaker 直注固定机械提示。空串一律过滤。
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
