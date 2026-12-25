import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PORT = 9333;
export const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_RETIRED_RUN_IDS = 4096;
export const ACTION_TIMEOUT_MS = 25_000;
export const CLOSE_TIMEOUT_MS = 5_000;

export const ALLOWED_ACTIONS = Object.freeze([
  "navigate",
  "click",
  "type",
  "scroll",
  "wait",
  "tabs",
  "switch_tab",
  "snapshot",
  "read",
  "screenshot",
]);

const ACTION_SET = new Set(ALLOWED_ACTIONS);
const WAIT_LOAD_SET = new Set(["load", "domcontentloaded", "networkidle"]);
const RUN_ID_RE = /^[a-z0-9-]{8,64}$/;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearer(authHeader, expectedToken) {
  if (!expectedToken) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(Object.assign(new Error("body_too_large"), { status: 413, code: "body_too_large" }));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          reject(Object.assign(new Error("invalid_request"), { status: 400, code: "invalid_request" }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400, code: "invalid_json" }));
      }
    });

    req.on("error", (err) => fail(err));
  });
}

function validateActionRequest(body) {
  const { runId, action, step, params } = body;
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    return { ok: false, error: "invalid_run_id", message: "runId must match ^[a-z0-9-]{8,64}$" };
  }
  if (typeof action !== "string" || !ACTION_SET.has(action)) {
    return { ok: false, error: "unknown_action", message: `unsupported action: ${String(action)}` };
  }
  if (typeof step !== "number" || !Number.isInteger(step) || step < 0 || step > 1000) {
    return { ok: false, error: "invalid_step", message: "step must be an integer between 0 and 1000" };
  }
  if (params !== undefined && !isPlainObject(params)) {
    return { ok: false, error: "invalid_params", message: "params must be an object" };
  }
  const normalizedParams = params ? { ...params } : {};

  if (action === "read" && Object.hasOwn(normalizedParams, "url")) {
    return { ok: false, error: "read_url_forbidden", message: "read action forbids url parameter" };
  }
  if (
    (action === "click" || action === "type") &&
    !hasNonEmptyString(normalizedParams.ref) &&
    !hasNonEmptyString(normalizedParams.selector)
  ) {
    return { ok: false, error: "missing_target", message: `${action} requires ref or selector` };
  }
  if (action === "switch_tab") {
    const idx = normalizedParams.index;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
      return { ok: false, error: "invalid_tab_index", message: "switch_tab requires non-negative integer index" };
    }
  }
  if (action === "wait" && normalizedParams.load !== undefined) {
    if (typeof normalizedParams.load !== "string" || !WAIT_LOAD_SET.has(normalizedParams.load)) {
      return { ok: false, error: "invalid_wait_load", message: "wait.load must be load, domcontentloaded, or networkidle" };
    }
  }
  if (action === "navigate") {
    if (!hasNonEmptyString(normalizedParams.url)) {
      return { ok: false, error: "invalid_url", message: "navigate requires http/https url" };
    }
    try {
      const parsed = new URL(normalizedParams.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "invalid_url", message: "navigate url must be http or https" };
      }
    } catch {
      return { ok: false, error: "invalid_url", message: "navigate url is invalid" };
    }
  }

  return { ok: true, request: { runId, action, step, params: normalizedParams } };
}

function cleanStaleProfileLocks(profilesRoot) {
  try {
    if (!fs.existsSync(profilesRoot)) return;
    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      const direct = path.join(profilesRoot, lockName);
      if (fs.existsSync(direct)) fs.rmSync(direct, { force: true });
    }
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
        const p = path.join(profilesRoot, entry.name, lockName);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
    }
  } catch {
    // Best effort lock cleanup
  }
}

function createUnavailableDriver(reason) {
  const message =
    reason ??
    "browser driver is not configured: pass opts.driver or configure BROWSER_CDP_URL / agent-browser";
  return {
    async action() {
      throw new Error(message);
    },
    async close() {},
  };
}

function createCdpHttpDriver(cdpBaseUrl) {
  const base = cdpBaseUrl.replace(/\/+$/, "");
  return {
    async action({ action, params, signal }) {
      const res = await fetch(`${base}/session/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, params }),
        signal,
      });
      if (!res.ok) throw new Error(`CDP HTTP ${res.status}`);
      return await res.json();
    },
    async close(runId) {
      await fetch(`${base}/session/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      }).catch(() => {});
    },
  };
}

