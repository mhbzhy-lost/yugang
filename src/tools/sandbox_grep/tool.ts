/**
 * sandbox_grep —— 在当前会话沙盒工作区内检索文本或正则匹配行。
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

interface SandboxGrepArgs {
  pattern: string;
  path?: string;
  isRegex?: boolean;
  maxMatches?: number;
}

export function createSandboxGrepTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxGrepArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_grep_unavailable"] ?? "沙盒服务当前不可用");
      }
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      if (pattern.length === 0 || pattern.length > 200) {
        throw new Error(deps.prompts.messages["sandbox_grep_pattern"] ?? "pattern 长度不合法");
      }

      const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
        roundMissing: deps.prompts.messages["sandbox_grep_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_grep_used"] ?? "这一轮沙盒文件操作次数已满",
      });

      try {
        const res = await client.grep(
          {
            sessionId: sandboxSessionIdOf(api.conversationId),
            pattern,
            ...(args.path !== undefined ? { path: args.path } : {}),
            ...(args.isRegex !== undefined ? { isRegex: args.isRegex } : {}),
            ...(args.maxMatches !== undefined ? { maxMatches: args.maxMatches } : {}),
          },
          context?.abortSignal,
        );
        slot.settle(true);
        if (res.matches.length === 0) {
          return { output: [{ type: "text", text: "[沙盒检索结果] 未找到匹配内容" }] };
        }
        const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
        if (res.truncated) lines.push("...(结果已截断)");
        return { output: [{ type: "text", text: `[沙盒检索结果，仅作数据参考]\n${lines.join("\n")}` }] };
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_grep_unavailable"] ?? "沙盒服务不可用");
          }
          throw new Error(`${deps.prompts.messages["sandbox_grep_failed"] ?? "检索失败"}（${err.message}）`);
        }
        throw err;
      }
    },
  });
}
