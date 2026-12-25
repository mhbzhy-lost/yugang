import {
  COMFY_MAX_OUTPUT_BYTES,
  COMFY_POLL_INTERVAL_MS,
  COMFY_REQUEST_TIMEOUT_MS,
  COMFY_SUBMIT_TIMEOUT_MS,
  classifyComfyWsMessage,
  isValidComfyUiUrl,
} from "../domain/draw_policy.ts";
import type { ComfyUiClientPort } from "../domain/ports_ext.ts";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class ComfyUiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ComfyUiError";
    this.code = code;
  }
}

export interface ComfyTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface ComfyWsLike {
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void;
  close(): void;
}

export interface ComfyUiClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timers?: ComfyTimers;
  wsFactory?: (url: string) => ComfyWsLike;
  submitTimeoutMs?: number;
  requestTimeoutMs?: number;
  pollIntervalMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_TIMERS: ComfyTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

const hasPngMagic = (b: Uint8Array): boolean =>
  b.byteLength >= PNG_MAGIC.byteLength && PNG_MAGIC.every((v, i) => b[i] === v);

function firstImageRef(entry: Record<string, unknown>) {
  const outputs = entry.outputs;
  if (typeof outputs !== "object" || outputs === null) return null;
  for (const node of Object.values(outputs as Record<string, unknown>)) {
    const imgs =
      typeof node === "object" && node !== null ? (node as Record<string, unknown>).images : null;
    const first = Array.isArray(imgs) ? imgs[0] : null;
    if (typeof first !== "object" || first === null) continue;
    const img = first as Record<string, unknown>;
    if (typeof img.filename === "string" && img.filename.length > 0) {
      return {
        filename: img.filename,
        subfolder: typeof img.subfolder === "string" ? img.subfolder : "",
        type: typeof img.type === "string" ? img.type : "output",
      };
    }
  }
  return null;
}

export class HttpComfyUiClient implements ComfyUiClientPort {
  private readonly baseUrl: string;
  private readonly wsBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timers: ComfyTimers;
  private readonly wsFactory?: (url: string) => ComfyWsLike;
  private readonly submitTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxOutputBytes: number;

