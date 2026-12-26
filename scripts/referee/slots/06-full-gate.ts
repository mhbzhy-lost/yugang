/**
 * L3 slot 06: full gate running all unit tests + itbed self-test.
 */
import { spawnSync } from "node:child_process";
import type { SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";
import { writeRawLog } from "../kernel/distiller.ts";
import { parseNodeTestTap } from "./05-test-fast.ts";

export const slotFullGate: SlotRunner = {
  manifest: {
    id: "06-full-gate",
    lanes: ["gate"],
    budgetMs: 35000,
    cacheable: false,
  },
  run(ctx: SlotContext): SlotResult {
    const started = performance.now();
    const childEnv: NodeJS.ProcessEnv = { ...ctx.env, YUGANG_REFEREE_INNER_TEST: "1" };
    delete childEnv.NODE_TEST_CONTEXT;
    const testProc = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/*.test.ts"], {
      cwd: ctx.repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv,
    });
    const tap = parseNodeTestTap({
      stdout: testProc.stdout ?? "",
      stderr: testProc.stderr ?? "",
      exitCode: testProc.status,
      signal: testProc.signal,
    });

    const itbedProc = spawnSync(process.execPath, ["scripts/itbed/driver.ts", "--self-test"], {
      cwd: ctx.repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: ctx.env,
    });
    const itbedOk = itbedProc.status === 0 && itbedProc.signal === null;

    const violations: Violation[] = [];
    if (tap.todo > 0) {
      violations.push({
        severity: "L0",
        slotId: "06-full-gate",
        rule: "tap-todo-forbidden",
        file: "test/",
        line: 1,
        message: `TAP reported # todo ${tap.todo} (must be 0)`,
        fixHint: "remove todo tests; 0 todo allowed in gate",
      });
    }
    if (tap.cancelled > 0) {
      violations.push({
        severity: "L0",
        slotId: "06-full-gate",
        rule: "tap-cancelled-forbidden",
        file: "test/",
        line: 1,
        message: `TAP reported # cancelled ${tap.cancelled} (must be 0)`,
        fixHint: "fix hanging or crashing test suites",
      });
    }
    const maxSkips = ctx.spec.slo.max_conditional_skips;
    if (tap.skipped > maxSkips) {
      violations.push({
        severity: "L0",
        slotId: "06-full-gate",
        rule: "skip-budget-exceeded",
        file: "test/",
        line: 1,
        message: `TAP reported # skipped ${tap.skipped} > max_conditional_skips ${maxSkips}`,
        fixHint: "investigate newly skipped tests or missing binaries",
      });
    }

    const failures = [...tap.failures];
    if (!itbedOk) {
      const errLine = (itbedProc.stderr || itbedProc.stdout || `exit code ${itbedProc.status}`)
        .trim()
        .split("\n")
        .find((l) => l.trim().length > 0) ?? "itbed self-test failed";
      failures.push({ name: "itbed:self-test", firstErrorLine: errLine });
    }

    const ok =
      failures.length === 0 &&
      !violations.some((v) => v.severity === "L0") &&
      testProc.status === 0 &&
      itbedOk;
    const rawLogPath = ok
      ? undefined
      : writeRawLog(
          ctx.logDir,
          "06-full-gate",
          `=== NODE TEST ===\n${testProc.stdout ?? ""}\n${testProc.stderr ?? ""}\n=== ITBED SELF-TEST ===\n${itbedProc.stdout ?? ""}\n${itbedProc.stderr ?? ""}`,
        );

    return {
      slotId: "06-full-gate",
      ok,
      durationMs: Math.round(performance.now() - started),
      targetsPassed: tap.passed + (itbedOk ? 1 : 0),
      targetsTotal: tap.passed + tap.failed + 1,
      skippedCount: tap.skipped,
      violations,
      failures,
      repro: "npm test && npm run itbed:self-test",
      rawLogPath,
    };
  },
};
