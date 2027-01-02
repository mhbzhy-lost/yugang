/**
 * 统一离线回放：真进程原话簿风格回放引擎（scripts/itbed/chatlog-replay.ts）。
 * 通过启动真实的 src/index.ts（launch.ts --serve --manual-beats）+ faux NapCat + control server，
 * 逐拍拨钟 / 注入（含 seedQuoted 与按需拷贝的媒体图片段）/ 冲刷 / 读取 outbound.jsonl 与 tool-calls.jsonl，
 * 零 MemoryStorage 旁路，100% 线上对等。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPrompts, personaCatchphrasesOf, personaPacingOf } from "../../src/prompt/index.ts";
import { DEFAULT_CATCHPHRASE_MAX_STREAK } from "../../src/app/free-speak-pacing.ts";
import { MODELS_CONFIG_PATH, PROMPT_ROOT } from "../../src/paths.ts";
import { IMAGE_REF_PATTERN } from "../../src/qq/round-images.ts";
import { REPLAY_DEFAULT_REAL_TOOLS, parseReplayToolPolicy } from "../../src/app/replay-tool-policy.ts";
import type { OutboundPayload } from "../../src/tools/say-shared.ts";
import type { UsageSnapshot } from "../../src/records/usage.ts";
import { pricesFromModelsConfig, readPricesOverride } from "../cost.ts";
import { evaluateStyleGroup, renderStyleEvalReport, type PersonaStyleProfile, type StyleEvalGroup, type StyleEvalSample } from "../style-eval.ts";
import {
  REPLAY_DEFAULT_USD_RATE,
  buildReplayUsageSummary,
  formatReplayUsage,
  readSandboxUsageTotals,
  readToolCallLog,
  renderReplayUsageSection,
  parseToolCallLog,
  type ReplayToolCall,
  type ReplayUsageSummary,
} from "./replay-pricing.ts";
import type { RoleThinkingLevel } from "../../src/model/config-schema.ts";
import { parseReplayThinking } from "./datasets.ts";
import { allocatePortBlocks } from "./port-pool.ts";
import { stageReferencedMediaAssets } from "./sandbox-config.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const LAUNCH_TS = join(REPO_ROOT, "scripts", "itbed", "launch.ts");

export const REPLAY_DEFAULT_BEATS = 15;
export const REPLAY_DEFAULT_WINDOW = 150;
export const REPLAY_DEFAULT_WARMUP = 30;
export const REPLAY_DEFAULT_STEP_SECONDS = 90;
export const REPLAY_DEFAULT_GROUP = "659976571";
export const REPLAY_DEFAULT_EXCLUDE = "大肥鱼|怀特|阿蓝|能工智人";
export const REPLAY_DEFAULT_BEAT_TIMEOUT_MS = 180_000;
const STYLE_SAMPLE_MAX_CODEPOINTS = 200;

export interface ReplayArgs {
  readonly input: string;
  readonly persona: string;
  readonly beats: number;
  readonly beatsExplicit?: boolean;
  readonly window: number;
  readonly warmup: number;
  readonly warmupExplicit?: boolean;
  readonly stepSeconds: number;
  readonly offset?: number;
  readonly group: string;
  readonly excludeFrom: string;
  readonly dryRun: boolean;
  readonly out?: string;
  readonly mediaRoot?: string;
  readonly memesDir?: string;
  readonly model?: string;
  readonly thinking?: RoleThinkingLevel;
  readonly portBase?: number;
  readonly sandboxDir?: string;
  readonly progressFile?: string;
  readonly toolDefault: "real" | "mock";
  readonly mockTools: readonly string[];
  readonly realTools: readonly string[];
  readonly usdRate: number;
  readonly prices?: string;
  readonly beatTimeoutMs: number;
  readonly configPatch?: Record<string, unknown>;
}

export class ReplayHelp extends Error {
  constructor() {
    super("help");
    this.name = "ReplayHelp";
  }
}

export function replayUsage(): string {
  return `用法：npm run replay -- chatlog --input <path> --persona <名> [选项]

必填：
  --input <path>           原话簿：单个 chatlog jsonl 文件，或含多个日文件 / 日目录的目录
  --persona <名>           回放人格（如 鲸鱼娘 / 爱莉希雅 / grok，须在 prompt/personas/ 下）

选项：
  --window <N>             选取连续 N 条消息做滑窗回放（1..1000，缺省 ${REPLAY_DEFAULT_WINDOW}；不足时取全部）
  --warmup <M>             滑窗前 M 条静默预热并标已读（缺省 ${REPLAY_DEFAULT_WARMUP}；未显式传入且样本总数 <= M 时自动钳制为 0；显式传入须 < N）
  --step-seconds <S>       滑窗每拍时间步长秒数（缺省 ${REPLAY_DEFAULT_STEP_SECONDS}）
  --offset <idx>           滑窗 0-based 起始下标（缺省取尾部连续 N 条）
  --beats <N>              最大回放拍数封顶（缺省不封顶，1..500）
  --group <id>             群号（缺省从文件名提取，再缺省 ${REPLAY_DEFAULT_GROUP}）
  --exclude-from <正则>    排除的群内 bot 昵称正则（逗号分隔；缺省 ${REPLAY_DEFAULT_EXCLUDE}）
  --dry-run                不调模型：只打印提取出的拍数、首尾拍样本与加载的观测目标
  --out <path>             写出完整 Markdown 报告
  --media-root <dir>       可选媒体根目录（仅拷贝被引图片进 sandbox 私有 assets，绝不软链）
  --memes-dir <dir>        可选表情包源目录（含 index.json；单向拷贝进 sandbox 表情库）
  --model <spec>           faux | real | <provider>/<model>（缺省 real）
  --thinking <level>       强制覆写思考强度（off|minimal|low|medium|high|xhigh|max）
  --port-base <N>          显式指定 faux 端口块起点（1024..65000，缺省自动分配）
  --sandbox-dir <dir>      显式指定隔离 sandbox 目录（缺省创建临时目录）
  --progress-file <path>   实时写入 JSON 进度快照（供并发编排器消费）
  --tool-default <mode>    real | mock（缺省 mock）
  --mock-tools <csv>       显式 mock 的工具列表
  --real-tools <csv>       显式 real 的工具列表（缺省 ${REPLAY_DEFAULT_REAL_TOOLS.join(",")}；带 --media-root 时含 look）
  --usd-rate <R>           美元→人民币汇率（缺省 ${REPLAY_DEFAULT_USD_RATE}）
  --prices <path>          单价覆盖 JSON
  --beat-timeout-ms <N>    单拍注入 + 冲刷超时毫秒（缺省 ${REPLAY_DEFAULT_BEAT_TIMEOUT_MS}；超时的拍记为 error 并继续出报告）
  --config-patch <json>    叠加到 sandbox fish.config.json 的 JSON 对象（如 {"thinking":true,"compact":{"maxTokens":35000}}）
  --help                   打印本说明`;
}

function splitCsv(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

export function parseReplayArgs(args: readonly string[]): ReplayArgs {
  let input: string | undefined;
  let persona: string | undefined;
  let beats: number | undefined;
  let windowSize: number | undefined;
  let warmup: number | undefined;
  let stepSeconds: number | undefined;
  let offset: number | undefined;
  let group: string | undefined;
  let excludeFrom: string | undefined;
  let dryRun = false;
  let out: string | undefined;
  let mediaRoot: string | undefined;
  let memesDir: string | undefined;
  let model: string | undefined;
  let thinking: RoleThinkingLevel | undefined;
  let portBase: number | undefined;
  let sandboxDir: string | undefined;
  let progressFile: string | undefined;
  let toolDefault: "real" | "mock" = "mock";
  let mockTools: string[] = [];
  let realToolsExplicit = false;
  let realTools: string[] = [];
  let usdRate: number | undefined;
  let prices: string | undefined;
  let beatTimeoutMs: number | undefined;
  let configPatch: Record<string, unknown> | undefined;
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
      case "--input":
        input = takeValue();
        break;
      case "--persona":
        persona = takeValue();
        break;
      case "--beats": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 1 || raw > 500) throw new Error(`--beats 必须是 1..500 的整数，收到：${raw}`);
        beats = raw;
        break;
      }
      case "--window": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 1 || raw > 1000) throw new Error(`--window 必须是 1..1000 的整数，收到：${raw}`);
        windowSize = raw;
        break;
      }
      case "--warmup": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 0) throw new Error(`--warmup 必须是非负整数，收到：${raw}`);
        warmup = raw;
        break;
      }
      case "--step-seconds": {
        const raw = Number(takeValue());
        if (!Number.isFinite(raw) || raw < 1 || raw > 86_400) throw new Error(`--step-seconds 必须是 1..86400，收到：${raw}`);
        stepSeconds = raw;
        break;
      }
      case "--offset": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 0) throw new Error(`--offset 必须是非负整数，收到：${raw}`);
        offset = raw;
        break;
      }
      case "--group":
        group = takeValue();
        break;
      case "--exclude-from":
        excludeFrom = takeValue();
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--out":
        out = takeValue();
        break;
      case "--media-root":
        mediaRoot = takeValue();
        break;
      case "--memes-dir":
        memesDir = takeValue();
        break;
      case "--model":
        model = takeValue();
        break;
      case "--thinking":
        thinking = parseReplayThinking(takeValue());
        break;
      case "--port-base": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 1024 || raw > 65_000) {
          throw new Error(`--port-base 必须是 1024..65000 的整数，收到：${raw}`);
        }
        portBase = raw;
        break;
      }
      case "--sandbox-dir":
        sandboxDir = takeValue();
        break;
      case "--progress-file":
        progressFile = takeValue();
        break;
      case "--tool-default": {
        const v = takeValue();
        if (v !== "real" && v !== "mock") throw new Error(`--tool-default 须为 real 或 mock，收到：${v}`);
        toolDefault = v;
        break;
      }
      case "--mock-tools":
        mockTools = splitCsv(takeValue());
        break;
      case "--real-tools":
        realToolsExplicit = true;
        realTools = splitCsv(takeValue());
        break;
      case "--usd-rate": {
        const raw = Number(takeValue());
        if (!Number.isFinite(raw) || raw <= 0) throw new Error(`--usd-rate 必须是正数，收到：${raw}`);
        usdRate = raw;
        break;
      }
      case "--prices":
        prices = takeValue();
        break;
      case "--beat-timeout-ms": {
        const raw = Number(takeValue());
        if (!Number.isInteger(raw) || raw < 1_000 || raw > 3_600_000) throw new Error(`--beat-timeout-ms 必须是 1000..3600000 的整数，收到：${raw}`);
        beatTimeoutMs = raw;
        break;
      }
      case "--config-patch": {
        const raw = takeValue();
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(`--config-patch 不是合法 JSON：${raw}`);
        }
        if (!isRecord(parsed)) throw new Error("--config-patch 必须是 JSON 对象");
        configPatch = parsed;
        break;
      }
      case "--help":
      case "-h":
        throw new ReplayHelp();
      default:
        throw new Error(`不认识的参数：${arg}（--help 查看用法）`);
    }
  }
  if (input === undefined) throw new Error("缺少 --input（原话簿 jsonl 文件或目录）");
  if (persona === undefined) throw new Error("缺少 --persona（回放人格名，如 鲸鱼娘 / 爱莉希雅 / grok）");

  const finalRealTools = realToolsExplicit
    ? realTools
    : toolDefault === "mock"
      ? [...REPLAY_DEFAULT_REAL_TOOLS, ...(mediaRoot ? ["look"] : [])]
      : [];
  // Validate immediately for conflict detection
  parseReplayToolPolicy({ default: toolDefault, mock: mockTools, real: finalRealTools });

  const finalWindow = windowSize ?? REPLAY_DEFAULT_WINDOW;
  const finalWarmup = warmup ?? REPLAY_DEFAULT_WARMUP;
  const finalStepSeconds = stepSeconds ?? REPLAY_DEFAULT_STEP_SECONDS;
  if (warmup !== undefined && finalWarmup >= finalWindow) {
    throw new Error(`--warmup 必须小于 --window（收到 warmup=${finalWarmup}, window=${finalWindow}）`);
  }

  return {
    input,
    persona,
    beats: beats ?? REPLAY_DEFAULT_BEATS,
    ...(beats !== undefined ? { beatsExplicit: true } : {}),
    window: finalWindow,
    warmup: warmup === undefined && finalWarmup >= finalWindow ? 0 : finalWarmup,
    ...(warmup !== undefined ? { warmupExplicit: true } : {}),
    stepSeconds: finalStepSeconds,
    ...(offset !== undefined ? { offset } : {}),
    group: group ?? REPLAY_DEFAULT_GROUP,
    excludeFrom: excludeFrom ?? REPLAY_DEFAULT_EXCLUDE,
    dryRun,
    ...(out !== undefined ? { out } : {}),
    ...(mediaRoot !== undefined ? { mediaRoot } : {}),
    ...(memesDir !== undefined ? { memesDir } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(portBase !== undefined ? { portBase } : {}),
    ...(sandboxDir !== undefined ? { sandboxDir } : {}),
    ...(progressFile !== undefined ? { progressFile } : {}),
    toolDefault,
    mockTools,
    realTools: finalRealTools,
    usdRate: usdRate ?? REPLAY_DEFAULT_USD_RATE,
    ...(prices !== undefined ? { prices } : {}),
    beatTimeoutMs: beatTimeoutMs ?? REPLAY_DEFAULT_BEAT_TIMEOUT_MS,
    ...(configPatch !== undefined ? { configPatch } : {}),
  };
}

// ───────────────────────── 原话簿读取与聚合 ─────────────────────────

export interface ReplayChatlogLine {
  readonly at: number;
  readonly chat: string;
  readonly from: string;
  readonly text: string;
  readonly kind: "in" | "out" | "recall" | "free_browse";
  readonly userId?: string;
  readonly nickname?: string;
  readonly msgId?: string;
  readonly quotedMsgId?: string;
  readonly targetMsgId?: string;
  readonly topic?: string;
  readonly mentionsBot?: boolean;
  readonly mentions?: readonly string[];
  readonly senderRole?: "owner" | "admin" | "member";
  readonly senderTitle?: string;
  readonly eventAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseChatlogLine(line: string): ReplayChatlogLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.at !== "number" || typeof parsed.chat !== "string") return undefined;
  if (parsed.kind !== "in" && parsed.kind !== "out" && parsed.kind !== "recall" && parsed.kind !== "free_browse") return undefined;
  const text = typeof parsed.text === "string"
    ? parsed.text
    : (parsed.kind === "recall" || parsed.kind === "free_browse" ? "" : undefined);
  if (text === undefined) return undefined;
  if (parsed.kind === "recall" && (typeof parsed.targetMsgId !== "string" || parsed.targetMsgId.length === 0)) return undefined;
  const rawEventAt =
    typeof parsed.eventAt === "number" && Number.isFinite(parsed.eventAt) && parsed.eventAt > 0
      ? (parsed.eventAt < 1e11 ? parsed.eventAt * 1000 : parsed.eventAt)
      : undefined;
  const mentions = Array.isArray(parsed.mentions)
    ? parsed.mentions.map((v) => String(v).trim()).filter(Boolean)
    : undefined;
  return {
    at: parsed.at,
    chat: parsed.chat,
    from: typeof parsed.from === "string" ? parsed.from : "",
    text,
    kind: parsed.kind,
    ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}),
    ...(typeof parsed.nickname === "string" ? { nickname: parsed.nickname } : {}),
    ...(parsed.msgId !== undefined ? { msgId: String(parsed.msgId) } : {}),
    ...(parsed.quotedMsgId !== undefined ? { quotedMsgId: String(parsed.quotedMsgId) } : {}),
    ...(typeof parsed.targetMsgId === "string" && parsed.targetMsgId.length > 0 ? { targetMsgId: parsed.targetMsgId } : {}),
    ...(typeof parsed.topic === "string" && parsed.topic.length > 0 ? { topic: parsed.topic } : {}),
    ...(parsed.mentionsBot === true ? { mentionsBot: true } : {}),
    ...(mentions && mentions.length > 0 ? { mentions } : {}),
    ...(parsed.role === "owner" || parsed.role === "admin" || parsed.role === "member" ? { senderRole: parsed.role } : {}),
    ...(typeof parsed.title === "string" ? { senderTitle: parsed.title } : {}),
    ...(rawEventAt !== undefined ? { eventAt: rawEventAt } : {}),
  };
}

export function listChatlogFiles(input: string): string[] {
  if (!existsSync(input)) throw new Error(`--input 不存在：${input}`);
  const stat = statSync(input);
  if (stat.isFile()) return input.endsWith(".jsonl") ? [input] : [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(input);
  return out;
}

export function loadChatlogLines(input: string): { readonly lines: readonly ReplayChatlogLine[]; readonly files: number; readonly badLines: number } {
  const files = listChatlogFiles(input);
  if (files.length === 0) throw new Error(`--input 下没有 .jsonl 文件：${input}`);
  const lines: ReplayChatlogLine[] = [];
  let badLines = 0;
  for (const file of files) {
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      if (raw.trim().length === 0) continue;
      const line = parseChatlogLine(raw);
      if (line === undefined) badLines += 1;
      else lines.push(line);
    }
  }
  lines.sort((a, b) => a.at - b.at);
  return { lines, files: files.length, badLines };
}

export function groupOfFileName(path: string): string | undefined {
  const stem = basename(path).replace(/\.jsonl$/i, "");
  const match = /(\d{5,})/.exec(stem);
  return match?.[1];
}

export function chatKeyOfGroup(group: string): string {
  const base = group.includes("#") ? group.slice(0, group.indexOf("#")) : group;
  return /^\d+$/.test(base) ? `qq:group:${base}` : base;
}

function groupOfChatKey(chat: string): string | undefined {
  const base = chat.includes("#") ? chat.slice(0, chat.indexOf("#")) : chat;
  const match = /^(?:qq:group:)?(\d{5,})$/.exec(base);
  return match?.[1];
}

/**
 * 缺省 --group 时推断群号：只有 --input 本身是文件才从它的文件名取；
 * 目录（如按日目录 /tmp/20251220）绝不把目录名 / 纯日期文件名当群号，改从首个非日期文件名、再从首条合法入站记录的 chat 推断。
 */
