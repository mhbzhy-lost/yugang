/**
 * 群聊事前动态风格漂移检测（Dynamic Author's Note）：纯函数、零副作用、零人格名、零硬编码文案。
 * 扫描当前会话最近 2 小时内的出站账本（ledger.recent），过滤掉多行/超长/含链接的播报型消息，
 * 若最近连续 2 条常规短聊天撞上相同尾缀、相同开头引子或破折号「——」，给出一条最显著提醒 code + token，
 * 由宿主拼入当轮 `<system-reminder kind="style">` 尾块（0 额外 LLM 往返、护前缀缓存、换页自动剥离）。
 * 架构决策见 docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md。
 * 人格招牌词白名单（`allowSignatureTokens`，来自 engage.md frontmatter 的 signature_tokens）：撞车的 token 命中白名单时
 * 不报警（那是人格本色，占比是否超标由滑窗偏差闭环按人格目标接管），继续检查下一个优先级；唯一例外是招牌起手词——
 * 最近连续 3 条都以它起头时照常提醒 opener（白名单挡得住两句，挡不住刷屏）。
 *
 * AI 口癖（`extractAiCliche`，优先级 4，排在 closer / opener / dash 之后）：针对性抵消主流聊天机器人的套路话。
 *  - 强套话（表态认栽 / 赛博记账 / 甩锅背锅 / 辩证评委腔 / 交底过渡词）：最新一小波（与最新一条相隔 ≤ LATEST_BURST_SPAN_MS
 *    的紧邻常规短出站，含同轮拆条的另一条）任一条命中即提醒，下一次干净发言后自动停；
 *  - 弱网感词（拉满 / 含X量 / 这波 这类泛滥热词）：近 STYLE_HINT_SAMPLE_MAX 条累计 ≥ SOFT_CLICHE_MIN_HITS 条命中、
 *    且最新一小波里也有命中才提醒（单次出现是正常玩梗，不误报）。
 *  两类都按 token 过人格招牌词白名单。
 */
import { renderTemplate } from "../prompt/index.ts";
import { DEFAULT_STREAK_LIMIT, hasEmotionalEnergy, normalizeSignatureText } from "../prompt/engage-profile.ts";
import type { BurstBrakeMode } from "../fish-config.ts";
import type { LedgerEntry } from "./ledger.ts";

/** 文本是否命中任一招牌词（`~` / `～` 归一、英文不区分大小写）；白名单为空恒 false。 */
export function hitSignatureTokens(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normalizeSignatureText(text);
  return tokens.some((token) => {
    const needle = normalizeSignatureText(token);
    return needle.length > 0 && haystack.includes(needle);
  });
}

export const SYSTEM_REMINDER_OPEN = "<system-reminder>";
export const SYSTEM_REMINDER_CLOSE = "</system-reminder>";

/**
 * 将宿主控制指令行统一包成 `<system-reminder>` XML 块（内部无空行，便于换页整块剥离）。
 * 全部行均为空白时返回空字符串。
 */
export function wrapSystemReminder(
  body: string | readonly string[],
  attrs?: { readonly kind?: "round" | "style"; readonly id?: string },
): string {
  const rawLines = typeof body === "string" ? body.split(/\r?\n/) : body;
  const lines = rawLines
    .flatMap((item) => item.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const attrParts: string[] = [];
  if (attrs?.kind) attrParts.push(`kind="${attrs.kind}"`);
  if (attrs?.id) attrParts.push(`id="${attrs.id}"`);
  const open = attrParts.length > 0 ? `<system-reminder ${attrParts.join(" ")}>` : SYSTEM_REMINDER_OPEN;
  return [open, ...lines, SYSTEM_REMINDER_CLOSE].join("\n");
}

/**
 * 往既有宿主尾注追加单行（无空行，确保 compact 的 HOST_TAIL_STRIP_PREFIXES 整段剥离）；
 * 当轮尚无尾注时自动包一层 `header`（与可选 `footer`）；空 `header` 直接抛错防静默吞掉整段尾注。
 */
export function appendHostTailLine(
  existing: string | undefined,
  extraLine: string | undefined,
  header: string,
  footer?: string,
): string | undefined {
  if (!header || header.trim().length === 0) {
    throw new Error("appendHostTailLine: header 不能为空");
  }
  const cleanExtra = typeof extraLine === "string"
    ? extraLine.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).join(" ")
    : "";
  if (!cleanExtra) return existing;
  const cleanHeader = header.trim();
  const cleanFooter = footer?.trim();
  const bodyLines: string[] = [];
  if (typeof existing === "string" && existing.trim().length > 0) {
    const lines = existing.trim().split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    let start = 0;
    let end = lines.length;
    if (lines[0] === cleanHeader) start = 1;
    if (cleanFooter && end > start && lines[end - 1] === cleanFooter) end -= 1;
    bodyLines.push(...lines.slice(start, end));
  }
  bodyLines.push(cleanExtra);
  return cleanFooter
    ? [cleanHeader, ...bodyLines, cleanFooter].join("\n")
    : [cleanHeader, ...bodyLines].join("\n");
}

export type StyleHintCode = "style_hint_closer" | "style_hint_opener" | "style_hint_dash" | "style_hint_cliche";

export interface StyleHint {
  readonly code: StyleHintCode;
  readonly token: string;
}

export type StyleHintMessages = Readonly<Record<string, string | undefined>>;

