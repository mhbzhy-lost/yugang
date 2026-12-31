/**
 * 群聊自由拍自适应风格软纠偏检测内核（零随机数、纯确定性函数）：
 *  - 篇幅/结构维：去 URL 后统计自由拍单分句短泡 EMA 与极短反应干涸（@ 必答与定时轮不污染）；
 *  - 口癖浓度维：全量文本统计 frontmatter catchphrases 的 EMA + 滞回 + 连发底线；
 *  - 动态 N-gram 维：零配置抓取高频起手叹词与语气句尾（防误杀正常主语与裸问号，带游标后鲜度检查）；
 *  - 水位自适应：按 lastPromptTokens 分低/中/高三档平滑调节灵敏度，高水位支持多模态分流提示。
 */
import type { LedgerEntry } from "../egress/ledger.ts";
import type { ResolvedStylePacing } from "../fish-config-style-pacing.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { RoundKind } from "../tools/types.ts";

export type FreeSpeakPacingKind = "none" | "short_opener" | "concise_reply";
export type WatermarkBand = "low" | "mid" | "high";
export type AdaptiveBrevityKind = "none" | "tiny_deficit" | "single_clause_deficit";

/** 极短句达标上限（含）：1..5 码点。 */
const SHORT_MAX = 5;
/** 旧短句达标区间（保留至 Task 4 清理兼容）。 */
const CONCISE_MIN_EXCLUSIVE = 5;
const CONCISE_MAX_EXCLUSIVE = 18;
/** 单分句短泡码点上限（含）。 */
const SINGLE_CLAUSE_MAX = 16;
/** 有效分句最小码点数（过滤单字残片）。 */
const CLAUSE_MIN_CODEPOINTS = 2;
/** 算法固定常量（EMA 系数、滑窗、长句门槛、多模态分流连串门槛）。 */
export const SHORT_CLAUSE_ALPHA = 0.25;
export const CP_ALPHA = 0.28;
export const EMA_WINDOW = 12;
export const MIN_CASUAL_SAMPLES = 4;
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

/** 旧游标结构（保留至 Task 4 清理兼容）。 */
export interface PacingHintCursors {
  short?: number;
  concise?: number;
  catchphrase?: number;
}

/** 每群自适应风格状态（冷却游标 + 滞回武装态）。 */
export interface StylePacingState {
  short?: number;
  singleClause?: number;
  catchphrase?: number;
  ngram?: number;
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
  readonly tinyDrought: number;
  readonly nextSingleClauseArmed: boolean;
  readonly cpSuppressed: boolean;
  readonly cpEma: number;
  readonly cpStreak: number;
  readonly nextCpArmed: boolean;
  readonly hotNgrams: HotNgramReport;
  readonly modalityHint: boolean;
  readonly casualCount: number;
  readonly totalCount: number;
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

/** 上下文水位自适应增益：<8k 宽松（0.85），8k–15k 基准（1.0），>15k 收紧（1.15）。 */
export function watermarkGainOf(
  promptTokens: number | undefined,
  enabled: boolean,
): { band: WatermarkBand; gain: number } {
  if (!enabled || promptTokens === undefined || !Number.isFinite(promptTokens) || promptTokens <= 0) {
    return { band: "mid", gain: 1 };
  }
  if (promptTokens < LOW_WATERMARK_MAX) return { band: "low", gain: 0.85 };
  if (promptTokens > HIGH_WATERMARK_MIN) return { band: "high", gain: 1.15 };
  return { band: "mid", gain: 1 };
}

/** 统一干涸阈值：预期占比 → 尾部连续不达标条数阈值。 */
export function droughtThresholdOf(expectedRate: number): number | undefined {
  if (!Number.isFinite(expectedRate) || expectedRate <= 0) return undefined;
  if (expectedRate >= 1) return 0;
  return Math.max(0, Math.ceil(1 / expectedRate - 1e-9) - 1);
}

/** 有效干涸：从未触发取原始干涸；触发后被「触发后新出站条数」封顶。 */
export function effectiveDrought(raw: number, totalEmitted: number, lastHintAt: number | undefined): number {
  return lastHintAt === undefined ? raw : Math.min(raw, Math.max(0, totalEmitted - lastHintAt));
}

function rawDroughtOf(texts: readonly string[], hit: (text: string) => boolean): number {
  let drought = 0;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (hit(texts[i]!)) break;
    drought += 1;
  }
  return drought;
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
    tinyDrought: 0,
    nextSingleClauseArmed: input.state?.singleClauseArmed === true,
    cpSuppressed: false,
    cpEma: 0,
    cpStreak: 0,
    nextCpArmed: input.state?.cpArmed === true,
    hotNgrams: { windowCount: 0 },
    modalityHint: false,
    casualCount: 0,
    totalCount: 0,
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

