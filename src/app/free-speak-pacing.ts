/**
 * 群聊自由拍自适应风格软纠偏检测内核（零随机数、纯确定性函数）：
 *  - 篇幅/结构维：去 URL 后统计自由拍单分句短泡 EMA、连续多分句打断与极短反应缺口标注（@ 必答与定时轮不污染）；
 *  - 口癖浓度维：全量文本统计 frontmatter catchphrases 的 EMA + 滞回 + 连发底线；
 *  - 动态 N-gram 维：零配置抓取高频起手叹词与语气句尾（防误杀正常主语与裸问号，带游标后鲜度检查）；
 *  - 水位自适应：按 lastPromptTokens 分低/中/高三档平滑调节灵敏度，高水位支持多模态分流提示。
 */
import type { LedgerEntry } from "../egress/ledger.ts";
import type { ResolvedStylePacing } from "../fish-config-style-pacing.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { RoundKind } from "../tools/types.ts";

export type WatermarkBand = "low" | "mid" | "high";
export type AdaptiveBrevityKind = "none" | "single_clause_deficit";

/** 极短句达标上限（含）：1..5 码点。 */
const SHORT_MAX = 5;
/** 单分句短泡码点上限（含）。 */
const SINGLE_CLAUSE_MAX = 16;
/** 有效分句最小码点数（过滤单字残片）。 */
const CLAUSE_MIN_CODEPOINTS = 2;
/** 算法固定常量（EMA 系数、滑窗、长句门槛、多模态分流连串门槛）。 */
export const SHORT_CLAUSE_ALPHA = 0.25;
export const CP_ALPHA = 0.28;
export const EMA_WINDOW = 12;
export const MIN_CASUAL_SAMPLES = 2;
/** 口癖浓度 EMA 最小样本数：避免重启/换页首拍仅 1 次口癖因首样本未零稀释直接误触发压制（连发仍由 streakHit 即时兜底）。 */
export const MIN_CP_SAMPLES = 5;
/** 连续 ≥2 拍非单分句短泡即触发快通道脉冲（保留静态基线自由度，只靠间歇单拍脉冲拉出长短参差）。 */
export const MULTI_CLAUSE_STREAK_TRIGGER = 2;
/** 连续 ≥2 条无极短泡（≤5 字）且极短 EMA 低于预期时，亦触发篇幅脉冲，避免 10–16 字中庸句清零计数器导致 IQR 塌缩。 */
export const TINY_MISS_STREAK_TRIGGER = 2;
export const LONG_LEN_THRESHOLD = 28;
export const MODALITY_TEXT_RUN = 6;
export const MODALITY_TEXT_MIN_LEN = 20;

