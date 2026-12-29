/**
 * Anima 3.8B V8 (`anima3.8b`) 可复用评测与消融 Harness CLI。
 *
 * 子命令：
 *   run          — 跑 dev (C01–C12) 或 heldout (H01–H06) 套件，输出 Layer 1 lint + prompts + timings + PNG
 *   score        — 调本地 VLM (默认 127.0.0.1:8895) 做 Layer 2 五维盲评与硬缺陷旗标
 *   compare      — 导出 100% 盲测 A/B 配对 PNG + sealed blind-map；除非 --blind-only，另跑双向交换位置 VLM A/B
 *   blind-single — 导出单组匿名化盲评 PNG + sealed blind-map，供前沿视觉评审直读
 *
 * 安全约束：
 *   - 本脚本绝不修改 src/ 或 agents/（prompt override 均在内存完成）
 *   - 所有 ComfyUI 调用均经由 execGraph 串行执行（遵循 /queue 闸）
 *   - buildDrawGraph 后强制确定性 post-patch 所有采样器 seed（不重叠偏移）
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS_ROOT, DATA_HOME, PROMPT_ROOT, REPO_ROOT } from "../../src/paths.ts";
import { loadPrompts, parseDrawModelGuides, type PromptSet } from "../../src/prompt/index.ts";
import {
  escapeInjected,
  isMultiSubjectPrompt,
  joinPromptSegments,
  normalizeAnimaPrompt,
  normalizeTagForm,
  renderPromptTemplate,
  stripRoleSubjectTags,
} from "../../src/tools/draw/backends/anima-primitives.ts";
import { ANIMA38B_DEFAULT_STYLE_SUFFIX, anima38bBackend } from "../../src/tools/draw/backends/anima3.8b/index.ts";
import { DRAW_BACKENDS, getDrawBackend } from "../../src/tools/draw/backends/registry.ts";
import type { DrawBackend, DrawBuiltGraph, DrawPromptProfile, DrawRatio } from "../../src/tools/draw/backends/types.ts";
import { execGraph, type Graph } from "../../src/tools/draw/engine.ts";
import {
  LocalDrawSessionStore,
  localDrawLlmUrl,
  planLocalChatDraw,
  planLocalDraw,
} from "../../src/tools/draw/local-llm.ts";
import {
  assembleDrawPrompt,
  buildDrawGraph,
  resolveDescriptionSlots,
  resolveDrawRequest,
  usesDescriptionSeparator,
  type DrawArgs,
  type ResolvedDrawRequest,
} from "../../src/tools/draw/prepare.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SuiteName = "dev" | "heldout";
type ReasoningEffortOpt = "default" | "none" | "low" | "medium" | "high" | "xhigh";
type FacePromptMode = "default" | "head-only" | "detailed-full";
type HadesPreset = "default" | "anti-burn" | "high-adherence";

interface BenchmarkCase {
  readonly id: string;
  readonly mode: "single" | "chat";
  readonly expectedGraphMode?: "single" | "multi" | "chat" | "fast" | "ref";
  readonly persona?: string;
  readonly scene?: "group" | "private";
  readonly turns?: readonly [string, string];
  readonly userText: string;
  readonly expectedRatio: DrawRatio;
  readonly expectedPeople: "single" | "multi";
  readonly expectedSubjectTags?: readonly string[];
  readonly expectedCharacter?: string;
  readonly expectedClothes?: boolean;
  readonly expectedShoes?: boolean;
  readonly expectedStyle?: string;
  readonly seeds: readonly number[];
  readonly stressTarget?: string;
}

interface HttpCallMetric {
  readonly index: number;
  readonly ms: number;
  readonly status: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly reasoningChars: number;
  readonly finishReason: string | null;
  readonly isPreDrawToolCall: boolean;
  readonly hasDrawCall: boolean;
  readonly drawArgsRaw?: string;
}

interface LlmRunMetrics {
  readonly totalMs: number;
  readonly httpCalls: number;
  readonly preDrawCalls: number;
  readonly retries: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly reasoningChars: number;
  readonly calls: readonly HttpCallMetric[];
}

interface LintItem {
  readonly name: string;
  readonly pass: boolean;
  readonly penalty: number;
  readonly detail: string;
}

interface LintReport {
  readonly score: number;
  readonly passed: number;
  readonly total: number;
  readonly promptWords: number;
  readonly descriptionWords: number;
  readonly totalCompiledWords: number;
  readonly roleTriggerRatio: number | null;
  readonly items: readonly LintItem[];
}

interface PatchedSeeds {
  readonly mode: string;
  readonly patches: Readonly<Record<string, number>>;
}

interface TurnDiagnostic {
  readonly userText: string;
  readonly args: DrawArgs;
  readonly argsJson: string;
  readonly llm: LlmRunMetrics;
}

interface CaseRunRecord {
  readonly caseId: string;
  readonly seed: number;
  readonly mode: "single" | "chat";
  readonly graphMode: string;
  readonly userText: string;
  readonly expectedRatio: DrawRatio;
  readonly expectedPeople: "single" | "multi";
  readonly expectedCharacter?: string;
  readonly expectedClothes?: boolean;
  readonly expectedShoes?: boolean;
  readonly expectedStyle?: string;
  readonly persona?: string;
  readonly scene?: "group" | "private";
  readonly stressTarget?: string;
  readonly args: DrawArgs;
  readonly argsJson: string;
  readonly resolvedSummary: {
    readonly backendId: string;
    readonly mode: string;
    readonly width: number;
    readonly height: number;
    readonly hd: boolean;
    readonly fast: boolean;
    readonly hasRole: boolean;
    readonly roleInject: string;
    readonly roleLora?: string;
    readonly styleLora?: string;
    readonly multiPartsCount: number;
  };
  readonly turn1?: TurnDiagnostic;
  readonly compiledPositive: string;
  readonly compiledNegative: string;
  readonly compiledFacePrompt?: string;
  readonly patchedSeeds: PatchedSeeds;
  readonly lint: LintReport;
  readonly llm: LlmRunMetrics;
  readonly llmSkipped: boolean;
  readonly comfyMs: number | null;
  readonly deadlineMs: number;
  readonly exceededOriginalDeadline: boolean;
  readonly imageFile: string | null;
  readonly error?: string;
}

interface ArmResultsFile {
  readonly arm: string;
  readonly suite: SuiteName;
  readonly timestamp: string;
  readonly config: Record<string, unknown>;
  readonly aggregate: {
    readonly totalCases: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly avgLintScore: number;
    readonly avgLlmMs: number;
    readonly avgComfyMs: number | null;
    readonly totalRetries: number;
    readonly avgReasoningChars: number;
    readonly avgCompletionTokens: number;
    readonly avgPromptWords: number;
    readonly avgDescriptionWords: number;
    readonly avgCompiledWords: number;
    readonly lintPassRates: Record<string, string>;
  };
  readonly records: CaseRunRecord[];
}

interface DefectFlags {
  readonly FAIL_COUNT: boolean;
  readonly FAIL_HANDS: boolean;
  readonly FAIL_FACE: boolean;
  readonly FAIL_BLEED: boolean;
  readonly FAIL_OVERBAKE: boolean;
  readonly FAIL_IDENTITY: boolean;
  readonly FAIL_GARBAGE: boolean;
}

interface ClauseCheckItem {
  readonly clause: string;
  readonly satisfied: boolean;
  readonly defect: string;
}

interface RawVlmScores {
  readonly D1: number;
  readonly D2: number;
  readonly D3: number;
  readonly D4: number;
  readonly D5: number;
  readonly composite: number;
}

interface VlmScoreRecord {
  readonly caseId: string;
  readonly seed: number;
  readonly imageFile: string;
  readonly userText: string;
  readonly D1: number;
  readonly D2: number;
  readonly D3: number;
  readonly D4: number;
  readonly D5: number;
  readonly composite: number;
  readonly rawScores?: RawVlmScores;
  readonly clampsApplied?: readonly string[];
  readonly clauseChecks?: readonly ClauseCheckItem[];
  readonly unsatisfiedClauses?: number;
  readonly handAndLimbAudit?: string;
  readonly propAndTextAudit?: string;
  readonly observedDefects?: readonly string[];
  readonly flags: DefectFlags;
  readonly criticalDefects: number;
  readonly pass: boolean;
  readonly notes: string;
  readonly latencyMs: number;
  readonly attempts?: number;
  readonly rawError?: string;
}

interface VlmScoresFile {
  readonly arm: string;
  readonly dir: string;
  readonly llmUrl: string;
  readonly timestamp: string;
  readonly aggregate: {
    readonly scored: number;
    readonly failed: number;
    readonly avgComposite: number;
    readonly avgRawComposite?: number;
    readonly clampedCount?: number;
    readonly passRate: number;
    readonly avgD1: number;
    readonly avgD2: number;
    readonly avgD3: number;
    readonly avgD4: number;
    readonly avgD5: number;
    readonly criticalDefectTotal: number;
    readonly flagCounts: Record<keyof DefectFlags, number>;
  };
  readonly scores: VlmScoreRecord[];
}

interface PairComparisonResult {
  readonly pairId: string;
  readonly caseId: string;
  readonly seed: number;
  readonly userText: string;
  readonly orderABWinner: "A" | "B" | "TIE" | "ERROR";
  readonly orderBAWinner: "A" | "B" | "TIE" | "ERROR";
  readonly consensus: "A" | "B" | "TIE" | "ERROR";
  readonly reasonAB: string;
  readonly reasonBA: string;
  readonly error?: string;
  readonly leftDefectsAB?: readonly string[];
  readonly rightDefectsAB?: readonly string[];
  readonly leftDefectsBA?: readonly string[];
  readonly rightDefectsBA?: readonly string[];
  readonly adherenceBetterAB?: "LEFT" | "RIGHT" | "TIE";
  readonly anatomyBetterAB?: "LEFT" | "RIGHT" | "TIE";
  readonly hygieneBetterAB?: "LEFT" | "RIGHT" | "TIE";
  readonly adherenceBetterBA?: "LEFT" | "RIGHT" | "TIE";
  readonly anatomyBetterBA?: "LEFT" | "RIGHT" | "TIE";
  readonly hygieneBetterBA?: "LEFT" | "RIGHT" | "TIE";
  readonly latencyMs: number;
}

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

const DEFAULT_DEV_SUITE = join(REPO_ROOT, "scripts", "experiments", "anima38b-benchmark.json");
const DEFAULT_HELDOUT_SUITE = join(REPO_ROOT, "scripts", "experiments", "anima38b-heldout.json");
const DEFAULT_LLM_URL = "http://127.0.0.1:8895";
const DEFAULT_COMFY_URL = "http://127.0.0.1:8188/";

const HADES_PRESETS: Readonly<Record<Exclude<HadesPreset, "default">, { nag_scale: number; nag_alpha: number; nag_tau: number }>> = {
  "anti-burn": { nag_scale: 2.2, nag_alpha: 0.3, nag_tau: 2.0 },
  "high-adherence": { nag_scale: 3.5, nag_alpha: 0.4, nag_tau: 2.8 },
};

const CRITICAL_FLAG_KEYS: readonly (keyof DefectFlags)[] = [
  "FAIL_COUNT",
  "FAIL_HANDS",
  "FAIL_FACE",
  "FAIL_BLEED",
  "FAIL_IDENTITY",
];

const ALL_FLAG_KEYS: readonly (keyof DefectFlags)[] = [
  "FAIL_COUNT",
  "FAIL_HANDS",
  "FAIL_FACE",
  "FAIL_BLEED",
  "FAIL_OVERBAKE",
  "FAIL_IDENTITY",
  "FAIL_GARBAGE",
];

interface SubcommandFlagSpec {
  readonly valueFlags: ReadonlySet<string>;
  readonly boolFlags: ReadonlySet<string>;
  readonly required: readonly string[];
}

const SUBCOMMAND_FLAG_SPECS: Readonly<Record<string, SubcommandFlagSpec>> = {
  run: {
    valueFlags: new Set([
      "--arm",
      "--backend",
      "--suite",
      "--cases",
      "--seeds",
      "--llm-url",
      "--comfy-url",
      "--out",
      "--guide-file",
      "--system-file",
      "--retry-file",
      "--reasoning-effort",
      "--temperature",
      "--face-prompt-mode",
      "--hades-preset",
      "--neg-override",
      "--suffix-override",
      "--prefix-override",
      "--cfg",
      "--sampler",
      "--scheduler",
      "--chat-deadline",
      "--replay-prompts-from",
    ]),
    boolFlags: new Set(["--role-front", "--llm-only", "--dry-run"]),
    required: ["--arm"],
  },
  score: {
    valueFlags: new Set(["--dir", "--llm-url"]),
    boolFlags: new Set([]),
    required: ["--dir"],
  },
  compare: {
    valueFlags: new Set(["--a", "--b", "--out", "--llm-url", "--blind-map-out"]),
    boolFlags: new Set(["--blind-only"]),
    required: ["--a", "--b", "--out"],
  },
  "blind-single": {
    valueFlags: new Set(["--dir", "--out", "--blind-map-out"]),
    boolFlags: new Set([]),
    required: ["--dir", "--out"],
  },
};

export interface ParsedSubcommandArgs {
  readonly values: Map<string, string>;
  readonly bools: Set<string>;
}

export function parseSubcommandArgs(subcommand: string, argv: readonly string[]): ParsedSubcommandArgs {
  const spec = SUBCOMMAND_FLAG_SPECS[subcommand];
  if (!spec) throw new Error(`unknown subcommand: ${subcommand}`);
  const values = new Map<string, string>();
  const bools = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      throw new Error(`unexpected positional argument for ${subcommand}: "${token}"`);
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (spec.boolFlags.has(key)) {
      if (inlineVal !== undefined) {
        throw new Error(`boolean flag ${key} does not accept a value`);
      }
      bools.add(key);
      continue;
    }

    if (spec.valueFlags.has(key)) {
      if (inlineVal !== undefined) {
        values.set(key, inlineVal);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`flag ${key} requires a value`);
      }
      values.set(key, next);
      i += 1;
      continue;
    }

    throw new Error(`unknown flag for ${subcommand}: ${key}`);
  }

  for (const req of spec.required) {
    const val = values.get(req);
    if (val === undefined || val.trim().length === 0) {
      throw new Error(`${req} is required for ${subcommand}`);
    }
  }

  return { values, bools };
}

function getOptionalNumber(values: ReadonlyMap<string, string>, name: string): number | undefined {
  const raw = values.get(name);
  if (raw === undefined) return undefined;
  if (raw.trim().length === 0) throw new Error(`invalid numeric flag ${name}: ""`);
  const num = Number(raw);
  if (!Number.isFinite(num)) throw new Error(`invalid numeric flag ${name}: ${raw}`);
  return num;
}

export function buildReplayMap(records: readonly CaseRunRecord[]): Map<string, CaseRunRecord> {
  const map = new Map<string, CaseRunRecord>();
  for (const rec of records) {
    if (rec.error) continue;
    const prompt = rec.args?.prompt;
    if (typeof prompt !== "string" || prompt.trim().length === 0) continue;
    map.set(`${rec.caseId}#${rec.seed}`, rec);
    if (!map.has(rec.caseId)) map.set(rec.caseId, rec);
  }
  return map;
}

function normalizeLlmOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return localDrawLlmUrl(`${trimmed}/`);
}

function loadSuite(suite: SuiteName, caseFilter?: ReadonlySet<string>): BenchmarkCase[] {
  const filePath = suite === "heldout" ? DEFAULT_HELDOUT_SUITE : DEFAULT_DEV_SUITE;
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as BenchmarkCase[];
  if (!Array.isArray(parsed)) throw new Error(`suite file is not an array: ${filePath}`);
  const filtered = caseFilter ? parsed.filter((c) => caseFilter.has(c.id)) : parsed;
  if (filtered.length === 0) throw new Error(`no cases matched in suite "${suite}"`);
  return filtered;
}

function loadPromptsWithOverrides(opts: {
  guideFile?: string;
  systemFile?: string;
  retryFile?: string;
}): PromptSet {
  const base = loadPrompts(PROMPT_ROOT, AGENTS_ROOT);
  let drawModelGuides = base.drawModelGuides;
  let drawLlm = base.drawLlm;
  let drawLlmRetry = base.drawLlmRetry;

  if (opts.guideFile) {
    const abs = resolve(opts.guideFile);
    drawModelGuides = parseDrawModelGuides(readFileSync(abs, "utf8"), abs);
  }
  if (opts.systemFile) {
    drawLlm = readFileSync(resolve(opts.systemFile), "utf8");
  }
  if (opts.retryFile) {
    drawLlmRetry = readFileSync(resolve(opts.retryFile), "utf8");
  }
  return {
    ...base,
    drawModelGuides,
    drawLlm,
    drawLlmRetry,
  };
}

function deterministicRng(seedStr: string): () => number {
  const digest = createHash("sha256").update(seedStr).digest();
  let state = digest.readUInt32BE(0) || 0x12345678;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

function deterministicShuffle<T>(items: readonly T[], seedStr: string): T[] {
  const rng = deterministicRng(seedStr);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function extractReasoningChars(msg: Record<string, unknown> | undefined): number {
  if (!msg) return 0;
  let total = 0;
  if (typeof msg.reasoning_content === "string") total += msg.reasoning_content.length;
  if (typeof msg.reasoning === "string") total += msg.reasoning.length;
  if (typeof msg.content === "string") {
    for (const match of msg.content.matchAll(/<think>([\s\S]*?)<\/think>/gi)) {
      total += (match[1] ?? "").length;
    }
  }
  return total;
}

function stripJsonCommentsAndTrailingCommas(input: string): string {
  // Pass 1: strip // line comments and /* ... */ block comments outside double-quoted strings.
  let out = "";
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Pass 2: strip trailing commas before } or ] outside double-quoted strings.
  let cleaned = "";
  i = 0;
  inString = false;
  while (i < out.length) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < out.length) {
        cleaned += out[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j += 1;
      if (out[j] === "}" || out[j] === "]") {
        i += 1;
        continue;
      }
    }
    cleaned += ch;
    i += 1;
  }
  return cleaned;
}

