import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ArchitectureSpec, type SlotContext, type SlotRunner } from "../scripts/referee/kernel/contracts.ts";
import { runSlots } from "../scripts/referee/kernel/scheduler.ts";
import { slotArchContracts } from "../scripts/referee/slots/02-arch-contracts.ts";
import { slotTypecheckFast, slotTypecheckRatchet } from "../scripts/referee/slots/03-typecheck.ts";
import { evaluatePromptMatrixRows, slotPrompts } from "../scripts/referee/slots/04-prompts.ts";
import { resolveFastTestChangedFiles, selectFastTests } from "../scripts/referee/slots/05-test-fast.ts";
import { runProc } from "../scripts/referee/slots/proc.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = JSON.parse(readFileSync(join(ROOT, "spec/architecture.json"), "utf8")) as ArchitectureSpec;

function makeCtx(repoRoot: string, spec: ArchitectureSpec = SPEC): SlotContext {
  return {
    repoRoot,
    spec,
    changedFiles: [],
    logDir: join(repoRoot, ".harness/logs"),
    baseRef: null,
    onMainHead: true,
    env: {},
  };
}

function writeFileRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("slotArchContracts 在当前真实仓库 0 违规通过", async () => {
  const res = await slotArchContracts.run(makeCtx(ROOT));
  assert.equal(res.ok, true, `unexpected violations: ${JSON.stringify(res.violations, null, 2)}`);
  assert.equal(res.violations.length, 0);
  assert.ok(res.targetsPassed >= 5);
});

