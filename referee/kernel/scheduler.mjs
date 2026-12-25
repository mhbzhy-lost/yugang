import { createExecTool, makeTargetResult, makeViolation } from "./contracts.mjs";

async function runSingleSlot(slot, ctx, lane) {
  const id = slot.manifest.id;
  const budgetMs = Number(slot.manifest.budgetMs || 10000);
  const controller = new AbortController();
  const startedAt = performance.now();
  let timer = null;

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ __timeout: true });
    }, budgetMs);
    if (typeof timer.unref === "function") timer.unref();
  });

  const slotCtx = {
    ...ctx,
    execTool: ctx.execTool || createExecTool(),
    signal: controller.signal,
  };

  try {
    const raceResult = await Promise.race([slot.run(slotCtx), timeoutPromise]);
    const durationMs = Math.round(performance.now() - startedAt);
    if (raceResult && raceResult.__timeout) {
      const msg = `slot ${id} timed out after ${budgetMs}ms`;
      return makeTargetResult({
        id,
        lane,
        ok: false,
        durationMs,
        executed: true,
        firstErrorLine: msg,
        fixHint: `Optimize ${id} or inspect blocking subprocesses.`,
        rawOutput: msg,
        violations: [
          makeViolation({
            ruleId: "slot-timeout",
            severity: "L0",
            message: msg,
            fixHint: `Reduce runtime of ${id} below ${budgetMs}ms.`,
          }),
        ],
      });
    }
    return makeTargetResult({
      ...raceResult,
      id: raceResult?.id || id,
      lane: raceResult?.lane || lane,
      durationMs: raceResult?.durationMs ?? durationMs,
      executed: raceResult?.executed ?? true,
    });
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    const message = err instanceof Error ? `${err.message}\n${err.stack || ""}`.trim() : String(err);
    const firstLine = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0];
    return makeTargetResult({
      id,
      lane,
      ok: false,
      durationMs,
      executed: true,
      firstErrorLine: firstLine,
      fixHint: `Fix uncaught exception in slot ${id}.`,
      rawOutput: message,
      violations: [
        makeViolation({
          ruleId: "slot-exception",
          severity: "L0",
          message: `slot ${id} threw: ${firstLine}`,
          fixHint: `Handle error cleanly inside ${id}.`,
        }),
      ],
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runSlots({ slots = [], lane = "fast", ctx = {}, filterIds = [] }) {
  const startedAt = performance.now();
  const hasFilter = Array.isArray(filterIds) && filterIds.length > 0;
  const authoritative = !hasFilter;
  const selected = hasFilter ? slots.filter((s) => filterIds.includes(s.manifest.id)) : slots;

  if (selected.length === 0) {
    const msg = hasFilter
      ? `filter matched 0 slots: ${filterIds.join(", ")}`
      : `no slots available for lane "${lane}"`;
    const ruleId = hasFilter ? "empty-filter-match" : "no-slots-available";
    return {
      targets: [
        makeTargetResult({
          id: hasFilter ? "filter_match" : "scheduler",
          lane,
          ok: false,
          durationMs: 0,
          executed: false,
          firstErrorLine: msg,
          fixHint: hasFilter ? "Specify valid slot IDs with --filter." : "Check slot registration.",
          rawOutput: msg,
          violations: [
            makeViolation({
              ruleId,
              severity: "L0",
              message: msg,
              fixHint: hasFilter ? "Remove or fix --filter." : "Register at least one slot.",
            }),
          ],
        }),
      ],
      ok: false,
      durationMs: Math.round(performance.now() - startedAt),
      authoritative,
    };
  }

  const settled = await Promise.allSettled(
    selected.map((slot) => runSingleSlot(slot, ctx, slot.manifest.lane || lane)),
  );
  const targets = settled.map((entry, idx) => {
    if (entry.status === "fulfilled") return entry.value;
    const id = selected[idx].manifest.id;
    const msg = (entry.reason instanceof Error ? entry.reason.message : String(entry.reason)).split(/\r?\n/)[0];
    return makeTargetResult({
      id,
      lane: selected[idx].manifest.lane || lane,
      ok: false,
      durationMs: 0,
      executed: true,
      firstErrorLine: msg,
      rawOutput: msg,
      violations: [
        makeViolation({
          ruleId: "slot-rejection",
          severity: "L0",
          message: msg,
          fixHint: `Inspect slot ${id}.`,
        }),
      ],
    });
  });

  const ok = targets.length > 0 && targets.every((t) => t.executed && t.ok);
  return {
    targets,
    ok,
    durationMs: Math.round(performance.now() - startedAt),
    authoritative,
  };
}
