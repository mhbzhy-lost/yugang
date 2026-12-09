import test from "node:test";
import assert from "node:assert/strict";
import { createWeeklyModule } from "../src/records/weekly.ts";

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
