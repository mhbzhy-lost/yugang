/**
 * 群周报与过期媒体定期清理模块（实现 RuntimeModule）。
 *
 * 零加载期副作用：定时器仅在 onStart() 创建、onStop() 清理。
 */
import { join } from "node:path";
import type { Fish } from "../harness.ts";
import type { RuntimeModule } from "../app/module.ts";
import { cleanupExpiredMedia, readJsonSafe, writeJsonAtomic } from "../app/runtime-helpers.ts";
import { formatChatKey, normalizeMasters, type MasterMap } from "../channel/address.ts";
import { localDay } from "./usage.ts";
import { renderWeekly, weeklyStatsAsync } from "./stats.ts";

const MEDIA_TTL_MS = 7 * 86_400_000;
const MEDIA_CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
const WEEKLY_CHECK_INTERVAL_MS = 30_000;

export interface WeeklyModuleDeps {
  homeDir: string;
  mediaRoot: string;
  readonly sandboxRoot?: string;
  masters: MasterMap;
  getWeeklyGroupId: () => string | undefined;
  getFish: () => Pick<Fish, "group" | "enqueue">;
  drainLoop: () => Promise<void>;
  now?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

export function createWeeklyModule(deps: WeeklyModuleDeps): RuntimeModule {
  const {
    homeDir,
    mediaRoot,
    sandboxRoot,
    masters,
    getWeeklyGroupId,
    getFish,
    drainLoop,
    now = () => Date.now(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = deps;

  let weeklyTimer: ReturnType<typeof setInterval> | undefined;
  let mediaCleanupTimer: ReturnType<typeof setInterval> | undefined;
  let weeklyInProgress = false;

  const weeklyPath = join(homeDir, "weekly.json");
  const weekOf = (t: number) => {
    const d = new Date(t);
    const day = (d.getDay() + 6) % 7; // 周一为 0
    return localDay(t - day * 86_400_000);
  };

  return {
    name: "weekly",

    onStart() {
      if (weeklyTimer) clearIntervalFn(weeklyTimer);
      weeklyTimer = setIntervalFn(() => {
        if (weeklyInProgress) return;
        weeklyInProgress = true;
        void (async () => {
          try {
            const ts = now();
            const d = new Date(ts);
            if (d.getDay() !== 0 || d.getHours() < 21) return;
            const week = weekOf(ts);
            const rawDone = readJsonSafe<unknown[]>(weeklyPath, [], (v): v is unknown[] => Array.isArray(v));
            const done = new Set(rawDone.filter((item): item is string => typeof item === "string"));
            // 周报本期仅 QQ：发到 QQ 主人私聊（MASTER_QQ），统计指定 QQ 群
            const qqMaster = normalizeMasters(masters).qq;
            if (!qqMaster) return;
            const chatKey = formatChatKey("qq", "private", qqMaster);
            if (done.has(`${chatKey}:${week}`)) return;
            const weeklyGroupId = getWeeklyGroupId() ?? "";
            if (!weeklyGroupId) return;
            const groupKey = formatChatKey("qq", "group", weeklyGroupId);
            const stats = await weeklyStatsAsync(join(homeDir, "chatlog"), groupKey, ts);
            if (!stats) return;
            const fish = getFish();
            const conv = await fish.group(chatKey);
            // 先原子落 done 标记再入队（2026-12-17 全仓审查 F-207098efc932）：原先先入队后写标记，写失败时下个 tick
            // 会把整份周报再向主人私聊重发一遍。现在写失败则本 tick 什么都不发、下个 tick 原地重试；代价是
            // 「标记已写但入队失败」会漏掉本周周报——周报宁可少发一次，也不重复刷屏。
            done.add(`${chatKey}:${week}`);
            writeJsonAtomic(weeklyPath, [...done].slice(-200));
            for (const line of renderWeekly(stats)) {
              await fish.enqueue(conv.id, { items: [line], at: ts, key: `weekly:${week}:${line.slice(0, 8)}` });
            }
            await drainLoop();
          } finally {
            weeklyInProgress = false;
          }
        })().catch((error: unknown) => {
          console.error("[鱼缸] 周报发送失败", error instanceof Error ? error.message : error);
        });
      }, WEEKLY_CHECK_INTERVAL_MS);
      weeklyTimer.unref?.();

      if (mediaCleanupTimer) clearIntervalFn(mediaCleanupTimer);
      // 回调返回在途清理 Promise：宿主侧仍 fire-and-forget，但测试可以直接 await 定时器回调完成，不必靠固定 sleep 猜时序
      mediaCleanupTimer = setIntervalFn(() => {
        const run = cleanupExpiredMedia(mediaRoot, MEDIA_TTL_MS, now(), sandboxRoot ? { sandboxRoot } : {}).catch((error: unknown) => {
          console.error("[鱼缸] 过期媒体清理失败", error instanceof Error ? error.message : error);
        });
        return run;
      }, MEDIA_CLEANUP_INTERVAL_MS);
      mediaCleanupTimer.unref?.();
    },

    onStop() {
      if (weeklyTimer) {
        clearIntervalFn(weeklyTimer);
        weeklyTimer = undefined;
      }
      if (mediaCleanupTimer) {
        clearIntervalFn(mediaCleanupTimer);
        mediaCleanupTimer = undefined;
      }
    },
  };
}
