/** 新增独立本地画图后端测试：glossline-3.8b（Glossline Anima 3.8B，作者 UncleBucky 推荐采样契约）与 nova-reorange-2.9b（Nova ReOrange AM v1.0，与 nova-2.9b 拓扑同构）。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph } from "../src/tools/draw/engine.ts";
import {
  FBCACHE_GLOSSLINE_PROFILES,
  glossline38bBackend,
  validateGlossline38bAccelInvariants,
  validateGlossline38bTemplates,
  validateGlosslineSamplerContract,
  type Glossline38bTemplates,
} from "../src/tools/draw/backends/glossline-3.8b/index.ts";
import {
  novaReorange29bBackend,
  validateNovaReorange29bTemplates,
  type Templates as NovaReorangeTemplates,
} from "../src/tools/draw/backends/nova-reorange-2.9b/index.ts";
import { nova29bBackend } from "../src/tools/draw/backends/nova-2.9b/index.ts";
import { CONFIGURABLE_DRAW_BACKEND_IDS, DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import { assertDrawBackendRegistered } from "./helpers/draw-backend-conformance.ts";
import { DRAW_MODEL_KEYS, DRAW_MODELS, resolveDrawModel } from "../src/tools/draw/models.ts";
import type { DrawBuildRequest } from "../src/tools/draw/backends/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BACKENDS_DIR = join(ROOT, "src", "tools", "draw", "backends");
const SIX_FILES = ["single-fast.json", "single.json", "single-hd.json", "multi-fast.json", "multi.json", "multi-hd.json"] as const;

const GLOSSLINE_UNET = "Glossline_Anima_3.8B.safetensors";
const REORANGE_UNET = "NovaReOrangeAMV10.safetensors";
const POSITIVE_TEMPLATE = "{{PROMPT}}, score_9, score_7, very aesthetic, absurdres, newest";
const NEGATIVE_BASELINE = "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands, pubic hair, old, early";
const SAMPLER_CLASSES: ReadonlySet<string> = new Set(["KSampler", "RSMultiCharacterSampler", "FaceDetailer"]);

const ROLE = { inject: "claude_girl, orange hair", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 1.0 } };
const STYLE = { file: "HSR Anima.safetensors", weight: 0.7 };
const REF_INPUT = `yugang-ref-${"a".repeat(36)}.png`;

function loadJson(id: string, file: string): Graph {
  return JSON.parse(readFileSync(join(BACKENDS_DIR, id, file), "utf8")) as Graph;
}

function brokenLinks(g: Graph): string[] {
  const out: string[] = [];
  for (const [id, node] of Object.entries(g)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) out.push(`${id}.${key} -> ${value[0]}`);
    }
  }
  return out;
}

function samplerNodes(g: Graph): Array<[string, Graph[string]]> {
  return Object.entries(g).filter(([, node]) => SAMPLER_CLASSES.has(node.class_type));
}

/**
 * Stage 1 采样器按节点 7 的 class_type 精确选择：single-fast / ref=7 KSampler；single / single-hd=11 KSampler；multi*=11 RSMultiCharacterSampler
 *（节点 7 在 single 系是 CLIPTextEncode；ref 模式 Stage 1 的 denoise 是 refStrength，不能按 denoise===1 判定）。
 */
function stage1Of(g: Graph): Graph[string] {
  const node = g["7"]?.class_type === "KSampler" ? g["7"] : g["11"];
  assert.ok(
    node && (node.class_type === "KSampler" || node.class_type === "RSMultiCharacterSampler"),
    "Stage 1 采样器缺失",
  );
  return node;
}

/** Stage 2a 采样器：single-fast=72；single / single-hd / multi*=27。 */
function stage2aOf(g: Graph): Graph[string] {
  const node = g["72"] ?? g["27"];
  assert.ok(node && node.class_type === "KSampler", "Stage 2a 采样器缺失");
  return node;
}

function maskUnetAndSeed(g: Graph): Graph {
  const out = structuredClone(g);
  for (const node of Object.values(out)) {
    for (const key of Object.keys(node.inputs)) {
      if (key === "unet_name" || key === "seed") (node.inputs as Record<string, unknown>)[key] = "<x>";
    }
  }
  return out;
}

