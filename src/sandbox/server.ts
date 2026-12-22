/**
 * 独立无网 Sandbox Sidecar HTTP 服务。
 *
 * 零第三方依赖、零跨目录 import；直接 `node src/sandbox/server.ts` 启动。
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { SandboxHealthResult, SandboxPolicy } from "./types.ts";
import {
  buildWhitelistBinDir,
  loadSandboxPolicy,
  resolveSandboxConfigPath,
  validateExecRequest,
  validateScopeDir,
} from "./policy.ts";
import { SandboxFsError, WorkspaceManager } from "./workspace.ts";
import {
  resolveMaxImportBytes,
  sandboxEditFile,
  sandboxGrepFiles,
  sandboxReadBinaryFile,
  sandboxReadFile,
  sandboxWriteBinaryFile,
  sandboxWriteFile,
} from "./fs-ops.ts";
import { execInSandbox } from "./runner.ts";

class BodyTooLargeError extends Error {
  constructor() {
    super("请求体超过大小上限");
    this.name = "BodyTooLargeError";
  }
}

class BadJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadJsonError";
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type BodyListeners = { data: (chunk: Buffer) => void; end: () => void; error: (err: Error) => void };

/**
 * 放弃一个已判超限的请求体：清空已累计的分块、解绑监听并把流切回流动模式排空，
 * 连接由响应侧的 Connection: close 收口——被拒绝的慢速上传不得继续占着内存与在途槽位。
 */
function abandonBody(req: IncomingMessage, listeners: BodyListeners): void {
  req.removeListener("data", listeners.data);
  req.removeListener("end", listeners.end);
  req.removeListener("error", listeners.error);
  req.resume();
}

/** Content-Length 预检：声明值已超限就不等 body，立即按超限处理（返回 true 表示已拒绝）。 */
function declaredTooLarge(req: IncomingMessage, maxBytes: number): boolean {
  const declared = Number(req.headers["content-length"]);
  return Number.isFinite(declared) && declared > maxBytes;
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return await new Promise<Record<string, unknown>>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const listeners: BodyListeners = {
      data: (chunk) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          settled = true;
          chunks.length = 0;
          abandonBody(req, listeners);
          reject(new BodyTooLargeError());
          return;
        }
        chunks.push(chunk);
      },
      end: () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          reject(new BadJsonError("请求体不是合法 JSON"));
          return;
        }
        if (!isPlainObject(parsed)) {
          reject(new BadJsonError("请求体必须是 JSON 对象"));
          return;
        }
        resolveBody(parsed);
      },
      error: (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      },
    };
    req.on("data", listeners.data);
    req.on("end", listeners.end);
    req.on("error", listeners.error);

    if (declaredTooLarge(req, maxBytes)) {
      settled = true;
      chunks.length = 0;
      abandonBody(req, listeners);
      reject(new BodyTooLargeError());
    }
  });
}

/**
 * 读取原生二进制请求体（application/octet-stream）：
 *   • 先按 Content-Length 预检，超限立即以 413 拒绝，不等客户端传完；
 *   • 再按块累计封顶，chunked 传输同样受 maxBytes 约束；
 *   • 一旦超限立即丢弃已累计分块、解绑监听并排空，配合 413 的 Connection: close 收口连接。
 */
function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const listeners: BodyListeners = {
      data: (chunk) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          settled = true;
          chunks.length = 0;
          abandonBody(req, listeners);
          reject(new BodyTooLargeError());
          return;
        }
        chunks.push(chunk);
      },
      end: () => {
        if (settled) return;
        settled = true;
        resolveBody(Buffer.concat(chunks, total));
      },
      error: (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      },
    };
    req.on("data", listeners.data);
    req.on("end", listeners.end);
    req.on("error", listeners.error);

    if (declaredTooLarge(req, maxBytes)) {
      settled = true;
      chunks.length = 0;
      abandonBody(req, listeners);
      reject(new BodyTooLargeError());
    }
  });
}

function normalizeIp(raw: string | undefined): string {
  if (!raw) return "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function collectLocalAddresses(): Set<string> {
  const ips = new Set<string>(["127.0.0.1", "::1"]);
  try {
    const ifaces = networkInterfaces();
    for (const list of Object.values(ifaces)) {
      if (!list) continue;
      for (const info of list) {
        if (info.address) ips.add(normalizeIp(info.address));
      }
    }
  } catch {
    // 降级保留 loopback 拦截集合
  }
  return ips;
}

