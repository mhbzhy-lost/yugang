/**
 * read —— 读取当前会话持久沙盒里的文本文件；五件套之一，经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveMainScopeDir, resolveSandboxClient, type SandboxReadArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export function createReadTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxReadArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("read", {
        args,
        scopeDir: resolveMainScopeDir(deps, api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