export function parseJsonFromLlmText(text: string): unknown {
  const stripped = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .trim();
  const tryParse = (s: string): unknown => JSON.parse(stripJsonCommentsAndTrailingCommas(s));
  const tryCandidate = (s: string): { ok: true; value: unknown } | { ok: false } => {
    const trimmed = s.trim();
    if (!trimmed) return { ok: false };
    try {
      return { ok: true, value: tryParse(trimmed) };
    } catch {
      const firstBrace = trimmed.indexOf("{");
      const lastBrace = trimmed.lastIndexOf("}");
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          return { ok: true, value: tryParse(trimmed.slice(firstBrace, lastBrace + 1)) };
        } catch {
          return { ok: false };
        }
      }
      return { ok: false };
    }
  };

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(stripped);
  if (fenced) {
    const res = tryCandidate(fenced[1] ?? "");
    if (res.ok) return res.value;
  }
  const fullRes = tryCandidate(stripped);
  if (fullRes.ok) return fullRes.value;

  throw new Error(`failed to parse JSON from LLM response: ${stripped.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// Metrics fetch wrapper (zero src/ edits)
// ---------------------------------------------------------------------------

interface MetricsTracker {
  readonly fetchImpl: typeof fetch;
  reset(): void;
  finish(totalMs: number): LlmRunMetrics;
  lastDrawArgs(): DrawArgs | undefined;
}

export function createMetricsFetch(opts: {
  reasoningEffort: ReasoningEffortOpt;
  temperature?: number;
  baseFetch?: typeof fetch;
}): MetricsTracker {
  const baseFetch = opts.baseFetch ?? fetch;
  let calls: HttpCallMetric[] = [];
  let lastArgs: DrawArgs | undefined;

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const isChatCompletion = urlStr.includes("/v1/chat/completions");
    let finalInit = init;

    if (isChatCompletion && typeof init?.body === "string") {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        let mutated = false;
        if (opts.reasoningEffort !== "default") {
          delete body.chat_template_kwargs;
          body.reasoning_effort = opts.reasoningEffort;
          mutated = true;
        }
        if (opts.temperature !== undefined) {
          body.temperature = opts.temperature;
          mutated = true;
        }
        if (mutated) {
          finalInit = { ...init, body: JSON.stringify(body) };
        }
      } catch {
        // leave body untouched if not valid JSON
      }
    }

    const t0 = performance.now();
    const resp = await baseFetch(input, finalInit);
    const ms = Math.round(performance.now() - t0);

    if (!isChatCompletion) return resp;

    const cloned = resp.clone();
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let reasoningChars = 0;
    let finishReason: string | null = null;
    let isPreDrawToolCall = false;
    let hasDrawCall = false;
    let drawArgsRaw: string | undefined;
    let callArgs: DrawArgs | undefined;

    if (resp.ok) {
      try {
        const data = (await cloned.json()) as {
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
          choices?: Array<{
            finish_reason?: unknown;
            message?: Record<string, unknown> & {
              content?: unknown;
              tool_calls?: Array<{ function?: { name?: unknown; arguments?: unknown } }>;
            };
          }>;
        };
        if (typeof data.usage?.prompt_tokens === "number") promptTokens = data.usage.prompt_tokens;
        if (typeof data.usage?.completion_tokens === "number") completionTokens = data.usage.completion_tokens;
        if (typeof data.usage?.total_tokens === "number") totalTokens = data.usage.total_tokens;
        const choice = data.choices?.[0];
        if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
        const msg = choice?.message;
        reasoningChars = extractReasoningChars(msg);
        const tcs = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
        if (tcs.length > 0) {
          const drawCall = tcs.find((tc) => tc?.function?.name === "draw")
            ?? (tcs[0]?.function?.name === undefined ? tcs[0] : undefined);
          if (drawCall) {
            hasDrawCall = true;
            const rawArg = drawCall.function?.arguments;
            if (typeof rawArg === "string") {
              drawArgsRaw = rawArg;
              try {
                const parsed = JSON.parse(rawArg) as unknown;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  callArgs = parsed as DrawArgs;
                }
              } catch { /* ignore invalid JSON here; handled by planner */ }
            } else if (rawArg && typeof rawArg === "object" && !Array.isArray(rawArg)) {
              drawArgsRaw = JSON.stringify(rawArg);
              callArgs = rawArg as DrawArgs;
            }
          } else {
            isPreDrawToolCall = true;
          }
        } else if (typeof msg?.content === "string" && msg.content.trim()) {
          const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(msg.content);
          const candidate = (fenced ? fenced[1] ?? "" : msg.content).trim();
          drawArgsRaw = candidate;
          try {
            const parsed = JSON.parse(candidate) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              hasDrawCall = true;
              callArgs = parsed as DrawArgs;
            }
          } catch { /* ignore invalid JSON here; handled by planner */ }
        }
      } catch {
        // non-JSON HTTP response
      }
    }

    lastArgs = resp.ok ? callArgs : undefined;

    calls.push({
      index: calls.length,
      ms,
      status: resp.status,
      promptTokens,
      completionTokens,
      totalTokens,
      reasoningChars,
      finishReason,
      isPreDrawToolCall,
      hasDrawCall,
      ...(drawArgsRaw !== undefined ? { drawArgsRaw } : {}),
    });

    return resp;
  };

  return {
    fetchImpl,
    reset() {
      calls = [];
      lastArgs = undefined;
    },
    finish(totalMs: number): LlmRunMetrics {
      const preDrawCalls = calls.filter((c) => c.isPreDrawToolCall).length;
      const retries = Math.max(0, calls.length - 1 - preDrawCalls);
      return {
        totalMs: Math.round(totalMs),
        httpCalls: calls.length,
        preDrawCalls,
        retries,
        promptTokens: calls.reduce((s, c) => s + c.promptTokens, 0),
        completionTokens: calls.reduce((s, c) => s + c.completionTokens, 0),
        totalTokens: calls.reduce((s, c) => s + c.totalTokens, 0),
        reasoningChars: calls.reduce((s, c) => s + c.reasoningChars, 0),
        calls: [...calls],
      };
    },
    lastDrawArgs() {
      return lastArgs;
    },
  };
}

// ---------------------------------------------------------------------------
// Experimental graph transforms & deterministic seed post-patching (Carbon C1)
// ---------------------------------------------------------------------------

export const RATING_TOKEN_RE = /^(?:safe|sensitive|nsfw|explicit|general|questionable)$/i;
const SUBJECT_PREFIX_TOKEN_RE = /^(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|solo)$/i;
const SENTENCE_BOUNDARY_RE = /(?<![0-9.])\.(?!\.)(?=\s+[A-Za-z])/;

/**
 * 将单角色 roleInject 插在 `[rating?], [subject_count+], [solo?]` 之后、场景 tag 与 `. <description>` 之前。
 */
export function insertRoleAfterSubjectPrefix(commonPrompt: string, roleInject: string): string {
  const cleanInject = roleInject.trim();
  if (!cleanInject) return commonPrompt;
  const trimmed = commonPrompt.trim();
  const boundary = SENTENCE_BOUNDARY_RE.exec(trimmed);
  const tagHead = boundary ? trimmed.slice(0, boundary.index).trim() : trimmed;
  const descTail = boundary ? trimmed.slice(boundary.index + 1).trim() : "";

  const tokens = tagHead.split(",").map((t) => t.trim()).filter(Boolean);
  let cut = 0;
  while (cut < tokens.length && (RATING_TOKEN_RE.test(tokens[cut]!) || SUBJECT_PREFIX_TOKEN_RE.test(tokens[cut]!))) {
    cut++;
  }
  const leading = tokens.slice(0, cut).join(", ");
  const restTags = tokens.slice(cut).join(", ");
  const rebuiltTags = joinPromptSegments([leading, cleanInject, restTags]);
  return descTail ? `${rebuiltTags.replace(/,\s*$/, "")}. ${descTail}` : rebuiltTags;
}

const HEAD_KEEP_RE = /\b(?:hair|bangs|twin\s*tails?|ponytail|braid|bun|ahoge|eye|eyes|pupil|pupils|eyelash(?:es)?|eyebrows?|ear|ears|elf|pointy\s+ears?|halo|mole|face|blush|smile|smiling|grin|wink|winking|pout|pouting|tears?|sunglasses|glasses|eyewear|hair\s*tie|hairband|headband|headdress|hair\s*ornament|hairpin|hair\s*clip|hair\s*ribbon|hair\s*bow|ribbon|bow|hat|veil|crown|tiara|horns?|feather|flower|earrings?|freckles|makeup|lipstick|lips?)\b/i;
const BODY_DROP_RE = /\b(?:breasts?|chest|cleavage|midriff|navel|waist|hips?|thighs?|thighhighs?|stockings?|pantyhose|garter|leggings?|skirt|dress|shirt|blouse|jacket|coat|sweater|hoodie|cardigan|vest|uniform|serafuku|sailor|kimono|yukata|robe|cloak|cape|apron|corset|bikini|swimsuit|bodysuit|leotard|bra|panties|underwear|lingerie|shorts|pants|jeans|shoes?|heels?|boots?|loafers?|sandals?|socks?|barefoot|feet|foot|ankles?|legs?|knees?|gloves?|sleeves?|belt|strap|bag|weapon|sword|katana|gun|rifle|spear|staff|wand|shield|wings?|tail|cetacean|fins?|stuffed\s*toy|scarf|necktie|bowtie|choker|necklace|pendant|bracelet|collar|neckerchief|tie)\b/i;
const PROMPT_HEAD_EXPR_RE = /^(?:(?:(?:gentle|soft|warm|shy|bright|faint|slight|subtle|sad|sweet|happy|calm|serious)\s+)?(?:smile|smiling|grin|grinning|smirk|expression)|laugh|laughing|wink|winking|pout|pouting|frown|frowning|scowl|glare|tears?|teary|crying|sobbing|sad|aggrieved|worried|nervous|shy|embarrassed|flustered|blush|blushing|surprised|shocked|angry|serious|calm|gentle|expressionless|deadpan|happy|cheerful|playful|smug|sleepy|tired|looking\s+(?:at\s+viewer|away|back|down|up|outside|out|to\s+the\s+side|ahead|sideways|at\s+screen)|eye\s+contact|sideways\s+glance|closed\s+eyes?|half[- ]closed\s+eyes?|open\s+mouth|closed\s+mouth|parted\s+lips?|fang|tongue|sweatdrop|raised\s+eyebrows?|furrowed\s+brow|(?:red|blue|green|gold|golden|yellow|amber|purple|violet|pink|black|brown|grey|gray|silver|white|aqua|cyan|teal|orange|crimson|heterochromia|glowing|sparkling)\s+eyes?|(?:(?:very\s+)?(?:long|short|medium|wavy|curly|straight|twin|messy|wet)\s+)?(?:(?:black|white|silver|grey|gray|brown|blonde|blond|red|pink|blue|purple|green|gold|orange|cyan|aqua|dark|light)\s+)?hair|bangs|twin\s*tails?|ponytail|braid|ahoge|mole|halo|elf\s+ears?|pointy\s+ears?|sunglasses|glasses|eyewear|hair\s*tie|hair\s*ornament|hairpin|hair\s*clip|hair\s*ribbon|hair\s*bow|hairband|headband|headdress|witch\s+hat|straw\s+hat|hat|veil|crown|tiara|horns?|earrings?)$/i;

export function filterRoleInjectForHeadOnly(roleInject: string): string {
  const cleaned = stripRoleSubjectTags(roleInject);
  const parts = cleaned.split(",").map((p) => p.trim()).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const isTrigger = i <= 1 && !/\b(?:huge|large|small|flat|thick|slender|curvy)\b/i.test(part);
    const isCharacterParen = /\((?:blue archive|honkai|genshin|arknights|zzz|summer miss elf|miss pink|faded miss elf|herrscher|peachy spring)/i.test(part);
    // Check character identifiers & explicit head-keep tokens BEFORE BODY_DROP_RE
    if (isCharacterParen || HEAD_KEEP_RE.test(part)) {
      kept.push(part);
      continue;
    }
    if (BODY_DROP_RE.test(part)) continue;
    if (isTrigger) {
      kept.push(part);
    }
  }
  return escapeInjected(normalizeTagForm(kept.join(", ")));
}

export function extractHeadExprFromPrompt(rawPrompt: string, existingHead: string): string {
  const trimmed = rawPrompt.trim();
  const boundary = SENTENCE_BOUNDARY_RE.exec(trimmed);
  const tagHead = boundary ? trimmed.slice(0, boundary.index).trim() : trimmed;
  const seen = new Set(
    existingHead
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const kept: string[] = [];
  for (const part of tagHead.split(",").map((p) => p.trim()).filter(Boolean)) {
    if (RATING_TOKEN_RE.test(part) || SUBJECT_PREFIX_TOKEN_RE.test(part)) continue;
    if (!PROMPT_HEAD_EXPR_RE.test(part)) continue;
    const normKey = escapeInjected(normalizeTagForm(part)).toLowerCase();
    if (seen.has(normKey) || seen.has(part.toLowerCase())) continue;
    seen.add(normKey);
    kept.push(part);
  }
  return escapeInjected(normalizeTagForm(kept.join(", ")));
}

function readPromptNodeText(node: Graph[string] | undefined): string | undefined {
  if (!node) return undefined;
  if (typeof node.inputs.text === "string") return node.inputs.text;
  if (typeof node.inputs.prompt === "string") return node.inputs.prompt;
  return undefined;
}

function writePromptNodeText(node: Graph[string], value: string): void {
  if (node.class_type === "AnimaQ35V3Prompt" || (node.inputs.text === undefined && node.inputs.prompt !== undefined)) {
    node.inputs.prompt = value;
  } else {
    node.inputs.text = value;
  }
}

export function applyExperimentalGraphTransforms(
  graph: Graph,
  resolved: ResolvedDrawRequest,
  opts: {
    roleFront: boolean;
    facePromptMode: FacePromptMode;
    hadesPreset: HadesPreset;
    cfg?: number;
    sampler?: string;
    scheduler?: string;
    prefixOverride?: string;
    suffixOverride?: string;
    pos?: string;
  },
): void {
  // 1. --role-front (anima3.8b V8 single / single-hd non-multi-subject only; requires node 25)
  if (
    opts.roleFront &&
    resolved.backend?.id === "anima3.8b" &&
    resolved.mode === "single" &&
    resolved.role?.inject &&
    graph["7"] &&
    graph["25"]
  ) {
    const rawPrompt = resolved.layoutPrompt?.trim()
      ? resolved.layoutPrompt.trim()
      : assembleDrawPrompt(resolved.backend.id, resolved.positive, resolved.description);
    const subjectCountRe = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i;
    const hasSubjectCount = subjectCountRe.test(rawPrompt) || subjectCountRe.test(resolved.positive);
    const commonPrompt = hasSubjectCount ? rawPrompt : `1girl, solo, ${rawPrompt}`;
    if (!isMultiSubjectPrompt(commonPrompt)) {
      const normCommon = normalizeAnimaPrompt(commonPrompt);
      const roleInject = escapeInjected(normalizeTagForm(stripRoleSubjectTags(resolved.role.inject)));
      const frontBody = insertRoleAfterSubjectPrefix(normCommon, roleInject);
      const tplOpts = {
        prefixOverride: opts.prefixOverride,
        suffixOverride: opts.suffixOverride,
        beforeSuffix: [opts.pos],
      };
      // Build from canonical suffix so we don't duplicate static prefix/suffix
      const baselineTemplate = `{{PROMPT}}, ${ANIMA38B_DEFAULT_STYLE_SUFFIX}`;
      const positive = renderPromptTemplate(baselineTemplate, [frontBody], tplOpts);
      writePromptNodeText(graph["7"], positive);
      writePromptNodeText(graph["25"], positive);
    }
  }

  // 2. --face-prompt-mode head-only | detailed-full (single / single-hd node 212, or synthesized for Q35 FaceDetailer 213)
  if (opts.facePromptMode !== "default") {
    const headBase = opts.prefixOverride !== undefined
      ? joinPromptSegments([opts.prefixOverride, "detailed eyes, detailed face"])
      : "detailed eyes, detailed face";
    const isMulti = isMultiSubjectPrompt(resolved.layoutPrompt?.trim() || resolved.positive);
    const headRole = !isMulti && resolved.role?.inject
      ? filterRoleInjectForHeadOnly(resolved.role.inject)
      : "";
    const headExpr = opts.facePromptMode === "head-only" && !isMulti
      ? extractHeadExprFromPrompt(resolved.positive, headRole)
      : "";
    if (graph["212"]) {
      if (opts.facePromptMode === "head-only") {
        writePromptNodeText(graph["212"], joinPromptSegments([headBase, headRole, headExpr]));
      } else {
        const src7Text = graph["7"] ? readPromptNodeText(graph["7"]) : readPromptNodeText(graph["212"]);
        writePromptNodeText(graph["212"], joinPromptSegments(["detailed eyes, detailed face", src7Text]));
      }
    } else if (
      graph["213"]?.class_type === "FaceDetailer" &&
      graph["7"]?.class_type === "AnimaQ35V3Prompt"
    ) {
      const src7 = graph["7"];
      const q35FacePrompt = opts.facePromptMode === "detailed-full"
        ? joinPromptSegments(["detailed eyes, detailed face", readPromptNodeText(src7)])
        : joinPromptSegments([headBase, headRole, headExpr]);
      graph["212"] = {
        class_type: src7.class_type,
        inputs: {
          ...src7.inputs,
          prompt: q35FacePrompt,
        },
      };
      graph["213"].inputs.positive = ["212", 0];
    }
  }

  // 3. --hades-preset
  if (opts.hadesPreset !== "default" && graph["101"]?.class_type === "HaDeSAnimaAttentionGuidance") {
    const preset = HADES_PRESETS[opts.hadesPreset];
    graph["101"].inputs.nag_scale = preset.nag_scale;
    graph["101"].inputs.nag_alpha = preset.nag_alpha;
    graph["101"].inputs.nag_tau = preset.nag_tau;
  }

  const isCfgSampler = (ct: unknown): boolean => ct === "KSampler" || ct === "RSMultiCharacterSampler";

  // 4. --cfg
  if (opts.cfg !== undefined) {
    if (isCfgSampler(graph["11"]?.class_type)) graph["11"]!.inputs.cfg = opts.cfg;
    if (isCfgSampler(graph["7"]?.class_type)) graph["7"]!.inputs.cfg = opts.cfg;
  }

  // 5. --sampler / --scheduler on primary Stage 1 (11 or 7) and Stage 2a (27 or 72) samplers
  if (opts.sampler !== undefined || opts.scheduler !== undefined) {
    for (const id of ["11", "7", "27", "72"]) {
      const node = graph[id];
      if (!isCfgSampler(node?.class_type)) continue;
      if (opts.sampler !== undefined) node.inputs.sampler_name = opts.sampler;
      if (opts.scheduler !== undefined) node.inputs.scheduler = opts.scheduler;
    }
  }
}

/**
 * 确定性 sampler seed post-patch（Carbon C1）：不重叠偏移覆盖全阶段节点。
 * - single / single-hd: "11"=seed, "27"=seed+100_000, "213"=seed+200_000
 * - multi / multi-fast / multi-hd: "11"=seed, "27"=seed+100_000
 * - single-fast (Q35): "11"=seed, "27"=seed+100_000
 * - single-fast (V8): "7"=seed, "72"=seed+100_000
 * - single-chat: "7"=seed
 */
export function postPatchSeeds(graph: Graph, seed: number, mode: string): PatchedSeeds {
  const patches: Record<string, number> = {};
  if (graph["301"]) {
    if (graph["11"]) {
      graph["11"].inputs.seed = seed;
      patches["11"] = seed;
    }
    if (graph["27"]) {
      graph["27"].inputs.seed = seed + 100_000;
      patches["27"] = seed + 100_000;
    }
  } else if (graph["213"]) {
    if (graph["11"]) {
      graph["11"].inputs.seed = seed;
      patches["11"] = seed;
    }
    if (graph["27"]) {
      graph["27"].inputs.seed = seed + 100_000;
      patches["27"] = seed + 100_000;
    }
    graph["213"].inputs.seed = seed + 200_000;
    patches["213"] = seed + 200_000;
  } else if (graph["72"]) {
    if (graph["7"]) {
      graph["7"].inputs.seed = seed;
      patches["7"] = seed;
    }
    graph["72"].inputs.seed = seed + 100_000;
    patches["72"] = seed + 100_000;
  } else if (graph["11"]?.class_type === "KSampler" && graph["27"]?.class_type === "KSampler") {
    graph["11"].inputs.seed = seed;
    patches["11"] = seed;
    graph["27"].inputs.seed = seed + 100_000;
    patches["27"] = seed + 100_000;
  } else if (graph["7"]?.class_type === "KSampler") {
    graph["7"].inputs.seed = seed;
    patches["7"] = seed;
  }
  return { mode, patches };
}

export function readCompiledPrompts(graph: Graph): { positive: string; negative: string; facePrompt?: string } {
  if (graph["301"]) {
    const pos = readPromptNodeText(graph["25"]) ?? String(graph["11"]?.inputs.prompt ?? "");
    const neg = readPromptNodeText(graph["26"]) ?? String(graph["11"]?.inputs.negative_prompt ?? "");
    return { positive: pos, negative: neg };
  }
  const isTextNode = (ct: unknown): boolean => ct === "CLIPTextEncode" || ct === "AnimaQ35V3Prompt";
  if (isTextNode(graph["7"]?.class_type)) {
    const pos = readPromptNodeText(graph["7"]) ?? "";
    const neg = readPromptNodeText(graph["8"]) ?? "";
    const facePrompt = readPromptNodeText(graph["212"]);
    return { positive: pos, negative: neg, ...(facePrompt !== undefined ? { facePrompt } : {}) };
  }
  if (isTextNode(graph["4"]?.class_type)) {
    return { positive: readPromptNodeText(graph["4"]) ?? "", negative: readPromptNodeText(graph["5"]) ?? "" };
  }
  return { positive: "", negative: "" };
}

// ---------------------------------------------------------------------------
// Layer 1 Deterministic Prompt & Pipeline Lints (with Carbon M1 fixes)
// ---------------------------------------------------------------------------

const HAN_RE = /\p{Script=Han}/u;
const QUALITY_SPAM_RE = /\b(?:masterpiece|best quality|absurdres|highres|official art|score_7)\b/i;
const NEG_PHRASING_RE = /\b(?:no|without|avoid)\b|\bbad hands\b|\bworst quality\b/i;
const HEAVY_CLIP_WEIGHT_RE = /\(\S+:1\.[3-9]\)|\(\S+:[2-9]/;
const MULTI_PRONOUN_RE = /\b(?:she|he|they|her|his|their)\b/i;

export function computeLintReport(params: {
  benchCase: BenchmarkCase;
  args: DrawArgs;
  actualRatio: string;
  actualGraphMode: string;
  roleInject: string;
  compiledPositive: string;
  retries: number;
  backendId?: string;
}): LintReport {
  const { benchCase, args, actualRatio, actualGraphMode, roleInject, compiledPositive, retries } = params;
  const isQ35 = params.backendId === "anima3.8b-q35";
  const items: LintItem[] = [];
  const add = (name: string, pass: boolean, penalty: number, detail: string) => {
    items.push({ name, pass, penalty, detail });
  };

  const rawPrompt = typeof args.prompt === "string" ? args.prompt : "";
  const rawDesc = typeof args.description === "string" ? args.description : "";
  const partTexts = Array.isArray(args.characters)
    ? args.characters.map((p) => (p && typeof p.description === "string" ? p.description : ""))
    : [];
  const allRaw = [rawPrompt, rawDesc, ...partTexts].filter(Boolean).join(" , ");

  // 1. First-attempt structural validity
  add("first_attempt_valid", retries === 0, 10, retries === 0 ? "retries=0" : `retries=${retries}`);

  // 2. Zero Chinese characters
  const hasHan = HAN_RE.test(allRaw);
  add("no_chinese", !hasHan, 10, hasHan ? "Han chars leaked into draw args" : "clean");

  // 3. Ratio expectation
  const ratioOk = actualRatio === benchCase.expectedRatio;
  add("ratio_match", ratioOk, 8, `actual=${actualRatio}, expected=${benchCase.expectedRatio}`);

  // 4. Graph mode expectation (e.g. H02 RS multi)
  if (benchCase.expectedGraphMode) {
    const modeOk = actualGraphMode === benchCase.expectedGraphMode;
    add("graph_mode_match", modeOk, 10, `actual=${actualGraphMode}, expected=${benchCase.expectedGraphMode}`);
  }

  // 5. Character / clothes / shoes expectations (Carbon M1: Boolean(args.clothes) === expectedClothes)
  if (benchCase.expectedCharacter !== undefined) {
    const charOk = args.character === benchCase.expectedCharacter;
    add("character_match", charOk, 12, `actual=${String(args.character)}, expected=${benchCase.expectedCharacter}`);
    if (benchCase.expectedClothes !== undefined) {
      const clothesOk = Boolean(args.clothes) === benchCase.expectedClothes;
      add("clothes_flag_match", clothesOk, 8, `actual=${Boolean(args.clothes)}, expected=${benchCase.expectedClothes}`);
    }
    if (benchCase.expectedShoes !== undefined) {
      const shoesOk = Boolean(args.shoes) === benchCase.expectedShoes;
      add("shoes_flag_match", shoesOk, 5, `actual=${Boolean(args.shoes)}, expected=${benchCase.expectedShoes}`);
    }
  } else if (benchCase.expectedPeople === "single") {
    add("no_unexpected_character", !args.character, 6, args.character ? `unexpected character=${args.character}` : "none");
  }

  // 6. Style expectation
  if (benchCase.expectedStyle !== undefined) {
    const styleOk = args.style === benchCase.expectedStyle;
    add("style_match", styleOk, 10, `actual=${String(args.style)}, expected=${benchCase.expectedStyle}`);
  }

  // 7. Solo / multi-subject check
  const compiledLower = compiledPositive.toLowerCase();
  const hasSolo = /\bsolo\b/i.test(compiledPositive);
  if (benchCase.expectedPeople === "single") {
    add("solo_present", hasSolo, 6, hasSolo ? "solo present" : "solo missing on single-person case");
  } else {
    add("multi_no_solo", !hasSolo, 10, hasSolo ? "solo leaked into multi-person prompt" : "solo absent");
    if (benchCase.expectedSubjectTags?.length) {
      const missing = benchCase.expectedSubjectTags.filter((tag) => !compiledLower.includes(tag.toLowerCase()));
      add("multi_subject_tags", missing.length === 0, 8, missing.length === 0 ? "all present" : `missing: ${missing.join(", ")}`);
    }
  }

  // 8. Multi-person pronoun check
  if (benchCase.expectedPeople === "multi") {
    const pronounText = [rawDesc, rawPrompt, ...partTexts].join(" ");
    const hit = MULTI_PRONOUN_RE.exec(pronounText);
    add("multi_no_pronouns", !hit, 8, hit ? `found pronoun "${hit[0]}"` : "clean");
  }

  // 9. Role trigger position anchored on first non-subject segment of stripRoleSubjectTags(resolved.role.inject)
  let roleTriggerRatio: number | null = null;
  if (benchCase.expectedCharacter && roleInject) {
    const stripped = stripRoleSubjectTags(roleInject);
    const firstSeg = stripped.split(",").map((s) => s.trim()).find(Boolean) ?? "";
    const normSeg = escapeInjected(normalizeTagForm(firstSeg)).toLowerCase();
    const firstSegLower = firstSeg.toLowerCase();
    const tokens = compiledPositive.split(/\s+/).filter(Boolean);
    const searchLower = compiledPositive.toLowerCase();
    const charIdx = searchLower.indexOf(normSeg) >= 0
      ? searchLower.indexOf(normSeg)
      : searchLower.indexOf(firstSegLower);
    if (charIdx >= 0 && tokens.length > 0) {
      const beforeWords = countWords(compiledPositive.slice(0, charIdx));
      roleTriggerRatio = Number((beforeWords / tokens.length).toFixed(3));
      const posOk = roleTriggerRatio <= 0.25;
      add(
        "role_trigger_front25",
        posOk,
        10,
        `firstSeg="${firstSeg}" at word ${beforeWords}/${tokens.length} (${(roleTriggerRatio * 100).toFixed(1)}%)`,
      );
    } else {
      add("role_trigger_front25", false, 10, `firstSeg="${firstSeg}" not found in compiled prompt`);
    }
  }

  // 10. Duplicate workflow quality prefix/suffix spam (both V8 and Q35 templates inject quality tags)
  const spamMatch = QUALITY_SPAM_RE.exec(allRaw);
  add("no_quality_spam", !spamMatch, 6, spamMatch ? `found "${spamMatch[0]}"` : "clean");

  // 11. Negative phrasing in positive slots (whitelist \bno humans\b)
  const negCandidate = allRaw.replace(/\bno\s+humans\b/gi, "");
  const negMatch = NEG_PHRASING_RE.exec(negCandidate);
  add("no_negative_phrasing", !negMatch, 6, negMatch ? `found "${negMatch[0]}"` : "clean");

  // 12. Raw args.prompt underscore check exempting score_\d+ and @artist
  const rawTokens = rawPrompt.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
  const badUnderscores = rawTokens.filter((tok) => {
    if (!tok.includes("_")) return false;
    if (/^score_\d+$/i.test(tok)) return false;
    if (tok.startsWith("@")) return false;
    // Strip trailing punctuation before checking
    const strippedTok = tok.replace(/[().,:;!?]+$/g, "").replace(/^[()]+/g, "");
    if (/^score_\d+$/i.test(strippedTok) || strippedTok.startsWith("@")) return false;
    return strippedTok.includes("_");
  });
  add(
    "no_underscore_leak",
    badUnderscores.length === 0,
    5,
    badUnderscores.length === 0 ? "clean" : `leaks: ${badUnderscores.slice(0, 6).join(", ")}`,
  );

  // 13. Heavy CLIP weight syntax
  const weightMatch = HEAVY_CLIP_WEIGHT_RE.exec(allRaw);
  add("no_heavy_clip_weight", !weightMatch, 5, weightMatch ? `found "${weightMatch[0]}"` : "clean");

  // 14. Word budgets: prompt 12–55 words (RS multi: combined top + characters[].description 12–120), description 0–95 words, total compiled <= 240 words
  const promptWords = countWords(rawPrompt);
  const descriptionWords = countWords(rawDesc);
  const totalCompiledWords = countWords(compiledPositive);
  const charDescWords = partTexts.reduce((s, t) => s + countWords(t), 0);
  const effectivePromptWords = actualGraphMode === "multi" ? promptWords + charDescWords : promptWords;
  const promptBudgetOk = actualGraphMode === "multi"
    ? effectivePromptWords >= 12 && effectivePromptWords <= 120
    : promptWords >= 12 && promptWords <= 55;
  add(
    "prompt_word_budget",
    promptBudgetOk,
    5,
    actualGraphMode === "multi"
      ? `combinedPromptWords=${effectivePromptWords} (top=${promptWords}, chars=${charDescWords}, target 12-120)`
      : `promptWords=${promptWords} (target 12-55)`,
  );
  // 14. Word budgets: prompt 12–55 words (RS multi: combined top + characters[].description 12–120),
  // description 0–95 (Q35: 0–260), total compiled <= 240 (Q35: <= 360)
  const descMax = isQ35 ? 260 : 95;
  const totalMax = isQ35 ? 360 : 240;
  const descBudgetOk = descriptionWords <= descMax;
  add("description_word_budget", descBudgetOk, 5, `descriptionWords=${descriptionWords} (target 0-${descMax})`);
  const totalBudgetOk = totalCompiledWords <= totalMax;
  add("total_word_budget", totalBudgetOk, 6, `totalCompiledWords=${totalCompiledWords} (target <=${totalMax})`);

  const deduction = items.reduce((sum, item) => (item.pass ? sum : sum + item.penalty), 0);
  const score = Math.max(0, Math.min(100, 100 - deduction));
  const passed = items.filter((item) => item.pass).length;

  return {
    score,
    passed,
    total: items.length,
    promptWords,
    descriptionWords,
    totalCompiledWords,
    roleTriggerRatio,
    items,
  };
}

// ---------------------------------------------------------------------------
// Image downscaling (sharp → python3 PIL fallback → raw PNG)
// ---------------------------------------------------------------------------

let pythonPilAvailable: boolean | undefined;

export function stripPngTextChunks(buf: Buffer): Buffer {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("invalid PNG signature");
  }
  const DROP_TYPES = new Set(["tEXt", "iTXt", "zTXt"]);
  const kept: Buffer[] = [buf.subarray(0, 8)];
  let offset = 8;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error(`truncated PNG chunk header at offset ${offset}`);
    }
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkEnd = offset + 12 + len;
    if (chunkEnd > buf.length) {
      throw new Error(`truncated PNG chunk "${type}" at offset ${offset}`);
    }
    if (!DROP_TYPES.has(type)) {
      kept.push(buf.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === "IEND") break;
  }
  return Buffer.concat(kept);
}

export async function writeBlindPng(src: string, dest: string): Promise<void> {
  try {
    const sharpMod = await import("sharp");
    const sharpFn = sharpMod.default;
    // Do NOT call .withMetadata() so sharp strips tEXt/iTXt/zTXt/EXIF/ICC metadata by default.
    await sharpFn(src).png().toFile(dest);
    return;
  } catch {
    // Pure-Buffer fallback if sharp fails or is unavailable
    const stripped = stripPngTextChunks(readFileSync(src));
    writeFileSync(dest, stripped);
  }
}

export async function encodeImageForVlm(pngPath: string, maxLongEdge = 1280, quality = 90): Promise<{ mime: string; base64: string }> {
  // 1. Try in-process sharp first (already in package.json dependencies)
  try {
    const sharpMod = await import("sharp");
    const sharpFn = sharpMod.default;
    const raw = readFileSync(pngPath);
    const meta = await sharpFn(raw).metadata();
    const longEdge = Math.max(meta.width ?? 0, meta.height ?? 0);
    let pipeline = sharpFn(raw);
    if (longEdge > maxLongEdge) {
      pipeline = pipeline.resize({
        width: (meta.width ?? 0) >= (meta.height ?? 0) ? maxLongEdge : undefined,
        height: (meta.height ?? 0) > (meta.width ?? 0) ? maxLongEdge : undefined,
        fit: "inside",
        withoutEnlargement: true,
      });
    }
    const buf = await pipeline.jpeg({ quality }).toBuffer();
    return { mime: "image/jpeg", base64: buf.toString("base64") };
  } catch {
    // fallback below
  }

  // 2. Fallback to python3 PIL (with cached availability check and timeout)
  try {
    if (pythonPilAvailable === undefined) {
      const probe = spawnSync("python3", ["-c", "import PIL"], {
        encoding: "utf8",
        timeout: 5_000,
      });
      pythonPilAvailable = probe.status === 0;
    }
    if (pythonPilAvailable) {
      const pyScript = [
        "import sys, io, base64",
        "from PIL import Image",
        "im = Image.open(sys.argv[1]).convert('RGB')",
        "m = int(sys.argv[2])",
        "q = int(sys.argv[3])",
        "w, h = im.size",
        "if max(w, h) > m:",
        "  scale = m / float(max(w, h))",
        "  im = im.resize((max(1, int(round(w*scale))), max(1, int(round(h*scale)))), Image.LANCZOS)",
        "buf = io.BytesIO()",
        "im.save(buf, format='JPEG', quality=q)",
        "sys.stdout.write(base64.b64encode(buf.getvalue()).decode('ascii'))",
      ].join("\n");
      const proc = spawnSync("python3", ["-c", pyScript, pngPath, String(maxLongEdge), String(quality)], {
        encoding: "utf8",
        maxBuffer: 25 * 1024 * 1024,
        timeout: 15_000,
      });
      if (proc.status === 0 && proc.stdout.trim().length > 32) {
        return { mime: "image/jpeg", base64: proc.stdout.trim() };
      }
    }
  } catch {
    // fallback below
  }

  // 3. Raw PNG fallback
  const raw = readFileSync(pngPath);
  return { mime: "image/png", base64: raw.toString("base64") };
}

export function buildVlmHeaders(): Record<string, string> {
  const apiKey = process.env.LOCAL_DRAW_LLM_API_KEY?.trim();
  return apiKey
    ? { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` }
    : { "Content-Type": "application/json" };
}

