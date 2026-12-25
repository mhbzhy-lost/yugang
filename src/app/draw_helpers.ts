export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function classifyLlmError(
  err: unknown,
): "llm_timeout" | "llm_unreachable" | "invalid_params" {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code).toLowerCase()
      : "";
  const msg =
    `${err instanceof Error ? err.name : ""} ${err instanceof Error ? err.message : String(err)}`.toLowerCase();
  return code.includes("timeout") || msg.includes("timeout")
    ? "llm_timeout"
    : code.includes("invalid") || msg.includes("invalid")
      ? "invalid_params"
      : "llm_unreachable";
}
