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
} from "../src/tools/draw/models.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 按模型文件反查默认底模（等价于已退役的 resolveDrawModelByFile）：按注册顺序先到先得。 */
const resolveDrawModelByFile = (file: string) => {
  const trimmed = file.trim();
  if (!trimmed) return undefined;
  return [...DRAW_MODELS.values()].find((spec) => spec.file === trimmed);
};

test("内置 14 个底模全部可解析且精确映射到各自专属后端与模型文件", () => {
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
    "Glossline_Anima_3.8B",
    "NovaReOrangeAMV10",
    "DeltaMix 3.8B Q35 V6",
    "Wan + DeltaMix 3.8B V8",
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
  assert.deepEqual(resolveDrawModel("Wan + DeltaMix 3.8B V8"), {
    key: "Wan + DeltaMix 3.8B V8",
    backendId: "anima3.8b-wan",
    file: "DeltaMix 3.8B V8.safetensors",
    label: "Wan + DeltaMix 3.8B V8",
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
  const modelsText = buildAnimaCatalogVars().models;
  assert.match(modelsText, /DeltaMix 3\.8B V8（别名：3\.8b \/ v8；/);
  assert.match(modelsText, /oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；/);
  assert.doesNotMatch(modelsText, /Wan \+ DeltaMix 3\.8B V8/);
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
  const modelsText = buildAnimaCatalogVars().models;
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
  assert.match(lineOf("oneObsessionAnima_v30"), /^- oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；.*纯 Danbooru tag、不支持双人/);
  assert.match(lineOf("oneObsessionAnima_v40"), /^- oneObsessionAnima_v40（.*不支持双人.*支持高清/);
  assert.match(lineOf("Anima-Aesthetic v30e25"), /^- Anima-Aesthetic v30e25（.*支持双人/);
  assert.equal(lines.some((l) => l.startsWith(" ")), false, "不传 drawModelGuides 时目录不得出现缩进附注行");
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
  assert.deepEqual(Object.keys(prompts.drawModelGuides), ["oneObsessionAnima_v30", "DeltaMix 3.8B Q35 V6", "DeltaMix 3.8B V8"]);
  {
    const lines = buildAnimaCatalogVars(undefined, undefined, prompts.drawModelGuides).models.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("- oneObsessionAnima_v30（"));
    assert.match(lines[idx + 1]!, /^ {2}- 严格只写纯英文逗号分隔的 Danbooru tag/);
    assert.match(lines[idx + 2]!, /^ {2}- 禁止自行添加色彩、光照、氛围/);
    assert.match(lines[idx + 3]!, /^- Anima-3\.8B v30e25（/);
    const q35Idx = lines.findIndex((l) => l.startsWith("- DeltaMix 3.8B Q35 V6（"));
    assert.ok(q35Idx >= 0, "目录应包含 DeltaMix 3.8B Q35 V6");
    assert.match(lines[q35Idx + 1]!, /^ {2}- 必须用「核心短 tag, Description: 英文自然语言完整句子」混写/);
    assert.match(lines[q35Idx + 2]!, /^ {2}- 复杂构图与多人场景/);
    assert.match(lines[q35Idx + 3]!, /^ {2}- 避免 `\(tag:1\.3\)`/);
    // 第 4 条：SFW / NSFW 的 description 写法约束（纯空间白描 + 严禁光影 / 肤质文学描写）
    assert.match(lines[q35Idx + 4]!, /^ {2}- \*\*SFW 与 NSFW 的 `description` 写法\*\*.*35–60 词/);
    assert.doesNotMatch(lines[q35Idx + 4]!, /nsfw: true|flat colors, masterpiece, absurdres/);
    const v8Idx = lines.findIndex((l) => l.startsWith("- DeltaMix 3.8B V8（"));
    assert.ok(v8Idx >= 0, "目录应包含 DeltaMix 3.8B V8");
    assert.match(lines[v8Idx + 1]!, /^ {2}- \*\*核心要素全部进 `prompt`/);
    assert.match(lines[v8Idx + 2]!, /^ {2}- \*\*防道具克隆与明确道具状态\*\*/);
    assert.match(lines[v8Idx + 3]!, /^ {2}- \*\*正向状态与避乱码招牌\*\*/);
    assert.match(lines[v8Idx + 4]!, /^ {2}- \*\*多人零代词与主客清晰\*\*/);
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
  assert.equal(dirNames.length, 14, `后端目录数必须为 14，实际：${dirNames.join(", ")}`);
  assert.deepEqual(
    [...dirNames].sort(),
    [
      "anima2.9b", "anima2b", "anima2b-v30", "anima2b-v30e25", "anima3.8b", "anima3.8b-q35", "anima3.8b-v30e25",
      "anima3.8b-wan", "glossline-3.8b", "hooch-2.9b", "krea2", "miaomiao-2.9b", "nova-2.9b", "nova-reorange-2.9b",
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

test("主模型 draw/schema.json 收敛为 12 参数（双轨 + 可选 description 自然语言区 + 角色卡 + 无卡角色 LoRA 兜底 + reset，无 model / style / nsfw）；agents/draw/tools.json 的 draw 与之一致", () => {
  const toolSchema = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "schema.json"), "utf8")) as {
    parameters?: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  };
  const expected = ["character", "characters", "clothes", "description", "fast", "hd", "layout_prompt", "prompt", "ratio", "ref", "reset", "shoes"];
  assert.deepEqual(Object.keys(toolSchema.parameters?.properties ?? {}).sort(), expected);
  // layout_prompt 只在默认 Wan 双轨底模下必填（非 Wan drawMainBackend 允许单轨），由内核按底模强校验，Schema 只钉 prompt
  assert.deepEqual(toolSchema.parameters?.required, ["prompt"]);
  assert.equal(toolSchema.parameters?.additionalProperties, false);
  // description 紧跟 prompt：可选的英文自然语言画面描述区（双槽第二槽），不进 required
  assert.deepEqual(Object.keys(toolSchema.parameters?.properties ?? {}), [
    "layout_prompt", "prompt", "description", "ratio", "ref", "hd", "fast", "characters", "character", "clothes", "shoes", "reset",
  ]);
  // nsfw 开关已彻底回撤（Q35 不再分 SFW / NSFW 动态双模式），schema 不得再暴露
  assert.equal(Object.hasOwn(toolSchema.parameters?.properties ?? {}, "nsfw"), false);
  assert.equal((toolSchema.parameters?.properties?.description as { type?: string }).type, "string");
  assert.match(String((toolSchema.parameters?.properties?.description as { description?: string }).description), /Q35 V6 自动加 ", Description: "/);
  // 绝不暴露 model / style：底模由热配置 drawMainBackend 决定，画师不得覆盖
  for (const banned of ["model", "style", "layout", "framing", "spacing", "placement"]) {
    assert.ok(!(banned in (toolSchema.parameters?.properties ?? {})), `draw schema 不得暴露 ${banned}`);
  }

  // agents/draw/tools.json：7 个工具（前置 tags / look / search + 4 条生图通道），draw 的参数与 schema.json 逐键一致
  const drawTools = JSON.parse(readFileSync(join(ROOT, "agents", "draw", "tools.json"), "utf8")) as {
    tools: Array<{ name: string; parameters?: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean } }>;
  };
  assert.deepEqual(drawTools.tools.map((t) => t.name), ["tags", "look", "search", "draw", "qwen_draw", "draw_remote", "wan_gif"]);
  const drawTool = drawTools.tools.find((t) => t.name === "draw");
  assert.ok(drawTool, "agents/draw/tools.json 必须声明 draw");
  assert.deepEqual(Object.keys(drawTool.parameters?.properties ?? {}).sort(), expected);
  assert.deepEqual(drawTool.parameters?.required, ["prompt"]);
  assert.equal(drawTool.parameters?.additionalProperties, false);
  assert.deepEqual(drawTool.parameters, toolSchema.parameters, "agents/draw/tools.json 的 draw.parameters 必须与 src/tools/draw/schema.json 逐字一致");
  // 本地 /draw 的 agents/local-draw/tool.json 同样不得再暴露 nsfw
  const localDrawSchema = JSON.parse(readFileSync(join(ROOT, "agents", "local-draw", "tool.json"), "utf8")) as {
    parameters?: { properties?: Record<string, { type?: string }>; required?: string[] };
  };
  assert.equal(localDrawSchema.parameters?.properties?.nsfw, undefined);
  const look = drawTools.tools.find((t) => t.name === "look");
  assert.deepEqual(Object.keys(look?.parameters?.properties ?? {}).sort(), ["question", "ref"]);
  assert.deepEqual(look?.parameters?.required, ["ref"]);
  const search = drawTools.tools.find((t) => t.name === "search");
  assert.deepEqual(Object.keys(search?.parameters?.properties ?? {}).sort(), ["query", "scope"]);
  assert.deepEqual(search?.parameters?.required, ["query"]);
});
