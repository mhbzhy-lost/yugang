/** ComfyUI 声明式锁清单与可重入安装脚本一致性守卫。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT } from "../src/paths.ts";
import { DRAW_MODELS } from "../src/tools/draw/models.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import type { DrawMode } from "../src/tools/draw/backends/types.ts";
import { makeQwenGraph } from "../src/tools/qwen_draw/comfy.ts";
import type { Graph } from "../src/tools/draw/engine.ts";

interface ComfyManifest {
  schemaVersion: number;
  python: { version: string };
  uv: { version: string };
  pytorch: { indexUrl: string; cudaTag: string; packages: string[] };
  lockFile: string;
  pipPolicy: {
    sam2Repo: string;
    sam2Sha: string;
    opencvPreference: string;
    noBuildIsolationPackages: string[];
  };
  comfyui: { repo: string; tag: string; sha: string };
  launch: { listen: string; port: number; args: string[]; forbiddenFlags: string[] };
  modelSubdirMap: Record<string, string[]>;
  customNodes: Array<{
    name: string;
    repo: string;
    sha: string;
    requirements?: string;
    patchedBy?: string;
    optional?: boolean;
  }>;
  yugangNodes: { repo: string; httpsRepo: string; sha: string; dirs: string[] };
  requiredClassTypes: string[];
  requiredNodeEnums: Record<string, Record<string, string[]>>;
  requiredModels: Record<string, string[]>;
}

const MANIFEST_PATH = join(REPO_ROOT, "scripts", "comfyui", "manifest.json");
const SHA40_RE = /^[0-9a-f]{40}$/;

function loadManifest(): ComfyManifest {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as ComfyManifest;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function collectRuntimeGraphs(): Graph[] {
  const graphs: Graph[] = [];
  const modes: DrawMode[] = ["single", "fast", "ref", "multi"];
  for (const spec of DRAW_MODELS.values()) {
    const backend = DRAW_BACKENDS.get(spec.backendId);
    assert.ok(backend, `missing backend ${spec.backendId}`);
    const [w, h] = backend.ratioSizes["3:4"];
    const dummyRole = backend.loraFamily === "anima"
      ? { inject: "1girl, blue hair", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.8 } }
      : { inject: "1girl, blue hair" };
    const dummyStyle = backend.loraFamily === "anima"
      ? { file: "HSR Anima.safetensors", weight: 0.7 }
      : undefined;

    for (const mode of modes) {
      if (!backend.capabilities.modes[mode]) continue;
      for (const hd of backend.capabilities.hd ? [false, true] : [false]) {
        const useStyle = dummyStyle && backend.capabilities.styleModes.includes(mode) ? dummyStyle : undefined;
        const baseReq = {
          mode,
          fast: mode === "fast",
          prompt: "1girl, solo, standing outdoors",
          width: w,
          height: h,
          hd,
          seed: 42,
          modelFile: spec.file,
          promptProfile: spec.promptProfile,
          role: mode === "multi" ? undefined : dummyRole,
          style: useStyle,
          refInputName: mode === "ref" ? "yugang-ref-00000000-0000-4000-8000-000000000001.png" : undefined,
          refStrength: mode === "ref" ? 0.45 : undefined,
          parts: mode === "multi"
            ? [
              { text: "1girl, smiling", role: dummyRole },
              { text: "1girl, waving", role: dummyRole },
            ]
            : undefined,
          layout: mode === "multi" && backend.capabilities.layout ? "left_right" as const : undefined,
        };
        graphs.push(backend.buildGraph(baseReq).graph);
      }
    }
  }

  // 同时纳入静态 workflow*.json（覆盖向后兼容的姿态互动模板）
  const backendsDir = join(REPO_ROOT, "src", "tools", "draw", "backends");
  for (const file of walkFiles(backendsDir)) {
    if (/workflow.*\.json$/i.test(file)) {
      graphs.push(JSON.parse(readFileSync(file, "utf8")) as Graph);
    }
  }

  // Qwen-Image-2.1：质量档 + 快速档 + 参考图模式
  graphs.push(makeQwenGraph({ prompt: "a cat", ratio: "1:1", resolution: 1024, fast: false, seed: 1 }));
  graphs.push(makeQwenGraph({ prompt: "a cat", ratio: "1:1", resolution: 1024, fast: true, seed: 2 }));
  graphs.push(makeQwenGraph({
    prompt: "a cat",
    ratio: "1:1",
    resolution: 1024,
    fast: true,
    seed: 3,
    ref: { name: "yugang-ref-00000000-0000-4000-8000-000000000002.png", bytes: Buffer.from("x"), ext: "png" },
  }));
  return graphs;
}

test("manifest.json 锁定精确 40 位 SHA、cu130 无损启动参数与必需目录映射", () => {
  const m = loadManifest();
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.python.version, "3.12");
  assert.match(m.uv.version, /^\d+\.\d+\.\d+$/);
  assert.equal(m.pytorch.cudaTag, "cu130");
  assert.ok(m.pytorch.packages.includes("torch==2.11.0+cu130"));
  assert.ok(m.pytorch.packages.includes("torchvision==0.26.0+cu130"));
  assert.ok(m.pytorch.packages.includes("torchaudio==2.11.0+cu130"));
  assert.match(m.pipPolicy.sam2Sha, SHA40_RE);
  assert.match(m.comfyui.sha, SHA40_RE);
  assert.match(m.yugangNodes.sha, SHA40_RE);

  for (const node of m.customNodes) {
    assert.match(node.sha, SHA40_RE, `customNode ${node.name} must pin 40-hex SHA`);
  }
  const rs = m.customNodes.find((n) => n.name === "comfyui-rs-multicharacter-sampler");
  assert.ok(rs, "RS node entry must use exact directory name comfyui-rs-multicharacter-sampler");
  assert.equal(rs.patchedBy, "patches/comfyui-rs-multicharacter-sampler/apply.py");

  assert.ok(m.launch.args.includes("--highvram"));
  for (const bad of ["--use-sage-attention", "--fast", "fp16_accumulation", "cublas_ops"]) {
    assert.ok(m.launch.forbiddenFlags.includes(bad), `forbiddenFlags must include ${bad}`);
    assert.ok(!m.launch.args.includes(bad), `launch.args must not include ${bad}`);
  }

  // 关键模型目录键必须存在（含 ultralytics_bbox / ultralytics_segm / capgen / model_patches）
  for (const key of [
    "diffusion_models", "text_encoders", "vae", "loras",
    "upscale_models", "model_patches", "ultralytics_bbox", "ultralytics_segm", "capgen",
  ]) {
    assert.ok(Array.isArray(m.modelSubdirMap[key]) && m.modelSubdirMap[key].length > 0, `modelSubdirMap missing ${key}`);
  }
});

test("manifest.json 全覆盖 8 个 draw 后端与 qwen_draw 真实生成的全部节点、模型与枚举", () => {
  const m = loadManifest();
  const graphs = collectRuntimeGraphs();

  const seenClasses = new Set<string>();
  const seenClipTypes = new Set<string>();
  const seenSamplers = new Set<string>();
  const seenSchedulers = new Set<string>();
  const seenModels: Record<string, Set<string>> = {
    UNETLoader: new Set(),
    CLIPLoader: new Set(),
    VAELoader: new Set(),
    UpscaleModelLoader: new Set(),
    UltralyticsDetectorProvider: new Set(),
  };

  for (const g of graphs) {
    for (const node of Object.values(g)) {
      seenClasses.add(node.class_type);
      const inp = node.inputs ?? {};
      if (node.class_type === "UNETLoader" && typeof inp.unet_name === "string") {
        seenModels.UNETLoader.add(inp.unet_name);
      }
      if (node.class_type === "CLIPLoader") {
        if (typeof inp.clip_name === "string") seenModels.CLIPLoader.add(inp.clip_name);
        if (typeof inp.type === "string") seenClipTypes.add(inp.type);
      }
      if (node.class_type === "VAELoader" && typeof inp.vae_name === "string") {
        seenModels.VAELoader.add(inp.vae_name);
      }
      if (node.class_type === "UpscaleModelLoader" && typeof inp.model_name === "string") {
        seenModels.UpscaleModelLoader.add(inp.model_name);
      }
      if (node.class_type === "UltralyticsDetectorProvider" && typeof inp.model_name === "string") {
        seenModels.UltralyticsDetectorProvider.add(inp.model_name);
      }
      if (typeof inp.sampler_name === "string") seenSamplers.add(inp.sampler_name);
      if (typeof inp.scheduler === "string") seenSchedulers.add(inp.scheduler);
    }
  }

  const declaredClasses = new Set(m.requiredClassTypes);
  const missingClasses = [...seenClasses].filter((c) => !declaredClasses.has(c)).sort();
  assert.deepEqual(missingClasses, [], `manifest.requiredClassTypes missing classes: ${missingClasses.join(", ")}`);

  for (const [loader, actual] of Object.entries(seenModels)) {
    const declared = new Set(m.requiredModels[loader] ?? []);
    const missing = [...actual].filter((f) => !declared.has(f)).sort();
    assert.deepEqual(missing, [], `manifest.requiredModels.${loader} missing: ${missing.join(", ")}`);
  }
  assert.ok(seenModels.UltralyticsDetectorProvider.has("bbox/face_yolov8m.pt"));
  assert.ok((m.requiredModels.UltralyticsDetectorProvider ?? []).includes("bbox/face_yolov8m.pt"));

  const declClipTypes = new Set(m.requiredNodeEnums.CLIPLoader?.type ?? []);
  assert.deepEqual([...seenClipTypes].filter((t) => !declClipTypes.has(t)), []);
  const declSamplers = new Set(m.requiredNodeEnums.KSampler?.sampler_name ?? []);
  assert.deepEqual([...seenSamplers].filter((s) => !declSamplers.has(s)), []);
  const declSchedulers = new Set(m.requiredNodeEnums.KSampler?.scheduler ?? []);
  assert.deepEqual([...seenSchedulers].filter((s) => !declSchedulers.has(s)), []);
});

test("yugang 仓库 scripts/ 下不存在自研 ComfyUI 节点源码或第三方节点补丁残留", () => {
  const scriptsDir = join(REPO_ROOT, "scripts");
  const forbidden = [/NODE_CLASS_MAPPINGS/, /_yugang_remap_blocks/, /# --- yugang remap patch start ---/, /yugang production canvas/];
  const violations: string[] = [];
  for (const file of walkFiles(scriptsDir)) {
    const rel = relative(REPO_ROOT, file);
    if (!/\.(py|ts|js|sh|json)$/.test(file)) continue;
    const content = readFileSync(file, "utf8");
    for (const pat of forbidden) {
      if (pat.test(content)) violations.push(`${rel} matched ${pat}`);
    }
  }
  assert.deepEqual(violations, [], `scripts/ must not contain ComfyUI custom nodes or patches: ${violations.join("; ")}`);
});
