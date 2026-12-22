/**
 * edit —— 对当前会话持久沙盒里的文本文件做精确局部替换；五件套之一，经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveMainScopeDir, resolveSandboxClient, type SandboxEditArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export function createEditTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxEditArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("edit", {
        args,
        scopeDir: resolveMainScopeDir(deps, api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
