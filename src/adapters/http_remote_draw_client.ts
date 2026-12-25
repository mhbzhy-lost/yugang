import {
  DRAW_REMOTE_HTTP_TIMEOUT_MS,
  type ImageFormat,
  detectImageFormat,
} from "../domain/draw_remote_policy.ts";
import type { DrawRemoteProviderId, RemoteDrawClientPort } from "../domain/ports_ext.ts";
import { readBoundedResponseBytes } from "./file_store_io.ts";

const FORMAT_TO_MIME: Readonly<Record<ImageFormat, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\/\/[^/\s:@]+:[^/\s@]+@/g,
  /\bsk-[A-Za-z0-9_-]{6,}/gi,
  /\bAIza[0-9A-Za-z_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._-]+/gi,
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\s*[:=]\s*["']?[^\s"',;}]+["']?/gi,
];

function redact(raw: string): string {
  let out = raw.split(/\r?\n/)[0] ?? "";
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out.slice(0, 220).trim() || "remote_draw_failed";
}

export class RemoteDrawHttpError extends Error {
  readonly submitted: boolean;
  readonly status: number | undefined;
  readonly code: string;

  constructor(message: string, opts: { submitted: boolean; status?: number; code: string }) {
    super(redact(message));
    this.name = "RemoteDrawHttpError";
    this.submitted = opts.submitted;
    this.status = opts.status;
    this.code = opts.code;
  }
}

export interface RemoteDrawProviderConfig {
  readonly url: string;
  readonly apiKey?: string;
}

export interface HttpRemoteDrawClientOptions {
  readonly providers: Partial<Readonly<Record<DrawRemoteProviderId, RemoteDrawProviderConfig>>>;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

type DrawRequest = Parameters<RemoteDrawClientPort["generate"]>[0];

function buildRequestBody(req: DrawRequest): Record<string, unknown> {
  const refs = req.refs ?? [];
  if (req.provider === "gemini") {
    const parts: Record<string, unknown>[] = [{ text: req.prompt }];
    for (const ref of refs) {
      parts.push({
        inlineData: {
          mimeType: ref.mime,
          data: Buffer.from(ref.bytes).toString("base64"),
        },
      });
    }
    return {
      contents: [{ role: "user", parts }],
      ...(req.aspectRatio
        ? { generationConfig: { imageConfig: { aspectRatio: req.aspectRatio } } }
        : {}),
    };
  }
  const refUrls = refs.map(
    (r) => `data:${r.mime};base64,${Buffer.from(r.bytes).toString("base64")}`,
  );
  if (req.provider === "wan" || req.provider === "qwen") {
    return {
      model: req.model,
      input: { prompt: req.prompt, ...(refUrls.length > 0 ? { images: refUrls } : {}) },
      parameters: req.aspectRatio ? { aspect_ratio: req.aspectRatio } : {},
    };
  }
  return {
    model: req.model,
    prompt: req.prompt,
    ...(req.aspectRatio ? { size: req.aspectRatio } : {}),
    ...(refUrls.length > 0 ? { images: refUrls } : {}),
    response_format: "b64_json",
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function extractBase64Image(payload: unknown): Uint8Array | null {
  const root = asRecord(payload);
  if (!root) return null;
  if (Array.isArray(root.data)) {
    const first = asRecord(root.data[0]);
    if (typeof first?.b64_json === "string") {
      return new Uint8Array(Buffer.from(first.b64_json, "base64"));
    }
  }
  if (Array.isArray(root.candidates)) {
    const cand = asRecord(root.candidates[0]);
    const content = asRecord(cand?.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      const pRec = asRecord(part);
      const inline = asRecord(pRec?.inlineData);
      if (typeof inline?.data === "string") {
        return new Uint8Array(Buffer.from(inline.data, "base64"));
      }
    }
  }
  const output = asRecord(root.output);
  if (output && Array.isArray(output.results)) {
    const first = asRecord(output.results[0]);
    if (typeof first?.b64_json === "string") {
      return new Uint8Array(Buffer.from(first.b64_json, "base64"));
    }
    if (typeof first?.image_base64 === "string") {
      return new Uint8Array(Buffer.from(first.image_base64, "base64"));
    }
  }
  if (typeof root.image_base64 === "string") {
    return new Uint8Array(Buffer.from(root.image_base64, "base64"));
  }
  return null;
}

export class HttpRemoteDrawClient implements RemoteDrawClientPort {
  private readonly providers: Partial<
    Readonly<Record<DrawRemoteProviderId, RemoteDrawProviderConfig>>
  >;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpRemoteDrawClientOptions) {
    this.providers = opts.providers;
    this.timeoutMs = opts.timeoutMs ?? DRAW_REMOTE_HTTP_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async generate(req: DrawRequest): Promise<{ imageBytes: Uint8Array; mime: string }> {
    const cfg = this.providers[req.provider];
    if (!cfg || !/^https?:\/\/\S+$/i.test(cfg.url.trim())) {
      throw new RemoteDrawHttpError(`通道 ${req.provider} 未配置有效 URL`, {
        submitted: false,
        code: "AUTH_ERROR",
      });
    }
    if (req.signal?.aborted) {
      throw new RemoteDrawHttpError("画图请求已中止", { submitted: false, code: "ABORTED" });
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (cfg.apiKey) {
        if (req.provider === "gemini") headers["x-goog-api-key"] = cfg.apiKey;
        else headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      const baseUrl = cfg.url.trim().replace(/\/+$/, "");
      const targetUrl =
        req.provider === "gemini" && req.model && !baseUrl.includes(":generateContent")
          ? `${baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`
          : baseUrl;
      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(buildRequestBody(req)),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        const submitted = res.status >= 500 || res.status === 0;
        const code = res.status === 401 || res.status === 403 ? "AUTH_ERROR" : `HTTP_${res.status}`;
        throw new RemoteDrawHttpError(`HTTP ${res.status}: ${bodyText}`, {
          submitted,
          status: res.status,
          code,
        });
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const rawBytes = await readBoundedResponseBytes(res, MAX_RESPONSE_BYTES, "远程画图响应");
      let imageBytes: Uint8Array;
      if (contentType.startsWith("image/")) {
        imageBytes = rawBytes;
      } else {
        const payload: unknown = JSON.parse(new TextDecoder().decode(rawBytes));
        const decoded = extractBase64Image(payload);
        if (!decoded) {
          throw new RemoteDrawHttpError("远程画图响应缺少图片数据", {
            submitted: true,
            code: "INVALID_RESPONSE",
          });
        }
        imageBytes = decoded;
      }
      const fmt = detectImageFormat(imageBytes);
      if (!fmt) {
        throw new RemoteDrawHttpError("远程画图响应图片魔数无效", {
          submitted: true,
          code: "INVALID_IMAGE",
        });
      }
      return { imageBytes, mime: FORMAT_TO_MIME[fmt] };
    } catch (err) {
      if (err instanceof RemoteDrawHttpError) throw err;
      if (timedOut) {
        throw new RemoteDrawHttpError(`远程画图超时 (${req.provider})`, {
          submitted: true,
          code: "TIMEOUT",
        });
      }
      if (req.signal?.aborted) {
        throw new RemoteDrawHttpError(`远程画图已中止 (${req.provider})`, {
          submitted: true,
          code: "ABORTED",
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteDrawHttpError(`远程画图失败：${msg}`, {
        submitted: true,
        code: "NETWORK_ERROR",
      });
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }
}
