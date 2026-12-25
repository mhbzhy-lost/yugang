import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";

export const manifest = {
  id: "slot_04_vitest_and_vectors",
  lane: "fast",
  budgetMs: 3500,
  description: "Run Vitest with JSON reporter and verify exact golden vector ID set with zero skips/todo",
  selftestFile: "referee/selftest/test_slot_04_vitest_and_vectors.test.mjs",
};

const REPORT_REL = ".harness/logs/vitest-report.json";

function vitestBin(repoRoot) {
  return path.join(repoRoot, "node_modules", ".bin", "vitest");
}

function loadExpectedVectorIds(repoRoot, archConfig) {
  const smokeRel = archConfig.vectors?.smoke_file || "spec/vectors/smoke_vectors.json";
  const smokePath = path.join(repoRoot, smokeRel);
  if (!fs.existsSync(smokePath)) return { error: `missing smoke vectors file: ${smokeRel}`, ids: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(smokePath, "utf8"));
  } catch (err) {
    return { error: `invalid JSON in ${smokeRel}: ${err.message}`, ids: [] };
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.vectors)
      ? parsed.vectors
      : null;
  if (!items) return { error: `invalid smoke vectors schema in ${smokeRel}`, ids: [] };
  const ids = [];
  const seen = new Set();
  for (const v of items) {
    if (!v || typeof v !== "object" || typeof v.id !== "string" || v.id.trim() === "") {
      return { error: `invalid vector entry without non-empty string id in ${smokeRel}`, ids: [] };
    }
    const id = v.id.trim();
    if (seen.has(id)) {
      return { error: `duplicate vector id "${id}" in ${smokeRel}`, ids: [] };
    }
    seen.add(id);
    ids.push(id);
  }
  return { error: null, ids };
}

