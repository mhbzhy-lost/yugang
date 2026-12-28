/**
 * 离线红绿灯风格评测（确定性、零 LLM 调用、严格只读）：
 *
 *   npm run style:eval -- [--days N] [--chatlog-dir <dir>] [--group <id>] [--persona <名>] [--json]
 *
 * 拿真实群聊流水对照人格观测目标（`prompt/personas/<名>/engage.md` 顶部 frontmatter），按群输出红绿灯对照表：
 *  - 数据源：`<chatlog-dir>/<YYYY-MM-DD>/<chatKey>.jsonl` 的鱼出站（`kind: "out"`）；
 *  - 常规出站样本：`kind: "out"`、非空、非 `/` 命令回执、不含链接（新闻播报 / 外链）、非 `pos:` / `neg:` 直通词；
 *  - 指标：常规出站条数、P50 字数（实测 vs 目标）、>28 字占比、≤10 字短句占比、≤5 字极短词占比、字数参差度(IQR比)、
 *    0 标点占比、逗号占比、单段占比、八股修辞 `rhetoric`、硬造比喻 `metaphor`、招牌词 `signature` 及可选多条率；
 *  - 灯：🟢 达标 / 🟡 临界 / 🔴 偏离（阈值见 `lightOf*`），无目标值的指标标「—」。
 *
 * 红线：只用 readFileSync，不写任何文件、不碰 fish.db、不打印任何 key；目录不存在 / 坏行安全降级并附 warnings。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_HOME, PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
export const LONG_MSG_THRESHOLD_CHARS = 28;
export const SHORT_MSG_THRESHOLD_CHARS = 10;
export const TINY_MSG_THRESHOLD_CHARS = 5;
const EMOTIONAL_ENERGY_RE =
  /[！!]|[?？]{2,}|[?？][!！]|[!！][?？]|哈哈|噗|嘻嘻|嘿嘿|哼哼|笑死|乐死|QAQ|TvT|T_T|QwQ|OwO|UwU|orz|OTZ|:\)|:D|\b[xX][dD]\b|\^_\^|\^\^|>_<|≧▽≦|ヽ\([^)\n]*\)ﾉ|\p{Extended_Pictographic}/u;
const NON_PARTICLE_WORDS_RE = /拿捏|捏造|捏脸|捏碎|咯血|咯吱|呐喊|唢呐|啰嗦|吆喝/g;
const SOFT_PARTICLE_RE = /[呀啦咯捏嗷呐嘛哦哟诶欸♪]|(?<!\d)[～~]|[～~](?!\d)/;
export function hasEmotionalEnergy(text: string): boolean { return EMOTIONAL_ENERGY_RE.test(text); }
export function hasSoftParticle(text: string): boolean { return SOFT_PARTICLE_RE.test(text.replace(NON_PARTICLE_WORDS_RE, "")); }
export function hitSignatureTokens(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const norm = (s: string) => s.replace(/～/g, "~").toLowerCase();
  const haystack = norm(text);
  return tokens.some((t) => { const n = norm(t); return n.length > 0 && haystack.includes(n); });
}
export interface PersonaStyleProfile {
  readonly lengthP50?: number;
  readonly longRatio?: number;
  readonly shortRatio?: number;
  readonly tinyRatio?: number;
  readonly multiMsgRatio?: number;
  readonly rhetoricRatio?: number;
  readonly metaphorRatio?: number;
  readonly signatureRatio?: number;
  readonly energyRatio?: number;
  readonly particleRatio?: number;
  readonly speakRate?: number;
  readonly streakLimit?: number;
  readonly signatureTokens: readonly string[];
  readonly tinyTokens?: readonly string[];
}
import {
  detectFishEightLegged,
  detectForcedMetaphor,
  FISH_RHETORIC_KINDS,
  METAPHOR_KINDS,
  type FishRhetoricKind,
  type MetaphorKind,
} from "../src/egress/rhetoric.ts";

export const STYLE_EVAL_DEFAULT_DAYS = 7;
export const STYLE_EVAL_MAX_DAYS = 30;

export type StyleLight = "green" | "yellow" | "red" | "none";
const LIGHT_EMOJI: Readonly<Record<StyleLight, string>> = { green: "🟢", yellow: "🟡", red: "🔴", none: "—" };

export interface StyleEvalArgs {
  readonly days: number;
  readonly chatlogDir: string;
  readonly group?: string;
  readonly persona?: string;
  readonly json: boolean;
}

/** 一条常规出站样本（chatlog 原文）。 */
export interface StyleEvalSample {
  readonly at: number;
  readonly chars: number;
  readonly singleParagraph: boolean;
  readonly zeroPunct: boolean;
  readonly text: string;
  /** 可选：该拍群友原文（供 detectFishEightLegged / detectForcedMetaphor 精确识别 quoted_echo / prefix_parrot）。 */
  readonly peerTexts?: readonly string[];
}

