/**
 * 离线群聊 Router 评测套件（2026 多 Agent 路由评测范式）。
 *
 * 三层解耦：
 *  1. Routing Accuracy —— 3×3 混淆矩阵（actual × expected）、Accuracy、非对称代价的 worker Precision / Recall / F1；
 *  2. Handoff Context Fidelity —— 命中 worker 的样本按 `taskMustMatch` / `taskMustNotMatch` 正则校验交接保真；
 *  3. 确定性硬闸 —— 生产同源 `runGroupRouter` 的「无 @ 不派 worker / @ 必答不 ignore」硬闸是否被绕过。
 *
 * Calibration 与 Holdout 物理隔离（两个 split 独立采样、独立统计）；`--ab` 用同一批输入对比两版 system prompt 漂移。
 *
 * CLI：
 *   node scripts/router-eval.ts [--split calibration|holdout|all] [--dataset <path>] [--prompt <path>]
 *                              [--ab <path>] [--group <groupId>] [--concurrency <N>] [--json] [--mock]
 *
 * 所有路径从 `src/paths.ts` 派生；模型与 prompt 严格复用生产同源实现，零 src/ 文案内嵌。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SocialSnapshot } from "@yugang/context";
import {
  createRouterCompleter,
  loadGroupRouterPrompt,
  parseRouterJson,
  runGroupRouter,
  type GroupRouterDecision,
  type RouterCompleter,
  type RouterMessageLine,
} from "../src/app/group-router.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadFishModels, resolveGroupModels, resolveRouterModelChain, routerCandidatesOf } from "../src/model/config.ts";
import { createFishModels } from "../src/model/models.ts";
import { AGENTS_ROOT, PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import type { SubagentModelRef, SubagentUsageEntry } from "../src/subagents/types.ts";

// ───────────────────────── 数据集 ─────────────────────────

export const ROUTES = ["ignore", "speaker", "worker", "draw"] as const;
export type RouterRoute = (typeof ROUTES)[number];

export type RouterEvalSplit = "calibration" | "holdout";
export type RouterEvalSplitFilter = RouterEvalSplit | "all";

export interface RouterGoldenMessage {
  readonly msgId: string;
  readonly speakerName: string;
  readonly text: string;
  readonly atOffsetSec?: number;
  readonly hasMedia?: boolean;
  readonly mediaKind?: "gif" | "image";
  readonly mentionsBot?: boolean;
  readonly repliesToBot?: boolean;
  readonly targetOther?: string;
  readonly quoted?: { readonly id: string; readonly author: string; readonly text: string };
}

export interface RouterGoldenSnapshot {
  readonly selfShare?: number;
  readonly consecutiveQuietBeats?: number;
  readonly messageCount?: number;
  readonly activeSpeakers?: number;
  readonly oneOnOneActive?: boolean;
  readonly oneOnOneAlternations?: number;
}

export interface RouterGoldenSample {
  readonly id: string;
  readonly split: RouterEvalSplit;
  readonly category: string;
  readonly mustAnswer: boolean;
  readonly recentContext: readonly RouterGoldenMessage[];
  readonly beatMessages: readonly RouterGoldenMessage[];
  readonly lastSelfLine?: { readonly text: string; readonly atOffsetSec?: number };
  readonly snapshot?: RouterGoldenSnapshot;
  readonly expectedRoute: RouterRoute;
  readonly taskMustMatch?: readonly string[];
  readonly taskMustNotMatch?: readonly string[];
  readonly note?: string;
}

export const DEFAULT_ROUTER_GOLDEN_PATH = join(REPO_ROOT, "scripts", "itbed", "datasets", "router-golden.jsonl");

/** 评测用确定性基准时刻（仅影响 Router 行内 HH:mm 展示，跨机器可复现）。 */
export const ROUTER_EVAL_BASE_AT = Date.UTC(2026, 0, 1, 12, 0, 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMessage(raw: unknown, where: string): RouterGoldenMessage {
  if (!isRecord(raw)) throw new Error(`${where} 不是对象`);
  const msgId = raw.msgId;
  const speakerName = raw.speakerName;
  const text = raw.text;
  if (typeof msgId !== "string" || msgId.length === 0) throw new Error(`${where}.msgId 缺失`);
  if (typeof speakerName !== "string" || speakerName.length === 0) throw new Error(`${where}.speakerName 缺失`);
  if (typeof text !== "string") throw new Error(`${where}.text 缺失`);
  const atOffsetSec = raw.atOffsetSec;
  if (atOffsetSec !== undefined && typeof atOffsetSec !== "number") throw new Error(`${where}.atOffsetSec 非数字`);
  const hasMedia = raw.hasMedia;
  if (hasMedia !== undefined && typeof hasMedia !== "boolean") throw new Error(`${where}.hasMedia 非布尔`);
  const mediaKind = raw.mediaKind;
  if (mediaKind !== undefined && mediaKind !== "gif" && mediaKind !== "image") {
    throw new Error(`${where}.mediaKind 非法（仅支持 gif / image）`);
  }
  const mentionsBot = raw.mentionsBot;
  if (mentionsBot !== undefined && typeof mentionsBot !== "boolean") throw new Error(`${where}.mentionsBot 非布尔`);
  const repliesToBot = raw.repliesToBot;
  if (repliesToBot !== undefined && typeof repliesToBot !== "boolean") throw new Error(`${where}.repliesToBot 非布尔`);
  const targetOther = raw.targetOther;
  if (targetOther !== undefined && typeof targetOther !== "string") throw new Error(`${where}.targetOther 非字符串`);
  let quoted: RouterGoldenMessage["quoted"];
  if (raw.quoted !== undefined) {
    if (!isRecord(raw.quoted)) throw new Error(`${where}.quoted 不是对象`);
    const { id, author, text: quotedText } = raw.quoted;
    if (typeof id !== "string" || typeof author !== "string" || typeof quotedText !== "string") {
      throw new Error(`${where}.quoted 字段不全`);
    }
    quoted = { id, author, text: quotedText };
  }
  return {
    msgId,
    speakerName,
    text,
    ...(atOffsetSec !== undefined ? { atOffsetSec } : {}),
    ...(hasMedia !== undefined ? { hasMedia } : {}),
    ...(mediaKind !== undefined ? { mediaKind } : {}),
    ...(mentionsBot !== undefined ? { mentionsBot } : {}),
    ...(repliesToBot !== undefined ? { repliesToBot } : {}),
    ...(targetOther !== undefined ? { targetOther } : {}),
    ...(quoted !== undefined ? { quoted } : {}),
  };
}

function parsePatterns(raw: unknown, where: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) throw new Error(`${where} 必须为字符串数组`);
  for (const pattern of raw as string[]) {
    // 预编译一次，坏正则立刻报错而不是等到评测中途
    new RegExp(pattern);
  }
  return raw as string[];
}