test("登记：glossline-3.8b 与 nova-reorange-2.9b 进入 DRAW_BACKEND_IDS / CONFIGURABLE / registry / DRAW_MODELS，后端与模型严格 1:1", () => {
  assert.equal(DRAW_BACKENDS.size, DRAW_BACKEND_IDS.length, "registry 注册数必须与 DRAW_BACKEND_IDS 一一对应");
  assert.equal(DRAW_MODEL_KEYS.length, DRAW_BACKEND_IDS.length, "模型 key 数必须与后端 1:1");
  assert.equal(DRAW_MODELS.size, DRAW_BACKEND_IDS.length, "模型注册数必须与后端 1:1");
  for (const id of ["glossline-3.8b", "nova-reorange-2.9b"] as const) {
    assertDrawBackendRegistered({ id, configurable: true });
    assert.ok(DRAW_BACKENDS.has(id), `${id} 必须注册`);
  }
  assert.equal(DRAW_BACKENDS.get("glossline-3.8b"), glossline38bBackend);
  assert.equal(DRAW_BACKENDS.get("nova-reorange-2.9b"), novaReorange29bBackend);
  assert.deepEqual(resolveDrawModel("Glossline_Anima_3.8B"), {
    key: "Glossline_Anima_3.8B", backendId: "glossline-3.8b", file: GLOSSLINE_UNET, label: "Glossline Anima 3.8B",
  });
  assert.deepEqual(resolveDrawModel("NovaReOrangeAMV10"), {
    key: "NovaReOrangeAMV10", backendId: "nova-reorange-2.9b", file: REORANGE_UNET, label: "Nova ReOrange AM v1.0 (2.9B)",
  });
  // 既有 nova-2.9b 与其它后端保持不动
  assert.equal(nova29bBackend.id, "nova-2.9b");
  assert.equal(nova29bBackend.defaultModelFile, "NovaAnimeAMV70.safetensors");
  assert.equal(DRAW_BACKENDS.get("nova-2.9b"), nova29bBackend);
  assert.equal(DRAW_BACKEND_IDS.includes("anima3.8b-wan"), true);
  assert.equal(CONFIGURABLE_DRAW_BACKEND_IDS.includes("anima3.8b-wan"), false);
  glossline38bBackend.validateStartup();
  novaReorange29bBackend.validateStartup();
});

