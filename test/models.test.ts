/**
 * 模型配置与凭据是两件事：
 *  - config/models.json 是本机文件（gitignore）；进仓库的是模板 config/models.example.json
 *    （角色表 + provider 地址 + 模型清单 + 兼容值），下面的结构断言都读模板
 *  - 凭据在 config/auth.json（gitignore），loadFishModels 只读它，不依赖 ~/pi-config
 *  - 四大标准协议（openai-completions / openai-responses / anthropic-messages / google-generative-ai）
 *    均由 @earendil-works/pi-ai 原生承载，纯 API Key，拒绝已退役的 auth: "oauth" 与旧私有 api
 *  - describeModel 永远不吐 key
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeModel,
  loadFishModels,
  loadProviderConfig,
  modelsGroupOverrideKey,
  readCredentialFile,
  resolveGroupModels,
  resolveThinking,
  thinkingOffWarning,
  type SupportedProviderApi,
  type FishModelConfig,
} from "../src/model/config.ts";
import { resolveRouterModelChain } from "../src/model/role-helpers.ts";
import type { AddressInfo } from "node:net";
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import {
  assertModelExists,
  createFishModels,
  getStreamTiming,
  providerProxyHosts,
  shouldInjectTemperature,
  withScopedTemperature,
  wrapStreamWithIdleTimeout,
} from "../src/model/models.ts";
import { probeModelConfig } from "../src/model/probe.ts";
import { DATA_HOME, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH } from "../src/paths.ts";

const EXAMPLE_MODELS = fileURLToPath(new URL("../config/models.example.json", import.meta.url));
const FAKE_KEY = "test-key-0123456789abcdef";

let cachedSelfSignedCert: { dir: string; key: Buffer; cert: Buffer } | null | undefined;
function getSelfSignedCert(): { key: Buffer; cert: Buffer } | null {
  if (cachedSelfSignedCert !== undefined) return cachedSelfSignedCert;
  const dir = mkdtempSync(join(tmpdir(), "fish-models-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const cert = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { encoding: "utf8" },
  );
  if (cert.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    cachedSelfSignedCert = null;
    return null;
  }
  cachedSelfSignedCert = { dir, key: readFileSync(keyPath), cert: readFileSync(certPath) };
  return cachedSelfSignedCert;
}
test.after(() => {
  if (cachedSelfSignedCert?.dir) {
    rmSync(cachedSelfSignedCert.dir, { recursive: true, force: true });
    cachedSelfSignedCert = undefined;
  }
});

function scratch(): { modelsPath: string; credentialsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fish-model-"));
  const modelsPath = join(dir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: {
        main: { provider: "gw", model: "Fast" },
      },
      providers: {
        gw: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          compat: { maxTokensField: "max_tokens", supportsStore: false },
          models: [
            { id: "Fast", contextWindow: 1000, maxTokens: 100, compat: { maxTokensField: "max_completion_tokens" } },
            { id: "Slow", contextWindow: 2000, maxTokens: 200 },
          ],
        },
      },
    }),
  );
  const credentialsPath = join(dir, "credentials.json");
  writeFileSync(credentialsPath, JSON.stringify({ gw: { key: FAKE_KEY } }), { mode: 0o600 });
  return { modelsPath, credentialsPath };
}

test("config/models.example.json 模板能按角色解析且包含三大 CLIProxyAPI 标准协议 provider", () => {
  const selection = loadFishModels({ modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.ok(selection.main.providerId && selection.main.modelId, "models.main 必须能解析");
  assert.ok(selection.vision.providerId && selection.vision.modelId, "models.vision 必须能解析");
  assert.equal(Object.hasOwn(selection, "image"), false, "已退役的 image 角色不再解析");
  const raw = JSON.parse(readFileSync(EXAMPLE_MODELS, "utf8")) as Record<string, unknown>;
  assert.equal("default" in raw, false, "models.json 不该再有 default：模型选择只走 models 角色表");

  const providerOnly = loadProviderConfig("qoder-pool", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(providerOnly.providerId, "qoder-pool");
  assert.equal(providerOnly.modelId, "DeepSeek-Flash");
  assert.match(providerOnly.baseUrl, /^http/);
  assert.deepEqual(providerOnly.models.map((m) => m.id), ["DeepSeek-Flash"]);

  const codex = loadProviderConfig("cliproxyapi-codex", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(codex.api, "openai-responses");
  assert.equal(codex.baseUrl, "http://cliproxyapi:8317/v1");

  const claude = loadProviderConfig("cliproxyapi-claude", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(claude.api, "anthropic-messages");
  assert.equal(claude.baseUrl, "http://cliproxyapi:8317");

  const gemini = loadProviderConfig("cliproxyapi-gemini", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(gemini.api, "google-generative-ai");
  assert.equal(gemini.baseUrl, "http://cliproxyapi:8317/v1beta");
});

test("glm-5.3-flash：reasoning 保持 true，thinkingLevelMap 六档全 null（思考永久关闭）", () => {
  const config = JSON.parse(readFileSync(EXAMPLE_MODELS, "utf8")) as {
    providers: Record<string, { models: { id: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }[] }>;
  };
  const entry = config.providers["zai-coding-cn"].models.find((m) => m.id === "glm-5.3-flash");
  assert.ok(entry, "模板里必须有 glm-5.3-flash");
  assert.equal(entry.reasoning, true, "reasoning 不能改 false：不发 thinking 参数，GLM 服务端会默认开思考");
  assert.deepEqual(
    Object.keys(entry.thinkingLevelMap ?? {}).sort(),
    ["high", "low", "max", "medium", "minimal", "off", "xhigh"],
    "thinkingLevelMap 必须六档齐全",
  );
  assert.deepEqual(
    Object.values(entry.thinkingLevelMap ?? {}).filter((v) => v !== null),
    [],
    "六档必须全 null：可用档位只剩 off，pi-ai 永远钳到 off，zai 发 thinking.type=disabled",
  );
});

test("config/auth.json 与 config/models.json 必须在 gitignore 里", () => {
  const ignore = readFileSync(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");
  assert.match(ignore, /^config\/auth\.json$/m, "凭据文件没被忽略，一次 git add 就进仓库了");
  assert.match(ignore, /^config\/models\.json$/m, "模型配置是本机文件，没被忽略就会把机器专属配置带进仓库");
});

test("模板里不能有 key", () => {
  const raw = JSON.stringify(loadFishModels({ modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" }));
  assert.ok(!/sk-|api_key|"key":\s*"[^"]{20,}/.test(raw), "config/models.example.json 里疑似写了凭据");
});

test("凭据默认和 models.json 同目录（config/auth.json），缺了就报缺失而不是崩", () => {
  const { modelsPath, credentialsPath } = scratch();
  const selection = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(selection.main.key, FAKE_KEY);
  assert.equal(selection.vision.providerId, selection.main.providerId);
  assert.equal(selection.vision.modelId, selection.main.modelId);
  assert.equal(loadFishModels({ modelsPath, credentialsPath: "/nonexistent" }).main.key, "");
});

test("provider 级 compat 兜底（仅 openai-completions 注入默认 maxTokensField）", (t) => {
  const { modelsPath, credentialsPath } = scratch();
  const selection = loadFishModels({ modelsPath, credentialsPath });
  const fast = selection.main.models.find((m) => m.id === "Fast")!;
  const slow = loadProviderConfig("gw", { modelsPath, credentialsPath, modelId: "Slow" }).models.find((m) => m.id === "Slow")!;
  assert.equal((fast.compat as Record<string, unknown>)["maxTokensField"], "max_completion_tokens");
  assert.equal((slow.compat as Record<string, unknown>)["maxTokensField"], "max_tokens");
  assert.equal((slow.compat as Record<string, unknown>)["supportsStore"], false);

  const dir = mkdtempSync(join(tmpdir(), "fish-compat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mp = join(dir, "models.json");
  writeFileSync(mp, JSON.stringify({
    models: { main: { provider: "cl", model: "claude-sonnet" } },
    providers: {
      cl: {
        api: "anthropic-messages",
        baseUrl: "http://cliproxyapi:8317",
        models: [{ id: "claude-sonnet", contextWindow: 200000, maxTokens: 8192 }],
      },
    },
  }));
  const loaded = loadFishModels({ modelsPath: mp, credentialsPath: "/nonexistent" });
  assert.equal(loaded.main.models[0]?.compat, undefined, "非 openai-completions 不应注入 maxTokensField");
});

test("describeModel 里不会出现 key 内容", () => {
  const { modelsPath, credentialsPath } = scratch();
  const shown = JSON.stringify(describeModel(loadFishModels({ modelsPath, credentialsPath }).main));
  assert.ok(!shown.includes(FAKE_KEY), "key 泄漏进 describeModel 了");
  assert.match(shown, /已加载/);
});

test("没有 key 就不许建 Models", () => {
  const { modelsPath } = scratch();
  const selection = loadFishModels({ modelsPath, credentialsPath: "/nonexistent" });
  assert.throws(() => createFishModels(selection.main), /没有拿到/);
});

test("build 出来的 Models 能找到配置里的模型，找不到时报可用清单", () => {
  const { modelsPath, credentialsPath } = scratch();
  const selection = loadFishModels({ modelsPath, credentialsPath });
  const models = createFishModels(selection.main);
  assert.doesNotThrow(() => assertModelExists(models, "gw", "Fast"));
  assert.throws(() => assertModelExists(models, "gw", "不存在"), /Fast, Slow/);
});

test("四大标准协议均可经 createFishModels 装配，省略 baseUrl 时补齐非空官方默认串", () => {
  const cases: Array<{ api: SupportedProviderApi; expectedBaseUrl: string; expectedHost: string }> = [
    { api: "openai-completions", expectedBaseUrl: "https://api.openai.com/v1", expectedHost: "api.openai.com" },
    { api: "openai-responses", expectedBaseUrl: "https://api.openai.com/v1", expectedHost: "api.openai.com" },
    { api: "anthropic-messages", expectedBaseUrl: "https://api.anthropic.com", expectedHost: "api.anthropic.com" },
    { api: "google-generative-ai", expectedBaseUrl: "https://generativelanguage.googleapis.com/v1beta", expectedHost: "generativelanguage.googleapis.com" },
  ];

  for (const { api, expectedBaseUrl, expectedHost } of cases) {
    const config = {
      providerId: `p-${api}`,
      modelId: "m-1",
      baseUrl: "",
      api,
      models: [{ id: "m-1", contextWindow: 100000, maxTokens: 4096 }],
      key: FAKE_KEY,
      keySource: "/tmp/auth.json",
      configSource: "/tmp/models.json",
      credentialsPath: "/tmp/auth.json",
    };
    const models = createFishModels(config);
    const registered = models.getModel(`p-${api}`, "m-1");
    assert.ok(registered, `${api} 应注册模型`);
    assert.equal(registered.api, api);
    assert.equal(registered.baseUrl, expectedBaseUrl, `${api} 缺省 baseUrl 必须非空`);
    assert.deepEqual(providerProxyHosts(config), [expectedHost]);
  }

  assert.deepEqual(
    providerProxyHosts({
      providerId: "cp",
      modelId: "m-1",
      baseUrl: "http://cliproxyapi:8317/v1",
      api: "openai-responses",
      models: [],
      key: FAKE_KEY,
      keySource: "",
      configSource: "",
      credentialsPath: "",
    }),
    ["cliproxyapi"],
  );
});

test("auth: oauth 与退役/未知 api 在加载与构模期均先于缺 key 报错并给出迁移提示", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fish-retire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) auth: "oauth"（无 key 时也优先报迁移错）
  const oauthPath = join(dir, "oauth.json");
  writeFileSync(oauthPath, JSON.stringify({
    models: { main: { provider: "old-codex", model: "gpt-5" } },
    providers: {
      "old-codex": { api: "openai-responses", auth: "oauth", models: [{ id: "gpt-5" }] },
    },
  }));
  assert.throws(
    () => loadFishModels({ modelsPath: oauthPath, credentialsPath: "/nonexistent" }),
    /auth.*oauth.*已退役.*CLIProxyAPI/,
  );

  // 2) 退役 api（无 key 时也在 buildConfig 优先报不支持 api）
  for (const retiredApi of ["antigravity-code-assist", "google-code-assist", "openai-codex-responses", "unknown-api"]) {
    const retiredPath = join(dir, `${retiredApi}.json`);
    writeFileSync(retiredPath, JSON.stringify({
      models: { main: { provider: "legacy", model: "m1" } },
      providers: {
        legacy: { api: retiredApi, models: [{ id: "m1" }] },
      },
    }));
    assert.throws(
      () => loadFishModels({ modelsPath: retiredPath, credentialsPath: "/nonexistent" }),
      /不支持.*CLIProxyAPI/,
      `${retiredApi} 应被 loadFishModels 拒绝`,
    );

    // 直接调 createFishModels（缺 key）也先报不支持 api 而非模糊缺 key
    assert.throws(
      () => createFishModels({
        providerId: "legacy",
        modelId: "m1",
        baseUrl: "",
        api: retiredApi as never,
        models: [{ id: "m1" }],
        key: "",
        keySource: "/nonexistent",
        configSource: retiredPath,
        credentialsPath: "/nonexistent",
      }),
      /不支持.*CLIProxyAPI/,
      `${retiredApi} 在 createFishModels 缺 key 时也应优先报迁移错`,
    );
  }
});

test("google-generative-ai 在 registerGlobalProxy=false 且带 proxy 时不注入自定义 opts.fetch（不触发 pi-ai 拒绝）", async () => {
  const models = createFishModels(
    {
      providerId: "cp-gemini",
      modelId: "gemini-3-flash",
      baseUrl: "http://127.0.0.1:9/v1beta",
      api: "google-generative-ai",
      models: [
        {
          id: "gemini-3-flash",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 4096,
        },
      ],
      key: FAKE_KEY,
      keySource: "/tmp/auth.json",
      configSource: "/tmp/models.json",
      credentialsPath: "/tmp/auth.json",
      proxy: "http://127.0.0.1:7897",
    },
    { registerGlobalProxy: false },
  );
  const model = models.getModel("cp-gemini", "gemini-3-flash")!;
  const controller = new AbortController();
  controller.abort();
  const msg = await models.streamSimple(model, { messages: [{ role: "user", content: "hi" }] }, { signal: controller.signal }).result();
  assert.doesNotMatch(
    String(msg.errorMessage ?? ""),
    /Custom fetch is not supported/i,
    "google-generative-ai 绝不得触发 pi-ai 自定义 fetch 拒绝错误",
  );
});

test("readCredentialFile / loadProviderConfig：忽略残留 oauth 条目、损坏 JSON 不泄原文、缺 models 报语义错", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fish-model-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badAuth = join(dir, "bad-auth.json");
  writeFileSync(badAuth, '{"gw": "sk-top-secret-raw-text', { mode: 0o600 });

  assert.throws(
    () => readCredentialFile(badAuth, "gw"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes("sk-top-secret-raw-text"), "不得泄露损坏 auth.json 原文");
      return true;
    },
  );

  const mixedAuth = join(dir, "mixed-auth.json");
  writeFileSync(
    mixedAuth,
    JSON.stringify({
      legacyOauth: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3600_000 },
      strKey: "local",
      objKey: { type: "api_key", key: "sk-123" },
      blankKey: "   ",
    }),
    { mode: 0o600 },
  );
  assert.equal(readCredentialFile(mixedAuth, "legacyOauth"), undefined, "残留 oauth 条目必须忽略返回 undefined");
  assert.deepEqual(readCredentialFile(mixedAuth, "strKey"), { type: "api_key", key: "local" });
  assert.deepEqual(readCredentialFile(mixedAuth, "objKey"), { type: "api_key", key: "sk-123" });
  assert.equal(readCredentialFile(mixedAuth, "blankKey"), undefined, "纯空白 key 视作未配置");

  const badModels = join(dir, "bad-models.json");
  writeFileSync(badModels, JSON.stringify({ providers: { broken: { api: "openai-completions" } } }));
  assert.throws(
    () => loadProviderConfig("broken", { modelsPath: badModels, credentialsPath: "/nonexistent" }),
    /models/,
  );
});

test("thinkingOffWarning：非 openai-completions reasoning 模型显式 off=null 时仍返回告警", () => {
  const warn = thinkingOffWarning({
    providerId: "cp-gemini",
    modelId: "gemini-3.8-flash-tiered",
    baseUrl: "http://cliproxyapi:8317/v1beta",
    api: "google-generative-ai",
    models: [
      {
        id: "gemini-3.8-flash-tiered",
        reasoning: true,
        thinkingLevelMap: { off: null, low: "low" },
      },
    ],
    key: FAKE_KEY,
    keySource: "",
    configSource: "",
    credentialsPath: "",
  });
  assert.ok(warn && warn.includes("off=null"), `期望返回关不掉思考告警，实际：${String(warn)}`);

  const ok = thinkingOffWarning({
    providerId: "cp-claude",
    modelId: "claude-sonnet-4-5",
    baseUrl: "http://cliproxyapi:8317",
    api: "anthropic-messages",
    models: [{ id: "claude-sonnet-4-5", reasoning: true }],
    key: FAKE_KEY,
    keySource: "",
    configSource: "",
    credentialsPath: "",
  });
  assert.equal(ok, undefined);
});

test("resolveThinking：角色引用显式 thinkingLevel 优先于全局开关，缺省仍按全局开关回落", () => {
  const base: FishModelConfig = {
    providerId: "qwen-token-plan-cn",
    modelId: "qwen3.8-flash",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [
      {
        id: "qwen3.8-flash",
        reasoning: true,
        thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
      },
    ],
    key: FAKE_KEY,
    keySource: "",
    configSource: "",
    credentialsPath: "",
  };
  assert.equal(resolveThinking(false, base), "off");
  assert.equal(resolveThinking(true, base), "low");
  assert.equal(resolveThinking(false, { ...base, thinkingLevel: "high" }), "high");
  assert.equal(resolveThinking(true, { ...base, thinkingLevel: "off" }), "off");
});

test("probeModelConfig：不覆写全局 scopedProxies、通过局部代理发请求且 safeError 抹除 api key 与引号密钥", async (t) => {
  const certPair = getSelfSignedCert();
  if (!certPair) {
    t.skip("需要 openssl");
    return;
  }

  let proxyHits = 0;
  let directHits = 0;
  const tlsServer = https.createServer({ key: certPair.key, cert: certPair.cert }, (req, res) => {
    req.resume();
    if (req.headers["x-via-proxy-check"] === "direct") directHits += 1;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: `failed with ${FAKE_KEY} and "api_key": "quoted-secret-777"`,
      }),
    );
  });
  await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", r));
  const tlsAddr = tlsServer.address();
  assert.ok(tlsAddr && typeof tlsAddr !== "string");

  const proxySockets = new Set<Duplex>();
  const proxyServer = http.createServer();
  proxyServer.on("connect", (req, clientSocket, head) => {
    proxyHits += 1;
    const [host, port] = String(req.url).split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    proxySockets.add(clientSocket);
    proxySockets.add(upstream);
    const drop = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("error", drop);
    clientSocket.on("error", drop);
  });
  await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
  const proxyAddr = proxyServer.address();
  assert.ok(proxyAddr && typeof proxyAddr !== "string");

  const prevTls = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
  process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
  t.after(async () => {
    if (prevTls === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = prevTls;
    for (const s of proxySockets) s.destroy();
    proxyServer.closeAllConnections();
    tlsServer.closeAllConnections();
    await new Promise<void>((r) => proxyServer.close(() => r()));
    await new Promise<void>((r) => tlsServer.close(() => r()));
  });

  const err = await probeModelConfig({
    providerId: "probe-isolated",
    modelId: "gpt-test",
    baseUrl: `https://127.0.0.1:${tlsAddr.port}/v1`,
    api: "openai-completions",
    models: [
      {
        id: "gpt-test",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 8192,
      },
    ],
    key: FAKE_KEY,
    keySource: "/tmp/auth.json",
    configSource: "",
    credentialsPath: "/tmp/auth.json",
    proxy: `http://127.0.0.1:${proxyAddr.port}`,
  }).catch((e) => e as Error);

  assert.ok(err instanceof Error);
  assert.ok(proxyHits >= 1, "probeModelConfig 应经局部 proxyFetch 发送模型请求");
  assert.ok(!err.message.includes(FAKE_KEY), "safeError 必须抹除 config.key");
  assert.ok(!err.message.includes("quoted-secret-777"), "safeError 必须抹除 JSON 引号形式 api_key");

  // 验证全局 globalThis.fetch 未被 probeModelConfig 注入 127.0.0.1 的 scopedProxies 污染
  const hitsBefore = proxyHits;
  const directRes = await fetch(`https://127.0.0.1:${tlsAddr.port}/direct`, {
    headers: { "x-via-proxy-check": "direct" },
  });
  assert.equal(directRes.status, 500);
  assert.equal(directHits, 1);
  assert.equal(proxyHits, hitsBefore, "probeModelConfig 不得覆写全局 scopedProxies");
});

test("F-d4a2aea55424：probeModelConfig 对带 proxy 的 google-generative-ai provider 经代理探活且结束后零残留", async (t) => {
  const certPair = getSelfSignedCert();
  if (!certPair) {
    t.skip("需要 openssl");
    return;
  }

  let proxyHits = 0;
  let directHits = 0;
  const tlsServer = https.createServer({ key: certPair.key, cert: certPair.cert }, (req, res) => {
    req.resume();
    if (req.headers["x-via-proxy-check"] === "direct") directHits += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
    res.end(
      chunk({
        candidates: [{ content: { parts: [{ text: "在的" }], role: "model" }, index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        modelVersion: "gemini-test",
      })
      + chunk({
        candidates: [{ content: { parts: [{ text: "" }], role: "model" }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        modelVersion: "gemini-test",
      }),
    );
  });
  await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", r));
  const tlsAddr = tlsServer.address() as AddressInfo;

  const proxySockets = new Set<Duplex>();
  const proxyServer = http.createServer();
  proxyServer.on("connect", (req, clientSocket, head) => {
    proxyHits += 1;
    const [host, port] = String(req.url).split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    proxySockets.add(clientSocket);
    proxySockets.add(upstream);
    const drop = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("error", drop);
    clientSocket.on("error", drop);
  });
  await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
  const proxyAddr = proxyServer.address() as AddressInfo;

  const prevTls = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
  process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
  const fetchBefore = globalThis.fetch;
  t.after(async () => {
    if (prevTls === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = prevTls;
    globalThis.fetch = fetchBefore;
    for (const s of proxySockets) s.destroy();
    proxyServer.closeAllConnections();
    tlsServer.closeAllConnections();
    await new Promise<void>((r) => proxyServer.close(() => r()));
    await new Promise<void>((r) => tlsServer.close(() => r()));
  });

  const result = await probeModelConfig({
    providerId: "probe-gemini",
    modelId: "gemini-test",
    baseUrl: `https://127.0.0.1:${tlsAddr.port}/v1beta`,
    api: "google-generative-ai",
    models: [
      {
        id: "gemini-test",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 4096,
      },
    ],
    key: FAKE_KEY,
    keySource: "/tmp/auth.json",
    configSource: "",
    credentialsPath: "/tmp/auth.json",
    proxy: `http://127.0.0.1:${proxyAddr.port}`,
  }).catch((e) => e as Error);

  assert.ok(!(result instanceof Error), `google-generative-ai + proxy 探活不得假阴性：${result instanceof Error ? result.message : ""}`);
  assert.ok(proxyHits >= 1, "google-generative-ai + proxy 的探活请求必须经 provider 代理发送");
  assert.equal((result as { text: string }).text, "在的");

  // finally 清理：探活结束后临时代理路由必须全部注销，globalThis.fetch 原样恢复
  const hitsBefore = proxyHits;
  const directRes = await fetch(`https://127.0.0.1:${tlsAddr.port}/direct`, {
    headers: { "x-via-proxy-check": "direct" },
  });
  await directRes.text();
  assert.equal(directHits, 1);
  assert.equal(proxyHits, hitsBefore, "探活结束后不得残留 127.0.0.1 的临时代理路由");
  assert.equal(globalThis.fetch, fetchBefore, "探活结束后 globalThis.fetch 必须原样恢复");
});

const TTFT_MODEL: Model<Api> = {
  id: "m-ttft",
  name: "m-ttft",
  api: "openai-completions",
  provider: "ttft",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 512,
};

function partialAssistant(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: TTFT_MODEL.api,
    provider: TTFT_MODEL.provider,
    model: TTFT_MODEL.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/** 只实现 for-await 的假事件流：每步先睡 delayMs 再吐 event，用于确定性地制造首包延迟。 */
