/**
 * L2 thin CLI entrypoint for `npm run verify:fast`.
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
import { slotTypecheckFast } from "./slots/03-typecheck.ts";
import { slotPrompts } from "./slots/04-prompts.ts";
import { slotTestFast } from "./slots/05-test-fast.ts";

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const spec = JSON.parse(readFileSync(join(repoRoot, "spec", "architecture.json"), "utf8")) as ArchitectureSpec;
  const noCache = process.argv.includes("--no-cache");

  const outcome = await runSlots({
    repoRoot,
    lane: "fast",
    spec,
    noCache,
    concurrency: 4,
    slots: [slotGuard, slotAstGrep, slotArchContracts, slotTypecheckFast, slotPrompts, slotTestFast],
  });

  const report = distillReport({
    mode: "VERIFY-FAST",
    durationMs: outcome.durationMs,
    slots: outcome.slots,
    skippedCount: outcome.skippedCount,
    maxConditionalSkips: spec.slo.max_conditional_skips,
    maxLines: spec.slo.max_stdout_lines,
  });

  const metricsPath = process.env.YUGANG_REFEREE_METRICS_PATH || join(repoRoot, ".harness", "metrics.jsonl");
  appendMetric(metricsPath, {
    ts: new Date().toISOString(),
    lane: "fast",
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
