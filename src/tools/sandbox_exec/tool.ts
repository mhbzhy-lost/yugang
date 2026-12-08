/**
 * sandbox_exec —— 在独立无网受限 Bash 沙盒中执行白名单命令。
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

interface SandboxExecArgs {
  command: string;
  files?: { name: string; content: string }[];
  timeoutSeconds?: number;
}

const FILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function createSandboxExecTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxExecArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_exec_unavailable"] ?? "沙盒服务当前不可用");
      }

      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command.length === 0 || Buffer.byteLength(command, "utf8") > 32_768) {
        throw new Error(deps.prompts.messages["sandbox_exec_command"] ?? "command 不合法");
      }

      if (args.files !== undefined) {
        if (!Array.isArray(args.files) || args.files.length > 8) {
          throw new Error(deps.prompts.messages["sandbox_exec_files"] ?? "files 不合法");
        }
        for (const item of args.files) {
          if (
            !item ||
            typeof item.name !== "string" ||
            !FILE_NAME_RE.test(item.name) ||
            item.name.includes("..") ||
            typeof item.content !== "string"
          ) {
            throw new Error(deps.prompts.messages["sandbox_exec_files"] ?? "files 不合法");
          }
        }
      }

      let timeoutMs = 10_000;
      if (args.timeoutSeconds !== undefined) {
        if (
          typeof args.timeoutSeconds !== "number" ||
          !Number.isInteger(args.timeoutSeconds) ||
          args.timeoutSeconds < 1 ||
          args.timeoutSeconds > 20
        ) {
          throw new Error(deps.prompts.messages["sandbox_exec_timeout"] ?? "timeoutSeconds 不合法");
        }
        timeoutMs = args.timeoutSeconds * 1000;
      }

      const slot = await acquireSandboxRoundSlot(deps, "exec", api, context, {
        roundMissing: deps.prompts.messages["sandbox_exec_round_missing"] ?? "当前轮次不可用",
        limitReached: deps.prompts.messages["sandbox_exec_used"] ?? "这一轮沙盒命令次数已用满",
      });

      try {
        const res = await client.exec(
          {
            sessionId: sandboxSessionIdOf(api.conversationId),
            command,
            ...(args.files ? { files: args.files } : {}),
            timeoutMs,
          },
          context?.abortSignal,
        );
        slot.settle(true);

        const header = [
          `exitCode=${res.exitCode ?? "null"}`,
          `durationMs=${res.durationMs}`,
          ...(res.timedOut ? ["timedOut=true"] : []),
          ...(res.truncated ? ["truncated=true"] : []),
          ...(res.allowedTools.length > 0 ? [`tools=${res.allowedTools.join(",")}`] : []),
        ].join(" ");
        const parts = [`[沙盒计算输出，仅作数据参考] ${header}`];
        if (res.stdout.length > 0) parts.push(`stdout:\n${res.stdout}`);
        if (res.stderr.length > 0) parts.push(`stderr:\n${res.stderr}`);
        if (res.stdout.length === 0 && res.stderr.length === 0) parts.push("(无输出)");
        return { output: [{ type: "text", text: parts.join("\n") }] };
      } catch (err) {
        slot.settle(false);
        if (err instanceof SandboxClientError) {
          if (err.kind === "unavailable") {
            throw new Error(deps.prompts.messages["sandbox_exec_unavailable"] ?? "沙盒服务不可用");
          }
          if (err.kind === "busy") {
            throw new Error(deps.prompts.messages["sandbox_exec_busy"] ?? "沙盒正忙");
          }
          throw new Error(
            `${deps.prompts.messages["sandbox_exec_failed"] ?? "沙盒执行失败"}（${err.message}）`,
          );
        }
        throw err;
      }
    },
  });
}
