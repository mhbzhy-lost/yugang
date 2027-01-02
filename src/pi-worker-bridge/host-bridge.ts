/**
 * 宿主侧零凭据 SSE 模型中继与受控工具桥接（`PiWorkerHostBridge`）：
 * - 每任务一次性随机 Bearer token（`timingSafeEqual`），`revoke()` 后立即 401；
 * - `POST /v1/chat/completions`：把 OpenAI 格式请求转给 `models.streamSimple(...)`，
 *   支持 SSE 流式输出、`tool_calls`、多模态 `image_url`（data URI）；
 *   严守 `AGENTS.md §4`：执行过任意 `/rpc/:tool` 后禁止 failover；
 *   usage 只记在 per-job 数组，经 `getUsage()` 返回给 `WorkerRunResult.usage`（单一记账源）；
 * - `POST /rpc/:tool`：直接分发到已过策略过滤的 `WorkerRunInput.tools`（剔除沙盒五件套），
 *   不在桥接层重写第二套权限判断。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AssistantMessage, Models, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { classifyFallbackError, type ModelCircuitBreaker } from "../model/fallback.ts";
import { redactSecrets } from "../lib/redact.ts";
import type { SubagentTool, SubagentUsageEntry } from "../subagents/types.ts";
import {
  SANDBOX_FIVE_TOOLS,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
} from "./protocol.ts";

export interface WorkerBridgeCandidateModel {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ModelThinkingLevel;
}

export interface BridgeJobRegistration {
  readonly jobId: string;
  readonly chatKey: string;
  readonly tools: readonly SubagentTool[];
  readonly candidates: readonly WorkerBridgeCandidateModel[];
  readonly signal: AbortSignal;
  readonly extraSecrets?: readonly string[];
}

export interface BridgeJobHandle {
  readonly token: string;
  readonly getUsage: () => SubagentUsageEntry[];
  readonly hasExecutedTool: () => boolean;
  readonly revoke: () => void;
}

export interface PiWorkerHostBridge {
  readonly baseUrl: string;
  readonly hostPort: string;
  readonly port: number;
  registerJob(reg: BridgeJobRegistration): BridgeJobHandle;
  close(): Promise<void>;
}

export interface StartPiWorkerHostBridgeOptions {
  readonly host?: string;
  readonly advertiseHost?: string;
  readonly port?: number;
  readonly models: Models;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly maxBodyBytes?: number;
}

interface ActiveJob {
  readonly reg: BridgeJobRegistration;
  readonly tokenBuf: Buffer;
  readonly toolMap: Map<string, SubagentTool>;
  readonly usage: SubagentUsageEntry[];
  stepCounter: number;
  executedTool: boolean;
  revoked: boolean;
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : undefined;
}

function parseDataUrl(url: string): { data: string; mimeType: string } | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!match) return undefined;
  return { mimeType: match[1]!, data: match[2]! };
}

function convertOpenAiMessagesToPi(rawMessages: readonly Record<string, unknown>[]): {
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
        stopReason: Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }

    if (role === "tool") {
      const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      const toolName = (typeof msg.name === "string" && msg.name) || toolNameByCallId.get(toolCallId) || "tool";
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
                .join("\n")
            : JSON.stringify(msg.content ?? "");
      messages.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text }],
        isError: false,
        timestamp: Date.now(),
      });
    }
  }

  return { systemPrompt: systemParts.join("\n\n"), messages };
}

function convertOpenAiToolsToPi(rawTools: unknown): unknown[] | undefined {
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

function usageEntryFromMessage(
  candidate: WorkerBridgeCandidateModel,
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

function safeErrorMessage(err: unknown, secrets?: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, secrets).slice(0, 400);
}

function writeSseChunk(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function emitOpenAiCompletionFromMessage(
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

export async function startPiWorkerHostBridge(
  opts: StartPiWorkerHostBridgeOptions,
): Promise<PiWorkerHostBridge> {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const jobs = new Map<string, ActiveJob>();

  function authenticate(req: IncomingMessage): ActiveJob | undefined {
    const token = extractBearerToken(req);
    if (!token) return undefined;
    const provided = Buffer.from(token, "utf8");
    for (const job of jobs.values()) {
      if (job.revoked) continue;
      if (provided.length === job.tokenBuf.length && timingSafeEqual(provided, job.tokenBuf)) {
        return job;
      }
    }
    return undefined;
  }

  async function handleChatCompletions(
    job: ActiveJob,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const parsed = await readJsonBody(req, maxBodyBytes);
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch (err) {
      sendJson(res, 400, { error: { message: safeErrorMessage(err, job.reg.extraSecrets) } });
      return;
    }

    const stream = body.stream !== false;
    const modelName = typeof body.model === "string" && body.model.trim() ? body.model : "worker";
    const rawMessages = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
    const { systemPrompt, messages } = convertOpenAiMessagesToPi(rawMessages);
    const tools = convertOpenAiToolsToPi(body.tools);

    const refs = job.reg.candidates.map((c) => ({ provider: c.provider, modelId: c.id, candidate: c }));
    if (refs.length === 0) {
      sendJson(res, 502, { error: { message: "no_candidate_models" } });
      return;
    }

    const selected = opts.modelCircuit
      ? opts.modelCircuit.selectCandidates(refs)
      : refs.map((ref) => ({ candidate: ref, isFallback: false, isHalfOpenProbe: false, probeToken: undefined, releaseProbe: () => {} }));

    // 严守 AGENTS.md §4：执行过任意工具后禁止 failover（只尝试首选候选）
    const attempts = job.executedTool ? selected.slice(0, 1) : selected;
    let lastError = "upstream_error";

    for (const sel of attempts) {
      const cand = sel.candidate.candidate;
      const model = opts.models.getModel(cand.provider, cand.id);
      if (!model) {
        sel.releaseProbe();
        lastError = `model_missing:${cand.provider}/${cand.id}`;
        if (job.executedTool) break;
        continue;
      }

      try {
        const eventStream = opts.models.streamSimple(
          model as never,
          { systemPrompt, messages, ...(tools ? { tools } : {}) } as never,
          {
            signal: job.reg.signal,
            ...(cand.thinkingLevel ? { reasoning: cand.thinkingLevel } : {}),
            ...(typeof body.max_tokens === "number" && body.max_tokens > 0 ? { maxTokens: body.max_tokens } : {}),
          } as never,
        );
        const resultMsg = await (eventStream as unknown as { result(): Promise<AssistantMessage> }).result();
        job.usage.push(usageEntryFromMessage(cand, resultMsg.usage));

        if (resultMsg.stopReason === "error") {
          const detail = safeErrorMessage(resultMsg.errorMessage ?? "upstream error", job.reg.extraSecrets);
          lastError = detail;
          const classification = classifyFallbackError(detail, undefined, { aborted: job.reg.signal.aborted });
          opts.modelCircuit?.recordFailure(
            { provider: cand.provider, modelId: cand.id },
            classification,
            sel.probeToken ? { probeToken: sel.probeToken } : undefined,
          );
          sel.releaseProbe();
          if (job.executedTool || !classification.failover) break;
          continue;
        }

        opts.modelCircuit?.recordSuccess({ provider: cand.provider, modelId: cand.id });
        sel.releaseProbe();
        emitOpenAiCompletionFromMessage(res, stream, modelName, resultMsg);
        return;
      } catch (err) {
        const detail = safeErrorMessage(err, job.reg.extraSecrets);
        lastError = detail;
        const classification = classifyFallbackError(detail, undefined, { aborted: job.reg.signal.aborted });
        opts.modelCircuit?.recordFailure(
          { provider: cand.provider, modelId: cand.id },
          classification,
          sel.probeToken ? { probeToken: sel.probeToken } : undefined,
        );
        sel.releaseProbe();
        if (job.executedTool || !classification.failover) break;
      }
    }

    sendJson(res, 502, { error: { message: lastError } });
  }

  async function handleRpc(
    job: ActiveJob,
    toolName: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (SANDBOX_FIVE_TOOLS.has(toolName)) {
      sendJson(res, 403, { ok: false, text: "tool_forbidden", isError: true, error: "tool_forbidden" } satisfies BridgeRpcResponse);
      return;
    }
    const tool = job.toolMap.get(toolName);
    if (!tool) {
      sendJson(res, 403, { ok: false, text: `tool_forbidden:${toolName}`, isError: true, error: "tool_forbidden" } satisfies BridgeRpcResponse);
      return;
    }
    let body: BridgeRpcRequest;
    try {
      const parsed = await readJsonBody(req, maxBodyBytes);
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as BridgeRpcRequest) : {};
    } catch (err) {
      sendJson(res, 400, { ok: false, text: safeErrorMessage(err, job.reg.extraSecrets), isError: true, error: "invalid_json" } satisfies BridgeRpcResponse);
      return;
    }

    job.executedTool = true;
    job.stepCounter += 1;
    try {
      const result = await tool.execute(
        body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {},
        { signal: job.reg.signal, step: job.stepCounter },
      );
      const response: BridgeRpcResponse = {
        ok: !result.isError,
        text: result.text,
        ...(result.isError ? { isError: true } : {}),
        ...(result.stop ? { stop: true } : {}),
        ...(result.terminalSummary !== undefined ? { terminalSummary: result.terminalSummary } : {}),
        ...(result.verifiedUrls ? { verifiedUrls: [...result.verifiedUrls] } : {}),
        ...(result.mediaPaths ? { mediaPaths: [...result.mediaPaths] } : {}),
        ...(result.images ? { images: result.images.map((i) => ({ data: i.data, mimeType: i.mimeType })) } : {}),
      };
      sendJson(res, 200, response);
    } catch (err) {
      const msg = safeErrorMessage(err, job.reg.extraSecrets);
      sendJson(res, 200, { ok: false, text: msg, isError: true, error: msg } satisfies BridgeRpcResponse);
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const job = authenticate(req);
    if (!job) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const specs = [...job.toolMap.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      sendJson(res, 200, { tools: specs });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      void handleChatCompletions(job, req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: { message: safeErrorMessage(err, job.reg.extraSecrets) } });
      });
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/rpc/")) {
      const toolName = decodeURIComponent(url.pathname.slice("/rpc/".length));
      void handleRpc(job, toolName, req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, text: safeErrorMessage(err, job.reg.extraSecrets), isError: true, error: "internal_error" });
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  const bindHost = opts.host ?? "127.0.0.1";
  const bindPort = opts.port ?? 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : bindPort;
  const advertiseHost = opts.advertiseHost ?? (bindHost === "0.0.0.0" ? "fish.internal" : bindHost);
  const hostPort = `${advertiseHost}:${actualPort}`;
  const baseUrl = `http://${hostPort}`;

  return {
    baseUrl,
    hostPort,
    port: actualPort,
    registerJob(reg: BridgeJobRegistration): BridgeJobHandle {
      const token = randomBytes(32).toString("hex");
      const toolMap = new Map<string, SubagentTool>();
      for (const tool of reg.tools) {
        if (SANDBOX_FIVE_TOOLS.has(tool.name)) continue;
        toolMap.set(tool.name, tool);
      }
      const active: ActiveJob = {
        reg,
        tokenBuf: Buffer.from(token, "utf8"),
        toolMap,
        usage: [],
        stepCounter: 0,
        executedTool: false,
        revoked: false,
      };
      jobs.set(reg.jobId, active);
      return {
        token,
        getUsage: () => [...active.usage],
        hasExecutedTool: () => active.executedTool,
        revoke: () => {
          active.revoked = true;
          jobs.delete(reg.jobId);
        },
      };
    },
    close(): Promise<void> {
      for (const job of jobs.values()) job.revoked = true;
      jobs.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
