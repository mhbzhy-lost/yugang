import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BROWSER_SCREENSHOT_SEND_DEFAULTS,
  FISH_CONFIG_FIELDS,
  isBrowserScreenshotSendAllowed,
  loadFishConfig,
  type BrowserScreenshotSendConfig,
} from "../src/fish-config.ts";

test("browserScreenshotSend: 缺省关闭且对群聊、私聊与空 chatKey 均 fail-closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-bsd-default-"));
  try {
    const cfgPath = join(dir, "fish.config.json");
    writeFileSync(cfgPath, JSON.stringify({ browserEnabled: true }), "utf8");
    const loaded = loadFishConfig({ path: cfgPath });
    assert.deepEqual(loaded.config.browserScreenshotSend, BROWSER_SCREENSHOT_SEND_DEFAULTS);
    assert.equal(loaded.config.browserScreenshotSend.default, false);
    assert.equal(isBrowserScreenshotSendAllowed(loaded.config.browserScreenshotSend, "qq:group:659976571"), false);
    assert.equal(isBrowserScreenshotSendAllowed(loaded.config.browserScreenshotSend, "qq:private:2928390812"), false);
    assert.equal(isBrowserScreenshotSendAllowed(loaded.config.browserScreenshotSend, undefined), false);
    assert.equal(isBrowserScreenshotSendAllowed(undefined, "qq:group:659976571"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserScreenshotSend: 支持布尔简写并归一为 { default }", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-bsd-bool-"));
  try {
    const cfgPath = join(dir, "fish.config.json");
    writeFileSync(cfgPath, JSON.stringify({ browserScreenshotSend: true }), "utf8");
    const loaded = loadFishConfig({ path: cfgPath });
    assert.deepEqual(loaded.problems, []);
    assert.deepEqual(loaded.config.browserScreenshotSend, { default: true });
    assert.equal(isBrowserScreenshotSendAllowed(loaded.config.browserScreenshotSend, "qq:group:659976571"), true);
    assert.equal(isBrowserScreenshotSendAllowed(loaded.config.browserScreenshotSend, "qq:private:2928390812"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserScreenshotSend: 支持 { default, byGroup } 按群覆盖，私聊不命中 byGroup", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-bsd-group-"));
  try {
    const cfgPath = join(dir, "fish.config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        browserScreenshotSend: {
          default: false,
          byGroup: {
            "659976571": true,
            "wechat:room1": true,
          },
        },
      }),
      "utf8",
    );
    const loaded = loadFishConfig({ path: cfgPath });
    assert.deepEqual(loaded.problems, []);
    const cfg: BrowserScreenshotSendConfig = loaded.config.browserScreenshotSend;
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "qq:group:659976571"), true);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "qq:group:659976571#qwen"), true);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "qq:group:174408629"), false);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "qq:private:2928390812"), false);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "wechat:group:room1"), true);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, "wechat:group:room2"), false);
    assert.equal(isBrowserScreenshotSendAllowed(cfg, undefined), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserScreenshotSend: 在 FISH_CONFIG_FIELDS 登记为 hot 且拒绝非法值并回落默认", () => {
  const spec = FISH_CONFIG_FIELDS.find((f) => f.name === "browserScreenshotSend");
  assert.ok(spec, "FISH_CONFIG_FIELDS 必须包含 browserScreenshotSend");
  assert.equal(spec.effect, "hot");

  assert.equal(spec.check("yes").ok, false);
  assert.equal(spec.check([]).ok, false);
  assert.equal(spec.check({ default: "yes" }).ok, false);
  assert.equal(spec.check({ byGroup: "not-obj" }).ok, false);

  const partial = spec.check({
    default: false,
    byGroup: { "659976571": true, "bad key": true, "174408629": "yes" },
    extraUnknown: 1,
  });
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.deepEqual(partial.value, { default: false, byGroup: { "659976571": true } });
    assert.ok((partial.problems?.length ?? 0) >= 2, "非法子项与未知键必须产告警");
  }
});
