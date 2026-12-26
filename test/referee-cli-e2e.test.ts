import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectFastTests, parseNodeTestTap } from "../scripts/referee/slots/05-test-fast.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function allTestFiles(): string[] {
  return readdirSync(join(ROOT, "test"))
    .filter((n) => n.endsWith(".test.ts"))
    .map((n) => `test/${n}`)
    .sort();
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

test("parseNodeTestTap 正常解析与崩溃/0 用例硬兜底", () => {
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

test("verify:fast 带 override 通过且写入 metrics.jsonl；不带 override 被 00-guard 拦截", () => {
  const metricsPath = join(ROOT, ".harness/metrics.jsonl");
  const okOut = execFileSync(process.execPath, ["scripts/referee/verify-fast.ts"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      YUGANG_REFEREE_INNER_TEST: "1",
      YUGANG_ALLOW_PROTECTED_EDIT: "1",
      YUGANG_ALLOW_KERNEL_EDIT: "1",
    },
  });
  const okLines = okOut.trimEnd().split("\n");
  assert.ok(okLines.length <= 50, `expected <= 50 lines, got ${okLines.length}`);
  assert.match(okLines[0]!, /^\[VERIFY-FAST\] PASS/);
  assert.ok(existsSync(metricsPath));
  const lastMetric = JSON.parse(readFileSync(metricsPath, "utf8").trim().split("\n").at(-1)!) as { overrideActive: boolean };
  assert.equal(lastMetric.overrideActive, true);

  let deniedRc = 0;
  let deniedOut = "";
  try {
    execFileSync(process.execPath, ["scripts/referee/verify-fast.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        YUGANG_REFEREE_INNER_TEST: "1",
        YUGANG_ALLOW_PROTECTED_EDIT: "",
        YUGANG_ALLOW_KERNEL_EDIT: "",
      },
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    deniedRc = e.status ?? 1;
    deniedOut = e.stdout ?? "";
  }
  assert.equal(deniedRc, 1);
  assert.ok(deniedOut.trimEnd().split("\n").length <= 50);
  assert.match(deniedOut, /\[L0:(?:protected-zone-edit|kernel-lock-mismatch)\]/);
});
