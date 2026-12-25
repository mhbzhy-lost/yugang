import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { manifest, probeEnvironment, run } from "../slots/slot_02_docs_and_agents.mjs";

const tmpDirs = [];

function makeCleanRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot02-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".harness"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "guide.md"), "# Guide\n\nSee [agents](../AGENTS.md).\n", "utf8");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Agents\n\nRead [guide](docs/guide.md).\n", "utf8");
  fs.symlinkSync("AGENTS.md", path.join(dir, "CLAUDE.md"));
  fs.writeFileSync(
    path.join(dir, ".harness", "features.json"),
    JSON.stringify({ version: 1, features: [{ id: "f1", title: "One", status: "passing" }] }),
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_02_docs_and_agents", () => {
  it("exposes valid manifest and probes AGENTS.md", async () => {
    assert.equal(manifest.id, "slot_02_docs_and_agents");
    assert.equal(manifest.lane, "fast");
    const repo = makeCleanRepo();
    assert.equal((await probeEnvironment({ repoRoot: repo })).status, "ok");
    fs.unlinkSync(path.join(repo, "AGENTS.md"));
    const miss = await probeEnvironment({ repoRoot: repo });
    assert.equal(miss.status, "fail");
    assert.ok(miss.fixHint);
  });

  it("passes on a clean repository", async () => {
    const repo = makeCleanRepo();
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects AGENTS.md exceeding line cap", async () => {
    const repo = makeCleanRepo();
    const lines = Array.from({ length: 85 }, (_, i) => `line ${i + 1}`).join("\n");
    fs.writeFileSync(path.join(repo, "AGENTS.md"), lines, "utf8");
    const res = await run({ repoRoot: repo, archConfig: { loc_limits: { agents_max_lines: 80 } } });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "agents-max-lines" && v.severity === "L0"));
  });

  it("rejects broken relative markdown links", async () => {
    const repo = makeCleanRepo();
    fs.writeFileSync(path.join(repo, "docs", "guide.md"), "# Guide\n\nBroken [doc](missing.md).\n", "utf8");
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "broken-markdown-link" && v.severity === "L0"));
  });

  it("rejects CLAUDE.md when it is a regular file instead of symlink", async () => {
    const repo = makeCleanRepo();
    fs.unlinkSync(path.join(repo, "CLAUDE.md"));
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "# copy\n", "utf8");
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "claude-symlink-invalid" && v.severity === "L0"));
  });

  it("rejects unknown top-level directories", async () => {
    const repo = makeCleanRepo();
    fs.mkdirSync(path.join(repo, "surprise_dir"), { recursive: true });
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "unknown-top-level-dir" && v.severity === "L0"));
  });

  it("rejects invalid .harness/features.json schema", async () => {
    const repo = makeCleanRepo();
    fs.writeFileSync(
      path.join(repo, ".harness", "features.json"),
      JSON.stringify({ version: 2, features: [{ id: "", title: 123, status: "unknown" }] }),
      "utf8",
    );
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "invalid-features-json" && v.severity === "L0"));
  });
});
