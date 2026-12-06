/** 内置底模注册表与多族后端 ID 契约测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DEFAULT_DRAW_BACKEND, DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_MODELS, DRAW_MODEL_KEYS, resolveDrawModel, resolveDrawModelByFile } from "../src/tools/draw/models.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("内置 8 个底模全部可解析且精确映射到对应后端族与模型文件", () => {
  assert.equal(DEFAULT_DRAW_BACKEND, "anima3.8b");
  assert.deepEqual([...DRAW_MODEL_KEYS], [
    "DeltaMix 3.8B V8",
    "DeltaMix 3.8B V9",
    "Anima DeltaMix 2.9B V8",
    "MiaoMiao_Anima_LH3D2.9B_1.0",
    "NovaAnimeAMV70",
    "HoocH_Hentai_v20",
    "oneObsessionAnima_v40",
    "Krea 2 Anime-tuned",
  ]);
  assert.equal(DRAW_MODELS.size, DRAW_MODEL_KEYS.length);

  const v8 = resolveDrawModel("DeltaMix 3.8B V8");
  assert.equal(v8?.key, "DeltaMix 3.8B V8");
  assert.equal(v8?.backendId, "anima3.8b");
  assert.equal(v8?.file, "DeltaMix 3.8B V8.safetensors");
  assert.equal(v8?.label, "DeltaMix 3.8B V8");
  assert.deepEqual(v8?.promptProfile, {
    qualityPrefix: "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ",
    styleSuffix: "",
    negativeBaseline: "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands",
    stripScoreTags: false,
  });

  const v9 = resolveDrawModel("DeltaMix 3.8B V9");
  assert.equal(v9?.key, "DeltaMix 3.8B V9");
  assert.equal(v9?.backendId, "anima3.8b-v9");
  assert.equal(v9?.file, "DeltaMix 3.8B V9.safetensors");
  assert.equal(v9?.label, "DeltaMix 3.8B V9");
  assert.deepEqual(v9?.promptProfile, { stripScoreTags: false });
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V9.safetensors")?.key, "DeltaMix 3.8B V9");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.key, "DeltaMix 3.8B V8");
  assert.equal(DRAW_MODEL_KEYS[0], "DeltaMix 3.8B V8", "默认底模必须为 V8");
  assert.deepEqual(resolveDrawModel("Anima DeltaMix 2.9B V8"), {
    key: "Anima DeltaMix 2.9B V8",
    backendId: "anima2.9b",
    file: "2.9V8.safetensors",
    label: "Anima DeltaMix 2.9B V8",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("MiaoMiao_Anima_LH3D2.9B_1.0"), {
    key: "MiaoMiao_Anima_LH3D2.9B_1.0",
    backendId: "anima2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("NovaAnimeAMV70"), {
    key: "NovaAnimeAMV70",
    backendId: "anima2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("HoocH_Hentai_v20"), {
    key: "HoocH_Hentai_v20",
    backendId: "anima2.9b",
    file: "HoocH_Hentai_v20.safetensors",
    label: "Hooch Anima v2.0 (2.9B)",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("oneObsessionAnima_v40"), {
    key: "oneObsessionAnima_v40",
    backendId: "anima2b",
    file: "oneObsessionAnima_v40.safetensors",
    label: "OneObsession Anima 2B",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("Krea 2 Anime-tuned"), {
    key: "Krea 2 Anime-tuned",
    backendId: "krea2",
    file: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
    label: "Krea 2 Anime-tuned",
  });
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V9.safetensors")?.key, "DeltaMix 3.8B V9");
  assert.equal(resolveDrawModelByFile("missing.safetensors"), undefined);
});

test("同族多模型共享同一后端 ID，未知或大小写不匹配 key 返回 undefined", () => {
  assert.equal(resolveDrawModel("Anima DeltaMix 2.9B V8")?.backendId, resolveDrawModel("NovaAnimeAMV70")?.backendId);
  assert.notEqual(resolveDrawModel("Anima DeltaMix 2.9B V8")?.file, resolveDrawModel("NovaAnimeAMV70")?.file);
  assert.equal(resolveDrawModel("  Anima DeltaMix 2.9B V8  ")?.key, "Anima DeltaMix 2.9B V8");
  assert.equal(resolveDrawModel("sdxl-base"), undefined);
  assert.equal(resolveDrawModel(""), undefined);
  assert.equal(resolveDrawModel("2.9v8"), undefined);
  assert.equal(resolveDrawModel("krea2-anime"), undefined);
  assert.equal(resolveDrawModel("krea2 anime-tuned"), undefined);
});

test("每个底模声明的 backendId 都已登记在 DRAW_BACKEND_IDS 中", () => {
  const allowed = new Set<string>(DRAW_BACKEND_IDS);
  for (const spec of DRAW_MODELS.values()) {
    assert.ok(allowed.has(spec.backendId), `unknown backendId: ${spec.backendId}`);
  }
});

test("主模型 draw/schema.json 收敛为三参数；全底模 model.enum 由 prompt/drawer-tool.json 承载并与 DRAW_MODEL_KEYS 严格同步", () => {
  const toolSchema = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "schema.json"), "utf8")) as {
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
  };
  assert.deepEqual(Object.keys(toolSchema.parameters?.properties ?? {}).sort(), ["instruction", "ref", "reset"]);
  assert.deepEqual(toolSchema.parameters?.required, ["instruction"]);

  const drawerSchema = JSON.parse(readFileSync(join(ROOT, "prompt", "drawer-tool.json"), "utf8")) as {
    parameters?: { properties?: { model?: { enum?: unknown } } };
  };
  assert.deepEqual(drawerSchema.parameters?.properties?.model?.enum, [...DRAW_MODEL_KEYS]);
});
