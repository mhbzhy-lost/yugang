/**
 * models.json / auth.json 的结构形状由 src/model/config-schema.ts 用 pi-schema 声明式收口：
 *  - 只管形状（类型 / 必填 / 取值范围 / 未知键），领域规则（provider 存在性、群键合法性、角色互斥）仍在 config.ts
 *  - 惰性校验：根形状只认 providers 是表、models 若存在是对象；未被角色引用的历史 provider 永远不校验
 *  - 扩展对象一律 open：$schema / headers 等扩展键不拒收；可选键写 null 等同省略（沿用原先 `??` 默认值语义）
 *  - 既有中文错因原样保留：oauth 退役迁移提示、不支持的 api、sseTimeout 的 1..600 与未知键、角色引用必须成对
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SUPPORTED_PROVIDER_APIS,
  validateAsrOptions,
  validateAuthCredentialEntry,
  validateEmbeddingDimensions,
  validateFallbacksShape,
  validateModelsRootShape,
  validateProviderConfigShape,
  validateRoleRefShape,
  validateSseTimeoutShape,
} from "../src/model/config-schema.ts";
import { loadFishModels, loadProviderConfig, type ModelsFile } from "../src/model/config.ts";

const FAKE_KEY = "test-key-0123456789abcdef";

/** 精确比对错因全文（assert.throws 的正则匹配的是 `Error: msg` 整串，锚定正则会误判）。 */
function throwsMessage(fn: () => unknown, message: string): void {
  assert.throws(fn, (err: unknown) => err instanceof Error && err.message === message, `期望错因为「${message}」`);
}

function scratch(models: Record<string, unknown>): { modelsPath: string; credentialsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fish-model-schema-"));
  const modelsPath = join(dir, "models.json");
  writeFileSync(modelsPath, JSON.stringify(models));
  const credentialsPath = join(dir, "credentials.json");
  writeFileSync(credentialsPath, JSON.stringify({ gw: { key: FAKE_KEY } }), { mode: 0o600 });
  return { modelsPath, credentialsPath };
}

const GW = {
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:9/v1",
  models: [{ id: "Fast", contextWindow: 1000, maxTokens: 100 }],
};

test("validateSseTimeoutShape：合法值换算毫秒，未知键 / 越界 / 非数值 / 非对象各报既有中文错因", () => {
  assert.deepEqual(validateSseTimeoutShape({ firstEventSeconds: 25, chunkIdleSeconds: 5 }, "p"), {
    firstEventTimeoutMs: 25_000,
    chunkIdleTimeoutMs: 5_000,
  });
  assert.deepEqual(validateSseTimeoutShape({ firstEventSeconds: 25 }, "p"), { firstEventTimeoutMs: 25_000 });
  assert.equal(validateSseTimeoutShape({}, "p"), undefined, "两项都没写时不产生 sseTimeout 字段");
  assert.equal(validateSseTimeoutShape(undefined, "p"), undefined);

  assert.throws(() => validateSseTimeoutShape({ badKey: 10 }, "p"), /provider「p」的 sseTimeout 包含不支持的键「badKey」/);
  // 未知键按原始键名报，不走点路径格式化（否则带连字符 / 数字 / 特殊字符的键会变成 ["first-event-seconds"]）
  assert.throws(() => validateSseTimeoutShape({ "first-event-seconds": 10 }, "p"), /sseTimeout 包含不支持的键「first-event-seconds」/);
  assert.throws(() => validateSseTimeoutShape({ "3600": 1 }, "p"), /sseTimeout 包含不支持的键「3600」/);
  assert.throws(() => validateSseTimeoutShape({ "a/b~c": 1 }, "p"), /sseTimeout 包含不支持的键「a\/b~c」/);
  for (const bad of [0, 601, NaN, "25", null]) {
    assert.throws(
      () => validateSseTimeoutShape({ firstEventSeconds: bad }, "p"),
      /provider「p」的 sseTimeout\.firstEventSeconds 必须是 1\.\.600 的有限数值/,
      `firstEventSeconds=${String(bad)}`,
    );
  }
  assert.throws(() => validateSseTimeoutShape({ chunkIdleSeconds: 601 }, "p"), /sseTimeout\.chunkIdleSeconds 必须是 1\.\.600/);
  for (const bad of [null, [], "x", 10]) {
    assert.throws(() => validateSseTimeoutShape(bad, "p"), /provider「p」的 sseTimeout 必须是对象/, `sseTimeout=${JSON.stringify(bad)}`);
  }
});