export function inferReplayGroupId(input: string, files: readonly string[], lines: readonly ReplayChatlogLine[]): string | undefined {
  const fromName = (file: string): string | undefined => (/^\d{4}-?\d{2}-?\d{2}(?:[-_.].*)?$/.test(basename(file).replace(/\.jsonl$/i, "")) ? undefined : groupOfFileName(file));
  if (existsSync(input) && statSync(input).isFile()) {
    const hit = fromName(input);
    if (hit !== undefined) return hit;
  }
  for (const file of files) {
    const hit = fromName(file);
    if (hit !== undefined) return hit;
  }
  for (const line of lines) {
    if (line.kind !== "in") continue;
    const hit = groupOfChatKey(line.chat);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export interface ReplayMessage {
  readonly messageId: string;
  readonly userId: string;
  readonly nickname: string;
  readonly text: string;
  readonly at: number;
  readonly kind?: "in" | "recall" | "free_browse";
  readonly targetMsgId?: string;
  readonly topic?: string;
  readonly mentionsBot?: boolean;
  readonly eventAt?: number;
  readonly senderRole?: "owner" | "admin" | "member";
  readonly senderTitle?: string;
  readonly replyIds?: readonly string[];
  readonly quoted?: {
    readonly id: string;
    readonly userId: string;
    readonly fromSelf: boolean;
    readonly nickname: string;
    readonly text: string;
    readonly images: readonly string[];
  };
}

export interface ReplayBeat {
  readonly index: number;
  readonly at: number;
  readonly messages: readonly ReplayMessage[];
}

export interface SlidingWindowPlanOptions {
  readonly chatKey?: string;
  readonly excludeFrom?: RegExp;
  readonly botSelfId?: string;
  readonly windowSize: number;
  readonly warmupSize: number;
  readonly stepSeconds: number;
  readonly offset?: number;
  readonly maxBeats?: number;
}

export interface SlidingWindowPlan {
  readonly warmup: readonly ReplayMessage[];
  readonly beats: readonly ReplayBeat[];
  readonly totalWindowMessages: number;
  readonly startIndex: number;
}

function isPreGateCommandText(text: string): boolean {
  const stripped = text.replace(/\[图片\s+[^\]]+\]/g, "").trimStart();
  return stripped.startsWith("/");
}

function filterReplayInbound(
  lines: readonly ReplayChatlogLine[],
  opts: { readonly chatKey?: string; readonly excludeFrom?: RegExp },
): ReplayChatlogLine[] {
  const exclude = opts.excludeFrom;
  return lines.filter((line) => {
    if (line.kind !== "in" && line.kind !== "recall" && line.kind !== "free_browse") return false;
    if (opts.chatKey !== undefined && line.chat !== opts.chatKey) return false;
    if (line.kind === "in") {
      const text = line.text.trim();
      if (text.length === 0) return false;
      if (exclude !== undefined) {
        const name = line.nickname ?? line.from;
        if (name.length > 0 && exclude.test(name)) return false;
      }
    }
    return true;
  });
}

function toReplayMessage(
  line: ReplayChatlogLine,
  fallbackIndex: number,
  byMsgId: ReadonlyMap<string, ReplayChatlogLine>,
  botSelfId?: string,
): ReplayMessage {
  const userId = line.userId ?? line.from;
  const nickname = line.nickname ?? line.from;
  const qTarget = line.quotedMsgId !== undefined ? byMsgId.get(line.quotedMsgId) : undefined;
  const quoted = qTarget !== undefined
    ? {
        id: line.quotedMsgId!,
        userId: qTarget.userId ?? qTarget.from,
        fromSelf: qTarget.kind === "out",
        nickname: qTarget.nickname ?? qTarget.from,
        text: qTarget.text,
        images: [...qTarget.text.matchAll(IMAGE_REF_PATTERN)].map((m) => m[1]!).filter(Boolean),
      }
    : undefined;
  const mentionsBot =
    line.mentionsBot === true || (botSelfId !== undefined && botSelfId.length > 0 && line.mentions?.includes(botSelfId) === true);
  return {
    messageId: line.msgId ?? `${line.at}-${userId}-${fallbackIndex}`,
    userId,
    nickname: nickname.length > 0 ? nickname : userId,
    text: line.text,
    at: line.at,
    ...(line.kind === "recall" || line.kind === "free_browse" ? { kind: line.kind } : {}),
    ...(line.targetMsgId !== undefined ? { targetMsgId: line.targetMsgId } : {}),
    ...(line.topic !== undefined ? { topic: line.topic } : {}),
    ...(mentionsBot ? { mentionsBot: true } : {}),
    ...(line.eventAt !== undefined ? { eventAt: line.eventAt } : {}),
    ...(line.senderRole !== undefined ? { senderRole: line.senderRole } : {}),
    ...(line.senderTitle !== undefined ? { senderTitle: line.senderTitle } : {}),
    ...(line.quotedMsgId !== undefined && line.quotedMsgId.length > 0 ? { replyIds: [line.quotedMsgId] } : {}),
    ...(quoted !== undefined ? { quoted } : {}),
  };
}

export function buildSlidingWindowPlan(
  lines: readonly ReplayChatlogLine[],
  opts: SlidingWindowPlanOptions,
): SlidingWindowPlan {
  const byMsgId = new Map<string, ReplayChatlogLine>();
  for (const line of lines) {
    if (line.msgId !== undefined && line.msgId.length > 0) byMsgId.set(line.msgId, line);
  }
  const inbound = filterReplayInbound(lines, opts);
  if (inbound.length === 0) {
    return { warmup: [], beats: [], totalWindowMessages: 0, startIndex: 0 };
  }
  const windowSize = Math.max(1, Math.floor(opts.windowSize));
  const startIndex = opts.offset !== undefined
    ? Math.min(Math.max(0, Math.floor(opts.offset)), inbound.length - 1)
    : Math.max(0, inbound.length - windowSize);
  const windowLines = inbound.slice(startIndex, startIndex + windowSize);
  const warmupCount = windowLines.length <= 1
    ? 0
    : Math.min(Math.max(0, Math.floor(opts.warmupSize)), windowLines.length - 1);
  const warmup = windowLines.slice(0, warmupCount).map((line, i) => toReplayMessage(line, i, byMsgId, opts.botSelfId));
  const stepLines = windowLines.slice(warmupCount);
  const stepMs = Math.max(1, opts.stepSeconds) * 1000;
  const beats: ReplayBeat[] = [];
  let current: ReplayMessage[] = [];
  let currentAt: number | undefined;
  let currentChat: string | undefined;
  const flush = (): void => {
    if (current.length === 0 || currentAt === undefined) return;
    beats.push({ index: beats.length + 1, at: currentAt, messages: current });
    current = [];
    currentAt = undefined;
    currentChat = undefined;
  };
  for (let i = 0; i < stepLines.length; i++) {
    const line = stepLines[i]!;
    if (currentAt !== undefined && (line.at - currentAt > stepMs || line.chat !== currentChat)) flush();
    if (currentAt === undefined) {
      currentAt = line.at;
      currentChat = line.chat;
    }
    current.push(toReplayMessage(line, warmupCount + i, byMsgId, opts.botSelfId));
  }
  flush();
  const finalBeats = opts.maxBeats !== undefined && beats.length > opts.maxBeats ? beats.slice(0, opts.maxBeats) : beats;
  return {
    warmup,
    beats: finalBeats,
    totalWindowMessages: windowLines.length,
    startIndex,
  };
}

export function excludeRegexOf(spec: string): RegExp | undefined {
  const parts = spec.split(/[,，]/).map((s) => s.trim()).filter((s) => s.length > 0);
  const valid: string[] = [];
  for (const part of parts) {
    try {
      new RegExp(part);
      valid.push(part);
    } catch {
      // ignore invalid regex fragment
    }
  }
  return valid.length === 0 ? undefined : new RegExp(valid.join("|"));
}

export interface ReplayBeatRun {
  readonly beat: ReplayBeat;
  readonly statusLabel: string;
  readonly styleHint: string | undefined;
  readonly spoken: readonly string[];
  readonly spokeCount: number;
  readonly topicBurstCounts?: readonly number[];
  readonly reactedCount: number;
  /** 本拍成功完成的 say_voice 次数（mock 语音不写 outbound.jsonl，只能从 tool-calls.jsonl 统计）。 */
  readonly voicedCount: number;
  /** 本拍成功完成的非文字表达（say_meme / say_voice / react）。 */
  readonly hasExpressiveMedia: boolean;
  /** 本拍工具调用计数摘要（如 read_stream×1, grep_stream×1）。 */
  readonly toolSummary?: string;
  readonly status: string;
  readonly error?: string;
}

const EXPRESSIVE_TOOL_NAMES = new Set(["say_meme", "say_voice", "react", "speaker_meme", "speaker_voice", "speaker_react"]);

/** 汇总单拍工具调用次数为紧凑摘要（如 read_stream×1, grep_stream×1）。 */
export function formatBeatToolSummary(calls: readonly ReplayToolCall[]): string {
  if (calls.length === 0) return "";
  const counts = new Map<string, number>();
  for (const c of calls) {
    counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1);
  }
  return [...counts.entries()].map(([tool, n]) => `${tool}×${n}`).join(", ");
}

