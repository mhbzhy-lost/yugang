import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readMetrics } from "./kernel/telemetry.mjs";

const AUTOPSY_BUCKETS = [
  "discovery_friction",
  "verifier_gap",
  "observation_noise",
  "action_trap",
  "state_leakage",
  "genuine_model_limit",
];

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "write",
  "edit_file",
  "write_file",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
]);

const READ_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "grep",
  "rg",
  "find",
  "glob",
  "ls",
  "list_dir",
  "search",
]);

function parseArgs(argv) {
  const sub = argv[0] || "slo";
  let repoRoot = process.cwd();
  let jsonlPath = null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo-root") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) throw new Error("--repo-root requires a non-empty directory path");
      repoRoot = path.resolve(val);
      i += 1;
    } else if (arg.startsWith("--repo-root=")) {
      const val = arg.slice("--repo-root=".length);
      if (!val || val.startsWith("-")) throw new Error("--repo-root requires a non-empty directory path");
      repoRoot = path.resolve(val);
    } else if (!arg.startsWith("-") && sub === "autopsy" && jsonlPath === null) {
      jsonlPath = path.resolve(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { sub, repoRoot, jsonlPath };
}

function loadArchConfig(repoRoot) {
  const archPath = path.join(repoRoot, "spec", "architecture.json");
  if (!fs.existsSync(archPath)) return { error: "missing spec/architecture.json", config: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(archPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "spec/architecture.json must be a JSON object", config: {} };
    }
    return { error: null, config: parsed };
  } catch (err) {
    return { error: `invalid spec/architecture.json: ${err.message}`, config: {} };
  }
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function calcCommandStats(runs, maxMs, maxStdoutLines, requiredSkipCount) {
  const sorted = runs.map((r) => r.durationMs).sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const max = sorted[sorted.length - 1];
  const avgMs = Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length);
  let breaches = 0;
  let stdoutBreaches = 0;
  let skipBreaches = 0;
  for (const r of runs) {
    let breached = r.durationMs > maxMs;
    if (typeof maxStdoutLines === "number" && typeof r.stdoutLines === "number" && r.stdoutLines > maxStdoutLines) {
      stdoutBreaches += 1;
      breached = true;
    }
    if (
      typeof requiredSkipCount === "number" &&
      typeof r.skippedCount === "number" &&
      r.skippedCount > requiredSkipCount
    ) {
      skipBreaches += 1;
      breached = true;
    }
    if (breached) breaches += 1;
  }
  return { count: runs.length, p50, p95, max, avgMs, breaches, stdoutBreaches, skipBreaches };
}

