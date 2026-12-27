import { renderPromptMessage, requireMessage } from "../prompt/index.ts";
/**
 * 浏览器抓包 → 沙盒工作区同步桥（计划 B 单轨：每步一份 `content` + `contentKind`）。
 *
 * 职责：
 * 1. 使用保留换行的 `sanitizeSandboxOutput` + 双遍 `redactSecrets` 清洗抓包文本（绝不用 200 字单行折叠的 `sanitizeExternalText`）；
 * 2. 剥离审计 URL 中的敏感 query/hash 参数与 userinfo 密码；
 * 3. 将每步抓包整份写入沙盒单文件 `browser/<runId>/step-NN.md`（markdown）/ `step-NN.txt`（snapshot），
 *    仍受 `DEFAULT_CAPTURE_MAX_CHARS` 物理封顶保护；仅当调用方显式传入正整数 `maxChunkBytes` 时才按该值切分
 *    `step-NN-p1.<ext>`、`p2.<ext>`…（每片不超限且不劈开多字节字符）；
 *    - 并写入 `browser/<runId>/index.json`（含每步实际文件 `chunks`）；
 * 4. 当 `sandboxClient` 缺省或写入失败时优雅降级返回 `warning`，不阻塞浏览器主流程。
 */
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { chatSandboxDirOf } from "../channel/chat-sandbox.ts";
import type { BrowserContentKind } from "./client.ts";
import { redactSecrets } from "../media/draw-remote/redact.ts";
import { sanitizeSandboxOutput, type SandboxClient } from "../sandbox/client.ts";

const DEFAULT_CAPTURE_MAX_CHARS = 200_000;
const MAX_AUDIT_URL_CHARS = 4096;
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SENSITIVE_QUERY_EXACT = new Set([
  "token",
  "code",
  "key",
  "secret",
  "auth",
  "authorization",
  "password",
  "passwd",
  "pwd",
  "apikey",
  "api_key",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "session",
  "session_id",
  "sid",
  "sig",
  "signature",
  "jwt",
  "bearer",
  "credential",
  "oauth_token",
  "csrf_token",
  "auth_token",
]);

