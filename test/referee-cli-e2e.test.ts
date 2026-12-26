import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { slotGuard } from "../scripts/referee/slots/00-guard.ts";
import { selectFastTests, parseNodeTestTap } from "../scripts/referee/slots/05-test-fast.ts";
import type { ArchitectureSpec } from "../scripts/referee/kernel/contracts.ts";
import { distillReport } from "../scripts/referee/kernel/distiller.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function allTestFiles(): string[] {
  return readdirSync(join(ROOT, "test"))
    .filter((n) => n.endsWith(".test.ts"))
    .map((n) => `test/${n}`)
    .sort();
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("selectFastTests 反向依赖索引与空变更兜底", () => {
  const tests = allTestFiles();
  const core = ["test/index-registration.test.ts", "test/referee-kernel.test.ts"];

  const libHit = selectFastTests({
    repoRoot: ROOT,
    changedFiles: ["src/lib/http.ts"],
    allTestFiles: tests,
    coreContracts: core,
  });
  assert.ok(libHit.includes("test/lib-shared.test.ts"), `expected lib-shared in ${libHit.join(",")}`);

  const qqHit = selectFastTests({
    repoRoot: ROOT,
    changedFiles: ["src/adapters/qq/index.ts"],
    allTestFiles: tests,
    coreContracts: core,
  });
  assert.ok(qqHit.includes("test/qq-adapter.test.ts"), `expected qq-adapter in ${qqHit.join(",")}`);

  const guardHit = selectFastTests({
    repoRoot: ROOT,
    changedFiles: ["scripts/referee/kernel/guard.ts"],
    allTestFiles: tests,
    coreContracts: core,
  });
  assert.ok(guardHit.includes("test/referee-guard.test.ts"), `expected referee-guard in ${guardHit.join(",")}`);

  const empty = selectFastTests({
    repoRoot: ROOT,
    changedFiles: [],
    allTestFiles: tests,
    coreContracts: core,
  });
  assert.ok(empty.length >= core.length);
  for (const c of core) assert.ok(empty.includes(c));
});

test("parseNodeTestTap 正常解析、缩进子测试 YAML 块解包与崩溃/0 用例硬兜底", () => {
  const okTap = [
    "TAP version 13",
    "ok 1 - alpha",
    "ok 2 - beta # SKIP optional binary",
    "# tests 2",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 1",
    "# todo 0",
  ].join("\n");
  const parsed = parseNodeTestTap({ stdout: okTap, stderr: "", exitCode: 0, signal: null });
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.failed, 0);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.todo, 0);
  assert.equal(parsed.cancelled, 0);
  assert.equal(parsed.failures.length, 0);

  // Indented subtest with multiline YAML block header |-
  const indented = [
    "TAP version 13",
    "    not ok 1 - nested boom",
    "      ---",
    "      error: |-",
    "        AssertionError: expected 1 to equal 2",
    "      ...",
    "# tests 1",
    "# pass 0",
    "# fail 1",
  ].join("\n");
  const indParsed = parseNodeTestTap({ stdout: indented, stderr: "", exitCode: 1, signal: null });
  assert.equal(indParsed.failures.length, 1);
  assert.equal(indParsed.failures[0]!.name, "nested boom");
  assert.match(indParsed.failures[0]!.firstErrorLine, /AssertionError: expected 1 to equal 2/);

  // 顶层 import 崩溃：exitCode=1 且无汇总行
  const crashed = parseNodeTestTap({
    stdout: "",
    stderr: "SyntaxError: Unexpected token",
    exitCode: 1,
    signal: null,
  });
  assert.ok(crashed.failures.length >= 1);

  // 0 用例且 exitCode=0 也必须失败
  const zero = parseNodeTestTap({
    stdout: "TAP version 13\n# tests 0\n# pass 0\n# fail 0\n",
    stderr: "",
    exitCode: 0,
    signal: null,
  });
  assert.ok(zero.failures.length >= 1);

  // 被信号杀死必须失败
  const signaled = parseNodeTestTap({
    stdout: okTap,
    stderr: "",
    exitCode: null,
    signal: "SIGKILL",
  });
  assert.ok(signaled.failures.length >= 1);
});

test("verify:harness 当前仓库退出码 0", () => {
  const out = execFileSync(process.execPath, ["scripts/referee/verify-harness.ts"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.match(out, /\[VERIFY-HARNESS\] PASS/);
});

test("隔离临时仓下 00-guard 无 override 必拦截、带 override 通过，不污染真实 metrics.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-e2e-iso-"));
  try {
    const spec = JSON.parse(readFileSync(join(ROOT, "spec/architecture.json"), "utf8")) as ArchitectureSpec;
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });

    const kernelSrc = "export const K = 1;\n";
    writeRel(dir, "AGENTS.md", "# AGENTS\n## 1. Entry\n");
    writeRel(dir, "scripts/referee/kernel/contracts.ts", kernelSrc);
    writeRel(dir, "spec/kernel.lock", `${JSON.stringify({ "scripts/referee/kernel/contracts.ts": sha256(kernelSrc) }, null, 2)}\n`);
    writeRel(dir, "spec/architecture.json", `${JSON.stringify(spec, null, 2)}\n`);
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: base"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "feat/dirty-protected"], { cwd: dir, stdio: "ignore" });
    writeRel(dir, "AGENTS.md", "# AGENTS dirty\n## 1. Entry\n");

    const denied = await slotGuard.run({
      repoRoot: dir,
      spec,
      changedFiles: ["AGENTS.md"],
      logDir: join(dir, ".harness/logs"),
      baseRef: "main",
      onMainHead: false,
      env: {},
    });
    const deniedReport = distillReport({
      mode: "VERIFY-FAST",
      durationMs: denied.durationMs,
      slots: [denied],
      skippedCount: 0,
    });
    assert.equal(deniedReport.ok, false);
    assert.ok(deniedReport.lines <= 50);
    assert.match(deniedReport.text, /\[L0:protected-zone-edit\]/);

    const allowed = await slotGuard.run({
      repoRoot: dir,
      spec,
      changedFiles: ["AGENTS.md"],
      logDir: join(dir, ".harness/logs"),
      baseRef: "main",
      onMainHead: false,
      env: { YUGANG_ALLOW_PROTECTED_EDIT: "1" },
    });
    assert.equal(allowed.ok, true);
    assert.equal(existsSync(join(dir, ".harness/metrics.jsonl")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
