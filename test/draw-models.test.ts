/** 内置底模注册表、一模型一独立管线（8 模型 ↔ 8 后端 1:1、后端目录零互相 import）架构守卫。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_DRAW_BACKEND, DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_MODELS, DRAW_MODEL_KEYS, resolveDrawModel, resolveDrawModelByFile } from "../src/tools/draw/models.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("内置 8 个底模全部可解析且精确映射到各自专属后端与模型文件", () => {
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
    qualityPrefix: "",
    qualityBoostPrefix: "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ",
    styleSuffix: "masterpiece, best quality, absurdres, score_7",
    negativeBaseline: "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands, pubic hair, lips, shiny skin, old, early, monochrome, greyscale",
    stripScoreTags: false,
  });

  const v9 = resolveDrawModel("DeltaMix 3.8B V9");
  assert.equal(v9?.key, "DeltaMix 3.8B V9");
  assert.equal(v9?.backendId, "anima3.8b-v9");
  assert.equal(v9?.file, "DeltaMix 3.8B V9.safetensors");
  assert.equal(v9?.label, "DeltaMix 3.8B V9");
  assert.deepEqual(v9?.promptProfile, {
    qualityPrefix: "",
    qualityBoostPrefix: "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ",
    stripScoreTags: false,
  });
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
    backendId: "miaomiao-2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("NovaAnimeAMV70"), {
    key: "NovaAnimeAMV70",
    backendId: "nova-2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
    promptProfile: { stripScoreTags: false },
  });
  assert.deepEqual(resolveDrawModel("HoocH_Hentai_v20"), {
    key: "HoocH_Hentai_v20",
    backendId: "hooch-2.9b",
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

test("2.9B 族多模型各自专属后端 ID，未知或大小写不匹配 key 返回 undefined", () => {
  assert.notEqual(resolveDrawModel("Anima DeltaMix 2.9B V8")?.backendId, resolveDrawModel("NovaAnimeAMV70")?.backendId);
  assert.notEqual(resolveDrawModel("Anima DeltaMix 2.9B V8")?.file, resolveDrawModel("NovaAnimeAMV70")?.file);
  assert.equal(resolveDrawModel("NovaAnimeAMV70")?.backendId, "nova-2.9b");
  assert.equal(resolveDrawModel("HoocH_Hentai_v20")?.backendId, "hooch-2.9b");
  assert.equal(resolveDrawModel("oneObsessionAnima_v40")?.backendId, "anima2b");
  assert.equal(resolveDrawModel("  Anima DeltaMix 2.9B V8  ")?.key, "Anima DeltaMix 2.9B V8");
  assert.equal(resolveDrawModel("sdxl-base"), undefined);
  assert.equal(resolveDrawModel(""), undefined);
  assert.equal(resolveDrawModel("2.9v8"), undefined);
  assert.equal(resolveDrawModel("krea2-anime"), undefined);
  assert.equal(resolveDrawModel("krea2 anime-tuned"), undefined);
});

test("架构守卫：8 个模型与 8 个后端严格 1:1，任意两个模型不得共用同一 backendId", async () => {
  const { DRAW_BACKEND_IDS } = await import("../src/tools/draw/backends/ids.ts");
  const { DRAW_BACKENDS } = await import("../src/tools/draw/backends/registry.ts");
  assert.equal(DRAW_MODELS.size, 8, "内置底模数必须为 8");
  assert.equal(DRAW_BACKEND_IDS.length, 8, "后端 ID 数必须为 8");
  assert.equal(DRAW_BACKENDS.size, 8, "后端注册数必须为 8");
  const byBackend = new Map<string, string[]>();
  for (const spec of DRAW_MODELS.values()) {
    const owners = byBackend.get(spec.backendId) ?? [];
    owners.push(spec.key);
    byBackend.set(spec.backendId, owners);
  }
  for (const id of DRAW_BACKEND_IDS) {
    const owners = byBackend.get(id) ?? [];
    assert.equal(owners.length, 1, `后端 ${id} 必须恰好对应 1 个模型，实际：${JSON.stringify(owners)}`);
    const backend = DRAW_BACKENDS.get(id);
    assert.ok(backend, `后端 ${id} 未注册`);
    assert.equal(backend.id, id);
    assert.equal(backend.defaultModelFile, resolveDrawModel(owners[0]!)?.file, `后端 ${id} 的 defaultModelFile 必须等于其专属模型文件`);
  }
  assert.equal(byBackend.size, DRAW_MODELS.size, "每个模型都必须有专属 backendId");
});

test("架构守卫：后端目录之间零互相 import，仅允许引用公共层（anima-primitives / types / ids / engine）", () => {
  const backendsDir = join(ROOT, "src", "tools", "draw", "backends");
  const dirNames = readdirSync(backendsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  assert.equal(dirNames.length, 8, `后端目录数必须为 8，实际：${dirNames.join(", ")}`);
  assert.deepEqual(
    [...dirNames].sort(),
    ["anima2.9b", "anima2b", "anima3.8b", "anima3.8b-v9", "hooch-2.9b", "krea2", "miaomiao-2.9b", "nova-2.9b"],
  );
  const importPattern = /(?:from\s+|import\s*\()(["'])([^"']+)\1/g;
  const publicLayer = new Set([
    resolve(backendsDir, "anima-primitives.ts"),
    resolve(backendsDir, "types.ts"),
    resolve(backendsDir, "ids.ts"),
    resolve(ROOT, "src", "tools", "draw", "engine.ts"),
  ]);
  const checkImports = (rel: string, source: string, ownDir: string): void => {
    for (const m of source.matchAll(importPattern)) {
      const spec = m[2]!;
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(join(ROOT, rel)), spec);
      if (dirname(target) === resolve(ownDir)) continue; // 同目录内部协作
      assert.ok(publicLayer.has(target), `${rel} 不得 import 其它后端目录或非公共层模块：${spec}`);
    }
  };
  for (const dir of dirNames) {
    const ownDir = join(backendsDir, dir);
    for (const file of readdirSync(ownDir)) {
      if (!file.endsWith(".ts")) continue;
      const rel = `src/tools/draw/backends/${dir}/${file}`;
      const source = readFileSync(join(ownDir, file), "utf8");
      assert.ok(!/createAnimaFamilyBackend/.test(source), `${rel} 严禁再出现家族工厂 createAnimaFamilyBackend`);
      checkImports(rel, source, ownDir);
    }
  }
  // 公共原语层自身只能依赖 engine.ts 的类型，且不得含任何管线参数 / 模板 / 默认词
  const primitivesRel = "src/tools/draw/backends/anima-primitives.ts";
  const primitives = readFileSync(join(ROOT, primitivesRel), "utf8");
  checkImports(primitivesRel, primitives, resolve(backendsDir, "anima-primitives.ts"));
  for (const banned of ["readFileSync", "KSampler", "steps:", "cfg:", "shift", "denoise", "sampler_name", "createAnimaFamilyBackend", "qualityPrefix", "negativeBaseline"]) {
    assert.ok(!primitives.includes(banned), `anima-primitives.ts 严禁含管线参数/模板/默认词：${banned}`);
  }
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
