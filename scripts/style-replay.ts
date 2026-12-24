/**
 * 离线灌真实群聊数据回放引擎（单跳群聊窗口 + 主模型 `[潜水]` 自判，纯 MemoryStorage，绝不碰 var/fish.db、绝不发 QQ）：
 *
 *   npm run style:replay -- --input <chatlog.jsonl | 目录> --persona <名> [--beats N] [--group <id>] [--gap-seconds N]
 *                                     [--exclude-from <昵称正则>] [--dry-run] [--out <report.md>] [--model <provider/model>]
 *                                     [--mock-all-tools|--no-mock-all-tools] [--usd-rate R] [--prices <path>]
 *
 * 把原话簿（var/chatlog/<day>/<chatKey>.jsonl）里的群友消息按短窗聚合成回放拍，逐拍用生产同款群聊窗口头
 * （`# QQ群聊（我：<人格>｜<状态>）`）+ `GroupPresenceTracker` + 自由拍 `[潜水]` 自判提示 + 本地 `style-hint`
 * 尾注拼装 user 消息直接提交给主鱼（单跳，无外置 planner），拦截 `emit` / `react` / `onSayCall` 统计发言率、
 * 潜水率（`[潜水]`）并输出 `evaluateStyleGroup` + `renderStyleEvalReport` 红绿灯汇总。
 *
 * 红线：
 *  - `--dry-run` 不调模型，只打印提取出的拍数、首尾拍样本与加载的观测目标；
 *  - 非 dry-run 严格加载本机 config/models.json + config/auth.json；
 *  - 纯内存 `openFish({ storage: new MemoryStorage() })`，`emit` / `react` 全部拦截为本地捕获；媒体 / 工作目录走临时目录；
 *  - 只读 chatlog，不写任何仓库文件（`--out` 报告除外），不打印任何 key。
 *  - 缺省 `--mock-all-tools`：对齐线上 15 工具面注册（哑协调器 + 哑截图服务 + 哑提醒任务），除 `say_*` / `react`（及有 `--media-root`
 *    时的 `look`）外全部工具返回贴近线上格式的假成功，零外网请求、零子代理；每拍读会话累计 usage 汇总 token 与等效费用。
 *    辅助内核（mock 层 / --model 校验 / 费用汇总）在 scripts/style-replay-mock.ts，此处只做 CLI 与主循环。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MemoryStorage, UsageDoc, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openFish, type Fish } from "../src/harness.ts";
import { createGroupPresenceTracker, formatGroupPresenceStatus } from "../src/channel/group-presence.ts";
import { appendHostTailLine, detectRhythmHints, detectStyleHint, renderRhythmHints, renderStyleHint } from "../src/egress/style-hint.ts";
import { loadPrompts, personaSignatureTokensOf, personaStyleProfileOf, type PersonaStyleProfile } from "../src/prompt/index.ts";
import { DEFAULT_PERSONA } from "../src/fish/types.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { addFishProvider, createFishModels } from "../src/model/models.ts";
import { loadFishModels, loadProviderConfig, modelSupportsImage, resolveThinking } from "../src/model/config.ts";
import { MODELS_CONFIG_PATH, PROMPT_ROOT } from "../src/paths.ts";
import { gifTagOf, imageTagOf } from "../src/channel/model-input.ts";
import { IMAGE_REF_PATTERN, planInlineImages } from "../src/qq/round-images.ts";
import {
  appendConditionalRoundHints,
  appendGroupSelfGateHint,
  applyGroupInjectionGuard,
  prependRoundTimeHint,
  renderOpenMessageList,
  renderOpenQuotedText,
} from "../src/qq/round-input.ts";
import { stripRoundImagesWithStatus } from "../src/round-image-strip.ts";
import { sumUsage } from "../src/records/usage.ts";
import {
  REPLAY_DEFAULT_USD_RATE,
  buildReplayUsageSummary,
  createReplayMockLayer,
  formatReplayUsage,
  renderReplayUsageSection,
  resolveReplayModelRef,
  type ReplayUsageSummary,
  summarizeReplayToolCalls,
  type ReplayToolCall,
} from "./style-replay-mock.ts";
import { pricesFromModelsConfig, readPricesOverride } from "./cost.ts";
import { evaluateStyleGroup, renderStyleEvalReport, type StyleEvalGroup, type StyleEvalSample } from "./style-eval.ts";

export const REPLAY_DEFAULT_BEATS = 15;
export const REPLAY_DEFAULT_GAP_SECONDS = 120;
export const REPLAY_DEFAULT_GROUP = "659976571";
export const REPLAY_DEFAULT_EXCLUDE = "大肥鱼|怀特|阿蓝|能工智人";
const STYLE_SAMPLE_MAX_CODEPOINTS = 200;

export interface ReplayArgs {
  readonly input: string;
  readonly persona: string;
  readonly beats: number;
  readonly group: string;
  readonly gapSeconds: number;
  readonly excludeFrom: string;
  readonly dryRun: boolean;
  readonly out?: string;
  readonly mediaRoot?: string;
  /** `--model <provider/model>`：覆盖 models.main（仅本次回放）。 */
  readonly model?: string;
  /** 缺省 true：全量工具假成功 mock。 */
  readonly mockAllTools: boolean;
  readonly usdRate: number;
  readonly prices?: string;
}

export class ReplayHelp extends Error {
  constructor() {
    super("help");
    this.name = "ReplayHelp";
  }
}