async function preflightVisionCheck(llmOrigin: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  // 1x1 valid PNG
  const tinyPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const resp = await fetchImpl(`${llmOrigin}/v1/chat/completions`, {
    method: "POST",
    headers: buildVlmHeaders(),
    body: JSON.stringify({
      model: "local-draw",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Reply OK." },
            { type: "image_url", image_url: { url: `data:image/png;base64,${tinyPng}` } },
          ],
        },
      ],
      temperature: 0.1,
      max_tokens: 16,
      reasoning_effort: "low",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Vision preflight failed at ${llmOrigin} (HTTP ${resp.status}): ${body.slice(0, 300)}`);
  }
}

// ---------------------------------------------------------------------------
// Markdown summary renderers
// ---------------------------------------------------------------------------

function renderRunSummaryMd(results: ArmResultsFile, vlm?: VlmScoresFile): string {
  const lines: string[] = [];
  lines.push(`# Anima 3.8B V8 Eval Summary — \`${results.arm}\` (\`${results.suite}\`)`);
  lines.push("");
  lines.push(`- Timestamp: \`${results.timestamp}\``);
  lines.push(`- Total: ${results.aggregate.totalCases} (ok: ${results.aggregate.succeeded}, fail: ${results.aggregate.failed})`);
  lines.push(`- Avg Lint Score: **${results.aggregate.avgLintScore.toFixed(1)}** / 100`);
  lines.push(`- Avg LLM ms: ${results.aggregate.avgLlmMs.toFixed(0)} | Total Retries: ${results.aggregate.totalRetries} | Avg Reasoning Chars: ${results.aggregate.avgReasoningChars.toFixed(0)} | Avg Completion Tok: ${results.aggregate.avgCompletionTokens.toFixed(0)}`);
  lines.push(`- Avg Words: prompt=${results.aggregate.avgPromptWords.toFixed(1)}, desc=${results.aggregate.avgDescriptionWords.toFixed(1)}, compiled=${results.aggregate.avgCompiledWords.toFixed(1)}`);
  lines.push(`- Avg ComfyUI ms: ${results.aggregate.avgComfyMs !== null ? results.aggregate.avgComfyMs.toFixed(0) : "skipped"}`);
  lines.push("");
  lines.push("## Layer 1 Per-Case Diagnostics");
  lines.push("");
  lines.push("| Case | Seed | Mode | Ratio | Char | Lint | Words (P/D/T) | Role% | LLM ms | Comfy ms | Retries | Notes |");
  lines.push("|---|---:|---|---|---|---:|---|---:|---:|---:|---:|---|");
  for (const r of results.records) {
    const failedLints = r.lint.items.filter((i) => !i.pass).map((i) => i.name).join(", ");
    const rolePct = r.lint.roleTriggerRatio !== null ? `${(r.lint.roleTriggerRatio * 100).toFixed(0)}%` : "-";
    lines.push(
      `| ${r.caseId} | ${r.seed} | ${r.graphMode} | ${r.args.ratio ?? "3:4"} | ${r.args.character ?? "-"} | ${r.lint.score} | ${r.lint.promptWords}/${r.lint.descriptionWords}/${r.lint.totalCompiledWords} | ${rolePct} | ${r.llm.totalMs} | ${r.comfyMs ?? "-"} | ${r.llm.retries} | ${r.error ? `ERR: ${r.error}` : failedLints || "ok"} |`,
    );
  }
  lines.push("");
  lines.push("## Layer 1 Check Pass Rates");
  lines.push("");
  for (const [k, v] of Object.entries(results.aggregate.lintPassRates)) {
    lines.push(`- \`${k}\`: ${v}`);
  }

  if (vlm) {
    lines.push("");
    lines.push("## Layer 2 Automated VLM Rubric");
    lines.push("");
    lines.push(`- Scored: ${vlm.aggregate.scored} (failed: ${vlm.aggregate.failed})`);
    const rawAvgSuffix =
      vlm.aggregate.avgRawComposite !== undefined
        ? ` (raw VLM avg: ${vlm.aggregate.avgRawComposite.toFixed(1)}, clamped: ${vlm.aggregate.clampedCount ?? 0})`
        : "";
    lines.push(`- Avg Composite: **${vlm.aggregate.avgComposite.toFixed(1)}** / 100${rawAvgSuffix} | Pass Rate: **${(vlm.aggregate.passRate * 100).toFixed(1)}%**`);
    lines.push(`- Avg D1–D5: D1=${vlm.aggregate.avgD1.toFixed(2)}, D2=${vlm.aggregate.avgD2.toFixed(2)}, D3=${vlm.aggregate.avgD3.toFixed(2)}, D4=${vlm.aggregate.avgD4.toFixed(2)}, D5=${vlm.aggregate.avgD5.toFixed(2)}`);
    lines.push(`- Critical Defects Total: ${vlm.aggregate.criticalDefectTotal}`);
    lines.push(`- Flags: ${ALL_FLAG_KEYS.map((k) => `${k}=${vlm.aggregate.flagCounts[k]}`).join(", ")}`);
    lines.push("");
    lines.push("| Case | Seed | D1 | D2 | D3 | D4 | D5 | Comp | Raw | Unsat | Defs | Pass | Flags | Clamps | Notes |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|---|");
    for (const s of vlm.scores) {
      const activeFlags = ALL_FLAG_KEYS.filter((k) => s.flags[k]).join(", ") || "-";
      const rawComp = s.rawScores ? s.rawScores.composite.toFixed(1) : "-";
      const unsat = s.unsatisfiedClauses !== undefined ? String(s.unsatisfiedClauses) : "-";
      const defs = s.observedDefects !== undefined ? String(s.observedDefects.length) : "-";
      const clamps = s.clampsApplied?.length ? s.clampsApplied.join(",") : "-";
      lines.push(
        `| ${s.caseId} | ${s.seed} | ${s.D1} | ${s.D2} | ${s.D3} | ${s.D4} | ${s.D5} | ${s.composite.toFixed(1)} | ${rawComp} | ${unsat} | ${defs} | ${s.pass ? "PASS" : "FAIL"} | ${activeFlags} | ${clamps} | ${s.rawError ? `ERR: ${s.rawError}` : s.notes.replace(/\|/g, "/").slice(0, 80)} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Subcommand: run
// ---------------------------------------------------------------------------

export function unsupportedCaseReason(benchCase: BenchmarkCase, backend: DrawBackend): string | undefined {
  if (benchCase.mode === "chat" && !backend.capabilities.modes.chat) {
    return 'mode="chat" not supported';
  }
  if (benchCase.expectedGraphMode && !backend.capabilities.modes[benchCase.expectedGraphMode]) {
    return `mode="${benchCase.expectedGraphMode}" not supported`;
  }
  if (benchCase.expectedStyle !== undefined && !backend.capabilities.styleModes.includes("single")) {
    return `style="${benchCase.expectedStyle}" not supported`;
  }
  return undefined;
}

function stripModelArg(args: DrawArgs): DrawArgs {
  if (args.model === undefined) return args;
  const next = { ...args };
  delete next.model;
  return next;
}

function assertResolvedBackend(resolved: ResolvedDrawRequest, expectedBackendId: string): void {
  if (resolved.backend.id !== expectedBackendId) {
    throw new Error(`resolved backend "${resolved.backend.id}" does not match --backend "${expectedBackendId}"`);
  }
}

export function buildGraphWithProfile(resolved: ResolvedDrawRequest, promptProfile?: DrawPromptProfile): DrawBuiltGraph {
  if (!promptProfile) return buildDrawGraph(resolved);
  if (resolved.backend.id === "anima3.8b-q35" && promptProfile.styleSuffix?.trim()) {
    throw new Error(
      "--suffix-override / promptProfile.styleSuffix is not supported on anima3.8b-q35 (Q35 places Description: last, so styleSuffix leaks into the prose slot; use --prefix-override or --pos instead)",
    );
  }
  const commonFields = {
    mode: resolved.mode,
    fast: resolved.isFast,
    ...(resolved.layoutPrompt !== undefined ? { layoutPrompt: resolved.layoutPrompt } : {}),
    width: resolved.width,
    height: resolved.height,
    hd: resolved.hd,
    ...(resolved.resolvedModelFile ? { modelFile: resolved.resolvedModelFile } : {}),
    ...(resolved.role ? { role: resolved.role } : {}),
    ...(resolved.style ? { style: resolved.style } : {}),
    ...(resolved.parts ? { parts: resolved.parts } : {}),
    ...(resolved.layout !== undefined ? { layout: resolved.layout } : {}),
    ...(resolved.framing !== undefined ? { framing: resolved.framing } : {}),
    ...(resolved.spacing !== undefined ? { spacing: resolved.spacing } : {}),
    ...(resolved.placement !== undefined ? { placement: resolved.placement } : {}),
    ...(resolved.nsfw !== undefined ? { nsfw: resolved.nsfw } : {}),
    promptProfile,
  };
  if (usesDescriptionSeparator(resolved.backend.id)) {
    const slots = resolveDescriptionSlots(resolved.positive, resolved.description);
    return resolved.backend.buildGraph({
      ...commonFields,
      prompt: slots.tags,
      ...(slots.description !== undefined ? { description: slots.description } : {}),
    });
  }
  return resolved.backend.buildGraph({
    ...commonFields,
    prompt: assembleDrawPrompt(resolved.backend.id, resolved.positive, resolved.description),
  });
}

async function cmdRun(argv: readonly string[]): Promise<void> {
  const parsedArgs = parseSubcommandArgs("run", argv);
  const { values, bools } = parsedArgs;
  const arm = values.get("--arm")!;
  const backendId = values.get("--backend") ?? "anima3.8b";
  const drawBackends = DRAW_BACKENDS;
  const backend = getDrawBackend(backendId, drawBackends);
  if (!backend) {
    throw new Error(`unknown --backend: "${backendId}"`);
  }
  if (backend.loraFamily !== "anima") {
    const animaIds = [...drawBackends.values()]
      .filter((b) => b.loraFamily === "anima")
      .map((b) => b.id)
      .join(", ");
    throw new Error(
      `--backend "${backendId}" has loraFamily="${backend.loraFamily}" (animaOnly harness only supports: ${animaIds})`,
    );
  }
  const suiteRaw = values.get("--suite") ?? "dev";
  if (suiteRaw !== "dev" && suiteRaw !== "heldout") {
    throw new Error(`--suite must be "dev" or "heldout", got "${suiteRaw}"`);
  }
  const suite: SuiteName = suiteRaw;
  const caseFilterRaw = values.get("--cases");
  const caseFilter = caseFilterRaw
    ? new Set(caseFilterRaw.split(",").map((s) => s.trim()).filter(Boolean))
    : undefined;
  const seedCount = getOptionalNumber(values, "--seeds") ?? 1;
  if (seedCount !== 1 && seedCount !== 2) {
    throw new Error(`--seeds must be 1 or 2, got ${seedCount}`);
  }

  const llmOrigin = normalizeLlmOrigin(values.get("--llm-url") ?? DEFAULT_LLM_URL);
  const comfyEndpoint = values.get("--comfy-url") ?? DEFAULT_COMFY_URL;
  const outDir = resolve(values.get("--out") ?? join(DATA_HOME, "experiments", "anima38b", arm));
  const guideFile = values.get("--guide-file");
  const systemFile = values.get("--system-file");
  const retryFile = values.get("--retry-file");

  const reasoningEffortRaw = values.get("--reasoning-effort") ?? "default";
  if (!["default", "none", "low", "medium", "high", "xhigh"].includes(reasoningEffortRaw)) {
    throw new Error(`invalid --reasoning-effort: ${reasoningEffortRaw}`);
  }
  const reasoningEffort = reasoningEffortRaw as ReasoningEffortOpt;
  const temperature = getOptionalNumber(values, "--temperature");
  const roleFront = bools.has("--role-front");

  const facePromptModeRaw = values.get("--face-prompt-mode") ?? "default";
  if (
    facePromptModeRaw !== "default" &&
    facePromptModeRaw !== "head-only" &&
    facePromptModeRaw !== "detailed-full"
  ) {
    throw new Error(`invalid --face-prompt-mode: ${facePromptModeRaw}`);
  }
  const facePromptMode: FacePromptMode = facePromptModeRaw;

  const hadesPresetRaw = values.get("--hades-preset") ?? "default";
  if (hadesPresetRaw !== "default" && hadesPresetRaw !== "anti-burn" && hadesPresetRaw !== "high-adherence") {
    throw new Error(`invalid --hades-preset: ${hadesPresetRaw}`);
  }
  const hadesPreset: HadesPreset = hadesPresetRaw;

  const negOverride = values.get("--neg-override");
  const suffixOverride = values.get("--suffix-override");
  const prefixOverride = values.get("--prefix-override");
  if (roleFront && backendId !== "anima3.8b") {
    throw new Error(
      `--role-front is only supported on --backend anima3.8b (backend "${backendId}" has no node 25 / uses Description: dual-slot ordering)`,
    );
  }
  if (suffixOverride?.trim() && backendId === "anima3.8b-q35") {
    throw new Error(
      "--suffix-override is not supported on --backend anima3.8b-q35 (Q35 places Description: last, so styleSuffix leaks into the prose slot; use --prefix-override or --pos instead)",
    );
  }
  const cfg = getOptionalNumber(values, "--cfg");
  const sampler = values.get("--sampler")?.trim() || undefined;
  const scheduler = values.get("--scheduler")?.trim() || undefined;
  if (values.has("--sampler") && !sampler) throw new Error('invalid empty flag --sampler');
  if (values.has("--scheduler") && !scheduler) throw new Error('invalid empty flag --scheduler');
  const chatDeadlineOverride = getOptionalNumber(values, "--chat-deadline");
  const replayFromDir = values.get("--replay-prompts-from");
  const llmOnly = bools.has("--llm-only");
  const dryRun = bools.has("--dry-run");

  const cases = loadSuite(suite, caseFilter);
  const prompts = loadPromptsWithOverrides({ guideFile, systemFile, retryFile });
  const tagsCsvPath = join(DATA_HOME, "danbooru.csv");
  const tagsCsv = existsSync(tagsCsvPath) ? tagsCsvPath : undefined;

  let replayMap = new Map<string, CaseRunRecord>();
  if (replayFromDir) {
    const replayPath = join(resolve(replayFromDir), "results.json");
    const replayData = JSON.parse(readFileSync(replayPath, "utf8")) as ArmResultsFile;
    replayMap = buildReplayMap(replayData.records);
  }

  const promptProfile: DrawPromptProfile | undefined =
    prefixOverride !== undefined || suffixOverride !== undefined || negOverride !== undefined
      ? {
          ...(prefixOverride !== undefined ? { qualityPrefix: prefixOverride } : {}),
          ...(suffixOverride !== undefined ? { styleSuffix: suffixOverride } : {}),
          ...(negOverride !== undefined ? { negativeBaseline: negOverride } : {}),
        }
      : undefined;

  if (!dryRun) {
    mkdirSync(join(outDir, "images"), { recursive: true });
  }

  const tracker = createMetricsFetch({ reasoningEffort, temperature });
  const records: CaseRunRecord[] = [];
  let dryRunSkipped = 0;

  for (const benchCase of cases) {
    const unsupported = unsupportedCaseReason(benchCase, backend);
    if (unsupported) {
      if (dryRun) {
        dryRunSkipped++;
        console.log(`[dry-run:skip] ${benchCase.id} unsupported on backend=${backendId}: ${unsupported}`);
      } else {
        console.log(`[skip:${arm}] ${benchCase.id} unsupported on backend=${backendId}: ${unsupported}`);
      }
      continue;
    }
    const seeds = benchCase.seeds.slice(0, seedCount);
    for (const seed of seeds) {
      if (dryRun) {
        const fakeArgs: DrawArgs = benchCase.expectedGraphMode === "multi"
          ? {
              prompt: "2girls, rooftop railing, sunset sky, holding soda cans, warm light, clouds, clean anime lines, depth of field",
              characters: [
                { description: "short silver hair, smiling, drinking soda, school uniform" },
                { description: "long black hair, glasses, calm expression, looking away, school uniform" },
              ],
              layout: "left_right",
              placement: "left",
              ratio: benchCase.expectedRatio,
            }
          : benchCase.expectedPeople === "multi"
            ? {
                prompt: `${(benchCase.expectedSubjectTags ?? ["2girls"]).join(", ")}, outdoors, smiling, clean anime lines, soft light, detailed background, candid moment`,
                description: "Two anime characters stand together in a scenic outdoor setting with clear lighting and distinct appearances.",
                ratio: benchCase.expectedRatio,
              }
            : {
                prompt: "1girl, solo, standing, smile, blue sky, white shirt, looking at viewer, soft sunlight, clouds, breeze, clean lines",
                description: "A cheerful anime girl standing outdoors under a bright blue sky with soft clouds and gentle sunlight.",
                ratio: benchCase.expectedRatio,
                ...(benchCase.expectedCharacter ? { character: benchCase.expectedCharacter } : {}),
                ...(benchCase.expectedClothes !== undefined ? { clothes: benchCase.expectedClothes } : {}),
                ...(benchCase.expectedShoes !== undefined ? { shoes: benchCase.expectedShoes } : {}),
                ...(benchCase.expectedStyle ? { style: benchCase.expectedStyle } : {}),
              };
        const resolved = resolveDrawRequest(stripModelArg(fakeArgs), {
          messages: prompts.messages,
          drawBackend: () => backendId,
          drawBackends,
          animaOnly: true,
          allowRef: false,
        });
        assertResolvedBackend(resolved, backendId);
        const built = benchCase.mode === "chat"
          ? anima38bBackend.buildGraph({
              mode: "chat",
              fast: true,
              prompt: assembleDrawPrompt("anima3.8b", resolved.positive, resolved.description),
              width: resolved.width,
              height: resolved.height,
              hd: false,
              ...(resolved.role ? { role: resolved.role } : {}),
              ...(promptProfile ? { promptProfile } : {}),
            })
          : buildGraphWithProfile(resolved, promptProfile);
        applyExperimentalGraphTransforms(built.graph, resolved, {
          roleFront,
          facePromptMode,
          hadesPreset,
          cfg,
          sampler,
          scheduler,
          prefixOverride,
          suffixOverride,
        });
        const patchedSeeds = postPatchSeeds(built.graph, seed, benchCase.mode === "chat" ? "chat" : resolved.mode);
        const compiled = readCompiledPrompts(built.graph);
        const lint = computeLintReport({
          benchCase,
          args: fakeArgs,
          actualRatio: benchCase.expectedRatio,
          actualGraphMode: benchCase.mode === "chat" ? "chat" : resolved.mode,
          roleInject: resolved.role?.inject ?? "",
          compiledPositive: compiled.positive,
          retries: 0,
          backendId: resolved.backend.id,
        });
        console.log(`[dry-run] ${benchCase.id} s=${seed} backend=${resolved.backend.id} mode=${benchCase.mode === "chat" ? "chat" : resolved.mode} seeds=${JSON.stringify(patchedSeeds.patches)} rolePct=${lint.roleTriggerRatio ?? "-"} lint=${lint.score}`);
        continue;
      }

      console.log(`[run:${arm}] ${benchCase.id} seed=${seed} mode=${benchCase.mode}...`);
      let args: DrawArgs | undefined;
      let argsJson = "";
      let resolved: ResolvedDrawRequest | undefined;
      let built: DrawBuiltGraph | undefined;
      let llmMetrics: LlmRunMetrics = {
        totalMs: 0,
        httpCalls: 0,
        preDrawCalls: 0,
        retries: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        reasoningChars: 0,
        calls: [],
      };
      let turn1: TurnDiagnostic | undefined;
      let llmSkipped = false;
      let actualRatio: DrawRatio = benchCase.expectedRatio;
      let actualGraphMode: string = benchCase.mode;
      let errorMsg: string | undefined;

      try {
        if (replayFromDir) {
          llmSkipped = true;
          const replayed = replayMap.get(`${benchCase.id}#${seed}`) ?? replayMap.get(benchCase.id);
          if (!replayed) {
            throw new Error(`no valid non-error replay record for ${benchCase.id}#${seed}`);
          }
          args = stripModelArg(replayed.args);
          argsJson = replayed.argsJson;
          turn1 = replayed.turn1;
          resolved = resolveDrawRequest(args, {
            messages: prompts.messages,
            drawBackend: () => backendId,
            drawBackends,
            animaOnly: true,
            allowRef: false,
          });
          assertResolvedBackend(resolved, backendId);
          const argRatio = typeof args.ratio === "string" ? args.ratio.trim() : "";
          actualRatio = Object.hasOwn(resolved.backend.ratioSizes, argRatio) ? (argRatio as DrawRatio) : "3:4";
          actualGraphMode = benchCase.mode === "chat" ? "chat" : resolved.mode;
        } else if (benchCase.mode === "chat") {
          if (!backend.capabilities.modes.chat) {
            throw new Error(`mode="chat" is not supported on backend "${backendId}"`);
          }
          tracker.reset();
          const t0 = performance.now();
          const chatRes = await planLocalChatDraw({
            prompt: benchCase.userText,
            scene: benchCase.scene ?? "group",
            ...(benchCase.persona ? { persona: benchCase.persona } : {}),
            llmUrl: llmOrigin,
            prompts,
            drawBackends,
            ...(tagsCsv ? { tagsCsv } : {}),
            fetchImpl: tracker.fetchImpl,
          });
          llmMetrics = tracker.finish(performance.now() - t0);
          const captured = tracker.lastDrawArgs();
          const resolvedChar = chatRes.character ?? captured?.character;
          args = captured
            ? {
                ...captured,
                ...(chatRes.character !== undefined ? { character: chatRes.character } : {}),
              }
            : {
                prompt: chatRes.prompt,
                ...(chatRes.description ? { description: chatRes.description } : {}),
                ...(chatRes.character ? { character: chatRes.character } : {}),
                ratio: chatRes.ratio,
              };
          argsJson = JSON.stringify(args);
          actualRatio = chatRes.ratio;
          actualGraphMode = "chat";
          resolved = resolveDrawRequest(
            {
              prompt: chatRes.prompt,
              ...(chatRes.description ? { description: chatRes.description } : {}),
              ...(resolvedChar ? { character: resolvedChar } : {}),
              ...(args.clothes !== undefined ? { clothes: args.clothes } : {}),
              ...(args.shoes !== undefined ? { shoes: args.shoes } : {}),
              ratio: chatRes.ratio,
            },
            {
              messages: prompts.messages,
              drawBackend: () => backendId,
              drawBackends,
              animaOnly: true,
              allowRef: false,
            },
          );
          assertResolvedBackend(resolved, backendId);
          // Reuse exact chatRes.built only if no promptProfile override; else rebuild cleanly with promptProfile
          if (!promptProfile) {
            built = chatRes.built;
          }
        } else if (benchCase.turns) {
          const store = new LocalDrawSessionStore();
          const chatKey = `eval:${arm}:${benchCase.id}:${seed}`;

          // Turn 1
          tracker.reset();
          const t1Start = performance.now();
          const res1 = await planLocalDraw({
            chatKey,
            userText: benchCase.turns[0],
            llmUrl: llmOrigin,
            prompts,
            ...(tagsCsv ? { tagsCsv } : {}),
            drawBackend: () => backendId,
            drawBackends,
            store,
            fetchImpl: tracker.fetchImpl,
            ...(reasoningEffort !== "default" ? { reasoningEffort } : {}),
          });
          const llm1 = tracker.finish(performance.now() - t1Start);
          turn1 = {
            userText: benchCase.turns[0],
            args: res1.args,
            argsJson: res1.argsJson,
            llm: llm1,
          };
          store.append(chatKey, { user: benchCase.turns[0], argsJson: res1.argsJson, at: Date.now() }, res1.generation);

          // Turn 2
          tracker.reset();
          const t2Start = performance.now();
          const res2 = await planLocalDraw({
            chatKey,
            userText: benchCase.turns[1],
            llmUrl: llmOrigin,
            prompts,
            ...(tagsCsv ? { tagsCsv } : {}),
            drawBackend: () => backendId,
            drawBackends,
            store,
            fetchImpl: tracker.fetchImpl,
            ...(reasoningEffort !== "default" ? { reasoningEffort } : {}),
          });
          llmMetrics = tracker.finish(performance.now() - t2Start);
          args = stripModelArg(res2.args);
          argsJson = res2.argsJson;
          resolved = res2.resolved.backend.id === backendId && res2.args.model === undefined
            ? res2.resolved
            : resolveDrawRequest(args, {
                messages: prompts.messages,
                drawBackend: () => backendId,
                drawBackends,
                animaOnly: true,
                allowRef: false,
              });
          assertResolvedBackend(resolved, backendId);
          const argRatio = typeof args.ratio === "string" ? args.ratio.trim() : "";
          actualRatio = Object.hasOwn(resolved.backend.ratioSizes, argRatio) ? (argRatio as DrawRatio) : "3:4";
          actualGraphMode = resolved.mode;
        } else {
          const store = new LocalDrawSessionStore();
          const chatKey = `eval:${arm}:${benchCase.id}:${seed}`;
          tracker.reset();
          const t0 = performance.now();
          const planned = await planLocalDraw({
            chatKey,
            userText: benchCase.userText,
            llmUrl: llmOrigin,
            prompts,
            ...(tagsCsv ? { tagsCsv } : {}),
            drawBackend: () => backendId,
            drawBackends,
            store,
            fetchImpl: tracker.fetchImpl,
            ...(reasoningEffort !== "default" ? { reasoningEffort } : {}),
          });
          llmMetrics = tracker.finish(performance.now() - t0);
          args = stripModelArg(planned.args);
          argsJson = planned.argsJson;
          resolved = planned.resolved.backend.id === backendId && planned.args.model === undefined
            ? planned.resolved
            : resolveDrawRequest(args, {
                messages: prompts.messages,
                drawBackend: () => backendId,
                drawBackends,
                animaOnly: true,
                allowRef: false,
              });
          assertResolvedBackend(resolved, backendId);
          const argRatio = typeof args.ratio === "string" ? args.ratio.trim() : "";
          actualRatio = Object.hasOwn(resolved.backend.ratioSizes, argRatio) ? (argRatio as DrawRatio) : "3:4";
          actualGraphMode = resolved.mode;
        }

        // Build graph with promptProfile overrides if not already built
        if (!built && resolved) {
          if (actualGraphMode === "chat") {
            if (!backend.capabilities.modes.chat) {
              throw new Error(`mode="chat" is not supported on backend "${backendId}"`);
            }
            const assembled = assembleDrawPrompt("anima3.8b", resolved.positive, resolved.description);
            built = anima38bBackend.buildGraph({
              mode: "chat",
              fast: true,
              prompt: assembled,
              width: resolved.width,
              height: resolved.height,
              hd: false,
              ...(resolved.role ? { role: resolved.role } : {}),
              ...(promptProfile ? { promptProfile } : {}),
            });
          } else {
            built = buildGraphWithProfile(resolved, promptProfile);
          }
        }

        if (!args || !resolved || !built) {
          throw new Error("internal error: missing args/resolved/built");
        }

        applyExperimentalGraphTransforms(built.graph, resolved, {
          roleFront,
          facePromptMode,
          hadesPreset,
          cfg,
          sampler,
          scheduler,
          prefixOverride,
          suffixOverride,
        });

        const patchedSeeds = postPatchSeeds(built.graph, seed, actualGraphMode);
        const compiled = readCompiledPrompts(built.graph);
        const lint = computeLintReport({
          benchCase,
          args,
          actualRatio,
          actualGraphMode,
          roleInject: resolved.role?.inject ?? "",
          compiledPositive: compiled.positive,
          retries: llmMetrics.retries,
          backendId: resolved.backend.id,
        });

        const originalDeadline = built.deadline;
        const effectiveDeadline =
          actualGraphMode === "chat" && chatDeadlineOverride !== undefined
            ? chatDeadlineOverride
            : originalDeadline;

        let comfyMs: number | null = null;
        let imageFile: string | null = null;
        let exceededOriginalDeadline = false;

        if (!llmOnly) {
          const c0 = performance.now();
          const png = await execGraph(comfyEndpoint, built.graph, {
            deadline: effectiveDeadline,
            outputNode: built.outputNode,
            outputType: built.outputType,
            stageNodes: built.stageNodes,
            stageMap: built.stageMap,
            extraModelFileFields: resolved.backend.extraModelFileFields ?? backend.extraModelFileFields,
            onSubmitted: () => {},
          });
          comfyMs = Math.round(performance.now() - c0);
          exceededOriginalDeadline = comfyMs > originalDeadline;
          imageFile = `images/${benchCase.id}_s${seed}.png`;
          writeFileSync(join(outDir, imageFile), png);
        }

        records.push({
          caseId: benchCase.id,
          seed,
          mode: benchCase.mode,
          graphMode: actualGraphMode,
          userText: benchCase.userText,
          expectedRatio: benchCase.expectedRatio,
          expectedPeople: benchCase.expectedPeople,
          ...(benchCase.expectedCharacter !== undefined ? { expectedCharacter: benchCase.expectedCharacter } : {}),
          ...(benchCase.expectedClothes !== undefined ? { expectedClothes: benchCase.expectedClothes } : {}),
          ...(benchCase.expectedShoes !== undefined ? { expectedShoes: benchCase.expectedShoes } : {}),
          ...(benchCase.expectedStyle !== undefined ? { expectedStyle: benchCase.expectedStyle } : {}),
          ...(benchCase.persona ? { persona: benchCase.persona } : {}),
          ...(benchCase.scene ? { scene: benchCase.scene } : {}),
          ...(benchCase.stressTarget ? { stressTarget: benchCase.stressTarget } : {}),
          args,
          argsJson,
          resolvedSummary: {
            backendId: resolved.backend.id,
            mode: resolved.mode,
            width: resolved.width,
            height: resolved.height,
            hd: resolved.hd,
            fast: resolved.isFast,
            hasRole: Boolean(resolved.role),
            roleInject: resolved.role?.inject ?? "",
            ...(resolved.role?.lora ? { roleLora: resolved.role.lora.file } : {}),
            ...(resolved.style ? { styleLora: resolved.style.file } : {}),
            multiPartsCount: resolved.parts?.length ?? 0,
          },
          ...(turn1 ? { turn1 } : {}),
          compiledPositive: compiled.positive,
          compiledNegative: compiled.negative,
          ...(compiled.facePrompt !== undefined ? { compiledFacePrompt: compiled.facePrompt } : {}),
          patchedSeeds,
          lint,
          llm: llmMetrics,
          llmSkipped,
          comfyMs,
          deadlineMs: effectiveDeadline,
          exceededOriginalDeadline,
          imageFile,
        });
        console.log(
          `  -> ok lint=${lint.score} llm=${llmMetrics.totalMs}ms comfy=${comfyMs ?? "skip"}ms retries=${llmMetrics.retries}`,
        );
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
        console.error(`  -> FAIL: ${errorMsg}`);
        records.push({
          caseId: benchCase.id,
          seed,
          mode: benchCase.mode,
          graphMode: actualGraphMode,
          userText: benchCase.userText,
          expectedRatio: benchCase.expectedRatio,
          expectedPeople: benchCase.expectedPeople,
          ...(benchCase.expectedCharacter !== undefined ? { expectedCharacter: benchCase.expectedCharacter } : {}),
          ...(benchCase.expectedClothes !== undefined ? { expectedClothes: benchCase.expectedClothes } : {}),
          ...(benchCase.expectedShoes !== undefined ? { expectedShoes: benchCase.expectedShoes } : {}),
          ...(benchCase.expectedStyle !== undefined ? { expectedStyle: benchCase.expectedStyle } : {}),
          ...(benchCase.persona ? { persona: benchCase.persona } : {}),
          ...(benchCase.scene ? { scene: benchCase.scene } : {}),
          ...(benchCase.stressTarget ? { stressTarget: benchCase.stressTarget } : {}),
          args: args ?? { prompt: "" },
          argsJson,
          resolvedSummary: {
            backendId,
            mode: actualGraphMode,
            width: 0,
            height: 0,
            hd: false,
            fast: false,
            hasRole: false,
            roleInject: "",
            multiPartsCount: 0,
          },
          ...(turn1 ? { turn1 } : {}),
          compiledPositive: "",
          compiledNegative: "",
          patchedSeeds: { mode: actualGraphMode, patches: {} },
          lint: {
            score: 0,
            passed: 0,
            total: 0,
            promptWords: 0,
            descriptionWords: 0,
            totalCompiledWords: 0,
            roleTriggerRatio: null,
            items: [{ name: "execution_error", pass: false, penalty: 100, detail: errorMsg }],
          },
          llm: llmMetrics,
          llmSkipped,
          comfyMs: null,
          deadlineMs: 0,
          exceededOriginalDeadline: false,
          imageFile: null,
          error: errorMsg,
        });
      }
    }
  }

  if (dryRun) {
    console.log(`[dry-run] completed ${cases.length - dryRunSkipped} cases × ${seedCount} seed(s)${dryRunSkipped > 0 ? ` (${dryRunSkipped} skipped)` : ""}`);
    return;
  }

  const okRecords = records.filter((r) => !r.error);
  const comfyTimes = okRecords.map((r) => r.comfyMs).filter((ms): ms is number => ms !== null);
  const lintPassStats = new Map<string, { pass: number; total: number }>();
  for (const r of okRecords) {
    for (const item of r.lint.items) {
      const cur = lintPassStats.get(item.name) ?? { pass: 0, total: 0 };
      cur.total += 1;
      if (item.pass) cur.pass += 1;
      lintPassStats.set(item.name, cur);
    }
  }
  const lintPassRates: Record<string, string> = {};
  for (const [name, stat] of lintPassStats.entries()) {
    lintPassRates[name] = `${stat.pass}/${stat.total} (${((stat.pass / Math.max(1, stat.total)) * 100).toFixed(0)}%)`;
  }

  const results: ArmResultsFile = {
    arm,
    suite,
    timestamp: new Date().toISOString(),
    config: {
      backendId,
      llmOrigin,
      comfyEndpoint,
      seedsPerCase: seedCount,
      guideFile: guideFile ?? null,
      systemFile: systemFile ?? null,
      retryFile: retryFile ?? null,
      reasoningEffort,
      temperature: temperature ?? null,
      roleFront,
      facePromptMode,
      hadesPreset,
      negOverride: negOverride ?? null,
      suffixOverride: suffixOverride ?? null,
      prefixOverride: prefixOverride ?? null,
      cfg: cfg ?? null,
      sampler: sampler ?? null,
      scheduler: scheduler ?? null,
      chatDeadlineOverride: chatDeadlineOverride ?? null,
      replayFromDir: replayFromDir ?? null,
      llmOnly,
    },
    aggregate: {
      totalCases: records.length,
      succeeded: okRecords.length,
      failed: records.length - okRecords.length,
      avgLintScore: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.lint.score, 0) / okRecords.length : 0,
      avgLlmMs: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.llm.totalMs, 0) / okRecords.length : 0,
      avgComfyMs: comfyTimes.length > 0 ? comfyTimes.reduce((s, v) => s + v, 0) / comfyTimes.length : null,
      totalRetries: records.reduce((s, r) => s + r.llm.retries, 0),
      avgReasoningChars: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.llm.reasoningChars, 0) / okRecords.length : 0,
      avgCompletionTokens: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.llm.completionTokens, 0) / okRecords.length : 0,
      avgPromptWords: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.lint.promptWords, 0) / okRecords.length : 0,
      avgDescriptionWords: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.lint.descriptionWords, 0) / okRecords.length : 0,
      avgCompiledWords: okRecords.length > 0 ? okRecords.reduce((s, r) => s + r.lint.totalCompiledWords, 0) / okRecords.length : 0,
      lintPassRates,
    },
    records,
  };

  writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(outDir, "summary.md"), renderRunSummaryMd(results));
  console.log(`[done] wrote ${join(outDir, "results.json")} & summary.md (avgLint=${results.aggregate.avgLintScore.toFixed(1)})`);
}

