/**
 * Loopback faux ComfyUI server for offline `/chat-draw` / `dispatch_draw` replay.
 * Pre-populates /object_info/:cls from repo draw backends + Anima CHARACTERS,
 * infers output node (SaveImage -> output, PreviewImage -> temp) from submitted graph,
 * and serves a valid minimal 16x16 PNG on GET /view.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { DEFAULT_MODEL_FILE_FIELDS } from "../../../src/tools/draw/engine.ts";
import { CHARACTERS } from "../../../src/tools/characters.ts";

function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && at + 1 < process.argv.length ? process.argv[at + 1] : undefined;
}

const PORT = Number(argValue("port") ?? process.env.FAUX_COMFYUI_PORT ?? "8084");
const DELAY_MS = Math.max(0, Number(argValue("delay-ms") ?? process.env.FAUX_COMFYUI_DELAY_MS ?? "20"));
const BACKENDS_DIR = resolve(import.meta.dirname, "../../../src/tools/draw/backends");

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeTinyPng(width = 16, height = 16): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowLen] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const idx = y * rowLen + 1 + x * 3;
      raw[idx] = 255;
      raw[idx + 1] = 200;
      raw[idx + 2] = 220;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const PNG_BYTES = makeTinyPng(16, 16);

function walkJsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkJsonFiles(full));
    else if (name.endsWith(".json")) out.push(full);
  }
  return out;
}

/** 从仓内全部画图后端工作流与 CHARACTERS 自动收集 /object_info 所需的模型/LoRA 文件名。 */
function collectObjectInfo(): Map<string, Record<string, string[]>> {
  const byClass = new Map<string, Map<string, Set<string>>>();
  const add = (cls: string, field: string, value: string): void => {
    if (!value) return;
    let fields = byClass.get(cls);
    if (!fields) {
      fields = new Map();
      byClass.set(cls, fields);
    }
    let values = fields.get(field);
    if (!values) {
      values = new Set();
      fields.set(field, values);
    }
    values.add(value);
  };

  for (const file of walkJsonFiles(BACKENDS_DIR)) {
    try {
      const graph = JSON.parse(readFileSync(file, "utf8")) as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
      for (const node of Object.values(graph)) {
        const cls = node?.class_type;
        if (!cls || !node.inputs) continue;
        const fields = DEFAULT_MODEL_FILE_FIELDS[cls];
        if (fields) {
          for (const f of fields) {
            const v = node.inputs[f];
            if (typeof v === "string") add(cls, f, v);
          }
        }
        if (cls === "LoraLoader" || cls === "LoraLoaderModelOnly" || cls === "AnimaLoRARemapTagLoader" || cls === "DeltaMixQ35LoraLoader") {
          const v = node.inputs.lora_name;
          if (typeof v === "string") add("LoraLoader", "lora_name", v);
        }
      }
    } catch {
      // ignore non-workflow json
    }
  }

  for (const ch of CHARACTERS) {
    if (ch.lora) add("LoraLoader", "lora_name", ch.lora);
  }
  add("LoraLoader", "lora_name", "aigrilsV1.0.safetensors");

  const result = new Map<string, Record<string, string[]>>();
  for (const [cls, fields] of byClass.entries()) {
    const rec: Record<string, string[]> = {};
    for (const [field, values] of fields.entries()) {
      rec[field] = [...values].sort();
    }
    result.set(cls, rec);
  }
  return result;
}

const OBJECT_INFO = collectObjectInfo();

interface HistoryEntry {
  status: { status_str: "success"; completed: true };
  outputs: Record<string, { images: { filename: string; subfolder: string; type: "output" | "temp" }[] }>;
}

const history = new Map<string, HistoryEntry>();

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

function inferOutputNode(graph: Record<string, { class_type?: string }>): { nodeId: string; type: "output" | "temp" } {
  for (const [id, node] of Object.entries(graph)) {
    if (node?.class_type === "SaveImage") return { nodeId: id, type: "output" };
  }
  for (const [id, node] of Object.entries(graph)) {
    if (node?.class_type === "PreviewImage") return { nodeId: id, type: "temp" };
  }
  return { nodeId: "9", type: "temp" };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/queue") {
    sendJson(res, 200, { queue_running: [], queue_pending: [] });
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/object_info/")) {
    const cls = decodeURIComponent(url.pathname.slice("/object_info/".length));
    const fields = OBJECT_INFO.get(cls) ?? {};
    const required: Record<string, [string[]]> = {};
    for (const [k, v] of Object.entries(fields)) required[k] = [v];
    sendJson(res, 200, { [cls]: { input: { required } } });
    return;
  }
  if (req.method === "POST" && url.pathname === "/prompt") {
    try {
      const body = JSON.parse(await readBody(req)) as {
        prompt?: Record<string, { class_type?: string }>;
        prompt_id?: string;
      };
      const promptId = body.prompt_id || `faux-${Date.now()}`;
      const { nodeId, type } = inferOutputNode(body.prompt ?? {});
      const entry: HistoryEntry = {
        status: { status_str: "success", completed: true },
        outputs: {
          [nodeId]: {
            images: [{ filename: "faux_00001_.png", subfolder: "", type }],
          },
        },
      };
      if (DELAY_MS > 0) {
        setTimeout(() => history.set(promptId, entry), DELAY_MS).unref();
      } else {
        history.set(promptId, entry);
      }
      sendJson(res, 200, { prompt_id: promptId });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/history/")) {
    const id = decodeURIComponent(url.pathname.slice("/history/".length));
    const entry = history.get(id);
    sendJson(res, 200, entry ? { [id]: entry } : {});
    return;
  }
  if (req.method === "GET" && url.pathname === "/view") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": PNG_BYTES.length,
    });
    res.end(PNG_BYTES);
    return;
  }
  if (req.method === "POST" && url.pathname === "/interrupt") {
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 404, { error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[faux-comfyui] listening on http://127.0.0.1:${PORT}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
