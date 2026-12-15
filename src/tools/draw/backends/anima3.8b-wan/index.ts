/**
 * Wan 2.7 + DeltaMix 3.8B V8 混合独立后端（anima3.8b-wan）：5 份显式 WYSIWYG 0-LoRA JSON + 薄动态注入器。
 * - `single-fast.json`："50" YugangDashScopeImage → "51" VAEEncode → 26 步 V8 (d=0.75, 901 + 902 fast + 101) → 1.4× 16 步；
 * - `single.json`："50" → "51" → 30 步 V8 (d=0.75, 901 + 902 single + 101) → 1.4× 16 步 → 条件式 FaceDetailer (d=0.34)；
 * - `single-hd.json`：同 `single.json`（无 902）+ 静态 95–97 纯像素 1.5×（累计 2.1×）；
 * - `card.json`：角色卡单段抛光（跳 Stage 1，"50" 接 2–6 张参考图直连 "22" → 40 步 V8 / cfg 4.0 / HaDeS / d=0.40 → FaceDetailer）；
 * - `card-hd.json`：同 `card.json`（无 902）+ 静态 95–97 纯像素 1.5×。
 * 动态注入器仅在非角色卡单人路径（single / fast / hd / ref）按 `request.role` 按需挂载：
 * - `role.lora` 存在时在无冲突号段 "310" 挂 `AnimaLoRARemapTagLoader`（接 902/901 之后、CLIPLoader "2" 之后），下游 model / CLIP 消费者全部改接 ["310", 0] / ["310", 1]；
 * - `role.inject` 非空时去重后经 insertRoleAfterSubjectCount 并入 V8 正向词（保留下划线与全角触发词，Wan 2.7 节点 "50" 的 layoutPrompt 永不改动）；
 * - 无 `request.role` 时图拓扑与文案与 0-LoRA 静态 JSON 100% 字节级一致。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link } from "../../engine.ts";
import {
  assertValidAnimaLora,
  calcRemoteFaceMaxArea,
  createAnimaLoraNode,
  escapeInjected,
  fitFastBaseSize,
  insertRoleAfterSubjectCount,
  isMultiSubjectPrompt,
  joinPromptSegments,
  LAYOUT_PROMPT_SLOT,
  normalizeAnimaPrompt,
  normalizeTagForm,
  pickStage2aScaleByLongEdge,
  renderLayoutPromptTemplate,
  renderNegativeTemplate,
  renderPromptTemplate,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

export interface Anima38bWanTemplates {
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
  readonly card: Graph;
  readonly cardHd: Graph;
}

const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;
const CARD_TEMPLATE = JSON.parse(readFileSync(new URL("./card.json", import.meta.url)).toString("utf8")) as Graph;
const CARD_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./card-hd.json", import.meta.url)).toString("utf8")) as Graph;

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

const CARD_BASE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["50", "YugangDashScopeImage"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["24", "VAEEncode"], ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"],
  ["28", "VAEDecode"], ["210", "UltralyticsDetectorProvider"], ["211", "SEGSRangeFilterDetailerHookProvider"],
  ["212", "CLIPTextEncode"], ["213", "FaceDetailer"], ["38", "SaveImage"],
];

const CARD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...CARD_BASE_CONTRACT,
  ["902", "AnimaFirstBlockCache"],
];

const CARD_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...CARD_BASE_CONTRACT,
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
const CARD_NAME_RE = /^yugang-(card|style)-[a-z0-9_-]+-[a-f0-9]{12}\.(?:png|jpg)$/;
const CARD_REF_SLOTS = [
  "reference_image",
  "reference_image_2",
  "reference_image_3",
  "reference_image_4",
  "reference_image_5",
  "reference_image_6",
] as const;
const CARD_LORA_NODE_BASE = 310;
const CARD_LORA_MIN_WEIGHT = 0.4;
const CARD_LORA_MAX_WEIGHT = 0.6;
const MAX_CARD_LORAS = 3;
/** 无角色卡单人路径的角色 LoRA 挂载节点（与角色卡路径的 310..312 同号段，两者互斥永不同时出现）。 */
const ROLE_LORA_NODE_ID = "310";
const ROLE_LORA_ERROR = "invalid draw lora";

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
    card: CARD_TEMPLATE,
    cardHd: CARD_HD_TEMPLATE,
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

  const cardChecks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>, FbCacheProfile | undefined]> = [
    ["card", templates.card, CARD_CONTRACT, "single"],
    ["card-hd", templates.cardHd, CARD_HD_CONTRACT, undefined],
  ];
  for (const [name, g, contract, expectCache] of cardChecks) {
    for (const [id, cls] of contract) {
      if (g[id]?.class_type !== cls) {
        throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: node ${id} != ${cls}`);
      }
    }
    for (const bannedId of ["7", "8", "11", "14", "51"]) {
      if (g[bannedId] !== undefined) {
        throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: must skip Stage 1 node ${bannedId}`);
      }
    }
    if (g["1"]?.inputs.unet_name !== expectedUnet) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: unet`);
    }
    const wanPrompt = String(g["50"]?.inputs.prompt);
    if (!wanPrompt.includes(LAYOUT_PROMPT_SLOT) || wanPrompt.includes("flat cel-shaded")) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: node 50 prompt`);
    }
    if (g["50"]?.inputs.match_reference_aspect !== false) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: match_reference_aspect must be false`);
    }
    const s2a = g["27"];
    if (
      !s2a
      || s2a.inputs.steps !== 40
      || s2a.inputs.cfg !== 4
      || s2a.inputs.sampler_name !== "dpmpp_2m"
      || s2a.inputs.scheduler !== "sgm_uniform"
      || s2a.inputs.denoise !== 0.4
      || !Array.isArray(s2a.inputs.model)
      || s2a.inputs.model[0] !== "101"
    ) {
      throw new Error(`draw anima3.8b-wan ${name} workflow contract mismatch: sampler 27`);
    }
    if (g["213"].inputs.denoise !== 0.34 || g["213"].inputs.steps !== 16) {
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
  const cardRefNames = [
    "yugang-card-claude-0123456789ab.jpg",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];
  const base = { prompt: "1girl, smile", layoutPrompt: "A smiling girl", width: 1200, height: 1600, hd: false } as const;
  for (const req of [
    { ...base, mode: "single" as const, fast: false },
    { ...base, mode: "single" as const, fast: false, hd: true },
    { ...base, mode: "fast" as const, fast: true },
    { ...base, mode: "ref" as const, fast: false, refInputName },
    { ...base, mode: "ref" as const, fast: true, refInputName },
    { ...base, mode: "ref" as const, fast: false, hd: true, refInputName },
    { ...base, mode: "single" as const, fast: false, cardRefNames },
    { ...base, mode: "single" as const, fast: false, hd: true, cardRefNames },
    { ...base, mode: "fast" as const, fast: true, cardRefNames },
  ]) {
    const g = anima38bWanBackend.buildGraph(req).graph;
    validateAccelInvariants(g);
  }
}

function buildCardGraph(request: DrawBuildRequest): DrawBuiltGraph {
  if (request.mode === "ref") {
    throw new Error("character cards cannot be combined with ref mode");
  }
  if (request.role?.lora !== undefined) {
    throw new Error("character cards cannot be combined with role LoRA");
  }
  const isFast = request.fast === true || request.mode === "fast";
  const isHd = request.hd === true;
  if (isFast && isHd) {
    throw new Error("character cards do not support fast + hd together (互斥)");
  }

  const refs = request.cardRefNames ?? [];
  if (refs.length === 0 || refs.length > CARD_REF_SLOTS.length) {
    throw new Error(`invalid cardRefNames count: ${refs.length}`);
  }
  for (const refName of refs) {
    if (!CARD_NAME_RE.test(refName)) {
      throw new Error(`invalid card ref name: ${refName}`);
    }
  }

  const cardLoras = request.cardLoras ?? [];
  if (cardLoras.length > MAX_CARD_LORAS) {
    throw new Error(`too many cardLoras: ${cardLoras.length}`);
  }
  for (const lora of cardLoras) {
    assertValidAnimaLora(lora.file, lora.weight, "invalid card lora");
    if (lora.weight < CARD_LORA_MIN_WEIGHT || lora.weight > CARD_LORA_MAX_WEIGHT) {
      throw new Error(`invalid card lora weight: ${lora.weight}`);
    }
  }

  const g = structuredClone(isHd ? CARD_HD_TEMPLATE : CARD_TEMPLATE);
  g["1"].inputs.unet_name = request.modelFile ?? anima38bWanBackend.defaultModelFile;

  refs.forEach((refName, idx) => {
    const loadId = String(52 + idx);
    g[loadId] = { class_type: "LoadImage", inputs: { image: refName } };
    g["50"].inputs[CARD_REF_SLOTS[idx]!] = [loadId, 0];
  });
  g["50"].inputs.match_reference_aspect = false;

  const [wanW, wanH] = isFast
    ? fitFastBaseSize(request.width, request.height, FAST_TARGET_PIXELS)
    : [request.width, request.height];
  g["50"].inputs.width = wanW;
  g["50"].inputs.height = wanH;
  const seed = request.seed ?? randomBytes(4).readUInt32BE(0);
  g["50"].inputs.seed = seed;

  const rawLayout = request.layoutPrompt?.trim() ? request.layoutPrompt.trim() : request.prompt;
  g["50"].inputs.prompt = renderLayoutPromptTemplate(String(g["50"].inputs.prompt), rawLayout);

  let modelOut: Link = g[FIRST_BLOCK_CACHE_NODE_ID] ? [FIRST_BLOCK_CACHE_NODE_ID, 0] : [SAGE_ATTENTION_NODE_ID, 0];
  let clipOut: Link = ["2", 0];
  cardLoras.forEach((lora, idx) => {
    const loraNodeId = String(CARD_LORA_NODE_BASE + idx);
    g[loraNodeId] = createAnimaLoraNode(modelOut, clipOut, lora.file, lora.weight, "remap");
    modelOut = [loraNodeId, 0];
    clipOut = [loraNodeId, 1];
  });
  g["101"].inputs.model = modelOut;
  g["27"].inputs.model = ["101", 0];
  g["213"].inputs.model = modelOut;
  for (const clipId of ["25", "26", "212"]) g[clipId].inputs.clip = clipOut;
  g["213"].inputs.clip = clipOut;

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const normPrompt = normalizeAnimaPrompt(request.prompt, { stripScoreTags });
  const baseTokens = normPrompt.split(/[,.;!?]/).map((t) => t.trim()).filter(Boolean);
  const seenTokens = new Set(baseTokens.map((t) => t.toLowerCase()));
  const uniqueCardTags: string[] = [];
  for (const rawTag of request.cardPromptTags ?? []) {
    const cleaned = escapeInjected(normalizeTagForm(stripRoleSubjectTags(rawTag)));
    for (const part of cleaned.split(",")) {
      const tok = part.trim();
      if (!tok) continue;
      const lower = tok.toLowerCase();
      if (!seenTokens.has(lower)) {
        seenTokens.add(lower);
        uniqueCardTags.push(tok);
      }
    }
  }

  const mergedPrompt = uniqueCardTags.length > 0
    ? insertRoleAfterSubjectCount(normPrompt, uniqueCardTags.join(", "))
    : normPrompt;

  const tplOpts = {
    stripScoreTags,
    prefixOverride: request.promptProfile?.qualityPrefix,
    suffixOverride: request.promptProfile?.styleSuffix,
    beforeSuffix: [request.pos],
  };
  g["25"].inputs.text = renderPromptTemplate(
    String(g["25"].inputs.text),
    [mergedPrompt],
    tplOpts,
  );
  g["26"].inputs.text = renderNegativeTemplate(String(g["26"].inputs.text), {
    overrideBase: request.promptProfile?.negativeBaseline,
    neg: request.neg,
    stripScoreTags,
  });

  if (isFast) {
    g["27"].inputs.steps = 30;
  }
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
    deadline: isFast ? 600_000 : 1_500_000,
    workingVariant: isFast ? "draw_fast" : "draw_interaction",
    stageNodes: undefined,
    stageMap: {
      refine: ["22", "27"],
      detail: isHd ? ["213", "96"] : ["213"],
    },
  };
}

export const anima38bWanBackend: DrawBackend = {
  id: "anima3.8b-wan",
  loraFamily: "anima-wan",
  /** V8 精修段可挂 Anima 家族角色 LoRA；loraFamily 保持 anima-wan 以维持本地画图目录隔离。 */
  roleLoraFamily: "anima",
  defaultModelFile: "DeltaMix 3.8B V8.safetensors",
  ratioSizes: ANIMA38B_WAN_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    characterCards: true,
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

    if (request.cardRefNames && request.cardRefNames.length > 0) {
      return buildCardGraph(request);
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

    // 无角色卡单人路径：按需在 "310" 挂 Anima 家族角色 LoRA，下游 model / CLIP 消费者全部改接（Wan 2.7 节点 "50" 不经此模型，不受影响）
    const roleLora = request.role?.lora;
    if (roleLora !== undefined) {
      assertValidAnimaLora(roleLora.file, roleLora.weight, ROLE_LORA_ERROR);
      const baseModelNode = g[FIRST_BLOCK_CACHE_NODE_ID] ? FIRST_BLOCK_CACHE_NODE_ID : SAGE_ATTENTION_NODE_ID;
      g[ROLE_LORA_NODE_ID] = createAnimaLoraNode([baseModelNode, 0], ["2", 0], roleLora.file, roleLora.weight, "remap");
      const modelOut: Link = [ROLE_LORA_NODE_ID, 0];
      const clipOut: Link = [ROLE_LORA_NODE_ID, 1];
      if (isFast) {
        g["101"].inputs.model = modelOut;
        g["72"].inputs.model = modelOut;
        for (const clipId of ["4", "5", "71"]) g[clipId].inputs.clip = clipOut;
      } else {
        g["101"].inputs.model = modelOut;
        g["27"].inputs.model = modelOut;
        g["213"].inputs.model = modelOut;
        for (const clipId of ["7", "8", "25", "26", "212", "213"]) g[clipId].inputs.clip = clipOut;
      }
    }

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

    // 角色 inject：保留下划线与全角触发词（严禁经过会抹 `_` 的 normalizeAnimaPrompt），按 [,.;!?] 切分去重后并入 V8 正向词
    const roleInject = request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
    const baseTokens = normPrompt.split(/[,.;!?]/).map((t) => t.trim()).filter(Boolean);
    const seenTokens = new Set(baseTokens.map((t) => t.toLowerCase()));
    const uniqueRoleTags: string[] = [];
    for (const rawTag of roleInject.split(",")) {
      const tok = rawTag.trim();
      if (!tok) continue;
      const lower = tok.toLowerCase();
      if (!seenTokens.has(lower)) {
        seenTokens.add(lower);
        uniqueRoleTags.push(tok);
      }
    }
    const mergedPrompt = uniqueRoleTags.length > 0
      ? insertRoleAfterSubjectCount(normPrompt, uniqueRoleTags.join(", "))
      : normPrompt;

    if (isFast) {
      g["4"].inputs.text = renderPromptTemplate(String(g["4"].inputs.text), [mergedPrompt], tplOpts);
      g["71"].inputs.text = renderPromptTemplate(String(g["71"].inputs.text), [mergedPrompt], tplOpts);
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

    const positive = renderPromptTemplate(String(g["7"].inputs.text), [mergedPrompt], tplOpts);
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
    // FaceDetailer 只在单人和 roleInject 非空时带角色触发词（多人时传空，防止瞳色 / 发色串染到别的脸）
    const faceDetailerBody = roleInject && !isMultiSubjectPrompt(normPrompt) ? [roleInject] : [];
    g["212"].inputs.text = renderPromptTemplate(
      String(g["212"].inputs.text),
      faceDetailerBody,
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