/** 单拍 tool-calls.jsonl 片段 → 本拍成功的 say_voice 次数与是否含非文字表达（失败的调用不计）。 */
export function summarizeBeatToolCalls(calls: readonly ReplayToolCall[]): { voicedCount: number; hasExpressiveMedia: boolean } {
  const okCalls = calls.filter((c) => c.ok);
  return {
    voicedCount: okCalls.filter((c) => c.tool === "say_voice" || c.tool === "speaker_voice").length,
    hasExpressiveMedia: okCalls.some((c) => EXPRESSIVE_TOOL_NAMES.has(c.tool)),
  };
}

/** 发言拍口径：出了文字 / 贴了表情 / 成功发了语音（mock 语音不写 outbound.jsonl，按 voicedCount 计）。 */
export function isSpokeBeatRun(run: Pick<ReplayBeatRun, "spokeCount" | "reactedCount" | "voicedCount">): boolean {
  return run.spokeCount > 0 || run.reactedCount > 0 || (run.voicedCount ?? 0) > 0;
}

function fmtTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function firstSentence(text: string, max = 60): string {
  const t = text.replace(/\s+/g, " ").trim();
  return [...t].length > max ? `${[...t].slice(0, max).join("")}…` : t;
}

const NON_TEXT_PLACEHOLDER_RE = /^\[(?:图片|表情包:.*)\]$/;

