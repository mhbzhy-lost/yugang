import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PORT = 8090;
export const DEFAULT_SANDBOX_ROOT = "/sandbox";
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 16_384;
export const DEFAULT_MAX_READ_BYTES = 32_768;
export const DEFAULT_MAX_SCRIPT_BYTES = 32_768;
export const DEFAULT_MAX_CONCURRENT = 2;
export const DEFAULT_MAX_GREP_MATCHES = 200;
export const DEFAULT_MAX_FILES = 8;
export const MAX_GREP_PATTERN_LEN = 256;
export const GREP_FILE_TIMEOUT_MS = 250;
export const GREP_TOTAL_TIMEOUT_MS = 2_000;

export const ALLOWED_TOOLS = Object.freeze([
  "python3",
  "bc",
  "jq",
  "awk",
  "sed",
  "sort",
  "uniq",
  "wc",
  "tr",
  "cut",
  "head",
  "tail",
  "cat",
  "printf",
  "ls",
]);

const ALLOWED_COMMAND_SET = new Set([...ALLOWED_TOOLS, "sleep"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function extractFirstCommandWord(segment) {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (ENV_ASSIGN_RE.test(tok)) continue;
    return tok.replace(/^["']|["']$/g, "");
  }
  return "";
}

function assertAllowedCommand(command) {
  const segments = command.split(/&&|\|\||[;|\n]/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const head = extractFirstCommandWord(trimmed);
    if (!head) continue;
    const base = path.posix.basename(head);
    if (!ALLOWED_COMMAND_SET.has(base)) {
      throw new HttpError(403, "command_not_allowed", `command not in ALLOWED_TOOLS: ${base}`);
    }
  }
}

function isPotentiallyUnsafeRegex(pattern) {
  // Reject classic catastrophic backtracking shapes like (a+)+, (a*)*, ([a-z]+)+
  return /\([^)]*[+*][^)]*\)[+*]/.test(pattern);
}

const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearer(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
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
        fail(new HttpError(413, "payload_too_large", "request body exceeds limit"));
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
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          reject(new HttpError(400, "bad_request", "JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "bad_json", "invalid JSON payload"));
      }
    });

    req.on("error", (err) => fail(err));
  });
}

function isInsideRoot(rootReal, candidate) {
  if (candidate === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidate.startsWith(prefix);
}

function hasMemeInboxSegment(p) {
  return p.split(/[\\/]+/).some((seg) => seg.toLowerCase() === "meme-inbox");
}

function validateRelativeSegments(rawPath, { allowEmpty = false } = {}) {
  if (typeof rawPath !== "string") {
    throw new HttpError(400, "bad_request", "path must be a string");
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    if (allowEmpty) return "";
    throw new HttpError(400, "bad_request", "path cannot be empty");
  }
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new HttpError(400, "bad_request", "path contains illegal characters");
  }
  if (trimmed.startsWith("/") || DRIVE_LETTER_RE.test(trimmed) || URL_SCHEME_RE.test(trimmed)) {
    throw new HttpError(400, "bad_request", "absolute or scheme paths are forbidden");
  }
  const parts = trimmed.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new HttpError(400, "bad_request", "path contains illegal segment");
  }
  if (parts.some((seg) => seg.toLowerCase() === "meme-inbox")) {
    throw new HttpError(403, "meme_inbox_forbidden", "access to meme-inbox is forbidden");
  }
  return parts.join("/");
}

