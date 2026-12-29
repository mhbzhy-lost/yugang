/**
 * Worker `send_file` 工具：把当前会话沙盒里的产物直接发到会话（< 6 MiB 合法图片 / 动图走媒体，其余一律走文件）。
 *
 * 硬边界（与出站文件围栏同口径，零妥协）：
 *  - 只接受沙盒内相对路径（拒绝绝对路径、`..` 穿越、空字节）；
 *  - `browser/` / `meme-inbox/` / `memes/` / `personas/` 禁区按词法 + realpath 双侧比（小写折叠）；
 *  - 软链与 realpath 越界一律拦（`fenceReadablePath`）；
 *  - 0 字节与超过 `maxFileBytes` 一律拦；
 *  - 单轮最多 `WORKER_SEND_FILE_MAX` 个，同路径幂等去重，已由画图工具直发的路径跳过。
 * 全部模型可见文案经 `renderPromptMessage` 取自 `prompt/messages/subagents.jsonc`。
 */
import { statSync, realpathSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { DEFAULT_LIMITS, validateMedia } from "../egress/policy.ts";
import { fenceReadablePath } from "../tools/fs-shared.ts";
import { renderPromptMessage, type AgentToolSpec } from "../prompt/index.ts";
import { workerToolSpec } from "./specs.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";

/** 严格小于该阈值的合法图片 / 动图按媒体发；等于或超过一律按文件发。 */
export const WORKER_MEDIA_THRESHOLD_BYTES = 6 * 1024 * 1024;
/** 单轮最多直接发送的文件数。 */
export const WORKER_SEND_FILE_MAX = 20;
/** 展示文件名上限（码点数）。 */
const DISPLAY_NAME_MAX_CHARS = 120;

const FORBIDDEN_DIRS: ReadonlySet<string> = new Set(["browser", "meme-inbox", "memes", "personas"]);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export type WorkerFileRejectReason =
  | "bad_path"
  | "forbidden_dir"
  | "outside"
  | "missing"
  | "empty"
  | "too_large"
  | "bad_name";

export type WorkerFileClassification =
  | {
      readonly ok: true;
      readonly mode: "media" | "file";
      readonly relPath: string;
      readonly fileName: string;
      readonly size: number;
    }
  | { readonly ok: false; readonly reason: WorkerFileRejectReason; readonly path: string; readonly detail?: string };

export interface WorkerArtifactDelivery {
  readonly mode: "media" | "file";
  readonly relPath: string;
  readonly fileName: string;
  readonly key: string;
}

export interface ClassifyWorkerFileOptions {
  readonly sandboxDir: string;
  readonly relPath: string;
  readonly displayName?: string;
  readonly maxFileBytes?: number;
  readonly mediaThresholdBytes?: number;
}

export interface CreateWorkerSendFileToolOptions {
  readonly jobId: string;
  readonly sandboxDir: string;
  readonly specs: readonly AgentToolSpec[];
  readonly messages: Record<string, string>;
  readonly deliver: (item: WorkerArtifactDelivery) => Promise<void> | void;
  /** 本轮已按媒体直发的相对路径（send_file 写入，宿主据此闭合去重）。 */
  readonly deliveredMediaPaths: Set<string>;
  /** 本轮已按文件直发的相对路径（send_file 写入，宿主据此闭合去重）。 */
  readonly deliveredFilePaths: Set<string>;
  /** 已由画图工具直发的路径（只读，命中即跳过）。 */
  readonly drawDeliveredPaths?: ReadonlySet<string>;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly mediaThresholdBytes?: number;
}

/** 规范化沙盒内相对路径（去前导 `./`、折叠重复 `/`）；绝对路径 / `..` / 空字节 / 空串一律 undefined。 */
function normalizeRelPath(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.includes("\0")) return undefined;
  const normalized = raw.trim().replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/")) return undefined;
  const parts = normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0 || parts.some((seg) => seg === "..")) return undefined;
  return parts.join("/");
}

/** `full` 是否落在 `root` 下的禁区首段内（root 之外一律 false，交给越界判定）；小写折叠。 */
function insideForbiddenDir(root: string, full: string): boolean {
  const first = relative(root, full).split(sep)[0]?.toLowerCase();
  return first !== undefined && first !== ".." && FORBIDDEN_DIRS.has(first);
}

