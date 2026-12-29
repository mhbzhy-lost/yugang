import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STREAM_CHUNK_IDLE_MS,
  DEFAULT_STREAM_TTFT_IDLE_MS,
  DEFAULT_TOOL_STALL_IDLE_MS,
  StreamIdleError,
  ToolStallError,
  isSseIdleTimeoutMessage,
  runWithActivityWatchdog,
  withStreamIdleWatchdog,
} from "../src/subagents/liveness.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("liveness: 默认常量值符合设计契约", () => {
  assert.equal(DEFAULT_STREAM_TTFT_IDLE_MS, 120_000);
  assert.equal(DEFAULT_STREAM_CHUNK_IDLE_MS, 60_000);
  assert.equal(DEFAULT_TOOL_STALL_IDLE_MS, 180_000);
});

test("withStreamIdleWatchdog: 首包永不到达且忽略 AbortSignal 时在 ttftIdleMs 抛 StreamIdleError", async () => {
  let childSignal: AbortSignal | undefined;
  const stream = withStreamIdleWatchdog<string>(
    (signal) => {
      childSignal = signal;
      return {
        [Symbol.asyncIterator]() {
          return {
            // 故意忽略 signal、永不 resolve
            next: () => new Promise<IteratorResult<string>>(() => {}),
          };
        },
      };
    },
    { ttftIdleMs: 35, chunkIdleMs: 25 },
  );

  await assert.rejects(
    async () => {
      for await (const _ of stream) {
        // unreachable
      }
    },
    (err: unknown) => err instanceof StreamIdleError && err.phase === "ttft" && err.idleMs === 35,
  );
  assert.equal(childSignal?.aborted, true);
});

test("withStreamIdleWatchdog: 挂在永不 resolve await 上的 async generator 也能立即脱离（不卡死在 iterator.return）", async () => {
  const stream = withStreamIdleWatchdog<string>(
    async function* () {
      await new Promise<void>(() => {});
      yield "never";
    },
    { ttftIdleMs: 35, chunkIdleMs: 25 },
  );
  await assert.rejects(
    async () => {
      for await (const _ of stream) {
        // unreachable
      }
    },
    (err: unknown) => err instanceof StreamIdleError && err.phase === "ttft",
  );
});

test("withStreamIdleWatchdog: 首包到达后相邻事件静音超 chunkIdleMs 抛 chunk 阶段 StreamIdleError", async () => {
  const stream = withStreamIdleWatchdog<string>(
    () => ({
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next(): Promise<IteratorResult<string>> {
            count += 1;
            if (count === 1) return { done: false, value: "first" };
            return new Promise<IteratorResult<string>>(() => {});
          },
        };
      },
    }),
    { ttftIdleMs: 80, chunkIdleMs: 35 },
  );

  const got: string[] = [];
  await assert.rejects(
    async () => {
      for await (const item of stream) got.push(item);
    },
    (err: unknown) => err instanceof StreamIdleError && err.phase === "chunk" && err.idleMs === 35,
  );
  assert.deepEqual(got, ["first"]);
});

test("withStreamIdleWatchdog: 持续吐字总时长远超 chunkIdleMs 时不断重置计时器且每次触发 onActivity", async () => {
  let activities = 0;
  const stream = withStreamIdleWatchdog<number>(
    () => ({
      async *[Symbol.asyncIterator]() {
        for (let i = 1; i <= 6; i += 1) {
          await sleep(15);
          yield i;
        }
      },
    }),
    { ttftIdleMs: 60, chunkIdleMs: 45, onActivity: () => { activities += 1; } },
  );

  const got: number[] = [];
  for await (const item of stream) got.push(item);
  assert.deepEqual(got, [1, 2, 3, 4, 5, 6]);
  assert.equal(activities, 6);
});

test("withStreamIdleWatchdog: 外部 outerSignal abort 透出外部取消而非 StreamIdleError", async () => {
  const outer = new AbortController();
  const stream = withStreamIdleWatchdog<string>(
    () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<string>>(() => {}),
        };
      },
    }),
    { outerSignal: outer.signal, ttftIdleMs: 200, chunkIdleMs: 200 },
  );

  setTimeout(() => outer.abort("user_cancel"), 20);
  await assert.rejects(
    async () => {
      for await (const _ of stream) {
        // unreachable
      }
    },
    (err: unknown) => !(err instanceof StreamIdleError),
  );
  assert.equal(outer.signal.aborted, true);
});

test("runWithActivityWatchdog: 持续 heartbeat 续命成功；停止 heartbeat 后抛 ToolStallError 且不伤 outerSignal", async () => {
  const outer = new AbortController();
  let outerActivities = 0;
  const ok = await runWithActivityWatchdog(
    async ({ heartbeat }) => {
      for (let i = 0; i < 5; i += 1) {
        await sleep(20);
        heartbeat();
      }
      return "done";
    },
    { outerSignal: outer.signal, idleMs: 55, onActivity: () => { outerActivities += 1; } },
  );
  assert.equal(ok, "done");
  assert.equal(outerActivities, 5);
  assert.equal(outer.signal.aborted, false);

  let childSig: AbortSignal | undefined;
  let lateReject: ((err: Error) => void) | undefined;
  await assert.rejects(
    () =>
      runWithActivityWatchdog(
        ({ signal }) => {
          childSig = signal;
          return new Promise<string>((_resolve, reject) => {
            lateReject = reject;
          });
        },
        { outerSignal: outer.signal, idleMs: 35 },
      ),
    (err: unknown) => err instanceof ToolStallError && err.idleMs === 35,
  );
  assert.equal(childSig?.aborted, true);
  assert.equal(outer.signal.aborted, false);
  // 晚到达的 reject 绝不能引起 UnhandledRejection
  lateReject?.(new Error("late_boom"));
  await sleep(10);
});

test("runWithActivityWatchdog: idleMs 为 Infinity/0 不挂计时器；outerSignal abort 透出外部取消而非 ToolStallError", async () => {
  const r1 = await runWithActivityWatchdog(
    async () => {
      await sleep(25);
      return "ok-inf";
    },
    { idleMs: Infinity },
  );
  assert.equal(r1, "ok-inf");

  const r2 = await runWithActivityWatchdog(
    async () => {
      await sleep(25);
      return "ok-zero";
    },
    { idleMs: 0 },
  );
  assert.equal(r2, "ok-zero");

  const outer = new AbortController();
  setTimeout(() => outer.abort("shutdown"), 20);
  await assert.rejects(
    () =>
      runWithActivityWatchdog(
        () => new Promise<string>(() => {}),
        { outerSignal: outer.signal, idleMs: 200 },
      ),
    (err: unknown) => !(err instanceof ToolStallError),
  );
});

test("isSseIdleTimeoutMessage: 精准识别 models.ts 的 SSE 静音超时错误", () => {
  assert.equal(isSseIdleTimeoutMessage("SSE 首包无响应超时（25s）"), true);
  assert.equal(isSseIdleTimeoutMessage("SSE 流中断/无响应超时（15s）"), true);
  assert.equal(isSseIdleTimeoutMessage("HTTP 502 Bad Gateway"), false);
  assert.equal(isSseIdleTimeoutMessage("429 rate limit exceeded"), false);
  assert.equal(isSseIdleTimeoutMessage(undefined), false);
});
