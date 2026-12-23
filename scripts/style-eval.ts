/**
 * 离线红绿灯风格评测（确定性、零 LLM 调用、严格只读）：
 *
 *   npm run style:eval -- [--days N] [--chatlog-dir <dir>] [--planner-log-dir <dir>] [--group <id>] [--persona <名>] [--json]
 *
 * 拿真实群聊流水对照人格量化资产（`prompt/personas/<名>/engage.md` 顶部 frontmatter），按群输出红绿灯对照表：
 *  - 数据源：`<chatlog-dir>/<YYYY-MM-DD>/<chatKey>.jsonl` 的鱼出站（`kind: "out"`）+ `<planner-log-dir>/<YYYY-MM-DD>.jsonl`
 *    的 decision / outcome（按 beatId 关联，给常规出站归因 Planner 的 `move`）；
 *  - 常规出站样本：`kind: "out"`、非空、非 `/` 命令回执、不含链接（新闻播报 / 外链）、非 `pos:` / `neg:` 直通词；
 *  - 指标：常规出站条数、P50 字数（实测 vs 目标）、>28 字占比、0 标点占比、单段占比、5 种 move 占比（实测 vs 目标）、招牌词占比；
 *  - 灯：🟢 达标 / 🟡 临界 / 🔴 偏离（阈值见 `lightOf*`），无目标值的指标（0 标点 / 单段）与样本不足（move 归因 < 4）标「—」。
 *
 * 人格缺省按 planner-log 里该群 decision 记录出现最多的 `persona`；`--persona` 可强制。
 * 红线：只用 readFileSync，不写任何文件、不碰 fish.db、不打印任何 key；目录不存在 / 坏行安全降级并附 warnings。
 * 纯函数全部导出供单测（test/engage-profile.test.ts）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_HOME, PLANNER_LOG_DIR, PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts, personaStyleProfileOf, type PersonaStyleProfile } from "../src/prompt/index.ts";
import { hitSignatureTokens, iqrRatioOf, medianOf, STYLE_DRIFT_MIN_SAMPLES } from "../src/engage-policy/style-drift.ts";
import { LONG_MSG_THRESHOLD_CHARS, SHORT_MSG_THRESHOLD_CHARS, TINY_MSG_THRESHOLD_CHARS } from "../src/prompt/engage-profile.ts";
import { loadPlannerAuditRecords, plannerWindowDays } from "../src/engage-policy/audit-report.ts";
import type { PlannerDecisionRecord, PlannerOutcomeRecord } from "../src/engage-policy/audit-log.ts";
import { ENGAGE_REPLY_MOVES, type EngageReplyMove } from "../src/engage-policy/types.ts";
import {
  detectFishEightLegged,
  detectForcedMetaphor,
  FISH_RHETORIC_KINDS,
  METAPHOR_KINDS,
  type FishRhetoricKind,
  type MetaphorKind,
} from "../src/egress/rhetoric.ts";
import { sanitizeExternalText } from "../src/external/sanitize.ts";

export const STYLE_EVAL_DEFAULT_DAYS = 7;
export const STYLE_EVAL_MAX_DAYS = 30;

export type StyleLight = "green" | "yellow" | "red" | "none";
const LIGHT_EMOJI: Readonly<Record<StyleLight, string>> = { green: "🟢", yellow: "🟡", red: "🔴", none: "—" };

export interface StyleEvalArgs {
  readonly days: number;
  readonly chatlogDir: string;
  readonly plannerLogDir: string;
  readonly group?: string;
  readonly persona?: string;
  readonly json: boolean;
}

/** 一条常规出站样本（chatlog 原文 + 可选 move 归因）。 */
export interface StyleEvalSample {
  readonly at: number;
  readonly chars: number;
  readonly singleParagraph: boolean;
  readonly zeroPunct: boolean;
  readonly move?: EngageReplyMove;
  readonly text: string;
  /** 归因拍的群友原文（供 detectFishEightLegged 精确识别 quoted_echo / prefix_parrot）。 */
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
  /** move 归因样本数（分母）。 */
  readonly moveSamples: number;
  readonly moves: Readonly<Record<EngageReplyMove, StyleMetric>>;
  readonly signatureTokens: readonly string[];
  readonly signature: StyleMetric;
  /** 可选：仅当人格声明 tinyRatio 时计算并渲染（≤5 字极短词占比，采用带硬下限的非对称红绿灯）。 */
  readonly tinyRatio?: { readonly actual: number; readonly target: number };
  /** 可选：仅当人格声明 shortRatio 时计算并渲染。 */
  readonly shortRatio?: { readonly actual: number; readonly target: number };
  /** 纯观测：仅当人格声明 shortRatio 或 tinyRatio 时一并记录实测字数参差度（IQR 比），不作控制旋钮、无 target。 */
  readonly lengthIqrRatio?: number;
  /** 可选：仅当人格声明 multiMsgRatio 且提供了 roundSpokeCounts 时计算并渲染。 */
  readonly multiMsgRatio?: { readonly actual: number; readonly target: number; readonly burstMean: number };
}

