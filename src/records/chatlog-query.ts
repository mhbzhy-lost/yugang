/**
 * 宿主历史消息检索内核（recall_messages 计划 · Task 1）：对原话簿（./chatlog.ts）做有界同步读取，产出
 * 「只含本会话、已剔除撤回 / 命令 / 非模型出站、已清洗」的消息片段，供 recall_messages 工具拼进当轮 user content。
 *
 * 口径：
 *  - 只读 <chatlogRoot>/<day>/<chatlogFileNameOf(chatKey)>.jsonl；不同会话键可撞同一文件名（转义折叠），逐行强校验 entry.chat；
 *  - 按日倒序读取直至覆盖 days 或累计字节达 maxScanBytes（防主线程阻塞），超过即停、不读更早的日子；
 *  - 行过滤：命中撤回墓碑的 msgId、入站命令行（`/…`，可带 `@xxx ` 前缀）、出站 origin 非 say（命令回执 / look 元数据 /
 *    派单与画图产物 / 系统机械提示）一律跳过；入站 pos:/neg: 直通词先经 splitBypass 剥离；
 *  - 正文与发言人一律先 sanitizeExternalText + neutralizeSpoofedHostTags，再由宿主拼 `[MM-DD HH:mm] [m:id]`，
 *    最后包一层 `<untrusted_chat_history id="<nonce>">` 围栏（prompt-guard 同步中和伪造的同名标签）。
 *
 * 纯函数、零网络、零写盘，任何读失败都退化为空结果，绝不抛错。
 */
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { splitBypass } from "../qq/bypass.ts";
import { chatlogFileNameOf, type ChatlogEntry } from "./chatlog.ts";
import { createRecallTombstones } from "./recall-tombstones.ts";
import { localDay } from "./usage.ts";

/** 单次检索累计读取上限（字节）：主线程同步读，必须有界。 */
export const MAX_CHATLOG_SCAN_BYTES = 2 * 1024 * 1024;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 30;
/** 单条正文码点上限（回溯是「看个大概」，不是复读全文）。 */
const TEXT_MAX = 240;
/** 发言人展示名码点上限。 */
const NAME_MAX = 64;
/** 模型发言的出站来源；没有 origin 的旧出站行视同 say。 */
const MODEL_ORIGIN = "say";
/** 只有协议端形态的消息 id（短串、无空白与括号）才允许拼进宿主 `[m:id]` 标签。 */
const SAFE_MSG_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** 入站命令行：以 `/` 开头，可带一段或多段 `@昵称 ` 前缀（如 `@被引作者 /draw 1boy`）；`今天/明天` 这类聊天不算。 */
const COMMAND_IN_RE = /^\s*(?:@[^@\n]*?\s+)*\/\S/;
/** sender 取值 `self`（不区分大小写）= 鱼自己的出站。 */
const SELF_SENDER = "self";

export interface ChatlogQueryInput {
  /** 原话簿根（CHATLOG_DIR）。 */
  chatlogRoot: string;
  /** 撤回墓碑根（RECALL_TOMBSTONES_DIR）；缺省不做撤回过滤。 */
  recallRoot?: string;
  /** 目标会话键；只返回 entry.chat 与之完全相同的行。 */
  chatKey: string;
  /** 关键词：按空白拆词后全部命中（AND，不区分大小写）才算匹配；空白视同未给。 */
  query?: string;
  /** 发言人：QQ 号精确匹配 userId；`self` = 出站；其余对群名片 / 昵称 / 展示名做不区分大小写的子串匹配。 */
  sender?: string;
  /** 锚点消息 id（兼容 `[m:<id>]` / `m:<id>` / 裸 id）：给了即返回其前后连续上下文，忽略 query / sender。 */
  aroundMessageId?: string;
  /** 回溯天数（本地日，含今天），缺省 7，夹到 1..30。 */
  days?: number;
  /** 返回条数上限，缺省 15，夹到 1..30。 */
  limit?: number;
  /** 累计读取字节上限，缺省 MAX_CHATLOG_SCAN_BYTES。 */
  maxScanBytes?: number;
  /** 单条正文截断长度（码点）；缺省 240。传 `Number.MAX_SAFE_INTEGER` 即完整原文。 */
  textMax?: number;
  /** 参照时钟（缺省 Date.now()），测试用。 */
  now?: number;
}

