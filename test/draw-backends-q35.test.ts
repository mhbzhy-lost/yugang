/** anima3.8b-q35（DeltaMix 3.8 1.1 V6 + Qwen 3.5 4B Q35 V3 链路）独立后端守卫：三档模板契约、fast 与 single 差异、Sage 挂载策略、禁挂节点、ref / hd / role LoRA 运行时构图。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execGraph, type Graph } from "../src/tools/draw/engine.ts";
import {
  extractPromptSlotParts,
  PROMPT_SLOT,
  calcRemoteFaceMaxArea,
  fitFastBaseSize,
  renderNegativeTemplate,
  renderPromptTemplate,
} from "../src/tools/draw/backends/anima-primitives.ts";
import { ANIMA38B_RATIO_SIZES } from "../src/tools/draw/backends/anima3.8b/index.ts";
import {
  RATIO_SIZES,
  anima38bQ35Backend,
  validateAnimaQ35RuntimeInvariants,
  validateAnimaQ35Template,
  validateAnimaQ35Templates,
} from "../src/tools/draw/backends/anima3.8b-q35/index.ts";
import type { AnimaQ35Variant } from "../src/tools/draw/backends/anima3.8b-q35/index.ts";
import {
  Q35_NSFW_NEGATIVE_TOKENS,
  Q35_NSFW_STYLE_SUFFIX,
  buildQ35NsfwNegative,
  isQ35NsfwRequest,
  resolveQ35NsfwProfile,
  resolveQ35NsfwSlots,
  stripExplicitRatingTag,
} from "../src/tools/draw/backends/anima3.8b-q35/nsfw.ts";
import { CONFIGURABLE_DRAW_BACKEND_IDS, DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import { DRAW_MODELS, DRAW_MODEL_KEYS, resolveDrawModel } from "../src/tools/draw/models.ts";
import { DESCRIPTION_SEPARATOR_BACKEND_IDS, buildDrawGraph, resolveDrawRequest, usesDescriptionSeparator, validateDrawArgs } from "../src/tools/draw/prepare.ts";
import { DRAW_DIRECT_ALLOWED_KEYS, pickDrawDirectArgs } from "../src/tools/draw/local-llm.ts";
import { pickCloudDrawArgs } from "../src/tools/draw/cloud-args.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = join(ROOT, "src", "tools", "draw", "backends", "anima3.8b-q35");

/** 按模型文件反查默认底模（等价于已退役的 resolveDrawModelByFile）：按注册顺序先到先得。 */
const resolveDrawModelByFile = (file: string) => {
  const trimmed = file.trim();
  if (!trimmed) return undefined;
  return [...DRAW_MODELS.values()].find((spec) => spec.file === trimmed);
};
const Q35_UNET = "DeltaMix 3.8 1.1 V6.safetensors";
const REF = `yugang-ref-${"c".repeat(36)}.png`;
const ROLE = { inject: "claude_girl, orange hair, 1girl", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.8 } } as const;
/**
 * 正负词唯一事实源 = 各档工作流 JSON 的节点 7 / 8 `inputs.prompt`（三档互不要求一致）：期望值一律由该档 JSON 文本经渲染内核推导，
 * 本文件不写死任何画质词 / 负向词——以后调任意一档或三档的正负词只改对应 single*.json，零 TS / 零测试改动。
 */
const TEMPLATES = { fast: load("single-fast.json"), single: load("single.json"), hd: load("single-hd.json") } as const;
const posOf = (tier: keyof typeof TEMPLATES, body: string): string => renderPromptTemplate(String(TEMPLATES[tier]["7"]!.inputs.prompt), [body]);
const negOf = (tier: keyof typeof TEMPLATES, extra?: string): string => renderNegativeTemplate(String(TEMPLATES[tier]["8"]!.inputs.prompt), { neg: extra });
/** 缺省档 = single（single 与非 fast 非 hd 的 ref 都克隆 single.json）；fast / hd 各以其自身 JSON 为准。 */
const pos = (body: string): string => posOf("single", body);
const neg = (extra?: string): string => negOf("single", extra);
const posFast = (body: string): string => posOf("fast", body);
const posHd = (body: string): string => posOf("hd", body);
const negFast = (): string => negOf("fast");
/** 从已渲染文本剥掉该档模板的前缀 / 后缀得到纯 tag 区（双槽断言复用；模板无前后缀时原样返回）。 */
const tagBodyOf = (tier: keyof typeof TEMPLATES, rendered: string): string => {
  const { prefix, suffix } = extractPromptSlotParts(String(TEMPLATES[tier]["7"]!.inputs.prompt));
  let body = rendered;
  if (prefix && body.startsWith(`${prefix}, `)) body = body.slice(prefix.length + 2);
  if (suffix && body.endsWith(`, ${suffix}`)) body = body.slice(0, -(suffix.length + 2));
  return body;
};
const BANNED_TYPES = [
  "AnimaFirstBlockCache",
  "HaDeSAnimaAttentionGuidance",
  "ModelSamplingAuraFlow",
  "LoraLoader",
  "AnimaLoRARemapTagLoader",
  "DeltaMixQ35LoraLoader",
  "CLIPTextEncode",
  "CLIPLoader",
];

const FAST: AnimaQ35Variant = { fast: true, hd: false };
const SINGLE: AnimaQ35Variant = { fast: false, hd: false };
const HD: AnimaQ35Variant = { fast: false, hd: true };

function load(file: string): Graph {
  return JSON.parse(readFileSync(join(DIR, file), "utf8")) as Graph;
}

function classTypes(g: Graph): string[] {
  return Object.values(g).map((n) => n.class_type);
}

function samplerModels(g: Graph): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [id, node] of Object.entries(g)) {
    if (node.class_type === "KSampler" || node.class_type === "FaceDetailer") out[id] = node.inputs.model;
  }
  return out;
}

function findBrokenLinks(g: Graph): string[] {
  const broken: string[] = [];
  for (const [id, node] of Object.entries(g)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) broken.push(`${id}.${key} -> ${value[0]}`);
    }
  }
  return broken;
}

