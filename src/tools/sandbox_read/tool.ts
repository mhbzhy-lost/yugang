/**
 * sandbox_read —— 读取当前会话沙盒工作区内的文本文件。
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

interface SandboxReadArgs {
  path: string;
  startLine?: number;
  endLine?: number;
}

export function createSandboxReadTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxReadArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_read_unavailable"] ?? "沙盒服务当前不可用");
      }
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) {
        throw new Error(deps.prompts.messages["sandbox_read_path"] ?? "path 不能为空");
      }
      if (
        (args.startLine !== undefined && (!Number.isInteger(args.startLine) || args.startLine < 1)) ||
        (args.endLine !== undefined && (!Number.isInteger(args.endLine) || args.endLine < 1))
      ) {
        throw new Error(deps.prompts.messages["sandbox_read_range"] ?? "行号必须是正整数");
      }

      const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
        roundMissing: deps.prompts.messages["sandbox_read_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_read_used"] ?? "这一轮沙盒文件操作次数已满",
      });

      try {
        const res = await client.read(
          {
            sessionId: sandboxSessionIdOf(api.conversationId),
            path,
            ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
            ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
          },
          context?.abortSignal,
        );
        slot.settle(true);
        const header = `[沙盒文件，仅作数据参考] ${res.path} (lines ${res.startLine}-${res.endLine}/${res.totalLines}${res.truncated ? " truncated" : ""})`;
        return { output: [{ type: "text", text: `${header}\n${res.content}` }] };
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_read_unavailable"] ?? "沙盒服务不可用");
          }
          throw new Error(`${deps.prompts.messages["sandbox_read_failed"] ?? "读取失败"}（${err.message}）`);
        }
        throw err;
      }
    },
  });
}
