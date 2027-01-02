import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildIsolatedFishEnv,
  prepareSandboxModelConfig,
  stageReferencedMediaAssets,
} from "../scripts/itbed/sandbox-config.ts";
import {
  buildReplayUsageSummary,
  formatReplayUsage,
  listReplayModelRefs,
  parseReplayModelSpec,
  readSandboxUsageTotals,
  readToolCallLog,
  renderReplayUsageSection,
  resolveReplayModelRef,
} from "../scripts/itbed/replay-pricing.ts";

function makeTempModelsRepo() {
  const dir = mkdtempSync(join(tmpdir(), "yugang-replay-sbcfg-"));
  const repoConfig = join(dir, "repo-config");
  const runtimeConfig = join(dir, "runtime-config");
  mkdirSync(repoConfig, { recursive: true });
  mkdirSync(runtimeConfig, { recursive: true });
  const modelsJson = {
    models: {
      main: { provider: "alpha", model: "m1" },
      byGroup: {
        "qq:group:424242": { main: { provider: "alpha", model: "m1" }, vision: { provider: "alpha", model: "m2" } },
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
        models: [{ id: "glm-5.3-flash", input: ["text"] }],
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

describe("sandbox-config", () => {
  it("prepareSandboxModelConfig(faux) writes faux config and returns startFauxModel=true", () => {
    const f = makeTempModelsRepo();
    try {
      const res = prepareSandboxModelConfig({
        modelMode: "faux",
        repoModelsPath: f.modelsPath,
        repoAuthPath: f.authPath,
        runtimeConfigDir: f.runtimeConfig,
        fauxModelPort: 4403,
      });
      assert.equal(res.mode, "faux");
      assert.equal(res.mainModelId, "itbed-faux");
      assert.equal(res.startFauxModel, true);
      assert.equal(lstatSync(join(f.runtimeConfig, "auth.json")).isSymbolicLink(), false);
      const written = JSON.parse(readFileSync(join(f.runtimeConfig, "models.json"), "utf8")) as { models: { main: { provider: string } } };
      assert.equal(written.models.main.provider, "itbed-faux");
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("prepareSandboxModelConfig(real) copies models.json, symlinks auth.json, and leaves repo untouched", () => {
    const f = makeTempModelsRepo();
    try {
      const res = prepareSandboxModelConfig({
        modelMode: "real",
        repoModelsPath: f.modelsPath,
        repoAuthPath: f.authPath,
        runtimeConfigDir: f.runtimeConfig,
        fauxModelPort: 4403,
      });
      assert.equal(res.mode, "real");
      assert.equal(res.mainModelId, "m1");
      assert.equal(res.startFauxModel, false);
      assert.equal(lstatSync(join(f.runtimeConfig, "models.json")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(f.runtimeConfig, "auth.json")).isSymbolicLink(), true);
      assert.equal(readFileSync(f.modelsPath, "utf8"), f.modelsRaw);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("prepareSandboxModelConfig(<provider>/<model>) overrides main and clears byGroup[*].main + fallbacks.main", () => {
    const f = makeTempModelsRepo();
    try {
      const res = prepareSandboxModelConfig({
        modelMode: "zai-coding-cn/glm-5.3-flash",
        repoModelsPath: f.modelsPath,
        repoAuthPath: f.authPath,
        runtimeConfigDir: f.runtimeConfig,
        fauxModelPort: 4403,
      });
      assert.equal(res.mode, "real");
      assert.equal(res.mainModelId, "glm-5.3-flash");
      assert.equal(res.startFauxModel, false);

      const sbModels = JSON.parse(readFileSync(join(f.runtimeConfig, "models.json"), "utf8")) as {
        models: {
          main: { provider: string; model: string };
          byGroup?: Record<string, { main?: unknown; vision?: unknown }>;
          fallbacks?: { main?: unknown[] };
        };
      };
      assert.deepEqual(sbModels.models.main, { provider: "zai-coding-cn", model: "glm-5.3-flash" });
      assert.equal(sbModels.models.byGroup?.["qq:group:424242"]?.main, undefined);
      assert.ok(sbModels.models.byGroup?.["qq:group:424242"]?.vision);
      assert.deepEqual(sbModels.models.fallbacks?.main, []);
      assert.equal(readFileSync(f.modelsPath, "utf8"), f.modelsRaw);

      assert.throws(
        () =>
          prepareSandboxModelConfig({
            modelMode: "nope/missing",
            repoModelsPath: f.modelsPath,
            repoAuthPath: f.authPath,
            runtimeConfigDir: f.runtimeConfig,
            fauxModelPort: 4403,
          }),
        /nope/,
      );
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("prepareSandboxModelConfig with targetGroups preserves other groups and keeps thinking for same model", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-parity-"));
    const repoConfig = join(dir, "repo-config");
    const runtimeConfig = join(dir, "runtime-config");
    mkdirSync(repoConfig, { recursive: true });
    mkdirSync(runtimeConfig, { recursive: true });
    const modelsPath = join(repoConfig, "models.json");
    const authPath = join(repoConfig, "auth.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: {
          main: { provider: "alpha", model: "m1", thinking: "medium" },
          byGroup: {
            "qq:group:111111": { main: { provider: "alpha", model: "m1", thinking: "high" } },
            "qq:group:222222": { main: { provider: "beta", model: "b1", thinking: "low" } },
          },
        },
        providers: {
          alpha: { api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "m1" }, { id: "m2" }] },
          beta: { api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "b1" }] },
        },
      }),
    );
    writeFileSync(authPath, JSON.stringify({ alpha: { type: "api_key", key: "k" } }));
    try {
      prepareSandboxModelConfig({
        modelMode: "alpha/m1",
        repoModelsPath: modelsPath,
        repoAuthPath: authPath,
        runtimeConfigDir: runtimeConfig,
        fauxModelPort: 4403,
        targetGroups: ["111111"],
      });
      const written = JSON.parse(readFileSync(join(runtimeConfig, "models.json"), "utf8")) as {
        models: {
          main: { provider: string; model: string; thinking?: string };
          byGroup: Record<string, { main: { provider: string; model: string; thinking?: string } }>;
        };
      };
      assert.equal(written.models.main.thinking, "medium");
      assert.equal(written.models.byGroup["qq:group:111111"]?.main.thinking, "high");
      assert.deepEqual(written.models.byGroup["qq:group:222222"]?.main, { provider: "beta", model: "b1", thinking: "low" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("buildIsolatedFishEnv strips leaked host sidecar env vars unless explicitly passed", () => {
    const env = buildIsolatedFishEnv({
      baseEnv: {
        PATH: "/usr/bin",
        COMFYUI_URL: "http://leaked-comfy:8188",
        LOCAL_DRAW_LLM_URL: "http://leaked-llm:8080",
        RENDERER_URL: "http://leaked-renderer:8090",
        SANDBOX_URL: "http://leaked-sandbox:8091",
        BROWSER_SERVER_URL: "http://leaked-browser:8092",
        BROWSER_SERVER_TOKEN: "leaked-tok",
        PI_WORKER_SIDECAR_URL: "http://leaked-pi:9350",
        PI_WORKER_SIDECAR_TOKEN: "leaked-pi-tok",
        PI_WORKER_BRIDGE_PORT: "9351",
        PI_WORKER_PORT: "9350",
      },
      runtimeDir: "/tmp/rt",
      sbVar: "/tmp/sb/var",
      napcatPort: 4400,
      sixtyPort: 4401,
      biliPort: 4402,
      wsToken: "tok",
      groups: ["424242"],
      masterQq: "1000002",
      protocolQq: "1000001",
      explicitComfyUrl: "http://127.0.0.1:4404",
    });
    assert.equal(env.COMFYUI_URL, "http://127.0.0.1:4404");
    assert.equal(env.BILI_BASE_URL, "http://127.0.0.1:4402");
    assert.equal(env.LOCAL_DRAW_LLM_URL, "");
    assert.equal(env.RENDERER_URL, "");
    assert.equal(env.SANDBOX_URL, "");
    assert.equal(env.BROWSER_SERVER_URL, "");
    assert.equal(env.BROWSER_SERVER_TOKEN, "");
    assert.equal(env.PI_WORKER_SIDECAR_URL, "");
    assert.equal(env.PI_WORKER_SIDECAR_TOKEN, "");
    assert.equal(env.PI_WORKER_BRIDGE_PORT, "");
    assert.equal(env.PI_WORKER_PORT, "");

    const realBiliEnv = buildIsolatedFishEnv({
      runtimeDir: "/tmp/rt",
      sbVar: "/tmp/sb/var",
      napcatPort: 4400,
      sixtyPort: 4401,
      biliPort: 4402,
      useRealBili: true,
      wsToken: "tok",
      groups: ["424242"],
      masterQq: "1000002",
      protocolQq: "1000001",
    });
    assert.equal(realBiliEnv.BILI_BASE_URL, "");
  });

  it("stageReferencedMediaAssets copies only referenced files without touching source dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-media-"));
    const src = join(dir, "src-media");
    const dst = join(dir, "dst-assets");
    mkdirSync(join(src, "inbound"), { recursive: true });
    writeFileSync(join(src, "inbound", "a.jpg"), "img-a");
    writeFileSync(join(src, "inbound", "b.jpg"), "img-b");
    try {
      const before = readdirSync(join(src, "inbound")).sort();
      const map = stageReferencedMediaAssets({
        sourceMediaRoot: src,
        refs: ["inbound/a.jpg", "../escape.jpg", "inbound/missing.jpg"],
        targetAssetsDir: dst,
      });
      assert.equal(map.size, 1);
      const stagedName = map.get("inbound/a.jpg")!;
      assert.ok(stagedName);
      assert.equal(lstatSync(join(dst, stagedName)).isSymbolicLink(), false);
      assert.equal(readFileSync(join(dst, stagedName), "utf8"), "img-a");
      assert.deepEqual(readdirSync(join(src, "inbound")).sort(), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("replay-pricing", () => {
  it("parses, validates, summarizes usage/cost and reads tool-calls.jsonl", () => {
    const file = {
      providers: {
        p1: { models: [{ id: "m-a" }, { id: "m-b" }] },
      },
    };
    assert.deepEqual(listReplayModelRefs(file), ["p1/m-a", "p1/m-b"]);
    assert.deepEqual(parseReplayModelSpec("p1/m-a"), { provider: "p1", model: "m-a" });
    assert.deepEqual(resolveReplayModelRef(file, "p1/m-a"), { provider: "p1", model: "m-a" });

    const summary = buildReplayUsageSummary({
      model: "m-a",
      usage: { input: 1000, cacheRead: 1000, cacheWrite: 0, output: 500, total: 2500, cost: 0 },
      calls: 2,
      beats: 1,
      usdRate: 7.2,
      custom: { "m-a": { input: 1, cacheRead: 0.1, output: 2, currency: "CNY" } },
    });
    assert.equal(summary.priced, true);
    assert.equal(summary.cacheHitRate, 0.5);
    assert.match(formatReplayUsage(summary), /m-a/);

    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-pricing-"));
    const logPath = join(dir, "tool-calls.jsonl");
    const varDir = join(dir, "var");
    mkdirSync(join(varDir, "usage", "2026-12-24"), { recursive: true });
    writeFileSync(
      logPath,
      `${JSON.stringify({ tool: "say_words", mode: "real", ok: true })}\n${JSON.stringify({ tool: "search", mode: "mock", ok: true })}\n`,
    );
    writeFileSync(
      join(varDir, "usage", "2026-12-24", "usage.jsonl"),
      // 真实扁平格式（src/records/usage.ts write）+ 兼容的旧 { key, delta } 形状各一条
      `${JSON.stringify({ at: 1_769_568_000_000, day: "2026-12-24", chat: "qq:group:1", conv: "c1", input: 100, output: 20, cacheRead: 30, cacheWrite: 0, total: 150, cost: 0.5 })}\n` +
        `${JSON.stringify({ key: "qq:group:2", delta: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0 } })}\n` +
        `${JSON.stringify({ at: 1_769_568_000_001, day: "2026-12-24", chat: "qq:group:1", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 })}\n` +
        `not-json\n`,
    );
    try {
      const calls = readToolCallLog(logPath);
      assert.equal(calls.length, 2);
      const totals = readSandboxUsageTotals(varDir);
      assert.equal(totals.total.total, 167, "扁平记录与旧形状记录都计入总量");
      assert.equal(totals.total.cacheRead, 30);
      assert.equal(totals.byChat["qq:group:1"]?.total, 152, "扁平记录按 chat 聚合");
      assert.equal(totals.byChat["qq:group:2"]?.total, 15, "旧 { key, delta } 记录按 key 聚合");
      const md = renderReplayUsageSection({ summary, toolCalls: calls, policyLabel: "default=mock" });
      assert.match(md, /Token 与等效开支/);
      assert.match(md, /say_words：1 次/);
      assert.match(md, /search：1 次/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
