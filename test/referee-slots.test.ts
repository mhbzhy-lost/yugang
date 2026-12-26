import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArchitectureSpec, SlotContext } from "../scripts/referee/kernel/contracts.ts";
import { slotArchContracts } from "../scripts/referee/slots/02-arch-contracts.ts";
import { slotTypecheckFast, slotTypecheckRatchet } from "../scripts/referee/slots/03-typecheck.ts";
import { evaluatePromptMatrixRows, slotPrompts } from "../scripts/referee/slots/04-prompts.ts";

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
  const fast = await slotTypecheckFast.run(makeCtx(ROOT));
  assert.equal(fast.ok, true, `fast typecheck failed: ${JSON.stringify(fast.violations)}`);

  const ratchet = await slotTypecheckRatchet.run(makeCtx(ROOT));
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
