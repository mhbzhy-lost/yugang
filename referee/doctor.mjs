import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeProbeResult } from "./kernel/contracts.mjs";
import { loadSlots } from "./slots/index.mjs";

function parseArgs(argv) {
  let repoRoot = process.cwd();
  let json = false;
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
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repoRoot, json };
}

function loadArchConfig(repoRoot) {
  const archPath = path.join(repoRoot, "spec", "architecture.json");
  if (!fs.existsSync(archPath)) return { error: "missing spec/architecture.json", config: null };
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

export async function runDoctor({ repoRoot, json = false }) {
  const startedAt = performance.now();
  const probes = [];

  if (isInsideRefereeDir(repoRoot)) {
    probes.push(
      makeProbeResult({
        id: "repo_root_boundary",
        status: "fail",
        detail: `repoRoot (${repoRoot}) must not be inside the referee directory (${REFEREE_DIR})`,
        fixHint: "Pass the target repository root directory, not a path inside referee/.",
      }),
    );
    const durationMs = Math.round(performance.now() - startedAt);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, durationMs, probes }, null, 2)}\n`);
    }
    return { ok: false, durationMs, probes };
  }

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  probes.push(
    makeProbeResult({
      id: "node_version",
      status: nodeMajor >= 22 ? "ok" : "fail",
      detail: `v${process.versions.node}`,
      fixHint: nodeMajor >= 22 ? undefined : "Upgrade Node.js to >= 22.0.0.",
    }),
  );

  let gitOk = false;
  let gitDetail = "git not found";
  let hookProbe = makeProbeResult({
    id: "git_pre_commit_hook",
    status: "advisory",
    detail: "git unavailable",
  });
  try {
    gitDetail = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
    gitOk = true;
    try {
      const hookPathRaw = execFileSync("git", ["rev-parse", "--git-path", "hooks/pre-commit"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      const hookAbs = path.resolve(repoRoot, hookPathRaw);
      const exists = fs.existsSync(hookAbs);
      hookProbe = makeProbeResult({
        id: "git_pre_commit_hook",
        status: exists ? "ok" : "advisory",
        detail: exists ? hookAbs : "not installed (optional)",
      });
    } catch {
      hookProbe = makeProbeResult({
        id: "git_pre_commit_hook",
        status: "advisory",
        detail: "not a git repository",
      });
    }
  } catch {
    gitOk = false;
  }
  probes.push(
    makeProbeResult({
      id: "git_binary",
      status: gitOk ? "ok" : "fail",
      detail: gitDetail,
      fixHint: gitOk ? undefined : "Install git.",
    }),
  );

  const arch = loadArchConfig(repoRoot);
  probes.push(
    makeProbeResult({
      id: "architecture_spec",
      status: arch.error ? "fail" : "ok",
      detail: arch.error || "spec/architecture.json valid",
      fixHint: arch.error ? "Restore valid spec/architecture.json." : undefined,
    }),
  );

  const slots = loadSlots();

  const ctx = { repoRoot, archConfig: arch.config || {}, env: process.env };
  const slotProbes = await Promise.all(
    slots.map(async (slot) => {
      try {
        return await slot.probeEnvironment(ctx);
      } catch (err) {
        return makeProbeResult({
          id: slot.manifest.id,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );
  probes.push(...slotProbes, hookProbe);

  const ok = probes.every((p) => p.status !== "fail");
  const durationMs = Math.round(performance.now() - startedAt);
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok, durationMs, probes }, null, 2)}\n`);
  }
  return { ok, durationMs, probes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[DOCTOR] ${err.message}\nUsage: ./bin/doctor [--repo-root <dir>] [--json]\n`);
    process.exit(1);
  }
  const res = await runDoctor(args);
  if (!args.json) {
    process.stdout.write(`[DOCTOR] ${res.ok ? "PASS" : "FAIL"} | ${res.durationMs}ms | repo=${args.repoRoot}\n`);
    for (const p of res.probes) {
      const hint = p.fixHint ? ` | fix: ${p.fixHint}` : "";
      process.stdout.write(`  [${p.status.toUpperCase()}] ${p.id}: ${p.detail}${hint}\n`);
    }
  }
  process.exit(res.ok ? 0 : 1);
}