// ---------------------------------------------------------------------------
// Subcommand: score (Layer 2 VLM rubric)
// ---------------------------------------------------------------------------

const SCORE_SYSTEM_PROMPT = `You are a harsh, forensic anime illustration quality judge. Most AI outputs are average (score 3), NOT 4 or 5.
Inspect ONLY the user's Chinese request and the generated image. Return ONLY valid JSON with keys in this EXACT order so evidence precedes scoring:
1. "clause_checks": break the user request into 3-6 concrete visual clauses (count, character/outfit, pose/gaze, props & prop count, season/weather/lighting, setting). Mark each "satisfied" true or false; write a short defect string if false or "".
2. "hand_and_limb_audit": concisely inspect EVERY visible hand (finger count, thumb opposition, believable grip vs floating/fused claws) and visible limbs/ankles/wings.
3. "prop_and_text_audit": count focal props for unauthorized clones (e.g. 2 cups/popsicles/consoles where 1 was requested), check for floating/detached objects, garbled signage/menus/text, or multi-person outfit/prop bleed.
4. "observed_defects": concise array of EVERY real defect found above (empty array ONLY if truly flawless).
5. "flags":
   - FAIL_COUNT: wrong number of people
   - FAIL_HANDS: fused claws, clearly >=6 or <=4 digits on a focal hand, impossible unopposed/floating grips, or melted mitten hands
   - FAIL_FACE: deformed eyes/mouth/face distortion
   - FAIL_BLEED: multi-character hair/outfit/attribute/prop bleed
   - FAIL_OVERBAKE: severe color burn / fried contrast
   - FAIL_IDENTITY: requested character unrecognizable or unwanted original outfit leak
   - FAIL_GARBAGE: any legible gibberish signage/menus/watermarks or floating detached props
6. "D1".."D5": integers 1-5 using harsh calibration anchors:
   - 3 = average acceptable AI anime with minor/moderate flaws (DEFAULT starting point!)
   - 4 = genuinely clean commercial quality with zero semantic misses and clean hands/props
   - 5 = rare (<10%) virtually flawless publication key-visual
   - 2 = clear clause miss, prop cloning/contradiction, hand/limb deformity, or prominent gibberish signage
   - 1 = severe breakdown
   Dimensions: D1=Prompt & Semantic Adherence, D2=Anatomy/Hands/Structure, D3=Line Art/Clarity/Artifact Hygiene, D4=Composition/Framing/Depth, D5=Lighting/Color/Aesthetic Fidelity.
7. "notes": concise 1-2 sentence summary. Keep all audit strings tight and factual so JSON stays compact.`;

