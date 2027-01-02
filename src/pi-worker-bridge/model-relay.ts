/**
 * 宿主桥接的 OpenAI ↔ pi 协议转换与 SSE 输出层（自 host-bridge.ts 抽出）：
 * - OpenAI `messages` / `tools` → pi 消息与工具定义（支持多模态 data URI 图片与 tool_calls 回填）；
 * - pi `AssistantMessage` → OpenAI `chat.completion` / `chat.completion.chunk` SSE 帧；
 * - usage 归一为 `SubagentUsageEntry`（单一记账源）。
 */
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { SubagentUsageEntry } from "../subagents/types.ts";

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function parseDataUrl(url: string): { data: string; mimeType: string } | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!match) return undefined;
  return { mimeType: match[1]!, data: match[2]! };
}

export function convertOpenAiMessagesToPi(rawMessages: readonly Record<string, unknown>[]): {
  systemPrompt: string;
  messages: unknown[];
} {
  const systemParts: string[] = [];
  const messages: unknown[] = [];
  const toolNameByCallId = new Map<string, string>();

  for (const msg of rawMessages) {
    const role = typeof msg.role === "string" ? msg.role : "";
    if (role === "system" || role === "developer") {
      if (typeof msg.content === "string" && msg.content.trim()) systemParts.push(msg.content);
      else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
            const text = (part as { text?: unknown }).text;
            if (typeof text === "string" && text.trim()) systemParts.push(text);
          }
        }
      }
      continue;
    }

    if (role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content, timestamp: Date.now() });
      } else if (Array.isArray(msg.content)) {
        const blocks: unknown[] = [];
        for (const part of msg.content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if (p.type === "text" && typeof p.text === "string") {
            blocks.push({ type: "text", text: p.text });
          } else if (p.type === "image_url") {
            const rawUrl =
              typeof p.image_url === "string"
                ? p.image_url
                : typeof (p.image_url as { url?: unknown })?.url === "string"
                  ? (p.image_url as { url: string }).url
                  : "";
            const parsed = parseDataUrl(rawUrl);
            if (parsed) {
              blocks.push({ type: "image", data: parsed.data, mimeType: parsed.mimeType });
            }
          }
        }
        messages.push({ role: "user", content: blocks, timestamp: Date.now() });
      }
      continue;
    }

    if (role === "assistant") {
      const blocks: unknown[] = [];
      if (typeof msg.content === "string" && msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
            const text = (part as { text?: unknown }).text;
            if (typeof text === "string") blocks.push({ type: "text", text });
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const tcObj = tc as Record<string, unknown>;
          const id = typeof tcObj.id === "string" ? tcObj.id : `call_${randomBytes(4).toString("hex")}`;
          const fn = (tcObj.function && typeof tcObj.function === "object" ? tcObj.function : {}) as Record<string, unknown>;
          const name = typeof fn.name === "string" ? fn.name : "";
          const rawArgs = typeof fn.arguments === "string" ? fn.arguments : "{}";
          let parsedArgs: Record<string, unknown> = {};
          try {
            const v = JSON.parse(rawArgs);
            if (v && typeof v === "object" && !Array.isArray(v)) parsedArgs = v as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          if (name) toolNameByCallId.set(id, name);
          blocks.push({ type: "toolCall", id, name, arguments: parsedArgs });
        }
      }
      messages.push({
        role: "assistant",
        content: blocks,
        api: "openai-completions",
        provider: "yugang-bridge",
        model: "worker",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }

    if (role === "tool") {
      const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      const toolName = (typeof msg.name === "string" && msg.name) || toolNameByCallId.get(toolCallId) || "tool";
      const contentBlocks: unknown[] = [];
      if (typeof msg.content === "string") {
        contentBlocks.push({ type: "text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (!p || typeof p !== "object") continue;
          const part = p as Record<string, unknown>;
          if (part.type === "text" && typeof part.text === "string") {
            contentBlocks.push({ type: "text", text: part.text });
          } else if (part.type === "image_url") {
            const rawUrl =
              typeof part.image_url === "string"
                ? part.image_url
                : typeof (part.image_url as { url?: unknown })?.url === "string"
                  ? (part.image_url as { url: string }).url
                  : "";
            const parsed = parseDataUrl(rawUrl);
            if (parsed) {
              contentBlocks.push({ type: "image", data: parsed.data, mimeType: parsed.mimeType });
            }
          }
        }
      } else {
        contentBlocks.push({ type: "text", text: JSON.stringify(msg.content ?? "") });
      }
      if (contentBlocks.length === 0) {
        contentBlocks.push({ type: "text", text: "" });
      }
      messages.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: contentBlocks,
        isError: false,
        timestamp: Date.now(),
      });
    }
  }

  return { systemPrompt: systemParts.join("\n\n"), messages };
}

export function convertOpenAiToolsToPi(rawTools: unknown): unknown[] | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const tools: unknown[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const fn = rec.type === "function" && rec.function && typeof rec.function === "object"
      ? (rec.function as Record<string, unknown>)
      : rec;
    const name = typeof fn.name === "string" ? fn.name : undefined;
    if (!name) continue;
    tools.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
    });
  }
  return tools.length > 0 ? tools : undefined;
}

export function usageEntryFromMessage(
  candidate: { readonly provider: string; readonly id: string },
  usage: Usage | undefined,
): SubagentUsageEntry {
  return {
    provider: candidate.provider,
    model: candidate.id,
    input: usage?.input ?? 0,
    output: usage?.output ?? 0,
    cacheRead: usage?.cacheRead ?? 0,
    cacheWrite: usage?.cacheWrite ?? 0,
  };
}