const URL_RE = /https?:\/\/\S+/gi;
const CLAUSE_SPLIT_RE = /[，,；;。！？!?…—\n]+/;
const START_NGRAM_RE = /^([\u4e00-\u9fa5A-Za-z0-9]{1,3})[，,、！？!?…]/;
const END_MOOD_RE = /([\u4e00-\u9fa5A-Za-z0-9])([吗嘛啦呢哦呀吧啊呗呐喵♪～♡])([？?！!～♪♡])?$/;
const TRAILING_QUOTE_RE = /["'”’」』\s]+$/;
const LOW_WATERMARK_MAX = 8_000;
const HIGH_WATERMARK_MIN = 15_000;

/** 每群自适应风格状态（冷却游标 + 滞回武装态）。 */
export interface StylePacingState {
  singleClause?: number;
  catchphrase?: number;
  ngram?: number;
  /** N-gram 鲜度基线（钉在结算拍的轮前 totalEmitted，与轮后冷却游标 ngram 解耦，使当轮违抗气泡仍落入鲜度窗且 cooldown=0 生效）。 */
  ngramFreshFrom?: number;
  modality?: number;
  singleClauseArmed?: boolean;
  cpArmed?: boolean;
}

export interface HotNgramReport {
  readonly startToken?: string;
  readonly endToken?: string;
  readonly windowCount: number;
}

export interface AdaptiveStyleSignals {
  readonly eligible: boolean;
  readonly watermarkBand: WatermarkBand;
  readonly watermarkGain: number;
  readonly brevityKind: AdaptiveBrevityKind;
  readonly shortClauseEma: number;
  readonly longEma: number;
  /** 尾部连续非单分句短泡的自由拍条数。 */
  readonly multiClauseStreak: number;
  /** 自由拍窗口极短气泡 EMA（系数同 SHORT_CLAUSE_ALPHA）。 */
  readonly tinyEma: number;
  /** 极短反应缺口标注：预期占比 > 0 且近期极短 EMA 低于预期时为 true。 */
  readonly needsTiny: boolean;
  readonly nextSingleClauseArmed: boolean;
  readonly cpSuppressed: boolean;
  readonly cpEma: number;
  readonly cpStreak: number;
  readonly nextCpArmed: boolean;
  readonly hotNgrams: HotNgramReport;
  readonly modalityHint: boolean;
  readonly casualCount: number;
  readonly totalCount: number;
  /** 本拍预判时的累计非空出站基线（供轮末结算 ngramFreshFrom 解耦当轮违抗气泡与轮后冷却）。 */
  readonly totalEmittedAtPlan: number;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const codePoints = (text: string): number => [...text.trim()].length;
const nonEmptyTexts = (recentTexts: readonly string[]): string[] =>
  recentTexts.map((text) => text.trim()).filter((text) => text.length > 0);

/** 剥离文本中的 http(s) URL 并收拢首尾空白，避免分享链接撑爆字数与污染句尾。 */
export function stripUrls(text: string): string {
  return text.replace(URL_RE, " ").replace(/\s+/g, " ").trim();
}

/** 极短口语反应判定：去 URL 后 1..5 码点。 */
export function isTinyBubble(text: string): boolean {
  const len = codePoints(stripUrls(text));
  return len > 0 && len <= SHORT_MAX;
}

/** 单分句短泡判定：去 URL 后 ≤16 码点且有效分句（≥2 码点）恰好 1 段。 */
export function isSingleShortClause(text: string): boolean {
  const cleaned = stripUrls(text);
  const len = codePoints(cleaned);
  if (len === 0 || len > SINGLE_CLAUSE_MAX) return false;
  const clauses = cleaned
    .split(CLAUSE_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => codePoints(part) >= CLAUSE_MIN_CODEPOINTS);
  return clauses.length === 1;
}

/** 指数移动平均（从首样本起算，不零稀释）。 */
export function computeEma(flags: readonly number[], alpha: number): number {
  if (flags.length === 0) return 0;
  let ema = flags[0]!;
  for (let i = 1; i < flags.length; i += 1) {
    ema = alpha * flags[i]! + (1 - alpha) * ema;
  }
  return ema;
}

/** 上下文水位自适应增益：<8k（含换页清零 0）宽松（0.85），8k–15k 基准（1.0），>15k 收紧（1.15）；缺省或负数回落 mid。 */
export function watermarkGainOf(
  promptTokens: number | undefined,
  enabled: boolean,
): { band: WatermarkBand; gain: number } {
  if (!enabled || promptTokens === undefined || !Number.isFinite(promptTokens) || promptTokens < 0) {
    return { band: "mid", gain: 1 };
  }
  if (promptTokens < LOW_WATERMARK_MAX) return { band: "low", gain: 0.85 };
  if (promptTokens > HIGH_WATERMARK_MIN) return { band: "high", gain: 1.15 };
  return { band: "mid", gain: 1 };
}

/** 尾部连续未命中条数（遇第一条命中即停）。 */
function tailMissStreak(texts: readonly string[], hit: (text: string) => boolean): number {
  let streak = 0;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (hit(texts[i]!)) break;
    streak += 1;
  }
  return streak;
}

/** 口癖连发上限缺省：尾部连续 5 条出站带口癖才压制。 */
export const DEFAULT_CATCHPHRASE_MAX_STREAK = 5;
const normCatchphrase = (s: string): string => s.replace(/～/g, "~").toLowerCase();

/** 与 scripts/style-eval.ts hitSignatureTokens 同口径：全角波浪归一为半角、小写后做子串匹配。 */
export function hasCatchphraseToken(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normCatchphrase(text);
  return tokens.some((t) => {
    const n = normCatchphrase(t);
    return n.length > 0 && haystack.includes(n);
  });
}

/** 非空出站条数 n 与尾部连续带口癖条数 streak（遇第一条未命中即停）。 */
export function observeCatchphraseStreak(
  recentTexts: readonly string[],
  tokens: readonly string[],
): { n: number; streak: number } {
  const texts = nonEmptyTexts(recentTexts);
  let streak = 0;
  for (let i = texts.length - 1; i >= 0 && hasCatchphraseToken(texts[i]!, tokens); i -= 1) streak += 1;
  return { n: texts.length, streak };
}

function extractStartToken(cleaned: string): string | undefined {
  const m = START_NGRAM_RE.exec(cleaned);
  return m ? m[1] : undefined;
}

function extractEndToken(cleaned: string): string | undefined {
  const trimmed = cleaned.replace(TRAILING_QUOTE_RE, "");
  const m = END_MOOD_RE.exec(trimmed);
  if (!m) return undefined;
  return m[3] ? `${m[2]}${m[3]}` : `${m[1]}${m[2]}`;
}

function pickHottestToken(
  tokens: readonly (string | undefined)[],
  freshRelStart: number,
): string | undefined {
  const counts = new Map<string, { count: number; lastIdx: number; hasFresh: boolean }>();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    const rec = counts.get(tok) ?? { count: 0, lastIdx: -1, hasFresh: false };
    rec.count += 1;
    rec.lastIdx = i;
    if (i >= freshRelStart) rec.hasFresh = true;
    counts.set(tok, rec);
  }
  const tailIdx = tokens.length - 1;
  const tailTok = tailIdx >= 0 ? tokens[tailIdx] : undefined;
  const adjacentTailHot =
    tailIdx >= 1 &&
    tailTok !== undefined &&
    tokens[tailIdx - 1] === tailTok &&
    tailIdx >= freshRelStart;

  let best: { tok: string; count: number; lastIdx: number } | undefined;
  for (const [tok, rec] of counts) {
    if (!rec.hasFresh) continue;
    const isHot = rec.count >= 3 || (adjacentTailHot && tok === tailTok);
    if (!isHot) continue;
    if (!best || rec.count > best.count || (rec.count === best.count && rec.lastIdx > best.lastIdx)) {
      best = { tok, count: rec.count, lastIdx: rec.lastIdx };
    }
  }
  return best?.tok;
}

