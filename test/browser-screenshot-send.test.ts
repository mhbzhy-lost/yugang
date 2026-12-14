import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("config 工具点路径热改 browserScreenshotSend.byGroup.<gid>，并在布尔简写为 true 时保留 default", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-bsd-cfgtool-"));
  try {
    const cfgPath = join(dir, "fish.config.json");
    writeFileSync(cfgPath, JSON.stringify({ browserScreenshotSend: true }, null, 2), "utf8");

    const script = `
      import { LiveDoc } from "@earendil-works/pi-durable";
      import { loadPrompts } from "./src/prompt/index.ts";
      import { loadToolManifests } from "./src/tools/manifest.ts";
      import { mergeToolMessages } from "./src/tools/loader.ts";
      import { createConfigTool } from "./src/tools/config/tool.ts";
      import { PROMPT_ROOT, REPO_ROOT } from "./src/paths.ts";
      import { join } from "node:path";

      const prompts = loadPrompts(PROMPT_ROOT);
      const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: prompts.memeTags });
      mergeToolMessages(manifests, prompts.messages);
      const tool = createConfigTool(manifests.get("config"), {
        prompts,
        master: "2928390812",
        chatKeyOf: () => "qq:private:2928390812",
        triggerOf: () => ({ userId: 2928390812, messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
      });
      const api = {
        conversationId: "conv-master",
        callId: "c1",
        snapshot: async (doc) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      };
      await tool.execute({ action: "set", field: "browserScreenshotSend.byGroup.659976571", value: false }, api, {});
      await tool.execute({ action: "set", field: "browserScreenshotSend.byGroup.174408629", value: true }, api, {});
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, YUGANG_FISH_CONFIG: cfgPath },
      stdio: "pipe",
    });

    const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      browserScreenshotSend?: BrowserScreenshotSendConfig;
    };
    assert.deepEqual(saved.browserScreenshotSend, {
      default: true,
      byGroup: {
        "659976571": false,
        "174408629": true,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
