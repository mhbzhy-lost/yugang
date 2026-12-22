/**
 * 消息撤回墓碑账本（recall_messages 计划 · Task 1）。
 *
 * 协议端只推一次「某人撤回了一条消息」的通知，不回传原话；要让历史检索（./chatlog-query.ts）把已撤回的原话
 * 剔掉，只能在通知到达时把「哪个会话的哪条消息被撤回了」落一行墓碑。目录结构与原话簿完全一致
 * （<root>/<localDay(at)>/<chatlogFileNameOf(chat)>.jsonl，按撤回发生日切日）；读取端按 [fromDay .. 今日] 逐日扫描，
 * 所以「前日消息次日撤回」一样落在检索窗口内。
 *
 * 只追加、只读、绝不抛错：写入失败只告警并返回 false（采集是旁路，不能成为入站链路的单点）。
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { localDay } from "./usage.ts";
import { chatlogFileNameOf } from "./chatlog.ts";

export { chatlogFileNameOf };

export interface RecallTombstone {
  /** 宿主收到撤回通知的本地时钟（毫秒）；按 localDay(at) 切日。 */
  at: number;
  /** 被撤回消息所在会话键（qq:group:<群号> / qq:private:<QQ 号>）。 */
  chat: string;
  /** 被撤回的消息 id（协议端 message_id）。 */
  msgId: string;
  /** 撤回者 / 消息原作者的 QQ 号（有值才写）。 */
  userId?: string;
  /** 群撤回的操作者 QQ 号（有值才写）。 */
  operatorId?: string;
}

/** 单次窗口扫描最多跨的天数（非法 / 过早的 fromDay 不至于死循环）。 */
const MAX_SCAN_DAYS = 400;

function isTombstone(value: unknown): value is RecallTombstone {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record["at"] === "number"
    && Number.isFinite(record["at"])
    && typeof record["chat"] === "string"
    && record["chat"] !== ""
    && typeof record["msgId"] === "string"
    && record["msgId"] !== "";
}

/** `YYYY-MM-DD`（本地日）→ 当日本地午夜的 Date；格式或范围非法返回 undefined。 */
function dayStart(day: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) || localDay(date.getTime()) !== day ? undefined : date;
}

export function createRecallTombstones(root: string) {
  return {
    append(entry: RecallTombstone): boolean {
      if (!isTombstone(entry)) return false;
      try {
        const dir = join(root, localDay(entry.at));
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, `${chatlogFileNameOf(entry.chat)}.jsonl`), `${JSON.stringify(entry)}\n`);
        return true;
      } catch (error) {
        console.error("[鱼缸] 撤回墓碑写入失败", error instanceof Error ? error.message : error);
        return false;
      }
    },

    /** 某会话在 [fromDay .. localDay(now)] 内被撤回的消息 id；逐行强校验 chat（不同会话键可撞同一文件名），坏行跳过，读失败按无墓碑处理。 */
    recalledIdsForChat(chatKey: string, fromDay: string, now: number = Date.now()): Set<string> {
      const out = new Set<string>();
      const start = dayStart(fromDay);
      if (start === undefined) return out;
      const fileName = `${chatlogFileNameOf(chatKey)}.jsonl`;
      const today = localDay(now);
      const cursor = new Date(start.getTime());
      for (let scanned = 0; scanned < MAX_SCAN_DAYS; scanned += 1) {
        const day = localDay(cursor.getTime());
        if (day > today) break;
        let raw = "";
        try {
          raw = readFileSync(join(root, day, fileName), "utf8");
        } catch {
          raw = "";
        }
        for (const line of raw.split("\n")) {
          if (line.trim() === "") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (isTombstone(parsed) && parsed.chat === chatKey) out.add(parsed.msgId);
        }
        if (day === today) break;
        cursor.setDate(cursor.getDate() + 1);
      }
      return out;
    },
  };
}
