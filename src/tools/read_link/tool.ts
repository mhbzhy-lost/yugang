/**
 * read_link —— 群聊 Speaker 专用异步外链查阅工具。
 * 严格单参 `{ url }`，仅校验公开 http(s) URL 后委派共享一次性 Worker 只读提取正文，
 * 完成后仅经 AsyncJobCoordinator 回注清洗后的纯文本描述（不直发任何媒体）。
 */
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { isGroupChatKey, isMasterUserOn, parseChatAddress } from "../../channel/address.ts";
import { chatSandboxDirOf } from "../../channel/chat-sandbox.ts";
import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError } from "../../app/async-jobs.ts";
import { executeReadLinkAsync, validateReadLinkUrl } from "../../worker/read-link-kernel.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export interface ReadLinkArgs {
  url: string;
}

export function createReadLinkTool(
  manifest: ToolManifest,
  deps: ToolPackageDeps,
): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<ReadLinkArgs>(manifest),
    execute: async (args, api, context) => {
      const messages = deps.prompts.messages;
      const checked = validateReadLinkUrl(args?.url);
      if (!checked.ok) {
        const text =
          checked.code === "unsupported_protocol"
            ? requireMessage(messages, "read_link_unsupported_protocol")
            : checked.code === "private_host"
              ? requireMessage(messages, "read_link_private_host")
              : requireMessage(messages, "read_link_invalid_url");
        return { isError: true, output: [{ type: "text", text }] };
      }

      const host = deps.workerHost;
      const coordinator = deps.asyncJobCoordinator;
      if (!host || !coordinator) {
        return { isError: true, output: [{ type: "text", text: requireMessage(messages, "read_link_unavailable") }] };
      }

      const convId = String(api.conversationId);
      const chatKey = deps.chatKeyOf?.(convId) ?? `unknown:${convId}`;
      const isGroup = isGroupChatKey(chatKey);
      const addr = parseChatAddress(chatKey);
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const round = live?.run?.inputs?.[0];
      const trigger = round !== undefined ? deps.triggerOf?.(round) : undefined;
      const masterRef = deps.masters ?? deps.master;
      const isMaster = trigger?.userId !== undefined && isMasterUserOn(masterRef, addr?.platform ?? "qq", trigger.userId);
      const chatDir = chatSandboxDirOf(chatKey) ?? chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");

      let handle;
      try {
        handle = coordinator.enqueue({
          chatKey,
          kind: "read_link",
          brief: checked.url.slice(0, 60),
          ...(trigger?.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
        });
      } catch (err) {
        if (err instanceof AsyncJobBusyError) {
          return { output: [{ type: "text", text: requireMessage(messages, "read_link_busy") }] };
        }
        if (err instanceof AsyncJobsStoppedError) {
          return { isError: true, output: [{ type: "text", text: requireMessage(messages, "read_link_unavailable") }] };
        }
        throw err;
      }

      const started = executeReadLinkAsync(
        {
          hostDeps: host,
          formatTask: (url) => renderPromptMessage(messages, "read_link_task_prompt", { url }),
          onCompleted: async (event) => {
            await handle.settle({
              status: event.status,
              summary: event.summary,
              verifiedUrls: [...event.verifiedUrls],
              mediaPaths: [],
              usage: [],
              ...(event.error ? { error: event.error } : {}),
              steps: 1,
              durationMs: 0,
            });
          },
        },
        {
          url: checked.url,
          chatKey,
          conversationId: convId,
          chatDir,
          kind: isGroup ? "group" : "private",
          ...(isGroup && addr ? { groupId: addr.id } : {}),
          ...(trigger?.userId !== undefined ? { senderId: String(trigger.userId) } : {}),
          isMaster,
          signal: handle.signal,
        },
      );

      if (started.status === "busy") {
        await handle.settle(
          { status: "aborted", summary: "", verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
          "none",
        );
        return { output: [{ type: "text", text: requireMessage(messages, "read_link_busy") }] };
      }
      if (started.status === "invalid") {
        await handle.settle(
          { status: "aborted", summary: "", verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
          "none",
        );
        return { isError: true, output: [{ type: "text", text: requireMessage(messages, "read_link_invalid_url") }] };
      }

      return {
        output: [
          {
            type: "text",
            text: renderPromptMessage(messages, "read_link_accepted", { jobId: handle.jobId, url: started.url }),
          },
        ],
      };
    },
  });
}
