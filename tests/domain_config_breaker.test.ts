import { describe, expect, it } from "vitest";
import {
  CIRCUIT_COOLDOWN_MS,
  CircuitBreakerRegistry,
  buildCandidateChain,
  classifyModelError,
  modelKey,
} from "../src/domain/circuit_breaker.ts";
import { DEFAULT_FISH_CONFIG, validateFishConfig } from "../src/domain/fish_config.ts";
import {
  validateAuthConfig,
  validateEnv,
  validateModelsConfig,
} from "../src/domain/models_config.ts";

describe("fish_config (Spec E1 & CFG-01, CFG-02)", () => {
  it("ignores non-object raw config and returns defaults", () => {
    for (const bad of [null, undefined, "str", 123, []]) {
      const res = validateFishConfig(bad);
      expect(res.config.engage.freeSeconds).toBe(60);
      expect(res.config.compact.byModel).toEqual({ "cliproxyapi-claude": 90000 });
      expect(res.warnings).toContain("fish.config.json 不是对象，整份忽略");
    }
  });

  it("applies valid values and clears compact.byModel when explicitly {}", () => {
    const res = validateFishConfig({
      engage: {
        freeSeconds: 120,
        freeBrowsePerHour: 0.5,
        freeBatchMax: 20,
        byGroup: { "123": { freeSeconds: 30 } },
      },
      compact: { maxTokens: 80000, byModel: {} },
      sendPacingSeconds: 10,
      thinking: true,
      drawRemote: { enabled: false, provider: "gpt" },
      slang: { enabled: true, syncSlots: ["04:00", "bad"], maxMissPerSync: 10 },
      asr: { enabled: true, maxSeconds: 120 },
      screenshot: { enabled: true, maxMessages: 10, cooldownSeconds: 60, defaultTheme: "dark" },
      coding: { enabled: false, cooldownSeconds: 15, idleResetMinutes: 60, defaultTheme: "light" },
      privateWhitelist: ["123", "abc", 456, "0"],
      voices: {
        默认: {
          engine: "gpt-sovits",
          speed: 1.2,
          url: "http://127.0.0.1:9880",
          hotFix: { a: "b" },
        },
        非法引擎: { engine: "edge" },
        空: { engine: "" },
      },
      drawMainBackend: "anima3.8b",
      gifAutoCollect: true,
      browserEnabled: true,
      browserMaxSteps: 20,
      browserMaxPerRound: 3,
    });
    expect(res.config.engage.freeSeconds).toBe(120);
    expect(res.config.engage.freeBrowsePerHour).toBe(0.5);
    expect(res.config.engage.byGroup["123"]).toEqual({ freeSeconds: 30 });
    expect(res.config.compact.maxTokens).toBe(80000);
    expect(res.config.compact.byModel).toEqual({});
    expect(res.config.privateWhitelist).toEqual(["123", "456"]);
    expect(res.warnings.some((w) => w.includes("abc"))).toBe(true);
    expect(res.config.voices).toEqual({
      默认: { engine: "gpt-sovits", speed: 1.2, url: "http://127.0.0.1:9880", hotFix: { a: "b" } },
    });
    expect(res.config.slang.syncSlots).toEqual(["04:00"]);
    expect(res.config.drawRemote.enabled).toBe(false);
    expect(res.config.drawRemote.provider).toBe("gpt");
    expect(res.config.drawMainBackend).toBe("anima3.8b");
    expect(res.config.gifAutoCollect).toBe(true);
    const allBadSlots = validateFishConfig({ slang: { syncSlots: ["bad", "99:99"] } });
    expect(allBadSlots.config.slang.syncSlots).toEqual(["03:30"]);
    const nonGoalLegacy = validateFishConfig({ drawBackend: "old", voiceHotFix: { x: "y" } });
    expect(nonGoalLegacy.warnings.some((w) => w.includes("drawBackend"))).toBe(true);
    expect(nonGoalLegacy.warnings.some((w) => w.includes("voiceHotFix"))).toBe(true);
  });

  it("CFG-01: rejects entire controlled block if any nested credential key exists", () => {
    const res = validateFishConfig({
      engage: { freeSeconds: 180, nested: { apiKey: "sk-secret" } },
      compact: { maxTokens: 50000, deep: [{ Token: "xyz" }] },
      drawRemote: { enabled: false, secret: "s" },
      slang: { enabled: false, refresh: "r" },
      asr: { enabled: false, access: "a" },
      screenshot: { enabled: false, key: "k" },
      coding: { enabled: false, api_key: "ak" },
      voices: { 默认: { engine: "x", token: "t" } },
    });
    expect(res.config.engage.freeSeconds).toBe(DEFAULT_FISH_CONFIG.engage.freeSeconds);
    expect(res.config.compact.maxTokens).toBe(DEFAULT_FISH_CONFIG.compact.maxTokens);
    expect(res.config.drawRemote.enabled).toBe(true);
    expect(res.config.slang.enabled).toBe(true);
    expect(res.config.asr.enabled).toBe(true);
    expect(res.config.screenshot.enabled).toBe(true);
    expect(res.config.coding.enabled).toBe(true);
    expect(res.config.voices).toEqual({});
    expect(res.warnings.filter((w) => w.includes("整块拒绝")).length).toBe(8);
  });

  it("warns on retired, non-goal, and unknown keys without rejecting", () => {
    const res = validateFishConfig({
      salvagePlainReply: true,
      ambientChance: 0.5,
      engagement: {},
      thinkingLevel: "high",
      weeklyGroupId: "123",
      unknownField: 42,
      sendPacingSeconds: 999,
    });
    expect(res.config.sendPacingSeconds).toBe(6);
    expect(res.warnings.some((w) => w.includes("salvagePlainReply"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("weeklyGroupId"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("unknownField"))).toBe(true);
  });
});

describe("models_config (Spec E2, E3 & CFG-02)", () => {
  const baseProviders = {
    p: { baseUrl: "https://api.example.com/v1", api: "openai-completions" },
    a: { baseUrl: "https://api.anthropic.com", api: "anthropic" },
    g: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google" },
  };

  it("validates env vars, QQ_ENABLED, container flag, COMFYUI_URL, and RENDERER pair", () => {
    const okEnv = validateEnv({
      ONEBOT_WS_URL: "ws://127.0.0.1:3001",
      ONEBOT_TOKEN: "",
      MASTER_QQ: "10001",
      GROUPS: "",
      PROTOCOL_QQ: "20001",
      YUGANG_CONTAINER: "1",
      COMFYUI_URL: "http://127.0.0.1:8188",
      RENDERER_URL: "http://127.0.0.1:9000",
      RENDERER_TOKEN: "tok",
      COOLDOWN_MS: "1000",
    });
    expect(okEnv.ok).toBe(true);
    expect(okEnv.parsed.groups).toEqual([]);
    expect(okEnv.parsed.qqEnabled).toBe(true);
    expect(okEnv.parsed.isContainer).toBe(true);
    expect(okEnv.parsed.comfyuiUrl).toBe("http://127.0.0.1:8188");
    expect(okEnv.parsed.rendererUrl).toBe("http://127.0.0.1:9000");
    expect(okEnv.warnings.some((w) => w.includes("COOLDOWN_MS"))).toBe(true);

    const badEnv = validateEnv({
      ONEBOT_WS_URL: "ws://127.0.0.1:3001",
      QQ_ENABLED: "false",
      COMFYUI_URL: "http://10.0.0.2:8188",
      RENDERER_URL: "http://127.0.0.1:9000",
    });
    expect(badEnv.ok).toBe(false);
    expect(badEnv.parsed.qqEnabled).toBe(false);
    expect(badEnv.parsed.comfyuiUrl).toBeUndefined();
    expect(badEnv.parsed.rendererUrl).toBeUndefined();
    const extEnv = validateEnv({
      ONEBOT_WS_URL: "ws://127.0.0.1:3001",
      ONEBOT_TOKEN: "",
      MASTER_QQ: "1",
      GROUPS: "",
      PROTOCOL_QQ: "2",
      COMFYUI_URL: "http://127.0.0.1:8188/api",
      LOCAL_DRAW_LLM_URL: "http://127.0.0.1:8080",
      BROWSER_SERVER_URL: "http://browser:9333",
      BROWSER_SERVER_TOKEN: "btok",
      BROWSER_PROXY: "http://127.0.0.1:7890",
    });
    expect(extEnv.parsed.comfyuiUrl).toBeUndefined();
    expect(extEnv.parsed).toMatchObject({
      localDrawLlmUrl: "http://127.0.0.1:8080",
      browserServerUrl: "http://browser:9333",
      browserServerToken: "btok",
      browserProxy: "http://127.0.0.1:7890",
    });
  });

  it("CFG-02: rejects vision_fallback + fallbacks.vision and bad byGroup keys with exact messages", () => {
    expect(() =>
      validateModelsConfig({
        providers: baseProviders,
        models: {
          main: { provider: "p", model: "m1" },
          vision_fallback: { provider: "p", model: "m2" },
          fallbacks: { vision: [{ provider: "p", model: "m3" }] },
        },
      }),
    ).toThrow("models.vision_fallback 与 models.fallbacks.vision 不能同时配置");

    expect(() =>
      validateModelsConfig({
        providers: baseProviders,
        models: {
          main: { provider: "p", model: "m1" },
          byGroup: { "qq:group:123": { main: { provider: "p", model: "m2" } } },
        },
      }),
    ).toThrow("models.byGroup 的群键「qq:group:123」不合法：QQ 群请直接用裸数字群号");
  });

  it("enforces role rules, embedding/asr in byGroup, provider existence, and baseUrl", () => {
    expect(() =>
      validateModelsConfig({
        providers: baseProviders,
        models: { main: { provider: "p", model: "m1" }, mystery: { provider: "p", model: "m" } },
      }),
    ).toThrow("models 里不认识的角色：mystery");

    expect(() =>
      validateModelsConfig({
        providers: baseProviders,
        models: {
          main: { provider: "p", model: "m1" },
          byGroup: { "12345": { embedding: { provider: "p", model: "emb" } } },
        },
      }),
    ).toThrow("models.byGroup.12345 不允许配置 embedding");

    expect(() =>
      validateModelsConfig({
        providers: { bad: { baseUrl: "https://api.anthropic.com/v1", api: "anthropic" } },
        models: { main: { provider: "bad", model: "claude" } },
      }),
    ).toThrow("不能带 /v1");

    expect(() =>
      validateModelsConfig({
        providers: baseProviders,
        models: { main: { provider: "nope", model: "m1" } },
      }),
    ).toThrow("models.main 的 provider 不在 providers 里：nope");
  });

  it("validateAuthConfig allows missing general key but throws for missing wan_image key", () => {
    const cfg = validateModelsConfig({
      providers: baseProviders,
      models: { main: { provider: "p", model: "m1" }, wan_image: { provider: "a", model: "wan" } },
    });
    expect(() =>
      validateAuthConfig({ p: { type: "api_key", key: "k1" } }, cfg, "config/auth.json"),
    ).toThrow("models.wan_image 没有可用 API key：config/auth.json");
    const keys = validateAuthConfig(
      { p: { type: "api_key", key: "k1" }, a: { type: "api_key", key: "k2" } },
      cfg,
      "config/auth.json",
    );
    expect(keys.p).toBe("k1");
    expect(keys.a).toBe("k2");
    expect(keys.g).toBe("");
  });
});

describe("circuit_breaker (Spec E4 & FB-01, FB-02)", () => {
  it("FB-01: classifies errors accurately", () => {
    expect(classifyModelError({ status: 401, message: "Unauthorized" }).kind).toBe("hard_trip");
    expect(classifyModelError({ status: 404, message: "Not Found" }).kind).toBe("hard_trip");
    expect(classifyModelError({ status: 422, message: "Unprocessable" }).kind).toBe("hard_trip");
    expect(classifyModelError({ status: 503, message: "Unavailable" }).kind).toBe("hard_trip");
    expect(classifyModelError(new Error("fetch failed ECONNREFUSED")).kind).toBe("hard_trip");
    expect(classifyModelError(new Error("insufficient_quota")).kind).toBe("hard_trip");
    expect(classifyModelError(new Error("余额不足")).kind).toBe("hard_trip");
    expect(classifyModelError({ status: 429, message: "rate limit" }).kind).toBe("transient_trip");
    expect(classifyModelError(new Error("1302 overloaded")).kind).toBe("transient_trip");
    expect(classifyModelError({ status: 500, message: "Internal" }).kind).toBe("transient_trip");
    expect(classifyModelError(new Error("1301 content_filter")).kind).toBe("switch_only");
    expect(classifyModelError({ status: 400, message: "safety check" }).kind).toBe("switch_only");
    expect(classifyModelError(new Error("does not support image")).kind).toBe("switch_only");
    expect(classifyModelError({ name: "AbortError", message: "aborted" }).kind).toBe("no_switch");
    expect(classifyModelError(new Error("context_length_exceeded")).kind).toBe("no_switch");
    expect(classifyModelError({ status: 400, message: "bad param" }).kind).toBe("no_switch");
    expect(classifyModelError(new Error("unknown boom")).kind).toBe("transient_trip");
  });

  it("FB-01 & FB-02: trips on 1 hard / 2 transient, half-open single probe, degraded ordering", () => {
    const cb = new CircuitBreakerRegistry();
    const k1 = "p/m1";
    const k2 = "p/m2";

    expect(cb.recordFailure(k1, "transient_trip", 0).tripped).toBe(false);
    expect(cb.getState(k1).state).toBe("closed");
    expect(cb.recordFailure(k1, "transient_trip", 1000).tripped).toBe(true);
    expect(cb.getState(k1).state).toBe("open");
    expect(cb.canAttempt(k1, 1000 + CIRCUIT_COOLDOWN_MS - 1)).toBe(false);

    // Half-open allows exactly 1 probe
    expect(cb.canAttempt(k1, 1000 + CIRCUIT_COOLDOWN_MS)).toBe(true);
    expect(cb.canAttempt(k1, 1000 + CIRCUIT_COOLDOWN_MS + 1)).toBe(false);

    // Probe failure reopens
    const failProbe = cb.recordFailure(k1, "hard_trip", 1000 + CIRCUIT_COOLDOWN_MS);
    expect(failProbe.tripped).toBe(true);
    expect(cb.getState(k1).state).toBe("open");
    expect(cb.canAttempt(k1, 1000 + CIRCUIT_COOLDOWN_MS * 2)).toBe(true);

    // Probe success closes and logs recovery
    const ok = cb.recordSuccess(k1);
    expect(ok.recovered).toBe(true);
    expect(ok.log).toContain("模型熔断恢复");
    expect(cb.getState(k1).state).toBe("closed");

    // Both open -> ordered by earliest openUntilMs
    cb.recordFailure(k1, "hard_trip", 5000);
    cb.recordFailure(k2, "hard_trip", 2000);
    const ordered = cb.orderCandidates(
      [
        { provider: "p", model: "m1" },
        { provider: "p", model: "m2" },
      ],
      6000,
    );
    expect(ordered.map(modelKey)).toEqual([k2, k1]);
  });

  it("buildCandidateChain puts primary first and deduplicates fallbacks in order", () => {
    const cfg = validateModelsConfig({
      providers: { p: { baseUrl: "https://api.example.com/v1", api: "openai-completions" } },
      models: {
        main: { provider: "p", model: "m1" },
        fallbacks: {
          main: [
            { provider: "p", model: "m1" },
            { provider: "p", model: "m2" },
            { provider: "p", model: "m2" },
            { provider: "p", model: "m3" },
          ],
        },
        byGroup: { "999": { main: { provider: "p", model: "mg" } } },
      },
    });
    expect(buildCandidateChain("main", undefined, cfg).map(modelKey)).toEqual([
      "p/m1",
      "p/m2",
      "p/m3",
    ]);
    expect(buildCandidateChain("main", "999", cfg).map(modelKey)).toEqual([
      "p/mg",
      "p/m1",
      "p/m2",
      "p/m3",
    ]);
    expect(buildCandidateChain("vision", undefined, cfg).map(modelKey)).toEqual(["p/m1"]);
  });
});