export function createBrowserServer(opts = {}) {
  const token = opts.token ?? process.env.BROWSER_SERVER_TOKEN ?? "";
  const maxBodyBytes = Math.max(64, Number(opts.maxBodyBytes ?? MAX_REQUEST_BYTES));
  const idleTimeoutMs = Math.max(20, Number(opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS));
  const maxRetiredRunIds = Math.max(1, Number(opts.maxRetiredRunIds ?? MAX_RETIRED_RUN_IDS));
  const actionTimeoutMs = Math.max(50, Number(opts.actionTimeoutMs ?? ACTION_TIMEOUT_MS));
  const cdpUrl = opts.cdpUrl ?? process.env.BROWSER_CDP_URL ?? "";
  const driver =
    opts.driver ??
    (cdpUrl ? createCdpHttpDriver(cdpUrl) : createUnavailableDriver());

  let activeRunId = null;
  let activeController = null;
  let closing = false;
  let idleTimer = null;
  const retiredRunIds = new Set();

  function markRetired(runId) {
    if (retiredRunIds.has(runId)) return;
    if (retiredRunIds.size >= maxRetiredRunIds) {
      const oldest = retiredRunIds.values().next().value;
      if (oldest !== undefined) retiredRunIds.delete(oldest);
    }
    retiredRunIds.add(runId);
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      const runToClose = activeRunId;
      if (!runToClose || closing) return;
      markRetired(runToClose);
      void closeRun(runToClose).catch(() => {});
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  async function closeRun(runId) {
    clearIdleTimer();
    markRetired(runId);
    closing = true;
    try {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
      if (typeof driver.close === "function") {
        await Promise.race([
          Promise.resolve(driver.close(runId)),
          new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref?.()),
        ]);
      }
    } finally {
      if (activeRunId === runId) {
        activeRunId = null;
      }
      closing = false;
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/health") {
      if (req.method !== "GET") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }
      sendJson(res, 200, { ok: true, engine: "agent-browser" });
      return;
    }

    if (
      pathname !== "/session/action" &&
      pathname !== "/session/abort" &&
      pathname !== "/session/close"
    ) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    if (!verifyBearer(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      res.shouldKeepAlive = false;
      sendJson(res, 413, { ok: false, error: "body_too_large" });
      res.on("finish", () => req.destroy());
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      if (err?.status === 413) {
        res.shouldKeepAlive = false;
        sendJson(res, 413, { ok: false, error: "body_too_large" });
        res.on("finish", () => req.destroy());
        return;
      }
      sendJson(res, 400, { ok: false, error: err?.code ?? "invalid_request" });
      return;
    }

    if (pathname === "/session/abort" || pathname === "/session/close") {
      const { runId } = body;
      if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
        sendJson(res, 400, { ok: false, error: "invalid_run_id" });
        return;
      }
      if (activeRunId !== null && activeRunId !== runId) {
        sendJson(res, 409, { ok: false, error: "busy", code: "busy" });
        return;
      }
      try {
        await closeRun(runId);
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 500, { ok: false, error: "close_failed" });
      }
      return;
    }

    // POST /session/action
    const validated = validateActionRequest(body);
    if (!validated.ok) {
      sendJson(res, 400, { ok: false, error: validated.error, message: validated.message });
      return;
    }

    const { runId, action, step, params } = validated.request;
    if (retiredRunIds.has(runId)) {
      sendJson(res, 409, { ok: false, error: "stale_run", code: "stale_run" });
      return;
    }
    if (closing || activeController !== null || (activeRunId !== null && activeRunId !== runId)) {
      sendJson(res, 409, { ok: false, error: "busy", code: "busy" });
      return;
    }

    activeRunId = runId;
    clearIdleTimer();

    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), actionTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const onDisconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onDisconnect);

    try {
      const result = await driver.action({
        runId,
        action,
        step,
        params,
        signal: controller.signal,
      });
      sendJson(res, 200, result && typeof result === "object" ? result : { ok: true });
    } catch {
      sendJson(res, 500, { ok: false, error: "action_failed" });
    } finally {
      clearTimeout(timer);
      res.off("close", onDisconnect);
      if (activeController === controller) activeController = null;
      if (activeRunId === runId && !closing) {
        scheduleIdleClose();
      }
    }
  });

  server.on("close", () => clearIdleTimer());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.BROWSER_SERVER_TOKEN ?? "";
  if (!token) {
    console.error("BROWSER_SERVER_TOKEN is required");
    process.exit(1);
  }
  const profilesRoot = process.env.BROWSER_PROFILES_ROOT ?? "/profiles";
  cleanStaleProfileLocks(profilesRoot);
  const port = Number(process.env.BROWSER_PORT ?? process.env.PORT ?? DEFAULT_PORT);
  const host = process.env.HOST ?? "0.0.0.0";
  const cdpUrl = process.env.BROWSER_CDP_URL ?? "";
  if (!cdpUrl) {
    console.warn(
      JSON.stringify({
        service: "browser",
        event: "driver_unconfigured",
        hint: "Set BROWSER_CDP_URL to enable live browser actions",
      }),
    );
  }
  const server = createBrowserServer({ token, ...(cdpUrl ? { cdpUrl } : {}) });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ service: "browser", event: "listening", host, port }));
  });
}