test("validateRoleRefShape：provider 与 model 必须成对非空串，错因带调用方点路径与可选备注", () => {
  assert.deepEqual(validateRoleRefShape({ provider: "p2", model: "m" }, "models.byGroup[\"123\"].main"), { provider: "p2", model: "m" });
  const extra = { provider: "p2", model: "m", dimensions: 1024 };
  assert.equal(validateRoleRefShape(extra, "models.embedding"), extra, "角色引用对象保持 open，扩展键（如 embedding.dimensions）原样保留");

  throwsMessage(
    () => validateRoleRefShape({ provider: "p2" }, "models.byGroup[\"123\"].main"),
    'models.byGroup["123"].main 必须同时写 provider 和 model',
  );
  for (const bad of [{ provider: "p2", model: "" }, { provider: "", model: "m" }, { model: "m" }, "p2/m", null, [], 1, { provider: 1, model: "m" }]) {
    assert.throws(() => validateRoleRefShape(bad, "models.main"), /models\.main 必须同时写 provider 和 model/, JSON.stringify(bad));
  }
  throwsMessage(
    () => validateRoleRefShape(null, "models.byGroup[\"123\"].main", "该角色不接受 null"),
    'models.byGroup["123"].main 必须同时写 provider 和 model（该角色不接受 null）',
  );
});

test("validateModelsRootShape：只认 providers 表与可选 models 对象，扩展键与历史 provider 内容都不提前拒收", () => {
  const ok: Record<string, unknown> = { $schema: "https://example.com/models.schema.json", providers: { a: 1, b: "garbage" } };
  assert.doesNotThrow(() => validateModelsRootShape(ok, "/tmp/models.json"), "无顶层 models 的文件留给 loadProviderConfig 消费");
  assert.doesNotThrow(() => validateModelsRootShape({ providers: {}, models: { main: 1 }, extra: true }, "/tmp/models.json"), "角色引用形状在角色节点按需校验");

  assert.throws(
    () => validateModelsRootShape({ providers: {}, default: { provider: "gw", model: "Fast" } }, "/tmp/models.json"),
    /default 已废弃：改成 models\.main/,
  );
  for (const bad of [[], null, "x", 1]) {
    assert.throws(() => validateModelsRootShape(bad, "/tmp/models.json"), /models\.json 不是对象/, JSON.stringify(bad));
  }
  assert.throws(() => validateModelsRootShape({}, "/tmp/models.json"), /models\.json 缺少 providers/);
  assert.throws(() => validateModelsRootShape({ providers: [] }, "/tmp/models.json"), /models\.json 的 providers 必须是对象/);
  assert.throws(() => validateModelsRootShape({ providers: {}, models: "x" }, "/tmp/models.json"), /models 必须是对象.*至少要写 models\.main/);
});

test("validateProviderConfigShape：先报 oauth 退役与非标准 api 迁移提示，再按 pi-schema 校验结构", () => {
  assert.equal(validateProviderConfigShape({ ...GW }, "gw"), "openai-completions", "返回归一后的标准 api（缺省 openai-completions）");
  assert.equal(validateProviderConfigShape({ ...GW, api: "anthropic-messages" }, "gw"), "anthropic-messages");
  assert.equal(validateProviderConfigShape({}, "p", { requireModels: false }), "openai-completions");

  assert.throws(() => validateProviderConfigShape({ ...GW, auth: "oauth" }, "legacy"), /provider「legacy」的 auth: "oauth" 已退役，请改用 CLIProxyAPI \+ API key/);
  assert.throws(
    () => validateProviderConfigShape({ ...GW, api: "openai-codex-responses" }, "legacy"),
    /provider「legacy」使用了不支持的 api「openai-codex-responses」.*CLIProxyAPI/,
  );
  for (const api of SUPPORTED_PROVIDER_APIS) {
    assert.equal(validateProviderConfigShape({ ...GW, api }, "gw"), api);
  }

  assert.throws(() => validateProviderConfigShape({}, "p"), /models\.json 的 provider「p」缺少 models 数组/);
  assert.throws(() => validateProviderConfigShape({ models: null }, "p"), /provider「p」缺少 models 数组/);
  assert.throws(() => validateProviderConfigShape({ models: "x" }, "p"), /provider「p」结构不合法.*\bmodels\b/);
  assert.throws(
    () => validateProviderConfigShape({ models: [{ id: "a" }, { name: "no-id" }] }, "p"),
    /provider「p」结构不合法.*models\[1\]\.id/,
  );
  assert.throws(() => validateProviderConfigShape({ ...GW, baseUrl: 123 }, "p"), /provider「p」结构不合法.*\bbaseUrl\b/);
  assert.throws(() => validateProviderConfigShape({ ...GW, proxy: 7897 }, "p"), /provider「p」结构不合法.*\bproxy\b/);
  assert.throws(() => validateProviderConfigShape({ ...GW, compat: "max_tokens" }, "p"), /provider「p」结构不合法.*\bcompat\b/);
  assert.throws(() => validateProviderConfigShape({ ...GW, models: [{ id: "a", input: "text" }] }, "p"), /models\[0\]\.input/);
  assert.throws(() => validateProviderConfigShape(5, "p"), /models\.json 的 provider「p」必须是对象/);
  assert.throws(() => validateProviderConfigShape(null, "p"), /models\.json 的 provider「p」必须是对象/);

  const tolerant = { api: null, baseUrl: null, proxy: null, compat: null, headers: { "x-a": 1 }, $schema: "s" };
  assert.equal(validateProviderConfigShape(tolerant, "p", { requireModels: false }), "openai-completions", "可选键写 null 等同省略，扩展键不拒收");
});

