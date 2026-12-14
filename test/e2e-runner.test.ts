import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../src/paths.ts";
import {
  E2E_SUITE_ORDER,
  E2E_SUITES,
  parseE2eArgs,
  resolveSuitePlan,
} from "../scripts/e2e.ts";
import { PROMPT_SCENARIOS } from "../scripts/e2e-prompt-behavior.ts";

test("parseE2eArgs: 缺省值与全参数透传解析", () => {
  const def = parseE2eArgs([]);
  assert.equal(def.list, false);
  assert.deepEqual(def.suites, ["prompt"]);
  assert.equal(def.thinking, false);
  assert.equal(def.uncensored, false);
  assert.equal(def.keep, false);

  const full = parseE2eArgs([
    "--suite",
    "prompt,tools,itbed",
    "--provider",
    "deepseek",
    "--model=deepseek-flash",
    "--only",
    "s1, s2",
    "--thinking",
    "--uncensored",
    "--models-config",
    "/tmp/m.json",
    "--auth-config",
    "/tmp/a.json",
    "--stages",
    "s1,s3",
    "--keep",
    "--scenario",
    "01-basic",
  ]);
  assert.deepEqual(full.suites, ["prompt", "tools", "itbed"]);
  assert.equal(full.provider, "deepseek");
  assert.equal(full.model, "deepseek-flash");
  assert.deepEqual(full.only, ["S1", "S2"]);
  assert.equal(full.thinking, true);
  assert.equal(full.uncensored, true);
  assert.equal(full.modelsConfig, "/tmp/m.json");
  assert.equal(full.authConfig, "/tmp/a.json");
  assert.equal(full.stages, "s1,s3");
  assert.equal(full.keep, true);
  assert.equal(full.scenario, "01-basic");
});

test("resolveSuitePlan: all 展开、去重保序与未知套件报错", () => {
  assert.deepEqual(resolveSuitePlan([]), ["prompt"]);
  assert.deepEqual(resolveSuitePlan(["all"]), [...E2E_SUITE_ORDER]);
  assert.deepEqual(resolveSuitePlan(["tools", "all", "prompt"]), [
    "tools",
    "prompt",
    "news",
    "news-runtime",
    "itbed",
  ]);
  assert.deepEqual(resolveSuitePlan(["news", "news", "itbed"]), ["news", "itbed"]);

  assert.throws(() => resolveSuitePlan(["unknown-suite"]), /未知 E2E 套件/);
});

test("PROMPT_SCENARIOS: 场景 ID 唯一且非空", () => {
  assert.ok(PROMPT_SCENARIOS.length > 0);
  const ids = PROMPT_SCENARIOS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, `存在重复场景 ID: ${ids.join(", ")}`);
  for (const s of PROMPT_SCENARIOS) {
    assert.ok(s.id.trim().length > 0);
    assert.ok(s.name.trim().length > 0);
  }
});

test("CLI: node scripts/e2e.ts --list 退出码 0 且包含全部 5 个套件名", () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/e2e.ts"), "--list"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  for (const name of Object.keys(E2E_SUITES)) {
    assert.ok(res.stdout.includes(name), `输出缺少套件名 ${name}:\n${res.stdout}`);
  }
});
