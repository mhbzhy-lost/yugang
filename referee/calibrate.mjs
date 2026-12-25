import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readMetrics } from "./kernel/telemetry.mjs";

function parseArgs(argv) {
  const sub = argv[0] || "slo";
  let repoRoot = process.cwd();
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
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { sub, repoRoot };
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

function calcP95(runs) {
  const sorted = runs.map((r) => r.durationMs).sort((a, b) => a - b);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const p95Ms = sorted[p95Idx];
  const avgMs = Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length);
  return { p95Ms, avgMs };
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

  const metrics = readMetrics(repoRoot);
  const fastRecent = metrics
    .filter((m) => m.command === "verify-fast" && typeof m.durationMs === "number")
    .slice(-windowRuns);
  const gateRecent = metrics
    .filter((m) => m.command === "verify-gate" && typeof m.durationMs === "number")
    .slice(-windowRuns);

  const hasFastWindow = fastRecent.length >= windowRuns;
  const hasGateWindow = gateRecent.length >= windowRuns;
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
        reason: `insufficient samples (fast=${fastRecent.length}/${windowRuns}, gate=${gateRecent.length}/${windowRuns})`,
      },
    };
  }

  let ok = true;
  const summary = { required: windowRuns, fastMaxMs: fastMax, gateMaxMs: gateMax };
  if (hasFastWindow) {
    const stats = calcP95(fastRecent);
    summary.samples = fastRecent.length;
    summary.avgMs = stats.avgMs;
    summary.p95Ms = stats.p95Ms;
    if (stats.p95Ms > fastMax) ok = false;
  }
  if (hasGateWindow) {
    const stats = calcP95(gateRecent);
    summary.gateSamples = gateRecent.length;
    summary.gateAvgMs = stats.avgMs;
    summary.gateP95Ms = stats.p95Ms;
    if (stats.p95Ms > gateMax) ok = false;
  }

  return { ok, status: ok ? "ok" : "fail", summary };
}

export function validateCanaries({ repoRoot }) {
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
    for (const key of ["id", "title", "prompt", "verify_cmd"]) {
      if (typeof parsed[key] !== "string" || parsed[key].trim() === "") {
        errors.push(`${name}: missing non-empty string field "${key}"`);
      }
    }
  }

  return { ok: errors.length === 0, count: files.length, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[CALIBRATE] ${err.message}\nUsage: ./bin/calibrate <slo|canaries> [--repo-root <dir>]\n`);
    process.exit(1);
  }
  const { sub, repoRoot } = args;
  if (sub === "slo") {
    const res = auditSlo({ repoRoot });
    process.stdout.write(`[CALIBRATE:SLO] ${res.status.toUpperCase()} | ${JSON.stringify(res.summary)}\n`);
    process.exit(res.ok ? 0 : 1);
  } else if (sub === "canaries") {
    const res = validateCanaries({ repoRoot });
    process.stdout.write(`[CALIBRATE:CANARIES] ${res.ok ? "PASS" : "FAIL"} | count=${res.count}\n`);
    for (const err of res.errors) process.stdout.write(`  - ${err}\n`);
    process.exit(res.ok ? 0 : 1);
  } else {
    process.stderr.write("Usage: ./bin/calibrate <slo|canaries> [--repo-root <dir>]\n");
    process.exit(1);
  }
}