function fakeEventStream(steps: Array<[delayMs: number, event: AssistantMessageEvent]>): AssistantMessageEventStream {
  async function* gen(): AsyncIterableIterator<AssistantMessageEvent> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (const [delayMs, event] of steps) {
        if (delayMs > 0) {
          await new Promise<void>((r) => {
            timer = setTimeout(() => {
              timer = undefined;
              r();
            }, delayMs);
            timer.unref?.();
          });
        }
        yield event;
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return { [Symbol.asyncIterator]: () => gen() } as unknown as AssistantMessageEventStream;
}

test("F-764454d457d4 TTFT：首个内容事件（text_start / thinking_start / toolcall_start）记 ttftMs，start 不算，时序只进 WeakMap", async () => {
  const partial = partialAssistant();
  const finalMsg: AssistantMessage = { ...partial, content: [{ type: "text", text: "在" }] };

  // start 立即到、首个内容事件延迟 40ms：ttft 必须覆盖这段首包等待，且 start 自身不触发计时
  const wrapped = wrapStreamWithIdleTimeout(TTFT_MODEL, () => fakeEventStream([
    [0, { type: "start", partial }],
    [40, { type: "text_start", contentIndex: 0, partial }],
    [5, { type: "done", reason: "stop", message: finalMsg }],
  ]));
  const msg = await wrapped.result();
  assert.equal(msg, finalMsg, "wrapper 必须原样透传 done 事件的 message");
  const timing = getStreamTiming(msg);
  assert.ok(timing, "done 事件的 message 必须挂载 StreamTiming");
  assert.equal(typeof timing.ttftMs, "number");
  assert.ok(timing.ttftMs! >= 30, `ttftMs 应覆盖首包前延迟，实际 ${timing.ttftMs}`);
  assert.equal(typeof timing.totalMs, "number", "done 出口必须写 totalMs（S10）");
  assert.ok(timing.totalMs >= timing.ttftMs!, "totalMs 覆盖到 done 的全程，不早于 ttftMs");
  for (const key of Object.keys(msg)) {
    assert.doesNotMatch(key, /ttft|timing/i, `时序不得注入 AssistantMessage 属性：${key}`);
  }
  assert.equal(getStreamTiming({ ...finalMsg }), undefined, "WeakMap 按对象身份：克隆消息不继承时序");

  // 思考流与工具调用流同样以各自的首个内容事件计 TTFT
  for (const firstContent of [
    { type: "thinking_start", contentIndex: 0, partial } as AssistantMessageEvent,
    { type: "toolcall_start", contentIndex: 0, partial } as AssistantMessageEvent,
  ]) {
    const probeMsg: AssistantMessage = { ...partial, content: [{ type: "text", text: "x" }] };
    const stream = wrapStreamWithIdleTimeout(TTFT_MODEL, () => fakeEventStream([
      [0, { type: "start", partial }],
      [40, firstContent],
      [0, { type: "done", reason: "stop", message: probeMsg }],
    ]));
    const settled = await stream.result();
    assert.ok(getStreamTiming(settled)?.ttftMs !== undefined, `${firstContent.type} 必须记录 ttftMs`);
  }
});

test("F-764454d457d4 TTFT：内层 error 事件、超时构造 msg 与 catch 构造 msg 三处同样写入 WeakMap", async () => {
  const partial = partialAssistant();

  // 1) 内层 error 事件：result() 以 event.error 解析，时序必须挂在同一条消息上
  const errMsg: AssistantMessage = { ...partial, stopReason: "error", errorMessage: "boom" };
  const errored = wrapStreamWithIdleTimeout(TTFT_MODEL, () => fakeEventStream([
    [0, { type: "start", partial }],
    [40, { type: "text_start", contentIndex: 0, partial }],
    [0, { type: "error", reason: "error", error: errMsg }],
  ]));
  const settledErr = await errored.result();
  assert.equal(settledErr, errMsg);
  assert.ok(getStreamTiming(errMsg)?.ttftMs !== undefined, "内层 error 事件的 error 消息必须写入 WeakMap");
  assert.equal(typeof getStreamTiming(errMsg)?.totalMs, "number", "内层 error 出口必须写 totalMs（S10）");

  // 2) 首包超时：没有任何内容事件，msg 仍需挂载时序但 ttftMs 为 undefined
  const timedOut = wrapStreamWithIdleTimeout(
    TTFT_MODEL,
    () => fakeEventStream([[10_000, { type: "start", partial }]]),
    undefined,
    { firstEventTimeoutMs: 30, chunkIdleTimeoutMs: 30 },
  );
  const timeoutMsg = await timedOut.result();
  assert.equal(timeoutMsg.stopReason, "error");
  assert.match(String(timeoutMsg.errorMessage), /首包无响应超时/);
  assert.ok(getStreamTiming(timeoutMsg), "超时构造的 msg 必须写入 WeakMap");
  assert.equal(getStreamTiming(timeoutMsg)?.ttftMs, undefined, "无内容事件时不得伪造 ttftMs");
  assert.ok(getStreamTiming(timeoutMsg)!.totalMs >= 25, `超时出口必须写 totalMs 且覆盖超时时长（S10），实际 ${getStreamTiming(timeoutMsg)!.totalMs}`);

  // 3) 底层流中途抛错：已见过内容事件，catch 构造的 msg 必须带 ttftMs
  const broken = wrapStreamWithIdleTimeout(TTFT_MODEL, () => {
    async function* gen(): AsyncIterableIterator<AssistantMessageEvent> {
      yield { type: "start", partial };
      await new Promise((r) => setTimeout(r, 40));
      yield { type: "text_start", contentIndex: 0, partial };
      throw new Error("socket hang up");
    }
    return { [Symbol.asyncIterator]: () => gen() } as unknown as AssistantMessageEventStream;
  }, undefined, { firstEventTimeoutMs: 5_000, chunkIdleTimeoutMs: 5_000 });
  const brokenMsg = await broken.result();
  assert.equal(brokenMsg.stopReason, "error");
  assert.match(String(brokenMsg.errorMessage), /socket hang up/);
  assert.ok(getStreamTiming(brokenMsg)?.ttftMs !== undefined, "catch 构造的 msg 必须写入 WeakMap 并带 ttftMs");
  assert.ok(getStreamTiming(brokenMsg)!.totalMs >= 35, `catch 出口必须写 totalMs（S10），实际 ${getStreamTiming(brokenMsg)!.totalMs}`);
});

test("F-764454d457d4 TTFT：真实 openai-completions SSE 经 createFishModels 端到端记录首包 TTFT", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const t1 = setTimeout(() => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify({
        id: "cmpl-ttft",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "m-ttft-sse",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "cmpl-ttft",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "m-ttft-sse",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }, 180);
    res.on("close", () => clearTimeout(t1));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const cfg: FishModelConfig = {
    providerId: "ttft-sse",
    modelId: "m-ttft-sse",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions",
    models: [{ id: "m-ttft-sse", name: "m-ttft-sse", input: ["text"], contextWindow: 8192, maxTokens: 512 }],
    key: FAKE_KEY,
    keySource: "test",
    configSource: "test",
    credentialsPath: "test",
  };
  const models = createFishModels(cfg);
  const model = models.getModel("ttft-sse", "m-ttft-sse")!;
  const msg = await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }).result();
  assert.equal(msg.stopReason, "stop", msg.errorMessage);
  const timing = getStreamTiming(msg);
  assert.ok(timing, "真实流结束消息必须挂载 StreamTiming");
  assert.ok(typeof timing.ttftMs === "number" && timing.ttftMs >= 150, `端到端 ttftMs 应覆盖 180ms 首包延迟，实际 ${timing.ttftMs}`);
  for (const key of Object.keys(msg)) {
    assert.doesNotMatch(key, /ttft|timing/i, `时序不得注入 AssistantMessage 属性：${key}`);
  }
});

