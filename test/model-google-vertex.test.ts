/**
 * google-vertex（Vertex AI + Google ADC）接入主模型栈的针对性单测：
 *  - schema：协议入表、provider 级 project / location 可选可空、非空白约束
 *  - config：模板与自建 models.json 加载、trim、describeModel（无 key 显示 ADC、baseUrl 显示 vertex(...)）
 *  - buildProvider：无 key 走 ADC 哨兵不抛；其余协议无 key 仍抛；显式 Vertex API key 仍走 key 分支
 *  - 作用域 env：project / location 必须经 streamSimple 的 opts.env 透传（pi-ai 不转发 options.project/location）
 *  - GOOGLE_APPLICATION_CREDENTIALS 相对路径按 REPO_ROOT 归位（宿主与容器任意 cwd 通用）
 *  - 自定义 options.fetch：@google/genai 3.6.1 的 google-vertex 接受（实测请求确实落到注入的 fetch）
 *  - providerProxyHosts：global / 区域 / 缺省 / 自定义 baseUrl / {location} 占位
 *  - probe：无 key 的 vertex 探活不因缺 key 崩，且同样吃到归位后的凭据路径
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SUPPORTED_PROVIDER_APIS, validateProviderConfigShape } from "../src/model/config-schema.ts";
import { describeModel, loadProviderConfig, type FishModelConfig } from "../src/model/config.ts";
import { createFishModels, providerProxyHosts } from "../src/model/models.ts";
import { probeModelConfig } from "../src/model/probe.ts";
import { REPO_ROOT } from "../src/paths.ts";

const EXAMPLE_MODELS = fileURLToPath(new URL("../config/models.example.json", import.meta.url));
const FAKE_KEY = "AIzaSyFAKEKEY0123456789abcdef";
/** 一定不存在的相对凭据路径：让 google-auth 立刻 ENOENT，不碰元数据服务器、也不依赖本机是否已有 ADC。 */
const MISSING_CREDS = "config/gcp-vertex-missing.json";
const MISSING_CREDS_ABS = resolve(REPO_ROOT, MISSING_CREDS);

