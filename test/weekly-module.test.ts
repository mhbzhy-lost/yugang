import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWeeklyModule } from "../src/records/weekly.ts";
import { localDay } from "../src/records/usage.ts";

test("createWeeklyModule 导入与构造无副作用，onStart/onStop 幂等且不泄漏定时器", async () => {
  const createdTimers: Array<{ ms: number; cleared: boolean }> = [];
  const mod = createWeeklyModule({
    homeDir: "/tmp/yugang-weekly-test-unused",
    mediaRoot: "/tmp/yugang-weekly-media-unused",
    masters: { qq: "10001" },
    getWeeklyGroupId: () => "",
    getFish: () => {
      throw new Error("should not call getFish before timer fires");
    },
    drainLoop: async () => {},
    setIntervalFn: (_fn, ms) => {
      const handle = { ms, cleared: false };
      createdTimers.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  });

  assert.equal(mod.name, "weekly");
  assert.equal(createdTimers.length, 0, "构造时不得创建定时器");

  await mod.onStart?.();
  assert.equal(createdTimers.length, 2, "onStart 应注册周报与媒体清理两个定时器");

  await mod.onStop?.();
  assert.equal(createdTimers.every((t) => t.cleared), true, "onStop 必须清理全部定时器");

  // 重复 onStop 幂等不抛错
  await mod.onStop?.();
});

test("周报：done 标记先原子落盘再入队；落盘失败时本 tick 跳过不入队，下个 tick 重试且绝不重复入队", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "yg-weekly-done-"));
  // 2026-12-20 是周日 21:05：满足「周日 21 点后」触发条件
  const now = new Date(2026, 11, 20, 21, 5, 0).getTime();
  const day = localDay(now);
  mkdirSync(join(homeDir, "chatlog", day), { recursive: true });
  writeFileSync(
    join(homeDir, "chatlog", day, "qq_group_777.jsonl"),
    [{ at: now, from: "u1", kind: "in" }, { at: now, from: "u2", kind: "in" }].map((e) => `${JSON.stringify(e)}\n`).join(""),
  );

  const enqueued: { key: string }[] = [];
  let drains = 0;
  // onStart 先注册周报定时器、再注册媒体清理定时器：只取第一个回调
  const ticks: Array<() => void> = [];
  const mod = createWeeklyModule({
    homeDir,
    mediaRoot: join(homeDir, "media"),
    masters: { qq: "10001" },
    getWeeklyGroupId: () => "777",
    getFish: () =>
      ({
        group: async () => ({ id: "c-master" }),
        enqueue: async (_conv: unknown, payload: { key: string }) => {
          enqueued.push(payload);
        },
      }) as never,
    drainLoop: async () => {
      drains += 1;
    },
    now: () => now,
    setIntervalFn: (fn) => {
      ticks.push(fn as () => void);
      return {} as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: () => {},
  });
  await mod.onStart?.();
  assert.equal(ticks.length, 2, "onStart 注册周报与媒体清理两个定时器");
  const tick = ticks[0]!;

  const errors: string[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  console.warn = () => {};
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  try {
    // tick 1：weekly.json 被一个同名目录占住 → 原子写 rename 失败。旧实现先入队后写标记，此时周报已经发给主人一次
    mkdirSync(join(homeDir, "weekly.json"));
    tick();
    await settle();
    assert.equal(enqueued.length, 0, "done 标记落盘失败时本 tick 不得入队");
    assert.equal(drains, 0);
    assert.ok(errors.some((line) => line.includes("周报发送失败")), "失败仍记日志");

    // tick 2：目录移走后重试 → 先写 done 再入队，之后 drain
    rmSync(join(homeDir, "weekly.json"), { recursive: true, force: true });
    tick();
    await settle();
    assert.ok(enqueued.length > 0, "重试成功：周报逐行入队");
    assert.equal(drains, 1);
    const done = JSON.parse(readFileSync(join(homeDir, "weekly.json"), "utf8")) as string[];
    assert.deepEqual(done, ["qq:private:10001:2026-12-14"], "done 标记按 chatKey:周一日期落盘");

    // tick 3：同一周已 done → 不再重复入队
    tick();
    await settle();
    assert.equal(enqueued.filter((p) => p.key.startsWith("weekly:2026-12-14:")).length, enqueued.length);
    const sent = enqueued.length;
    tick();
    await settle();
    assert.equal(enqueued.length, sent, "同一周绝不重复入队");
    assert.equal(drains, 1);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    await mod.onStop?.();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("媒体清理定时器将 sandboxRoot 透传至 cleanupExpiredMedia", async () => {
  const base = mkdtempSync(join(tmpdir(), "yg-weekly-sb-"));
  const mediaRoot = join(base, "media");
  const sandboxRoot = join(base, "custom-sandbox");
  const chatDir = join(sandboxRoot, "qq_group_123", "inbound");
  mkdirSync(chatDir, { recursive: true });
  const now = Date.now();
  const oldFile = join(chatDir, "expired.png");
  writeFileSync(oldFile, "old");
  const oldSec = (now - 8 * 86_400_000) / 1000;
  utimesSync(oldFile, oldSec, oldSec);

  // 按定时器周期定位媒体清理回调（周报检查 30s / 媒体清理 24h），不靠注册顺序写死 ticks[1]
  const ticks: Array<{ ms: number; run: () => unknown }> = [];
  const mod = createWeeklyModule({
    homeDir: base,
    mediaRoot,
    sandboxRoot,
    masters: { qq: "10001" },
    getWeeklyGroupId: () => "",
    getFish: () => {
      throw new Error("unused");
    },
    drainLoop: async () => {},
    now: () => now,
    setIntervalFn: (fn, ms) => {
      ticks.push({ ms, run: fn as () => unknown });
      return {} as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: () => {},
  });
  await mod.onStart?.();
  try {
    const mediaCleanup = ticks.find((tick) => tick.ms === 24 * 60 * 60_000);
    assert.ok(mediaCleanup, "必须注册 24h 周期的媒体清理定时器");
    await mediaCleanup.run();
    assert.equal(existsSync(oldFile), false, "custom sandboxRoot 下过期文件必须被清理");
    assert.ok(existsSync(sandboxRoot), "只清过期文件，会话沙盒根目录本身保留");
  } finally {
    await mod.onStop?.();
    rmSync(base, { recursive: true, force: true });
  }
});