/**
 * 零配置动态 N-gram 过热检测：先去 URL 并归一 `~ -> ～`，仅抓取带停顿标点起手词与含语气词/符号句尾，
 * 要求至少 1 次命中位于 `minNewIndex` 之后（防止已听话旧窗重复触发）。
 */
export function detectHotNgrams(
  texts: readonly string[],
  options?: { readonly windowSize?: number; readonly minNewIndex?: number },
): HotNgramReport {
  const windowSize = options?.windowSize ?? 8;
  const startIdx = Math.max(0, texts.length - windowSize);
  const slice = texts.slice(startIdx);
  const freshRelStart = options?.minNewIndex !== undefined ? Math.max(0, options.minNewIndex - startIdx) : 0;
  const cleaned = slice.map((t) => stripUrls(t).replace(/~/g, "～"));
  const startToken = pickHottestToken(cleaned.map(extractStartToken), freshRelStart);
  const endToken = pickHottestToken(cleaned.map(extractEndToken), freshRelStart);
  return {
    ...(startToken ? { startToken } : {}),
    ...(endToken ? { endToken } : {}),
    windowCount: slice.length,
  };
}

function cooldownReady(emitted: number, cursor: number | undefined, cooldown: number): boolean {
  if (cursor === undefined) return true;
  return emitted - cursor >= cooldown;
}

