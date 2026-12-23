/**
 * 离线灌真实群聊数据回放引擎（纯 MemoryStorage，绝不碰 var/fish.db、绝不发 QQ）：
 *
 *   npm run style:replay -- --input <chatlog.jsonl | 目录> --persona <名> [--beats N] [--group <id>] [--gap-seconds N]
 *                                     [--exclude-from <昵称正则>] [--dry-run] [--out <report.md>]
 *
 * 把原话簿（var/chatlog/<day>/<chatKey>.jsonl）里的群友消息按短窗聚合成回放拍，逐拍跑**真实**的
 * `createEngagePolicyMiddleware`（models.planner 候选链 + 人格 engage.md + 量化资产）→ allow 时把
 * `[群聊旁听状态]` + 事前风格尾注拼进标准群聊 user 消息提交给主鱼（本机 config/models.json + fish.config.json 同生产配置）
 * → 拦截 `emit` 捕获 `say_words` 出站文本回灌 `engagePolicy.onRoundFinished`，让滑窗与偏差闭环真实运转起来，
 * 最后输出同款红绿灯评分汇总（实测 vs 该人格 engage.md 目标）。
 *
 * 红线：
 *  - `--dry-run` 不调模型，只打印提取出的拍数、首尾拍样本与加载的量化目标；
 *  - 非 dry-run 严格加载本机 config/models.json + config/auth.json，`models.planner` 缺省清晰报错退出，绝不偷跑 main；
 *  - 纯内存 `openFish({ storage: new MemoryStorage() })`，`emit` / `react` 全部拦截为本地捕获；媒体 / 工作目录走临时目录；
 *  - 只读 chatlog，不写任何仓库文件（`--out` 报告除外），不打印任何 key。
 *
 * 纯辅助函数（`parseReplayArgs` / `loadChatlogLines` / `buildReplayBeatsFromChatlog` / `groupOfChatKey`）全部导出供单测。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MemoryStorage, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openFish, type Fish } from "../src/harness.ts";
import { createEngagePolicyMiddleware } from "../src/engage-policy/index.ts";
import { computeStyleDrift } from "../src/engage-policy/style-drift.ts";
import { STYLE_SAMPLE_MAX_CODEPOINTS, STYLE_WINDOW_KEEP } from "../src/engage-policy/social-state.ts";
import type { EngagePolicyDecision, EngageReplyMove, PolicyChatMessage, StyleSample } from "../src/engage-policy/index.ts";
import { detectStyleHint, renderStyleHint } from "../src/egress/style-hint.ts";
import type { BeatEgressEnvelope, StyleGateCode } from "../src/egress/style-envelope.ts";
import { appendGuidanceLine } from "../src/engage-policy/guidance.ts";
import { loadPrompts, personaEngageOf, personaExamplesOf, personaStyleProfileOf, type PersonaStyleProfile } from "../src/prompt/index.ts";
import { DEFAULT_PERSONA } from "../src/fish/types.ts";
import { loadFishConfig } from "../src/fish-config.ts";
import { addFishProvider, assertModelExists, createFishModels } from "../src/model/models.ts";
import { loadFishModels, modelSupportsImage, resolvePlannerModelChain, resolveThinking } from "../src/model/config.ts";
import { AGENTS_ROOT, MODELS_CONFIG_PATH, PROMPT_ROOT } from "../src/paths.ts";
import { gifTagOf, imageTagOf } from "../src/channel/model-input.ts";
import { IMAGE_REF_PATTERN, planInlineImages } from "../src/qq/round-images.ts";
import { applyGroupInjectionGuard, appendConditionalRoundHints, prependRoundTimeHint, renderOpenMessageList, renderOpenQuotedText } from "../src/qq/round-input.ts";
import { stripRoundImagesWithStatus } from "../src/round-image-strip.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import { evaluateStyleGroup, renderStyleEvalReport, type StyleEvalGroup, type StyleEvalSample } from "./style-eval.ts";

export const REPLAY_DEFAULT_BEATS = 15;
export const REPLAY_DEFAULT_GAP_SECONDS = 120;
export const REPLAY_DEFAULT_GROUP = "659976571";
export const REPLAY_DEFAULT_EXCLUDE = "大肥鱼|怀特|阿蓝|能工智人";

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
  --dry-run               不调模型：只打印提取出的拍数、首尾拍样本与加载的量化目标
  --out <path>            写出完整 Markdown 报告
  --media-root <dir>      可选媒体根目录（含 inbound/* 时自动开启裁判与主鱼多模态直读）
  --help                  打印本说明

严格只读 chatlog；纯内存回放，绝不碰 var/fish.db、绝不发 QQ。`;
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
  /** 被引用消息的 ID（原话簿 v2 `quotedMsgId`）。 */
  readonly quotedMsgId?: string;
  /** 发送者群内身份（原话簿 v2 `role`）。 */
  readonly senderRole?: "owner" | "admin" | "member";
  /** 发送者群专属头衔（原话簿 v2 `title`）。 */
  readonly senderTitle?: string;
  /** 消息原始墙钟发送时间（原话簿 v2 `eventAt`；跨天抽样重排 `at` 时保留真实早晚时段）。 */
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
  readonly quoted?: {
    readonly messageId: string;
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
  /** 是否跳过整拍只有图片/动图/转发等媒体占位符、无文字内容的拍（离线回放无图文件时缺省 true）。 */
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
          messageId: line.quotedMsgId!,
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

interface BeatRun {
  readonly beat: ReplayBeat;
  readonly decision: EngagePolicyDecision;
  readonly driftActive: boolean;
  readonly styleHint: string | undefined;
  readonly spoken: readonly string[];
  readonly spokeCount?: number;
  readonly status: string;
  readonly error?: string;
  readonly gateRejections?: readonly { readonly code: StyleGateCode; readonly text: string }[];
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

/** 过滤出合法单行短文本（与 SocialStateTracker 同口径，剔除 `[图片]` 与 `[表情包:...]` 占位符）。 */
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

/** 与 SocialStateTracker.styleSampleOf 同口径的按轮样本提取：≥2 条有效文本附带 messageChars。 */
export function buildReplayStyleSample(
  at: number,
  texts: readonly string[],
  move: EngageReplyMove | undefined,
): StyleSample | undefined {
  const valid = validStyleTexts(texts);
  if (valid.length === 0) return undefined;
  const first = valid[0]!;
  return {
    at,
    chars: [...first].length,
    ...(move !== undefined ? { move } : {}),
    text: first,
    ...(valid.length > 1 ? { messageChars: valid.map((t) => [...t].length), messageTexts: valid } : {}),
  };
}

/**
 * 回放轮收集器：与线上 `rounds.ts` 的 `onSayCall(round, summary)` 同口径捕获已入队出站
 * （包含 `say_voice` 台词、`say_words` 文本与 `say_media`/`say_meme` 占位符）；
 * `summary === undefined` 为 `resolveSayContext` 入口钩子（被拒亦触发），不计入 spokeCount。
 * 保留 `onEmit(payload)` 供未接 `onSayCall` 的场景兜底；若本轮已通过 `onSayCall` 记账，则不重复计数。
 */
export function createReplayRoundCollector() {
  let spokeCount = 0;
  let sawSayCall = false;
  const spokenTexts: string[] = [];
  const gateRejections: { code: StyleGateCode; text: string }[] = [];
  return {
    onSayCall(summary?: string): void {
      if (typeof summary !== "string" || summary.length === 0) return;
      sawSayCall = true;
      spokeCount += 1;
      spokenTexts.push(summary);
    },
    onStyleGateRejected(event: { readonly code: StyleGateCode; readonly text: string }): void {
      gateRejections.push({ code: event.code, text: event.text });
    },
    onEmit(payload: Pick<OutboundPayload, "items">): void {
      if (sawSayCall) return;
      spokeCount += 1;
      for (const item of payload.items) spokenTexts.push(item);
    },
    reset(): void {
      spokeCount = 0;
      sawSayCall = false;
      spokenTexts.length = 0;
      gateRejections.length = 0;
    },
    drain(): {
      readonly spokeCount: number;
      readonly spokenTexts: string[];
      readonly gateRejections: readonly { readonly code: StyleGateCode; readonly text: string }[];
    } {
      const result = { spokeCount, spokenTexts: [...spokenTexts], gateRejections: [...gateRejections] };
      spokeCount = 0;
      sawSayCall = false;
      spokenTexts.length = 0;
      gateRejections.length = 0;
      return result;
    },
  };
}

export function renderReplayReport(input: {
  readonly persona: string;
  readonly chatKey: string;
  readonly profile: PersonaStyleProfile | undefined;
  readonly beats: readonly ReplayBeat[];
  readonly runs: readonly BeatRun[];
  readonly group: StyleEvalGroup;
  readonly files: number;
  readonly badLines: number;
}): string {
  const out: string[] = [];
  const { profile } = input;
  out.push(`# 风格回放报告：${input.persona} @ ${input.chatKey}`);
  out.push("");
  out.push(`- 原话簿文件 ${input.files} 个，坏行 ${input.badLines} 行；提取 ${input.beats.length} 拍，回放 ${input.runs.length} 拍`);
  if (profile) {
    const m = profile.moves;
    out.push(`- 量化目标：P50 ${profile.lengthP50} 字 / >28 字 ${(profile.longRatio * 100).toFixed(0)}% / riff ${(m.riff * 100).toFixed(0)}% / 招牌词 ${(profile.signatureRatio * 100).toFixed(0)}%${profile.signatureTokens.length > 0 ? `（${profile.signatureTokens.join("、")}）` : ""}`);
  } else {
    out.push("- 量化目标：该人格 engage.md 没写 frontmatter（回放只跑裁判，不触发偏差闭环）");
  }
  out.push("");
  out.push("## 逐拍");
  out.push("");
  for (const run of input.runs) {
    const d = run.decision;
    const wallAt = run.beat.messages[run.beat.messages.length - 1]?.eventAt ?? run.beat.at;
    const head = `### 拍 ${run.beat.index} · ${fmtTime(wallAt)}`;
    out.push(head);
    for (const m of run.beat.messages.slice(0, 4)) out.push(`- ${m.nickname}：${firstSentence(m.text)}`);
    if (run.beat.messages.length > 4) out.push(`- …另有 ${run.beat.messages.length - 4} 条`);
    const drift = run.driftActive ? "（偏差闭环命中）" : "";
    const slotPart = ` · slot=${d.scheduledSlot ?? "—"}`;
    const allowedPart = d.allowedMoves ? ` · allowed=[${d.allowedMoves.join(",")}]` : "";
    const gatePart = run.gateRejections && run.gateRejections.length > 0
      ? ` · gateRetry=${run.gateRejections.map((r) => r.code).join(",")}`
      : "";
    out.push(`- Planner：${d.action} / ${d.mode} · move=${d.move ?? "—"}${slotPart}${allowedPart}${gatePart} · angle=${d.angle ? `「${d.angle}」` : "—"}${drift}`);
    if (d.guidance) out.push("- 旁听状态：`" + d.guidance.replace(/\n/g, " ⏎ ") + "`");
    if (run.styleHint) out.push(`- 风格尾注：${run.styleHint}`);
    if (run.error) out.push(`- ⚠ 轮失败：${run.error}`);
    if (run.spoken.length === 0 && (run.spokeCount ?? 0) > 0) out.push(`- 主鱼：非文字消息 ×${run.spokeCount}（${run.status}）`);
    else if (run.spoken.length === 0) out.push(`- 主鱼：沉默（${run.status}）`);
    else for (const text of run.spoken) out.push(`- 主鱼（${[...text].length} 字）：${firstSentence(text, 120)}`);
    out.push("");
  }
  out.push("## 红绿灯汇总");
  out.push("");
  out.push("```");
  out.push(renderStyleEvalReport({
    window: { fromDay: "-", toDay: "-", days: 0 },
    chatlogDir: "(replay)",
    plannerLogDir: "(replay)",
    warnings: [],
    groups: [input.group],
  }).split("\n").slice(2).join("\n"));
  out.push("```");
  return out.join("\n");
}

async function runReplay(args: ReplayArgs): Promise<number> {
  const chatKey = chatKeyOfGroup(args.group);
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
  const examplesMatrix = personaExamplesOf(prompts, args.persona);
  const personaNames = ["默认", ...Object.keys(prompts.personas)];
  if (!personaNames.includes(args.persona)) {
    throw new Error(`--persona 「${args.persona}」未登记（可选：${personaNames.join(" / ")}）`);
  }
  console.log(`== 风格回放：${args.persona} @ ${chatKey}`);
  console.log(`   原话簿 ${files} 个文件 / 坏行 ${badLines}；过滤后提取 ${beats.length} 拍（gap ≤ ${args.gapSeconds}s，排除 /${args.excludeFrom}/）`);
  if (profile) {
    const m = profile.moves;
    const extras = [
      profile.tinyRatio !== undefined ? `极短词 ${(profile.tinyRatio * 100).toFixed(0)}%` : "",
      profile.shortRatio !== undefined ? `极短 ${(profile.shortRatio * 100).toFixed(0)}%` : "",
      profile.multiMsgRatio !== undefined ? `多条 ${(profile.multiMsgRatio * 100).toFixed(0)}%` : "",
      profile.rhetoricRatio !== undefined ? `修辞≤${(profile.rhetoricRatio * 100).toFixed(0)}%` : "",
      profile.metaphorRatio !== undefined ? `比喻≤${(profile.metaphorRatio * 100).toFixed(0)}%` : "",
      examplesMatrix ? `原声 ${examplesMatrix.entries.length} 条` : "",
    ].filter(Boolean);
    console.log(`   量化目标：P50 ${profile.lengthP50} 字 / >28 字 ${(profile.longRatio * 100).toFixed(0)}% / react ${(m.react * 100).toFixed(0)}% · ask ${(m.ask * 100).toFixed(0)}% · chime ${(m.chime * 100).toFixed(0)}% · riff ${(m.riff * 100).toFixed(0)}% · answer ${(m.answer * 100).toFixed(0)}% / 招牌词 ${(profile.signatureRatio * 100).toFixed(0)}%${profile.signatureTokens.length > 0 ? `（${profile.signatureTokens.join("、")}）` : ""}${extras.length > 0 ? ` / ${extras.join(" · ")}` : ""}`);
  } else {
    console.log("   量化目标：该人格 engage.md 没写 frontmatter（回放只跑裁判，不触发偏差闭环）");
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

  // ── 严格加载本机生产配置：models.planner 缺省清晰报错，绝不偷跑 main ──
  if (!existsSync(MODELS_CONFIG_PATH)) throw new Error(`缺少 ${MODELS_CONFIG_PATH}（非 dry-run 回放需要本机生产配置）`);
  const selection = loadFishModels({ modelsPath: MODELS_CONFIG_PATH });
  if (selection.planner === undefined) {
    throw new Error("config/models.json 未配置 models.planner（或全局 null）：回放需要真实裁判模型，绝不偷跑 main。请补配后重试或用 --dry-run。");
  }
  const fishConfig = loadFishConfig().config;
  const plannerChain = resolvePlannerModelChain(selection, chatKey);
  if (plannerChain.length === 0) throw new Error(`models.planner 在 ${chatKey} 被按群 null 禁用：回放无裁判候选链`);

  const models = createFishModels(selection.main);
  for (const cfg of [selection.vision, selection.visionFallback, selection.drawer, selection.browser, selection.planner]) {
    if (cfg === undefined) continue;
    addFishProvider(models, cfg);
  }
  for (const ref of plannerChain) assertModelExists(models, ref.provider, ref.modelId);

  const work = mkdtempSync(join(tmpdir(), "yg-style-replay-"));
  const mediaRoot = args.mediaRoot !== undefined ? resolve(args.mediaRoot) : join(work, "media");
  const workspaceRoot = join(work, "ws");
  if (args.mediaRoot === undefined) mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const inlineVision = args.mediaRoot !== undefined && modelSupportsImage(selection.main);
  const master = process.env.MASTER_QQ ?? "0";
  let replayNow = beats[0]!.at;
  let currentTrigger: {
    messageId: string;
    userId: string;
    quoteIds?: Set<string>;
    styleEnvelope?: BeatEgressEnvelope;
  } | undefined;
  const roundCollector = createReplayRoundCollector();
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
        ...(currentTrigger?.styleEnvelope ? { styleEnvelope: currentTrigger.styleEnvelope } : {}),
      }),
      engagementOf: () => "free",
      uncensoredModels: () => [],
      gifAutoCollect: () => false,
      inlineVisionOn: () => inlineVision,
      groupMembersOf: async () => {
        const seen = new Map<string, string>();
        for (const beat of beats) for (const m of beat.messages) seen.set(m.userId, m.nickname);
        return [...seen].map(([userId, nickname]) => ({ userId, nickname }));
      },
      onSayCall: (_round, summary) => {
        roundCollector.onSayCall(summary);
      },
      onStyleGateRejected: (ev) => {
        roundCollector.onStyleGateRejected(ev);
      },
      emit: async (_convId, payload: OutboundPayload) => {
        roundCollector.onEmit(payload);
      },
      react: async () => {},
      now: () => replayNow,
    });
    conv = await fish.group(chatKey, undefined, args.persona);

    const personaText = (): string => {
      const book = args.persona === DEFAULT_PERSONA
        ? { body: fish.prompts.persona, scenes: fish.prompts.personaScenes }
        : fish.prompts.personas[args.persona];
      if (book === undefined) return "";
      return [Array.from(book.body).slice(0, 800).join(""), book.scenes?.group]
        .filter((text): text is string => typeof text === "string" && text.length > 0)
        .join("\n\n");
    };
    const profileOf = (): PersonaStyleProfile | undefined => personaStyleProfileOf(fish.prompts, args.persona);
    const log = (line: string): void => {
      if (line.startsWith("[fish] policy ")) console.log(`     ${line}`);
    };
    const engagePolicy = createEngagePolicyMiddleware({
      modeOf: () => "planner",
      plannerCandidatesOf: () => plannerChain,
      personaTextOf: () => personaText(),
      personaEngageOf: () => personaEngageOf(fish.prompts, args.persona),
      personaStyleProfileOf: () => profileOf(),
      personaExamplesOf: () => personaExamplesOf(fish.prompts, args.persona),
      personaNameOf: () => args.persona,
      ...(args.mediaRoot !== undefined ? { mediaRoot } : {}),
      agentsRoot: AGENTS_ROOT,
      models,
      messages: () => fish.prompts.messages,
      log,
    });

    // 回放侧独立维护的滑窗样本（与 tracker 同口径），只用于展示 drift 与最终汇总
    const styleSamples: StyleSample[] = [];
    const evalSamples: StyleEvalSample[] = [];
    const roundSpokeCounts: number[] = [];
    const ledger: { at: number; text: string }[] = [];
    const runs: BeatRun[] = [];
    const messages = fish.prompts.messages;
    // 跳拍未读补齐（与 rounds.ts 的 mergeSkippedShardItems 同义：超 30 分钟陈旧 skip 消息自动淘汰，不跨夜把半夜旧话并进早安拍）
    const REPLAY_SKIPPED_MAX_AGE_MS = 30 * 60_000;
    type ReplayPolicyMessage = PolicyChatMessage & { readonly wallAt: number };
    const backlog: ReplayPolicyMessage[] = [];
    const history: ReplayPolicyMessage[] = [];

    for (let beatPos = 0; beatPos < beats.length; beatPos++) {
      const beat = beats[beatPos]!;
      const roundWallAt = beat.messages[beat.messages.length - 1]!.eventAt ?? beat.at;
      replayNow = roundWallAt;
      const beatItems: ReplayPolicyMessage[] = beat.messages.map((m) => ({
        messageId: m.messageId,
        userId: m.userId,
        nickname: m.nickname,
        text: m.text,
        at: m.at,
        wallAt: m.eventAt ?? m.at,
        ...(m.senderRole !== undefined ? { senderRole: m.senderRole } : {}),
        ...(m.senderTitle !== undefined ? { senderTitle: m.senderTitle } : {}),
        ...(m.quoted !== undefined ? { quoted: m.quoted } : {}),
      }));
      for (const m of beat.messages) engagePolicy.onInbound(chatKey, { at: m.at, userId: m.userId, repliedToBot: m.quoted?.fromSelf === true });
      const driftBefore = computeStyleDrift(styleSamples, profileOf(), {
        roundSpokeCounts: roundSpokeCounts.slice(-STYLE_WINDOW_KEEP),
      });
      const decision = await engagePolicy.evaluate({ chatKey, items: beatItems, recent: history.slice(-10), now: beat.at });
      history.push(...beatItems);
      console.log(`[拍 ${beatPos + 1}/${beats.length}] ${fmtTime(roundWallAt)}  ${beat.messages.slice(0, 2).map((m) => `${m.nickname}: ${firstSentence(m.text, 30)}`).join(" / ")}${beat.messages.length > 2 ? " …" : ""}`);
      const driftTags = driftBefore.active
        ? [
            driftBefore.riffOver ? "riff" : "",
            driftBefore.lengthOver ? "length" : "",
            driftBefore.tinyLow ? "tiny" : "",
            driftBefore.shortLow ? "short" : "",
            driftBefore.multiMsgLow ? "multi_low" : "",
            driftBefore.multiMsgHigh ? "multi_high" : "",
            driftBefore.signatureOver ? "signature" : "",
          ].filter(Boolean)
        : [];
      const driftNote = driftTags.length > 0 ? ` drift=${driftTags.join("+")}` : "";
      const slotNote = ` slot=${decision.scheduledSlot ?? "—"}`;
      const allowedNote = decision.allowedMoves ? ` allowed=[${decision.allowedMoves.join(",")}]` : "";
      console.log(`  Planner: ${decision.action} (${decision.mode}: ${decision.reason.slice(0, 60)}) move=${decision.move ?? "—"}${slotNote}${allowedNote} angle=${decision.angle ? `「${decision.angle}」` : "—"}${driftNote}`);
      if (decision.action === "skip" || decision.beatId === undefined) {
        const freshBacklog = backlog.filter((b) => roundWallAt - b.wallAt <= REPLAY_SKIPPED_MAX_AGE_MS && beat.at - b.at <= REPLAY_SKIPPED_MAX_AGE_MS);
        backlog.length = 0;
        backlog.push(...freshBacklog, ...beatItems);
        if (backlog.length > 10) backlog.splice(0, backlog.length - 10);
        runs.push({ beat, decision, driftActive: false, styleHint: undefined, spoken: [], status: "skipped" });
        continue;
      }
      const validBacklog = backlog.filter((b) => roundWallAt - b.wallAt <= REPLAY_SKIPPED_MAX_AGE_MS && beat.at - b.at <= REPLAY_SKIPPED_MAX_AGE_MS);
      const items: ReplayPolicyMessage[] = [...validBacklog, ...beatItems].slice(-10);
      backlog.length = 0;

      // 事前风格尾注：与 rounds.ts 同口径（招牌词白名单经中间件按当前滑窗裁定）
      const allow = engagePolicy.allowedSignatureTokens?.(chatKey, profileOf()) ?? [];
      const hint = detectStyleHint(ledger, beat.at, { allowSignatureTokens: allow });
      const styleLine = hint ? renderStyleHint(hint, messages) : undefined;
      const guidance = appendGuidanceLine(decision.guidance, styleLine, messages);
      const peerTexts = items.map((m) => m.text);
      const triggerEnvelope = decision.styleEnvelope !== undefined
        ? { ...decision.styleEnvelope, peerTexts }
        : undefined;

      currentTrigger = {
        messageId: beat.messages[beat.messages.length - 1]!.messageId,
        userId: beat.messages[beat.messages.length - 1]!.userId,
        quoteIds: new Set(items.map((m) => m.messageId).filter((id): id is string => typeof id === "string" && id.length > 0)),
        ...(triggerEnvelope !== undefined ? { styleEnvelope: triggerEnvelope } : {}),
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
          ...(m.quoted !== undefined ? { quoted: m.quoted } : {}),
        })),
        messages,
        (userId) => userId === master,
        () => false,
        { referenceNow: roundWallAt },
      );
      const quotedSection = renderOpenQuotedText(items, messages, imagePlan?.numbers ?? new Map(), imagePlan?.gifFrames ?? new Map());
      const sections = [list];
      if (quotedSection.length > 0) sections.push(quotedSection);
      if (imagePlan && imagePlan.tags.length > 0) sections.push(imagePlan.tags.join("\n"));
      let content = appendConditionalRoundHints(prependRoundTimeHint(sections.join("\n\n"), messages, roundWallAt), {
        messages,
        hasInlineImages: (imagePlan?.blocks.length ?? 0) > 0,
        hasVideoAttachments: false,
        hasGifAutoCollect: false,
      });
      content = applyGroupInjectionGuard(content, { messages, persona: args.persona });
      if (guidance) content = `${content}\n\n${guidance}`;
      if (styleLine) console.log(`  风格尾注: ${styleLine}`);

      roundCollector.reset();
      let status = "done";
      let error: string | undefined;
      const placedIds: EntryId[] = [];
      const submitContent = imagePlan && imagePlan.blocks.length > 0
        ? [{ type: "text" as const, text: content }, ...imagePlan.blocks.map((bl) => ({ type: "image" as const, data: bl.data, mimeType: bl.mimeType }))]
        : content;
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
      const { spokeCount: roundSpokeCount, spokenTexts: spoken, gateRejections } = roundCollector.drain();
      engagePolicy.onRoundFinished(chatKey, {
        at: beat.at + 1_000,
        kind: "ambient",
        spokeCount: roundSpokeCount,
        spokenTexts: spoken,
        peerTexts,
        beatId: decision.beatId,
        status: status === "done" ? "done" : "error",
      });
      if (roundSpokeCount > 0 && decision.move !== "answer") {
        roundSpokeCounts.push(roundSpokeCount);
      }
      const roundSample = buildReplayStyleSample(beat.at, spoken, decision.move);
      if (roundSample) {
        styleSamples.push(roundSample);
        if (styleSamples.length > STYLE_WINDOW_KEEP) styleSamples.splice(0, styleSamples.length - STYLE_WINDOW_KEEP);
      }
      for (const text of spoken) {
        if (!NON_TEXT_PLACEHOLDER_RE.test(text.trim())) ledger.push({ at: beat.at, text });
      }
      for (const t of validStyleTexts(spoken)) {
        evalSamples.push({
          at: beat.at,
          chars: [...t].length,
          singleParagraph: !/[\r\n]/.test(t),
          zeroPunct: !/[，。！？、；：,.!?;:…～~「」『』“”‘’（）()《》〈〉【】—\-]/u.test(t),
          ...(decision.move ? { move: decision.move } : {}),
          ...(peerTexts.length > 0 ? { peerTexts } : {}),
          text: t,
        });
      }
      if (gateRejections.length > 0) {
        console.log(`  gateRetry: ${gateRejections.map((r) => `${r.code}("${firstSentence(r.text, 30)}")`).join(", ")}`);
      }
      if (roundSpokeCount === 0) console.log(`  主鱼: 沉默（${status}${error ? ` · ${firstSentence(error, 80)}` : ""}）`);
      else if (spoken.length === 0) console.log(`  主鱼: 非文字消息 ${roundSpokeCount} 条`);
      else for (const text of spoken) console.log(`  主鱼(${[...text].length} 字): ${firstSentence(text, 100)}`);
      runs.push({
        beat,
        decision,
        driftActive: driftBefore.active,
        styleHint: styleLine,
        spoken,
        spokeCount: roundSpokeCount,
        status,
        ...(error ? { error } : {}),
        ...(gateRejections.length > 0 ? { gateRejections } : {}),
      });
    }

    // ── 汇总：与 style-eval 同款红绿灯 ──
    const group = evaluateStyleGroup(evalSamples, profileOf(), chatKey, args.persona, { roundSpokeCounts });
    console.log("");
    console.log(renderStyleEvalReport({
      window: { fromDay: fmtTime(beats[0]!.at).slice(0, 10), toDay: fmtTime(beats[beats.length - 1]!.at).slice(0, 10), days: 1 },
      chatlogDir: args.input,
      plannerLogDir: "(replay)",
      warnings: [],
      groups: [group],
    }));
    const summary = renderReplayReport({ persona: args.persona, chatKey, profile: profileOf(), beats, runs, group, files, badLines });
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
