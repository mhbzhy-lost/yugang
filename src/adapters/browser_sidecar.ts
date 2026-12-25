import { timingSafeEqual } from "node:crypto";
import {
  BROWSER_IDLE_TIMEOUT_MS,
  BROWSER_MAX_CAPTURE_BYTES,
  BROWSER_MAX_REQUEST_BYTES,
  BROWSER_MAX_SCREENSHOT_BYTES,
  validateBrowserActionRequest,
} from "../domain/browser_policy.ts";
import type { BrowserSidecarPort } from "../domain/ports_ext.ts";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_ENCODER = new TextEncoder();

export class BrowserSidecarError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "BrowserSidecarError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export function verifyBrowserBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!expectedToken || typeof authHeader !== "string") return false;
  if (!authHeader.startsWith("Bearer ")) return false;
  const a = TEXT_ENCODER.encode(authHeader.slice("Bearer ".length));
  const b = TEXT_ENCODER.encode(expectedToken);
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) return false;
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function decodeBase64(b64: string): Uint8Array {
  const cleaned = b64.replace(/^data:image\/png;base64,/i, "");
  return new Uint8Array(Buffer.from(cleaned, "base64"));
}

function validateSidecarPayload(data: Record<string, unknown>): void {
  for (const field of ["html", "text", "content", "capture", "snapshot"]) {
    const val = data[field];
    if (typeof val === "string") {
      const bytes = TEXT_ENCODER.encode(val).byteLength;
      if (bytes > BROWSER_MAX_CAPTURE_BYTES) {
        throw new BrowserSidecarError(
          "capture_too_large",
          `单次抓包超过上限（${bytes} > ${BROWSER_MAX_CAPTURE_BYTES}）`,
        );
      }
    }
  }

  for (const field of ["screenshot", "pngBase64"]) {
    const val = data[field];
    if (typeof val === "string" && val.length > 0) {
      const bytes = decodeBase64(val);
      if (bytes.byteLength > BROWSER_MAX_SCREENSHOT_BYTES) {
        throw new BrowserSidecarError(
          "screenshot_too_large",
          `截图超过上限（${bytes.byteLength} > ${BROWSER_MAX_SCREENSHOT_BYTES}）`,
        );
      }
      if (!hasPngMagic(bytes)) {
        throw new BrowserSidecarError("screenshot_not_png", "截图缺少 PNG 魔数");
      }
    }
  }
}

export interface BrowserSidecarClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class HttpBrowserSidecarClient implements BrowserSidecarPort {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: BrowserSidecarClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async health(): Promise<{ ok: boolean; engine: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/health`, {
      method: "GET",
      redirect: "error",
    });
    if (!res.ok) {
      throw new BrowserSidecarError("health_failed", `健康检查失败：${res.status}`, res.status);
    }
    const body = (await res.json()) as { ok?: unknown; engine?: unknown };
    return {
      ok: Boolean(body.ok),
      engine: typeof body.engine === "string" ? body.engine : "unknown",
    };
  }

  async action(req: {
    runId: string;
    action: string;
    step: number;
    params: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const validated = validateBrowserActionRequest({
      runId: req.runId,
      action: req.action,
      step: req.step,
      params: req.params,
    });
    if (!validated.ok) {
      throw new BrowserSidecarError(validated.code, validated.reason, 400);
    }

    const bodyText = JSON.stringify(validated.request);
    if (TEXT_ENCODER.encode(bodyText).byteLength > BROWSER_MAX_REQUEST_BYTES) {
      throw new BrowserSidecarError("payload_too_large", "请求体超过 20 MiB 上限", 413);
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    const res = await this.fetchImpl(`${this.baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: bodyText,
      redirect: "error",
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });

    if (res.status === 401 || res.status === 403) {
      throw new BrowserSidecarError("unauthorized", "浏览器侧车鉴权失败", res.status);
    }
    if (res.status === 409) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: unknown };
      const code = errBody.code === "stale_run" ? "stale_run" : "busy";
      throw new BrowserSidecarError(code, `浏览器侧车单飞冲突：${code}`, 409);
    }
    if (!res.ok) {
      throw new BrowserSidecarError(
        "action_failed",
        `浏览器动作失败：HTTP ${res.status}`,
        res.status,
      );
    }

    const data = (await res.json()) as Record<string, unknown>;
    validateSidecarPayload(data);
    return data;
  }

  async abort(runId: string): Promise<void> {
    await this.postRunControl("/session/abort", runId);
  }

  async close(runId: string): Promise<void> {
    await this.postRunControl("/session/close", runId);
  }

  private async postRunControl(path: string, runId: string): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId }),
      redirect: "error",
    });
    if (res.status === 409) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: unknown };
      const code = errBody.code === "stale_run" ? "stale_run" : "busy";
      throw new BrowserSidecarError(code, `浏览器侧车控制冲突：${code}`, 409);
    }
    if (!res.ok) {
      throw new BrowserSidecarError(
        "control_failed",
        `浏览器控制请求失败：HTTP ${res.status}`,
        res.status,
      );
    }
  }
}

export class BrowserSidecarGuard {
  readonly idleTimeoutMs = BROWSER_IDLE_TIMEOUT_MS;
  private readonly token: string;
  private activeRunId: string | null = null;
  private lastActivityMs = 0;

  constructor(token: string | undefined) {
    this.token = token ?? "";
  }

  authorize(authHeader: string | undefined): boolean {
    if (!this.token) return false;
    return verifyBrowserBearerToken(authHeader, this.token);
  }

  checkBodySize(byteLength: number): boolean {
    return byteLength <= BROWSER_MAX_REQUEST_BYTES;
  }

  acquire(
    runId: string,
    nowMs = Date.now(),
  ): { ok: true } | { ok: false; status: 409; code: "busy" | "stale_run" } {
    if (this.activeRunId !== null && nowMs - this.lastActivityMs >= this.idleTimeoutMs) {
      this.activeRunId = null;
    }
    if (this.activeRunId === null) {
      this.activeRunId = runId;
      this.lastActivityMs = nowMs;
      return { ok: true };
    }
    if (this.activeRunId === runId) {
      this.lastActivityMs = nowMs;
      return { ok: true };
    }
    return { ok: false, status: 409, code: "busy" };
  }

  release(runId: string): { ok: true } | { ok: false; status: 409; code: "stale_run" } {
    if (this.activeRunId !== runId) {
      return { ok: false, status: 409, code: "stale_run" };
    }
    this.activeRunId = null;
    return { ok: true };
  }
}