export interface StyleMetric {
  readonly actual: number;
  readonly target?: number;
  readonly light: StyleLight;
}

export interface StyleEvalGroup {
  readonly chatKey: string;
  readonly persona: string;
  readonly hasProfile: boolean;
  readonly samples: number;
  readonly p50: StyleMetric;
  readonly long: StyleMetric;
  readonly zeroPunct: StyleMetric;
  readonly commaRatio: StyleMetric;
  readonly singleParagraph: StyleMetric;
  readonly rhetoric: StyleMetric;
  readonly rhetoricBreakdown: Readonly<Record<FishRhetoricKind, number>>;
  readonly metaphor: StyleMetric;
  readonly metaphorBreakdown: Readonly<Record<MetaphorKind, number>>;
  readonly signatureTokens: readonly string[];
  /** 招牌词占比。 */
  readonly signature: StyleMetric;
  /** 显性情绪张力占比（双向 ±0.10/±0.20）。 */
  readonly energyRatio: StyleMetric;
  /** 软语气词/尾音占比（双向 ±0.10/±0.20）。 */
  readonly particleRatio: StyleMetric;
  /** 可选：自由拍开口率（仅当传入 totalBeats > 0 时计算）。 */
  readonly speakRate?: StyleMetric;
  /** 可选：非文字表达率（say_meme/say_voice/react 成功次数 ÷ spokeBeats；spokeBeats === 0 时为 0）。 */
  readonly mediaRate?: number;
  /** 极短词占比（≤5 字）；target 仅当人格声明 tinyRatio 时存在。 */
  readonly tinyRatio: { readonly actual: number; readonly target?: number };
  /** 短句占比（≤10 字）；target 仅当人格声明 shortRatio 时存在。 */
  readonly shortRatio: { readonly actual: number; readonly target?: number };
  /** 字数参差度（IQR 比），纯观测无 target。 */
  readonly lengthIqrRatio: number;
  /** 可选：仅当提供了 roundSpokeCounts 时计算并渲染。 */
  readonly multiMsgRatio?: { readonly actual: number; readonly target?: number; readonly burstMean: number };
}

export interface StyleEvalReport {
  readonly window: { readonly fromDay: string; readonly toDay: string; readonly days: number };
  readonly chatlogDir: string;
  readonly group?: string;
  readonly persona?: string;
  readonly warnings: readonly string[];
  readonly groups: readonly StyleEvalGroup[];
}

// ───────────────────────── 纯数学统计 ─────────────────────────

/** 码点中位数：偶数条取中间两条均值四舍五入。 */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** 精确 R-7 线性插值分位数（q ∈ [0, 1]）。 */
export function quantileOf(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const clamped = Math.max(0, Math.min(1, q));
  const pos = (sorted.length - 1) * clamped;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** 字数四分位距比 `(p75 - p25) / p50`（分母 ≤ 0 返回 0）。 */
export function iqrRatioOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const p50 = quantileOf(values, 0.5);
  if (p50 <= 0) return 0;
  return (quantileOf(values, 0.75) - quantileOf(values, 0.25)) / p50;
}

/** 近 N 个本地日目录名（升序 YYYY-MM-DD）。 */
export function styleEvalWindowDays(now: number, days: number): string[] {
  const out: string[] = [];
  const pad = (n: number): string => String(n).padStart(2, "0");
  const base = new Date(now);
  base.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86_400_000);
    out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return out;
}

// ───────────────────────── 参数 ─────────────────────────