test("slotArchContracts 逐项检出 AGENTS 超限/死链、compose 违规、越层/环依赖、未登记 env、超长文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ref-arch-"));
  try {
    const spec: ArchitectureSpec = {
      ...SPEC,
      docs: {
        agents_file: "AGENTS.md",
        agents_max_bytes: 120,
        required_headings: ["## 1."],
        tracked_path_prefixes: ["src/"],
        tracked_root_files: [],
      },
      loc_ratchet: { default_max_loc: 600, scan_dir: "src", overrides: {} },
      env_sync: { env_example: ".env.example", scan_dir: "src", allowed_undocumented: [] },
      compose: {
        file: "compose.yaml",
        local_build_images: ["yugang-fish:latest"],
        forbid_top_level_volumes: true,
        fish_required_env_keys: ["TZ", "NO_PROXY"],
      },
      layers: {
        order: ["src/lib", "src/channel", "src/adapters"],
        forbid_cycles_in: ["src/lib", "src/channel", "src/adapters"],
      },
    };
    writeFileRel(
      dir,
      "AGENTS.md",
      `${"# AGENTS\n## 1. Entry\n`src/does-not-exist.ts`\n"}${"x".repeat(120)}\n`,
    );
    writeFileRel(
      dir,
      "compose.yaml",
      [
        "services:",
        "  ext:",
        "    image: nginx:latest",
        "    volumes:",
        "      - ./a:/a",
        "  fish:",
        "    image: yugang-fish:latest",
        "    environment:",
        "      - FOO=1",
        "volumes:",
        "  named:",
      ].join("\n"),
    );
    writeFileRel(dir, ".env.example", "# KNOWN_VAR=1\n");
    writeFileRel(
      dir,
      "src/lib/a.ts",
      'import {\n  b,\n} from "../channel/b.ts";\nimport { c } from "./c.ts";\nexport const a = b + c;\n',
    );
    writeFileRel(dir, "src/lib/c.ts", 'import { a } from "./a.ts";\nexport const c = a;\n');
    writeFileRel(dir, "src/channel/b.ts", "// process.env.COMMENTED_ONLY\nexport const b = process.env.BRAND_NEW_SECRET ?? '';\n");
    const longSrc = Array.from({ length: 605 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    writeFileRel(dir, "src/big.ts", `${longSrc}\n`);

    const res = await slotArchContracts.run(makeCtx(dir, spec));
    assert.equal(res.ok, false);
    const rules = new Set(res.violations.map((v) => v.rule));
    for (const expected of [
      "agents-max-bytes",
      "agents-dead-link",
      "compose-image-unpinned",
      "compose-top-level-volumes",
      "compose-missing-env",
      "layer-order",
      "layer-cycle",
      "env-undocumented",
      "loc-ratchet",
    ]) {
      assert.ok(rules.has(expected), `missing rule ${expected}; got ${Array.from(rules).join(", ")}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slotTypecheckFast 与 slotTypecheckRatchet 在当前真实仓库通过", async () => {
  const [fast, ratchet] = await Promise.all([slotTypecheckFast.run(makeCtx(ROOT)), slotTypecheckRatchet.run(makeCtx(ROOT))]);
  assert.equal(fast.ok, true, `fast typecheck failed: ${JSON.stringify(fast.violations)}`);
  assert.equal(ratchet.ok, true, `ratchet typecheck failed: ${JSON.stringify(ratchet.violations)}`);
});

test("slotPrompts 同进程校验当前仓通过且 evaluatePromptMatrixRows 拦截 P0", async () => {
  const res = await slotPrompts.run(makeCtx(ROOT));
  assert.equal(res.ok, true, `prompt slot failed: ${JSON.stringify(res.violations)}`);
  assert.ok(res.targetsPassed >= 1);

  const violations = evaluatePromptMatrixRows([
    {
      label: "group/default",
      p0Count: 2,
      diagnosticCodes: ["P0_CONFLICT_A", "P0_MISSING_B"],
    },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.rule, "prompt-p0");
  assert.match(violations[0]!.message, /P0_CONFLICT_A/);
  assert.ok(violations[0]!.fixHint);
});

describe("异步进程与快速选测", { concurrency: 5 }, () => {
  test("runProc 收集 stdout/stderr/exit code 并处理 ENOENT 与 cwd", async () => {
    const ok = await runProc(process.execPath, ["-e", "console.log('out');console.error('err')"], { cwd: ROOT });
    assert.equal(ok.status, 0);
    assert.equal(ok.signal, null);
    assert.equal(ok.error, null);
    assert.equal(ok.stdout.trim(), "out");
    assert.equal(ok.stderr.trim(), "err");
  
    const failed = await runProc(process.execPath, ["-e", "process.exit(3)"]);
    assert.equal(failed.status, 3);
    assert.equal(failed.error, null);
  
    const missing = await runProc("/nonexistent/bin/xyz", ["--version"]);
    assert.equal(missing.status, null);
    assert.equal(missing.error?.code, "ENOENT");
  
    const cwdProbe = await runProc(process.execPath, ["-e", "console.log(process.cwd())"], { cwd: tmpdir() });
    assert.equal(realpathSync(cwdProbe.stdout.trim()), realpathSync(tmpdir()));
  });
  
  test("外部子进程 slot（01/03/05/06 共用 runProc）为异步 spawn：未 await 期间事件循环不被阻塞", async () => {
    const slowSlot: SlotRunner = {
      manifest: { id: "slow", lanes: ["fast"], budgetMs: 10_000, cacheable: false },
      run: async () => {
        const proc = await runProc(process.execPath, ["-e", "setTimeout(() => {}, 150)"]);
        return { slotId: "slow", ok: proc.status === 0, durationMs: 0, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
      },
    };
    const started = performance.now();
    const pending = Promise.resolve(slowSlot.run(makeCtx(ROOT))).then((res) => {
      assert.equal(res.ok, true);
      return performance.now() - started;
    });
    // setImmediate resolves on the next loop turn; with a blocking spawnSync the subprocess would finish first.
    const first = await Promise.race([pending, new Promise<string>((r) => setImmediate(() => r("ticked")))]);
    assert.equal(first, "ticked");
    assert.ok((await pending) >= 140, "subprocess really ran");
  });
  
  test("runSlots 并发 4 下两个慢 slot 真实重叠执行", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yg-ref-conc-"));
    const intervals: Array<{ start: number; end: number }> = [];
    const slow = (id: string): SlotRunner => ({
      manifest: { id, lanes: ["fast"], budgetMs: 10_000, cacheable: false },
      run: async () => {
        const start = Date.now();
        const proc = await runProc(process.execPath, ["-e", "setTimeout(() => {}, 300)"]);
        intervals.push({ start, end: Date.now() });
        return { slotId: id, ok: proc.status === 0, durationMs: 0, targetsPassed: 1, targetsTotal: 1, skippedCount: 0, violations: [], failures: [] };
      },
    });
    try {
    const outcome = await runSlots({
        repoRoot: dir,
        lane: "fast",
        spec: SPEC,
        noCache: true,
        concurrency: 4,
        slots: [slow("a"), slow("b")],
        env: {},
      });
    assert.equal(outcome.slots.length, 2);
    assert.ok(outcome.slots.every((s) => s.ok), JSON.stringify(outcome.slots));
    // Deterministic overlap proof (load-independent): each slot's [start, end] interval intersects the other's.
    assert.equal(intervals.length, 2);
    const [a, b] = intervals as [{ start: number; end: number }, { start: number; end: number }];
    assert.ok(a.start < b.end && b.start < a.end, `slots ran sequentially: ${JSON.stringify(intervals)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  
  test("selectFastTests maxHop2ChangedFiles：大改动集只做 1-hop，签名向后兼容", () => {
    const tests = readdirSync(join(ROOT, "test"))
      .filter((n) => n.endsWith(".test.ts"))
      .map((n) => `test/${n}`)
      .sort();
    const walk = (dir: string, out: string[]): string[] => {
      for (const ent of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${ent.name}`;
        if (ent.isDirectory()) walk(rel, out);
        else if (rel.endsWith(".ts")) out.push(rel);
      }
      return out;
    };
    const core = ["test/index-registration.test.ts", "test/referee-kernel.test.ts"];
    const srcFiles = walk("src", []).filter((f) => !f.endsWith(".d.ts") && !f.endsWith(".test.ts"));
    assert.ok(srcFiles.length >= 13, `need >= 13 src files, got ${srcFiles.length}`);
    const changed = srcFiles.slice(0, 13);
    const base = { repoRoot: ROOT, changedFiles: [], allTestFiles: tests, coreContracts: core };
  
    const hop1Only = selectFastTests({ ...base, changedFiles: changed });
    const hop2 = selectFastTests({ ...base, changedFiles: changed, maxHop2ChangedFiles: 13 });
    for (const c of core) assert.ok(hop1Only.includes(c));
    assert.ok(hop1Only.length < hop2.length, `expected 1-hop subset: ${hop1Only.length} !< ${hop2.length}`);
    for (const t of hop1Only) assert.ok(hop2.includes(t));
    // 阈值边界：13 个改动文件时默认（12）只做 1-hop、显式放宽到 13 才展开 2-hop；恰好 12 个文件时默认仍展开 2-hop
    assert.deepEqual(selectFastTests({ ...base, changedFiles: changed, maxHop2ChangedFiles: 12 }), hop1Only);
    assert.equal(
      selectFastTests({ ...base, changedFiles: changed.slice(0, 12) }).length,
      selectFastTests({ ...base, changedFiles: changed.slice(0, 12), maxHop2ChangedFiles: 13 }).length,
    );
  });
  
  test("resolveFastTestChangedFiles：工作区未提交变更优先，--branch 或干净工作区回退分支变更集", () => {
    const branch = ["src/a.ts", "src/b.ts", "src/c.ts"];
    assert.deepEqual(resolveFastTestChangedFiles({ explicitBranch: false, dirtyPaths: ["src/d.ts"], branchChangedFiles: branch }), ["src/d.ts"]);
    assert.deepEqual(resolveFastTestChangedFiles({ explicitBranch: true, dirtyPaths: ["src/d.ts"], branchChangedFiles: branch }), branch);
    assert.deepEqual(resolveFastTestChangedFiles({ explicitBranch: false, dirtyPaths: [], branchChangedFiles: branch }), branch);
  });
});
