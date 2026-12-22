/**
 * grep —— 在当前会话持久沙盒里检索文本或正则匹配行；五件套之一，经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, resolveMainScopeDir, resolveSandboxClient, type SandboxGrepArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export function createGrepTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxGrepArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("grep", {
        args,
        scopeDir: resolveMainScopeDir(deps, api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
