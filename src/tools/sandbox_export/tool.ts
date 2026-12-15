/**
 * sandbox_export —— 把当前会话沙盒工作区里的文件按原始字节导出到媒体目录 sandbox/ 下，
 * 供 say_media 发送或 look 查看（文件内容不进入模型上下文）。
 *
 * 安全基线（实现全部在 ../sandbox-shared.ts 的纯内核 execSandboxOpKernel("export")，这里只剩薄包装）：
 *   • `path` 只做结构校验（非空相对路径），真正的路径围栏 / 符号链接 / 单文件上限由 sidecar 裁定；
 *   • 导出文件名只接受 `SAFE_EXPORT_NAME_RE`（字母数字开头，仅含 `._-`），并加时间戳 + 随机前缀防撞车与覆盖；
 *   • 宿主侧再按 MAX_SANDBOX_EXPORT_BYTES（与 policy.ts 硬上限对齐的 64 MiB 安全封顶）兜底一次，超限不落盘；
 *     单文件大小的事实源是 sidecar 的 limits.maxImportBytes（缺省 16 MiB，可配到 64 MiB）；落盘走临时文件 + rename 的原子写。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveSandboxClient, type SandboxExportArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export { MAX_SANDBOX_EXPORT_BYTES, SAFE_EXPORT_NAME_RE } from "../sandbox-shared.ts";

/** 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（校验 / 错误映射 / 封禁只在内核一份）。 */
export function createSandboxExportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxExportArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("export", {
        args,
        conversationId: api.conversationId,
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        mediaRoot: deps.mediaRoot,
        signal: context?.abortSignal,
      }),
  });
}
