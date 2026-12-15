/**
 * sandbox_grep —— 在当前会话沙盒工作区内检索文本或正则匹配行。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveSandboxClient, type SandboxGrepArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（校验 / 错误映射 / 封禁只在内核一份）。 */
export function createSandboxGrepTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxGrepArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("grep", {
        args,
        conversationId: api.conversationId,
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
