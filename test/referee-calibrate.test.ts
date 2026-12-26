import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArchitectureSpec, TelemetryRecord } from "../scripts/referee/kernel/contracts.ts";
import {
  auditSlo,
  classifyAutopsyEvents,
  parseAutopsyLimit,
  runCanarySuite,
} from "../scripts/referee/calibrate.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = JSON.parse(readFileSync(join(ROOT, "spec/architecture.json"), "utf8")) as ArchitectureSpec;

test("auditSlo 精准识别超 10s、超 50 行、超条件 skip 与 override 违约", () => {
  const records: TelemetryRecord[] = [
    {
      ts: "2026-12-26T04:00:00Z",
      lane: "fast",
      ok: true,
      durationMs: 12000,
      stdoutLines: 55,
      targetsPassed: 10,
      targetsTotal: 10,
      skippedCount: 15,
      overrideActive: true,
      slots: [],
    },
  ];
  const res = auditSlo(records, SPEC);
  assert.equal(res.ok, false);
  const codes = new Set(res.breaches.map((b) => b.code));
  assert.ok(codes.has("verify_fast_duration_slo"));
  assert.ok(codes.has("stdout_lines_slo"));
  assert.ok(codes.has("skip_budget_slo"));
  assert.ok(codes.has("override_used"));
});

test("classifyAutopsyEvents 精准命中 6 大归因分类", () => {
  const synthetic = [
    { type: "tool_result", name: "grep", content: "ENOENT: no such file" },
    { type: "tool_result", name: "bash", content: "x\n".repeat(120) },
    { type: "tool_result", name: "edit", content: "Target not found" },
    { type: "tool_result", name: "bash", content: "ASSERTION_FAIL: expected 1 to equal 2" },
    { type: "tool_result", name: "bash", content: "检测到正在运行的鱼进程" },
    { type: "turn_end", status: "max_turns" },
  ];
  const summary = classifyAutopsyEvents(synthetic);
  assert.ok(summary.counts.discovery_friction >= 1);
  assert.ok(summary.counts.observation_noise >= 1);
  assert.ok(summary.counts.action_trap >= 1);
  assert.ok(summary.counts.verifier_gap >= 1);
  assert.ok(summary.counts.state_leakage >= 1);
  assert.ok(summary.counts.genuine_model_limit >= 1);
  assert.ok(summary.recommendations.length >= 1);
});

test("parseAutopsyLimit 对非法或非正整数回退默认值杜绝 NaN", () => {
  assert.equal(parseAutopsyLimit(undefined), 20);
  assert.equal(parseAutopsyLimit("10"), 10);
  assert.equal(parseAutopsyLimit("abc"), 20);
  assert.equal(parseAutopsyLimit("-5"), 20);
  assert.equal(parseAutopsyLimit("0"), 20);
  assert.equal(parseAutopsyLimit("3.5"), 20);
});

test("runCanarySuite 使用最小合成夹具在 <2s 内验证 4/4 故障拦截", async () => {
  const res = await runCanarySuite(SPEC);
  assert.equal(res.ok, true, `canary failed: ${JSON.stringify(res.cases)}`);
  assert.equal(res.caught, 4);
  assert.equal(res.total, 4);
  assert.ok(res.durationMs < 2000, `canary took ${res.durationMs}ms`);
});