function extractTextFromAssistant(msg: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of msg.content ?? []) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

function extractToolCallsFromAssistant(msg: AssistantMessage): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
  const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
  for (const block of msg.content ?? []) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "toolCall") {
      const tc = block as { id?: unknown; name?: unknown; arguments?: unknown };
      calls.push({
        id: typeof tc.id === "string" ? tc.id : `call_${calls.length}`,
        name: typeof tc.name === "string" ? tc.name : "",
        arguments: tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
          ? (tc.arguments as Record<string, unknown>)
          : {},
      });
    }
  }
  return calls;
}

export function writeSseChunk(res: ServerResponse, payload: unknown): void {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

export function writeSseHeaders(res: ServerResponse): void {
  if (!res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders?.();
  }
}

export function writeSseKeepalive(res: ServerResponse): void {
  if (!res.writableEnded && res.headersSent) {
    res.write(": ping\n\n");
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return Boolean(value && typeof value === "object" && Symbol.asyncIterator in value);
}

/**
 * 真正增量消费 pi `streamSimple` 异步流并实时写出 OpenAI SSE 帧。
 * 若上游是仅提供 `.result()` 的轻量桩对象，则回退到 `emitOpenAiCompletionFromMessage`。
 * 返回 `{ msg, headersSent }` 供调用方判定是否已向外发送字节（已发字节则禁止切换备选模型）。
 */
export async function streamOpenAiCompletion(
  res: ServerResponse,
  stream: boolean,
  modelName: string,
  eventStream: unknown,
  onHeadersSent: () => void,
): Promise<{ readonly msg: AssistantMessage; readonly headersSent: boolean }> {
  if (!stream || !isAsyncIterable(eventStream)) {
    const resultMsg = await (eventStream as { result(): Promise<AssistantMessage> }).result();
    return { msg: resultMsg, headersSent: false };
  }

  const id = `chatcmpl-${randomBytes(6).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  let headersSent = false;
  let roleSent = false;
  let toolCallIndex = 0;
  let finalMsg: AssistantMessage | undefined;

  const ensureHeadersAndRole = () => {
    if (!headersSent) {
      headersSent = true;
      onHeadersSent();
      writeSseHeaders(res);
    }
    if (!roleSent) {
      roleSent = true;
      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model: modelName,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      });
    }
  };

  for await (const rawEv of eventStream) {
    if (!rawEv || typeof rawEv !== "object") continue;
    const ev = rawEv as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "text_delta" && typeof ev.delta === "string" && ev.delta.length > 0) {
      ensureHeadersAndRole();
      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model: modelName,
        choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
      });
    } else if (type === "thinking_delta" || type === "thinking_start" || type === "thinking_end") {
      if (!headersSent) {
        headersSent = true;
        onHeadersSent();
        writeSseHeaders(res);
      }
      writeSseKeepalive(res);
    } else if (type === "toolcall_end") {
      const tc = ev.toolCall as { id?: unknown; name?: unknown; arguments?: unknown } | undefined;
      if (tc && typeof tc.name === "string") {
        ensureHeadersAndRole();
        const tcArgs = tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
          ? tc.arguments
          : {};
        writeSseChunk(res, {
          id,
          object: "chat.completion.chunk",
          created,
          model: modelName,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: toolCallIndex,
                    id: typeof tc.id === "string" ? tc.id : `call_${toolCallIndex}`,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tcArgs) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        toolCallIndex += 1;
      }
    } else if (type === "done" && ev.message && typeof ev.message === "object") {
      finalMsg = ev.message as AssistantMessage;
    } else if (type === "error" && ev.error && typeof ev.error === "object") {
      finalMsg = ev.error as AssistantMessage;
    }
  }

  const msg = finalMsg ?? (await (eventStream as { result(): Promise<AssistantMessage> }).result());
  if (!headersSent) {
    return { msg, headersSent: false };
  }

  ensureHeadersAndRole();
  const toolCalls = extractToolCallsFromAssistant(msg);
  const finishReason =
    msg.stopReason === "error"
      ? "stop"
      : toolCalls.length > 0
        ? "tool_calls"
        : msg.stopReason === "length"
          ? "length"
          : "stop";
  const usage = {
    prompt_tokens: msg.usage?.input ?? 0,
    completion_tokens: msg.usage?.output ?? 0,
    total_tokens: (msg.usage?.input ?? 0) + (msg.usage?.output ?? 0),
  };
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model: modelName,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  });
  if (!res.writableEnded) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
  return { msg, headersSent: true };
}

export function emitOpenAiCompletionFromMessage(
  res: ServerResponse,
  stream: boolean,
  modelName: string,
  msg: AssistantMessage,
): void {
  const id = `chatcmpl-${randomBytes(6).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const text = extractTextFromAssistant(msg);
  const toolCalls = extractToolCallsFromAssistant(msg);
  const finishReason = toolCalls.length > 0 ? "tool_calls" : msg.stopReason === "length" ? "length" : "stop";
  const usage = {
    prompt_tokens: msg.usage?.input ?? 0,
    completion_tokens: msg.usage?.output ?? 0,
    total_tokens: (msg.usage?.input ?? 0) + (msg.usage?.output ?? 0),
  };

  if (!stream) {
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model: modelName,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: text || null,
            ...(toolCalls.length > 0
              ? {
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                }
              : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage,
    });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model: modelName,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
  if (text.length > 0) {
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    });
  }
  if (toolCalls.length > 0) {
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: toolCalls.map((tc, index) => ({
              index,
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          },
          finish_reason: null,
        },
      ],
    });
  }
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model: modelName,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  });
  res.write("data: [DONE]\n\n");
  res.end();
}
