/**
 * 群聊发言策略（Planner）决策审计日志（`<PLANNER_LOG_DIR>/<YYYY-MM-DD>.jsonl`）。
 *
 * 背景：`engage.policy` 中间件每拍「开不开口」的判定散落在 `[fish] policy … -> skip` 一行日志里，
 * 既查不到裁判为什么拒绝 / 降级，也无法回答「放行后主鱼到底开口了没」。这里把两类结构化记录按本地日追加落盘：
 *  - `decision`：每次 `evaluate`（planner / guide / guide_fallback / off；空拍 `empty_beat` 不写）一条，带唯一 `beatId`、
 *    判决、清洗后的 reason / 焦点、真实命中模型与逐次汇总用量、裁判耗时、客观场感快照与本拍群友原话；
 *  - `outcome`：放行拍主鱼回合结束（`onRoundFinished` 带 `beatId`）一条，`spokeCount = 0` 即「放行却沉默」。
 *
 * 安全与容错红线：
 *  - 全部外部文本（reason / angle / 群友昵称与正文 / 主鱼首句）经 `sanitizeExternalText`（bidi / 零宽 / 控制字符 / 空白收敛 /
 *    截断）+ `redactSecretsTwice`（通用凭据形态双遍抹除）清洗；`[记忆参考]` 等伪宿主标签由 `sanitizeExternalText` 中和为全角；
 *    严禁写入任何 API key / 凭据；
 *  - 写文件失败（只读目录、磁盘满、路径被占等）只告警一次后静默吞掉，**绝不抛错、绝不影响决策与群聊**；
 *  - 切日口径与 chatlog / usage 完全一致：`src/records/usage.ts` 的 `localDay()` 本地时区。
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { redactSecretsTwice } from "../lib/redact.ts";
import { localDay } from "../records/usage.ts";
import type { SubagentUsageEntry } from "../subagents/types.ts";
import type { PolicyChatMessage, SocialStateSnapshot } from "./types.ts";

export const PLANNER_AUDIT_VERSION = 1 as const;
/** reason 清洗后上限（码点）。 */
export const PLANNER_AUDIT_REASON_MAX = 200;
/** angle / targetMsgId 清洗后上限（码点）。 */
export const PLANNER_AUDIT_ANGLE_MAX = 80;
/** 本拍群友正文清洗后上限（码点）。 */
export const PLANNER_AUDIT_ITEM_TEXT_MAX = 160;
/** 本拍群友昵称清洗后上限（码点，与裁判旁白一致）。 */
export const PLANNER_AUDIT_NICKNAME_MAX = 40;
/** 一条 decision 记录最多保留的本拍条数（超出丢弃更早的）。 */
export const PLANNER_AUDIT_ITEMS_MAX = 50;
/** outcome 首句清洗后上限（码点）。 */
export const PLANNER_AUDIT_FIRST_SPOKEN_MAX = 120;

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
  /** 本拍评估耗时（毫秒）。 */
  readonly elapsedMs: number;
  /** 真实命中的 `provider/modelId`（未触碰模型面则省略）。 */
  readonly model?: string;
  /** 本次评估逐次调用汇总（未触碰模型面则省略）。 */
  readonly usage?: PlannerAuditUsage;
  readonly snapshot: PlannerAuditSnapshot;
  /** 本拍冻结的近期快照条数。 */
  readonly recentCount: number;
  /** 本拍群友消息（清洗脱敏 + 截断 160 字，最多 50 条）。 */
  readonly items: readonly PlannerAuditItem[];
}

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
  readonly elapsedMs: number;
  readonly model?: string;
  /** 逐次 LLM 用量（`SubagentOutcome.usage` 原样），在此汇总为一条。 */
  readonly usage?: readonly SubagentUsageEntry[];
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
  const items = input.items.slice(0, PLANNER_AUDIT_ITEMS_MAX).map((m) => {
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
  };
  const persona = input.persona !== undefined ? cleanPlannerAuditText(input.persona, PLANNER_AUDIT_NICKNAME_MAX) : "";
  const targetMsgId = input.targetMsgId !== undefined ? cleanPlannerAuditText(input.targetMsgId, PLANNER_AUDIT_ANGLE_MAX) : "";
  const angle = input.angle !== undefined ? cleanPlannerAuditText(input.angle, PLANNER_AUDIT_ANGLE_MAX) : "";
  const model = input.model !== undefined ? input.model.trim() : "";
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
    elapsedMs: Math.max(0, Math.trunc(input.elapsedMs) || 0),
    ...(model.length > 0 ? { model } : {}),
    ...(input.usage !== undefined && input.usage.length > 0 ? { usage: sumPlannerUsage(input.usage) } : {}),
    snapshot,
    recentCount: Math.max(0, Math.trunc(input.recentCount) || 0),
    items,
  };
}

/** 由轮回报构造 `outcome` 记录（纯函数，首句清洗截断 120 字；零发言 / 无摘要时省略 firstSpoken）。 */
export function buildPlannerOutcomeRecord(input: {
  readonly beatId: string;
  readonly at: number;
  readonly chatKey: string;
  readonly spokeCount: number;
  readonly firstSpoken?: string;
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
  };
}

export interface PlannerAuditLoggerOptions {
  /** 写失败告警出口（缺省 console.warn），整个 logger 生命周期最多调用一次。 */
  readonly warn?: (line: string) => void;
}

/**
 * 按本地日追加写 `<dir>/<YYYY-MM-DD>.jsonl`（一行一条 JSON）。目录在首次写入时懒建；
 * 任何写失败只告警一次后静默吞掉，返回的函数永不抛错，可直接挂在中间件 `onAudit` 热路径上。
 */
export function createPlannerAuditLogger(dir: string, options: PlannerAuditLoggerOptions = {}): (record: PlannerAuditRecord) => void {
  const warn = options.warn ?? ((line: string) => console.warn(line));
  let dirReady = false;
  let warned = false;
  const fail = (error: unknown): void => {
    if (warned) return;
    warned = true;
    try {
      warn(`[鱼缸] Planner 审计日志写入失败（后续同类失败静默）：${dir}：${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // 告警自身失败同样吞掉
    }
  };
  return (record: PlannerAuditRecord): void => {
    try {
      if (!dirReady) {
        mkdirSync(dir, { recursive: true });
        dirReady = true;
      }
      const line = `${JSON.stringify(record)}
`;
      appendFileSync(join(dir, `${localDay(record.ts)}.jsonl`), line, "utf8");
    } catch (error) {
      fail(error);
    }
  };
}