function validStyleTexts(texts: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of texts) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || NON_TEXT_PLACEHOLDER_RE.test(trimmed)) continue;
    if (/[\r\n]/.test(trimmed) || /https?:\/\//i.test(trimmed)) continue;
    const chars = [...trimmed].length;
    if (chars === 0 || chars > STYLE_SAMPLE_MAX_CODEPOINTS) continue;
    out.push(trimmed);
  }
  return out;
}

export function createReplayRoundCollector() {
  let spokeCount = 0;
  let reactedCount = 0;
  let sawSayCall = false;
  const spokenTexts: string[] = [];
  return {
    onSayCall(summary?: string): void {
      if (typeof summary !== "string" || summary.length === 0) return;
      sawSayCall = true;
      spokeCount += 1;
      spokenTexts.push(summary);
    },
    onReact(_emoji?: string): void {
      reactedCount += 1;
    },
    onEmit(payload: Pick<OutboundPayload, "items">): void {
      if (sawSayCall) return;
      spokeCount += 1;
      for (const item of payload.items) spokenTexts.push(item);
    },
    reset(): void {
      spokeCount = 0;
      reactedCount = 0;
      sawSayCall = false;
      spokenTexts.length = 0;
    },
    drain(): {
      readonly spokeCount: number;
      readonly reactedCount: number;
      readonly spokenTexts: string[];
    } {
      const result = { spokeCount, reactedCount, spokenTexts: [...spokenTexts] };
      spokeCount = 0;
      reactedCount = 0;
      sawSayCall = false;
      spokenTexts.length = 0;
      return result;
    },
  };
}

function pct(part: number, total: number): string {
  return total === 0 ? "0%" : `${((part / total) * 100).toFixed(0)}%`;
}

export interface PacingInterventionStats {
  readonly freeBeats: number;
  readonly shortOpener: number;
  readonly conciseReply: number;
  readonly cooldown: number;
  readonly splits: number;
  /** 口癖负向压制拍数（pacing 行内 catchphrase=suppress）。 */
  readonly catchphraseSuppress: number;
}

const PACING_LOG_RE = /^(?:\[\d{2}:\d{2}:\d{2}\]\s+)?\[鱼缸\] pacing \S+ kind=(\S+) (?:shortDrought|effShort|band)=/;
const PACING_SPLIT_LOG_RE = /^(?:\[\d{2}:\d{2}:\d{2}\]\s+)?\[鱼缸\] pacing-split /;

/** 单拍实时流式进度行（写 stderr，不污染 stdout 最终报告）。 */
export function formatBeatStartLine(beatIndex: number, totalBeats: number, at: number, msgCount: number): string {
  return `[replay-chatlog] ▶ 拍 ${beatIndex}/${totalBeats} ${fmtTime(at).slice(11)}（新增 ${msgCount} 条）`;
}

export function formatBeatDoneLine(input: {
  readonly beatIndex: number;
  readonly totalBeats: number;
  readonly at: number;
  readonly statusLabel: string;
  readonly elapsedMs: number;
  readonly spoken: readonly string[];
  readonly toolSummary?: string;
  readonly error?: string;
}): string {
  const icon = input.statusLabel === "失败" ? "✖" : "✓";
  const secs = (Math.max(0, input.elapsedMs) / 1000).toFixed(1);
  const parts = [
    `${icon} 拍 ${input.beatIndex}/${input.totalBeats} ${fmtTime(input.at).slice(11)}`,
    input.statusLabel,
    `${secs}s`,
  ];
  if (input.toolSummary) parts.push(input.toolSummary);
  if (input.spoken.length > 0) {
    const lens = input.spoken.map((s) => `${[...s].length}字`).join("/");
    const preview = input.spoken[0]!.replace(/\s+/g, " ");
    const shortPreview = [...preview].length > 24 ? `${[...preview].slice(0, 24).join("")}…` : preview;
    parts.push(`发 ${input.spoken.length} 条(${lens})「${shortPreview}」`);
  } else if (input.error) {
    parts.push(input.error);
  } else {
    parts.push("沉默");
  }
  return `[replay-chatlog] ${parts.join(" · ")}`;
}

/** 闲聊风格统计口径（开口率分母）：排除 router_worker / router_draw 后台任务拍，保留 router_ignore 作为自由拍沉默分母。 */
export function isChatStyleBeatRun(run: Pick<ReplayBeatRun, "status">): boolean {
  return run.status !== "router_worker" && run.status !== "router_draw";
}

/** 闲聊风格样本与发言口径（分子）：仅主鱼真实完成拍（status === "done"）；排除 router_worker / router_ignore / error 拍，避免超时延迟落入后续拍的 Worker 回注污染 P50 / >28字 / 多条率 / 开口率。 */
export function isChatStyleSpokenBeatRun(run: Pick<ReplayBeatRun, "status">): boolean {
  return run.status === "done";
}

/** 从 sandbox logs/fish.log 统计节奏引导干预：pacing 判定行按 kind 计数，pacing-split 行计机械拆气泡次数；无日志返回 undefined。 */
export function summarizePacingLog(fishLog: string | undefined): PacingInterventionStats | undefined {
  if (!fishLog) return undefined;
  const stats: { freeBeats: number; shortOpener: number; conciseReply: number; cooldown: number; splits: number; catchphraseSuppress: number } = { freeBeats: 0, shortOpener: 0, conciseReply: 0, cooldown: 0, splits: 0, catchphraseSuppress: 0 };
  for (const raw of fishLog.split(/\r?\n/)) {
    const kind = PACING_LOG_RE.exec(raw)?.[1];
    if (kind !== undefined) {
      stats.freeBeats += 1;
      const appliedMatch = /\bapplied=(\S+)/.exec(raw);
      const appliedTags = appliedMatch ? new Set(appliedMatch[1]!.split(",")) : undefined;
      const brevityApplied = appliedTags === undefined || appliedTags.has("brevity");
      const dedupApplied = appliedTags === undefined || appliedTags.has("dedup");
      if (dedupApplied && /\bcatchphrase=suppress\b/.test(raw)) stats.catchphraseSuppress += 1;
      const needsTiny = /\bneedsTiny=1\b/.test(raw);
      if (brevityApplied && (kind === "short_opener" || (kind === "single_clause_deficit" && needsTiny))) stats.shortOpener += 1;
      else if (brevityApplied && (kind === "concise_reply" || kind === "single_clause_deficit")) stats.conciseReply += 1;
      else if (kind === "cooldown") stats.cooldown += 1;
    } else if (PACING_SPLIT_LOG_RE.test(raw)) {
      stats.splits += 1;
    }
  }
  return stats.freeBeats === 0 && stats.splits === 0 ? undefined : stats;
}

export function renderPacingInterventionLine(stats: PacingInterventionStats): string {
  const guided = stats.shortOpener + stats.conciseReply;
  const catchphrase = (stats.catchphraseSuppress ?? 0) > 0 ? ` / 口癖压制 ${stats.catchphraseSuppress} 次` : "";
  return `- 节奏引导干预率：${guided} / ${stats.freeBeats} 自由拍（${pct(guided, stats.freeBeats)}，极短词起手 ${stats.shortOpener} 次 / 中句引导 ${stats.conciseReply} 次 / 冷却跳过 ${stats.cooldown} 次 / 机械拆气泡 ${stats.splits} 次${catchphrase}）`;
}

export interface ReplayAnomalyAlert {
  readonly level: "error" | "warn";
  readonly code: string;
  readonly detail: string;
}

export interface ReplayProgressSnapshot {
  readonly persona: string;
  readonly phase: "starting" | "running" | "done" | "error";
  readonly completedBeats: number;
  readonly totalBeats: number;
  readonly spokeBeats: number;
  readonly errorBeats: number;
  readonly updatedAt: number;
  readonly lastError?: string;
}

function writeProgressSnapshot(path: string | undefined, snap: ReplayProgressSnapshot): void {
  if (!path) return;
  try {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, `${JSON.stringify(snap, null, 2)}\n`, "utf8");
  } catch {
    // 进度上报失败不阻断回放主流程
  }
}

export function detectReplayAnomalies(opts: {
  readonly beats: readonly unknown[];
  readonly styleMetrics?: Record<string, number>;
  readonly fishLog?: string;
}): ReplayAnomalyAlert[] {
  const alerts: ReplayAnomalyAlert[] = [];

  let turnLimitHits = 0;
  for (const beat of opts.beats) {
    if (beat && typeof beat === "object") {
      const err = (beat as { error?: unknown }).error;
      if (typeof err === "string" && /turn[_\s-]?limit/i.test(err)) {
        turnLimitHits += 1;
      }
    }
  }
  if (turnLimitHits > 0) {
    alerts.push({
      level: "error",
      code: "turn_limit",
      detail: `命中 turn_limit ${turnLimitHits} 拍`,
    });
  }

  const log = opts.fishLog ?? "";
  if (log.length > 0) {
    const dupMatches = log.match(/(?:reject|拒收|跳过)[^\n]*(?:duplicate|重复)/gi) ?? [];
    if (dupMatches.length >= 2) {
      alerts.push({
        level: "warn",
        code: "duplicate_reject",
        detail: `检测到 duplicate 拒收 ${dupMatches.length} 次`,
      });
    }
    const hintMatches = log.match(/router[^\n]*hint[^\n]*(?:画面|一只|白猫|女孩|图中)/gi) ?? [];
    if (hintMatches.length > 0) {
      alerts.push({
        level: "warn",
        code: "router_visual_hint",
        detail: `检测到 Router hint 疑似画面白描 ${hintMatches.length} 次`,
      });
    }
  }

  const multiMsgRate = opts.styleMetrics?.multiMsgRate;
  if (typeof multiMsgRate === "number" && Number.isFinite(multiMsgRate) && multiMsgRate > 0.75) {
    alerts.push({
      level: "warn",
      code: "high_multi_msg_rate",
      detail: `多条率 ${(multiMsgRate * 100).toFixed(1)}% 高于阈值 75%`,
    });
  }

  const iqrRatio = opts.styleMetrics?.iqrRatio;
  if (typeof iqrRatio === "number" && Number.isFinite(iqrRatio) && iqrRatio < 0.25) {
    alerts.push({
      level: "warn",
      code: "low_iqr_ratio",
      detail: `字数参差度(IQR比) ${iqrRatio.toFixed(2)} 低于阈值 0.25`,
    });
  }

  return alerts;
}

