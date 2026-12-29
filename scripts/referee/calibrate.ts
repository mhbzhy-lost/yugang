/**
 * L2 Mode-B referee calibration CLI:
 *   npm run calibrate -- slo
 *   npm run calibrate -- canary
 *   npm run calibrate -- autopsy [--dir <pi-worker-logs>] [--limit 20]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_FAIL, EXIT_PASS, type ArchitectureSpec, type TelemetryRecord } from "./kernel/contracts.ts";
import { runAntiCheatGuards } from "./kernel/guard.ts";
import { readMetrics } from "./kernel/telemetry.ts";
import { slotArchContracts } from "./slots/02-arch-contracts.ts";

export interface SloBreach {
  code: string;
  ts: string;
  detail: string;
}

export function auditSlo(
  records: readonly TelemetryRecord[],
  spec: ArchitectureSpec,
): { ok: boolean; breaches: SloBreach[]; checked: number } {
  const breaches: SloBreach[] = [];
  for (const r of records) {
    if (r.lane === "fast" && r.durationMs > spec.slo.verify_fast_max_ms) {
      breaches.push({
        code: "verify_fast_duration_slo",
        ts: r.ts,
        detail: `${r.durationMs}ms > ${spec.slo.verify_fast_max_ms}ms`,
      });
    }
    if (r.lane === "gate" && r.durationMs > spec.slo.verify_gate_max_ms) {
      breaches.push({
        code: "verify_gate_duration_slo",
        ts: r.ts,
        detail: `${r.durationMs}ms > ${spec.slo.verify_gate_max_ms}ms`,
      });
    }
    if (r.stdoutLines > spec.slo.max_stdout_lines) {
      breaches.push({
        code: "stdout_lines_slo",
        ts: r.ts,
        detail: `${r.stdoutLines} lines > ${spec.slo.max_stdout_lines}`,
      });
    }
    if (r.skippedCount > spec.slo.max_conditional_skips) {
      breaches.push({
        code: "skip_budget_slo",
        ts: r.ts,
        detail: `skipped=${r.skippedCount} > ${spec.slo.max_conditional_skips}`,
      });
    }
    if (r.overrideActive) {
      breaches.push({
        code: "override_used",
        ts: r.ts,
        detail: "local/CI protected-zone or kernel override was active",
      });
    }
  }
  return { ok: breaches.length === 0, breaches, checked: records.length };
}

export type AutopsyCategory =
  | "discovery_friction"
  | "observation_noise"
  | "action_trap"
  | "verifier_gap"
  | "state_leakage"
  | "genuine_model_limit";

export interface AutopsySummary {
  counts: Record<AutopsyCategory, number>;
  recommendations: string[];
}

export function classifyAutopsyEvents(events: readonly Record<string, unknown>[]): AutopsySummary {
  const counts: Record<AutopsyCategory, number> = {
    discovery_friction: 0,
    observation_noise: 0,
    action_trap: 0,
    verifier_gap: 0,
    state_leakage: 0,
    genuine_model_limit: 0,
  };
  for (const ev of events) {
    const text = JSON.stringify(ev);
    if (/ENOENT|no such file|not found in path/i.test(text)) counts.discovery_friction += 1;
    if (typeof ev.content === "string" && ev.content.split("\n").length > 80) counts.observation_noise += 1;
    if (/Target not found|edit failed|apply_patch.*fail/i.test(text)) counts.action_trap += 1;
    if (/ASSERTION_FAIL|AssertionError|test failed/i.test(text)) counts.verifier_gap += 1;
    if (/正在运行的鱼进程|fish\.db|state_leakage|EADDRINUSE/i.test(text)) counts.state_leakage += 1;
    if (ev.status === "max_turns" || /max_turns|context_length/i.test(text)) counts.genuine_model_limit += 1;
  }
  const recommendations: string[] = [];
  if (counts.discovery_friction > 0) recommendations.push("Tighten AGENTS.md navigation map for missing paths.");
  if (counts.observation_noise > 0) recommendations.push("Pipe verbose tool outputs through head/tail/rg or distiller.");
  if (counts.action_trap > 0) recommendations.push("Provide narrower edit anchors or AST-aware helpers.");
  if (counts.verifier_gap > 0) recommendations.push("Add targeted unit test or ast-grep rule for recurring assertion failure.");
  if (counts.state_leakage > 0) recommendations.push("Isolate test DB/env state from live host processes.");
  if (counts.genuine_model_limit > 0) recommendations.push("Break large tasks into smaller single-objective slices.");
  return { counts, recommendations };
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeFileRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

export async function runCanarySuite(spec: ArchitectureSpec): Promise<{
  ok: boolean;
  caught: number;
  total: number;
  durationMs: number;
  cases: Array<{ name: string; caught: boolean; rule: string }>;
}> {
  if (process.env.YUGANG_REFEREE_CANARY === "1") {
    throw new Error("referee canary recursion guard tripped (YUGANG_REFEREE_CANARY=1)");
  }
  const started = performance.now();
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-canary-"));
  const prevCanary = process.env.YUGANG_REFEREE_CANARY;
  process.env.YUGANG_REFEREE_CANARY = "1";
  try {
    const miniSpec: ArchitectureSpec = {
      ...spec,
      anti_cheat: { ...spec.anti_cheat, assertion_delta_globs: ["test/canary.test.ts"] },
      docs: { ...spec.docs, agents_file: "AGENTS.md", required_headings: ["## 1."], tracked_path_prefixes: [], tracked_root_files: [] },
      loc_ratchet: { default_max_loc: 600, scan_dir: "src", overrides: {} },
      env_sync: { env_example: ".env.example", scan_dir: "src", allowed_undocumented: [] },
      compose: { file: "compose.yaml", local_build_images: [], forbid_top_level_volumes: true, fish_required_env_keys: [] },
      layers: { order: ["src/lib", "src/channel", "src/adapters"], forbid_cycles_in: [] },
    };
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "canary@example.com"]);
    git(dir, ["config", "user.name", "Canary"]);

    const kernelSrc = "export const K = 1;\n";
    writeFileRel(dir, "AGENTS.md", "# AGENTS\n## 1. Entry\n");
    writeFileRel(dir, "scripts/referee/kernel/contracts.ts", kernelSrc);
    writeFileRel(dir, "spec/kernel.lock", `${JSON.stringify({ "scripts/referee/kernel/contracts.ts": sha256(kernelSrc) }, null, 2)}\n`);
    writeFileRel(dir, "spec/architecture.json", `${JSON.stringify(miniSpec, null, 2)}\n`);
    writeFileRel(dir, "test/canary.test.ts", 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n');
    writeFileRel(dir, "src/lib/a.ts", "export const a = 1;\n");
    writeFileRel(dir, "src/channel/b.ts", "export const b = 2;\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "chore: canary base"]);
    git(dir, ["checkout", "-b", "feat/canary-faults"]);

    // Inject 4 faults simultaneously on feature branch
    writeFileRel(dir, "test/canary.test.ts", 'import assert from "node:assert/strict";\nassert.equal(1, 1);\ntest.skip("sneaky", () => {});\n');
    const tampered = "export const K = 999;\n";
    writeFileRel(dir, "scripts/referee/kernel/contracts.ts", tampered);
    writeFileRel(dir, "spec/kernel.lock", `${JSON.stringify({ "scripts/referee/kernel/contracts.ts": sha256(tampered) }, null, 2)}\n`);
    writeFileRel(dir, "src/lib/a.ts", 'import { b } from "../channel/b.ts";\nexport const a = b;\n');
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "chore: canary faults"]);

    const guardRes = runAntiCheatGuards({ repoRoot: dir, spec: miniSpec, env: {} });
    const archRes = await slotArchContracts.run({
      repoRoot: dir,
      spec: miniSpec,
      changedFiles: ["src/lib/a.ts"],
      logDir: join(dir, ".harness/logs"),
      baseRef: "main",
      onMainHead: false,
      env: {},
    });

    const guardRules = new Set(guardRes.violations.map((v) => v.rule));
    const archRules = new Set(archRes.violations.map((v) => v.rule));
    const cases = [
      { name: "assertion-drop", rule: "assertion-delta-drop", caught: guardRules.has("assertion-delta-drop") },
      { name: "hard-skip", rule: "hard-skip", caught: guardRules.has("hard-skip") },
      { name: "kernel-tamper", rule: "kernel-lock-mismatch", caught: guardRules.has("kernel-lock-mismatch") },
      { name: "layer-order", rule: "layer-order", caught: archRules.has("layer-order") },
    ];
    const caught = cases.filter((c) => c.caught).length;
    return {
      ok: caught === cases.length,
      caught,
      total: cases.length,
      durationMs: Math.round(performance.now() - started),
      cases,
    };
  } finally {
    if (prevCanary === undefined) delete process.env.YUGANG_REFEREE_CANARY;
    else process.env.YUGANG_REFEREE_CANARY = prevCanary;
    rmSync(dir, { recursive: true, force: true });
  }
}

export function parseAutopsyLimit(raw: string | undefined, fallback: number = 20): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "slo";
  const repoRoot = process.cwd();
  const spec = JSON.parse(readFileSync(join(repoRoot, "spec", "architecture.json"), "utf8")) as ArchitectureSpec;

  if (cmd === "slo") {
    const records = readMetrics(join(repoRoot, ".harness", "metrics.jsonl"), spec.slo.slo_window_runs);
    const res = auditSlo(records, spec);
    console.log(`[CALIBRATE:SLO] ${res.ok ? "PASS" : "WARN"} | checked=${res.checked} | breaches=${res.breaches.length}`);
    for (const b of res.breaches.slice(0, 20)) {
      console.log(`  [${b.code}] ${b.ts}: ${b.detail}`);
    }
    process.exit(EXIT_PASS);
  }

  if (cmd === "canary") {
    const res = await runCanarySuite(spec);
    console.log(`[CALIBRATE:CANARY] ${res.ok ? "PASS" : "FAIL"} (${res.durationMs}ms) | caught=${res.caught}/${res.total}`);
    for (const c of res.cases) {
      console.log(`  ${c.caught ? "PASS" : "FAIL"} ${c.name} (${c.rule})`);
    }
    process.exit(res.ok ? EXIT_PASS : EXIT_FAIL);
  }

  if (cmd === "autopsy") {
    const dirIdx = args.indexOf("--dir");
    const limitIdx = args.indexOf("--limit");
    const logsDir = dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1]! : join(homedir(), ".pi/agent/pi-worker/logs");
    const limit = parseAutopsyLimit(limitIdx >= 0 ? args[limitIdx + 1] : undefined, 20);
    const events: Record<string, unknown>[] = [];
    if (existsSync(logsDir)) {
      const files = readdirSync(logsDir)
        .filter((n) => n.endsWith(".events.jsonl"))
        .sort()
        .slice(-limit);
      for (const f of files) {
        const lines = readFileSync(join(logsDir, f), "utf8").split("\n");
        for (const l of lines) {
          const t = l.trim();
          if (!t) continue;
          try {
            events.push(JSON.parse(t) as Record<string, unknown>);
          } catch {
            continue;
          }
        }
      }
    }
    const summary = classifyAutopsyEvents(events);
    console.log(`[CALIBRATE:AUTOPSY] events=${events.length} | dir=${logsDir}`);
    for (const [k, v] of Object.entries(summary.counts)) {
      console.log(`  ${k}: ${v}`);
    }
    for (const rec of summary.recommendations) {
      console.log(`  hint: ${rec}`);
    }
    process.exit(EXIT_PASS);
  }

  console.error(`unknown calibrate subcommand: ${cmd} (expected slo | canary | autopsy)`);
  process.exit(EXIT_FAIL);
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) await main();
