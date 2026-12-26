/**
 * L3 slot 01: ast-grep structural policy scanner.
 */
import { execFileSync } from "node:child_process";
import type { SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";
import { writeRawLog } from "../kernel/distiller.ts";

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
    run(ctx: SlotContext): SlotResult {
      const started = performance.now();
      let stdout = "";
      try {
        stdout = execFileSync(bin, ["scan", "--json"], {
          cwd: ctx.repoRoot,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        if (e.code === "ENOENT") {
          return {
            slotId: "01-ast-grep",
            ok: false,
            durationMs: Math.round(performance.now() - started),
            targetsPassed: 0,
            targetsTotal: 1,
            skippedCount: 0,
            violations: [
              {
                severity: "L0",
                slotId: "01-ast-grep",
                rule: "ast-grep-missing",
                file: "sgconfig.yml",
                line: 1,
                message: `ast-grep binary not found (${bin})`,
                fixHint: "install ast-grep (e.g. `brew install ast-grep`) or set AST_GREP_BIN",
              },
            ],
            failures: [],
          };
        }
        // ast-grep exits non-zero when matches are found; parse stdout JSON if present
        if (typeof e.stdout === "string" && e.stdout.trim().startsWith("[")) {
          stdout = e.stdout;
        } else {
          const rawLogPath = writeRawLog(ctx.logDir, "01-ast-grep", `${e.message}\n${e.stderr ?? ""}`);
          return {
            slotId: "01-ast-grep",
            ok: false,
            durationMs: Math.round(performance.now() - started),
            targetsPassed: 0,
            targetsTotal: 1,
            skippedCount: 0,
            violations: [
              {
                severity: "L0",
                slotId: "01-ast-grep",
                rule: "ast-grep-error",
                file: "sgconfig.yml",
                line: 1,
                message: e.message.split("\n")[0] ?? "ast-grep execution failed",
                fixHint: `inspect raw log ${rawLogPath}`,
              },
            ],
            failures: [],
            rawLogPath,
          };
        }
      }

      let matches: AstGrepMatch[] = [];
      try {
        matches = stdout.trim() ? (JSON.parse(stdout) as AstGrepMatch[]) : [];
      } catch (err) {
        const rawLogPath = writeRawLog(ctx.logDir, "01-ast-grep", stdout);
        return {
          slotId: "01-ast-grep",
          ok: false,
          durationMs: Math.round(performance.now() - started),
          targetsPassed: 0,
          targetsTotal: 1,
          skippedCount: 0,
          violations: [
            {
              severity: "L0",
              slotId: "01-ast-grep",
              rule: "ast-grep-parse-error",
              file: "sgconfig.yml",
              line: 1,
              message: err instanceof Error ? err.message : String(err),
              fixHint: `inspect raw log ${rawLogPath}`,
            },
          ],
          failures: [],
          rawLogPath,
        };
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
