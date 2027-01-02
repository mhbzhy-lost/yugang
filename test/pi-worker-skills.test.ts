import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yugangBridgeExtension, {
  fetchBridgeTools,
  formatToolCatalog,
  invokeBridgeRpc,
  loadBridgeConfig,
  type PiExtensionApi,
} from "../agents/pi-worker/extensions/yugang-bridge.ts";

describe("agents/pi-worker assets and bridge extension", () => {
  it("reads bridge config from 0600 file and fails closed when missing", () => {
    assert.throws(() => loadBridgeConfig({}), /bridge_config_missing/);

    const dir = mkdtempSync(join(tmpdir(), "pi-ext-cfg-"));
    try {
      const cfgPath = join(dir, "bridge.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ bridgeUrl: "http://fish.internal:9351/", bridgeToken: "tok-123", modelId: "worker-v1" }),
        { mode: 0o600 },
      );
      const cfg = loadBridgeConfig({ YUGANG_BRIDGE_CONFIG_FILE: cfgPath });
      assert.equal(cfg.bridgeUrl, "http://fish.internal:9351");
      assert.equal(cfg.bridgeToken, "tok-123");
      assert.equal(cfg.modelId, "worker-v1");

      const registeredProviders: Array<{ name: string; config: Record<string, unknown> }> = [];
      const registeredTools: Array<Record<string, unknown>> = [];
      const api: PiExtensionApi = {
        registerProvider(name, config) {
          registeredProviders.push({ name, config });
        },
        registerTool(tool) {
          registeredTools.push(tool);
        },
      };
      const prev = process.env.YUGANG_BRIDGE_CONFIG_FILE;
      process.env.YUGANG_BRIDGE_CONFIG_FILE = cfgPath;
      try {
        yugangBridgeExtension(api);
      } finally {
        if (prev === undefined) delete process.env.YUGANG_BRIDGE_CONFIG_FILE;
        else process.env.YUGANG_BRIDGE_CONFIG_FILE = prev;
      }

      assert.equal(registeredProviders.length, 1);
      assert.equal(registeredProviders[0]!.name, "yugang-bridge");
      assert.equal(registeredProviders[0]!.config.baseUrl, "http://fish.internal:9351/v1");
      assert.equal(registeredTools.length, 1);
      assert.equal(registeredTools[0]!.name, "yugang_call");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces 401 and 403 cleanly from invokeBridgeRpc", async () => {
    const cfg = { bridgeUrl: "http://127.0.0.1:9999", bridgeToken: "tok" };

    const res401 = await invokeBridgeRpc(cfg, "search", {}, async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );
    assert.equal(res401.isError, true);
    assert.match(res401.content[0]!.text, /401/);

    const res403 = await invokeBridgeRpc(cfg, "download", {}, async () =>
      new Response(JSON.stringify({ error: "tool_forbidden" }), { status: 403 }),
    );
    assert.equal(res403.isError, true);
    assert.match(res403.content[0]!.text, /403.*tool_forbidden/);

    const res200 = await invokeBridgeRpc(cfg, "search", { q: "test" }, async () =>
      new Response(JSON.stringify({ ok: true, text: "found", verifiedUrls: ["https://example.com"] }), { status: 200 }),
    );
    assert.equal(res200.isError, false);
    assert.equal(res200.content[0]!.text, "found");
    assert.deepEqual(res200.details.verifiedUrls, ["https://example.com"]);
  });

  it("preserves images and terminalSummary from invokeBridgeRpc and formats /tools catalog", async () => {
    const cfg = { bridgeUrl: "http://127.0.0.1:9999", bridgeToken: "tok" };
    const resImg = await invokeBridgeRpc(cfg, "look", {}, async () =>
      new Response(
        JSON.stringify({
          ok: true,
          text: "image text",
          terminalSummary: "final summary",
          images: [{ data: "QUJD", mimeType: "image/png" }],
        }),
        { status: 200 },
      ),
    );
    assert.equal(resImg.content.length, 2);
    assert.deepEqual(resImg.content[1], { type: "image", data: "QUJD", mimeType: "image/png" });
    assert.ok(resImg.content[0]!.type === "text" && resImg.content[0]!.text.includes("final summary"));
    assert.equal(resImg.details.terminalSummary, "final summary");

    const tools = await fetchBridgeTools(cfg, async () =>
      new Response(
        JSON.stringify({
          tools: [
            { name: "magnet_download", parameters: { properties: { uri: {}, dir: {} }, required: ["uri"] } },
          ],
        }),
        { status: 200 },
      ),
    );
    assert.equal(tools.length, 1);
    assert.match(formatToolCatalog(tools), /magnet_download\(uri, dir\?\)/);
  });
});
