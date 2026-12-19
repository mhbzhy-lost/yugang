/**
 * 每日低频群快照：串行拉「成员全量档案 / 精华列表 / 相册元信息」三项只读接口，归一成 GroupDailySnapshot 原子落盘。
 *
 * 路径：<root>/<localDay>/<groupId>.json（groupId 纯数字、day 严格 YYYY-MM-DD，防路径穿越）。
 * RPC 失败 vs 合法空列表（关键不变量）：来源接口在底层失败时必须抛出（严禁吞成 []）——这里逐项 try/catch 记为
 * `{ ok: false, error }`；只有服务端明确返回空列表才记 `{ ok: true, count: 0, items: [] }`。
 * 三项全失败 → allFailed = true，调用方不落盘、下个 tick 重试；至少一项成功即可落盘。
 * 原子写复用 src/lib/fs.ts 的 writeJsonAtomic（同目录 `<file>.<pid>.<rand>.tmp` + renameSync），不另造一份。
 */
import { join } from "node:path";
import type { EssenceMessageRecord, GroupAlbumRecord, GroupMemberRecord } from "../qq/types.ts";
import { writeJsonAtomic } from "../lib/fs.ts";
import { localDay } from "./usage.ts";

/** 纯数字群号（与 events.ts 同一口径）。 */
const NUMERIC_GROUP_ID = /^\d+$/;
/** 本地日：YYYY-MM-DD。 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 单项采集结果：成功（含合法 0 条）或失败（error 为归一后的字符串）。 */
export type SnapshotItem<T> = { ok: true; count: number; items: T[] } | { ok: false; error: string };

export interface GroupDailySnapshot {
  schema: 1;
  groupId: string;
  /** localDay(capturedAt)。 */
  day: string;
  capturedAt: number;
  members: SnapshotItem<GroupMemberRecord>;
  essence: SnapshotItem<EssenceMessageRecord>;
  albums: SnapshotItem<GroupAlbumRecord>;
}

/** 快照数据来源：OneBot 的三个只读查询（底层失败必须抛出，不得吞成 []）。 */
export interface SnapshotSource {
  isConnected(): boolean;
  groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]>;
  groupEssenceList(groupId: number, signal?: AbortSignal): Promise<EssenceMessageRecord[]>;
  groupAlbumList(groupId: number, signal?: AbortSignal): Promise<GroupAlbumRecord[]>;
}

/** 快照文件路径；非法群号 / 日期直接抛错（唯一会拼出落盘路径的地方）。 */
export function snapshotFilePath(root: string, day: string, groupId: string): string {
  if (!NUMERIC_GROUP_ID.test(groupId)) throw new Error(`快照群号非法：${JSON.stringify(groupId)}`);
  if (!DAY_RE.test(day)) throw new Error(`快照日期非法：${JSON.stringify(day)}`);
  return join(root, day, `${groupId}.json`);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error === undefined || error === null) return "unknown";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 默认步间 sleep：可中止，abort 立即退出，不等满时长（snapshot-module 的群间等待同用这一个）。 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("已中止"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("已中止"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface CaptureOptions {
  now?: () => number;
  /** 步间等待（毫秒），三项之间各等一次；默认 1000。 */
  stepDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

const ABORTED = { ok: false, error: "已中止" } as const;

/**
 * 串行采集三项（成员 → 精华 → 相册），步间可中止 sleep，signal 一路透传给 sleep 与 RPC。
 * 单项失败只降级该项、不中断其余项；signal 中止（无论发生在 sleep 还是 RPC 里）立即停止后续步骤，
 * 尚未执行的项目保留 `{ ok: false, error: "已中止" }`。
 */
export async function captureGroupSnapshot(
  source: SnapshotSource,
  groupId: string,
  opts: CaptureOptions = {},
): Promise<{ snapshot: GroupDailySnapshot; allFailed: boolean }> {
  if (!NUMERIC_GROUP_ID.test(groupId)) throw new Error(`快照群号非法：${JSON.stringify(groupId)}`);
  const { now = () => Date.now(), stepDelayMs = 1000, sleep = abortableSleep, signal } = opts;
  const capturedAt = now();
  const numericGroupId = Number(groupId);
  const snapshot: GroupDailySnapshot = {
    schema: 1,
    groupId,
    day: localDay(capturedAt),
    capturedAt,
    members: { ...ABORTED },
    essence: { ...ABORTED },
    albums: { ...ABORTED },
  };
  const steps = [
    ["members", () => source.groupMembersFull(numericGroupId, signal)],
    ["essence", () => source.groupEssenceList(numericGroupId, signal)],
    ["albums", () => source.groupAlbumList(numericGroupId, signal)],
  ] as const;
  for (const [key, run] of steps) {
    try {
      signal?.throwIfAborted();
      const items = await run();
      snapshot[key] = { ok: true, count: items.length, items };
    } catch (error) {
      snapshot[key] = { ok: false, error: errorText(error) };
      // RPC 自身被中止：立即停，不再 sleep、不再发后续请求
      if (signal?.aborted) break;
    }
    if (key === "albums") break;
    try {
      await sleep(stepDelayMs, signal);
    } catch {
      // sleep 期间被中止：立即停
      break;
    }
  }
  const allFailed = snapshot.members.ok === false && snapshot.essence.ok === false && snapshot.albums.ok === false;
  return { snapshot, allFailed };
}

/** 原子写盘：同目录临时文件 + rename，目录里绝不留 .tmp 半截；返回成品路径。 */
export function writeGroupSnapshotAtomic(root: string, snapshot: GroupDailySnapshot): string {
  const target = snapshotFilePath(root, snapshot.day, snapshot.groupId);
  writeJsonAtomic(target, snapshot, { trailingNewline: true });
  return target;
}