export function parseStyleEvalArgs(args: readonly string[]): StyleEvalArgs {
  let days: number | undefined;
  let chatlogDir: string | undefined;
  let group: string | undefined;
  let persona: string | undefined;
  let json = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = (): string => {
      const raw = inline !== undefined ? inline : args[i + 1];
      if (raw === undefined || raw.length === 0) throw new Error(`参数 ${flag} 缺少值`);
      if (inline === undefined) i += 1;
      return raw;
    };
    if (seen.has(flag)) throw new Error(`参数重复：${flag}`);
    seen.add(flag);
    switch (flag) {
      case "--days": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 1 || raw > STYLE_EVAL_MAX_DAYS) {
          throw new Error(`--days 必须是 1..${STYLE_EVAL_MAX_DAYS} 的整数，收到：${raw}`);
        }
        days = raw;
        break;
      }
      case "--chatlog-dir":
        chatlogDir = takeValue();
        break;
      case "--group":
        group = takeValue();
        break;
      case "--persona":
        persona = takeValue();
        break;
      case "--json":
        json = true;
        break;
      case "--help":
      case "-h":
        throw new StyleEvalHelp();
      default:
        throw new Error(`不认识的参数：${arg}（--help 查看用法）`);
    }
  }
  return {
    days: days ?? STYLE_EVAL_DEFAULT_DAYS,
    chatlogDir: chatlogDir ?? join(DATA_HOME, "chatlog"),
    ...(group !== undefined ? { group } : {}),
    ...(persona !== undefined ? { persona } : {}),
    json,
  };
}

export class StyleEvalHelp extends Error {
  constructor() {
    super("help");
    this.name = "StyleEvalHelp";
  }
}

export function styleEvalUsage(): string {
  return `用法：npm run style:eval -- [选项]

选项：
  --days <N>              统计窗口：近 N 个本地日（1–${STYLE_EVAL_MAX_DAYS}，缺省 ${STYLE_EVAL_DEFAULT_DAYS}）
  --chatlog-dir <dir>     原话簿目录（缺省 <数据目录>/chatlog，按 <YYYY-MM-DD>/<chatKey>.jsonl）
  --group <id>            只看某个群（群号或完整 chatKey，可带 #人格 后缀）
  --persona <名>          指定对照人格（缺省按「默认」目标评测）
  --json                  输出 JSON 报表对象
  --help                  打印本说明

严格只读：只读 chatlog，不调模型、不写任何文件、不碰 fish.db。`;
}

// ───────────────────────── 数据源 ─────────────────────────

interface ChatlogLine {
  readonly at: number;
  readonly chat: string;
  readonly text: string;
  readonly kind: "in" | "out";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读 chatlog 目录近 N 天的全部出站行，按 chatKey 分组（升序）；坏行跳过并计数。 */
export function loadChatlogOutbound(
  dir: string,
  days: readonly string[],
  options: { readonly groupMatch?: (chatKey: string) => boolean } = {},
): { readonly byChat: ReadonlyMap<string, ChatlogLine[]>; readonly badLines: number } {
  const byChat = new Map<string, ChatlogLine[]>();
  let badLines = 0;
  if (!existsSync(dir)) return { byChat, badLines };
  for (const day of days) {
    const dayDir = join(dir, day);
    if (!existsSync(dayDir)) continue;
    for (const name of readdirSync(dayDir).sort()) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dayDir, name);
      let lines: string[];
      try {
        lines = readFileSync(file, "utf8").split("\n");
      } catch {
        badLines += 1;
        continue;
      }
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          badLines += 1;
          continue;
        }
        if (!isRecord(parsed) || typeof parsed.at !== "number" || typeof parsed.chat !== "string" || typeof parsed.text !== "string") {
          badLines += 1;
          continue;
        }
        if (parsed.kind !== "out") continue;
        if (options.groupMatch !== undefined && !options.groupMatch(parsed.chat)) continue;
        const list = byChat.get(parsed.chat);
        const entry: ChatlogLine = { at: parsed.at, chat: parsed.chat, text: parsed.text, kind: "out" };
        if (list) list.push(entry);
        else byChat.set(parsed.chat, [entry]);
      }
    }
  }
  for (const list of byChat.values()) list.sort((a, b) => a.at - b.at);
  return { byChat, badLines };
}

