/**
 * L2 thin CLI entrypoint for `npm run verify:gate`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_FAIL, EXIT_PASS, type ArchitectureSpec } from "./kernel/contracts.ts";
import { distillReport } from "./kernel/distiller.ts";
import { runSlots } from "./kernel/scheduler.ts";
import { appendMetric } from "./kernel/telemetry.ts";
import { slotGuard } from "./slots/00-guard.ts";
import { slotAstGrep } from "./slots/01-ast-grep.ts";
import { slotArchContracts } from "./slots/02-arch-contracts.ts";
import { slotTypecheckFast, slotTypecheckRatchet } from "./slots/03-typecheck.ts";
import { slotPrompts } from "./slots/04-prompts.ts";
import { slotFullGate } from "./slots/06-full-gate.ts";

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const spec = JSON.parse(readFileSync(join(repoRoot, "spec", "architecture.json"), "utf8")) as ArchitectureSpec;

  const outcome = await runSlots({
    repoRoot,
    lane: "gate",
    spec,
    noCache: true,
    concurrency: 4,
    slots: [
      slotGuard,
      slotAstGrep,
      slotArchContracts,
      slotTypecheckFast,
      slotTypecheckRatchet,
      slotPrompts,
      slotFullGate,
    ],
  });

  const report = distillReport({
    mode: "VERIFY-GATE",
    durationMs: outcome.durationMs,
    slots: outcome.slots,
    skippedCount: outcome.skippedCount,
    maxConditionalSkips: spec.slo.max_conditional_skips,
    maxLines: spec.slo.max_stdout_lines,
  });

  appendMetric(join(repoRoot, ".harness", "metrics.jsonl"), {
    ts: new Date().toISOString(),
    lane: "gate",
    ok: report.ok,
    durationMs: outcome.durationMs,
    stdoutLines: report.lines,
    targetsPassed: report.targetsPassed,
    targetsTotal: report.targetsTotal,
    skippedCount: outcome.skippedCount,
    overrideActive: outcome.overrideActive,
    slots: outcome.slots.map((s) => ({
      slotId: s.slotId,
      ok: s.ok,
      durationMs: s.durationMs,
      cached: Boolean(s.cached),
    })),
  });

  console.log(report.text);
  process.exit(report.ok ? EXIT_PASS : EXIT_FAIL);
}

await main();
