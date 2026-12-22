/**
 * write —— 在当前会话持久沙盒里创建或覆盖写入文本文件；五件套之一，经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveMainScopeDir, resolveSandboxClient, type SandboxWriteArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export function createWriteTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxWriteArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("write", {
        args,
        scopeDir: resolveMainScopeDir(deps, api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
