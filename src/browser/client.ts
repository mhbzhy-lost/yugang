/**
 * 隔离浏览器 Sidecar HTTP RPC 客户端。
 *
 * 与 `browser-server/server.mjs` 精确对齐：
 *  - `POST /session/action`
 *  - `POST /session/abort`
 *  - `POST /session/close`
 * 所有请求携带 `Authorization: Bearer <token>`，对错误正文执行双遍脱敏与控制字符清洗，确保密钥不外泄。
 */
import { sanitizeBrowserCaptureText } from "./sandbox-sink.ts";

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;
const DEFAULT_EH_FETCH_TIMEOUT_MS = 35_000;
const MAX_RESPONSE_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_EH_IMAGE_BYTES = 12 * 1024 * 1024;

export interface BrowserTabInfo {
  readonly index: number;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserActionRequest {
  readonly persona: string;
  readonly runId: string;
  readonly step: number;
  readonly action: string;
  readonly params?: Record<string, unknown>;
}

export interface BrowserActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly requestUrl?: string;
  readonly finalUrl: string;
  readonly title: string;
  readonly status?: number;
  readonly snapshot?: string;
  readonly text?: string;
  readonly screenshotRelPath?: string;
  readonly tabs?: readonly BrowserTabInfo[];
  readonly error?: string;
}

export interface BrowserEhFetchRequest {
  readonly persona: string;
  readonly url: string;
  readonly mode: "html" | "image";
  readonly timeoutMs?: number;
}

export interface BrowserEhFetchResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly finalUrl?: string;
  readonly contentType?: string;
  readonly bodyText?: string;
  readonly bodyBytes?: Buffer;
  readonly byteLength?: number;
  readonly error?: string;
}

export interface BrowserClient {
  action(req: BrowserActionRequest, signal?: AbortSignal): Promise<BrowserActionResult>;
  abort(runId: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  close(persona?: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  ehFetch?(req: BrowserEhFetchRequest, signal?: AbortSignal): Promise<BrowserEhFetchResult>;
}

export type BrowserClientErrorKind =
  | "unavailable"
  | "unauthorized"
  | "stale_run"
  | "busy"
  | "bad_request"
  | "http_error"
  | "invalid_response"
  | "aborted";

export class BrowserClientError extends Error {
  readonly kind: BrowserClientErrorKind;
  readonly status?: number;
  readonly remoteCode?: string;

  constructor(
    kind: BrowserClientErrorKind,
    message: string,
    options: { status?: number; remoteCode?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BrowserClientError";
    this.kind = kind;
    this.status = options.status;
    this.remoteCode = options.remoteCode;
  }
}

export interface CreateHttpBrowserClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetch?: typeof fetch;
  readonly actionTimeoutMs?: number;
  readonly extraSecrets?: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError")
  );
}

function parseTabs(raw: unknown): BrowserTabInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tabs: BrowserTabInfo[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    tabs.push({
      index: typeof item["index"] === "number" ? item["index"] : tabs.length,
      url: typeof item["url"] === "string" ? item["url"] : "",
      title: typeof item["title"] === "string" ? item["title"] : "",
      active: Boolean(item["active"]),
    });
  }
  return tabs;
}