test("compose.yaml 与 config/cliproxyapi.example.yaml 结构兜底：sidecar 固定 digest、内网直连、NO_PROXY 与标准协议模板一致", () => {
  const composePath = fileURLToPath(new URL("../compose.yaml", import.meta.url));
  const cliproxyExamplePath = fileURLToPath(new URL("../config/cliproxyapi.example.yaml", import.meta.url));
  const compose = readFileSync(composePath, "utf8");

  assert.match(compose, /^\s{2}cliproxyapi:/m, "compose.yaml 必须声明 cliproxyapi sidecar 服务");
  assert.match(
    compose,
    /image:\s*eceasy\/cli-proxy-api@sha256:[0-9a-f]{64}/,
    "cliproxyapi 镜像必须固定 @sha256: digest，不得使用浮动 tag",
  );
  assert.match(compose, /\.\/var\/cliproxyapi:\/data/, "cliproxyapi 必须 bind mount ./var/cliproxyapi:/data");
  assert.doesNotMatch(compose, /8317:8317/, "cliproxyapi 不得向宿主机发布 8317 端口（避免冲突）");
  assert.match(compose, /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+cliproxyapi/, "fish.depends_on 必须包含 cliproxyapi");
  const noProxyLine = compose.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("cliproxyapi"), `fish 的 NO_PROXY 必须包含 cliproxyapi：${noProxyLine}`);

  const exampleYaml = readFileSync(cliproxyExamplePath, "utf8");
  assert.match(exampleYaml, /^config-version:\s*8\b/m);
  assert.match(exampleYaml, /^\s*host:\s*"0\.0\.0\.0"/m);
  assert.match(exampleYaml, /^\s*port:\s*8317\b/m);
  assert.match(exampleYaml, /^\s*auth-dir:\s*"\/data\/auth"/m);
  assert.ok(!/sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|ya29\./.test(exampleYaml), "cliproxyapi 模板不得含真实密钥");

  const rawModels = JSON.parse(readFileSync(EXAMPLE_MODELS, "utf8")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  const codex = rawModels.providers["cliproxyapi-codex"];
  const claude = rawModels.providers["cliproxyapi-claude"];
  const gemini = rawModels.providers["cliproxyapi-gemini"];
  assert.equal(codex?.["api"], "openai-responses");
  assert.equal(codex?.["baseUrl"], "http://cliproxyapi:8317/v1");
  assert.equal(claude?.["api"], "anthropic-messages");
  assert.equal(claude?.["baseUrl"], "http://cliproxyapi:8317");
  assert.equal(gemini?.["api"], "google-generative-ai");
  assert.equal(gemini?.["baseUrl"], "http://cliproxyapi:8317/v1beta");
  for (const [id, provider] of Object.entries(rawModels.providers)) {
    assert.equal(provider["auth"], undefined, `${id} 不得再含 auth`);
    assert.equal(provider["oauthClient"], undefined, `${id} 不得再含 oauthClient`);
    assert.equal(provider["userAgent"], undefined, `${id} 不得再含 userAgent`);
    assert.equal(provider["transport"], undefined, `${id} 不得再含 transport`);
  }
});