const SCORE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "clause_checks",
    "hand_and_limb_audit",
    "prop_and_text_audit",
    "observed_defects",
    "flags",
    "D1",
    "D2",
    "D3",
    "D4",
    "D5",
    "notes",
  ],
  properties: {
    clause_checks: {
      type: "array",
      minItems: 3,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["clause", "satisfied", "defect"],
        properties: {
          clause: { type: "string" },
          satisfied: { type: "boolean" },
          defect: { type: "string" },
        },
      },
    },
    hand_and_limb_audit: { type: "string" },
    prop_and_text_audit: { type: "string" },
    observed_defects: {
      type: "array",
      items: { type: "string" },
    },
    flags: {
      type: "object",
      additionalProperties: false,
      required: [
        "FAIL_COUNT",
        "FAIL_HANDS",
        "FAIL_FACE",
        "FAIL_BLEED",
        "FAIL_OVERBAKE",
        "FAIL_IDENTITY",
        "FAIL_GARBAGE",
      ],
      properties: {
        FAIL_COUNT: { type: "boolean" },
        FAIL_HANDS: { type: "boolean" },
        FAIL_FACE: { type: "boolean" },
        FAIL_BLEED: { type: "boolean" },
        FAIL_OVERBAKE: { type: "boolean" },
        FAIL_IDENTITY: { type: "boolean" },
        FAIL_GARBAGE: { type: "boolean" },
      },
    },
    D1: { type: "integer", enum: [1, 2, 3, 4, 5] },
    D2: { type: "integer", enum: [1, 2, 3, 4, 5] },
    D3: { type: "integer", enum: [1, 2, 3, 4, 5] },
    D4: { type: "integer", enum: [1, 2, 3, 4, 5] },
    D5: { type: "integer", enum: [1, 2, 3, 4, 5] },
    notes: { type: "string" },
  },
};