test("validateFallbacksShape：角色白名单、null 开关、空对象拒绝与条目形状都沿用既有中文错因", () => {
  const main = [{ provider: "p", model: "m" }];
  assert.deepEqual(validateFallbacksShape({ main, vision: null }, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }), { main, vision: null });
  assert.deepEqual(validateFallbacksShape({ main: [] }, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }), { main: [] });
  assert.deepEqual(validateFallbacksShape({}, { allowNull: false, rejectEmptyObject: false, label: "models.fallbacks" }), {});

  assert.throws(() => validateFallbacksShape({ vision: null }, { allowNull: false, rejectEmptyObject: false, label: "models.fallbacks" }), /models\.fallbacks\.vision 不能为 null/);
  assert.throws(() => validateFallbacksShape({}, { allowNull: true, rejectEmptyObject: true, label: "models.fallbacks" }), /models\.fallbacks 不能为空/);
  assert.throws(() => validateFallbacksShape({ voice: [] }, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }), /models\.fallbacks 不支持角色「voice」/);
  assert.throws(() => validateFallbacksShape({ main: "x" }, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }), /models\.fallbacks\.main 必须是模型引用数组/);
  assert.throws(
    () => validateFallbacksShape({ main: [{ provider: "p" }] }, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }),
    /models\.fallbacks\.main\[0\] 必须同时写 provider 和 model/,
  );
  for (const bad of ["x", null, []]) {
    assert.throws(() => validateFallbacksShape(bad, { allowNull: true, rejectEmptyObject: false, label: "models.fallbacks" }), /models\.fallbacks 必须是对象/);
  }
});

test("validateAuthCredentialEntry：非空字符串或 { key } 取出 key，oauth 残留与空白 / 畸形条目一律视为未配置", () => {
  assert.equal(validateAuthCredentialEntry("local"), "local");
  assert.equal(validateAuthCredentialEntry({ key: "sk-123" }), "sk-123");
  assert.equal(validateAuthCredentialEntry({ type: "api_key", key: "sk-123" }), "sk-123");
  assert.equal(validateAuthCredentialEntry({ type: "oauth", key: "x" }), undefined, "oauth 残留优先视为未配置");
  assert.equal(validateAuthCredentialEntry({ type: "oauth" }), undefined);
  for (const bad of ["", "   ", { key: "   " }, { key: "" }, { key: 1 }, {}, [], null, undefined, 123]) {
    assert.equal(validateAuthCredentialEntry(bad), undefined, JSON.stringify(bad) ?? String(bad));
  }
});

test("validateEmbeddingDimensions：只收 64..2048 的整数，错因带点路径与原值", () => {
  assert.equal(validateEmbeddingDimensions(512, "models.embedding.dimensions"), 512);
  assert.equal(validateEmbeddingDimensions(2048, "models.embedding.dimensions"), 2048);
  for (const bad of [63, 2049, 512.5, "512", NaN, null]) {
    throwsMessage(
      () => validateEmbeddingDimensions(bad, "models.embedding.dimensions"),
      `models.embedding.dimensions 必须为 64..2048 的整数（收到 ${String(bad)}）`,
    );
  }
});

