/**
 * 每日群快照 RuntimeModule 调度（Phase 1 · Task 5）。
 *
 * 锁定：
 *  - 04:29 不触发、04:30 触发并串行写盘所有白名单群；同日二次 runDueOnce 幂等跳过；跨本地零点进入次日 04:30 自动拍新一天的快照；
 *  - 某群三项全失败不写当天文件，下次 runDueOnce 自动重试该群且不重拉已成功群；groups() 为空时零 RPC、不扫全群；
 *  - isConnected() === false 跳过；构造时不建 timer，仅 onStart 建、onStop 清并通过 AbortController 立即中止在途 sleep / RPC；
 *  - 源码接线守卫：state.ts 创建 eventLog 并挂入 OneBot 的 onGroupNotice；runtime.ts 在 startEngage / stopEngage 联动 snapshotModule。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSnapshotModule, type SnapshotModuleDeps } from "../src/app/snapshot-module.ts";
import type { EssenceMessageRecord, GroupAlbumRecord, GroupMemberRecord } from "../src/qq/types.ts";
import type { SnapshotSource } from "../src/records/snapshots.ts";
import { localDay } from "../src/records/usage.ts";

const MEMBER: GroupMemberRecord = {
  groupId: "42", userId: "2000", nickname: "张三", card: "老张", role: "admin", title: "", level: "1", qqLevel: 20,
  sex: "male", age: 18, area: "", joinTime: 1, lastSentTime: 2, titleExpireTime: 0, shutUpTimestamp: 0,
  unfriendly: false, cardChangeable: true, isRobot: false,
};
const ESSENCE: EssenceMessageRecord = { messageId: "7", senderId: "2000", senderNickname: "张三", senderTime: 1, operatorId: "1000", operatorNickname: "群主", operatorTime: 2, preview: "原文" };
const ALBUM: GroupAlbumRecord = { album_id: "a1", albumId: "a1" };

/** 本地时刻 → 时间戳（2026-12-19 为基准日）。 */
function at(dayOffset: number, hours: number, minutes: number): number {
  return new Date(2026, 11, 19 + dayOffset, hours, minutes, 0).getTime();
}

/** 可编程的假来源：记录调用序列（群号:项），可按群配置「全失败」。 */
function fakeSource(opts: { connected?: boolean; failGroups?: Set<string> } = {}) {
  const calls: string[] = [];
  const source: SnapshotSource = {
    isConnected: () => opts.connected !== false,
    async groupMembersFull(groupId) {
      calls.push(`${groupId}:members`);
      if (opts.failGroups?.has(String(groupId))) throw new Error("OneBot 未连接");
      return [{ ...MEMBER, groupId: String(groupId) }];
    },
    async groupEssenceList(groupId) {
      calls.push(`${groupId}:essence`);
      if (opts.failGroups?.has(String(groupId))) throw new Error("超时");
      return [ESSENCE];
    },
    async groupAlbumList(groupId) {
      calls.push(`${groupId}:album`);
      if (opts.failGroups?.has(String(groupId))) throw new Error("get_qun_album_list 响应非相册列表");
      return [ALBUM];
    },
  };
  return { source, calls };
}

type Clock = { now: number };
type SleepCall = { ms: number; signal: AbortSignal | undefined };