test("glossline-3.8b：目录恰好 6 份显式 JSON，作者采样契约定格在 JSON（er_sde/beta、Stage 1 32|24 步 cfg 4.0、Stage 2a 18 步 cfg 3.0、multi 低幅 0.12、FaceDetailer ≤0.38）", () => {
  assert.deepEqual(
    readdirSync(join(BACKENDS_DIR, "glossline-3.8b")).filter((f) => f.endsWith(".json")).sort(),
    [...SIX_FILES].sort(),
  );
  const expectUpscale: Record<string, readonly [string, number, number | undefined]> = {
    "single-fast.json": ["92", 0.35, undefined],
    "single.json": ["23", 0.35, undefined],
    "single-hd.json": ["23", 0.35, 0.375],
    "multi-fast.json": ["23", 0.30, undefined],
    "multi.json": ["23", 0.35, undefined],
    "multi-hd.json": ["23", 0.35, 0.375],
  };
  for (const file of SIX_FILES) {
    const g = loadJson("glossline-3.8b", file);
    const isFast = file.endsWith("-fast.json");
    const isHd = file.endsWith("-hd.json");
    const isMulti = file.startsWith("multi");

    assert.equal(g["1"]?.class_type, "UNETLoader", `${file} 节点 1`);
    assert.equal(g["1"]?.inputs.unet_name, GLOSSLINE_UNET, `${file} UNET`);
    assert.equal(g["1"]?.inputs.weight_dtype, "default", `${file} 必须 BF16`);
    assert.equal(g["2"]?.class_type, "CLIPLoader");
    assert.equal(g["2"]?.inputs.clip_name, "qwen_3_06b_base.safetensors");
    assert.equal(g["2"]?.inputs.type, "stable_diffusion");
    assert.equal(g["3"]?.class_type, "VAELoader");
    assert.equal(g["3"]?.inputs.vae_name, "qwen_image_vae.safetensors");

    // 901 PatchSageAttention(sage) 全档必过且唯一消费 UNET；902 AnimaFirstBlockCache 仅 single-fast / single / multi-fast
    assert.equal(g["901"]?.class_type, "PatchSageAttention", `${file} 901`);
    assert.equal(g["901"]?.inputs.backend, "sage");
    assert.deepEqual(g["901"]?.inputs.model, ["1", 0]);
    const expectCache: "fast" | "single" | undefined = file === "single.json" ? "single" : isFast ? "fast" : undefined;
    assert.equal(g["902"] !== undefined, expectCache !== undefined, `${file} 902 错位`);
    if (expectCache !== undefined) {
      for (const [k, v] of Object.entries(FBCACHE_GLOSSLINE_PROFILES[expectCache])) {
        assert.equal(g["902"]?.inputs[k], v, `${file} 902.${k} 必须锁死 ${expectCache} 档`);
      }
      assert.deepEqual(g["902"]?.inputs.model, ["901", 0]);
    }
    // 与 anima3.8b-v30e25 完全相同的两档参数
    assert.deepEqual(FBCACHE_GLOSSLINE_PROFILES.fast, { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 });
    assert.deepEqual(FBCACHE_GLOSSLINE_PROFILES.single, { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 });
    for (const node of Object.values(g)) {
      assert.notEqual(node.class_type, "ModelSamplingAuraFlow", `${file} 不得残留 ModelSamplingAuraFlow`);
      assert.notEqual(node.class_type, "LoraLoader", `${file} 0-LoRA 基线`);
      assert.notEqual(node.class_type, "AnimaLoRARemapTagLoader", `${file} 0-LoRA 基线`);
    }

    // 全部采样节点 er_sde / beta
    for (const [id, node] of samplerNodes(g)) {
      assert.equal(node.inputs.sampler_name, "er_sde", `${file} ${id} sampler`);
      assert.equal(node.inputs.scheduler, "beta", `${file} ${id} scheduler`);
    }
    // Stage 1：fast 24 步 / 其余 32 步，cfg 4.0，denoise 1
    const stage1 = stage1Of(g);
    assert.equal(stage1.inputs.steps, isFast ? 24 : 32, `${file} Stage 1 steps`);
    assert.equal(stage1.inputs.cfg, 4.0, `${file} Stage 1 cfg`);
    if (stage1.class_type === "KSampler") assert.equal(stage1.inputs.denoise, 1, `${file} Stage 1 denoise`);
    // Stage 2a：18 步 / cfg 3.0 / denoise 0.30（multi 低幅轻精修 0.12）
    const stage2a = stage2aOf(g);
    assert.equal(stage2a.inputs.steps, 18, `${file} Stage 2a steps`);
    assert.equal(stage2a.inputs.cfg, 3.0, `${file} Stage 2a cfg`);
    assert.equal(stage2a.inputs.denoise, isMulti ? 0.12 : 0.30, `${file} Stage 2a denoise`);
    assert.ok(Number(stage2a.inputs.denoise) <= 0.4, `${file} Stage 2a denoise 超 0.40 红线`);
    assert.equal(stage2a.inputs.model?.[0], expectCache ? "902" : "901", `${file} Stage 2a 必须消费加速链尾`);
    // 4x-AnimeSharp 精修：1.4×（scale_by 0.35；fast 双人档 0.30，HD 尾段 0.375）
    const [scaleId, scaleBy, hdScaleBy] = expectUpscale[file]!;
    const scaleNode = g[scaleId];
    assert.equal(scaleNode?.class_type, "ImageScaleBy");
    assert.equal(scaleNode?.inputs.upscale_method, "lanczos");
    assert.equal(scaleNode?.inputs.scale_by, scaleBy, `${file} ${scaleId} scale_by`);
    const upNode = g[String(scaleNode?.inputs.image?.[0])];
    assert.equal(upNode?.class_type, "ImageUpscaleWithModel");
    assert.equal(g[String(upNode?.inputs.upscale_model?.[0])]?.inputs.model_name, "4x-AnimeSharp.safetensors", `${file} 精修必须用 4x-AnimeSharp`);
    // HD 节点仅 -hd 档
    assert.equal(g["95"] !== undefined, isHd, `${file} 95 错位`);
    assert.equal(g["96"] !== undefined, isHd, `${file} 96 错位`);
    assert.equal(g["97"] !== undefined, isHd, `${file} 97 错位`);
    if (hdScaleBy !== undefined) assert.equal(g["97"]?.inputs.scale_by, hdScaleBy);
    // HaDeS 101 仅 single 三档，multi 不启用
    assert.equal(g["101"] !== undefined, !isMulti, `${file} 101 错位`);
    // FaceDetailer：仅 single / single-hd（远景小脸条件式），multi 不启用
    if (file === "single.json" || file === "single-hd.json") {
      assert.equal(g["213"]?.class_type, "FaceDetailer", `${file} 缺 FaceDetailer`);
      assert.ok(Number(g["213"]?.inputs.denoise) <= 0.38, `${file} FaceDetailer denoise 超 0.38 红线`);
      assert.equal(g["213"]?.inputs.steps, 18);
      assert.equal(g["213"]?.inputs.cfg, 3.0);
      assert.equal(g["213"]?.inputs.sampler_name, "er_sde");
      assert.equal(g["213"]?.inputs.scheduler, "beta");
      assert.equal(g["212"]?.inputs.text, "detailed eyes, detailed face, {{PROMPT}}");
    } else {
      assert.equal(g["213"], undefined, `${file} 不得含 FaceDetailer`);
    }
    // 正向后缀模板与负向基线（作者明确禁止 shiny skin）
    const positives = file === "single-fast.json"
      ? [g["4"]?.inputs.text, g["71"]?.inputs.text]
      : isMulti
        ? [g["11"]?.inputs.prompt, g["25"]?.inputs.text]
        : [g["7"]?.inputs.text, g["25"]?.inputs.text];
    for (const p of positives) assert.equal(p, POSITIVE_TEMPLATE, `${file} 正向模板`);
    const negatives = file === "single-fast.json"
      ? [g["5"]?.inputs.text]
      : isMulti
        ? [g["11"]?.inputs.negative_prompt, g["26"]?.inputs.text]
        : [g["8"]?.inputs.text, g["26"]?.inputs.text];
    for (const n of negatives) {
      assert.equal(n, NEGATIVE_BASELINE, `${file} 负向基线`);
      assert.doesNotMatch(String(n), /shiny skin/i, `${file} Glossline 作者禁止负向含 shiny skin`);
    }

    assert.deepEqual(brokenLinks(g), [], `${file} 断链`);
    validateGlossline38bAccelInvariants(g);
    validateGlosslineSamplerContract(file, g);
  }
});

