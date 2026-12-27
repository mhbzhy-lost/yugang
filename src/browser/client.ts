import { renderPromptMessage, requireMessage } from "../prompt/index.ts";
/**
 * 隔离浏览器 Sidecar HTTP RPC 客户端（计划 B：agent-browser 单轨协议）。
 *
 * 与 `browser-server/server.mjs` 精确对齐：
 *  - `POST /session/action`  `{ runId, step, action, params }` → 单轨 `ActionResult`（`content` + `contentKind`）
 *  - `POST /session/abort`   `{ runId }`
 *  - `POST /session/close`   `{ runId }`（轮末清场；非在途 runId 幂等 200）
 * 所有请求携带 `Authorization: Bearer <token>`，对错误正文执行双遍脱敏与控制字符清洗，确保密钥不外泄。
 * 不再向 sidecar 传 `persona`（单 profile 登录态），也不再承载 `ehFetch`（eh_browse 已改宿主直连闭环）。
 */
import { isAbortError } from "../lib/abort.ts";
import { sanitizeBrowserCaptureText } from "./sandbox-sink.ts";

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_TEXT_BYTES = 16 * 1024 * 1024;

export interface BrowserTabInfo {
  readonly index: number;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserActionRequest {
  readonly runId: string;
  readonly step: number;
  readonly action: string;
  readonly params?: Record<string, unknown>;
}

/** 抓包单轨：`snapshot`（ARIA 交互结构，含 ref）、`markdown`（页面正文）或 `screenshot`（PNG 网页截图）。 */
export type BrowserContentKind = "snapshot" | "markdown" | "screenshot";

export type BrowserActionResult =
  | {
      readonly ok: true;
      readonly action: string;
      readonly requestUrl?: string;
      readonly finalUrl: string;
      readonly title: string;
      readonly status?: number;
      readonly content?: string;
      readonly contentKind?: BrowserContentKind;
      readonly imageBase64?: string;
      readonly imageBytes?: number;
      readonly mimeType?: string;
      readonly tabs?: readonly BrowserTabInfo[];
    }
  | {
      readonly ok: false;
      readonly action: string;
      readonly requestUrl?: string;
      readonly finalUrl: string;
      readonly title: string;
      readonly status?: number;
      readonly error: string;
    };

export interface BrowserClient {
  action(req: BrowserActionRequest, signal?: AbortSignal): Promise<BrowserActionResult>;
  abort(runId: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  close(runId: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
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

function parseContentKind(raw: unknown): BrowserContentKind | undefined {
  return raw === "snapshot" || raw === "markdown" || raw === "screenshot" ? raw : undefined;
}

/** 解析 sidecar 的 action 响应为单轨结果；旧协议字段（snapshot / text / screenshotRelPath）一律忽略。 */
export function parseBrowserActionResult(data: Record<string, unknown>, fallbackAction: string): BrowserActionResult {
  if (typeof data["ok"] !== "boolean") {
    throw new BrowserClientError("invalid_response", "浏览器 action 响应缺少 ok 字段");
  }
  const action = typeof data["action"] === "string" ? data["action"] : fallbackAction;
  const base = {
    action,
    ...(typeof data["requestUrl"] === "string" ? { requestUrl: data["requestUrl"] } : {}),
    finalUrl: typeof data["finalUrl"] === "string" ? data["finalUrl"] : "",
    title: typeof data["title"] === "string" ? data["title"] : "",
    ...(typeof data["status"] === "number" ? { status: data["status"] } : {}),
  };
  if (!data["ok"]) {
    return {
      ok: false,
      ...base,
      error: typeof data["error"] === "string" && data["error"] ? data["error"] : requireMessage(undefined, "browser_action_failed"),
    };
  }
  const tabs = parseTabs(data["tabs"]);
  const contentKind = parseContentKind(data["contentKind"]);
  return {
    ok: true,
    ...base,
    ...(typeof data["content"] === "string" ? { content: data["content"] } : {}),
    ...(contentKind !== undefined ? { contentKind } : {}),
    ...(typeof data["imageBase64"] === "string" ? { imageBase64: data["imageBase64"] } : {}),
    ...(typeof data["imageBytes"] === "number" && Number.isFinite(data["imageBytes"]) ? { imageBytes: data["imageBytes"] } : {}),
    ...(typeof data["mimeType"] === "string" ? { mimeType: data["mimeType"] } : {}),
    ...(tabs !== undefined ? { tabs } : {}),
  };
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
      const rawMsg = typeof obj["message"] === "string" ? obj["message"] : String(remoteCode ?? renderPromptMessage(undefined, "browser_http_status", { status: String(res.status) }))
 const safeMsg = sanitizeBrowserCaptureText(rawMsg, 300, secrets) || renderPromptMessage(undefined, "browser_http_status", { status: String(res.status) });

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
          runId: req.runId,
          step: req.step,
          action: req.action,
          params: req.params ?? {},
        },
        actionTimeoutMs,
        signal,
      );
      return parseBrowserActionResult(data, req.action);
    },

    async abort(runId, signal) {
      const data = await postJson("/session/abort", { runId }, DEFAULT_CONTROL_TIMEOUT_MS, signal);
      return { ok: data["ok"] === undefined ? true : Boolean(data["ok"]) };
    },

    async close(runId, signal) {
      const data = await postJson("/session/close", { runId }, DEFAULT_CONTROL_TIMEOUT_MS, signal);
      return { ok: data["ok"] === undefined ? true : Boolean(data["ok"]) };
    },
  };
}