export interface ReplayWindowMeta {
  readonly totalWindowMessages: number;
  readonly warmupCount: number;
  readonly stepSeconds: number;
  readonly startIndex: number;
}

export function renderReplayReport(input: {
  readonly persona: string;
  readonly chatKey: string;
  readonly profile: PersonaStyleProfile | undefined;
  readonly beats: readonly ReplayBeat[];
  readonly runs: readonly ReplayBeatRun[];
  readonly group: StyleEvalGroup;
  readonly files: number;
  readonly badLines: number;
  readonly windowMeta?: ReplayWindowMeta;
  readonly usage?: {
    readonly summary: ReplayUsageSummary | undefined;
    readonly toolCalls: readonly ReplayToolCall[];
    readonly policyLabel?: string;
  };
  /** sandbox logs/fish.log 原文（含 [鱼缸] pacing / pacing-split 观测行）；缺省或无观测行时省略干预率。 */
  readonly fishLog?: string;
}): string {
  const out: string[] = [];
  const { profile, runs } = input;
  const spokeRuns = runs.filter(isSpokeBeatRun).length;
  const silentRuns = runs.length - spokeRuns;
  const outboundMsgs = runs.reduce((sum, r) => sum + (r.spoken.length > 0 ? r.spoken.length : r.spokeCount), 0);
  const activePeerMsgs = runs.reduce((sum, r) => sum + r.beat.messages.length, 0);
  const windowPeerMsgs = input.windowMeta?.totalWindowMessages ?? activePeerMsgs;
  const shareLabel = (peer: number): string => {
    const total = peer + outboundMsgs;
    const ratio = peer > 0 ? ((outboundMsgs + peer) / peer).toFixed(2) : "1.00";
    return `${outboundMsgs} / ${total}（${pct(outboundMsgs, total)}，倍率 ${ratio}×）`;
  };
  out.push(`# 风格回放报告（真进程 · 线上对等）：${input.persona} @ ${input.chatKey}`);
  out.push("");
  const styleMetricsMap: Record<string, number> = {};
  const styleAny = input.group as unknown as {
    multiMsgRate?: number;
    iqrRatio?: number;
    stats?: { multiMsgRate?: number; iqrRatio?: number };
    metrics?: { multiMsgRate?: number; iqrRatio?: number };
  };
  const mmr = styleAny.multiMsgRate ?? styleAny.stats?.multiMsgRate ?? styleAny.metrics?.multiMsgRate;
  const iqr = styleAny.iqrRatio ?? styleAny.stats?.iqrRatio ?? styleAny.metrics?.iqrRatio;
  if (typeof mmr === "number") styleMetricsMap.multiMsgRate = mmr;
  if (typeof iqr === "number") styleMetricsMap.iqrRatio = iqr;
  const anomalies = detectReplayAnomalies({
    beats: runs,
    styleMetrics: styleMetricsMap,
    fishLog: input.fishLog,
  });
  if (anomalies.length > 0) {
    out.push("## ⚠ 自动异常哨兵");
    out.push("");
    for (const alert of anomalies) {
      out.push(`- [${alert.level.toUpperCase()}] \`${alert.code}\`：${alert.detail}`);
    }
    out.push("");
  }
  if (input.windowMeta) {
    out.push(`- 滑窗模式：连续 ${input.windowMeta.totalWindowMessages} 条（预热 ${input.windowMeta.warmupCount} 条已读 + ${runs.length} 拍滑动推进，步长 ${input.windowMeta.stepSeconds}s）`);
  }
  out.push(`- 原话簿文件 ${input.files} 个，坏行 ${input.badLines} 行；提取 ${input.beats.length} 拍，回放 ${runs.length} 拍`);
  out.push(`- 我方消息占比：全窗 ${shareLabel(windowPeerMsgs)}｜活跃拍 ${shareLabel(activePeerMsgs)}`);
  out.push(`- 逐拍发言：${spokeRuns} / ${runs.length} 拍（${pct(spokeRuns, runs.length)}）｜沉默 ${silentRuns} / ${runs.length} 拍（${pct(silentRuns, runs.length)}）`);
  if (profile) {
    const parts: string[] = [];
    if (profile.lengthP50 !== undefined) parts.push(`P50 ${profile.lengthP50} 字`);
    if (profile.longRatio !== undefined) parts.push(`>28 字 ${(profile.longRatio * 100).toFixed(0)}%`);
    if (profile.signatureTokens.length > 0 && profile.lengthP50 === undefined && profile.longRatio === undefined) {
      parts.push(profile.streakLimit !== undefined && profile.signatureRatio === undefined
        ? `口癖连发上限 ${profile.streakLimit === 0 ? "关闭" : `${profile.streakLimit} 条`}（${profile.signatureTokens.join("、")}）`
        : `口癖上限 ≤ ${profile.signatureRatio !== undefined ? `${(profile.signatureRatio * 100).toFixed(0)}%` : "—"}（${profile.signatureTokens.join("、")}）`);
    } else {
      if (profile.signatureRatio !== undefined) parts.push(`招牌词 ${(profile.signatureRatio * 100).toFixed(0)}%`);
      if (profile.signatureTokens.length > 0) parts.push(`（${profile.signatureTokens.join("、")}）`);
    }
    out.push(`- 观测目标：${parts.join(" / ")}`);
  } else {
    out.push("- 观测目标：该人格 engage.md 未写观测指标");
  }
  const pacing = summarizePacingLog(input.fishLog);
  if (pacing) out.push(renderPacingInterventionLine(pacing));
  out.push("");
  out.push("## 逐拍");
  out.push("");
  for (const run of runs) {
    const wallAt = run.beat.messages[run.beat.messages.length - 1]?.eventAt ?? run.beat.at;
    const headingExtra = input.windowMeta
      ? `，新增 ${run.beat.messages.length} 条${run.toolSummary ? `，${run.toolSummary}` : ""}`
      : "";
    out.push(`### 拍 ${run.beat.index} · ${fmtTime(wallAt)}（${run.statusLabel}${headingExtra}）`);
    for (const m of run.beat.messages.slice(0, 4)) out.push(`- ${m.nickname}：${firstSentence(m.text)}`);
    if (run.beat.messages.length > 4) out.push(`- …另有 ${run.beat.messages.length - 4} 条`);
    if (run.styleHint) out.push(`- 风格尾注：${run.styleHint}`);
    if (run.error) out.push(`- ⚠ 轮失败：${run.error}`);
    if (run.spoken.length === 0 && run.reactedCount > 0) out.push(`- 主鱼：贴表情 ×${run.reactedCount}（${run.status}）`);
    else if (run.spoken.length === 0 && run.voicedCount > 0) out.push(`- 主鱼：语音 ×${run.voicedCount}（${run.status}）`);
    else if (run.spoken.length === 0 && run.spokeCount > 0) out.push(`- 主鱼：非文字消息 ×${run.spokeCount}（${run.status}）`);
    else if (run.spoken.length === 0) out.push(`- 主鱼：${"沉默"}（${run.status}）`);
    else for (const text of run.spoken) out.push(`- 主鱼（${[...text].length} 字）：${firstSentence(text, 120)}`);
  }
  out.push("");
  out.push(
    renderStyleEvalReport({
      window: {
        fromDay: input.beats[0] ? fmtTime(input.beats[0].at).slice(0, 10) : "",
        toDay: input.beats[input.beats.length - 1] ? fmtTime(input.beats[input.beats.length - 1]!.at).slice(0, 10) : "",
        days: 1,
      },
      chatlogDir: "",
      warnings: [],
      groups: [input.group],
    }),
  );
  if (input.usage) {
    out.push("");
    out.push(renderReplayUsageSection(input.usage));
  }
  const sampleBeats = input.beats.slice(0, 2);
  if (sampleBeats.length > 0) {
    out.push("");
    out.push("## 真实入站帧抽样（前 2 拍 Router/Speaker 原文）");
    out.push("");
    for (const beat of sampleBeats) {
      out.push(`### 拍 ${beat.index}（${fmtTime(beat.at)}，${beat.messages.length} 条）`);
      for (const msg of beat.messages.slice(0, 6)) {
        out.push(`- [${msg.nickname}] ${msg.text.replace(/\s+/g, " ").slice(0, 160)}`);
      }
      if (beat.messages.length > 6) out.push(`- …另有 ${beat.messages.length - 6} 条`);
    }
  }
  return out.join("\n");
}

// ───────────────────────── 真进程回放执行器 ─────────────────────────

