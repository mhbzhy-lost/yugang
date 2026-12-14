/**
 * 鱼缸 E2E / Smoke 统一编排入口。
 *
 * 用法：
 *   npm run e2e -- --list
 *   npm run e2e:prompt -- --provider deepseek --model deepseek-flash --only S1,S2
 *   npm run e2e -- --suite prompt,tools --stages s1,s2 --keep
 *   npm run e2e -- --suite itbed --scenario 01-basic
 *   npm run e2e -- --suite all
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT } from "../src/paths.ts";
import { PROMPT_SCENARIOS, runPromptE2E } from "./e2e-prompt-behavior.ts";

export type E2eSuiteName = "prompt" | "tools" | "news" | "news-runtime" | "itbed";

export interface E2eSuiteSpec {
  name: E2eSuiteName;
  script: string;
  modelDependency: string;
  summary: string;
}

export const E2E_SUITE_ORDER: readonly E2eSuiteName[] = [
  "prompt",
  "tools",
  "news",
  "news-runtime",
  "itbed",
];

export const E2E_SUITES: Record<E2eSuiteName, E2eSuiteSpec> = {
  prompt: {
    name: "prompt",
    script: "scripts/e2e-prompt-behavior.ts",
    modelDependency: "真实模型（--provider/--model，缺省 qwen-token-plan-cn/qwen4-max）",
    summary: `Prompt 行为观测（${PROMPT_SCENARIOS.length} 个场景：${PROMPT_SCENARIOS.map((s) => s.id).join(",")}）`,
  },
  tools: {
    name: "tools",
    script: "scripts/real-model-smoke.ts",
    modelDependency: "真实模型（config/models.json models.main + auth.json）",
    summary: "19 工具包 + tool_search deferred + 权限/隔离本地验收（支持 --stages / --keep）",
  },
  news: {
    name: "news",
    script: "scripts/news-real-model-smoke.ts",
    modelDependency: "真实模型（config/models.json models.main + auth.json）",
    summary: "新闻全管线真实模型 smoke（虚构新闻源 + 真实 agent loop）",
  },
  "news-runtime": {
    name: "news-runtime",
    script: "scripts/news-runtime-smoke.ts",
    modelDependency: "真实模型（config/models.json models.main + auth.json）",
    summary: "生产 runtime 新闻竞态 smoke（独立隔离 ROOT + submitRound / freeze / engage）",
  },
  itbed: {
    name: "itbed",
    script: "scripts/itbed/driver.ts",
    modelDependency: "真实模型（隔离 sandbox + faux NapCat/60s/Bili）",
    summary: "IT bed 端到端场景驱动器（默认 --all，支持 --scenario <name>）",
  },
};

export interface E2eArgs {
  list: boolean;
  suites: string[];
  // prompt 透传
  provider?: string;
  model?: string;
  only?: string[];
  thinking: boolean;
  uncensored: boolean;
  modelsConfig?: string;
  authConfig?: string;
  // tools 透传
  stages?: string;
  keep: boolean;
  // itbed 透传
  scenario?: string;
}

export function isDirectMain(importMetaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return resolve(entry) === fileURLToPath(importMetaUrl);
  }
}

export function parseE2eArgs(argv: readonly string[]): E2eArgs {
  const valOf = (flag: string): string | undefined => {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === flag) {
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) {
          throw new Error(`${flag} 需要提供参数值`);
        }
        return next;
      }
      if (a.startsWith(`${flag}=`)) {
        return a.slice(flag.length + 1);
      }
    }
    return undefined;
  };

  const list = argv.includes("--list");
  const suiteRaw = valOf("--suite");
  const suites = suiteRaw
    ? suiteRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : ["prompt"];

  const onlyRaw = valOf("--only");
  const only = onlyRaw
    ? onlyRaw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
    : undefined;

  return {
    list,
    suites,
    provider: valOf("--provider"),
    model: valOf("--model"),
    ...(only && only.length > 0 ? { only } : {}),
    thinking: argv.includes("--thinking"),
    uncensored: argv.includes("--uncensored"),
    modelsConfig: valOf("--models-config"),
    authConfig: valOf("--auth-config"),
    stages: valOf("--stages"),
    keep: argv.includes("--keep"),
    scenario: valOf("--scenario"),
  };
}

/** 解析 `--suite` 列表：展开 `all`、按首次出现顺序去重，遇未知套件名直接抛错。 */
export function resolveSuitePlan(requested: readonly string[]): E2eSuiteName[] {
  const items = requested.length === 0 ? ["prompt"] : requested;
  const seen = new Set<E2eSuiteName>();
  const plan: E2eSuiteName[] = [];

  for (const raw of items) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (token === "all") {
      for (const name of E2E_SUITE_ORDER) {
        if (!seen.has(name)) {
          seen.add(name);
          plan.push(name);
        }
      }
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(E2E_SUITES, token)) {
      throw new Error(
        `未知 E2E 套件：${raw}（可用：${E2E_SUITE_ORDER.join(", ")}, all）`,
      );
    }
    const name = token as E2eSuiteName;
    if (!seen.has(name)) {
      seen.add(name);
      plan.push(name);
    }
  }
  return plan;
}

