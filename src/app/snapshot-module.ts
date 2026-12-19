/**
 * 每日低频群快照调度（实现 RuntimeModule）：每 10 分钟检查一次本地时间，到 04:30 后对白名单内的纯数字群
 * 串行采集「成员全量档案 / 精华 / 相册」并原子落盘到 <snapshotRoot>/<localDay>/<groupId>.json。
 *
 * 调度不变量：
 *  - 只在 onStart() 创建定时器（零加载期副作用），onStop() 清定时器并经 AbortController 立即中止在途 sleep / RPC；
 *  - 当天已有快照文件的群幂等跳过（重启不重复拉取）；三项全失败的群不落盘、下个 tick 自动重试且不重拉已成功群；
 *  - GROUPS 为空时零 RPC、不扫全群（零风控红线）；OneBot 未连接时整轮跳过；
 *  - 「当日」按每次 tick 的 now() 现算：拨动时钟跨本地零点进入次日 04:30 自然拍新一天的快照。
 */
import { existsSync } from "node:fs";
import type { RuntimeModule } from "./module.ts";
import { abortableSleep, captureGroupSnapshot, snapshotFilePath, writeGroupSnapshotAtomic, type SnapshotSource } from "../records/snapshots.ts";
import { localDay } from "../records/usage.ts";

export interface SnapshotModuleDeps {
  snapshotRoot: string;
  /** QQ 群白名单（.env GROUPS）；空数组 = 不扫全群。每次 tick 现读，热配置口径。 */
  groups: () => readonly string[];
  source: SnapshotSource;
  log?: (message: string) => void;
  now?: () => number;
  /** 触发时刻（本地 HH:mm），缺省 04:30。 */
  at?: string;
  /** 检查间隔（毫秒），缺省 10 分钟。 */
  checkIntervalMs?: number;
  /** 群间等待（毫秒），缺省 3000。 */
  groupDelayMs?: number;
  /** 群内三项之间的步间等待（毫秒），缺省 1000。 */
  stepDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

const DEFAULT_AT = "04:30";
const DEFAULT_CHECK_INTERVAL_MS = 10 * 60_000;
const DEFAULT_GROUP_DELAY_MS = 3000;
const DEFAULT_STEP_DELAY_MS = 1000;
const NUMERIC_GROUP_ID = /^\d+$/;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:mm" → 当日分钟数；格式非法直接抛错（配置错误要在构造期就暴露）。 */
function minutesOfDay(at: string): number {
  const match = CLOCK_TIME.exec(at);
  if (!match) throw new Error(`快照触发时刻非法：${JSON.stringify(at)}（应为 HH:mm）`);
  return Number(match[1]) * 60 + Number(match[2]);
}

export function createSnapshotModule(deps: SnapshotModuleDeps): RuntimeModule & { runDueOnce(): Promise<void> } {
  const {
    snapshotRoot,
    groups,
    source,
    log = () => {},
    now = () => Date.now(),
    at = DEFAULT_AT,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    groupDelayMs = DEFAULT_GROUP_DELAY_MS,
    stepDelayMs = DEFAULT_STEP_DELAY_MS,
    sleep = abortableSleep,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = deps;
  const dueMinutes = minutesOfDay(at);

  let timer: ReturnType<typeof setInterval> | undefined;
  /** 在途这一轮的中止控制器；onStop 时 abort。 */
  let controller: AbortController | undefined;
  /** 防重入：同一时刻只允许一轮 due run。 */
  let inFlight: Promise<void> | undefined;

  function dueAt(nowMs: number): boolean {
    const d = new Date(nowMs);
    return d.getHours() * 60 + d.getMinutes() >= dueMinutes;
  }

  async function runDue(): Promise<void> {
    const nowMs = now();
    if (!dueAt(nowMs)) return;
    // 白名单去重 + 只认纯数字群号（非法群号在拼路径前就被挡住）
    const targets = [...new Set(groups())].filter((groupId) => NUMERIC_GROUP_ID.test(groupId));
    if (targets.length === 0) return;
    const signal = controller!.signal;
    const day = localDay(nowMs);
    log(`群快照开始：${day}，共 ${targets.length} 个群`);
    for (const [index, groupId] of targets.entries()) {
      if (signal.aborted) return;
      if (!source.isConnected()) {
        log("群快照跳过：OneBot 未连接");
        return;
      }
      if (existsSync(snapshotFilePath(snapshotRoot, day, groupId))) continue;
      const outcome = await captureGroupSnapshot(source, groupId, { now: () => nowMs, stepDelayMs, sleep, signal }).then(
        (result) => result,
        // 采集本身抛错（理论上只剩非法群号，前面已过滤）：当作本群本轮失败，继续下一群
        (error: unknown) => {
          log(`群 ${groupId} 快照采集异常：${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        },
      );
      if (signal.aborted) return;
      if (outcome === undefined) {
        // 已记日志，下个 tick 重试
      } else if (outcome.allFailed) {
        log(`群 ${groupId} 三项全部失败，本 tick 不落盘，下个 tick 自动重试`);
      } else {
        try {
          log(`群 ${groupId} 快照已写入 ${writeGroupSnapshotAtomic(snapshotRoot, outcome.snapshot)}`);
        } catch (error) {
          log(`群 ${groupId} 快照写盘失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (index < targets.length - 1) {
        try {
          await sleep(groupDelayMs, signal);
        } catch {
          return;
        }
      }
    }
  }

  function runDueOnce(): Promise<void> {
    if (inFlight) return inFlight;
    controller = new AbortController();
    const current = controller;
    const run = runDue()
      .catch((error: unknown) => {
        log(`群快照调度异常：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (controller === current) controller = undefined;
        inFlight = undefined;
      });
    inFlight = run;
    return run;
  }

  return {
    name: "snapshot",

    onStart() {
      if (timer) clearIntervalFn(timer);
      timer = setIntervalFn(() => {
        void runDueOnce();
      }, checkIntervalMs);
      timer.unref?.();
    },

    async onStop() {
      if (timer) {
        clearIntervalFn(timer);
        timer = undefined;
      }
      controller?.abort(new Error("停机"));
      if (inFlight) await inFlight;
    },

    runDueOnce,
  };
}