export interface ChatlogQueryItem {
  /** 协议端消息 id（形态不合法时省略）。 */
  msgId?: string;
  /** 宿主写入时钟。 */
  at: number;
  /** 协议时间 ?? 宿主写入时钟；排序与展示都用它。 */
  sortAt: number;
  kind: "in" | "out";
  /** 发言人展示名（已清洗；出站恒 fish）。 */
  from: string;
  /** 正文（已剥离直通词并清洗，恒为单行）。 */
  text: string;
  /** 被引用的消息 id；被引用的消息已撤回时省略。 */
  quotedMsgId?: string;
}

export interface ChatlogQueryResult {
  mode: "search" | "around";
  /** around 模式：锚点存在且未撤回；search 模式无锚点约束，恒 true。 */
  foundAnchor: boolean;
  items: ChatlogQueryItem[];
  /** items 里的 msgId 去重。 */
  matchedMessageIds: string[];
  /** 空结果为空串；否则为带随机 nonce 的 `<untrusted_chat_history>` 围栏，每条消息一行。 */
  formattedBody: string;
}

interface Row {
  entry: ChatlogEntry;
  sortAt: number;
}

interface Candidate {
  entry: ChatlogEntry;
  item: ChatlogQueryItem;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  const resolved = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
  return Math.min(max, Math.max(min, resolved));
}

/** 从今天（本地日）往前数 days 天的日期键，升序（最旧在前）。 */
function windowDays(now: number, days: number): string[] {
  const out: string[] = [];
  const cursor = new Date(now);
  cursor.setHours(0, 0, 0, 0);
  for (let index = 0; index < days; index += 1) {
    out.push(localDay(cursor.getTime()));
    cursor.setDate(cursor.getDate() - 1);
  }
  return out.reverse();
}

/** 锚点兼容 `[m:<id>]` / `m:<id>` / 裸 id；空白视同未给。 */
function anchorOf(raw: string | undefined): string | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const match = /^\[?\s*m:\s*([^\]\s]+)\s*\]?$/.exec(text);
  return match ? match[1]! : text;
}

function safeMsgId(raw: string | undefined): string | undefined {
  return raw !== undefined && SAFE_MSG_ID_RE.test(raw) ? raw : undefined;
}

function isChatlogEntry(value: unknown): value is ChatlogEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record["at"] === "number"
    && Number.isFinite(record["at"])
    && typeof record["chat"] === "string"
    && typeof record["text"] === "string"
    && (record["kind"] === "in" || record["kind"] === "out");
}

/** 按日倒序读取目标会话的行，累计字节达上限即停；返回按 eventAt ?? at 升序（同刻按写入时钟）的行。 */
function readRows(root: string, chatKey: string, days: readonly string[], maxScanBytes: number): Row[] {
  const fileName = `${chatlogFileNameOf(chatKey)}.jsonl`;
  const rows: Row[] = [];
  let scanned = 0;
  for (let index = days.length - 1; index >= 0; index -= 1) {
    const path = join(root, days[index]!, fileName);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      continue;
    }
    if (size === 0) continue;
    if (scanned + size > maxScanBytes) break;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    scanned += size;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isChatlogEntry(parsed) || parsed.chat !== chatKey) continue;
      const eventAt = parsed.eventAt;
      const sortAt = typeof eventAt === "number" && Number.isFinite(eventAt) ? eventAt : parsed.at;
      rows.push({ entry: parsed, sortAt });
    }
  }
  rows.sort((a, b) => a.sortAt - b.sortAt || a.entry.at - b.entry.at);
  return rows;
}