interface ReadyInfo {
  sandbox: string;
  ports: { napcat: number; control?: number };
  outbound: string;
  toolCalls?: string;
  controlUrl?: string;
  controlToken?: string;
  mainModelId?: string;
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once("error", () => res(false));
    s.listen(port, "127.0.0.1", () => {
      void (s.address() as AddressInfo);
      s.close(() => res(true));
    });
  });
}

async function findFreePortBase(): Promise<number> {
  const start = 4600 + 8 * Math.floor(Math.random() * 200);
  for (let attempt = 0; attempt < 60; attempt++) {
    const base = start + 8 * attempt;
    let ok = true;
    for (let offset = 0; offset < 7; offset++) {
      if (!(await isPortFree(base + offset))) {
        ok = false;
        break;
      }
    }
    if (ok) return base;
  }
  throw new Error("找不到连续 7 个空闲端口");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function waitReady(proc: ChildProcess, timeoutMs = 120_000): Promise<ReadyInfo> {
  return new Promise((res, rej) => {
    let rest = "";
    const tail: string[] = [];
    const pushTail = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      for (const raw of chunk.toString("utf8").split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line) continue;
        tail.push(`[${stream}] ${line}`);
        if (tail.length > 25) tail.shift();
      }
    };
    const formatTail = (): string => (tail.length > 0 ? `\n--- launch 输出尾部 ---\n${tail.join("\n")}` : "");
    const timer = setTimeout(() => rej(new Error(`launch ${timeoutMs / 1000}s 内未就绪${formatTail()}`)), timeoutMs);
    timer.unref();
    const onStderr = (chunk: Buffer) => pushTail("stderr", chunk);
    const onData = (chunk: Buffer) => {
      pushTail("stdout", chunk);
      rest += chunk.toString("utf8");
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const m = /^\[itbed-ready\] (.+)$/.exec(line);
        if (m) {
          clearTimeout(timer);
          proc.stdout?.off("data", onData);
          proc.stderr?.off("data", onStderr);
          // 就绪后持续排空管道，避免长回放写满 64KB 管道缓冲区卡死子进程
          proc.stdout?.resume();
          proc.stderr?.resume();
          res(JSON.parse(m[1]!) as ReadyInfo);
          return;
        }
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onStderr);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rej(new Error(`launch 提前退出 code=${code}${formatTail()}`));
    });
  });
}

function stopLaunch(proc: ChildProcess): Promise<void> {
  return new Promise((res) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return res();
    proc.once("exit", () => res());
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 15_000).unref();
  });
}

function outboundSize(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

/** 读 offset 之后新增的 jsonl 文本片段（按字节偏移切分，半行由调用方 JSON.parse 失败时跳过）。 */
function readNewJsonlText(path: string, offset: number): { nextOffset: number; text: string } {
  if (!existsSync(path)) return { nextOffset: 0, text: "" };
  const buf = readFileSync(path);
  if (buf.length <= offset) return { nextOffset: buf.length, text: "" };
  return { nextOffset: buf.length, text: buf.subarray(offset).toString("utf8") };
}

function readNewOutboundLines(path: string, offset: number): { nextOffset: number; entries: { action?: string; params?: { message?: unknown } }[] } {
  const { nextOffset, text: slice } = readNewJsonlText(path, offset);
  const entries: { action?: string; params?: { message?: unknown } }[] = [];
  for (const line of slice.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      entries.push(JSON.parse(t) as { action?: string; params?: { message?: unknown } });
    } catch {
      // skip
    }
  }
  return { nextOffset, entries };
}

function extractSpokenFromOutbound(entries: readonly { action?: string; params?: { message?: unknown } }[]): {
  spoken: string[];
  spokeCount: number;
  topicBurstCounts: number[];
  reactedCount: number;
} {
  const spoken: string[] = [];
  let spokeCount = 0;
  const topicBurstCounts: number[] = [];
  let reactedCount = 0;
  for (const entry of entries) {
    if (entry.action === "set_msg_emoji_like") {
      reactedCount += 1;
      continue;
    }
    if (entry.action === "send_group_msg" || entry.action === "send_private_msg") {
      spokeCount += 1;
      const msg = entry.params?.message;
      const hasReplySeg = Array.isArray(msg) && msg.some((seg) => seg && typeof seg === "object" && (seg as { type?: string }).type === "reply");
      if (hasReplySeg || topicBurstCounts.length === 0) {
        topicBurstCounts.push(1);
      } else {
        topicBurstCounts[topicBurstCounts.length - 1] = topicBurstCounts[topicBurstCounts.length - 1]! + 1;
      }
      if (typeof msg === "string" && msg.trim()) {
        spoken.push(msg.trim());
      } else if (Array.isArray(msg)) {
        const text = msg
          .map((seg) => (seg && typeof seg === "object" && (seg as { type?: string }).type === "text" ? String((seg as { data?: { text?: unknown } }).data?.text ?? "") : ""))
          .join("")
          .trim();
        if (text) spoken.push(text);
      }
    }
  }
  return { spoken, spokeCount, topicBurstCounts, reactedCount };
}

export function buildInjectPayload(
  groupId: number,
  msg: ReplayMessage,
  napcatPort: number,
  stagedMedia: Map<string, string>,
): Record<string, unknown> {
  const refs = [...msg.text.matchAll(IMAGE_REF_PATTERN)].map((m) => m[1]!).filter(Boolean);
  const segs: Record<string, unknown>[] = [];
  if (msg.quoted?.id) {
    segs.push({ type: "reply", data: { id: msg.quoted.id } });
  }
  const hasStagedImage = refs.some((r) => stagedMedia.has(r));
  if (hasStagedImage) {
    const cleaned = msg.text.replace(IMAGE_REF_PATTERN, "").trim();
    for (const r of refs) {
      const staged = stagedMedia.get(r);
      if (staged) {
        segs.push({ type: "image", data: { file: staged, url: `http://127.0.0.1:${napcatPort}/assets/${encodeURIComponent(staged)}` } });
      }
    }
    if (cleaned) segs.push({ type: "text", data: { text: cleaned } });
  }
  const wallAt = msg.eventAt ?? msg.at;
  return {
    kind: "group",
    groupId,
    userId: msg.userId,
    nickname: msg.nickname,
    messageId: msg.messageId,
    eventAt: wallAt,
    ...(msg.mentionsBot ? { at: ["bot"] } : {}),
    ...(msg.senderRole ? { senderRole: msg.senderRole } : {}),
    ...(msg.senderTitle ? { senderTitle: msg.senderTitle } : {}),
    ...(msg.quoted
      ? {
          quote: msg.quoted.id,
          seedQuoted: {
            id: msg.quoted.id,
            userId: msg.quoted.fromSelf ? "bot" : msg.quoted.userId,
            ...(msg.quoted.fromSelf ? { fromSelf: true } : {}),
            nickname: msg.quoted.nickname,
            text: msg.quoted.text,
          },
        }
      : {}),
    ...(hasStagedImage ? { segments: segs } : { text: msg.text }),
  };
}

