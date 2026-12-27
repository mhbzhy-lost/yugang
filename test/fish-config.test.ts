/** compact.groupReadMessages：默认 100（热生效）、合法区间 10..2000、非法回退。 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_COMPACT_GROUP_READ_MESSAGES,
  ENGAGE_DEFAULTS,
  engageSettingsOf,
  loadFishConfig,
} from "../src/fish-config.ts";

function loadWith(raw: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "yg-fish-config-compact-"));
  const path = join(dir, "fish.config.json");
  writeFileSync(path, JSON.stringify(raw));
  try {
    return loadFishConfig({ path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("缺省 compact.groupReadMessages = 100", () => {
  assert.equal(DEFAULT_COMPACT_GROUP_READ_MESSAGES, 100);
  const { config, source } = loadWith({});
  assert.equal(source, "file");
  assert.equal(config.compact.groupReadMessages, 100);
  assert.equal(config.compact.maxTokens, 35_000);
});

test("合法区间 10..2000 原样生效（含浮点向下取整）", () => {
  assert.equal(loadWith({ compact: { groupReadMessages: 10 } }).config.compact.groupReadMessages, 10);
  assert.equal(loadWith({ compact: { groupReadMessages: 2000 } }).config.compact.groupReadMessages, 2000);
  assert.equal(loadWith({ compact: { groupReadMessages: 150.9 } }).config.compact.groupReadMessages, 150);
  assert.equal(loadWith({ compact: { groupReadMessages: "300" } }).config.compact.groupReadMessages, 300);
});

test("越界或非整数回落默认 100 并报告问题", () => {
  for (const bad of [9, 2001, -1]) {
    const { config, problems } = loadWith({ compact: { groupReadMessages: bad } });
    assert.equal(config.compact.groupReadMessages, 100, String(bad));
    assert.ok(problems.some((p) => p.includes("groupReadMessages")), `${bad}: ${problems.join(";")}`);
  }
});

test("groupReadMessages 是受控字段：不再报未知键", () => {
  const { problems } = loadWith({ compact: { groupReadMessages: 120 } });
  assert.deepEqual(problems, []);
});

test("engage.timedChance 缺省 0.2、区间 0..1、非法回退且支持 byGroup 覆盖", () => {
  assert.equal(ENGAGE_DEFAULTS.timedChance, 0.2);
  assert.equal(loadWith({}).config.engage.timedChance, 0.2);
  assert.equal(loadWith({ engage: { timedChance: 0 } }).config.engage.timedChance, 0);
  assert.equal(loadWith({ engage: { timedChance: 1 } }).config.engage.timedChance, 1);
  assert.equal(loadWith({ engage: { timedChance: 0.35 } }).config.engage.timedChance, 0.35);

  const badHigh = loadWith({ engage: { timedChance: 1.5 } });
  assert.equal(badHigh.config.engage.timedChance, 0.2);
  assert.ok(badHigh.problems.some((p) => p.includes("timedChance")));

  const badLow = loadWith({ engage: { timedChance: -0.1 } });
  assert.equal(badLow.config.engage.timedChance, 0.2);
  assert.ok(badLow.problems.some((p) => p.includes("timedChance")));

  const withGroup = loadWith({
    engage: { timedChance: 0.2, byGroup: { "659976571": { timedChance: 1 } } },
  });
  assert.deepEqual(withGroup.problems, []);
  assert.equal(engageSettingsOf(withGroup.config, "qq:group:659976571").timedChance, 1);
  assert.equal(engageSettingsOf(withGroup.config, "qq:group:999999999").timedChance, 0.2);
});