export interface CreateSandboxServerOptions {
  readonly policy: SandboxPolicy;
  readonly binDir: string;
  readonly workRoot: string;
  readonly bashPath?: string;
  /** Linux 容器内静态编译的 landlock-exec 路径。 */
  readonly landlockBin?: string;
  /** 过渡期保留字段（已忽略）。 */
  readonly isolateUid?: boolean;
  /**
   * 是否允许来自本容器自身网卡/回环（127.0.0.1 / ::1 / 本机 eth0）的 API 请求。
   * 生产容器默认 false（防沙盒内 python3 经回环直打 sidecar 绕过跨会话隔离）；
   * 仅本地单测设为 true。
   */
  readonly allowLocalOrigin?: boolean;
}

export function createSandboxServer(options: CreateSandboxServerOptions): {
  server: http.Server;
  manager: WorkspaceManager;
  close: () => Promise<void>;
} {
  const { policy, binDir, workRoot, bashPath, landlockBin } = options;
  const allowLocalOrigin = options.allowLocalOrigin === true;
  const localIps = allowLocalOrigin ? undefined : collectLocalAddresses();
  const manager = new WorkspaceManager({ workRoot, limits: policy.limits });
  const maxBodyBytes = Math.max(policy.limits.maxScriptBytes * 2, 131_072);
  const maxImportBytes = resolveMaxImportBytes(policy.limits);
  let inFlightExec = 0;
  // 二进制流端点独立的在途闸：读 body 之前先占槽，防慢速大体积上传绕过并发限制堆积内存
  let inFlightBinary = 0;

  const cleanupTimer = setInterval(() => {
    try {
      manager.cleanupExpired();
    } catch {
      // 定期清理异常不影响主服务
    }
  }, 60_000);
  cleanupTimer.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/health") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        const health: SandboxHealthResult = {
          ok: true,
          tools: Object.keys(policy.tools).sort(),
          limits: policy.limits,
        };
        sendJson(res, 200, health);
        return;
      }

      // 安全红线：非 /health 端点禁止同容器本地回环或本机网卡来源，防止沙盒内子进程直打 sidecar 绕过跨会话 UID 隔离
      if (localIps !== undefined) {
        const remote = normalizeIp(req.socket.remoteAddress);
        if (!remote || localIps.has(remote)) {
          sendJson(res, 403, { error: "forbidden_local_origin", message: "禁止沙盒容器本地来源访问管理接口" });
          return;
        }
      }

      if (req.method !== "POST") {
        if (
          pathname === "/exec" ||
          pathname === "/fs/read" ||
          pathname === "/fs/write" ||
          pathname === "/fs/edit" ||
          pathname === "/fs/grep" ||
          pathname === "/fs/write-binary" ||
          pathname === "/fs/read-binary" ||
          pathname === "/session/destroy"
        ) {
          sendJson(res, 405, { error: "method_not_allowed" });
        } else {
          sendJson(res, 404, { error: "not_found" });
        }
        return;
      }

      if (pathname === "/exec") {
        const body = await readJsonBody(req, maxBodyBytes);
        const validated = validateExecRequest(body, policy.limits);
        if (inFlightExec >= policy.limits.maxConcurrent) {
          sendJson(res, 429, { error: "sandbox_busy" });
          return;
        }
        inFlightExec += 1;
        const ac = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) ac.abort();
        };
        res.on("close", onClose);
        try {
          const result = await execInSandbox(validated, {
            policy,
            binDir,
            manager,
            bashPath,
            landlockBin,
            signal: ac.signal,
          });
          sendJson(res, 200, result);
        } finally {
          res.off("close", onClose);
          inFlightExec = Math.max(0, inFlightExec - 1);
        }
        return;
      }

      if (pathname === "/fs/read") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        if (typeof body["path"] !== "string") {
          sendJson(res, 400, { error: "bad_path", message: "path 必须是字符串" });
          return;
        }
        const startLine = body["startLine"] === undefined ? undefined : Number(body["startLine"]);
        const endLine = body["endLine"] === undefined ? undefined : Number(body["endLine"]);
        if (
          (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) ||
          (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1))
        ) {
          sendJson(res, 400, { error: "bad_request", message: "startLine/endLine 必须是正整数" });
          return;
        }
        const ws = manager.ensureSession(sessionId);
        const result = sandboxReadFile(ws.dir, { path: body["path"], startLine, endLine }, policy.limits);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/fs/write") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        if (typeof body["path"] !== "string" || typeof body["content"] !== "string") {
          sendJson(res, 400, { error: "bad_request", message: "path 与 content 必须是字符串" });
          return;
        }
        const ws = manager.ensureSession(sessionId);
        const result = sandboxWriteFile(ws, { path: body["path"], content: body["content"] }, policy.limits, manager);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/fs/edit") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        if (
          typeof body["path"] !== "string" ||
          typeof body["oldText"] !== "string" ||
          typeof body["newText"] !== "string"
        ) {
          sendJson(res, 400, { error: "bad_request", message: "path/oldText/newText 必须是字符串" });
          return;
        }
        if (body["replaceAll"] !== undefined && typeof body["replaceAll"] !== "boolean") {
          sendJson(res, 400, { error: "bad_request", message: "replaceAll 必须是布尔值" });
          return;
        }
        const ws = manager.ensureSession(sessionId);
        const result = sandboxEditFile(
          ws,
          {
            path: body["path"],
            oldText: body["oldText"],
            newText: body["newText"],
            replaceAll: body["replaceAll"],
          },
          policy.limits,
          manager,
        );
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/fs/grep") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        if (typeof body["pattern"] !== "string") {
          sendJson(res, 400, { error: "bad_request", message: "pattern 必须是字符串" });
          return;
        }
        if (body["path"] !== undefined && typeof body["path"] !== "string") {
          sendJson(res, 400, { error: "bad_request", message: "path 必须是字符串" });
          return;
        }
        if (body["isRegex"] !== undefined && typeof body["isRegex"] !== "boolean") {
          sendJson(res, 400, { error: "bad_request", message: "isRegex 必须是布尔值" });
          return;
        }
        const maxMatches = body["maxMatches"] === undefined ? undefined : Number(body["maxMatches"]);
        if (maxMatches !== undefined && (!Number.isInteger(maxMatches) || maxMatches < 1)) {
          sendJson(res, 400, { error: "bad_request", message: "maxMatches 必须是正整数" });
          return;
        }
        const ws = manager.ensureSession(sessionId);
        const result = sandboxGrepFiles(
          ws.dir,
          {
            pattern: body["pattern"],
            path: body["path"],
            isRegex: body["isRegex"],
            maxMatches,
          },
          policy.limits,
        );
        sendJson(res, 200, result);
        return;
      }

      // 原生二进制写入：sessionId/path 走 query，body 为原始字节（不经 JSON/base64 膨胀）
      if (pathname === "/fs/write-binary") {
        const sessionId = validateScopeDir(url.searchParams.get("scopeDir") ?? url.searchParams.get("sessionId"));
        const path = url.searchParams.get("path");
        if (path === null || path.trim().length === 0) {
          sendJson(res, 400, { error: "bad_path", message: "path 不能为空" });
          return;
        }
        if (inFlightBinary >= policy.limits.maxConcurrent) {
          sendJson(res, 429, { error: "sandbox_busy" });
          return;
        }
        // 先登记会话并标记活跃，再读请求体：对未知会话 markActive 是空操作，若等到 body 读完才 ensureSession，
        // 上传在途期间并发的 /session/destroy 会穿透（目录被删、上传落空）
        const ws = manager.ensureSession(sessionId);
        inFlightBinary += 1;
        manager.markActive(ws.sessionId);
        try {
          const data = await readBinaryBody(req, maxImportBytes);
          const result = sandboxWriteBinaryFile(ws, { path, data }, policy.limits, manager);
          sendJson(res, 200, result);
        } finally {
          manager.markIdle(ws.sessionId);
          inFlightBinary = Math.max(0, inFlightBinary - 1);
        }
        return;
      }

      // 原生二进制读取：响应体为原始字节，路径与字节数经 x-sandbox-path / x-sandbox-bytes 响应头回传
      if (pathname === "/fs/read-binary") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        if (typeof body["path"] !== "string" || body["path"].trim().length === 0) {
          sendJson(res, 400, { error: "bad_path", message: "path 必须是非空字符串" });
          return;
        }
        if (inFlightBinary >= policy.limits.maxConcurrent) {
          sendJson(res, 429, { error: "sandbox_busy" });
          return;
        }
        inFlightBinary += 1;
        manager.markActive(sessionId);
        try {
          const ws = manager.ensureSession(sessionId);
          const result = sandboxReadBinaryFile(ws.dir, { path: body["path"] }, policy.limits);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": result.bytes,
            "x-sandbox-path": encodeURIComponent(result.path),
            "x-sandbox-bytes": String(result.bytes),
          });
          res.end(result.data);
        } finally {
          manager.markIdle(sessionId);
          inFlightBinary = Math.max(0, inFlightBinary - 1);
        }
        return;
      }

      // 显式销毁会话：空闲会话回收目录；运行中 409 session_busy；未知会话幂等 destroyed:false
      if (pathname === "/session/destroy") {
        const body = await readJsonBody(req, maxBodyBytes);
        const sessionId = validateScopeDir(body["scopeDir"] ?? body["sessionId"]);
        const destroyed = manager.destroySession(sessionId);
        sendJson(res, 200, { sessionId, destroyed });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        // 被拒绝的超限上传不再复用这条连接：响应后即关闭，客户端残余的上传数据随之丢弃
        //（仍在流式上传的客户端可能在拿到 413 前就被重置连接——拒绝本身不依赖它读到响应）
        res.setHeader("connection", "close");
        sendJson(res, 413, { error: "payload_too_large", message: err.message });
        return;
      }
      if (err instanceof BadJsonError) {
        sendJson(res, 400, { error: "bad_json", message: err.message });
        return;
      }
      if (err instanceof SandboxFsError && err.code === "session_busy") {
        sendJson(res, 409, { error: "session_busy", message: err.message });
        return;
      }
      if (err instanceof SandboxFsError) {
        sendJson(res, 400, { error: err.code, message: err.message });
        return;
      }
      if (err instanceof Error && (err.message.includes("scopeDir") || err.message.includes("sessionId") || err.message.includes("command") || err.message.includes("files") || err.message.includes("文件名") || err.message.includes("大小超限") || err.message.includes("timeoutMs") || err.message.includes("请求体"))) {
        sendJson(res, 400, { error: "bad_request", message: err.message });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  const close = (): Promise<void> =>
    new Promise<void>((resolveClose) => {
      clearInterval(cleanupTimer);
      server.close(() => resolveClose());
    });

  return { server, manager, close };
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainEntry()) {
  const configPath = resolveSandboxConfigPath(process.env);
  const policy = loadSandboxPolicy(configPath);
  const binParent = process.env["SANDBOX_BIN_PARENT"]?.trim() || "/run/sandbox";
  const workRoot = process.env["SANDBOX_WORK_ROOT"]?.trim() || "/sandbox";
  const port = Number(process.env["SANDBOX_PORT"] ?? "8090");
  const envLandlock = process.env["SANDBOX_LANDLOCK_BIN"]?.trim();
  const landlockBin = envLandlock || (process.platform === "linux" ? "/usr/local/bin/landlock-exec" : undefined);
  if (process.platform === "linux") {
    if (!landlockBin || !existsSync(landlockBin)) {
      console.error(`[sandbox] fail-closed: missing landlock-exec (${landlockBin ?? "unset"})`);
      process.exit(126);
    }
    try {
      const probe = execFileSync(landlockBin, ["--probe"], { encoding: "utf8" }).trim();
      console.log(`[sandbox] ${probe}`);
    } catch (err) {
      console.error(`[sandbox] fail-closed: landlock-exec --probe failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(126);
    }
  }
  const binDir = buildWhitelistBinDir(policy, binParent);
  const { server, close } = createSandboxServer({ policy, binDir, workRoot, landlockBin });

  server.listen(port, "0.0.0.0", () => {
    const tools = Object.keys(policy.tools).sort().join(", ");
    console.log(`[sandbox] listening on 0.0.0.0:${port} (tools: ${tools})`);
  });

  const shutdown = (): void => {
    void close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
