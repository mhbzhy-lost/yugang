import { timingSafeEqual } from "node:crypto";
import type { RendererClientPort } from "../domain/ports_ext.ts";

export const RENDERER_CLIENT_TIMEOUT_MS = 20_000;
export const RENDERER_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const RENDERER_MAX_REQUEST_BYTES = 12 * 1024 * 1024;
export const RENDERER_MAX_QUEUE = 4;

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_ENCODER = new TextEncoder();

export type RendererErrorCode =
  | "screenshot_renderer_unauthorized"
  | "screenshot_renderer_payload_too_large"
  | "screenshot_renderer_busy"
  | "screenshot_renderer_timeout"
  | "screenshot_renderer_bad_request"
  | "screenshot_renderer_bad_content_type"
  | "screenshot_renderer_too_large"
  | "screenshot_renderer_not_png"
  | "screenshot_renderer_aborted"
  | "screenshot_renderer_unreachable"
  | "screenshot_renderer_failed";

export class RendererError extends Error {
  readonly code: RendererErrorCode;
  readonly status?: number;
  constructor(code: RendererErrorCode, message: string, status?: number) {
    super(message);
    this.name = "RendererError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export const hasPngMagic = (b: Uint8Array): boolean =>
  b.byteLength >= PNG_MAGIC.byteLength && PNG_MAGIC.every((v, i) => b[i] === v);

export function verifyBearerToken(authHeader: string | undefined, expected: string): boolean {
  if (!expected || !authHeader?.startsWith("Bearer ")) return false;
  const a = TEXT_ENCODER.encode(authHeader.slice(7));
  const b = TEXT_ENCODER.encode(expected);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

const mapStatusToCode = (status: number): RendererErrorCode => {
  if (status === 401 || status === 403) return "screenshot_renderer_unauthorized";
  if (status === 413) return "screenshot_renderer_payload_too_large";
  if (status === 429) return "screenshot_renderer_busy";
  if (status === 504) return "screenshot_renderer_timeout";
  if (status === 400) return "screenshot_renderer_bad_request";
  return "screenshot_renderer_failed";
};

export interface RendererClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class HttpRendererClient implements RendererClientPort {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(opts: RendererClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? RENDERER_CLIENT_TIMEOUT_MS;
    this.maxResponseBytes = opts.maxResponseBytes ?? RENDERER_MAX_RESPONSE_BYTES;
  }

  async health(): Promise<{ ok: boolean; engine: string; authConfigured: boolean }> {
    const res = await this.fetchImpl(`${this.baseUrl}/health`, {
      method: "GET",
      redirect: "error",
    });
    if (!res.ok)
      throw new RendererError(
        "screenshot_renderer_failed",
        `健康检查失败：${res.status}`,
        res.status,
      );
    const body = (await res.json()) as { ok?: unknown; engine?: unknown; authConfigured?: unknown };
    return {
      ok: Boolean(body.ok),
      engine: typeof body.engine === "string" ? body.engine : "unknown",
      authConfigured: Boolean(body.authConfigured),
    };
  }

  renderQqMessages(payload: Record<string, unknown>, signal?: AbortSignal) {
    return this.render("/render/qq-messages", payload, signal);
  }

  renderMarkdown(payload: Record<string, unknown>, signal?: AbortSignal) {
    return this.render("/render/markdown", payload, signal);
  }

  private async render(
    path: string,
    payload: Record<string, unknown>,
    externalSignal?: AbortSignal,
  ): Promise<{ png: Uint8Array; truncated: boolean }> {
    if (externalSignal?.aborted)
      throw new RendererError("screenshot_renderer_aborted", "渲染请求已中止");
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok)
        throw new RendererError(mapStatusToCode(res.status), `HTTP ${res.status}`, res.status);
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.toLowerCase().startsWith("image/png")) {
        throw new RendererError("screenshot_renderer_bad_content_type", `非 image/png：${ct}`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > this.maxResponseBytes) {
        throw new RendererError("screenshot_renderer_too_large", `响应体超限：${buf.byteLength}`);
      }
      if (!hasPngMagic(buf)) {
        throw new RendererError("screenshot_renderer_not_png", "响应体缺少 PNG 魔数");
      }
      return { png: buf, truncated: res.headers.get("x-yugang-truncated") === "1" };
    } catch (err) {
      if (err instanceof RendererError) throw err;
      if (timedOut) throw new RendererError("screenshot_renderer_timeout", "渲染请求超时");
      if (externalSignal?.aborted)
        throw new RendererError("screenshot_renderer_aborted", "渲染请求已中止");
      throw new RendererError("screenshot_renderer_unreachable", "渲染服务不可达");
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }
}

interface QueuedTask<T> {
  run: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class RendererQueueGuard {
  private readonly token: string;
  private readonly maxQueue: number;
  private active = false;
  private readonly queue: QueuedTask<unknown>[] = [];

  constructor(token: string | undefined, maxQueue = RENDERER_MAX_QUEUE) {
    this.token = token ?? "";
    this.maxQueue = maxQueue;
  }

  health(): { ok: true; engine: "chromium-cdp"; authConfigured: boolean } {
    return { ok: true, engine: "chromium-cdp", authConfigured: this.token.length > 0 };
  }

  authorize(authHeader: string | undefined): boolean {
    return this.token.length > 0 && verifyBearerToken(authHeader, this.token);
  }

  checkBodySize(byteLength: number): boolean {
    return byteLength <= RENDERER_MAX_REQUEST_BYTES;
  }

  enqueue<T>(
    authHeader: string | undefined,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): { status: 200; promise: Promise<T> } | { status: 401 | 429; code: RendererErrorCode } {
    if (!this.authorize(authHeader))
      return { status: 401, code: "screenshot_renderer_unauthorized" };
    if (this.active && this.queue.length >= this.maxQueue) {
      return { status: 429, code: "screenshot_renderer_busy" };
    }
    const promise = new Promise<T>((resolve, reject) => {
      const entry: QueuedTask<T> = {
        run: task,
        resolve,
        reject,
        ...(signal !== undefined ? { signal } : {}),
      };
      if (signal) {
        entry.onAbort = () => {
          const idx = this.queue.indexOf(entry as QueuedTask<unknown>);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            reject(new RendererError("screenshot_renderer_aborted", "排队请求已取消"));
          }
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry as QueuedTask<unknown>);
      this.drain();
    });
    return { status: 200, promise };
  }

  private drain(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) return;
    if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
    if (next.signal?.aborted) {
      next.reject(new RendererError("screenshot_renderer_aborted", "请求已取消"));
      this.drain();
      return;
    }
    this.active = true;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    next.signal?.addEventListener("abort", onAbort, { once: true });
    next
      .run(controller.signal)
      .then(next.resolve, next.reject)
      .finally(() => {
        next.signal?.removeEventListener("abort", onAbort);
        this.active = false;
        this.drain();
      });
  }
}