export interface StyleEvalReport {
  readonly window: { readonly fromDay: string; readonly toDay: string; readonly days: number };
  readonly chatlogDir: string;
  readonly plannerLogDir: string;
  readonly group?: string;
  readonly persona?: string;
  readonly warnings: readonly string[];
  readonly groups: readonly StyleEvalGroup[];
}

// ───────────────────────── 参数 ─────────────────────────

export function parseStyleEvalArgs(args: readonly string[]): StyleEvalArgs {
  let days: number | undefined;
  let chatlogDir: string | undefined;
  let plannerLogDir: string | undefined;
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
      case "--planner-log-dir":
        plannerLogDir = takeValue();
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
    plannerLogDir: plannerLogDir ?? PLANNER_LOG_DIR,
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
  --planner-log-dir <dir> Planner 审计目录（缺省 <数据目录>/planner-log）
  --group <id>            只看某个群（群号或完整 chatKey，可带 #人格 后缀）
  --persona <名>          强制人格（缺省按 planner-log 里该群最新 decision 的 persona）
  --json                  输出 JSON 报表对象
  --help                  打印本说明

严格只读：只读 chatlog 与 planner-log，不调模型、不写任何文件、不碰 fish.db。`;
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

/** 文本指纹：清洗后前 16 个码点（用于 outcome.firstSpoken 与 chatlog 原文对账）。 */
function fingerprintOf(text: string): string {
  return [...sanitizeExternalText(text, { maxLen: 64 }).replace(/\s+/g, "")].slice(0, 16).join("");
}

export interface BeatAttribution {
  readonly chatKey: string;
  readonly move?: EngageReplyMove;
  readonly persona?: string;
  readonly fromTs: number;
  readonly toTs: number;
  readonly spokeCount: number;
  readonly peerTexts?: readonly string[];
  readonly fingerprints: readonly string[];
}

const PENDING_PEER_TEXTS_MAX = 20;

/**
 * 把 planner-log 的 decision / outcome 按 beatId 关联成「放行拍」：有 move / persona / 决策时刻 / 轮结束时刻 / 首句指纹，
 * 供 chatlog 出站行归因（指纹优先 + 时间窗约束，多气泡拍后续句时间窗兜底）。只收 spokeCount > 0 且非 error / aborted 的轮。
 * 同时按 chatKey 时间升序补齐跳拍 backlog：skip 拍 items 暂存 pending（上限 20），allow 拍合并 pending + 本拍 items 后清空 pending。
 */
export function buildBeatAttributions(records: readonly (PlannerDecisionRecord | PlannerOutcomeRecord)[]): Map<string, BeatAttribution> {
  const decisions = new Map<string, PlannerDecisionRecord>();
  const orderedDecisions: PlannerDecisionRecord[] = [];
  for (const record of records) {
    if (record.kind === "decision") {
      decisions.set(record.beatId, record);
      orderedDecisions.push(record);
    }
  }
  orderedDecisions.sort((a, b) => a.ts - b.ts);
  const pendingByChat = new Map<string, string[]>();
  const mergedPeerTextsByBeat = new Map<string, string[]>();
  for (const decision of orderedDecisions) {
    const ownTexts = decision.items?.map((item) => item.text).filter((text) => text.length > 0) ?? [];
    if (decision.action === "skip") {
      if (ownTexts.length === 0) continue;
      const pending = pendingByChat.get(decision.chatKey) ?? [];
      pending.push(...ownTexts);
      if (pending.length > PENDING_PEER_TEXTS_MAX) {
        pending.splice(0, pending.length - PENDING_PEER_TEXTS_MAX);
      }
      pendingByChat.set(decision.chatKey, pending);
    } else if (decision.action === "allow") {
      const pending = pendingByChat.get(decision.chatKey);
      const merged = pending && pending.length > 0 ? [...pending, ...ownTexts] : ownTexts;
      pendingByChat.delete(decision.chatKey);
      if (merged.length > 0) mergedPeerTextsByBeat.set(decision.beatId, merged);
    }
  }
  const beats = new Map<string, BeatAttribution>();
  for (const record of records) {
    if (record.kind !== "outcome" || record.spokeCount <= 0) continue;
    if (record.status !== undefined && record.status !== "done") continue;
    const decision = decisions.get(record.beatId);
    if (decision === undefined) continue;
    const peerTexts = mergedPeerTextsByBeat.get(record.beatId);
    beats.set(record.beatId, {
      chatKey: decision.chatKey,
      ...(decision.move !== undefined ? { move: decision.move } : {}),
      ...(decision.persona !== undefined ? { persona: decision.persona } : {}),
      fromTs: decision.ts,
      toTs: record.ts,
      spokeCount: record.spokeCount,
      ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
      fingerprints: record.firstSpoken !== undefined ? [fingerprintOf(record.firstSpoken)] : [],
    });
  }
  return beats;
}

/** 给一条 chatlog 出站行找归因拍：指纹与兜底均受时间窗 [fromTs − 2s, toTs + 3s] 约束；允许无指纹拍或多气泡拍后续句走时间窗归因。 */
function attributeBeat(entry: ChatlogLine, beatsByChat: ReadonlyMap<string, BeatAttribution[]>, chatKey: string): BeatAttribution | undefined {
  const beats = beatsByChat.get(chatKey);
  if (!beats || beats.length === 0) return undefined;
  const inWindow = (beat: BeatAttribution): boolean =>
    entry.at >= beat.fromTs - 2_000 && entry.at <= beat.toTs + 3_000;
  const fp = fingerprintOf(entry.text);
  const byPrint = beats.find((beat) => inWindow(beat) && beat.fingerprints.some((x) => x.length > 0 && x === fp));
  if (byPrint) return byPrint;
  return beats.find((beat) => (beat.fingerprints.length === 0 || beat.spokeCount > 1) && inWindow(beat));
}

/** 把 chatlog 出站行变成样本（带 move 归因）。 */
export function buildStyleSamples(
  outbound: readonly ChatlogLine[],
  chatKey: string,
  beats: ReadonlyMap<string, BeatAttribution[]>,
): StyleEvalSample[] {
  const samples: StyleEvalSample[] = [];
  for (const entry of outbound) {
    if (!isRegularOutbound(entry.text)) continue;
    const text = entry.text.trim();
    const beat = attributeBeat(entry, beats, chatKey);
    samples.push({
      at: entry.at,
      chars: [...text].length,
      singleParagraph: singleParagraph(text),
      zeroPunct: zeroPunctuation(text),
      ...(beat?.move !== undefined ? { move: beat.move } : {}),
      ...(beat?.peerTexts !== undefined && beat.peerTexts.length > 0 ? { peerTexts: beat.peerTexts } : {}),
      text,
    });
  }
  return samples;
}

/** 该群最新一条带 persona 的 decision 记录的人格名（缺省按 planner-log 该群最新人格匹配）。 */
export function latestPersonaOf(records: readonly (PlannerDecisionRecord | PlannerOutcomeRecord)[], chatKey: string): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (record.kind === "decision" && record.chatKey === chatKey && record.persona !== undefined && record.persona.length > 0) return record.persona;
  }
  return undefined;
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

/**
 * 极短词占比（`tiny_ratio`，如 5%–10%）：带硬下限保底的非对称红绿灯，防止通用 ±10% 容差让 0% 混成假绿灯——
 *  - target === 0：退回 lightOfRatio；
 *  - actual === 0 或 < target × 0.5：🔴（完全缺失极短脱口反应）；
 *  - target × 0.5 ≤ actual < target：🟡（偏少）；
 *  - target ≤ actual ≤ target + 0.12：🟢（既有活人脱口词，又不水群）；
 *  - target + 0.12 < actual ≤ target + 0.22：🟡（偏碎）；
 *  - actual > target + 0.22：🔴（坍缩为低质碎语刷屏）。
 */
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

/**
 * 比喻占比（`metaphor_ratio`，单向上限，真实群友基线 ~0%–0.2%）：
 *  - 未配置 target：仅观测实测值与三子项拆解（light = "none"）；
 *  - actual ≤ target + 0.05：🟢（平实说事，偶有 1 条临界不误罚）；
 *  - target + 0.05 < actual ≤ target + 0.12：🟡（比喻偏密）；
 *  - actual > target + 0.12：🔴（AI 打比方/设喻癖明显）。
 */
export function lightOfMetaphorRatio(actual: number, target: number | undefined): StyleMetric {
  return ratioMetric(actual, target, 0.05 + 1e-9, 0.12 + 1e-9);
}

export function evaluateStyleGroup(
  samples: readonly StyleEvalSample[],
  profile: PersonaStyleProfile | undefined,
  chatKey: string,
  persona: string,
  options: { readonly roundSpokeCounts?: readonly number[] } = {},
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
  const moved = samples.filter((s) => s.move !== undefined);
  const moves = {} as Record<EngageReplyMove, StyleMetric>;
  for (const move of ENGAGE_REPLY_MOVES) {
    const actual = moved.length === 0 ? 0 : moved.filter((s) => s.move === move).length / moved.length;
    const target = moved.length >= STYLE_DRIFT_MIN_SAMPLES && profile !== undefined ? profile.moves[move] : undefined;
    moves[move] = lightOfRatio(actual, target);
  }
  const tokens = profile?.signatureTokens ?? [];
  const signature = samples.length === 0 || tokens.length === 0
    ? 0
    : samples.filter((s) => hitSignatureTokens(s.text, tokens)).length / samples.length;
  const tinyRatio = profile?.tinyRatio !== undefined
    ? {
        actual: chars.length === 0 ? 0 : chars.filter((n) => n <= TINY_MSG_THRESHOLD_CHARS).length / chars.length,
        target: profile.tinyRatio,
      }
    : undefined;
  const shortRatio = profile?.shortRatio !== undefined
    ? {
        actual: chars.length === 0 ? 0 : chars.filter((n) => n <= SHORT_MSG_THRESHOLD_CHARS).length / chars.length,
        target: profile.shortRatio,
      }
    : undefined;
  const lengthIqrRatio = profile?.shortRatio !== undefined || profile?.tinyRatio !== undefined ? iqrRatioOf(chars) : undefined;
  const spokeCounts = (options.roundSpokeCounts ?? []).filter((n) => n > 0);
  const multiMsgRatio = profile?.multiMsgRatio !== undefined && spokeCounts.length > 0
    ? {
        actual: spokeCounts.filter((n) => n >= 2).length / spokeCounts.length,
        target: profile.multiMsgRatio,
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
    moveSamples: moved.length,
    moves,
    signatureTokens: tokens,
    // 招牌词是双向目标（太少=丢本色，太多=口癖），用绝对差；篇幅占比单向（偏短不算问题）
    signature: profile === undefined || tokens.length === 0
      ? { actual: signature, light: "none" }
      : lightOfRatio(signature, profile.signatureRatio),
    ...(tinyRatio !== undefined ? { tinyRatio } : {}),
    ...(shortRatio !== undefined ? { shortRatio } : {}),
    ...(lengthIqrRatio !== undefined ? { lengthIqrRatio } : {}),
    ...(multiMsgRatio !== undefined ? { multiMsgRatio } : {}),
  };
}

// ───────────────────────── 总装 ─────────────────────────

export function evaluateStyleLogs(
  options: {
    readonly days?: number;
    readonly now?: number;
    readonly chatlogDir: string;
    readonly plannerLogDir: string;
    readonly group?: string;
    readonly persona?: string;
    readonly prompts?: ReturnType<typeof loadPrompts>;
  },
): StyleEvalReport {
  const now = options.now ?? Date.now();
  const days = options.days ?? STYLE_EVAL_DEFAULT_DAYS;
  const windowDays = plannerWindowDays(now, days);
  const warnings: string[] = [];
  const prompts = options.prompts ?? loadPrompts(PROMPT_ROOT);
  const groupMatch = groupMatcherOf(options.group);
  const { byChat, badLines } = loadChatlogOutbound(options.chatlogDir, windowDays, groupMatch ? { groupMatch } : {});
  if (!existsSync(options.chatlogDir)) warnings.push(`原话簿目录不存在：${options.chatlogDir}`);
  if (badLines > 0) warnings.push(`原话簿坏行 / 坏文件跳过 ${badLines} 处`);
  const audit = loadPlannerAuditRecords(options.plannerLogDir, { days, now });
  warnings.push(...audit.warnings);

  // 按群把放行拍分组
  const beatsByChat = new Map<string, BeatAttribution[]>();
  for (const beat of buildBeatAttributions(audit.records).values()) {
    if (groupMatch !== undefined && !groupMatch(beat.chatKey)) continue;
    const chatKey = beat.chatKey;
    const list = beatsByChat.get(chatKey);
    if (list) list.push(beat);
    else beatsByChat.set(chatKey, [beat]);
  }

  const chatKeys = new Set<string>([...byChat.keys(), ...beatsByChat.keys()]);
  const groups: StyleEvalGroup[] = [];
  for (const chatKey of [...chatKeys].sort()) {
    const persona = options.persona ?? latestPersonaOf(audit.records, chatKey) ?? "默认";
    const profile = personaStyleProfileOf(prompts, persona);
    if (options.persona === undefined && latestPersonaOf(audit.records, chatKey) === undefined && byChat.has(chatKey)) {
      warnings.push(`${chatKey}：planner-log 里没有该群人格记录，按「${persona}」的目标评测`);
    }
    const samples = buildStyleSamples(byChat.get(chatKey) ?? [], chatKey, beatsByChat);
    const roundSpokeCounts = (beatsByChat.get(chatKey) ?? [])
      .filter((beat) => beat.move !== "answer" && beat.spokeCount > 0)
      .sort((a, b) => a.fromTs - b.fromTs)
      .map((beat) => beat.spokeCount);
    groups.push(evaluateStyleGroup(samples, profile, chatKey, persona, { roundSpokeCounts }));
  }
  if (groups.length === 0) warnings.push("窗口内没有任何常规出站或 Planner 记录");
  return {
    window: { fromDay: windowDays[0]!, toDay: windowDays[windowDays.length - 1]!, days },
    chatlogDir: options.chatlogDir,
    plannerLogDir: options.plannerLogDir,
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
  out.push(`   审计   ${report.plannerLogDir}`);
  for (const warning of report.warnings) out.push(`   ⚠ ${warning}`);
  if (report.groups.length === 0) return out.join("\n");
  out.push("");
  out.push("  指标                 实测     目标     灯");
  for (const g of report.groups) {
    out.push(`-- 群 ${g.chatKey}（人格：${g.persona}${g.hasProfile ? "" : "，无量化资产 → 目标列全为 —"}；常规出站 ${g.samples} 条，move 归因 ${g.moveSamples} 条）`);
    out.push(row("P50 字数", g.p50, String));
    out.push(row(`>${LONG_MSG_THRESHOLD_CHARS}字占比`, g.long));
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
    for (const move of ENGAGE_REPLY_MOVES) out.push(row(`${move} 占比${g.moveSamples < STYLE_DRIFT_MIN_SAMPLES ? "(样本不足)" : ""}`, g.moves[move]));
    out.push(row(`招牌词占比${g.signatureTokens.length > 0 ? `(${g.signatureTokens.join("/")})` : "(无)"}`, g.signature));
    if (g.tinyRatio !== undefined) {
      out.push(row(`极短词占比(≤${TINY_MSG_THRESHOLD_CHARS}字)`, lightOfTinyRatio(g.tinyRatio.actual, g.tinyRatio.target)));
    }
    if (g.shortRatio !== undefined) {
      out.push(row(`极短句占比(≤${SHORT_MSG_THRESHOLD_CHARS}字)`, lightOfRatio(g.shortRatio.actual, g.shortRatio.target)));
    }
    if (g.lengthIqrRatio !== undefined) {
      out.push(row("字数参差度(IQR比)", { actual: g.lengthIqrRatio, light: "none" }, (n) => n.toFixed(2)));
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
      g.rhetoric,
      g.metaphor,
      ...ENGAGE_REPLY_MOVES.map((m) => g.moves[m]),
      ...(g.tinyRatio !== undefined ? [lightOfTinyRatio(g.tinyRatio.actual, g.tinyRatio.target)] : []),
      ...(g.shortRatio !== undefined ? [lightOfRatio(g.shortRatio.actual, g.shortRatio.target)] : []),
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