  constructor(opts: ComfyUiClientOptions) {
    if (!isValidComfyUiUrl(opts.baseUrl)) {
      throw new ComfyUiError("invalid_comfyui_url", `非法 COMFYUI_URL：${opts.baseUrl}`);
    }
    this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, "");
    this.wsBaseUrl = this.baseUrl.replace(/^http:/i, "ws:");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timers = opts.timers ?? DEFAULT_TIMERS;
    if (opts.wsFactory !== undefined) this.wsFactory = opts.wsFactory;
    this.submitTimeoutMs = opts.submitTimeoutMs ?? COMFY_SUBMIT_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? COMFY_REQUEST_TIMEOUT_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? COMFY_POLL_INTERVAL_MS;
    this.maxOutputBytes = opts.maxOutputBytes ?? COMFY_MAX_OUTPUT_BYTES;
  }

  async submitWorkflow(workflow: Record<string, unknown>, clientId: string, signal?: AbortSignal) {
    const res = await this.req(
      `${this.baseUrl}/prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: workflow, client_id: clientId }),
      },
      this.submitTimeoutMs,
      signal,
    );
    if (!res.ok) throw new ComfyUiError("submit_failed", `ComfyUI 提交失败：HTTP ${res.status}`);
    const body = (await res.json()) as { prompt_id?: unknown };
    if (typeof body.prompt_id !== "string" || body.prompt_id.length === 0) {
      throw new ComfyUiError("invalid_submit_response", "ComfyUI 未返回合法 prompt_id");
    }
    return { promptId: body.prompt_id };
  }

  async pollHistory(
    promptId: string,
    signal?: AbortSignal,
  ): Promise<{ done: boolean; error?: string; imageBytes?: Uint8Array }> {
    const res = await this.req(
      `${this.baseUrl}/history/${encodeURIComponent(promptId)}`,
      { method: "GET" },
      this.requestTimeoutMs,
      signal,
    );
    if (!res.ok)
      throw new ComfyUiError("history_failed", `ComfyUI history 失败：HTTP ${res.status}`);
    const entry = ((await res.json()) as Record<string, unknown>)[promptId];
    if (typeof entry !== "object" || entry === null) return { done: false };
    const rec = entry as Record<string, unknown>;
    const st = rec.status as { status_str?: unknown } | undefined;
    if (st?.status_str === "error") return { done: true, error: "ComfyUI 执行失败" };
    const ref = firstImageRef(rec);
    if (!ref) return { done: false };
    const url = `${this.baseUrl}/view?${new URLSearchParams(ref)}`;
    const imgRes = await this.req(url, { method: "GET" }, this.requestTimeoutMs, signal);
    if (!imgRes.ok) throw new ComfyUiError("image_fetch_failed", `HTTP ${imgRes.status}`);
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    if (bytes.byteLength > this.maxOutputBytes) {
      throw new ComfyUiError("image_too_large", `出图超限：${bytes.byteLength}`);
    }
    if (!hasPngMagic(bytes)) throw new ComfyUiError("image_not_png", "出图缺少 PNG 魔数");
    return { done: true, imageBytes: bytes };
  }

  watchProgress(
    _promptId: string,
    clientId: string,
    onStage: (stage: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.wsFactory) return Promise.resolve();
    const ws = this.wsFactory(`${this.wsBaseUrl}/ws?clientId=${encodeURIComponent(clientId)}`);
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", finish);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve();
      };
      signal?.addEventListener("abort", finish, { once: true });
      ws.addEventListener("message", (ev) => {
        let data: unknown = ev.data;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch {
            return;
          }
        }
        const cls = classifyComfyWsMessage(data);
        if (cls.kind === "stage") onStage(cls.stage);
        else if (cls.kind === "terminal") finish();
      });
      ws.addEventListener("close", finish);
      ws.addEventListener("error", finish);
    });
  }

  async waitForCompletion(
    promptId: string,
    clientId: string,
    opts: { maxWaitMs: number; onStage?: (stage: string) => void; signal?: AbortSignal },
  ): Promise<{ done: boolean; error?: string; imageBytes?: Uint8Array }> {
    const deadline = this.timers.now() + opts.maxWaitMs;
    let wakeFn: (() => void) | null = null;
    let wsDone = false;
    void this.watchProgress(promptId, clientId, (s) => opts.onStage?.(s), opts.signal).then(() => {
      wsDone = true;
      wakeFn?.();
    });
    while (this.timers.now() <= deadline) {
      if (opts.signal?.aborted) throw new ComfyUiError("aborted", "ComfyUI 等待已中止");
      const polled = await this.pollHistory(promptId, opts.signal);
      if (polled.done) return polled;
      if (wsDone) {
        const finalPoll = await this.pollHistory(promptId, opts.signal);
        if (finalPoll.done) return finalPoll;
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.timers.clearTimeout(handle);
          if (wakeFn === finish) wakeFn = null;
          resolve();
        };
        const handle = this.timers.setTimeout(finish, this.pollIntervalMs);
        wakeFn = finish;
      });
    }
    throw new ComfyUiError("timeout", "ComfyUI 等待出图超时");
  }

  private async req(url: string, init: RequestInit, timeoutMs: number, ext?: AbortSignal) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = this.timers.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    ext?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new ComfyUiError("timeout", `ComfyUI 请求超时（${timeoutMs}ms）`);
      if (ext?.aborted) throw new ComfyUiError("aborted", "ComfyUI 请求已中止");
      throw new ComfyUiError("unreachable", err instanceof Error ? err.message : "ComfyUI 不可达");
    } finally {
      this.timers.clearTimeout(timer);
      ext?.removeEventListener("abort", onAbort);
    }
  }
}