export async function runChatlogReplayCli(argv: readonly string[]): Promise<number> {
  let args: ReplayArgs;
  try {
    args = parseReplayArgs(argv);
  } catch (err) {
    if (err instanceof ReplayHelp) {
      console.log(replayUsage());
      return 0;
    }
    console.error(`[replay-chatlog] 参数错误：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const inputPath = resolve(args.input);
  const { lines, files, badLines } = loadChatlogLines(inputPath);
  const groupIdStr = args.group !== REPLAY_DEFAULT_GROUP
    ? args.group
    : (inferReplayGroupId(inputPath, Array.isArray(files) ? files : [], lines) ?? args.group);
  const groupId = Number(groupIdStr) || Number(REPLAY_DEFAULT_GROUP);
  const chatKey = chatKeyOfGroup(groupIdStr);
  const excludeFrom = excludeRegexOf(args.excludeFrom);
  const inboundCount = filterReplayInbound(lines, { chatKey, excludeFrom }).length;
  const effectiveWarmup = !args.warmupExplicit && inboundCount <= args.warmup ? 0 : args.warmup;
  const botSelfId = process.env.PROTOCOL_QQ?.trim() || undefined;
  const plan = buildSlidingWindowPlan(lines, {
    chatKey,
    excludeFrom,
    ...(botSelfId ? { botSelfId } : {}),
    windowSize: args.window,
    warmupSize: effectiveWarmup,
    stepSeconds: args.stepSeconds,
    ...(args.offset !== undefined ? { offset: args.offset } : {}),
    ...(args.beatsExplicit ? { maxBeats: args.beats } : {}),
  });
  const warmupMessages = plan.warmup;
  const beats = [...plan.beats];
  const windowMeta: ReplayWindowMeta = {
    totalWindowMessages: plan.totalWindowMessages,
    warmupCount: plan.warmup.length,
    stepSeconds: args.stepSeconds,
    startIndex: plan.startIndex,
  };

  const replayPrompts = loadPrompts(PROMPT_ROOT);
  const catchphrases = personaCatchphrasesOf(replayPrompts, args.persona);
  const pacing = personaPacingOf(replayPrompts, args.persona);
  const profile: PersonaStyleProfile | undefined =
    catchphrases.length > 0
      ? { signatureTokens: catchphrases, streakLimit: pacing.catchphraseMaxStreak ?? (typeof args.configPatch?.catchphraseMaxStreak === "number" ? args.configPatch.catchphraseMaxStreak : DEFAULT_CATCHPHRASE_MAX_STREAK) }
      : undefined;

  if (args.dryRun) {
    console.log(`[replay-chatlog] dry-run 滑窗模式：连续 ${windowMeta.totalWindowMessages} 条（预热 ${windowMeta.warmupCount} 条已读 + ${beats.length} 拍滑动推进，步长 ${windowMeta.stepSeconds}s，起始下标 ${windowMeta.startIndex}）`);
    if (beats[0]) console.log(`  首拍：${fmtTime(beats[0].at)}（${beats[0].messages.length} 条）`);
    if (beats.length > 1) {
      const last = beats[beats.length - 1]!;
      console.log(`  末拍：${fmtTime(last.at)}（${last.messages.length} 条）`);
    }
    if (profile) console.log(`  观测目标：P50=${profile.lengthP50 ?? "-"} long=${profile.longRatio ?? "-"}`);
    return 0;
  }

  if (beats.length === 0) {
    console.log("[replay-chatlog] 没有可回放的拍（0 拍）");
    return 0;
  }

  const sandboxDir = args.sandboxDir
    ? (() => {
        const resolved = resolve(args.sandboxDir);
        mkdirSync(resolved, { recursive: true });
        return resolved;
      })()
    : mkdtempSync(join(tmpdir(), "yugang-chatlog-replay-"));
  // launch.ts 启动时会清空 --sandbox-dir，故媒体暂存目录必须建在 sandboxDir 之外，避免被 launch.ts 删空导致 [图片 读不到]
  let assetsDir = "";
  const runs: ReplayBeatRun[] = [];
  const evalSamples: StyleEvalSample[] = [];
  let proc: ReturnType<typeof spawn> | undefined;
  let signalStopPromise: Promise<void> | undefined;
  const onSignal = (): void => {
    if (proc && !signalStopPromise) {
      signalStopPromise = stopLaunch(proc).catch(() => {});
    }
  };
  let ready: ReadyInfo | undefined;
  try {
    assetsDir = args.mediaRoot ? mkdtempSync(join(tmpdir(), "yugang-chatlog-assets-")) : "";
    writeProgressSnapshot(args.progressFile, {
      persona: args.persona,
      phase: "starting",
      completedBeats: 0,
      totalBeats: beats.length,
      spokeBeats: 0,
      errorBeats: 0,
      updatedAt: Date.now(),
    });
    const stagedMedia = new Map<string, string>();
    if (args.mediaRoot) {
      const refs: string[] = [];
      for (const beat of beats) {
        for (const msg of beat.messages) {
          for (const m of msg.text.matchAll(IMAGE_REF_PATTERN)) if (m[1]) refs.push(m[1]);
        }
      }
      const copied = stageReferencedMediaAssets({
        sourceMediaRoot: resolve(args.mediaRoot),
        refs,
        targetAssetsDir: assetsDir,
      });
      for (const [k, v] of copied.entries()) stagedMedia.set(k, v);
      const uniqueRefs = new Set(refs);
      console.log(`[replay-chatlog] 媒体暂存：${stagedMedia.size}/${uniqueRefs.size}`);
    }

    const portBase = args.portBase ?? (await allocatePortBlocks(1))[0]!;
    const configPatch: Record<string, unknown> = {
      engage: { freeBrowsePerHour: 0, freeSeconds: 3600 },
      sendPacingSeconds: 0,
      slang: { enabled: false },
      asr: { enabled: false },
      ...(args.configPatch ?? {}),
    };
    const launchArgs = [
      LAUNCH_TS,
      "--serve",
      "--manual-beats",
      "--port-base",
      String(portBase),
      "--sandbox-dir",
      sandboxDir,
      "--groups",
      groupIdStr,
      "--model",
      args.model ?? "real",
      "--tool-default",
      args.toolDefault,
      "--config-patch",
      JSON.stringify(configPatch),
      "--serve-max-ms",
      String(Math.max(600_000, beats.length * 30_000)),
    ];
    if (args.thinking !== undefined) launchArgs.push("--thinking", args.thinking);
    if (args.mockTools.length > 0) launchArgs.push("--mock-tools", args.mockTools.join(","));
    if (args.realTools.length > 0) launchArgs.push("--real-tools", args.realTools.join(","));
    if (args.memesDir) launchArgs.push("--memes-dir", resolve(args.memesDir));
    if (stagedMedia.size > 0) launchArgs.push("--assets-dir", assetsDir);

    proc = spawn(process.execPath, launchArgs, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    ready = await waitReady(proc, 120_000);
    if (!ready.controlUrl) throw new Error("launch 未返回 controlUrl");
    const ctrlHeaders: Record<string, string> = { "content-type": "application/json" };
    if (ready.controlToken) ctrlHeaders["authorization"] = `Bearer ${ready.controlToken}`;

    const awaitIdle = async (timeoutMs = 120_000): Promise<void> => {
      await sleep(50);
      const deadline = Date.now() + timeoutMs;
      let streak = 0;
      while (Date.now() < deadline) {
        const r = await fetch(`${ready!.controlUrl}/idle`, { headers: ctrlHeaders, signal: AbortSignal.timeout(5_000) });
        if (r.ok) {
          const body = (await r.json()) as { idle?: boolean };
          if (body.idle === true) {
            streak += 1;
            if (streak >= 2) return;
          } else {
            streak = 0;
          }
        }
        await sleep(50);
      }
      throw new Error("等待空闲超时");
    };

    const postClock = async (nowMs: number): Promise<void> => {
      const r = await fetch(`${ready!.controlUrl}/clock`, {
        method: "POST",
        headers: ctrlHeaders,
        body: JSON.stringify({ nowMs }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!r.ok) throw new Error(`POST /clock 失败：HTTP ${r.status}`);
    };

    const injectMsg = async (payload: Record<string, unknown>): Promise<string> => {
      const r = await fetch(`http://127.0.0.1:${ready!.ports.napcat}/inject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await r.json()) as { ok?: boolean; messageId?: string | number };
      if (!r.ok || !body.ok) throw new Error(`POST /inject 失败：${JSON.stringify(body)}`);
      return String(body.messageId);
    };

    // Switch persona via real inbound message, wait idle, and advance outbound offset so switch receipt/opener never leaks into Beat 1.
    const streamLog = (line: string): void => {
      process.stderr.write(`${line}\n`);
    };
    if (args.persona !== "默认") {
      streamLog(`[replay-chatlog] · 切换人格：${args.persona}`);
      await injectMsg({ kind: "group", groupId, userId: 1000002, text: `/人格 ${args.persona}`, at: ["bot"] });
    }
    await awaitIdle(60_000);
    let outOffset = outboundSize(ready.outbound);

    if (warmupMessages.length > 0) {
      streamLog(`[replay-chatlog] · 静默预热 ${warmupMessages.length} 条历史消息`);
      const lastWarm = warmupMessages[warmupMessages.length - 1]!;
      await postClock(lastWarm.eventAt ?? lastWarm.at);
      const warmPayload = warmupMessages.map((msg) => ({
        id: msg.messageId,
        userId: msg.userId,
        nickname: msg.nickname,
        text: msg.text,
        at: msg.eventAt ?? msg.at,
        ...(msg.senderRole ? { senderRole: msg.senderRole } : {}),
        ...(msg.senderTitle ? { senderTitle: msg.senderTitle } : {}),
        ...(msg.quoted
          ? {
              reply: {
                id: msg.quoted.id,
                author: msg.quoted.nickname,
                isSelf: msg.quoted.fromSelf,
                preview: msg.quoted.text,
              },
            }
          : {}),
      }));
      const warmRes = await fetch(`${ready.controlUrl}/warm-read`, {
        method: "POST",
        headers: ctrlHeaders,
        body: JSON.stringify({ chatKey, messages: warmPayload, markRead: true }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!warmRes.ok) throw new Error(`POST /warm-read 失败：HTTP ${warmRes.status}`);
    }

    for (const beat of beats) {
      const beatStartedAt = Date.now();
      const wallAt = beat.messages[beat.messages.length - 1]?.eventAt ?? beat.at;
      streamLog(formatBeatStartLine(beat.index, beats.length, wallAt, beat.messages.length));
      await postClock(wallAt);
      outOffset = outboundSize(ready.outbound);
      const toolOffset = outboundSize(ready.toolCalls);

      let flushBody: { status?: string; outcome?: { seq: number; status: string; spokeCount: number; assistantCalls: number; error?: string }; error?: string } = {};
      try {
        const expectedIds: string[] = [];
        for (const msg of beat.messages) {
          if (msg.kind === "free_browse") {
            const fbRes = await fetch(`${ready.controlUrl}/free-browse`, {
              method: "POST",
              headers: ctrlHeaders,
              body: JSON.stringify({ chatKey, ...(msg.topic ? { topic: msg.topic } : {}) }),
              signal: AbortSignal.timeout(args.beatTimeoutMs),
            });
            if (fbRes.ok) flushBody = (await fbRes.json()) as typeof flushBody;
            else flushBody = { status: "error", error: `POST /free-browse 失败：HTTP ${fbRes.status}` };
            await awaitIdle(args.beatTimeoutMs);
            continue;
          }
          if (msg.kind === "recall") {
            if (msg.targetMsgId) {
              await injectMsg({ kind: "recall", groupId, messageId: msg.targetMsgId, userId: msg.userId });
            }
            continue;
          }
          const id = await injectMsg(buildInjectPayload(groupId, msg, ready.ports.napcat, stagedMedia));
          if (!msg.mentionsBot && !isPreGateCommandText(msg.text)) {
            expectedIds.push(id);
          }
        }

        if (expectedIds.length > 0) {
          // 同一拍里若混排了非 @ 消息与 @ 必答消息，@ 轮在途会让 /flush-beat 返回 409 busy，须重试直到冲刷完成
          const flushDeadline = Date.now() + args.beatTimeoutMs;
          while (true) {
            const remaining = Math.max(1_000, flushDeadline - Date.now());
            const flushRes = await fetch(`${ready.controlUrl}/flush-beat`, {
              method: "POST",
              headers: ctrlHeaders,
              body: JSON.stringify({ chatKey, expectMessageIds: expectedIds, waitMs: Math.min(10_000, remaining) }),
              signal: AbortSignal.timeout(remaining),
            });
            flushBody = (await flushRes.json()) as typeof flushBody;
            if (flushRes.status === 409 && Date.now() < flushDeadline) {
              await sleep(100);
              continue;
            }
            break;
          }
        } else {
          // 闸前未授权 / 命令会被路由器静默放行进 pendingShardIds，须补一次空 expect 的 flush 避免 /idle 永久为 false
          if (beat.messages.some((m) => m.kind !== "free_browse" && m.kind !== "recall" && isPreGateCommandText(m.text))) {
            const flushDeadline = Date.now() + args.beatTimeoutMs;
            await sleep(200);
            while (Date.now() < flushDeadline) {
              const flushRes = await fetch(`${ready.controlUrl}/flush-beat`, {
                method: "POST",
                headers: ctrlHeaders,
                body: JSON.stringify({ chatKey, expectMessageIds: [], waitMs: 10_000 }),
                signal: AbortSignal.timeout(args.beatTimeoutMs),
              });
              const extra = (await flushRes.json()) as typeof flushBody;
              if (flushRes.status === 409) {
                await sleep(100);
                continue;
              }
              if (!flushBody.status) flushBody = extra.status === "empty" ? { status: "done" } : extra;
              break;
            }
          }
          await awaitIdle(args.beatTimeoutMs);
          if (!flushBody.status) flushBody = { status: "done" };
        }
        await awaitIdle(args.beatTimeoutMs);
      } catch (err) {
        // 单拍超时 / 失败不中止整场：记为 error 拍，继续跑完并照常落盘报告
        const error = `注入/冲刷失败：${err instanceof Error ? err.message : String(err)}`;
        streamLog(formatBeatDoneLine({
          beatIndex: beat.index,
          totalBeats: beats.length,
          at: wallAt,
          statusLabel: "失败",
          elapsedMs: Date.now() - beatStartedAt,
          spoken: [],
          error,
        }));
        runs.push({
          beat,
          statusLabel: "失败",
          styleHint: undefined,
          spoken: [],
          spokeCount: 0,
          reactedCount: 0,
          voicedCount: 0,
          hasExpressiveMedia: false,
          status: "error",
          error,
        });
        continue;
      }

      const delta = readNewOutboundLines(ready.outbound, outOffset);
      outOffset = delta.nextOffset;
      const parsedOut = extractSpokenFromOutbound(delta.entries);
      const outcome = flushBody.outcome;
      const status = outcome?.status ?? flushBody.status ?? "unknown";
      const error = outcome?.error ?? flushBody.error;
      // 只统计本拍新增、且本拍成功完成（排除 error / 超时拍残留调用）的工具调用
      const beatCalls = status !== "done" ? [] : parseToolCallLog(readNewJsonlText(ready.toolCalls ?? "", toolOffset).text);
      const beatToolSummary = status !== "done"
        ? { voicedCount: 0, hasExpressiveMedia: false }
        : summarizeBeatToolCalls(beatCalls);
      const toolSummary = formatBeatToolSummary(beatCalls);
      const statusLabel = status === "done" ? "完成" : (status === "error" ? "失败" : status);
      runs.push({
        beat,
        statusLabel,
        styleHint: undefined,
        spoken: parsedOut.spoken,
        spokeCount: parsedOut.spokeCount,
        topicBurstCounts: parsedOut.topicBurstCounts,
        reactedCount: parsedOut.reactedCount,
        voicedCount: beatToolSummary.voicedCount,
        hasExpressiveMedia: beatToolSummary.hasExpressiveMedia,
        ...(toolSummary ? { toolSummary } : {}),
        status,
        ...(error ? { error } : {}),
      });
      streamLog(formatBeatDoneLine({
        beatIndex: beat.index,
        totalBeats: beats.length,
        at: wallAt,
        statusLabel,
        elapsedMs: Date.now() - beatStartedAt,
        spoken: parsedOut.spoken,
        ...(toolSummary ? { toolSummary } : {}),
        ...(error ? { error } : {}),
      }));
      writeProgressSnapshot(args.progressFile, {
        persona: args.persona,
        phase: "running",
        completedBeats: runs.length,
        totalBeats: beats.length,
        spokeBeats: runs.filter(isSpokeBeatRun).length,
        errorBeats: runs.filter((r) => r.status === "error").length,
        updatedAt: Date.now(),
        ...(error ? { lastError: error } : {}),
      });
      if (isChatStyleSpokenBeatRun({ status })) {
        const peerTexts = beat.messages.map((m) => m.text);
        for (const text of validStyleTexts(parsedOut.spoken)) {
          evalSamples.push({
            at: wallAt,
            chars: [...text].length,
            singleParagraph: !/[\r\n]/.test(text),
            zeroPunct: !/[，。！？、；：,.!?;:…～~「」『』“”‘’（）()《》〈〉【】—\-]/u.test(text),
            ...(peerTexts.length > 0 ? { peerTexts } : {}),
            text,
          });
        }
      }
    }

    const chatRuns = runs.filter(isChatStyleBeatRun);
    const spokenChatRuns = chatRuns.filter(isChatStyleSpokenBeatRun);
    const roundSpokeCounts = spokenChatRuns.flatMap((r) =>
      r.topicBurstCounts && r.topicBurstCounts.length > 0
        ? r.topicBurstCounts
        : r.spokeCount > 0
          ? [r.spokeCount]
          : [],
    );
    const toolCalls = readToolCallLog(ready.toolCalls);
    // 分子分母同源：按成功闲聊拍（排除 router_worker）去重计数，保证 0 <= mediaRate <= 1；同时透传 totalBeats + spokeBeats 将开口率纳入红绿灯观测表
    const expressiveMediaCount = spokenChatRuns.filter((r) => r.hasExpressiveMedia).length;
    const spokeBeats = spokenChatRuns.filter(isSpokeBeatRun).length;
    const evalGroup = evaluateStyleGroup(evalSamples, profile ?? undefined, chatKey, args.persona, {
      roundSpokeCounts,
      totalBeats: chatRuns.length,
      spokeBeats,
      expressiveMediaCount,
    });
    const sbUsage = readSandboxUsageTotals(join(ready.sandbox, "var")).total;
    const fishLogPath = ready.sandbox ? join(ready.sandbox, "logs", "fish.log") : undefined;
    const modelsRaw = existsSync(MODELS_CONFIG_PATH) ? readFileSync(MODELS_CONFIG_PATH, "utf8") : "{}";
    const customPrices = args.prices ? readPricesOverride(resolve(args.prices)) : undefined;
    const modelsPrices = pricesFromModelsConfig(JSON.parse(modelsRaw));
    const usageSummary: ReplayUsageSummary | undefined =
      sbUsage.total > 0
        ? buildReplayUsageSummary({
            model: ready.mainModelId ?? "unknown",
            usage: sbUsage,
            calls: runs.length,
            beats: runs.length,
            usdRate: args.usdRate,
            custom: customPrices,
            modelsConfig: modelsPrices,
          })
        : undefined;

    const report = renderReplayReport({
      persona: args.persona,
      chatKey,
      profile,
      beats,
      runs,
      group: evalGroup,
      files,
      badLines,
      ...(windowMeta ? { windowMeta } : {}),
      usage: {
        summary: usageSummary,
        toolCalls,
        policyLabel: `default=${args.toolDefault} mock=[${args.mockTools.join(",")}] real=[${args.realTools.join(",")}]`,
      },
      fishLog: fishLogPath !== undefined && existsSync(fishLogPath) ? readFileSync(fishLogPath, "utf8") : undefined,
    });
    if (args.out) {
      mkdirSync(resolve(args.out, ".."), { recursive: true });
      writeFileSync(resolve(args.out), `${report}\n`, "utf8");
    }
    writeProgressSnapshot(args.progressFile, {
      persona: args.persona,
      phase: "done",
      completedBeats: runs.length,
      totalBeats: beats.length,
      spokeBeats: runs.filter(isSpokeBeatRun).length,
      errorBeats: runs.filter((r) => r.status === "error").length,
      updatedAt: Date.now(),
    });
    if (usageSummary) console.log(`[replay-chatlog] ${formatReplayUsage(usageSummary)}`);
    console.log(report);
    return 0;
  } catch (err) {
    writeProgressSnapshot(args.progressFile, {
      persona: args.persona,
      phase: "error",
      completedBeats: runs.length,
      totalBeats: beats.length,
      spokeBeats: runs.filter(isSpokeBeatRun).length,
      errorBeats: Math.max(1, runs.filter((r) => r.status === "error").length),
      updatedAt: Date.now(),
      lastError: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    if (proc) {
      await (signalStopPromise ?? stopLaunch(proc));
    }
    if (assetsDir) {
      try {
        rmSync(assetsDir, { recursive: true, force: true });
      } catch {
        // 清理临时媒体暂存失败不覆盖主结果
      }
    }
    console.log(`[replay-chatlog] 留痕现场：${sandboxDir}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let code = 1;
  try {
    code = await runChatlogReplayCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[replay-chatlog] 失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    process.exit(code);
  }
}
