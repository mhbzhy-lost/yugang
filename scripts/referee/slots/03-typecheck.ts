/**
 * L3 slot 03: TypeScript strict check (fast) + full-repo error ratchet (gate).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";
import { writeRawLog } from "../kernel/distiller.ts";

function findTscBin(repoRoot: string): string {
  const local = join(repoRoot, "node_modules", ".bin", "tsc");
  return existsSync(local) ? local : "tsc";
}

function runTsc(repoRoot: string, projectPath: string): {
  ok: boolean;
  output: string;
  errorCount: number;
  configOrCrashError: boolean;
} {
  const tsc = findTscBin(repoRoot);
  try {
    const out = execFileSync(tsc, ["--noEmit", "-p", projectPath], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: out, errorCount: 0, configOrCrashError: false };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string; message?: string; code?: string };
    const output = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim() || e.message || "tsc failed";
    const errorCount = (output.match(/error TS\d+:/g) ?? []).length;
    const hasConfigError = /error TS(?:50\d\d|18003):/.test(output);
    const crashed = e.status === null || e.code === "ENOENT" || errorCount === 0 || hasConfigError;
    return { ok: false, output, errorCount, configOrCrashError: crashed };
  }
}

export const slotTypecheckFast: SlotRunner = {
  manifest: {
    id: "03-typecheck-fast",
    lanes: ["fast", "gate"],
    budgetMs: 3000,
    cacheable: true,
  },
  run(ctx: SlotContext): SlotResult {
    const started = performance.now();
    const project = join(ctx.repoRoot, ctx.spec.typecheck.strict_tsconfig);
    const res = runTsc(ctx.repoRoot, project);
    if (res.ok) {
      return {
        slotId: "03-typecheck-fast",
        ok: true,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: 1,
        targetsTotal: 1,
        skippedCount: 0,
        violations: [],
        failures: [],
        repro: "npm run typecheck",
      };
    }
    const rawLogPath = writeRawLog(ctx.logDir, "03-typecheck-fast", res.output);
    const firstLines = res.output
      .split("\n")
      .filter((l) => /error TS\d+:/.test(l))
      .slice(0, 10);
    const violations: Violation[] = (firstLines.length > 0 ? firstLines : ["tsc --noEmit failed"]).map((line) => ({
      severity: "L0",
      slotId: "03-typecheck-fast",
      rule: "tsc-strict-error",
      file: ctx.spec.typecheck.strict_tsconfig,
      line: 1,
      message: line,
      fixHint: `run \`npm run typecheck\` or inspect ${rawLogPath}`,
    }));
    return {
      slotId: "03-typecheck-fast",
      ok: false,
      durationMs: Math.round(performance.now() - started),
      targetsPassed: 0,
      targetsTotal: 1,
      skippedCount: 0,
      violations,
      failures: [],
      repro: "npm run typecheck",
      rawLogPath,
    };
  },
};

export const slotTypecheckRatchet: SlotRunner = {
  manifest: {
    id: "03-typecheck-ratchet",
    lanes: ["gate"],
    budgetMs: 8000,
    cacheable: false,
  },
  run(ctx: SlotContext): SlotResult {
    const started = performance.now();
    const harnessDir = join(ctx.repoRoot, ".harness");
    mkdirSync(harnessDir, { recursive: true });
    const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const ratchetPath = join(harnessDir, `tsconfig.ratchet.${uniqueSuffix}.json`);
    const cfg = {
      compilerOptions: {
        noEmit: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        allowImportingTsExtensions: true,
        target: "esnext",
        skipLibCheck: true,
        strict: true,
        types: ["node"],
      },
      include: ctx.spec.typecheck.ratchet_include.map((p) => `../${p}`),
    };
    writeFileSync(ratchetPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    try {
      const res = runTsc(ctx.repoRoot, ratchetPath);
      if (res.configOrCrashError) {
        const rawLogPath = writeRawLog(ctx.logDir, "03-typecheck-ratchet", res.output);
        return {
          slotId: "03-typecheck-ratchet",
          ok: false,
          durationMs: Math.round(performance.now() - started),
          targetsPassed: 0,
          targetsTotal: 1,
          skippedCount: 0,
          violations: [
            {
              severity: "L0",
              slotId: "03-typecheck-ratchet",
              rule: "tsc-ratchet-error",
              file: "spec/architecture.json",
              line: 1,
              message: res.output.split("\n")[0] ?? "tsc ratchet crashed or failed with config error",
              fixHint: `inspect ${rawLogPath}`,
            },
          ],
          failures: [],
          rawLogPath,
        };
      }
      const baseline = ctx.spec.typecheck.full_strict_error_baseline;
      if (res.errorCount <= baseline) {
        return {
          slotId: "03-typecheck-ratchet",
          ok: true,
          durationMs: Math.round(performance.now() - started),
          targetsPassed: 1,
          targetsTotal: 1,
          skippedCount: 0,
          violations: [],
          failures: [],
        };
      }
      const rawLogPath = writeRawLog(ctx.logDir, "03-typecheck-ratchet", res.output);
      return {
        slotId: "03-typecheck-ratchet",
        ok: false,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: 0,
        targetsTotal: 1,
        skippedCount: 0,
        violations: [
          {
            severity: "L0",
            slotId: "03-typecheck-ratchet",
            rule: "tsc-debt-regression",
            file: "spec/architecture.json",
            line: 1,
            message: `full-repo strict TS errors=${res.errorCount} > baseline=${baseline}`,
            fixHint: `fix new strict TS errors; inspect ${rawLogPath}`,
          },
        ],
        failures: [],
        rawLogPath,
      };
    } finally {
      rmSync(ratchetPath, { force: true });
    }
  },
};
