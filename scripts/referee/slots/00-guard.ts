/**
 * L3 slot 00: Tier-A/B anti-cheat guard slot running in both fast and gate lanes.
 */
import type { SlotContext, SlotResult, SlotRunner } from "../kernel/contracts.ts";
import { runAntiCheatGuards } from "../kernel/guard.ts";

export const slotGuard: SlotRunner = {
  manifest: {
    id: "00-guard",
    lanes: ["fast", "gate"],
    budgetMs: 500,
    cacheable: false,
  },
  run(ctx: SlotContext): SlotResult {
    const started = performance.now();
    const res = runAntiCheatGuards({
      repoRoot: ctx.repoRoot,
      spec: ctx.spec,
      baseRef: ctx.onMainHead ? undefined : ctx.baseRef ?? undefined,
      env: ctx.env,
    });
    const ok = !res.violations.some((v) => v.severity === "L0");
    return {
      slotId: "00-guard",
      ok,
      durationMs: Math.round(performance.now() - started),
      targetsPassed: ok ? 4 : Math.max(0, 4 - new Set(res.violations.map((v) => v.rule)).size),
      targetsTotal: 4,
      skippedCount: 0,
      violations: res.violations,
      failures: [],
    };
  },
};
