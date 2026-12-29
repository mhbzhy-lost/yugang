/**
 * Worker `send_message` 工具：直出模式下向当前会话发一句简短纯文本通知（开工接手 / 进度同步）。
 *
 * 硬边界：
 *  - 正文先 `redactText` 脱敏、再过 `filterUnverifiedUrls` 外链白名单、最后 trim；
 *  - 单条 ≤ `WORKER_SEND_MESSAGE_MAX_CHARS` 字（按码点），单轮最多 `WORKER_SEND_MESSAGE_MAX` 条；
 *  - `mentions` 绝不接受模型传入：仅群聊且 `senderId` 为纯数字时由宿主机械附 `[senderId]`；
 *  - 全部模型可见文案经 `renderPromptMessage` 取自 `prompt/messages/subagents.jsonc`。
 */
import { redactText } from "../external/sanitize.ts";
import { renderPromptMessage, type AgentToolSpec } from "../prompt/index.ts";
import { workerToolSpec } from "./specs.ts";
import { filterUnverifiedUrls } from "./url-filter.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";

/** 单轮最多发送的通知条数。 */
export const WORKER_SEND_MESSAGE_MAX = 10;
/** 单条通知的字数上限（按码点）。 */
export const WORKER_SEND_MESSAGE_MAX_CHARS = 1000;

export interface WorkerDirectMessageDelivery {
  readonly text: string;
  readonly mentions?: readonly string[];
  readonly key: string;
}

export interface CreateWorkerSendMessageToolOptions {
  readonly jobId: string;
  readonly isGroup: boolean;
  readonly senderId?: string;
  readonly specs: readonly AgentToolSpec[];
  readonly messages: Record<string, string>;
  readonly verifiedUrls: ReadonlySet<string>;
  readonly extraSecrets?: readonly string[];
  readonly deliver: (item: WorkerDirectMessageDelivery) => Promise<void> | void;
  readonly maxMessagesPerTurn?: number;
  readonly maxChars?: number;
}

const NUMERIC_ID_RE = /^[0-9]+$/;

/** Worker 直出通知工具（Schema 唯一来自 `agents/worker/tools.json`）。 */
export function createWorkerSendMessageTool(opts: CreateWorkerSendMessageToolOptions): SubagentTool {
  const spec = workerToolSpec(opts.specs, "send_message");
  const maxMessages = opts.maxMessagesPerTurn ?? WORKER_SEND_MESSAGE_MAX;
  const maxChars = opts.maxChars ?? WORKER_SEND_MESSAGE_MAX_CHARS;
  let sentCount = 0;

  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    async execute(args): Promise<SubagentToolResult> {
      const raw = typeof args.text === "string" ? args.text : "";
      const text = filterUnverifiedUrls(redactText(raw, opts.extraSecrets), opts.verifiedUrls).trim();
      if (text.length === 0) {
        return { isError: true, text: renderPromptMessage(opts.messages, "worker_send_message_empty", {}) };
      }
      if (Array.from(text).length > maxChars) {
        return {
          isError: true,
          text: renderPromptMessage(opts.messages, "worker_send_message_too_long", { max: String(maxChars) }),
        };
      }
      if (sentCount >= maxMessages) {
        return {
          isError: true,
          text: renderPromptMessage(opts.messages, "worker_send_message_limit", { max: String(maxMessages) }),
        };
      }

      sentCount += 1;
      const mentions =
        opts.isGroup && typeof opts.senderId === "string" && NUMERIC_ID_RE.test(opts.senderId)
          ? [opts.senderId]
          : undefined;
      try {
        await opts.deliver({
          text,
          ...(mentions ? { mentions } : {}),
          key: `worker-send-message:${opts.jobId}:${sentCount}`,
        });
      } catch (error) {
        return {
          isError: true,
          text: renderPromptMessage(opts.messages, "worker_send_message_failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        };
      }
      return { text: renderPromptMessage(opts.messages, "worker_send_message_sent", {}) };
    },
  };
}
