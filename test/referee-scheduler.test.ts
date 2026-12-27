import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ArchitectureSpec, SlotRunner } from "../scripts/referee/kernel/contracts.ts";
import {
  computeWorkspaceFingerprint,
  runSlots,
} from "../scripts/referee/kernel/scheduler.ts";
import { verifyHarnessIntegrity } from "../scripts/referee/verify-harness.ts";

function writeFileRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeSpec(): ArchitectureSpec {
  return {
    schema_version: 1,
    slo: {
      slo_window_runs: 10,
      verify_fast_max_ms: 10000,
      verify_gate_max_ms: 35000,
      max_stdout_lines: 50,
      max_conditional_skips: 12,
    },
    kernel: {
      dir: "scripts/referee/kernel",
      lock_file: "spec/kernel.lock",
      max_loc_per_file: 350,
      override_env: "YUGANG_ALLOW_KERNEL_EDIT",
    },
    protected_zone: {
      override_env: "YUGANG_ALLOW_PROTECTED_EDIT",
      ci_approved_env: "YUGANG_CI_PROTECTED_APPROVED",
      ci_env_vars: ["CI"],
      protected_globs: ["spec/**"],
    },
    anti_cheat: {
      test_globs: ["test/*.test.ts"],
      hard_skip_patterns: [],
      assertion_regex: "\\bassert\\.",
    },
    docs: {
      agents_file: "AGENTS.md",
      agents_max_bytes: 12288,
      required_headings: [],
      tracked_path_prefixes: [],
      tracked_root_files: [],
    },
    layers: { order: [], forbid_cycles_in: [] },
    loc_ratchet: { default_max_loc: 600, scan_dir: "src", overrides: {} },
    typecheck: { strict_tsconfig: "tsconfig.json", ratchet_include: [], full_strict_error_baseline: 0 },
    compose: { file: "compose.yaml", local_build_images: [], forbid_top_level_volumes: true, fish_required_env_keys: [] },
    env_sync: { env_example: ".env.example", scan_dir: "src", allowed_undocumented: [] },
    fast_test_core_contracts: [],
  };
}

