/**
 * 群事件流水与每日群快照持久化（Phase 1 · Task 4）。
 *
 * 锁定：
 *  - createEventLog 按 localDay(at) 写 <root>/<day>/qq_group_<groupId>.jsonl；白名单外 / 非纯数字群号拒绝且不建目录；写失败返回 false 不抛；
 *  - snapshotFilePath 对非法 groupId / day 抛错（路径防穿越）；
 *  - captureGroupSnapshot 三项独立 try/catch：合法空列表记 ok:true,count:0；单项失败降级 { ok:false, error } 且其余保留；三项全失败 allFailed；
 *    串行 + 步间可中止 sleep，signal 中止后立即停止后续 sleep 与 RPC；
 *  - writeGroupSnapshotAtomic 原子写盘、无 .tmp 残留。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventLog } from "../src/records/events.ts";
import {
  captureGroupSnapshot,
  snapshotFilePath,
  writeGroupSnapshotAtomic,
  type SnapshotSource,
} from "../src/records/snapshots.ts";
import type { EssenceMessageRecord, GroupAlbumRecord, GroupMemberRecord, GroupNoticeEvent } from "../src/qq/types.ts";
import type { GroupDailySnapshot } from "../src/records/snapshots.ts";
import { localDay } from "../src/records/usage.ts";

const AT = new Date(2026, 11, 19, 12, 0, 0).getTime();
const DAY = localDay(AT);

function notice(groupId: string, at = AT): GroupNoticeEvent {
  return { at, kind: "group_recall", groupId, userId: "2000", operatorId: "1000", messageId: "7" };
}

// ─── createEventLog ───

test("createEventLog：按 localDay(at) 写 <root>/<day>/qq_group_<groupId>.jsonl，缺 root 自动创建，返回 true", () => {
  const root = join(mkdtempSync(join(tmpdir(), "yg-events-")), "events");
  try {
    const log = createEventLog(root);
    assert.equal(existsSync(root), false, "构造时不建目录（零副作用），首次 append 才建");
    assert.equal(log.append(notice("42")), true);
    assert.equal(log.append(notice("42")), true);
    // 跨本地日边界：23:59:59 落当日文件、00:00:01 落次日文件
    const lateNight = new Date(2026, 11, 19, 23, 59, 59).getTime();
    const nextDay = new Date(2026, 11, 20, 0, 0, 1).getTime();
    assert.equal(log.append(notice("42", lateNight)), true);
    assert.equal(log.append(notice("42", nextDay)), true);
    const file = join(root, DAY, "qq_group_42.jsonl");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as GroupNoticeEvent);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[0], notice("42"));
    assert.equal(lines[2]!.at, lateNight);
    const nextDayFile = join(root, localDay(nextDay), "qq_group_42.jsonl");
    assert.deepEqual(readFileSync(nextDayFile, "utf8").trimEnd().split("\n").map((l) => (JSON.parse(l) as GroupNoticeEvent).at), [nextDay]);
    assert.deepEqual(readdirSync(join(root, DAY)).sort(), ["qq_group_42.jsonl"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createEventLog：allowedGroups 非空时拒绝白名单外群（false 且不建目录）；空集合 = 不过滤；非纯数字群号一律拒绝", () => {
  const root = join(mkdtempSync(join(tmpdir(), "yg-events-allow-")), "events");
  try {
    const log = createEventLog(root, new Set(["42"]));
    assert.equal(log.append(notice("43")), false, "白名单外群拒绝");
    assert.equal(existsSync(root), false, "拒绝的 append 不建任何目录");
    assert.equal(log.append(notice("42")), true);
    assert.deepEqual(readdirSync(join(root, DAY)), ["qq_group_42.jsonl"]);

    // 非纯数字群号：路径穿越 / 空串 / 字母 / 带斜杠 / 带点，全部拒绝且不落文件
    for (const bad of ["../escape", "", "abc", "42/../..", "42/43", ".hidden", "４２", "-1", "42 "]) {
      assert.equal(log.append(notice(bad)), false, `群号 ${JSON.stringify(bad)} 必须拒绝`);
    }
    assert.deepEqual(readdirSync(join(root, DAY)), ["qq_group_42.jsonl"], "非法群号不得多出任何文件");
    assert.deepEqual(readdirSync(root).sort(), [DAY], "非法群号不得建出其它目录");

    // 空集合 = 不过滤（单测 / 无白名单配置）：任何纯数字群都放行
    const open = createEventLog(root, new Set());
    assert.equal(open.append(notice("100200300")), true);
    assert.deepEqual(readdirSync(join(root, DAY)).sort(), ["qq_group_100200300.jsonl", "qq_group_42.jsonl"]);
    // undefined 同样不过滤
    assert.equal(createEventLog(root).append(notice("7")), true);
    assert.ok(readdirSync(join(root, DAY)).includes("qq_group_7.jsonl"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createEventLog：写入失败（目标日目录被同名文件占位 / at 非法）返回 false 且不抛错，只记日志", () => {
  const root = join(mkdtempSync(join(tmpdir(), "yg-events-fail-")), "events");
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, DAY), "占位");
    const log = createEventLog(root);
    assert.equal(log.append(notice("42")), false, "mkdir 失败 → false");
    assert.equal(log.append(notice("42", Number.NaN)), false, "at 非法 → false（非法输入与非法群号同属静默拒绝，不记错误日志）");
    assert.equal(errors.length, 1, "只有真正的写盘失败才记日志");
    assert.ok(errors.every((line) => line.includes("群事件流水写入失败")));
    assert.equal(readFileSync(join(root, DAY), "utf8"), "占位", "占位文件不被破坏");
  } finally {
    console.error = originalError;
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── snapshotFilePath ───

test("snapshotFilePath：<root>/<day>/<groupId>.json；非法 groupId 或 day 抛错（路径防穿越）", () => {
  assert.equal(snapshotFilePath("/tmp/yg", "2026-12-19", "42"), join("/tmp/yg", "2026-12-19", "42.json"));
  for (const bad of ["../escape", "", "abc", "42/43", "４２", "-1"]) {
    assert.throws(() => snapshotFilePath("/tmp/yg", "2026-12-19", bad), /群号/, `群号 ${JSON.stringify(bad)} 必须抛错`);
  }
  for (const bad of ["20261219", "2026-1-1", "bad-day", "../../etc", "2026-12-19/x", ""]) {
    assert.throws(() => snapshotFilePath("/tmp/yg", bad, "42"), /日期/, `日期 ${JSON.stringify(bad)} 必须抛错`);
  }
});

// ─── captureGroupSnapshot ───

const MEMBER: GroupMemberRecord = {
  groupId: "42", userId: "2000", nickname: "张三", card: "老张", role: "admin", title: "", level: "1", qqLevel: 20,
  sex: "male", age: 18, area: "", joinTime: 1, lastSentTime: 2, titleExpireTime: 0, shutUpTimestamp: 0,
  unfriendly: false, cardChangeable: true, isRobot: false,
};
const ESSENCE: EssenceMessageRecord = { messageId: "7", senderId: "2000", senderNickname: "张三", senderTime: 1, operatorId: "1000", operatorNickname: "群主", operatorTime: 2, preview: "原文" };
const ALBUM: GroupAlbumRecord = { album_id: "a1", albumId: "a1", name: "一" };

/** 可编程的假来源：记录调用顺序，按 step 配置返回 / 抛错，并记下透传的 signal。 */
function fakeSource(cfg: { members?: () => Promise<GroupMemberRecord[]>; essence?: () => Promise<EssenceMessageRecord[]>; album?: () => Promise<GroupAlbumRecord[]> } = {}) {
  const calls: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const source: SnapshotSource = {
    isConnected: () => true,
    async groupMembersFull(_groupId, signal) {
      calls.push("members");
      signals.push(signal);
      return cfg.members ? cfg.members() : [MEMBER];
    },
    async groupEssenceList(_groupId, signal) {
      calls.push("essence");
      signals.push(signal);
      return cfg.essence ? cfg.essence() : [ESSENCE];
    },
    async groupAlbumList(_groupId, signal) {
      calls.push("album");
      signals.push(signal);
      return cfg.album ? cfg.album() : [ALBUM];
    },
  };
  return { source, calls, signals };
}

