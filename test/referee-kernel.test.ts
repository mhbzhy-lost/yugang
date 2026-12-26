import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_FIELD_CHARS,
  MAX_STDOUT_LINES,
  type SlotResult,
  type TelemetryRecord,
  type Violation,
} from "../scripts/referee/kernel/contracts.ts";
import { stripJsCommentsAndStrings } from "../scripts/referee/kernel/lexer.ts";
import {
  clipField,
  distillReport,
  writeRawLog,
} from "../scripts/referee/kernel/distiller.ts";
import {
  appendMetric,
  readMetrics,
} from "../scripts/referee/kernel/telemetry.ts";

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-kernel-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("distillReport 通过时首行严格匹配契约且 ok=true", () => {
  const slots: SlotResult[] = [
    {
      slotId: "00-guard",
      ok: true,
      durationMs: 42,
      targetsPassed: 3,
      targetsTotal: 3,
      skippedCount: 0,
      violations: [],
      failures: [],
    },
  ];
  const report = distillReport({
    mode: "VERIFY-FAST",
    durationMs: 123,
    slots,
    skippedCount: 0,
  });
  assert.equal(report.ok, true);
  assert.equal(report.targetsPassed, 3);
  assert.equal(report.targetsTotal, 3);
  const firstLine = report.text.split("\n")[0];
  assert.equal(firstLine, "[VERIFY-FAST] PASS (0.123 s) | targets=3/3 | skipped=0");
});

test("distillReport 存在 L0 违规与失败 target 时确定性排序、截断单字段并输出提示", () => {
  const longMsg = "x".repeat(260);
  const v1: Violation = {
    severity: "L0",
    slotId: "02-arch",
    rule: "layer-order",
    file: "src/lib/z.ts",
    line: 10,
    message: "layer breach z",
    fixHint: "move import out",
  };
  const v2: Violation = {
    severity: "L0",
    slotId: "01-ast-grep",
    rule: "no-eval",
    file: "src/a.ts",
    line: 3,
    message: longMsg,
    fixHint: "remove eval",
  };
  const v3: Violation = {
    severity: "L1",
    slotId: "01-ast-grep",
    rule: "budget-breach",
    file: "src/b.ts",
    line: 1,
    message: "slow slot",
  };
  const report = distillReport({
    mode: "VERIFY-GATE",
    durationMs: 2500,
    skippedCount: 1,
    maxConditionalSkips: 12,
    slots: [
      {
        slotId: "02-arch",
        ok: false,
        durationMs: 100,
        targetsPassed: 0,
        targetsTotal: 2,
        skippedCount: 0,
        violations: [v1],
        failures: [
          {
            name: "test/sample.test.ts::boom",
            firstErrorLine: "AssertionError: expected 1 to equal 2",
          },
        ],
        repro: "node --test test/sample.test.ts",
        rawLogPath: ".harness/logs/sample.log",
      },
      {
        slotId: "01-ast-grep",
        ok: false,
        durationMs: 50,
        targetsPassed: 1,
        targetsTotal: 1,
        skippedCount: 0,
        violations: [v3, v2],
        failures: [],
      },
    ],
  });
  assert.equal(report.ok, false);
  const lines = report.text.split("\n");
  assert.match(lines[0]!, /^\[VERIFY-GATE\] FAIL \(2\.500 s\) \| targets=1\/3 \| skipped=1$/);
  const idxV2 = report.text.indexOf("[L0:no-eval] src/a.ts:3:");
  const idxV1 = report.text.indexOf("[L0:layer-order] src/lib/z.ts:10:");
  const idxV3 = report.text.indexOf("[L1:budget-breach] src/b.ts:1:");
  assert.ok(idxV2 > 0 && idxV1 > idxV2 && idxV3 > idxV1);
  assert.match(report.text, /fix_hint: remove eval/);
  assert.match(report.text, /AssertionError: expected 1 to equal 2/);
  assert.match(report.text, /repro: node --test test\/sample\.test\.ts/);
  assert.match(report.text, /raw_log: \.harness\/logs\/sample\.log/);
  assert.ok(clipField(longMsg).length <= MAX_FIELD_CHARS);
  assert.ok(clipField(longMsg).endsWith("…"));
});

