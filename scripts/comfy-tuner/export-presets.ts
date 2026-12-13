#!/usr/bin/env node
/**
 * 从 src/tools/draw/ 导出鱼缸 /draw 本地底模管线参数预设到 scripts/comfy-tuner/presets.json。
 *
 * 用法：
 *   node scripts/comfy-tuner/export-presets.ts          # 生成/覆盖 presets.json
 *   node scripts/comfy-tuner/export-presets.ts --check  # 仅校验现有 presets.json 是否最新
 */
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../src/paths.ts";
import { CONFIGURABLE_DRAW_BACKEND_IDS } from "../../src/tools/draw/backends/ids.ts";
import { getDrawBackend } from "../../src/tools/draw/backends/registry.ts";
import type { DrawRatio } from "../../src/tools/draw/backends/types.ts";
import type { Graph, NodeSpec } from "../../src/tools/draw/engine.ts";
import { DRAW_MODELS, type DrawModelSpec } from "../../src/tools/draw/models.ts";

type PresetMode = "single" | "fast" | "hd";

const RATIOS: readonly DrawRatio[] = ["1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "9:19.5"];
const DEFAULT_RATIO: DrawRatio = "3:4";
const MODE_FILES: Readonly<Record<PresetMode, string>> = {
  single: "single.json",
  fast: "single-fast.json",
  hd: "single-hd.json",
};
const PRESETS_PATH = path.join(REPO_ROOT, "scripts", "comfy-tuner", "presets.json");
const PROMPT_PLACEHOLDER = "{{PROMPT}}";

interface ModePreset {
  readonly unet_name: string;
  readonly clip: { readonly name: string; readonly type: string };
  readonly vae: string;
  readonly sampler_name: string;
  readonly scheduler: string;
  readonly steps: number;
  readonly cfg: number;
  readonly shift: number | null;
  readonly sage_attention: boolean;
  readonly negative: string;
  readonly positive_prefix: string;
  readonly positive_suffix: string;
  readonly positive_hint: string;
  readonly upscaler: string;
  readonly upscale_factor: number;
  readonly upscale_steps: number;
  readonly upscale_denoise: number;
  readonly default_ratio: DrawRatio;
  readonly ratio_sizes: Record<DrawRatio, [number, number]>;
  readonly ratio_upscale_factors: Record<DrawRatio, number>;
  readonly notes: string[];
}

interface BackendPreset {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly default_mode: PresetMode;
  readonly supported_modes: PresetMode[];
  readonly modes: Partial<Record<PresetMode, ModePreset>>;
}

interface PresetsDocument {
  readonly version: 1;
  readonly ratios: readonly DrawRatio[];
  readonly presets: BackendPreset[];
}

function refNodeId(val: unknown): string | null {
  if (Array.isArray(val) && val.length >= 1 && (typeof val[0] === "string" || typeof val[0] === "number")) {
    return String(val[0]);
  }
  return null;
}

function roundNum(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function findNodes(graph: Graph, classTypes: readonly string[]): Array<[string, NodeSpec]> {
  return Object.entries(graph).filter(([, node]) => classTypes.includes(node.class_type));
}

function inferUpscaleScaleMultiplier(modelName: string): number {
  const m = /(\d+)x/i.exec(modelName);
  return m ? Number(m[1]) : 4;
}

function cleanTagSegment(text: string): string {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(", ");
}

function extractPositiveQualityParts(rawTemplate: string): {
  readonly prefix: string;
  readonly suffix: string;
  readonly hint: string;
} {
  if (!rawTemplate.includes(PROMPT_PLACEHOLDER)) {
    return { prefix: "", suffix: "", hint: "" };
  }
  const idx = rawTemplate.indexOf(PROMPT_PLACEHOLDER);
  const prefix = cleanTagSegment(rawTemplate.slice(0, idx));
  const suffix = cleanTagSegment(rawTemplate.slice(idx + PROMPT_PLACEHOLDER.length));
  const hint = [prefix, suffix].filter(Boolean).join(", ");
  return { prefix, suffix, hint };
}

function extractStage2aUpscaleFactor(graph: Graph, fallback: number): number {
  const latentIds = new Set(findNodes(graph, ["EmptySD3LatentImage", "EmptyLatentImage"]).map(([id]) => id));
  const ksamplers = findNodes(graph, ["KSampler"]);
  const advSamplers = findNodes(graph, ["KSamplerAdvanced"]);
  const stage1Entry =
    ksamplers.find(([, n]) => latentIds.has(refNodeId(n.inputs.latent_image) ?? "")) ??
    advSamplers.find(([, n]) => latentIds.has(refNodeId(n.inputs.latent_image) ?? "")) ??
    ksamplers[0] ??
    advSamplers[0];
  const stage1Id = stage1Entry?.[0];
  const vaeEncodeIds = new Set(findNodes(graph, ["VAEEncode"]).map(([id]) => id));
  const refineSamplers = ksamplers.filter(
    ([id, n]) => id !== stage1Id && vaeEncodeIds.has(refNodeId(n.inputs.latent_image) ?? ""),
  );
  if (refineSamplers.length === 0) return fallback;
  const [, refineNode] = refineSamplers[0];
  const encId = refNodeId(refineNode.inputs.latent_image);
  const encNode = encId ? graph[encId] : undefined;
  const pixId = encNode ? refNodeId(encNode.inputs.pixels) : null;
  const pixNode = pixId ? graph[pixId] : undefined;
  if (pixNode?.class_type === "ImageScaleBy") {
    const scaleBy = Number(pixNode.inputs.scale_by);
    const upstreamId = refNodeId(pixNode.inputs.image);
    const upstreamNode = upstreamId ? graph[upstreamId] : undefined;
    if (upstreamNode?.class_type === "ImageUpscaleWithModel") {
      const upLoaderId = refNodeId(upstreamNode.inputs.upscale_model);
      const upLoader = upLoaderId ? graph[upLoaderId] : undefined;
      const modelName = upLoader?.class_type === "UpscaleModelLoader" ? String(upLoader.inputs.model_name ?? "") : "";
      if (modelName) return roundNum(inferUpscaleScaleMultiplier(modelName) * scaleBy, 4);
    }
    return roundNum(scaleBy, 4);
  }
  if (pixNode?.class_type === "ImageUpscaleWithModel") {
    const upLoaderId = refNodeId(pixNode.inputs.upscale_model);
    const upLoader = upLoaderId ? graph[upLoaderId] : undefined;
    const modelName = upLoader?.class_type === "UpscaleModelLoader" ? String(upLoader.inputs.model_name ?? "") : "";
    if (modelName) return roundNum(inferUpscaleScaleMultiplier(modelName), 4);
  }
  return fallback;
}

function extractModePreset(
  backendId: string,
  mode: PresetMode,
  rawGraph: Graph,
): ModePreset {
  const backend = getDrawBackend(backendId);
  const ratioSizes = {} as Record<DrawRatio, [number, number]>;
  const ratioGraphs = {} as Record<DrawRatio, Graph>;

  for (const ratio of RATIOS) {
    const [w, h] = backend.ratioSizes[ratio];
    const built = backend.buildGraph({
      mode: mode === "fast" ? "fast" : "single",
      fast: mode === "fast",
      hd: mode === "hd",
      prompt: "1girl, solo",
      width: w,
      height: h,
      seed: 42,
    });
    const latentEntry = findNodes(built.graph, ["EmptySD3LatentImage", "EmptyLatentImage"])[0];
    if (!latentEntry) {
      throw new Error(`${backendId}/${mode} 缺少 EmptyLatent 节点`);
    }
    const lw = Number(latentEntry[1].inputs.width);
    const lh = Number(latentEntry[1].inputs.height);
    ratioSizes[ratio] = [lw, lh];
    ratioGraphs[ratio] = built.graph;
  }

  const unetNode = findNodes(rawGraph, ["UNETLoader"])[0]?.[1];
  const clipNode = findNodes(rawGraph, ["CLIPLoader"])[0]?.[1];
  const vaeNode = findNodes(rawGraph, ["VAELoader"])[0]?.[1];
  if (!unetNode || !clipNode || !vaeNode) {
    throw new Error(`${backendId}/${mode} 缺少 UNET/CLIP/VAE 加载节点`);
  }

  const unetName = String(unetNode.inputs.unet_name ?? "");
  const clip = {
    name: String(clipNode.inputs.clip_name ?? ""),
    type: String(clipNode.inputs.type ?? ""),
  };
  const vae = String(vaeNode.inputs.vae_name ?? "");

  const sageNodes = findNodes(rawGraph, ["PatchSageAttention", "PatchSageAttentionKJ"]);
  const sageAttention = sageNodes.length > 0;

  const auraNode = findNodes(rawGraph, ["ModelSamplingAuraFlow"])[0]?.[1];
  const shift = auraNode && auraNode.inputs.shift != null ? Number(auraNode.inputs.shift) : null;

  // Stage 1 采样器：优先找连到 EmptyLatent 的 KSampler / KSamplerAdvanced
  const latentIds = new Set(findNodes(rawGraph, ["EmptySD3LatentImage", "EmptyLatentImage"]).map(([id]) => id));
  const ksamplers = findNodes(rawGraph, ["KSampler"]);
  const advSamplers = findNodes(rawGraph, ["KSamplerAdvanced"]);

  let stage1Entry: [string, NodeSpec] | undefined =
    ksamplers.find(([, n]) => latentIds.has(refNodeId(n.inputs.latent_image) ?? "")) ??
    advSamplers.find(([, n]) => latentIds.has(refNodeId(n.inputs.latent_image) ?? "")) ??
    ksamplers[0] ??
    advSamplers[0];

  if (!stage1Entry) {
    throw new Error(`${backendId}/${mode} 缺少 KSampler 节点`);
  }
  const [stage1Id, stage1Node] = stage1Entry;
  const samplerName = String(stage1Node.inputs.sampler_name ?? "");
  const scheduler = String(stage1Node.inputs.scheduler ?? "");
  const steps = Number(stage1Node.inputs.steps);
  const cfg = Number(stage1Node.inputs.cfg);

  // 从原始 JSON 的 Stage 1 节点追溯 negative 与 positive 模板
  const negId = refNodeId(stage1Node.inputs.negative);
  const negNode = negId ? rawGraph[negId] : undefined;
  const negative = negNode?.class_type === "CLIPTextEncode" ? String(negNode.inputs.text ?? "") : "";

  const posId = refNodeId(stage1Node.inputs.positive);
  const rawPosNode = posId ? rawGraph[posId] : undefined;
  const rawPosText = rawPosNode?.class_type === "CLIPTextEncode" && typeof rawPosNode.inputs.text === "string"
    ? rawPosNode.inputs.text
    : "";
  const { prefix: positivePrefix, suffix: positiveSuffix, hint: positiveHint } = extractPositiveQualityParts(rawPosText);

  // Stage 2a 精修：查找以 VAEEncode 输出为 latent_image 的第一个 KSampler
  const vaeEncodeIds = new Set(findNodes(rawGraph, ["VAEEncode"]).map(([id]) => id));
  const refineSamplers = ksamplers.filter(([id, n]) => id !== stage1Id && vaeEncodeIds.has(refNodeId(n.inputs.latent_image) ?? ""));

  let upscaler = "none";
  let upscaleFactor = 1.2;
  let upscaleSteps = 24;
  let upscaleDenoise = 0.38;
  const consumedUpscaleNodes = new Set<string>();

  if (refineSamplers.length > 0) {
    const [, refineNode] = refineSamplers[0];
    upscaleSteps = Number(refineNode.inputs.steps);
    upscaleDenoise = Number(refineNode.inputs.denoise);

    const encId = refNodeId(refineNode.inputs.latent_image);
    const encNode = encId ? rawGraph[encId] : undefined;
    const pixId = encNode ? refNodeId(encNode.inputs.pixels) : null;
    const pixNode = pixId ? rawGraph[pixId] : undefined;

    if (pixNode?.class_type === "ImageScaleBy") {
      const scaleBy = Number(pixNode.inputs.scale_by);
      const upstreamId = refNodeId(pixNode.inputs.image);
      const upstreamNode = upstreamId ? rawGraph[upstreamId] : undefined;
      if (upstreamNode?.class_type === "ImageUpscaleWithModel") {
        if (upstreamId) consumedUpscaleNodes.add(upstreamId);
        const upLoaderId = refNodeId(upstreamNode.inputs.upscale_model);
        const upLoader = upLoaderId ? rawGraph[upLoaderId] : undefined;
        const modelName = upLoader?.class_type === "UpscaleModelLoader" ? String(upLoader.inputs.model_name ?? "") : "";
        if (modelName) {
          upscaler = modelName;
          upscaleFactor = roundNum(inferUpscaleScaleMultiplier(modelName) * scaleBy, 4);
        }
      } else {
        upscaler = "lanczos";
        upscaleFactor = roundNum(scaleBy, 4);
      }
    } else if (pixNode?.class_type === "ImageUpscaleWithModel") {
      if (pixId) consumedUpscaleNodes.add(pixId);
      const upLoaderId = refNodeId(pixNode.inputs.upscale_model);
      const upLoader = upLoaderId ? rawGraph[upLoaderId] : undefined;
      const modelName = upLoader?.class_type === "UpscaleModelLoader" ? String(upLoader.inputs.model_name ?? "") : "";
      if (modelName) {
        upscaler = modelName;
        upscaleFactor = roundNum(inferUpscaleScaleMultiplier(modelName), 4);
      }
    }
  }

  // 生成单管线未涵盖节点差异提示
  const notes: string[] = [];
  const allClasses = new Set(Object.values(rawGraph).map((n) => n.class_type));
  if (advSamplers.length >= 2) {
    notes.push("原管线使用两段 KSamplerAdvanced（前 2 步 cfg 2.5 + 后 6 步 cfg 1.0），调参台为单段 KSampler 近似");
  }
  if (allClasses.has("ModelSamplingFlux")) {
    notes.push("不含 ModelSamplingFlux 采样调度");
  }
  if (allClasses.has("Krea2AnimeCapgen")) {
    notes.push("不含 Krea2AnimeCapgen 提示词扩展节点");
  }
  if (allClasses.has("ApplyFBCacheOnModel") || allClasses.has("FirstBlockCache") || allClasses.has("AnimaFirstBlockCache")) {
    notes.push("不含 FBCache 加速节点");
  }
  if (allClasses.has("HaDeSAnimaAttentionGuidance")) {
    notes.push("不含 HaDeS 注意力引导节点");
  }
  if (allClasses.has("CFGZeroStar")) {
    notes.push("不含 CFGZeroStar 节点");
  }
  if (refineSamplers.length >= 2) {
    notes.push("不含 Stage 2b 二次精修");
  }
  if (allClasses.has("FaceDetailer") || allClasses.has("UltralyticsDetectorProvider")) {
    notes.push("不含远景条件式 FaceDetailer 脸部精修");
  }
  const extraUpscaleNodes = findNodes(rawGraph, ["ImageUpscaleWithModel"]).filter(([id]) => !consumedUpscaleNodes.has(id));
  if (extraUpscaleNodes.length > 0) {
    notes.push("不含尾部 2× 纯超分后处理");
  }

  const ratioUpscaleFactors = {} as Record<DrawRatio, number>;
  for (const ratio of RATIOS) {
    ratioUpscaleFactors[ratio] = extractStage2aUpscaleFactor(ratioGraphs[ratio], upscaleFactor);
  }

  return {
    unet_name: unetName,
    clip,
    vae,
    sampler_name: samplerName,
    scheduler,
    steps,
    cfg,
    shift,
    sage_attention: sageAttention,
    negative,
    positive_prefix: positivePrefix,
    positive_suffix: positiveSuffix,
    positive_hint: positiveHint,
    upscaler,
    upscale_factor: upscaleFactor,
    upscale_steps: upscaleSteps,
    upscale_denoise: upscaleDenoise,
    default_ratio: DEFAULT_RATIO,
    ratio_sizes: ratioSizes,
    ratio_upscale_factors: ratioUpscaleFactors,
    notes,
  };
}

function buildPresetsDocument(): PresetsDocument {
  const specByBackend = new Map<string, DrawModelSpec>();
  for (const spec of DRAW_MODELS.values()) {
    specByBackend.set(spec.backendId, spec);
  }

  const presets: BackendPreset[] = [];
  for (const backendId of CONFIGURABLE_DRAW_BACKEND_IDS) {
    const spec = specByBackend.get(backendId);
    if (!spec) {
      throw new Error(`DRAW_MODELS 中缺少 backendId=${backendId} 的元数据`);
    }
    const backend = getDrawBackend(backendId);
    const supportedModes: PresetMode[] = ["single"];
    if (backend.capabilities.modes.fast) supportedModes.push("fast");
    if (backend.capabilities.hd) supportedModes.push("hd");

    const modes: Partial<Record<PresetMode, ModePreset>> = {};
    for (const mode of supportedModes) {
      const jsonPath = path.join(REPO_ROOT, "src", "tools", "draw", "backends", backendId, MODE_FILES[mode]);
      const rawGraph = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as Graph;
      modes[mode] = extractModePreset(backendId, mode, rawGraph);
    }

    presets.push({
      id: backendId,
      key: spec.key,
      label: spec.label,
      description: spec.description,
      default_mode: "single",
      supported_modes: supportedModes,
      modes,
    });
  }

  return {
    version: 1,
    ratios: RATIOS,
    presets,
  };
}

function main(): void {
  const checkOnly = process.argv.includes("--check");
  const doc = buildPresetsDocument();
  const serialized = JSON.stringify(doc, null, 2) + "\n";

  if (checkOnly) {
    if (!fs.existsSync(PRESETS_PATH)) {
      console.error(`校验失败：${PRESETS_PATH} 不存在，请先运行 node scripts/comfy-tuner/export-presets.ts`);
      process.exit(1);
    }
    const existing = fs.readFileSync(PRESETS_PATH, "utf8");
    if (existing !== serialized) {
      console.error(`校验失败：${PRESETS_PATH} 与 src/tools/draw/ 当前导出结果不一致，请运行 node scripts/comfy-tuner/export-presets.ts 更新`);
      process.exit(1);
    }
    console.log(`校验通过：${doc.presets.length} 个底模预设与 presets.json 完全一致`);
    return;
  }

  fs.writeFileSync(PRESETS_PATH, serialized, "utf8");
  const totalModes = doc.presets.reduce((acc, p) => acc + p.supported_modes.length, 0);
  console.log(`已导出 ${doc.presets.length} 个底模（共 ${totalModes} 组模式）到 ${PRESETS_PATH}`);
}

main();