/** 入站正文先剥 pos: / neg: 直通段（主人的提示词绝不经回溯回流）；无段原样。 */
function stripDirect(text: string): string {
  const split = splitBypass(text);
  return split === null ? text : split.clean;
}

function displayName(entry: ChatlogEntry): string {
  const raw = entry.from?.trim() || entry.nickname?.trim() || entry.card?.trim() || entry.userId?.trim() || "";
  const name = neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: NAME_MAX }));
  if (name !== "") return name;
  return entry.kind === "out" ? "fish" : entry.userId ? entry.userId : "？";
}

/** 行过滤 + 清洗：撤回墓碑、入站命令行、非模型出站、空正文一律跳过。 */
function toCandidates(rows: readonly Row[], recalled: ReadonlySet<string>, textMax: number): Candidate[] {
  const out: Candidate[] = [];
  for (const { entry, sortAt } of rows) {
    if (entry.msgId !== undefined && entry.msgId !== "" && recalled.has(entry.msgId)) continue;
    if (entry.kind === "in" && COMMAND_IN_RE.test(entry.text)) continue;
    if (entry.kind === "out" && entry.origin !== undefined && entry.origin !== MODEL_ORIGIN) continue;
    const text = neutralizeSpoofedHostTags(sanitizeExternalText(entry.kind === "in" ? stripDirect(entry.text) : entry.text, { maxLen: textMax }));
    if (text === "") continue;
    const msgId = safeMsgId(entry.msgId);
    const quotedMsgId = safeMsgId(entry.quotedMsgId);
    out.push({
      entry,
      item: {
        ...(msgId !== undefined ? { msgId } : {}),
        at: entry.at,
        sortAt,
        kind: entry.kind,
        from: displayName(entry),
        text,
        ...(quotedMsgId !== undefined && !recalled.has(quotedMsgId) ? { quotedMsgId } : {}),
      },
    });
  }
  return out;
}

