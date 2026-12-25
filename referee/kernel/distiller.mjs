import fs from "node:fs";
import path from "node:path";

export const MAX_LINES = 50;

function oneLine(val) {
  return String(val ?? "").split(/\r?\n/)[0];
}

function writeRawLog(repoRoot, sections) {
  const logsDir = path.join(repoRoot, ".harness", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const fileName = `${process.pid}-${process.hrtime.bigint()}.log`;
  const logPath = path.join(logsDir, fileName);
  fs.writeFileSync(logPath, sections.join("\n"), "utf8");
  return logPath;
}

function formatViolationLine(v) {
  const loc = v.file ? (v.line ? `${v.file}:${v.line}` : v.file) : "";
  const prefix = loc ? `${v.severity} ${v.ruleId} (${loc})` : `${v.severity} ${v.ruleId}`;
  return `  - [${prefix}] ${oneLine(v.message)}`;
}

export function distillReport({
  command,
  repoRoot,
  targets = [],
  violations = [],
  durationMs = 0,
  overrideActive = false,
  authoritative = true,
}) {
  const allViolations = [...violations];
  for (const t of targets) {
    if (Array.isArray(t.violations)) {
      for (const v of t.violations) {
        if (!allViolations.includes(v)) {
          allViolations.push(v);
        }
      }
    }
  }

  const l0Count = allViolations.filter((v) => v.severity === "L0").length;
  const targetsValid = targets.length > 0 && targets.every((t) => t.executed && t.ok);
  const ok = l0Count === 0 && targetsValid;

  const rawSections = [
    `=== ${command} | ok=${ok} | durationMs=${Math.round(durationMs)} | authoritative=${authoritative} ===`,
  ];
  for (const t of targets) {
    rawSections.push(`--- target: ${t.id} (lane=${t.lane}, ok=${t.ok}, executed=${t.executed}, ${t.durationMs}ms) ---`);
    if (t.rawOutput) rawSections.push(t.rawOutput);
  }
  if (allViolations.length > 0) {
    rawSections.push("--- violations ---");
    for (const v of allViolations) {
      rawSections.push(formatViolationLine(v));
      if (v.fixHint) rawSections.push(`    fixHint: ${v.fixHint}`);
    }
  }
  const logPath = writeRawLog(repoRoot, rawSections);

  const lines = [];
  if (overrideActive) {
    lines.push("[ANTI-CHEAT] OVERRIDE ACTIVE (NODE_REFEREE_ALLOW_PROTECTED_EDIT=1)");
  }

  const verdict = ok ? "PASS" : "FAIL";
  const authNote = authoritative ? "" : " | authoritative=false";
  lines.push(
    `[${verdict}] ${command} | targets=${targets.length} | l0=${l0Count} | ${Math.round(durationMs)}ms${authNote}`,
  );

  for (const t of targets) {
    const tag = t.executed ? (t.ok ? "PASS" : "FAIL") : "SKIP";
    lines.push(`  [${tag}] ${t.id} (${t.lane}, ${Math.round(t.durationMs)}ms)`);
    if (!t.ok) {
      if (t.firstErrorLine) lines.push(`    first_error_line: ${oneLine(t.firstErrorLine)}`);
      if (t.reproCmd) lines.push(`    repro_cmd: ${oneLine(t.reproCmd)}`);
      if (t.fixHint) lines.push(`    fix_hint: ${oneLine(t.fixHint)}`);
    }
  }

  const maxViolationLines = Math.max(0, MAX_LINES - lines.length - 3);
  const shownViolations = allViolations.slice(0, maxViolationLines);
  for (const v of shownViolations) {
    lines.push(formatViolationLine(v));
  }
  const remaining = allViolations.length - shownViolations.length;
  if (remaining > 0) {
    lines.push(`  ... (${remaining} more violations omitted; see raw log)`);
  }

  lines.push(`raw_log: ${logPath}`);

  const flat = lines.flatMap((l) => String(l).split(/\r?\n/));
  if (flat.length > MAX_LINES) {
    const head = flat.slice(0, MAX_LINES - 2);
    head.push(`... (output truncated to ${MAX_LINES} lines)`);
    head.push(`raw_log: ${oneLine(logPath)}`);
    return { ok, lines: head, logPath };
  }

  return { ok, lines: flat, logPath };
}
