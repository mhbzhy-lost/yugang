/**
 * 群 notice 事件流水：按群按本地日把结构化群通知追加进 var/events/。
 *
 * 路径：<root>/<localDay(at)>/qq_group_<groupId>.jsonl（只追加）。这是纯采集数据，鱼自己看不到（没有读文件工具）。
 * 白名单语义：allowedGroups 非空集合时只写白名单内的群；空集合 / 不传 = 不过滤（单测 / 无白名单配置）；
 * 但无论哪种配置，非纯数字 groupId 一律拒绝（防路径穿越，私聊事件也不在本模块口径内）。
 * 任何写入失败只记日志返回 false，绝不向入站链路抛错。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GroupNoticeEvent } from "../qq/types.ts";
import { localDay } from "./usage.ts";

/** 纯数字群号（与 snapshotFilePath 同一口径）。 */
const NUMERIC_GROUP_ID = /^\d+$/;

export function createEventLog(root: string, allowedGroups?: ReadonlySet<string>) {
  return {
    /** 追加一条群通知；被白名单 / 非法群号拒绝或写盘失败返回 false。 */
    append(event: GroupNoticeEvent): boolean {
      try {
        if (!NUMERIC_GROUP_ID.test(event.groupId)) return false;
        if (allowedGroups && allowedGroups.size > 0 && !allowedGroups.has(event.groupId)) return false;
        if (!Number.isFinite(event.at)) return false;
        const dir = join(root, localDay(event.at));
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, `qq_group_${event.groupId}.jsonl`), `${JSON.stringify(event)}\n`);
        return true;
      } catch (error) {
        console.error("[鱼缸] 群事件流水写入失败", error instanceof Error ? error.message : error);
        return false;
      }
    },
  };
}
