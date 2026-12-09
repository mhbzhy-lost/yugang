/**
 * sandbox_export —— 把当前会话沙盒工作区里的文件按原始字节导出到媒体目录 sandbox/ 下，
 * 供 say_media 发送或 look 查看（文件内容不进入模型上下文）。
 *
 * 安全基线：
 *   • `path` 只做结构校验（非空相对路径），真正的路径围栏 / 符号链接 / 单文件上限由 sidecar 裁定；
 *   • 导出文件名只接受 `SAFE_EXPORT_NAME_RE`（字母数字开头，仅含 `._-`），并加时间戳 + 随机前缀防撞车与覆盖；
 *   • 宿主侧再按 MAX_SANDBOX_EXPORT_BYTES（与 policy.ts 硬上限对齐的 64 MiB 安全封顶）兜底一次，超限不落盘；
 *     单文件大小的事实源是 sidecar 的 limits.maxImportBytes（缺省 16 MiB，可配到 64 MiB）；落盘走临时文件 + rename 的原子写。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { SandboxClientError } from "../../sandbox/client.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import {
  SANDBOX_MAX_TRANSFER_BYTES,
  acquireSandboxRoundSlot,
  resolveSandboxClient,
  sandboxSessionIdOf,
} from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 宿主侧单文件安全封顶：与 policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐；真正的单文件上限由 sidecar 的 limits.maxImportBytes 裁定。 */
export const MAX_SANDBOX_EXPORT_BYTES = SANDBOX_MAX_TRANSFER_BYTES;
/** 导出文件名：字母或数字开头，仅字母数字与 `._-`，最长 96 字符（不含随机前缀）。 */
export const SAFE_EXPORT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
/** 媒体根下的导出目录（相对媒体根），回执给出的就是 `sandbox/<文件名>`。 */
const EXPORT_DIR = "sandbox";

interface SandboxExportArgs {
  path: string;
  name?: string;
}

/** path 结构校验：非空、相对、不含 `..`/`.` 分段、反斜杠、NUL，且以文件名结尾（真正的围栏在 sidecar）。 */
function validateExportPath(raw: string): string {
  const path = typeof raw === "string" ? raw.trim() : "";
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.endsWith("/") ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment === ".")
  ) {
    throw new Error("sandbox_export_path");
  }
  return segments.join("/");
}

/** name：显式给出则去空白后校验，缺省取 path 的 basename；只接受安全单段文件名。 */
function resolveExportName(rawName: string | undefined, path: string): string {
  const candidate = (typeof rawName === "string" ? rawName.trim() : basename(path)).trim();
  if (!SAFE_EXPORT_NAME_RE.test(candidate)) {
    throw new Error("sandbox_export_name");
  }
  return candidate;
}

/** 原子落盘：先写同目录临时文件再 rename；任一步失败都清掉临时文件，不留半成品。 */
function writeExportedFile(dir: string, outName: string, data: Buffer): void {
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.sb-export-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, join(dir, outName));
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function createSandboxExportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxExportArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_export_unavailable"] ?? "沙盒服务当前不可用");
      }

      // 参数校验失败不占轮内额度、不触达 sidecar
      let path: string;
      try {
        path = validateExportPath(args.path);
      } catch {
        throw new Error(deps.prompts.messages["sandbox_export_path"] ?? "path 不能为空");
      }
      let safeName: string;
      try {
        safeName = resolveExportName(args.name, path);
      } catch {
        throw new Error(deps.prompts.messages["sandbox_export_name"] ?? "name 不合法");
      }

      const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
        roundMissing: deps.prompts.messages["sandbox_export_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_export_used"] ?? "这一轮沙盒文件操作次数已满",
      });

      let res;
      try {
        res = await client.readBinary(
          { sessionId: sandboxSessionIdOf(api.conversationId), path },
          context?.abortSignal,
        );
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_export_unavailable"] ?? "沙盒服务不可用");
          }
          throw new Error(`${deps.prompts.messages["sandbox_export_failed"] ?? "导出失败"}（${err.message}）`);
        }
        throw err;
      }

      // sidecar 已按 maxImportBytes 裁定；这里只做宿主侧兜底（防 OOM / 被篡改的 sidecar）
      if (res.data.byteLength > MAX_SANDBOX_EXPORT_BYTES) {
        slot.settle(false);
        throw new Error(deps.prompts.messages["sandbox_export_too_big"] ?? "沙盒里的这个文件过大");
      }

      let outName: string;
      try {
        outName = `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}`;
        writeExportedFile(join(deps.mediaRoot, EXPORT_DIR), outName, res.data);
      } catch {
        slot.settle(false);
        throw new Error(`${deps.prompts.messages["sandbox_export_failed"] ?? "导出失败"}（写入媒体目录失败）`);
      }
      slot.settle(true);
      return {
        output: [
          {
            type: "text",
            text: `已将沙盒文件导出至媒体目录：${EXPORT_DIR}/${outName}（${res.bytes} 字节），可供 say_media 或 look 使用`,
          },
        ],
      };
    },
  });
}