export function formatSuiteList(): string {
  const lines: string[] = [
    "鱼缸 E2E / Smoke 可用套件（--suite <name[,name]|all>）：",
    "",
  ];
  for (const name of E2E_SUITE_ORDER) {
    const spec = E2E_SUITES[name];
    lines.push(`  ${spec.name}`);
    lines.push(`    脚本：${spec.script}`);
    lines.push(`    依赖：${spec.modelDependency}`);
    lines.push(`    概况：${spec.summary}`);
  }
  lines.push("");
  lines.push("  all");
  lines.push(`    依次运行：${E2E_SUITE_ORDER.join(" -> ")}`);
  return lines.join("\n");
}

interface SuiteRunSummary {
  name: E2eSuiteName;
  ok: boolean;
  exitCode: number;
  elapsedMs: number;
  detail?: string;
}

function runNodeScript(
  scriptRelPath: string,
  scriptArgs: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
): { exitCode: number; error?: string } {
  const scriptAbs = join(REPO_ROOT, scriptRelPath);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v !== undefined) env[k] = v;
  }
  const child = spawnSync(process.execPath, ["--env-file-if-exists=.env", scriptAbs, ...scriptArgs], {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
  if (child.error) {
    return { exitCode: 1, error: child.error.message };
  }
  return { exitCode: child.status ?? 1 };
}

async function runSuite(name: E2eSuiteName, args: E2eArgs): Promise<SuiteRunSummary> {
  const t0 = Date.now();
  console.log(`\n==================== [E2E: ${name}] ====================`);

  if (name === "prompt") {
    try {
      const { passed, total } = await runPromptE2E({
        provider: args.provider,
        model: args.model,
        only: args.only,
        thinking: args.thinking,
        uncensored: args.uncensored,
        modelsConfig: args.modelsConfig,
        authConfig: args.authConfig,
      });
      const ok = passed === total;
      return {
        name,
        ok,
        exitCode: ok ? 0 : 1,
        elapsedMs: Date.now() - t0,
        detail: `${passed}/${total} 场景通过`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[E2E: prompt] 异常：${msg}`);
      return {
        name,
        ok: false,
        exitCode: 1,
        elapsedMs: Date.now() - t0,
        detail: msg,
      };
    }
  }

  if (name === "tools") {
    const res = runNodeScript(E2E_SUITES.tools.script, [], {
      ...(args.stages ? { STAGES: args.stages } : {}),
      ...(args.keep ? { KEEP: "1" } : {}),
    });
    return {
      name,
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      elapsedMs: Date.now() - t0,
      ...(res.error ? { detail: res.error } : {}),
    };
  }

  if (name === "news") {
    const res = runNodeScript(E2E_SUITES.news.script, []);
    return {
      name,
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      elapsedMs: Date.now() - t0,
      ...(res.error ? { detail: res.error } : {}),
    };
  }

  if (name === "news-runtime") {
    const res = runNodeScript(E2E_SUITES["news-runtime"].script, []);
    return {
      name,
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      elapsedMs: Date.now() - t0,
      ...(res.error ? { detail: res.error } : {}),
    };
  }

  // itbed
  const itbedArgs = args.scenario ? [args.scenario] : ["--all"];
  const res = runNodeScript(E2E_SUITES.itbed.script, itbedArgs);
  return {
    name,
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    elapsedMs: Date.now() - t0,
    ...(res.error ? { detail: res.error } : {}),
  };
}

async function main(): Promise<void> {
  const args = parseE2eArgs(process.argv.slice(2));
  if (args.list) {
    console.log(formatSuiteList());
    return;
  }

  const plan = resolveSuitePlan(args.suites);
  const summaries: SuiteRunSummary[] = [];
  for (const suite of plan) {
    summaries.push(await runSuite(suite, args));
  }

  console.log("\n==================== [E2E 跨套件汇总] ====================");
  for (const s of summaries) {
    const badge = s.ok ? "PASS" : "FAIL";
    const sec = (s.elapsedMs / 1000).toFixed(1);
    console.log(`  [${badge}] ${s.name.padEnd(14)} ${sec}s${s.detail ? `  (${s.detail})` : ""}`);
  }
  const passed = summaries.filter((s) => s.ok).length;
  console.log(`总计：${passed} / ${summaries.length} 套件通过`);

  if (passed < summaries.length) {
    process.exitCode = 1;
  }
}

if (isDirectMain(import.meta.url)) {
  await main();
}