test("glossline-3.8b：运行时 single / fast / hd / ref / multi 全模式无断链、无 {{PROMPT}} 泄漏，902 按档位挂载，作者步数与采样器正确", () => {
  const [width, height] = glossline38bBackend.ratioSizes["3:4"];
  const base = { prompt: "1girl, solo, smile", width, height } as const;
  const twoParts = [{ text: "left girl" }, { text: "right girl" }];
  const cases: ReadonlyArray<{ readonly req: Partial<DrawBuildRequest>; readonly cache: "fast" | "single" | undefined; readonly steps: number }> = [
    { req: { mode: "single", fast: false, hd: false }, cache: "single", steps: 32 },
    { req: { mode: "single", fast: false, hd: true }, cache: undefined, steps: 32 },
    { req: { mode: "fast", fast: true, hd: false }, cache: "fast", steps: 24 },
    { req: { mode: "ref", fast: false, hd: false, refInputName: REF_INPUT }, cache: undefined, steps: 32 },
    { req: { mode: "ref", fast: true, hd: false, refInputName: REF_INPUT }, cache: "fast", steps: 24 },
    { req: { mode: "multi", fast: false, hd: false, parts: twoParts }, cache: undefined, steps: 32 },
    { req: { mode: "multi", fast: false, hd: true, parts: twoParts }, cache: undefined, steps: 32 },
    { req: { mode: "multi", fast: true, hd: false, parts: twoParts }, cache: "fast", steps: 24 },
  ];
  for (const { req, cache, steps } of cases) {
    const built = glossline38bBackend.buildGraph({ ...base, ...req } as DrawBuildRequest);
    const g = built.graph;
    const label = `${req.mode}(fast=${req.fast},hd=${req.hd})`;
    assert.deepEqual(brokenLinks(g), [], `${label} 断链`);
    assert.equal(g["1"]?.inputs.unet_name, GLOSSLINE_UNET, `${label} UNET`);
    assert.equal(g["901"]?.class_type, "PatchSageAttention", `${label} 901`);
    const node902 = g["902"];
    if (cache === undefined) {
      assert.equal(node902, undefined, `${label} 不得挂 902`);
    } else {
      assert.ok(node902, `${label} 必须挂 902`);
      for (const [k, v] of Object.entries(FBCACHE_GLOSSLINE_PROFILES[cache])) assert.equal(node902.inputs[k], v, `${label} 902.${k}`);
    }
    const stage1 = stage1Of(g);
    assert.equal(stage1.inputs.steps, steps, `${label} Stage 1 steps`);
    assert.equal(stage1.inputs.cfg, 4.0, `${label} Stage 1 cfg`);
    assert.equal(stage1.inputs.sampler_name, "er_sde", `${label} Stage 1 sampler`);
    assert.equal(stage1.inputs.scheduler, "beta", `${label} Stage 1 scheduler`);
    for (const [, node] of samplerNodes(g)) {
      assert.equal(node.inputs.sampler_name, "er_sde", `${label} sampler`);
      assert.equal(node.inputs.scheduler, "beta", `${label} scheduler`);
    }
    const stage2a = stage2aOf(g);
    assert.equal(stage2a.inputs.steps, 18, `${label} Stage 2a steps`);
    assert.equal(stage2a.inputs.cfg, 3.0, `${label} Stage 2a cfg`);
    assert.equal(stage2a.inputs.denoise, req.mode === "multi" ? 0.12 : 0.30, `${label} Stage 2a denoise`);
    assert.equal(g["213"] !== undefined, req.mode === "single", `${label} FaceDetailer 仅 single`);
    for (const node of Object.values(g)) {
      for (const value of Object.values(node.inputs)) {
        if (typeof value === "string") assert.ok(!value.includes("{{PROMPT}}"), `${label} 泄漏 {{PROMPT}}: ${value}`);
      }
    }
    validateGlossline38bAccelInvariants(g);
    validateGlosslineSamplerContract(label, g);
  }

  // single：作者正向后缀与负向基线精确渲染；FaceDetailer 与 Stage 2a 同为 er_sde/beta/18 步/cfg 3.0
  const single = glossline38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: false }).graph;
  assert.equal(single["7"]?.inputs.text, "1girl, solo, smile, score_9, score_7, very aesthetic, absurdres, newest");
  assert.equal(single["25"]?.inputs.text, single["7"]?.inputs.text);
  assert.equal(single["8"]?.inputs.text, NEGATIVE_BASELINE);
  assert.equal(single["26"]?.inputs.text, NEGATIVE_BASELINE);
  assert.equal(single["11"]?.inputs.steps, 32);
  assert.deepEqual(
    { ...single["27"]?.inputs },
    { ...single["27"]?.inputs, steps: 18, cfg: 3.0, denoise: 0.30, sampler_name: "er_sde", scheduler: "beta" },
  );
  assert.deepEqual(
    { ...single["213"]?.inputs },
    { ...single["213"]?.inputs, steps: 18, cfg: 3.0, denoise: 0.34, sampler_name: "er_sde", scheduler: "beta" },
  );

  // fast：作者 fast 档 24 步 + 902 fast 均衡档
  const fast = glossline38bBackend.buildGraph({ ...base, mode: "fast", fast: true, hd: false }).graph;
  assert.equal(fast["7"]?.inputs.steps, 24);
  assert.equal(fast["4"]?.inputs.text, "1girl, solo, smile, score_9, score_7, very aesthetic, absurdres, newest");
  assert.equal(fast["5"]?.inputs.text, NEGATIVE_BASELINE);
  assert.equal(fast["72"]?.inputs.steps, 18);

  // multi：Stage 1 common 与 Stage 2 正向后缀正确、低幅 0.12、无 FaceDetailer / HaDeS
  const multi = glossline38bBackend.buildGraph({ ...base, mode: "multi", fast: false, hd: false, parts: [{ text: "left girl" }, { text: "right girl" }] }).graph;
  assert.ok(String(multi["11"]?.inputs.prompt).endsWith("score_9, score_7, very aesthetic, absurdres, newest"));
  assert.equal(multi["11"]?.inputs.negative_prompt, NEGATIVE_BASELINE);
  assert.equal(multi["26"]?.inputs.text, NEGATIVE_BASELINE);
  assert.equal(multi["27"]?.inputs.denoise, 0.12);
  assert.equal(multi["213"], undefined);
  assert.equal(multi["101"], undefined);
  // Stage 1 RS 采样器直连未挂 901/902 的基础模型，Stage 2a 才经 PatchSageAttention
  assert.deepEqual(multi["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(multi["27"]?.inputs.model, ["901", 0]);
  validateGlossline38bAccelInvariants(multi);
  const multiRsSage = structuredClone(multi);
  multiRsSage["11"]!.inputs.model = ["901", 0];
  assert.throws(() => validateGlossline38bAccelInvariants(multiRsSage), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);

  // LoRA 链：style 88 → role 4 均为 remap，挂在加速链尾且不绕过 901；所有采样消费者改接链尾
  const lora = glossline38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: false, role: ROLE, style: STYLE }).graph;
  assert.equal(lora["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(lora["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(lora["88"]?.inputs.model, ["902", 0]);
  assert.deepEqual(lora["4"]?.inputs.model, ["88", 0]);
  assert.deepEqual(lora["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(lora["11"]?.inputs.model, ["101", 0]);
  assert.deepEqual(lora["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(lora["213"]?.inputs.model, ["4", 0]);
  assert.equal(lora["7"]?.inputs.clip?.[0], "4");
  assert.deepEqual(brokenLinks(lora), []);
  validateGlossline38bAccelInvariants(lora);
  assert.ok(String(lora["7"]?.inputs.text).includes("claude_girl, orange hair"));

  // modelFile 覆盖不污染模板
  const override = glossline38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: false, modelFile: "custom_glossline.safetensors" }).graph;
  assert.equal(override["1"]?.inputs.unet_name, "custom_glossline.safetensors");
  assert.equal(loadJson("glossline-3.8b", "single.json")["1"]?.inputs.unet_name, GLOSSLINE_UNET);
});

test("glossline-3.8b：validateGlossline38bTemplates / Accel / Sampler 纯函数自检拒绝篡改（错 unet、非 fast 档挂 902、绕过 901、normal 调度、负向含 shiny skin）", () => {
  validateGlossline38bTemplates();
  const mk = (): Glossline38bTemplates => ({
    singleFast: loadJson("glossline-3.8b", "single-fast.json"),
    single: loadJson("glossline-3.8b", "single.json"),
    singleHd: loadJson("glossline-3.8b", "single-hd.json"),
    multiFast: loadJson("glossline-3.8b", "multi-fast.json"),
    multi: loadJson("glossline-3.8b", "multi.json"),
    multiHd: loadJson("glossline-3.8b", "multi-hd.json"),
  });
  validateGlossline38bTemplates(mk(), GLOSSLINE_UNET);
  assert.throws(() => validateGlossline38bTemplates(mk(), "Anima-3.8B-v1.1-v30e25.safetensors"), /unet/);
  assert.throws(() => validateGlossline38bTemplates(mk(), "Glossline_Anima_3.8B.safetensorsx"), /unet/);

  const withCacheOnMulti = mk();
  withCacheOnMulti.multi["902"] = structuredClone(withCacheOnMulti.multiFast["902"]!);
  assert.throws(() => validateGlossline38bTemplates(withCacheOnMulti), /must not have 902/);
  const withCacheOnHd = mk();
  withCacheOnHd.singleHd["902"] = structuredClone(withCacheOnHd.multiFast["902"]!);
  assert.throws(() => validateGlossline38bTemplates(withCacheOnHd), /must not have 902/);
  const withCacheOnMultiHd = mk();
  withCacheOnMultiHd.multiHd["902"] = structuredClone(withCacheOnMultiHd.multiFast["902"]!);
  assert.throws(() => validateGlossline38bTemplates(withCacheOnMultiHd), /must not have 902/);

  const bypass = mk();
  bypass.singleFast["7"]!.inputs.model = ["1", 0];
  assert.throws(() => validateGlossline38bTemplates(bypass), /bypasses PatchSageAttention/);
  const noSage = mk();
  delete noSage.single["901"];
  assert.throws(() => validateGlossline38bTemplates(noSage), /PatchSageAttention/);
  const aura = mk();
  aura.single["999"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: ["901", 0], shift: 3.5 } };
  assert.throws(() => validateGlossline38bTemplates(aura), /ModelSamplingAuraFlow must be removed/);

  const normalSchedule = mk();
  normalSchedule.single["11"]!.inputs.scheduler = "normal";
  assert.throws(() => validateGlossline38bTemplates(normalSchedule), /er_sde \/ beta/);
  const wrongSampler = mk();
  wrongSampler.multi["27"]!.inputs.sampler_name = "euler";
  assert.throws(() => validateGlossline38bTemplates(wrongSampler), /er_sde \/ beta/);
  const shinySkin = mk();
  shinySkin.single["8"]!.inputs.text = `${NEGATIVE_BASELINE}, shiny skin`;
  assert.throws(() => validateGlossline38bTemplates(shinySkin), /shiny skin/);
  assert.throws(
    () => validateGlosslineSamplerContract("x", { "1": { class_type: "KSampler", inputs: { sampler_name: "er_sde", scheduler: "normal" } } }),
    /er_sde \/ beta/,
  );
  assert.throws(
    () => validateGlossline38bAccelInvariants({ "1": { class_type: "UNETLoader", inputs: { unet_name: "x.safetensors", weight_dtype: "fp8" } } }),
    /BF16/,
  );
});

test("nova-reorange-2.9b：6 份 JSON 与 nova-2.9b 屏蔽 unet_name 后逐字节同构，保留 98/99 shift 与非 fast Stage 2b，无 901/902", () => {
  assert.deepEqual(
    readdirSync(join(BACKENDS_DIR, "nova-reorange-2.9b")).filter((f) => f.endsWith(".json")).sort(),
    [...SIX_FILES].sort(),
  );
  for (const file of SIX_FILES) {
    const a = loadJson("nova-reorange-2.9b", file);
    const b = loadJson("nova-2.9b", file);
    assert.equal(a["1"]?.class_type, "UNETLoader");
    assert.equal(a["1"]?.inputs.unet_name, REORANGE_UNET, `${file} UNET 必须为 NovaReOrangeAMV10`);
    assert.equal(b["1"]?.inputs.unet_name, "NovaAnimeAMV70.safetensors", `${file} nova-2.9b 必须保持不动`);
    assert.deepEqual(Object.keys(a), Object.keys(b), `${file} 节点集漂移`);
    assert.equal(JSON.stringify(maskUnetAndSeed(a)), JSON.stringify(maskUnetAndSeed(b)), `${file} 与 nova-2.9b/${file} 屏蔽 unet_name 后不一致`);
    // 2.9B 拓扑契约
    assert.equal(a["98"]?.class_type, "ModelSamplingAuraFlow", `${file} 98`);
    assert.equal(a["98"]?.inputs.shift, 6);
    assert.equal(a["99"]?.class_type, "ModelSamplingAuraFlow", `${file} 99`);
    assert.equal(a["99"]?.inputs.shift, 3.5);
    assert.equal(a["901"], undefined, `${file} 2.9B 管线无 901`);
    assert.equal(a["902"], undefined, `${file} 2.9B 管线无 902`);
    if (!file.endsWith("-fast.json")) {
      assert.equal(a["196"]?.class_type, "ImageUpscaleWithModel", `${file} 非 fast 必须内嵌 Stage 2b 196`);
      assert.equal(a["199"]?.class_type, "KSampler", `${file} 非 fast 必须内嵌 Stage 2b 199`);
    }
    assert.deepEqual(brokenLinks(a), [], `${file} 断链`);
    for (const node of Object.values(a)) {
      assert.notEqual(node.class_type, "LoraLoader", `${file} 0-LoRA`);
      assert.notEqual(node.class_type, "AnimaLoRARemapTagLoader", `${file} 0-LoRA`);
    }
  }
});

test("nova-reorange-2.9b：运行时 single / fast / hd / ref / multi 图与 nova-2.9b 同构（仅 unet 与随机种子不同），LoRA 走 remap 挂 98/99", () => {
  assert.equal(novaReorange29bBackend.id, "nova-reorange-2.9b");
  assert.equal(novaReorange29bBackend.loraFamily, "anima");
  assert.equal(novaReorange29bBackend.defaultModelFile, REORANGE_UNET);
  assert.deepEqual(novaReorange29bBackend.capabilities, nova29bBackend.capabilities);
  assert.deepEqual(novaReorange29bBackend.ratioSizes, nova29bBackend.ratioSizes);
  assert.notEqual(novaReorange29bBackend, nova29bBackend, "必须是独立后端实例");

  const [width, height] = novaReorange29bBackend.ratioSizes["3:4"];
  const base = { prompt: "1girl, solo, smile", width, height, seed: 11 } as const;
  const twoParts = [{ text: "left girl" }, { text: "right girl" }];
  const cases: Partial<DrawBuildRequest>[] = [
    { mode: "single", fast: false, hd: false },
    { mode: "single", fast: false, hd: true },
    { mode: "fast", fast: true, hd: false },
    { mode: "ref", fast: false, hd: false, refInputName: REF_INPUT },
    { mode: "ref", fast: true, hd: false, refInputName: REF_INPUT },
    { mode: "multi", fast: false, hd: false, parts: twoParts },
    { mode: "multi", fast: false, hd: true, parts: twoParts },
    { mode: "multi", fast: true, hd: false, parts: twoParts },
  ];
  for (const req of cases) {
    const a = novaReorange29bBackend.buildGraph({ ...base, ...req } as DrawBuildRequest);
    const b = nova29bBackend.buildGraph({ ...base, ...req } as DrawBuildRequest);
    const label = `${req.mode}(fast=${req.fast},hd=${req.hd})`;
    assert.equal(a.graph["1"]?.inputs.unet_name, REORANGE_UNET, `${label} UNET`);
    assert.equal(b.graph["1"]?.inputs.unet_name, "NovaAnimeAMV70.safetensors", `${label} nova-2.9b 不动`);
    assert.deepEqual(brokenLinks(a.graph), [], `${label} 断链`);
    assert.equal(a.outputNode, b.outputNode, `${label} outputNode`);
    assert.equal(a.outputType, b.outputType, `${label} outputType`);
    assert.equal(a.workingVariant, b.workingVariant, `${label} workingVariant`);
    assert.deepEqual(a.stageMap, b.stageMap, `${label} stageMap`);
    assert.deepEqual(maskUnetAndSeed(a.graph), maskUnetAndSeed(b.graph), `${label} 与 nova-2.9b 运行时图不同构`);
    const shifts = Object.entries(a.graph).filter(([, n]) => n.class_type === "ModelSamplingAuraFlow").map(([id]) => id);
    assert.deepEqual(shifts, ["98", "99"], `${label} shift 节点`);
    for (const node of Object.values(a.graph)) {
      for (const value of Object.values(node.inputs)) {
        if (typeof value === "string") assert.ok(!value.includes("{{PROMPT}}"), `${label} 泄漏 {{PROMPT}}`);
      }
    }
  }
  // 双 LoRA 多人：各自 RSMultiCharacterLoRA 槽位，不挂共享 4
  const multiLora = novaReorange29bBackend.buildGraph({
    ...base, mode: "multi", fast: false, hd: false, layout: "left_right", parts: [{ text: "a", role: ROLE }, { text: "b" }],
  }).graph;
  assert.equal(multiLora["1"]?.inputs.unet_name, REORANGE_UNET);
  assert.equal(multiLora["4"], undefined);
  assert.equal(multiLora["302"]?.inputs.character1_lora, ROLE.lora.file);
  assert.equal(multiLora["301"]?.class_type, "RSMultiCharacterPrompt");
  assert.deepEqual(multiLora["11"]?.inputs.model, ["98", 0]);
  assert.deepEqual(multiLora["27"]?.inputs.model, ["99", 0]);
  assert.deepEqual(multiLora["199"]?.inputs.model, ["99", 0]);
  assert.deepEqual(brokenLinks(multiLora), []);
  // 单人 LoRA：remap 挂在 98/99 上游
  const singleLora = novaReorange29bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: false, role: ROLE }).graph;
  assert.equal(singleLora["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(singleLora["98"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleLora["99"]?.inputs.model, ["4", 0]);
  assert.equal(singleLora["101"]?.inputs.model?.[0], "98");
  // modelFile 覆盖不污染模板
  const override = novaReorange29bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: false, modelFile: "custom_reorange.safetensors" }).graph;
  assert.equal(override["1"]?.inputs.unet_name, "custom_reorange.safetensors");
  assert.equal(loadJson("nova-reorange-2.9b", "single.json")["1"]?.inputs.unet_name, REORANGE_UNET);
});

