/**
 * 共享单步活性探针（零外部依赖）：
 * - `withStreamIdleWatchdog`: 针对直接消费 `AsyncIterable` 的流（如自定义 `streamFn`）兜底首包/流中静音看门狗，
 *   通过 `Promise.race` 确保忽略 `AbortSignal` 的挂死流也能按时脱离；
 * - `runWithActivityWatchdog`: 为单次工具执行挂局部 `AbortController` + 可由 `heartbeat()` 续命的无进展看门狗，
 *   卡死时仅中止该次工具而不污染外层 `outerSignal`；
 * - `isSseIdleTimeoutMessage`: 识别 `src/model/models.ts` `wrapStreamWithIdleTimeout` 产出的底层 SSE 静音超时错误。
 */

export const DEFAULT_STREAM_TTFT_IDLE_MS = 120_000;
export const DEFAULT_STREAM_CHUNK_IDLE_MS = 60_000;
export const DEFAULT_TOOL_STALL_IDLE_MS = 180_000;

export class StreamIdleError extends Error {
  readonly phase: "ttft" | "chunk";
  readonly idleMs: number;
  constructor(phase: "ttft" | "chunk", idleMs: number) {
    super(`stream_idle_${phase}:${idleMs}ms`);
    this.name = "StreamIdleError";
    this.phase = phase;
    this.idleMs = idleMs;
  }
}

export class ToolStallError extends Error {
  readonly idleMs: number;
  constructor(idleMs: number) {
    super(`tool_stalled:${idleMs}ms`);
    this.name = "ToolStallError";
    this.idleMs = idleMs;
  }
}

// literal-guard: protocol 匹配 src/model/models.ts buildTimeoutErrorMessage 的底层 SSE 超时前缀
const SSE_IDLE_TIMEOUT_RE = /^SSE\s+(?:首包无响应超时|流中断\/无响应超时)/;

export function isSseIdleTimeoutMessage(msg: string | undefined): boolean {
  return typeof msg === "string" && SSE_IDLE_TIMEOUT_RE.test(msg.trim());
}

function makeAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "aborted");
  err.name = "AbortError";
  return err;
}

function linkOuterSignal(
  outerSignal: AbortSignal | undefined,
  child: AbortController,
  onOuterAbort?: (err: Error) => void,
): () => void {
  if (!outerSignal) return () => {};
  const forward = () => {
    const err = makeAbortError(outerSignal.reason);
    if (!child.signal.aborted) child.abort(err);
    onOuterAbort?.(err);
  };
  if (outerSignal.aborted) {
    forward();
    return () => {};
  }
  outerSignal.addEventListener("abort", forward, { once: true });
  return () => outerSignal.removeEventListener("abort", forward);
}

export interface StreamIdleWatchdogOptions {
  readonly outerSignal?: AbortSignal;
  readonly ttftIdleMs?: number;
  readonly chunkIdleMs?: number;
  readonly onActivity?: () => void;
}

/**
 * 为 `AsyncIterable` 包一层分阶段静音看门狗：首包等待 `ttftIdleMs`，之后相邻事件间隔 `chunkIdleMs`；
 * 每次收到事件均重置计时器并触发 `onActivity`，外部 `outerSignal` 中止原样透出（绝不误判为 `StreamIdleError`）。
 */
export function withStreamIdleWatchdog<T>(
  createStream: (signal: AbortSignal) => AsyncIterable<T>,
  opts: StreamIdleWatchdogOptions = {},
): AsyncIterable<T> {
  const ttftMs = opts.ttftIdleMs ?? DEFAULT_STREAM_TTFT_IDLE_MS;
  const chunkMs = opts.chunkIdleMs ?? DEFAULT_STREAM_CHUNK_IDLE_MS;

  return {
    async *[Symbol.asyncIterator](): AsyncIterator<T> {
      const child = new AbortController();
      let outerAbortErr: Error | undefined;
      let wakeAborted: ((err: Error) => void) | undefined;
      const unlink = linkOuterSignal(opts.outerSignal, child, (err) => {
        outerAbortErr = err;
        wakeAborted?.(err);
      });
      if (outerAbortErr) {
        unlink();
        throw outerAbortErr;
      }

      let iterator: AsyncIterator<T> | undefined;
      let seenFirst = false;

      try {
        iterator = createStream(child.signal)[Symbol.asyncIterator]();
        while (true) {
          if (opts.outerSignal?.aborted) {
            throw outerAbortErr ?? makeAbortError(opts.outerSignal.reason);
          }
          const phase: "ttft" | "chunk" = seenFirst ? "chunk" : "ttft";
          const limitMs = seenFirst ? chunkMs : ttftMs;
          const useTimer = Number.isFinite(limitMs) && limitMs > 0;

          let timer: ReturnType<typeof setTimeout> | undefined;
          const nextPromise = iterator.next();
          // 防止竞态脱离后迟到 rejection 成为 UnhandledRejection
          nextPromise.catch(() => {});

          const raceAbort = new Promise<never>((_resolve, reject) => {
            wakeAborted = (err) => reject(err);
            if (useTimer) {
              timer = setTimeout(() => {
                if (opts.outerSignal?.aborted) {
                  reject(outerAbortErr ?? makeAbortError(opts.outerSignal.reason));
                  return;
                }
                const idleErr = new StreamIdleError(phase, limitMs);
                // 先 reject 再 abort child，确保 Promise.race 优先以 StreamIdleError 结算而非同步 abort 监听器抛出的 AbortError
                reject(idleErr);
                if (!child.signal.aborted) child.abort(idleErr);
              }, limitMs);
              timer.unref?.();
            }
          });

          let stepResult: IteratorResult<T>;
          try {
            stepResult = await Promise.race([nextPromise, raceAbort]);
          } finally {
            wakeAborted = undefined;
            if (timer !== undefined) clearTimeout(timer);
          }

          if (stepResult.done) break;
          const val = stepResult.value;
          const isHeaderOnly =
            typeof val === "object" &&
            val !== null &&
            (val as { readonly type?: unknown }).type === "start";
          if (!isHeaderOnly) {
            seenFirst = true;
            opts.onActivity?.();
          }
          yield val;
        }
      } finally {
        wakeAborted = undefined;
        unlink();
        if (!child.signal.aborted) child.abort();
        // 不 await iterator.return()：若 async generator 正挂在永不 resolve 的 await 上，await return() 会永远排队卡死
        try {
          void Promise.resolve(iterator?.return?.()).catch(() => {});
        } catch {
          // 忽略同步抛错
        }
      }
    },
  };
}