test("登记：anima3.8b-q35 进入 DRAW_BACKEND_IDS / CONFIGURABLE / registry / DRAW_MODELS（14 后端 / 13 可配 / 14 模型），画幅表与 V8 完全一致", () => {
  assert.equal(DRAW_BACKEND_IDS.length, 14);
  assert.equal(CONFIGURABLE_DRAW_BACKEND_IDS.length, 13);
  assert.equal(DRAW_MODEL_KEYS.length, 14);
  assert.ok((DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-q35"));
  assert.ok((CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-q35"));
  assert.equal(DRAW_BACKENDS.get("anima3.8b-q35"), anima38bQ35Backend);
  assert.equal(anima38bQ35Backend.id, "anima3.8b-q35");
  assert.equal(anima38bQ35Backend.loraFamily, "anima");
  assert.equal(anima38bQ35Backend.roleLoraFamily, undefined);
  assert.equal(anima38bQ35Backend.defaultModelFile, Q35_UNET);
  assert.deepEqual(anima38bQ35Backend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });
  assert.deepEqual(anima38bQ35Backend.extraModelFileFields, {
    AnimaQ35V3ClipLoader: ["qwen35_model", "native_model"],
    AnimaQ35V3Attach: ["connector"],
    UltralyticsDetectorProvider: ["model_name"],
  });
  assert.deepEqual(RATIO_SIZES, ANIMA38B_RATIO_SIZES);
  assert.deepEqual(RATIO_SIZES["3:4"], [1200, 1600]);
  for (const [ratio, [w, h]] of Object.entries(RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height must be multiple of 16`);
  }
  assert.deepEqual(resolveDrawModel("DeltaMix 3.8B Q35 V6"), {
    key: "DeltaMix 3.8B Q35 V6",
    backendId: "anima3.8b-q35",
    file: Q35_UNET,
    label: "DeltaMix 3.8B Qwen 3.5 V6",
  });
  assert.equal(resolveDrawModelByFile(Q35_UNET)?.key, "DeltaMix 3.8B Q35 V6");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.key, "DeltaMix 3.8B V8", "V8 文件反查保持不变");
  assert.doesNotThrow(() => anima38bQ35Backend.validateStartup());
});

test("静态三份 JSON 契约：编码链 / 节点 7 / 8 结构契约（inputs.prompt，正负词以各档 JSON 为准、三档互不要求一致）；fast 912×1216 + 32/12 步 + 1.2× 无修脸；single 1200×1600 + 40/20 步 + 1.4× + 修脸；hd 追加 95–97 且不挂 Sage", () => {
  assert.deepEqual(readdirSync(DIR).filter((f) => f.endsWith(".json")).sort(), ["single-fast.json", "single-hd.json", "single.json"]);
  assert.doesNotThrow(() => validateAnimaQ35Templates());
  const fast = load("single-fast.json");
  const single = load("single.json");
  const hd = load("single-hd.json");

  for (const [g, variant] of [[fast, FAST], [single, SINGLE], [hd, HD]] as const) {
    const label = variant.fast ? "fast" : variant.hd ? "hd" : "single";
    assert.doesNotThrow(() => validateAnimaQ35Template(g, variant), `${label} 模板契约`);
    assert.deepEqual(findBrokenLinks(g), [], `${label} 零断链`);
    // 三档编码链完全一致
    assert.deepEqual(g["1"], { class_type: "UNETLoader", inputs: { unet_name: Q35_UNET, weight_dtype: "default" } });
    assert.deepEqual(g["2"], {
      class_type: "AnimaQ35V3ClipLoader",
      inputs: { qwen35_model: "qwen35_4b.safetensors", clip_format: "Native 0.6 + q4b strong", native_model: "qwen_3_06b_base.safetensors" },
    });
    assert.deepEqual(g["3"], { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } });
    assert.deepEqual(g["4"], {
      class_type: "AnimaQ35V3Attach",
      inputs: {
        model: ["1", 0],
        connector: "anima_connector_only.safetensors",
        mode_clip: ["2", 0],
        sidecar_file: "",
        bridge_file: "",
        raw_emit: false,
      },
    });
    // 正负词以该档 JSON 为唯一事实源：这里只守连线与文本键契约，不比对任何字面量
    for (const id of ["7", "8"]) {
      assert.deepEqual(g[id], {
        class_type: "AnimaQ35V3Prompt",
        inputs: { model: ["4", 0], native_clip: ["2", 0], qwen35_clip: ["2", 1], prompt: g[id]?.inputs.prompt },
      }, `${label} 节点 ${id}`);
      assert.equal(g[id]?.inputs.text, undefined, `${label} 节点 ${id} AnimaQ35V3Prompt 文本键必须是 inputs.prompt`);
      assert.equal(typeof g[id]?.inputs.prompt, "string", `${label} 节点 ${id} inputs.prompt 必须是字符串`);
    }
    assert.ok(String(g["7"]!.inputs.prompt).includes(PROMPT_SLOT), `${label} 节点 7 正向必须含 ${PROMPT_SLOT} 槽位`);
    assert.ok(!String(g["8"]!.inputs.prompt).includes(PROMPT_SLOT), `${label} 节点 8 负向不得含 ${PROMPT_SLOT}`);
    // 采样：Stage 1 / Stage 2a 共用 7 / 8 条件；model 源 hd 直连 4，其余经 901 Sage
    const modelSrc = variant.hd ? ["4", 0] : ["901", 0];
    assert.deepEqual(g["11"]!.inputs, {
      model: modelSrc, positive: ["7", 0], negative: ["8", 0], latent_image: ["10", 0], seed: 1234567,
      steps: variant.fast ? 32 : 40, cfg: 4.5, sampler_name: "er_sde", scheduler: "beta", denoise: 1,
    });
    assert.deepEqual(g["27"]!.inputs, {
      model: modelSrc, positive: ["7", 0], negative: ["8", 0], latent_image: ["24", 0], seed: 1234568,
      steps: variant.fast ? 12 : 20, cfg: variant.fast ? 4.5 : 3, sampler_name: "er_sde", scheduler: "beta", denoise: variant.fast ? 0.35 : 0.32,
    });
    assert.deepEqual(g["14"], { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["3", 0] } });
    assert.deepEqual(g["21"], {
      class_type: "UpscaleModelLoader",
      inputs: { model_name: variant.fast ? "4x-AnimeSharp.safetensors" : "4x_IllustrationJaNai_V1_DAT2_190k.pth" },
    });
    assert.deepEqual(g["22"], { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["21", 0], image: ["14", 0] } });
    assert.deepEqual(g["23"], {
      class_type: "ImageScaleBy",
      inputs: { image: ["22", 0], upscale_method: "lanczos", scale_by: variant.fast ? 0.3 : 0.35 },
    });
    assert.deepEqual(g["24"], { class_type: "VAEEncode", inputs: { pixels: ["23", 0], vae: ["3", 0] } });
    assert.deepEqual(g["28"], { class_type: "VAEDecode", inputs: { samples: ["27", 0], vae: ["3", 0] } });
    for (const banned of BANNED_TYPES) assert.ok(!classTypes(g).includes(banned), `${label} 不得含 ${banned}`);
    for (const id of ["902", "101", "98", "25", "26", "212", "12", "301", "302"]) assert.equal(g[id], undefined, `${label} 节点 ${id} 必须缺席`);
    assert.equal(Object.values(g).filter((n) => n.class_type === "KSampler").length, 2, `${label} 恰好两个 KSampler`);
  }

  // Sage 挂载策略：fast / single 挂 901 接 4；hd 不挂，采样器直连 4
  assert.deepEqual(fast["901"], { class_type: "PatchSageAttention", inputs: { model: ["4", 0], backend: "sage" } });
  assert.deepEqual(single["901"], fast["901"]);
  assert.equal(hd["901"], undefined, "single-hd 不挂 PatchSageAttention");
  assert.deepEqual(samplerModels(fast), { "11": ["901", 0], "27": ["901", 0] });
  assert.deepEqual(samplerModels(single), { "11": ["901", 0], "27": ["901", 0], "213": ["901", 0] });
  assert.deepEqual(samplerModels(hd), { "11": ["4", 0], "27": ["4", 0], "213": ["4", 0] });

  // single-fast：912×1216、无修脸、PreviewImage
  assert.equal(912 * 1216, 1108992);
  assert.deepEqual(fast["10"], { class_type: "EmptySD3LatentImage", inputs: { width: 912, height: 1216, batch_size: 1 } });
  assert.deepEqual(fast["9"], { class_type: "PreviewImage", inputs: { images: ["28", 0] } });
  for (const id of ["210", "211", "213", "38", "95", "96", "97"]) assert.equal(fast[id], undefined, `single-fast 不得含 ${id}`);

  // single：1200×1600、条件式修脸、SaveImage
  assert.deepEqual(single["10"], { class_type: "EmptySD3LatentImage", inputs: { width: 1200, height: 1600, batch_size: 1 } });
  assert.equal(single["9"], undefined);
  assert.deepEqual(single["210"], { class_type: "UltralyticsDetectorProvider", inputs: { model_name: "bbox/face_yolov8m.pt" } });
  assert.deepEqual(single["211"], {
    class_type: "SEGSRangeFilterDetailerHookProvider",
    inputs: { target: "area(=w*h)", mode: true, min_value: 0, max_value: 602112 },
  });
  assert.equal(single["211"]!.inputs.max_value, calcRemoteFaceMaxArea(1680, 2240), "默认 max_value = 1200×1600 @1.4× 的 4% 面积 × crop 2²");
  assert.deepEqual(single["213"]!.inputs, {
    image: ["28", 0], model: ["901", 0], clip: ["2", 0], vae: ["3", 0],
    guide_size: 512, guide_size_for: true, max_size: 768, seed: 1234569, steps: 18, cfg: 3, sampler_name: "er_sde", scheduler: "beta",
    positive: ["7", 0], negative: ["8", 0], denoise: 0.34, feather: 32, noise_mask: true, force_inpaint: true,
    bbox_threshold: 0.5, bbox_dilation: 10, bbox_crop_factor: 2, sam_detection_hint: "center-1", sam_dilation: 0, sam_threshold: 0.93,
    sam_bbox_expansion: 0, sam_mask_hint_threshold: 0.7, sam_mask_hint_use_negative: "False", drop_size: 16,
    bbox_detector: ["210", 0], detailer_hook: ["211", 0], wildcard: "", cycle: 1, noise_mask_feather: 20,
  });
  assert.deepEqual(single["38"], { class_type: "SaveImage", inputs: { images: ["213", 0], filename_prefix: "interaction/single-haystack/final" } });
  for (const id of ["95", "96", "97"]) assert.equal(single[id], undefined, `single 不得含 ${id}`);

  // single-hd：single + 95/96/97（1.5×），无 901
  assert.deepEqual(hd["10"], single["10"]);
  assert.deepEqual(hd["213"]!.inputs, { ...single["213"]!.inputs, model: ["4", 0] });
  assert.deepEqual(hd["27"]!.inputs, { ...single["27"]!.inputs, model: ["4", 0] });
  assert.deepEqual(hd["95"], { class_type: "UpscaleModelLoader", inputs: { model_name: "4x_IllustrationJaNai_V1_DAT2_190k.pth" } });
  assert.deepEqual(hd["96"], { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image: ["213", 0] } });
  assert.deepEqual(hd["97"], { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } });
  assert.deepEqual(hd["38"], { class_type: "SaveImage", inputs: { images: ["97", 0], filename_prefix: "interaction/single-haystack/final" } });
  assert.equal(hd["9"], undefined);
});

test("运行时 fast：画布按 912×1216 面积等比压缩（fitFastBaseSize）、Stage 2a 固定 1.2×、temp 预览、无修脸、Sage 在场", () => {
  const built = anima38bQ35Backend.buildGraph({ mode: "fast", fast: true, hd: false, prompt: "1girl, solo, smile", width: 1200, height: 1600, seed: 42 });
  assert.equal(built.outputNode, "9");
  assert.equal(built.outputType, "temp");
  assert.equal(built.workingVariant, "draw_fast");
  const g = built.graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(g, FAST));
  assert.deepEqual([g["10"]!.inputs.width, g["10"]!.inputs.height], [912, 1216]);
  assert.deepEqual([g["10"]!.inputs.width, g["10"]!.inputs.height], fitFastBaseSize(1200, 1600, 912 * 1216));
  assert.equal(g["23"]!.inputs.scale_by, 0.3);
  assert.equal(g["11"]!.inputs.steps, 32);
  assert.equal(g["11"]!.inputs.cfg, 4.5);
  assert.equal(g["11"]!.inputs.denoise, 1);
  assert.equal(g["11"]!.inputs.seed, 42);
  assert.deepEqual(g["11"]!.inputs.model, ["901", 0]);
  assert.equal(g["27"]!.inputs.steps, 12);
  assert.equal(g["27"]!.inputs.cfg, 4.5);
  assert.equal(g["27"]!.inputs.denoise, 0.35);
  assert.deepEqual(g["27"]!.inputs.model, ["901", 0]);
  assert.deepEqual(g["901"], { class_type: "PatchSageAttention", inputs: { model: ["4", 0], backend: "sage" } });
  for (const id of ["213", "211", "210", "902", "38", "95", "96", "97", "310"]) assert.equal(g[id], undefined, `fast 不得含 ${id}`);
  assert.deepEqual(g["9"], { class_type: "PreviewImage", inputs: { images: ["28", 0] } });
  assert.equal(g["7"]!.inputs.prompt, posFast("1girl, solo, smile"), "fast 以 single-fast.json 自身模板渲染");
  assert.equal(g["8"]!.inputs.prompt, negFast(), "fast 负向以 single-fast.json 自身基线为准");
  // 其余画幅同样按 912×1216 面积等比 16 对齐压缩（只缩不放）
  for (const [ratio, [w, h]] of Object.entries(RATIO_SIZES)) {
    const r = anima38bQ35Backend.buildGraph({ mode: "fast", fast: true, hd: false, prompt: "1girl", width: w, height: h, seed: 1 }).graph;
    const fw = r["10"]!.inputs.width as number;
    const fh = r["10"]!.inputs.height as number;
    assert.equal(fw % 16, 0, `${ratio} fast width 16 对齐`);
    assert.equal(fh % 16, 0, `${ratio} fast height 16 对齐`);
    assert.ok(fw * fh <= w * h, `${ratio} fast 只缩不放`);
    assert.ok(Math.abs((fw * fh) / 1108992 - 1) < 0.05, `${ratio} fast ${fw}x${fh} 偏离 912×1216 面积`);
    assert.equal(r["23"]!.inputs.scale_by, 0.3, `${ratio} fast Stage 2a 固定 1.2×`);
    assert.equal(r["11"]!.inputs.steps, 32);
  }
});

test("运行时 single / hd：V8 1200×1600 原分辨率、Stage 2a 按 V8 动态 1.4×（0.35）、40+20 步、修脸 max_value 随面积、hd 追加 95–97 且无 Sage", () => {
  const single = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "smile", width: 1200, height: 1600, seed: 42 });
  assert.equal(single.outputNode, "38");
  assert.equal(single.outputType, "output");
  assert.equal(single.workingVariant, "draw_interaction");
  assert.deepEqual(single.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213"] });
  const g = single.graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(g, SINGLE));
  assert.deepEqual([g["10"]!.inputs.width, g["10"]!.inputs.height], [1200, 1600]);
  assert.equal(g["23"]!.inputs.scale_by, 0.35);
  assert.equal(g["11"]!.inputs.steps, 40);
  assert.equal(g["11"]!.inputs.cfg, 4.5);
  assert.equal(g["11"]!.inputs.seed, 42);
  assert.equal(g["27"]!.inputs.steps, 20);
  assert.equal(g["27"]!.inputs.cfg, 3);
  assert.equal(g["27"]!.inputs.denoise, 0.32);
  assert.deepEqual(g["213"]!.inputs.model, ["901", 0]);
  assert.equal(g["213"]!.inputs.steps, 18);
  assert.equal(g["213"]!.inputs.denoise, 0.34);
  assert.equal(g["211"]!.inputs.max_value, 602112);
  assert.deepEqual(g["38"]!.inputs.images, ["213", 0]);
  assert.equal(g["7"]!.inputs.prompt, pos("1girl, solo, smile"));
  for (const id of ["9", "95", "96", "97", "902", "310"]) assert.equal(g[id], undefined, `single 不得含 ${id}`);

  // 长边超限的画幅按 V8 同一 pickStage2aScaleByLongEdge 降到 1.3× / 1.2×，修脸面积同步换算
  const wide = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl", width: 1840, height: 1040 }).graph;
  assert.equal(wide["23"]!.inputs.scale_by, 0.325);
  assert.equal(wide["211"]!.inputs.max_value, calcRemoteFaceMaxArea(Math.round(1840 * 1.3), Math.round(1040 * 1.3)));
  const tall = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl", width: 944, height: 2048 }).graph;
  assert.equal(tall["23"]!.inputs.scale_by, 0.3);
  assert.equal(tall["211"]!.inputs.max_value, calcRemoteFaceMaxArea(Math.round(944 * 1.2), Math.round(2048 * 1.2)));

  const hd = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: true, prompt: "smile", width: 1200, height: 1600, seed: 42 });
  assert.equal(hd.outputNode, "38");
  assert.equal(hd.outputType, "output");
  assert.deepEqual(hd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(hd.graph, HD));
  assert.equal(hd.graph["901"], undefined, "hd 不挂 PatchSageAttention");
  assert.deepEqual(samplerModels(hd.graph), { "11": ["4", 0], "27": ["4", 0], "213": ["4", 0] });
  assert.deepEqual(hd.graph["96"]!.inputs, { upscale_model: ["95", 0], image: ["213", 0] });
  assert.equal(hd.graph["97"]!.inputs.scale_by, 0.375);
  assert.deepEqual(hd.graph["38"]!.inputs.images, ["97", 0]);
  assert.equal(hd.graph["23"]!.inputs.scale_by, 0.35);
  assert.equal(hd.graph["27"]!.inputs.steps, 20);
  assert.deepEqual(hd.graph["7"]!.inputs.model, ["4", 0]);
});

test("运行时 ref：LoadImage → ImageScale(目标画布) → VAEEncode 替换空 latent、denoise = refStrength、temp 预览；ref+hd 追加 95–97 且无 Sage；ref+fast 走 fast 模板不缩画布", () => {
  const ref = anima38bQ35Backend.buildGraph({ mode: "ref", fast: false, hd: false, prompt: "red dress", width: 1200, height: 1600, seed: 42, refInputName: REF });
  assert.equal(ref.outputNode, "9");
  assert.equal(ref.outputType, "temp");
  assert.equal(ref.workingVariant, "draw");
  assert.deepEqual(ref.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213"] });
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(ref.graph, SINGLE));
  assert.deepEqual(ref.graph["19"], { class_type: "LoadImage", inputs: { image: REF } });
  assert.deepEqual(ref.graph["29"], {
    class_type: "ImageScale",
    inputs: { image: ["19", 0], upscale_method: "lanczos", width: 1200, height: 1600, crop: "center" },
  });
  assert.deepEqual(ref.graph["20"], { class_type: "VAEEncode", inputs: { pixels: ["29", 0], vae: ["3", 0] } });
  assert.equal(ref.graph["10"], undefined);
  assert.equal(ref.graph["38"], undefined);
  assert.deepEqual(ref.graph["11"]!.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["11"]!.inputs.denoise, 0.45);
  assert.equal(ref.graph["11"]!.inputs.steps, 40);
  assert.deepEqual(ref.graph["9"], { class_type: "PreviewImage", inputs: { images: ["213", 0] } });
  assert.equal(ref.graph["7"]!.inputs.prompt, pos("red dress"), "ref 不自动补 1girl, solo");
  const strong = anima38bQ35Backend.buildGraph({ mode: "ref", fast: false, hd: false, prompt: "red dress", width: 1200, height: 1600, refInputName: REF, refStrength: 0.75 });
  assert.equal(strong.graph["11"]!.inputs.denoise, 0.75);
  assert.throws(
    () => anima38bQ35Backend.buildGraph({ mode: "ref", fast: false, hd: false, prompt: "red dress", width: 1200, height: 1600, refInputName: "inbound/abc.png" }),
    /invalid draw input name/,
  );

  // ref + hd：single-hd 基线（无 901），最终 97 → 9
  const refHd = anima38bQ35Backend.buildGraph({ mode: "ref", fast: false, hd: true, prompt: "red dress", width: 1200, height: 1600, refInputName: REF });
  assert.equal(refHd.outputNode, "9");
  assert.deepEqual(refHd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(refHd.graph, HD));
  assert.equal(refHd.graph["901"], undefined);
  assert.deepEqual(refHd.graph["96"]!.inputs.image, ["213", 0]);
  assert.deepEqual(refHd.graph["9"]!.inputs.images, ["97", 0]);
  assert.deepEqual(refHd.graph["29"]!.inputs, { image: ["19", 0], upscale_method: "lanczos", width: 1200, height: 1600, crop: "center" });

  // ref + fast：single-fast 基线（固定 1.2×、无修脸、有 901），画布不压缩
  const refFast = anima38bQ35Backend.buildGraph({ mode: "ref", fast: true, hd: false, prompt: "red dress", width: 1200, height: 1600, refInputName: REF });
  assert.equal(refFast.outputNode, "9");
  assert.equal(refFast.outputType, "temp");
  assert.equal(refFast.workingVariant, "draw_fast");
  assert.equal(refFast.stageMap, undefined);
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(refFast.graph, FAST));
  assert.deepEqual(refFast.graph["29"]!.inputs, { image: ["19", 0], upscale_method: "lanczos", width: 1200, height: 1600, crop: "center" });
  assert.equal(refFast.graph["23"]!.inputs.scale_by, 0.3);
  assert.equal(refFast.graph["11"]!.inputs.steps, 32);
  assert.equal(refFast.graph["27"]!.inputs.steps, 12);
  for (const id of ["213", "10", "38", "902"]) assert.equal(refFast.graph[id], undefined);
  assert.deepEqual(refFast.graph["9"]!.inputs.images, ["28", 0]);
  assert.deepEqual(samplerModels(refFast.graph), { "11": ["901", 0], "27": ["901", 0] });
});

test("运行时 role LoRA：1 → 310 DeltaMixQ35LoraLoader → 4 Attach →（fast / single）901 Sage → 采样器；7/8 恒接 4；inject 文本并入正向", () => {
  const base = { mode: "single" as const, fast: false, prompt: "smile", width: 1200, height: 1600, seed: 1 };
  const single = anima38bQ35Backend.buildGraph({ ...base, hd: false, role: ROLE }).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(single, SINGLE));
  assert.deepEqual(single["310"], {
    class_type: "DeltaMixQ35LoraLoader",
    inputs: {
      model: ["1", 0],
      lora_name: "claude_girl_anima_lora_clean.safetensors",
      strength_model: 0.8,
      strength_clip: 0,
      skip_gen2: true,
      skip_watch: true,
    },
  });
  assert.deepEqual(single["4"]!.inputs.model, ["310", 0]);
  assert.deepEqual(single["901"]!.inputs.model, ["4", 0]);
  assert.deepEqual(single["7"]!.inputs.model, ["4", 0]);
  assert.deepEqual(single["8"]!.inputs.model, ["4", 0]);
  assert.deepEqual(samplerModels(single), { "11": ["901", 0], "27": ["901", 0], "213": ["901", 0] });
  assert.equal(single["7"]!.inputs.prompt, pos("1girl, solo, smile, claude_girl, orange hair"), "inject 中的 1girl 被剥离");

  // hd 带 LoRA：310 → 4 → 采样器直连 4，仍无 901
  const hd = anima38bQ35Backend.buildGraph({ ...base, hd: true, role: ROLE }).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(hd, HD));
  assert.deepEqual(hd["4"]!.inputs.model, ["310", 0]);
  assert.equal(hd["901"], undefined);
  assert.deepEqual(samplerModels(hd), { "11": ["4", 0], "27": ["4", 0], "213": ["4", 0] });

  // fast 带 LoRA：310 → 4 → 901 → 11 / 27
  const fast = anima38bQ35Backend.buildGraph({ ...base, mode: "fast", fast: true, hd: false, role: ROLE }).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(fast, FAST));
  assert.deepEqual(fast["4"]!.inputs.model, ["310", 0]);
  assert.deepEqual(samplerModels(fast), { "11": ["901", 0], "27": ["901", 0] });

  // 仅 inject 无 LoRA：零 LoRA 节点，4 直连 1
  const injectOnly = anima38bQ35Backend.buildGraph({ ...base, hd: false, role: { inject: "claude_girl, orange hair" } }).graph;
  assert.equal(injectOnly["310"], undefined);
  assert.deepEqual(injectOnly["4"]!.inputs.model, ["1", 0]);
  assert.equal(injectOnly["7"]!.inputs.prompt, pos("1girl, solo, smile, claude_girl, orange hair"), "无 LoRA 的 role 只注入 inject 词、紧跟主体计数词");

  // 多主体：roleInject 插在人数词之后
  const multi = anima38bQ35Backend.buildGraph({ ...base, hd: false, prompt: "2girls, smile", role: ROLE }).graph;
  assert.equal(multi["7"]!.inputs.prompt, pos("2girls, claude_girl, orange hair, smile"));

  // 非法 LoRA（文件名 / 权重）直接拒绝
  assert.throws(() => anima38bQ35Backend.buildGraph({ ...base, hd: false, role: { inject: "x", lora: { file: "bad", weight: 0.8 } } }), /invalid single role/);
  assert.throws(() => anima38bQ35Backend.buildGraph({ ...base, hd: false, role: { inject: "x", lora: { file: "a.safetensors", weight: 2 } } }), /invalid single role/);
});

test("正负向槽位：pos 追加在正向末尾、neg 追加在负向基线之后、promptProfile 覆盖前缀 / 负向基线 / 剥 score_*；非整数画布拒绝", () => {
  const g = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, smile", width: 1200, height: 1600, pos: "sunset", neg: "extra_bad" }).graph;
  assert.equal(g["7"]!.inputs.prompt, pos("1girl, smile, sunset"), "pos 直通词追加在正向末尾");
  assert.equal(g["8"]!.inputs.prompt, neg("extra_bad"), "neg 直通词追加在该档负向基线之后");
  const p = anima38bQ35Backend.buildGraph({
    mode: "fast", fast: true, hd: false, prompt: "1girl, score_8, smile", width: 1200, height: 1600,
    promptProfile: { qualityPrefix: "masterpiece", styleSuffix: "anime", negativeBaseline: "custom_neg, score_4", stripScoreTags: true },
  }).graph;
  assert.equal(p["7"]!.inputs.prompt, "masterpiece, 1girl, smile, anime");
  assert.equal(p["8"]!.inputs.prompt, "custom_neg");
  assert.throws(
    () => anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl", width: 1200, height: 1601 }),
    /invalid single canvas/,
  );
});

const PREPARE_OPTS = { messages: {}, animaOnly: true, allowRef: false } as const;
const Q35_DESC = "On a sunlit beach, the girl turns back over her shoulder with a gentle smile as waves roll in.";

test("双槽登记：anima3.8b-q35 是唯一以字面 `, Description: ` 分隔 tag 区与自然语言区的底模，且已登记在 DRAW_BACKEND_IDS / DRAW_MODELS", () => {
  assert.deepEqual([...DESCRIPTION_SEPARATOR_BACKEND_IDS], ["anima3.8b-q35"]);
  for (const id of DRAW_BACKEND_IDS) {
    assert.equal(usesDescriptionSeparator(id), id === "anima3.8b-q35", `底模 ${id} 的双槽分隔判定错误`);
  }
  assert.equal(usesDescriptionSeparator("nope"), false);
  assert.equal(resolveDrawModel("DeltaMix 3.8B Q35 V6")?.backendId, DESCRIPTION_SEPARATOR_BACKEND_IDS[0]);
});

test("双槽（prompt + description）：buildDrawGraph 把 description 独立透传给 anima3.8b-q35，节点 7 精确为 <该档 JSON 正向模板>(<tag 区>, Description: <description>)；single / fast / hd / ref 各以其自身模板渲染", () => {
  // single：prompt 纯 tag + description → 两槽各就各位（description 不经句号拼进 prompt）
  const resolved = resolveDrawRequest({ prompt: "1girl, solo, beach", description: Q35_DESC, model: "DeltaMix 3.8B Q35 V6" }, PREPARE_OPTS);
  assert.equal(resolved.backend.id, "anima3.8b-q35");
  assert.equal(resolved.positive, "1girl, solo, beach");
  assert.equal(resolved.description, Q35_DESC, "resolved.description 原样保留，由 buildDrawGraph 透传给后端");
  const single = buildDrawGraph(resolved).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(single, SINGLE));
  assert.equal(single["7"]!.inputs.prompt, pos(`1girl, solo, beach, Description: ${Q35_DESC}`));
  assert.equal(single["8"]!.inputs.prompt, neg(), "负向词不受双槽影响");
  // fast / hd：同一拼接
  const fast = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach", description: "Waves roll in.", model: "DeltaMix 3.8B Q35 V6", fast: true }, PREPARE_OPTS)).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(fast, FAST));
  assert.equal(fast["7"]!.inputs.prompt, posFast("1girl, solo, beach, Description: Waves roll in."));
  const hd = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach", description: "Waves roll in.", model: "DeltaMix 3.8B Q35 V6", hd: true }, PREPARE_OPTS)).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(hd, HD));
  assert.equal(hd["7"]!.inputs.prompt, posHd("1girl, solo, beach, Description: Waves roll in."));
  // ref：refInputName 只在锁内注入，这里直调后端
  const ref = anima38bQ35Backend.buildGraph({ mode: "ref", fast: false, hd: false, prompt: "1girl, solo, beach", description: "Waves roll in.", width: 1200, height: 1600, refInputName: REF }).graph;
  assert.doesNotThrow(() => validateAnimaQ35RuntimeInvariants(ref, SINGLE));
  assert.equal(ref["7"]!.inputs.prompt, pos("1girl, solo, beach, Description: Waves roll in."));
  // 无人数词：`1girl, solo` 自动前缀只补进 tag 区，绝不污染 description
  const noCount = buildDrawGraph(resolveDrawRequest({ prompt: "beach, sunset", description: "Waves roll in.", model: "DeltaMix 3.8B Q35 V6" }, PREPARE_OPTS)).graph;
  assert.equal(noCount["7"]!.inputs.prompt, pos("1girl, solo, beach, sunset, Description: Waves roll in."));
  // tag 区末尾多余的 . / , 清掉再衔接
  const messy = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach.,", description: "Waves roll in.", model: "DeltaMix 3.8B Q35 V6" }, PREPARE_OPTS)).graph;
  assert.equal(messy["7"]!.inputs.prompt, pos("1girl, solo, beach, Description: Waves roll in."));
});

test("双槽 + role LoRA：inject 始终落在 Description: 之前的 tag 区（单人 / 多主体 / fast / hd / 真实角色 key 全链路），绝不拼到自然语言段落之后", () => {
  const base = { mode: "single" as const, fast: false, hd: false, width: 1200, height: 1600, description: Q35_DESC };
  const single = anima38bQ35Backend.buildGraph({ ...base, prompt: "1girl, solo, smile", role: ROLE }).graph;
  assert.equal(single["7"]!.inputs.prompt, pos(`1girl, solo, smile, claude_girl, orange hair, Description: ${Q35_DESC}`));
  // 多主体：roleInject 插在人数词之后，仍远在 Description: 之前
  const multi = anima38bQ35Backend.buildGraph({ ...base, prompt: "2girls, smile", role: ROLE }).graph;
  assert.equal(multi["7"]!.inputs.prompt, pos(`2girls, claude_girl, orange hair, smile, Description: ${Q35_DESC}`));
  const fast = anima38bQ35Backend.buildGraph({ ...base, mode: "fast", fast: true, prompt: "1girl, solo, smile", role: ROLE }).graph;
  assert.equal(fast["7"]!.inputs.prompt, posFast(`1girl, solo, smile, claude_girl, orange hair, Description: ${Q35_DESC}`));
  const hd = anima38bQ35Backend.buildGraph({ ...base, hd: true, prompt: "1girl, solo, smile", role: ROLE }).graph;
  assert.equal(hd["7"]!.inputs.prompt, posHd(`1girl, solo, smile, claude_girl, orange hair, Description: ${Q35_DESC}`));
  for (const g of [single, multi, fast, hd]) {
    const text = String(g["7"]!.inputs.prompt);
    assert.ok(text.indexOf("claude_girl, orange hair") < text.indexOf("Description:"), `role.inject 必须在 Description: 之前：${text}`);
    assert.equal(text.match(/Description:/g)?.length, 1, "Description: 只出现一次");
  }
  // 真实角色 key 经 prepare 全链路：带 description 渲染的 tag 区与不带时逐字节一致，description 只是多出来的最后一段
  const withDesc = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, smile", description: Q35_DESC, model: "DeltaMix 3.8B Q35 V6", character: "yuuka_gym", clothes: true }, PREPARE_OPTS)).graph;
  const withoutDesc = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, smile", model: "DeltaMix 3.8B Q35 V6", character: "yuuka_gym", clothes: true }, PREPARE_OPTS)).graph;
  const tagArea = String(withoutDesc["7"]!.inputs.prompt);
  assert.ok(tagBodyOf("single", tagArea).startsWith("1girl, solo, smile, black halo, mechanical halo"), `角色 inject 应紧跟在 tag 区：${tagArea}`);
  assert.equal(
    String(withDesc["7"]!.inputs.prompt),
    pos(`${tagBodyOf("single", tagArea)}, Description: ${Q35_DESC}`),
    "有 description 时 Description: 紧跟含 role.inject（真实角色展开）的 tag 区",
  );
  // 角色触发词确实在 tag 区内（而非被挤到 Description 之后）
  assert.doesNotMatch(tagArea, /Description:/);
  assert.equal(String(withDesc["7"]!.inputs.prompt).indexOf("mechanical halo") < String(withDesc["7"]!.inputs.prompt).indexOf("Description:"), true);
});

test("双槽去重与清理：description 误写 Description: 前缀不出现双重 Description:；有 description 时 pos 直通词留在 tag 区", () => {
  // 后端直调：description 自带 `Description:` 前缀 → 去重；tag 区末尾 `.,` 清掉；pos 并入 tag 区（Description 仍是最后一段）
  const direct = anima38bQ35Backend.buildGraph({
 mode: "single", fast: false, hd: false, prompt: "1girl, solo, beach.,", description: "Description: On a sunlit beach.", width: 1200, height: 1600, pos: "sunset",
  }).graph;
  assert.equal(direct["7"]!.inputs.prompt, pos("1girl, solo, beach, sunset, Description: On a sunlit beach."));
  // prepare 层：大小写 / 冒号两侧空白的前缀同样剥掉
  for (const prefix of ["Description: ", "description: ", "DESCRIPTION : ", "Description:Description: "]) {
    const resolved = resolveDrawRequest({ prompt: "1girl, solo, beach", description: `${prefix}On a sunlit beach.`, model: "DeltaMix 3.8B Q35 V6" }, PREPARE_OPTS);
    const text = String(buildDrawGraph(resolved).graph["7"]!.inputs.prompt);
    assert.equal(text, pos("1girl, solo, beach, Description: On a sunlit beach."), `前缀 ${JSON.stringify(prefix)} 应去重`);
  }
  // 只写了个前缀的 description 视为没传：保持单槽、pos 仍追加在末尾
  const blank = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach", description: "Description:", model: "DeltaMix 3.8B Q35 V6" }, PREPARE_OPTS)).graph;
  assert.equal(blank["7"]!.inputs.prompt, pos("1girl, solo, beach"));
  const blankPos = anima38bQ35Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, solo, beach", description: "Description: ", width: 1200, height: 1600, pos: "sunset" }).graph;
  assert.equal(blankPos["7"]!.inputs.prompt, pos("1girl, solo, beach, sunset"));
});

test("单字段兜底：prompt 自带 `<tag>. <英文句子>` 时机械改写为 `<tag>, Description: <句子>`；纯 tag / 小数 / 省略号 / 已含 Description: 不误切", () => {
  const p7 = (prompt: string, extra: Record<string, unknown> = {}): string =>
    String(buildDrawGraph(resolveDrawRequest({ prompt, model: "DeltaMix 3.8B Q35 V6", ...extra }, PREPARE_OPTS)).graph["7"]!.inputs.prompt);
  // 旧单字段写法（句号切入自然语言）→ 机械改写为字面 Description: 槽
  assert.equal(p7("1girl, solo, beach. On a sunlit beach, a girl smiles."), pos("1girl, solo, beach, Description: On a sunlit beach, a girl smiles."));
  assert.equal(
    p7("1girl, solo, looking back, falling petals, sunlight, backlighting. A girl with long black hair stands under a cherry tree."),
    pos("1girl, solo, looking back, falling petals, sunlight, backlighting, Description: A girl with long black hair stands under a cherry tree."),
  );
  // 只改写首个句号：自然语言段落内部其余句号原样保留
  assert.equal(p7("1girl, solo, beach. Waves roll in. The girl smiles."), pos("1girl, solo, beach, Description: Waves roll in. The girl smiles."));
  // 纯 tag：原样
  assert.equal(p7("1girl, solo, beach"), pos("1girl, solo, beach"));
  // 小数（1.5 / 权重 :0.5 / 版本号 v1.2）与省略号不误切
  assert.equal(p7("1girl, solo, 1.5, beach..."), pos("1girl, solo, 1.5, beach..."));
  assert.equal(p7("1girl, (flat colors:0.5), v1.2, beach"), pos("1girl, (flat colors:0.5), v1.2, beach"));
  assert.equal(p7("1girl, solo..."), pos("1girl, solo..."));
  // 句号后不是「空白 + 英文字母」不算句子边界（域名 / 无空格缩写）
  assert.equal(p7("1girl, solo, foo.bar, beach"), pos("1girl, solo, foo.bar, beach"));
  // 已自带 Description: → 保持原样，不再改写
  assert.equal(p7("1girl, solo, beach, Description: On a sunlit beach."), pos("1girl, solo, beach, Description: On a sunlit beach."));
  // 兜底与显式 description 同一条链路：显式优先，prompt 里的旧句号写法不再二次拆分（仅末尾标点清掉再衔接）
  assert.equal(p7("1girl, solo, beach. Waves roll in.", { description: Q35_DESC }), pos(`1girl, solo, beach. Waves roll in, Description: ${Q35_DESC}`));
  // fast 档同样兜底
  assert.equal(p7("1girl, solo, beach. Waves roll in.", { fast: true }), posFast("1girl, solo, beach, Description: Waves roll in."));
});

test("反向：multi / style 明确 throw；模板篡改（挂 902 / 101 / 98 / LoRA、hd 挂 Sage、fast 挂修脸、改步数 / 倍率 / 分辨率 / 节点 7 / 8 占位符契约 / 文本键 / model 链）即契约失败，而任意改词不触发契约", () => {
  const base = { prompt: "1girl", width: 1200, height: 1600 } as const;
  assert.throws(
    () => anima38bQ35Backend.buildGraph({ ...base, mode: "multi", fast: false, hd: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode: multi/,
  );
  assert.throws(
    () => anima38bQ35Backend.buildGraph({ ...base, mode: "single", fast: false, hd: false, style: { file: "HSR Anima.safetensors", weight: 0.7 } }),
    /unsupported draw option: style/,
  );

  const fast = load("single-fast.json");
  const single = load("single.json");
  const hd = load("single-hd.json");
  const tamper = (source: Graph, variant: AnimaQ35Variant, mutate: (c: Graph) => void, re: RegExp, label: string): void => {
    const c = structuredClone(source);
    mutate(c);
    assert.throws(() => validateAnimaQ35Template(c, variant), re, label);
  };
  for (const [id, cls] of [["902", "AnimaFirstBlockCache"], ["101", "HaDeSAnimaAttentionGuidance"], ["98", "ModelSamplingAuraFlow"]] as const) {
    tamper(single, SINGLE, (c) => { c[id] = { class_type: cls, inputs: { model: ["4", 0] } }; }, new RegExp(`node ${id} .*must be removed`), `single 挂 ${cls}`);
    tamper(fast, FAST, (c) => { c[id] = { class_type: cls, inputs: { model: ["4", 0] } }; }, new RegExp(`node ${id} .*must be removed`), `fast 挂 ${cls}`);
    tamper(hd, HD, (c) => { c[id] = { class_type: cls, inputs: { model: ["4", 0] } }; }, new RegExp(`node ${id} .*must be removed`), `hd 挂 ${cls}`);
  }
  tamper(hd, HD, (c) => { c["901"] = { class_type: "PatchSageAttention", inputs: { model: ["4", 0], backend: "sage" } }; }, /node 901 PatchSageAttention must be removed/, "hd 挂 Sage");
  tamper(single, SINGLE, (c) => { delete c["901"]; }, /node 901 != PatchSageAttention/, "single 缺 Sage");
  tamper(single, SINGLE, (c) => { c["901"]!.inputs.backend = "sage3"; }, /node 901 must be PatchSageAttention/, "Sage backend 漂移");
  tamper(single, SINGLE, (c) => { c["901"]!.inputs.model = ["1", 0]; }, /node 901 must be PatchSageAttention/, "Sage 必须接 4");
  tamper(fast, FAST, (c) => { c["213"] = { class_type: "FaceDetailer", inputs: { model: ["901", 0] } }; }, /node 213 must be removed \(single-fast\)/, "fast 挂修脸");
  tamper(single, SINGLE, (c) => { c["11"]!.inputs.steps = 32; }, /node 11\.steps must be 40/, "single Stage 1 步数");
  tamper(fast, FAST, (c) => { c["11"]!.inputs.steps = 40; }, /node 11\.steps must be 32/, "fast Stage 1 步数");
  tamper(single, SINGLE, (c) => { c["27"]!.inputs.cfg = 4.5; }, /node 27\.cfg must be 3/, "single Stage 2a cfg");
  tamper(fast, FAST, (c) => { c["27"]!.inputs.steps = 20; }, /node 27\.steps must be 12/, "fast Stage 2a 步数");
  tamper(single, SINGLE, (c) => { c["23"]!.inputs.scale_by = 0.3; }, /node 23\.scale_by must be 0\.35/, "single Stage 2a 倍率");
  tamper(fast, FAST, (c) => { c["23"]!.inputs.scale_by = 0.35; }, /node 23\.scale_by must be 0\.3/, "fast Stage 2a 倍率");
  tamper(fast, FAST, (c) => { c["10"]!.inputs.width = 832; c["10"]!.inputs.height = 1104; }, /node 10\.width must be 912/, "fast 分辨率不得回退 832×1104");
  tamper(single, SINGLE, (c) => { c["10"]!.inputs.width = 912; c["10"]!.inputs.height = 1216; }, /node 10\.width must be 1200/, "single 必须是 V8 1200×1600");
  tamper(single, SINGLE, (c) => { c["7"]!.inputs.prompt = "no slot"; }, /node 7\.prompt must be a non-empty string containing/, "节点 7 正向缺 {{PROMPT}} 槽位");
  tamper(single, SINGLE, (c) => { c["7"]!.inputs.prompt = ""; }, /node 7\.prompt must be a non-empty string containing/, "节点 7 正向不得为空");
  tamper(single, SINGLE, (c) => { c["7"]!.inputs.prompt = "{{PROMPT}}, {{LAYOUT_PROMPT}}"; }, /node 7\.prompt must not contain/, "节点 7 正向不得含 {{LAYOUT_PROMPT}}");
  tamper(single, SINGLE, (c) => { c["7"]!.inputs.text = c["7"]!.inputs.prompt; delete c["7"]!.inputs.prompt; }, /node 7 text key must be inputs\.prompt/, "文本键必须是 inputs.prompt");
  tamper(fast, FAST, (c) => { c["8"]!.inputs.prompt = `x ${PROMPT_SLOT}`; }, /node 8\.prompt must not contain/, "节点 8 负向不得含 {{PROMPT}}");
  tamper(fast, FAST, (c) => { c["8"]!.inputs.prompt = 5; }, /node 8\.prompt must be a string/, "节点 8 负向必须是字符串");
  tamper(single, SINGLE, (c) => { c["213"]!.inputs.model = ["4", 0]; }, /node 213\.model must be/, "single 修脸必须接 901");
  tamper(single, SINGLE, (c) => { c["213"]!.inputs.denoise = 0.5; }, /node 213\.denoise must be 0\.34/, "修脸 denoise 红线");
  tamper(single, SINGLE, (c) => { c["27"]!.inputs.denoise = 0.45; }, /node 27\.denoise must be 0\.32/, "Stage 2a denoise 红线");
  tamper(hd, HD, (c) => { c["11"]!.inputs.model = ["901", 0]; }, /node 11\.model must be/, "hd 采样器必须直连 4");
  tamper(single, SINGLE, (c) => { c["7"]!.inputs.model = ["901", 0]; }, /node 7\.model must be/, "7 必须接 4");
  tamper(single, SINGLE, (c) => { c["1"]!.inputs.weight_dtype = "fp8_e4m3fn"; }, /node 1\.weight_dtype must be "default"/, "UNET 必须 BF16");
  tamper(single, SINGLE, (c) => { c["1"]!.inputs.unet_name = "DeltaMix 3.8B V8.safetensors"; }, /node 1\.unet_name must be/, "底模漂移");
  tamper(single, SINGLE, (c) => { c["310"] = { class_type: "DeltaMixQ35LoraLoader", inputs: { model: ["1", 0] } }; }, /node 310 DeltaMixQ35LoraLoader must be removed/, "静态 0-LoRA");
  tamper(single, SINGLE, (c) => { c["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } }; }, /node 95 must be removed \(non-hd\)/, "single 挂 HD");
  tamper(hd, HD, (c) => { c["97"]!.inputs.scale_by = 0.3; }, /node 97\.scale_by must be 0\.375/, "HD 1.5×");
  tamper(single, SINGLE, (c) => { c["9"] = { class_type: "PreviewImage", inputs: { images: ["213", 0] } }; }, /node 9 PreviewImage must be removed/, "single 不得含预览节点");
  tamper(single, SINGLE, (c) => { c["72"] = { class_type: "KSampler", inputs: { ...c["27"]!.inputs, denoise: 0.3 } }; }, /exactly two KSamplers/, "第三个 KSampler");
  tamper(single, SINGLE, (c) => { c["213"]!.inputs.positive = ["999", 0]; }, /node 213\.positive must be/, "断链");

  // 调词不触发契约：任意一档改成任意合法正负词（含前缀 / 后缀 / 空负向）只改该档 JSON，校验只看结构、零 TS / 零测试改动
  for (const [file, variant] of [["single-fast.json", FAST], ["single.json", SINGLE], ["single-hd.json", HD]] as const) {
    for (const [positive, negative] of [["head, {{PROMPT}}, tail", "neg a, neg b"], ["{{PROMPT}}", ""], ["{{PROMPT}}, ", "neg"]] as const) {
      const retuned = load(file);
      retuned["7"]!.inputs.prompt = positive;
      retuned["8"]!.inputs.prompt = negative;
      assert.doesNotThrow(() => validateAnimaQ35Template(retuned, variant), `${file} 调词 ${JSON.stringify([positive, negative])} 不得触发契约失败`);
    }
  }

  // 运行时不变量同样拦截漂移
  const drifted = structuredClone(anima38bQ35Backend.buildGraph({ ...base, mode: "single", fast: false, hd: false }).graph);
  drifted["902"] = { class_type: "AnimaFirstBlockCache", inputs: { model: ["901", 0] } };
  assert.throws(() => validateAnimaQ35RuntimeInvariants(drifted, SINGLE), /node 902 must be removed/);
  const bypass = structuredClone(anima38bQ35Backend.buildGraph({ ...base, mode: "single", fast: false, hd: false }).graph);
  bypass["11"]!.inputs.model = ["4", 0];
  assert.throws(() => validateAnimaQ35RuntimeInvariants(bypass, SINGLE), /node 11 KSampler\.model must take 901 output/);
  const leaked = structuredClone(anima38bQ35Backend.buildGraph({ ...base, mode: "single", fast: false, hd: false }).graph);
  leaked["7"]!.inputs.prompt = `leaked, ${PROMPT_SLOT}`;
  assert.throws(() => validateAnimaQ35RuntimeInvariants(leaked, SINGLE), /node 7 leaks prompt slot/);
  const hdSage = structuredClone(anima38bQ35Backend.buildGraph({ ...base, mode: "single", fast: false, hd: true }).graph);
  hdSage["901"] = { class_type: "PatchSageAttention", inputs: { model: ["4", 0], backend: "sage" } };
  assert.throws(() => validateAnimaQ35RuntimeInvariants(hdSage, HD), /node 901 PatchSageAttention must be removed/);
});

test("engine 模型与 LoRA 清单预检：兼容 AnimaQ35V3ClipLoader.input.optional.native_model 与 DeltaMixQ35LoraLoader", async () => {
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  let nativeModels = ["qwen_3_06b_base.safetensors", "qwen35_4b.safetensors"];
  let loras = ["claude_girl_anima_lora_clean.safetensors"];
  let submitted = 0;

  const objectInfo: Record<string, unknown> = {
    UNETLoader: { input: { required: { unet_name: [[Q35_UNET]] } } },
    VAELoader: { input: { required: { vae_name: [["qwen_image_vae.safetensors"]] } } },
    UpscaleModelLoader: { input: { required: { model_name: ["COMBO", { options: ["4x-AnimeSharp.safetensors", "4x_IllustrationJaNai_V1_DAT2_190k.pth"] }] } } },
    AnimaQ35V3Attach: { input: { required: { connector: [["anima_connector_only.safetensors"]] } } },
    UltralyticsDetectorProvider: { input: { required: { model_name: [["bbox/face_yolov8m.pt"]] } } },
  };

  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/queue") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (url.pathname === "/object_info/AnimaQ35V3ClipLoader") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        AnimaQ35V3ClipLoader: {
          input: {
            required: { qwen35_model: [["qwen35_4b.safetensors", "qwen_3_06b_base.safetensors"]] },
            optional: { native_model: [nativeModels] },
          },
        },
      }));
      return;
    }
    if (url.pathname === "/object_info/LoraLoader") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ LoraLoader: { input: { required: { lora_name: [loras] } } } }));
      return;
    }
    if (url.pathname.startsWith("/object_info/")) {
      const cls = decodeURIComponent(url.pathname.slice("/object_info/".length));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ [cls]: objectInfo[cls] }));
      return;
    }
    if (url.pathname === "/prompt" && req.method === "POST") {
      submitted++;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { prompt_id?: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: body.prompt_id ?? `p-${submitted}` }));
      });
      return;
    }
    if (url.pathname.startsWith("/history/")) {
      const pid = url.pathname.slice("/history/".length);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        [pid]: {
          status: { status_str: "success", completed: true },
          outputs: { "9": { images: [{ filename: "out.png", subfolder: "", type: "temp" }] } },
        },
      }));
      return;
    }
    if (url.pathname === "/view") {
      res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
      res.end(PNG);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    const built = anima38bQ35Backend.buildGraph({
      mode: "fast", fast: true, hd: false, prompt: "smile", width: 1200, height: 1600, role: ROLE,
    });
    const out = await execGraph(`http://127.0.0.1:${port}`, built.graph, {
      deadline: 5000,
      outputNode: built.outputNode,
      outputType: built.outputType,
      extraModelFileFields: anima38bQ35Backend.extraModelFileFields,
      onSubmitted: () => {},
      noWsWake: true,
      pollIntervalMs: 10,
    });
    assert.ok(out.equals(PNG), "optional.native_model 存在时应顺利通过清单校验并出图");
    assert.equal(submitted, 1);

    // optional.native_model 缺目标文件时应报 missing 而非 invalid inventory
    nativeModels = ["qwen35_4b.safetensors"];
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, built.graph, {
        deadline: 5000,
        outputNode: built.outputNode,
        outputType: built.outputType,
        extraModelFileFields: anima38bQ35Backend.extraModelFileFields,
        onSubmitted: () => {},
        noWsWake: true,
        pollIntervalMs: 10,
      }),
      /ComfyUI model files missing:.*AnimaQ35V3ClipLoader qwen_3_06b_base\.safetensors/,
    );
    assert.equal(submitted, 1, "缺模型应在提交前拒绝");

    // DeltaMixQ35LoraLoader 缺 LoRA 文件时同样在提交前拒绝
    nativeModels = ["qwen_3_06b_base.safetensors", "qwen35_4b.safetensors"];
    loras = [];
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, built.graph, {
        deadline: 5000,
        outputNode: built.outputNode,
        outputType: built.outputType,
        extraModelFileFields: anima38bQ35Backend.extraModelFileFields,
        onSubmitted: () => {},
        noWsWake: true,
        pollIntervalMs: 10,
      }),
      /ComfyUI LoRA files missing:.*claude_girl_anima_lora_clean\.safetensors/,
    );
    assert.equal(submitted, 1, "缺 LoRA 应在提交前拒绝");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("Q35 NSFW 判定：显式 nsfw 开关优先，核心 tag 回落识别（下划线 / 加权形态归一），nude 负向前瞻防误触", () => {
  assert.equal(isQ35NsfwRequest({ nsfw: true, prompt: "1girl, solo, smile" }), true);
  assert.equal(isQ35NsfwRequest({ nsfw: false, prompt: "completely nude, sex" }), false, "nsfw:false 强制保持 SFW");
  assert.equal(
    isQ35NsfwRequest({ prompt: "sensitive, 1girl, solo, white bikini, swimsuit, beach, cleavage, blush, hug, kiss, lingerie" }),
    false,
    "泳装 / 轻度擦边必须留在 SFW",
  );
  assert.equal(
    isQ35NsfwRequest({ prompt: "1girl, nude lipstick, nude heels, unisex jacket, sussex street" }),
    false,
    "nude 修饰词与 unisex / sussex 不得误触",
  );
  for (const prompt of ["1girl, completely_nude, 1boy, doggy_style", "spread_pussy", "upright_straddle", "(sex:1.1)", "(sex)"]) {
    assert.equal(isQ35NsfwRequest({ prompt }), true, prompt);
  }
  assert.equal(isQ35NsfwRequest({ prompt: "1girl, solo", description: "missionary sex" }), true);
  assert.equal(isQ35NsfwRequest({ prompt: "1girl, solo", roleInject: "naked" }), true, "role.inject 参与回落判定");
  assert.equal(isQ35NsfwRequest({ prompt: "1girl, solo", roleInject: "large_breasts, mature_female" }), false);
});

test("Q35 NSFW：正负向槽里的游离 explicit 评级 tag 只在 NSFW 模式被剥掉，其余 token（含 (sex) / claude_girl / inexplicit）原样保留", () => {
  assert.equal(stripExplicitRatingTag("explicit, 1girl, completely nude, (sex)"), "1girl, completely nude, (sex)");
  assert.equal(stripExplicitRatingTag("1girl, explicit, 1boy, (explicit:1.2), bed"), "1girl, 1boy, bed");
  assert.equal(stripExplicitRatingTag("1girl, (sex), claude_girl, inexplicit"), "1girl, (sex), claude_girl, inexplicit");
});

test("Q35 NSFW 去油负向：17 词基线 + 正向（含下划线形态）冲突避让，只摘掉冲突词", () => {
  assert.equal(Q35_NSFW_STYLE_SUFFIX, "flat colors, masterpiece, absurdres");
  assert.deepEqual(
    [...Q35_NSFW_NEGATIVE_TOKENS],
    [
      "worst quality", "low quality", "score_1", "score_2", "score_3", "blurry", "jpeg artifacts", "sketch", "pubic hair",
      "old", "early", "mature female", "adult female", "dark theme", "large breasts", "shiny skin", "comic",
    ],
  );
  const full = Q35_NSFW_NEGATIVE_TOKENS.join(", ");
  assert.equal(
    buildQ35NsfwNegative("1girl, solo, completely nude"),
    "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sketch, pubic hair, old, early, mature female, adult female, dark theme, large breasts, shiny skin, comic",
  );
  assert.equal(full, buildQ35NsfwNegative("1girl, solo, completely nude"));

  const a = buildQ35NsfwNegative("1girl, huge_breasts, completely_nude, dark_theme");
  assert.ok(!a.includes("large breasts"), a);
  assert.ok(!a.includes("dark theme"), a);
  for (const kept of ["shiny skin", "mature female", "old", "early", "comic", "sketch"]) assert.ok(a.includes(kept), `${kept} 应保留：${a}`);

  const b = buildQ35NsfwNegative("1girl, mature_female, completely nude, comic");
  assert.ok(!b.includes("mature female"), b);
  assert.ok(!b.includes("adult female"), b);
  assert.ok(!b.includes("comic"), b);
  for (const kept of ["large breasts", "dark theme", "shiny skin"]) assert.ok(b.includes(kept), `${kept} 应保留：${b}`);

  const c = buildQ35NsfwNegative("1girl, sketch, monochrome, nude");
  assert.ok(!c.includes("sketch"), c);
  for (const kept of ["comic", "shiny skin"]) assert.ok(c.includes(kept), `${kept} 应保留：${c}`);
});

test("Q35 NSFW 槽位：SFW 原样返回；NSFW 剥 explicit、无 description 时 pos 并入正文（尾压恒在最后）、role.inject 参与冲突避让、调用方 promptProfile 覆盖默认", () => {
  const sfw = resolveQ35NsfwSlots({ prompt: "1girl, solo", description: "Golden sunlight.", body: ["1girl, solo"], pos: "sunset" });
  assert.equal(sfw.active, false);
  assert.deepEqual(sfw.body, ["1girl, solo"]);
  assert.equal(sfw.pos, "sunset");
  assert.deepEqual(sfw.afterSuffix, []);
  assert.equal(sfw.promptProfile, undefined);
  const sfwNoDesc = resolveQ35NsfwSlots({ prompt: "1girl, solo", description: "", body: ["1girl, solo"], pos: "sunset" });
  assert.deepEqual(sfwNoDesc.afterSuffix, ["sunset"], "SFW 无 description 时 pos 仍走 afterSuffix");

  const nsfw = resolveQ35NsfwSlots({
    nsfw: true,
    prompt: "explicit, 1girl, completely nude",
    description: "",
    body: ["explicit, 1girl, completely nude"],
    pos: "explicit, sunlight",
  });
  assert.equal(nsfw.active, true);
  assert.deepEqual(nsfw.body, ["1girl, completely nude", "sunlight"], "pos 并入正文 → 落在 styleSuffix 之前");
  assert.equal(nsfw.pos, undefined);
  assert.deepEqual(nsfw.afterSuffix, []);
  assert.equal(nsfw.promptProfile?.qualityPrefix, "");
  assert.equal(nsfw.promptProfile?.styleSuffix, Q35_NSFW_STYLE_SUFFIX);

  const withDesc = resolveQ35NsfwSlots({
    nsfw: true,
    prompt: "explicit, 1girl, completely nude",
    description: "On a bed.",
    body: ["explicit, 1girl, completely nude"],
    pos: "explicit, sunlight",
  });
  assert.deepEqual(withDesc.body, ["1girl, completely nude"]);
  assert.equal(withDesc.pos, "sunlight", "有 description 时 pos 留在 tag 区（Description: 之前）");
  assert.deepEqual(withDesc.afterSuffix, []);

  const guarded = resolveQ35NsfwSlots({
    nsfw: true,
    prompt: "1girl, completely nude",
    description: "",
    body: ["1girl, completely nude"],
    roleInject: "large_breasts",
  });
  assert.ok(!String(guarded.promptProfile?.negativeBaseline).includes("large breasts"), "role.inject 的 large breasts 不得被负向对抗");

  const overridden = resolveQ35NsfwProfile({
    nsfw: true,
    prompt: "1girl, completely nude",
    promptProfile: { qualityPrefix: "custom_pre", negativeBaseline: "custom_neg" },
  });
  assert.equal(overridden.active, true);
  assert.equal(overridden.promptProfile?.qualityPrefix, "custom_pre");
  assert.equal(overridden.promptProfile?.negativeBaseline, "custom_neg");
  assert.equal(overridden.promptProfile?.styleSuffix, Q35_NSFW_STYLE_SUFFIX, "未定义的字段仍走 Q35 NSFW 默认");
});

test("双模式切换：NSFW 激活时（显式 nsfw:true 或核心 tag 回落）Q35 剥 explicit、丢默认画质前缀、挂平涂尾压并换去油负向；nsfw:false 强制 SFW 零漂移", () => {
  const base = { mode: "single" as const, fast: false, hd: false, width: 1200, height: 1600 };
  const sfw = anima38bQ35Backend.buildGraph({ ...base, prompt: "1girl, smile" }).graph;
  assert.equal(sfw["7"]!.inputs.prompt, pos("1girl, smile"), "默认 SFW 逐字不变");
  assert.equal(sfw["8"]!.inputs.prompt, neg(), "SFW 负向沿用该档 JSON 基线");

  const auto = anima38bQ35Backend.buildGraph({ ...base, prompt: "explicit, 1girl, completely nude, bed" }).graph;
  assert.equal(auto["7"]!.inputs.prompt, "1girl, completely nude, bed, flat colors, masterpiece, absurdres");
  assert.equal(auto["8"]!.inputs.prompt, [...Q35_NSFW_NEGATIVE_TOKENS].join(", "));

  const forced = anima38bQ35Backend.buildGraph({ ...base, nsfw: true, prompt: "1girl, smile" }).graph;
  assert.equal(forced["7"]!.inputs.prompt, "1girl, smile, flat colors, masterpiece, absurdres");
  assert.equal(forced["8"]!.inputs.prompt, [...Q35_NSFW_NEGATIVE_TOKENS].join(", "));

  const off = anima38bQ35Backend.buildGraph({ ...base, nsfw: false, prompt: "explicit, 1girl, completely nude, bed" }).graph;
  assert.equal(off["7"]!.inputs.prompt, pos("explicit, 1girl, completely nude, bed"), "nsfw:false 强制保持 SFW");
  assert.equal(off["8"]!.inputs.prompt, neg());
});

test("双模式槽位：NSFW 下 pos 直通词与 role.inject 参与冲突避让、Description: 恒在 styleSuffix 之前、neg 直通词追加在去油负向之后", () => {
  const base = { mode: "single" as const, fast: false, hd: false, width: 1200, height: 1600 };
  const withDesc = anima38bQ35Backend.buildGraph({
    ...base,
    nsfw: true,
    prompt: "explicit, 1girl, completely nude",
    description: "On a bed.",
    pos: "explicit, sunlight",
    neg: "extra_bad",
    role: { inject: "large_breasts, claude_girl" },
  }).graph;
  const p = String(withDesc["7"]!.inputs.prompt);
  assert.ok(!p.includes("explicit"), p);
  assert.ok(p.endsWith("Description: On a bed. flat colors, masterpiece, absurdres"), p);
  assert.ok(p.indexOf("sunlight") < p.indexOf("Description:"), p);
  assert.ok(p.indexOf("large_breasts") < p.indexOf("Description:"), p);
  const n = String(withDesc["8"]!.inputs.prompt);
  assert.ok(!n.includes("large breasts"), n);
  assert.ok(n.startsWith("worst quality, low quality"), n);
  assert.ok(n.endsWith(", extra_bad"), n);

  const noDesc = anima38bQ35Backend.buildGraph({ ...base, nsfw: true, prompt: "1girl, completely nude", pos: "explicit, sunlight" }).graph;
  const p2 = String(noDesc["7"]!.inputs.prompt);
  assert.ok(!p2.includes("explicit"), p2);
  assert.ok(p2.endsWith(", sunlight, flat colors, masterpiece, absurdres"), p2);
});

test("nsfw 开关端到端：resolveDrawRequest 保留布尔值并透传给后端、非布尔值抛 draw_nsfw、云端 pickCloudDrawArgs 把 null 归一为省略", () => {
  const opts = { messages: {}, animaOnly: true, allowRef: false } as const;
  const resolved = resolveDrawRequest({ prompt: "1girl, solo", nsfw: true, model: "DeltaMix 3.8B Q35 V6" }, opts);
  assert.equal(resolved.nsfw, true);
  const g = buildDrawGraph(resolved).graph;
  assert.equal(String(g["7"]!.inputs.prompt), "1girl, solo, flat colors, masterpiece, absurdres");
  assert.equal(String(g["8"]!.inputs.prompt), [...Q35_NSFW_NEGATIVE_TOKENS].join(", "));

  const off = resolveDrawRequest({ prompt: "1girl, solo", nsfw: false, model: "DeltaMix 3.8B Q35 V6" }, opts);
  assert.equal(off.nsfw, false);
  assert.equal(String(buildDrawGraph(off).graph["7"]!.inputs.prompt), pos("1girl, solo"), "nsfw:false 逐字保持 SFW");

  const omitted = resolveDrawRequest({ prompt: "1girl, solo", model: "DeltaMix 3.8B Q35 V6" }, opts);
  assert.ok(!Object.hasOwn(omitted, "nsfw"), "未传 nsfw 时不得凭空出现该键");

  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", nsfw: "yes" as unknown as boolean, model: "DeltaMix 3.8B Q35 V6" }, opts),
    /draw_nsfw/,
  );

  assert.equal(pickCloudDrawArgs({ prompt: "1girl", nsfw: null }, {}).nsfw, undefined);
  assert.equal(pickCloudDrawArgs({ prompt: "1girl", nsfw: true }, {}).nsfw, true);
  assert.equal(pickCloudDrawArgs({ prompt: "1girl", nsfw: false }, {}).nsfw, false);
});