const boom = () => Promise.reject(new Error("get_xxx 超时"));

test("captureGroupSnapshot + writeGroupSnapshotAtomic：全部成功（含合法 0 条空列表）→ ok:true,count:0；串行 + 步间 sleep；原子写盘无 .tmp 残留", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "yg-snap-ok-")), "snapshots");
  const { source, calls, signals } = fakeSource({ members: async () => [], essence: async () => [], album: async () => [] });
  const sleeps: number[] = [];
  const controller = new AbortController();
  const { snapshot, allFailed } = await captureGroupSnapshot(source, "42", {
    now: () => AT,
    stepDelayMs: 777,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      assert.equal(signal, controller.signal, "sleep 透传 signal");
    },
    signal: controller.signal,
  });
  assert.equal(allFailed, false);
  assert.deepEqual(calls, ["members", "essence", "album"], "三接口串行：成员 → 精华 → 相册");
  assert.deepEqual(sleeps, [777, 777], "步间 sleep 两次（最后一项之后不睡）");
  assert.ok(signals.every((s) => s === controller.signal), "RPC 透传 signal");
  assert.deepEqual(snapshot, {
    schema: 1,
    groupId: "42",
    day: DAY,
    capturedAt: AT,
    members: { ok: true, count: 0, items: [] },
    essence: { ok: true, count: 0, items: [] },
    albums: { ok: true, count: 0, items: [] },
  } satisfies GroupDailySnapshot);

  const target = writeGroupSnapshotAtomic(root, snapshot);
  assert.equal(target, join(root, DAY, "42.json"));
  assert.deepEqual(readdirSync(join(root, DAY)), ["42.json"], "原子写盘：目录里只有成品，无 .tmp 残留");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), snapshot);
  assert.ok(readFileSync(target, "utf8").endsWith("\n"), "文件末尾带换行");
});