function initTempRepo(): { dir: string; spec: ArchitectureSpec; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-sched-"));
  const spec = makeSpec();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
  writeFileRel(dir, "spec/architecture.json", `${JSON.stringify(spec, null, 2)}\n`);
  writeFileRel(dir, "scripts/referee/kernel/a.ts", 'import { existsSync } from "node:fs";\nexport const ok = existsSync(".");\n');
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: dir, stdio: "ignore" });
  return { dir, spec, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("scheduler 按 lanes 过滤并在 gate 强制禁用缓存", async () => {
  const f = initTempRepo();
  try {
    let fastOnlyRuns = 0;
    let gateOnlyRuns = 0;
    let bothRuns = 0;
    const slots: SlotRunner[] = [
      {
        manifest: { id: "s-fast", lanes: ["fast"], budgetMs: 500, cacheable: true },
        run: () => {
          fastOnlyRuns += 1;
          return { slotId: "s-fast", ok: true, durationMs: 1, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
        },
      },
      {
        manifest: { id: "s-gate", lanes: ["gate"], budgetMs: 500, cacheable: true },
        run: () => {
          gateOnlyRuns += 1;
          return { slotId: "s-gate", ok: true, durationMs: 1, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
        },
      },
      {
        manifest: { id: "s-both", lanes: ["fast", "gate"], budgetMs: 500, cacheable: true },
        run: () => {
          bothRuns += 1;
          return { slotId: "s-both", ok: true, durationMs: 1, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
        },
      },
    ];
    const cachePath = join(f.dir, ".harness/cache.json");
    const rFast1 = await runSlots({ repoRoot: f.dir, lane: "fast", slots, spec: f.spec, cachePath });
    assert.deepEqual(rFast1.slots.map((s) => s.slotId).sort(), ["s-both", "s-fast"]);
    assert.equal(fastOnlyRuns, 1);
    assert.equal(gateOnlyRuns, 0);
    assert.equal(bothRuns, 1);

    // fast second run hits cache
    const rFast2 = await runSlots({ repoRoot: f.dir, lane: "fast", slots, spec: f.spec, cachePath });
    assert.ok(rFast2.slots.every((s) => s.cached === true));
    assert.equal(fastOnlyRuns, 1);

    // gate forces noCache
    const rGate = await runSlots({ repoRoot: f.dir, lane: "gate", slots, spec: f.spec, cachePath });
    assert.deepEqual(rGate.slots.map((s) => s.slotId).sort(), ["s-both", "s-gate"]);
    assert.equal(gateOnlyRuns, 1);
    assert.equal(bothRuns, 2);
    assert.ok(rGate.slots.every((s) => s.cached === false));
  } finally {
    f.cleanup();
  }
});

test("fast 有界并发：4 个 80ms 槽位总耗时显著低于串行和", async () => {
  const f = initTempRepo();
  try {
    const intervals: Array<{ start: number; end: number }> = [];
    const slots: SlotRunner[] = Array.from({ length: 4 }, (_, i) => ({
      manifest: { id: `c-${i}`, lanes: ["fast"] as const, budgetMs: 1000, cacheable: false },
      run: async () => {
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 80));
        intervals.push({ start, end: Date.now() });
        return { slotId: `c-${i}`, ok: true, durationMs: 80, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
      },
    }));
    const res = await runSlots({ repoRoot: f.dir, lane: "fast", slots, spec: f.spec, concurrency: 4, noCache: true });
    assert.equal(res.slots.length, 4);
    // Load-independent proof: with concurrency 4 all four 80ms slots share a common overlap window.
    assert.equal(intervals.length, 4);
    const latestStart = Math.max(...intervals.map((i) => i.start));
    const earliestEnd = Math.min(...intervals.map((i) => i.end));
    assert.ok(latestStart < earliestEnd, `slots did not run concurrently: ${JSON.stringify(intervals)}`);
  } finally {
    f.cleanup();
  }
});

test("computeWorkspaceFingerprint 覆盖未跟踪文件内容且 FAIL 永不缓存", async () => {
  const f = initTempRepo();
  try {
    const specPath = join(f.dir, "spec/architecture.json");
    const fp1 = computeWorkspaceFingerprint(f.dir, specPath);
    writeFileRel(f.dir, "untracked.txt", "hello");
    const fp2 = computeWorkspaceFingerprint(f.dir, specPath);
    writeFileRel(f.dir, "untracked.txt", "world");
    const fp3 = computeWorkspaceFingerprint(f.dir, specPath);
    assert.notEqual(fp1, fp2);
    assert.notEqual(fp2, fp3);

    let failCalls = 0;
    const cachePath = join(f.dir, ".harness/cache.json");
    const failingSlot: SlotRunner = {
      manifest: { id: "s-fail", lanes: ["fast"], budgetMs: 500, cacheable: true },
      run: () => {
        failCalls += 1;
        return {
          slotId: "s-fail",
          ok: false,
          durationMs: 1,
          targetsPassed: 0,
          targetsTotal: 1,
          skippedCount: 0,
          violations: [{ severity: "L0", slotId: "s-fail", rule: "boom", file: "x", line: 1, message: "bad" }],
          failures: [],
        };
      },
    };
    await runSlots({ repoRoot: f.dir, lane: "fast", slots: [failingSlot], spec: f.spec, cachePath });
    await runSlots({ repoRoot: f.dir, lane: "fast", slots: [failingSlot], spec: f.spec, cachePath });
    assert.equal(failCalls, 2);
  } finally {
    f.cleanup();
  }
});

test("槽位崩溃转 L0 slot-crash 且超 budgetMs 追加 L1 budget-breach", async () => {
  const f = initTempRepo();
  try {
    const slots: SlotRunner[] = [
      {
        manifest: { id: "s-crash", lanes: ["fast"], budgetMs: 500 },
        run: () => {
          throw new Error("unexpected explosion");
        },
      },
      {
        manifest: { id: "s-slow", lanes: ["fast"], budgetMs: 10 },
        run: async () => {
          await new Promise((r) => setTimeout(r, 35));
          return { slotId: "s-slow", ok: true, durationMs: 35, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
        },
      },
    ];
    const res = await runSlots({ repoRoot: f.dir, lane: "fast", slots, spec: f.spec, noCache: true });
    const crash = res.slots.find((s) => s.slotId === "s-crash")!;
    assert.equal(crash.ok, false);
    assert.ok(crash.violations.some((v) => v.severity === "L0" && v.rule === "slot-crash"));

    const slow = res.slots.find((s) => s.slotId === "s-slow")!;
    assert.ok(slow.violations.some((v) => v.severity === "L1" && v.rule === "budget-breach"));
  } finally {
    f.cleanup();
  }
});

test("verifyHarnessIntegrity 拦截超长内核、非法向上导入、无授权 relock 与缺失 sgconfig", () => {
  const f = initTempRepo();
  try {
    // 缺失 sgconfig.yml
    const missingSg = verifyHarnessIntegrity({
      repoRoot: f.dir,
      relock: true,
      requireAstGrepConfig: true,
      env: { YUGANG_ALLOW_KERNEL_EDIT: "1" },
    });
    assert.equal(missingSg.ok, false);
    assert.ok(missingSg.violations.some((v) => v.rule === "sgconfig-missing"));

    // 正常 relock 需 override
    const deniedRelock = verifyHarnessIntegrity({
      repoRoot: f.dir,
      relock: true,
      requireAstGrepConfig: false,
      env: {},
    });
    assert.equal(deniedRelock.ok, false);

    // 带 override relock 后复检通过
    const okRelock = verifyHarnessIntegrity({
      repoRoot: f.dir,
      relock: true,
      requireAstGrepConfig: false,
      env: { YUGANG_ALLOW_KERNEL_EDIT: "1" },
    });
    assert.equal(okRelock.ok, true);

    // 注入超 350 行与非法导入
    const big = Array.from({ length: 360 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    writeFileRel(f.dir, "scripts/referee/kernel/big.ts", `${big}\nimport x from "../../../src/index.ts";\nexport const y = x;\n`);
    const bad = verifyHarnessIntegrity({
      repoRoot: f.dir,
      relock: false,
      requireAstGrepConfig: false,
      env: {},
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.violations.some((v) => v.rule === "kernel-max-loc"));
    assert.ok(bad.violations.some((v) => v.rule === "kernel-illegal-import"));

    // 中文未跟踪文件内容变化必须改变工作区指纹（core.quotePath=false）
    const specPath = join(f.dir, "spec/architecture.json");
    writeFileRel(f.dir, "prompt/personas/长征机.md", "v1");
    const fpZh1 = computeWorkspaceFingerprint(f.dir, specPath);
    writeFileRel(f.dir, "prompt/personas/长征机.md", "v2");
    const fpZh2 = computeWorkspaceFingerprint(f.dir, specPath);
    assert.notEqual(fpZh1, fpZh2);
  } finally {
    f.cleanup();
  }
});
