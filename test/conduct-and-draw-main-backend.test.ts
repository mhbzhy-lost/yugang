import assert from "node:assert/strict";
import test from "node:test";
import {
  checkDrawMainBackend,
  checkUncensoredModels,
  FISH_CONFIG_FIELDS,
  isUncensoredModel,
  loadFishConfig,
} from "../src/fish-config.ts";
import { DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";

test("isUncensoredModel：支持 provider/modelId、provider/* 与 provider 匹配", () => {
  assert.equal(isUncensoredModel([], "local-vllm", "qwen"), false);
  assert.equal(isUncensoredModel(["local-vllm"], undefined, "qwen"), false);

  // 精确匹配
  assert.equal(isUncensoredModel(["local-vllm/qwen-32b"], "local-vllm", "qwen-32b"), true);
  assert.equal(isUncensoredModel(["local-vllm/qwen-32b"], "local-vllm", "qwen-7b"), false);
  assert.equal(isUncensoredModel(["local-vllm/qwen-32b"], "local-vllm"), false);

  // 通配匹配
  assert.equal(isUncensoredModel(["local-vllm/*"], "local-vllm", "anything"), true);
  assert.equal(isUncensoredModel(["local-vllm/*"], "local-vllm"), true);
  assert.equal(isUncensoredModel(["local-vllm/*"], "other", "anything"), false);

  // 整 provider 匹配
  assert.equal(isUncensoredModel(["local-vllm"], "local-vllm", "anything"), true);
  assert.equal(isUncensoredModel(["local-vllm"], "local-vllm"), true);
  assert.equal(isUncensoredModel(["local-vllm"], "local-vllm-2", "anything"), false);
});

test("checkUncensoredModels：空数组合法、去重保序、部分非法剔除记 problems、全非法整块拒收", () => {
  assert.deepEqual(checkUncensoredModels([]), { ok: true, value: [] });
  const loaded = loadFishConfig("/nonexistent/fish.config.json");
  assert.deepEqual(loaded.config.uncensoredModels, []);

  // 去重保序 + trim
  const dedup = checkUncensoredModels(["  p1/m1 ", "p2/*", "p1/m1", "p3", "p2/*"]);
  assert.deepEqual(dedup, { ok: true, value: ["p1/m1", "p2/*", "p3"] });

  // 部分非法：保留合法项并报告 problems
  const partial = checkUncensoredModels(["p1/m1", "bad/a/b", "", 123, "p2/*"]);
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.deepEqual(partial.value, ["p1/m1", "p2/*"]);
    assert.equal(partial.problems?.length, 3);
  }

  // 非空且全部非法：整块拒绝
  const allBad = checkUncensoredModels(["", "   ", "a/b/c", "has space", 42]);
  assert.equal(allBad.ok, false);

  // 非数组：拒绝
  assert.equal(checkUncensoredModels("p1/m1").ok, false);
  assert.equal(checkUncensoredModels(null).ok, false);

  // 冷启生效（跟随模型，改完需重启）
  const spec = FISH_CONFIG_FIELDS.find((f) => f.name === "uncensoredModels");
  assert.equal(spec?.effect, "restart");
});

test("checkDrawMainBackend：全部内置后端均合法，非法值拒收", () => {
  const loaded = loadFishConfig("/nonexistent/fish.config.json");
  assert.equal(loaded.config.drawMainBackend, "anima3.8b-wan");
  assert.ok(DRAW_BACKEND_IDS.length > 0, "必须至少内置 1 个后端");
  assert.equal(new Set(DRAW_BACKEND_IDS).size, DRAW_BACKEND_IDS.length, "DRAW_BACKEND_IDS 不得有重复项");

  for (const id of DRAW_BACKEND_IDS) {
    assert.deepEqual(checkDrawMainBackend(id), { ok: true, value: id });
  }

  assert.equal(checkDrawMainBackend("unknown-backend").ok, false);
  assert.equal(checkDrawMainBackend("").ok, false);
  assert.equal(checkDrawMainBackend(123).ok, false);
});
