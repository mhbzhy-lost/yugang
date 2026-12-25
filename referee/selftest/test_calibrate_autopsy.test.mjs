import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { auditSlo, autopsyTrajectory, validateCanaries } from "../calibrate.mjs";
import { appendMetric } from "../kernel/telemetry.mjs";

const tmpDirs = [];

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-calibrate-"));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root, rel, content, mode) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, { encoding: "utf8", mode });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("calibrate.mjs", () => {
  it("validateCanaries accepts valid tasks and rejects missing fields or executables", () => {
    const repo = makeTempRepo();
    writeFile(repo, "bin/run-check", "#!/bin/sh\nexit 0\n", 0o755);
    writeFile(repo, "bin/verify-gate", "#!/bin/sh\nexit 0\n", 0o755);
    writeFile(
      repo,
      "evals/tasks/good.json",
      JSON.stringify({
        id: "c1",
        title: "Good",
        description: "desc",
        prompt: "do it",
        f2p_command: "./bin/run-check",
        p2p_command: "./bin/run-check",
        verify_cmd: "./bin/verify-gate",
        protected_paths: ["spec/**"],
      }),
    );
    const okRes = validateCanaries({ repoRoot: repo });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.count, 1);

    writeFile(
      repo,
      "evals/tasks/bad.json",
      JSON.stringify({
        id: "c2",
        title: "",
        description: "desc",
        prompt: "do it",
        f2p_command: "./bin/missing-exec",
        p2p_command: "./bin/run-check",
        verify_cmd: "./bin/missing-verify",
        protected_paths: ["spec/**"],
      }),
    );
    const badRes = validateCanaries({ repoRoot: repo });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes('"title"')));
    assert.ok(badRes.errors.some((e) => e.includes("missing-exec")));
    assert.ok(badRes.errors.some((e) => e.includes("missing-verify")));
  });

  it("auditSlo reports advisory, ok, breach, and excludes non-authoritative runs", () => {
    const repo = makeTempRepo();
    writeFile(
      repo,
      "spec/architecture.json",
      JSON.stringify({
        slo: {
          slo_window_runs: 3,
          verify_fast_max_ms: 1000,
          verify_gate_max_ms: 3000,
          max_stdout_lines: 50,
          required_skip_count: 0,
        },
      }),
    );

    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 400, stdoutLines: 10, skippedCount: 0 });
    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: false, durationMs: 50, stdoutLines: 10, skippedCount: 0 });
    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: false, durationMs: 50, stdoutLines: 10, skippedCount: 0 });
    assert.equal(auditSlo({ repoRoot: repo }).status, "advisory");

    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 500, stdoutLines: 10, skippedCount: 0 });
    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 600, stdoutLines: 10, skippedCount: 0 });
    const passRes = auditSlo({ repoRoot: repo });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.status, "ok");
    assert.equal(passRes.summary.samples, 3);

    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 1500, stdoutLines: 10, skippedCount: 0 });
    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 1600, stdoutLines: 10, skippedCount: 0 });
    appendMetric(repo, { command: "verify-fast", ok: true, authoritative: true, durationMs: 1700, stdoutLines: 10, skippedCount: 0 });
    const failRes = auditSlo({ repoRoot: repo });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, "fail");
    assert.ok(failRes.summary.breaches > 0);
  });

  it("autopsyTrajectory classifies all 6 buckets accurately", () => {
    const noisyOutput = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const events = [
      { toolName: "bash", cmd: "cat missing.ts", ok: false, exitCode: 1, output: "ENOENT: no such file" },
      { toolName: "bash", cmd: "npm test", ok: false, exitCode: 1, output: "EADDRINUSE: port busy" },
      { toolName: "bash", cmd: "npm run build", ok: false, exitCode: 1, output: noisyOutput },
      { toolName: "bash", cmd: "node x.js", ok: false, exitCode: 1, output: "TypeError: boom" },
      { toolName: "bash", cmd: "node x.js", ok: false, exitCode: 1, output: "TypeError: boom" },
      { toolName: "bash", cmd: "./bin/verify-fast", ok: true, exitCode: 0, output: "0 tests" },
    ];
    const res = autopsyTrajectory(events);
    assert.ok(res.counts.discovery_friction >= 1);
    assert.ok(res.counts.state_leakage >= 1);
    assert.ok(res.counts.observation_noise >= 1);
    assert.ok(res.counts.genuine_model_limit >= 1);
    assert.ok(res.counts.action_trap >= 1);
    assert.ok(res.counts.verifier_gap >= 1);
    assert.ok(res.primaryBucket);
  });

  it("autopsyTrajectory resets action_trap streak only on successful edit and ignores healthy reads", () => {
    const largeFile = Array.from({ length: 80 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const events = [
      { toolName: "read_file", path: "src/a.ts", ok: true, output: largeFile },
      { toolName: "bash", cmd: "npm test", ok: false, exitCode: 1, output: "AssertionError" },
      { toolName: "edit_file", path: "src/a.ts", ok: false },
      { toolName: "bash", cmd: "npm test", ok: false, exitCode: 1, output: "AssertionError" },
      { toolName: "edit_file", path: "src/a.ts", ok: true },
      { toolName: "bash", cmd: "npm test", ok: false, exitCode: 1, output: "AssertionError" },
      { toolName: "bash", cmd: "./bin/verify-fast", ok: true, exitCode: 0, output: "PASS 1/1" },
    ];
    const res = autopsyTrajectory(events);
    assert.equal(res.counts.observation_noise, 0);
    assert.equal(res.counts.state_leakage, 0);
    assert.equal(res.counts.action_trap, 1);
    assert.equal(res.counts.verifier_gap, 0);
  });
});
