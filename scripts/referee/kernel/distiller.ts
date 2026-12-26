/**
 * L1 deterministic output distiller.
 * Keeps stdout bounded to <= 50 lines while archiving full raw logs on disk.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_FIELD_CHARS,
  MAX_STDOUT_LINES,
  type SlotResult,
  type Violation,
} from "./contracts.ts";

export function clipField(value: string, maxChars: number = MAX_FIELD_CHARS): string {
  const singleLine = value.replace(/\r?\n/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  if (maxChars <= 1) return "…";
  return `${singleLine.slice(0, maxChars - 1)}…`;
}

export function writeRawLog(
  logDir: string,
  slotId: string,
  content: string,
  now: Date = new Date(),
): string {
  mkdirSync(logDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const safeSlot = slotId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = join(logDir, `${stamp}-${safeSlot}.log`);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function compareViolations(a: Violation, b: Violation): number {
  const sevA = a.severity === "L0" ? 0 : 1;
  const sevB = b.severity === "L0" ? 0 : 1;
  if (sevA !== sevB) return sevA - sevB;
  if (a.slotId !== b.slotId) return a.slotId.localeCompare(b.slotId);
  if (a.rule !== b.rule) return a.rule.localeCompare(b.rule);
  if (a.file !== b.file) return a.file.localeCompare(b.file);
  return a.line - b.line;
}

export interface DistillOptions {
  mode: "VERIFY-FAST" | "VERIFY-GATE";
  durationMs: number;
  slots: readonly SlotResult[];
  skippedCount: number;
  maxConditionalSkips?: number;
  maxLines?: number;
}

export interface DistilledReport {
  ok: boolean;
  text: string;
  lines: number;
  targetsPassed: number;
  targetsTotal: number;
}

export function distillReport(opts: DistillOptions): DistilledReport {
  const maxLines = opts.maxLines ?? MAX_STDOUT_LINES;
  let targetsPassed = 0;
  let targetsTotal = 0;
  const allViolations: Violation[] = [];
  const allFailures: Array<{
    slotId: string;
    name: string;
    firstErrorLine: string;
    repro?: string;
    rawLogPath?: string;
  }> = [];

  for (const slot of opts.slots) {
    targetsPassed += slot.targetsPassed;
    targetsTotal += slot.targetsTotal;
    for (const v of slot.violations) allViolations.push(v);
    for (const f of slot.failures) {
      allFailures.push({
        slotId: slot.slotId,
        name: f.name,
        firstErrorLine: f.firstErrorLine,
        repro: slot.repro,
        rawLogPath: slot.rawLogPath,
      });
    }
  }

  if (targetsTotal === 0) {
    allViolations.push({
      severity: "L0",
      slotId: "kernel",
      rule: "zero-targets",
      file: ".",
      line: 1,
      message: "no verification targets executed",
      fixHint: "ensure at least one slot runs real targets",
    });
  }

  if (
    opts.maxConditionalSkips !== undefined &&
    opts.skippedCount > opts.maxConditionalSkips
  ) {
    allViolations.push({
      severity: "L0",
      slotId: "kernel",
      rule: "skip-budget-exceeded",
      file: ".",
      line: 1,
      message: `skipped=${opts.skippedCount} exceeds max_conditional_skips=${opts.maxConditionalSkips}`,
      fixHint: "remove unnecessary skips or investigate missing optional binaries",
    });
  }

  allViolations.sort(compareViolations);
  allFailures.sort((a, b) => {
    if (a.slotId !== b.slotId) return a.slotId.localeCompare(b.slotId);
    return a.name.localeCompare(b.name);
  });

  const hasL0 = allViolations.some((v) => v.severity === "L0");
  const anySlotFailed = opts.slots.some((s) => !s.ok);
  const ok = !hasL0 && !anySlotFailed && allFailures.length === 0 && targetsTotal > 0;

  const durationSec = (opts.durationMs / 1000).toFixed(3);
  const status = ok ? "PASS" : "FAIL";
  const header = `[${opts.mode}] ${status} (${durationSec} s) | targets=${targetsPassed}/${targetsTotal} | skipped=${opts.skippedCount}`;

  const bodyBlocks: string[][] = [];
  const rawLogs = new Set<string>();
  for (const s of opts.slots) {
    if (s.rawLogPath) rawLogs.add(s.rawLogPath);
  }

  for (const v of allViolations) {
    const block = [
      `[${v.severity}:${v.rule}] ${clipField(v.file)}:${v.line}: ${clipField(v.message)}`,
    ];
    if (v.fixHint) {
      block.push(`  fix_hint: ${clipField(v.fixHint)}`);
    }
    bodyBlocks.push(block);
  }

  for (const f of allFailures) {
    const block = [
      `[FAIL:${f.slotId}] ${clipField(f.name)}`,
      `  ${clipField(f.firstErrorLine)}`,
    ];
    if (f.repro) block.push(`  repro: ${clipField(f.repro)}`);
    if (f.rawLogPath) block.push(`  raw_log: ${clipField(f.rawLogPath)}`);
    bodyBlocks.push(block);
  }

  const lines: string[] = [header];
  let emittedItems = 0;
  const totalItems = bodyBlocks.length;

  for (const block of bodyBlocks) {
    const remainingAfterThis = totalItems - (emittedItems + 1);
    const reserveForTrunc = remainingAfterThis > 0 ? 1 : 0;
    if (lines.length + block.length + reserveForTrunc > maxLines) {
      break;
    }
    for (const line of block) lines.push(line);
    emittedItems += 1;
  }

  if (emittedItems < totalItems) {
    const omitted = totalItems - emittedItems;
    const logRef = rawLogs.size > 0 ? Array.from(rawLogs).slice(0, 2).join(", ") : "none";
    lines.push(clipField(`... truncated ${omitted} more item(s); raw_log: ${logRef}`));
  } else if (!ok && rawLogs.size > 0 && lines.length < maxLines) {
    const anyPrintedLog = lines.some((l) => l.includes("raw_log:"));
    if (!anyPrintedLog) {
      lines.push(clipField(`raw_log: ${Array.from(rawLogs).join(", ")}`));
    }
  }

  const text = lines.join("\n");
  return {
    ok,
    text,
    lines: lines.length,
    targetsPassed,
    targetsTotal,
  };
}