export interface ActivityWatchdogOptions {
  readonly outerSignal?: AbortSignal;
  readonly idleMs?: number;
  readonly onActivity?: () => void;
}

/**
 * 为单次工具执行挂局部无进展看门狗：`heartbeat()` 重置计时并向上透传 `onActivity`；
 * 静音超 `idleMs` 时仅中止内部 `signal` 并立即 reject `ToolStallError`，不影响 `outerSignal`。
 */
export async function runWithActivityWatchdog<T>(
  fn: (ctx: { readonly signal: AbortSignal; readonly heartbeat: () => void }) => Promise<T>,
  opts: ActivityWatchdogOptions = {},
): Promise<T> {
  const idleMs = opts.idleMs ?? DEFAULT_TOOL_STALL_IDLE_MS;
  const useTimer = Number.isFinite(idleMs) && idleMs > 0;
  const child = new AbortController();

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectRace: ((err: Error) => void) | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = () => {
    if (!useTimer || settled) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (settled) return;
      if (opts.outerSignal?.aborted) {
        rejectRace?.(makeAbortError(opts.outerSignal.reason));
        return;
      }
      const stallErr = new ToolStallError(idleMs);
      // 先 rejectRace 再 abort child，确保同步监听 abort 的工具不会抢赢 Promise.race 吞掉 ToolStallError
      rejectRace?.(stallErr);
      if (!child.signal.aborted) child.abort(stallErr);
    }, idleMs);
    timer.unref?.();
  };

  const unlink = linkOuterSignal(opts.outerSignal, child, (err) => {
    if (!settled) rejectRace?.(err);
  });

  if (opts.outerSignal?.aborted) {
    unlink();
    throw makeAbortError(opts.outerSignal.reason);
  }

  const heartbeat = () => {
    if (settled) return;
    opts.onActivity?.();
    armTimer();
  };

  const abortRace = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });

  armTimer();
  let workPromise: Promise<T>;
  try {
    workPromise = Promise.resolve(fn({ signal: child.signal, heartbeat }));
  } catch (err) {
    settled = true;
    clearTimer();
    unlink();
    throw err;
  }
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, abortRace]);
  } finally {
    settled = true;
    rejectRace = undefined;
    clearTimer();
    unlink();
  }
}

export interface EventStreamLike<TResult> {
  result(): Promise<TResult>;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

/**
 * 消费 pi-ai `AssistantMessageEventStream`（同时兼容仅实现 `.result()` 的单测桩）：
 * 若流可异步迭代，经 `withStreamIdleWatchdog` 驱动每个非 `start` 事件实时触发 `onActivity` 并在挂死流上主动脱离，
 * 迭代结束后再取 `stream.result()`（完整保留 `StreamTiming` WeakMap）。
 */
export async function awaitEventStreamResult<TResult>(
  openStream: (signal: AbortSignal) => EventStreamLike<TResult>,
  opts: StreamIdleWatchdogOptions = {},
): Promise<TResult> {
  const child = new AbortController();
  const unlink = linkOuterSignal(opts.outerSignal, child);
  try {
    const stream = openStream(child.signal);
    if (typeof stream[Symbol.asyncIterator] === "function") {
      for await (const _ of withStreamIdleWatchdog(() => stream as AsyncIterable<unknown>, {
        outerSignal: child.signal,
        ttftIdleMs: opts.ttftIdleMs,
        chunkIdleMs: opts.chunkIdleMs,
        onActivity: opts.onActivity,
      })) {
        // 事件已在 withStreamIdleWatchdog 内触发 onActivity
      }
      return await stream.result();
    }
    const res = await stream.result();
    opts.onActivity?.();
    return res;
  } finally {
    unlink();
    if (!child.signal.aborted) child.abort();
  }
}