/** 装 rig：可控时钟、可观测 sleep（缺省立即返回）、可控定时器。 */
function makeRig(source: SnapshotSource, groups: () => string[], extra: Partial<Omit<SnapshotModuleDeps, "snapshotRoot" | "groups" | "source">> = {}) {
  const clock: Clock = { now: at(0, 4, 29) };
  const sleeps: SleepCall[] = [];
  const timers: Array<{ ms: number; cleared: boolean; tick: () => void }> = [];
  const logs: string[] = [];
  const root = join(mkdtempSync(join(tmpdir(), "yg-snapmod-")), "snapshots");
  const mod = createSnapshotModule({
    snapshotRoot: root,
    groups,
    source,
    log: (message) => logs.push(message),
    now: () => clock.now,
    sleep: async (ms, signal) => {
      sleeps.push({ ms, signal });
    },
    setIntervalFn: (fn, ms) => {
      const handle = { ms, cleared: false, tick: fn as () => void };
      timers.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
    ...extra,
  });
  return { mod, clock, sleeps, timers, logs, root };
}

const filesOf = (root: string, day: string): string[] => (existsSync(join(root, day)) ? readdirSync(join(root, day)).sort() : []);

test("04:29 不触发、04:30 触发并串行写盘所有白名单群（群间 ≥ 3s、步间 ≥ 1s）；同日二次 runDueOnce 幂等跳过", async () => {
  const { source, calls } = fakeSource();
  const { mod, clock, sleeps, root } = makeRig(source, () => ["42", "43", "42", "../bad", "", "abc"]);
  const DAY = localDay(clock.now);
  try {
    await mod.runDueOnce();
    assert.deepEqual(calls, [], "04:29 未到触发时刻：零 RPC");
    assert.deepEqual(filesOf(root, DAY), []);

    clock.now = at(0, 4, 30);
    await mod.runDueOnce();
    assert.deepEqual(calls, ["42:members", "42:essence", "42:album", "43:members", "43:essence", "43:album"], "白名单内纯数字群按序串行；重复 / 非法群号被过滤");
    assert.deepEqual(filesOf(root, DAY), ["42.json", "43.json"], "每个群一份当天快照");
    // 步间 1000ms ×2 / 群，群间 3000ms ×1（最后一群之后不睡）
    assert.deepEqual(sleeps.map((s) => s.ms), [1000, 1000, 3000, 1000, 1000]);
    const written = JSON.parse(readFileSync(join(root, DAY, "42.json"), "utf8")) as { groupId: string; day: string; members: { ok: boolean; count: number } };
    assert.equal(written.groupId, "42");
    assert.equal(written.day, DAY);
    assert.deepEqual(written.members, { ok: true, count: 1, items: [{ ...MEMBER, groupId: "42" }] });

    // 同日再跑：文件已存在 → 幂等跳过，零新增 RPC
    calls.length = 0;
    sleeps.length = 0;
    clock.now = at(0, 9, 0);
    await mod.runDueOnce();
    await mod.runDueOnce();
    assert.deepEqual(calls, []);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(filesOf(root, DAY), ["42.json", "43.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("跨本地零点进入次日 04:30 自动拍新一天的快照（当日文件不存在判定按 now() 现算）", async () => {
  const { source, calls } = fakeSource();
  const { mod, clock, root } = makeRig(source, () => ["42"]);
  try {
    clock.now = at(0, 4, 30);
    await mod.runDueOnce();
    const day1 = localDay(clock.now);
    assert.deepEqual(filesOf(root, day1), ["42.json"]);

    // 当天 23:59 再跑：不重复
    calls.length = 0;
    clock.now = at(0, 23, 59);
    await mod.runDueOnce();
    assert.deepEqual(calls, []);

    // 次日 04:29：新一天但未到点 → 不拍
    clock.now = at(1, 4, 29);
    await mod.runDueOnce();
    assert.deepEqual(calls, [], "次日 04:29 未到触发时刻");

    // 次日 04:30：拍新一天的快照，旧日文件原样保留
    clock.now = at(1, 4, 30);
    await mod.runDueOnce();
    assert.deepEqual(calls, ["42:members", "42:essence", "42:album"], "新的一天重新采集");
    const day2 = localDay(clock.now);
    assert.notEqual(day2, day1);
    assert.deepEqual(filesOf(root, day1), ["42.json"]);
    assert.deepEqual(filesOf(root, day2), ["42.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("某群三项全失败不写当天文件，下次 runDueOnce 自动重试该群且不重拉已成功群", async () => {
  const failGroups = new Set(["43"]);
  const { source, calls } = fakeSource({ failGroups });
  const { mod, clock, logs, root } = makeRig(source, () => ["42", "43"]);
  const DAY = localDay(clock.now);
  try {
    clock.now = at(0, 4, 30);
    await mod.runDueOnce();
    assert.deepEqual(filesOf(root, DAY), ["42.json"], "全失败的群不落盘");
    assert.ok(logs.some((line) => line.includes("43") && (line.includes("重试") || line.includes("失败"))), "失败记日志");
    assert.deepEqual(calls, ["42:members", "42:essence", "42:album", "43:members", "43:essence", "43:album"], "失败的群三项都尝试过（单项失败不连坐其余项）");

    // 下一 tick：协议恢复 → 只重拉 43，42 不重拉
    calls.length = 0;
    failGroups.delete("43");
    await mod.runDueOnce();
    assert.deepEqual(calls, ["43:members", "43:essence", "43:album"], "只重试失败群，已成功的 42 不重拉");
    assert.deepEqual(filesOf(root, DAY), ["42.json", "43.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("groups() 返回空数组时零 RPC、不扫全群、不建目录", async () => {
  const { source, calls } = fakeSource();
  const { mod, clock, root } = makeRig(source, () => []);
  try {
    clock.now = at(0, 4, 30);
    await mod.runDueOnce();
    assert.deepEqual(calls, []);
    assert.equal(existsSync(root), false, "连根目录都不建");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isConnected() === false 时跳过（零 RPC、不建目录）；恢复后同日再跑照常拍", async () => {
  const { source, calls } = fakeSource({ connected: false });
  const { mod, clock, logs, root } = makeRig(source, () => ["42"]);
  try {
    clock.now = at(0, 4, 30);
    await mod.runDueOnce();
    assert.deepEqual(calls, []);
    assert.equal(existsSync(root), false);
    assert.ok(logs.some((line) => line.includes("未连接")));
    (source as { isConnected: () => boolean }).isConnected = () => true;
    await mod.runDueOnce();
    assert.deepEqual(calls, ["42:members", "42:essence", "42:album"]);
    assert.deepEqual(filesOf(root, localDay(clock.now)), ["42.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("构造时不建 timer；仅 onStart 建（10 分钟）；onStop 清 timer 并经 AbortController 立即中止在途 sleep 与后续 RPC、不落盘", async () => {
  const { source, calls } = fakeSource();
  const root = join(mkdtempSync(join(tmpdir(), "yg-snapmod-stop-")), "snapshots");
  const timers: Array<{ ms: number; cleared: boolean; tick: () => void }> = [];
  const logs: string[] = [];
  // 真实可中止的 sleep：挂在 signal 的 abort 上，abort 前绝不返回
  let sleepAborted = 0;
  const mod = createSnapshotModule({
    snapshotRoot: root,
    groups: () => ["42"],
    source,
    log: (message) => logs.push(message),
    now: () => at(0, 4, 30),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        assert.ok(signal, "sleep 必须拿到模块的 signal");
        const onAbort = (): void => {
          sleepAborted += 1;
          reject(signal!.reason ?? new Error("已中止"));
        };
        if (signal!.aborted) return onAbort();
        signal!.addEventListener("abort", onAbort, { once: true });
      }),
    setIntervalFn: (fn, ms) => {
      const handle = { ms, cleared: false, tick: fn as () => void };
      timers.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  });
  try {
    assert.equal(timers.length, 0, "构造时不得创建定时器");
    await mod.onStart?.();
    assert.equal(timers.length, 1, "onStart 只建一个定时器");
    assert.equal(timers[0]!.ms, 10 * 60_000, "缺省每 10 分钟检查一次");

    // 定时器 tick 真的会触发一次 due run：第一项成功后挂在步间 sleep 上
    calls.length = 0;
    timers[0]!.tick();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["42:members"]);
    // 挂起期间再 runDueOnce / 再 tick：被防重入锁吞掉，不并发第二路 RPC
    const pending = mod.runDueOnce();
    timers[0]!.tick();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["42:members"], "在途时二次触发不重复采集");
    const started = Date.now();
    await mod.onStop?.();
    await pending;
    assert.ok(Date.now() - started < 2_000, "onStop 必须立即返回，不等 sleep 睡醒");
    assert.equal(sleepAborted, 1, "挂起的 sleep 被 abort");
    assert.deepEqual(calls, ["42:members"], "中止后不再发 essence / album");
    assert.deepEqual(filesOf(root, localDay(at(0, 4, 30))), [], "中止的在途快照不落盘");
    assert.equal(timers[0]!.cleared, true, "onStop 清掉定时器");
    await mod.onStop?.();

    // 停机后同日再 onStart：timer 重建，且由于当天没有文件会重新采集（重启不重复只针对已落盘的群）
    await mod.onStart?.();
    assert.equal(timers.length, 2);
    assert.equal(timers[1]!.ms, 10 * 60_000);
    await mod.onStop?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── 源码接线守卫（state.ts 有顶层副作用且依赖本机 models.json，这里只做源码级断言，同 index-registration.test.ts） ───

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("接线守卫：state.ts 基于 EVENTS_DIR + config.groups 创建 eventLog 并挂入 OneBot 的 onGroupNotice；runtime.ts 在 startEngage / stopEngage 联动 snapshotModule", () => {
  const stateSrc = readFileSync(join(ROOT, "src/app/state.ts"), "utf8");
  assert.match(stateSrc, /import \{[^}]*\bEVENTS_DIR\b[^}]*\} from "\.\.\/paths\.ts";/, "state.ts 从 paths.ts 取 EVENTS_DIR");
  assert.match(stateSrc, /import \{ createEventLog \} from "\.\.\/records\/events\.ts";/, "state.ts 引入 createEventLog");
  assert.match(stateSrc, /const eventLog = createEventLog\(\s*EVENTS_DIR,\s*config\.groups\.length > 0 \? new Set\(config\.groups\) : undefined,?\s*\)/, "白名单非空才过滤（空 = 单测 / 无配置口径）");
  const onebotBlock = stateSrc.slice(stateSrc.indexOf("export const onebot = new OneBot("));
  // 首句必须是 eventLog.append（流水先于一切），其后只允许三条明确的旁路：群成员角色 / 头衔缓存的增量更新
  //（Task 5：groupMemberMeta.applyNotice，未缓存的群与空 userId 由缓存层自行忽略）、截图顶栏群名缓存的刷新
  //（group_name 分支，不抛错、不阻断）与撤回墓碑落账（group_recall 分支，recall_messages 计划）
  assert.match(
    onebotBlock,
    /onGroupNotice: \(event\) => \{\s*eventLog\.append\(event\);\s*(?:\/\/[^\n]*\n\s*groupMemberMeta\.applyNotice\(event\);\s*)?(?:\/\/[^\n]*\n\s*if \(event\.kind === "group_name"\) \{\s*const chatKey = formatChatKey\("qq", "group", event\.groupId\);\s*if \(!screenshotGroupNames\.remember\(chatKey, event\.nameNew\)\) screenshotGroupNames\.invalidate\(chatKey\);\s*\}\s*)?(?:\/\/[^\n]*\n\s*if \(event\.kind === "group_recall" && qqGroupAllowed\(event\.groupId\) && event\.messageId\) \{[\s\S]*?\n\s*\}\s*)?\},/,
    "OneBot 挂上 onGroupNotice 采集回调",
  );
  assert.ok(stateSrc.indexOf("const eventLog = createEventLog(") < stateSrc.indexOf("export const onebot = new OneBot("), "eventLog 必须先于 OneBot 构造（避免 TDZ）");

  const runtimeSrc = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  assert.match(runtimeSrc, /import \{ createSnapshotModule \} from "\.\/snapshot-module\.ts";/);
  assert.match(runtimeSrc, /import \{[^}]*\bSNAPSHOTS_DIR\b[^}]*\} from "\.\.\/paths\.ts";/, "runtime.ts 从 paths.ts 取 SNAPSHOTS_DIR");
  assert.match(runtimeSrc, /const snapshotModule = createSnapshotModule\(\{\s*snapshotRoot: SNAPSHOTS_DIR,\s*groups: \(\) => \[\.\.\.state\.config\.groups\],\s*source: state\.onebot,/, "快照模块装配：路径 / 白名单 / 数据来源");
  const startBlock = runtimeSrc.slice(runtimeSrc.indexOf("export async function startEngage("), runtimeSrc.indexOf("export async function stopEngage("));
  const stopBlock = runtimeSrc.slice(runtimeSrc.indexOf("export async function stopEngage("), runtimeSrc.indexOf("export async function startNews("));
  assert.match(startBlock, /await snapshotModule\.onStart\?\.\(\);/, "startEngage 联动 snapshotModule.onStart");
  assert.match(stopBlock, /await snapshotModule\.onStop\?\.\(\);/, "stopEngage 联动 snapshotModule.onStop");
  // 入口零改动：index.ts 不得出现 snapshot / eventLog 字样
  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf8");
  assert.doesNotMatch(indexSrc, /snapshot|eventLog|EVENTS_DIR|SNAPSHOTS_DIR/);
});
