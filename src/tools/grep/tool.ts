/**
 * grep —— 在当前会话隔离工作区（无网 sidecar）里检索文本或正则匹配行；五件套之一，100% 经 HTTP 发往 yugang-sandbox。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execSandboxOpKernel, mainSandboxScopeOf, resolveSandboxClient, type SandboxGrepArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（校验 / 错误映射只在内核一份）；群聊与私聊同权，不依赖 master。 */
export function createGrepTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxGrepArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("grep", {
        args,
        conversationId: mainSandboxScopeOf(api.conversationId),
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      }),
  });
}
