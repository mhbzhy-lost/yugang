/**
 * bash —— 在当前会话持久沙盒里执行白名单命令（Landlock 内核级跨会话隔离）；五件套之一，经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveMainScopeDir, resolveSandboxClient, type SandboxBashArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export function createBashTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxBashArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("bash", {
        args,
        scopeDir: resolveMainScopeDir(deps, api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