test("captureGroupSnapshot：单项与两项接口抛错 → 各自降级 { ok:false, error } 且其余项保留（allFailed=false），不中断后续项", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "yg-snap-partial-")), "snapshots");
  const one = fakeSource({ essence: boom });
  const r1 = await captureGroupSnapshot(one.source, "42", { now: () => AT, stepDelayMs: 0, sleep: async () => {} });
  assert.equal(r1.allFailed, false);
  assert.deepEqual(r1.snapshot.members, { ok: true, count: 1, items: [MEMBER] });
  assert.deepEqual(r1.snapshot.essence, { ok: false, error: "get_xxx 超时" });
  assert.deepEqual(r1.snapshot.albums, { ok: true, count: 1, items: [ALBUM] });
  assert.deepEqual(one.calls, ["members", "essence", "album"], "单项失败后仍继续拉其余项");
  // 至少一项成功即可落盘
  writeGroupSnapshotAtomic(root, r1.snapshot);
  assert.ok(existsSync(join(root, DAY, "42.json")));

  const two = fakeSource({ members: boom, album: boom });
  const r2 = await captureGroupSnapshot(two.source, "42", { now: () => AT, stepDelayMs: 0, sleep: async () => {} });
  assert.equal(r2.allFailed, false, "还有一项成功就不算全失败");
  assert.deepEqual(r2.snapshot.members, { ok: false, error: "get_xxx 超时" });
  assert.deepEqual(r2.snapshot.essence, { ok: true, count: 1, items: [ESSENCE] });
  assert.deepEqual(r2.snapshot.albums, { ok: false, error: "get_xxx 超时" });
  // 非 Error 的 rejection 也归一成字符串
  const weird = fakeSource({ members: () => Promise.reject("plain"), essence: () => Promise.reject(undefined) });
  const r3 = await captureGroupSnapshot(weird.source, "42", { now: () => AT, stepDelayMs: 0, sleep: async () => {} });
  assert.deepEqual(r3.snapshot.members, { ok: false, error: "plain" });
  assert.deepEqual(r3.snapshot.essence, { ok: false, error: "unknown" });
  rmSync(root, { recursive: true, force: true });
});

