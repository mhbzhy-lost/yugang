import path from "node:path";
import type { SandboxExecPort } from "../domain/ports_ext.ts";

export const DEFAULT_SANDBOX_BASE_URL = "http://sandbox:8090";
export const DEFAULT_SANDBOX_ROOT = "/workspace";
export const DEFAULT_SANDBOX_TIMEOUT_MS = 30_000;

const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{6,}/gi,
  /\bBearer\s+[A-Za-z0-9._-]+/gi,
  /(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"',;}]+["']?/gi,
];

function redact(raw: string): string {
  let out = raw.split(/\r?\n/)[0] ?? "";
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out.slice(0, 200).trim() || "sandbox_error";
}

export interface HttpSandboxClientOptions {
  readonly baseUrl?: string;
  readonly rootDir?: string;
  readonly scopeDir?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class HttpSandboxClient implements SandboxExecPort {
  private readonly baseUrl: string;
  private readonly rootDir: string;
  private readonly scopeDir: string | undefined;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpSandboxClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_SANDBOX_BASE_URL).replace(/\/+$/, "");
    this.rootDir = path.posix.resolve(opts.rootDir ?? DEFAULT_SANDBOX_ROOT);
    this.scopeDir = opts.scopeDir?.trim() || undefined;
    this.token = opts.token ?? "";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  resolveSafePath(relPath: string): string {
    const trimmed = relPath.trim();
    if (!trimmed) throw new Error("沙盒路径不能为空");
    if (trimmed.includes("\0") || trimmed.includes("\\")) {
      throw new Error("沙盒路径含非法字符");
    }
    if (trimmed.startsWith("/") || DRIVE_LETTER_RE.test(trimmed) || URL_SCHEME_RE.test(trimmed)) {
      throw new Error("沙盒禁止绝对路径或协议路径");
    }
    const parts = trimmed.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error("沙盒路径越界或含非法段");
    }
    if (parts.some((p) => p.toLowerCase() === "meme-inbox")) {
      throw new Error("沙盒禁止访问 meme-inbox 目录");
    }
    const resolved = path.posix.resolve(this.rootDir, trimmed);
    const prefix = this.rootDir === "/" ? "/" : `${this.rootDir}/`;
    if (resolved !== this.rootDir && !resolved.startsWith(prefix)) {
      throw new Error("沙盒路径越出根目录");
    }
    return resolved;
  }

  private async postJson<T>(
    endpoint: string,
    body: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const externalSignal = opts?.signal;
    if (externalSignal?.aborted) throw new Error("沙盒请求已中止");
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.max(1, timeoutMs),
    );
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const payload =
        this.scopeDir && body.scopeDir === undefined ? { ...body, scopeDir: this.scopeDir } : body;
      const res = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = redact(await res.text().catch(() => ""));
        throw new Error(`HTTP ${res.status}: ${detail}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (timedOut) throw new Error(`沙盒操作超时 (${endpoint})`);
      if (externalSignal?.aborted) throw new Error(`沙盒操作已中止 (${endpoint})`);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`沙盒调用失败：${redact(msg)}`);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }

  async readFile(relPath: string): Promise<string> {
    const safe = this.resolveSafePath(relPath);
    const res = await this.postJson<{ content?: unknown }>("/exec/read", {
      path: relPath.trim(),
      resolvedPath: safe,
    });
    return typeof res.content === "string" ? res.content : "";
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const safe = this.resolveSafePath(relPath);
    await this.postJson("/exec/write", {
      path: relPath.trim(),
      resolvedPath: safe,
      content,
    });
  }

  async editFile(relPath: string, target: string, replacement: string): Promise<boolean> {
    const safe = this.resolveSafePath(relPath);
    const res = await this.postJson<{ changed?: unknown }>("/exec/edit", {
      path: relPath.trim(),
      resolvedPath: safe,
      target,
      replacement,
    });
    return Boolean(res.changed);
  }

  async grep(pattern: string, relDir?: string): Promise<readonly string[]> {
    const body: Record<string, unknown> = { pattern };
    if (relDir !== undefined) {
      const safe = this.resolveSafePath(relDir);
      body.dir = relDir.trim();
      body.resolvedDir = safe;
    }
    const res = await this.postJson<{ matches?: unknown }>("/exec/grep", body);
    return Array.isArray(res.matches)
      ? res.matches.filter((m): m is string => typeof m === "string")
      : [];
  }

  async bash(
    command: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (!command.trim()) throw new Error("沙盒 bash 命令不能为空");
    const res = await this.postJson<{
      exitCode?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    }>(
      "/exec/bash",
      {
        command,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      },
      opts,
    );
    return {
      exitCode: typeof res.exitCode === "number" ? res.exitCode : -1,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
    };
  }
}
