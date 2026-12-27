/**
 * L3 slot 01: ast-grep structural policy scanner.
 */
import type { SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";
import { writeRawLog } from "../kernel/distiller.ts";
import { runProc } from "./proc.ts";

interface AstGrepMatch {
  ruleId?: string;
  file?: string;
  message?: string;
  note?: string;
  severity?: string;
  range?: { start?: { line?: number } };
}

function defaultAstGrepBin(): string {
  return process.env.AST_GREP_BIN || "ast-grep";
}

export function createAstGrepSlot(bin: string = defaultAstGrepBin()): SlotRunner {
  return {
    manifest: {
      id: "01-ast-grep",
      lanes: ["fast", "gate"],
      budgetMs: 1500,
      cacheable: true,
    },
    async run(ctx: SlotContext): Promise<SlotResult> {
      const started = performance.now();
      const fail = (rule: string, message: string, fixHint: string, rawLogPath?: string): SlotResult => ({
        slotId: "01-ast-grep",
        ok: false,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: 0,
        targetsTotal: 1,
        skippedCount: 0,
        violations: [{ severity: "L0", slotId: "01-ast-grep", rule, file: "sgconfig.yml", line: 1, message, fixHint }],
        failures: [],
        rawLogPath,
      });
      const proc = await runProc(bin, ["scan", "--json"], { cwd: ctx.repoRoot, maxBuffer: 16 * 1024 * 1024 });
      if (proc.error?.code === "ENOENT") {
        return fail("ast-grep-missing", `ast-grep binary not found (${bin})`, "install ast-grep (e.g. `brew install ast-grep`) or set AST_GREP_BIN");
      }
      // ast-grep exits non-zero when matches are found; parse stdout JSON if present
      if (proc.error || !proc.stdout.trim().startsWith("[")) {
        const rawLogPath = writeRawLog(ctx.logDir, "01-ast-grep", `${proc.error?.message ?? ""}\n${proc.stderr}`);
        return fail("ast-grep-error", proc.error?.message.split("\n")[0] ?? "ast-grep execution failed", `inspect raw log ${rawLogPath}`, rawLogPath);
      }
      const stdout = proc.stdout;

      let matches: AstGrepMatch[] = [];
      try {
        matches = stdout.trim() ? (JSON.parse(stdout) as AstGrepMatch[]) : [];
      } catch (err) {
        const rawLogPath = writeRawLog(ctx.logDir, "01-ast-grep", stdout);
        return fail("ast-grep-parse-error", err instanceof Error ? err.message : String(err), `inspect raw log ${rawLogPath}`, rawLogPath);
      }

      const violations: Violation[] = matches.map((m) => ({
        severity: m.severity === "warning" ? "L1" : "L0",
        slotId: "01-ast-grep",
        rule: m.ruleId ?? "ast-grep-rule",
        file: m.file ?? ".",
        line: (m.range?.start?.line ?? 0) + 1,
        message: m.message ?? "ast-grep policy violation",
        fixHint: m.note ?? `run \`ast-grep scan\` to inspect ${m.ruleId ?? "rule"}`,
      }));
      const ok = !violations.some((v) => v.severity === "L0");
      return {
        slotId: "01-ast-grep",
        ok,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: ok ? 1 : 0,
        targetsTotal: 1,
        skippedCount: 0,
        violations,
        failures: [],
        repro: "ast-grep scan",
      };
    },
  };
}

export const slotAstGrep: SlotRunner = createAstGrepSlot();
