import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { manifest, probeEnvironment, run } from "../slots/slot_03_typecheck_and_biome.mjs";

const tmpDirs = [];

function makeTempRepo({ withBins = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot03-"));
  tmpDirs.push(dir);
  if (withBins) {
    const binDir = path.join(dir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "tsc"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "biome"), "#!/bin/sh\n", { mode: 0o755 });
  }
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_03_typecheck_and_biome", () => {
  it("exposes valid manifest and probes tsc/biome binaries", async () => {
    assert.equal(manifest.id, "slot_03_typecheck_and_biome");
    assert.equal(manifest.lane, "fast");
    assert.ok(manifest.budgetMs > 0);

    const missing = makeTempRepo({ withBins: false });
    const failProbe = await probeEnvironment({ repoRoot: missing });
    assert.equal(failProbe.status, "fail");
    assert.ok(failProbe.fixHint);

    const ready = makeTempRepo({ withBins: true });
    const okProbe = await probeEnvironment({ repoRoot: ready });
    assert.equal(okProbe.status, "ok");
  });

  it("returns ok=true when mocked tsc and biome both succeed", async () => {
    const repo = makeTempRepo();
    const res = await run({
      repoRoot: repo,
      execTool: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it("reports L0 typecheck-failed with fixHint when tsc fails", async () => {
    const repo = makeTempRepo();
    const res = await run({
      repoRoot: repo,
      execTool: async (bin) => {
        if (bin.endsWith("tsc")) {
          return { exitCode: 2, timedOut: false, stdout: "src/a.ts(1,1): error TS2322: bad type\n", stderr: "" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, false);
    const v = res.violations.find((item) => item.ruleId === "typecheck-failed");
    assert.ok(v);
    assert.equal(v.severity, "L0");
    assert.ok(v.fixHint);
    assert.ok(res.fixHint);
  });

  it("reports L0 biome-check-failed with fixHint when biome fails", async () => {
    const repo = makeTempRepo();
    const res = await run({
      repoRoot: repo,
      execTool: async (bin) => {
        if (bin.endsWith("biome")) {
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "src/a.ts format error\n" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, false);
    const v = res.violations.find((item) => item.ruleId === "biome-check-failed");
    assert.ok(v);
    assert.equal(v.severity, "L0");
    assert.ok(v.fixHint);
    assert.ok(res.fixHint);
  });

  it("reports missing-tool-binary when tsc or biome is absent", async () => {
    const repo = makeTempRepo({ withBins: false });
    const res = await run({
      repoRoot: repo,
      execTool: async () => {
        throw new Error("should not be called");
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.violations.filter((v) => v.ruleId === "missing-tool-binary" && v.severity === "L0").length, 2);
  });
});