/** 全维自适应风格体征评估（纯函数，无副作用）。 */
export function evaluateStyleSignals(input: {
  readonly isGroup: boolean;
  readonly isSubagentResult: boolean;
  readonly roundKind: RoundKind;
  readonly mentionsBot: boolean;
  readonly pacing: ResolvedStylePacing;
  readonly catchphrases: readonly string[];
  readonly recentEntries: readonly LedgerEntry[];
  readonly totalEmitted: number;
  readonly casualEmitted: number;
  readonly promptTokens?: number;
  readonly lastMemeAt?: number;
  readonly lastReactAt?: number;
  readonly lastVoiceAt?: number;
  readonly memeCooldownMs?: number;
  readonly now?: number;
  readonly state?: StylePacingState;
}): AdaptiveStyleSignals {
  const { band, gain } = watermarkGainOf(input.promptTokens, input.pacing.watermarkTighten);
  const empty: AdaptiveStyleSignals = {
    eligible: false,
    watermarkBand: band,
    watermarkGain: gain,
    brevityKind: "none",
    shortClauseEma: 0,
    longEma: 0,
    multiClauseStreak: 0,
    tinyEma: 0,
    needsTiny: false,
    nextSingleClauseArmed: input.state?.singleClauseArmed === true,
    cpSuppressed: false,
    cpEma: 0,
    cpStreak: 0,
    nextCpArmed: input.state?.cpArmed === true,
    hotNgrams: { windowCount: 0 },
    modalityHint: false,
    casualCount: 0,
    totalCount: 0,
    totalEmittedAtPlan: input.totalEmitted,
  };
  if (
    !input.isGroup ||
    input.isSubagentResult ||
    input.roundKind === "worker" ||
    input.mentionsBot ||
    !input.pacing.enabled
  ) {
    return empty;
  }

  const allEntries = input.recentEntries.filter((e) => e.text.trim().length > 0);
  const allTexts = allEntries.map((e) => e.text.trim());
  const casualEntries = allEntries.filter((e) => e.casual !== false);
  const casualTexts = casualEntries.map((e) => e.text.trim());
  const cooldown = input.pacing.cooldown;

  // 1. 统一篇幅/结构通道（仅自由拍）：单分句短泡 EMA + 连续多分句打断 + 极短反应缺口标注
  const casualWin = casualTexts.slice(-EMA_WINDOW);
  const isCompact = (t: string) => isTinyBubble(t) || isSingleShortClause(t);
  const shortFlags = casualWin.map((t) => (isCompact(t) ? 1 : 0));
  const longFlags = casualWin.map((t) => (codePoints(stripUrls(t)) > LONG_LEN_THRESHOLD ? 1 : 0));
  const shortClauseEma = computeEma(shortFlags, SHORT_CLAUSE_ALPHA);
  const longEma = computeEma(longFlags, SHORT_CLAUSE_ALPHA);
  const tinyEma = computeEma(
    casualWin.map((t) => (isTinyBubble(t) ? 1 : 0)),
    SHORT_CLAUSE_ALPHA,
  );
  const multiClauseStreak = tailMissStreak(casualWin, isCompact);
  const tinyMissStreak = tailMissStreak(casualWin, isTinyBubble);
  const needsTiny =
    input.pacing.shortOpener > 0 &&
    casualTexts.length >= MIN_CASUAL_SAMPLES &&
    tinyEma < clamp01(input.pacing.shortOpener * gain);
  const tinyDeficitHit =
    needsTiny &&
    tinyMissStreak >= TINY_MISS_STREAK_TRIGGER &&
    cooldownReady(input.casualEmitted, input.state?.singleClause, cooldown);

  let nextSingleClauseArmed = input.state?.singleClauseArmed === true;
  if (input.pacing.shortClauseTarget <= 0 || casualTexts.length < MIN_CASUAL_SAMPLES) {
    nextSingleClauseArmed = false;
  } else {
    const effShortEnter = clamp01(input.pacing.shortClauseTarget * gain);
    const effShortExit = Math.min(0.95, effShortEnter + 0.12);
    if (nextSingleClauseArmed) {
      if (shortClauseEma >= effShortExit && multiClauseStreak === 0) nextSingleClauseArmed = false;
    } else if (multiClauseStreak >= MULTI_CLAUSE_STREAK_TRIGGER || shortClauseEma < effShortEnter) {
      nextSingleClauseArmed = true;
    }
  }
  const singleClauseHit =
    nextSingleClauseArmed && cooldownReady(input.casualEmitted, input.state?.singleClause, cooldown);
  const brevityKind: AdaptiveBrevityKind = singleClauseHit || tinyDeficitHit ? "single_clause_deficit" : "none";

  // 3. 口癖浓度 EMA + 滞回 + 连发底线（全量文本）
  const cpWin = allTexts.slice(-EMA_WINDOW);
  const cpFlags = cpWin.map((t) => (hasCatchphraseToken(t, input.catchphrases) ? 1 : 0));
  const cpEma = computeEma(cpFlags, CP_ALPHA);
  const cpHits = cpFlags.reduce((sum, f) => sum + f, 0);
  const { streak: cpStreak } = observeCatchphraseStreak(allTexts, input.catchphrases);
  let nextCpArmed = input.state?.cpArmed === true;
  const cpActive =
    input.catchphrases.length > 0 &&
    (input.pacing.catchphraseMaxRate > 0 || input.pacing.catchphraseMaxStreak > 0);
  if (!cpActive) {
    nextCpArmed = false;
  } else {
    const effCpEnter = input.pacing.catchphraseMaxRate > 0 ? clamp01(input.pacing.catchphraseMaxRate / gain) : 2;
    const effCpExit = Math.max(0.05, effCpEnter - 0.25);
    const streakHit = input.pacing.catchphraseMaxStreak > 0 && cpStreak >= input.pacing.catchphraseMaxStreak;
    const emaHit = allTexts.length >= MIN_CP_SAMPLES && cpHits >= 2 && cpEma >= effCpEnter;
    if (nextCpArmed) {
      if (cpEma <= effCpExit && cpStreak === 0) nextCpArmed = false;
    } else if (streakHit || emaHit) {
      nextCpArmed = true;
    }
  }
  const cpSuppressed = nextCpArmed && cooldownReady(input.totalEmitted, input.state?.catchphrase, cooldown);

  // 4. 零配置动态 N-gram 过热（全量文本，冷却看 state.ngram、鲜度基线看 state.ngramFreshFrom ?? state.ngram）
  let hotNgrams: HotNgramReport = { windowCount: 0 };
  if (input.pacing.ngramDedup && cooldownReady(input.totalEmitted, input.state?.ngram, cooldown)) {
    const freshBaseline = input.state?.ngramFreshFrom ?? input.state?.ngram;
    const sinceFresh =
      freshBaseline === undefined ? allTexts.length : Math.max(0, input.totalEmitted - freshBaseline);
    const minNewIndex = freshBaseline === undefined ? 0 : Math.max(0, allTexts.length - sinceFresh);
    hotNgrams = detectHotNgrams(allTexts, { windowSize: band === "high" ? 10 : 8, minNewIndex });
  }

  // 5. 高水位多模态分流提示（综合 lastMemeAt / lastReactAt / lastVoiceAt）
  let modalityHint = false;
  if (
    band === "high" &&
    input.pacing.watermarkTighten &&
    brevityKind === "single_clause_deficit" &&
    casualEntries.length >= MODALITY_TEXT_RUN &&
    cooldownReady(input.casualEmitted, input.state?.modality, cooldown)
  ) {
    const tailSix = casualEntries.slice(-MODALITY_TEXT_RUN);
    const allLongText = tailSix.every((e) => codePoints(stripUrls(e.text)) > MODALITY_TEXT_MIN_LEN);
    const oldestAt = tailSix[0]!.at;
    const hasRecentNonText =
      (input.lastMemeAt !== undefined && input.lastMemeAt >= oldestAt) ||
      (input.lastReactAt !== undefined && input.lastReactAt >= oldestAt) ||
      (input.lastVoiceAt !== undefined && input.lastVoiceAt >= oldestAt);
    const now = input.now ?? Date.now();
    const memeCooldownMs = input.memeCooldownMs ?? 0;
    const memeReady = input.lastMemeAt === undefined || now - input.lastMemeAt >= memeCooldownMs;
    if (allLongText && !hasRecentNonText && memeReady) modalityHint = true;
  }

  return {
    eligible: true,
    watermarkBand: band,
    watermarkGain: gain,
    brevityKind,
    shortClauseEma,
    longEma,
    multiClauseStreak,
    tinyEma,
    needsTiny,
    nextSingleClauseArmed,
    cpSuppressed,
    cpEma,
    cpStreak,
    nextCpArmed,
    hotNgrams,
    modalityHint,
    casualCount: casualTexts.length,
    totalCount: allTexts.length,
    totalEmittedAtPlan: input.totalEmitted,
  };
}