export function replayUsage(): string {
  return `用法：npm run style:replay -- --input <path> --persona <名> [选项]

必填：
  --input <path>          原话簿：单个 chatlog jsonl 文件，或含多个日文件 / 日目录的目录
  --persona <名>          回放人格（如 鲸鱼娘 / 爱莉希雅 / grok，须在 prompt/personas/ 下）

选项：
  --beats <N>             最多回放多少拍（缺省 ${REPLAY_DEFAULT_BEATS}）
  --group <id>            群号（缺省从文件名提取，再缺省 ${REPLAY_DEFAULT_GROUP}）
  --gap-seconds <N>       聚合成同一拍的时间间隔（缺省 ${REPLAY_DEFAULT_GAP_SECONDS}）
  --exclude-from <正则>   排除的群内 bot 昵称正则（逗号分隔；缺省 ${REPLAY_DEFAULT_EXCLUDE}）
  --dry-run               不调模型：只打印提取出的拍数、首尾拍样本与加载的观测目标
  --out <path>            写出完整 Markdown 报告
  --media-root <dir>      可选媒体根目录（含 inbound/* 时自动开启主鱼多模态直读）
  --model <provider/model> 覆盖本次回放的主模型（须在本机 config/models.json 的 providers 里，如 zai-coding-cn/glm-5.3-flash）
  --mock-all-tools        （缺省开启）对齐线上 15 工具面：除 say_* / react（及有 --media-root 时的 look）外全部工具返回
                          假成功，零外网请求、零子代理；报告附工具调用统计
  --no-mock-all-tools     关闭 mock（工具按现有依赖真实执行；未注入的能力仍在执行期拒绝）
  --usd-rate <R>          美元→人民币汇率（缺省 ${REPLAY_DEFAULT_USD_RATE}）
  --prices <path>         单价覆盖 JSON（scripts/cost.ts 同款：{ "<model>": { input, cacheRead, output, currency? } }）
  --help                  打印本说明

严格只读 chatlog；纯内存回放，绝不碰 var/fish.db、绝不发 QQ。
报告含：发言率 / 潜水率、红绿灯汇总、Token 与等效开支（input / cacheRead / output / 缓存命中率 / ¥$ / 每拍均价）、工具调用统计。`;
}

export function parseReplayArgs(args: readonly string[]): ReplayArgs {
  let input: string | undefined;
  let persona: string | undefined;
  let beats: number | undefined;
  let group: string | undefined;
  let gapSeconds: number | undefined;
  let excludeFrom: string | undefined;
  let dryRun = false;
  let out: string | undefined;
  let mediaRoot: string | undefined;
  let model: string | undefined;
  let mockAllTools = true;
  let usdRate: number | undefined;
  let prices: string | undefined;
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
      case "--group":
        group = takeValue();
        break;
      case "--gap-seconds": {
        const raw = Number(takeValue());
        if (!Number.isFinite(raw) || raw < 1 || raw > 86_400) throw new Error(`--gap-seconds 必须是 1..86400，收到：${raw}`);
        gapSeconds = raw;
        break;
      }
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
      case "--model":
        model = takeValue();
        break;
      case "--mock-all-tools":
        mockAllTools = true;
        break;
      case "--no-mock-all-tools":
        mockAllTools = false;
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
      case "--help":
      case "-h":
        throw new ReplayHelp();
      default:
        throw new Error(`不认识的参数：${arg}（--help 查看用法）`);
    }
  }
  if (input === undefined) throw new Error("缺少 --input（原话簿 jsonl 文件或目录）");
  if (persona === undefined) throw new Error("缺少 --persona（回放人格名，如 鲸鱼娘 / 爱莉希雅 / grok）");
  return {
    input,
    persona,
    beats: beats ?? REPLAY_DEFAULT_BEATS,
    group: group ?? REPLAY_DEFAULT_GROUP,
    gapSeconds: gapSeconds ?? REPLAY_DEFAULT_GAP_SECONDS,
    excludeFrom: excludeFrom ?? REPLAY_DEFAULT_EXCLUDE,
    dryRun,
    ...(out !== undefined ? { out } : {}),
    ...(mediaRoot !== undefined ? { mediaRoot } : {}),
    ...(model !== undefined ? { model } : {}),
    mockAllTools,
    usdRate: usdRate ?? REPLAY_DEFAULT_USD_RATE,
    ...(prices !== undefined ? { prices } : {}),
  };
}

// ───────────────────────── 原话簿读取与聚合 ─────────────────────────