const SENSITIVE_SUFFIX_RE = /(?:^|[_-])(token|secret|password|passwd|pwd|apikey|auth|signature|credential|jwt|bearer)$/;
const SENSITIVE_KEY_OR_CODE_RE = /(?:^|[_-])(api_key|api-key|key|code|sig)$/;
const FALLBACK_URL_PARAM_RE =
  /([?&#](?:access_token|refresh_token|id_token|oauth_token|auth_token|csrf_token|token|code|secret|client_secret|auth|authorization|api_key|apikey|key|password|passwd|pwd|session|session_id|sid|signature|sig|jwt|bearer|credential)=)[^&#\s]+/gi;

export interface BrowserStepCaptureMeta {
  readonly action: string;
  readonly requestUrl?: string;
  readonly finalUrl?: string;
  readonly title?: string;
  readonly status?: number;
}

export interface BrowserIndexTrace {
  readonly runId: string;
  readonly task: string;
  readonly persona: string;
  readonly steps: readonly unknown[];
  readonly summary: string;
  readonly aborted: boolean;
}

export interface CreateBrowserSandboxSinkOptions {
  readonly runId: string;
  readonly conversationId: ConversationId | string;
  /** 当前会话持久沙盒根目录；传入后所有抓包与截图直写本地磁盘（无软链原子写）。 */
  readonly sandboxDir?: string;
  /** 过渡期兼容旧 HTTP SandboxClient；Task 3 移除。 */
  readonly sandboxClient?: SandboxClient;
  readonly maxChunkBytes?: number;
  readonly extraSecrets?: readonly string[];
}

export interface BrowserSandboxSink {
  /** 写入单步抓包：`contentKind === "markdown"` 落 `.md`，否则（缺省 snapshot）落 `.txt`。 */
  saveStepCapture(
    step: number,
    meta: BrowserStepCaptureMeta,
    rawContent?: string,
    contentKind?: BrowserContentKind,
    signal?: AbortSignal,
  ): Promise<{ files: string[]; warning?: string }>;
  /** 写入单步网页 PNG 截图（直落 `<sandboxDir>/browser/<runId>/step-NN.png`，验 PNG 魔数与 ≤ 8 MiB）。 */
  saveScreenshot(
    step: number,
    meta: BrowserStepCaptureMeta,
    pngBytes: Buffer,
    signal?: AbortSignal,
  ): Promise<{ files: string[]; warning?: string }>;
  saveIndex(
    trace: BrowserIndexTrace,
    signal?: AbortSignal,
  ): Promise<{ indexFile?: string; warning?: string }>;
}

/**
 * 保留换行与缩进清洗浏览器抓包文本，并做双遍密钥脱敏。
 * 第二遍用于捕获原本被零宽/bidi 字符打断的密钥字面量。
 */
export function sanitizeBrowserCaptureText(
  text: string,
  maxChars = DEFAULT_CAPTURE_MAX_CHARS,
  extraSecrets: readonly string[] = [],
): string {
  if (typeof text !== "string" || text.length === 0 || maxChars <= 0) return "";
  const first = redactSecrets(text, extraSecrets);
  const sanitized = sanitizeSandboxOutput(first, maxChars);
  return redactSecrets(sanitized, extraSecrets);
}

function isSensitiveQueryParam(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_QUERY_EXACT.has(lower)) return true;
  if (SENSITIVE_SUFFIX_RE.test(lower)) return true;
  return SENSITIVE_KEY_OR_CODE_RE.test(lower);
}

function parseHashParts(hash: string): { routePrefix: string; params: string[] } {
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  const qIdx = body.indexOf("?");
  if (qIdx !== -1) {
    const routePrefix = body.slice(0, qIdx);
    const queryStr = body.slice(qIdx + 1);
    return {
      routePrefix: `${routePrefix}?`,
      params: queryStr ? queryStr.split("&") : [],
    };
  }
  return {
    routePrefix: "",
    params: body ? body.split("&") : [],
  };
}

/** 判断 URL 是否包含敏感凭据（userinfo、敏感 query/hash 参数或密钥字面量）。 */
export function hasSensitiveUrlCredentials(rawUrl: string, extraSecrets: readonly string[] = []): boolean {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.username || parsed.password) return true;
  for (const [key] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParam(key)) return true;
  }
  if (parsed.hash) {
    const { params } = parseHashParts(parsed.hash);
    for (const part of params) {
      const eq = part.indexOf("=");
      if (eq !== -1 && isSensitiveQueryParam(part.slice(0, eq))) {
        return true;
      }
    }
  }
  return redactSecrets(rawUrl, extraSecrets) !== rawUrl;
}

/** 剥离 URL 中的敏感 query/hash 参数与 userinfo 密码，并应用不可见字符清洗与双遍脱敏。 */
export function redactAuditUrl(rawUrl: string, extraSecrets: readonly string[] = []): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) {
      parsed.username = sanitizeBrowserCaptureText(parsed.username, 256, extraSecrets);
    }
    if (parsed.password) {
      parsed.password = "***";
    }
    if (parsed.pathname) {
      parsed.pathname = sanitizeBrowserCaptureText(parsed.pathname, 1024, extraSecrets);
    }
    const entries = [...parsed.searchParams.entries()];
    for (const key of new Set(entries.map(([k]) => k))) {
      parsed.searchParams.delete(key);
    }
    for (const [key, val] of entries) {
      parsed.searchParams.append(
        key,
        isSensitiveQueryParam(key) ? "***" : sanitizeBrowserCaptureText(val, 1024, extraSecrets),
      );
    }
    if (parsed.hash) {
      const { routePrefix, params } = parseHashParts(parsed.hash);
      const safeRoutePrefix = routePrefix
        ? `${sanitizeBrowserCaptureText(routePrefix.slice(0, -1), 512, extraSecrets)}?`
        : "";
      const redactedParts = params.map((part) => {
        const eq = part.indexOf("=");
        if (eq === -1) return sanitizeBrowserCaptureText(part, 512, extraSecrets);
        const k = part.slice(0, eq);
        const v = part.slice(eq + 1);
        const safeKey = sanitizeBrowserCaptureText(k, 128, extraSecrets);
        return `${safeKey}=${isSensitiveQueryParam(k) ? "***" : sanitizeBrowserCaptureText(v, 512, extraSecrets)}`;
      });
      parsed.hash = `#${safeRoutePrefix}${redactedParts.join("&")}`;
    }
    return sanitizeSandboxOutput(parsed.toString(), MAX_AUDIT_URL_CHARS);
  } catch {
    return sanitizeBrowserCaptureText(
      rawUrl.replace(FALLBACK_URL_PARAM_RE, "$1***"),
      MAX_AUDIT_URL_CHARS,
      extraSecrets,
    );
  }
}

