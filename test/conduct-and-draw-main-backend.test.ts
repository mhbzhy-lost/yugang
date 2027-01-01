/**
 * 群聊 conduct 层退役（uncensoredModels 下线）：
 *  ① 存量 fish.config.json 里的旧键只告警不拒启、不进受控配置（参照 test/browser-screenshot-send.test.ts）；
 *  ② 同文件其它受控字段（styleGuardModels）照常生效，匹配语义见 test/style-guard-models.test.ts；
 *  ③ drawMainBackend 校验照旧。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDrawMainBackend, FISH_CONFIG_FIELDS, loadFishConfig } from "../src/fish-config.ts";
import { DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";

const RETIRED_KEY = "uncensoredModels";

test("存量 fish.config.json 含 uncensoredModels：不拒启、不进受控字段、只告警退役可删除", () => {
  const work = mkdtempSync(join(tmpdir(), "yg-uncensored-retired-"));
  try {
    const path = join(work, "fish.config.json");
    assert.equal(FISH_CONFIG_FIELDS.some((f) => f.name === RETIRED_KEY), false, `${RETIRED_KEY} 不得再是受控字段`);

    for (const legacy of [[], ["local-vllm/qwen-32b"], "local-vllm/*"]) {
      writeFileSync(path, JSON.stringify({ styleGuardModels: ["local-vllm/*"], [RETIRED_KEY]: legacy }), "utf8");
      const { config, source, problems } = loadFishConfig({ path });
      assert.equal(source, "file");
      assert.equal(Object.hasOwn(config, RETIRED_KEY), false, "退役键不得进入受控配置");
      assert.deepEqual(config.styleGuardModels, ["local-vllm/*"], "同文件其它受控字段照常生效");
      const retired = problems.filter((p) => p.includes(RETIRED_KEY));
      assert.equal(retired.length, 1, `必须恰好一条 ${RETIRED_KEY} 退役告警：${JSON.stringify(problems)}`);
      assert.match(retired[0]!, /下线/);
      assert.match(retired[0]!, /可删除/);
      assert.doesNotMatch(retired[0]!, /已忽略|非法/, "退役键不得被当作非法值告警");
      assert.deepEqual(problems.filter((p) => !p.includes(RETIRED_KEY)), [], "退役键不产生其它告警");
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