function clampScore(v: unknown): number {
  const n = typeof v === "number" ? Math.round(v) : Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(5, n));
}

function calcComposite(d1: number, d2: number, d3: number, d4: number, d5: number): number {
  return Number((25 * (0.25 * d1 + 0.25 * d2 + 0.2 * d3 + 0.15 * d4 + 0.15 * d5 - 1)).toFixed(2));
}

function applyDeterministicScoreClamps(params: {
  raw: { D1: number; D2: number; D3: number; D4: number; D5: number };
  flags: DefectFlags;
  unsatisfiedClauses: number;
  defectCount: number;
}): { D1: number; D2: number; D3: number; D4: number; D5: number; clampsApplied: string[] } {
  let { D1, D2, D3, D4, D5 } = params.raw;
  const clampsApplied: string[] = [];
  const cap = (dim: "D1" | "D2" | "D3" | "D4" | "D5", maxVal: number, reason: string) => {
    if (dim === "D1" && D1 > maxVal) { D1 = maxVal; clampsApplied.push(`D1<=${maxVal}:${reason}`); }
    if (dim === "D2" && D2 > maxVal) { D2 = maxVal; clampsApplied.push(`D2<=${maxVal}:${reason}`); }
    if (dim === "D3" && D3 > maxVal) { D3 = maxVal; clampsApplied.push(`D3<=${maxVal}:${reason}`); }
    if (dim === "D4" && D4 > maxVal) { D4 = maxVal; clampsApplied.push(`D4<=${maxVal}:${reason}`); }
    if (dim === "D5" && D5 > maxVal) { D5 = maxVal; clampsApplied.push(`D5<=${maxVal}:${reason}`); }
  };

  if (params.unsatisfiedClauses >= 1) cap("D1", 3, "unsat>=1");
  if (params.unsatisfiedClauses >= 2) cap("D1", 2, "unsat>=2");
  if (params.flags.FAIL_COUNT) cap("D1", 2, "FAIL_COUNT");
  if (params.flags.FAIL_IDENTITY) cap("D1", 2, "FAIL_IDENTITY");
  if (params.flags.FAIL_BLEED) cap("D1", 2, "FAIL_BLEED");
  if (params.flags.FAIL_HANDS) cap("D2", 2, "FAIL_HANDS");
  if (params.flags.FAIL_FACE) cap("D2", 2, "FAIL_FACE");
  if (params.flags.FAIL_GARBAGE) cap("D3", 3, "FAIL_GARBAGE");
  if (params.flags.FAIL_OVERBAKE) cap("D5", 2, "FAIL_OVERBAKE");
  if (params.defectCount >= 2) {
    cap("D4", 4, "defects>=2");
    cap("D5", 4, "defects>=2");
  }

  return { D1, D2, D3, D4, D5, clampsApplied };
}

