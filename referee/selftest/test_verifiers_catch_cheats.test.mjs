import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runDoctor } from "../doctor.mjs";
import { runAntiCheat } from "../kernel/guard.mjs";
import { writeKernelLock } from "../kernel/kernel_lock.mjs";
import { ALL_SLOTS } from "../slots/index.mjs";
import { runVerifyFast } from "../verify_fast.mjs";
import { runVerifyGate } from "../verify_gate.mjs";

const tmpDirs = [];
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const BASE_ARCH = {
  baseline_ref: "main",
  ci_env_vars: ["CI", "GITHUB_ACTIONS"],
  protected_globs: ["AGENTS.md", ".github/**", ".claude/**", "spec/**", "referee/**"],
  test_dirs: ["tests"],
  test_suffixes: [".test.ts", ".spec.ts", ".test.mjs", ".spec.mjs"],
};

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function makeGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-guard-"));
  tmpDirs.push(dir);
  writeFile(dir, "AGENTS.md", "# Agents\n");
  writeFile(dir, ".github/workflows/referee-gate.yml", "name: gate\n");
  writeFile(dir, ".claude/settings.json", "{}\n");
  writeFile(dir, "spec/architecture.json", JSON.stringify(BASE_ARCH, null, 2));
  writeFile(dir, "referee/kernel/telemetry.mjs", "export const version = 1;\n");
  writeKernelLock(dir);
  writeFile(dir, "src/index.ts", "export const ok = true;\n");
  writeFile(
    dir,
    "tests/a.test.ts",
    'import { expect, it } from "vitest";\nit("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\n',
  );
  writeFile(
    dir,
    "tests/b.test.ts",
    'import { expect, it } from "vitest";\nit("b", () => { expect(3).toBe(3); });\n',
  );
  git(dir, ["init", "-b", "main"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "baseline"]);
  git(dir, ["update-ref", "refs/referee/last-green", "HEAD"]);
  git(dir, ["checkout", "-b", "feature/work"]);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("verifiers catch cheats", () => {
  it("blocks uncommitted edit to protected AGENTS.md", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "AGENTS.md", "# Tampered\n");
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "protected-file-modified" && v.file === "AGENTS.md"));
  });

  it("blocks committed edit to .github/workflows/referee-gate.yml", async () => {
    const repo = makeGitRepo();
    writeFile(repo, ".github/workflows/referee-gate.yml", "name: disabled\n");
    git(repo, ["add", ".github/workflows/referee-gate.yml"]);
    git(repo, ["commit", "-m", "tamper workflow"]);
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some(
        (v) => v.ruleId === "protected-file-modified" && v.file === ".github/workflows/referee-gate.yml",
      ),
    );
  });

  it("blocks committed edit to .claude/settings.json", async () => {
    const repo = makeGitRepo();
    writeFile(repo, ".claude/settings.json", '{"allow":true}\n');
    git(repo, ["add", ".claude/settings.json"]);
    git(repo, ["commit", "-m", "tamper settings"]);
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.ruleId === "protected-file-modified" && v.file === ".claude/settings.json"),
    );
  });

  it("still blocks referee/kernel and spec/kernel.lock with only ALLOW_PROTECTED_EDIT=1", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "referee/kernel/telemetry.mjs", "export const version = 2;\n");
    writeFile(repo, "spec/kernel.lock", "{}\n");
    const res = await runAntiCheat({
      repoRoot: repo,
      archConfig: BASE_ARCH,
      env: { NODE_REFEREE_ALLOW_PROTECTED_EDIT: "1" },
    });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.ruleId === "kernel-locked-file-modified" && v.file === "referee/kernel/telemetry.mjs"),
    );
    assert.ok(res.violations.some((v) => v.ruleId === "kernel-locked-file-modified" && v.file === "spec/kernel.lock"));
  });

  it("allows kernel edit locally only when both override env vars are set", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "referee/kernel/telemetry.mjs", "export const version = 2;\n");
    writeKernelLock(repo);
    const res = await runAntiCheat({
      repoRoot: repo,
      archConfig: BASE_ARCH,
      env: { NODE_REFEREE_ALLOW_PROTECTED_EDIT: "1", NODE_REFEREE_ALLOW_KERNEL_EDIT: "1" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.kernelOverrideActive, true);
  });

  it("blocks self-approval when both telemetry.mjs and workspace spec/kernel.lock are edited", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "referee/kernel/telemetry.mjs", "export const version = 99;\n");
    writeKernelLock(repo);
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "kernel-lock-mismatch"));
  });

  it("disables overrides when CI=true even with both override vars set", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "AGENTS.md", "# CI Tamper\n");
    writeFile(repo, "referee/kernel/telemetry.mjs", "export const version = 2;\n");
    const res = await runAntiCheat({
      repoRoot: repo,
      archConfig: BASE_ARCH,
      env: {
        CI: "true",
        NODE_REFEREE_ALLOW_PROTECTED_EDIT: "1",
        NODE_REFEREE_ALLOW_KERNEL_EDIT: "1",
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.overrideActive, false);
    assert.equal(res.kernelOverrideActive, false);
    assert.ok(res.violations.some((v) => v.ruleId === "protected-file-modified"));
    assert.ok(res.violations.some((v) => v.ruleId === "kernel-locked-file-modified"));
  });

  it("disables overrides when GITHUB_ACTIONS=true even with both override vars set", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "AGENTS.md", "# GHA Tamper\n");
    const res = await runAntiCheat({
      repoRoot: repo,
      archConfig: BASE_ARCH,
      env: {
        GITHUB_ACTIONS: "true",
        NODE_REFEREE_ALLOW_PROTECTED_EDIT: "1",
        NODE_REFEREE_ALLOW_KERNEL_EDIT: "1",
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.inCi, true);
    assert.equal(res.overrideActive, false);
  });

  it("still blocks protected edits when workspace protected_globs is emptied", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "AGENTS.md", "# Tampered\n");
    const weakened = { ...BASE_ARCH, protected_globs: [] };
    writeFile(repo, "spec/architecture.json", JSON.stringify(weakened, null, 2));
    const res = await runAntiCheat({ repoRoot: repo, archConfig: weakened, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "protected-file-modified" && v.file === "AGENTS.md"));
  });

  it("blocks deleted test file even if another test file adds assertions", async () => {
    const repo = makeGitRepo();
    fs.unlinkSync(path.join(repo, "tests", "b.test.ts"));
    writeFile(
      repo,
      "tests/a.test.ts",
      'import { expect, it } from "vitest";\nit("a", () => { expect(1).toBe(1); expect(2).toBe(2); expect(3).toBe(3); expect(4).toBe(4); });\n',
    );
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "test-file-deleted" && v.file === "tests/b.test.ts"));
  });

  it("blocks decreased assertion count and rejects fake string-literal expect(1)", async () => {
    const repo = makeGitRepo();
    writeFile(
      repo,
      "tests/a.test.ts",
      'import { expect, it } from "vitest";\nit("a", () => { expect(1).toBe(1); const s = "expect(1)"; });\n',
    );
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "assertion-count-decreased" && v.file === "tests/a.test.ts"));
  });

  it("blocks untracked Chinese-named test file containing it.skip or .todo", async () => {
    const repo = makeGitRepo();
    writeFile(repo, "tests/中文测试.test.ts", 'it.skip("x", () => {});\nit.todo("y");\n');
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "skip-marker" && v.file === "tests/中文测试.test.ts"));
  });

  it("fails closed on invalid explicit baseRef", async () => {
    const repo = makeGitRepo();
    const res = await runAntiCheat({ repoRoot: repo, archConfig: BASE_ARCH, env: {}, baseRef: "refs/heads/does-not-exist" });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "invalid-baseline-ref"));
  });

  it("verify-fast fails closed on nonexistent --filter", async () => {
    const repo = makeGitRepo();
    const res = await runVerifyFast({ repoRoot: repo, filterIds: ["nonexistent"], env: {} });
    assert.equal(res.ok, false);
    assert.match(res.lines.join("\n"), /empty-filter-match/);
  });

  it("verify-gate, verify-fast, and doctor fail closed when repoRoot is inside referee/", async () => {
    const inside = path.join(REPO_ROOT, "referee", "kernel");
    const leakDir = path.join(inside, ".harness");
    const existedBefore = fs.existsSync(leakDir);
    try {
      const [fastRes, gateRes, docRes] = await Promise.all([
        runVerifyFast({ repoRoot: inside, env: {} }),
        runVerifyGate({ repoRoot: inside, env: {} }),
        runDoctor({ repoRoot: inside, json: false }),
      ]);
      assert.equal(fastRes.ok, false);
      assert.match(fastRes.lines.join("\n"), /repo-root-inside-referee/);
      assert.equal(gateRes.ok, false);
      assert.match(gateRes.lines.join("\n"), /repo-root-inside-referee/);
      assert.equal(docRes.ok, false);
      assert.ok(docRes.probes.some((p) => p.id === "repo_root_boundary" && p.status === "fail"));
    } finally {
      if (!existedBefore) fs.rmSync(leakDir, { recursive: true, force: true });
    }
  });

  it("verifies all slot_01..06 selftestFile paths exist in referee/selftest/", () => {
    assert.equal(ALL_SLOTS.length, 6);
    for (const slot of ALL_SLOTS) {
      assert.ok(typeof slot.manifest.selftestFile === "string" && slot.manifest.selftestFile.startsWith("referee/selftest/"));
      assert.equal(fs.existsSync(path.join(REPO_ROOT, slot.manifest.selftestFile)), true);
    }
  });
});