const GOOGLE_ENV_KEYS = [
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/** 清空四个 Google 相关环境变量（按需覆写），跑完原样恢复，保证与本机是否登录 gcloud 无关。 */
async function withGoogleEnv<T>(vars: Partial<Record<(typeof GOOGLE_ENV_KEYS)[number], string>>, run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of GOOGLE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) if (value !== undefined) process.env[key] = value;
  try {
    return await run();
  } finally {
    for (const key of GOOGLE_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function vertexConfig(extra: Partial<FishModelConfig> = {}): FishModelConfig {
  return {
    providerId: "vertex",
    modelId: "gemini-2.5-pro",
    baseUrl: "",
    api: "google-vertex",
    models: [
      {
        id: "gemini-2.5-pro",
        input: ["text"],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ],
    key: "",
    keySource: "/tmp/auth.json",
    configSource: "/tmp/models.json",
    credentialsPath: "/tmp/auth.json",
    ...extra,
  };
}

/** 跑一次最小 streamSimple，把「errorMessage 或抛出的错」统一成字符串返回。 */
async function streamError(config: FishModelConfig, opts: Record<string, unknown> = {}): Promise<{ text: string; urls: string[] }> {
  const models = createFishModels(config, { registerGlobalProxy: false });
  const model = models.getModel(config.providerId, config.modelId);
  assert.ok(model, "应注册模型");
  const urls: string[] = [];
  try {
    const message = await models
      .streamSimple(
        model,
        { messages: [{ role: "user", content: "hi" }] } as never,
        { signal: AbortSignal.timeout(8_000), ...opts } as never,
      )
      .result();
    return { text: String(message.errorMessage ?? ""), urls };
  } catch (error) {
    return { text: String((error as Error)?.message ?? error), urls };
  }
}

function scratchModels(models: Record<string, unknown>): { modelsPath: string; credentialsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fish-vertex-"));
  const modelsPath = join(dir, "models.json");
  writeFileSync(modelsPath, JSON.stringify(models));
  return { modelsPath, credentialsPath: join(dir, "credentials.json") };
}

test("schema：google-vertex 入协议表，project / location 可选可空且必须非空白", () => {
  assert.ok((SUPPORTED_PROVIDER_APIS as readonly string[]).includes("google-vertex"));
  assert.equal(SUPPORTED_PROVIDER_APIS.length, 5);

  const base = { api: "google-vertex", models: [{ id: "gemini-2.5-pro" }] };
  assert.equal(validateProviderConfigShape({ ...base, project: "my-proj", location: "global" }, "v"), "google-vertex");
  assert.equal(validateProviderConfigShape(base, "v"), "google-vertex", "省略 project / location 合法（回落环境变量）");
  assert.equal(
    validateProviderConfigShape({ ...base, project: null, location: null }, "v"),
    "google-vertex",
    "写 null 等同省略",
  );

  for (const bad of [{ project: "" }, { project: "   " }, { location: "" }, { location: "  " }, { project: 123 }, { location: ["global"] }]) {
    assert.throws(() => validateProviderConfigShape({ ...base, ...bad }, "v"), /结构不合法/, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test("config：模板里的 google-vertex provider 可加载，project / location 落位并 trim", () => {
  const example = loadProviderConfig("google-vertex", { modelsPath: EXAMPLE_MODELS, credentialsPath: "/nonexistent" });
  assert.equal(example.api, "google-vertex");
  assert.equal(example.baseUrl, "", "缺省 baseUrl 为空串，交给 SDK 按 location 拼 aiplatform 主机");
  assert.equal(example.key, "", "模板不带凭据");
  assert.equal(example.project, "your-gcp-project-id");
  assert.equal(example.location, "global");

  const { modelsPath, credentialsPath } = scratchModels({
    providers: {
      v: {
        api: "google-vertex",
        project: "  my-proj  ",
        location: "  us-central1  ",
        models: [{ id: "gemini-2.5-pro" }],
      },
    },
  });
  const trimmed = loadProviderConfig("v", { modelsPath, credentialsPath });
  assert.equal(trimmed.project, "my-proj");
  assert.equal(trimmed.location, "us-central1");

  const bare = scratchModels({ providers: { v: { api: "google-vertex", models: [{ id: "gemini-2.5-pro" }] } } });
  const noFields = loadProviderConfig("v", bare);
  assert.equal(noFields.project, undefined);
  assert.equal(noFields.location, undefined);
});

test("describeModel：无 key 的 google-vertex 显示 ADC 与 vertex(...)，其余协议仍显示缺失", () => {
  const adc = describeModel(vertexConfig({ location: "global" }));
  assert.equal(adc.key, "ADC");
  assert.equal(adc.baseUrl, "vertex(global)");

  const envFallback = describeModel(vertexConfig());
  assert.equal(envFallback.key, "ADC");
  assert.equal(envFallback.baseUrl, "vertex(env)");

  const withKey = describeModel(vertexConfig({ key: FAKE_KEY }));
  assert.equal(withKey.key, `已加载 / ${FAKE_KEY.length} 字符`);
  assert.ok(!JSON.stringify(withKey).includes(FAKE_KEY), "describeModel 永远不吐 key");

  const custom = describeModel(vertexConfig({ baseUrl: "https://my-vertex.example.com/v1" }));
  assert.equal(custom.baseUrl, "https://my-vertex.example.com/v1");

  const other = describeModel(vertexConfig({ api: "openai-completions", key: "" }));
  assert.equal(other.key, "缺失");
  assert.equal(other.baseUrl, "https://api.openai.com/v1");
});

test("buildProvider：google-vertex 无 key 走 ADC 哨兵，其余协议无 key 仍抛", () => {
  assert.doesNotThrow(() => createFishModels(vertexConfig(), { registerGlobalProxy: false }));
  assert.throws(
    () => createFishModels(vertexConfig({ api: "openai-completions", providerId: "gw" })),
    /没有拿到 gw 的 key/,
  );
});

test("作用域 env：project / location 经 streamSimple 的 opts.env 透传（pi-ai 不转发 options.project/location）", async () => {
  await withGoogleEnv({}, async () => {
    const none = await streamError(vertexConfig());
    assert.match(none.text, /requires a project ID/, "既无 provider 级 project 也无环境变量时应报缺 project");

    const projectOnly = await streamError(vertexConfig({ project: "my-proj" }));
    assert.match(projectOnly.text, /requires a location/, "provider 级 project 已透传，location 仍缺");
    assert.doesNotMatch(projectOnly.text, /requires a project ID/);

    const full = await streamError(vertexConfig({ project: "my-proj", location: "global" }), {
      env: { GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS },
    });
    assert.doesNotMatch(full.text, /requires a project ID/);
    assert.doesNotMatch(full.text, /requires a location/);
    assert.match(full.text, /ENOENT/);
  });

  await withGoogleEnv({ GOOGLE_CLOUD_PROJECT: "env-proj", GOOGLE_CLOUD_LOCATION: "env-loc" }, async () => {
    const fromEnv = await streamError(vertexConfig(), { env: { GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS } });
    assert.doesNotMatch(fromEnv.text, /requires a project ID/, "缺省回落 GOOGLE_CLOUD_PROJECT");
    assert.doesNotMatch(fromEnv.text, /requires a location/, "缺省回落 GOOGLE_CLOUD_LOCATION");
  });
});

test("作用域 env：GOOGLE_APPLICATION_CREDENTIALS 相对路径按 REPO_ROOT 归位，绝对路径原样保留", async () => {
  const config = vertexConfig({ project: "my-proj", location: "us-central1" });

  const viaOpts = await withGoogleEnv({}, () => streamError(config, { env: { GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS } }));
  assert.ok(viaOpts.text.includes(MISSING_CREDS_ABS), `opts.env 相对路径应归位：${viaOpts.text}`);
  assert.ok(!viaOpts.text.includes(`'${MISSING_CREDS}'`), "不应停留在相对路径");

  const viaProcessEnv = await withGoogleEnv({ GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS }, () => streamError(config));
  assert.ok(viaProcessEnv.text.includes(MISSING_CREDS_ABS), `process.env 相对路径应归位：${viaProcessEnv.text}`);

  const absolute = "/tmp/fish-vertex-absent-creds.json";
  const viaAbsolute = await withGoogleEnv({}, () => streamError(config, { env: { GOOGLE_APPLICATION_CREDENTIALS: absolute } }));
  assert.ok(viaAbsolute.text.includes(absolute), "绝对路径不应被改写");
  assert.ok(!viaAbsolute.text.includes(REPO_ROOT), "绝对路径不应被拼上 REPO_ROOT");

  // 调用方显式 env 优先于 provider 默认，且不被 provider 默认覆盖掉
  const callerWins = await withGoogleEnv({ GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fish-vertex-process-creds.json" }, () =>
    streamError(config, { env: { GOOGLE_CLOUD_PROJECT: "call-proj", GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS } }),
  );
  assert.ok(callerWins.text.includes(MISSING_CREDS_ABS), `调用方 env 应优先：${callerWins.text}`);
});

test("自定义 options.fetch：google-vertex 接受注入的 fetch，显式 Vertex API key 不走 ADC", async () => {
  const urls: string[] = [];
  const stubFetch = (async (input: unknown) => {
    const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
    urls.push(url);
    throw new Error("STUB-FETCH-CALLED");
  }) as unknown as typeof fetch;

  const withKey = await withGoogleEnv({}, () =>
    streamError(vertexConfig({ key: FAKE_KEY, project: "my-proj", location: "us-central1" }), { fetch: stubFetch }),
  );
  assert.match(withKey.text, /STUB-FETCH-CALLED/, "请求应落到注入的 fetch（实测 @google/genai 3.6.1 支持）");
  assert.ok(urls.length > 0, "注入的 fetch 应被调用");
  for (const url of urls) {
    assert.match(url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/publishers\/google\/models\/gemini-2\.5-pro:streamGenerateContent/);
  }

  // 显式 key 时不需要 project / location（createClientWithApiKey 分支）
  const keyOnly = await withGoogleEnv({}, () => streamError(vertexConfig({ key: FAKE_KEY }), { fetch: stubFetch }));
  assert.match(keyOnly.text, /STUB-FETCH-CALLED/);
  assert.doesNotMatch(keyOnly.text, /requires a project ID/);
  assert.doesNotMatch(keyOnly.text, /requires a location/);
});

test("providerProxyHosts：global / 区域 / 缺省 / 自定义 baseUrl / {location} 占位", async () => {
  await withGoogleEnv({}, async () => {
    assert.deepEqual(providerProxyHosts(vertexConfig({ location: "global" })), ["aiplatform.googleapis.com"]);
    assert.deepEqual(providerProxyHosts(vertexConfig({ location: "us-central1" })), ["us-central1-aiplatform.googleapis.com"]);
    assert.deepEqual(providerProxyHosts(vertexConfig({ location: "  us-central1  " })), ["us-central1-aiplatform.googleapis.com"]);
    assert.deepEqual(providerProxyHosts(vertexConfig()), [], "location 与环境变量皆空时不登记主机");
    assert.deepEqual(
      providerProxyHosts(vertexConfig({ baseUrl: "https://my-vertex.example.com/v1", location: "us-central1" })),
      ["my-vertex.example.com"],
      "显式 baseUrl 优先",
    );
    assert.deepEqual(
      providerProxyHosts(vertexConfig({ baseUrl: "https://{location}-aiplatform.googleapis.com/v1", location: "asia-east1" })),
      ["asia-east1-aiplatform.googleapis.com"],
      "{location} 占位按 location 解析",
    );
  });

  await withGoogleEnv({ GOOGLE_CLOUD_LOCATION: "europe-west4" }, async () => {
    assert.deepEqual(providerProxyHosts(vertexConfig()), ["europe-west4-aiplatform.googleapis.com"], "缺省回落环境变量");
  });
  await withGoogleEnv({ GOOGLE_CLOUD_LOCATION: "global" }, async () => {
    assert.deepEqual(providerProxyHosts(vertexConfig({ location: "us-central1" })), ["us-central1-aiplatform.googleapis.com"], "provider 级优先于环境变量");
  });
});

test("probe：无 key 的 google-vertex 探活不因缺 key 崩，且吃到归位后的凭据路径", async () => {
  const config = vertexConfig({ project: "my-proj", location: "global" });
  await withGoogleEnv({ GOOGLE_APPLICATION_CREDENTIALS: MISSING_CREDS }, async () => {
    await assert.rejects(
      probeModelConfig(config, { timeoutMs: 8_000 }),
      (error: unknown) => {
        const text = String((error as Error)?.message ?? error);
        assert.doesNotMatch(text, /没有拿到/, "无 key 的 vertex 不应报缺 key");
        assert.doesNotMatch(text, /不支持的 provider api/);
        assert.ok(text.includes(MISSING_CREDS_ABS), `探活也应使用归位后的绝对路径：${text}`);
        return true;
      },
    );
  });
});

test("compat.thinkingConfig=level：把 pi-ai 1.7.0 误发的 thinkingBudget 原地转为 thinkingLevel（兼容 gemini-helium）", async () => {
  const heliumConfig = vertexConfig({
    modelId: "gemini-helium",
    key: FAKE_KEY,
    models: [
      {
        id: "gemini-helium",
        input: ["text", "image"],
        reasoning: true,
        cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 65_536,
        compat: { thinkingConfig: "level" },
        thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
      },
    ],
  });
  const stubFetch = (async () => {
    throw new Error("STUB-FETCH-CALLED");
  }) as unknown as typeof fetch;

  const capturePayload = async (reasoning?: string) => {
    let seen: Record<string, unknown> | undefined;
    await streamError(heliumConfig, {
      ...(reasoning ? { reasoning } : {}),
      fetch: stubFetch,
      onPayload: (payload: Record<string, unknown>) => {
        seen = payload;
        return payload;
      },
    });
    return (seen?.config as { thinkingConfig?: Record<string, unknown> } | undefined)?.thinkingConfig;
  };

  const minimal = await capturePayload("minimal");
  assert.equal(minimal?.thinkingLevel, "MINIMAL");
  assert.equal("thinkingBudget" in (minimal ?? {}), false);

  const low = await capturePayload("low");
  assert.equal(low?.thinkingLevel, "LOW");
  assert.equal("thinkingBudget" in (low ?? {}), false);

  // 未传 reasoning（如 probeModelConfig）时按 thinkingLevelMap 取最低可用档（MINIMAL）
  const omitted = await capturePayload(undefined);
  assert.equal(omitted?.thinkingLevel, "MINIMAL");
  assert.equal("thinkingBudget" in (omitted ?? {}), false);
});
