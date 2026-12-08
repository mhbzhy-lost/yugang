/**
 * sandbox_edit —— 对当前会话沙盒工作区内的文本文件做精确局部替换。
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

interface SandboxEditArgs {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export function createSandboxEditTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxEditArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_edit_unavailable"] ?? "沙盒服务当前不可用");
      }
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) {
        throw new Error(deps.prompts.messages["sandbox_edit_path"] ?? "path 不能为空");
      }
      if (typeof args.oldText !== "string" || args.oldText.length === 0 || typeof args.newText !== "string") {
        throw new Error(deps.prompts.messages["sandbox_edit_args"] ?? "oldText/newText 参数不合法");
      }

      const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
        roundMissing: deps.prompts.messages["sandbox_edit_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_edit_used"] ?? "这一轮沙盒文件操作次数已满",
      });

      try {
        const res = await client.edit(
          {
            sessionId: sandboxSessionIdOf(api.conversationId),
            path,
            oldText: args.oldText,
            newText: args.newText,
            ...(args.replaceAll !== undefined ? { replaceAll: args.replaceAll } : {}),
          },
          context?.abortSignal,
        );
        slot.settle(true);
        return {
          output: [{ type: "text", text: `已编辑沙盒文件 ${res.path}（替换 ${res.replacements} 处，共 ${res.bytes} 字节）` }],
        };
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_edit_unavailable"] ?? "沙盒服务不可用");
          }
          throw new Error(`${deps.prompts.messages["sandbox_edit_failed"] ?? "编辑失败"}（${err.message}）`);
        }
        throw err;
      }
    },
  });
}
