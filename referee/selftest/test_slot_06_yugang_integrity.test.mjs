import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { manifest, probeEnvironment, run } from "../slots/slot_06_yugang_integrity.mjs";

const tmpDirs = [];
const REQUIRED_PERSONAS = [
  "默认",
  "claude",
  "gemini",
  "grok",
  "qwen",
  "凯尔希",
  "爱莉希雅",
  "长征机",
  "鲸鱼娘",
];

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function makeYugangCfg(maxWiringDebt = 6) {
  return {
    yugang: {
      default_persona: "默认",
      required_personas: REQUIRED_PERSONAS,
      required_config_files: [".env.example", "config/fish.config.example.json"],
      compose_file: "compose.yaml",
      max_wiring_debt: maxWiringDebt,
    },
  };
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot06-"));
  tmpDirs.push(dir);
  for (const name of REQUIRED_PERSONAS) {
    writeFile(dir, `personas/${name}/persona.md`, `# ${name}\n`);
    writeFile(dir, `personas/${name}/group.md`, "# group\n");
    writeFile(dir, `personas/${name}/engage.md`, "# engage\n");
    if (name !== "默认") {
      writeFile(dir, `personas/${name}/lore.md`, "# lore\n");
    }
  }
  writeFile(dir, ".env.example", "KEY=VAL\n");
  writeFile(dir, "config/fish.config.example.json", '{"ok":true}\n');
  writeFile(dir, "scripts/sidecars/Dockerfile.browser", "FROM node:22\n");
  writeFile(
    dir,
    "compose.yaml",
    "services:\n  browser:\n    build:\n      dockerfile: scripts/sidecars/Dockerfile.browser\n",
  );
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe("slot_06_yugang_integrity", () => {
  it("exposes valid manifest and probes yugang layout", async () => {
    assert.equal(manifest.id, "slot_06_yugang_integrity");
    assert.equal(manifest.lane, "gate");
    const repo = makeTempRepo();
    assert.equal((await probeEnvironment({ repoRoot: repo, archConfig: makeYugangCfg() })).status, "ok");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "referee-slot06-empty-"));
    tmpDirs.push(empty);
    assert.equal((await probeEnvironment({ repoRoot: empty, archConfig: {} })).status, "fail");
  });

  it("passes when all 9 personas, configs, and compose dockerfiles are valid", async () => {
    const repo = makeTempRepo();
    const res = await run({ repoRoot: repo, archConfig: makeYugangCfg() });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.meta.personasChecked, 9);
    assert.equal(res.meta.dockerfilesChecked, 1);
  });

  it("reports L0 persona-incomplete when persona.md or lore.md is missing", async () => {
    const repo = makeTempRepo();
    fs.unlinkSync(path.join(repo, "personas/默认/persona.md"));
    fs.unlinkSync(path.join(repo, "personas/claude/lore.md"));
    const res = await run({ repoRoot: repo, archConfig: makeYugangCfg() });
    assert.equal(res.ok, false);
    const bad = res.violations.filter((v) => v.ruleId === "persona-incomplete" && v.severity === "L0");
    assert.equal(bad.length, 2);
  });

  it("reports L0 when required config or compose Dockerfile is missing", async () => {
    const repo = makeTempRepo();
    fs.unlinkSync(path.join(repo, "config/fish.config.example.json"));
    fs.unlinkSync(path.join(repo, "scripts/sidecars/Dockerfile.browser"));
    const res = await run({ repoRoot: repo, archConfig: makeYugangCfg() });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.ruleId === "config-file-invalid" && v.severity === "L0"));
    assert.ok(res.violations.some((v) => v.ruleId === "compose-dockerfile-missing" && v.severity === "L0"));
  });

  it("reports L1 and ok=true when wiring debt is within max_wiring_debt", async () => {
    const repo = makeTempRepo();
    writeFile(
      repo,
      "src/app/runtime_ext.ts",
      'export const tool = { parameters: { type: "object" } };\n',
    );
    writeFile(
      repo,
      "src/app/runtime_ext_tools.ts",
      "export function stub() { return { scheduled: true }; }\n",
    );
    const res = await run({ repoRoot: repo, archConfig: makeYugangCfg(2) });
    assert.equal(res.ok, true);
    assert.equal(res.meta.wiringDebtCount, 2);
    assert.ok(res.violations.every((v) => v.severity === "L1"));
  });

  it("reports L0 wiring-debt-increased when debt exceeds max_wiring_debt", async () => {
    const repo = makeTempRepo();
    writeFile(
      repo,
      "src/app/runtime_ext.ts",
      [
        'export const a = { parameters: { type: "object" } };',
        "export const cbs = { sendReaction: async () => undefined, getGroupMembers: async () => null };",
      ].join("\n"),
    );
    const res = await run({ repoRoot: repo, archConfig: makeYugangCfg(2) });
    assert.equal(res.ok, false);
    assert.equal(res.meta.wiringDebtCount, 3);
    assert.ok(res.violations.some((v) => v.ruleId === "wiring-debt-increased" && v.severity === "L0"));
  });
});
