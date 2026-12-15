/**
 * sandbox_exec —— 在独立无网受限 Bash 沙盒中执行白名单命令。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveSandboxClient, type SandboxExecArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（校验 / 错误映射 / 封禁只在内核一份）。 */
export function createSandboxExecTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxExecArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("exec", {
        args,
        conversationId: api.conversationId,
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