export async function probeEnvironment(ctx) {
  const binOk = fs.existsSync(vitestBin(ctx.repoRoot));
  const smokeRel = ctx.archConfig?.vectors?.smoke_file || "spec/vectors/smoke_vectors.json";
  const smokeOk = fs.existsSync(path.join(ctx.repoRoot, smokeRel));
  const ok = binOk && smokeOk;
  return makeProbeResult({
    id: manifest.id,
    status: ok ? "ok" : "fail",
    detail: `vitest=${binOk} smoke_vectors=${smokeOk}`,
    fixHint: ok ? undefined : "Run `npm ci` and ensure spec/vectors/smoke_vectors.json exists.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, archConfig = {}, execTool, signal } = ctx;
  const violations = [];
  const bin = vitestBin(repoRoot);

  if (!fs.existsSync(bin)) {
    return makeTargetResult({
      id: manifest.id,
      lane: manifest.lane,
      ok: false,
      durationMs: Math.round(performance.now() - startedAt),
      executed: true,
      firstErrorLine: "missing node_modules/.bin/vitest",
      reproCmd: "npm ci",
      fixHint: "Run `npm ci` to install vitest.",
      rawOutput: "missing node_modules/.bin/vitest",
      violations: [
        makeViolation({
          ruleId: "missing-tool-binary",
          severity: "L0",
          message: "missing node_modules/.bin/vitest",
          fixHint: "Run `npm ci` in the project directory.",
        }),
      ],
    });
  }

  const reportAbs = path.join(repoRoot, REPORT_REL);
  fs.mkdirSync(path.dirname(reportAbs), { recursive: true });
  if (fs.existsSync(reportAbs)) fs.unlinkSync(reportAbs);

  const execRes = await execTool(
    bin,
    ["run", "--config", "vitest.config.ts", "--allowOnly=false", "--reporter=json", `--outputFile.json=${REPORT_REL}`],
    { cwd: repoRoot, signal },
  );

  const combinedOut = `${execRes.stdout}\n${execRes.stderr}`.trim();
  if (execRes.exitCode !== 0 || execRes.timedOut) {
    violations.push(
      makeViolation({
        ruleId: "vitest-failed",
        severity: "L0",
        message: `vitest exited with code ${execRes.exitCode}`,
        reproCmd: "npx vitest run --config vitest.config.ts",
        fixHint: "Inspect failing tests and fix the implementation.",
      }),
    );
  }

  let report = null;
  if (!fs.existsSync(reportAbs)) {
    violations.push(
      makeViolation({
        ruleId: "vitest-report-missing",
        severity: "L0",
        message: `vitest JSON report not found at ${REPORT_REL}`,
        reproCmd: `npx vitest run --config vitest.config.ts --reporter=json --outputFile.json=${REPORT_REL}`,
        fixHint: "Ensure vitest.config.ts allows JSON reporter output.",
      }),
    );
  } else {
    try {
      report = JSON.parse(fs.readFileSync(reportAbs, "utf8"));
    } catch (err) {
      violations.push(
        makeViolation({
          ruleId: "vitest-report-invalid",
          severity: "L0",
          message: `failed to parse ${REPORT_REL}: ${err.message}`,
          fixHint: "Ensure vitest writes valid JSON to the report path.",
        }),
      );
    }
  }

  const meta = {};
  if (report) {
    const passed = Number(report.numPassedTests || 0);
    const failed = Number(report.numFailedTests || 0);
    const pending = Number(report.numPendingTests || 0);
    const todo = Number(report.numTodoTests || 0);
    meta.numPassedTests = passed;
    meta.numFailedTests = failed;
    meta.numPendingTests = pending;
    meta.numTodoTests = todo;

    if (pending > 0 || todo > 0) {
      violations.push(
        makeViolation({
          ruleId: "vitest-skipped-or-todo",
          severity: "L0",
          message: `vitest reported skipped/todo tests (pending=${pending}, todo=${todo})`,
          fixHint: "Remove skip/todo markers so every test runs.",
        }),
      );
    }
    if (failed > 0 || passed <= 0) {
      violations.push(
        makeViolation({
          ruleId: "vitest-failed",
          severity: "L0",
          message: `vitest assertions invalid (passed=${passed}, failed=${failed})`,
          fixHint: "Ensure all tests pass and at least one test executes.",
        }),
      );
    }

    const expected = loadExpectedVectorIds(repoRoot, archConfig);
    if (expected.error) {
      violations.push(
        makeViolation({
          ruleId: "vitest-vector-mismatch",
          severity: "L0",
          message: expected.error,
          fixHint: "Provide a valid smoke vectors JSON file.",
        }),
      );
    } else {
      const actualIds = new Set();
      const duplicateIds = [];
      const nonPassedIds = [];
      const strayFiles = [];
      for (const fileRes of report.testResults || []) {
        const fileName = String(fileRes.name || "").replace(/\\/g, "/");
        const isSmokeFile = fileName.endsWith("/tests/smoke_vectors.test.ts") || fileName === "tests/smoke_vectors.test.ts";
        for (const ar of fileRes.assertionResults || []) {
          const title = String(ar.title || "");
          if (!title.startsWith("vector:")) continue;
          let vecId = title.slice("vector:".length).trim();
          if (
            vecId.length >= 2 &&
            ((vecId.startsWith("'") && vecId.endsWith("'")) || (vecId.startsWith('"') && vecId.endsWith('"')))
          ) {
            vecId = vecId.slice(1, -1);
          }
          if (!isSmokeFile) {
            strayFiles.push(`${vecId}@${path.basename(fileName)}`);
            continue;
          }
          if (ar.status !== "passed") {
            nonPassedIds.push(vecId);
            continue;
          }
          if (actualIds.has(vecId)) {
            duplicateIds.push(vecId);
          }
          actualIds.add(vecId);
        }
      }
      const expectedSet = new Set(expected.ids);
      const missing = expected.ids.filter((id) => !actualIds.has(id));
      const extra = [...actualIds].filter((id) => !expectedSet.has(id));
      meta.vectorsExpected = expected.ids.length;
      meta.vectorsPassed = actualIds.size;
      if (
        missing.length > 0 ||
        extra.length > 0 ||
        duplicateIds.length > 0 ||
        nonPassedIds.length > 0 ||
        strayFiles.length > 0 ||
        expected.ids.length === 0
      ) {
        violations.push(
          makeViolation({
            ruleId: "vitest-vector-mismatch",
            severity: "L0",
            message:
              `vector ID mismatch (missing=[${missing.join(",")}], extra=[${extra.join(",")}], ` +
              `dup=[${duplicateIds.join(",")}], failed=[${nonPassedIds.join(",")}], stray=[${strayFiles.join(",")}])`,
            fixHint: "Ensure tests/smoke_vectors.test.ts executes each vector:<id> from smoke_vectors.json exactly once.",
          }),
        );
      }
    }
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
    reproCmd: first?.reproCmd || "npx vitest run --config vitest.config.ts",
    fixHint: first?.fixHint,
    rawOutput: combinedOut || (ok ? "Vitest and golden vectors passed." : "Vitest failed."),
    violations,
    meta,
  });
}
