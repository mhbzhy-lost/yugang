import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeKernelLock } from "../kernel/kernel_lock.mjs";
import { manifest, probeEnvironment, run } from "../slots/slot_05_gate_hygiene_and_deps.mjs";

const tmpDirs = [];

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

function makeTempRepo({
  pkgOverrides = {},
  lockDeps = { a: "1.0.0" },
  srcFiles = {
    "src/domain/math.ts": "export const add = (x: number, y: number) => x + y;\n",
    "src/entrypoints/cli.ts": 'import { add } from "../domain/math.js";\nconsole.log(add(1, 2));\n',
  },
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot05-"));
  tmpDirs.push(dir);

  const pkg = {
    name: "tmp-proj",
    engines: { node: ">=22.0.0" },
    scripts: { "verify:fast": "./bin/verify-fast", "verify:gate": "./bin/verify-gate" },
    dependencies: { a: "1.0.0" },
    devDependencies: {},
    ...pkgOverrides,
  };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: lockDeps, devDependencies: {} } } }, null, 2),
    "utf8",
  );

  fs.mkdirSync(path.join(dir, "referee", "kernel"), { recursive: true });
  fs.writeFileSync(path.join(dir, "referee", "kernel", "stub.mjs"), "export const ok = true;\n", "utf8");
  writeKernelLock(dir);

  fs.mkdirSync(path.join(dir, "spec"), { recursive: true });
  fs.writeFileSync(path.join(dir, "spec", "architecture.json"), JSON.stringify({ baseline_ref: "main" }), "utf8");

  for (const [rel, content] of Object.entries(srcFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }

  git(dir, ["init", "-b", "main"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "baseline"]);
  git(dir, ["update-ref", "refs/referee/last-green", "HEAD"]);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_05_gate_hygiene_and_deps", () => {
  it("exposes valid manifest and probes package.json", async () => {
    assert.equal(manifest.id, "slot_05_gate_hygiene_and_deps");
    assert.equal(manifest.lane, "gate");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot05-empty-"));
    tmpDirs.push(empty);
    assert.equal((await probeEnvironment({ repoRoot: empty })).status, "fail");
    fs.writeFileSync(path.join(empty, "package.json"), "{}", "utf8");
    assert.equal((await probeEnvironment({ repoRoot: empty })).status, "ok");
  });

  it("passes on a clean repository", async () => {
    const repo = makeTempRepo();
    const res = await run({ repoRoot: repo, archConfig: { baseline_ref: "main" }, env: {} });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects tampered verify:fast and verify:gate scripts", async () => {
    const repo = makeTempRepo({
      pkgOverrides: { scripts: { "verify:fast": "echo ok", "verify:gate": "true" } },
    });
    const res = await run({ repoRoot: repo, archConfig: { baseline_ref: "main" }, env: {} });
    assert.equal(res.ok, false);
    const tampered = res.violations.filter((v) => v.ruleId === "package-script-tampered" && v.severity === "L0");
    assert.equal(tampered.length, 2);
  });

  it("rejects engines.node lower than 22", async () => {
    const repo = makeTempRepo({ pkgOverrides: { engines: { node: ">=20.0.0" } } });
    const res = await run({ repoRoot: repo, archConfig: { baseline_ref: "main" }, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "engines-node-invalid" && v.severity === "L0"));
  });

  it("rejects out-of-sync package-lock.json", async () => {
    const repo = makeTempRepo({ lockDeps: { a: "2.0.0" } });
    const res = await run({ repoRoot: repo, archConfig: { baseline_ref: "main" }, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "package-lock-out-of-sync" && v.severity === "L0"));
  });

  it("detects unused dead exports as L1 by default", async () => {
    const repo = makeTempRepo({
      srcFiles: {
        "src/domain/math.ts": "export const used = 1;\nexport const unusedHelper = 2;\n",
        "src/entrypoints/cli.ts": 'import { used } from "../domain/math.js";\nconsole.log(used);\n',
      },
    });
    const res = await run({ repoRoot: repo, archConfig: { baseline_ref: "main" }, env: {} });
    assert.equal(res.ok, true);
    const dead = res.violations.filter((v) => v.ruleId === "dead-export" && v.severity === "L1");
    assert.equal(dead.length, 1);
    assert.match(dead[0].message, /unusedHelper/);
  });
});