test("scripts/creds.ts：损坏的 auth.json 不得在 stderr 回显明文 key 片段", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fish-creds-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configDir = join(dir, "config");
  const credsCli = fileURLToPath(new URL("../scripts/creds.ts", import.meta.url));
  writeFileSync(join(dir, "keep"), "");
  spawnSync("mkdir", ["-p", configDir]);
  writeFileSync(
    join(configDir, "auth.json"),
    '{"deepseek": {"type": "api_key", "key": "sk-SECRET-LEAK-CHECK-9999"}, "broken": oops}',
    { mode: 0o600 },
  );
  const res = spawnSync(process.execPath, [credsCli, "show"], {
    env: { ...process.env, YUGANG_ROOT: dir },
    encoding: "utf8",
  });
  assert.equal(res.status, 1);
  assert.ok(!res.stderr.includes("sk-SECRET-LEAK-CHECK-9999"), `stderr 不得泄露密钥：${res.stderr}`);
  assert.ok(!res.stdout.includes("sk-SECRET-LEAK-CHECK-9999"), `stdout 不得泄露密钥：${res.stdout}`);
  assert.match(res.stderr, /JSON 损坏/);
});

test("models.example.json 包含 dashscope provider 与可选 embedding 角色，缺凭据不拒启", () => {
  const selection = loadFishModels({ modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.ok(selection.embedding, "models.example.json 应配置可选 embedding 角色");
  assert.equal(selection.embedding.provider, "dashscope");
  assert.equal(selection.embedding.modelId, "text-embedding-v4");
  assert.equal(selection.embedding.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(selection.embedding.dimensions, 512);
  assert.equal(selection.embedding.apiKey, "");

  const dashscope = loadProviderConfig("dashscope", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(dashscope.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.ok(dashscope.models.some((m) => m.id === "text-embedding-v4"));

  const authExample = JSON.parse(
    readFileSync(fileURLToPath(new URL("../config/auth.example.json", import.meta.url)), "utf8"),
  ) as Record<string, unknown>;
  assert.ok("dashscope" in authExample, "config/auth.example.json 应包含 dashscope 占位条目");
});

test("models.embedding：正确读取 auth.json 的 .key、缺省 dimensions=512、校验越界与缺失 provider", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fish-embedding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      gw: { type: "api_key", key: FAKE_KEY },
      dashscope: { type: "api_key", key: "sk-test-embedding-001" },
    }),
    { mode: 0o600 },
  );

  const baseProviders = {
    gw: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "Fast" }] },
    dashscope: {
      api: "openai-completions",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      proxy: "http://127.0.0.1:7897",
      models: [{ id: "text-embedding-v4" }],
    },
  };

  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: {
        main: { provider: "gw", model: "Fast" },
        embedding: { provider: "dashscope", model: "text-embedding-v4" },
      },
      providers: baseProviders,
    }),
  );
  const loaded = loadFishModels({ modelsPath, credentialsPath: authPath });
  assert.deepEqual(loaded.embedding, {
    provider: "dashscope",
    modelId: "text-embedding-v4",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: "sk-test-embedding-001",
    dimensions: 512,
    proxy: "http://127.0.0.1:7897",
  });

  for (const badDim of [63, 2049, 512.5, 0, -1, "512"]) {
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: {
          main: { provider: "gw", model: "Fast" },
          embedding: { provider: "dashscope", model: "text-embedding-v4", dimensions: badDim },
        },
        providers: baseProviders,
      }),
    );
    assert.throws(
      () => loadFishModels({ modelsPath, credentialsPath: authPath }),
      /dimensions/,
      `非法 dimensions=${String(badDim)} 必须报错`,
    );
  }

  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: {
        main: { provider: "gw", model: "Fast" },
        embedding: { provider: "missing-provider", model: "text-embedding-v4" },
      },
      providers: baseProviders,
    }),
  );
  assert.throws(
    () => loadFishModels({ modelsPath, credentialsPath: authPath }),
    /models\.embedding.*provider/,
  );

  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: {
        main: { provider: "gw", model: "Fast" },
        embedding: { provider: "dashscope", model: "text-embedding-v4" },
      },
      providers: {
        ...baseProviders,
        dashscope: { api: "openai-completions", baseUrl: "", models: [{ id: "text-embedding-v4" }] },
      },
    }),
  );
  assert.throws(
    () => loadFishModels({ modelsPath, credentialsPath: authPath }),
    /baseUrl/,
  );
});

