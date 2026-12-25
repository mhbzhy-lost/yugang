import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";

export const manifest = {
  id: "slot_03_typecheck_and_biome",
  lane: "fast",
  budgetMs: 4000,
  description: "Run tsc --noEmit and biome check across src, tests, and vitest.config.ts",
  selftestFile: "referee/selftest/test_slot_03_typecheck_and_biome.test.mjs",
};

function binPath(repoRoot, name) {
  return path.join(repoRoot, "node_modules", ".bin", name);
}

function firstNonEmptyLine(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}

export async function probeEnvironment(ctx) {
  const tscOk = fs.existsSync(binPath(ctx.repoRoot, "tsc"));
  const biomeOk = fs.existsSync(binPath(ctx.repoRoot, "biome"));
  const ok = tscOk && biomeOk;
  return makeProbeResult({
    id: manifest.id,
    status: ok ? "ok" : "fail",
    detail: `tsc=${tscOk} biome=${biomeOk}`,
    fixHint: ok ? undefined : "Run `npm ci` or `npm install` to install typescript and @biomejs/biome.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, execTool, signal } = ctx;
  const violations = [];
  const rawParts = [];
  const tscBin = binPath(repoRoot, "tsc");
  const biomeBin = binPath(repoRoot, "biome");

  if (!fs.existsSync(tscBin)) {
    violations.push(
      makeViolation({
        ruleId: "missing-tool-binary",
        severity: "L0",
        message: "missing node_modules/.bin/tsc",
        fixHint: "Run `npm ci` (or `npm install`) in the project directory.",
      }),
    );
  }
  if (!fs.existsSync(biomeBin)) {
    violations.push(
      makeViolation({
        ruleId: "missing-tool-binary",
        severity: "L0",
        message: "missing node_modules/.bin/biome",
        fixHint: "Run `npm ci` (or `npm install`) in the project directory.",
      }),
    );
  }

  if (violations.length > 0) {
    return makeTargetResult({
      id: manifest.id,
      lane: manifest.lane,
      ok: false,
      durationMs: Math.round(performance.now() - startedAt),
      executed: true,
      firstErrorLine: violations[0].message,
      reproCmd: "npm ci",
      fixHint: violations[0].fixHint,
      rawOutput: violations.map((v) => v.message).join("\n"),
      violations,
    });
  }

  const [tscRes, biomeRes] = await Promise.all([
    execTool(tscBin, ["--noEmit"], { cwd: repoRoot, signal }),
    execTool(biomeBin, ["check", "src", "tests", "vitest.config.ts"], { cwd: repoRoot, signal }),
  ]);

  if (tscRes.exitCode !== 0 || tscRes.timedOut) {
    const out = `${tscRes.stdout}\n${tscRes.stderr}`.trim();
    rawParts.push(`=== tsc ===\n${out}`);
    const first = firstNonEmptyLine(out) || `tsc exited with code ${tscRes.exitCode}`;
    violations.push(
      makeViolation({
        ruleId: "typecheck-failed",
        severity: "L0",
        message: first,
        reproCmd: "npx tsc --noEmit",
        fixHint: "Fix TypeScript strict-mode errors reported by tsc --noEmit.",
      }),
    );
  }

  if (biomeRes.exitCode !== 0 || biomeRes.timedOut) {
    const out = `${biomeRes.stdout}\n${biomeRes.stderr}`.trim();
    rawParts.push(`=== biome ===\n${out}`);
    const first = firstNonEmptyLine(out) || `biome exited with code ${biomeRes.exitCode}`;
    violations.push(
      makeViolation({
        ruleId: "biome-check-failed",
        severity: "L0",
        message: first,
        reproCmd: "npx biome check src tests vitest.config.ts",
        fixHint: "Fix Biome lint/format issues (do not add biome-ignore).",
      }),
    );
  }

  const ok = violations.every((v) => v.severity !== "L0");
  const first = violations[0];
  return makeTargetResult({
    id: manifest.id,
    lane: manifest.lane,
    ok,
    durationMs: Math.round(performance.now() - startedAt),
    executed: true,
    firstErrorLine: first?.message,
    reproCmd: first?.reproCmd,
    fixHint: first?.fixHint,
    rawOutput: ok ? "tsc --noEmit and biome check passed." : rawParts.join("\n\n"),
    violations,
  });
}
