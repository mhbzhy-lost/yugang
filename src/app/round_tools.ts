import type { EgressRequest } from "../domain/egress_policy.ts";
import type { ModelToolCall, ModelToolSpec } from "../domain/ports.ts";

export const EGRESS_TOOL_NAMES = new Set(["say_words", "say_media", "say_meme", "say_voice"]);

const OBJ = { type: "object" };

export const DEFAULT_EGRESS_TOOLS: readonly ModelToolSpec[] = [
  {
    name: "say_words",
    description: "发送文字消息",
    parameters: {
      type: "object",
      properties: {
        messages: { type: "array", items: { type: "string" } },
        mentions: { type: "array", items: { type: "string" } },
        replyTo: { type: "string" },
      },
      required: ["messages"],
    },
  },
  { name: "say_media", description: "发送图片或文件", parameters: OBJ },
  { name: "say_meme", description: "发送表情包", parameters: OBJ },
  { name: "say_voice", description: "发送语音", parameters: OBJ },
];

export const DEFAULT_MASTER_ONLY_TOOLS: readonly ModelToolSpec[] = [
  { name: "draw_direct", description: "主人直通画图", parameters: OBJ },
  { name: "memory_write", description: "写入长期记忆", parameters: OBJ },
  { name: "compact_session", description: "强制换页压缩", parameters: OBJ },
  { name: "vision_toggle", description: "开关视觉识别", parameters: OBJ },
];

export function buildRegisteredTools(
  isMaster: boolean,
  publicTools?: readonly ModelToolSpec[],
  masterOnlyTools?: readonly ModelToolSpec[],
): ModelToolSpec[] {
  const base = [...DEFAULT_EGRESS_TOOLS, ...(publicTools ?? [])];
  return isMaster ? [...base, ...(masterOnlyTools ?? DEFAULT_MASTER_ONLY_TOOLS)] : base;
}

export function toEgressRequest(call: ModelToolCall): EgressRequest {
  const a = call.args;
  const msgs = Array.isArray(a.messages)
    ? a.messages.filter((m): m is string => typeof m === "string")
    : typeof a.text === "string"
      ? [a.text]
      : undefined;
  const mentions = Array.isArray(a.mentions)
    ? a.mentions.filter((m): m is string => typeof m === "string")
    : undefined;
  const kind = call.name as EgressRequest["kind"];
  return {
    kind,
    ...(msgs ? { messages: msgs } : {}),
    ...(mentions ? { mentions } : {}),
    ...(typeof a.replyTo === "string" ? { replyTo: a.replyTo } : {}),
    ...(kind === "say_media" || kind === "say_meme" ? { hasMedia: true } : {}),
    ...(kind === "say_voice" ? { hasVoice: true } : {}),
  };
}
