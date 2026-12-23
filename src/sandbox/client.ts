/**
 * 鱼缸侧 Sandbox Sidecar HTTP 客户端与输出清洗脱敏。
 *
 * 运行在主鱼进程内（不在 sidecar 容器内运行），负责与独立无网 sandbox 容器通信、
 * 响应大小封顶、不可见字符清洗（保留换行与制表符）与双遍密钥脱敏。
 * 已移除 writeBinary / readBinary / destroy，共享卷直读写零拷贝。
 */
import { isAbortError } from "../lib/abort.ts";
import { BIDI_RE, CONTROL_KEEP_NEWLINE_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import type {
  SandboxEditRequest,
  SandboxEditResult,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxGrepRequest,
  SandboxGrepResult,
  SandboxReadRequest,
  SandboxReadResult,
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
}

export interface CreateSandboxClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly extraSecrets?: readonly string[];
  readonly retryDelayMs?: number;
  /** 可选共享令牌：缺省读 `SANDBOX_TOKEN`；非空时所有请求自动附带 `Authorization: Bearer <token>`。 */
  readonly token?: string;
}

const MAX_RESPONSE_TEXT_BYTES = 256 * 1024;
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
  const token = (options.token ?? process.env["SANDBOX_TOKEN"] ?? "").trim();

  async function send(
    path: string,
    init: {
      body: string;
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
          headers: {
            "content-type": init.contentType,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: init.body,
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
  };
}
