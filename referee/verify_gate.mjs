import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeTargetResult, makeViolation } from "./kernel/contracts.mjs";
import { distillReport } from "./kernel/distiller.mjs";
import { isCleanBaselineHead, updateLastGreenRef } from "./kernel/guard.mjs";
import { runSlots } from "./kernel/scheduler.mjs";
import { appendMetric } from "./kernel/telemetry.mjs";
import { loadSlots } from "./slots/index.mjs";
import { runVerifyHarness } from "./verify_harness.mjs";

const DEFAULT_CI_VARS = ["CI", "GITHUB_ACTIONS"];

function isCiEnvironment(env, archConfig) {
  const extra = Array.isArray(archConfig?.ci_env_vars) ? archConfig.ci_env_vars : [];
  const vars = [...new Set([...DEFAULT_CI_VARS, ...extra])];
  return vars.some((k) => {
    const val = String(env?.[k] ?? "").trim();
    return val !== "" && val.toLowerCase() !== "false";
  });
}

function isInsideDir(child, parent) {
  const realChild = fs.existsSync(child) ? fs.realpathSync(child) : path.resolve(child);
  const realParent = fs.existsSync(parent) ? fs.realpathSync(parent) : path.resolve(parent);
  const rel = path.relative(realParent, realChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseArgs(argv) {
  let repoRoot = process.cwd();
  let hasFilter = false;
  let bootstrapBaseline = false;
  let baseRef;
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
    } else if (arg === "--base") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) throw new Error("--base requires a non-empty git ref");
      baseRef = val;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val || val.startsWith("-")) throw new Error("--base requires a non-empty git ref");
      baseRef = val;
    } else if (arg === "--filter" || arg.startsWith("--filter=")) {
      hasFilter = true;
      if (arg === "--filter" && argv[i + 1] && !argv[i + 1].startsWith("-")) i += 1;
    } else if (arg === "--bootstrap-baseline") {
      bootstrapBaseline = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repoRoot, hasFilter, bootstrapBaseline, baseRef };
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

function countSkipped(targets) {
  let total = 0;
  for (const t of targets) {
    total += Number(t.meta?.numPendingTests || 0) + Number(t.meta?.numTodoTests || 0);
  }
  return total;
}