/** 群过滤：接受群号（659976571）、完整 chatKey（qq:group:659976571）或带人格后缀；缺省不过滤。 */
export function groupMatcherOf(group: string | undefined): ((chatKey: string) => boolean) | undefined {
  if (group === undefined || group.length === 0) return undefined;
  const base = group.includes("#") ? group.slice(0, group.indexOf("#")) : group;
  const expected = /^\d+$/.test(base) ? `qq:group:${base}` : base;
  return (chatKey: string) => {
    const plain = chatKey.includes("#") ? chatKey.slice(0, chatKey.indexOf("#")) : chatKey;
    return plain === expected || chatKey === group;
  };
}

// ───────────────────────── 样本与统计 ─────────────────────────

const URL_RE = /https?:\/\//i;
const PUNCT_RE = /[，。！？、；：,.!?;:…～~「」『』“”‘’（）()《》〈〉【】—\-]/u;
const MECHANICAL_PREFIX_RE = /^(\/|pos:|neg:|\[[a-z_-]+\])/i;

/** 是否是常规闲聊出站（排除命令回执、直通词、带链接播报、空文本）。 */
export function isRegularOutbound(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (MECHANICAL_PREFIX_RE.test(trimmed)) return false;
  if (URL_RE.test(trimmed)) return false;
  return true;
}

export function zeroPunctuation(text: string): boolean {
  return !PUNCT_RE.test(text);
}

/** 单段：无换行。 */
export function singleParagraph(text: string): boolean {
  return !/[\r\n]/.test(text.trim());
}

/** 把 chatlog 出站行变成样本。 */
export function buildStyleSamples(outbound: readonly ChatlogLine[]): StyleEvalSample[] {
  const samples: StyleEvalSample[] = [];
  for (const entry of outbound) {
    if (!isRegularOutbound(entry.text)) continue;
    const text = entry.text.trim();
    samples.push({
      at: entry.at,
      chars: [...text].length,
      singleParagraph: singleParagraph(text),
      zeroPunct: zeroPunctuation(text),
      text,
    });
  }
  return samples;
}

// ───────────────────────── 红绿灯 ─────────────────────────

function ratioMetric(actual: number, target: number | undefined, green: number, yellow: number): StyleMetric {
  if (target === undefined) return { actual, light: "none" };
  const diff = actual - target;
  const light: StyleLight = diff <= green ? "green" : diff <= yellow ? "yellow" : "red";
  return { actual, target, light };
}

/** 字数中位数：在目标 ±30%（且至少 ±3 字）内 🟢，±60%（至少 ±6 字）内 🟡，否则 🔴。 */
export function lightOfP50(actual: number, target: number | undefined): StyleMetric {
  if (target === undefined) return { actual, light: "none" };
  const diff = Math.abs(actual - target);
  const green = Math.max(3, Math.round(target * 0.3));
  const yellow = Math.max(6, Math.round(target * 0.6));
  return { actual, target, light: diff <= green ? "green" : diff <= yellow ? "yellow" : "red" };
}

/** 占比类：超出目标 ≤ 0.10 🟢，≤ 0.20 🟡，否则 🔴（双向：过低同样算偏离，用绝对差）。 */
export function lightOfRatio(actual: number, target: number | undefined): StyleMetric {
  if (target === undefined) return { actual, light: "none" };
  const diff = Math.abs(actual - target);
  return { actual, target, light: diff <= 0.1 ? "green" : diff <= 0.2 ? "yellow" : "red" };
}

/** 极短词占比（`tiny_ratio`）：带硬下限保底的非对称红绿灯。 */
export function lightOfTinyRatio(actual: number, target: number | undefined): StyleMetric {
  if (target === undefined) return { actual, light: "none" };
  if (target === 0) return lightOfRatio(actual, 0);
  const eps = 1e-9;
  let light: StyleLight;
  if (actual <= 0 || actual < target * 0.5 - eps) light = "red";
  else if (actual < target - eps) light = "yellow";
  else if (actual <= target + 0.12 + eps) light = "green";
  else if (actual <= target + 0.22 + eps) light = "yellow";
  else light = "red";
  return { actual, target, light };
}

/** 比喻占比（`metaphor_ratio`，单向上限）。 */
export function lightOfMetaphorRatio(actual: number, target: number | undefined): StyleMetric {
  return ratioMetric(actual, target, 0.05 + 1e-9, 0.12 + 1e-9);
}