test("惰性校验：未被角色引用的历史 provider 再破也不影响加载，一旦被引用才报迁移错因", () => {
  const legacy = { auth: "oauth", api: "bogus", models: "x", baseUrl: 7 };
  const { modelsPath, credentialsPath } = scratch({
    models: { main: { provider: "gw", model: "Fast" } },
    $schema: "https://example.com/models.schema.json",
    providers: { gw: GW, legacy },
  });
  const selection = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(selection.main.providerId, "gw");
  assert.equal(selection.main.api, "openai-completions");

  const referenced = scratch({
    models: { main: { provider: "gw", model: "Fast" }, drawer: { provider: "legacy", model: "x" } },
    providers: { gw: GW, legacy },
  });
  assert.throws(() => loadFishModels(referenced), /provider「legacy」的 auth: "oauth" 已退役，请改用 CLIProxyAPI/);

  const structural = scratch({
    models: { main: { provider: "gw", model: "Fast" } },
    providers: { gw: { ...GW, models: "Fast" } },
  });
  assert.throws(() => loadFishModels(structural), /provider「gw」结构不合法.*\bmodels\b/);
  assert.throws(() => loadProviderConfig("gw", structural), /provider「gw」结构不合法.*\bmodels\b/);
});

test("全局角色引用与 loadProviderConfig：形状错误走 schema 模块的统一中文错因", () => {
  const { modelsPath, credentialsPath } = scratch({
    models: { main: { provider: "gw", model: "Fast" }, drawer: { provider: "gw" } },
    providers: { gw: GW, empty: { api: "openai-completions" } },
  });
  throwsMessage(() => loadFishModels({ modelsPath, credentialsPath }), "models.drawer 必须同时写 provider 和 model");
  assert.throws(() => loadProviderConfig("empty", { modelsPath, credentialsPath }), /provider「empty」缺少 models 数组/);
});