async function resolveSafeTarget(rootReal, rawRelPath, { allowRoot = false } = {}) {
  const normalized = validateRelativeSegments(rawRelPath, { allowEmpty: allowRoot });
  if (!normalized) {
    return { absPath: rootReal, relPath: "" };
  }
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new HttpError(400, "bad_request", "path escapes sandbox root");
  }

  let stat = null;
  try {
    stat = await fsp.lstat(candidate);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (stat) {
    const real = await fsp.realpath(candidate);
    if (!isInsideRoot(rootReal, real)) {
      throw new HttpError(403, "symlink_escape", "symlink escapes sandbox root");
    }
    if (hasMemeInboxSegment(real)) {
      throw new HttpError(403, "meme_inbox_forbidden", "access to meme-inbox is forbidden");
    }
    return { absPath: real, relPath: normalized };
  }

  // Target does not exist yet: verify nearest existing ancestor is inside rootReal
  let cursor = path.dirname(candidate);
  while (true) {
    try {
      const realAncestor = await fsp.realpath(cursor);
      if (!isInsideRoot(rootReal, realAncestor)) {
        throw new HttpError(403, "symlink_escape", "parent symlink escapes sandbox root");
      }
      if (hasMemeInboxSegment(realAncestor)) {
        throw new HttpError(403, "meme_inbox_forbidden", "access to meme-inbox is forbidden");
      }
      const suffix = path.relative(cursor, candidate);
      return { absPath: path.resolve(realAncestor, suffix), relPath: normalized };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err?.code !== "ENOENT") throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new HttpError(400, "bad_request", "invalid sandbox path");
      }
      cursor = parent;
    }
  }
}

