/** 内置底模注册表、一模型一独立管线（10 模型 ↔ 10 后端 1:1、后端目录零互相 import）架构守卫。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_DRAW_BACKEND, DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import {
  DRAW_MODELS,
  DRAW_MODEL_KEYS,
  TAG_ONLY_DRAW_BACKENDS,
  isTagOnlyDrawBackend,
  renderDrawModelGuideLines,
  resolveDrawModel,
  resolveDrawModelByFile,
} from "../src/tools/draw/models.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("内置 10 个底模全部可解析且精确映射到各自专属后端与模型文件", () => {
  assert.equal(DEFAULT_DRAW_BACKEND, "anima3.8b");
  assert.deepEqual([...DRAW_MODEL_KEYS], [
    "DeltaMix 3.8B V8",
    "Anima DeltaMix 2.9B V8",
    "MiaoMiao_Anima_LH3D2.9B_1.0",
    "NovaAnimeAMV70",
    "HoocH_Hentai_v20",
    "oneObsessionAnima_v40",
    "oneObsessionAnima_v30",
    "Anima-3.8B v30e25",
    "Anima-Aesthetic v30e25",
    "Krea 2 Anime-tuned",
  ]);
  assert.equal(DRAW_MODELS.size, DRAW_MODEL_KEYS.length);

  const v8 = resolveDrawModel("DeltaMix 3.8B V8");
  assert.equal(v8?.key, "DeltaMix 3.8B V8");
  assert.equal(v8?.backendId, "anima3.8b");
  assert.equal(v8?.file, "DeltaMix 3.8B V8.safetensors");
  assert.equal(v8?.label, "DeltaMix 3.8B V8");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.key, "DeltaMix 3.8B V8");
  assert.deepEqual(resolveDrawModel("Anima DeltaMix 2.9B V8"), {
    key: "Anima DeltaMix 2.9B V8",
    backendId: "anima2.9b",
    file: "2.9V8.safetensors",
    label: "Anima DeltaMix 2.9B V8",
  });
  assert.deepEqual(resolveDrawModel("MiaoMiao_Anima_LH3D2.9B_1.0"), {
    key: "MiaoMiao_Anima_LH3D2.9B_1.0",
    backendId: "miaomiao-2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
  });
  assert.deepEqual(resolveDrawModel("NovaAnimeAMV70"), {
    key: "NovaAnimeAMV70",
    backendId: "nova-2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
  });
  assert.deepEqual(resolveDrawModel("HoocH_Hentai_v20"), {
    key: "HoocH_Hentai_v20",
    backendId: "hooch-2.9b",
    file: "HoocH_Hentai_v20.safetensors",
    label: "Hooch Anima v2.0 (2.9B)",
  });
  assert.deepEqual(resolveDrawModel("oneObsessionAnima_v40"), {
    key: "oneObsessionAnima_v40",
    backendId: "anima2b",
    file: "oneObsessionAnima_v40.safetensors",
    label: "OneObsession Anima 2B",
  });
  assert.deepEqual(resolveDrawModel("oneObsessionAnima_v30"), {
    key: "oneObsessionAnima_v30",
    backendId: "anima2b-v30",
    file: "oneObsessionAnima_v30.safetensors",
    label: "OneObsession Anima 2B v3.0",
  });
  assert.deepEqual(resolveDrawModel("Anima-3.8B v30e25"), {
    key: "Anima-3.8B v30e25",
    backendId: "anima3.8b-v30e25",
    file: "Anima-3.8B-v1.1-v30e25.safetensors",
    label: "Anima-3.8B v1.1 + v30e25 (ext 0.5)",
  });
  assert.deepEqual(resolveDrawModel("Anima-Aesthetic v30e25"), {
    key: "Anima-Aesthetic v30e25",
    backendId: "anima2b-v30e25",
    file: "Anima-Aesthetic-v1.1-v30e25.safetensors",
    label: "Anima-Aesthetic v1.1 + v30e25 (2B)",
  });
  assert.deepEqual(resolveDrawModel("Krea 2 Anime-tuned"), {
    key: "Krea 2 Anime-tuned",
    backendId: "krea2",
    file: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
    label: "Krea 2 Anime-tuned",
  });
  assert.equal(resolveDrawModelByFile("missing.safetensors"), undefined);
});

test("2.9B 族多模型各自专属后端 ID，未知或大小写不匹配 key 返回 undefined", () => {
  assert.notEqual(resolveDrawModel("Anima DeltaMix 2.9B V8")?.backendId, resolveDrawModel("NovaAnimeAMV70")?.backendId);
  assert.notEqual(resolveDrawModel("Anima DeltaMix 2.9B V8")?.file, resolveDrawModel("NovaAnimeAMV70")?.file);
  assert.equal(resolveDrawModel("NovaAnimeAMV70")?.backendId, "nova-2.9b");
  assert.equal(resolveDrawModel("HoocH_Hentai_v20")?.backendId, "hooch-2.9b");
  assert.equal(resolveDrawModel("oneObsessionAnima_v40")?.backendId, "anima2b");
  assert.equal(resolveDrawModel("oneObsessionAnima_v30")?.backendId, "anima2b-v30");
  assert.equal(resolveDrawModel("  Anima DeltaMix 2.9B V8  ")?.key, "Anima DeltaMix 2.9B V8");
  assert.equal(resolveDrawModel("sdxl-base"), undefined);
  assert.equal(resolveDrawModel(""), undefined);
  assert.equal(resolveDrawModel("2.9v8"), undefined);
  assert.equal(resolveDrawModel("krea2-anime"), undefined);
  assert.equal(resolveDrawModel("krea2 anime-tuned"), undefined);
});

test("常用底模别名解析：3.8b/v8 指向 DeltaMix 3.8B V8，2b/v30/30 指向 oneObsessionAnima_v30", async () => {
  for (const alias of ["3.8b", "3.8B", "v8", "V8", " 3.8b "]) {
    assert.equal(resolveDrawModel(alias)?.key, "DeltaMix 3.8B V8");
  }
  for (const alias of ["2b", "2B", "v30", "V30", "30", " 2b "]) {
    assert.equal(resolveDrawModel(alias)?.key, "oneObsessionAnima_v30");
  }
  const { buildAnimaCatalogVars } = await import("../src/tools/draw/local-llm.ts");
  const { buildFullDrawCatalogVars } = await import("../src/tools/draw/cloud-drawer.ts");
  for (const modelsText of [buildAnimaCatalogVars().models, buildFullDrawCatalogVars().models]) {
    assert.match(modelsText, /DeltaMix 3\.8B V8（别名：3\.8b \/ v8；/);
    assert.match(modelsText, /oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；/);
  }
});

test("纯 Danbooru tag 硬闸仅限 oneObsessionAnima_v30（anima2b-v30）：anima2b / anima2b-v30e25 放开自然语言，两份底模目录只给它标注「纯 Danbooru tag」", async () => {
  const TAG_ONLY_IDS = ["anima2b-v30"];
  const TAG_ONLY_KEYS = ["oneObsessionAnima_v30"];
  assert.deepEqual([...TAG_ONLY_DRAW_BACKENDS].sort(), TAG_ONLY_IDS);
  for (const id of DRAW_BACKEND_IDS) {
    assert.equal(isTagOnlyDrawBackend(id), TAG_ONLY_IDS.includes(id), `后端 ${id} 的纯 tag 判定错误`);
  }
  for (const unknown of ["anima3.8b-v30e25", "krea2", "", "ANIMA2B", "anima2b-v30 "]) {
    assert.equal(isTagOnlyDrawBackend(unknown), false, `不得误判 ${JSON.stringify(unknown)}`);
  }
  for (const spec of DRAW_MODELS.values()) {
    assert.equal(isTagOnlyDrawBackend(spec.backendId), TAG_ONLY_KEYS.includes(spec.key), `${spec.key} 的纯 tag 判定错误`);
  }
  // 同为 2B 基座的另两个底模已放开：可写自然语言，不再触发 assertPureDanbooruTags 自纠
  for (const key of ["oneObsessionAnima_v40", "Anima-Aesthetic v30e25"]) {
    assert.equal(isTagOnlyDrawBackend(resolveDrawModel(key)!.backendId), false, `${key} 不应再是纯 tag 底模`);
  }
  // 结构不变：DrawModelSpec 仍只有 key / backendId / file / label 四字段
  for (const spec of DRAW_MODELS.values()) {
    assert.deepEqual(Object.keys(spec).sort(), ["backendId", "file", "key", "label"], `${spec.key} 字段集合不得变化`);
  }

  const { buildAnimaCatalogVars } = await import("../src/tools/draw/local-llm.ts");
  const { buildFullDrawCatalogVars } = await import("../src/tools/draw/cloud-drawer.ts");
  for (const modelsText of [buildAnimaCatalogVars().models, buildFullDrawCatalogVars().models]) {
    const lines = modelsText.split("\n");
    const lineOf = (key: string) => lines.find((l) => l.startsWith(`- ${key}（`)) ?? "";
    assert.match(lineOf("oneObsessionAnima_v30"), /纯 Danbooru tag/, "oneObsessionAnima_v30 应标注「纯 Danbooru tag」");
    for (const key of ["DeltaMix 3.8B V8", "Anima DeltaMix 2.9B V8", "MiaoMiao_Anima_LH3D2.9B_1.0", "NovaAnimeAMV70", "HoocH_Hentai_v20", "Anima-3.8B v30e25"]) {
      assert.ok(lineOf(key), `目录缺 ${key}`);
      assert.doesNotMatch(lineOf(key), /纯 Danbooru tag/, `${key} 走「核心 tag + 英文自然语言」，不应标注纯 Danbooru tag`);
    }
    for (const key of ["oneObsessionAnima_v40", "Anima-Aesthetic v30e25"]) {
      assert.ok(lineOf(key), `目录缺 ${key}`);
      assert.doesNotMatch(lineOf(key), /纯 Danbooru tag/, `${key} 已放开自然语言，不应再标注纯 Danbooru tag`);
    }
    // 别名与原能力文案原位保留
    assert.match(lineOf("oneObsessionAnima_v30"), /^- oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；.*纯 Danbooru tag、不支持双人/);
    assert.match(lineOf("oneObsessionAnima_v40"), /^- oneObsessionAnima_v40（.*不支持双人.*支持高清/);
    assert.match(lineOf("Anima-Aesthetic v30e25"), /^- Anima-Aesthetic v30e25（.*支持双人/);
    // 不传指南时目录每个底模都是单行，没有缩进附注
    assert.equal(lines.some((l) => l.startsWith(" ")), false, "不传 drawModelGuides 时目录不得出现缩进附注行");
  }
  assert.match(buildFullDrawCatalogVars().models.split("\n").find((l) => l.startsWith("- Krea 2 Anime-tuned（"))!, /Krea2 族/);
  assert.doesNotMatch(buildFullDrawCatalogVars().models.split("\n").find((l) => l.startsWith("- Krea 2 Anime-tuned（"))!, /纯 Danbooru tag/);
});

test("底模专属指南：传入 drawModelGuides 时两份目录都把指南缩进 2 空格紧附在该底模条目正下方，其余底模保持单行", async () => {
  const { buildAnimaCatalogVars } = await import("../src/tools/draw/local-llm.ts");
  const { buildFullDrawCatalogVars } = await import("../src/tools/draw/cloud-drawer.ts");
  const guides = {
    "oneObsessionAnima_v30": "- 只写纯 tag\n- 禁自行加光影",
    "Krea 2 Anime-tuned": "- Krea 专属说明",
    "DeltaMix 3.8B V8": "   ",
  };
  for (const modelsText of [buildAnimaCatalogVars(undefined, undefined, guides).models, buildFullDrawCatalogVars(undefined, guides).models]) {
    const lines = modelsText.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("- oneObsessionAnima_v30（"));
    assert.ok(idx >= 0, "目录缺 oneObsessionAnima_v30");
    assert.equal(lines[idx + 1], "  - 只写纯 tag");
    assert.equal(lines[idx + 2], "  - 禁自行加光影");
    assert.match(lines[idx + 3]!, /^- Anima-3\.8B v30e25（/, "指南之后紧跟下一个底模条目");
    // 纯空白指南视同无指南
    const dm = lines.findIndex((l) => l.startsWith("- DeltaMix 3.8B V8（"));
    assert.match(lines[dm + 1]!, /^- /);
  }
  // Anima 目录本就不含 Krea；全底模目录里 Krea 的指南同样紧附其下
  assert.doesNotMatch(buildAnimaCatalogVars(undefined, undefined, guides).models, /Krea 专属说明/);
  const full = buildFullDrawCatalogVars(undefined, guides).models.split("\n");
  const k = full.findIndex((l) => l.startsWith("- Krea 2 Anime-tuned（"));
  assert.equal(full[k + 1], "  - Krea 专属说明");

  // 仓库真实指南（agents/draw-model-guides.md）同样紧附在 oneObsessionAnima_v30 条目下方，且只附给有指南的底模
  const prompts = loadPrompts(join(ROOT, "prompt"));
  assert.deepEqual(Object.keys(prompts.drawModelGuides), ["oneObsessionAnima_v30"]);
  for (const modelsText of [buildAnimaCatalogVars(undefined, undefined, prompts.drawModelGuides).models, buildFullDrawCatalogVars(undefined, prompts.drawModelGuides).models]) {
    const lines = modelsText.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("- oneObsessionAnima_v30（"));
    assert.match(lines[idx + 1]!, /^ {2}- 严格只写纯英文逗号分隔的 Danbooru tag/);
    assert.match(lines[idx + 2]!, /^ {2}- 禁止自行添加色彩、光照、氛围/);
    assert.match(lines[idx + 3]!, /^- Anima-3\.8B v30e25（/);
    for (const key of DRAW_MODEL_KEYS.filter((k) => k !== "oneObsessionAnima_v30")) {
      const i = lines.findIndex((l) => l.startsWith(`- ${key}（`));
      if (i < 0) continue; // Krea 不在 Anima 目录
      assert.match(lines[i + 1] ?? "", /^- |^$/, `${key} 在仓库指南里没有条目，目录应保持单行`);
    }
  }
  // 渲染纯函数：保留指南内部相对缩进，空行保持为空且不带行尾空白
  assert.deepEqual(renderDrawModelGuideLines("x", { x: "a\n\n  - 子条目  \n" }), ["  a", "", "    - 子条目"]);
  assert.deepEqual(renderDrawModelGuideLines("x", { x: " \n" }), []);
  assert.deepEqual(renderDrawModelGuideLines("x", {}), []);
  assert.deepEqual(renderDrawModelGuideLines("x"), []);
});

test("架构守卫：10 个模型与 10 个后端严格 1:1，任意两个模型不得共用同一 backendId", async () => {
  const { DRAW_BACKEND_IDS } = await import("../src/tools/draw/backends/ids.ts");
  const { DRAW_BACKENDS } = await import("../src/tools/draw/backends/registry.ts");
  assert.equal(DRAW_MODELS.size, 10, "内置底模数必须为 10");
  assert.equal(DRAW_BACKEND_IDS.length, 10, "后端 ID 数必须为 10");
  assert.equal(DRAW_BACKENDS.size, 10, "后端注册数必须为 10");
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
  assert.equal(dirNames.length, 10, `后端目录数必须为 10，实际：${dirNames.join(", ")}`);
  assert.deepEqual(
    [...dirNames].sort(),
    [
      "anima2.9b", "anima2b", "anima2b-v30", "anima2b-v30e25", "anima3.8b", "anima3.8b-v30e25",
      "hooch-2.9b", "krea2", "miaomiao-2.9b", "nova-2.9b",
    ],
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

test("主模型 draw/schema.json 收敛为三参数；全底模 model.enum 由 agents/drawer/tool.json 承载并与 DRAW_MODEL_KEYS 严格同步", () => {
  const toolSchema = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "schema.json"), "utf8")) as {
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
  };
  assert.deepEqual(Object.keys(toolSchema.parameters?.properties ?? {}).sort(), ["instruction", "ref", "reset"]);
  assert.deepEqual(toolSchema.parameters?.required, ["instruction"]);

  const drawerSchema = JSON.parse(readFileSync(join(ROOT, "agents", "drawer", "tool.json"), "utf8")) as {
    parameters?: { properties?: { model?: { enum?: unknown } } };
  };
  assert.deepEqual(drawerSchema.parameters?.properties?.model?.enum, [...DRAW_MODEL_KEYS]);
});