export function evaluateStyleGroup(
  samples: readonly StyleEvalSample[],
  profile: PersonaStyleProfile | undefined,
  chatKey: string,
  persona: string,
  options: {
    readonly roundSpokeCounts?: readonly number[];
    readonly totalBeats?: number;
    readonly spokeBeats?: number;
    readonly expressiveMediaCount?: number;
  } = {},
): StyleEvalGroup {
  const chars = samples.map((s) => s.chars);
  const p50 = medianOf(chars);
  const longRatio = chars.length === 0 ? 0 : chars.filter((n) => n > LONG_MSG_THRESHOLD_CHARS).length / chars.length;
  const zeroPunct = samples.length === 0 ? 0 : samples.filter((s) => s.zeroPunct).length / samples.length;
  const commaRatio = samples.length === 0 ? 0 : samples.filter((s) => s.text.includes("，") || s.text.includes(",")).length / samples.length;
  const single = samples.length === 0 ? 0 : samples.filter((s) => s.singleParagraph).length / samples.length;
  const rhetoricBreakdown: Record<FishRhetoricKind, number> = {
    quoted_echo: 0,
    demonstrative_judge: 0,
    forced_simile: 0,
    prefix_parrot: 0,
  };
  let rhetoricHits = 0;
  for (const s of samples) {
    const kind = detectFishEightLegged(s.text, s.peerTexts);
    if (kind !== null) {
      rhetoricHits += 1;
      rhetoricBreakdown[kind] += 1;
    }
  }
  const rhetoricActual = samples.length === 0 ? 0 : rhetoricHits / samples.length;
  const rhetoric = ratioMetric(rhetoricActual, profile?.rhetoricRatio, 0.1, 0.2);
  const metaphorBreakdown: Record<MetaphorKind, number> = {
    explicit_simile: 0,
    analogy_frame: 0,
    domain_metaphor: 0,
  };
  let metaphorHits = 0;
  for (const s of samples) {
    const kind = detectForcedMetaphor(s.text, s.peerTexts);
    if (kind !== null) {
      metaphorHits += 1;
      metaphorBreakdown[kind] += 1;
    }
  }
  const metaphorActual = samples.length === 0 ? 0 : metaphorHits / samples.length;
  const metaphor = lightOfMetaphorRatio(metaphorActual, profile?.metaphorRatio);
  const tokens = profile?.signatureTokens ?? [];
  const signature = samples.length === 0 || tokens.length === 0
    ? 0
    : samples.filter((s) => hitSignatureTokens(s.text, tokens)).length / samples.length;
  const energyActual = samples.length === 0
    ? 0
    : samples.filter((s) => hasEmotionalEnergy(s.text)).length / samples.length;
  const particleActual = samples.length === 0
    ? 0
    : samples.filter((s) => hasSoftParticle(s.text)).length / samples.length;
  const speakRate =
    options.totalBeats !== undefined && options.totalBeats > 0
      ? lightOfRatio((options.spokeBeats ?? 0) / options.totalBeats, profile?.speakRate)
      : undefined;
  const mediaRate =
    options.expressiveMediaCount !== undefined
      ? ((options.spokeBeats ?? 0) > 0 ? options.expressiveMediaCount / options.spokeBeats! : 0)
      : undefined;
  const tinyActual = chars.length === 0 ? 0 : chars.filter((n) => n <= TINY_MSG_THRESHOLD_CHARS).length / chars.length;
  const shortActual = chars.length === 0 ? 0 : chars.filter((n) => n <= SHORT_MSG_THRESHOLD_CHARS).length / chars.length;
  const spokeCounts = (options.roundSpokeCounts ?? []).filter((n) => n > 0);
  const multiMsgRatio = spokeCounts.length > 0
    ? {
        actual: spokeCounts.filter((n) => n >= 2).length / spokeCounts.length,
        ...(profile?.multiMsgRatio !== undefined ? { target: profile.multiMsgRatio } : {}),
        burstMean: spokeCounts.reduce((sum, n) => sum + n, 0) / spokeCounts.length,
      }
    : undefined;
  return {
    chatKey,
    persona,
    hasProfile: profile !== undefined,
    samples: samples.length,
    p50: lightOfP50(p50, profile?.lengthP50),
    long: ratioMetric(longRatio, profile?.longRatio, 0.1, 0.2),
    zeroPunct: { actual: zeroPunct, light: "none" },
    commaRatio: { actual: commaRatio, light: "none" },
    singleParagraph: { actual: single, light: "none" },
    rhetoric,
    rhetoricBreakdown,
    metaphor,
    metaphorBreakdown,
    signatureTokens: tokens,
    signature: profile === undefined || tokens.length === 0 || profile.signatureRatio === undefined
      ? { actual: signature, light: "none" }
      : lightOfRatio(signature, profile.signatureRatio),
    energyRatio: lightOfRatio(energyActual, profile?.energyRatio),
    particleRatio: lightOfRatio(particleActual, profile?.particleRatio),
    ...(speakRate !== undefined ? { speakRate } : {}),
    ...(mediaRate !== undefined ? { mediaRate } : {}),
    tinyRatio: { actual: tinyActual, ...(profile?.tinyRatio !== undefined ? { target: profile.tinyRatio } : {}) },
    shortRatio: { actual: shortActual, ...(profile?.shortRatio !== undefined ? { target: profile.shortRatio } : {}) },
    lengthIqrRatio: iqrRatioOf(chars),
    ...(multiMsgRatio !== undefined ? { multiMsgRatio } : {}),
  };
}