/** 回放用的最小 chatlog 行形状（兼容 v1 / v2）。 */
export interface ReplayChatlogLine {
  readonly at: number;
  readonly chat: string;
  readonly from: string;
  readonly text: string;
  readonly kind: "in" | "out";
  readonly userId?: string;
  readonly nickname?: string;
  readonly msgId?: string;
  readonly quotedMsgId?: string;
  readonly senderRole?: "owner" | "admin" | "member";
  readonly senderTitle?: string;
  readonly eventAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 解析单行 JSONL 为回放行；形状不对返回 undefined（调用方计坏行）。 */
export function parseChatlogLine(line: string): ReplayChatlogLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.at !== "number" || typeof parsed.chat !== "string" || typeof parsed.text !== "string") return undefined;
  if (parsed.kind !== "in" && parsed.kind !== "out") return undefined;
  const rawEventAt =
    typeof parsed.eventAt === "number" && Number.isFinite(parsed.eventAt) && parsed.eventAt > 0
      ? (parsed.eventAt < 1e11 ? parsed.eventAt * 1000 : parsed.eventAt)
      : undefined;
  return {
    at: parsed.at,
    chat: parsed.chat,
    from: typeof parsed.from === "string" ? parsed.from : "",
    text: parsed.text,
    kind: parsed.kind,
    ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}),
    ...(typeof parsed.nickname === "string" ? { nickname: parsed.nickname } : {}),
    ...(parsed.msgId !== undefined ? { msgId: String(parsed.msgId) } : {}),
    ...(parsed.quotedMsgId !== undefined ? { quotedMsgId: String(parsed.quotedMsgId) } : {}),
    ...(parsed.role === "owner" || parsed.role === "admin" || parsed.role === "member" ? { senderRole: parsed.role } : {}),
    ...(typeof parsed.title === "string" ? { senderTitle: parsed.title } : {}),
    ...(rawEventAt !== undefined ? { eventAt: rawEventAt } : {}),
  };
}

/** 列出 input 下全部 jsonl 文件：单个文件直接返回；目录递归收集（日目录结构 `<dir>/<day>/*.jsonl`）并按路径排序。 */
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

/** 读入全部 chatlog 行（时间升序），坏行跳过并计数。 */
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

/** 从文件名提取群号（`qq_group_659976571.jsonl` / `659976571.jsonl`）；提取不到返回 undefined。 */
export function groupOfFileName(path: string): string | undefined {
  const stem = basename(path).replace(/\.jsonl$/i, "");
  const match = /(\d{5,})/.exec(stem);
  return match?.[1];
}

/** `qq:group:<id>`（已是完整 chatKey 则原样；带人格后缀先剥掉）。 */
export function chatKeyOfGroup(group: string): string {
  const base = group.includes("#") ? group.slice(0, group.indexOf("#")) : group;
  return /^\d+$/.test(base) ? `qq:group:${base}` : base;
}

export interface ReplayMessage {
  readonly messageId: string;
  readonly userId: string;
  readonly nickname: string;
  readonly text: string;
  readonly at: number;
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

export interface ReplayBeatOptions {
  readonly chatKey?: string;
  readonly excludeFrom?: RegExp;
  readonly gapMs: number;
  readonly maxBeats?: number;
  readonly skipMediaOnlyBeats?: boolean;
}

const MEDIA_PLACEHOLDER_RE = /\[(?:图片|动图|视频|语音|转发合集?|卡片|文件)[^\]]*\]/g;

function hasReadableText(text: string): boolean {
  return text.replace(MEDIA_PLACEHOLDER_RE, "").trim().length > 0;
}

/**
 * 把 chatlog 行聚合成回放拍：过滤 `/` 命令、非入站（`kind !== "in"`）、可选按群过滤、排除已知 bot 昵称，
 * 再把相隔 ≤ gapMs 的连续群友消息聚成一拍（超时或换了群即新拍）。
 */
export function buildReplayBeatsFromChatlog(lines: readonly ReplayChatlogLine[], options: ReplayBeatOptions): ReplayBeat[] {
  const gapMs = Math.max(1, options.gapMs);
  const exclude = options.excludeFrom;
  const skipMediaOnly = options.skipMediaOnlyBeats ?? true;
  const byMsgId = new Map<string, ReplayChatlogLine>();
  for (const line of lines) {
    if (line.msgId !== undefined && line.msgId.length > 0) byMsgId.set(line.msgId, line);
  }
  const inbound = lines.filter((line) => {
    if (line.kind !== "in") return false;
    if (options.chatKey !== undefined && line.chat !== options.chatKey) return false;
    const text = line.text.trim();
    if (text.length === 0 || text.startsWith("/")) return false;
    if (exclude !== undefined) {
      const name = line.nickname ?? line.from;
      if (name.length > 0 && exclude.test(name)) return false;
    }
    return true;
  });
  const beats: ReplayBeat[] = [];
  let current: ReplayMessage[] = [];
  let currentAt: number | undefined;
  let currentChat: string | undefined;
  const flush = (): void => {
    if (current.length === 0 || currentAt === undefined) return;
    if (!skipMediaOnly || current.some((m) => hasReadableText(m.text))) {
      beats.push({ index: beats.length + 1, at: currentAt, messages: current });
    }
    current = [];
    currentAt = undefined;
    currentChat = undefined;
  };
  for (const line of inbound) {
    if (currentAt !== undefined && (line.at - currentAt > gapMs || line.chat !== currentChat)) flush();
    if (currentAt === undefined) {
      currentAt = line.at;
      currentChat = line.chat;
    }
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
    current.push({
      messageId: line.msgId ?? `${line.at}-${userId}-${current.length}`,
      userId,
      nickname: nickname.length > 0 ? nickname : userId,
      text: line.text,
      at: line.at,
      ...(line.eventAt !== undefined ? { eventAt: line.eventAt } : {}),
      ...(line.senderRole !== undefined ? { senderRole: line.senderRole } : {}),
      ...(line.senderTitle !== undefined ? { senderTitle: line.senderTitle } : {}),
      ...(line.quotedMsgId !== undefined && line.quotedMsgId.length > 0 ? { replyIds: [line.quotedMsgId] } : {}),
      ...(quoted !== undefined ? { quoted } : {}),
    });
  }
  flush();
  return options.maxBeats !== undefined && beats.length > options.maxBeats ? beats.slice(-options.maxBeats) : beats;
}

