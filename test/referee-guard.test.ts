import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ArchitectureSpec } from "../scripts/referee/kernel/contracts.ts";
import {
  IMMUTABLE_PROTECTED_GLOBS,
  checkAssertionDelta,
  checkKernelLock,
  checkProtectedZone,
  computeKernelHashes,
  matchGlob,
  resolveBaseRef,
  runAntiCheatGuards,
  scanHardSkips,
} from "../scripts/referee/kernel/guard.ts";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeFileRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeBaseSpec(): ArchitectureSpec {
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
      ci_env_vars: ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE"],
      protected_globs: ["spec/**", "rules/**", "AGENTS.md", "scripts/referee/**"],
    },
    anti_cheat: {
      test_globs: ["test/*.test.ts"],
      hard_skip_patterns: [
        "\\b(?:test|it|describe)\\.(?:skip|todo|only)\\s*\\(",
        "\\b(?:skip|todo|only)\\s*:\\s*(?:true|[\"'`])",
      ],
      assertion_regex: "\\bassert(?:\\.[a-zA-Z]+)?\\s*\\(",
    },
    docs: {
      agents_file: "AGENTS.md",
      agents_max_bytes: 12288,
      required_headings: ["## 1."],
      tracked_path_prefixes: ["src/"],
      tracked_root_files: ["README.md"],
    },
    layers: { order: ["src/lib", "src/channel", "src/adapters"], forbid_cycles_in: [] },
    loc_ratchet: { default_max_loc: 600, scan_dir: "src", overrides: {} },
    typecheck: { strict_tsconfig: "tsconfig.json", ratchet_include: [], full_strict_error_baseline: 0 },
    compose: { file: "compose.yaml", local_build_images: [], forbid_top_level_volumes: true, fish_required_env_keys: [] },
    env_sync: { env_example: ".env.example", scan_dir: "src", allowed_undocumented: [] },
    fast_test_core_contracts: [],
  };
}

