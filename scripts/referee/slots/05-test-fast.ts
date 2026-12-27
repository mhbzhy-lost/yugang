/**
 * L3 slot 05: incremental fast test runner with 1-2 hop reverse dependency mapping.
 * Also exports shared TAP parser for both fast and gate slots.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import type { SlotContext, SlotResult, SlotRunner, TargetFailure } from "../kernel/contracts.ts";
import { writeRawLog } from "../kernel/distiller.ts";
import { parsePorcelainPaths, runGit } from "../kernel/guard.ts";
import { runProc } from "./proc.ts";

export interface TapSummary {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  cancelled: number;
  failures: TargetFailure[];
}

export function parseNodeTestTap(opts: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}): TapSummary {
  const numOf = (label: string): number => {
    const re = new RegExp(`^# ${label} (\\d+)\\s*$`, "m");
    const m = opts.stdout.match(re);
    return m ? Number(m[1]) : 0;
  };
  const passed = numOf("pass");
  const failed = numOf("fail");
  const skipped = numOf("skipped");
  const todo = numOf("todo");
  const cancelled = numOf("cancelled");

  const failures: TargetFailure[] = [];
  const lines = opts.stdout.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = line.match(/^\s*not ok \d+ - (.+)$/);
    if (!m) continue;
    const name = m[1]!.trim();
    let firstErrorLine = "test failed";
    for (let j = i + 1; j < Math.min(lines.length, i + 30); j += 1) {
      const sub = lines[j]!.trim();
      const errMatch = sub.match(/^error:\s*(.+)$/);
      if (errMatch) {
        const val = errMatch[1]!.trim();
        if (val === "|-" || val === "|") {
          const nextLine = (lines[j + 1] ?? "").trim();
          firstErrorLine = nextLine || "test failed";
        } else {
          firstErrorLine = val.replace(/^'|'$/g, "").trim();
        }
        break;
      }
      if (/^\s*(?:ok|not ok) \d+ - /.test(lines[j]!)) break;
    }
    failures.push({ name, firstErrorLine });
  }

  if (failures.length === 0) {
    if (opts.signal !== null) {
      failures.push({ name: "node:test process", firstErrorLine: `terminated by signal ${opts.signal}` });
    } else if (opts.exitCode !== 0) {
      const errLine = opts.stderr.trim().split("\n").find((l) => l.trim().length > 0) ?? `exit code ${opts.exitCode}`;
      failures.push({ name: "node:test process", firstErrorLine: errLine });
    } else if (passed + failed === 0) {
      failures.push({ name: "node:test process", firstErrorLine: "zero tests executed (empty or crashed test run)" });
    }
  }

  return { passed, failed, skipped, todo, cancelled, failures };
}

function normRel(p: string): string {
  return p.split(sep).join("/").replace(/^\.\//, "");
}

const IMPORT_REL_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)/g;

function extractRelativeImports(repoRoot: string, relFile: string): string[] {
  const abs = join(repoRoot, relFile);
  if (!existsSync(abs)) return [];
  const src = readFileSync(abs, "utf8");
  const out: string[] = [];
  IMPORT_REL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_REL_RE.exec(src)) !== null) {
    const spec = m[1] ?? m[2] ?? "";
    if (!spec) continue;
    let resolved = normRel(relative(repoRoot, normalize(resolve(dirname(abs), spec))));
    if (!existsSync(join(repoRoot, resolved)) && existsSync(join(repoRoot, `${resolved}.ts`))) {
      resolved = `${resolved}.ts`;
    }
    out.push(resolved);
  }
  return out;
}

export function selectFastTests(opts: {
  repoRoot: string;
  changedFiles: readonly string[];
  allTestFiles: readonly string[];
  coreContracts: readonly string[];
  /** Above this many changed files the 2-hop expansion is skipped (default 12); full regression stays with verify:gate. */
  maxHop2ChangedFiles?: number;
}): string[] {
  const selected = new Set<string>();
  const available = new Set(opts.allTestFiles);
  for (const c of opts.coreContracts) {
    if (available.has(c)) selected.add(c);
  }

  const changedSet = new Set(opts.changedFiles.map(normRel));
  if (changedSet.size > 0) {
    // 1-hop: direct test files changed or basename match
    for (const f of changedSet) {
      if (available.has(f)) selected.add(f);
      const base = basename(f, ".ts");
      if (base && base !== "index") {
        for (const t of opts.allTestFiles) {
          if (basename(t, ".test.ts") === base || basename(t, ".test.ts").includes(base)) {
            selected.add(t);
          }
        }
      }
      if (f.startsWith("src/adapters/qq/")) {
        for (const t of opts.allTestFiles) {
          if (t.includes("qq-adapter")) selected.add(t);
        }
      }
    }

    // 1-2 hop reverse dependency map from test/*.test.ts -> imported files
    const importCache = new Map<string, string[]>();
    const getImports = (file: string): string[] => {
      let cached = importCache.get(file);
      if (!cached) {
        cached = extractRelativeImports(opts.repoRoot, file);
        importCache.set(file, cached);
      }
      return cached;
    };

    for (const testFile of opts.allTestFiles) {
      if (selected.has(testFile)) continue;
      const hop1 = getImports(testFile);
      if (hop1.some((d) => changedSet.has(d))) {
        selected.add(testFile);
        continue;
      }
      for (const h1 of changedSet.size <= (opts.maxHop2ChangedFiles ?? 12) ? hop1 : []) {
        if (!h1.endsWith(".ts")) continue;
        const hop2 = getImports(h1);
        if (hop2.some((d) => changedSet.has(d))) {
          selected.add(testFile);
          break;
        }
      }
    }
  }

  const result = Array.from(selected).sort();
  if (result.length === 0 && opts.allTestFiles.length > 0) {
    return [opts.allTestFiles[0]!];
  }
  return result;
}

