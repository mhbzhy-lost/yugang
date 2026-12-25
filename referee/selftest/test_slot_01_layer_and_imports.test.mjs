import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, it } from "node:test";
import { manifest, probeEnvironment, run } from "../slots/slot_01_layer_and_imports.mjs";

const tmpDirs = [];

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot01-"));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_01_layer_and_imports", () => {
  it("exposes valid manifest and probes src directory", async () => {
    assert.equal(manifest.id, "slot_01_layer_and_imports");
    assert.equal(manifest.lane, "fast");
    const empty = makeTempRepo();
    const miss = await probeEnvironment({ repoRoot: empty });
    assert.equal(miss.status, "fail");
    assert.ok(miss.fixHint);

    fs.mkdirSync(path.join(empty, "src"), { recursive: true });
    const ok = await probeEnvironment({ repoRoot: empty });
    assert.equal(ok.status, "ok");
  });

  it("passes for a valid layered architecture", async () => {
    const repo = makeTempRepo();
    writeFile(repo, "src/domain/types.ts", "export interface Item { id: string }\n");
    writeFile(repo, "src/app/service.ts", 'import type { Item } from "../domain/types.js";\nexport function idOf(x: Item) { return x.id; }\n');
    writeFile(repo, "src/adapters/store.ts", 'import { idOf } from "../app/service.js";\nexport const readId = idOf;\n');
    writeFile(repo, "src/entrypoints/cli.ts", 'import { readId } from "../adapters/store.js";\nconsole.log(readId({ id: "1" }));\n');
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects reverse cross-layer imports from domain to app", async () => {
    const repo = makeTempRepo();
    writeFile(repo, "src/app/helper.ts", "export const x = 1;\n");
    writeFile(repo, "src/domain/bad.ts", 'import { x } from "../app/helper.js";\nexport const y = x;\n');
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "layer-import-violation" && v.severity === "L0"));
  });

  it("rejects forbidden globals in domain layer (Date and process)", async () => {
    const repo = makeTempRepo();
    writeFile(repo, "src/domain/clock.ts", "export const now = () => Date.now();\nexport const env = () => process.env.X;\n");
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    const globals = res.violations.filter((v) => v.ruleId === "domain-forbidden-global" && v.severity === "L0");
    assert.ok(globals.length >= 2);
  });

  it("ignores forbidden globals inside comments and strings in domain", async () => {
    const repo = makeTempRepo();
    writeFile(
      repo,
      "src/domain/pure.ts",
      '// Date.now() and process.env are forbidden here\nexport const note = "Date process Math.random()";\n',
    );
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects @ts-ignore directives in src and tests", async () => {
    const repo = makeTempRepo();
    writeFile(repo, "src/domain/a.ts", "// @ts-ignore\nexport const a: number = 1;\n");
    writeFile(repo, "tests/a.test.ts", "// @ts-ignore\nexport const t = 1;\n");
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    const dirs = res.violations.filter((v) => v.ruleId === "forbidden-directive" && v.severity === "L0");
    assert.equal(dirs.length, 2);
  });

  it("rejects files exceeding layer LOC limit", async () => {
    const repo = makeTempRepo();
    const content = Array.from({ length: 305 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    writeFile(repo, "src/domain/huge.ts", content);
    const res = await run({ repoRoot: repo, archConfig: { loc_limits: { domain: 300 } } });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "loc-limit-exceeded" && v.severity === "L0"));
  });

  it("rejects circular dependencies", async () => {
    const repo = makeTempRepo();
    writeFile(repo, "src/domain/a.ts", 'import { b } from "./b.js";\nexport const a = () => b();\n');
    writeFile(repo, "src/domain/b.ts", 'import { a } from "./a.js";\nexport const b = () => a();\n');
    const res = await run({ repoRoot: repo, archConfig: {} });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "circular-dependency" && v.severity === "L0"));
  });
});
