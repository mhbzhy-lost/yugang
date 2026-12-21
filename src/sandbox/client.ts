/**
 * 鱼缸侧 Sandbox Sidecar HTTP 客户端与输出清洗脱敏。
 *
 * 运行在主鱼进程内（不在 sidecar 容器内运行），负责与独立无网 sandbox 容器通信、
 * 响应大小封顶、不可见字符清洗（保留换行与制表符）与双遍密钥脱敏。
 */
import { isAbortError } from "../lib/abort.ts";
import { readBytesCapped, ResponseTooLargeError } from "../lib/http.ts";
import { BIDI_RE, CONTROL_KEEP_NEWLINE_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import type {
  SandboxDestroyRequest,
  SandboxDestroyResult,
  SandboxEditRequest,
  SandboxEditResult,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxGrepRequest,
  SandboxGrepResult,
  SandboxReadBinaryRequest,
  SandboxReadBinaryResult,
  SandboxReadRequest,
  SandboxReadResult,
  SandboxWriteBinaryRequest,
  SandboxWriteRequest,
  SandboxWriteResult,
} from "./types.ts";

export type SandboxClientErrorKind =
  | "unavailable"
  | "busy"
  | "bad_request"
  | "http_error"
  | "invalid_response";

export class SandboxClientError extends Error {
  readonly kind: SandboxClientErrorKind;
  readonly status?: number;
  readonly remoteCode?: string;

  constructor(
    kind: SandboxClientErrorKind,
    message: string,
    options: { status?: number; remoteCode?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SandboxClientError";
    this.kind = kind;
    this.status = options.status;
    this.remoteCode = options.remoteCode;
  }
}

export interface SandboxClient {
  exec(req: SandboxExecRequest, signal?: AbortSignal): Promise<SandboxExecResult>;
  read(req: SandboxReadRequest, signal?: AbortSignal): Promise<SandboxReadResult>;
  write(req: SandboxWriteRequest, signal?: AbortSignal): Promise<SandboxWriteResult>;
  edit(req: SandboxEditRequest, signal?: AbortSignal): Promise<SandboxEditResult>;
  grep(req: SandboxGrepRequest, signal?: AbortSignal): Promise<SandboxGrepResult>;
  /**
   * 原生二进制流写入（application/octet-stream，零 JSON/base64 膨胀），HTTP 超时 45s。
   * data 必须是 Buffer/Uint8Array；单文件上限由 sidecar 的 maxImportBytes 裁定（超限映射 413 bad_request）。
   */
  writeBinary(req: SandboxWriteBinaryRequest, signal?: AbortSignal): Promise<SandboxWriteResult>;
  /**
   * 原生二进制流读取：响应字节原样返回，不经文本清洗与脱敏（调用方按用途自行处理）；
   * 响应封顶 16 MiB + 余量（服务端 x-sandbox-bytes 声明更大时以声明为准，但绝不超过 64 MiB + 余量）。
   */
  readBinary(req: SandboxReadBinaryRequest, signal?: AbortSignal): Promise<SandboxReadBinaryResult>;
  /**
   * 显式销毁会话（POST /session/destroy）：空闲会话回收目录与 UID 槽位；运行中会话 sidecar 回 409（remoteCode
   * 为 session_busy，调用方退避后重试）；未知会话幂等 destroyed:false。可选声明以兼容存量测试手写 mock 桩。
   */
  destroy?(req: SandboxDestroyRequest, signal?: AbortSignal): Promise<SandboxDestroyResult>;
}

export interface CreateSandboxClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly extraSecrets?: readonly string[];
  readonly retryDelayMs?: number;
}

const MAX_RESPONSE_TEXT_BYTES = 256 * 1024;
/** 二进制传输 HTTP 超时：需低于宿主透明同步 / 成品提取所经工具（bash / say_media / look）的工具超时。 */
const BINARY_HTTP_TIMEOUT_MS = 45_000;
/** 二进制响应封顶：缺省 16 MiB + 1 MiB 余量；服务端 x-sandbox-bytes 声明更大时以声明值为准，但绝不超过策略硬上限 64 MiB + 余量。 */
const DEFAULT_MAX_BINARY_BYTES = 17 * 1024 * 1024;
const ABSOLUTE_MAX_BINARY_BYTES = 65 * 1024 * 1024;
const BINARY_RESPONSE_MARGIN_BYTES = 64 * 1024;
const DEFAULT_OUTPUT_MAX_CHARS = 4000;
const DEFAULT_READ_MAX_CHARS = 16_000;
const DEFAULT_GREP_LINE_MAX_CHARS = 300;

/** 剔除 bidi / 零宽与 C0/C1/DEL 控制字符，但保留 \t (0x09) 与 \n (0x0A)（沙盒缩进输出依赖），\r 规范化为无。 */
export function sanitizeSandboxOutput(text: string, maxChars = DEFAULT_OUTPUT_MAX_CHARS): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .replace(BIDI_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(CONTROL_KEEP_NEWLINE_RE, "");
  if (cleaned.length <= maxChars) return cleaned;
  return [...cleaned].slice(0, maxChars).join("");
}

function cleanAndRedact(text: string, secrets: readonly string[], maxChars: number): string {
  const first = redactSecrets(text, secrets);
  const sanitized = sanitizeSandboxOutput(first, maxChars);
  return redactSecrets(sanitized, secrets);
}

function isConnRefused(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object" && (cause as { code?: unknown }).code === "ECONNREFUSED") {
    return true;
  }
  return (err as { code?: unknown }).code === "ECONNREFUSED";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createSandboxClient(options: CreateSandboxClientOptions): SandboxClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const secrets = (options.extraSecrets ?? []).filter((s) => typeof s === "string" && s.length >= 4);
  const retryDelayMs = options.retryDelayMs ?? 300;

  async function send(
    path: string,
    init: {
      body: string | Uint8Array;
      contentType: string;
      timeoutMs: number;
      signal?: AbortSignal;
      retryOnConnRefused?: boolean;
    },
  ): Promise<Response> {
    const url = `${base}${path}`;
    const signal = init.signal;

    const attempt = async (): Promise<Response> => {
      const timeoutSignal = AbortSignal.timeout(init.timeoutMs);
      const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      try {
        return await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": init.contentType },
          // TS 5.7+ 的 Uint8Array<ArrayBufferLike> 与 lib BodyInit 的 ArrayBufferView<ArrayBuffer> 不相容，运行时无需拷贝
          body: init.body as BodyInit,
          signal: merged,
        });
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw err;
        throw new SandboxClientError("unavailable", "沙盒服务不可达", { cause: err });
      }
    };

    try {
      return await attempt();
    } catch (err) {
      if (
        init.retryOnConnRefused &&
        err instanceof SandboxClientError &&
        err.kind === "unavailable" &&
        isConnRefused(err.cause) &&
        !signal?.aborted
      ) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
        return await attempt();
      }
      throw err;
    }
  }

  /** 非 2xx 响应：读取错误体并映射为 SandboxClientError（429 busy / 400·413 bad_request / 其余 http_error）；消息先清洗脱敏再带出。 */
  async function toRemoteError(res: Response): Promise<SandboxClientError> {
    const rawText = await res.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_RESPONSE_TEXT_BYTES) {
      return new SandboxClientError("invalid_response", "沙盒响应体超出大小上限", { status: res.status });
    }

    let parsed: unknown;
    try {
      parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
    } catch {
      return new SandboxClientError(res.status >= 500 ? "http_error" : "bad_request", `沙盒 HTTP ${res.status}`, {
        status: res.status,
      });
    }

    const obj = isPlainObject(parsed) ? parsed : {};
    const remoteCode = typeof obj["error"] === "string" ? obj["error"] : undefined;
    // sidecar 错误正文属于不可信外部文本：进 SandboxClientError（会拼进工具回执）之前先清洗 + 双遍脱敏
    const msg = cleanAndRedact(
      typeof obj["message"] === "string" ? obj["message"] : (remoteCode ?? `沙盒 HTTP ${res.status}`),
      secrets,
      500,
    );
    if (res.status === 429) {
      return new SandboxClientError("busy", msg, { status: 429, remoteCode });
    }
    if (res.status === 400 || res.status === 413) {
      return new SandboxClientError("bad_request", msg, { status: res.status, remoteCode });
    }
    return new SandboxClientError("http_error", msg, { status: res.status, remoteCode });
  }

  /** 2xx JSON 响应：文本封顶 + 合法性校验，任何畸形响应均为 invalid_response。 */
  async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
    const rawText = await res.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_RESPONSE_TEXT_BYTES) {
      throw new SandboxClientError("invalid_response", "沙盒响应体超出大小上限", { status: res.status });
    }

    let parsed: unknown;
    try {
      parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
    } catch {
      throw new SandboxClientError("invalid_response", "沙盒返回了非法 JSON", { status: res.status });
    }

    if (!isPlainObject(parsed)) {
      throw new SandboxClientError("invalid_response", "沙盒响应顶层不是 JSON 对象", { status: res.status });
    }
    return parsed;
  }

  async function postJson(
    path: string,
    payload: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    retryOnConnRefused = false,
  ): Promise<Record<string, unknown>> {
    const res = await send(path, {
      body: JSON.stringify(payload),
      contentType: "application/json",
      timeoutMs,
      signal,
      retryOnConnRefused,
    });
    if (!res.ok) throw await toRemoteError(res);
    return await readJsonObject(res);
  }

  function maxBinaryResponseBytes(res: Response): number {
    const declared = Number(res.headers.get("x-sandbox-bytes"));
    if (Number.isInteger(declared) && declared > 0) {
      return Math.min(declared + BINARY_RESPONSE_MARGIN_BYTES, ABSOLUTE_MAX_BINARY_BYTES);
    }
    return DEFAULT_MAX_BINARY_BYTES;
  }

  /**
   * 封顶读二进制响应体：累计超过 limit 立即 cancel 读取器并抛 invalid_response，不整包缓冲后才校验；
   * 没有 body 的响应对象退回 arrayBuffer()。signal 让挂起的读流也能被取消打断（中止原样上抛，不裹成「读取失败」）。
   */
  async function readBinaryBody(res: Response, limit: number, signal?: AbortSignal): Promise<Buffer> {
    try {
      return await readBytesCapped(res, limit, { signal });
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new SandboxClientError("invalid_response", "沙盒二进制响应超过大小上限", { status: res.status });
      }
      throw error;
    }
  }

  /** x-sandbox-path 响应头缺失/非法/为空时回退为请求路径；合法值也只取清洗后的可读文本。 */
  function decodePathHeader(raw: string | null, fallback: string): string {
    if (raw === null || raw.length === 0) return fallback;
    try {
      const decoded = sanitizeSandboxOutput(decodeURIComponent(raw), 200);
      return decoded.length > 0 ? decoded : fallback;
    } catch {
      return fallback;
    }
  }

  return {
    async exec(req, signal) {
      const httpTimeoutMs = (req.timeoutMs ?? 10_000) + 5_000;
      const data = await postJson("/exec", req, httpTimeoutMs, signal, false);
      if (typeof data["stdout"] !== "string" || typeof data["stderr"] !== "string") {
        throw new SandboxClientError("invalid_response", "exec 响应缺少 stdout/stderr");
      }
      return {
        exitCode: typeof data["exitCode"] === "number" ? data["exitCode"] : null,
        signal: typeof data["signal"] === "string" ? data["signal"] : null,
        timedOut: Boolean(data["timedOut"]),
        stdout: cleanAndRedact(data["stdout"], secrets, DEFAULT_OUTPUT_MAX_CHARS),
        stderr: cleanAndRedact(data["stderr"], secrets, DEFAULT_OUTPUT_MAX_CHARS),
        truncated: Boolean(data["truncated"]),
        durationMs: typeof data["durationMs"] === "number" ? data["durationMs"] : 0,
        allowedTools: Array.isArray(data["allowedTools"])
          ? data["allowedTools"].filter((x): x is string => typeof x === "string")
          : [],
      };
    },

    async read(req, signal) {
      const data = await postJson("/fs/read", req, 10_000, signal, true);
      if (typeof data["content"] !== "string" || typeof data["path"] !== "string") {
        throw new SandboxClientError("invalid_response", "read 响应格式无效");
      }
      return {
        path: data["path"],
        content: cleanAndRedact(data["content"], secrets, DEFAULT_READ_MAX_CHARS),
        totalLines: typeof data["totalLines"] === "number" ? data["totalLines"] : 0,
        startLine: typeof data["startLine"] === "number" ? data["startLine"] : 1,
        endLine: typeof data["endLine"] === "number" ? data["endLine"] : 1,
        truncated: Boolean(data["truncated"]),
      };
    },

    async write(req, signal) {
      const data = await postJson("/fs/write", req, 10_000, signal, false);
      if (typeof data["path"] !== "string" || typeof data["bytes"] !== "number") {
        throw new SandboxClientError("invalid_response", "write 响应格式无效");
      }
      return { path: data["path"], bytes: data["bytes"] };
    },

    async edit(req, signal) {
      const data = await postJson("/fs/edit", req, 10_000, signal, false);
      if (
        typeof data["path"] !== "string" ||
        typeof data["replacements"] !== "number" ||
        typeof data["bytes"] !== "number"
      ) {
        throw new SandboxClientError("invalid_response", "edit 响应格式无效");
      }
      return { path: data["path"], replacements: data["replacements"], bytes: data["bytes"] };
    },

    async grep(req, signal) {
      const data = await postJson("/fs/grep", req, 10_000, signal, true);
      if (!Array.isArray(data["matches"])) {
        throw new SandboxClientError("invalid_response", "grep 响应格式无效");
      }
      const matches = data["matches"]
        .filter((m): m is Record<string, unknown> => isPlainObject(m))
        .map((m) => ({
          path: typeof m["path"] === "string" ? m["path"] : "",
          line: typeof m["line"] === "number" ? m["line"] : 0,
          text: cleanAndRedact(typeof m["text"] === "string" ? m["text"] : "", secrets, DEFAULT_GREP_LINE_MAX_CHARS),
        }));
      return { matches, truncated: Boolean(data["truncated"]) };
    },

    async writeBinary(req, signal) {
      // Buffer 亦为 Uint8Array；以共享内存的视图直传，避免 16 MiB 级额外拷贝
      if (!(req.data instanceof Uint8Array)) {
        throw new SandboxClientError("bad_request", "writeBinary 的 data 必须是 Buffer/Uint8Array");
      }
      const view = new Uint8Array(req.data.buffer, req.data.byteOffset, req.data.byteLength);
      const res = await send(
        `/fs/write-binary?sessionId=${encodeURIComponent(req.sessionId)}&path=${encodeURIComponent(req.path)}`,
        { body: view, contentType: "application/octet-stream", timeoutMs: BINARY_HTTP_TIMEOUT_MS, signal },
      );
      if (!res.ok) throw await toRemoteError(res);
      const data = await readJsonObject(res);
      if (typeof data["path"] !== "string" || typeof data["bytes"] !== "number") {
        throw new SandboxClientError("invalid_response", "writeBinary 响应格式无效");
      }
      return { path: data["path"], bytes: data["bytes"] };
    },

    async readBinary(req, signal) {
      // 只读幂等：与 read/grep 一致，ECONNREFUSED 瞬时失败自动重试 1 次
      const res = await send("/fs/read-binary", {
        body: JSON.stringify({ sessionId: req.sessionId, path: req.path }),
        contentType: "application/json",
        timeoutMs: BINARY_HTTP_TIMEOUT_MS,
        signal,
        retryOnConnRefused: true,
      });
      if (!res.ok) throw await toRemoteError(res);

      const limit = maxBinaryResponseBytes(res);
      const declaredLength = Number(res.headers.get("content-length"));
      if (declaredLength > limit) {
        // 早退前先取消 body：不让连接上剩余的字节继续被缓冲
        await res.body?.cancel().catch(() => {});
        throw new SandboxClientError("invalid_response", "沙盒二进制响应超过大小上限", { status: res.status });
      }
      let data: Buffer;
      try {
        data = await readBinaryBody(res, limit, signal);
      } catch (err) {
        // 分块读取自己抛出的「超过大小上限」原样透传，不裹成「读取失败」
        if (err instanceof SandboxClientError) throw err;
        if (signal?.aborted || isAbortError(err)) throw err;
        throw new SandboxClientError("invalid_response", "沙盒二进制响应读取失败", { status: res.status, cause: err });
      }
      if (data.byteLength > limit) {
        throw new SandboxClientError("invalid_response", "沙盒二进制响应超过大小上限", { status: res.status });
      }
      return { path: decodePathHeader(res.headers.get("x-sandbox-path"), req.path), data, bytes: data.byteLength };
    },

    async destroy(req, signal) {
      const data = await postJson("/session/destroy", req, 10_000, signal, false);
      if (typeof data["sessionId"] !== "string") {
        throw new SandboxClientError("invalid_response", "destroy 响应格式无效");
      }
      return { sessionId: data["sessionId"], destroyed: Boolean(data["destroyed"]) };
    },
  };
}