  // 1. 极短反应干涸（仅自由拍）
  const tinyThreshold = droughtThresholdOf(input.pacing.shortOpener);
  const tinyDrought = effectiveDrought(
    rawDroughtOf(casualTexts, isTinyBubble),
    input.casualEmitted,
    input.state?.short,
  );
  const tinyHit = tinyThreshold !== undefined && casualTexts.length > 0 && tinyDrought >= tinyThreshold;

  // 2. 单分句短泡 EMA + 滞回（仅自由拍）
  const casualWin = casualTexts.slice(-EMA_WINDOW);
  const isCompact = (t: string) => isTinyBubble(t) || isSingleShortClause(t);
  const shortFlags = casualWin.map((t) => (isCompact(t) ? 1 : 0));
  const longFlags = casualWin.map((t) => (codePoints(stripUrls(t)) > LONG_LEN_THRESHOLD ? 1 : 0));
  const shortClauseEma = computeEma(shortFlags, SHORT_CLAUSE_ALPHA);
  const longEma = computeEma(longFlags, SHORT_CLAUSE_ALPHA);
  let nextSingleClauseArmed = input.state?.singleClauseArmed === true;
  if (input.pacing.shortClauseTarget <= 0 || casualTexts.length < MIN_CASUAL_SAMPLES) {
    nextSingleClauseArmed = false;
  } else {
    const effShortEnter = clamp01(input.pacing.shortClauseTarget * gain);
    const effShortExit = Math.min(0.95, effShortEnter + 0.12);
    const effLongEnter = clamp01(0.45 / gain);
    const multiClauseTail = rawDroughtOf(casualWin, isCompact);
    const lowWatermarkPass = band !== "low" || multiClauseTail >= MIN_CASUAL_SAMPLES;
    if (nextSingleClauseArmed) {
      if (shortClauseEma >= effShortExit) nextSingleClauseArmed = false;
    } else if (
      shortClauseEma < effShortEnter &&
      (longEma > effLongEnter || multiClauseTail >= MIN_CASUAL_SAMPLES) &&
      lowWatermarkPass
    ) {
      nextSingleClauseArmed = true;
    }
  }
  const singleClauseHit =
    nextSingleClauseArmed && cooldownReady(input.casualEmitted, input.state?.singleClause, cooldown);
  const brevityKind: AdaptiveBrevityKind = tinyHit
    ? "tiny_deficit"
    : singleClauseHit
      ? "single_clause_deficit"
      : "none";