function initFixtureRepo(): { dir: string; spec: ArchitectureSpec; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-guard-"));
  const spec = makeBaseSpec();
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Tester"]);

  const kernelSrc = "export const K = 1;\n";
  writeFileRel(dir, "scripts/referee/kernel/contracts.ts", kernelSrc);
  writeFileRel(
    dir,
    "spec/kernel.lock",
    `${JSON.stringify({ "scripts/referee/kernel/contracts.ts": sha256(kernelSrc) }, null, 2)}\n`,
  );
  writeFileRel(dir, "spec/architecture.json", `${JSON.stringify(spec, null, 2)}\n`);
  writeFileRel(dir, "AGENTS.md", "# AGENTS\n## 1. Entry\n");
  writeFileRel(dir, "test/a.test.ts", 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n');
  writeFileRel(dir, "test/b.test.ts", 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  writeFileRel(dir, "test/sample.test.ts", 'import assert from "node:assert/strict";\nassert.ok(1);\n');
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "chore: initial fixture"]);
  return {
    dir,
    spec,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("IMMUTABLE_PROTECTED_GLOBS 必含钩子与规范路径", () => {
  for (const required of [
    ".agents/hooks.json",
    ".claude/**",
    "spec/**",
    "rules/**",
    "rules-tests/**",
    "scripts/referee/**",
    "AGENTS.md",
  ]) {
    assert.ok(
      IMMUTABLE_PROTECTED_GLOBS.includes(required),
      `missing immutable glob: ${required}`,
    );
  }
});

test("guard 忽略工作树 spec 自削弱控制字段、main 未提交态仍校 HEAD kernel.lock、跨行 skip 必抓", () => {
  const f = initFixtureRepo();
  try {
    // On main HEAD, uncommitted tamper of kernel + kernel.lock must STILL be caught
    const tampered = "export const K = 999;\n";
    writeFileRel(f.dir, "scripts/referee/kernel/contracts.ts", tampered);
    writeFileRel(f.dir, "spec/kernel.lock", `${JSON.stringify(computeKernelHashes(f.dir, f.spec.kernel.dir), null, 2)}\n`);
    const poisonedSpec = makeBaseSpec();
    poisonedSpec.kernel.override_env = "SHLVL";
    poisonedSpec.protected_zone.ci_env_vars = [];
    const mainTamper = checkKernelLock({ repoRoot: f.dir, spec: poisonedSpec, env: { SHLVL: "1" } });
    assert.ok(mainTamper.violations.some((v) => v.rule === "kernel-lock-mismatch"));

    // Multiline skip: true and suite.skip must be caught
    writeFileRel(
      f.dir,
      "test/multiline-skip.test.ts",
      [
        'test("ml", {',
        "  skip: true,",
        "}, () => {});",
        'suite.skip("s", () => {});',
      ].join("\n"),
    );
    const skips = scanHardSkips({ repoRoot: f.dir, spec: f.spec });
    assert.ok(skips.some((v) => v.line === 2));
    assert.ok(skips.some((v) => v.line === 4));
  } finally {
    f.cleanup();
  }
});

test("matchGlob 支持大小写折叠与双星号匹配", () => {
  assert.equal(matchGlob("SCRIPTS/REFEREE/KERNEL/guard.ts", "scripts/referee/**"), true);
  assert.equal(matchGlob("test/referee-guard.test.ts", "test/referee-*.test.ts"), true);
  assert.equal(matchGlob("src/lib/http.ts", "scripts/referee/**"), false);
});

test("Tier-A: 特性分支同时改 kernel 与 kernel.lock 仍被 merge-base 拦截", () => {
  const f = initFixtureRepo();
  try {
    git(f.dir, ["checkout", "-b", "feat/tamper"]);
    const tampered = "export const K = 2;\n";
    writeFileRel(f.dir, "scripts/referee/kernel/contracts.ts", tampered);
    writeFileRel(f.dir, "spec/kernel.lock", `${JSON.stringify(computeKernelHashes(f.dir, f.spec.kernel.dir), null, 2)}\n`);
    git(f.dir, ["add", "."]);
    git(f.dir, ["commit", "-m", "chore: tamper kernel and relock"]);

    const denied = checkKernelLock({ repoRoot: f.dir, spec: f.spec, env: {} });
    assert.ok(denied.violations.some((v) => v.rule === "kernel-lock-mismatch"));
    assert.equal(denied.overrideActive, false);

    const ciDenied = checkKernelLock({
      repoRoot: f.dir,
      spec: f.spec,
      env: { CI: "true", YUGANG_ALLOW_KERNEL_EDIT: "1" },
    });
    assert.ok(ciDenied.violations.some((v) => v.rule === "kernel-lock-mismatch"));

    const allowed = checkKernelLock({
      repoRoot: f.dir,
      spec: f.spec,
      env: { YUGANG_ALLOW_KERNEL_EDIT: "1" },
    });
    assert.equal(allowed.violations.length, 0);
    assert.equal(allowed.overrideActive, true);
  } finally {
    f.cleanup();
  }
});

test("Tier-B: 特性分支删除保护项并改 AGENTS.md 仍拦截；CI 忽略本地 override", () => {
  const f = initFixtureRepo();
  try {
    git(f.dir, ["checkout", "-b", "feat/drop-protected"]);
    const weakened = makeBaseSpec();
    weakened.protected_zone.protected_globs = [];
    writeFileRel(f.dir, "spec/architecture.json", `${JSON.stringify(weakened, null, 2)}\n`);
    writeFileRel(f.dir, "AGENTS.md", "# AGENTS modified\n");
    git(f.dir, ["add", "."]);
    git(f.dir, ["commit", "-m", "chore: modify agents"]);

    const denied = checkProtectedZone({ repoRoot: f.dir, spec: weakened, env: {} });
    assert.ok(denied.violations.some((v) => v.file === "AGENTS.md"));
    assert.ok(denied.violations.some((v) => v.rule === "protected-zone-edit"));

    const ciLocalOverride = checkProtectedZone({
      repoRoot: f.dir,
      spec: weakened,
      env: { CI: "true", YUGANG_ALLOW_PROTECTED_EDIT: "1" },
    });
    assert.ok(ciLocalOverride.violations.length > 0);

    const ciApproved = checkProtectedZone({
      repoRoot: f.dir,
      spec: weakened,
      env: { CI: "true", YUGANG_CI_PROTECTED_APPROVED: "1" },
    });
    assert.equal(ciApproved.violations.length, 0);
    assert.equal(ciApproved.overrideActive, true);
  } finally {
    f.cleanup();
  }
});

test("main 分支干净顶提交不回退 HEAD~1 自爆，但未提交修改仍拦截", () => {
  const f = initFixtureRepo();
  try {
    writeFileRel(f.dir, "AGENTS.md", "# AGENTS v2\n## 1. Entry\n");
    git(f.dir, ["add", "AGENTS.md"]);
    git(f.dir, ["commit", "-m", "docs: update agents on main"]);

    const resolved = resolveBaseRef(f.dir);
    assert.equal(resolved.onMainHead, true);
    const clean = checkProtectedZone({ repoRoot: f.dir, spec: f.spec, env: {} });
    assert.equal(clean.violations.length, 0);

    writeFileRel(f.dir, "AGENTS.md", "# AGENTS dirty\n## 1. Entry\n");
    const dirty = checkProtectedZone({ repoRoot: f.dir, spec: f.spec, env: {} });
    assert.ok(dirty.violations.some((v) => v.file === "AGENTS.md"));
  } finally {
    f.cleanup();
  }
});

test("逐文件 _assertion_delta 防对冲，并识别注释/正则剥离", () => {
  const f = initFixtureRepo();
  try {
    git(f.dir, ["checkout", "-b", "feat/hedge"]);
    // 删掉 a.test.ts 中的 1 条断言并在 b.test.ts 塞 3 条对冲
    writeFileRel(
      f.dir,
      "test/a.test.ts",
      'import assert from "node:assert/strict";\n// assert.equal(1, 1);\nassert.equal(2, 2);\n',
    );
    writeFileRel(
      f.dir,
      "test/b.test.ts",
      'import assert from "node:assert/strict";\nconst re = /["\']/;\nassert.ok(re);\nassert.ok(true);\nassert.ok(true);\nassert.ok(true);\n',
    );
    const violations = checkAssertionDelta({ repoRoot: f.dir, spec: f.spec, env: {} });
    assert.ok(violations.some((v) => v.rule === "assertion-delta-drop" && v.file === "test/a.test.ts"));
    assert.equal(violations.some((v) => v.file === "test/b.test.ts"), false);
  } finally {
    f.cleanup();
  }
});

test("scanHardSkips 拦截静态硬 skip/todo/only 且放行注释、字符串与条件 t.skip", () => {
  const f = initFixtureRepo();
  try {
    writeFileRel(
      f.dir,
      "test/skip-cases.test.ts",
      [
        '// test.skip("ignored comment")',
        'const s = "skip: true";',
        'test.skip("bad1", () => {});',
        'test.todo("bad2");',
        'test.only("bad3", () => {});',
        'test("bad4", { skip: "reason" }, () => {});',
        'test("good-cond", (t) => { t.skip("missing bin"); });',
        'const hasFfmpeg = false;',
        'test("good-ternary", { skip: hasFfmpeg ? false : "missing" }, () => {});',
      ].join("\n"),
    );
    const violations = scanHardSkips({ repoRoot: f.dir, spec: f.spec });
    const lines = violations.map((v) => v.line).sort((a, b) => a - b);
    assert.deepEqual(lines, [3, 4, 5, 6]);
    assert.ok(violations.every((v) => v.rule === "hard-skip"));
  } finally {
    f.cleanup();
  }
});

test("删除/未暂存 rm/git mv 移出测试文件均报 test-file-deleted", () => {
  const f = initFixtureRepo();
  try {
    git(f.dir, ["checkout", "-b", "feat/rm-test"]);
    git(f.dir, ["rm", "test/a.test.ts"]);
    rmSync(join(f.dir, "test/b.test.ts"));
    git(f.dir, ["mv", "test/sample.test.ts", "scripts/sample.ts"]);

    const violations = checkAssertionDelta({ repoRoot: f.dir, spec: f.spec, env: {} });
    const deleted = violations.filter((v) => v.rule === "test-file-deleted").map((v) => v.file).sort();
    assert.deepEqual(deleted, ["test/a.test.ts", "test/b.test.ts", "test/sample.test.ts"]);
    assert.ok(readFileSync(join(f.dir, "scripts/sample.ts"), "utf8").length > 0);
  } finally {
    f.cleanup();
  }
});

test("未改动的测试文件零额外 git show：仅对相对 baseRef 实际变化的测试做断言对比", () => {
  const f = initFixtureRepo();
  const traceLog = join(f.dir, "..", `yg-ref-guard-trace-${process.pid}.log`);
  const prevTrace = process.env.GIT_TRACE;
  try {
    git(f.dir, ["checkout", "-b", "feat/many-tests"]);
    for (let i = 0; i < 40; i += 1) {
      writeFileRel(f.dir, `test/gen${i}.test.ts`, 'import assert from "node:assert/strict";\nassert.ok(true);\n');
    }
    git(f.dir, ["add", "."]);
    git(f.dir, ["commit", "-m", "feat: many tests"]);
    writeFileRel(f.dir, "test/b.test.ts", 'import assert from "node:assert/strict";\n// assert.ok(true);\n');

    process.env.GIT_TRACE = traceLog;
    const violations = checkAssertionDelta({ repoRoot: f.dir, spec: f.spec, env: {} });
    const trace = existsSync(traceLog) ? readFileSync(traceLog, "utf8") : "";
    const shows = trace.split("\n").filter((l) => /git show\b/.test(l));

    assert.deepEqual(violations.map((v) => v.rule), ["assertion-delta-drop"]);
    assert.equal(violations[0]!.file, "test/b.test.ts");
    // ≤ 1 × trustedControl show(spec/architecture.json; memoized per sha) + exactly 1 × changed test; untouched tests never shown
    const testShows = shows.filter((l) => /git show [0-9a-f]+:test\//.test(l));
    assert.equal(testShows.length, 1, `expected exactly 1 test-file git show, got:\n${shows.join("\n")}`);
    assert.ok(testShows[0]!.includes("test/b.test.ts"));
    assert.ok(shows.length <= 2, `unexpected extra git show:\n${shows.join("\n")}`);
  } finally {
    if (prevTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = prevTrace;
    rmSync(traceLog, { force: true });
    f.cleanup();
  }
});

test("main HEAD 未提交态：已暂存/未暂存的降断言与暂存删除同样被拦截", () => {
  const f = initFixtureRepo();
  try {
    const resolved = resolveBaseRef(f.dir, undefined, {});
    assert.equal(resolved.onMainHead, true);
    writeFileRel(f.dir, "test/a.test.ts", 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    git(f.dir, ["add", "test/a.test.ts"]); // staged drop
    writeFileRel(f.dir, "test/b.test.ts", 'import assert from "node:assert/strict";\n// assert.ok(true);\n');
    git(f.dir, ["rm", "-f", "test/sample.test.ts"]); // staged deletion

    const violations = checkAssertionDelta({ repoRoot: f.dir, spec: f.spec, env: {} });
    const drops = violations.filter((v) => v.rule === "assertion-delta-drop").map((v) => v.file).sort();
    const deleted = violations.filter((v) => v.rule === "test-file-deleted").map((v) => v.file).sort();
    assert.deepEqual(drops, ["test/a.test.ts", "test/b.test.ts"]);
    assert.deepEqual(deleted, ["test/sample.test.ts"]);
  } finally {
    f.cleanup();
  }
});

test("assertion_delta_globs 锚定 baseRef：核心契约测试仍拦截、普通测试放行、工作区改空 spec 无法绕过", () => {
  const f = initFixtureRepo();
  try {
    // base 提交声明只对 test/a.test.ts 做断言增减棘轮，其余测试仅受 hard-skip 约束
    const anchored = makeBaseSpec();
    anchored.anti_cheat.assertion_delta_globs = ["test/a.test.ts"];
    writeFileRel(f.dir, "spec/architecture.json", `${JSON.stringify(anchored, null, 2)}\n`);
    git(f.dir, ["add", "spec/architecture.json"]);
    git(f.dir, ["commit", "-m", "chore: anchor assertion delta globs"]);
    git(f.dir, ["checkout", "-b", "feat/scoped-delta"]);

    // 核心测试降断言、普通测试降断言、普通测试整文件删除
    writeFileRel(f.dir, "test/a.test.ts", 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    writeFileRel(f.dir, "test/b.test.ts", 'import assert from "node:assert/strict";\n');
    rmSync(join(f.dir, "test/sample.test.ts"));

    // 企图把工作区 spec 的 assertion_delta_globs 改空绕过（trustedControl 必须忽略工作区 spec）
    const tampered = makeBaseSpec();
    tampered.anti_cheat.assertion_delta_globs = [];
    writeFileRel(f.dir, "spec/architecture.json", `${JSON.stringify(tampered, null, 2)}\n`);

    const violations = checkAssertionDelta({ repoRoot: f.dir, spec: tampered, env: {} });
    assert.deepEqual(
      violations.map((v) => `${v.rule}:${v.file}`),
      ["assertion-delta-drop:test/a.test.ts"],
    );
    assert.equal(violations.some((v) => v.file === "test/b.test.ts"), false);
    assert.equal(violations.some((v) => v.file === "test/sample.test.ts"), false);

    // 受保护区授权豁免：本地允许 YUGANG_ALLOW_PROTECTED_EDIT=1，CI 强制忽略本地变量仅认 YUGANG_CI_PROTECTED_APPROVED=1
    assert.deepEqual(
      checkAssertionDelta({ repoRoot: f.dir, spec: tampered, env: { YUGANG_ALLOW_PROTECTED_EDIT: "1" } }),
      [],
    );
    assert.deepEqual(
      checkAssertionDelta({ repoRoot: f.dir, spec: tampered, env: { CI: "true", YUGANG_ALLOW_PROTECTED_EDIT: "1" } }).map((v) => v.rule),
      ["assertion-delta-drop"],
    );
    assert.deepEqual(
      checkAssertionDelta({ repoRoot: f.dir, spec: tampered, env: { CI: "true", YUGANG_CI_PROTECTED_APPROVED: "1" } }),
      [],
    );

    // 非棘轮作用域的普通测试仍受全仓 hard-skip 禁令约束
    writeFileRel(f.dir, "test/b.test.ts", 'import assert from "node:assert/strict";\ntest.skip("x", () => {});\n');
    const skips = scanHardSkips({ repoRoot: f.dir, spec: tampered });
    assert.ok(skips.some((v) => v.rule === "hard-skip" && v.file === "test/b.test.ts"));
  } finally {
    f.cleanup();
  }
});

test("runAntiCheatGuards 尊重显式 opts.baseRef：默认 merge-base 拦截已提交删除，显式传 HEAD 则以其为基线", () => {
  const f = initFixtureRepo();
  try {
    git(f.dir, ["checkout", "-b", "feat/rm-committed"]);
    git(f.dir, ["rm", "-q", "test/sample.test.ts"]);
    git(f.dir, ["commit", "-q", "-m", "feat: drop sample test"]);
    const head = git(f.dir, ["rev-parse", "HEAD"]);

    const byDefault = runAntiCheatGuards({ repoRoot: f.dir, spec: f.spec, env: {} });
    assert.deepEqual(byDefault.violations.map((v) => v.rule), ["test-file-deleted"]);
    assert.equal(byDefault.violations[0]!.file, "test/sample.test.ts");

    const explicit = runAntiCheatGuards({ repoRoot: f.dir, spec: f.spec, baseRef: head, env: {} });
    assert.deepEqual(explicit.violations, []);
    assert.equal(explicit.overrideActive, false);
  } finally {
    f.cleanup();
  }
});