/** 逗号分隔的正则片段 → 一个 RegExp（非法片段忽略）；全部非法返回 undefined。 */
export function excludeRegexOf(spec: string): RegExp | undefined {
  const parts = spec.split(/[,，]/).map((s) => s.trim()).filter((s) => s.length > 0);
  const valid: string[] = [];
  for (const part of parts) {
    try {
      new RegExp(part);
      valid.push(part);
    } catch {
      // 非法片段跳过
    }
  }
  return valid.length === 0 ? undefined : new RegExp(valid.join("|"));
}

// ───────────────────────── 回放 ─────────────────────────

export interface ReplayBeatRun {
  readonly beat: ReplayBeat;
  readonly statusLabel: string;
  readonly styleHint: string | undefined;
  readonly spoken: readonly string[];
  readonly spokeCount: number;
  readonly reactedCount: number;
  readonly silentTag: boolean;
  readonly status: string;
  readonly error?: string;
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

/** 判断助手自由拍文本是否为单跳自判静音标记 `[潜水]`。 */
export function isSilentReplyText(text: string): boolean {
  return text.trim() === "[潜水]";
}

/** 过滤出合法单行短文本（剔除 `[图片]` 与 `[表情包:...]` 占位符）。 */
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

/**
 * 回放轮收集器：捕获已入队出站（`say_words` / `say_voice` / `say_media` / `say_meme`）与 `react`。
 * `summary === undefined` 为 `resolveSayContext` 入口钩子，不计入 spokeCount；
 * 若本轮已通过 `onSayCall` 记账，则 `onEmit` 不重复计数。
 */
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

export function renderReplayReport(input: {
  readonly persona: string;
  readonly chatKey: string;
  readonly profile: PersonaStyleProfile | undefined;
  readonly beats: readonly ReplayBeat[];
  readonly runs: readonly ReplayBeatRun[];
  readonly group: StyleEvalGroup;
  readonly files: number;
  readonly badLines: number;
  /** 可选：Token 与等效开支 + 工具调用统计两节（缺省不渲染）。 */
  readonly usage?: {
    readonly summary: ReplayUsageSummary | undefined;
    readonly toolCalls: readonly ReplayToolCall[];
    readonly mockAllTools: boolean;
  };
}): string {
  const out: string[] = [];
  const { profile, runs } = input;
  const spokeRuns = runs.filter((r) => r.spokeCount > 0 || r.reactedCount > 0).length;
  const silentRuns = runs.length - spokeRuns;
  const silentTagRuns = runs.filter((r) => r.silentTag).length;
  out.push(`# 风格回放报告（单跳自判）：${input.persona} @ ${input.chatKey}`);
  out.push("");
  out.push(`- 原话簿文件 ${input.files} 个，坏行 ${input.badLines} 行；提取 ${input.beats.length} 拍，回放 ${runs.length} 拍`);
  out.push(`- 发言 ${spokeRuns} / ${runs.length}（${pct(spokeRuns, runs.length)}）｜潜水 ${silentRuns} / ${runs.length}（${pct(silentRuns, runs.length)}，显式 [潜水] ${silentTagRuns} 拍）`);
  if (profile) {
    const parts: string[] = [];
    if (profile.lengthP50 !== undefined) parts.push(`P50 ${profile.lengthP50} 字`);
    if (profile.longRatio !== undefined) parts.push(`>28 字 ${(profile.longRatio * 100).toFixed(0)}%`);
    if (profile.signatureRatio !== undefined) parts.push(`招牌词 ${(profile.signatureRatio * 100).toFixed(0)}%`);
    if (profile.signatureTokens.length > 0) parts.push(`（${profile.signatureTokens.join("、")}）`);
    out.push(`- 观测目标：${parts.join(" / ")}`);
  } else {
    out.push("- 观测目标：该人格 engage.md 未写观测指标");
  }
  out.push("");
  out.push("## 逐拍");
  out.push("");
  for (const run of runs) {
    const wallAt = run.beat.messages[run.beat.messages.length - 1]?.eventAt ?? run.beat.at;
    out.push(`### 拍 ${run.beat.index} · ${fmtTime(wallAt)}（${run.statusLabel}）`);
    for (const m of run.beat.messages.slice(0, 4)) out.push(`- ${m.nickname}：${firstSentence(m.text)}`);
    if (run.beat.messages.length > 4) out.push(`- …另有 ${run.beat.messages.length - 4} 条`);
    if (run.styleHint) out.push(`- 风格尾注：${run.styleHint}`);
    if (run.error) out.push(`- ⚠ 轮失败：${run.error}`);
    if (run.spoken.length === 0 && run.reactedCount > 0) out.push(`- 主鱼：贴表情 ×${run.reactedCount}（${run.status}）`);
    else if (run.spoken.length === 0 && run.spokeCount > 0) out.push(`- 主鱼：非文字消息 ×${run.spokeCount}（${run.status}）`);
    else if (run.spoken.length === 0) out.push(`- 主鱼：${run.silentTag ? "[潜水]" : "沉默"}（${run.status}）`);
    else for (const text of run.spoken) out.push(`- 主鱼（${[...text].length} 字）：${firstSentence(text, 120)}`);
    out.push("");
  }
  if (input.usage) {
    out.push(renderReplayUsageSection(input.usage));
    out.push("");
  }
  out.push("## 红绿灯汇总");
  out.push("");
  out.push("```");
  out.push(renderStyleEvalReport({
    window: { fromDay: "-", toDay: "-", days: 0 },
    chatlogDir: "(replay)",
    warnings: [],
    groups: [input.group],
  }).split("\n").slice(2).join("\n"));
  out.push("```");
  return out.join("\n");
}

function assistantTextOf(entry: unknown): string {
  const model = (entry as { model?: unknown } | undefined)?.model;
  if (!Array.isArray(model)) return "";
  const chunks: string[] = [];
  for (const msg of model) {
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string") chunks.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") chunks.push(block.text);
      }
    }
  }
  return chunks.join("\n").trim();
}