test("nsfw 形态闸：validateDrawArgs 负责校验（null 视同未传、非布尔抛 draw_nsfw），resolveDrawRequest 只在布尔时写入", () => {
  const opts = { messages: {}, animaOnly: true, allowRef: false } as const;
  assert.doesNotThrow(() => validateDrawArgs({ prompt: "1girl, solo", nsfw: null as unknown as boolean }, {}));
  assert.throws(() => validateDrawArgs({ prompt: "1girl, solo", nsfw: "yes" as unknown as boolean }, {}), /draw_nsfw/);

  const resolved = resolveDrawRequest({ prompt: "1girl, solo", nsfw: null as unknown as boolean, model: "DeltaMix 3.8B Q35 V6" }, opts);
  assert.equal(resolved.nsfw, undefined, "null 视同未传");
  assert.ok(!Object.hasOwn(resolved, "nsfw"), "null 不得写入 nsfw 键");
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", nsfw: "yes" as unknown as boolean, model: "DeltaMix 3.8B Q35 V6" }, opts),
    /draw_nsfw/,
  );
});

test("Q35 NSFW 回落识别：连字符归一 + nude / naked 非人体短语负向前瞻不误触；doggy-style / doggystyle / cowgirl position 正确触发", () => {
  for (const description of [
    "A girl wears a nude-colored dress.",
    "She applies nude-toned makeup.",
    "Close-up of nude lips.",
    "Naked branches stretch over the road.",
  ]) {
    assert.equal(isQ35NsfwRequest({ prompt: "1girl, solo", description }), false, description);
  }
  for (const prompt of ["1girl, doggy-style", "1girl, doggystyle", "1girl, cowgirl position"]) {
    assert.equal(isQ35NsfwRequest({ prompt }), true, prompt);
  }
});

