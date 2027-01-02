import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  listPresetDatasets,
  parseReplayThinking,
  resolveReplayDataset,
} from "../scripts/itbed/datasets.ts";
import { buildSlidingWindowPlan, loadChatlogLines } from "../scripts/itbed/chatlog-replay.ts";
import { prepareSandboxModelConfig } from "../scripts/itbed/sandbox-config.ts";

function makeTempModelsRepo() {
  const dir = mkdtempSync(join(tmpdir(), "yugang-replay-ds-"));
  const repoConfig = join(dir, "repo-config");
  const runtimeConfig = join(dir, "runtime-config");
  mkdirSync(repoConfig, { recursive: true });
  mkdirSync(runtimeConfig, { recursive: true });
  const modelsJson = {
    models: {
      main: { provider: "alpha", model: "m1", thinking: "low" },
      byGroup: {
        "qq:group:424242": {
          main: { provider: "alpha", model: "m1", thinking: "high" },
          vision: { provider: "alpha", model: "m2" },
        },
        "qq:group:999999": {
          main: { provider: "alpha", model: "m1", thinking: "medium" },
        },
      },
      fallbacks: {
        main: [{ provider: "alpha", model: "m2" }],
      },
    },
    providers: {
      alpha: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        models: [
          { id: "m1", input: ["text"] },
          { id: "m2", input: ["text", "image"] },
        ],
      },
      "zai-coding-cn": {
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        models: [{ id: "glm-5.4", input: ["text"] }],
      },
    },
  };
  const modelsPath = join(repoConfig, "models.json");
  const authPath = join(repoConfig, "auth.json");
  const modelsRaw = `${JSON.stringify(modelsJson, null, 2)}\n`;
  writeFileSync(modelsPath, modelsRaw);
  writeFileSync(authPath, `${JSON.stringify({ alpha: { type: "api_key", key: "fake-test-key" } })}\n`);
  return { dir, modelsPath, authPath, runtimeConfig, modelsRaw };
}

describe("datasets", () => {
  it("lists builtin preset datasets", () => {
    const list = listPresetDatasets();
    const names = list.map((item) => item.name);
    assert.ok(names.includes("adult-innuendo"));
    assert.ok(names.includes("private-rp"));
    assert.ok(names.includes("feature-suite"));
    assert.ok(names.includes("router-golden"));
  });

  it("resolves adult / adult-innuendo to 8 valid beats with defaultWarmup 0", () => {
    const r1 = resolveReplayDataset("adult");
    const r2 = resolveReplayDataset("adult-innuendo");
    assert.equal(r1.kind, "preset");
    assert.equal(r2.kind, "preset");
    assert.equal(r1.inputPath, r2.inputPath);
    assert.equal(r1.defaultWarmup, 0);
    const loaded = loadChatlogLines(r1.inputPath);
    assert.equal(loaded.badLines, 0);
    const plan = buildSlidingWindowPlan(loaded.lines, { windowSize: 100, warmupSize: 0, stepSeconds: 90, maxBeats: 20 });
    assert.equal(plan.beats.length, 8);
  });

  it("resolves private-rp to 6 valid beats with defaultWarmup 0", () => {
    const r = resolveReplayDataset("private-rp");
    assert.equal(r.kind, "preset");
    assert.equal(r.defaultWarmup, 0);
    const loaded = loadChatlogLines(r.inputPath);
    assert.equal(loaded.badLines, 0);
    const plan = buildSlidingWindowPlan(loaded.lines, { windowSize: 100, warmupSize: 0, stepSeconds: 90, maxBeats: 20 });
    assert.equal(plan.beats.length, 6);
  });

  it("resolves feature-suite with mediaRoot and defaultWarmup 12", () => {
    const r = resolveReplayDataset("feature-suite");
    assert.equal(r.kind, "preset");
    assert.equal(r.defaultWarmup, 12);
    assert.ok(r.mediaRoot?.endsWith("scripts/itbed/datasets/media"));
  });

  it("resolves group:<id>[@day[:N]] specs", () => {
    const g1 = resolveReplayDataset("group:174408629");
    assert.deepEqual(g1, {
      kind: "group",
      name: "group:174408629",
      groupId: "174408629",
      day: "latest",
      limit: 40,
    });
    const g2 = resolveReplayDataset("group:659976571@2027-01-01:25");
    assert.deepEqual(g2, {
      kind: "group",
      name: "group:659976571@2027-01-01:25",
      groupId: "659976571",
      day: "2027-01-01",
      limit: 25,
    });
  });

  it("rejects existing non-jsonl file, malformed group specs, and unknown presets", () => {
    assert.throws(() => resolveReplayDataset("/etc/passwd"));
    assert.throws(() => resolveReplayDataset("group:abc;rm"));
    assert.throws(() => resolveReplayDataset("group:123@../etc"));
    assert.throws(() => resolveReplayDataset("unknown-preset-xyz"));
  });

  it("parses valid thinking levels including max and rejects invalid ones", () => {
    assert.equal(parseReplayThinking("off"), "off");
    assert.equal(parseReplayThinking("low"), "low");
    assert.equal(parseReplayThinking("max"), "max");
    assert.equal(parseReplayThinking(" HIGH "), "high");
    assert.throws(() => parseReplayThinking("turbo"));
  });

  it("prepareSandboxModelConfig overwrites thinking in both real and explicit <provider>/<model> modes", () => {
    const f = makeTempModelsRepo();
    try {
      prepareSandboxModelConfig({
        modelMode: "real",
        repoModelsPath: f.modelsPath,
        repoAuthPath: f.authPath,
        runtimeConfigDir: f.runtimeConfig,
        fauxModelPort: 4403,
        thinking: "max",
      });
      const realWritten = JSON.parse(readFileSync(join(f.runtimeConfig, "models.json"), "utf8")) as {
        models: {
          main: { thinking?: string };
          byGroup: Record<string, { main?: { thinking?: string } }>;
        };
      };
      assert.equal(realWritten.models.main.thinking, "max");
      assert.equal(realWritten.models.byGroup["qq:group:424242"]?.main?.thinking, "max");
      assert.equal(realWritten.models.byGroup["qq:group:999999"]?.main?.thinking, "max");
      assert.equal(readFileSync(f.modelsPath, "utf8"), f.modelsRaw);

      prepareSandboxModelConfig({
        modelMode: "zai-coding-cn/glm-5.4",
        repoModelsPath: f.modelsPath,
        repoAuthPath: f.authPath,
        runtimeConfigDir: f.runtimeConfig,
        fauxModelPort: 4403,
        thinking: "off",
      });
      const explicitWritten = JSON.parse(readFileSync(join(f.runtimeConfig, "models.json"), "utf8")) as {
        models: {
          main: { provider: string; model: string; thinking?: string };
          byGroup?: Record<string, { main?: { thinking?: string } }>;
        };
      };
      assert.equal(explicitWritten.models.main.provider, "zai-coding-cn");
      assert.equal(explicitWritten.models.main.model, "glm-5.4");
      assert.equal(explicitWritten.models.main.thinking, "off");
      assert.equal(explicitWritten.models.byGroup?.["qq:group:424242"]?.main, undefined);
      assert.equal(readFileSync(f.modelsPath, "utf8"), f.modelsRaw);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