export interface StyleHintOptions {
  /**
   * 人格招牌词白名单：closer / opener 命中任一 token（`~` / `～` 归一、英文不区分大小写）时不报警、继续下一优先级。
   * 缺省空数组 = 行为与接入前完全一致。
   */
  readonly allowSignatureTokens?: readonly string[];
  /**
   * 人格极短拍口癖词（1–5 字例词，来自 engage.md frontmatter 的 `tiny_tokens`）：
   * 传入非空数组时填入 `style_hint_tiny` 的 `{{examples}}`，否则降级 `style_hint_tiny_plain`。
   */
  readonly tinyTokens?: readonly string[];
  /**
   * PRD 节奏目标占比（[0, 1]）：仅 `detectRhythmHints` 使用。未传整体时走 DEFAULT_RHYTHM_TARGETS；
   * 传入后按字段取值，`undefined` 或 `<= 0` 的池子关闭。
   */
  readonly targets?: StyleRhythmTargets;
  /** 拆条刹车强度：off 关闭 / normal 默认（连拆 2 拍或滑窗超标）/ strict 首拍拆条即刹（normal 超集）。 */
  readonly burstBrake?: BurstBrakeMode;
  /** 跨拍冷却状态（由 rounds.ts 按群维护）。 */
  readonly cooldown?: StyleRhythmCooldown;
  /** @ 必答拍传 true：跳过 style_hint_tiny 与 style_hint_short 长度压制，避免把正经提问强压成 1–5 字。 */
  readonly skipLengthHints?: boolean;
  /** PRD 抽签随机源，缺省 `Math.random`（仅供单测确定性注入）。 */
  readonly rng?: () => number;
}

export interface StyleRhythmCooldownRecord {
  readonly tickSeq: number;
  readonly lastBeatKey?: string;
}

export interface StyleRhythmCooldown {
  readonly tickSeq: number;
  readonly cooldownTicks: number;
  readonly lastHints: ReadonlyMap<StyleRhythmHintCode, StyleRhythmCooldownRecord>;
}

export interface StyleRhythmTargets {
  /** ≤5 码点的极短句占比目标。 */
  readonly tinyRatio?: number;
  /** ≤10 码点的短句占比目标。 */
  readonly shortRatio?: number;
  /** 同拍拆发 ≥2 条的轮次占比目标。 */
  readonly multiMsgRatio?: number;
  /** 招牌词按拍占比目标（超过此占比且连续多拍命中才触发 style_hint_signature）。 */
  readonly signatureRatio?: number;
  /** 显性情绪张力占比目标（>= 0.20 且连续 4 拍零命中触发 style_hint_energy_dry）。 */
  readonly energyRatio?: number;
}

/** 合成连说耐受上限（最小为 1）。 */
export function computeEffectiveStreakLimit(personaLimit: number | undefined, streakOffset: number | undefined): number {
  return Math.max(1, (personaLimit ?? DEFAULT_STREAK_LIMIT) + (streakOffset ?? 0));
}

/** 获取最近一次合格出站拍的标识（beatId 优先，回退 String(at)），按条数回看与 detectRhythmHints 口径一致，用于抑制刹车的新拍复刹判定。 */
export function latestBeatKeyOf(recent: readonly LedgerEntry[], _now: number): string | undefined {
  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i]!;
    if (!isShortChatEntry(entry)) continue;
    return entry.beatId ?? String(entry.at);
  }
  return undefined;
}

/** 节奏闭环按说话条数回看的合格短出站上限（对齐 ledger.recent 200 条环形上限，不按小时清零，避免低频群或跨午休/隔夜把 kTiny/kShort/kEnergy 饿死）。 */
export const STYLE_RHYTHM_LOOKBACK_ENTRIES = 200;

/** 未接入人格目标时的缺省占比（与 style-eval 的通用观测口径对齐）。 */
export const DEFAULT_RHYTHM_TARGETS: StyleRhythmTargets = { tinyRatio: 0.07, shortRatio: 0.25, multiMsgRatio: 0.25 };
/** `tiny` 池的码点上限。 */
export const RHYTHM_TINY_MAX_CODEPOINTS = 5;
/** `short` 池的码点上限。 */
export const RHYTHM_SHORT_MAX_CODEPOINTS = 10;

const PRD_STEP_ITERATIONS = 40;
const prdStepCache = new Map<number, number>();

/** 给定步长 c 的精确期望抽数 E[N] = 1 + Σ_{n≥2} Π_{j=1}^{n-1} (1 - min(1, j·c))。 */
function prdExpectedDraws(c: number): number {
  if (!(c > 0)) return Infinity;
  let expect = 1;
  let survive = 1;
  const maxN = Math.ceil(1 / c) + 1;
  for (let n = 2; n <= maxN; n++) {
    survive *= 1 - Math.min(1, (n - 1) * c);
    if (survive <= 0) break;
    expect += survive;
  }
  return expect;
}

/**
 * 求解 PRD 步长：对目标占比 p ∈ (0, 1) 二分出唯一 c ∈ (0, 1]，使期望占比 1 / E[N(c)] = p。
 * E[N] 随 c 单调递减，故解唯一；p <= 0 返回 0（池子关闭），p >= 1 返回 1（每次必中）。结果按 p 缓存。
 */
export function solvePrdStep(target: number): number {
  if (!(target > 0)) return 0;
  if (target >= 1) return 1;
  const cached = prdStepCache.get(target);
  if (cached !== undefined) return cached;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < PRD_STEP_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    if (1 / prdExpectedDraws(mid) < target) lo = mid;
    else hi = mid;
  }
  const step = hi;
  prdStepCache.set(target, step);
  return step;
}

/** 仅统计最近 2 小时内的常规出站，隔半天新开话题不误触发。 */
export const STYLE_HINT_WINDOW_MS = 2 * 3600_000;
/** 单条消息超过此 Unicode 码点长度视为播报/长文，不参与口吻统计。 */
export const STYLE_HINT_MAX_CODEPOINTS = 180;
/** 口癖统计最多回看的常规短出站条数（弱网感词的累计窗口）。 */
export const STYLE_HINT_SAMPLE_MAX = 6;
/** 「最新一小波」：同轮拆条连发的两条短消息 at 相隔在此以内，视为同一波表达。 */
export const LATEST_BURST_SPAN_MS = 15_000;
/** 弱网感词的触发阈值：窗口内累计命中的条数（单次出现不误报）。 */
export const SOFT_CLICHE_MIN_HITS = 2;