// ───────────────────────── 总装 ─────────────────────────

export function evaluateStyleLogs(
  options: {
    readonly days?: number;
    readonly now?: number;
    readonly chatlogDir: string;
    readonly group?: string;
    readonly persona?: string;
    readonly prompts?: ReturnType<typeof loadPrompts>;
  },
): StyleEvalReport {
  const now = options.now ?? Date.now();
  const days = options.days ?? STYLE_EVAL_DEFAULT_DAYS;
  const windowDays = styleEvalWindowDays(now, days);
  const warnings: string[] = [];
  const prompts = options.prompts ?? loadPrompts(PROMPT_ROOT);
  const groupMatch = groupMatcherOf(options.group);
  const { byChat, badLines } = loadChatlogOutbound(options.chatlogDir, windowDays, groupMatch ? { groupMatch } : {});
  if (!existsSync(options.chatlogDir)) warnings.push(`原话簿目录不存在：${options.chatlogDir}`);
  if (badLines > 0) warnings.push(`原话簿坏行 / 坏文件跳过 ${badLines} 处`);

  const groups: StyleEvalGroup[] = [];
  void prompts;
  for (const chatKey of [...byChat.keys()].sort()) {
    const persona = options.persona ?? "默认";
    const profile: PersonaStyleProfile | undefined = undefined;
    const samples = buildStyleSamples(byChat.get(chatKey) ?? []);
    groups.push(evaluateStyleGroup(samples, profile, chatKey, persona));
  }
  if (groups.length === 0) warnings.push("窗口内没有任何常规出站记录");
  return {
    window: { fromDay: windowDays[0]!, toDay: windowDays[windowDays.length - 1]!, days },
    chatlogDir: options.chatlogDir,
    ...(options.group !== undefined ? { group: options.group } : {}),
    ...(options.persona !== undefined ? { persona: options.persona } : {}),
    warnings,
    groups,
  };
}

// ───────────────────────── 渲染 ─────────────────────────

const pct = (n: number): string => `${Math.round(n * 100)}%`;

function row(name: string, metric: StyleMetric, fmt: (n: number) => string = pct): string {
  const actual = fmt(metric.actual).padStart(6);
  const target = metric.target === undefined ? "     —" : fmt(metric.target).padStart(6);
  return `  ${name.padEnd(18)} ${actual}  ${target}  ${LIGHT_EMOJI[metric.light]}`;
}

