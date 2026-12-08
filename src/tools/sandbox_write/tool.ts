/**
 * sandbox_write —— 在当前会话沙盒工作区内创建或覆盖写入文本文件。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { SandboxClientError } from "../../sandbox/client.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import {
  acquireSandboxRoundSlot,
  resolveSandboxClient,
  sandboxSessionIdOf,
} from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

interface SandboxWriteArgs {
  path: string;
  content: string;
}

export function createSandboxWriteTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxWriteArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_write_unavailable"] ?? "沙盒服务当前不可用");
      }
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) {
        throw new Error(deps.prompts.messages["sandbox_write_path"] ?? "path 不能为空");
      }
      if (typeof args.content !== "string") {
        throw new Error(deps.prompts.messages["sandbox_write_content"] ?? "content 必须是字符串");
      }

      const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
        roundMissing: deps.prompts.messages["sandbox_write_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_write_used"] ?? "这一轮沙盒文件操作次数已满",
      });

      try {
        const res = await client.write(
          {
            sessionId: sandboxSessionIdOf(api.conversationId),
            path,
            content: args.content,
          },
          context?.abortSignal,
        );
        slot.settle(true);
        return { output: [{ type: "text", text: `已写入沙盒文件 ${res.path}（${res.bytes} 字节）` }] };
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_write_unavailable"] ?? "沙盒服务不可用");
          }
          throw new Error(`${deps.prompts.messages["sandbox_write_failed"] ?? "写入失败"}（${err.message}）`);
        }
        throw err;
      }
    },
  });
}
