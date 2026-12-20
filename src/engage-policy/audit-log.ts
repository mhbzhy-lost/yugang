/**
 * 群聊发言策略（Planner）决策审计日志（`<PLANNER_LOG_DIR>/<YYYY-MM-DD>.jsonl`）。
 *
 * 背景：`engage.policy` 中间件每拍「开不开口」的判定散落在 `[fish] policy … -> skip` 一行日志里，
 * 既查不到裁判为什么拒绝 / 降级，也无法回答「放行后主鱼到底开口了没」。这里把两类结构化记录按本地日追加落盘：
 *  - `decision`：每次 `evaluate`（planner / guide / guide_fallback / off；空拍 `empty_beat` 不写）一条，带唯一 `beatId`、
 *    判决、清洗后的 reason / 焦点、真实命中模型与逐次汇总用量、裁判耗时、首包时延 ttftMs、客观场感快照与本拍群友原话
 *    （`off` 模式精简省略原话）；
 *  - `outcome`：放行拍主鱼回合结束（`onRoundFinished` 带 `beatId`）一条，`spokeCount = 0` 即「放行却沉默」；
 *    带 `status`（done / error / aborted）区分「模型选择沉默」与「模型报错 / 轮前异常 / 被中止」，异常轮不计入 silent_allow。
 *
 * 安全与容错红线：
 *  - 全部外部文本（reason / angle / 群友昵称与正文 / 主鱼首句）经 `sanitizeExternalText`（bidi / 零宽 / 控制字符 / 空白收敛 /
 *    截断）+ `redactSecretsTwice`（通用凭据形态双遍抹除）清洗；`[记忆参考]` 等伪宿主标签由 `sanitizeExternalText` 中和为全角；
 *    严禁写入任何 API key / 凭据；
 *  - 写文件失败（只读目录、磁盘满、路径被占等）只告警一次后静默吞掉，**绝不抛错、绝不影响决策与群聊**；
 *    运行期目录被删后下一次写入自动重建（ENOENT 自愈）；
 *  - 日文件按本地自然日保留 `PLANNER_AUDIT_RETENTION_DAYS`（30）天，首写与切日自动清扫超期文件（含群友原话与 QQ 号，不无限累积）；
 *  - 切日口径与 chatlog / usage 完全一致：`src/records/usage.ts` 的 `localDay()` 本地时区。
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { redactSecretsTwice } from "../lib/redact.ts";
import { localDay } from "../records/usage.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import type { EngageReplyMove, PolicyChatMessage, SocialStateSnapshot } from "./types.ts";

export const PLANNER_AUDIT_VERSION = 1 as const;
/** reason 清洗后上限（码点）。 */
export const PLANNER_AUDIT_REASON_MAX = 200;
/** angle / targetMsgId 清洗后上限（码点）。 */
export const PLANNER_AUDIT_ANGLE_MAX = 80;
/** 本拍群友正文清洗后上限（码点）。 */
export const PLANNER_AUDIT_ITEM_TEXT_MAX = 160;
/** 本拍群友昵称清洗后上限（码点，与裁判旁白一致）。 */
export const PLANNER_AUDIT_NICKNAME_MAX = 40;
/** 一条 decision 记录最多保留的本拍条数（超出丢弃更早的，保最新）。 */
export const PLANNER_AUDIT_ITEMS_MAX = 50;
/** outcome 首句清洗后上限（码点）。 */
export const PLANNER_AUDIT_FIRST_SPOKEN_MAX = 120;
/** 审计日文件保留期（本地自然日）：首写与切日触发清扫，严格早于该窗口的 `<YYYY-MM-DD>.jsonl` 自动删除。 */
export const PLANNER_AUDIT_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export type PlannerAuditMode = "planner" | "guide" | "guide_fallback" | "off";
export type PlannerAuditAction = "allow" | "skip";

/** 本次评估逐次 LLM 调用的用量汇总。 */
export interface PlannerAuditUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** 决策瞬间的客观场感快照（与 `SocialStateSnapshot` 同形，`msSinceLastBotSpeak` 缺省时省略）。 */
export interface PlannerAuditSnapshot {
  readonly botSpeaksInWindow: number;
  readonly peerMsgsInWindow: number;
  readonly botSharePercent: number;
  readonly msSinceLastBotSpeak?: number;
  readonly consecutiveQuietBeats: number;
  readonly peerMsgsSinceLastBotSpeak: number;
  /** 滑窗内与同一群友连续 1v1 交替来回轮数（仅 > 0 时写入，兼容旧日志）。 */
  readonly soloExchangeTurns?: number;
}

