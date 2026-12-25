import type { AsrClientPort, TtsClientPort } from "../domain/ports_ext.ts";
import {
  ASR_RAW_MAX_BYTES,
  SAY_VOICE_MAX_AUDIO_BYTES,
  applyVoiceHotFix,
} from "../domain/voice_asr_policy.ts";

export const DEFAULT_TTS_TIMEOUT_MS = 30_000;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{6,}/gi,
  /\bBearer\s+[A-Za-z0-9._-]+/gi,
  /(api[_-]?key|access[_-]?token|token|secret|password)\s*[:=]\s*["']?[^\s"',;}]+["']?/gi,
];

function redactErrorText(raw: string): string {
  let out = raw.split(/\r?\n/)[0] ?? "";
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out.slice(0, 200).trim() || "voice_request_failed";
}

function detectAudioMime(bytes: Uint8Array): string | null {
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = bytes;
  const ascii = (offset: number, s: string) =>
    bytes.byteLength >= offset + s.length &&
    [...s].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if ((b0 === 0x49 && b1 === 0x44 && b2 === 0x33) || (b0 === 0xff && (b1 & 0xe0) === 0xe0))
    return "audio/mpeg";
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return "audio/ogg";
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return "audio/flac";
  return ascii(4, "ftyp") ? "audio/mp4" : null;
}

function assertHttpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/\S+$/i.test(trimmed)) {
    throw new Error("语音服务 URL 必须为合法 http/https 地址");
  }
  return trimmed;
}

async function withTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  label: string,
): Promise<T> {
  if (externalSignal?.aborted) throw new Error(`${label}已中止`);
  const controller = new AbortController();
  let timedOut = false;
  const ms = Math.max(1, timeoutMs);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await run(controller.signal);
  } catch (err) {
    if (timedOut) throw new Error(`${label}超时`);
    if (externalSignal?.aborted) throw new Error(`${label}已中止`);
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${label}失败：${redactErrorText(msg)}`);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

export interface HttpAsrClientOptions {
  readonly baseUrl: string;
  readonly endpointPath?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly mode?: "multipart" | "json";
  readonly fetchImpl?: typeof fetch;
}

export class HttpAsrClient implements AsrClientPort {
  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly mode: "multipart" | "json";
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpAsrClientOptions) {
    const base = assertHttpUrl(opts.baseUrl);
    const path = (opts.endpointPath ?? "/v1/audio/transcriptions").replace(/^\/?/, "/");
    this.endpointUrl = `${base}${path}`;
    this.apiKey = opts.apiKey ?? "";
    this.model = opts.model ?? "whisper-1";
    this.mode = opts.mode ?? "multipart";
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async transcribe(
    audio: Uint8Array,
    format: "wav" | "mp3",
    opts: { maxSeconds: number; timeoutMs: number },
  ): Promise<string> {
    if (audio.byteLength === 0) throw new Error("ASR 音频为空");
    if (audio.byteLength > ASR_RAW_MAX_BYTES) throw new Error("ASR 音频超过体积上限");
    const mime = format === "wav" ? "audio/wav" : "audio/mpeg";
    return withTimeout(
      opts.timeoutMs,
      undefined,
      async (signal) => {
        const headers: Record<string, string> = {};
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        let body: BodyInit;
        if (this.mode === "json") {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify({
            model: this.model,
            format,
            max_seconds: opts.maxSeconds,
            audio_base64: Buffer.from(audio).toString("base64"),
          });
        } else {
          const form = new FormData();
          const copy = new Uint8Array(audio.byteLength);
          copy.set(audio);
          form.append("file", new Blob([copy], { type: mime }), `audio.${format}`);
          form.append("model", this.model);
          form.append("response_format", "json");
          body = form;
        }
        const res = await this.fetchImpl(this.endpointUrl, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal,
        });
        if (!res.ok) {
          const detail = redactErrorText(await res.text().catch(() => ""));
          throw new Error(`HTTP ${res.status}: ${detail}`);
        }
        const data = (await res.json()) as { text?: unknown; transcript?: unknown };
        const text =
          typeof data.text === "string"
            ? data.text
            : typeof data.transcript === "string"
              ? data.transcript
              : "";
        return text.trim();
      },
      "ASR 转写",
    );
  }
}

export interface HttpTtsClientOptions {
  readonly gptSovitsUrl?: string;
  readonly qwenTtsUrl?: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly maxAudioBytes?: number;
  readonly fetchImpl?: typeof fetch;
}

export class HttpTtsClient implements TtsClientPort {
  private readonly gptSovitsUrl: string | undefined;
  private readonly qwenTtsUrl: string | undefined;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxAudioBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpTtsClientOptions = {}) {
    this.gptSovitsUrl = opts.gptSovitsUrl ? assertHttpUrl(opts.gptSovitsUrl) : undefined;
    this.qwenTtsUrl = opts.qwenTtsUrl ? assertHttpUrl(opts.qwenTtsUrl) : undefined;
    this.apiKey = opts.apiKey ?? "";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
    this.maxAudioBytes = opts.maxAudioBytes ?? SAY_VOICE_MAX_AUDIO_BYTES;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async synthesize(req: {
    engine: "gpt-sovits" | "qwen-tts";
    text: string;
    speed?: number;
    url?: string;
    hotFix?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
  }): Promise<{ audio: Uint8Array; mime: string }> {
    const rawUrl = req.url ?? (req.engine === "gpt-sovits" ? this.gptSovitsUrl : this.qwenTtsUrl);
    if (!rawUrl) throw new Error(`TTS 通道 ${req.engine} 未配置服务 URL`);
    const targetUrl = assertHttpUrl(rawUrl);
    const text = applyVoiceHotFix(req.text.trim(), req.hotFix);
    if (!text) throw new Error("TTS 文本不能为空");
    const payload =
      req.engine === "gpt-sovits"
        ? { text, text_lang: "zh", ...(req.speed !== undefined ? { speed_factor: req.speed } : {}) }
        : { text, ...(req.speed !== undefined ? { speed: req.speed } : {}) };

    return withTimeout(
      this.timeoutMs,
      req.signal,
      async (signal) => {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        const res = await this.fetchImpl(targetUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          redirect: "error",
          signal,
        });
        if (!res.ok) {
          const detail = redactErrorText(await res.text().catch(() => ""));
          throw new Error(`HTTP ${res.status}: ${detail}`);
        }
        const declaredLen = Number(res.headers.get("content-length") ?? "0");
        if (Number.isFinite(declaredLen) && declaredLen > this.maxAudioBytes) {
          throw new Error(`音频体积超限：${declaredLen}`);
        }
        const audio = new Uint8Array(await res.arrayBuffer());
        if (audio.byteLength === 0) throw new Error("TTS 返回空音频");
        if (audio.byteLength > this.maxAudioBytes) {
          throw new Error(`音频体积超限：${audio.byteLength}`);
        }
        const detectedMime = detectAudioMime(audio);
        if (!detectedMime) throw new Error("TTS 响应缺少有效音频魔数");
        return { audio, mime: detectedMime };
      },
      "TTS 合成",
    );
  }
}
