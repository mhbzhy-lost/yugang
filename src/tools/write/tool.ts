/**
 * write —— 在当前会话隔离工作区（无网 sidecar）里创建或覆盖写入文本文件；五件套之一，100% 经 HTTP 发往 yugang-sandbox。
 * 内核在调 sidecar 前对 content 与本轮附图做透明入站媒体懒同步（文本里出现的 inbound/… 引用按原始字节进工作区，失败静默、不中断写入）。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import {
  execSandboxOpKernel,
  mainSandboxScopeOf,
  resolveSandboxClient,
  sandboxRoundMediaRefs,
  type SandboxWriteArgs,
} from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（媒体懒同步 / 校验 / 错误映射只在内核一份，子代理 write 共用）；群聊与私聊同权，不依赖 master。 */
export function createWriteTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxWriteArgs>(manifest),
    execute: async (args, api, context) => {
      const scopeKey = mainSandboxScopeOf(api.conversationId);
      return execSandboxOpKernel("write", {
        args,
        conversationId: scopeKey,
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        mediaRoot: deps.mediaRoot,
        mediaRefs: await sandboxRoundMediaRefs(deps, api, context),
        signal: context?.abortSignal,
      });
    },
  });
}