/** Uncommitted worktree paths (staged + unstaged + untracked), ignoring referee scratch output. */
export function listWorkspaceDirtyPaths(repoRoot: string): string[] {
  const status = runGit(repoRoot, ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]);
  return status === null ? [] : parsePorcelainPaths(status).filter((p) => !p.startsWith(".harness/")).sort();
}

/**
 * Default (no --branch): uncommitted worktree changes win over the whole-branch set, so late-stage
 * big branches do not degrade 05 into a near-full run. Clean worktree or explicit --branch => ctx.changedFiles.
 */
export function resolveFastTestChangedFiles(opts: {
  explicitBranch: boolean;
  dirtyPaths: readonly string[];
  branchChangedFiles: readonly string[];
}): readonly string[] {
  if (opts.explicitBranch) return opts.branchChangedFiles;
  return opts.dirtyPaths.length > 0 ? opts.dirtyPaths : opts.branchChangedFiles;
}

export const slotTestFast: SlotRunner = {
  manifest: {
    id: "05-test-fast",
    lanes: ["fast"],
    budgetMs: 8000,
    cacheable: false,
  },
  async run(ctx: SlotContext): Promise<SlotResult> {
    const started = performance.now();
    const testDir = join(ctx.repoRoot, "test");
    const allTests = existsSync(testDir)
      ? readdirSync(testDir)
          .filter((n) => n.endsWith(".test.ts"))
          .map((n) => `test/${n}`)
          .sort()
      : [];
    let targets = selectFastTests({
      repoRoot: ctx.repoRoot,
      changedFiles: resolveFastTestChangedFiles({
        explicitBranch: process.argv.includes("--branch"),
        dirtyPaths: listWorkspaceDirtyPaths(ctx.repoRoot),
        branchChangedFiles: ctx.changedFiles,
      }),
      allTestFiles: allTests,
      coreContracts: ctx.spec.fast_test_core_contracts,
    });
    // Avoid recursive self-invocation: test/referee-cli-e2e.test.ts spawns verify-fast.ts.
    // It is still executed by `npm test` and `06-full-gate` (with YUGANG_REFEREE_INNER_TEST=1).
    targets = targets.filter((t) => t !== "test/referee-cli-e2e.test.ts");
    if (targets.length === 0) {
      return {
        slotId: "05-test-fast",
        ok: false,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: 0,
        targetsTotal: 0,
        skippedCount: 0,
        violations: [
          {
            severity: "L0",
            slotId: "05-test-fast",
            rule: "zero-targets",
            file: "test/",
            line: 1,
            message: "no fast test targets selected after filtering",
            fixHint: "ensure fast_test_core_contracts includes at least one valid test file",
          },
        ],
        failures: [],
      };
    }
    const childEnv: NodeJS.ProcessEnv = { ...ctx.env, YUGANG_REFEREE_INNER_TEST: "1" };
    // Node's test runner sets NODE_TEST_CONTEXT for child processes; strip it so nested TAP stays on stdout.
    delete childEnv.NODE_TEST_CONTEXT;
    const proc = await runProc(process.execPath, ["--test", "--test-reporter=tap", ...targets], {
      cwd: ctx.repoRoot,
      maxBuffer: 32 * 1024 * 1024,
      env: childEnv,
    });
    const tap = parseNodeTestTap({
      stdout: proc.stdout,
      stderr: proc.stderr,
      exitCode: proc.status,
      signal: proc.signal,
    });
    const ok = tap.failures.length === 0 && tap.todo === 0 && tap.cancelled === 0 && proc.status === 0;
    const rawLogPath = ok
      ? undefined
      : writeRawLog(ctx.logDir, "05-test-fast", `${proc.stdout}\n${proc.stderr}`);
    const violations = [];
    if (tap.todo > 0) {
      violations.push({
        severity: "L0" as const,
        slotId: "05-test-fast",
        rule: "tap-todo-forbidden",
        file: "test/",
        line: 1,
        message: `TAP reported # todo ${tap.todo} (must be 0)`,
      });
    }
    if (tap.cancelled > 0) {
      violations.push({
        severity: "L0" as const,
        slotId: "05-test-fast",
        rule: "tap-cancelled-forbidden",
        file: "test/",
        line: 1,
        message: `TAP reported # cancelled ${tap.cancelled} (must be 0)`,
      });
    }
    return {
      slotId: "05-test-fast",
      ok,
      durationMs: Math.round(performance.now() - started),
      targetsPassed: tap.passed,
      targetsTotal: tap.passed + tap.failed,
      skippedCount: tap.skipped,
      violations,
      failures: tap.failures,
      repro: `node --test ${targets.slice(0, 5).join(" ")}`,
      rawLogPath,
    };
  },
};
