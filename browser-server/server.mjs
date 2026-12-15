/**
 * 浏览器 sidecar 薄壳 HTTP server（agent-browser@0.45.1 引擎）。
 *
 * 只做四件事：guard proxy 装配、Bearer 鉴权、单飞互斥（409 busy / stale_run）、把请求转交
 * `agent-browser-runner.mjs`。不再内嵌任何 Playwright / 离线水合 / `_shared` / `/eh/fetch` / 截屏落盘逻辑。
 *
 * 协议（`src/browser/client.ts` 与之精确对齐）：
 * - `GET  /health`            → `{ ok: true, engine: "agent-browser" }`（无鉴权）
 * - `POST /session/action`    → `{ runId, action, step, params }` → `ActionResult`
 * - `POST /session/abort`     → `{ runId }` → 中止在途动作 + closeSession + 释放单飞
 * - `POST /session/close`     → `{ runId }` → 正常收口 + closeSession + 释放单飞
 *
 * 鉴权：`Authorization: Bearer <BROWSER_SERVER_TOKEN>`，常量时间比较；请求体上限 20MB。
 */
import crypto from "node:crypto";
import http from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { startGuardProxy } from "./guard-proxy.mjs";
import { validateRunId } from "./ssrf.mjs";
import {
  CHROMIUM_DOWNLOAD_DIR,
  cleanupProfileSingletonLocks,
  createAgentBrowserRunner,
} from "./agent-browser-runner.mjs";

export const MAX_BODY_BYTES = 20 * 1024 * 1024;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_PROFILE_DIRNAME = "default";
const STORAGE_STATE_FILENAME = "storage-state.json";

class BodyTooLargeError extends Error {}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeTokenMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && provided.length === expected.length;
}

