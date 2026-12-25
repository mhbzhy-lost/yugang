import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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

async function loadSlotsForRepo(repoRoot, lane) {
  const targetIndex = path.join(repoRoot, "referee", "slots", "index.mjs");
  if (fs.existsSync(targetIndex)) {
    const mod = await import(`${pathToFileURL(targetIndex).href}?t=${Date.now()}`);
    if (typeof mod.loadSlots === "function") return mod.loadSlots({ lane });
    const all = Array.isArray(mod.ALL_SLOTS) ? mod.ALL_SLOTS : [];
    return lane ? all.filter((s) => s.manifest?.lane === lane) : all;
  }
  return loadSlots({ lane });
}

export async function runVerifyFast({ repoRoot, filterIds = [], env = process.env }) {
  const startedAt = performance.now();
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

  let slots;
  try {
    slots = await loadSlotsForRepo(repoRoot, "fast");
  } catch (err) {
    const v = makeViolation({
      ruleId: "slot-load-failed",
      severity: "L0",
      file: "referee/slots/index.mjs",
      message: `failed to load slots: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: "Fix syntax or import errors in referee/slots/.",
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
    return {
      ok: false,
      lines: distilled.lines,
      logPath: distilled.logPath,
      authoritative: false,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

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