/** 展示文件名校验：禁止路径分隔符、`..`、控制字符与超长。detail 是 ASCII 诊断码（非模型文案）。 */
function checkDisplayName(name: string): { ok: true } | { ok: false; detail: string } {
  if (name.length === 0) return { ok: false, detail: "empty" };
  if (name.includes("/") || name.includes("\\")) return { ok: false, detail: "separator" };
  if (name.includes("..")) return { ok: false, detail: "dotdot" };
  if (CONTROL_CHAR_RE.test(name)) return { ok: false, detail: "control" };
  if (Array.from(name).length > DISPLAY_NAME_MAX_CHARS) return { ok: false, detail: "length" };
  return { ok: true };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

/** 沙盒产物文件分类：围栏 + 禁区 + 软链 + 非空 + 上限 + 媒体分流。 */
export function classifyWorkerFile(opts: ClassifyWorkerFileOptions): WorkerFileClassification {
  const rawPath = typeof opts.relPath === "string" ? opts.relPath : "";
  const relPath = normalizeRelPath(rawPath);
  if (!relPath) return { ok: false, reason: "bad_path", path: rawPath };

  const displayName = typeof opts.displayName === "string" ? opts.displayName.trim() : undefined;
  if (displayName !== undefined) {
    const nameCheck = checkDisplayName(displayName);
    if (!nameCheck.ok) return { ok: false, reason: "bad_name", path: relPath, detail: nameCheck.detail };
  }

  const root = resolve(opts.sandboxDir);
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + sep)) return { ok: false, reason: "outside", path: relPath };
  if (insideForbiddenDir(root, full)) return { ok: false, reason: "forbidden_dir", path: relPath };

  const fence = fenceReadablePath(root, full);
  if (!fence.ok) {
    return { ok: false, reason: fence.reason === "missing" ? "missing" : "outside", path: relPath };
  }
  try {
    if (insideForbiddenDir(realpathSync(root), fence.real)) {
      return { ok: false, reason: "forbidden_dir", path: relPath };
    }
  } catch {
    return { ok: false, reason: "missing", path: relPath };
  }

  let size: number;
  try {
    const st = statSync(fence.real);
    if (!st.isFile()) return { ok: false, reason: "missing", path: relPath };
    size = st.size;
  } catch {
    return { ok: false, reason: "missing", path: relPath };
  }
  if (size === 0) return { ok: false, reason: "empty", path: relPath };

  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  if (size > maxFileBytes) {
    return {
      ok: false,
      reason: "too_large",
      path: relPath,
      detail: `${(maxFileBytes / 1048576).toFixed(1)} MiB`,
    };
  }

  const threshold = opts.mediaThresholdBytes ?? WORKER_MEDIA_THRESHOLD_BYTES;
  const asMedia =
    size < threshold &&
    validateMedia(relPath, { ...DEFAULT_LIMITS, mediaRoot: root, maxMediaBytes: maxFileBytes }) === null;

  return {
    ok: true,
    mode: asMedia ? "media" : "file",
    relPath,
    fileName: displayName ?? basename(relPath),
    size,
  };
}

/** 拒绝原因 → 文案 key（逐条显式 renderPromptMessage，便于死文案棘轮扫描识别）。 */
function rejectText(
  messages: Record<string, string>,
  reason: WorkerFileRejectReason,
  vars: Record<string, string>,
): string {
  switch (reason) {
    case "bad_path":
      return renderPromptMessage(messages, "worker_send_file_err_bad_path", vars);
    case "forbidden_dir":
      return renderPromptMessage(messages, "worker_send_file_err_forbidden_dir", vars);
    case "outside":
      return renderPromptMessage(messages, "worker_send_file_err_outside", vars);
    case "missing":
      return renderPromptMessage(messages, "worker_send_file_err_missing", vars);
    case "empty":
      return renderPromptMessage(messages, "worker_send_file_err_empty", vars);
    case "too_large":
      return renderPromptMessage(messages, "worker_send_file_err_too_large", vars);
    case "bad_name":
      return renderPromptMessage(messages, "worker_send_file_err_bad_name", vars);
  }
}

/** Worker 沙盒产物直发工具（Schema 唯一来自 `agents/worker/tools.json`）。 */
export function createWorkerSendFileTool(opts: CreateWorkerSendFileToolOptions): SubagentTool {
  const spec = workerToolSpec(opts.specs, "send_file");
  const maxFiles = opts.maxFiles ?? WORKER_SEND_FILE_MAX;
  const sent = new Set<string>();
  let sentCount = 0;

  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    async execute(args): Promise<SubagentToolResult> {
      const rawPath = typeof args.path === "string" ? args.path : "";
      const rawName = typeof args.name === "string" ? args.name.trim() : undefined;
      const classified = classifyWorkerFile({
        sandboxDir: opts.sandboxDir,
        relPath: rawPath,
        ...(rawName !== undefined && rawName.length > 0 ? { displayName: rawName } : {}),
        ...(opts.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
        ...(opts.mediaThresholdBytes !== undefined ? { mediaThresholdBytes: opts.mediaThresholdBytes } : {}),
      });

      if (!classified.ok) {
        return {
          isError: true,
          text: rejectText(opts.messages, classified.reason, {
            path: classified.path,
            detail: classified.detail ?? "",
          }),
        };
      }

      const vars = {
        path: classified.relPath,
        name: classified.fileName,
        size: formatSize(classified.size),
        max: String(maxFiles),
      };
      if (opts.drawDeliveredPaths?.has(classified.relPath)) {
        return { text: renderPromptMessage(opts.messages, "worker_send_file_already_drawn", vars) };
      }
      if (
        sent.has(classified.relPath) ||
        opts.deliveredMediaPaths.has(classified.relPath) ||
        opts.deliveredFilePaths.has(classified.relPath)
      ) {
        return { text: renderPromptMessage(opts.messages, "worker_send_file_dup", vars) };
      }
      if (sentCount >= maxFiles) {
        return { isError: true, text: renderPromptMessage(opts.messages, "worker_send_file_limit", vars) };
      }

      sentCount += 1;
      try {
        await opts.deliver({
          mode: classified.mode,
          relPath: classified.relPath,
          fileName: classified.fileName,
          key: `worker-send-file:${opts.jobId}:${sentCount}`,
        });
      } catch (error) {
        return {
          isError: true,
          text: renderPromptMessage(opts.messages, "worker_send_file_err_send_failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        };
      }
      sent.add(classified.relPath);
      (classified.mode === "media" ? opts.deliveredMediaPaths : opts.deliveredFilePaths).add(classified.relPath);
      return {
        text: renderPromptMessage(
          opts.messages,
          classified.mode === "media" ? "worker_send_file_sent_media" : "worker_send_file_sent_file",
          vars,
        ),
      };
    },
  };
}
