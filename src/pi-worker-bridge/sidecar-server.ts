/**
 * `yugang-pi-worker` 容器内薄 HTTP sidecar：
 * - `GET /health`：无鉴权存活检查（含 `authConfigured`）；
 * - `POST /exec`：Bearer 鉴权 + 并发上限，以 `application/x-ndjson` 流式输出每 15s 心跳帧
 *   （规避 Node/undici 300s `headersTimeout`）+ 终态 `result` / `error` 帧；
 * - `POST /cancel/:jobId`：Bearer 鉴权，触发对应 job 的 `AbortController` 回收整个 `srt+pi` 进程组。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  isSafeJobId,
  parsePiWorkerExecRequest,
  type PiWorkerExecRequest,
  type PiWorkerExecResult,
  type PiWorkerStreamEvent,
} from "./protocol.ts";
import { runPiUnderSrt } from "./srt-runner.ts";

export interface SidecarServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly token: string;
  readonly sandboxesRoot: string;
  readonly skillsRoot: string;
  readonly srtBin?: string;
  readonly piBin?: string;
  readonly heartbeatIntervalMs?: number;
  readonly maxConcurrent?: number;
  readonly executor?: (
    req: PiWorkerExecRequest,
    signal: AbortSignal,
  ) => Promise<PiWorkerExecResult>;
}

export interface RunningSidecarServer {
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function writeNdjson(res: ServerResponse, event: PiWorkerStreamEvent): void {
  if (!res.writableEnded) {
    res.write(`${JSON.stringify(event)}\n`);
  }
}

function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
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
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function checkBearer(req: IncomingMessage, expectedBuf: Buffer): boolean {
  if (expectedBuf.length === 0) return false;
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1]!.trim(), "utf8");
  return actual.length === expectedBuf.length && timingSafeEqual(actual, expectedBuf);
}

export async function startPiWorkerSidecarServer(
  opts: SidecarServerOptions,
): Promise<RunningSidecarServer> {
  const expectedTokenBuf = Buffer.from(opts.token.trim(), "utf8");
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 15_000;
  const maxConcurrent = opts.maxConcurrent ?? 4;
  const activeJobs = new Map<string, AbortController>();

  const runExec = opts.executor
    ?? ((execReq: PiWorkerExecRequest, signal: AbortSignal) =>
      runPiUnderSrt(execReq, {
        sandboxesRoot: opts.sandboxesRoot,
        skillsRoot: opts.skillsRoot,
        ...(opts.srtBin ? { srtBin: opts.srtBin } : {}),
        ...(opts.piBin ? { piBin: opts.piBin } : {}),
        signal,
      }));

  async function handleExec(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "invalid_body" });
      return;
    }

    const parsed = parsePiWorkerExecRequest(rawBody);
    if ("error" in parsed) {
      sendJson(res, 400, { error: parsed.error });
      return;
    }
    if (activeJobs.has(parsed.jobId)) {
      sendJson(res, 409, { error: "job_already_running" });
      return;
    }
    if (activeJobs.size >= maxConcurrent) {
      sendJson(res, 429, { error: "concurrency_limit_reached" });
      return;
    }

    const controller = new AbortController();
    activeJobs.set(parsed.jobId, controller);

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders?.();

    const onClientClose = () => {
      if (!res.writableEnded) controller.abort("client_disconnected");
    };
    res.once("close", onClientClose);

    writeNdjson(res, { type: "heartbeat", at: Date.now() });
    const heartbeat = setInterval(() => {
      writeNdjson(res, { type: "heartbeat", at: Date.now() });
    }, heartbeatIntervalMs);
    heartbeat.unref?.();

    try {
      const result = await runExec(parsed, controller.signal);
      writeNdjson(res, { type: "result", data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeNdjson(res, { type: "error", error: message });
    } finally {
      clearInterval(heartbeat);
      res.removeListener("close", onClientClose);
      activeJobs.delete(parsed.jobId);
      if (!res.writableEnded) res.end();
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        authConfigured: expectedTokenBuf.length > 0,
        activeJobs: activeJobs.size,
      });
      return;
    }

    if (!checkBearer(req, expectedTokenBuf)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/exec") {
      void handleExec(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      });
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/cancel/")) {
      let jobId: string;
      try {
        jobId = decodeURIComponent(url.pathname.slice("/cancel/".length));
      } catch {
        sendJson(res, 400, { error: "invalid_job_id" });
        return;
      }
      if (!isSafeJobId(jobId)) {
        sendJson(res, 400, { error: "invalid_job_id" });
        return;
      }
      const controller = activeJobs.get(jobId);
      if (!controller) {
        sendJson(res, 404, { error: "job_not_found" });
        return;
      }
      controller.abort("aborted");
      sendJson(res, 200, { ok: true, jobId });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  const bindHost = opts.host ?? "0.0.0.0";
  const bindPort = opts.port ?? 9350;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : bindPort;
  const hostForUrl = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost;

  return {
    port: actualPort,
    baseUrl: `http://${hostForUrl}:${actualPort}`,
    close(): Promise<void> {
      for (const controller of activeJobs.values()) controller.abort("server_shutdown");
      activeJobs.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PI_WORKER_PORT ?? "9350");
  const token = process.env.PI_WORKER_SIDECAR_TOKEN ?? "";
  const sandboxesRoot = process.env.PI_WORKER_SANDBOX_ROOT ?? "/sandboxes";
  const skillsRoot = process.env.PI_WORKER_SKILLS_ROOT ?? "/skills";
  const srv = await startPiWorkerSidecarServer({ port, token, sandboxesRoot, skillsRoot });
  console.log(`[pi-worker] listening on :${srv.port}`);
  const stop = () => {
    void srv.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
