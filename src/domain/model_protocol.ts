import type { ModelRequest, ModelResponse, ModelToolCall, TokenUsage } from "./ports.ts";

export type ModelProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface ProtocolHttpRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

export type ProtocolParseResult =
  | { ok: true; response: ModelResponse }
  | { ok: false; status: number; code?: string; message: string };

type JsonObj = Record<string, unknown>;
const isRec = (v: unknown): v is JsonObj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
function jsonArgs(raw: unknown): JsonObj {
  if (isRec(raw)) return raw;
  if (typeof raw !== "string") return {};
  try {
    const p: unknown = JSON.parse(raw);
    return isRec(p) ? p : {};
  } catch {
    return {};
  }
}
function mkResp(
  text: string,
  toolCalls: ModelToolCall[],
  thinking?: string,
  usage?: TokenUsage,
): ModelResponse {
  return { text, ...(thinking ? { thinking } : {}), toolCalls, ...(usage ? { usage } : {}) };
}
function mkUsage(input: number, cacheRead: number, output: number): TokenUsage {
  return {
    input: Math.max(0, input),
    cacheRead: Math.max(0, cacheRead),
    output: Math.max(0, output),
  };
}
const post = (
  url: string,
  headers: Record<string, string>,
  body: JsonObj,
): ProtocolHttpRequest => ({ url, method: "POST", headers, body: JSON.stringify(body) });

export function normalizeProtocolBaseUrl(protocol: ModelProtocol, baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (protocol === "anthropic-messages") return clean.replace(/\/v1$/i, "");
  const suffix = protocol === "google-generative-ai" ? "/v1beta" : "/v1";
  return clean.toLowerCase().endsWith(suffix) ? clean : `${clean}${suffix}`;
}

export function buildProtocolHttpRequest(
  protocol: ModelProtocol,
  baseUrl: string,
  apiKey: string,
  req: ModelRequest,
): ProtocolHttpRequest {
  const norm = normalizeProtocolBaseUrl(protocol, baseUrl);
  const headers: Record<string, string> = { "content-type": "application/json" };
  const tools = req.tools && req.tools.length > 0 ? req.tools : undefined;

  if (protocol === "openai-completions") {
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const messages: JsonObj[] = req.system ? [{ role: "system", content: req.system }] : [];
    for (const m of req.messages) {
      if (m.role === "assistant" && m.toolCalls?.length) {
        const tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        }));
        messages.push({ role: "assistant", content: m.content || null, tool_calls });
      } else {
        messages.push({
          role: m.role,
          content: m.content,
          ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        });
      }
    }
    const body: JsonObj = { model: req.model, messages };
    if (tools) body.tools = tools.map((t) => ({ type: "function", function: t }));
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    return post(`${norm}/chat/completions`, headers, body);
  }
  if (protocol === "openai-responses") {
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const input: JsonObj[] = [];
    for (const m of req.messages) {
      if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: m.toolCallId ?? "",
          output: m.content,
        });
      } else if (m.role === "assistant" && m.toolCalls?.length) {
        if (m.content) input.push({ role: "assistant", content: m.content });
        for (const tc of m.toolCalls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          });
        }
      } else input.push({ role: m.role, content: m.content });
    }
    const body: JsonObj = { model: req.model, input };
    if (req.system) body.instructions = req.system;
    if (tools) body.tools = tools.map((t) => ({ type: "function", ...t }));
    if (req.maxTokens !== undefined) body.max_output_tokens = req.maxTokens;
    return post(`${norm}/responses`, headers, body);
  }
  if (protocol === "anthropic-messages") {
    if (apiKey) headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    const messages = req.messages.map((m) => {
      if (m.role === "tool") {
        return {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: m.toolCallId ?? "", content: m.content }],
        };
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        const blocks: JsonObj[] = m.content ? [{ type: "text", text: m.content }] : [];
        for (const tc of m.toolCalls)
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
        return { role: "assistant", content: blocks };
      }
      return { role: m.role, content: m.content };
    });
    const body: JsonObj = { model: req.model, max_tokens: req.maxTokens ?? 4096, messages };
    if (req.system) body.system = req.system;
    if (tools)
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    return post(`${norm}/v1/messages`, headers, body);
  }

  if (apiKey) headers["x-goog-api-key"] = apiKey;
  const contents = req.messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const body: JsonObj = { contents };
  if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
  if (tools) body.tools = [{ functionDeclarations: tools }];
  if (req.maxTokens !== undefined) body.generationConfig = { maxOutputTokens: req.maxTokens };
  return post(`${norm}/models/${encodeURIComponent(req.model)}:generateContent`, headers, body);
}

function parseErrorPayload(status: number, bodyText: string): ProtocolParseResult {
  try {
    const p: unknown = JSON.parse(bodyText);
    if (isRec(p) && isRec(p.error)) {
      const e = p.error;
      const code =
        typeof e.code === "string" || typeof e.code === "number"
          ? String(e.code)
          : str(e.status) || undefined;
      return {
        ok: false,
        status,
        ...(code ? { code } : {}),
        message: str(e.message) || bodyText.slice(0, 200),
      };
    }
  } catch {
    // Fallback below.
  }
  return { ok: false, status, message: bodyText.slice(0, 200) || `HTTP ${status}` };
}