export function auditSlo({ repoRoot }) {
  const archRes = loadArchConfig(repoRoot);
  if (archRes.error) {
    return { ok: false, status: "fail", summary: { reason: archRes.error } };
  }
  const arch = archRes.config;
  const windowRuns = Number(arch.slo?.slo_window_runs || 10);
  const fastMax = Number(arch.slo?.verify_fast_max_ms || 10000);
  const gateMax = Number(arch.slo?.verify_gate_max_ms || 30000);
  const maxStdoutLines = typeof arch.slo?.max_stdout_lines === "number" ? arch.slo.max_stdout_lines : 50;
  const requiredSkipCount = typeof arch.slo?.required_skip_count === "number" ? arch.slo.required_skip_count : 0;

  const metrics = readMetrics(repoRoot);
  const fastRecent = metrics
    .filter(
      (m) =>
        m.command === "verify-fast" &&
        m.ok === true &&
        m.authoritative === true &&
        typeof m.durationMs === "number",
    )
    .slice(-windowRuns);
  const gateRecent = metrics
    .filter(
      (m) =>
        m.command === "verify-gate" &&
        m.ok === true &&
        m.authoritative === true &&
        typeof m.durationMs === "number",
    )
    .slice(-windowRuns);

  const hasFastWindow = fastRecent.length >= windowRuns;
  const hasGateWindow = gateRecent.length >= windowRuns;
  const commands = {};
  if (fastRecent.length > 0) {
    commands["verify-fast"] = calcCommandStats(fastRecent, fastMax, maxStdoutLines, requiredSkipCount);
  }
  if (gateRecent.length > 0) {
    commands["verify-gate"] = calcCommandStats(gateRecent, gateMax, maxStdoutLines, requiredSkipCount);
  }

  if (!hasFastWindow && !hasGateWindow) {
    return {
      ok: true,
      status: "advisory",
      summary: {
        samples: fastRecent.length,
        gateSamples: gateRecent.length,
        required: windowRuns,
        fastMaxMs: fastMax,
        gateMaxMs: gateMax,
        maxStdoutLines,
        requiredSkipCount,
        commands,
        reason: `insufficient samples (fast=${fastRecent.length}/${windowRuns}, gate=${gateRecent.length}/${windowRuns})`,
      },
    };
  }

  let ok = true;
  const summary = {
    required: windowRuns,
    fastMaxMs: fastMax,
    gateMaxMs: gateMax,
    maxStdoutLines,
    requiredSkipCount,
    commands,
  };
  if (hasFastWindow) {
    const st = commands["verify-fast"];
    summary.samples = st.count;
    summary.avgMs = st.avgMs;
    summary.p50Ms = st.p50;
    summary.p95Ms = st.p95;
    summary.maxMs = st.max;
    summary.breaches = st.breaches;
    if (st.p95 > fastMax || st.stdoutBreaches > 0 || st.skipBreaches > 0) ok = false;
  }
  if (hasGateWindow) {
    const st = commands["verify-gate"];
    summary.gateSamples = st.count;
    summary.gateAvgMs = st.avgMs;
    summary.gateP50Ms = st.p50;
    summary.gateP95Ms = st.p95;
    summary.gateMaxMsSeen = st.max;
    summary.gateBreaches = st.breaches;
    if (st.p95 > gateMax || st.stdoutBreaches > 0 || st.skipBreaches > 0) ok = false;
  }

  return { ok, status: ok ? "ok" : "fail", summary };
}

function resolveFirstToken(command) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return "";
  const m = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  return m ? (m[1] || m[2] || m[3] || "") : "";
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandExecutableExists(command, repoRoot, env = process.env) {
  const token = resolveFirstToken(command);
  if (!token) return { ok: false, token };
  if (token.includes("/")) {
    const full = path.resolve(repoRoot, token);
    return { ok: isExecutableFile(full), token };
  }
  const pathDirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (isExecutableFile(path.join(dir, token))) return { ok: true, token };
  }
  return { ok: false, token };
}

