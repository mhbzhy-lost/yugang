/** 内置底模注册表、一模型一独立管线（10 模型 ↔ 10 后端 1:1、后端目录零互相 import）架构守卫。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import {
  DRAW_MODELS,
  DRAW_MODEL_KEYS,
  renderDrawModelGuideLines,
  resolveDrawModel,
} from "../src/tools/draw/models.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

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
  const modelsText = buildAnimaCatalogVars().models;
  assert.match(modelsText, /DeltaMix 3\.8B V8（别名：3\.8b \/ v8；/);
  assert.match(modelsText, /oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；/);
  assert.doesNotMatch(modelsText, /Wan \+ DeltaMix 3\.8B V8/);
});

test("底模专属指南：传入 drawModelGuides 时 Anima 目录把指南缩进 2 空格紧附在该底模条目正下方，其余底模保持单行", async () => {
  const { buildAnimaCatalogVars } = await import("../src/tools/draw/local-llm.ts");
  const guides = {
    "oneObsessionAnima_v30": "- 只写纯 tag\n- 禁自行加光影",
    "Krea 2 Anime-tuned": "- Krea 专属说明",
    "DeltaMix 3.8B V8": "   ",
  };
  {
    const lines = buildAnimaCatalogVars(undefined, undefined, guides).models.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("- oneObsessionAnima_v30（"));
    assert.ok(idx >= 0, "目录缺 oneObsessionAnima_v30");
    assert.equal(lines[idx + 1], "  - 只写纯 tag");
    assert.equal(lines[idx + 2], "  - 禁自行加光影");
    assert.match(lines[idx + 3]!, /^- Anima-3\.8B v30e25（/, "指南之后紧跟下一个底模条目");
    const dm = lines.findIndex((l) => l.startsWith("- DeltaMix 3.8B V8（"));
    assert.match(lines[dm + 1]!, /^- /);
  }
  assert.doesNotMatch(buildAnimaCatalogVars(undefined, undefined, guides).models, /Krea 专属说明/);

  const prompts = loadPrompts(join(ROOT, "prompt"));
  {
    const lines = buildAnimaCatalogVars(undefined, undefined, prompts.drawModelGuides).models.split("\n");
    // 传入 defaultBackendId="anima3.8b-q35" 时，defaultModel 与「当前默认」标记随热配置切换
    const q35Vars = buildAnimaCatalogVars(undefined, undefined, prompts.drawModelGuides, "anima3.8b-q35");
    assert.equal(q35Vars.defaultModel, "DeltaMix 3.8B Q35 V6");
    assert.match(q35Vars.models, /^- DeltaMix 3\.8B Q35 V6（[^）]*当前默认）/m);
    assert.doesNotMatch(q35Vars.models, /^- DeltaMix 3\.8B V8（[^）]*当前默认）/m);
    const guided = new Set(["oneObsessionAnima_v30", "DeltaMix 3.8B Q35 V6", "DeltaMix 3.8B V8"]);
    for (const key of DRAW_MODEL_KEYS.filter((k) => !guided.has(k))) {
      const i = lines.findIndex((l) => l.startsWith(`- ${key}（`));
      if (i < 0) continue;
      assert.match(lines[i + 1] ?? "", /^- |^$/, `${key} 在仓库指南里没有条目，目录应保持单行`);
    }
  }
  // 渲染纯函数：保留指南内部相对缩进，空行保持为空且不带行尾空白
  assert.deepEqual(renderDrawModelGuideLines("x", { x: "a\n\n  - 子条目  \n" }), ["  a", "", "    - 子条目"]);
  assert.deepEqual(renderDrawModelGuideLines("x", { x: " \n" }), []);
  assert.deepEqual(renderDrawModelGuideLines("x", {}), []);
  assert.deepEqual(renderDrawModelGuideLines("x"), []);
});

test("架构守卫：模型与后端严格 1:1，任意两个模型不得共用同一 backendId", async () => {
  const { DRAW_BACKEND_IDS } = await import("../src/tools/draw/backends/ids.ts");
  const { DRAW_BACKENDS } = await import("../src/tools/draw/backends/registry.ts");
  assert.equal(DRAW_MODELS.size, DRAW_BACKEND_IDS.length, "内置底模数必须与后端 ID 数 1:1");
  assert.equal(DRAW_BACKENDS.size, DRAW_BACKEND_IDS.length, "后端注册数必须与后端 ID 数 1:1");
  const modelBackendIds = new Set([...DRAW_MODELS.values()].map((spec) => spec.backendId));
  for (const backendId of modelBackendIds) {
    assert.ok((DRAW_BACKEND_IDS as readonly string[]).includes(backendId), `模型 backendId ${backendId} 不在 DRAW_BACKEND_IDS 中`);
  }
  assert.equal(modelBackendIds.size, DRAW_BACKEND_IDS.length, "每个后端都必须至少对应 1 个模型");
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

test("agents/draw/tools.json 的 draw.parameters 与 src/tools/draw/schema.json 严格同形", () => {
  const toolSchema = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "schema.json"), "utf8")) as {
    parameters?: unknown;
  };
  const drawTools = JSON.parse(readFileSync(join(ROOT, "agents", "draw", "tools.json"), "utf8")) as {
    tools: Array<{ name: string; parameters?: unknown }>;
  };
  const drawTool = drawTools.tools.find((t) => t.name === "draw");
  assert.ok(drawTool, "agents/draw/tools.json 必须声明 draw");
  assert.deepEqual(drawTool.parameters, toolSchema.parameters, "agents/draw/tools.json 的 draw.parameters 必须与 src/tools/draw/schema.json 严格一致");
});