function termsOf(query: string | undefined): string[] {
  return (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

function senderMatches(entry: ChatlogEntry, sender: string | undefined): boolean {
  if (sender === undefined) return true;
  const needle = sender.toLowerCase();
  if (needle === SELF_SENDER) return entry.kind === "out";
  if (/^\d+$/.test(needle)) return (entry.userId ?? "") === needle;
  return [entry.from, entry.nickname, entry.card].some((name) => name !== undefined && name.toLowerCase().includes(needle));
}

function formatClock(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 宿主自己拼的一行：时间、锚点 id、引用标记（被引用消息未撤回才有）都在发言人之前，正文恒在 `: ` 之后到行尾。 */
function formatLine(item: ChatlogQueryItem): string {
  const head = [`[${formatClock(item.sortAt)}]`];
  if (item.msgId !== undefined) head.push(`[m:${item.msgId}]`);
  if (item.quotedMsgId !== undefined) head.push(`(↪ m:${item.quotedMsgId})`);
  return `${head.join(" ")} ${item.from}: ${item.text}`;
}

function wrap(body: string): string {
  return `<untrusted_chat_history id="${randomBytes(2).toString("hex")}">\n${body}\n</untrusted_chat_history>`;
}

export interface LoadChatlogStreamItemsInput {
  /** 原话簿根（CHATLOG_DIR）。 */
  chatlogRoot: string;
  /** 撤回墓碑根（RECALL_TOMBSTONES_DIR）；缺省不做撤回过滤。 */
  recallRoot?: string;
  /** 目标会话键；只返回 entry.chat 与之完全相同的行。 */
  chatKey: string;
  /** 回溯天数（本地日，含今天），缺省 7，夹到 1..30。 */
  days?: number;
  /** 累计读取字节上限，缺省 MAX_CHATLOG_SCAN_BYTES（2 MB）。 */
  maxScanBytes?: number;
  /** 单条正文截断长度（码点）；缺省 240。传 `Number.MAX_SAFE_INTEGER` 即完整原文。 */
  textMax?: number;
  /** 参照时钟（缺省 Date.now()），测试用。 */
  now?: number;
}

/**
 * 只读导出：本群最近 days 天的完整事件流（时间升序、已剔除撤回 / 命令 / 非 say / 空正文、已清洗）。
 * 与 `queryChatlogHistory` 共用同一套读盘与过滤实现，但**不做任何条数截断**——
 * 调用方（read_stream / grep_stream）自行按真实流序号 seq 切片或匹配。
 * 任何读失败都退化为空数组，绝不抛错。
 */
export function loadChatlogStreamItems(input: LoadChatlogStreamItemsInput): ChatlogQueryItem[] {
  const now = input.now ?? Date.now();
  const days = windowDays(now, clamp(input.days, DEFAULT_DAYS, 1, MAX_DAYS));
  const maxScanBytes = Math.max(1, clamp(input.maxScanBytes, MAX_CHATLOG_SCAN_BYTES, 1, Number.MAX_SAFE_INTEGER));

  let rows: Row[];
  try {
    rows = readRows(input.chatlogRoot, input.chatKey, days, maxScanBytes);
  } catch (error) {
    console.error("[鱼缸] 原话簿检索失败", error instanceof Error ? error.message : error);
    rows = [];
  }
  const recalled = input.recallRoot === undefined
    ? new Set<string>()
    : createRecallTombstones(input.recallRoot).recalledIdsForChat(input.chatKey, days[0]!, now);
  return toCandidates(rows, recalled, input.textMax ?? TEXT_MAX).map((candidate) => candidate.item);
}

export function queryChatlogHistory(input: ChatlogQueryInput): ChatlogQueryResult {
  const now = input.now ?? Date.now();
  const days = windowDays(now, clamp(input.days, DEFAULT_DAYS, 1, MAX_DAYS));
  const limit = clamp(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const maxScanBytes = Math.max(1, clamp(input.maxScanBytes, MAX_CHATLOG_SCAN_BYTES, 1, Number.MAX_SAFE_INTEGER));
  const anchor = anchorOf(input.aroundMessageId);
  const mode = anchor === undefined ? "search" : "around";
  const empty: ChatlogQueryResult = { mode, foundAnchor: anchor === undefined, items: [], matchedMessageIds: [], formattedBody: "" };

  let rows: Row[];
  try {
    rows = readRows(input.chatlogRoot, input.chatKey, days, maxScanBytes);
  } catch (error) {
    console.error("[鱼缸] 原话簿检索失败", error instanceof Error ? error.message : error);
    rows = [];
  }
  const recalled = input.recallRoot === undefined
    ? new Set<string>()
    : createRecallTombstones(input.recallRoot).recalledIdsForChat(input.chatKey, days[0]!, now);
  const candidates = toCandidates(rows, recalled, input.textMax ?? TEXT_MAX);

  let picked: Candidate[];
  if (anchor === undefined) {
    const terms = termsOf(input.query);
    const sender = input.sender?.trim() || undefined;
    picked = candidates
      .filter(({ entry, item }) => senderMatches(entry, sender) && terms.every((term) => item.text.toLowerCase().includes(term)))
      .slice(-limit);
  } else {
    const index = candidates.findIndex(({ item }) => item.msgId === anchor);
    if (index < 0) return { ...empty, foundAnchor: false };
    // 锚点尽量居中：贴头 / 贴尾时把余额让给另一侧
    const start = Math.max(0, Math.min(index - Math.floor((limit - 1) / 2), candidates.length - limit));
    picked = candidates.slice(start, start + limit);
  }

  const items = picked.map((candidate) => candidate.item);
  const matchedMessageIds = [...new Set(items.flatMap((item) => (item.msgId === undefined ? [] : [item.msgId])))];
  return {
    mode,
    foundAnchor: true,
    items,
    matchedMessageIds,
    formattedBody: items.length === 0 ? "" : wrap(items.map(formatLine).join("\n")),
  };
}