  // 3. 口癖浓度 EMA + 滞回 + 连发底线（全量文本）
  const cpWin = allTexts.slice(-EMA_WINDOW);
  const cpFlags = cpWin.map((t) => (hasCatchphraseToken(t, input.catchphrases) ? 1 : 0));
  const cpEma = computeEma(cpFlags, CP_ALPHA);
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
    const emaHit = allTexts.length >= MIN_CASUAL_SAMPLES && cpEma >= effCpEnter;
    if (nextCpArmed) {
      if (cpEma <= effCpExit && cpStreak === 0) nextCpArmed = false;
    } else if (streakHit || emaHit) {
      nextCpArmed = true;
    }
  }
  const cpSuppressed = nextCpArmed && cooldownReady(input.totalEmitted, input.state?.catchphrase, cooldown);

  // 4. 零配置动态 N-gram 过热（全量文本，带游标后鲜度）
  let hotNgrams: HotNgramReport = { windowCount: 0 };
  if (input.pacing.ngramDedup && cooldownReady(input.totalEmitted, input.state?.ngram, cooldown)) {
    const sinceNgram =
      input.state?.ngram === undefined ? allTexts.length : Math.max(0, input.totalEmitted - input.state.ngram);
    const minNewIndex = input.state?.ngram === undefined ? 0 : Math.max(0, allTexts.length - sinceNgram);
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
    tinyDrought,
    nextSingleClauseArmed,
    cpSuppressed,
    cpEma,
    cpStreak,
    nextCpArmed,
    hotNgrams,
    modalityHint,
    casualCount: casualTexts.length,
    totalCount: allTexts.length,
  };
}

function coveredByCatchphrases(token: string, catchphrases: readonly string[]): boolean {
  const norm = normCatchphrase(token);
  return catchphrases.some((cp) => {
    const ncp = normCatchphrase(cp);
    return ncp.length > 0 && (norm.includes(ncp) || ncp.includes(norm));
  });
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

  if (signals.brevityKind === "tiny_deficit") {
    const line = opportunistic
      ? messages["router_style_signal_tiny_opt"] ?? ""
      : messages["router_style_signal_tiny_force"] ?? "";
    if (line.trim()) lines.push(line.trim());
  } else if (signals.brevityKind === "single_clause_deficit") {
    const line = opportunistic
      ? signals.modalityHint
        ? messages["router_style_signal_clause_modality_opt"] ?? ""
        : messages["router_style_signal_clause_opt"] ?? ""
      : messages["router_style_signal_clause_force"] ?? "";
    if (line.trim()) lines.push(line.trim());
  }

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
  if (dedupItems.length > 0) {
    const tmpl = messages["router_style_signal_dedup"];
    if (tmpl) lines.push(renderTemplate(tmpl, { items: dedupItems.join("、") }).trim());
  }
  return lines.filter((line) => line.length > 0);
}

// ---------- 以下旧接口保留至 Task 4 统一替换清理，保证 Task 3 独立编译与单测全绿 ----------

const isShortLen = (len: number): boolean => len <= SHORT_MAX;
const isConciseLen = (len: number): boolean => len > CONCISE_MIN_EXCLUSIVE && len < CONCISE_MAX_EXCLUSIVE;

export interface FreeSpeakPacingDecision {
  readonly kind: FreeSpeakPacingKind;
  readonly eligible: boolean;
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
  const shortDrought = effectiveDrought(rawDroughtOf(texts, (t) => isShortLen(codePoints(t))), input.totalEmitted, input.cursors?.short);
  const conciseDrought = effectiveDrought(rawDroughtOf(texts, (t) => isConciseLen(codePoints(t))), input.totalEmitted, input.cursors?.concise);
  const base = { kind: "none" as FreeSpeakPacingKind, eligible: true, shortDrought, conciseDrought, shortThreshold, conciseThreshold, historyCount: texts.length };
  if (shortThreshold !== undefined && shortDrought >= shortThreshold) return { ...base, kind: "short_opener" };
  if (conciseThreshold !== undefined && conciseDrought >= conciseThreshold) return { ...base, kind: "concise_reply" };
  return base;
}

export interface CatchphraseSuppressDecision {
  readonly suppressed: boolean;
  readonly eligible: boolean;
  readonly streak: number;
  readonly effStreak: number;
  readonly historyCount: number;
  readonly maxStreak: number;
}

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