function coveredByCatchphrases(token: string, catchphrases: readonly string[]): boolean {
  const norm = normCatchphrase(token);
  return catchphrases.some((cp) => {
    const ncp = normCatchphrase(cp);
    return ncp.length > 0 && (norm.includes(ncp) || ncp.includes(norm));
  });
}

/** 去重信号涉及的具体词项（起手词 / 句尾语气 / 已压制口癖）；Router 输入行与宿主自然口语渲染共用同一份。 */
export function formatAdaptiveDedupItems(input: {
  readonly signals: AdaptiveStyleSignals;
  readonly catchphrases: readonly string[];
  readonly messages: Readonly<Record<string, string>>;
}): string[] {
  const { signals, catchphrases, messages } = input;
  const dedupItems: string[] = [];
  if (signals.hotNgrams.startToken && (!signals.cpSuppressed || !coveredByCatchphrases(signals.hotNgrams.startToken, catchphrases))) {
    const item = messages["router_style_item_start"];
    if (item) dedupItems.push(renderTemplate(item, { token: signals.hotNgrams.startToken }));
  }
  if (signals.hotNgrams.endToken && (!signals.cpSuppressed || !coveredByCatchphrases(signals.hotNgrams.endToken, catchphrases))) {
    const item = messages["router_style_item_end"];
    if (item) dedupItems.push(renderTemplate(item, { token: signals.hotNgrams.endToken }));
  }
  if (signals.cpSuppressed && catchphrases.length > 0) {
    const item = messages["router_style_item_cp"];
    if (item) dedupItems.push(renderTemplate(item, { tokens: catchphrases.map((t) => `「${t}」`).join("、") }));
  }
  return dedupItems;
}