test("distillReport 注入 120 条违规时输出严格 <= 50 行并标注剩余条数", () => {
  const violations: Violation[] = Array.from({ length: 120 }, (_, i) => ({
    severity: "L0" as const,
    slotId: "01-ast-grep",
    rule: "rule-x",
    file: `src/f-${String(i).padStart(3, "0")}.ts`,
    line: i + 1,
    message: `violation ${i}`,
    fixHint: `fix ${i}`,
  }));
  const report = distillReport({
    mode: "VERIFY-FAST",
    durationMs: 300,
    skippedCount: 0,
    slots: [
      {
        slotId: "01-ast-grep",
        ok: false,
        durationMs: 300,
        targetsPassed: 0,
        targetsTotal: 1,
        skippedCount: 0,
        violations,
        failures: [],
        rawLogPath: ".harness/logs/120.log",
      },
    ],
  });
  assert.equal(report.ok, false);
  const lines = report.text.split("\n");
  assert.ok(lines.length <= MAX_STDOUT_LINES, `expected <= ${MAX_STDOUT_LINES}, got ${lines.length}`);
  assert.equal(report.lines, lines.length);
  const last = lines[lines.length - 1]!;
  assert.match(last, /truncated/i);
  assert.match(last, /\.harness\/logs\/120\.log/);
});

test("distillReport 在 targetsTotal===0 时强制 FAIL 并注入 zero-targets", () => {
  const report = distillReport({
    mode: "VERIFY-FAST",
    durationMs: 10,
    skippedCount: 0,
    slots: [
      {
        slotId: "05-test-fast",
        ok: true,
        durationMs: 10,
        targetsPassed: 0,
        targetsTotal: 0,
        skippedCount: 0,
        violations: [],
        failures: [],
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.match(report.text, /\[L0:zero-targets\]/);
});

test("distillReport 校验条件 skipped 上限", () => {
  const baseSlot: SlotResult = {
    slotId: "06-full-gate",
    ok: true,
    durationMs: 1000,
    targetsPassed: 10,
    targetsTotal: 10,
    skippedCount: 12,
    violations: [],
    failures: [],
  };
  const pass = distillReport({
    mode: "VERIFY-GATE",
    durationMs: 1000,
    slots: [baseSlot],
    skippedCount: 12,
    maxConditionalSkips: 12,
  });
  assert.equal(pass.ok, true);

  const fail = distillReport({
    mode: "VERIFY-GATE",
    durationMs: 1000,
    slots: [{ ...baseSlot, skippedCount: 13 }],
    skippedCount: 13,
    maxConditionalSkips: 12,
  });
  assert.equal(fail.ok, false);
  assert.match(fail.text, /\[L0:skip-budget-exceeded\]/);
});

test("stripJsCommentsAndStrings 保留嵌套模板表达式与正则字面量后续代码且行号零漂移", () => {
  const source = [
    "// assert.ok(1)",
    "/* test.skip('block') */",
    'const s = "assert.equal(a, b)";',
    "const t = `head ${assert.ok(x)} tail ${`inner ${assert.equal(y, 1)}`}`;",
    "const re = /[\"']/;",
    "assert.ok(re.test(\"'\"));",
  ].join("\n");

  const stripped = stripJsCommentsAndStrings(source);
  const srcLines = source.split("\n");
  const outLines = stripped.split("\n");
  assert.equal(outLines.length, srcLines.length);

  assert.doesNotMatch(outLines[0]!, /assert\.ok/);
  assert.doesNotMatch(outLines[1]!, /test\.skip/);
  assert.doesNotMatch(outLines[2]!, /assert\.equal/);
  assert.match(outLines[3]!, /assert\.ok\(x\)/);
  assert.match(outLines[3]!, /assert\.equal\(y, 1\)/);
  assert.match(outLines[5]!, /assert\.ok\(re\.test\(/);

  // Regex after ) / } and unterminated quote newline reset
  const tricky = [
    "if (cond) /[\"']/.test(s); assert.ok(1);",
    'const broken = "unterminated',
    "assert.ok(2);",
  ].join("\n");
  const trickyOut = stripJsCommentsAndStrings(tricky).split("\n");
  assert.match(trickyOut[0]!, /assert\.ok\(1\)/);
  assert.match(trickyOut[2]!, /assert\.ok\(2\)/);
});

test("writeRawLog 与 telemetry append/read 行为正确", () => {
  withTmp((dir) => {
    const logPath = writeRawLog(join(dir, "logs"), "01-ast-grep", "raw content\nline2", new Date("2026-12-26T04:00:00.000Z"));
    assert.equal(readFileSync(logPath, "utf8"), "raw content\nline2");

    const metricsPath = join(dir, "metrics.jsonl");
    const rec: TelemetryRecord = {
      ts: "2026-12-26T04:00:00.000Z",
      lane: "fast",
      ok: true,
      durationMs: 456,
      stdoutLines: 1,
      targetsPassed: 5,
      targetsTotal: 5,
      skippedCount: 0,
      overrideActive: false,
      slots: [{ slotId: "00-guard", ok: true, durationMs: 20, cached: false }],
    };
    appendMetric(metricsPath, rec);
    appendMetric(metricsPath, { ...rec, durationMs: 789 });
    const all = readMetrics(metricsPath);
    assert.equal(all.length, 2);
    const last1 = readMetrics(metricsPath, 1);
    assert.equal(last1.length, 1);
    assert.equal(last1[0]!.durationMs, 789);
  });
});