export async function runVerifyGate({
  repoRoot,
  env = process.env,
  hasFilter = false,
  bootstrapBaseline = false,
  baseRef,
}) {
  if (hasFilter) {
    const v = makeViolation({
      ruleId: "gate-filter-forbidden",
      severity: "L0",
      message: "verify-gate does not allow --filter; run full gate verification",
      fixHint: "Remove --filter when running ./bin/verify-gate.",
    });
    const distilled = distillReport({
      command: "verify-gate",
      repoRoot,
      targets: [],
      violations: [v],
      durationMs: 0,
      overrideActive: false,
      authoritative: false,
    });
    return { ok: false, lines: distilled.lines, logPath: distilled.logPath };
  }

  const startedAt = performance.now();
  const refereeDir = import.meta.dirname;
  if (isInsideDir(repoRoot, refereeDir)) {
    return {
      ok: false,
      lines: [
        "[FAIL] verify-gate | targets=0 | l0=1 | 0ms | authoritative=false",
        `  - [L0 repo-root-inside-referee] repoRoot (${repoRoot}) must not be inside referee directory (${refereeDir})`,
      ],
      logPath: null,
      overrideActive: false,
      authoritative: false,
      durationMs: 0,
    };
  }

  const arch = loadArchConfig(repoRoot);
  if (arch.error) {
    let nestedError = null;
    try {
      const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (fs.realpathSync(repoRoot) !== fs.realpathSync(top)) {
        nestedError = makeViolation({
          ruleId: "repo-root-not-git-toplevel",
          severity: "L0",
          message: `repoRoot (${repoRoot}) does not match git toplevel (${top})`,
          fixHint: "Run referee from the git repository root.",
        });
      }
    } catch {
      // ignore
    }
    const v = nestedError || makeViolation({
      ruleId: "architecture-spec-invalid",
      severity: "L0",
      file: "spec/architecture.json",
      message: arch.error,
      fixHint: "Restore a valid spec/architecture.json object.",
    });
    const distilled = distillReport({
      command: "verify-gate",
      repoRoot,
      targets: [],
      violations: [v],
      durationMs: Math.round(performance.now() - startedAt),
      overrideActive: false,
      authoritative: false,
    });
    appendMetric(repoRoot, {
      command: "verify-gate",
      ok: false,
      durationMs: Math.round(performance.now() - startedAt),
      authoritative: false,
      overrideActive: false,
      stdoutLines: distilled.lines.length,
      skippedCount: 0,
      targets: [],
    });
    return { ok: false, lines: distilled.lines, logPath: distilled.logPath, durationMs: 0 };
  }

  const inCi = isCiEnvironment(env, arch.config);
  const overrideActive = !inCi && env.NODE_REFEREE_ALLOW_PROTECTED_EDIT === "1";

  let fastSlots;
  let gateSlots;
  try {
    fastSlots = loadSlots({ lane: "fast" });
    gateSlots = loadSlots({ lane: "gate" });
  } catch (err) {
    const v = makeViolation({
      ruleId: "slot-load-failed",
      severity: "L0",
      file: "referee/slots/index.mjs",
      message: `failed to load slots: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: "Fix syntax or import errors in referee/slots/.",
    });
    const distilled = distillReport({
      command: "verify-gate",
      repoRoot,
      targets: [],
      violations: [v],
      durationMs: Math.round(performance.now() - startedAt),
      overrideActive,
      authoritative: false,
    });
    return { ok: false, lines: distilled.lines, logPath: distilled.logPath, overrideActive, durationMs: 0 };
  }

  const sched = await runSlots({
    slots: [...fastSlots, ...gateSlots],
    lane: "gate",
    ctx: { repoRoot, archConfig: arch.config, env, bootstrapBaseline, baseRef },
    filterIds: [],
  });

  const targets = [...sched.targets];
  const violations = [];

  // Chain fast-meta harness check whenever verify-gate runs
  const harnessRes = await runVerifyHarness({ repoRoot, mode: "fast-meta", env, baseRef });
  if (!harnessRes.ok) {
    const failedGate = harnessRes.gates.find((g) => !g.ok);
    const msg = failedGate ? `${failedGate.id}: ${failedGate.detail}` : "fast-meta harness check failed";
    violations.push(
      makeViolation({
        ruleId: "harness-meta-failed",
        severity: "L0",
        message: msg,
        fixHint: "Run ./bin/verify-harness for details.",
      }),
    );
    targets.push(
      makeTargetResult({
        id: "harness_fast_meta",
        lane: "gate",
        ok: false,
        durationMs: 0,
        executed: true,
        firstErrorLine: msg,
        rawOutput: JSON.stringify(harnessRes.gates, null, 2),
      }),
    );
  } else {
    targets.push(
      makeTargetResult({
        id: "harness_fast_meta",
        lane: "gate",
        ok: true,
        durationMs: 0,
        executed: true,
        rawOutput: "fast-meta gates passed",
      }),
    );
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const distilled = distillReport({
    command: "verify-gate",
    repoRoot,
    targets,
    violations,
    durationMs,
    overrideActive,
    authoritative: true,
  });

  if (distilled.ok && !overrideActive) {
    try {
      if (await isCleanBaselineHead(repoRoot)) {
        await updateLastGreenRef(repoRoot);
      }
    } catch {
      // Non-fatal if repo cannot update ref (e.g. read-only).
    }
  }

  appendMetric(repoRoot, {
    command: "verify-gate",
    ok: distilled.ok,
    durationMs,
    authoritative: true,
    overrideActive,
    stdoutLines: distilled.lines.length,
    skippedCount: countSkipped(targets),
    targets: targets.map((t) => ({ id: t.id, ok: t.ok, durationMs: t.durationMs })),
  });

  return {
    ok: distilled.ok,
    lines: distilled.lines,
    logPath: distilled.logPath,
    overrideActive,
    durationMs,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `[VERIFY-GATE] ${err.message}\nUsage: ./bin/verify-gate [--repo-root <dir>] [--base <ref>] [--bootstrap-baseline]\n`,
    );
    process.exit(1);
  }
  const res = await runVerifyGate(args);
  process.stdout.write(`${res.lines.join("\n")}\n`);
  process.exit(res.ok ? 0 : 1);
}
