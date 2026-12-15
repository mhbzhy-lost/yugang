/**
 * 中断错误归一（共享底座，零第三方依赖）。
 *
 * 全仓 11 处 `toAbortError` / 9 处 `isAbortError` 私有副本的唯一事实源：
 * - `toAbortError`：把任意中止原因归一为 `name === "AbortError"` 的 `Error`（已是 AbortError 则原样返回，
 *   否则包成 `DOMException(message, "AbortError")`，与 fetch / AbortSignal 的原生形态一致）；
 * - `isAbortError`：判定「这次失败是不是中止」，同时看 `signal.aborted` 与错误名（兼容非 Error 载体与
 *   `DOMException` code 20），供各调用方决定原样上抛还是包装成领域错误。
 */

/** 把中止原因归一为 name === "AbortError" 的 Error。 */
export function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.length > 0
        ? reason
        : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

/** 中止判定：信号已中止，或错误载体 name 为 AbortError / DOMException ABORT_ERR(20)。 */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof err !== "object" || err === null) return false;
  if ((err as { name?: unknown }).name === "AbortError") return true;
  return typeof DOMException !== "undefined" && err instanceof DOMException && (err as DOMException).code === 20;
}