function assertSafeRunId(runId: string): string {
  const trimmed = runId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..") || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error("invalid runId");
  }
  return trimmed;
}

/** 按 UTF-8 字节上限切分文本，优先在换行边界切分，单行超限时按码点切分以防截断多字节字符（新闻源料落盘同源复用）。 */
export function splitUtf8ByBytes(text: string, maxBytes: number): string[] {
  if (text.length === 0) return [""];
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
  };

  for (const line of text.split("\n")) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    const joinBytes = current.length > 0 ? 1 + lineBytes : lineBytes;
    if (currentBytes + joinBytes <= maxBytes) {
      current += current.length > 0 ? `\n${line}` : line;
      currentBytes += joinBytes;
      continue;
    }

    flush();
    if (lineBytes <= maxBytes) {
      current = line;
      currentBytes = lineBytes;
      continue;
    }

    for (const ch of line) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (currentBytes + chBytes > maxBytes && current.length > 0) {
        flush();
      }
      current += ch;
      currentBytes += chBytes;
    }
  }

  flush();
  return chunks.length > 0 ? chunks : [""];
}

/** 拼单步抓包文件正文：头部（动作 / 脱敏 URL / 标题 / 状态）+ 单轨正文节。 */
function formatStepStream(
  step: number,
  meta: BrowserStepCaptureMeta,
  rawContent: string | undefined,
  contentKind: BrowserContentKind | undefined,
  extraSecrets: readonly string[],
): string {
  const paddedStep = String(step).padStart(2, "0");
  const lines: string[] = [`# Step ${paddedStep} (${sanitizeBrowserCaptureText(meta.action, 100, extraSecrets)})`];
  if (meta.requestUrl) lines.push(`requestUrl: ${redactAuditUrl(meta.requestUrl, extraSecrets)}`);
  if (meta.finalUrl) lines.push(`finalUrl: ${redactAuditUrl(meta.finalUrl, extraSecrets)}`);
  if (meta.title) lines.push(`title: ${sanitizeBrowserCaptureText(meta.title, 500, extraSecrets)}`);
  if (meta.status !== undefined) lines.push(`status: ${meta.status}`);

  const content = rawContent ? sanitizeBrowserCaptureText(rawContent, DEFAULT_CAPTURE_MAX_CHARS, extraSecrets) : "";
  if (content) {
    lines.push("", contentKind === "markdown" ? "[Page Markdown]" : "[ARIA Snapshot]", content);
  }

  return lines.join("\n");
}

/** 单轨文件扩展名：markdown → md，snapshot → txt。 */
export function browserCaptureExt(contentKind: BrowserContentKind | undefined): "md" | "txt" {
  return contentKind === "markdown" ? "md" : "txt";
}

function sanitizeWarning(err: unknown, extraSecrets: readonly string[]): string {
  const msg = err instanceof Error ? err.message : String(err);
  return sanitizeBrowserCaptureText(msg, 300, extraSecrets) || "unknown error";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeTraceValue(value: unknown, extraSecrets: readonly string[], keyHint = ""): unknown {
  if (typeof value === "string") {
    if (keyHint === "requestUrl" || keyHint === "finalUrl" || keyHint === "url") {
      return redactAuditUrl(value, extraSecrets);
    }
    return sanitizeBrowserCaptureText(value, 16_000, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeTraceValue(item, extraSecrets));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = sanitizeTraceValue(v, extraSecrets, k);
    }
    return out;
  }
  return value;
}

