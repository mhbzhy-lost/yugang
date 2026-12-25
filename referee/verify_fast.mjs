import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeViolation } from "./kernel/contracts.mjs";
import { distillReport } from "./kernel/distiller.mjs";
import { runSlots } from "./kernel/scheduler.mjs";
import { appendMetric } from "./kernel/telemetry.mjs";
import { loadSlots } from "./slots/index.mjs";

function parseArgs(argv) {
  let repoRoot = process.cwd();
  const filterIds = [];
  for (let i = 0; i < argv.length; i += 1) {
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
    } else if (arg === "--filter") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) throw new Error("--filter requires a non-empty slot id list");
      filterIds.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith("--filter=")) {
      const val = arg.slice("--filter=".length);
      if (!val) throw new Error("--filter requires a non-empty slot id list");
      filterIds.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repoRoot, filterIds };
}

function loadArchConfig(repoRoot) {
  const archPath = path.join(repoRoot, "spec", "architecture.json");
  if (!fs.existsSync(archPath)) {
    return { error: "missing spec/architecture.json", config: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(archPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "spec/architecture.json must be a JSON object", config: null };
    }
    return { error: null, config: parsed };
  } catch (err) {
    return { error: `invalid spec/architecture.json: ${err.message}`, config: null };
  }
}

const REFEREE_DIR = path.dirname(fileURLToPath(import.meta.url));

function isInsideRefereeDir(repoRoot) {
  const resolvedRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const resolvedRef = fs.existsSync(REFEREE_DIR) ? fs.realpathSync(REFEREE_DIR) : path.resolve(REFEREE_DIR);
  const rel = path.relative(resolvedRef, resolvedRoot);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function countSkipped(targets) {
  let total = 0;
  for (const t of targets) {
    total += Number(t.meta?.numPendingTests || 0) + Number(t.meta?.numTodoTests || 0);
  }
  return total;
}

export async function runVerifyFast({ repoRoot, filterIds = [], env = process.env }) {
  const startedAt = performance.now();
  if (isInsideRefereeDir(repoRoot)) {
    return {
      ok: false,
      lines: [
        "[FAIL] verify-fast | targets=0 | l0=1 | 0ms | authoritative=false",
        `  - [L0 repo-root-inside-referee] repoRoot (${repoRoot}) must not be inside referee directory (${REFEREE_DIR})`,
      ],
      logPath: null,
      overrideActive: false,
      authoritative: false,
      durationMs: 0,
    };
  }
  const arch = loadArchConfig(repoRoot);
  if (arch.error) {
    const v = makeViolation({
      ruleId: "architecture-spec-invalid",
      severity: "L0",
      file: "spec/architecture.json",
      message: arch.error,
      fixHint: "Restore a valid spec/architecture.json object.",
    });
    const distilled = distillReport({
      command: "verify-fast",
      repoRoot,
      targets: [],
      violations: [v],
      durationMs: Math.round(performance.now() - startedAt),
      overrideActive: false,
      authoritative: false,
    });
    appendMetric(repoRoot, {
      command: "verify-fast",
      ok: false,
      durationMs: Math.round(performance.now() - startedAt),
      authoritative: false,
      overrideActive: false,
      stdoutLines: distilled.lines.length,
      skippedCount: 0,
      targets: [],
    });
    return {
      ok: false,
      lines: distilled.lines,
      logPath: distilled.logPath,
      authoritative: false,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const slots = loadSlots({ lane: "fast" });

  const sched = await runSlots({
    slots,
    lane: "fast",
    ctx: { repoRoot, archConfig: arch.config, env },
    filterIds,
  });

  const distilled = distillReport({
    command: "verify-fast",
    repoRoot,
    targets: sched.targets,
    violations: [],
    durationMs: sched.durationMs,
    overrideActive: false,
    authoritative: sched.authoritative,
  });

  appendMetric(repoRoot, {
    command: "verify-fast",
    ok: distilled.ok,
    durationMs: sched.durationMs,
    authoritative: sched.authoritative,
    overrideActive: false,
    stdoutLines: distilled.lines.length,
    skippedCount: countSkipped(sched.targets),
    targets: sched.targets.map((t) => ({ id: t.id, ok: t.ok, durationMs: t.durationMs })),
  });

  return {
    ok: distilled.ok,
    lines: distilled.lines,
    logPath: distilled.logPath,
    authoritative: sched.authoritative,
    durationMs: sched.durationMs,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[VERIFY-FAST] ${err.message}\nUsage: ./bin/verify-fast [--repo-root <dir>] [--filter <id>]\n`);
    process.exit(1);
  }
  const res = await runVerifyFast(args);
  process.stdout.write(`${res.lines.join("\n")}\n`);
  process.exit(res.ok ? 0 : 1);
}
