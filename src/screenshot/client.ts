/**
 * 无网渲染 sidecar 客户端（Phase 2 · Task 3）：`POST ${RENDERER_URL}/render/qq-messages` → PNG 落盘。
 *
 *  - 只和 compose 内网 `renderer` 服务说话：`Authorization: Bearer ${RENDERER_TOKEN}`、JSON 请求体、`redirect: "error"`；
 *  - 硬超时 20s（覆盖渲染端 18s 单次硬超时 + 排队），响应体 ≤ 10 MiB（content-length 预检 + 流式累计双封顶）；
 *  - 不信渲染端：Content-Type 必须是 image/png 且魔数必为 PNG，否则拒写盘（零残留 .tmp）；
 *  - 原子落盘 `SCREENSHOTS_MEDIA_ROOT/<ts>-<rand>.png`（`.tmp.<pid>.<rand>` → rename），每次写入后顺手清理
 *    超过 7 天或超出最新 200 张的旧截图（只认截图命名，目录内其它文件一律不动）；
 *  - 产物目录与 `browser/` 禁发区、`meme-inbox/` 完全独立，`say_media` / outbox 按相对 MEDIA_ROOT 路径直接可发。
 * 所有失败抛 `ScreenshotRenderError`，`code` 为稳定的 `screenshot_renderer_*` 机器码（供命令 / 工具映射回执）。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { readResponseBytes } from "../media/gpt-image.ts";
import { sniffImageMagic } from "../media/image-ops.ts";
import type { RenderPayload } from "./fetch-messages.ts";

export const RENDER_PATH = "/render/qq-messages";
export const RENDER_TIMEOUT_MS = 20_000;
export const RENDER_RESPONSE_MAX_BYTES = 10 * 1024 * 1024;
export const SCREENSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SCREENSHOT_MAX_FILES = 200;
/** 产物相对 MEDIA_ROOT 的子目录（OutboundPayload.media / say_media ref 的前缀）。 */
export const SCREENSHOT_MEDIA_REF_DIR = "screenshots";
/** 截图成品命名：13 位毫秒时间戳 - 8 位十六进制随机 - .png（清理只认这个形态）。 */
export const SCREENSHOT_FILE_RE = /^\d{13}-[0-9a-f]{8}\.png$/;

export class ScreenshotRenderError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ScreenshotRenderError";
    this.code = code;
  }
}

