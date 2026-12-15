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
  validateAuthCredentialEntry,
  validateEmbeddingDimensions,
  validateFallbacksShape,
  validateModelsRootShape,
  validateProviderConfigShape,
  validateRoleRefShape,
  validateSseTimeoutShape,
} from "../src/model/config-schema.ts";
import { loadFishModels, loadProviderConfig } from "../src/model/config.ts";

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