export interface PlannerAuditItem {
  readonly messageId?: string;
  readonly userId: string;
  readonly nickname: string;
  readonly text: string;
}

export interface PlannerDecisionRecord {
  readonly v: typeof PLANNER_AUDIT_VERSION;
  readonly kind: "decision";
  /** 本拍唯一 ID，用于关联放行后的 `outcome` 记录。 */
  readonly beatId: string;
  /** 决策时刻（毫秒时间戳，与 `at` 同源）。 */
  readonly ts: number;
  /** 本地可读时间 `YYYY-MM-DD HH:mm:ss`。 */
  readonly at: string;
  readonly chatKey: string;
  readonly persona?: string;
  readonly mode: PlannerAuditMode;
  readonly action: PlannerAuditAction;
  /** 清洗脱敏后 ≤ 200 字。 */
  readonly reason: string;
  readonly targetMsgId?: string;
  /** 清洗脱敏后 ≤ 80 字。 */
  readonly angle?: string;
  /** Planner 放行时给出的说话动作倾向（裁判未给 / 非 planner 放行 / 旧日志省略）。 */
  readonly move?: EngageReplyMove;
  /** 本拍评估耗时（毫秒）。 */
  readonly elapsedMs: number;
  /** 真实命中的 `provider/modelId`（未触碰模型面则省略）。 */
  readonly model?: string;
  /** 本次评估逐次调用汇总（未触碰模型面则省略）。 */
  readonly usage?: PlannerAuditUsage;
  /** 裁判模型流的首包时延（毫秒，取自 `outcome.ttftMs` 首个有效值）；无时序观测时省略。 */
  readonly ttftMs?: number;
  readonly snapshot: PlannerAuditSnapshot;
  /** 本拍冻结的近期快照条数。 */
  readonly recentCount: number;
  /** 本拍群友消息（清洗脱敏 + 截断 160 字，最多 50 条且保最新）；`off` 模式精简省略。 */
  readonly items?: readonly PlannerAuditItem[];
}

/** 轮结束状态（与 `BotRoundEvent.status` 同义）；缺省视为正常结束（旧日志兼容）。 */
export type PlannerRoundStatus = "done" | "error" | "aborted";

export interface PlannerOutcomeRecord {
  readonly v: typeof PLANNER_AUDIT_VERSION;
  readonly kind: "outcome";
  readonly beatId: string;
  readonly ts: number;
  readonly at: string;
  readonly chatKey: string;
  /** 本轮真正入队出站的 say_* 次数；0 表示 Planner / guide 放行了但主鱼最终沉默。 */
  readonly spokeCount: number;
  /** 清洗脱敏 + 截断 120 字的 `spokenTexts[0]`。 */
  readonly firstSpoken?: string;
  /** 轮结束状态：非 `done` 的异常轮（模型报错 / 轮前异常 / 被中止）单独统计，不计入 silent_allow；缺省视为正常结束。 */
  readonly status?: PlannerRoundStatus;
}

export type PlannerAuditRecord = PlannerDecisionRecord | PlannerOutcomeRecord;

/** 审计文本统一清洗：双遍脱敏夹住 sanitizeExternalText + 伪宿主标签中和（与裁判旁白 cleanPeerText 同构），按码点截断。 */
export function cleanPlannerAuditText(text: string, maxLen: number): string {
  return redactSecretsTwice(text, (input) => neutralizeSpoofedHostTags(sanitizeExternalText(input, { maxLen })));
}

/** 每拍唯一 ID（空拍不分配）。 */
export function newPlannerBeatId(): string {
  return randomUUID();
}

