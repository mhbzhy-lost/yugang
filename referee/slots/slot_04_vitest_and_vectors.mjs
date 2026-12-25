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

function loadVectorFileIds(repoRoot, relPath) {
  const filePath = path.join(repoRoot, relPath);
  if (!fs.existsSync(filePath)) return { error: `missing vectors file: ${relPath}`, ids: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    return { error: `invalid JSON in ${relPath}: ${err.message}`, ids: [] };
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.vectors)
      ? parsed.vectors
      : null;
  if (!items) return { error: `invalid vectors schema in ${relPath}`, ids: [] };
  const ids = [];
  const seen = new Set();
  for (const v of items) {
    if (!v || typeof v !== "object" || typeof v.id !== "string" || v.id.trim() === "") {
      return { error: `invalid vector entry without non-empty string id in ${relPath}`, ids: [] };
    }
    const id = v.id.trim();
    if (seen.has(id)) {
      return { error: `duplicate vector id "${id}" in ${relPath}`, ids: [] };
    }
    seen.add(id);
    ids.push(id);
  }
  return { error: null, ids };
}

function loadExpectedVectorIds(repoRoot, archConfig) {
  const smokeRel = archConfig.vectors?.smoke_file || "spec/vectors/smoke_vectors.json";
  return loadVectorFileIds(repoRoot, smokeRel);
}

function stripWrappingQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function toRepoRel(repoRoot, fileName) {
  const normalized = String(fileName || "").replace(/\\/g, "/");
  if (!normalized) return "";
  return path.isAbsolute(normalized)
    ? path.relative(repoRoot, normalized).replace(/\\/g, "/")
    : normalized;
}

function verifyBlackboxSuites(repoRoot, archConfig, report, violations, meta) {
  const suites = archConfig.vectors?.blackbox_suites;
  if (!Array.isArray(suites) || suites.length === 0) return;

  let blackboxExpected = 0;
  let blackboxPassed = 0;

  for (const suite of suites) {
    const vectorsFile = typeof suite?.vectors_file === "string" ? suite.vectors_file : "";
    const testFile = typeof suite?.test_file === "string" ? suite.test_file.replace(/\\/g, "/") : "";
    const prefix = typeof suite?.prefix === "string" && suite.prefix.length > 0 ? suite.prefix : "blackbox:";

    if (!vectorsFile || !testFile) {
      violations.push(
        makeViolation({
          ruleId: "blackbox-vector-mismatch",
          severity: "L0",
          file: "spec/architecture.json",
          message: `invalid blackbox suite entry: vectors_file="${vectorsFile}", test_file="${testFile}"`,
          fixHint: "Provide valid vectors_file and test_file in spec/architecture.json vectors.blackbox_suites.",
        }),
      );
      continue;
    }

    const expected = loadVectorFileIds(repoRoot, vectorsFile);
    if (expected.error || expected.ids.length === 0) {
      violations.push(
        makeViolation({
          ruleId: "blackbox-vector-mismatch",
          severity: "L0",
          file: vectorsFile,
          message: expected.error || `empty blackbox vectors file: ${vectorsFile}`,
          fixHint: `Ensure ${vectorsFile} contains valid unique vector entries.`,
        }),
      );
      continue;
    }

    const actualIds = new Set();
    const duplicateIds = [];
    const nonPassedIds = [];
    const invalidIds = [];
    let matchedFiles = 0;

    for (const fileRes of report.testResults || []) {
      const isMatch = toRepoRel(repoRoot, fileRes.name) === testFile;
      if (!isMatch) continue;
      matchedFiles += 1;

      for (const ar of fileRes.assertionResults || []) {
        const title = String(ar.title || "");
        if (!title.startsWith(prefix)) continue;
        const vecId = stripWrappingQuotes(title.slice(prefix.length).trim()).trim();
        if (!vecId) {
          invalidIds.push(title);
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
    const passedCount = expected.ids.filter((id) => actualIds.has(id)).length;
    blackboxExpected += expected.ids.length;
    blackboxPassed += passedCount;

    if (
      matchedFiles !== 1 ||
      missing.length > 0 ||
      extra.length > 0 ||
      duplicateIds.length > 0 ||
      nonPassedIds.length > 0 ||
      invalidIds.length > 0
    ) {
      violations.push(
        makeViolation({
          ruleId: "blackbox-vector-mismatch",
          severity: "L0",
          file: testFile,
          message:
            `blackbox vector mismatch in ${testFile} (matchedFiles=${matchedFiles}, missing=[${missing.join(",")}], ` +
            `extra=[${extra.join(",")}], dup=[${duplicateIds.join(",")}], failed=[${nonPassedIds.join(",")}], invalid=[${invalidIds.join(",")}])`,
          fixHint: `Ensure ${testFile} executes every vector ID from ${vectorsFile} as "${prefix}<id>" exactly once with status passed.`,
        }),
      );
    }
  }

  meta.blackboxExpected = blackboxExpected;
  meta.blackboxPassed = blackboxPassed;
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
      const invalidIds = [];
      const strayFiles = [];
      let smokeMatchedFiles = 0;
      for (const fileRes of report.testResults || []) {
        const relName = toRepoRel(repoRoot, fileRes.name);
        const isSmokeFile = relName === "tests/smoke_vectors.test.ts";
        if (isSmokeFile) smokeMatchedFiles += 1;
        for (const ar of fileRes.assertionResults || []) {
          const title = String(ar.title || "");
          if (!title.startsWith("vector:")) continue;
          const vecId = stripWrappingQuotes(title.slice("vector:".length).trim()).trim();
          if (!isSmokeFile) {
            strayFiles.push(`${vecId}@${relName || path.basename(String(fileRes.name || ""))}`);
            continue;
          }
          if (!vecId) {
            invalidIds.push(title);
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
        smokeMatchedFiles !== 1 ||
        missing.length > 0 ||
        extra.length > 0 ||
        duplicateIds.length > 0 ||
        nonPassedIds.length > 0 ||
        invalidIds.length > 0 ||
        strayFiles.length > 0 ||
        expected.ids.length === 0
      ) {
        violations.push(
          makeViolation({
            ruleId: "vitest-vector-mismatch",
            severity: "L0",
            message:
              `vector ID mismatch (matchedFiles=${smokeMatchedFiles}, missing=[${missing.join(",")}], extra=[${extra.join(",")}], ` +
              `dup=[${duplicateIds.join(",")}], failed=[${nonPassedIds.join(",")}], invalid=[${invalidIds.join(",")}], stray=[${strayFiles.join(",")}])`,
            fixHint: "Ensure tests/smoke_vectors.test.ts executes each vector:<id> from smoke_vectors.json exactly once.",
          }),
        );
      }
    }

    verifyBlackboxSuites(repoRoot, archConfig, report, violations, meta);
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