test("wan_image / image / embedding 引用的 provider 同样过结构校验（requireModels: false）：非字符串 proxy / baseUrl 不再漏成运行时 TypeError", () => {
  const main = { provider: "gw", model: "Fast" };
  const wanRef = { provider: "wan", model: "wan25" };
  // 旧实现在这里直接拿 number 调 .replace / 当代理 URL 用，报的是未包装的 TypeError；现在必须落回既有结构错因
  const badProxy = scratch({ models: { main, wan_image: wanRef }, providers: { gw: GW, wan: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", proxy: 7897 } } });
  assert.throws(() => loadFishModels(badProxy), /models\.json 的 provider「wan」结构不合法.*\bproxy\b/);
  const badBaseUrl = scratch({ models: { main, wan_image: wanRef }, providers: { gw: GW, wan: { baseUrl: 123 } } });
  assert.throws(() => loadFishModels(badBaseUrl), /provider「wan」结构不合法.*\bbaseUrl\b/);
  const badImage = scratch({
    models: { main, image: { provider: "img", model: "dall-e" } },
    providers: { gw: GW, img: { baseUrl: "https://x/v1", proxy: ["http://proxy"] } },
  });
  assert.throws(() => loadFishModels(badImage), /provider「img」结构不合法.*\bproxy\b/);
  const badEmbedding = scratch({
    models: { main, embedding: { provider: "emb", model: "text-embedding-v3", dimensions: 1024 } },
    providers: { gw: GW, emb: { baseUrl: "https://x/v1", proxy: { host: "http://proxy" } } },
  });
  assert.throws(() => loadFishModels(badEmbedding), /provider「emb」结构不合法.*\bproxy\b/);

  // 合法 provider 照常：models 省略 / null / 空数组都不要求（requireModels: false），可选键类型正确即可
  const ok = scratch({
    models: { main, wan_image: wanRef, image: { provider: "img", model: "dall-e" }, embedding: { provider: "emb", model: "text-embedding-v3", dimensions: 1024 } },
    providers: {
      gw: GW,
      wan: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/" },
      img: { baseUrl: "https://x/v1", models: null },
      emb: { baseUrl: "https://x/v1", models: [] },
    },
  });
  writeFileSync(ok.credentialsPath, JSON.stringify({ gw: { key: FAKE_KEY }, wan: { key: FAKE_KEY }, emb: { key: FAKE_KEY } }), { mode: 0o600 });
  const selection = loadFishModels(ok);
  assert.equal(selection.wanImage?.baseUrl, "https://dashscope.aliyuncs.com", "合法 wan 通道照常解析，仍剥掉 /compatible-mode/v1 后缀");
  assert.equal(selection.image?.provider, "img");
  assert.equal(selection.embedding?.dimensions, 1024);
});

test("validateAsrOptions：language 为 trim 后 1..16 个非空白字符、enableItn 为布尔，省略 / null 等同省略，错因带点路径与原值", () => {
  assert.deepEqual(
    validateAsrOptions({ provider: "p", model: "m", language: "zh", enableItn: false }, "models.asr"),
    { language: "zh", enableItn: false },
  );
  assert.deepEqual(validateAsrOptions({ provider: "p", model: "m" }, "models.asr"), {}, "两项都省略时返回空对象");
  assert.deepEqual(validateAsrOptions({ provider: "p", model: "m", language: "  Chinese  " }, "models.asr"), { language: "Chinese" }, "language 两端空白 trim 后保留");
  assert.deepEqual(
    validateAsrOptions({ provider: "p", model: "m", language: null, enableItn: null }, "models.asr"),
    {},
    "可选扩展键写 null 等同省略（与 provider 可选键同口径）",
  );
  assert.deepEqual(validateAsrOptions({ provider: "p", model: "m", language: "x".repeat(16) }, "models.asr"), { language: "x".repeat(16) }, "16 字符是上界");

  for (const bad of ["", "   ", "x".repeat(17), 1, true, {}, []]) {
    throwsMessage(
      () => validateAsrOptions({ provider: "p", model: "m", language: bad }, "models.asr"),
      `models.asr.language 必须是 1..16 个非空白字符（收到 ${JSON.stringify(bad)}）`,
    );
  }
  for (const bad of ["true", 0, 1, {}, []]) {
    throwsMessage(
      () => validateAsrOptions({ provider: "p", model: "m", enableItn: bad }, "models.asr"),
      `models.asr.enableItn 必须是布尔（收到 ${JSON.stringify(bad)}）`,
    );
  }
  throwsMessage(
    () => validateAsrOptions({ provider: "p", model: "m", enableItn: "yes" }, 'models.byGroup["1"].asr'),
    'models.byGroup["1"].asr.enableItn 必须是布尔（收到 "yes"）',
  );
});

test("ModelsFile 类型显式接受 models.asr: null（与 Exclude<ModelRole, planner | asr> 基础映射零交叉类型冲突），运行时 null 等同未配置", () => {
  // 编译期断言：asr 与 planner 同样独立于基础映射，写字面量 null 不得报「不能将 null 分配给类型 AsrRoleRef」
  const typed: ModelsFile = {
    models: { main: { provider: "gw", model: "Fast" }, asr: null, embedding: { provider: "gw", model: "emb" } },
    providers: { gw: { baseUrl: "http://127.0.0.1:9/v1", models: [] } },
  };
  assert.equal(typed.models?.asr, null);
  const withRef: ModelsFile["models"] = { main: { provider: "gw", model: "Fast" }, asr: { provider: "gw", model: "asr", language: "zh", enableItn: false } };
  assert.equal(withRef?.asr?.enableItn, false);

  const { modelsPath, credentialsPath } = scratch({
    models: { main: { provider: "gw", model: "Fast" }, asr: null },
    providers: { gw: GW },
  });
  assert.equal(loadFishModels({ modelsPath, credentialsPath }).asr, undefined, "asr: null 等同省略");
});

test("RoleRef.temperature 校验（0..2 有限数）与 shared() 按 temperature 独立缓存及 router 角色解析", () => {
  assert.deepEqual(validateRoleRefShape({ provider: "gw", model: "Fast", temperature: 0 }, "models.main").temperature, 0);
  assert.deepEqual(validateRoleRefShape({ provider: "gw", model: "Fast", temperature: 0.85 }, "models.main").temperature, 0.85);
  assert.deepEqual(validateRoleRefShape({ provider: "gw", model: "Fast", temperature: 2 }, "models.main").temperature, 2);
  assert.equal(validateRoleRefShape({ provider: "gw", model: "Fast", temperature: null }, "models.main").temperature, null);

  for (const bad of [-0.1, 2.1, Number.NaN, Number.POSITIVE_INFINITY, "0.8", true, {}]) {
    assert.throws(
      () => validateRoleRefShape({ provider: "gw", model: "Fast", temperature: bad }, "models.main"),
      /models\.main\.temperature 必须是 0\.\.2 的有限数值/,
    );
  }

  const { modelsPath, credentialsPath } = scratch({
    models: {
      main: { provider: "gw", model: "Fast", temperature: 0.85 },
      router: { provider: "gw", model: "Fast" },
      byGroup: {
        "174408629": {
          main: { provider: "gw", model: "Fast", temperature: 1.1 },
          router: { provider: "gw", model: "Fast", temperature: 0 },
        },
      },
    },
    providers: { gw: GW },
  });
  const sel = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(sel.main.temperature, 0.85);
  assert.equal(sel.router.temperature, undefined);
  assert.notEqual(sel.main, sel.router, "同 provider/model 但 temperature 不同不得共享同一对象");
  assert.equal(sel.byGroup?.["174408629"]?.main?.temperature, 1.1);
  assert.notEqual(sel.byGroup?.["174408629"]?.main, sel.main, "分群覆盖不同 temperature 不得共享同一对象");
  assert.equal(sel.byGroup?.["174408629"]?.router?.temperature, 0);
});