function truncateUtf8(buf, maxBytes) {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function isPlainPathArg(body) {
  return typeof body.path === "string" ? body.path : "";
}

function resolveDefaultShell() {
  if (fs.existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

export function createSandboxServer(opts = {}) {
  const rawRoot = opts.sandboxRoot ?? process.env.SANDBOX_WORK_ROOT ?? process.env.SANDBOX_ROOT ?? DEFAULT_SANDBOX_ROOT;
  const token = opts.token ?? process.env.SANDBOX_TOKEN ?? "";
  const defaultTimeoutMs = Math.max(100, Number(opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxTimeoutMs = Math.max(defaultTimeoutMs, Number(opts.maxTimeoutMs ?? MAX_TIMEOUT_MS));
  const maxOutputBytes = Math.max(256, Number(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));
  const maxReadBytes = Math.max(256, Number(opts.maxReadBytes ?? DEFAULT_MAX_READ_BYTES));
  const maxScriptBytes = Math.max(256, Number(opts.maxScriptBytes ?? DEFAULT_MAX_SCRIPT_BYTES));
  const maxConcurrent = Math.max(1, Number(opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
  const maxBodyBytes = Math.max(64, Number(opts.maxBodyBytes ?? Math.max(maxScriptBytes * 2, 131_072)));
  const maxGrepMatches = Math.max(1, Number(opts.maxGrepMatches ?? DEFAULT_MAX_GREP_MATCHES));
  const shellBin = opts.shell ?? resolveDefaultShell();

  const limits = {
    defaultTimeoutMs,
    maxTimeoutMs,
    maxOutputBytes,
    maxReadBytes,
    maxScriptBytes,
    maxConcurrent,
    maxBodyBytes,
  };

  let inFlightBash = 0;

  async function ensureRootReal() {
    await fsp.mkdir(rawRoot, { recursive: true });
    return fsp.realpath(rawRoot);
  }

  async function resolveWorkDir(rootReal, scopeDir) {
    if (scopeDir === undefined || scopeDir === null || scopeDir === "") {
      return rootReal;
    }
    const target = await resolveSafeTarget(rootReal, scopeDir);
    await fsp.mkdir(target.absPath, { recursive: true });
    const real = await fsp.realpath(target.absPath);
    if (!isInsideRoot(rootReal, real)) {
      throw new HttpError(403, "symlink_escape", "scopeDir escapes sandbox root");
    }
    return real;
  }

  async function handleRead(workDir, body) {
    const target = await resolveSafeTarget(workDir, isPlainPathArg(body));
    const fh = await fsp.open(target.absPath, "r");
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) {
        throw new HttpError(400, "bad_request", "target is not a regular file");
      }
      const hasRange = body.startLine !== undefined || body.endLine !== undefined;
      if (hasRange) {
        const startLine = Number.isInteger(body.startLine) && body.startLine >= 1 ? body.startLine : 1;
        const requestedEnd =
          Number.isInteger(body.endLine) && body.endLine >= startLine ? body.endLine : Number.POSITIVE_INFINITY;
        const maxScanBytes = Math.min(stat.size, 8 * 1024 * 1024);
        const fullBuf = Buffer.allocUnsafe(maxScanBytes);
        const { bytesRead } = await fh.read(fullBuf, 0, maxScanBytes, 0);
        const allLines = fullBuf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
        const totalLines = allLines.length;
        const endLine = Math.min(totalLines, requestedEnd);
        const sliceText = startLine <= totalLines ? allLines.slice(startLine - 1, endLine).join("\n") : "";
        const truncatedOut = truncateUtf8(Buffer.from(sliceText, "utf8"), maxReadBytes);
        return {
          path: target.relPath,
          content: truncatedOut.text,
          totalLines,
          startLine,
          endLine: Math.max(startLine, endLine),
          truncated: truncatedOut.truncated || stat.size > maxScanBytes,
        };
      }
      const readLen = Math.min(stat.size, maxReadBytes);
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      const truncatedOut = truncateUtf8(buf.subarray(0, bytesRead), maxReadBytes);
      const totalLines = truncatedOut.text.split(/\r?\n/).length;
      return {
        path: target.relPath,
        content: truncatedOut.text,
        totalLines,
        startLine: 1,
        endLine: totalLines,
        truncated: stat.size > maxReadBytes || truncatedOut.truncated,
      };
    } finally {
      await fh.close();
    }
  }

  async function handleWrite(workDir, body) {
    if (typeof body.content !== "string") {
      throw new HttpError(400, "bad_request", "content must be a string");
    }
    const target = await resolveSafeTarget(workDir, isPlainPathArg(body));
    await fsp.mkdir(path.dirname(target.absPath), { recursive: true });
    // Re-check parent realpath after mkdir to guard against symlink race
    const parentReal = await fsp.realpath(path.dirname(target.absPath));
    if (!isInsideRoot(workDir, parentReal)) {
      throw new HttpError(403, "symlink_escape", "parent escapes sandbox root");
    }
    const finalPath = path.join(parentReal, path.basename(target.absPath));
    const buf = Buffer.from(body.content, "utf8");
    await fsp.writeFile(finalPath, buf);
    return { path: target.relPath, bytes: buf.byteLength };
  }

  async function handleEdit(workDir, body) {
    const oldText = typeof body.oldText === "string" ? body.oldText : body.target;
    const newText = typeof body.newText === "string" ? body.newText : body.replacement;
    if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string") {
      throw new HttpError(400, "bad_request", "oldText/target (non-empty) and newText/replacement are required");
    }
    const target = await resolveSafeTarget(workDir, isPlainPathArg(body));
    const original = await fsp.readFile(target.absPath, "utf8");
    let updated = original;
    let replacements = 0;
    if (body.replaceAll === true) {
      const parts = original.split(oldText);
      replacements = parts.length - 1;
      if (replacements > 0) updated = parts.join(newText);
    } else {
      const idx = original.indexOf(oldText);
      if (idx >= 0) {
        replacements = 1;
        updated = original.slice(0, idx) + newText + original.slice(idx + oldText.length);
      }
    }
    const buf = Buffer.from(updated, "utf8");
    if (replacements > 0) {
      await fsp.writeFile(target.absPath, buf);
    }
    return {
      path: target.relPath,
      changed: replacements > 0,
      replacements,
      bytes: buf.byteLength,
    };
  }

  async function handleGrep(workDir, body, structured = false) {
    const pattern = body.pattern;
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new HttpError(400, "bad_request", "pattern must be a non-empty string");
    }
    if (pattern.length > MAX_GREP_PATTERN_LEN) {
      throw new HttpError(400, "bad_request", `pattern exceeds ${MAX_GREP_PATTERN_LEN} chars`);
    }
    let matcher;
    if (body.isRegex === true) {
      if (isPotentiallyUnsafeRegex(pattern)) {
        throw new HttpError(400, "bad_request", "regex pattern rejected (possible ReDoS)");
      }
      try {
        const re = new RegExp(pattern);
        matcher = (line) => re.test(line);
      } catch {
        throw new HttpError(400, "bad_request", "invalid regex pattern");
      }
    } else {
      matcher = (line) => line.includes(pattern);
    }
    const relDir = typeof body.dir === "string" ? body.dir : typeof body.path === "string" ? body.path : "";
    const startTarget = await resolveSafeTarget(workDir, relDir, { allowRoot: true });
    const limit = Math.min(
      maxGrepMatches,
      Number.isInteger(body.maxMatches) && body.maxMatches > 0 ? body.maxMatches : maxGrepMatches,
    );

    const matches = [];
    let truncated = false;
    const totalDeadline = Date.now() + GREP_TOTAL_TIMEOUT_MS;

    async function scanFile(full) {
      const stat = await fsp.stat(full);
      if (stat.size > maxReadBytes * 4) return;
      const content = await fsp.readFile(full, "utf8");
      const lines = content.split(/\r?\n/);
      const rel = path.relative(workDir, full).split(path.sep).join("/");
      const fileDeadline = Math.min(totalDeadline, Date.now() + GREP_FILE_TIMEOUT_MS);
      for (let i = 0; i < lines.length; i += 1) {
        if ((i & 31) === 0 && Date.now() > fileDeadline) {
          truncated = true;
          return;
        }
        if (matcher(lines[i])) {
          matches.push(
            structured
              ? { path: rel, line: i + 1, text: lines[i].slice(0, 500) }
              : `${rel}:${i + 1}:${lines[i].slice(0, 500)}`,
          );
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
        }
      }
    }

    async function walk(currentDir) {
      if (truncated || Date.now() > totalDeadline) {
        truncated = truncated || Date.now() > totalDeadline;
        return;
      }
      const entries = await fsp.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (truncated || Date.now() > totalDeadline) {
          truncated = true;
          return;
        }
        if (entry.name.toLowerCase() === "meme-inbox") continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(currentDir, entry.name);
        if (!isInsideRoot(workDir, full)) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          await scanFile(full);
        }
      }
    }

    const startStat = await fsp.stat(startTarget.absPath);
    if (startStat.isFile()) {
      await scanFile(startTarget.absPath);
    } else {
      await walk(startTarget.absPath);
    }

    return { matches, truncated };
  }

  async function handleBash(workDir, body, req, res) {
    const command = body.command;
    if (typeof command !== "string" || command.trim().length === 0) {
      throw new HttpError(400, "bad_request", "command must be a non-empty string");
    }
    if (Buffer.byteLength(command, "utf8") > maxScriptBytes) {
      throw new HttpError(413, "payload_too_large", "command exceeds maxScriptBytes");
    }
    assertAllowedCommand(command);
    if (Array.isArray(body.files) && body.files.length > DEFAULT_MAX_FILES) {
      throw new HttpError(400, "too_many_files", `files exceeds limit (${DEFAULT_MAX_FILES})`);
    }
    if (inFlightBash >= maxConcurrent) {
      throw new HttpError(429, "sandbox_busy", "sandbox concurrency limit reached");
    }

    const requestedTimeout = Number(body.timeoutMs ?? defaultTimeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.min(maxTimeoutMs, Math.max(100, Math.floor(requestedTimeout)))
      : defaultTimeoutMs;

    inFlightBash += 1;
    const startedAt = Date.now();
    try {
      if (Array.isArray(body.files)) {
        for (const file of body.files) {
          if (
            typeof file !== "object" ||
            file === null ||
            typeof file.name !== "string" ||
            typeof file.content !== "string"
          ) {
            throw new HttpError(400, "bad_request", "invalid files entry");
          }
          await handleWrite(workDir, { path: file.name, content: file.content });
        }
      }

      return await new Promise((resolve, reject) => {
        const child = spawn(shellBin, ["-c", command], {
          cwd: workDir,
          detached: true,
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: workDir,
            LANG: "C.UTF-8",
            TZ: "Asia/Shanghai",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });

        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        let timedOut = false;
        let finished = false;

        const killChild = () => {
          if (finished) return;
          if (typeof child.pid === "number" && child.pid > 0) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              try {
                if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);

        const onClientClose = () => {
          if (!res.writableEnded) {
            killChild();
          }
        };
        res.on("close", onClientClose);
        req.on("aborted", onClientClose);

        child.stdout.on("data", (chunk) => {
          if (stdoutBytes < maxOutputBytes) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.byteLength;
            if (stdoutBytes > maxOutputBytes) truncated = true;
          } else {
            truncated = true;
          }
        });

        child.stderr.on("data", (chunk) => {
          if (stderrBytes < maxOutputBytes) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.byteLength;
            if (stderrBytes > maxOutputBytes) truncated = true;
          } else {
            truncated = true;
          }
        });

        child.on("error", (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          res.off("close", onClientClose);
          req.off("aborted", onClientClose);
          reject(err);
        });

        child.on("close", (code, signal) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          res.off("close", onClientClose);
          req.off("aborted", onClientClose);
          const out = truncateUtf8(Buffer.concat(stdoutChunks), maxOutputBytes);
          const err = truncateUtf8(Buffer.concat(stderrChunks), maxOutputBytes);
          resolve({
            exitCode: typeof code === "number" ? code : timedOut ? 124 : -1,
            signal: signal ?? null,
            timedOut,
            stdout: out.text,
            stderr: err.text,
            truncated: truncated || out.truncated || err.truncated,
            durationMs: Date.now() - startedAt,
            allowedTools: ALLOWED_TOOLS,
          });
        });
      });
    } finally {
      inFlightBash -= 1;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/health") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        sendJson(res, 200, { ok: true, tools: ALLOWED_TOOLS, limits });
        return;
      }

      if (!verifyBearer(req.headers.authorization, token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const validPostRoutes = new Set([
        "/exec",
        "/exec/read",
        "/exec/write",
        "/exec/edit",
        "/exec/grep",
        "/exec/bash",
        "/fs/read",
        "/fs/write",
        "/fs/edit",
        "/fs/grep",
      ]);

      if (!validPostRoutes.has(pathname)) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }

      const contentLength = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        res.shouldKeepAlive = false;
        sendJson(res, 413, { error: "payload_too_large", message: "request body exceeds limit" });
        res.on("finish", () => req.destroy());
        return;
      }

      const body = await readJsonBody(req, maxBodyBytes);
      const rootReal = await ensureRootReal();
      const workDir = await resolveWorkDir(rootReal, body.scopeDir);

      if (pathname === "/exec/read" || pathname === "/fs/read") {
        sendJson(res, 200, await handleRead(workDir, body));
        return;
      }
      if (pathname === "/exec/write" || pathname === "/fs/write") {
        sendJson(res, 200, await handleWrite(workDir, body));
        return;
      }
      if (pathname === "/exec/edit" || pathname === "/fs/edit") {
        sendJson(res, 200, await handleEdit(workDir, body));
        return;
      }
      if (pathname === "/exec/grep") {
        sendJson(res, 200, await handleGrep(workDir, body, false));
        return;
      }
      if (pathname === "/fs/grep") {
        sendJson(res, 200, await handleGrep(workDir, body, true));
        return;
      }
      if (pathname === "/exec/bash") {
        sendJson(res, 200, await handleBash(workDir, body, req, res));
        return;
      }

      // Unified POST /exec
      const op = typeof body.op === "string" ? body.op : typeof body.action === "string" ? body.action : "bash";
      switch (op) {
        case "read":
          sendJson(res, 200, await handleRead(workDir, body));
          return;
        case "write":
          sendJson(res, 200, await handleWrite(workDir, body));
          return;
        case "edit":
          sendJson(res, 200, await handleEdit(workDir, body));
          return;
        case "grep":
          sendJson(res, 200, await handleGrep(workDir, body, false));
          return;
        case "bash":
          sendJson(res, 200, await handleBash(workDir, body, req, res));
          return;
        default:
          throw new HttpError(400, "bad_request", `unsupported sandbox op: ${op}`);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 413) {
          res.shouldKeepAlive = false;
          sendJson(res, err.status, { error: err.code, message: err.message });
          res.on("finish", () => req.destroy());
          return;
        }
        sendJson(res, err.status, { error: err.code, message: err.message });
        return;
      }
      if (err?.code === "ENOENT") {
        sendJson(res, 404, { error: "not_found", message: "file not found" });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.SANDBOX_PORT ?? process.env.PORT ?? DEFAULT_PORT);
  const host = process.env.HOST ?? "0.0.0.0";
  const server = createSandboxServer();
  server.listen(port, host, () => {
    console.log(JSON.stringify({ service: "sandbox", event: "listening", host, port }));
  });
}
