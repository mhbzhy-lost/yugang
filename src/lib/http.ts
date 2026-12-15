/**
 * 响应体封顶读取（共享底座，零第三方依赖）。
 *
 * 8 处私有 `readBodyCapped` / `readBytesCapped` 的唯一事实源：
 * - 先看 `content-length` 声明，超限立即 cancel 并抛带 `declaredBytes` 的 `ResponseTooLargeError`；
 * - 流式分块累计超限同样立即 cancel 读取器，绝不整包缓冲后才校验；
 * - `reader.read()`（以及无流回退的 `arrayBuffer()` / `text()`）与 `AbortSignal` race：挂死的流也能被超时 / 取消信号打断并 cancel；
 * - 没有 ReadableStream body 的响应对象（204 / 测试替身）退回 `arrayBuffer()` / `text()` 并同样封顶。
 *
 * 调用方按各自领域错误类型（SearchResponseError / SandboxClientError / ...）重新包装，`ResponseTooLargeError`
 * 本身只携带字节数事实。
 */
import { toAbortError } from "./abort.ts";

export interface ReadCappedOptions {
  /** 与每次 `reader.read()`（及无流回退的 `arrayBuffer()` / `text()`）race 的中止信号。 */
  readonly signal?: AbortSignal;
  /** 报错文案前缀（如 `B站`），仅用于拼 `ResponseTooLargeError.message`。 */
  readonly label?: string;
}

export class ResponseTooLargeError extends Error {
  readonly limitBytes: number;
  /** 响应头 `content-length` 声明的字节数；流式累计超限时为 undefined。 */
  readonly declaredBytes: number | undefined;

  constructor(limitBytes: number, declaredBytes?: number, label?: string) {
    const prefix = label ? `${label} ` : "";
    super(
      declaredBytes === undefined
        ? `${prefix}响应超限（>${limitBytes}B）`
        : `${prefix}响应超限（${declaredBytes}B > ${limitBytes}B）`,
    );
    this.name = "ResponseTooLargeError";
    this.limitBytes = limitBytes;
    this.declaredBytes = declaredBytes;
  }
}

function declaredLengthOf(response: Response): number {
  const raw = response.headers?.get?.("content-length");
  if (raw === null || raw === undefined) return Number.NaN;
  return Number(raw);
}

/** 取消响应体（早退路径），失败忽略。 */
async function cancelBody(response: Response): Promise<void> {
  await Promise.resolve(response.body?.cancel?.()).catch(() => undefined);
}

/** 与 AbortSignal race；信号中止时以 `toAbortError(signal.reason)` 拒绝，并清理监听器。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** 读取没有 ReadableStream body 的响应（204 / 测试替身），同样按 maxBytes 封顶，并与 AbortSignal race：挂起的 arrayBuffer() / text() 也能被超时 / 取消信号打断。 */
async function readBodyless(response: Response, maxBytes: number, signal: AbortSignal | undefined, label?: string): Promise<Buffer> {
  let bytes: Buffer;
  if (typeof response.arrayBuffer === "function") {
    bytes = Buffer.from(await raceAbort(response.arrayBuffer(), signal));
  } else {
    bytes = Buffer.from(await raceAbort(response.text(), signal), "utf8");
  }
  if (bytes.byteLength > maxBytes) throw new ResponseTooLargeError(maxBytes, undefined, label);
  return bytes;
}

/**
 * 封顶读取响应体为 Buffer：声明超限 / 累计超限抛 `ResponseTooLargeError`，中止抛 AbortError，
 * 两条异常路径都会先 cancel 流（不让连接上剩余字节继续被缓冲）。
 */
export async function readBytesCapped(response: Response, maxBytes: number, options: ReadCappedOptions = {}): Promise<Buffer> {
  const { signal, label } = options;
  const declared = declaredLengthOf(response);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelBody(response);
    throw new ResponseTooLargeError(maxBytes, declared, label);
  }
  if (signal?.aborted) {
    await cancelBody(response);
    throw toAbortError(signal.reason);
  }

  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  const reader = body && typeof body.getReader === "function" ? body.getReader() : undefined;
  if (!reader) return await readBodyless(response, maxBytes, signal, label);

  const chunks: Uint8Array[] = [];
  let total = 0;
  let settled = false;
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new ResponseTooLargeError(maxBytes, undefined, label);
      chunks.push(value);
    }
    settled = true;
  } finally {
    if (!settled) await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total);
}

/** 封顶读取响应体并按 UTF-8 解码为文本。 */
export async function readBodyCapped(response: Response, maxBytes: number, options: ReadCappedOptions = {}): Promise<string> {
  const bytes = await readBytesCapped(response, maxBytes, options);
  return bytes.toString("utf8");
}