/** 本地可读时间 `YYYY-MM-DD HH:mm:ss`。 */
export function formatPlannerAuditTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${localDay(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export interface PlannerDecisionRecordInput {
  readonly beatId: string;
  readonly ts: number;
  readonly chatKey: string;
  readonly persona?: string;
  readonly mode: PlannerAuditMode;
  readonly action: PlannerAuditAction;
  readonly reason: string;
  readonly targetMsgId?: string;
  readonly angle?: string;
  readonly move?: EngageReplyMove;
  readonly elapsedMs: number;
  readonly model?: string;
  /** 逐次 LLM 用量（`SubagentOutcome.usage` 原样），在此汇总为一条。 */
  readonly usage?: readonly SubagentUsageEntry[];
  /** 裁判模型流首包时延（`EngagePlannerResult.ttftMs`）；缺省 / 非有限数省略。 */
  readonly ttftMs?: number;
  readonly snapshot: SocialStateSnapshot;
  readonly recentCount: number;
  readonly items: readonly PolicyChatMessage[];
}

/** 用量逐条汇总（cacheWrite 同 pi-ai 口径，缺省 0）。 */
export function sumPlannerUsage(entries: readonly SubagentUsageEntry[]): PlannerAuditUsage {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const entry of entries) {
    total.input += Math.max(0, Math.trunc(entry.input) || 0);
    total.output += Math.max(0, Math.trunc(entry.output) || 0);
    total.cacheRead += Math.max(0, Math.trunc(entry.cacheRead) || 0);
    total.cacheWrite += Math.max(0, Math.trunc(entry.cacheWrite) || 0);
  }
  return total;
}

/** 由中间件决策构造 `decision` 记录（纯函数，全部外部文本在此清洗截断）。 */
export function buildPlannerDecisionRecord(input: PlannerDecisionRecordInput): PlannerDecisionRecord {
  // 保最新：freeBatchMax > 50 时丢弃的是更早的条目，而不是注释曾经声明的反义
  const items = input.items.slice(-PLANNER_AUDIT_ITEMS_MAX).map((m) => {
    const messageId = m.messageId === undefined || String(m.messageId).length === 0
      ? undefined
      : cleanPlannerAuditText(String(m.messageId), PLANNER_AUDIT_ANGLE_MAX);
    return {
      ...(messageId !== undefined && messageId.length > 0 ? { messageId } : {}),
      userId: cleanPlannerAuditText(String(m.userId), PLANNER_AUDIT_ANGLE_MAX),
      nickname: cleanPlannerAuditText(m.nickname, PLANNER_AUDIT_NICKNAME_MAX),
      text: cleanPlannerAuditText(m.text, PLANNER_AUDIT_ITEM_TEXT_MAX),
    };
  });
  const snapshot: PlannerAuditSnapshot = {
    botSpeaksInWindow: input.snapshot.botSpeaksInWindow,
    peerMsgsInWindow: input.snapshot.peerMsgsInWindow,
    botSharePercent: input.snapshot.botSharePercent,
    ...(input.snapshot.msSinceLastBotSpeak !== undefined ? { msSinceLastBotSpeak: input.snapshot.msSinceLastBotSpeak } : {}),
    consecutiveQuietBeats: input.snapshot.consecutiveQuietBeats,
    peerMsgsSinceLastBotSpeak: input.snapshot.peerMsgsSinceLastBotSpeak,
    ...(input.snapshot.soloExchangeTurns > 0 ? { soloExchangeTurns: input.snapshot.soloExchangeTurns } : {}),
  };
  const persona = input.persona !== undefined ? cleanPlannerAuditText(input.persona, PLANNER_AUDIT_NICKNAME_MAX) : "";
  const targetMsgId = input.targetMsgId !== undefined ? cleanPlannerAuditText(input.targetMsgId, PLANNER_AUDIT_ANGLE_MAX) : "";
  const angle = input.angle !== undefined ? cleanPlannerAuditText(input.angle, PLANNER_AUDIT_ANGLE_MAX) : "";
  const model = input.model !== undefined ? input.model.trim() : "";
  const ttftMs = input.ttftMs;
  return {
    v: PLANNER_AUDIT_VERSION,
    kind: "decision",
    beatId: cleanPlannerAuditText(input.beatId, PLANNER_AUDIT_ANGLE_MAX),
    ts: input.ts,
    at: formatPlannerAuditTime(input.ts),
    chatKey: cleanPlannerAuditText(input.chatKey, PLANNER_AUDIT_ANGLE_MAX),
    ...(persona.length > 0 ? { persona } : {}),
    mode: input.mode,
    action: input.action,
    reason: cleanPlannerAuditText(input.reason, PLANNER_AUDIT_REASON_MAX),
    ...(targetMsgId.length > 0 ? { targetMsgId } : {}),
    ...(angle.length > 0 ? { angle } : {}),
    ...(input.move !== undefined ? { move: input.move } : {}),
    elapsedMs: Math.max(0, Math.trunc(input.elapsedMs) || 0),
    ...(model.length > 0 ? { model } : {}),
    ...(input.usage !== undefined && input.usage.length > 0 ? { usage: sumPlannerUsage(input.usage) } : {}),
    ...(typeof ttftMs === "number" && Number.isFinite(ttftMs) && ttftMs >= 0 ? { ttftMs: Math.round(ttftMs) } : {}),
    snapshot,
    recentCount: Math.max(0, Math.trunc(input.recentCount) || 0),
    // off 模式不跑裁判、不看原话：精简省略本拍群友正文（隐私与体积）
    ...(input.mode === "off" ? {} : { items }),
  };
}

/** 由轮回报构造 `outcome` 记录（纯函数，首句清洗截断 120 字；零发言 / 无摘要时省略 firstSpoken；未提供 status 时不伪造字段）。 */
export function buildPlannerOutcomeRecord(input: {
  readonly beatId: string;
  readonly at: number;
  readonly chatKey: string;
  readonly spokeCount: number;
  readonly firstSpoken?: string;
  readonly status?: PlannerRoundStatus;
}): PlannerOutcomeRecord {
  const firstSpoken = input.firstSpoken !== undefined ? cleanPlannerAuditText(input.firstSpoken, PLANNER_AUDIT_FIRST_SPOKEN_MAX) : "";
  return {
    v: PLANNER_AUDIT_VERSION,
    kind: "outcome",
    beatId: input.beatId,
    ts: input.at,
    at: formatPlannerAuditTime(input.at),
    chatKey: input.chatKey,
    spokeCount: Math.max(0, Math.trunc(input.spokeCount) || 0),
    ...(firstSpoken.length > 0 ? { firstSpoken } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  };
}

export interface PlannerAuditLoggerOptions {
  /** 写失败告警出口（缺省 console.warn），整个 logger 生命周期最多调用一次。 */
  readonly warn?: (line: string) => void;
  /** 日文件保留期（本地自然日，缺省 30）；严格早于该窗口的 `<YYYY-MM-DD>.jsonl` 在首写与切日时自动删除。 */
  readonly retentionDays?: number;
}

/**
 * 清扫超期日文件（纯文件系统操作，永不抛错）：只删文件名形如 `YYYY-MM-DD.jsonl` 且日期严格早于
 * `localDay(now - retentionDays)` 的文件，窗口内文件与非日文件（README / 临时文件等）一律不动；目录不存在安全空转。
 * 返回被删除的日文件名（升序），供调用方记日志 / 测试断言。
 */
export function sweepPlannerAuditLogs(
  dir: string,
  options: { readonly now?: number; readonly retentionDays?: number } = {},
): string[] {
  const retentionDays = Math.max(1, Math.trunc(options.retentionDays ?? PLANNER_AUDIT_RETENTION_DAYS) || PLANNER_AUDIT_RETENTION_DAYS);
  const cutoff = localDay((options.now ?? Date.now()) - retentionDays * DAY_MS);
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of entries) {
    const match = DAY_FILE_RE.exec(name);
    if (match === null || match[1]! >= cutoff) continue;
    try {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // 单个文件删不掉（权限 / 被占用）不影响其它文件，也不抛错
    }
  }
  return removed.sort();
}

/**
 * 按本地日追加写 `<dir>/<YYYY-MM-DD>.jsonl`（一行一条 JSON）。目录懒建且**可自愈**：运行期目录被删后，下一次写入遇
 * `ENOENT` 立即 `mkdirSync(recursive)` 重建再重试一次（不再一次性 mkdir 后永久静默）。保留期清扫在首写与切日各触发一次。
 * 保留同步 `appendFileSync`（每拍一条小记录，避免与测试 / CLI 读盘竞态）；任何写失败只告警一次后静默吞掉，
 * 返回的函数永不抛错，可直接挂在中间件 `onAudit` 热路径上。
 */
export function createPlannerAuditLogger(dir: string, options: PlannerAuditLoggerOptions = {}): (record: PlannerAuditRecord) => void {
  const warn = options.warn ?? ((line: string) => console.warn(line));
  let warned = false;
  /** 上次清扫所处的本地日（按记录 ts 切日）；undefined = 尚未清扫（启动后首写触发）。 */
  let sweptDay: string | undefined;
  const fail = (error: unknown): void => {
    if (warned) return;
    warned = true;
    try {
      warn(`[鱼缸] Planner 审计日志写入失败（后续同类失败静默）：${dir}：${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // 告警自身失败同样吞掉
    }
  };
  const appendWithSelfHeal = (file: string, line: string): void => {
    try {
      appendFileSync(file, line, "utf8");
    } catch (error) {
      // 目录被删 / 从未建：重建后重试一次（其它错误直接上抛给 fail）
      if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, line, "utf8");
    }
  };
  return (record: PlannerAuditRecord): void => {
    try {
      const day = localDay(record.ts);
      appendWithSelfHeal(join(dir, `${day}.jsonl`), `${JSON.stringify(record)}\n`);
      // 保留期清扫：首写与切日各一次（按记录 ts 切日，与文件命名同源）；清扫失败不算写入失败
      if (sweptDay !== day) {
        sweptDay = day;
        try {
          sweepPlannerAuditLogs(dir, { now: record.ts, ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}) });
        } catch {
          // 清扫异常绝不影响已落盘的记录
        }
      }
    } catch (error) {
      fail(error);
    }
  };
}