/** 无软链逐级建目录 + 独占临时文件原子写到 `<sandboxDir>/<relPath>`（fail-closed 防逃逸与软链替换）。 */
function writeFileDirectNoFollow(sandboxDir: string, relPath: string, data: Buffer): void {
  mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(sandboxDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("symlink_blocked: sandboxDir is not a real directory");
  }
  const canonicalRoot = realpathSync(sandboxDir);
  const segs = relPath.split("/").filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) {
    throw new Error(`bad_path: ${relPath}`);
  }

  let cur = canonicalRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]!);
    let existed = true;
    try {
      lstatSync(cur);
    } catch {
      existed = false;
    }
    if (!existed) {
      mkdirSync(cur, { mode: 0o700 });
    }
    const st = lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`symlink_blocked: directory replaced by symlink (${segs.slice(0, i + 1).join("/")})`);
    }
    const realCur = realpathSync(cur);
    if (realCur !== canonicalRoot && !realCur.startsWith(canonicalRoot + sep)) {
      throw new Error(`outside: path escapes sandboxDir (${relPath})`);
    }
  }

  const targetAbs = join(cur, segs[segs.length - 1]!);
  try {
    const targetStat = lstatSync(targetAbs);
    if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
      throw new Error(`symlink_blocked: target is symlink or directory (${relPath})`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const parent = dirname(targetAbs);
  const tmpPath = join(parent, `.bs-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  let created = false;
  try {
    const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      const parentReal = realpathSync(parent);
      if (parentReal !== canonicalRoot && !parentReal.startsWith(canonicalRoot + sep)) {
        throw new Error(`outside: parent escapes sandboxDir (${relPath})`);
      }
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetAbs);
  } catch (err) {
    if (created) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // 忽略临时文件清理失败
      }
    }
    throw err;
  }
}

/** 仅显式传入正整数时才分片；未传或非法值一律整份单文件落盘。 */
function resolveMaxChunkBytes(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(4, Math.floor(raw));
}

/** 创建浏览器抓包沙盒同步器（优先本地 `sandboxDir` 直写；过渡期兼容旧 `sandboxClient`）。 */
export function createBrowserSandboxSink(opts: CreateBrowserSandboxSinkOptions): BrowserSandboxSink {
  const safeRunId = assertSafeRunId(opts.runId);
  const sandboxDir = opts.sandboxDir?.trim() ? resolve(opts.sandboxDir.trim()) : undefined;
  const scopeDir =
    (opts.conversationId ? chatSandboxDirOf(opts.conversationId) : undefined)
    ?? (sandboxDir ? basename(sandboxDir) : undefined);
  const maxChunkBytes = resolveMaxChunkBytes(opts.maxChunkBytes);
  const extraSecrets = opts.extraSecrets ?? [];
  const stepChunks = new Map<number, string[]>();

  async function writeText(relPath: string, content: string, signal?: AbortSignal): Promise<void> {
    if (sandboxDir) {
      writeFileDirectNoFollow(sandboxDir, relPath, Buffer.from(content, "utf8"));
      return;
    }
    if (!scopeDir) {
      throw new Error("sandbox_unavailable: 缺少有效 scopeDir");
    }
    await opts.sandboxClient!.write({ scopeDir, path: relPath, content }, signal);
  }

  return {
    async saveStepCapture(step, meta, rawContent, contentKind, signal) {
      if (!sandboxDir && !opts.sandboxClient) {
        return { files: [], warning: requireMessage(undefined, "browser_warn_no_sink") };
      }

      const stepNo = Math.max(0, Math.floor(step));
      const paddedStep = String(stepNo).padStart(2, "0");
      const kind: BrowserContentKind | undefined = contentKind === "markdown" || contentKind === "snapshot" ? contentKind : undefined;
      const content = formatStepStream(stepNo, meta, rawContent, kind, extraSecrets);
      const chunks = maxChunkBytes !== undefined ? splitUtf8ByBytes(content, maxChunkBytes) : [content];
      const ext = browserCaptureExt(kind);
      const writtenFiles: string[] = [];

      for (let i = 0; i < chunks.length; i++) {
        // 默认整份单文件无 -p1 后缀；显式配置 maxChunkBytes 且超限才按需分片 p1 / p2 …
        const path =
          chunks.length === 1
            ? `browser/${safeRunId}/step-${paddedStep}.${ext}`
            : `browser/${safeRunId}/step-${paddedStep}-p${i + 1}.${ext}`;
        try {
          await writeText(path, chunks[i]!, signal);
          writtenFiles.push(path);
        } catch (err) {
          if (writtenFiles.length > 0) stepChunks.set(stepNo, [...writtenFiles]);
          return {
            files: writtenFiles,
            warning: `sandbox_write_failed (${path}): ${sanitizeWarning(err, extraSecrets)}`,
          };
        }
      }

      stepChunks.set(stepNo, [...writtenFiles]);
      return { files: writtenFiles };
    },

    async saveScreenshot(step, _meta, pngBytes) {
      if (!sandboxDir) {
        return { files: [], warning: requireMessage(undefined, "browser_warn_no_screenshot_dir") };
      }
      if (!Buffer.isBuffer(pngBytes) || pngBytes.byteLength === 0) {
        return { files: [], warning: requireMessage(undefined, "browser_warn_empty_png") };
      }
      if (pngBytes.byteLength > MAX_SCREENSHOT_BYTES) {
        return { files: [], warning: renderPromptMessage(undefined, "browser_warn_png_too_large", { max: String(MAX_SCREENSHOT_BYTES) }) };
      }
      if (pngBytes.byteLength < PNG_MAGIC.byteLength || !pngBytes.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
        return { files: [], warning: requireMessage(undefined, "browser_warn_png_magic") };
      }

      const stepNo = Math.max(0, Math.floor(step));
      const paddedStep = String(stepNo).padStart(2, "0");
      const relPath = `browser/${safeRunId}/step-${paddedStep}.png`;
      try {
        writeFileDirectNoFollow(sandboxDir, relPath, pngBytes);
        stepChunks.set(stepNo, [relPath]);
        return { files: [relPath] };
      } catch (err) {
        return {
          files: [],
          warning: `sandbox_write_failed (${relPath}): ${sanitizeWarning(err, extraSecrets)}`,
        };
      }
    },

    async saveIndex(trace, signal) {
      if (!sandboxDir && !opts.sandboxClient) {
        return { warning: requireMessage(undefined, "browser_warn_no_index_sink") };
      }

      const indexFile = `browser/${safeRunId}/index.json`;
      const steps = trace.steps.map((rawStep) => {
        const cleaned = sanitizeTraceValue(rawStep, extraSecrets);
        if (isPlainRecord(cleaned) && typeof cleaned["step"] === "number" && Number.isInteger(cleaned["step"])) {
          const recorded = stepChunks.get(cleaned["step"]);
          if (recorded !== undefined) {
            cleaned["chunks"] = [...recorded];
          } else if (!Array.isArray(cleaned["chunks"])) {
            cleaned["chunks"] = [];
          }
        }
        return cleaned;
      });

      const payload = {
        runId: safeRunId,
        persona: sanitizeBrowserCaptureText(trace.persona, 200, extraSecrets),
        task: sanitizeBrowserCaptureText(trace.task, 2000, extraSecrets),
        aborted: Boolean(trace.aborted),
        summary: sanitizeBrowserCaptureText(trace.summary, 16_000, extraSecrets),
        steps,
      };

      try {
        await writeText(indexFile, JSON.stringify(payload, null, 2), signal);
        return { indexFile };
      } catch (err) {
        return {
          warning: `sandbox_write_failed (${indexFile}): ${sanitizeWarning(err, extraSecrets)}`,
        };
      }
    },
  };
}