test("Q35 NSFW 去油负向：pubic hair / shiny skin 冲突词在正向命中时被摘掉", () => {
  const neg = buildQ35NsfwNegative("1girl, pubic_hair, shiny_skin, sex");
  assert.ok(!neg.includes("pubic hair"), neg);
  assert.ok(!neg.includes("shiny skin"), neg);
  for (const kept of ["worst quality", "large breasts", "comic"]) assert.ok(neg.includes(kept), `${kept} 应保留：${neg}`);
});

test("Q35 NSFW 剥 explicit：严格括号配对，半边括号段零破坏", () => {
  const out = stripExplicitRatingTag("(explicit, completely nude:1.1), (sex, explicit), (explicit:1.2), explicit, 1girl");
  assert.ok(out.includes("(explicit, completely nude:1.1)"), out);
  assert.ok(out.includes("(sex, explicit)"), out);
  assert.ok(!out.includes("(explicit:1.2)"), out);
  assert.ok(!/(^|,\s*)explicit(,|$)/.test(out), out);
  assert.ok(out.includes("1girl"), out);
});

test("/draw-direct 直通参数：白名单放行 nsfw 且保留 false", () => {
  assert.equal(DRAW_DIRECT_ALLOWED_KEYS.has("nsfw"), true);
  assert.equal(pickDrawDirectArgs({ model: "DeltaMix 3.8B Q35 V6", nsfw: false }).nsfw, false);
});