async function runReplay(args: ReplayArgs): Promise<number> {
  const chatKey = chatKeyOfGroup(args.group);
  // --model 先于一切重活校验（非 dry-run）：provider / model 不在本机 config/models.json 直接列出可用项
  const modelsFileRaw: unknown = args.dryRun || args.model === undefined || !existsSync(MODELS_CONFIG_PATH)
    ? undefined
    : JSON.parse(readFileSync(MODELS_CONFIG_PATH, "utf8"));
  const modelRef = args.model !== undefined && modelsFileRaw !== undefined ? resolveReplayModelRef(modelsFileRaw, args.model) : undefined;
  const { lines, files, badLines } = loadChatlogLines(args.input);
  const exclude = excludeRegexOf(args.excludeFrom);
  const beats = buildReplayBeatsFromChatlog(lines, {
    chatKey,
    excludeFrom: exclude,
    gapMs: args.gapSeconds * 1000,
    maxBeats: args.beats,
    skipMediaOnlyBeats: args.mediaRoot === undefined,
  });
  const prompts = loadPrompts(PROMPT_ROOT);
  const profile = personaStyleProfileOf(prompts, args.persona);
  const personaNames = ["默认", ...Object.keys(prompts.personas)];
  if (!personaNames.includes(args.persona)) {
    throw new Error(`--persona 「${args.persona}」未登记（可选：${personaNames.join(" / ")}）`);
  }
  console.log(`== 风格回放（单跳自判）：${args.persona} @ ${chatKey}`);
  console.log(`   原话簿 ${files} 个文件 / 坏行 ${badLines}；过滤后提取 ${beats.length} 拍（gap ≤ ${args.gapSeconds}s，排除 /${args.excludeFrom}/）`);
  if (profile) {
    const extras = [
      profile.lengthP50 !== undefined ? `P50 ${profile.lengthP50} 字` : "",
      profile.longRatio !== undefined ? `>28 字 ${(profile.longRatio * 100).toFixed(0)}%` : "",
      profile.tinyRatio !== undefined ? `极短词 ${(profile.tinyRatio * 100).toFixed(0)}%` : "",
      profile.shortRatio !== undefined ? `极短 ${(profile.shortRatio * 100).toFixed(0)}%` : "",
      profile.multiMsgRatio !== undefined ? `多条 ${(profile.multiMsgRatio * 100).toFixed(0)}%` : "",
      profile.rhetoricRatio !== undefined ? `修辞≤${(profile.rhetoricRatio * 100).toFixed(0)}%` : "",
      profile.metaphorRatio !== undefined ? `比喻≤${(profile.metaphorRatio * 100).toFixed(0)}%` : "",
      profile.signatureRatio !== undefined ? `招牌词 ${(profile.signatureRatio * 100).toFixed(0)}%` : "",
      profile.signatureTokens.length > 0 ? `（${profile.signatureTokens.join("、")}）` : "",
    ].filter(Boolean);
    console.log(`   观测目标：${extras.join(" · ")}`);
  } else {
    console.log("   观测目标：该人格 engage.md 未写观测指标");
  }
  if (beats.length === 0) throw new Error("过滤后没有任何可回放的群友消息拍（检查 --group / --exclude-from / 原话簿内容）");

  if (args.dryRun) {
    const show = (beat: ReplayBeat): void => {
      const wallAt = beat.messages[beat.messages.length - 1]?.eventAt ?? beat.at;
      console.log(`   拍 ${beat.index} @ ${fmtTime(wallAt)}（${beat.messages.length} 条）`);
      for (const m of beat.messages.slice(0, 3)) console.log(`     ${m.nickname}：${firstSentence(m.text)}`);
    };
    console.log("   --dry-run：首拍样本");
    show(beats[0]!);
    console.log("   --dry-run：末拍样本");
    show(beats[beats.length - 1]!);
    console.log(`   --dry-run：将回放 ${Math.min(args.beats, beats.length)} 拍（不调模型）`);
    return 0;
  }

  if (!existsSync(MODELS_CONFIG_PATH)) throw new Error(`缺少 ${MODELS_CONFIG_PATH}（非 dry-run 回放需要本机生产配置）`);
  const selection = loadFishModels({ modelsPath: MODELS_CONFIG_PATH });
  if (args.model !== undefined) {
    // --model：只换主模型（vision / drawer / browser 仍按本机配置）
    if (modelsFileRaw === undefined) throw new Error(`缺少 ${MODELS_CONFIG_PATH}：--model 需要本机生产配置`);
    const ref = modelRef ?? resolveReplayModelRef(modelsFileRaw, args.model);
    selection.main = loadProviderConfig(ref.provider, { modelsPath: MODELS_CONFIG_PATH, modelId: ref.model });
  }
  const pricingConfig = modelsFileRaw ?? JSON.parse(readFileSync(MODELS_CONFIG_PATH, "utf8"));
  const fishConfig = loadFishConfig().config;
  const mock = createReplayMockLayer({ mockAllTools: args.mockAllTools, keepRealLook: args.mediaRoot !== undefined });
  const usageRows: { beatIndex: number; calls: number; usage: ReturnType<typeof sumUsage> }[] = [];

  const models = createFishModels(selection.main);
  for (const cfg of [selection.vision, selection.visionFallback, selection.drawer, selection.browser]) {
    if (cfg === undefined) continue;
    addFishProvider(models, cfg);
  }

  const work = mkdtempSync(join(tmpdir(), "yg-style-replay-"));
  const mediaRoot = args.mediaRoot !== undefined ? resolve(args.mediaRoot) : join(work, "media");
  const workspaceRoot = join(work, "ws");
  if (args.mediaRoot === undefined) mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const inlineVision = args.mediaRoot !== undefined && modelSupportsImage(selection.main);
  const master = process.env.MASTER_QQ ?? "0";
  let replayNow = beats[0]!.at;
  let currentTrigger: { messageId: string; userId: string; quoteIds?: Set<string> } | undefined;
  const roundCollector = createReplayRoundCollector();
  const presenceTracker = createGroupPresenceTracker();
  let conv!: Conversation;
  let fish!: Fish;

  try {
    fish = await openFish({
      storage: new MemoryStorage(),
      models,
      model: { provider: selection.main.providerId, modelId: selection.main.modelId },
      thinkingLevel: resolveThinking(fishConfig.thinking, selection.main),
      modelForChat: () => ({
        model: { provider: selection.main.providerId, modelId: selection.main.modelId },
        thinkingLevel: resolveThinking(fishConfig.thinking, selection.main),
      }),
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      master,
      chatKeyOf: () => (args.persona === DEFAULT_PERSONA ? chatKey : `${chatKey}#${args.persona}`),
      triggerOf: () => ({
        messageId: currentTrigger?.messageId,
        mentionsBot: false,
        kind: "ambient",
        userId: currentTrigger?.userId,
        ...(currentTrigger?.quoteIds ? { quoteIds: currentTrigger.quoteIds } : {}),
      }),
      engagementOf: () => "free",
      uncensoredModels: () => [],
      gifAutoCollect: () => false,
      // 线上 15 工具面的注册前提（哑实现；mock 开启时工具调用在 wrapToolExecute 层即被拦截）
      asyncJobCoordinator: mock.asyncJobCoordinator,
      asyncJobs: mock.asyncJobs,
      renderQqScreenshot: mock.renderQqScreenshot,
      reminderTask: mock.reminderTask,
      wrapToolExecute: mock.wrapToolExecute,
      inlineVisionOn: () => inlineVision,
      groupMembersOf: async () => {
        const seen = new Map<string, string>();
        for (const beat of beats) for (const m of beat.messages) seen.set(m.userId, m.nickname);
        return [...seen].map(([userId, nickname]) => ({ userId, nickname }));
      },
      onSayCall: (_round, summary) => {
        roundCollector.onSayCall(summary);
      },
      emit: async (_convId, payload: OutboundPayload) => {
        roundCollector.onEmit(payload);
      },
      react: async (_convId, emoji) => {
        roundCollector.onReact(String(emoji));
      },
      now: () => replayNow,
    });
    conv = await fish.group(chatKey, undefined, args.persona);
    if (args.mockAllTools) console.log("[回放] 工具 mock 全开：除 say_* / react 外全部假成功，零外网请求、零子代理");

    const evalSamples: StyleEvalSample[] = [];
    const roundSpokeCounts: number[] = [];
    const ledger: { at: number; text: string }[] = [];
    const runs: ReplayBeatRun[] = [];
    const messages = fish.prompts.messages;
    const allow = personaSignatureTokensOf(fish.prompts, args.persona);

    for (let beatPos = 0; beatPos < beats.length; beatPos++) {
      const beat = beats[beatPos]!;
      const roundWallAt = beat.messages[beat.messages.length - 1]!.eventAt ?? beat.at;
      replayNow = roundWallAt;
      const items = beat.messages.map((m) => ({
        messageId: m.messageId,
        userId: m.userId,
        nickname: m.nickname,
        text: m.text,
        at: m.at,
        wallAt: m.eventAt ?? m.at,
        ...(m.senderRole !== undefined ? { senderRole: m.senderRole } : {}),
        ...(m.senderTitle !== undefined ? { senderTitle: m.senderTitle } : {}),
        ...(m.replyIds !== undefined ? { replyIds: m.replyIds } : {}),
        ...(m.quoted !== undefined ? { quoted: m.quoted } : {}),
      }));
      const statusLabel = formatGroupPresenceStatus(presenceTracker.snapshot(chatKey));
      console.log(`[拍 ${beatPos + 1}/${beats.length}] ${fmtTime(roundWallAt)} (${statusLabel}) ${beat.messages.slice(0, 2).map((m) => `${m.nickname}: ${firstSentence(m.text, 30)}`).join(" / ")}${beat.messages.length > 2 ? " …" : ""}`);

      const hint = detectStyleHint(ledger, beat.at, { allowSignatureTokens: allow });
      const styleLine = hint ? renderStyleHint(hint, messages) : undefined;
      const rhythmLines = renderRhythmHints(detectRhythmHints(ledger, beat.at, {
        allowSignatureTokens: allow,
        ...(profile ? {
          targets: {
            tinyRatio: profile.tinyRatio,
            shortRatio: profile.shortRatio,
            multiMsgRatio: profile.multiMsgRatio,
          },
        } : {}),
      }), messages);
      const tailHeader = messages["engage_policy_header"] ?? "";
      let styleTail = appendHostTailLine(undefined, styleLine, tailHeader);
      for (const line of rhythmLines) styleTail = appendHostTailLine(styleTail, line, tailHeader);
      const peerTexts = items.map((m) => m.text);

      currentTrigger = {
        messageId: beat.messages[beat.messages.length - 1]!.messageId,
        userId: beat.messages[beat.messages.length - 1]!.userId,
        quoteIds: new Set(items.map((m) => m.messageId).filter((id): id is string => typeof id === "string" && id.length > 0)),
      };
      const refs: string[] = [];
      const seenRefs = new Set<string>();
      const pushRef = (ref: string): void => {
        if (ref && !seenRefs.has(ref)) {
          seenRefs.add(ref);
          refs.push(ref);
        }
      };
      if (inlineVision) {
        for (const item of items) {
          for (const match of item.text.matchAll(IMAGE_REF_PATTERN)) pushRef(match[1] ?? "");
          for (const ref of item.quoted?.images ?? []) pushRef(ref);
        }
      }
      const imagePlan = inlineVision && refs.length > 0
        ? await planInlineImages(refs, mediaRoot, true, messages, undefined, undefined, { maxImages: 3, maxGifFrames: 2 })
        : undefined;
      const renderItems = imagePlan
        ? items.map((item) => {
            let text = item.text;
            for (const [ref, n] of imagePlan.numbers) {
              const frames = imagePlan.gifFrames.get(ref);
              const tag = frames !== undefined ? gifTagOf(n, ref, frames, messages) : imageTagOf(n, ref, messages);
              text = text.split(`[图片 ${ref}]`).join(tag);
            }
            return { ...item, text };
          })
        : items;
      const list = renderOpenMessageList(
        renderItems.map((m) => ({
          messageId: m.messageId,
          userId: m.userId,
          nickname: m.nickname,
          text: m.text,
          at: m.wallAt,
          ...(m.senderRole !== undefined ? { senderRole: m.senderRole } : {}),
          ...(m.senderTitle !== undefined ? { senderTitle: m.senderTitle } : {}),
          ...(m.replyIds !== undefined ? { replyIds: m.replyIds } : {}),
          ...(m.quoted !== undefined ? { quoted: m.quoted } : {}),
        })),
        messages,
        (userId) => userId === master,
        () => false,
        { referenceNow: roundWallAt, groupWindow: { persona: args.persona, status: statusLabel } },
      );
      const quotedSection = renderOpenQuotedText(items, messages, imagePlan?.numbers ?? new Map(), imagePlan?.gifFrames ?? new Map());
      const sections = [list];
      if (quotedSection.length > 0) sections.push(quotedSection);
      if (imagePlan && imagePlan.tags.length > 0) sections.push(imagePlan.tags.join("\n"));
      if (styleTail) sections.push(styleTail);
      let content = appendConditionalRoundHints(prependRoundTimeHint(sections.join("\n\n"), messages, roundWallAt), {
        messages,
        hasInlineImages: (imagePlan?.blocks.length ?? 0) > 0,
        hasVideoAttachments: false,
        hasGifAutoCollect: false,
      });
      content = appendGroupSelfGateHint(content, messages);
      content = applyGroupInjectionGuard(content, { messages, persona: args.persona });
      if (styleLine) console.log(`  风格尾注: ${styleLine}`);
      for (const line of rhythmLines) console.log(`  节奏尾注: ${line}`);

      roundCollector.reset();
      mock.setBeat(beatPos);
      let status = "done";
      let error: string | undefined;
      let silentTag = false;
      const placedIds: EntryId[] = [];
      const submitContent = imagePlan && imagePlan.blocks.length > 0
        ? [{ type: "text" as const, text: content }, ...imagePlan.blocks.map((bl) => ({ type: "image" as const, data: bl.data, mimeType: bl.mimeType }))]
        : content;
      const beforeView = await conv.context(BACKGROUND_CONTEXT);
      const beforeCount = beforeView.entries.length;
      try {
        const sub = await conv.submit({ type: "input", content: submitContent }, BACKGROUND_CONTEXT);
        const settled = await sub.wait(BACKGROUND_CONTEXT);
        if (imagePlan && imagePlan.blocks.length > 0 && settled.entry !== undefined) {
          placedIds.push(settled.entry);
        }
        await fish.drain();
        status = settled.status;
        if (settled.status !== "done") error = `submission ${settled.status}`;
      } catch (err) {
        status = "error";
        error = err instanceof Error ? err.message : String(err);
      } finally {
        if (placedIds.length > 0) {
          await stripRoundImagesWithStatus(conv, placedIds, BACKGROUND_CONTEXT).catch(() => {});
        }
      }
      const { spokeCount: roundSpokeCount, reactedCount, spokenTexts: spoken } = roundCollector.drain();
      const afterView = await conv.context(BACKGROUND_CONTEXT);
      const assistantCalls = afterView.entries.slice(beforeCount).filter((e) => e.kind === "pi.assistant").length;
      if (status === "done" && assistantCalls > 0) {
        // 每拍读会话累计 usage（与 src/app/rounds.ts 同源：harness.snapshot(UsageDoc) → sumUsage）
        const spent = sumUsage(await fish.harness.snapshot(UsageDoc, conv.id, BACKGROUND_CONTEXT));
        usageRows.push({ beatIndex: beatPos, calls: assistantCalls, usage: spent });
      }
      if (roundSpokeCount === 0 && reactedCount === 0) {
        const lastAssistant = [...afterView.entries.slice(beforeCount)].reverse().find((e) => e.kind === "pi.assistant");
        silentTag = isSilentReplyText(assistantTextOf(lastAssistant));
      }
      if (status === "done") {
        presenceTracker.recordOutcome(chatKey, roundSpokeCount > 0 || reactedCount > 0);
      }
      if (roundSpokeCount > 0) roundSpokeCounts.push(roundSpokeCount);
      for (const text of spoken) {
        if (!NON_TEXT_PLACEHOLDER_RE.test(text.trim())) ledger.push({ at: beat.at, text });
      }
      for (const t of validStyleTexts(spoken)) {
        evalSamples.push({
          at: beat.at,
          chars: [...t].length,
          singleParagraph: !/[\r\n]/.test(t),
          zeroPunct: !/[，。！？、；：,.!?;:…～~「」『』“”‘’（）()《》〈〉【】—\-]/u.test(t),
          ...(peerTexts.length > 0 ? { peerTexts } : {}),
          text: t,
        });
      }
      if (roundSpokeCount === 0 && reactedCount === 0) {
        console.log(`  主鱼: ${silentTag ? "[潜水]" : "沉默"}（${status}${error ? ` · ${firstSentence(error, 80)}` : ""}）`);
      } else if (spoken.length === 0 && reactedCount > 0) {
        console.log(`  主鱼: 贴表情 ×${reactedCount}`);
      } else if (spoken.length === 0) {
        console.log(`  主鱼: 非文字消息 ${roundSpokeCount} 条`);
      } else {
        for (const text of spoken) console.log(`  主鱼(${[...text].length} 字): ${firstSentence(text, 100)}`);
      }
      runs.push({
        beat,
        statusLabel,
        styleHint: styleLine,
        spoken,
        spokeCount: roundSpokeCount,
        reactedCount,
        silentTag,
        status,
        ...(error ? { error } : {}),
      });
    }

    const spokeRuns = runs.filter((r) => r.spokeCount > 0 || r.reactedCount > 0).length;
    const silentRuns = runs.length - spokeRuns;
    const silentTagRuns = runs.filter((r) => r.silentTag).length;
    console.log("");
    console.log(`发言率：${spokeRuns}/${runs.length}（${pct(spokeRuns, runs.length)}）｜潜水率：${silentRuns}/${runs.length}（${pct(silentRuns, runs.length)}，显式 [潜水] ${silentTagRuns}）`);
    const lastUsage = usageRows.length > 0 ? usageRows[usageRows.length - 1]!.usage : undefined;
    const usageSummary = lastUsage === undefined ? undefined : buildReplayUsageSummary({
      model: selection.main.modelId,
      usage: lastUsage,
      calls: usageRows.reduce((n, r) => n + r.calls, 0),
      beats: usageRows.length,
      usdRate: args.usdRate,
      custom: args.prices !== undefined ? readPricesOverride(args.prices) : undefined,
      modelsConfig: pricesFromModelsConfig(pricingConfig),
    });
    console.log("");
    console.log("Token 与等效开支：");
    console.log(`  ${usageSummary === undefined ? "未采集到会话 usage（无成功拍）" : formatReplayUsage(usageSummary)}`);
    console.log("工具调用统计：");
    for (const row of summarizeReplayToolCalls(mock.calls)) {
      console.log(`  ${row.name}：${row.calls} 次（mocked ${row.mocked} / 真实 ${row.calls - row.mocked}）`);
    }
    if (mock.calls.length === 0) console.log("  （本次回放主鱼未调用任何工具）");
    const group = evaluateStyleGroup(evalSamples, profile, chatKey, args.persona, { roundSpokeCounts });
    console.log(renderStyleEvalReport({
      window: { fromDay: fmtTime(beats[0]!.at).slice(0, 10), toDay: fmtTime(beats[beats.length - 1]!.at).slice(0, 10), days: 1 },
      chatlogDir: args.input,
      warnings: [],
      groups: [group],
    }));
    const summary = renderReplayReport({
      persona: args.persona, chatKey, profile, beats, runs, group, files, badLines,
      usage: { summary: usageSummary, toolCalls: mock.calls, mockAllTools: args.mockAllTools },
    });
    if (args.out) {
      writeFileSync(args.out, summary, { mode: 0o644 });
      console.log(`\n报告已写入 ${args.out}`);
    }
    return 0;
  } finally {
    try {
      await fish?.close();
    } catch {
      // 关闭失败不影响结果
    }
    rmSync(work, { recursive: true, force: true });
  }
}

function main(argv: readonly string[]): Promise<number> {
  let args: ReplayArgs;
  try {
    args = parseReplayArgs(argv);
  } catch (error) {
    if (error instanceof ReplayHelp) {
      console.log(replayUsage());
      return Promise.resolve(0);
    }
    console.error(error instanceof Error ? error.message : String(error));
    return Promise.resolve(2);
  }
  return runReplay(args).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)));
}