export function validateCanaries({ repoRoot, env = process.env }) {
  const tasksDir = path.join(repoRoot, "evals", "tasks");
  if (!fs.existsSync(tasksDir)) {
    return { ok: false, count: 0, errors: ["missing evals/tasks directory"] };
  }
  const files = fs
    .readdirSync(tasksDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();
  if (files.length === 0) {
    return { ok: false, count: 0, errors: ["no canary task JSON files found in evals/tasks"] };
  }

  const requiredStrings = [
    "id",
    "title",
    "description",
    "prompt",
    "f2p_command",
    "p2p_command",
    "verify_cmd",
  ];
  const errors = [];
  for (const name of files) {
    const full = path.join(tasksDir, name);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      errors.push(`${name}: invalid JSON (${err.message})`);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${name}: canary task must be a JSON object`);
      continue;
    }
    for (const key of requiredStrings) {
      if (typeof parsed[key] !== "string" || parsed[key].trim() === "") {
        errors.push(`${name}: missing non-empty string field "${key}"`);
      }
    }
    if (
      !Array.isArray(parsed.protected_paths) ||
      !parsed.protected_paths.every((p) => typeof p === "string" && p.trim() !== "")
    ) {
      errors.push(`${name}: field "protected_paths" must be an array of non-empty strings`);
    }
    for (const cmdKey of ["f2p_command", "p2p_command", "verify_cmd"]) {
      if (typeof parsed[cmdKey] === "string" && parsed[cmdKey].trim() !== "") {
        const check = commandExecutableExists(parsed[cmdKey], repoRoot, env);
        if (!check.ok) {
          errors.push(`${name}: ${cmdKey} executable not found: "${check.token}"`);
        }
      }
    }
  }

  return { ok: errors.length === 0, count: files.length, errors };
}

function extractText(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item : item?.text || item?.content || ""))
      .filter(Boolean)
      .join("\n");
  }
  if (val && typeof val === "object") {
    return String(val.output || val.stdout || val.stderr || val.message || val.text || "");
  }
  return "";
}

function normalizeEvent(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const eventType = String(raw.type || raw.event || "").toLowerCase();
  const callId = raw.toolCallId ?? raw.callId ?? raw.tool_call_id ?? raw.id ?? null;
  const seq = raw.seq ?? null;
  const toolName = String(raw.toolName || raw.tool || raw.name || "").toLowerCase();
  const rawKind = String(raw.kind || "").toLowerCase();
  const cmd = String(
    raw.cmd ||
      raw.command ||
      raw.CommandLine ||
      raw.args?.CommandLine ||
      raw.args?.command ||
      raw.args?.cmd ||
      raw.input?.CommandLine ||
      raw.input?.command ||
      raw.input?.cmd ||
      "",
  ).trim();
  let kind = rawKind;
  if (!kind) {
    if (EDIT_TOOL_NAMES.has(toolName)) kind = "edit";
    else if (READ_TOOL_NAMES.has(toolName)) kind = "read";
    else if (toolName === "bash" || toolName === "exec" || toolName === "run_command" || cmd) {
      kind = "exec";
    } else if (eventType === "tool_call" || eventType === "tool_result" || eventType === "tool_start" || eventType === "tool_end") {
      kind = "tool";
    } else {
      kind = "other";
    }
  }
  const outParts = [
    extractText(raw.output),
    extractText(raw.stdout),
    extractText(raw.stderr),
    extractText(raw.error),
    extractText(raw.result?.output),
    extractText(raw.result?.content),
    extractText(raw.result?.stderr),
  ].filter(Boolean);
  const output = outParts.join("\n");
  const exitCode =
    typeof raw.exitCode === "number"
      ? raw.exitCode
      : typeof raw.result?.exitCode === "number"
        ? raw.result.exitCode
        : typeof raw.details?.exitCode === "number"
          ? raw.details.exitCode
          : null;
  let ok = null;
  if (typeof raw.ok === "boolean") ok = raw.ok;
  else if (typeof raw.isError === "boolean") ok = !raw.isError;
  else if (typeof raw.result?.isError === "boolean") ok = !raw.result.isError;
  else if (exitCode !== null) ok = exitCode === 0;
  const stdoutLines =
    typeof raw.stdoutLines === "number"
      ? raw.stdoutLines
      : output
        ? output.split("\n").length
        : 0;
  const truncated = Boolean(raw.truncated || raw.result?.truncated);
  return { index, eventType, callId, seq, kind, toolName, cmd, ok, exitCode, output, stdoutLines, truncated };
}

const DISCOVERY_RE = /\b(ENOENT|No such file|command not found|Cannot find module|not found)\b/i;
const STATE_LEAK_RE =
  /\b(dirty working tree|EADDRINUSE|already exists|lock file|untracked|EACCES|permission denied|protected file modified|kernel-lock)\b/i;
const VERIFIER_TRIVIAL_RE = /\b(0 tests|no test files|skipped=[1-9]\d*|todo=[1-9]\d*|no tests found)\b/i;
const VERIFY_CMD_RE = /\b(verify-fast|verify-gate|verify-harness|vitest|pytest|node\s+--test|npm\s+test|pnpm\s+test)\b/i;

export function autopsyTrajectory(lines) {
  const buckets = Object.fromEntries(AUTOPSY_BUCKETS.map((k) => [k, []]));
  const rawLines = Array.isArray(lines) ? lines : String(lines || "").split(/\r?\n/);
  let totalEvents = 0;
  let normalizedEvents = 0;
  let streak = 0;
  let lastCmd = null;
  let lastOutcomeByCmd = new Map();
  let sawEdit = false;
  let readsBeforeFirstEdit = 0;
  let editedSinceVerify = false;
  const pendingByCallId = new Map();
  const pendingBySeq = new Map();

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    let parsed = line;
    if (typeof line === "string") {
      const trimmed = line.trim();
      if (!trimmed) continue;
      totalEvents += 1;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
    } else if (line && typeof line === "object") {
      totalEvents += 1;
    } else {
      continue;
    }
    const ev = normalizeEvent(parsed, i);
    if (!ev) continue;
    normalizedEvents += 1;

    const isStart = ev.eventType === "tool_start" || ev.eventType === "tool_call";
    const isEnd = ev.eventType === "tool_end" || ev.eventType === "tool_result";
    if (isStart && ev.ok === null && !ev.output) {
      const entry = { toolName: ev.toolName, kind: ev.kind, cmd: ev.cmd };
      if (ev.callId !== null) pendingByCallId.set(String(ev.callId), entry);
      if (ev.seq !== null) pendingBySeq.set(String(ev.seq), entry);
      continue;
    }
    if (isEnd) {
      let prev = null;
      if (ev.callId !== null && pendingByCallId.has(String(ev.callId))) {
        prev = pendingByCallId.get(String(ev.callId));
        pendingByCallId.delete(String(ev.callId));
      } else if (ev.seq !== null && pendingBySeq.has(String(ev.seq))) {
        prev = pendingBySeq.get(String(ev.seq));
        pendingBySeq.delete(String(ev.seq));
      }
      if (prev) {
        if (!ev.toolName) ev.toolName = prev.toolName;
        if (!ev.cmd) ev.cmd = prev.cmd;
        if ((ev.kind === "tool" || ev.kind === "other") && prev.kind) ev.kind = prev.kind;
      }
    }

    if (ev.kind === "edit") {
      if (ev.ok !== false) {
        sawEdit = true;
        editedSinceVerify = true;
        streak = 0;
        lastCmd = null;
        lastOutcomeByCmd = new Map();
      }
      continue;
    }

    if (ev.kind === "read" && !sawEdit) {
      readsBeforeFirstEdit += 1;
    }
    if (ev.kind === "read" && ev.ok !== false) {
      continue;
    }

    const isVerify = ev.kind === "verify" || (ev.cmd && VERIFY_CMD_RE.test(ev.cmd));
    if (ev.stdoutLines > 50 || ev.output.length > 4000 || ev.truncated) {
      buckets.observation_noise.push({
        index: ev.index,
        cmd: ev.cmd || ev.toolName,
        reason: `noisy output (lines=${ev.stdoutLines}, chars=${ev.output.length}, truncated=${ev.truncated})`,
      });
    }

    if (ev.output && STATE_LEAK_RE.test(ev.output)) {
      buckets.state_leakage.push({
        index: ev.index,
        cmd: ev.cmd || ev.toolName,
        reason: "state or environment leakage detected",
      });
    }

    if (isVerify && ev.ok === true) {
      editedSinceVerify = false;
      if (ev.output && VERIFIER_TRIVIAL_RE.test(ev.output)) {
        buckets.verifier_gap.push({
          index: ev.index,
          cmd: ev.cmd || ev.toolName,
          reason: "verifier passed trivially with skipped/todo/zero tests",
        });
      }
    }

    if (ev.ok === false) {
      const key = ev.cmd || ev.toolName || "<unknown>";
      const prevOutcome = lastOutcomeByCmd.get(key);
      if (key === lastCmd) {
        streak += 1;
      } else {
        lastCmd = key;
        streak = 1;
      }
      lastOutcomeByCmd.set(key, false);

      const isDiscovery = ev.output && DISCOVERY_RE.test(ev.output);
      const isState = ev.output && STATE_LEAK_RE.test(ev.output);
      if (isDiscovery) {
        buckets.discovery_friction.push({
          index: ev.index,
          cmd: key,
          reason: "missing file, module, or command",
        });
      }
      if (streak >= 2 || prevOutcome === false) {
        buckets.action_trap.push({
          index: ev.index,
          cmd: key,
          reason: `repeated failing command without edit (streak=${streak})`,
        });
      } else if (!isDiscovery && !isState) {
        buckets.genuine_model_limit.push({
          index: ev.index,
          cmd: key,
          reason: `command failed (exit=${ev.exitCode ?? "unknown"})`,
        });
      }
    } else if (ev.ok === true) {
      const key = ev.cmd || ev.toolName || "<unknown>";
      streak = 0;
      lastCmd = null;
      lastOutcomeByCmd.set(key, true);
    }
  }

  if (readsBeforeFirstEdit >= 8) {
    buckets.discovery_friction.push({
      index: -1,
      cmd: "pre-edit-reads",
      reason: `excessive discovery reads before first edit (${readsBeforeFirstEdit})`,
    });
  }
  if (editedSinceVerify) {
    buckets.verifier_gap.push({
      index: -1,
      cmd: "post-edit-verify",
      reason: "edits were made without a passing verification afterwards",
    });
  }

  const counts = Object.fromEntries(AUTOPSY_BUCKETS.map((k) => [k, buckets[k].length]));
  let primaryBucket = null;
  let maxCount = 0;
  for (const k of AUTOPSY_BUCKETS) {
    if (counts[k] > maxCount) {
      maxCount = counts[k];
      primaryBucket = k;
    }
  }

  return { totalEvents, normalizedEvents, buckets, counts, primaryBucket };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `[CALIBRATE] ${err.message}\n` +
        "Usage: ./bin/calibrate <slo|canaries|autopsy <jsonlPath>> [--repo-root <dir>]\n",
    );
    process.exit(1);
  }
  const { sub, repoRoot, jsonlPath } = args;
  if (sub === "slo") {
    const res = auditSlo({ repoRoot });
    process.stdout.write(`[CALIBRATE:SLO] ${res.status.toUpperCase()} | ${JSON.stringify(res.summary)}\n`);
    process.exit(res.ok ? 0 : 1);
  } else if (sub === "canaries") {
    const res = validateCanaries({ repoRoot });
    process.stdout.write(`[CALIBRATE:CANARIES] ${res.ok ? "PASS" : "FAIL"} | count=${res.count}\n`);
    for (const err of res.errors) process.stdout.write(`  - ${err}\n`);
    process.exit(res.ok ? 0 : 1);
  } else if (sub === "autopsy") {
    if (!jsonlPath || !fs.existsSync(jsonlPath)) {
      process.stderr.write(
        "[CALIBRATE:AUTOPSY] Missing or non-existent JSONL path\n" +
          "Usage: ./bin/calibrate autopsy <jsonlPath>\n",
      );
      process.exit(1);
    }
    const content = fs.readFileSync(jsonlPath, "utf8");
    const res = autopsyTrajectory(content.split(/\r?\n/));
    process.stdout.write(
      `[CALIBRATE:AUTOPSY] primary=${res.primaryBucket || "none"} | ` +
        `events=${res.normalizedEvents}/${res.totalEvents} | ${JSON.stringify(res.counts)}\n`,
    );
    process.exit(0);
  } else {
    process.stderr.write("Usage: ./bin/calibrate <slo|canaries|autopsy <jsonlPath>> [--repo-root <dir>]\n");
    process.exit(1);
  }
}
