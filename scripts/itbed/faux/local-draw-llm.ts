/**
 * Loopback faux local uncensored LLM server for offline `/chat-draw` replay.
 * Serves OpenAI-compatible POST /v1/chat/completions returning a pure-English `draw` tool call.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && at + 1 < process.argv.length ? process.argv[at + 1] : undefined;
}

const PORT = Number(argValue("port") ?? process.env.FAUX_LOCAL_DRAW_LLM_PORT ?? "8083");

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function extractCharacterKey(userText: string): string | undefined {
  const m = userText.match(/character:\s*"([^"]+)"/);
  return m?.[1]?.trim() || undefined;
}

function extractRatio(userText: string): string {
  const m = userText.match(/比例：\s*([0-9.:]+)/);
  return m?.[1]?.trim() || "3:4";
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as { messages?: { role?: string; content?: unknown }[] };
      const userText = (body.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n");
      const character = extractCharacterKey(userText);
      const ratio = extractRatio(userText);
      const args: Record<string, string> = {
        prompt: "1girl, solo, looking at viewer, warm indoor lighting, cozy desk, smiling",
        description: "cozy chat-draw test illustration",
        ratio,
        ...(character ? { character } : {}),
      };
      sendJson(res, 200, {
        id: "chatcmpl-faux-draw",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "faux-local-draw-llm",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_faux_draw_1",
                  type: "function",
                  function: {
                    name: "draw",
                    arguments: JSON.stringify(args),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 32, completion_tokens: 24, total_tokens: 56 },
      });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  sendJson(res, 404, { error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[faux-local-draw-llm] listening on http://127.0.0.1:${PORT}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
