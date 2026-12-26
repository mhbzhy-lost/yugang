import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArchitectureSpec, SlotContext } from "../scripts/referee/kernel/contracts.ts";
import { createAstGrepSlot, slotAstGrep } from "../scripts/referee/slots/01-ast-grep.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = JSON.parse(readFileSync(join(ROOT, "spec/architecture.json"), "utf8")) as ArchitectureSpec;

function makeCtx(repoRoot: string): SlotContext {
  return {
    repoRoot,
    spec: SPEC,
    changedFiles: [],
    logDir: join(repoRoot, ".harness/logs"),
    baseRef: null,
    onMainHead: true,
    env: {},
  };
}

function writeFileRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("slotAstGrep 在当前真实仓库返回 0 违规且 targetsPassed >= 1", async () => {
  const res = await slotAstGrep.run(makeCtx(ROOT));
  assert.equal(res.ok, true, `unexpected violations: ${JSON.stringify(res.violations)}`);
  assert.equal(res.violations.length, 0);
  assert.ok(res.targetsPassed >= 1);
});

test("slotAstGrep 精准检出 6 类违规样本且附 fixHint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-sg-"));
  try {
    cpSync(join(ROOT, "sgconfig.yml"), join(dir, "sgconfig.yml"));
    cpSync(join(ROOT, "rules"), join(dir, "rules"), { recursive: true });
    cpSync(join(ROOT, "rules-tests"), join(dir, "rules-tests"), { recursive: true });

    writeFileRel(dir, "src/ts-ignore-sample.ts", "// @ts-ignore\nexport const a = 1;\n");
    writeFileRel(
      dir,
      "test/skip-sample.test.ts",
      [
        'test("a", { timeout: 100, skip: true }, () => {});',
        'test("b", { skip: "reason" }, () => {});',
        'test.todo("c");',
        'test.only("d", () => {});',
      ].join("\n"),
    );
    writeFileRel(dir, "src/tools/foo/tool.ts", 'import { execSync } from "node:child_process";\nexport const f = execSync;\n');
    writeFileRel(dir, "src/var-sample.ts", 'import { join } from "node:path";\nexport const p = join("/tmp", "var");\n');
    writeFileRel(dir, "src/eval-sample.ts", 'export const r = eval("1+1");\n');
    writeFileRel(dir, "src/exit-sample.ts", "export function die() { process.exit(1); }\n");

    const res = await slotAstGrep.run(makeCtx(dir));
    assert.equal(res.ok, false);
    const rules = new Set(res.violations.map((v) => v.rule));
    for (const expected of [
      "no-ts-ignore-nocheck",
      "no-hard-test-skip",
      "no-child-process-in-tools",
      "no-direct-var-path",
      "no-eval-or-new-function",
      "no-process-exit-in-business",
    ]) {
      assert.ok(rules.has(expected), `missing rule ${expected}; got ${Array.from(rules).join(", ")}`);
    }
    assert.ok(res.violations.every((v) => Boolean(v.fixHint)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("缺失 ast-grep 二进制时报 L0 ast-grep-missing 与安装提示", async () => {
  const slot = createAstGrepSlot("/nonexistent/ast-grep-bin");
  const res = await slot.run(makeCtx(ROOT));
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.severity === "L0" && v.rule === "ast-grep-missing" && Boolean(v.fixHint)));
});
