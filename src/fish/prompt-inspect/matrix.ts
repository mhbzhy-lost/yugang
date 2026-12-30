/**
 * 同源初始会话 Prompt 观测 · 典型路由矩阵一键扫描。
 *
 * 以典型 kind × engageMode × uncensored × stage 组合（可选叠加全部人格）批量跑
 * `inspectInitialSessionPrompt`，返回紧凑对比数组供 `npm run prompts` 门禁与 CLI `--matrix` 使用。
 */
import { PROMPT_ROOT } from "../../paths.ts";
import { loadPrompts } from "../../prompt/index.ts";
import { inspectInitialSessionPrompt } from "./inspect.ts";
import type { PromptInspectOptions, PromptMatrixRow } from "./types.ts";

/**
 * 一键扫描典型路由矩阵，返回紧凑对比数组。
 */
export async function inspectPromptMatrix(options?: {
  allPersonas?: boolean;
  promptRoot?: string;
  master?: string | null;
}): Promise<PromptMatrixRow[]> {
  const promptRoot = options?.promptRoot ?? PROMPT_ROOT;
  const master = options?.master;

  const cases: { label: string; opts: PromptInspectOptions }[] = [
    {
      label: "群(free/standard/fresh)",
      opts: { kind: "group", engageMode: "free", uncensored: false, stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/standard/compacted)",
      opts: { kind: "group", engageMode: "free", uncensored: false, stage: "compacted", promptRoot, master },
    },
    {
      label: "群(legacy/standard/fresh)",
      opts: { kind: "group", engageMode: "legacy", uncensored: false, stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/uncensored/fresh)",
      opts: { kind: "group", engageMode: "free", uncensored: true, stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/styleGuard/fresh)",
      opts: { kind: "group", engageMode: "free", uncensored: false, styleGuard: true, stage: "fresh", promptRoot, master },
    },
    {
      label: "私聊(standard/fresh)",
      opts: { kind: "private", engageMode: "legacy", uncensored: false, stage: "fresh", promptRoot, master },
    },
  ];

  if (options?.allPersonas) {
    const prompts = loadPrompts(promptRoot);
    for (const personaName of Object.keys(prompts.personas)) {
      cases.push({
        label: `群(free/standard/fresh)#${personaName}`,
        opts: {
          kind: "group",
          persona: personaName,
          engageMode: "free",
          uncensored: false,
          stage: "fresh",
          promptRoot,
          master,
        },
      });
    }
  }

  const rows: PromptMatrixRow[] = [];
  for (const item of cases) {
    const report = await inspectInitialSessionPrompt(item.opts);
    rows.push({
      label: item.label,
      kind: report.route.kind,
      persona: report.route.effectivePersona,
      engageMode: report.route.engageMode,
      uncensored: report.route.uncensored,
      styleGuard: report.route.styleGuard,
      stage: report.route.stage,
      totalChars: report.collapsed.totalChars,
      approxTokens: report.collapsed.approxTokens,
      leadingChars: report.collapsed.leadingContent.chars,
      sectionCount: report.collapsed.sections.length,
      eagerTools: report.tools.eager.length,
      eagerTotalChars: report.tools.eagerTotalChars,
      deferredTools: report.tools.deferred.length,
      privateOnlyTools: report.tools.privateOnlyTools,
      groupOnlyTools: report.tools.groupOnlyTools,
      p0Count: report.diagnostics.filter((d) => d.severity === "P0").length,
      p1Count: report.diagnostics.filter((d) => d.severity === "P1").length,
      diagnosticCodes: report.diagnostics.map((d) => d.code),
      report,
    });
  }
  return rows;
}