/** 创建带 Bearer 鉴权、动作超时与错误脱敏的浏览器侧车 HTTP 客户端。 */
export function createHttpBrowserClient(opts: CreateHttpBrowserClientOptions): BrowserClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const token = opts.token?.trim() ?? "";
  const actionTimeoutMs = Math.max(1_000, opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS);
  const secrets = [
    ...(token.length >= 4 ? [token] : []),
    ...(opts.extraSecrets ?? []).filter((s) => typeof s === "string" && s.length >= 4),
  ];

  async function postJson(
    path: string,
    payload: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      throw new BrowserClientError("aborted", "浏览器请求已中止");
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: mergedSignal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new BrowserClientError("aborted", "浏览器请求已中止", { cause: err });
      }
      if (timeoutSignal.aborted || isAbortError(err)) {
        throw new BrowserClientError("unavailable", "浏览器侧车请求超时", { cause: err });
      }
      const msg = sanitizeBrowserCaptureText(err instanceof Error ? err.message : String(err), 200, secrets);
      throw new BrowserClientError("unavailable", msg ? `浏览器侧车不可达: ${msg}` : "浏览器侧车不可达", { cause: err });
    }

    const rawText = await res.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_RESPONSE_TEXT_BYTES) {
      throw new BrowserClientError("invalid_response", "浏览器响应体超出大小上限", { status: res.status });
    }

    let parsed: unknown;
    try {
      parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
    } catch {
      if (!res.ok) {
        throw new BrowserClientError(res.status >= 500 ? "http_error" : "bad_request", `浏览器 HTTP ${res.status}`, {
          status: res.status,
        });
      }
      throw new BrowserClientError("invalid_response", "浏览器返回了非法 JSON", { status: res.status });
    }

    if (!res.ok) {
      const obj = isPlainObject(parsed) ? parsed : {};
      const remoteCode = typeof obj["error"] === "string" ? obj["error"] : undefined;
      const rawMsg = typeof obj["message"] === "string" ? obj["message"] : remoteCode ?? `浏览器 HTTP ${res.status}`;
      const safeMsg = sanitizeBrowserCaptureText(rawMsg, 300, secrets) || `浏览器 HTTP ${res.status}`;

      if (res.status === 401) {
        throw new BrowserClientError("unauthorized", "浏览器侧车鉴权失败", { status: 401, remoteCode });
      }
      if (res.status === 409) {
        if (remoteCode === "stale_run") {
          throw new BrowserClientError("stale_run", "浏览器会话已过期或被新任务接管", { status: 409, remoteCode });
        }
        if (remoteCode === "busy") {
          throw new BrowserClientError("busy", "浏览器侧车正在执行其他任务", { status: 409, remoteCode });
        }
      }
      if (res.status === 400 || res.status === 413 || res.status === 422) {
        throw new BrowserClientError("bad_request", safeMsg, { status: res.status, remoteCode });
      }
      throw new BrowserClientError("http_error", safeMsg, { status: res.status, remoteCode });
    }

    if (!isPlainObject(parsed)) {
      throw new BrowserClientError("invalid_response", "浏览器响应顶层不是 JSON 对象", { status: res.status });
    }
    return parsed;
  }

  return {
    async action(req, signal) {
      const data = await postJson(
        "/session/action",
        {
          persona: req.persona,
          runId: req.runId,
          step: req.step,
          action: req.action,
          params: req.params ?? {},
        },
        actionTimeoutMs,
        signal,
      );

      if (typeof data["ok"] !== "boolean") {
        throw new BrowserClientError("invalid_response", "浏览器 action 响应缺少 ok 字段");
      }

      const tabs = parseTabs(data["tabs"]);
      return {
        ok: data["ok"],
        action: typeof data["action"] === "string" ? data["action"] : req.action,
        ...(typeof data["requestUrl"] === "string" ? { requestUrl: data["requestUrl"] } : {}),
        finalUrl: typeof data["finalUrl"] === "string" ? data["finalUrl"] : "",
        title: typeof data["title"] === "string" ? data["title"] : "",
        ...(typeof data["status"] === "number" ? { status: data["status"] } : {}),
        ...(typeof data["snapshot"] === "string" ? { snapshot: data["snapshot"] } : {}),
        ...(typeof data["text"] === "string" ? { text: data["text"] } : {}),
        ...(typeof data["screenshotRelPath"] === "string" ? { screenshotRelPath: data["screenshotRelPath"] } : {}),
        ...(tabs !== undefined ? { tabs } : {}),
        ...(typeof data["error"] === "string" ? { error: data["error"] } : {}),
      };
    },

    async abort(runId, signal) {
      const data = await postJson("/session/abort", { runId }, DEFAULT_CONTROL_TIMEOUT_MS, signal);
      return { ok: data["ok"] === undefined ? true : Boolean(data["ok"]) };
    },

    async close(persona, signal) {
      const payload = persona !== undefined ? { persona } : {};
      const data = await postJson("/session/close", payload, DEFAULT_CONTROL_TIMEOUT_MS, signal);
      return { ok: data["ok"] === undefined ? true : Boolean(data["ok"]) };
    },

    async ehFetch(req, signal) {
      const timeoutMs =
        req.timeoutMs !== undefined && Number.isFinite(req.timeoutMs)
          ? Math.max(5_000, Math.min(40_000, Math.floor(req.timeoutMs) + 5_000))
          : DEFAULT_EH_FETCH_TIMEOUT_MS;
      const payload = {
        persona: req.persona,
        url: req.url,
        mode: req.mode,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      };

      if (req.mode === "html") {
        const data = await postJson("/eh/fetch", payload, timeoutMs, signal);
        return {
          ok: Boolean(data["ok"]),
          ...(typeof data["status"] === "number" ? { status: data["status"] } : {}),
          ...(typeof data["finalUrl"] === "string" ? { finalUrl: data["finalUrl"] } : {}),
          ...(typeof data["contentType"] === "string" ? { contentType: data["contentType"] } : {}),
          ...(typeof data["bodyText"] === "string" ? { bodyText: data["bodyText"] } : {}),
          ...(typeof data["error"] === "string" ? { error: data["error"] } : {}),
        };
      }

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) headers["authorization"] = `Bearer ${token}`;

      let res: Response;
      try {
        res = await fetchImpl(`${base}/eh/fetch`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: mergedSignal,
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new BrowserClientError("aborted", "浏览器请求已中止", { cause: err });
        }
        if (timeoutSignal.aborted || isAbortError(err)) {
          throw new BrowserClientError("unavailable", "浏览器侧车请求超时", { cause: err });
        }
        const msg = sanitizeBrowserCaptureText(err instanceof Error ? err.message : String(err), 200, secrets);
        throw new BrowserClientError("unavailable", msg ? `浏览器侧车不可达: ${msg}` : "浏览器侧车不可达", { cause: err });
      }

      const ct = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (res.ok && ct.startsWith("image/")) {
        const chunks: Buffer[] = [];
        let total = 0;
        if (res.body) {
          for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
            const buf = Buffer.from(chunk);
            total += buf.byteLength;
            if (total > MAX_EH_IMAGE_BYTES) {
              throw new BrowserClientError("bad_request", "图片响应超出大小上限", { status: 413, remoteCode: "response_too_large" });
            }
            chunks.push(buf);
          }
        }
        const bodyBytes = Buffer.concat(chunks, total);
        const upstreamStatus = Number(res.headers.get("x-eh-status") ?? res.status);
        const finalUrl = res.headers.get("x-eh-final-url") ?? req.url;
        const contentType = res.headers.get("x-eh-content-type") ?? ct;
        return {
          ok: true,
          status: Number.isFinite(upstreamStatus) ? upstreamStatus : 200,
          finalUrl,
          contentType,
          bodyBytes,
          byteLength: bodyBytes.byteLength,
        };
      }

      const rawText = await res.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_RESPONSE_TEXT_BYTES) {
        throw new BrowserClientError("invalid_response", "浏览器响应体超出大小上限", { status: res.status });
      }
      let parsed: Record<string, unknown> = {};
      try {
        const candidate = rawText.length > 0 ? (JSON.parse(rawText) as unknown) : {};
        if (isPlainObject(candidate)) parsed = candidate;
      } catch {
        // fallback below
      }
      const remoteCode = typeof parsed["error"] === "string" ? parsed["error"] : undefined;
      const rawMsg = typeof parsed["message"] === "string" ? parsed["message"] : remoteCode ?? `浏览器 HTTP ${res.status}`;
      const safeMsg = sanitizeBrowserCaptureText(rawMsg, 300, secrets) || `浏览器 HTTP ${res.status}`;
      if (res.status === 401) {
        throw new BrowserClientError("unauthorized", "浏览器侧车鉴权失败", { status: 401, remoteCode });
      }
      if (res.status === 409 && remoteCode === "busy") {
        throw new BrowserClientError("busy", "浏览器侧车正在执行其他任务", { status: 409, remoteCode });
      }
      if (res.status === 400 || res.status === 413 || res.status === 422) {
        throw new BrowserClientError("bad_request", safeMsg, { status: res.status, remoteCode });
      }
      throw new BrowserClientError("http_error", safeMsg, { status: res.status, remoteCode });
    },
  };
}