function extractBearerToken(req) {
  const raw = req.headers["authorization"];
  if (typeof raw !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : "";
}

function sendJson(res, status, payload, extraHeaders = undefined) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const hardLimit = maxBytes + 2 * 1024 * 1024;
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > hardLimit) {
        settled = true;
        reject(new BodyTooLargeError());
        return;
      }
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (tooLarge) {
        reject(new BodyTooLargeError());
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * 清理 profile 目录内 Chrome 单例锁残留（daemon 被 SIGKILL 后遗留会让 Chrome 拒绝启动）。
 * 兼容旧测试签名：目录不存在时返回 0。
 * @param {string} profileDir
 * @returns {number}
 */
export function cleanupStaleSingletonLocks(profileDir) {
  if (typeof profileDir !== "string" || !profileDir) return 0;
  return cleanupProfileSingletonLocks(profileDir);
}

/**
 * @param {{
 *   port?: number;
 *   host?: string;
 *   token: string;
 *   profilesRoot: string;
 *   profileDir?: string;
 *   proxyUrl?: string;
 *   downloadDir?: string;
 *   stateFilePath?: string | null;
 *   executablePath?: string;
 *   guardLookup?: typeof import("node:dns").lookup;
 *   idleTimeoutMs?: number;
 *   execCli?: import("./agent-browser-runner.mjs").CliExecutor;
 * }} opts
 */
export async function createBrowserServer(opts) {
  const token = typeof opts.token === "string" ? opts.token : "";
  if (!token) throw new Error("createBrowserServer: token 必填");
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 0;
  const profilesRoot = opts.profilesRoot;
  if (typeof profilesRoot !== "string" || !profilesRoot.trim()) {
    throw new Error("createBrowserServer: profilesRoot 必填");
  }
  const profileDir = opts.profileDir ?? join(profilesRoot, DEFAULT_PROFILE_DIRNAME);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  const guardProxy = await startGuardProxy({ upstreamProxyUrl: opts.proxyUrl, lookup: opts.guardLookup });
  const stateFilePath = opts.stateFilePath === undefined ? join(profileDir, STORAGE_STATE_FILENAME) : opts.stateFilePath;

  const runner = createAgentBrowserRunner({
    profileDir,
    proxyUrl: guardProxy.url,
    downloadDir: opts.downloadDir ?? CHROMIUM_DOWNLOAD_DIR,
    stateFilePath,
    executablePath: opts.executablePath,
    execCli: opts.execCli,
  });

  cleanupProfileSingletonLocks(profileDir);

  /** @type {{ runId: string; controller: AbortController } | null} */
  let inFlightRun = null;
  /** 已退役（abort / close）的 runId：后续同 runId 动作一律 409 stale_run，防止收口后僵尸动作续跑 */
  const retiredRunIds = new Set();
  const RETIRED_RUN_IDS_MAX = 4096;
  let idleTimer = null;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  function retireRunId(runId) {
    retiredRunIds.add(runId);
    if (retiredRunIds.size > RETIRED_RUN_IDS_MAX) {
      const drop = Math.ceil(RETIRED_RUN_IDS_MAX / 2);
      let i = 0;
      for (const id of retiredRunIds) {
        retiredRunIds.delete(id);
        if (++i >= drop) break;
      }
    }
  }

  function armIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlightRun) return;
      void runner.closeSession();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function releaseInFlight(runId) {
    if (inFlightRun && inFlightRun.runId === runId) inFlightRun = null;
  }

  function validateActionBody(body) {
    if (!isPlainObject(body)) return "请求体必须是对象";
    let runId;
    try {
      runId = validateRunId(body.runId);
    } catch (err) {
      return err instanceof Error ? err.message : "runId 非法";
    }
    const step = body.step;
    if (!Number.isInteger(step) || step < 0 || step > 1000) return "step 必须是 0..1000 的整数";
    const action = body.action;
    if (typeof action !== "string" || !action.trim() || action.length > 64) return "action 非法";
    if (!isPlainObject(body.params)) return "params 必须是对象";
    return { runId, step, action, params: body.params };
  }

  function validateRunIdBody(body) {
    if (!isPlainObject(body)) return "请求体必须是对象";
    try {
      return { runId: validateRunId(body.runId) };
    } catch (err) {
      return err instanceof Error ? err.message : "runId 非法";
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://sidecar");
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, { ok: true, engine: "agent-browser" });
        return;
      }
      if (!constantTimeTokenMatch(extractBearerToken(req), token)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      if (!pathname.startsWith("/session/")) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { ok: false, error: "body_too_large" });
          return;
        }
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
        return;
      }

      if (pathname === "/session/action") {
        const parsed = validateActionBody(body);
        if (typeof parsed === "string") {
          sendJson(res, 400, { ok: false, error: parsed });
          return;
        }
        const { runId, step, action, params } = parsed;
        if (retiredRunIds.has(runId)) {
          sendJson(res, 409, { ok: false, error: "stale_run" });
          return;
        }
        if (inFlightRun) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }
        const controller = new AbortController();
        inFlightRun = { runId, controller };
        armIdleTimer();
        try {
          const result = await runner.executeAction({ runId, action, step, params, signal: controller.signal });
          if (retiredRunIds.has(runId)) {
            sendJson(res, 409, { ok: false, error: "stale_run" });
            return;
          }
          sendJson(res, 200, result);
        } finally {
          releaseInFlight(runId);
          armIdleTimer();
        }
        return;
      }

      if (pathname === "/session/abort" || pathname === "/session/close") {
        const parsed = validateRunIdBody(body);
        if (typeof parsed === "string") {
          sendJson(res, 400, { ok: false, error: parsed });
          return;
        }
        const { runId } = parsed;
        const isAbort = pathname === "/session/abort";
        if (inFlightRun && inFlightRun.runId !== runId) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }
        retireRunId(runId);
        if (inFlightRun) {
          inFlightRun.controller.abort();
          releaseInFlight(runId);
        }
        await runner.closeSession();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "internal_error" });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    guardProxyUrl: guardProxy.url,
    profileDir,
    stateFilePath,
    runner,
    async close() {
      if (idleTimer) clearTimeout(idleTimer);
      await runner.closeSession().catch(() => {});
      await new Promise((resolve) => server.close(() => resolve()));
      await guardProxy.close();
    },
  };
}

/**
 * 容器入口监听地址。必须是 `0.0.0.0`：fish 容器经 Docker 网络访问 `http://browser:9333`、宿主经发布端口访问，
 * 都落在容器 eth0 而非 loopback；若监听 `127.0.0.1`，两者全部 ECONNREFUSED，而容器内 healthcheck（loopback）照常 healthy，
 * 会把故障整个盖住（2026-12-15 真实容器 E2E 实测）。库层 `createBrowserServer` 缺省仍为 loopback，仅供本机直连调试。
 */
export const CONTAINER_LISTEN_HOST = "0.0.0.0";

async function main() {
  const port = Number(process.env.BROWSER_PORT ?? 8091);
  const srv = await createBrowserServer({
    host: CONTAINER_LISTEN_HOST,
    port: Number.isFinite(port) && port > 0 ? port : 8091,
    token: process.env.BROWSER_SERVER_TOKEN ?? "",
    profilesRoot: process.env.BROWSER_PROFILES_ROOT ?? "/profiles",
    proxyUrl: process.env.BROWSER_PROXY ?? undefined,
    executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH ?? undefined,
  });
  console.log(
    `[browser-server] listening on ${CONTAINER_LISTEN_HOST}:${srv.port} (guard proxy: ${srv.guardProxyUrl})`,
  );

  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[browser-server] fatal:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