test("nova-reorange-2.9b：validateNovaReorange29bTemplates 独立导出并在模块加载时自检，错 unet / 拓扑篡改拒收", () => {
  validateNovaReorange29bTemplates();
  const mk = (id: string): NovaReorangeTemplates => ({
    singleFast: loadJson(id, "single-fast.json"),
    single: loadJson(id, "single.json"),
    singleHd: loadJson(id, "single-hd.json"),
    multiFast: loadJson(id, "multi-fast.json"),
    multi: loadJson(id, "multi.json"),
    multiHd: loadJson(id, "multi-hd.json"),
  });
  validateNovaReorange29bTemplates(mk("nova-reorange-2.9b"), REORANGE_UNET);
  assert.throws(() => validateNovaReorange29bTemplates(mk("nova-reorange-2.9b"), "NovaAnimeAMV70.safetensors"), /unet/);
  assert.throws(() => validateNovaReorange29bTemplates(mk("nova-2.9b")), /unet/, "拿 nova-2.9b 模板冒充必须被拒");
  const missingShift = mk("nova-reorange-2.9b");
  delete missingShift.single["98"];
  assert.throws(() => validateNovaReorange29bTemplates(missingShift), /node 98/);
  const wrongClass = mk("nova-reorange-2.9b");
  wrongClass.multi["11"]!.class_type = "KSampler";
  assert.throws(() => validateNovaReorange29bTemplates(wrongClass), /node 11/);
  assert.equal(novaReorange29bBackend.validateStartup(), undefined);
});
