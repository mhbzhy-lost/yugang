/**
 * models.drawer（可选角色，缺省回退 main）：
 *  - 未配置时 loadFishModels().drawer === main（同一对象）
 *  - 显式配置时返回对应 provider / modelId
 *  - config 工具的 models_switch 接受 role: "drawer" 并原子写回 models.json
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadFishModels } from "../src/model/config.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_KEY = "test-key-0123456789abcdef";

function scratch(): { dir: string; modelsPath: string; credentialsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fish-drawer-role-"));
  const modelsPath = join(dir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: { main: { provider: "gw", model: "Fast" } },
      providers: {
        gw: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          compat: { maxTokensField: "max_tokens", supportsStore: false },
          models: [
            { id: "Fast", contextWindow: 1000, maxTokens: 100 },
            { id: "Slow", contextWindow: 2000, maxTokens: 200 },
          ],
        },
        other: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:10/v1",
          models: [{ id: "Painter", contextWindow: 4000, maxTokens: 400 }],
        },
      },
    }),
  );
  const credentialsPath = join(dir, "credentials.json");
  writeFileSync(credentialsPath, JSON.stringify({ gw: { key: FAKE_KEY }, other: { key: FAKE_KEY } }), { mode: 0o600 });
  return { dir, modelsPath, credentialsPath };
}

test("models.json 未写 models.drawer：drawer 与 main 完全相同", () => {
  const { dir, modelsPath, credentialsPath } = scratch();
  try {
    const selection = loadFishModels({ modelsPath, credentialsPath });
    assert.equal(selection.drawer, selection.main);
    assert.equal(selection.drawer.providerId, "gw");
    assert.equal(selection.drawer.modelId, "Fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("models.json 显式写 models.drawer：返回对应 provider 与 modelId", () => {
  const { dir, modelsPath, credentialsPath } = scratch();
  try {
    const file = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: Record<string, unknown> };
    file.models["drawer"] = { provider: "other", model: "Painter" };
    writeFileSync(modelsPath, JSON.stringify(file));
    const selection = loadFishModels({ modelsPath, credentialsPath });
    assert.equal(selection.drawer.providerId, "other");
    assert.equal(selection.drawer.modelId, "Painter");
    assert.equal(selection.main.modelId, "Fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config models_switch 接受 role: drawer 并正确写回 models.json", async () => {
  const { dir, modelsPath } = scratch();
  try {
    const MASTER = "10001";
    const PRIVATE = "private-conv";
    const prompts = loadPrompts(join(ROOT, "prompt"));
    const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
    mergeToolMessages(manifests, prompts.messages);
    const tool = createConfigTool(manifests.get("config")!, {
      prompts,
      mediaRoot: dir,
      master: MASTER,
      chatKeyOf: (conversationId) => (conversationId === PRIVATE ? `qq:private:${MASTER}` : "qq:group:42"),
      triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
      modelsPath,
    });
    assert.ok(tool, "配了 master 才有 config 工具");
    const api = {
      conversationId: PRIVATE,
      submissionId: "sub-1",
      callId: "call_test",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
    } as never;

    const result = (await tool.execute(
      { action: "models_switch", role: "drawer", provider: "other", model: "Painter" } as never,
      api,
      {} as never,
    )) as { output: { type: string; text: string }[] };
    const text = result.output.map((item) => item.text).join("\n");
    assert.match(text, /drawer/);

    const file = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: Record<string, { provider: string; model: string }> };
    assert.deepEqual(file.models["drawer"], { provider: "other", model: "Painter" });
    assert.deepEqual(file.models["main"], { provider: "gw", model: "Fast" });
    assert.equal(loadFishModels({ modelsPath }).drawer.modelId, "Painter");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