const URL_RE = /https?:\/\//i;
const TRAILING_PUNCT_RE = /[！!？?。.,，…]+$/u;
const LEADING_QUOTE_RE = /^[\s「『“‘"(]+/u;
const OPENER_DELIMITER_RE = /[\s，,、。\.！!？?~～…:：;；」』”’")]/u;
const CLOSER_PARTICLES = new Set(["哼", "嘛", "哦", "啦", "呀", "呢", "吧", "咯", "啊", "喵", "捏"]);

/** 按 Unicode 码点截切，避免把 Emoji / 代理对拆坏或误判长度。 */
function codePointsOf(text: string): string[] {
  return [...text];
}

/**
 * 提取句尾口癖/特殊符号（剥去末尾空白与外层常规标点）：
 * 优先识别特殊符号 `（）` / `()`（归一为 `（）`）、`♪`、`~` / `～`（归一为 `～`），
 * 其次识别常见中文语气尾字集合。
 */
export function extractCloserToken(text: string): string | undefined {
  const trimmed = text.trimEnd().replace(TRAILING_PUNCT_RE, "").trimEnd();
  if (!trimmed) return undefined;
  if (trimmed.endsWith("（）") || trimmed.endsWith("()")) return "（）";
  if (trimmed.endsWith("♪")) return "♪";
  if (trimmed.endsWith("~") || trimmed.endsWith("～")) return "～";
  const points = codePointsOf(trimmed);
  const last = points[points.length - 1];
  if (last !== undefined && CLOSER_PARTICLES.has(last)) return last;
  return undefined;
}

/**
 * 提取句首短引子（剥去前导空白与开引号，取首个分隔符前 2–4 个码点）：
 * 过滤 1 字短应答与 5 字及以上长主语句。
 */
export function extractOpenerToken(text: string): string | undefined {
  const stripped = text.replace(LEADING_QUOTE_RE, "");
  if (!stripped) return undefined;
  const delimIdx = stripped.search(OPENER_DELIMITER_RE);
  const head = (delimIdx >= 0 ? stripped.slice(0, delimIdx) : stripped).replace(/[」』”’")]+$/u, "");
  const len = codePointsOf(head).length;
  if (len >= 2 && len <= 4) return head;
  return undefined;
}

/** AI 口癖强度：强套话单条命中即提醒；弱网感词要窗口内累计。 */
export type AiClicheStrength = "strong" | "soft";

export interface AiClicheHit {
  readonly token: string;
  readonly strength: AiClicheStrength;
}

interface ClicheRule {
  readonly token: string;
  readonly strength: AiClicheStrength;
  readonly re: RegExp;
  /** 为真时报实际命中文本（如「含金量」），否则报规则名。 */
  readonly reportMatch?: true;
}

/** 词条后面必须是句末 / 标点 / 语气波浪号 / 空白：防「我认识」「讲真话」这类延伸词误伤。 */
const TOKEN_BOUNDARY = "(?=$|[，。！？!?…、,.；;：:）)」』”~～♪\\s])";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 字面量词条：这些词本身不会被更长的日常词包含（账号 / 转账 / 火锅 等均不含）。 */
function lit(token: string, strength: AiClicheStrength): ClicheRule {
  return { token, strength, re: new RegExp(escapeRegExp(token), "u") };
}

/** 带右边界的强套话：只认句末 / 标点前的裸词。 */
function bounded(token: string, source: string): ClicheRule {
  return { token, strength: "strong", re: new RegExp(`${source}${TOKEN_BOUNDARY}`, "u") };
}

/** 人格语气尾字（与 closer 同源）：「我认」后面允许跟 0..n 个尾字再接句末 / 标点，不会与「认识 / 认真」等延伸词混淆。 */
const TAIL_PARTICLES = [...CLOSER_PARTICLES].join("");

/**
 * 主流 AI 聊天机器人的套路话。数组顺序即匹配优先级：强套话在前（表态认栽 → 赛博记账 → 甩锅背锅 → 辩证评委腔 → 交底过渡词），
 * 弱网感词在后；同一条消息命中多条时只报第一条。
 */
const AI_CLICHE_RULES: readonly ClicheRule[] = [
  // 表态认栽
  bounded("我认", `我认(?:了)?[${TAIL_PARTICLES}~～]*`),
  lit("认栽", "strong"),
  lit("认账", "strong"),
  lit("算你狠", "strong"),
  lit("算你赢", "strong"),
  lit("先说好", "strong"),
  lit("丑话说前头", "strong"),
  lit("丑话说在前头", "strong"),
  lit("话先放这", "strong"),
  lit("话放这", "strong"),
  // 赛博记账
  lit("记在账上", "strong"),
  lit("记账上", "strong"),
  lit("记账", "strong"),
  lit("小本本", "strong"),
  lit("先记下", "strong"),
  lit("记下啦", "strong"),
  lit("先欠着", "strong"),
  lit("概不赊账", "strong"),
  lit("算我头上", "strong"),
  lit("算你头上", "strong"),
  lit("纠个小账", "strong"),
  lit("前朝的账", "strong"),
  lit("翻旧账", "strong"),
  // 甩锅背锅
  lit("这锅不背", "strong"),
  lit("不背这锅", "strong"),
  lit("抢着背锅", "strong"),
  lit("甩锅", "strong"),
  lit("背锅", "strong"),
  lit("这锅谁", "strong"),
  // 辩证 / 评委腔
  { token: "不是……而是", strength: "strong", re: /不是[^，。！？\n]{1,12}而是/u },
  { token: "与其……不如", strength: "strong", re: /与其[^，。！？\n]{1,12}不如/u },
  lit("一码归一码", "strong"),
  lit("归根结底", "strong"),
  lit("总而言之", "strong"),
  lit("综上所述", "strong"),
  lit("从某种意义", "strong"),
  lit("严格来说", "strong"),
  lit("本质上来说", "strong"),
  lit("平心而论", "strong"),
  lit("不得不说", "strong"),
  lit("值得一提的是", "strong"),
  lit("换句话说", "strong"),
  // 交底过渡词
  lit("说白了", "strong"),
  lit("有一说一", "strong"),
  lit("实话实说", "strong"),
  lit("不瞒你说", "strong"),
  lit("说实话", "strong"),
  lit("老实说", "strong"),
  bounded("讲真", "讲真(?:的)?"),
  // 弱：泛滥网感词
  lit("拉满", "soft"),
  { token: "含X量", strength: "soft", re: /含[\u4e00-\u9fff]{1,2}量/u, reportMatch: true },
  lit("浓度超标", "soft"),
  lit("仪式感", "soft"),
  lit("宿命感", "soft"),
  lit("松弛感", "soft"),
  lit("氛围感", "soft"),
  lit("破碎感", "soft"),
  lit("既视感", "soft"),
  lit("好家伙", "soft"),
  lit("这波", "soft"),
  lit("属实", "soft"),
  lit("实属", "soft"),
  lit("压压惊", "soft"),
  lit("领先版本", "soft"),
  lit("敬你是条汉子", "soft"),
  lit("盖章", "soft"),
  lit("管够", "soft"),
  lit("翘尾巴", "soft"),
  lit("尾巴都要翘", "soft"),
  lit("见好就收", "soft"), lit("浅尝辄止", "soft"), lit("话糙理不糙", "soft"),
  // 弱：过度显式回指与转折垫词（近 6 条累计 ≥2 次提醒省掉）
  ...(["倒是", "这句", "这话", "这题", "这标题"] as const).map((t) => lit(t, "soft")),
];

/** 从出站文本提取 AI 口癖（按规则顺序，强套话优先于弱网感词）。 */
export function extractAiCliche(text: string): AiClicheHit | undefined {
  for (const rule of AI_CLICHE_RULES) {
    const match = rule.re.exec(text);
    if (match !== null) return { token: rule.reportMatch === true ? match[0] : rule.token, strength: rule.strength };
  }
  return undefined;
}

/** 过滤常规短聊天消息（单行、码点 ≤ 180、不含 URL；不看时间窗）。 */
function isShortChatEntry(entry: LedgerEntry): boolean {
  if (entry.text.includes("\n") || entry.text.includes("\r") || URL_RE.test(entry.text)) return false;
  const trimmed = entry.text.trim();
  return trimmed.length > 0 && codePointsOf(trimmed).length <= STYLE_HINT_MAX_CODEPOINTS;
}

/** 过滤 2 小时窗口内常规短聊天消息（复读检测与表情冷场提醒用）。 */
function isEligibleEntry(entry: LedgerEntry, now: number): boolean {
  return now - entry.at <= STYLE_HINT_WINDOW_MS && isShortChatEntry(entry);
}

/** 判断两条相邻（新 → 旧）出站记录是否同属一拍。 */
function isSameBeat(newer: LedgerEntry, older: LedgerEntry): boolean {
  return newer.beatId !== undefined && older.beatId !== undefined
    ? newer.beatId === older.beatId
    : newer.at - older.at <= LATEST_BURST_SPAN_MS;
}

function latestBurstOf(eligible: readonly LedgerEntry[]): LedgerEntry[] {
  const burst: LedgerEntry[] = [eligible[0]!];
  for (let i = 1; i < eligible.length; i++) {
    const prev = eligible[i - 1]!;
    const entry = eligible[i]!;
    if (!isSameBeat(prev, entry)) break;
    burst.push(entry);
  }
  return burst;
}

/** 一条出站的口癖命中（按 token 过人格招牌词白名单）。 */
function clicheHitOf(entry: LedgerEntry, allow: readonly string[]): AiClicheHit | undefined {
  const hit = extractAiCliche(entry.text);
  return hit !== undefined && !hitSignatureTokens(hit.token, allow) ? hit : undefined;
}

/**
 * 在最近若干条常规短出站（新 → 旧）里挑出口癖 token：
 * 强套话——最新一小波任一条命中即报；弱网感词——全窗口累计 ≥ SOFT_CLICHE_MIN_HITS 条且最新一小波里也有命中才报（报最新那条的词）。
 */
export function pickAiCliche(eligible: readonly LedgerEntry[], allowSignatureTokens: readonly string[] = []): string | undefined {
  if (eligible.length === 0) return undefined;
  const burst = latestBurstOf(eligible);
  for (const entry of burst) {
    const hit = clicheHitOf(entry, allowSignatureTokens);
    if (hit?.strength === "strong") return hit.token;
  }
  const softTokens = eligible.map((entry) => {
    const hit = clicheHitOf(entry, allowSignatureTokens);
    return hit?.strength === "soft" ? hit.token : undefined;
  });
  if (softTokens.filter((token) => token !== undefined).length < SOFT_CLICHE_MIN_HITS) return undefined;
  for (let index = 0; index < burst.length; index++) {
    const token = softTokens[index];
    if (token !== undefined) return token;
  }
  return undefined;
}

/**
 * 检测最近连续 2 条常规短出站是否已撞车：按优先级 closer > opener > dash > cliche 返回至多 1 条提醒。
 * closer / opener 命中人格招牌词白名单时跳过该项继续下一优先级；opener 的白名单例外是连续 3 条同起手（刷屏）照常提醒。
 * 不足 2 条时只看 cliche（强套话单条即算）；都不命中返回 null（fail-open）。
 */
export function detectStyleHint(recent: readonly LedgerEntry[], now: number, options: StyleHintOptions = {}): StyleHint | null {
  const allow = options.allowSignatureTokens ?? [];
  const eligible: LedgerEntry[] = [];
  for (let i = recent.length - 1; i >= 0 && eligible.length < STYLE_HINT_SAMPLE_MAX; i--) {
    const entry = recent[i]!;
    if (isEligibleEntry(entry, now)) eligible.push(entry);
  }
  if (eligible.length === 0) return null;
  const newest = eligible[0]!;
  const prev = eligible[1];

  if (prev !== undefined) {
    const closerNew = extractCloserToken(newest.text);
    const closerPrev = extractCloserToken(prev.text);
    if (closerNew !== undefined && closerNew === closerPrev && !hitSignatureTokens(closerNew, allow)) {
      return { code: "style_hint_closer", token: closerNew };
    }

    const openerNew = extractOpenerToken(newest.text);
    if (openerNew !== undefined && openerNew === extractOpenerToken(prev.text)) {
      const third = eligible[2];
      const spammed = third !== undefined && extractOpenerToken(third.text) === openerNew;
      if (spammed || !hitSignatureTokens(openerNew, allow)) {
        return { code: "style_hint_opener", token: openerNew };
      }
    }

    if (newest.text.includes("——") && prev.text.includes("——")) {
      return { code: "style_hint_dash", token: "——" };
    }
  }

  const token = pickAiCliche(eligible, allow);
  return token === undefined ? null : { code: "style_hint_cliche", token };
}

/** 按字面量 key 查表渲染（供死文案守卫识别），缺模板返回 undefined。 */
export function renderStyleHint(hint: StyleHint, messages: StyleHintMessages): string | undefined {
  switch (hint.code) {
    case "style_hint_closer": {
      const tpl = messages["style_hint_closer"];
      return tpl ? renderTemplate(tpl, { token: hint.token }) : undefined;
    }
    case "style_hint_opener": {
      const tpl = messages["style_hint_opener"];
      return tpl ? renderTemplate(tpl, { token: hint.token }) : undefined;
    }
    case "style_hint_cliche": {
      const tpl = messages["style_hint_cliche"];
      return tpl ? renderTemplate(tpl, { token: hint.token }) : undefined;
    }
    case "style_hint_dash":
      return messages["style_hint_dash"];
  }
}

/** 连续多少条常规短文字期间没有发过表情包/贴表情，才轻推一次 `style_hint_meme_dry`。 */
export const MEME_DRY_MIN_TEXTS = 5;

export interface MemeDryState {
  readonly lastMemeAt?: number;
  /** 最近一次经 say_media 发出的库内表情包时间戳：仅用于窗口内阻断冷场判定，不触发冷却分支。 */
  readonly lastMediaMemeAt?: number;
  readonly lastReactAt?: number;
  /** 上一次实际注入 style_hint_meme_dry 尾注的时间：同一干燥窗口内不再重复触发。 */
  readonly lastHintAt?: number;
  readonly memeCooldownMs?: number;
}

/**
 * 零成本检测最近 2 小时内是否已连续发了 MEME_DRY_MIN_TEXTS 条常规短文字且期间无表情包/贴表情；
 * 冷却期内不提示，避免和表情包冷却打架。
 */
export function shouldHintMemeDry(recent: readonly LedgerEntry[], state: MemeDryState, now: number): boolean {
  const eligible: LedgerEntry[] = [];
  for (let i = recent.length - 1; i >= 0 && eligible.length < MEME_DRY_MIN_TEXTS; i--) {
    const entry = recent[i]!;
    if (isEligibleEntry(entry, now)) eligible.push(entry);
  }
  if (eligible.length < MEME_DRY_MIN_TEXTS) return false;
  if (
    state.memeCooldownMs !== undefined
    && state.memeCooldownMs > 0
    && state.lastMemeAt !== undefined
    && now - state.lastMemeAt < state.memeCooldownMs
  ) {
    return false;
  }
  const oldestAt = eligible[eligible.length - 1]!.at;
  if (state.lastMemeAt !== undefined && state.lastMemeAt >= oldestAt) return false;
  if (state.lastMediaMemeAt !== undefined && state.lastMediaMemeAt >= oldestAt) return false;
  if (state.lastReactAt !== undefined && state.lastReactAt >= oldestAt) return false;
  if (state.lastHintAt !== undefined && state.lastHintAt >= oldestAt) return false;
  return true;
}

/** 按字面量 key 渲染表情冷场轻推（供死文案守卫识别）。 */
export function renderMemeDryHint(messages: StyleHintMessages): string | undefined {
  return messages["style_hint_meme_dry"];
}

export type StyleRhythmHintCode =
  | "style_hint_signature"
  | "style_hint_signature_dry"
  | "style_hint_energy_dry"
  | "style_hint_tiny"
  | "style_hint_short"
  | "style_hint_burst"
  | "style_hint_single";

export interface StyleRhythmHint {
  readonly code: StyleRhythmHintCode;
  readonly tokens?: readonly string[];
}

/** 节奏纠偏回看的最近合格出站条数上限。 */
export const STYLE_RHYTHM_SAMPLE_MAX = 8;

/** 提取文本命中的招牌词列表（保留配置原词形、去重）。 */
function matchedSignatureTokens(text: string, tokens: readonly string[]): string[] {
  if (tokens.length === 0) return [];
  const haystack = normalizeSignatureText(text);
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const needle = normalizeSignatureText(token);
    if (!needle || !haystack.includes(needle) || seen.has(token)) continue;
    seen.add(token);
    matched.push(token);
  }
  return matched;
}

/** 将新→旧排列的合格出站聚合成拍：相邻两条均有 beatId 时严格按 beatId 比对，否则按相邻 `at <= LATEST_BURST_SPAN_MS`。 */
function groupIntoBeats(eligibleNewestFirst: readonly LedgerEntry[]): LedgerEntry[][] {
  const beats: LedgerEntry[][] = [];
  for (const entry of eligibleNewestFirst) {
    const current = beats[beats.length - 1];
    if (current && isSameBeat(current[current.length - 1]!, entry)) {
      current.push(entry);
    } else {
      beats.push([entry]);
    }
  }
  return beats;
}

/** 跨话题混杂拍检测的最小消息形状（与 EngageShardItem 结构兼容）。 */
export interface MultiTopicShardItem {
  readonly messageId?: number | string;
  readonly userId: string | number;
  readonly replyIds?: readonly string[];
  readonly at: number;
}

/**
 * 纯确定性判定一拍消息是否属于「多人多线混杂拍」（用于按需注入 engage_policy_multi_topic 尾注）：
 * - 去重发言人（String(userId).trim()）< 2 → false；
 * - 剔除指向本拍内 messageId 的 replyIds 后，拍外不同引用目标 ≥ 2 → true；
 * - 去重发言人 ≥ 3 且消息条数 ≥ 4 → true；
 * - 消息条数 ≥ 3 且有限数字时间戳跨度 maxAt - minAt >= 120_000 → true；
 * - 其余（如 2 人 2–3 条短接龙、3 人各 1 条、2 人 2 条跨 150s）→ false。
 */
export function isMultiTopicShard(items: readonly MultiTopicShardItem[]): boolean {
  const speakers = new Set<string>();
  const inBeatIds = new Set<string>();
  let minAt = Infinity;
  let maxAt = -Infinity;
  for (const item of items) {
    const uid = String(item.userId).trim();
    if (uid) speakers.add(uid);
    if (item.messageId !== undefined) {
      const mid = String(item.messageId).trim();
      if (mid) inBeatIds.add(mid);
    }
    if (Number.isFinite(item.at)) {
      if (item.at < minAt) minAt = item.at;
      if (item.at > maxAt) maxAt = item.at;
    }
  }
  if (speakers.size < 2) return false;
  const externalReplyTargets = new Set<string>();
  for (const item of items) {
    for (const raw of item.replyIds ?? []) {
      const id = String(raw).trim();
      if (id && !inBeatIds.has(id)) externalReplyTargets.add(id);
    }
  }
  if (externalReplyTargets.size >= 2) return true;
  if (speakers.size >= 3 && items.length >= 4) return true;
  if (items.length >= 3 && Number.isFinite(minAt) && Number.isFinite(maxAt) && maxAt - minAt >= 120_000) return true;
  return false;
}

/**
 * 判断一拍是否为真正的「同话题拆条（burst）」：
 * - 任一具名 replyGroup 在该拍内出现 >= 2 条 → true；
 * - 否则兼容无 replyGroup 的旧条目：无组条目数 >= 2 → true；
 * - 跨话题各发 1 条（不同 replyGroup 各 1 条）→ false。
 */
function isBurstBeat(beat: readonly LedgerEntry[]): boolean {
  if (beat.length < 2) return false;
  const groupCounts = new Map<string, number>();
  let ungrouped = 0;
  for (const entry of beat) {
    const group = entry.replyGroup;
    if (group === undefined) {
      ungrouped += 1;
    } else {
      const next = (groupCounts.get(group) ?? 0) + 1;
      if (next >= 2) return true;
      groupCounts.set(group, next);
    }
  }
  return ungrouped >= 2;
}

/** 从最新一条往旧数，遇到第一条谓词为真之前的条数（无命中则为全部条数）。 */
function countSinceLastHit<T>(itemsNewestFirst: readonly T[], hit: (item: T) => boolean): number {
  for (let i = 0; i < itemsNewestFirst.length; i++) {
    if (hit(itemsNewestFirst[i]!)) return i;
  }
  return itemsNewestFirst.length;
}

/**
 * 纯本地零成本节奏纠偏（每拍最多 2 条：至多 1 条招牌词抑制 + 至多 1 条长短/拆条节奏）：
 * - 全部统一按「拍（beat）」统计（同拍拆发多条气泡算 1 拍，避免 1 拍内拆条把 kShort/kTiny 顶爆或误触招牌词双禁）；
 * - 节奏（PRD 抽卡软保底）：tiny（≤5 码点）/ short（≤10 码点）/ burst（同拍 ≥2 条）三个独立卡池；
 *   tiny 与 short 带 1 拍冷却（上一拍刚命中即 k=0 时概率为 0，杜绝连续两拍硬压短句），k≥1 按 min(1, c·k) 抽签，
 *   7–10 字只清零 kShort、不清零 kTiny，≤5 字同时清零两者；多池同时命中按稀有度 tiny > short > burst 只出 1 条；
 * - 招牌词：与 tiny / short 互斥（本拍已强制短句/极短句时不同时禁招牌词，保留短句里的人格口吻）；
 *   在非短句拍中，需最近连续 ≥2 个不同拍均命中白名单（且若提供 signatureRatio 则滑窗拍占比须超标）才触发，
 *   优先仅禁连续两拍重复出现的交集词；若两拍命中的是不同词，仅在连续 ≥3 个不同拍均命中时才提醒最新拍的词。
 */
export function detectRhythmHints(
  recent: readonly LedgerEntry[],
  _now: number,
  options: StyleHintOptions = {},
): StyleRhythmHint[] {
  const allow = options.allowSignatureTokens ?? [];
  const allEligible: LedgerEntry[] = [];
  for (let i = recent.length - 1; i >= 0 && allEligible.length < STYLE_RHYTHM_LOOKBACK_ENTRIES; i--) {
    const entry = recent[i]!;
    if (isShortChatEntry(entry)) allEligible.push(entry);
  }
  if (allEligible.length === 0) return [];

  const beats = groupIntoBeats(allEligible);
  const targets = options.targets ?? DEFAULT_RHYTHM_TARGETS;
  const burstBrake: BurstBrakeMode = options.burstBrake ?? "normal";
  const cooldown = options.cooldown;
  const currentBeatKey = allEligible[0]!.beatId ?? String(allEligible[0]!.at);
  const isProactiveCoolingDown = (code: StyleRhythmHintCode): boolean => {
    if (!cooldown || cooldown.cooldownTicks <= 0) return false;
    const rec = cooldown.lastHints.get(code);
    return rec !== undefined && cooldown.tickSeq - rec.tickSeq <= cooldown.cooldownTicks;
  };
  // 抑制刹车冷却：同一出站拍（或潜水）内不连刹；仅出现「新的出站拍且该拍仍违规」时无视冷却立即复刹
  const isBrakeCoolingDown = (code: StyleRhythmHintCode, hasNewViolation: boolean): boolean => {
    if (!cooldown || cooldown.cooldownTicks <= 0) return false;
    const rec = cooldown.lastHints.get(code);
    if (rec === undefined || cooldown.tickSeq - rec.tickSeq > cooldown.cooldownTicks) return false;
    return rec.lastBeatKey === currentBeatKey || !hasNewViolation;
  };
  const rng = options.rng ?? Math.random;
  const lenOf = (entry: LedgerEntry): number => codePointsOf(entry.text.trim()).length;
  const pityWithCooldown = (ratio: number | undefined, misses: number): number | undefined => {
    const step = solvePrdStep(ratio ?? 0);
    if (!(step > 0)) return undefined;
    if (misses === 0) return 0;
    return Math.min(1, step * misses);
  };

  const kTiny = countSinceLastHit(beats, (beat) => beat.some((entry) => lenOf(entry) <= RHYTHM_TINY_MAX_CODEPOINTS));
  const kShort = countSinceLastHit(beats, (beat) => beat.some((entry) => lenOf(entry) <= RHYTHM_SHORT_MAX_CODEPOINTS));
  const kBurst = countSinceLastHit(beats, (beat) => isBurstBeat(beat));
  const consecutiveBurst = beats.length >= 2 && isBurstBeat(beats[0]!) && isBurstBeat(beats[1]!);
  const burstSample = beats.slice(0, STYLE_RHYTHM_SAMPLE_MAX);
  const burstRatio = burstSample.length > 0 ? burstSample.filter((beat) => isBurstBeat(beat)).length / burstSample.length : 0;
  const burstExcess =
    targets.multiMsgRatio !== undefined
    && targets.multiMsgRatio >= 0
    && burstSample.length >= 3
    && burstRatio > targets.multiMsgRatio;
  const strictSingleBurst =
    burstBrake === "strict"
    && beats.length >= 1
    && isBurstBeat(beats[0]!)
    && (targets.multiMsgRatio === undefined || burstRatio > targets.multiMsgRatio);
  const shouldBrakeBurst =
    burstBrake === "off"
      ? false
      : consecutiveBurst || burstExcess || strictSingleBurst;
  // 稀有度优先级：tiny > short > single（连拆 2 拍 / 滑窗超标 / strict 首拍拆条即刹，阻断 burst）> burst。
  // 主动池在 rng() 抽签前过滤冷却项，防止冷却池饿死后续未冷却池；@ 必答拍（skipLengthHints）跳过 tiny/short。
  const pools: readonly [StyleRhythmHintCode, number | undefined][] = [
    ...(options.skipLengthHints ? [] : ([
      ["style_hint_tiny", pityWithCooldown(targets.tinyRatio, kTiny)],
      ["style_hint_short", pityWithCooldown(targets.shortRatio, kShort)],
    ] as const)),
    ...(shouldBrakeBurst ? [] : ([["style_hint_burst", pityWithCooldown(targets.multiMsgRatio, kBurst)]] as const)),
  ];
  let rhythmHint: StyleRhythmHint | undefined;
  for (const [code, prob] of pools) {
    if (prob === undefined || isProactiveCoolingDown(code)) continue;
    if (rng() < prob) {
      rhythmHint = { code };
      break;
    }
  }
  if (rhythmHint === undefined && shouldBrakeBurst && !isBrakeCoolingDown("style_hint_single", isBurstBeat(beats[0]!))) {
    rhythmHint = { code: "style_hint_single" };
  }

  const hints: StyleRhythmHint[] = [];
  const blocksSignature = rhythmHint?.code === "style_hint_tiny";
  let emittedSignatureSuppress = false;
  let emittedSignatureDry = false;
  if (!blocksSignature && allow.length > 0 && beats.length >= 2) {
    const sampleBeats = beats.slice(0, STYLE_RHYTHM_SAMPLE_MAX);
    const beatTokenLists = sampleBeats.map((beat) => {
      const seen = new Set<string>();
      const tokens: string[] = [];
      for (const entry of beat) {
        for (const token of matchedSignatureTokens(entry.text, allow)) {
          if (seen.has(token)) continue;
          seen.add(token);
          tokens.push(token);
        }
      }
      return tokens;
    });
    const hit0 = beatTokenLists[0]!;
    const hit1 = beatTokenLists[1]!;
    if (hit0.length > 0 && hit1.length > 0 && !isBrakeCoolingDown("style_hint_signature", hit0.length > 0)) {
      const hitBeatCount = beatTokenLists.filter((tokens) => tokens.length > 0).length;
      const ratioOk = targets.signatureRatio === undefined
        || !(targets.signatureRatio > 0)
        || hitBeatCount / sampleBeats.length > targets.signatureRatio;
      if (ratioOk) {
        const set1 = new Set(hit1);
        const repeated = hit0.filter((token) => set1.has(token));
        if (repeated.length > 0) {
          hints.push({ code: "style_hint_signature", tokens: repeated });
          emittedSignatureSuppress = true;
        } else if (beatTokenLists.length >= 3 && beatTokenLists[2]!.length > 0) {
          hints.push({ code: "style_hint_signature", tokens: hit0 });
          emittedSignatureSuppress = true;
        }
      }
    }
    if (
      !emittedSignatureSuppress
      && targets.signatureRatio !== undefined
      && targets.signatureRatio >= 0.15
      && beats.length >= 4
      && !isProactiveCoolingDown("style_hint_signature_dry")
    ) {
      const kSig = countSinceLastHit(
        beats,
        (beat) => beat.some((entry) => matchedSignatureTokens(entry.text, allow).length > 0),
      );
      if (kSig >= 4) {
        hints.push({ code: "style_hint_signature_dry", tokens: allow.slice(0, 5) });
        emittedSignatureDry = true;
      }
    }
  }

  if (
    !blocksSignature
    && !emittedSignatureSuppress
    && !emittedSignatureDry
    && targets.energyRatio !== undefined
    && targets.energyRatio >= 0.2
    && beats.length >= 4
    && !isProactiveCoolingDown("style_hint_energy_dry")
  ) {
    const kEnergy = countSinceLastHit(
      beats,
      (beat) => beat.some((entry) => hasEmotionalEnergy(entry.text)),
    );
    if (kEnergy >= 4) {
      hints.push({ code: "style_hint_energy_dry" });
    }
  }

  if (rhythmHint !== undefined) hints.push(rhythmHint);
  return hints;
}

/** 按字面量 key 查表渲染节奏纠偏尾注（供死文案守卫识别）。 */
export function renderRhythmHints(
  hints: readonly StyleRhythmHint[],
  messages: StyleHintMessages,
  options: { readonly tinyTokens?: readonly string[] } = {},
): string[] {
  const lines: string[] = [];
  for (const hint of hints) {
    switch (hint.code) {
      case "style_hint_signature": {
        const tpl = messages["style_hint_signature"];
        if (tpl) lines.push(renderTemplate(tpl, { tokens: (hint.tokens ?? []).map((t) => `「${t}」`).join("、") }));
        break;
      }
      case "style_hint_tiny": {
        const tinyTokens = options.tinyTokens ?? [];
        if (tinyTokens.length > 0 && messages["style_hint_tiny"]) {
          const examples = tinyTokens.map((token) => `「${token}」`).join("");
          lines.push(renderTemplate(messages["style_hint_tiny"]!, { examples }));
        } else if (messages["style_hint_tiny_plain"]) {
          lines.push(messages["style_hint_tiny_plain"]!);
        }
        break;
      }
      case "style_hint_short": {
        const line = messages["style_hint_short"];
        if (line) lines.push(line);
        break;
      }
      case "style_hint_burst": {
        const line = messages["style_hint_burst"];
        if (line) lines.push(line);
        break;
      }
      case "style_hint_single": {
        const line = messages["style_hint_single"];
        if (line) lines.push(line);
        break;
      }
      case "style_hint_signature_dry": {
        const tpl = messages["style_hint_signature_dry"];
        if (tpl) lines.push(renderTemplate(tpl, { tokens: (hint.tokens ?? []).map((t) => `「${t}」`).join("、") }));
        break;
      }
      case "style_hint_energy_dry": {
        const line = messages["style_hint_energy_dry"];
        if (line) lines.push(line);
        break;
      }
    }
  }
  return lines;
}

/** 自由拍连说软刹：连续插话 ≥ limit（缺省 DEFAULT_STREAK_LIMIT）拍时提醒本拍优先 [潜水] 留白；否则返回 undefined。 */
export function renderStreakBrakeHint(
  consecutiveSpeaks: number,
  messages: StyleHintMessages,
  limit = DEFAULT_STREAK_LIMIT,
): string | undefined {
  if (consecutiveSpeaks < limit) return undefined;
  const tpl = messages["style_hint_streak_brake"];
  return tpl ? renderTemplate(tpl, { count: String(consecutiveSpeaks) }) : undefined;
}

/** [特别关注] 语音提醒的触发概率（10%）：与 [主人] 语音提醒同一套概率尾注机制，同拍只掷一次骰子。 */
export const WATCHED_VOICE_HINT_PROBABILITY = 0.1;

/** 仅群聊 + 有语音能力 + 本轮含 [特别关注] 发言者时按概率触发（`random` 仅供测试注入）。 */
export function shouldHintWatchedVoice(input: {
  readonly isGroup: boolean;
  readonly hasVoiceCapability: boolean;
  readonly hasWatchedSpeaker: boolean;
  readonly probability?: number;
  readonly random?: () => number;
}): boolean {
  if (!input.isGroup || !input.hasVoiceCapability || !input.hasWatchedSpeaker) return false;
  const probability = input.probability ?? WATCHED_VOICE_HINT_PROBABILITY;
  if (!(probability > 0)) return false;
  if (probability >= 1) return true;
  return (input.random ?? Math.random)() < probability;
}

/** 按字面量 key 渲染特别关注语音提示（供死文案守卫识别）。 */
export function renderWatchedVoiceHint(messages: StyleHintMessages): string | undefined {
  return messages["engage_policy_watched_voice"];
}

/** [主人] 语音提醒的触发概率（10%）：只作轻推，避免主人每轮都被推语音。 */
export const MASTER_VOICE_HINT_PROBABILITY = 0.1;

/** 有语音能力 + 本轮含 [主人] 发言者时按概率触发（无语音能力 / 非主人恒不触发；`random` 仅供测试注入）。 */
export function shouldHintMasterVoice(input: {
  readonly hasVoiceCapability: boolean;
  readonly hasMasterSpeaker: boolean;
  readonly probability?: number;
  readonly random?: () => number;
}): boolean {
  if (!input.hasVoiceCapability || !input.hasMasterSpeaker) return false;
  const probability = input.probability ?? MASTER_VOICE_HINT_PROBABILITY;
  if (!(probability > 0)) return false;
  if (probability >= 1) return true;
  return (input.random ?? Math.random)() < probability;
}

/** 按字面量 key 渲染群聊 [主人] 语音提示（供死文案守卫识别）。 */
export function renderMasterVoiceHint(messages: StyleHintMessages): string | undefined {
  return messages["engage_policy_master_voice"];
}

/** 按字面量 key 渲染私聊 [主人] 语音提示（供死文案守卫识别）。 */
export function renderPrivateMasterVoiceHint(messages: StyleHintMessages): string | undefined {
  return messages["private_master_voice_hint"];
}

/**
 * 组合本轮表达意愿尾注（非群聊恒为空数组）：顺序固定为「语音提示 → 表情冷场轻推」；
 * 语音提示同拍至多一条且只掷一次骰子（总概率恒 10%）：本轮有 [特别关注] 发言者时只判特别关注，
 * 未命中绝不回退去掷 [主人] 的骰子；没有特别关注发言者时才按概率给 [主人]（`hasMasterSpeaker` 缺省即不触发）。
 */
export function buildExpressionHintLines(input: {
  readonly isGroup: boolean;
  readonly hasVoiceCapability: boolean;
  readonly hasWatchedSpeaker: boolean;
  readonly hasMasterSpeaker?: boolean;
  readonly random?: () => number;
  readonly recent: readonly LedgerEntry[];
  readonly memeState: MemeDryState;
  readonly now: number;
  readonly messages: StyleHintMessages;
}): string[] {
  if (!input.isGroup) return [];
  const lines: string[] = [];
  if (input.hasWatchedSpeaker) {
    if (shouldHintWatchedVoice({
      isGroup: input.isGroup,
      hasVoiceCapability: input.hasVoiceCapability,
      hasWatchedSpeaker: input.hasWatchedSpeaker,
      random: input.random,
    })) {
      const line = renderWatchedVoiceHint(input.messages);
      if (line) lines.push(line);
    }
  } else if (shouldHintMasterVoice({
    hasVoiceCapability: input.hasVoiceCapability,
    hasMasterSpeaker: input.hasMasterSpeaker === true,
    random: input.random,
  })) {
    const line = renderMasterVoiceHint(input.messages);
    if (line) lines.push(line);
  }
  if (shouldHintMemeDry(input.recent, input.memeState, input.now)) {
    const line = renderMemeDryHint(input.messages);
    if (line) lines.push(line);
  }
  return lines;
}
