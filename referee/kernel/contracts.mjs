import { spawn } from "node:child_process";

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export function makeViolation({ ruleId, severity = "L0", file, line, message, fixHint, reproCmd }) {
  const violation = {
    ruleId: String(ruleId),
    severity: severity === "L1" ? "L1" : "L0",
    message: String(message),
    fixHint: String(fixHint || "Inspect the reported location and fix the root cause."),
  };
  if (file !== undefined) violation.file = String(file);
  if (line !== undefined) violation.line = Number(line);
  if (reproCmd !== undefined) violation.reproCmd = String(reproCmd);
  return violation;
}

export function makeProbeResult({ id, status = "ok", detail = "", fixHint }) {
  const probe = {
    id: String(id),
    status: status === "fail" || status === "advisory" ? status : "ok",
    detail: String(detail),
  };
  if (fixHint !== undefined) probe.fixHint = String(fixHint);
  return probe;
}

export function makeTargetResult({
  id,
  lane = "fast",
  ok = false,
  durationMs = 0,
  executed = false,
  firstErrorLine,
  reproCmd,
  fixHint,
  rawOutput = "",
  violations = [],
  meta,
}) {
  const result = {
    id: String(id),
    lane: lane === "gate" ? "gate" : "fast",
    ok: Boolean(ok),
    durationMs: Number(durationMs),
    executed: Boolean(executed),
    rawOutput: String(rawOutput),
    violations: Array.isArray(violations) ? violations : [],
  };
  if (firstErrorLine !== undefined) result.firstErrorLine = String(firstErrorLine);
  if (reproCmd !== undefined) result.reproCmd = String(reproCmd);
  if (fixHint !== undefined) result.fixHint = String(fixHint);
  if (meta !== undefined) result.meta = meta;
  return result;
}

export function validateSlotManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["manifest must be an object"];
  }
  if (typeof manifest.id !== "string" || manifest.id.trim() === "") {
    errors.push("manifest.id must be a non-empty string");
  }
  if (manifest.lane !== "fast" && manifest.lane !== "gate") {
    errors.push(`manifest.lane must be "fast" or "gate" (got ${String(manifest.lane)})`);
  }
  if (typeof manifest.budgetMs !== "number" || !Number.isFinite(manifest.budgetMs) || manifest.budgetMs <= 0) {
    errors.push("manifest.budgetMs must be a positive number");
  }
  if (typeof manifest.description !== "string" || manifest.description.trim() === "") {
    errors.push("manifest.description must be a non-empty string");
  }
  if (typeof manifest.selftestFile !== "string" || manifest.selftestFile.trim() === "") {
    errors.push("manifest.selftestFile must be a non-empty string");
  }
  return errors;
}

function killProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

export function createExecTool() {
  return function execTool(cmd, args = [], opts = {}) {
    const cwd = opts.cwd || process.cwd();
    const env = opts.env || process.env;
    const timeoutMs = Number(opts.timeoutMs || 0);
    const maxBuffer = Number(opts.maxBuffer || DEFAULT_MAX_BUFFER);
    const externalSignal = opts.signal;

    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let outBytes = 0;
      let errBytes = 0;
      let timedOut = false;
      let settled = false;
      let timer = null;
      let killTimer = null;
      let child = null;

      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (child?.pid) killProcessGroup(child.pid, "SIGKILL");
        if (externalSignal && onAbort) {
          externalSignal.removeEventListener("abort", onAbort);
        }
        resolve({ exitCode, stdout, stderr, timedOut });
      };

      const abortChild = () => {
        if (timedOut || settled) return;
        timedOut = true;
        if (child?.pid) killProcessGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          if (child?.pid) killProcessGroup(child.pid, "SIGKILL");
        }, 250);
        if (typeof killTimer.unref === "function") killTimer.unref();
      };

      try {
        child = spawn(cmd, args, {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        stderr = err instanceof Error ? err.message : String(err);
        finish(127);
        return;
      }

      const onAbort = () => abortChild();
      if (externalSignal) {
        if (externalSignal.aborted) {
          abortChild();
        } else {
          externalSignal.addEventListener("abort", onAbort, { once: true });
        }
      }

      if (timeoutMs > 0) {
        timer = setTimeout(abortChild, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }

      if (child.stdout) {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          outBytes += Buffer.byteLength(chunk, "utf8");
          if (outBytes > maxBuffer) {
            const remain = Math.max(0, maxBuffer - (outBytes - Buffer.byteLength(chunk, "utf8")));
            stdout += chunk.slice(0, remain);
            abortChild();
          } else {
            stdout += chunk;
          }
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
          errBytes += Buffer.byteLength(chunk, "utf8");
          if (errBytes > maxBuffer) {
            const remain = Math.max(0, maxBuffer - (errBytes - Buffer.byteLength(chunk, "utf8")));
            stderr += chunk.slice(0, remain);
            abortChild();
          } else {
            stderr += chunk;
          }
        });
      }

      child.on("error", (err) => {
        stderr += err instanceof Error ? err.message : String(err);
        finish(err && err.code === "ENOENT" ? 127 : 1);
      });

      child.on("close", (code) => {
        finish(timedOut ? 124 : code === null ? 1 : code);
      });
    });
  };
}