export function validateRequiredVlmSchema(parsed: Record<string, unknown>, schema: Record<string, unknown>): void {
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const rawKey of required) {
    if (typeof rawKey !== "string") continue;
    if (!Object.hasOwn(parsed, rawKey) || parsed[rawKey] === undefined || parsed[rawKey] === null) {
      throw new Error(`VLM JSON missing required key "${rawKey}"`);
    }
    const val = parsed[rawKey];
    if (rawKey === "D1" || rawKey === "D2" || rawKey === "D3" || rawKey === "D4" || rawKey === "D5") {
      if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 5) {
        throw new Error(`VLM JSON field "${rawKey}" must be integer 1..5, got ${JSON.stringify(val)}`);
      }
    } else if (rawKey === "winner") {
      if (val !== "LEFT" && val !== "RIGHT" && val !== "TIE") {
        throw new Error(`VLM JSON field "winner" must be "LEFT"|"RIGHT"|"TIE", got ${JSON.stringify(val)}`);
      }
    }
  }
}

export async function callVlmStructuredJson(params: {
  llmOrigin: string;
  messages: readonly Record<string, unknown>[];
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  reasoningEffort?: "none" | "low";
  fetchImpl?: typeof fetch;
}): Promise<{ parsed: Record<string, unknown>; attempts: number; usedFallbackFormat: boolean }> {
  const maxTokens = params.maxTokens ?? 1024;
  const temperature = params.temperature ?? 0.1;
  const timeoutMs = params.timeoutMs ?? 120_000;
  // Default to "none" so hidden reasoning never consumes max_tokens before JSON content;
  // our evidence-first schema puts clause_checks & forensic audits before flags/scores.
  const reasoningEffort = params.reasoningEffort ?? "none";
  const fetchFn = params.fetchImpl ?? fetch;
  let formatMode: "json_schema" | "json_object" | "none" = "json_schema";
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const responseFormatFor = (mode: "json_schema" | "json_object" | "none"): Record<string, unknown> | undefined => {
      if (mode === "json_schema") {
        return {
          type: "json_schema",
          json_schema: {
            name: params.schemaName,
            strict: true,
            schema: params.schema,
          },
        };
      }
      if (mode === "json_object") {
        return { type: "json_object" };
      }
      return undefined;
    };

    const doFetch = async (fmt?: Record<string, unknown>): Promise<Response> =>
      fetchFn(`${params.llmOrigin}/v1/chat/completions`, {
        method: "POST",
        headers: buildVlmHeaders(),
        body: JSON.stringify({
          model: "local-draw",
          messages: params.messages,
          temperature,
          max_tokens: maxTokens,
          reasoning_effort: reasoningEffort,
          ...(fmt ? { response_format: fmt } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

    let resp = await doFetch(responseFormatFor(formatMode));
    if (formatMode === "json_schema" && (resp.status === 400 || resp.status === 422)) {
      const errBody = await resp.text().catch(() => "");
      console.warn(
        `[vlm] json_schema rejected (HTTP ${resp.status}: ${errBody.slice(0, 120)}); falling back to json_object`,
      );
      formatMode = "json_object";
      resp = await doFetch(responseFormatFor(formatMode));
    }
    if (formatMode === "json_object" && (resp.status === 400 || resp.status === 422)) {
      const errBody = await resp.text().catch(() => "");
      console.warn(
        `[vlm] json_object rejected (HTTP ${resp.status}: ${errBody.slice(0, 120)}); falling back to plain-text request`,
      );
      formatMode = "none";
      resp = await doFetch(undefined);
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
    };
    const choice = data.choices?.[0];
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "unknown";
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    try {
      if (finishReason === "length") {
        throw new Error("VLM response truncated (finish_reason=length)");
      }
      const parsed = parseJsonFromLlmText(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`VLM JSON root is not an object (finish=${finishReason})`);
      }
      const obj = parsed as Record<string, unknown>;
      validateRequiredVlmSchema(obj, params.schema);
      return {
        parsed: obj,
        attempts: attempt,
        usedFallbackFormat: formatMode !== "json_schema",
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      lastError = new Error(`${rawMsg} [finish=${finishReason}]`);
      if (attempt < 2) {
        console.warn(`[vlm] JSON validation failed on attempt ${attempt} (${lastError.message.slice(0, 140)}); retrying once...`);
      }
    }
  }

  throw lastError ?? new Error("VLM structured JSON failed");
}

function parseClauseChecks(raw: unknown): ClauseCheckItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ClauseCheckItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const clause = typeof rec.clause === "string" ? rec.clause.trim() : "";
    if (!clause) continue;
    out.push({
      clause,
      satisfied: rec.satisfied === true,
      defect: typeof rec.defect === "string" ? rec.defect.trim() : "",
    });
  }
  return out;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter(Boolean);
}

async function cmdScore(argv: readonly string[]): Promise<void> {
  const { values } = parseSubcommandArgs("score", argv);
  const armDir = resolve(values.get("--dir")!);
  const llmOrigin = normalizeLlmOrigin(values.get("--llm-url") ?? DEFAULT_LLM_URL);
  const resultsPath = join(armDir, "results.json");
  const results = JSON.parse(readFileSync(resultsPath, "utf8")) as ArmResultsFile;

  console.log(`[score] preflight checking vision at ${llmOrigin}...`);
  await preflightVisionCheck(llmOrigin);

  const scores: VlmScoreRecord[] = [];
  for (const r of results.records) {
    if (!r.imageFile) continue;
    const pngPath = join(armDir, r.imageFile);
    if (!existsSync(pngPath)) continue;

    console.log(`[score] ${r.caseId} s=${r.seed}...`);
    const t0 = performance.now();
    try {
      const encoded = await encodeImageForVlm(pngPath, 1600, 92);
      const { parsed, attempts } = await callVlmStructuredJson({
        llmOrigin,
        schemaName: "anima_vlm_score",
        schema: SCORE_JSON_SCHEMA,
        maxTokens: 1024,
        temperature: 0.1,
        timeoutMs: 120_000,
        messages: [
          { role: "system", content: SCORE_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Chinese user request: ${r.userText}\nExpected people: ${r.expectedPeople}\nAudit clauses, hands/limbs, props/text, and defects FIRST, then set flags and harsh calibrated D1-D5 scores.`,
              },
              {
                type: "image_url",
                image_url: { url: `data:${encoded.mime};base64,${encoded.base64}` },
              },
            ],
          },
        ],
      });

      const clauseChecks = parseClauseChecks(parsed.clause_checks);
      const unsatisfiedClauses = clauseChecks.filter((c) => !c.satisfied).length;
      const handAndLimbAudit = typeof parsed.hand_and_limb_audit === "string" ? parsed.hand_and_limb_audit.trim() : "";
      const propAndTextAudit = typeof parsed.prop_and_text_audit === "string" ? parsed.prop_and_text_audit.trim() : "";
      const observedDefects = parseStringArray(parsed.observed_defects);

      const rawD1 = clampScore(parsed.D1);
      const rawD2 = clampScore(parsed.D2);
      const rawD3 = clampScore(parsed.D3);
      const rawD4 = clampScore(parsed.D4);
      const rawD5 = clampScore(parsed.D5);
      const rawComposite = calcComposite(rawD1, rawD2, rawD3, rawD4, rawD5);
      const rawScores: RawVlmScores = { D1: rawD1, D2: rawD2, D3: rawD3, D4: rawD4, D5: rawD5, composite: rawComposite };

      const rawFlags = (parsed.flags && typeof parsed.flags === "object" ? parsed.flags : {}) as Record<string, unknown>;
      const flags: DefectFlags = {
        FAIL_COUNT: rawFlags.FAIL_COUNT === true,
        FAIL_HANDS: rawFlags.FAIL_HANDS === true,
        FAIL_FACE: rawFlags.FAIL_FACE === true,
        FAIL_BLEED: rawFlags.FAIL_BLEED === true,
        FAIL_OVERBAKE: rawFlags.FAIL_OVERBAKE === true,
        FAIL_IDENTITY: rawFlags.FAIL_IDENTITY === true,
        FAIL_GARBAGE: rawFlags.FAIL_GARBAGE === true,
      };

      const clamped = applyDeterministicScoreClamps({
        raw: { D1: rawD1, D2: rawD2, D3: rawD3, D4: rawD4, D5: rawD5 },
        flags,
        unsatisfiedClauses,
        defectCount: observedDefects.length,
      });
      const { D1, D2, D3, D4, D5, clampsApplied } = clamped;
      const composite = calcComposite(D1, D2, D3, D4, D5);
      const criticalDefects = CRITICAL_FLAG_KEYS.filter((k) => flags[k]).length;
      const pass = composite >= 75 && criticalDefects === 0;
      const notes = typeof parsed.notes === "string" ? parsed.notes.trim() : "";

      scores.push({
        caseId: r.caseId,
        seed: r.seed,
        imageFile: r.imageFile,
        userText: r.userText,
        D1,
        D2,
        D3,
        D4,
        D5,
        composite,
        rawScores,
        clampsApplied,
        clauseChecks,
        unsatisfiedClauses,
        handAndLimbAudit,
        propAndTextAudit,
        observedDefects,
        flags,
        criticalDefects,
        pass,
        notes,
        latencyMs: Math.round(performance.now() - t0),
        attempts,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  -> score FAIL: ${msg}`);
      scores.push({
        caseId: r.caseId,
        seed: r.seed,
        imageFile: r.imageFile,
        userText: r.userText,
        D1: 0,
        D2: 0,
        D3: 0,
        D4: 0,
        D5: 0,
        composite: 0,
        flags: {
          FAIL_COUNT: false,
          FAIL_HANDS: false,
          FAIL_FACE: false,
          FAIL_BLEED: false,
          FAIL_OVERBAKE: false,
          FAIL_IDENTITY: false,
          FAIL_GARBAGE: false,
        },
        criticalDefects: 0,
        pass: false,
        notes: "",
        latencyMs: Math.round(performance.now() - t0),
        rawError: msg,
      });
    }
  }

  const ok = scores.filter((s) => !s.rawError);
  const flagCounts: Record<keyof DefectFlags, number> = {
    FAIL_COUNT: 0,
    FAIL_HANDS: 0,
    FAIL_FACE: 0,
    FAIL_BLEED: 0,
    FAIL_OVERBAKE: 0,
    FAIL_IDENTITY: 0,
    FAIL_GARBAGE: 0,
  };
  for (const s of ok) {
    for (const k of ALL_FLAG_KEYS) {
      if (s.flags[k]) flagCounts[k] += 1;
    }
  }

  const avgRawComposite =
    ok.length > 0
      ? ok.reduce((sum, x) => sum + (x.rawScores?.composite ?? x.composite), 0) / ok.length
      : 0;
  const clampedCount = ok.filter((x) => (x.clampsApplied?.length ?? 0) > 0).length;

  const vlmFile: VlmScoresFile = {
    arm: results.arm,
    dir: armDir,
    llmUrl: llmOrigin,
    timestamp: new Date().toISOString(),
    aggregate: {
      scored: ok.length,
      failed: scores.length - ok.length,
      avgComposite: ok.length > 0 ? ok.reduce((s, x) => s + x.composite, 0) / ok.length : 0,
      avgRawComposite,
      clampedCount,
      passRate: ok.length > 0 ? ok.filter((x) => x.pass).length / ok.length : 0,
      avgD1: ok.length > 0 ? ok.reduce((s, x) => s + x.D1, 0) / ok.length : 0,
      avgD2: ok.length > 0 ? ok.reduce((s, x) => s + x.D2, 0) / ok.length : 0,
      avgD3: ok.length > 0 ? ok.reduce((s, x) => s + x.D3, 0) / ok.length : 0,
      avgD4: ok.length > 0 ? ok.reduce((s, x) => s + x.D4, 0) / ok.length : 0,
      avgD5: ok.length > 0 ? ok.reduce((s, x) => s + x.D5, 0) / ok.length : 0,
      criticalDefectTotal: ok.reduce((s, x) => s + x.criticalDefects, 0),
      flagCounts,
    },
    scores,
  };

  writeFileSync(join(armDir, "vlm-scores.json"), JSON.stringify(vlmFile, null, 2));
  writeFileSync(join(armDir, "summary.md"), renderRunSummaryMd(results, vlmFile));
  console.log(
    `[done] wrote ${join(armDir, "vlm-scores.json")} (scored=${ok.length}/${scores.length}, avgComposite=${vlmFile.aggregate.avgComposite.toFixed(1)}, rawAvg=${avgRawComposite.toFixed(1)}, clamped=${clampedCount}, passRate=${(vlmFile.aggregate.passRate * 100).toFixed(1)}%)`,
  );
}

// ---------------------------------------------------------------------------
// Subcommand: compare (blind A/B export + optional position-swapped VLM judge)
// ---------------------------------------------------------------------------

const COMPARE_SYSTEM_PROMPT = `You are a strict, impartial anime illustration A/B judge.
You are shown two candidate images for the SAME Chinese user request:
- First image = LEFT
- Second image = RIGHT
Emit defect evidence FIRST, then dimension verdicts, then reason, and emit "winner" LAST:
1. "left_defects": concise array of concrete defects in LEFT (prompt misses, wrong props/count, bad hands/limbs/face, bleed, gibberish text, artifacts).
2. "right_defects": concise array of concrete defects in RIGHT.
3. "adherence_better": "LEFT" | "RIGHT" | "TIE" (count, identity, outfit, pose, props, setting).
4. "anatomy_better": "LEFT" | "RIGHT" | "TIE" (hands, fingers, grips, limbs, face).
5. "hygiene_better": "LEFT" | "RIGHT" | "TIE" (line art clarity, no gibberish text/floating objects/overbake).
6. "reason": concise 1-2 sentence explanation grounded in the defects above.
7. "winner": "LEFT" | "RIGHT" | "TIE" (final overall verdict, emitted LAST).`;

const COMPARE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "left_defects",
    "right_defects",
    "adherence_better",
    "anatomy_better",
    "hygiene_better",
    "reason",
    "winner",
  ],
  properties: {
    left_defects: { type: "array", items: { type: "string" } },
    right_defects: { type: "array", items: { type: "string" } },
    adherence_better: { type: "string", enum: ["LEFT", "RIGHT", "TIE"] },
    anatomy_better: { type: "string", enum: ["LEFT", "RIGHT", "TIE"] },
    hygiene_better: { type: "string", enum: ["LEFT", "RIGHT", "TIE"] },
    reason: { type: "string" },
    winner: { type: "string", enum: ["LEFT", "RIGHT", "TIE"] },
  },
};

function parseSideVerdict(v: unknown): "LEFT" | "RIGHT" | "TIE" {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "TIE";
  return s === "LEFT" || s === "RIGHT" ? s : "TIE";
}

interface PairJudgeOutput {
  readonly winner: "LEFT" | "RIGHT" | "TIE";
  readonly reason: string;
  readonly leftDefects: readonly string[];
  readonly rightDefects: readonly string[];
  readonly adherenceBetter: "LEFT" | "RIGHT" | "TIE";
  readonly anatomyBetter: "LEFT" | "RIGHT" | "TIE";
  readonly hygieneBetter: "LEFT" | "RIGHT" | "TIE";
}

async function judgePairOnce(
  llmOrigin: string,
  userText: string,
  leftImg: { mime: string; base64: string },
  rightImg: { mime: string; base64: string },
): Promise<PairJudgeOutput> {
  const { parsed } = await callVlmStructuredJson({
    llmOrigin,
    schemaName: "anima_vlm_compare",
    schema: COMPARE_JSON_SCHEMA,
    maxTokens: 1024,
    temperature: 0.1,
    timeoutMs: 120_000,
    messages: [
      { role: "system", content: COMPARE_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Chinese user request: ${userText}\nFirst image is LEFT. Second image is RIGHT. List left_defects and right_defects FIRST, then dimension verdicts, reason, and final winner LAST.`,
          },
          { type: "image_url", image_url: { url: `data:${leftImg.mime};base64,${leftImg.base64}` } },
          { type: "image_url", image_url: { url: `data:${rightImg.mime};base64,${rightImg.base64}` } },
        ],
      },
    ],
  });
  return {
    winner: parseSideVerdict(parsed.winner),
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : "",
    leftDefects: parseStringArray(parsed.left_defects),
    rightDefects: parseStringArray(parsed.right_defects),
    adherenceBetter: parseSideVerdict(parsed.adherence_better),
    anatomyBetter: parseSideVerdict(parsed.anatomy_better),
    hygieneBetter: parseSideVerdict(parsed.hygiene_better),
  };
}

async function cmdCompare(argv: readonly string[]): Promise<void> {
  const { values, bools } = parseSubcommandArgs("compare", argv);
  const dirA = resolve(values.get("--a")!);
  const dirB = resolve(values.get("--b")!);
  const outDir = resolve(values.get("--out")!);
  const blindMapPath = resolve(values.get("--blind-map-out") ?? join(outDir, "blind-map.json"));
  const blindOnly = bools.has("--blind-only");
  const llmOrigin = normalizeLlmOrigin(values.get("--llm-url") ?? DEFAULT_LLM_URL);

  const resA = JSON.parse(readFileSync(join(dirA, "results.json"), "utf8")) as ArmResultsFile;
  const resB = JSON.parse(readFileSync(join(dirB, "results.json"), "utf8")) as ArmResultsFile;

  const mapA = new Map<string, CaseRunRecord>();
  for (const r of resA.records) {
    if (r.imageFile && existsSync(join(dirA, r.imageFile))) {
      mapA.set(`${r.caseId}#${r.seed}`, r);
    }
  }
  const shared: Array<{ a: CaseRunRecord; b: CaseRunRecord }> = [];
  for (const rb of resB.records) {
    if (!rb.imageFile || !existsSync(join(dirB, rb.imageFile))) continue;
    const ra = mapA.get(`${rb.caseId}#${rb.seed}`);
    if (ra) shared.push({ a: ra, b: rb });
  }
  if (shared.length === 0) throw new Error(`no overlapping rendered pairs found between ${dirA} and ${dirB}`);

  const blindAbDir = join(outDir, "blind-ab");
  mkdirSync(blindAbDir, { recursive: true });

  const shuffled = deterministicShuffle(shared, `${resA.arm}:${resB.arm}:pairs`);
  const flipRng = deterministicRng(`${resA.arm}:${resB.arm}:lr`);

  // Strictly anonymized manifest (ZERO arm names, case IDs, seeds, or prompts!)
  const manifest: Array<{
    pairId: string;
    leftFile: string;
    rightFile: string;
    userText: string;
    expectedRatio: DrawRatio;
    expectedPeople: "single" | "multi";
  }> = [];

  const blindMap: Array<{
    pairId: string;
    caseId: string;
    seed: number;
    leftArm: "A" | "B";
    rightArm: "A" | "B";
    armAName: string;
    armBName: string;
    armADir: string;
    armBDir: string;
  }> = [];

  for (let i = 0; i < shuffled.length; i++) {
    const pair = shuffled[i]!;
    const pairId = `PAIR_${String(i + 1).padStart(2, "0")}`;
    const swap = flipRng() >= 0.5;
    const leftFile = `blind-ab/${pairId}_L.png`;
    const rightFile = `blind-ab/${pairId}_R.png`;
    const srcA = join(dirA, pair.a.imageFile!);
    const srcB = join(dirB, pair.b.imageFile!);

    await writeBlindPng(swap ? srcB : srcA, join(outDir, leftFile));
    await writeBlindPng(swap ? srcA : srcB, join(outDir, rightFile));

    manifest.push({
      pairId,
      leftFile,
      rightFile,
      userText: pair.a.userText,
      expectedRatio: pair.a.expectedRatio,
      expectedPeople: pair.a.expectedPeople,
    });
    blindMap.push({
      pairId,
      caseId: pair.a.caseId,
      seed: pair.a.seed,
      leftArm: swap ? "B" : "A",
      rightArm: swap ? "A" : "B",
      armAName: resA.arm,
      armBName: resB.arm,
      armADir: dirA,
      armBDir: dirB,
    });
  }

  writeFileSync(join(outDir, "blind-manifest.json"), JSON.stringify(manifest, null, 2));
  mkdirSync(dirname(blindMapPath), { recursive: true });
  writeFileSync(blindMapPath, JSON.stringify(blindMap, null, 2));
  console.log(`[compare] exported ${shared.length} anonymized blind pairs to ${outDir} (blind-map: ${blindMapPath})`);

  if (blindOnly) return;

  console.log(`[compare] preflight checking vision at ${llmOrigin}...`);
  await preflightVisionCheck(llmOrigin);

  const comparisons: PairComparisonResult[] = [];
  for (let i = 0; i < shuffled.length; i++) {
    const pair = shuffled[i]!;
    const pairId = `PAIR_${String(i + 1).padStart(2, "0")}`;
    console.log(`[compare] judging ${pairId} (${pair.a.caseId} s=${pair.a.seed}) position-swapped...`);
    const t0 = performance.now();
    try {
      const imgA = await encodeImageForVlm(join(dirA, pair.a.imageFile!), 1152, 90);
      const imgB = await encodeImageForVlm(join(dirB, pair.b.imageFile!), 1152, 90);

      const ab = await judgePairOnce(llmOrigin, pair.a.userText, imgA, imgB);
      const ba = await judgePairOnce(llmOrigin, pair.a.userText, imgB, imgA);

      const orderABWinner: "A" | "B" | "TIE" = ab.winner === "LEFT" ? "A" : ab.winner === "RIGHT" ? "B" : "TIE";
      const orderBAWinner: "A" | "B" | "TIE" = ba.winner === "LEFT" ? "B" : ba.winner === "RIGHT" ? "A" : "TIE";
      const consensus: "A" | "B" | "TIE" =
        orderABWinner === orderBAWinner && orderABWinner !== "TIE" ? orderABWinner : "TIE";

      comparisons.push({
        pairId,
        caseId: pair.a.caseId,
        seed: pair.a.seed,
        userText: pair.a.userText,
        orderABWinner,
        orderBAWinner,
        consensus,
        reasonAB: ab.reason,
        reasonBA: ba.reason,
        leftDefectsAB: ab.leftDefects,
        rightDefectsAB: ab.rightDefects,
        leftDefectsBA: ba.leftDefects,
        rightDefectsBA: ba.rightDefects,
        adherenceBetterAB: ab.adherenceBetter,
        anatomyBetterAB: ab.anatomyBetter,
        hygieneBetterAB: ab.hygieneBetter,
        adherenceBetterBA: ba.adherenceBetter,
        anatomyBetterBA: ba.anatomyBetter,
        hygieneBetterBA: ba.hygieneBetter,
        latencyMs: Math.round(performance.now() - t0),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  -> compare FAIL (${pairId}): ${msg}`);
      comparisons.push({
        pairId,
        caseId: pair.a.caseId,
        seed: pair.a.seed,
        userText: pair.a.userText,
        orderABWinner: "ERROR",
        orderBAWinner: "ERROR",
        consensus: "ERROR",
        reasonAB: "",
        reasonBA: "",
        error: msg,
        latencyMs: Math.round(performance.now() - t0),
      });
    }
  }

  const validComparisons = comparisons.filter((c) => c.consensus !== "ERROR");
  const errorPairs = comparisons.length - validComparisons.length;
  const winsA = validComparisons.filter((c) => c.consensus === "A").length;
  const winsB = validComparisons.filter((c) => c.consensus === "B").length;
  const ties = validComparisons.filter((c) => c.consensus === "TIE").length;
  const netWinRate = validComparisons.length > 0 ? (winsB - winsA) / validComparisons.length : 0;

  const report = {
    armA: resA.arm,
    armB: resB.arm,
    dirA,
    dirB,
    llmUrl: llmOrigin,
    timestamp: new Date().toISOString(),
    summary: {
      totalPairs: comparisons.length,
      validPairs: validComparisons.length,
      errorPairs,
      winsA,
      winsB,
      ties,
      netWinRateBMinusA: Number(netWinRate.toFixed(4)),
      netWinRatePct: `${(netWinRate * 100).toFixed(1)}%`,
      passesPromotionGate: validComparisons.length > 0 && netWinRate >= 0.15,
    },
    comparisons,
  };

  writeFileSync(join(outDir, "compare-report.json"), JSON.stringify(report, null, 2));

  const md: string[] = [
    `# Blind Position-Swapped A/B Report: \`${resA.arm}\` (A) vs \`${resB.arm}\` (B)`,
    "",
    `- Total Pairs: ${comparisons.length} (valid: ${validComparisons.length}, error: ${errorPairs})`,
    `- Wins A (\`${resA.arm}\`): **${winsA}**`,
    `- Wins B (\`${resB.arm}\`): **${winsB}**`,
    `- Ties / Position-Disagreed: **${ties}**`,
    `- Error Pairs (excluded from win-rate): **${errorPairs}**`,
    `- Net Win Rate (B − A) / validN: **${(netWinRate * 100).toFixed(1)}%** (promotion gate: ≥ +15.0%)`,
    "",
    "| Pair | Case | Seed | (A,B) | (B,A) | Consensus | Reason (AB) |",
    "|---|---|---:|---|---|---|---|",
    ...comparisons.map(
      (c) =>
        `| ${c.pairId} | ${c.caseId} | ${c.seed} | ${c.orderABWinner} | ${c.orderBAWinner} | **${c.consensus}** | ${(c.error ? `ERR: ${c.error}` : c.reasonAB).replace(/\|/g, "/").slice(0, 80)} |`,
    ),
    "",
  ];
  writeFileSync(join(outDir, "compare-report.md"), md.join("\n"));
  console.log(`[done] wrote compare-report.json & .md (Net Win Rate B-A = ${(netWinRate * 100).toFixed(1)}%)`);
}

// ---------------------------------------------------------------------------
// Subcommand: blind-single
// ---------------------------------------------------------------------------

async function cmdBlindSingle(argv: readonly string[]): Promise<void> {
  const { values } = parseSubcommandArgs("blind-single", argv);
  const armDir = resolve(values.get("--dir")!);
  const outDir = resolve(values.get("--out")!);
  const blindMapPath = resolve(values.get("--blind-map-out") ?? join(outDir, "blind-map.json"));
  const results = JSON.parse(readFileSync(join(armDir, "results.json"), "utf8")) as ArmResultsFile;

  const rendered = results.records.filter((r) => r.imageFile && existsSync(join(armDir, r.imageFile)));
  if (rendered.length === 0) throw new Error(`no rendered PNGs found in ${armDir}`);

  mkdirSync(outDir, { recursive: true });
  const shuffled = deterministicShuffle(rendered, `${results.arm}:blind-single`);

  // Strictly anonymized manifest (ZERO arm names, case IDs, seeds, or prompts!)
  const manifest: Array<{
    blindId: string;
    file: string;
    userText: string;
    expectedRatio: DrawRatio;
    expectedPeople: "single" | "multi";
  }> = [];

  const blindMap: Array<{
    blindId: string;
    caseId: string;
    seed: number;
    sourceFile: string;
    arm: string;
  }> = [];

  for (let i = 0; i < shuffled.length; i++) {
    const rec = shuffled[i]!;
    const blindId = `BLIND_${String(i + 1).padStart(2, "0")}`;
    const file = `${blindId}.png`;
    await writeBlindPng(join(armDir, rec.imageFile!), join(outDir, file));
    manifest.push({
      blindId,
      file,
      userText: rec.userText,
      expectedRatio: rec.expectedRatio,
      expectedPeople: rec.expectedPeople,
    });
    blindMap.push({
      blindId,
      caseId: rec.caseId,
      seed: rec.seed,
      sourceFile: rec.imageFile!,
      arm: results.arm,
    });
  }

  writeFileSync(join(outDir, "blind-manifest.json"), JSON.stringify(manifest, null, 2));
  mkdirSync(dirname(blindMapPath), { recursive: true });
  writeFileSync(blindMapPath, JSON.stringify(blindMap, null, 2));
  console.log(`[blind-single] exported ${shuffled.length} anonymized PNGs to ${outDir} (blind-map: ${blindMapPath})`);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function usage(): void {
  console.log(`Usage:
  node scripts/experiments/anima38b-eval.ts run --arm <name> [--backend anima3.8b|anima3.8b-q35] [--suite dev|heldout] [--cases C01,C02] [--seeds 1|2]
    [--llm-url http://127.0.0.1:8895] [--comfy-url http://127.0.0.1:8188/] [--out <dir>]
    [--guide-file <path>] [--system-file <path>] [--retry-file <path>]
    [--reasoning-effort default|none|low|medium|high|xhigh] [--temperature <num>]
    [--role-front] [--face-prompt-mode default|head-only|detailed-full]
    [--neg-override <str>] [--suffix-override <str>] [--prefix-override <str>]
    [--hades-preset default|anti-burn|high-adherence] [--cfg <num>] [--sampler <name>] [--scheduler <name>] [--chat-deadline <ms>]
    [--replay-prompts-from <armDir>] [--llm-only] [--dry-run]

  node scripts/experiments/anima38b-eval.ts score --dir <armDir> [--llm-url http://127.0.0.1:8895]

  node scripts/experiments/anima38b-eval.ts compare --a <dirA> --b <dirB> --out <outDir>
    [--llm-url http://127.0.0.1:8895] [--blind-only] [--blind-map-out <path>]

  node scripts/experiments/anima38b-eval.ts blind-single --dir <armDir> --out <outDir> [--blind-map-out <path>]`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === "--help" || sub === "-h") {
    usage();
    return;
  }
  if (sub === "run") {
    await cmdRun(rest);
  } else if (sub === "score") {
    await cmdScore(rest);
  } else if (sub === "compare") {
    await cmdCompare(rest);
  } else if (sub === "blind-single") {
    await cmdBlindSingle(rest);
  } else {
    throw new Error(`unknown subcommand: ${sub}`);
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
