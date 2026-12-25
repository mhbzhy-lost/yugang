import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { manifest, probeEnvironment, run } from "../slots/slot_04_vitest_and_vectors.mjs";

const tmpDirs = [];

const ARCH_CONFIG = {
  vectors: {
    smoke_file: "spec/vectors/smoke_vectors.json",
    blackbox_suites: [
      {
        vectors_file: "spec/vectors/bb.json",
        test_file: "tests/bb.test.ts",
        prefix: "blackbox:",
      },
    ],
  },
};

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot04-"));
  tmpDirs.push(dir);
  const binDir = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "vitest"), "#!/bin/sh\n", { mode: 0o755 });

  fs.mkdirSync(path.join(dir, "spec", "vectors"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "spec", "vectors", "smoke_vectors.json"),
    JSON.stringify({ vectors: [{ id: "smoke-1" }, { id: "smoke-2" }, { id: "smoke-3" }] }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "spec", "vectors", "bb.json"),
    JSON.stringify({ vectors: [{ id: "bb-1" }, { id: "bb-2" }] }),
    "utf8",
  );
  return dir;
}

function mockVitestWithReport(repo, report, exitCode = 0) {
  return async () => {
    const out = path.join(repo, ".harness", "logs", "vitest-report.json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report), "utf8");
    return { exitCode, timedOut: false, stdout: "", stderr: "" };
  };
}

function validReport() {
  return {
    numPassedTests: 5,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: "tests/smoke_vectors.test.ts",
        assertionResults: [
          { title: "vector:smoke-1", status: "passed" },
          { title: "vector:smoke-2", status: "passed" },
          { title: "vector:smoke-3", status: "passed" },
        ],
      },
      {
        name: "tests/bb.test.ts",
        assertionResults: [
          { title: "blackbox:bb-1", status: "passed" },
          { title: "blackbox:bb-2", status: "passed" },
        ],
      },
    ],
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_04_vitest_and_vectors", () => {
  it("exposes valid manifest and probes vitest and smoke vectors", async () => {
    assert.equal(manifest.id, "slot_04_vitest_and_vectors");
    assert.equal(manifest.lane, "fast");
    const repo = makeTempRepo();
    assert.equal((await probeEnvironment({ repoRoot: repo, archConfig: ARCH_CONFIG })).status, "ok");
    fs.unlinkSync(path.join(repo, "spec", "vectors", "smoke_vectors.json"));
    assert.equal((await probeEnvironment({ repoRoot: repo, archConfig: ARCH_CONFIG })).status, "fail");
  });

  it("passes when all 3 smoke vectors and all blackbox vectors pass", async () => {
    const repo = makeTempRepo();
    const res = await run({
      repoRoot: repo,
      archConfig: ARCH_CONFIG,
      execTool: mockVitestWithReport(repo, validReport()),
    });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.meta.vectorsExpected, 3);
    assert.equal(res.meta.vectorsPassed, 3);
    assert.equal(res.meta.blackboxExpected, 2);
    assert.equal(res.meta.blackboxPassed, 2);
  });

  it("reports vitest-vector-mismatch when a smoke vector is missing or skipped", async () => {
    const repo = makeTempRepo();
    const report = validReport();
    report.testResults[0].assertionResults = [
      { title: "vector:smoke-1", status: "passed" },
      { title: "vector:smoke-2", status: "skipped" },
    ];
    const res = await run({
      repoRoot: repo,
      archConfig: ARCH_CONFIG,
      execTool: mockVitestWithReport(repo, report),
    });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "vitest-vector-mismatch" && v.severity === "L0"));
  });

  it("reports blackbox-vector-mismatch when a blackbox vector is missing", async () => {
    const repo = makeTempRepo();
    const report = validReport();
    report.testResults[1].assertionResults = [{ title: "blackbox:bb-1", status: "passed" }];
    const res = await run({
      repoRoot: repo,
      archConfig: ARCH_CONFIG,
      execTool: mockVitestWithReport(repo, report),
    });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "blackbox-vector-mismatch" && v.severity === "L0"));
  });

  it("reports vitest-skipped-or-todo when numPendingTests > 0", async () => {
    const repo = makeTempRepo();
    const report = validReport();
    report.numPendingTests = 1;
    const res = await run({
      repoRoot: repo,
      archConfig: ARCH_CONFIG,
      execTool: mockVitestWithReport(repo, report),
    });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "vitest-skipped-or-todo" && v.severity === "L0"));
  });
});
