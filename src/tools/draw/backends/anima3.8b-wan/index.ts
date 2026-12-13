/**
 * Wan 2.7 + DeltaMix 3.8B V8 混合独立后端（anima3.8b-wan）：3 份显式 WYSIWYG 0-LoRA JSON + 薄动态注入器。
 * - `single-fast.json`："50" YugangDashScopeImage → "51" VAEEncode → 26 步 V8 (d=0.75, 901 + 902 fast + 101) → 1.4× 16 步；
 * - `single.json`："50" → "51" → 30 步 V8 (d=0.75, 901 + 902 single + 101) → 1.4× 16 步 → 条件式 FaceDetailer (d=0.34)；
 * - `single-hd.json`：同 `single.json`（无 902）+ 静态 95–97 纯像素 1.5×（累计 2.1×）。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph } from "../../engine.ts";
import {
  calcRemoteFaceMaxArea,
  fitFastBaseSize,
  joinPromptSegments,
  LAYOUT_PROMPT_SLOT,
  normalizeAnimaPrompt,
  pickStage2aScaleByLongEdge,
  renderLayoutPromptTemplate,
  renderNegativeTemplate,
  renderPromptTemplate,
} from "../anima-primitives.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

export interface Anima38bWanTemplates {
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
}

const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;

const SINGLE_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["902", "AnimaFirstBlockCache"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["50", "YugangDashScopeImage"], ["51", "VAEEncode"],
  ["7", "KSampler"], ["9", "PreviewImage"], ["71", "CLIPTextEncode"], ["72", "KSampler"],
  ["91", "ImageUpscaleWithModel"], ["92", "ImageScaleBy"],
];

const SINGLE_BASE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["7", "CLIPTextEncode"], ["8", "CLIPTextEncode"], ["50", "YugangDashScopeImage"], ["51", "VAEEncode"],
  ["11", "KSampler"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"],
  ["210", "UltralyticsDetectorProvider"], ["211", "SEGSRangeFilterDetailerHookProvider"],
  ["212", "CLIPTextEncode"], ["213", "FaceDetailer"], ["38", "SaveImage"],
];

const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_BASE_CONTRACT,
  ["902", "AnimaFirstBlockCache"],
];

const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_BASE_CONTRACT,
  ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

export const ANIMA38B_WAN_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1376, 1376],
  "3:4": [1200, 1600],
  "4:3": [1600, 1200],
  "2:3": [1120, 1680],
  "3:2": [1680, 1120],
  "9:16": [1040, 1840],
  "16:9": [1840, 1040],
  "9:19.5": [944, 2048],
};

const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";
const FAST_TARGET_PIXELS = 864 * 1152;
const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;
const REF_NAME_RE = /^yugang-ref-[a-f0-9-]{36}\.png$/;

type FbCacheProfile = "fast" | "single";
const FBCACHE_PROFILES: Readonly<Record<FbCacheProfile, Readonly<Record<string, number>>>> = {
  fast: { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
  single: { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 },
};

function validateAccelInvariants(graph: Graph): void {
  const unetIds: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") {
      throw new Error(`draw anima3.8b-wan contract mismatch: node ${id} ModelSamplingAuraFlow must be removed`);
    }
    if (node.class_type === "UNETLoader") {
      if (node.inputs.weight_dtype !== "default") {
        throw new Error(`draw anima3.8b-wan contract mismatch: node ${id} weight_dtype must be default (BF16)`);
      }
      unetIds.push(id);
    }
  }
  const sage = graph[SAGE_ATTENTION_NODE_ID];
  if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage") {
    throw new Error(`draw anima3.8b-wan contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must be PatchSageAttention(backend "sage")`);
  }
  const sageSrc = sage.inputs.model;
  if (!Array.isArray(sageSrc) || !unetIds.includes(String(sageSrc[0]))) {
    throw new Error(`draw anima3.8b-wan contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must take UNETLoader output`);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === SAGE_ATTENTION_NODE_ID) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && unetIds.includes(value[0])) {
        throw new Error(`draw anima3.8b-wan contract mismatch: node ${id} bypasses PatchSageAttention`);
      }
    }
  }
  const cache = graph[FIRST_BLOCK_CACHE_NODE_ID];
  if (!cache) return;
  if (
    cache.class_type !== "AnimaFirstBlockCache"
    || !Array.isArray(cache.inputs.model)
    || cache.inputs.model[0] !== SAGE_ATTENTION_NODE_ID
  ) {
    throw new Error(`draw anima3.8b-wan contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} must follow PatchSageAttention`);
  }
  const matchesAnyProfile = (Object.values(FBCACHE_PROFILES) as Array<Readonly<Record<string, number>>>).some(
    (profile) => Object.entries(profile).every(([key, value]) => cache.inputs[key] === value),
  );
  if (!matchesAnyProfile) {
    throw new Error(`draw anima3.8b-wan contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} params locked`);
  }
}

export function validateAnima38bWanTemplates(
  templates: Anima38bWanTemplates = {
    singleFast: SINGLE_FAST_TEMPLATE,
    single: SINGLE_TEMPLATE,
    singleHd: SINGLE_HD_TEMPLATE,
  },
  expectedUnet = "DeltaMix 3.8B V8.safetensors",
): void {
  const checks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>, number, number, FbCacheProfile | undefined]> = [
    ["single-fast", templates.singleFast, SINGLE_FAST_CONTRACT, 26, 16, "fast"],
    ["single", templates.single, SINGLE_CONTRACT, 30, 16, "single"],
    ["single-hd", templates.singleHd, SINGLE_HD_CONTRACT, 30, 16, undefined],
  ];
  for (const [name, g, contract, stage1Steps, stage2aSteps, expectCache] of checks) {
    for (const [id, cls] of contract) {
      if (g[id]?.class_type !== cls) {
        throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: node ${id} != ${cls}`);
      }
    }
    if (g["1"]?.inputs.unet_name !== expectedUnet) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: unet`);
    }
    if (!String(g["50"]?.inputs.prompt).includes(LAYOUT_PROMPT_SLOT)) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: node 50 missing ${LAYOUT_PROMPT_SLOT}`);
    }
    const s1 = name === "single-fast" ? g["7"] : g["11"];
    if (s1?.inputs.denoise !== 0.75 || s1?.inputs.steps !== stage1Steps) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: stage1 sampler`);
    }
    const s2a = name === "single-fast" ? g["72"] : g["27"];
    if (s2a?.inputs.denoise !== 0.32 || s2a?.inputs.steps !== stage2aSteps) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: stage2a sampler`);
    }
    if (g["213"] && (g["213"].inputs.denoise !== 0.34 || g["213"].inputs.steps !== 16)) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: FaceDetailer`);
    }
    validateAccelInvariants(g);
    const cache = g[FIRST_BLOCK_CACHE_NODE_ID];
    if (expectCache === undefined) {
      if (cache !== undefined) throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: must not have 902`);
    } else {
      const expected = FBCACHE_PROFILES[expectCache];
      if (!cache || !Object.entries(expected).every(([k, v]) => cache.inputs[k] === v)) {
        throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: expected 902 profile=${expectCache}`);
      }
    }
  }
}

validateAnima38bWanTemplates();

function validateSelfCheck(): void {
  const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
  const base = { prompt: "1girl, smile", layoutPrompt: "A smiling girl", width: 1200, height: 1600, hd: false } as const;
  for (const req of [
    { ...base, mode: "single" as const, fast: false },
    { ...base, mode: "single" as const, fast: false, hd: true },
    { ...base, mode: "fast" as const, fast: true },
    { ...base, mode: "ref" as const, fast: false, refInputName },
    { ...base, mode: "ref" as const, fast: true, refInputName },
    { ...base, mode: "ref" as const, fast: false, hd: true, refInputName },
  ]) {
    const g = anima38bWanBackend.buildGraph(req).graph;
    validateAccelInvariants(g);
  }
}

export const anima38bWanBackend: DrawBackend = {
  id: "anima3.8b-wan",
  loraFamily: "anima-wan",
  defaultModelFile: "DeltaMix 3.8B V8.safetensors",
  ratioSizes: ANIMA38B_WAN_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  extraModelFileFields: {
    UltralyticsDetectorProvider: ["model_name"],
  },
  noRetryOnExecError: true,
  validateStartup(): void {
    validateAnima38bWanTemplates();
    validateSelfCheck();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    if (request.mode !== "single" && request.mode !== "fast" && request.mode !== "ref") {
      throw new Error(`unsupported draw mode: ${String(request.mode)}`);
    }
    if (request.role?.lora !== undefined) {
      throw new Error("anima3.8b-wan does not support role LoRA");
    }
    if (request.style !== undefined) {
      throw new Error("anima3.8b-wan does not support style LoRA");
    }
    if (
      !Number.isInteger(request.width) || !Number.isInteger(request.height)
      || request.width < 256 || request.width > 2560
      || request.height < 256 || request.height > 2560
      || request.width % 8 !== 0 || request.height % 8 !== 0
    ) {
      throw new Error("invalid canvas size");
    }

    const isFast = request.mode === "fast" || (request.mode === "ref" && request.fast === true);
    const isHd = !isFast && request.hd === true;
    const g = structuredClone(isFast ? SINGLE_FAST_TEMPLATE : isHd ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);

    if (request.mode === "ref") {
      const inputName = request.refInputName;
      if (!inputName || !REF_NAME_RE.test(inputName)) {
        throw new Error("invalid draw input name");
      }
      g["52"] = { class_type: "LoadImage", inputs: { image: inputName } };
      g["50"].inputs.reference_image = ["52", 0];
      g["50"].inputs.match_reference_aspect = true;
    }

    g["1"].inputs.unet_name = request.modelFile ?? anima38bWanBackend.defaultModelFile;

    const [wanW, wanH] = isFast
      ? fitFastBaseSize(request.width, request.height, FAST_TARGET_PIXELS)
      : [request.width, request.height];
    g["50"].inputs.width = wanW;
    g["50"].inputs.height = wanH;
    const seed = request.seed ?? randomBytes(4).readUInt32BE(0);
    g["50"].inputs.seed = seed;

    const rawLayout = request.layoutPrompt?.trim() ? request.layoutPrompt.trim() : request.prompt;
    g["50"].inputs.prompt = renderLayoutPromptTemplate(String(g["50"].inputs.prompt), rawLayout);

    // 严禁自动补 `1girl, solo, ` 前缀，以免覆盖 Wan 打底的多人/风景构图
    const stripScoreTags = request.promptProfile?.stripScoreTags;
    const normPrompt = normalizeAnimaPrompt(request.prompt, { stripScoreTags });
    const tplOpts = {
      stripScoreTags,
      prefixOverride: request.promptProfile?.qualityPrefix,
      suffixOverride: request.promptProfile?.styleSuffix,
      beforeSuffix: [request.pos],
    };

    if (isFast) {
      g["4"].inputs.text = renderPromptTemplate(String(g["4"].inputs.text), [normPrompt], tplOpts);
      g["71"].inputs.text = renderPromptTemplate(String(g["71"].inputs.text), [normPrompt], tplOpts);
      g["5"].inputs.text = renderNegativeTemplate(String(g["5"].inputs.text), {
        overrideBase: request.promptProfile?.negativeBaseline,
        neg: request.neg,
        stripScoreTags,
      });
      g["7"].inputs.seed = seed;
      g["72"].inputs.seed = randomBytes(4).readUInt32BE(0);
      g["92"].inputs.scale_by = pickStage2aScaleByLongEdge(wanW, wanH) / 4;
      return {
        graph: g,
        outputNode: "9",
        outputType: "temp",
        deadline: 240_000,
        workingVariant: "draw_fast",
        stageNodes: ["43", "91"],
      };
    }

    const positive = renderPromptTemplate(String(g["7"].inputs.text), [normPrompt], tplOpts);
    const negative = renderNegativeTemplate(String(g["8"].inputs.text), {
      overrideBase: request.promptProfile?.negativeBaseline,
      neg: request.neg,
      stripScoreTags,
    });
    g["7"].inputs.text = positive;
    g["25"].inputs.text = positive;
    g["8"].inputs.text = negative;
    g["26"].inputs.text = negative;
    g["11"].inputs.seed = seed;
    g["27"].inputs.seed = randomBytes(4).readUInt32BE(0);
    g["213"].inputs.seed = randomBytes(4).readUInt32BE(0);

    const stage2aScale = pickStage2aScaleByLongEdge(wanW, wanH);
    g["23"].inputs.scale_by = stage2aScale / 4;
    const stage2aW = Math.round(wanW * stage2aScale);
    const stage2aH = Math.round(wanH * stage2aScale);
    g["211"].inputs.max_value = calcRemoteFaceMaxArea(stage2aW, stage2aH, DETAILER_CROP_FACTOR, DETAILER_MAX_FACE_RATIO);
    g["212"].inputs.text = renderPromptTemplate(
      String(g["212"].inputs.text),
      [],
      {
        stripScoreTags,
        prefixOverride: request.promptProfile?.qualityPrefix !== undefined
          ? joinPromptSegments([request.promptProfile.qualityPrefix, "detailed eyes, detailed face"])
          : undefined,
      },
    );

    return {
      graph: g,
      outputNode: "38",
      outputType: "output",
      deadline: request.mode === "ref" ? 480_000 : 1_500_000,
      workingVariant: request.mode === "ref" ? "draw" : "draw_interaction",
      stageNodes: undefined,
      stageMap: {
        sketch: ["14", "22"],
        refine: ["22", "27"],
        detail: isHd ? ["213", "96"] : ["213"],
      },
    };
  },
};
