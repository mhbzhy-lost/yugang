/**
 * 按当前会话 `chatKey` 精确读取最近 N 天原话簿切片（供 `pi-srt` Worker 只读挂载）：
 * - 仅读 `<chatlogRoot>/<day>/<chatlogFileNameOf(chatKey)>.jsonl`；
 * - 逐行解析并强校验 `entry.chat === chatKey`，严禁混入其他群或任何其他私聊；
 * - 最多取最近 `maxLines` 行 / `maxBytes` 字节（默认 3 天 / 400 行 / 256 KB），按行边界截断；
 * - 目录缺失或读取失败时返回 `undefined`（fail-open，绝不抛错）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatlogFileNameOf } from "../records/chatlog.ts";
import { localDay } from "../records/usage.ts";

const DEFAULT_DAYS = 3;
const DEFAULT_MAX_LINES = 400;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReadOwnChatlogSliceOptions {
  readonly days?: number;
  readonly maxLines?: number;
  readonly maxBytes?: number;
  readonly now?: number;
}

export function readOwnChatlogSlice(
  chatlogRoot: string | undefined,
  chatKey: string,
  opts: ReadOwnChatlogSliceOptions = {},
): string | undefined {
  if (!chatlogRoot || !chatKey.trim()) return undefined;
  const days = Math.max(1, Math.min(7, Math.floor(opts.days ?? DEFAULT_DAYS)));
  const maxLines = Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_MAX_LINES));
  const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_MAX_BYTES));
  const now = opts.now ?? Date.now();
  const fileName = `${chatlogFileNameOf(chatKey)}.jsonl`;

  // 从今天倒序扫，收集满足 chatKey 精确匹配的行（最多 maxLines 条）
  const collectedNewestFirst: string[] = [];
  let totalBytes = 0;

  for (let i = 0; i < days; i += 1) {
    if (collectedNewestFirst.length >= maxLines || totalBytes >= maxBytes) break;
    const day = localDay(now - i * DAY_MS);
    const filePath = join(chatlogRoot, day, fileName);
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      const trimmed = lines[j]!.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if ((parsed as { chat?: unknown }).chat !== chatKey) continue;
      const lineBytes = Buffer.byteLength(trimmed, "utf8") + 1;
      if (totalBytes + lineBytes > maxBytes) {
        if (collectedNewestFirst.length === 0) return undefined;
        totalBytes = maxBytes;
        break;
      }
      collectedNewestFirst.push(trimmed);
      totalBytes += lineBytes;
      if (collectedNewestFirst.length >= maxLines) break;
    }
  }

  if (collectedNewestFirst.length === 0) return undefined;
  collectedNewestFirst.reverse();
  return `${collectedNewestFirst.join("\n")}\n`;
}