test("captureGroupSnapshot：三接口全部抛错 → allFailed === true（调用方据此不落盘、下个 tick 重试）", async () => {
  const { source, calls } = fakeSource({ members: boom, essence: boom, album: boom });
  const { snapshot, allFailed } = await captureGroupSnapshot(source, "42", { now: () => AT, stepDelayMs: 0, sleep: async () => {} });
  assert.equal(allFailed, true);
  assert.deepEqual(snapshot.members, { ok: false, error: "get_xxx 超时" });
  assert.deepEqual(snapshot.essence, { ok: false, error: "get_xxx 超时" });
  assert.deepEqual(snapshot.albums, { ok: false, error: "get_xxx 超时" });
  assert.deepEqual(calls, ["members", "essence", "album"], "单项失败不影响其它项尝试");
});

test("captureGroupSnapshot：signal 中止时立即停止后续步间 sleep 与在途之后的 RPC；已开始前就中止则零 RPC", async () => {
  const controller = new AbortController();
  const { source, calls } = fakeSource();
  // 第 1 项成功后的 sleep 期间中止：essence / album 不得再请求
  const { snapshot, allFailed } = await captureGroupSnapshot(source, "42", {
    now: () => AT,
    stepDelayMs: 1000,
    sleep: async () => {
      controller.abort(new Error("停机"));
      throw new Error("停机");
    },
    signal: controller.signal,
  });
  assert.deepEqual(calls, ["members"], "中止后不再发 essence / album");
  assert.deepEqual(snapshot.members, { ok: true, count: 1, items: [MEMBER] });
  assert.equal(snapshot.essence.ok, false);
  assert.equal(snapshot.albums.ok, false);
  assert.equal(allFailed, false);

  // 开始前就已中止：零 RPC、零 sleep
  const early = new AbortController();
  early.abort();
  const sleeps: number[] = [];
  const second = fakeSource();
  const r = await captureGroupSnapshot(second.source, "42", {
    now: () => AT,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    signal: early.signal,
  });
  assert.deepEqual(second.calls, []);
  assert.deepEqual(sleeps, []);
  assert.equal(r.allFailed, true);

  // 默认 sleep 也是可中止的：真实计时器挂起时 abort 立即返回，不会等满 stepDelayMs
  const late = new AbortController();
  const third = fakeSource({ members: async () => { late.abort(); return []; } });
  const started = Date.now();
  await captureGroupSnapshot(third.source, "42", { now: () => AT, stepDelayMs: 60_000, signal: late.signal });
  assert.ok(Date.now() - started < 5_000, "默认 sleep 收到 abort 立即退出");
  assert.deepEqual(third.calls, ["members"]);
});

test("captureGroupSnapshot / writeGroupSnapshotAtomic：非法群号抛错；isConnected 不在 capture 内判定（由调用方先核）", async () => {
  const { source } = fakeSource();
  await assert.rejects(captureGroupSnapshot(source, "../escape", { now: () => AT }), /群号/);
  await assert.rejects(captureGroupSnapshot(source, "", { now: () => AT }), /群号/);
  assert.throws(() => writeGroupSnapshotAtomic("/tmp/yg", { schema: 1, groupId: "../escape", day: DAY, capturedAt: AT,
    members: { ok: true, count: 0, items: [] }, essence: { ok: true, count: 0, items: [] }, albums: { ok: true, count: 0, items: [] } }), /群号/);
  assert.throws(() => writeGroupSnapshotAtomic("/tmp/yg", { schema: 1, groupId: "42", day: "20261219", capturedAt: AT,
    members: { ok: true, count: 0, items: [] }, essence: { ok: true, count: 0, items: [] }, albums: { ok: true, count: 0, items: [] } }), /日期/);
  // 同日重写：第二次原子覆盖，仍无 .tmp 残留
  const root = join(mkdtempSync(join(tmpdir(), "yg-snap-rewrite-")), "snapshots");
  try {
    const { snapshot } = await captureGroupSnapshot(source, "42", { now: () => AT, stepDelayMs: 0, sleep: async () => {} });
    writeGroupSnapshotAtomic(root, snapshot);
    const again = { ...snapshot, capturedAt: AT + 1 };
    writeGroupSnapshotAtomic(root, again);
    assert.deepEqual(readdirSync(join(root, DAY)), ["42.json"]);
    assert.equal((JSON.parse(readFileSync(join(root, DAY, "42.json"), "utf8")) as GroupDailySnapshot).capturedAt, AT + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
