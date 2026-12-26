/**
 * L3 slot 04: in-process prompt & tool-surface contract verification.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";

export interface PromptMatrixSummaryRow {
  label: string;
  p0Count: number;
  diagnosticCodes: readonly string[];
}

export function evaluatePromptMatrixRows(rows: readonly PromptMatrixSummaryRow[]): Violation[] {
  const violations: Violation[] = [];
  for (const row of rows) {
    if (row.p0Count > 0) {
      violations.push({
        severity: "L0",
        slotId: "04-prompts",
        rule: "prompt-p0",
        file: "prompt/",
        line: 1,
        message: `[${row.label}] P0=${row.p0Count} (${row.diagnosticCodes.join(", ")})`,
        fixHint: "run `npm run prompt:inspect -- --matrix` to inspect P0 prompt diagnostics",
      });
    }
  }
  return violations;
}

async function importRepoModule<T>(repoRoot: string, relPath: string): Promise<T> {
  return (await import(pathToFileURL(join(repoRoot, relPath)).href)) as T;
}

export const slotPrompts: SlotRunner = {
  manifest: {
    id: "04-prompts",
    lanes: ["fast", "gate"],
    budgetMs: 2500,
    cacheable: true,
  },
  async run(ctx: SlotContext): Promise<SlotResult> {
    const started = performance.now();
    const promptRoot = join(ctx.repoRoot, "prompt");
    const agentsRoot = join(ctx.repoRoot, "agents");
    // Dynamic runtime URL import keeps the legacy non-strict src/app/boot.ts closure
    // out of root tsconfig.json strict checking while still running in-process.
    const [policyMod, promptMod, toolsMod, remindMod, inspectMod] = await Promise.all([
      importRepoModule<{ DEFAULT_LIMITS: Record<string, unknown> }>(ctx.repoRoot, "src/egress/policy.ts"),
      importRepoModule<{
        loadPrompts: (root: string, agentsRoot?: string) => unknown;
        auditPrompts: (root: string) => unknown[];
        auditAgents: (root: string) => unknown[];
      }>(ctx.repoRoot, "src/prompt/index.ts"),
      importRepoModule<{
        loadToolSurface: (deps: unknown) => Promise<{
          tools: readonly { name: string; deferred?: boolean }[];
          manifests: readonly { name: string }[];
        }>;
      }>(ctx.repoRoot, "src/tools/index.ts"),
      importRepoModule<{ makeReminderTask: (deps: unknown) => unknown }>(ctx.repoRoot, "src/tools/remind/task.ts"),
      importRepoModule<{
        inspectPromptMatrix: (opts: { promptRoot: string; allPersonas?: boolean }) => Promise<PromptMatrixSummaryRow[]>;
      }>(ctx.repoRoot, "src/fish/prompt-inspect.ts"),
    ]);

    const prompts = promptMod.loadPrompts(promptRoot, agentsRoot);
    promptMod.auditPrompts(promptRoot);
    promptMod.auditAgents(agentsRoot);
    const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ref-prompts-"));
    try {
      const surface = await toolsMod.loadToolSurface({
        prompts,
        mediaRoot,
        limits: { ...policyMod.DEFAULT_LIMITS, mediaRoot },
        react: () => {},
        master: "0",
        reminderTask: remindMod.makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
        asyncJobs: { listForChat: () => [], cancel: () => false },
        asyncJobCoordinator: {
          enqueue: () => {
            throw new Error("referee prompt check does not dispatch jobs");
          },
        },
      });
      const violations: Violation[] = [];
      for (const tool of surface.tools) {
        if (tool.deferred === true) {
          violations.push({
            severity: "L0",
            slotId: "04-prompts",
            rule: "tool-deferred",
            file: `src/tools/${tool.name}`,
            line: 1,
            message: `tool ${tool.name} must be eager (deferred: true is forbidden)`,
            fixHint: "remove deferred flag from tool definition",
          });
        }
      }

      const matrix = await inspectMod.inspectPromptMatrix({ promptRoot, allPersonas: true });
      violations.push(...evaluatePromptMatrixRows(matrix));

      const ok = !violations.some((v) => v.severity === "L0");
      return {
        slotId: "04-prompts",
        ok,
        durationMs: Math.round(performance.now() - started),
        targetsPassed: ok ? matrix.length + 1 : 0,
        targetsTotal: matrix.length + 1,
        skippedCount: 0,
        violations,
        failures: [],
        repro: "npm run prompts",
      };
    } finally {
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  },
};
