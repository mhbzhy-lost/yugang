/**
 * edit —— 对当前会话隔离工作区（无网 sidecar）里的文本文件做精确局部替换；五件套之一，100% 经 HTTP 发往 yugang-sandbox。
 * 编辑前对 newText 做透明入站媒体懒同步（失败静默、不中断编辑）。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import {
  autoStageMediaForSandbox,
  execSandboxOpKernel,
  mainSandboxScopeOf,
  resolveSandboxClient,
  sandboxRoundMediaRefs,
  type SandboxEditArgs,
} from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：解析客户端 → 透明入站媒体懒同步 → 纯内核 execSandboxOpKernel；群聊与私聊同权，不依赖 master。 */
export function createEditTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxEditArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      const scopeKey = mainSandboxScopeOf(api.conversationId);
      await autoStageMediaForSandbox({
        client,
        scopeKey,
        mediaRoot: deps.mediaRoot,
        texts: [args.newText],
        extraRefs: await sandboxRoundMediaRefs(deps, api, context),
        signal: context?.abortSignal,
      });
      return execSandboxOpKernel("edit", {
        args,
        conversationId: scopeKey,
        client,
        messages: deps.prompts.messages,
        signal: context?.abortSignal,
      });
    },
  });
}