export interface RendererClientDeps {
  rendererUrl: string;
  rendererToken?: string;
  /** 截图产物根目录（线上为 SCREENSHOTS_MEDIA_ROOT）。 */
  screenshotsRoot: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface RenderedPng {
  absPath: string;
  fileName: string;
  /** 渲染端在 `X-Yugang-Truncated: 1` 标注内容超 8000px 被夹断。 */
  truncated: boolean;
}

function codeOfStatus(status: number): string {
  if (status === 401 || status === 403) return "screenshot_renderer_unauthorized";
  if (status === 413) return "screenshot_renderer_payload_too_large";
  if (status === 429) return "screenshot_renderer_busy";
  if (status === 504) return "screenshot_renderer_timeout";
  if (status === 400) return "screenshot_renderer_bad_request";
  return "screenshot_renderer_failed";
}

/**
 * 请求 / 读流阶段的取消类异常统一映射：外部取消 → aborted，否则（硬超时）→ timeout。
 */
function abortCodeOf(err: unknown, caller?: AbortSignal): string {
  if (caller?.aborted) return "screenshot_renderer_aborted";
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "screenshot_renderer_timeout";
  return "screenshot_renderer_unreachable";
}

/** 某个渲染路由的请求参数：路径、缺省硬超时与响应体上限（均可被 `deps.timeoutMs` / `deps.maxBytes` 覆盖）。 */
export interface RendererRouteSpec {
  readonly path: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/**
 * 所有渲染路由共用的客户端核心：POST JSON → 鉴权 / 状态码 / Content-Type / 响应体上限 / PNG 魔数逐层不信渲染端，
 * 成功后原子落到截图目录并顺手滚动清理。`/render/qq-messages` 与 `/render/markdown` 只是 `RendererRouteSpec` 不同。
 */
export async function requestRenderPng(
  spec: RendererRouteSpec,
  payload: unknown,
  deps: RendererClientDeps,
  signal?: AbortSignal,
): Promise<RenderedPng> {
  const url = `${deps.rendererUrl.replace(/\/+$/, "")}${spec.path}`;
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? spec.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (deps.rendererToken) headers["authorization"] = `Bearer ${deps.rendererToken}`;

  const doFetch = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: combined, redirect: "error" });
  } catch (err) {
    throw new ScreenshotRenderError(abortCodeOf(err, signal));
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new ScreenshotRenderError(codeOfStatus(response.status));
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("image/png")) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new ScreenshotRenderError("screenshot_renderer_bad_content_type");
  }

  let bytes: Buffer;
  try {
    bytes = await readResponseBytes(response, deps.maxBytes ?? spec.maxBytes, "screenshot_renderer_too_large");
  } catch (err) {
    if (err instanceof Error && err.message === "screenshot_renderer_too_large") {
      throw new ScreenshotRenderError("screenshot_renderer_too_large");
    }
    throw new ScreenshotRenderError(abortCodeOf(err, signal));
  }
  if (sniffImageMagic(bytes)?.ext !== "png") throw new ScreenshotRenderError("screenshot_renderer_not_png");

  const truncated = (response.headers.get("x-yugang-truncated") ?? "") === "1";
  const now = deps.now ?? Date.now;
  const fileName = `${Math.floor(now())}-${randomBytes(4).toString("hex")}.png`;
  const absPath = writeAtomically(deps.screenshotsRoot, fileName, bytes);
  cleanupScreenshots(deps.screenshotsRoot, now());
  return { absPath, fileName, truncated };
}

/** 渲染 QQ 消息截图并把 PNG 原子落到截图目录；返回成品绝对路径与文件名（mediaRef 由上层拼 `screenshots/<fileName>`）。 */
export async function renderQqMessagesPng(
  payload: RenderPayload,
  deps: RendererClientDeps,
  signal?: AbortSignal,
): Promise<RenderedPng> {
  return requestRenderPng(
    { path: RENDER_PATH, timeoutMs: RENDER_TIMEOUT_MS, maxBytes: RENDER_RESPONSE_MAX_BYTES },
    payload,
    deps,
    signal,
  );
}

function writeAtomically(root: string, fileName: string, bytes: Buffer): string {
  mkdirSync(root, { recursive: true });
  const target = join(root, fileName);
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o644 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件未创建或已被清理
    }
    throw err;
  }
  return target;
}

/**
 * 磁盘保留：删除 mtime 早于 7 天的截图，以及按 mtime 倒序第 200 张之后的截图；返回删除数。
 * 只认 `SCREENSHOT_FILE_RE` 命名的普通文件；子目录、他人文件、命名不符的一律不动。清理失败静默（不阻断发送）。
 */
export function cleanupScreenshots(root: string, now: number = Date.now()): number {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  const files: Array<{ full: string; mtime: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SCREENSHOT_FILE_RE.test(entry.name)) continue;
    const full = join(root, entry.name);
    try {
      files.push({ full, mtime: statSync(full).mtimeMs });
    } catch {
      // 竞态下文件已消失
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const cutoff = now - SCREENSHOT_RETENTION_MS;
  const doomed = new Set<string>();
  files.forEach((f, i) => {
    if (i >= SCREENSHOT_MAX_FILES || f.mtime < cutoff) doomed.add(f.full);
  });
  let removed = 0;
  for (const full of doomed) {
    try {
      unlinkSync(full);
      removed += 1;
    } catch {
      // 删不掉下次再试
    }
  }
  return removed;
}