test("SLANG_DB_PATH 默认派生自 DATA_HOME 且 .env.example 已登记", () => {
  assert.equal(SLANG_DB_PATH, join(DATA_HOME, "slang.db"));
  const envExample = readFileSync(fileURLToPath(new URL("../.env.example", import.meta.url)), "utf8");
  assert.match(envExample, /SLANG_DB_PATH=/);
});

test("SLANG_SYNC_LOG_PATH 默认派生自 DATA_HOME 且 .env.example 已登记", () => {
  assert.equal(SLANG_SYNC_LOG_PATH, join(DATA_HOME, "slang-sync.jsonl"));
  const envExample = readFileSync(fileURLToPath(new URL("../.env.example", import.meta.url)), "utf8");
  assert.match(envExample, /SLANG_SYNC_LOG_PATH=/);
});

// ─── models.byGroup：分群全角色覆盖 + 全局回落 ───
// byGroup 的键与 engage.byGroup 同口径：QQ 群用裸数字群号，其他平台 `<platform>:<id>`；
// 群条目里只写想覆盖的角色，没写的（以及没列进 byGroup 的群 / 私聊 / worker 会话）一律回落全局 models.<role>；
// vision_fallback / wan_image 可写 null 显式禁用该群的兜底（与「省略 = 回落全局」区分）。

const BYGROUP_PROVIDERS = {
  gw: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "Fast" }, { id: "Slow" }] },
  vlm: { api: "openai-completions", baseUrl: "http://127.0.0.1:10/v1", models: [{ id: "Eye" }] },
  wan: {
    api: "openai-completions",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    proxy: "http://127.0.0.1:7897",
    models: [{ id: "wan" }],
  },
};

const BYGROUP_AUTH = { gw: { key: FAKE_KEY }, vlm: { key: FAKE_KEY }, wan: { type: "api_key", key: FAKE_KEY } };

function groupScratch(models: Record<string, unknown>, auth: Record<string, unknown> = BYGROUP_AUTH) {
  const dir = mkdtempSync(join(tmpdir(), "fish-bygroup-"));
  const modelsPath = join(dir, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ models, providers: BYGROUP_PROVIDERS }));
  const credentialsPath = join(dir, "auth.json");
  writeFileSync(credentialsPath, JSON.stringify(auth), { mode: 0o600 });
  return { dir, modelsPath, credentialsPath };
}