export function renderStyleEvalReport(report: StyleEvalReport): string {
  const out: string[] = [];
  out.push(`== 离线风格红绿灯评测：${report.window.fromDay} .. ${report.window.toDay}（${report.window.days} 天）`);
  out.push(`   原话簿 ${report.chatlogDir}`);
  for (const warning of report.warnings) out.push(`   ⚠ ${warning}`);
  if (report.groups.length === 0) return out.join("\n");
  out.push("");
  out.push("  指标                 实测     目标     灯");
  for (const g of report.groups) {
    out.push(`-- 群 ${g.chatKey}（人格：${g.persona}${g.hasProfile ? "" : "，无观测目标 → 目标列全为 —"}；常规出站 ${g.samples} 条）`);
    out.push(row("P50 字数", g.p50, String));
    out.push(row(`>${LONG_MSG_THRESHOLD_CHARS}字占比`, g.long));
    out.push(row(`短句占比(≤${SHORT_MSG_THRESHOLD_CHARS}字)`, lightOfRatio(g.shortRatio.actual, g.shortRatio.target)));
    out.push(row(`极短词占比(≤${TINY_MSG_THRESHOLD_CHARS}字)`, lightOfTinyRatio(g.tinyRatio.actual, g.tinyRatio.target)));
    out.push(row("字数参差度(IQR比)", { actual: g.lengthIqrRatio, light: "none" }, (n) => n.toFixed(2)));
    out.push(row("0标点占比", g.zeroPunct));
    out.push(row("逗号占比", g.commaRatio));
    out.push(row("单段占比", g.singleParagraph));
    const breakdownTotal = FISH_RHETORIC_KINDS.reduce((sum, kind) => sum + g.rhetoricBreakdown[kind], 0);
    const breakdownNote = breakdownTotal > 0
      ? `（引号${g.rhetoricBreakdown.quoted_echo}/指点${g.rhetoricBreakdown.demonstrative_judge}/夸张${g.rhetoricBreakdown.forced_simile}/复读${g.rhetoricBreakdown.prefix_parrot}）`
      : "";
    out.push(`${row("评委修辞占比", g.rhetoric)}${breakdownNote}`);
    const metaphorTotal = METAPHOR_KINDS.reduce((sum, kind) => sum + g.metaphorBreakdown[kind], 0);
    const metaphorNote = metaphorTotal > 0
      ? `（明喻${g.metaphorBreakdown.explicit_simile}/设喻${g.metaphorBreakdown.analogy_frame}/套路喻${g.metaphorBreakdown.domain_metaphor}）`
      : "";
    out.push(`${row("比喻占比", g.metaphor)}${metaphorNote}`);
    out.push(row(`招牌词占比${g.signatureTokens.length > 0 ? `(${g.signatureTokens.join("/")})` : "(无)"}`, g.signature));
    out.push(row("情绪张力占比", g.energyRatio));
    out.push(row("语气词占比", g.particleRatio));
    if (g.speakRate !== undefined) {
      out.push(row("自由拍开口率", g.speakRate));
    }
    if (g.mediaRate !== undefined) {
      out.push(row("非文字表达率", { actual: g.mediaRate, light: "none" }));
    }
    if (g.multiMsgRatio !== undefined) {
      out.push(row(`多条率(均${g.multiMsgRatio.burstMean.toFixed(2)}条)`, lightOfRatio(g.multiMsgRatio.actual, g.multiMsgRatio.target)));
    }
  }
  return out.join("\n");
}

export function styleEvalLightSummary(report: StyleEvalReport): { green: number; yellow: number; red: number } {
  const summary = { green: 0, yellow: 0, red: 0 };
  for (const g of report.groups) {
    const metrics: StyleMetric[] = [
      g.p50,
      g.long,
      g.signature,
      g.energyRatio,
      g.particleRatio,
      ...(g.speakRate !== undefined ? [g.speakRate] : []),
      g.rhetoric,
      g.metaphor,
      lightOfTinyRatio(g.tinyRatio.actual, g.tinyRatio.target),
      lightOfRatio(g.shortRatio.actual, g.shortRatio.target),
      ...(g.multiMsgRatio !== undefined ? [lightOfRatio(g.multiMsgRatio.actual, g.multiMsgRatio.target)] : []),
    ];
    for (const metric of metrics) {
      if (metric.light === "green") summary.green += 1;
      else if (metric.light === "yellow") summary.yellow += 1;
      else if (metric.light === "red") summary.red += 1;
    }
  }
  return summary;
}

// ───────────────────────── CLI ─────────────────────────

function main(argv: readonly string[]): number {
  let args: StyleEvalArgs;
  try {
    args = parseStyleEvalArgs(argv);
  } catch (error) {
    if (error instanceof StyleEvalHelp) {
      console.log(styleEvalUsage());
      return 0;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const report = evaluateStyleLogs(args);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(renderStyleEvalReport(report));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