/** 将自适应体征渲染为最多 2 条给 Router 的近况行（槽位 A 篇幅/多模态 + 槽位 B 去重/口癖）。 */
export function formatAdaptiveRouterStyleSignals(input: {
  readonly signals: AdaptiveStyleSignals;
  readonly opportunistic: boolean;
  readonly catchphrases: readonly string[];
  readonly messages: Readonly<Record<string, string>>;
}): string[] {
  const { signals, opportunistic, catchphrases, messages } = input;
  if (!signals.eligible) return [];
  const lines: string[] = [];

  if (signals.brevityKind === "single_clause_deficit") {
    const tmpl = opportunistic
      ? messages["router_style_signal_clause_opt"]
      : messages["router_style_signal_clause_force"];
    if (tmpl) {
      let extra = "";
      if (signals.needsTiny) extra += messages["router_style_extra_tiny"] ?? "";
      if (opportunistic && signals.modalityHint) extra += messages["router_style_extra_modality"] ?? "";
      const line = renderTemplate(tmpl, { extra }).trim();
      if (line) lines.push(line);
    }
  }

  const dedupItems = formatAdaptiveDedupItems({ signals, catchphrases, messages });
  if (dedupItems.length > 0) {
    const tmpl = messages["router_style_signal_dedup"];
    if (tmpl) lines.push(renderTemplate(tmpl, { items: dedupItems.join("、") }).trim());
  }
  return lines.filter((line) => line.length > 0);
}
