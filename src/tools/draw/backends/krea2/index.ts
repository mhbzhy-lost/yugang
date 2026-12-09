import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph } from "../../engine.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

const TEMPLATE = JSON.parse(readFileSync(new URL("./workflow.json", import.meta.url)).toString("utf8")) as Graph;

const TEMPLATE_CONTRACT: Array<[string, string]> = [
  ["1", "UNETLoader"],
  ["10", "UNETLoader"],
  ["2", "CLIPLoader"],
  ["3", "VAELoader"],
  ["4", "EmptyLatentImage"],
  ["5", "CLIPTextEncode"],
  ["6", "CLIPTextEncode"],
  ["11", "ModelSamplingFlux"],
  ["12", "ModelSamplingFlux"],
  ["7", "KSamplerAdvanced"],
  ["13", "KSamplerAdvanced"],
  ["8", "VAEDecode"],
  ["9", "PreviewImage"],
  ["14", "Krea2AnimeCapgen"],
];

/** Hybrid 方案 Stage 1（Raw）所用模型文件；Stage 2 / fast / 高强度改图只用 Turbo。 */
export const KREA2_RAW_MODEL_FILE = "krea2_anime_tuned_raw_fp8_scaled.safetensors";
const HYBRID_SPLIT_STEP = 2;
const TOTAL_STEPS = 8;

export function validateKrea2Template(template: Graph = TEMPLATE): void {
  for (const [id, cls] of TEMPLATE_CONTRACT) {
    if (template[id]?.class_type !== cls) {
      throw new Error(`draw krea2 workflow contract mismatch: node ${id} != ${cls}`);
    }
  }
}

validateKrea2Template();

export const KREA2_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1440, 1440],
  "3:4": [1248, 1664],
  "4:3": [1664, 1248],
  "2:3": [1152, 1728],
  "3:2": [1728, 1152],
  "9:16": [1008, 1792],
  "16:9": [1792, 1008],
  "9:19.5": [896, 1936], // 16 倍数且单边 ≤ 2048 内最贴 9:19.5（0.4628 vs 0.4615），1.735MP 与 9:16 同档
};

/** 删除 Raw 阶段（节点 1 / 11 / 7），让 Turbo 阶段（节点 13）从 startStep 起加噪独立跑完。 */
function switchToPureTurbo(g: Graph, opts: { startStep: number; latent: [string, number] }): void {
  delete g["1"];
  delete g["11"];
  delete g["7"];
  const turbo = g["13"].inputs;
  turbo.add_noise = "enable";
  turbo.start_at_step = opts.startStep;
  turbo.end_at_step = TOTAL_STEPS;
  turbo.latent_image = opts.latent;
  turbo.return_with_leftover_noise = "disable";
}

function applyHd(g: Graph, hd: boolean, outNode: string): void {
  if (!hd) return;
  const image = g[outNode].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.5 } };
  g[outNode].inputs.images = ["97", 0];
}

export const krea2Backend: DrawBackend = {
  id: "krea2",
  loraFamily: "krea",
  defaultModelFile: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
  ratioSizes: KREA2_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  validateStartup(): void {
    validateKrea2Template();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    if (request.mode !== "single" && request.mode !== "fast" && request.mode !== "ref") {
      throw new Error(`unsupported draw mode: ${String(request.mode)}`);
    }
    const graph = structuredClone(TEMPLATE);
    graph["10"].inputs.unet_name = request.modelFile ?? krea2Backend.defaultModelFile;
    const seed = request.seed ?? randomBytes(4).readUInt32BE();
    for (const id of ["4", "11", "12"]) {
      graph[id].inputs.width = request.width;
      graph[id].inputs.height = request.height;
    }
    graph["7"].inputs.noise_seed = seed;
    graph["13"].inputs.noise_seed = seed;
    graph["14"].inputs.seed = seed;

    const roleInject = (request.role?.inject ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t && !/^(?:\d+(?:girl|boy)s?|solo|multiple\s+(?:girls|boys))$/i.test(t))
      .join(", ");

    // 角色名需保留 `character (series)` 原样括号，供 Krea2AnimeCapgen 识别；不转义。
    const parts = [
      request.pbypass ?? "",
      request.prompt,
      roleInject,
      "-white background",
      "-simple background",
      request.bypass ?? "",
    ].filter(Boolean);
    graph["14"].inputs.tags = parts.join(", ");
    graph["5"].inputs.text = ["14", 0];

    if (request.mode === "ref") {
      const inputName = request.refInputName;
      if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) {
        throw new Error("invalid draw input name");
      }
      graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
      graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
      delete graph["4"];
      const strength = request.refStrength ?? 0.55;
      const startStep = Math.max(0, Math.min(TOTAL_STEPS - 1, Math.round(TOTAL_STEPS * (1 - strength))));
      if (startStep >= HYBRID_SPLIT_STEP) {
        switchToPureTurbo(graph, { startStep, latent: ["20", 0] });
      } else {
        graph["7"].inputs.start_at_step = startStep;
        graph["7"].inputs.end_at_step = HYBRID_SPLIT_STEP;
        graph["7"].inputs.latent_image = ["20", 0];
      }
    } else if (request.fast) {
      switchToPureTurbo(graph, { startStep: 0, latent: ["4", 0] });
    }

    applyHd(graph, request.hd, "9");

    return {
      graph,
      outputNode: "9",
      outputType: "temp",
      deadline: 240_000,
      workingVariant: request.fast ? "draw_fast" : "draw",
    };
  },
};