test("models.byGroup：解析全角色覆盖（含 vision_fallback / wan_image 的 null 显式禁用），同 {provider, model} 共用同一 FishModelConfig", (t) => {
  const { dir, modelsPath, credentialsPath } = groupScratch({
    main: { provider: "gw", model: "Fast" },
    vision: { provider: "vlm", model: "Eye" },
    vision_fallback: { provider: "gw", model: "Slow" },
    drawer: { provider: "gw", model: "Slow" },
    browser: { provider: "vlm", model: "Eye" },
    wan_image: { provider: "wan", model: "wan" },
    image: { provider: "gw", model: "Slow" },
    byGroup: {
      "123456": {
        main: { provider: "gw", model: "Slow" },
        vision: { provider: "gw", model: "Fast" },
        vision_fallback: null,
        drawer: { provider: "vlm", model: "Eye" },
        browser: { provider: "gw", model: "Slow" },
        wan_image: null,
        image: { provider: "vlm", model: "Eye" },
      },
      "654321": {
        main: { provider: "gw", model: "Slow" },
        wan_image: { provider: "wan", model: "wan" },
      },
      "wechat:room1": { main: { provider: "vlm", model: "Eye" } },
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const selection = loadFishModels({ modelsPath, credentialsPath });
  const byGroup = selection.byGroup;
  assert.ok(byGroup, "写了 byGroup 就要挂到 FishModelsSelection 上");
  assert.deepEqual(Object.keys(byGroup).sort(), ["123456", "654321", "wechat:room1"]);

  const a = byGroup["123456"]!;
  assert.deepEqual([a.main?.providerId, a.main?.modelId], ["gw", "Slow"]);
  assert.deepEqual([a.vision?.providerId, a.vision?.modelId], ["gw", "Fast"]);
  assert.equal(a.visionFallback, null, "vision_fallback: null 要保留为显式禁用，不能当成省略");
  assert.deepEqual([a.drawer?.providerId, a.drawer?.modelId], ["vlm", "Eye"]);
  assert.deepEqual([a.browser?.providerId, a.browser?.modelId], ["gw", "Slow"]);
  assert.equal(a.wanImage, null, "wan_image: null 要保留为显式禁用，不能当成省略");
  assert.equal(Object.hasOwn(a, "image"), false, "已退役的 image 角色宽容忽略，不进分群覆盖");

  const b = byGroup["654321"]!;
  assert.equal(b.vision, undefined, "没写的角色不建配置（运行时回落全局）");
  assert.equal(b.visionFallback, undefined);
  assert.equal(b.wanImage?.apiKey, FAKE_KEY);
  assert.equal(b.wanImage?.baseUrl, "https://dashscope.aliyuncs.com", "byGroup 的 wan_image 同样剥掉 /compatible-mode/v1 后缀");
  assert.equal(b.wanImage?.proxy, "http://127.0.0.1:7897", "byGroup 的 wan_image 同样保留 provider 代理");

  // 去重：相同 {provider, model} 的角色共用同一份 FishModelConfig（跨群、跨全局）
  assert.equal(a.main, b.main, "两群引用同一模型应共用同一对象");
  assert.equal(a.main, selection.drawer, "byGroup 与全局同 ref 应共用同一对象");
  assert.equal(a.vision, selection.main);
  assert.equal(a.drawer, selection.vision);
  assert.equal(a.browser, selection.drawer);
  assert.equal(byGroup["wechat:room1"]?.main, selection.vision);
  assert.equal(a.main.key, FAKE_KEY, "byGroup 角色的凭据同样只驻留内存");
});

test("models.byGroup：缺省或空对象时不挂 byGroup 字段（保持 FishModelsSelection 向后兼容）", (t) => {
  const absent = groupScratch({ main: { provider: "gw", model: "Fast" } });
  const empty = groupScratch({ main: { provider: "gw", model: "Fast" }, byGroup: {} });
  t.after(() => {
    rmSync(absent.dir, { recursive: true, force: true });
    rmSync(empty.dir, { recursive: true, force: true });
  });
  assert.equal("byGroup" in loadFishModels({ modelsPath: absent.modelsPath, credentialsPath: absent.credentialsPath }), false);
  assert.equal("byGroup" in loadFishModels({ modelsPath: empty.modelsPath, credentialsPath: empty.credentialsPath }), false);
});

test("models.byGroup：拒绝非对象 / 非法群键 / 非对象群条目 / 未知角色 / embedding / 非空角色写 null / 缺 provider·model·key", (t) => {
  const mainOnly = { provider: "gw", model: "Slow" };
  const cases: Array<{ name: string; byGroup: unknown; pattern: RegExp }> = [
    { name: "数组", byGroup: [], pattern: /models\.byGroup 必须是对象/ },
    { name: "null", byGroup: null, pattern: /models\.byGroup 必须是对象/ },
    { name: "字符串", byGroup: "123", pattern: /models\.byGroup 必须是对象/ },
    { name: "空群键", byGroup: { "": { main: mainOnly } }, pattern: /models\.byGroup 的群键「」.*群号/ },
    { name: "QQ chatKey 当键", byGroup: { "qq:group:123": { main: mainOnly } }, pattern: /qq:group:123.*裸数字群号/ },
    { name: "带人格后缀", byGroup: { "123#爱莉希雅": { main: mainOnly } }, pattern: /群键「123#爱莉希雅」/ },
    { name: "含空格", byGroup: { "bad key": { main: mainOnly } }, pattern: /群键「bad key」/ },
    { name: "非 QQ 平台 chatKey 当键", byGroup: { "wechat:group:room1": { main: mainOnly } }, pattern: /群键「wechat:group:room1」/ },
    { name: "未注册平台前缀", byGroup: { "wx:room1": { main: mainOnly } }, pattern: /群键「wx:room1」/ },
    { name: "group 前缀当平台", byGroup: { "group:123456": { main: mainOnly } }, pattern: /群键「group:123456」/ },
    { name: "private 前缀当平台", byGroup: { "private:10001": { main: mainOnly } }, pattern: /群键「private:10001」/ },
    { name: "worker 前缀当平台", byGroup: { "worker:news": { main: mainOnly } }, pattern: /群键「worker:news」/ },
    { name: "空群覆盖对象", byGroup: { "123": {} }, pattern: /models\.byGroup\["123"\] 不能为空对象/ },
    { name: "群条目是字符串", byGroup: { "123": "gw/Fast" }, pattern: /models\.byGroup\["123"\] 必须是对象/ },
    { name: "群条目是数组", byGroup: { "123": [] }, pattern: /models\.byGroup\["123"\] 必须是对象/ },
    { name: "群条目是 null", byGroup: { "123": null }, pattern: /models\.byGroup\["123"\] 必须是对象/ },
    { name: "未知角色", byGroup: { "123": { voice: mainOnly } }, pattern: /models\.byGroup\["123"\] 里不认识的角色：voice/ },
    {
      name: "embedding（全局独占）",
      byGroup: { "123": { embedding: mainOnly } },
      pattern: /models\.byGroup\["123"\].*embedding.*全局独占/,
    },
    { name: "main=null", byGroup: { "123": { main: null } }, pattern: /models\.byGroup\["123"\]\.main 必须同时写 provider 和 model/ },
    { name: "vision=null", byGroup: { "123": { vision: null } }, pattern: /models\.byGroup\["123"\]\.vision 必须同时写 provider 和 model/ },
    { name: "drawer=null", byGroup: { "123": { drawer: null } }, pattern: /models\.byGroup\["123"\]\.drawer 必须同时写 provider 和 model/ },
    { name: "browser=null", byGroup: { "123": { browser: null } }, pattern: /models\.byGroup\["123"\]\.browser 必须同时写 provider 和 model/ },
    { name: "未知 provider", byGroup: { "123": { main: { provider: "nope", model: "Slow" } } }, pattern: /models\.byGroup\["123"\]\.main 的 provider 不在 providers 里：nope/ },
    { name: "缺 model", byGroup: { "123": { vision: { provider: "gw" } } }, pattern: /models\.byGroup\["123"\]\.vision 必须同时写 provider 和 model/ },
    { name: "缺 provider", byGroup: { "123": { drawer: { model: "Slow" } } }, pattern: /models\.byGroup\["123"\]\.drawer 必须同时写 provider 和 model/ },
    { name: "wan_image 未知 provider", byGroup: { "123": { wan_image: { provider: "nope", model: "wan" } } }, pattern: /models\.byGroup\["123"\]\.wan_image 的 provider 不在 providers 里：nope/ },
  ];

  for (const c of cases) {
    const { dir, modelsPath, credentialsPath } = groupScratch({ main: { provider: "gw", model: "Fast" }, byGroup: c.byGroup });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    assert.throws(
      () => loadFishModels({ modelsPath, credentialsPath }),
      c.pattern,
      `${c.name} 应被拒绝`,
    );
  }

  // wan_image 缺可用 key（残留 oauth 条目视作无凭据）→ 与全局同款 fail closed
  const noKey = groupScratch(
    { main: { provider: "gw", model: "Fast" }, byGroup: { "123": { wan_image: { provider: "wan", model: "wan" } } } },
    { ...BYGROUP_AUTH, wan: { type: "oauth" } },
  );
  t.after(() => rmSync(noKey.dir, { recursive: true, force: true }));
  assert.throws(
    () => loadFishModels({ modelsPath: noKey.modelsPath, credentialsPath: noKey.credentialsPath }),
    /models\.byGroup\["123"\]\.wan_image 没有可用 API key/,
    "wan_image 缺 key 应被拒绝",
  );
});

test("resolveGroupModels：按群覆盖优先、未覆盖角色与未配置会话回落全局，null 显式禁用不回落", (t) => {
  const { dir, modelsPath, credentialsPath } = groupScratch({
    main: { provider: "gw", model: "Fast" },
    vision: { provider: "vlm", model: "Eye" },
    vision_fallback: { provider: "gw", model: "Slow" },
    wan_image: { provider: "wan", model: "wan" },
    byGroup: {
      "111": { main: { provider: "gw", model: "Slow" } },
      "222": { main: { provider: "vlm", model: "Eye" }, vision: { provider: "vlm", model: "Eye" }, vision_fallback: null, wan_image: null },
      "wechat:room1": { vision: { provider: "gw", model: "Slow" } },
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selection = loadFishModels({ modelsPath, credentialsPath });
  const byGroup = selection.byGroup!;

  // 只覆盖 main：其余角色全部回落全局
  const partial = resolveGroupModels(selection, "qq:group:111");
  assert.equal(partial.main, byGroup["111"]!.main);
  assert.equal(partial.vision, selection.vision);
  assert.equal(partial.visionFallback, selection.visionFallback);
  assert.equal(partial.drawer, selection.drawer);
  assert.equal(partial.browser, selection.browser);
  assert.equal(partial.wanImage, selection.wanImage);

  // null 显式禁用：即使全局配了兜底 / wan_image 也不回落
  const off = resolveGroupModels(selection, "qq:group:222#爱莉希雅");
  assert.equal(off.main, byGroup["222"]!.main);
  assert.equal(off.vision, byGroup["222"]!.vision);
  assert.equal(off.visionFallback, undefined);
  assert.equal(off.wanImage, undefined);

  // 人格后缀先剥离再查表
  assert.equal(resolveGroupModels(selection, "qq:group:111#爱莉希雅").main, partial.main);

  // 非 QQ 平台按 `<platform>:<id>` 命中
  const wechat = resolveGroupModels(selection, "wechat:group:room1#鲸鱼娘");
  assert.equal(wechat.vision, byGroup["wechat:room1"]!.vision);
  assert.equal(wechat.main, selection.main);

  // 未配置群 / 私聊 / worker 会话 / 不给 chatKey → 全部全局
  for (const chatKey of ["qq:group:333", "qq:private:123456", "worker:abc", undefined]) {
    const resolved = resolveGroupModels(selection, chatKey);
    const label = `chatKey=${String(chatKey)}`;
    assert.equal(resolved.main, selection.main, label);
    assert.equal(resolved.vision, selection.vision, label);
    assert.equal(resolved.visionFallback, selection.visionFallback, label);
    assert.equal(resolved.drawer, selection.drawer, label);
    assert.equal(resolved.browser, selection.browser, label);
    assert.equal(resolved.wanImage, selection.wanImage, label);
  }

  // 选择表本身没有 byGroup 也能解析
  const plain = { main: selection.main, vision: selection.vision, drawer: selection.drawer, browser: selection.browser };
  const fromPlain = resolveGroupModels(plain, "qq:group:111");
  assert.equal(fromPlain.main, selection.main);
  assert.equal(fromPlain.visionFallback, undefined);
  assert.equal(fromPlain.wanImage, undefined);
});

// ─── models.byGroup["private"]：私聊会话统一覆盖键 ───
// 所有平台的私聊（qq:private:* / wechat:private:*，含带 #人格 后缀的映射键）都映射到精确小写 "private"；
// 群键口径不变；worker / 非法键仍回落全局（undefined）。条目与普通群同款：全角色可覆盖、embedding 拒绝、空对象拒启。

test("modelsGroupOverrideKey：私聊映射到 \"private\"（含 #人格 后缀与微信私聊），群键不变，worker / 非法键为 undefined", () => {
  assert.equal(modelsGroupOverrideKey("qq:private:123"), "private");
  assert.equal(modelsGroupOverrideKey("qq:private:123#爱莉希雅"), "private");
  assert.equal(modelsGroupOverrideKey("wechat:private:wx1"), "private");
  assert.equal(modelsGroupOverrideKey("wechat:private:wx1#鲸鱼娘"), "private");
  assert.equal(modelsGroupOverrideKey("qq:group:659976571"), "659976571");
  assert.equal(modelsGroupOverrideKey("qq:group:659976571#爱莉希雅"), "659976571");
  assert.equal(modelsGroupOverrideKey("wechat:group:room1"), "wechat:room1");
  assert.equal(modelsGroupOverrideKey("worker:news"), undefined);
  assert.equal(modelsGroupOverrideKey("private:10001"), undefined, "private 不是平台名，不能当 chatKey");
  assert.equal(modelsGroupOverrideKey(""), undefined);
});

test("models.byGroup[\"private\"]：覆盖 main / vision / drawer / fallbacks 只对私聊生效，群聊与无 chatKey 仍回落全局", (t) => {
  const { dir, modelsPath, credentialsPath } = groupScratch({
    main: { provider: "gw", model: "Fast" },
    vision: { provider: "vlm", model: "Eye" },
    drawer: { provider: "gw", model: "Fast" },
    fallbacks: { main: [{ provider: "gw", model: "Slow" }], drawer: [{ provider: "vlm", model: "Eye" }] },
    byGroup: {
      private: {
        main: { provider: "gw", model: "Slow" },
        vision: { provider: "gw", model: "Fast" },
        drawer: { provider: "vlm", model: "Eye" },
        vision_fallback: null,
        fallbacks: { main: [{ provider: "vlm", model: "Eye" }], drawer: null },
      },
      "659976571": { main: { provider: "vlm", model: "Eye" } },
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selection = loadFishModels({ modelsPath, credentialsPath });
  const entry = selection.byGroup?.private;
  assert.ok(entry, "byGroup.private 要挂到 FishModelsSelection 上");
  assert.deepEqual(Object.keys(selection.byGroup!).sort(), ["659976571", "private"]);

  // 私聊（各平台、带 #人格 后缀）命中 private 条目：main / vision / drawer / fallbacks 全部按条目，null 显式禁用不回落
  for (const chatKey of ["qq:private:123", "qq:private:123#爱莉希雅", "wechat:private:wx1"]) {
    const label = `chatKey=${chatKey}`;
    const resolved = resolveGroupModels(selection, chatKey);
    assert.equal(resolved.main, entry.main, label);
    assert.equal(resolved.vision, entry.vision, label);
    assert.equal(resolved.drawer, entry.drawer, label);
    assert.equal(resolved.visionFallback, undefined, `${label}：vision_fallback: null 不得回落全局`);
    assert.deepEqual(resolved.fallbacks.main.map((m) => `${m.providerId}/${m.modelId}`), ["vlm/Eye"], label);
    assert.deepEqual(resolved.fallbacks.drawer, [], `${label}：fallbacks.drawer: null 不得回落全局`);
    // 条目没写的角色（browser / image / wan_image）照常回落全局
    assert.equal(resolved.browser, selection.browser, label);
  }

  // 群聊不受 private 条目影响：659976571 用自己的覆盖，其余群回落全局；不给 chatKey 恒为全局
  const own = resolveGroupModels(selection, "qq:group:659976571");
  assert.equal(own.main, selection.byGroup!["659976571"]!.main);
  assert.equal(own.vision, selection.vision);
  for (const chatKey of ["qq:group:333", "wechat:group:room9", "worker:news", undefined]) {
    const label = `chatKey=${String(chatKey)}`;
    const resolved = resolveGroupModels(selection, chatKey);
    assert.equal(resolved.main, selection.main, label);
    assert.equal(resolved.vision, selection.vision, label);
    assert.equal(resolved.drawer, selection.drawer, label);
    assert.deepEqual(resolved.fallbacks.main.map((m) => m.modelId), ["Slow"], label);
    assert.deepEqual(resolved.fallbacks.drawer.map((m) => m.modelId), ["Eye"], label);
  }
});

test("models.byGroup[\"private\"] 与普通群同款严格校验：拒绝 embedding / 空对象 / 大小写变体 / private:xxx，并更新报错指路", (t) => {
  const mainOnly = { provider: "gw", model: "Slow" };
  const cases: Array<{ name: string; byGroup: unknown; pattern: RegExp }> = [
    { name: "embedding（全局独占）", byGroup: { private: { embedding: mainOnly } }, pattern: /models\.byGroup\["private"\].*embedding.*全局独占/ },
    { name: "空对象", byGroup: { private: {} }, pattern: /models\.byGroup\["private"\] 不能为空对象/ },
    { name: "条目非对象", byGroup: { private: "gw/Slow" }, pattern: /models\.byGroup\["private"\] 必须是对象/ },
    { name: "未知角色", byGroup: { private: { voice: mainOnly } }, pattern: /models\.byGroup\["private"\] 里不认识的角色：voice/ },
    { name: "fallbacks 空对象", byGroup: { private: { fallbacks: {} } }, pattern: /不能为空/ },
    { name: "大写 Private", byGroup: { Private: { main: mainOnly } }, pattern: /群键「Private」.*私聊用 "private"/ },
    { name: "带下划线 private_", byGroup: { private_: { main: mainOnly } }, pattern: /群键「private_」/ },
    { name: "private:10001", byGroup: { "private:10001": { main: mainOnly } }, pattern: /群键「private:10001」/ },
    { name: "带人格后缀", byGroup: { "private#爱莉希雅": { main: mainOnly } }, pattern: /群键「private#爱莉希雅」/ },
    { name: "未知 provider", byGroup: { private: { main: { provider: "nope", model: "Slow" } } }, pattern: /models\.byGroup\["private"\]\.main 的 provider 不在 providers 里：nope/ },
  ];
  for (const c of cases) {
    const { dir, modelsPath, credentialsPath } = groupScratch({ main: { provider: "gw", model: "Fast" }, byGroup: c.byGroup });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    assert.throws(
      () => loadFishModels({ modelsPath, credentialsPath }),
      c.pattern,
      `${c.name} 应被拒绝`,
    );
  }
});

test("私聊本地模型 + 线上兜底的写法：全局 main 与全局 fallbacks.main 同模型合法加载（仅去重），byGroup.private.fallbacks.main 可写全局 main", (t) => {
  // 线上 glm-5.4 为全局 main；本地 magnitude-local 只给私聊（659976571 群同理）
  const { dir, modelsPath, credentialsPath } = groupScratch({
    main: { provider: "gw", model: "glm-5.4" },
    vision: { provider: "gw", model: "glm-5.4" },
    fallbacks: { main: [{ provider: "gw", model: "glm-5.4" }] },
    byGroup: {
      private: {
        main: { provider: "vlm", model: "magnitude-local" },
        fallbacks: { main: [{ provider: "gw", model: "glm-5.4" }] },
      },
      "659976571": { main: { provider: "vlm", model: "magnitude-local" } },
    },
  }, {
    gw: { key: FAKE_KEY },
    vlm: { key: FAKE_KEY },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 这里没有 deepseek / dashscope 等依赖，groupScratch 的 providers 固定为 gw / vlm / wan，模型清单按需补
  const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, { models: Array<{ id: string }> }> };
  raw.providers.gw!.models = [{ id: "glm-5.4" }];
  raw.providers.vlm!.models = [{ id: "magnitude-local" }];
  writeFileSync(modelsPath, JSON.stringify(raw));

  const selection = loadFishModels({ modelsPath, credentialsPath });
  // 全局：fallbacks.main 与 main 同模型不报错，只是被去重成空链（对群聊等于没写）
  assert.equal(selection.main.modelId, "glm-5.4");
  assert.deepEqual(selection.fallbacks.main, [], "全局兜底与全局 main 同模型应被去重，不重复入链");
  // 私聊：本地模型在前，线上 glm-5.4 兜底（与全局 main 同 ref，共用一份 FishModelConfig）
  const priv = resolveGroupModels(selection, "qq:private:10001");
  assert.deepEqual(priv.fallbacks.main.map((m) => `${m.providerId}/${m.modelId}`), ["gw/glm-5.4"]);
  assert.equal(priv.fallbacks.main[0], selection.main, "与全局 main 同 ref 应共用同一对象");
  // 659976571 群没写 fallbacks：继承全局 fallbacks.main（已被全局去重成空），不会替它把 glm-5.4 补回去
  const group = resolveGroupModels(selection, "qq:group:659976571");
  assert.equal(group.main.modelId, "magnitude-local");
  assert.deepEqual(group.fallbacks.main, [], "群条目未写 fallbacks 时原样继承全局（已去重为空）");
});

test("私聊本地模型仅靠全局 fallbacks.main 兜底时：全局 main 与兜底同模型会被去重，私聊继承不到线上模型，必须写在 byGroup.private.fallbacks", (t) => {
  const { dir, modelsPath, credentialsPath } = groupScratch({
    main: { provider: "gw", model: "glm-5.4" },
    fallbacks: { main: [{ provider: "gw", model: "glm-5.4" }] },
    byGroup: { private: { main: { provider: "vlm", model: "magnitude-local" } } },
  }, { gw: { key: FAKE_KEY }, vlm: { key: FAKE_KEY } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, { models: Array<{ id: string }> }> };
  raw.providers.gw!.models = [{ id: "glm-5.4" }];
  raw.providers.vlm!.models = [{ id: "magnitude-local" }];
  writeFileSync(modelsPath, JSON.stringify(raw));

  const selection = loadFishModels({ modelsPath, credentialsPath });
  assert.deepEqual(selection.fallbacks.main, []);
  // 关键事实：全局兜底在全局作用域就被去重，私聊继承到的也是空链——想兜底线上模型必须显式写 byGroup.private.fallbacks.main
  assert.deepEqual(resolveGroupModels(selection, "qq:private:10001").fallbacks.main, []);
});

test("config/models.example.json：byGroup.private 示例与全局 main 同 ref（模板 cp 后私聊行为不变）", () => {
  const selection = loadFishModels({ modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.ok(selection.byGroup?.private?.main, "模板应包含 byGroup.private 示例");
  assert.equal(selection.byGroup!.private!.main, selection.main, "模板里私聊覆盖应与全局 main 一致，避免 cp 后悄悄改变私聊模型");
});

test("存量 models.planner 残留（全局 / fallbacks / byGroup）仍宽容忽略，不影响 router 角色启动", () => {
  const { modelsPath, credentialsPath } = scratch();
  const file = JSON.parse(readFileSync(modelsPath, "utf8"));
  file.models.planner = { provider: "gw", model: "Slow" };
  file.models.fallbacks = { planner: [{ provider: "gw", model: "Slow" }], router: [{ provider: "gw", model: "Slow" }] };
  file.models.byGroup = { "123456": { planner: { provider: "gw", model: "Slow" }, router: { provider: "gw", model: "Slow" } } };
  writeFileSync(modelsPath, JSON.stringify(file));
  const selection = loadFishModels({ modelsPath, credentialsPath });
  assert.deepEqual(resolveRouterModelChain(resolveGroupModels(selection, "qq:group:123456")).map((cfg) => cfg.modelId), ["Slow", "Fast"]);
  assert.equal(Object.hasOwn(selection.fallbacks, "planner"), false, "planner 兜底链不进解析结果");
});

test("存量 models.json 里 6 个退役角色（coding / research / sandbox / repo / speaker / image）残留宽容忽略，不报错且不进解析结果", () => {
  const retired = ["coding", "research", "sandbox", "repo", "speaker", "image"];
  const ref = { provider: "gw", model: "Slow" };
  const chain = [ref];
  const { modelsPath, credentialsPath } = scratch();
  const file = JSON.parse(readFileSync(modelsPath, "utf8"));
  for (const role of retired) file.models[role] = ref;
  file.models.fallbacks = { ...Object.fromEntries(retired.map((role) => [role, chain])), router: chain };
  file.models.byGroup = {
    "123456": {
      ...Object.fromEntries(retired.map((role) => [role, ref])),
      fallbacks: { ...Object.fromEntries(retired.map((role) => [role, chain])), router: chain },
      router: ref,
    },
    "654321": { coding: ref },
  };
  writeFileSync(modelsPath, JSON.stringify(file));
  const selection = loadFishModels({ modelsPath, credentialsPath });
  for (const role of retired) {
    assert.equal(Object.hasOwn(selection, role), false, `退役角色 ${role} 不进解析结果`);
    assert.equal(Object.hasOwn(selection.fallbacks, role), false, `退役角色 ${role} 兜底链不进解析结果`);
  }
  assert.deepEqual(
    resolveRouterModelChain(resolveGroupModels(selection, "qq:group:123456")).map((cfg) => cfg.modelId),
    ["Slow", "Fast"],
    "同条目里的现役角色照常解析",
  );
  assert.equal(Object.hasOwn(selection.byGroup?.["123456"] ?? {}, "router"), true, "分群现役角色照常落表");
  assert.equal(selection.byGroup?.["654321"], undefined, "只含退役角色的分群条目不写入 byGroup");
});

test("models.router 与 resolveRouterModelChain：支持全局/分群配置、未配置时回退 main", () => {
  const { modelsPath, credentialsPath } = scratch();
  const file = JSON.parse(readFileSync(modelsPath, "utf8"));
  file.models.fallbacks = { main: [{ provider: "gw", model: "Slow" }] };
  writeFileSync(modelsPath, JSON.stringify(file));

  const fallbackSel = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(fallbackSel.router, fallbackSel.main, "未配 router 时与 main 同一对象");
  assert.deepEqual(
    resolveRouterModelChain(resolveGroupModels(fallbackSel)).map((c) => c.modelId),
    ["Fast", "Slow"],
  );

  file.models.router = { provider: "gw", model: "Slow" };
  file.models.byGroup = { "174408629": { router: { provider: "gw", model: "Fast" } } };
  writeFileSync(modelsPath, JSON.stringify(file));
  const configured = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(configured.router.modelId, "Slow");
  assert.deepEqual(resolveRouterModelChain(resolveGroupModels(configured)).map((c) => c.modelId), ["Slow", "Fast"]);
  assert.deepEqual(resolveRouterModelChain(resolveGroupModels(configured, "qq:group:174408629")).map((c) => c.modelId), ["Fast", "Slow"]);
});

test("withScopedTemperature + shouldInjectTemperature：作用域隔离；openai-completions 放行低思考高温度，anthropic/openai-responses 开启 reasoning 时跳过防 400", () => {
  assert.equal(shouldInjectTemperature(undefined, "openai-completions"), true);
  assert.equal(shouldInjectTemperature({ reasoning: "off" }, "anthropic-messages"), true);
  assert.equal(shouldInjectTemperature({ reasoning: "low" }, "openai-completions"), true, "openai-completions（如 qwen3.8-flash）支持低思考+高温度");
  assert.equal(shouldInjectTemperature({ reasoning: "low" }, "google-generative-ai"), true);
  assert.equal(shouldInjectTemperature({ reasoning: "high" }, "anthropic-messages"), false, "anthropic-messages 开启 reasoning 时必须跳过 temperature 防 400");
  assert.equal(shouldInjectTemperature({ reasoning: "low" }, "openai-responses"), false, "openai-responses 开启 reasoning 时必须跳过 temperature 防 400");
  assert.equal(shouldInjectTemperature({ temperature: 0.3 }, "openai-completions"), false, "调用方已显式指定 temperature 时不覆盖");

  const captured: Array<{ kind: "stream" | "streamSimple"; opts: Record<string, unknown> | undefined }> = [];
  const fakeModels = {
    stream: (_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
      captured.push({ kind: "stream", opts });
      return {} as AssistantMessageEventStream;
    },
    streamSimple: (_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
      captured.push({ kind: "streamSimple", opts });
      return {} as AssistantMessageEventStream;
    },
  } as unknown as ReturnType<typeof createFishModels>;

  const scoped = withScopedTemperature(fakeModels, (_model, opts) => (opts?.sessionId === "group-1" ? 1.0 : undefined));
  const qwenModel = { provider: "gw", id: "qwen3.8-flash", api: "openai-completions" } as Model<Api>;
  const claudeModel = { provider: "gw", id: "claude-sonnet", api: "anthropic-messages" } as Model<Api>;

  // 1) openai-completions 命中目标群且低思考 → 注入 1.0
  scoped.streamSimple(qwenModel, { messages: [] }, { sessionId: "group-1", reasoning: "low" });
  // 2) anthropic-messages 命中目标群且开启 reasoning → 跳过注入防 400
  scoped.streamSimple(claudeModel, { messages: [] }, { sessionId: "group-1", reasoning: "high" });
  // 3) 同一底层 fakeModels 被 Worker/其他群直接调用 → 绝不被污染
  fakeModels.streamSimple(qwenModel, { messages: [] }, { sessionId: "worker-1" });
  // 4) scoped 调用未配置温度的会话 → 不注入
  scoped.streamSimple(qwenModel, { messages: [] }, { sessionId: "group-2" });

  assert.equal(captured[0]?.opts?.temperature, 1.0);
  assert.equal(captured[1]?.opts?.temperature, undefined);
  assert.equal(captured[2]?.opts?.temperature, undefined);
  assert.equal(captured[3]?.opts?.temperature, undefined);
});

test("withScopedTemperature：anthropic-messages 的 temperature 夹紧到 [0, 1] 防 HTTP 400，其他协议原样注入", () => {
  const captured: Array<{ api: string; opts: { temperature?: number } | undefined }> = [];
  const fakeModels = {
    stream: () => ({}) as AssistantMessageEventStream,
    streamSimple: (model: { api: string }, _c: unknown, opts?: { temperature?: number }) => {
      captured.push({ api: model.api, opts });
      return {} as AssistantMessageEventStream;
    },
  } as unknown as ReturnType<typeof createFishModels>;
  const scoped = withScopedTemperature(fakeModels, () => 1.7);
  const claude = { provider: "gw", id: "claude-sonnet", api: "anthropic-messages" } as Model<Api>;
  const qwen = { provider: "gw", id: "qwen3.8-flash", api: "openai-completions" } as Model<Api>;
  const negative = withScopedTemperature(fakeModels, () => -0.4);

  scoped.streamSimple(claude, { messages: [] }, { sessionId: "s" });
  scoped.streamSimple(qwen, { messages: [] }, { sessionId: "s" });
  negative.streamSimple(claude, { messages: [] }, { sessionId: "s" });

  assert.equal(captured[0]?.opts?.temperature, 1, "anthropic-messages 上限 1");
  assert.equal(captured[1]?.opts?.temperature, 1.7, "openai-completions 不夹紧");
  assert.equal(captured[2]?.opts?.temperature, 0, "anthropic-messages 下限 0");
});
