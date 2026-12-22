/**
 * 原话簿：按群按天把流水写进 var/chatlog/。
 *
 * 只记「谁说了什么」和「鱼说了什么」，不记 thinking 和 tool 结果。
 * 这是给运维 skill 做 digest 用的；鱼没有读文件的工具，只能经历史检索内核（./chatlog-query.ts）
 * 读到按会话过滤、清洗后的片段（recall_messages）。
 *
 * v2（群数据采集 Phase 1）：在原 5 个必填字段之外追加全部可选的结构化字段，只有有值的才进 JSON
 * （undefined / 空数组 / 空对象一律省略），v1 旧行与 v1 调用方写出的行逐字节不变，weeklyStats 零感知。
 * v3（recall_messages 计划）：出站行追加 origin（按 outbox key 前缀机械标注），历史检索只放行模型的 say_* 出站。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { localDay } from "./usage.ts";

/** QQ 小表情（face 段）的留档形态（与 src/qq/types.ts 的 FaceSegmentRef 结构对齐）。 */
export interface ChatlogFaceRef {
  id: string;
  resultId?: string;
  chainCount?: number;
}

/** 商城大表情（mface 段）的留档形态（与 src/qq/types.ts 的 MfaceSegmentRef 结构对齐）。 */
export interface ChatlogMfaceRef {
  emojiId: string;
  emojiPackageId?: string;
  summary?: string;
}

/** 入站附件（图片 / 视频 ref 相对 mediaRoot；hasVoice 来自 parseEvent 阶段的标志，不依赖水合后已清空的 recordSegments）。 */
export interface ChatlogAttachments {
  images?: string[];
  videos?: string[];
  hasVoice?: boolean;
  voiceTranscript?: string;
  cards?: { title: string; url?: string }[];
}

/**
 * 出站来源（按 outbox key 前缀机械判定，见 outboundOriginOf）：
 * say = 模型 say_* 发言；cmd = `/命令` 机械回执与开场白；metadata = look 图片元数据回执；
 * coding = dispatch_coding 派单产物；subagent = 其它派单产物与画图 / 动图成品；system = 在途 / 阶段 / 重启 / 周报等宿主机械提示。
 */
export type ChatlogOrigin = "say" | "cmd" | "metadata" | "coding" | "subagent" | "system";

export interface ChatlogEntry {
  at: number;
  chat: string;
  from: string;
  text: string;
  kind: "in" | "out";
  // v2 可选结构化字段（有值才写）
  /** 协议端消息 id（入站 messageId；出站 sendText 逐条返回的 msgId）。 */
  msgId?: string;
  /** 协议端消息序号（message_seq）。 */
  msgSeq?: number;
  /** 协议端消息时间（毫秒；at 仍是宿主写入时钟，保持 v1 口径）。 */
  eventAt?: number;
  /** 发送者 QQ 号（入站）。 */
  userId?: string;
  /** 发送者 QQ 昵称原文（入站；from 仍是「群名片优先」的展示名）。 */
  nickname?: string;
  /** 发送者群名片原文（入站）。 */
  card?: string;
  /** 发送者群内身份（入站）。 */
  role?: "owner" | "admin" | "member";
  /** 发送者群专属头衔（入站；协议帧 sender.title 或入站管线经群成员缓存补齐的值）。 */
  title?: string;
  /** 入站：被引用的消息 id；出站：首条文本附带的引用 id。 */
  quotedMsgId?: string;
  /** 入站：@ 目标 QQ 号（含 @鱼 与 all）；出站：首条文本附带的主动 @ 列表。 */
  mentions?: string[];
  faces?: ChatlogFaceRef[];
  mfaces?: ChatlogMfaceRef[];
  attachments?: ChatlogAttachments;
  /** 出站来源（v3；入站不写）。本次字段上线前的出站行没有该字段，历史检索视同模型发言。 */
  origin?: ChatlogOrigin;
}

/** 会话键 → 原话簿 / 撤回墓碑共用的文件名主干：连续的非 `[A-Za-z0-9._-]` 字符折叠成一个 `_`（不同会话键可能同名，读取端须逐行强校验 chat）。 */
export function chatlogFileNameOf(chat: string): string {
  return chat.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** outbox 幂等键 → 出站来源。键形态：模型 say_* 为 `<conversationId>:<callId>`；其余前缀见 src/commands、src/app/boot、src/app/lifecycle 与各派单工具。 */
export function outboundOriginOf(key: string): ChatlogOrigin {
  if (/^(?:cmd[-:]|opener:)/.test(key)) return "cmd";
  if (key.includes(":look-metadata:")) return "metadata";
  if (key.startsWith("dispatch-coding:")) return "coding";
  if (/^(?:dispatch-|news:)/.test(key) || /:(?:draw_remote(?:_fail)?|qwengen|wangif):/.test(key)) return "subagent";
  if (/^(?:busy|working|stage|restart-done|weekly):/.test(key)) return "system";
  return "say";
}

/** 空值判定：undefined / null / 空数组 / 空对象都算没值。 */
function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

/** 剥掉没值的键；attachments 再下探一层（images / videos / cards 全空时整个 attachments 也省略）。 */
function compactEntry(entry: ChatlogEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (isEmptyValue(value)) continue;
    if (key === "attachments" && typeof value === "object" && !Array.isArray(value)) {
      const inner: Record<string, unknown> = {};
      for (const [innerKey, innerValue] of Object.entries(value as Record<string, unknown>)) {
        if (!isEmptyValue(innerValue)) inner[innerKey] = innerValue;
      }
      if (Object.keys(inner).length === 0) continue;
      out[key] = inner;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function createChatlog(root: string) {
  return {
    append(entry: ChatlogEntry): void {
      try {
        const day = localDay(entry.at);
        const dir = join(root, day);
        mkdirSync(dir, { recursive: true });
        appendFileSync(
          join(dir, `${chatlogFileNameOf(entry.chat)}.jsonl`),
          `${JSON.stringify(compactEntry(entry))}\n`,
        );
      } catch (error) {
        console.error("[鱼缸] 原话簿写入失败", error instanceof Error ? error.message : error);
      }
    },
  };
}