function parseCompletions(data: JsonObj): ModelResponse {
  const c0 = arr(data.choices)[0];
  const msg = isRec(c0) && isRec(c0.message) ? c0.message : {};
  const toolCalls: ModelToolCall[] = [];
  for (const [i, tc] of arr(msg.tool_calls).entries()) {
    if (!isRec(tc) || !isRec(tc.function)) continue;
    const fn = tc.function;
    toolCalls.push({
      id: str(tc.id) || `call_${i}`,
      name: str(fn.name),
      args: jsonArgs(fn.arguments),
    });
  }
  const u = isRec(data.usage) ? data.usage : null;
  const cached =
    u && isRec(u.prompt_tokens_details) ? num(u.prompt_tokens_details.cached_tokens) : 0;
  const usage = u
    ? mkUsage(num(u.prompt_tokens) - cached, cached, num(u.completion_tokens))
    : undefined;
  return mkResp(str(msg.content), toolCalls, str(msg.reasoning_content) || undefined, usage);
}

function parseResponses(data: JsonObj): ModelResponse {
  const texts: string[] = typeof data.output_text === "string" ? [data.output_text] : [];
  const toolCalls: ModelToolCall[] = [];
  for (const [i, item] of arr(data.output).entries()) {
    if (!isRec(item)) continue;
    if (item.type === "message") {
      for (const p of arr(item.content)) {
        if (isRec(p) && p.type === "output_text" && typeof p.text === "string") texts.push(p.text);
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: str(item.call_id) || str(item.id) || `call_${i}`,
        name: str(item.name),
        args: jsonArgs(item.arguments),
      });
    }
  }
  const u = isRec(data.usage) ? data.usage : null;
  const cached = u && isRec(u.input_tokens_details) ? num(u.input_tokens_details.cached_tokens) : 0;
  const usage = u ? mkUsage(num(u.input_tokens) - cached, cached, num(u.output_tokens)) : undefined;
  return mkResp(texts.join(""), toolCalls, undefined, usage);
}

function parseAnthropic(data: JsonObj): ModelResponse {
  const texts: string[] = [];
  const thinks: string[] = [];
  const toolCalls: ModelToolCall[] = [];
  for (const [i, b] of arr(data.content).entries()) {
    if (!isRec(b)) continue;
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    if (b.type === "thinking" && typeof b.thinking === "string") thinks.push(b.thinking);
    if (b.type === "tool_use") {
      toolCalls.push({ id: str(b.id) || `call_${i}`, name: str(b.name), args: jsonArgs(b.input) });
    }
  }
  const u = isRec(data.usage) ? data.usage : null;
  const usage = u
    ? mkUsage(num(u.input_tokens), num(u.cache_read_input_tokens), num(u.output_tokens))
    : undefined;
  return mkResp(texts.join(""), toolCalls, thinks.join("") || undefined, usage);
}

function parseGoogle(data: JsonObj): ModelResponse {
  const texts: string[] = [];
  const thinks: string[] = [];
  const toolCalls: ModelToolCall[] = [];
  const c0 = arr(data.candidates)[0];
  const parts = isRec(c0) && isRec(c0.content) ? arr(c0.content.parts) : [];
  for (const p of parts) {
    if (!isRec(p)) continue;
    if (typeof p.text === "string") (p.thought === true ? thinks : texts).push(p.text);
    else if (isRec(p.functionCall)) {
      toolCalls.push({
        id: `call_${toolCalls.length}`,
        name: str(p.functionCall.name),
        args: jsonArgs(p.functionCall.args),
      });
    }
  }
  const u = isRec(data.usageMetadata) ? data.usageMetadata : null;
  const cached = u ? num(u.cachedContentTokenCount) : 0;
  const usage = u
    ? mkUsage(num(u.promptTokenCount) - cached, cached, num(u.candidatesTokenCount))
    : undefined;
  return mkResp(texts.join(""), toolCalls, thinks.join("") || undefined, usage);
}

export function parseProtocolHttpResponse(
  protocol: ModelProtocol,
  status: number,
  bodyText: string,
): ProtocolParseResult {
  if (status < 200 || status >= 300) return parseErrorPayload(status, bodyText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, status, message: "Invalid JSON response" };
  }
  if (!isRec(parsed)) return { ok: false, status, message: "Response body must be a JSON object" };
  if (protocol === "openai-completions") return { ok: true, response: parseCompletions(parsed) };
  if (protocol === "openai-responses") return { ok: true, response: parseResponses(parsed) };
  if (protocol === "anthropic-messages") return { ok: true, response: parseAnthropic(parsed) };
  return { ok: true, response: parseGoogle(parsed) };
}