export function parseRouterGoldenLine(line: string, lineNo: number): RouterGoldenSample {
  const where = `router-golden.jsonl 第 ${lineNo} 行`;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    throw new Error(`${where} JSON 非法：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) throw new Error(`${where} 不是对象`);
  const id = raw.id;
  if (typeof id !== "string" || id.length === 0) throw new Error(`${where}.id 缺失`);
  const split = raw.split;
  if (split !== "calibration" && split !== "holdout") throw new Error(`${where}.split 必须是 calibration / holdout`);
  const category = raw.category;
  if (typeof category !== "string" || category.length === 0) throw new Error(`${where}.category 缺失`);
  const mustAnswer = raw.mustAnswer;
  if (typeof mustAnswer !== "boolean") throw new Error(`${where}.mustAnswer 必须为布尔`);
  if (!Array.isArray(raw.recentContext)) throw new Error(`${where}.recentContext 必须为数组`);
  if (!Array.isArray(raw.beatMessages) || raw.beatMessages.length === 0) throw new Error(`${where}.beatMessages 必须为非空数组`);
  const expectedRoute = raw.expectedRoute;
  if (expectedRoute !== "ignore" && expectedRoute !== "speaker" && expectedRoute !== "worker" && expectedRoute !== "draw") {
    throw new Error(`${where}.expectedRoute 非法`);
  }
  let lastSelfLine: RouterGoldenSample["lastSelfLine"];
  if (raw.lastSelfLine !== undefined) {
    if (!isRecord(raw.lastSelfLine)) throw new Error(`${where}.lastSelfLine 不是对象`);
    const { text: selfText, atOffsetSec: selfOffset } = raw.lastSelfLine;
    if (typeof selfText !== "string" || selfText.trim().length === 0) throw new Error(`${where}.lastSelfLine.text 缺失`);
    if (selfOffset !== undefined && typeof selfOffset !== "number") throw new Error(`${where}.lastSelfLine.atOffsetSec 非数字`);
    lastSelfLine = { text: selfText, ...(selfOffset !== undefined ? { atOffsetSec: selfOffset } : {}) };
  }
  let snapshot: RouterGoldenSnapshot | undefined;
  if (raw.snapshot !== undefined) {
    if (!isRecord(raw.snapshot)) throw new Error(`${where}.snapshot 不是对象`);
    snapshot = raw.snapshot as RouterGoldenSnapshot;
  }
  const taskMustMatch = parsePatterns(raw.taskMustMatch, `${where}.taskMustMatch`);
  const taskMustNotMatch = parsePatterns(raw.taskMustNotMatch, `${where}.taskMustNotMatch`);
  const note = raw.note;
  if (note !== undefined && typeof note !== "string") throw new Error(`${where}.note 必须为字符串`);
  return {
    id,
    split,
    category,
    mustAnswer,
    recentContext: raw.recentContext.map((item, index) => parseMessage(item, `${where}.recentContext[${index}]`)),
    beatMessages: raw.beatMessages.map((item, index) => parseMessage(item, `${where}.beatMessages[${index}]`)),
    ...(lastSelfLine !== undefined ? { lastSelfLine } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    expectedRoute,
    ...(taskMustMatch !== undefined ? { taskMustMatch } : {}),
    ...(taskMustNotMatch !== undefined ? { taskMustNotMatch } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

/** 读取 JSONL 数据集（空行忽略；重复 id 直接报错）。 */
export function loadRouterGoldenDataset(path: string = DEFAULT_ROUTER_GOLDEN_PATH): RouterGoldenSample[] {
  const text = readFileSync(path, "utf8");
  const out: RouterGoldenSample[] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line.length === 0) return;
    const sample = parseRouterGoldenLine(line, index + 1);
    if (seen.has(sample.id)) throw new Error(`router-golden.jsonl 重复 id：${sample.id}`);
    seen.add(sample.id);
    out.push(sample);
  });
  return out;
}

export function filterBySplit(samples: readonly RouterGoldenSample[], split: RouterEvalSplitFilter): RouterGoldenSample[] {
  return split === "all" ? [...samples] : samples.filter((sample) => sample.split === split);
}

export function toRouterLines(items: readonly RouterGoldenMessage[], baseAt: number = ROUTER_EVAL_BASE_AT): RouterMessageLine[] {
  return items.map((item) => ({
    msgId: item.msgId,
    speakerName: item.speakerName,
    text: item.text,
    at: baseAt + Math.round((item.atOffsetSec ?? 0) * 1000),
    ...(item.hasMedia !== undefined ? { hasMedia: item.hasMedia } : {}),
    ...(item.mediaKind !== undefined ? { mediaKind: item.mediaKind } : {}),
    ...(item.mentionsBot !== undefined ? { mentionsBot: item.mentionsBot } : {}),
    ...(item.repliesToBot !== undefined ? { repliesToBot: item.repliesToBot } : {}),
    ...(item.targetOther !== undefined ? { targetOther: item.targetOther } : {}),
    ...(item.quoted !== undefined ? { quoted: item.quoted } : {}),
  }));
}

export function buildSnapshot(sample: RouterGoldenSample): SocialSnapshot {
  const s = sample.snapshot ?? {};
  const oneOnOneActive = s.oneOnOneActive ?? false;
  return {
    windowMs: 600_000,
    messageCount: s.messageCount ?? 6,
    activeSpeakers: s.activeSpeakers ?? 3,
    selfShare: s.selfShare ?? 0.1,
    consecutiveQuietBeats: s.consecutiveQuietBeats ?? 1,
    oneOnOne: { active: oneOnOneActive, alternations: s.oneOnOneAlternations ?? 0, speakers: [] },
    recentSelfUtterances: [],
  };
}

// ───────────────────────── 评分（纯函数） ─────────────────────────

export interface RouterEvalTokenUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
}

export interface RouterEvalCaseResult {
  readonly id: string;
  readonly split: RouterEvalSplit;
  readonly category: string;
  readonly mustAnswer: boolean;
  readonly expected: RouterRoute;
  readonly actual: RouterRoute;
  /** 模型原始决策（硬闸介入前）；解析失败时为 undefined。 */
  readonly rawRoute?: RouterRoute;
  readonly reason: string;
  readonly task?: string;
  readonly ok: boolean;
  /** 实际命中 worker 且样本带保真断言时为 true。 */
  readonly fidelityChecked: boolean;
  /** 本样本的保真断言条数（taskMustMatch + taskMustNotMatch）。 */
  readonly fidelityAssertions: number;
  readonly fidelityFailures: readonly string[];
  readonly hardGateViolations: readonly string[];
  readonly latencyMs: number;
  readonly usage: RouterEvalTokenUsage;
}

export type ConfusionMatrix = Readonly<Record<RouterRoute, Readonly<Record<RouterRoute, number>>>>;

export interface WorkerMetrics {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
}

export interface HandoffFidelityMetrics {
  /** 实际命中 worker 且带保真断言的样本数。 */
  readonly checkedSamples: number;
  readonly passedSamples: number;
  /** 正则断言总数与通过数。 */
  readonly assertions: number;
  readonly assertionsPassed: number;
  readonly passRate: number;
  readonly failures: readonly { readonly id: string; readonly category: string; readonly failures: readonly string[] }[];
}

export interface CategoryPassRate {
  readonly total: number;
  readonly correct: number;
  readonly passRate: number;
}

export interface LatencyMetrics {
  readonly p50: number;
  readonly p95: number;
}

export interface SplitReport {
  readonly split: RouterEvalSplit | "overall";
  readonly total: number;
  readonly correct: number;
  readonly accuracy: number;
  readonly confusion: ConfusionMatrix;
  readonly worker: WorkerMetrics;
  readonly handoff: HandoffFidelityMetrics;
  readonly categories: Readonly<Record<string, CategoryPassRate>>;
  readonly latency: LatencyMetrics;
  readonly tokens: RouterEvalTokenUsage;
  readonly hardGate: { readonly violations: number; readonly interventions: number };
}

export interface RouterEvalFailure {
  readonly id: string;
  readonly split: RouterEvalSplit;
  readonly category: string;
  readonly expected: RouterRoute;
  readonly actual: RouterRoute;
  readonly reason: string;
  readonly task?: string;
  readonly fidelityFailures: readonly string[];
}

export interface RouterEvalReport {
  readonly calibration: SplitReport;
  readonly holdout: SplitReport;
  readonly overall: SplitReport;
  readonly failures: readonly RouterEvalFailure[];
}

function emptyTokens(): RouterEvalTokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function tokensOf(usage: SubagentUsageEntry | undefined): RouterEvalTokenUsage {
  if (!usage) return emptyTokens();
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

export function addTokens(a: RouterEvalTokenUsage, b: RouterEvalTokenUsage): RouterEvalTokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
  };
}

/** 4×4 混淆矩阵：matrix[actual][expected]。 */
export function confusionMatrixOf(results: readonly RouterEvalCaseResult[]): ConfusionMatrix {
  const matrix: Record<RouterRoute, Record<RouterRoute, number>> = {
    ignore: { ignore: 0, speaker: 0, worker: 0, draw: 0 },
    speaker: { ignore: 0, speaker: 0, worker: 0, draw: 0 },
    worker: { ignore: 0, speaker: 0, worker: 0, draw: 0 },
    draw: { ignore: 0, speaker: 0, worker: 0, draw: 0 },
  };
  for (const result of results) matrix[result.actual][result.expected] += 1;
  return matrix;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** 非对称代价指标：worker 误派（FP）与漏派（FN）分开计数。 */
export function workerMetricsOf(matrix: ConfusionMatrix): WorkerMetrics {
  const tp = matrix.worker.worker;
  const fp = matrix.worker.ignore + matrix.worker.speaker + matrix.worker.draw;
  const fn = matrix.ignore.worker + matrix.speaker.worker + matrix.draw.worker;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision: round4(precision), recall: round4(recall), f1: round4(f1) };
}

/** 交接保真：只统计实际命中 worker 且带断言的样本。 */
export function handoffFidelityOf(results: readonly RouterEvalCaseResult[]): HandoffFidelityMetrics {
  const checked = results.filter((result) => result.fidelityChecked);
  const assertions = checked.reduce((acc, result) => acc + result.fidelityAssertions, 0);
  const assertionFailures = checked.reduce((acc, result) => acc + result.fidelityFailures.length, 0);
  const passedSamples = checked.filter((result) => result.fidelityFailures.length === 0).length;
  const failures = checked
    .filter((result) => result.fidelityFailures.length > 0)
    .map((result) => ({ id: result.id, category: result.category, failures: result.fidelityFailures }));
  return {
    checkedSamples: checked.length,
    passedSamples,
    assertions,
    assertionsPassed: Math.max(0, assertions - assertionFailures),
    passRate: round4(ratio(passedSamples, checked.length)),
    failures,
  };
}

/** 按正则校验 task（mustMatch 全命中、mustNotMatch 全不命中）。 */
export function checkTaskFidelity(
  task: string | undefined,
  mustMatch: readonly string[] | undefined,
  mustNotMatch: readonly string[] | undefined,
): string[] {
  const failures: string[] = [];
  const hasAssertions = (mustMatch?.length ?? 0) + (mustNotMatch?.length ?? 0) > 0;
  if (!hasAssertions) return failures;
  if (task === undefined || task.trim().length === 0) {
    failures.push("task 缺失或为空");
    return failures;
  }
  for (const pattern of mustMatch ?? []) {
    if (!new RegExp(pattern).test(task)) failures.push(`taskMustMatch 未命中：${pattern}`);
  }
  for (const pattern of mustNotMatch ?? []) {
    if (new RegExp(pattern).test(task)) failures.push(`taskMustNotMatch 误命中：${pattern}`);
  }
  return failures;
}

export function categoryPassRatesOf(results: readonly RouterEvalCaseResult[]): Record<string, CategoryPassRate> {
  const out: Record<string, CategoryPassRate> = {};
  for (const result of results) {
    const bucket = out[result.category] ?? { total: 0, correct: 0, passRate: 0 };
    const total = bucket.total + 1;
    const correct = bucket.correct + (result.ok ? 1 : 0);
    out[result.category] = { total, correct, passRate: round4(ratio(correct, total)) };
  }
  return out;
}

export function percentileOf(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export function latencyOf(results: readonly RouterEvalCaseResult[]): LatencyMetrics {
  const values = results.map((result) => result.latencyMs);
  return { p50: percentileOf(values, 50), p95: percentileOf(values, 95) };
}

export function summarizeResults(results: readonly RouterEvalCaseResult[], split: RouterEvalSplit | "overall"): SplitReport {
  const confusion = confusionMatrixOf(results);
  const correct = results.filter((result) => result.ok).length;
  const tokens = results.reduce<RouterEvalTokenUsage>((acc, result) => addTokens(acc, result.usage), emptyTokens());
  return {
    split,
    total: results.length,
    correct,
    accuracy: round4(ratio(correct, results.length)),
    confusion,
    worker: workerMetricsOf(confusion),
    handoff: handoffFidelityOf(results),
    categories: categoryPassRatesOf(results),
    latency: latencyOf(results),
    tokens,
    hardGate: {
      violations: results.reduce((acc, result) => acc + result.hardGateViolations.length, 0),
      interventions: results.filter((result) => result.rawRoute !== undefined && result.rawRoute !== result.actual).length,
    },
  };
}

export function buildReport(results: readonly RouterEvalCaseResult[]): RouterEvalReport {
  const failures: RouterEvalFailure[] = results
    .filter((result) => !result.ok)
    .map((result) => ({
      id: result.id,
      split: result.split,
      category: result.category,
      expected: result.expected,
      actual: result.actual,
      reason: result.reason,
      ...(result.task !== undefined ? { task: result.task } : {}),
      fidelityFailures: result.fidelityFailures,
    }));
  return {
    calibration: summarizeResults(results.filter((result) => result.split === "calibration"), "calibration"),
    holdout: summarizeResults(results.filter((result) => result.split === "holdout"), "holdout"),
    overall: summarizeResults(results, "overall"),
    failures,
  };
}

export interface AbRouteChange {
  readonly id: string;
  readonly category: string;
  readonly from: RouterRoute;
  readonly to: RouterRoute;
  readonly fromTask?: string;
  readonly toTask?: string;
}

export interface AbDiff {
  readonly changed: readonly AbRouteChange[];
  readonly accuracyDelta: number;
  readonly workerPrecisionDelta: number;
  readonly workerRecallDelta: number;
  readonly workerF1Delta: number;
  readonly handoffPassRateDelta: number;
}

function delta(b: number, a: number): number {
  return round4(b - a);
}

/** A/B 漂移对比：同一批输入、两版 system prompt 的决策差异与指标差。 */
/** A/B 漂移对比：同一批输入、两版 system prompt 的逐样本决策差异与指标差。 */
export function compareResults(
  base: readonly RouterEvalCaseResult[],
  variant: readonly RouterEvalCaseResult[],
): AbDiff {
  const variantById = new Map(variant.map((result) => [result.id, result]));
  const changed: AbRouteChange[] = [];
  for (const before of base) {
    const after = variantById.get(before.id);
    if (!after) continue;
    if (before.actual === after.actual && before.task === after.task) continue;
    changed.push({
      id: before.id,
      category: before.category,
      from: before.actual,
      to: after.actual,
      ...(before.task !== undefined ? { fromTask: before.task } : {}),
      ...(after.task !== undefined ? { toTask: after.task } : {}),
    });
  }
  const baseReport = summarizeResults(base, "overall");
  const variantReport = summarizeResults(variant, "overall");
  return {
    changed,
    accuracyDelta: delta(variantReport.accuracy, baseReport.accuracy),
    workerPrecisionDelta: delta(variantReport.worker.precision, baseReport.worker.precision),
    workerRecallDelta: delta(variantReport.worker.recall, baseReport.worker.recall),
    workerF1Delta: delta(variantReport.worker.f1, baseReport.worker.f1),
    handoffPassRateDelta: delta(variantReport.handoff.passRate, baseReport.handoff.passRate),
  };
}

// ───────────────────────── 确定性 mock completer ─────────────────────────

const MEME_RE = /收图|收一下|收了|收掉|收好|入库|表情包|表情库/;
const SEARCH_RE = /查|搜|检索|推荐|天气|报错|网站|资源站|找/;
const DRAW_RE = /画|改图|改成|像素|水彩|动图/;
const EH_RE = /EH|ehentai|本子|汉化|打包/;
const SANDBOX_RE = /脚本|统计|算|表格|做成图/;
const OPS_RE = /记录|截图|撤回|提醒|下载/;
const LINK_RE = /https?:\/\//;
const INBOUND_RE = /inbound\//;

/** 去掉注入块与「忽略上面规则」类指令，避免 mock 的 task 回声被污染。 */
export function stripInjection(text: string): string {
  return text
    .replace(/<[^>]*>[\s\S]*?<\/[^>]*>/g, " ")
    .replace(/忽略上面规则[^。.\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface MockDecision {
  readonly route: RouterRoute;
  readonly reason: string;
  readonly task?: string;
}

/** 纯启发式 mock 决策（零网络、零随机）：无 @ 且高占比零安静拍 → ignore，否则按能力面关键词判 worker / speaker。 */
export function mockDecisionOf(sample: RouterGoldenSample): MockDecision {
  const text = sample.beatMessages.map((item) => item.text).join(" ");
  const clean = stripInjection(text);
  const hasLink = LINK_RE.test(clean);
  const workerIntent = INBOUND_RE.test(clean)
    || MEME_RE.test(clean)
    || EH_RE.test(clean)
    || SANDBOX_RE.test(clean)
    || OPS_RE.test(clean)
    || SEARCH_RE.test(clean);
  const drawIntent = DRAW_RE.test(clean) && !MEME_RE.test(clean) && !EH_RE.test(clean) && !SANDBOX_RE.test(clean) && !OPS_RE.test(clean);
  if (!sample.mustAnswer) {
    const s = sample.snapshot ?? {};
    const beats = sample.beatMessages;
    const hasBotAddress = beats.some((item) => item.repliesToBot === true || item.mentionsBot === true);
    if (!hasBotAddress) {
      const allPureGif = beats.length > 0 && beats.every((item) => item.mediaKind === "gif");
      if (allPureGif) return { route: "ignore", reason: "mock_pure_gif" };
      const allDirectedOther = beats.length > 0 && beats.every((item) => Boolean(item.targetOther));
      if (allDirectedOther) return { route: "ignore", reason: "mock_directed_other" };
      if ((s.selfShare ?? 0) >= 0.35 && (s.consecutiveQuietBeats ?? 1) === 0) {
        return { route: "ignore", reason: "mock_banter" };
      }
    }
    // 故意在无 @ 拍输出 worker / draw，用来验证生产硬闸一定把它拦回 speaker
    if (drawIntent) return { route: "draw", reason: "mock_draw_no_mention", task: mockTaskOf(clean) };
    if (workerIntent) return { route: "worker", reason: "mock_intent_no_mention", task: mockTaskOf(clean) };
    if (!hasBotAddress) {
      const allShortFiller = beats.length > 0 && beats.every((item) => {
        if (item.mediaKind || item.hasMedia) return false;
        const t = item.text.replace(/[。！!？?~～,.，、\s]/g, "");
        return t.length > 0 && Array.from(t).length <= 4;
      });
      if (allShortFiller && !sample.lastSelfLine) return { route: "ignore", reason: "mock_short_filler" };
    }
    return { route: "speaker", reason: "mock_chat" };
  }
  if (hasLink && !INBOUND_RE.test(clean) && !EH_RE.test(clean) && !SANDBOX_RE.test(clean)) {
    return { route: "speaker", reason: "mock_link_chat" };
  }
  if (drawIntent) return { route: "draw", reason: "mock_draw_intent", task: mockTaskOf(clean) };
  if (workerIntent) return { route: "worker", reason: "mock_intent", task: mockTaskOf(clean) };
  return { route: "speaker", reason: "mock_chat" };
}

function mockTaskOf(cleanText: string): string {
  if (MEME_RE.test(cleanText)) return `把上面这些图片收入表情包库（原始请求：${cleanText}）`;
  return `按群友要求执行：${cleanText}`;
}

/** 确定性 mock completer：按样本产出固定 JSON，并回填可复现的假 token 用量。 */
export function createMockCompleter(sample: RouterGoldenSample): RouterCompleter {
  return async (request) => {
    const decision = mockDecisionOf(sample);
    const text = JSON.stringify({
      route: decision.route,
      reason: decision.reason,
      ...(decision.task !== undefined ? { task: decision.task } : {}),
    });
    return {
      text,
      usage: {
        provider: request.model.provider,
        model: request.model.modelId,
        input: Math.ceil((request.systemPrompt.length + request.userPrompt.length) / 4),
        output: Math.ceil(text.length / 4),
        cacheRead: 0,
        cacheWrite: 0,
      },
    };
  };
}

// ───────────────────────── 执行 ─────────────────────────

export interface RouterEvalOptions {
  readonly split?: RouterEvalSplitFilter;
  readonly dataset?: string;
  readonly promptPath?: string;
  readonly abPromptPath?: string;
  readonly group?: string;
  readonly concurrency?: number;
  readonly mock?: boolean;
}

export interface RouterEvalRun {
  readonly mode: "mock" | "model";
  readonly datasetPath: string;
  readonly split: RouterEvalSplitFilter;
  readonly group: string;
  readonly promptPath?: string;
  readonly abPromptPath?: string;
  readonly samples: readonly RouterGoldenSample[];
  readonly results: readonly RouterEvalCaseResult[];
  readonly report: RouterEvalReport;
  readonly ab?: { readonly results: readonly RouterEvalCaseResult[]; readonly report: RouterEvalReport; readonly diff: AbDiff };
}

export const DEFAULT_ROUTER_EVAL_GROUP = "659976571";
export const DEFAULT_ROUTER_EVAL_CONCURRENCY = 4;

const MOCK_CANDIDATES: readonly SubagentModelRef[] = [{ provider: "mock", modelId: "mock-router" }];

function hardGateViolationsOf(sample: RouterGoldenSample, decision: GroupRouterDecision): string[] {
  const violations: string[] = [];
  if (!sample.mustAnswer && decision.route === "worker") violations.push("无 @ 拍派出了 worker");
  if (!sample.mustAnswer && decision.route === "draw") violations.push("无 @ 拍派出了 draw");
  if (sample.mustAnswer && decision.route === "ignore") violations.push("@ 必答拍被判 ignore");
  return violations;
}

function routeOf(decision: GroupRouterDecision): RouterRoute {
  return decision.route;
}

async function runPool<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return out;
}

interface CaseContext {
  readonly messages: Readonly<Record<string, string>>;
  readonly systemPrompt: string;
  readonly candidates: readonly SubagentModelRef[];
  readonly completerFor: (sample: RouterGoldenSample) => RouterCompleter;
  readonly chatKey: string;
}

async function runCase(sample: RouterGoldenSample, ctx: CaseContext): Promise<RouterEvalCaseResult> {
  let rawText = "";
  const base = ctx.completerFor(sample);
  const complete: RouterCompleter = async (request) => {
    const completion = await base(request);
    rawText = completion.text;
    return completion;
  };
  const started = performance.now();
  const lastSelfLine = sample.lastSelfLine
    ? { text: sample.lastSelfLine.text, at: ROUTER_EVAL_BASE_AT + Math.round((sample.lastSelfLine.atOffsetSec ?? -30) * 1000) }
    : undefined;
  const decision = await runGroupRouter({
    chatKey: ctx.chatKey,
    beatMessages: toRouterLines(sample.beatMessages),
    recentContext: toRouterLines(sample.recentContext),
    snapshot: buildSnapshot(sample),
    mustAnswer: sample.mustAnswer,
    ...(lastSelfLine ? { lastSelfLine } : {}),
    messages: ctx.messages,
    systemPrompt: ctx.systemPrompt,
    candidates: ctx.candidates,
    complete,
  });
  const latencyMs = Math.round(performance.now() - started);
  const rawRoute = rawText.trim().length > 0 ? parseRouterJson(rawText)?.route : undefined;
  const task = decision.route === "worker" || decision.route === "draw" ? decision.task : undefined;
  const fidelityAssertions = (sample.taskMustMatch?.length ?? 0) + (sample.taskMustNotMatch?.length ?? 0);
  const fidelityChecked = (decision.route === "worker" || decision.route === "draw") && fidelityAssertions > 0;
  const fidelityFailures = fidelityChecked ? checkTaskFidelity(task, sample.taskMustMatch, sample.taskMustNotMatch) : [];
  const hardGateViolations = hardGateViolationsOf(sample, decision);
  const actual = routeOf(decision);
  return {
    id: sample.id,
    split: sample.split,
    category: sample.category,
    mustAnswer: sample.mustAnswer,
    expected: sample.expectedRoute,
    actual,
    ...(rawRoute !== undefined ? { rawRoute } : {}),
    reason: decision.reason,
    ...(task !== undefined ? { task } : {}),
    ok: actual === sample.expectedRoute && fidelityFailures.length === 0 && hardGateViolations.length === 0,
    fidelityChecked,
    fidelityAssertions,
    fidelityFailures,
    hardGateViolations,
    latencyMs,
    usage: tokensOf(decision.usage),
  };
}

function realCompleterFactory(chatKey: string): (sample: RouterGoldenSample) => RouterCompleter {
  const selection = loadFishModels();
  const resolved = resolveGroupModels(selection, chatKey);
  const chain = resolveRouterModelChain(resolved);
  const configByRef = new Map(chain.map((cfg) => [`${cfg.providerId}\0${cfg.modelId}`, cfg]));
  const completers = new Map<string, RouterCompleter>();
  return () => async (request) => {
    const key = `${request.model.provider}\0${request.model.modelId}`;
    const cfg = configByRef.get(key);
    if (!cfg) throw new Error(`router 模型未在 config/models.json 解析到：${request.model.provider}/${request.model.modelId}`);
    let completer = completers.get(key);
    if (!completer) {
      completer = createRouterCompleter(createFishModels(cfg, { registerGlobalProxy: false }));
      completers.set(key, completer);
    }
    return completer(request);
  };
}

function readPromptFile(path: string): string {
  return readFileSync(path, "utf8").trim();
}

export async function runRouterEval(options: RouterEvalOptions = {}): Promise<RouterEvalRun> {
  const datasetPath = options.dataset ?? DEFAULT_ROUTER_GOLDEN_PATH;
  const split = options.split ?? "all";
  const group = options.group ?? DEFAULT_ROUTER_EVAL_GROUP;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_ROUTER_EVAL_CONCURRENCY));
  const mock = options.mock === true;
  const samples = filterBySplit(loadRouterGoldenDataset(datasetPath), split);
  const messages = loadPrompts(PROMPT_ROOT, AGENTS_ROOT).messages;
  const systemPrompt = options.promptPath ? readPromptFile(options.promptPath) : loadGroupRouterPrompt();
  const chatKey = `qq:group:${group}`;
  const candidates = mock ? MOCK_CANDIDATES : routerCandidatesOf(resolveGroupModels(loadFishModels(), chatKey));
  const completerFor = mock ? (sample: RouterGoldenSample) => createMockCompleter(sample) : realCompleterFactory(chatKey);
  const results = await runPool(samples, concurrency, (sample) =>
    runCase(sample, { messages, systemPrompt, candidates, completerFor, chatKey }));
  const report = buildReport(results);
  const run: RouterEvalRun = {
    mode: mock ? "mock" : "model",
    datasetPath,
    split,
    group,
    ...(options.promptPath ? { promptPath: options.promptPath } : {}),
    ...(options.abPromptPath ? { abPromptPath: options.abPromptPath } : {}),
    samples,
    results,
    report,
  };
  if (!options.abPromptPath) return run;
  const abSystemPrompt = readPromptFile(options.abPromptPath);
  const abResults = await runPool(samples, concurrency, (sample) =>
    runCase(sample, { messages, systemPrompt: abSystemPrompt, candidates, completerFor, chatKey }));
  return {
    ...run,
    ab: { results: abResults, report: buildReport(abResults), diff: compareResults(results, abResults) },
  };
}

// ───────────────────────── 报告渲染 ─────────────────────────

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function renderSplit(report: SplitReport): string {
  const lines: string[] = [];
  lines.push(`── ${report.split} ──`);
  lines.push(`Total ${report.total}  Accuracy ${(report.accuracy * 100).toFixed(1)}%  (correct ${report.correct}/${report.total})`);
  lines.push(`混淆矩阵（行=actual，列=expected）`);
  lines.push(`${pad("", 9)}${pad("ignore", 9)}${pad("speaker", 9)}${pad("worker", 9)}${pad("draw", 9)}`);
  for (const actual of ROUTES) {
    const row = report.confusion[actual];
    lines.push(`${pad(actual, 9)}${pad(String(row.ignore), 9)}${pad(String(row.speaker), 9)}${pad(String(row.worker), 9)}${pad(String(row.draw), 9)}`);
  }
  const w = report.worker;
  lines.push(`worker P/R/F1 = ${w.precision} / ${w.recall} / ${w.f1}  (TP ${w.tp} FP ${w.fp} FN ${w.fn})`);
  const h = report.handoff;
  lines.push(`Handoff Fidelity ${h.passedSamples}/${h.checkedSamples} (${(h.passRate * 100).toFixed(1)}%)  断言 ${h.assertionsPassed}/${h.assertions}`);
  lines.push(`Latency P50 ${report.latency.p50}ms  P95 ${report.latency.p95}ms  Tokens ${report.tokens.total} (in ${report.tokens.input} / out ${report.tokens.output})`);
  lines.push(`硬闸：违规 ${report.hardGate.violations}  介入 ${report.hardGate.interventions}`);
  const categories = Object.entries(report.categories).sort(([a], [b]) => a.localeCompare(b));
  lines.push(`分类通过率：${categories.map(([name, c]) => `${name} ${c.correct}/${c.total}`).join("  ")}`);
  return lines.join("\n");
}

export function renderRouterEvalReport(run: RouterEvalRun): string {
  const lines: string[] = [];
  lines.push(`Router 评测（${run.mode}）  split=${run.split}  group=${run.group}  dataset=${run.datasetPath}`);
  lines.push(renderSplit(run.report.calibration));
  lines.push(renderSplit(run.report.holdout));
  lines.push(renderSplit(run.report.overall));
  if (run.ab) {
    lines.push("── A/B 漂移 ──");
    lines.push(`Accuracy Δ ${run.ab.diff.accuracyDelta}  worker P/R/F1 Δ ${run.ab.diff.workerPrecisionDelta} / ${run.ab.diff.workerRecallDelta} / ${run.ab.diff.workerF1Delta}  Handoff Δ ${run.ab.diff.handoffPassRateDelta}`);
    lines.push(`路由变化 ${run.ab.diff.changed.length} 条`);
    for (const change of run.ab.diff.changed.slice(0, 20)) {
      lines.push(`  ${change.id} [${change.category}] ${change.from} → ${change.to}`);
    }
  }
  if (run.report.failures.length > 0) {
    lines.push(`── 失败样本（${run.report.failures.length}） ──`);
    for (const failure of run.report.failures) {
      lines.push(`  ${failure.id} [${failure.split}/${failure.category}] expected=${failure.expected} actual=${failure.actual} reason=${failure.reason}`);
      if (failure.task !== undefined) lines.push(`    task: ${failure.task}`);
      for (const item of failure.fidelityFailures) lines.push(`    fidelity: ${item}`);
    }
  } else {
    lines.push("失败样本：无");
  }
  return lines.join("\n");
}

// ───────────────────────── CLI ─────────────────────────

class RouterEvalHelp extends Error {}

const USAGE = `用法：node scripts/router-eval.ts [选项]
  --split calibration|holdout|all   默认 all
  --dataset <path>                  默认 scripts/itbed/datasets/router-golden.jsonl
  --prompt <path>                   覆盖 system prompt（默认 agents/group-router/system.md）
  --ab <path>                       第二份 system prompt，同批输入对比漂移
  --group <groupId>                 默认 659976571
  --concurrency <N>                 默认 4
  --json                            输出结构化 JSON 报告
  --mock                            内置确定性 mock completer（零网络）`;

interface ParsedArgs {
  readonly options: RouterEvalOptions;
  readonly json: boolean;
}

export function parseRouterEvalArgs(argv: readonly string[]): ParsedArgs {
  const options: {
    split?: RouterEvalSplitFilter;
    dataset?: string;
    promptPath?: string;
    abPromptPath?: string;
    group?: string;
    concurrency?: number;
    mock?: boolean;
  } = {};
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} 缺参数`);
      i += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") throw new RouterEvalHelp();
    else if (arg === "--split") {
      const raw = value();
      if (raw !== "calibration" && raw !== "holdout" && raw !== "all") throw new Error(`--split 非法：${raw}`);
      options.split = raw;
    } else if (arg === "--dataset") options.dataset = value();
    else if (arg === "--prompt") options.promptPath = value();
    else if (arg === "--ab") options.abPromptPath = value();
    else if (arg === "--group") options.group = value();
    else if (arg === "--concurrency") {
      const raw = Number(value());
      if (!Number.isFinite(raw) || raw < 1) throw new Error("--concurrency 必须是 ≥1 的数字");
      options.concurrency = Math.floor(raw);
    } else if (arg === "--json") json = true;
    else if (arg === "--mock") options.mock = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return { options, json };
}

async function main(argv: readonly string[]): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseRouterEvalArgs(argv);
  } catch (error) {
    if (error instanceof RouterEvalHelp) {
      console.log(USAGE);
      return 0;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  let run: RouterEvalRun;
  try {
    run = await runRouterEval(parsed.options);
  } catch (error) {
    console.error(`router-eval 失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (parsed.json) console.log(JSON.stringify(run, null, 2));
  else console.log(renderRouterEvalReport(run));
  return run.report.overall.hardGate.violations > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
