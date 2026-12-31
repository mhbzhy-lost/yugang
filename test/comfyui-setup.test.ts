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

    if (backend.capabilities.characterCards) {
      const cardRefNames = [
        "yugang-card-deepseek-0123456789ab.jpg",
        "yugang-style-01-abcdef012345.jpg",
        "yugang-style-02-abcdef012345.jpg",
        "yugang-style-03-abcdef012345.jpg",
      ];
      const cardLoras = [{ file: "aigrilsV1.0.safetensors", weight: 0.45 }];
      for (const opts of [
        { mode: "single" as const, fast: false, hd: false },
        { mode: "single" as const, fast: false, hd: true },
        { mode: "fast" as const, fast: true, hd: false },
      ]) {
        graphs.push(
          backend.buildGraph({
            ...opts,
            prompt: "1girl, solo, standing outdoors",
            layoutPrompt: "Deepseek standing outdoors",
            width: w,
            height: h,
            seed: 42,
            modelFile: spec.file,
            promptProfile: spec.promptProfile,
            cardRefNames,
            cardLoras,
            cardPromptTags: ["aigirls（deepseek）, blue hair"],
          }).graph,
        );
      }
    }
  }

  // 声明了 roleLoraFamily 的后端（anima3.8b-wan）：无角色卡单人路径按需挂 role.lora 到 310 的运行时图（single / hd / fast / ref+fast）
  for (const backend of DRAW_BACKENDS.values()) {
    if (backend.roleLoraFamily !== "anima") continue;
    const [w, h] = backend.ratioSizes["3:4"];
    const role = { inject: "EdenHi3, Edn_1, long brown hair", lora: { file: "Eden_Hi3_Anima-01.safetensors", weight: 0.8 } };
    for (const opts of [
      { mode: "single" as const, fast: false, hd: false },
      { mode: "single" as const, fast: false, hd: true },
      { mode: "fast" as const, fast: true, hd: false },
      { mode: "ref" as const, fast: true, hd: false },
    ]) {
      const built = backend.buildGraph({
        ...opts,
        prompt: "1girl, standing outdoors",
        layoutPrompt: "A girl standing outdoors",
        width: w,
        height: h,
        seed: 42,
        modelFile: backend.defaultModelFile,
        role,
        refInputName: opts.mode === "ref" ? "yugang-ref-00000000-0000-4000-8000-000000000001.png" : undefined,
      }).graph;
      assert.equal(built["310"]?.class_type, "AnimaLoRARemapTagLoader", `${backend.id} ${opts.mode} 应挂 310 role LoRA`);
      graphs.push(built);
    }
  }

  // 同时纳入全部 69 份显式静态工作流 JSON（single-fast/single/single-hd + multi-fast/multi/multi-hd + anima3.8b-wan card/card-hd；anima2b-v30 仅 single.json）
  const backendsDir = join(REPO_ROOT, "src", "tools", "draw", "backends");
  let staticWorkflowCount = 0;
  for (const file of walkFiles(backendsDir)) {
    const base = file.split(/[\\/]/).pop() ?? "";
    if (/^(?:single|multi|card)(?:-fast|-hd)?\.json$/.test(base)) {
      staticWorkflowCount += 1;
      graphs.push(JSON.parse(readFileSync(file, "utf8")) as Graph);
    }
  }
  assert.equal(staticWorkflowCount, 69, `显式静态工作流 JSON 总数必须为 69，实际 ${staticWorkflowCount}`);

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

  assert.ok(!m.launch.args.includes("--highvram"), "default launch.args must not pin --highvram (NORMAL_VRAM allows co-resident GPU sharing)");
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

test("manifest.json 全覆盖全部 draw 后端（含全部显式 JSON）与 qwen_draw 真实生成的全部节点、模型与枚举", () => {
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

test("manifest.json 登记私有仓推理加速节点 yugang_inference_patch；生产工作流仅按模型注入（全模式 sage，AnimaFirstBlockCache 仅 fast 且参数锁定）", () => {
  const m = loadManifest();
  assert.ok(m.yugangNodes.dirs.includes("yugang_inference_patch"), "yugangNodes.dirs must register yugang_inference_patch");
  assert.ok(m.yugangNodes.dirs.includes("yugang_cloud_image"), "yugangNodes.dirs must register yugang_cloud_image");
  for (const cls of ["PatchSageAttention", "AnimaFirstBlockCache", "YugangDashScopeImage"]) {
    assert.ok(m.requiredClassTypes.includes(cls), `requiredClassTypes must include ${cls}`);
  }
  for (const backend of ["cudnn", "sage", "sage3", "pytorch"]) {
    assert.ok((m.requiredNodeEnums.PatchSageAttention?.backend ?? []).includes(backend), `PatchSageAttention.backend enum must include ${backend}`);
  }
  // 加速只允许按模型经节点注入，绝不进启动参数
  assert.ok(!m.launch.args.includes("--use-sage-attention"));
  assert.ok(m.launch.forbiddenFlags.includes("--use-sage-attention"));

  const graphs = collectRuntimeGraphs();
  let withCache = 0;
  let withoutCache = 0;
  for (const g of graphs) {
    const nodes = Object.entries(g);
    const unetIds = new Set(nodes.filter(([, n]) => n.class_type === "UNETLoader").map(([id]) => id));
    const sageIds = new Set(nodes.filter(([, n]) => n.class_type === "PatchSageAttention").map(([id]) => id));
    if (sageIds.size === 0) continue; // 非加速后端与静态姿态互动模板不在本契约范围
    if (nodes.some(([, n]) => n.class_type === "AnimaFirstBlockCache")) withCache++;
    else withoutCache++;

    // UNETLoader 恒为 BF16：严禁 FP8 weight_dtype
    for (const id of unetIds) {
      const dtype = g[id]?.inputs?.weight_dtype;
      assert.ok(dtype === undefined || dtype === "default", `UNETLoader ${id} must keep weight_dtype default (BF16), got ${dtype}`);
    }
    // PatchSageAttention 一律 backend "sage"：常规 Anima 链路直接消费 UNETLoader 输出；Q35 V3 链路（anima3.8b-q35）为
    // UNETLoader →（可选 310 DeltaMixQ35LoraLoader）→ 4 AnimaQ35V3Attach → 901 PatchSageAttention，Sage 挂在 Attach 之后（hd 不挂）。
    // 其它任何节点不得绕过它直接消费 UNETLoader / Sage 之前的模型链节点；仅 AnimaQ35V3Prompt 编码节点按实机链路接 Attach 输出。
    const preSageIds = new Set(unetIds);
    for (const [sageId, n] of nodes) {
      if (n.class_type !== "PatchSageAttention") continue;
      const inp = n.inputs ?? {};
      assert.equal(inp.backend, "sage", `PatchSageAttention ${sageId} must use backend "sage"`);
      const chain: string[] = [];
      let cur: string | undefined = Array.isArray(inp.model) && typeof inp.model[0] === "string" ? inp.model[0] : undefined;
      while (cur !== undefined && !unetIds.has(cur) && g[cur] !== undefined && !chain.includes(cur)) {
        chain.push(cur);
        const next = g[cur]?.inputs?.model;
        cur = Array.isArray(next) && typeof next[0] === "string" ? next[0] : undefined;
      }
      assert.ok(cur !== undefined && unetIds.has(cur), `PatchSageAttention ${sageId} model chain must start at UNETLoader, got [${chain.join(" -> ")}]`);
      for (const chainId of chain) preSageIds.add(chainId);
    }
    // Stage 1 RS 多角色采样器（RSMultiCharacterSampler）内部自替换 block attention（installed_ops + 浮点 attn_mask），
    // RS 侧 validate_model_patches 拒绝任何带 optimized_attention_override / 非原生 Anima LLLite patches 的模型，
    // 故其上游链路严禁经过 PatchSageAttention / AnimaFirstBlockCache，仅允许直连 UNETLoader 或共享 LoRA 装配节点。
    const rsStage1Ids = new Set<string>();
    for (const [id, n] of nodes) {
      if (n.class_type !== "RSMultiCharacterSampler") continue;
      rsStage1Ids.add(id);
      const stack = [id];
      while (stack.length > 0) {
        const src = g[stack.pop()!]?.inputs?.model;
        const next = Array.isArray(src) && typeof src[0] === "string" ? src[0] : undefined;
        if (next === undefined || rsStage1Ids.has(next) || g[next] === undefined) continue;
        const cls = g[next]!.class_type;
        assert.notEqual(cls, "PatchSageAttention", `RSMultiCharacterSampler ${id} upstream must not pass PatchSageAttention (node ${next})`);
        assert.notEqual(cls, "AnimaFirstBlockCache", `RSMultiCharacterSampler ${id} upstream must not pass AnimaFirstBlockCache (node ${next})`);
        if (cls === "AnimaLoRARemapTagLoader" || cls === "LoraLoader") {
          rsStage1Ids.add(next);
          stack.push(next);
        }
      }
    }
    for (const [id, n] of nodes) {
      if (n.class_type === "PatchSageAttention") continue;
      const inp = n.inputs ?? {};
      for (const [field, value] of Object.entries(inp)) {
        if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && preSageIds.has(value[0])) {
          const inChain = preSageIds.has(id) && field === "model";
          const rsStage1 = rsStage1Ids.has(id) && field === "model";
          // 加速链节点（LoRA / Attach）同时输出 clip，而 Sage / FBCache 只 patch model，clip 直取链上节点合法
          const clipFromChain = field === "clip";
          const promptFromAttach = n.class_type === "AnimaQ35V3Prompt" && g[String(value[0])]?.class_type === "AnimaQ35V3Attach";
          if (!inChain && !rsStage1 && !clipFromChain && !promptFromAttach) {
            assert.fail(`node ${id} (${n.class_type}.${field}) bypasses PatchSageAttention: consumes ${value[0]} directly`);
          }
        }
      }
    }
    // AnimaFirstBlockCache 只能串在 PatchSageAttention 之后，且参数必须命中毒后锁定档位之一：
    // V8 fast 均衡档 0.10（0.15~0.90 / 连跳 2）或 V8 single 高画质档 0.06（0.20~0.80 / 连跳 1）
    const lockedProfiles: ReadonlyArray<Readonly<Record<string, number>>> = [
      { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
      { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 },
    ];
    for (const [id, n] of nodes.filter(([, node]) => node.class_type === "AnimaFirstBlockCache")) {
      const inp = n.inputs ?? {};
      assert.ok(Array.isArray(inp.model) && sageIds.has(String(inp.model[0])), `AnimaFirstBlockCache ${id} must follow PatchSageAttention`);
      assert.ok(
        lockedProfiles.some((p) => (Object.entries(p) as [string, number][]).every(([key, value]) => inp[key] === value)),
        `AnimaFirstBlockCache ${id} params must match a locked profile (V8 fast 0.10 / V8 single 0.06), got ${JSON.stringify(inp)}`,
      );
    }
  }
  assert.ok(withCache > 0 && withoutCache > 0, "must cover both fast (with AnimaFirstBlockCache) and non-fast (without) Anima graphs");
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

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";

const SETUP_SH = join(REPO_ROOT, "scripts", "comfyui", "setup.sh");
const MANIFEST_TOOL = join(REPO_ROOT, "scripts", "comfyui", "lib", "manifest_tool.py");
const PYTHON_BIN = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0 ? "python3" : "";

function runCmd(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", env: opts.env ?? process.env, cwd: opts.cwd });
}

function runCmdAsync(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: opts.env ?? process.env, cwd: opts.cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("setup.sh 语法合法且 --help 列出全部 5 个子命令", () => {
  const syn = runCmd("bash", ["-n", SETUP_SH]);
  assert.equal(syn.status, 0, syn.stderr);
  const help = runCmd("bash", [SETUP_SH, "--help"]);
  assert.equal(help.status, 0, help.stderr);
  for (const sub of ["install", "start", "stop", "restart", "verify"]) {
    assert.ok(help.stdout.includes(sub), `--help should mention ${sub}`);
  }
});

test("setup.sh install --dry-run 零副作用（假 PATH 拦截 git/uv/curl 且目标目录保持空）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-dry-"));
  const fakeBin = join(tmp, "bin");
  const rootDir = join(tmp, "target");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  for (const tool of ["git", "uv", "curl"]) {
    const p = join(fakeBin, tool);
    writeFileSync(p, "#!/bin/sh\necho SHOULD_NOT_CALL_" + tool + " >&2\nexit 99\n");
    chmodSync(p, 0o755);
  }
  try {
    const res = runCmd("bash", [SETUP_SH, "install", "--dry-run", "--root", rootDir], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.deepEqual(readdirSync(rootDir), [], "dry-run must not write anything into root");
    // 防止 IFS 空列塌缩：Impact-Pack 无补丁时 patch 必须为 none、optional 必须为 0
    assert.ok(res.stdout.includes("ComfyUI-Impact-Pack @ eace4a9059908330936c6514f35f5e0c84935394 (patch=none, optional=0)"), res.stdout);
    assert.ok(res.stdout.includes("comfyui-rs-multicharacter-sampler @ 721d57ab98e80dc6854d4f49758bc9c456bb925c (patch=patches/comfyui-rs-multicharacter-sampler/apply.py, optional=0)"), res.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("manifest_tool.py render-extra-paths 映射标准/兼容目录与叶子目录并拒绝零匹配", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-paths-"));
  try {
    const m1 = join(tmp, "m1");
    const m2 = join(tmp, "m2");
    const leafPatches = join(tmp, "patches_leaf");
    const emptyDir = join(tmp, "empty");
    for (const sub of ["diffusion_models", "ultralytics/bbox", "ultralytics/segm", "capgen", "loras"]) {
      mkdirSync(join(m1, sub), { recursive: true });
    }
    for (const sub of ["Stable-diffusion", "text_encoder", "VAE", "Lora", "ESRGAN"]) {
      mkdirSync(join(m2, sub), { recursive: true });
    }
    mkdirSync(leafPatches, { recursive: true });
    mkdirSync(emptyDir, { recursive: true });

    const outYaml = join(tmp, "extra_model_paths.yaml");
    const ok = runCmd(PYTHON_BIN, [
      MANIFEST_TOOL, "render-extra-paths",
      "--manifest", MANIFEST_PATH,
      "--models-dir", m1,
      "--models-dir", m2,
      "--model-path", `model_patches=${leafPatches}`,
      "--out", outYaml,
    ]);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    const yaml = readFileSync(outYaml, "utf8");
    assert.ok(yaml.includes("ultralytics_bbox:"), yaml);
    assert.ok(yaml.includes("ultralytics_segm:"), yaml);
    assert.ok(yaml.includes("capgen:"), yaml);
    assert.ok(yaml.includes("model_patches:"), yaml);
    assert.ok(yaml.includes("diffusion_models:"), yaml);
    assert.ok(yaml.includes("upscale_models:"), yaml);
    assert.ok(!yaml.includes("/home/mhbzhy"), "generated yaml must not hardcode host user path");

    // 传入空目录零匹配必须报错退出
    const bad = runCmd(PYTHON_BIN, [
      MANIFEST_TOOL, "render-extra-paths",
      "--manifest", MANIFEST_PATH,
      "--models-dir", emptyDir,
      "--out", join(tmp, "bad.yaml"),
    ]);
    assert.notEqual(bad.status, 0, "empty models-dir with zero matched subdirs must fail");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("manifest_tool.py check-launch-args 拦截裸 --fast 与禁用加速标志", { skip: !PYTHON_BIN }, () => {
  const ok = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "check-launch-args", "--manifest", MANIFEST_PATH, "--", "--listen", "0.0.0.0", "--port", "8188"]);
  assert.equal(ok.status, 0, ok.stderr);
  for (const badArgs of [
    ["--fast"],
    ["--fast", "cublas_ops"],
    ["--use-sage-attention"],
    ["fp16_accumulation"],
  ]) {
    const r = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "check-launch-args", "--manifest", MANIFEST_PATH, "--", ...badArgs]);
    assert.notEqual(r.status, 0, `expected forbidden args ${badArgs.join(" ")} to fail`);
  }
});

test("manifest_tool.py fingerprint 确定性且随依赖变化更新", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-fp-"));
  try {
    mkdirSync(join(tmp, "ComfyUI", "custom_nodes", "ComfyUI-Impact-Pack"), { recursive: true });
    writeFileSync(join(tmp, "ComfyUI", "requirements.txt"), "numpy>=1.25.0\n");
    writeFileSync(join(tmp, "ComfyUI", "custom_nodes", "ComfyUI-Impact-Pack", "requirements.txt"), "dill\n");
    const r1 = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "fingerprint", "--manifest", MANIFEST_PATH, "--root", tmp]);
    const r2 = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "fingerprint", "--manifest", MANIFEST_PATH, "--root", tmp]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.stdout.trim(), r2.stdout.trim());
    assert.match(r1.stdout.trim(), /^[0-9a-f]{64}$/);

    writeFileSync(join(tmp, "ComfyUI", "custom_nodes", "ComfyUI-Impact-Pack", "requirements.txt"), "dill>=0.3\n");
    const r3 = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "fingerprint", "--manifest", MANIFEST_PATH, "--root", tmp]);
    assert.equal(r3.status, 0, r3.stderr);
    assert.notEqual(r1.stdout.trim(), r3.stdout.trim());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("manifest_tool.py verify-online 对 mock HTTP 服务核验版本/参数/节点/枚举/模型/LoRA 与 root 归属", { skip: !PYTHON_BIN }, async () => {
  const m = loadManifest();
  const tagsDir = join(REPO_ROOT, "src", "tools", "tags");
  const allLoras = new Set<string>();
  for (const f of readdirSync(tagsDir)) {
    if (!f.endsWith(".json")) continue;
    const raw = readFileSync(join(tagsDir, f), "utf8");
    for (const match of raw.matchAll(/"([\w .@()-]+\.safetensors)"/g)) allLoras.add(match[1]);
  }

  let statsPayload: Record<string, unknown> = {
    system: {
      pytorch_version: "2.11.0+cu130",
      argv: ["/opt/test-comfy/ComfyUI/main.py", "--listen", "0.0.0.0", "--port", "8188"],
    },
  };
  let omitClass = "";
  let omitModel = "";

  const objectInfoFor = (cls: string): Record<string, unknown> => {
    if (cls === omitClass) return {};
    const required: Record<string, unknown> = {};
    if (cls === "UNETLoader") required.unet_name = [m.requiredModels.UNETLoader.filter((x) => x !== omitModel)];
    if (cls === "CLIPLoader") {
      required.clip_name = [m.requiredModels.CLIPLoader.filter((x) => x !== omitModel)];
      required.type = [m.requiredNodeEnums.CLIPLoader.type];
    }
    if (cls === "VAELoader") required.vae_name = [m.requiredModels.VAELoader.filter((x) => x !== omitModel)];
    if (cls === "UpscaleModelLoader") required.model_name = [m.requiredModels.UpscaleModelLoader.filter((x) => x !== omitModel)];
    if (cls === "UltralyticsDetectorProvider") required.model_name = [m.requiredModels.UltralyticsDetectorProvider.filter((x) => x !== omitModel)];
    if (cls === "KSampler") {
      required.sampler_name = [m.requiredNodeEnums.KSampler.sampler_name];
      required.scheduler = [m.requiredNodeEnums.KSampler.scheduler];
    }
    if (cls === "PatchSageAttention") required.backend = [m.requiredNodeEnums.PatchSageAttention.backend];
    if (cls === "LoraLoader") required.lora_name = [[...allLoras].filter((x) => x !== omitModel)];
    return { [cls]: { input: { required } } };
  };

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.setHeader("content-type", "application/json");
    if (url === "/system_stats") {
      res.end(JSON.stringify(statsPayload));
      return;
    }
    if (url.startsWith("/object_info/")) {
      const cls = decodeURIComponent(url.slice("/object_info/".length));
      res.end(JSON.stringify(objectInfoFor(cls)));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. 完整正常夹具必须通过（含 tags LoRA 与 --root 归属检查）
    const ok = await runCmdAsync(PYTHON_BIN, [
      MANIFEST_TOOL, "verify-online",
      "--manifest", MANIFEST_PATH,
      "--url", baseUrl,
      "--root", "/opt/test-comfy",
      "--tags-dir", tagsDir,
    ]);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);

    // 2. 端口属于另一个 root 必须失败
    const wrongRoot = await runCmdAsync(PYTHON_BIN, [
      MANIFEST_TOOL, "verify-online",
      "--manifest", MANIFEST_PATH,
      "--url", baseUrl,
      "--root", "/opt/other-comfy",
    ]);
    assert.notEqual(wrongRoot.status, 0);

    // 3. 缺少必填 class_type 必须失败
    omitClass = "RSMultiCharacterInteraction";
    const missCls = await runCmdAsync(PYTHON_BIN, [MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl]);
    assert.notEqual(missCls.status, 0);
    assert.ok((missCls.stderr + missCls.stdout).includes("RSMultiCharacterInteraction"));
    omitClass = "";

    // 4. 缺少 bbox/face_yolov8m.pt 必须失败
    omitModel = "bbox/face_yolov8m.pt";
    const missModel = await runCmdAsync(PYTHON_BIN, [MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl]);
    assert.notEqual(missModel.status, 0);
    assert.ok((missModel.stderr + missModel.stdout).includes("bbox/face_yolov8m.pt"));
    omitModel = "";

    // 5. 混入禁用参数 --fast 必须失败
    statsPayload = {
      system: {
        pytorch_version: "2.11.0+cu130",
        argv: ["/opt/test-comfy/ComfyUI/main.py", "--fast"],
      },
    };
    const badFast = await runCmdAsync(PYTHON_BIN, [MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl]);
    assert.notEqual(badFast.status, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("manifest_tool.py verify-offline 拦截自研节点 symlink 并用 mock 验证 comfy_kitchen CUDA 探测", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-off-"));
  try {
    // 1. 构造含 symlink 自研节点的假 root，verify-offline 必须返回非 0
    const srcNode = join(tmp, "src_node");
    mkdirSync(srcNode, { recursive: true });
    mkdirSync(join(tmp, "root", "ComfyUI", "custom_nodes"), { recursive: true });
    symlinkSync(srcNode, join(tmp, "root", "ComfyUI", "custom_nodes", "yugang_composition"));
    const symRes = runCmd(PYTHON_BIN, [
      MANIFEST_TOOL, "verify-offline",
      "--manifest", MANIFEST_PATH,
      "--root", join(tmp, "root"),
      "--skip-python",
    ]);
    assert.notEqual(symRes.status, 0);
    assert.ok((symRes.stderr + symRes.stdout).toLowerCase().includes("symlink"));

    // 2. 用 mock comfy_kitchen 模块测 check-kitchen-cuda（disabled=True 失败 / disabled=False 通过）
    const mockDisabled = join(tmp, "mock_disabled");
    const mockEnabled = join(tmp, "mock_enabled");
    for (const [dir, disabled] of [[mockDisabled, "True"], [mockEnabled, "False"]] as const) {
      mkdirSync(join(dir, "comfy"), { recursive: true });
      writeFileSync(join(dir, "comfy", "__init__.py"), "");
      writeFileSync(join(dir, "comfy", "quant_ops.py"), "");
      writeFileSync(
        join(dir, "comfy_kitchen.py"),
        `def list_backends(): return {"cuda": {"available": True, "disabled": ${disabled}, "unavailable_reason": None}}\n`,
      );
    }
    const rBad = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "check-kitchen-cuda"], {
      env: { ...process.env, PYTHONPATH: mockDisabled },
    });
    assert.notEqual(rBad.status, 0, "disabled cuda backend must fail");
    const rOk = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "check-kitchen-cuda"], {
      env: { ...process.env, PYTHONPATH: mockEnabled },
    });
    assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("manifest_tool.py verify-offline 对 venv 缺少 sageattention 仅 WARN 不拦截（PatchSageAttention 回退 pytorch）", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-sage-"));
  // 假 venv python：忽略探测脚本参数，直接回放含 sageattention 探测键的 JSON（root 其余项缺失属预期 FAIL，仅断言 WARN）
  const probeWith = (sage: boolean) => {
    const root = join(tmp, sage ? "with_sage" : "no_sage");
    mkdirSync(join(root, ".venv", "bin"), { recursive: true });
    const fakePython = join(root, ".venv", "bin", "python");
    writeFileSync(fakePython, [
      "#!/bin/sh",
      `printf '%s\\n' '{"py":"3.12","torch":"2.11.0+cu130","cuda":"13.0","cuda_avail":true,"kitchen_cuda":{"available":true,"disabled":false},"sageattention":${sage}}'`,
    ].join("\n"));
    chmodSync(fakePython, 0o755);
    return runCmd(PYTHON_BIN, [MANIFEST_TOOL, "verify-offline", "--manifest", MANIFEST_PATH, "--root", root]);
  };
  try {
    const missing = probeWith(false);
    assert.ok(missing.stderr.includes("WARN: sageattention"), missing.stderr);
    assert.ok(!missing.stderr.includes("venv python probe failed") && !missing.stderr.includes("venv probe output parse error"), missing.stderr);
    const present = probeWith(true);
    assert.ok(!present.stderr.includes("sageattention"), present.stderr);
    assert.ok(!present.stderr.includes("venv python probe failed") && !present.stderr.includes("venv probe output parse error"), present.stderr);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("setup.sh sync_git_repo 离线 file:// bare repo 覆盖 5 种同步场景", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-git-"));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  try {
    // 建本地 bare repo 与 2 个 commit
    const bare = join(tmp, "origin.git");
    const bare2 = join(tmp, "origin2.git");
    const work = join(tmp, "work");
    assert.equal(runCmd("git", ["init", "--bare", bare], { env: gitEnv }).status, 0);
    assert.equal(runCmd("git", ["init", work], { env: gitEnv }).status, 0);
    writeFileSync(join(work, "a.txt"), "v1\n");
    assert.equal(runCmd("git", ["-C", work, "add", "."], { env: gitEnv }).status, 0);
    assert.equal(runCmd("git", ["-C", work, "commit", "-m", "v1"], { env: gitEnv }).status, 0);
    const sha1 = runCmd("git", ["-C", work, "rev-parse", "HEAD"], { env: gitEnv }).stdout.trim();
    assert.equal(runCmd("git", ["-C", work, "remote", "add", "origin", `file://${bare}`], { env: gitEnv }).status, 0);
    assert.equal(runCmd("git", ["-C", work, "push", "origin", "HEAD:refs/heads/main"], { env: gitEnv }).status, 0);
    assert.equal(runCmd("git", ["clone", "--bare", `file://${bare}`, bare2], { env: gitEnv }).status, 0);

    // 简单假 patch 脚本（给 a.txt 追加 "# patched\n"）
    const patchScript = join(tmp, "apply.py");
    writeFileSync(
      patchScript,
      [
        "import sys, pathlib",
        "p = pathlib.Path(sys.argv[1]) / 'a.txt'",
        "txt = p.read_text()",
        "ok = '# patched\\n' in txt",
        "if '--check' in sys.argv: sys.exit(0 if ok else 1)",
        "if not ok: p.write_text(txt + '# patched\\n')",
      ].join("\n"),
    );

    const dest = join(tmp, "repo");
    const callSync = (url: string, sha: string, patch = "") =>
      runCmd("bash", ["-c", `source "${SETUP_SH}"; sync_git_repo "$1" "$2" "$3" "$4"`, "_", url, dest, sha, patch], { env: gitEnv });

    // 1. 首次 clone + 干净二次重入跳过
    assert.equal(callSync(`file://${bare}`, sha1).status, 0);
    assert.equal(callSync(`file://${bare}`, sha1).status, 0);

    // 2. untracked 运行时文件不触发误报
    writeFileSync(join(dest, "runtime-untracked.ini"), "ok\n");
    assert.equal(callSync(`file://${bare}`, sha1).status, 0);

    // 3. origin URL 变更自动 set-url
    assert.equal(callSync(`file://${bare2}`, sha1).status, 0);
    assert.equal(runCmd("git", ["-C", dest, "remote", "get-url", "origin"]).stdout.trim(), `file://${bare2}`);

    // 4. 已跟踪文件脏改（无补丁仓库）必须 fail closed
    writeFileSync(join(dest, "a.txt"), "dirty\n");
    assert.notEqual(callSync(`file://${bare2}`, sha1).status, 0);

    // 5. 补丁仓库：半补丁/脏态自动 reset + 重打补丁，二次重入通过 --check 跳过
    const rPatch1 = callSync(`file://${bare2}`, sha1, patchScript);
    assert.equal(rPatch1.status, 0, rPatch1.stderr + rPatch1.stdout);
    assert.ok(readFileSync(join(dest, "a.txt"), "utf8").includes("# patched"));
    assert.equal(callSync(`file://${bare2}`, sha1, patchScript).status, 0);

    // 6. 残缺 clone（目录无 .git 或 HEAD 损坏）自动清理重拉
    rmSync(join(dest, ".git"), { recursive: true, force: true });
    const rRecover = callSync(`file://${bare2}`, sha1);
    assert.equal(rRecover.status, 0, rRecover.stderr + rRecover.stdout);
    assert.equal(runCmd("git", ["-C", dest, "rev-parse", "HEAD"]).stdout.trim(), sha1);

    // 7. 目标为软链（悬空或指向外部仓库）时移除软链并不篡改外部仓
    const externalRepo = join(tmp, "external_repo");
    assert.equal(runCmd("git", ["clone", `file://${bare}`, externalRepo], { env: gitEnv }).status, 0);
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(externalRepo, dest);
    const rSymLive = callSync(`file://${bare2}`, sha1);
    assert.equal(rSymLive.status, 0, rSymLive.stderr + rSymLive.stdout);
    assert.ok(!runCmd("test", ["-L", dest]).status || runCmd("test", ["-L", dest]).status !== 0);
    assert.equal(runCmd("test", ["-L", dest]).status, 1, "dest must not remain a symlink");
    assert.equal(
      runCmd("git", ["-C", externalRepo, "remote", "get-url", "origin"]).stdout.trim(),
      `file://${bare}`,
      "external repo behind symlink must not be mutated",
    );

    rmSync(dest, { recursive: true, force: true });
    symlinkSync(join(tmp, "nonexistent_target"), dest);
    const rSymDangling = callSync(`file://${bare2}`, sha1);
    assert.equal(rSymDangling.status, 0, rSymDangling.stderr + rSymDangling.stdout);
    assert.equal(runCmd("test", ["-L", dest]).status, 1);

    // 8. checkout 失败（不存在 SHA）必须返回非 0 且不残留非隐藏 .tmp-clone-* 目录
    rmSync(dest, { recursive: true, force: true });
    const badSha = "0000000000000000000000000000000000000000";
    const rBadSha = callSync(`file://${bare}`, badSha);
    assert.notEqual(rBadSha.status, 0, "checkout of nonexistent SHA must fail");
    const leftovers = readdirSync(tmp).filter((n) => n.includes("tmp-clone"));
    assert.deepEqual(leftovers, [], `must not leave tmp-clone dirs behind: ${leftovers.join(", ")}`);

    // 9. sync_yugang_nodes_repo 在已有仓库升级 SHA 且 SSH 不可达时必须回退 HTTPS 成功
    writeFileSync(join(work, "a.txt"), "v2\n");
    assert.equal(runCmd("git", ["-C", work, "commit", "-am", "v2"], { env: gitEnv }).status, 0);
    const sha2 = runCmd("git", ["-C", work, "rev-parse", "HEAD"], { env: gitEnv }).stdout.trim();
    assert.equal(runCmd("git", ["-C", work, "push", "origin", "HEAD:refs/heads/main"], { env: gitEnv }).status, 0);
    const ynDest = join(tmp, "yn_dest");
    const callYn = (sshUrl: string, httpsUrl: string, sha: string) =>
      runCmd(
        "bash",
        ["-c", `source "${SETUP_SH}"; sync_yugang_nodes_repo "$1" "$2" "$3" "$4"`, "_", sshUrl, httpsUrl, ynDest, sha],
        { env: { ...gitEnv, YUGANG_NODES_REPO: "" } },
      );
    assert.equal(callYn(`file://${join(tmp, "no-such-ssh.git")}`, `file://${bare}`, sha1).status, 0);
    const rYnUpgrade = callYn(`file://${join(tmp, "no-such-ssh.git")}`, `file://${bare}`, sha2);
    assert.equal(rYnUpgrade.status, 0, rYnUpgrade.stderr + rYnUpgrade.stdout);
    assert.equal(runCmd("git", ["-C", ynDest, "rev-parse", "HEAD"]).stdout.trim(), sha2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("setup.sh 回归守卫：ensure_uv stdout 洁净、--root 归一、PID 校验、restart 分流与 Bash 3.2 空数组", { skip: !PYTHON_BIN }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-reg-"));
  try {
    // 1. ensure_uv 首次安装时 stdout 只能输出二进制路径，不能混入 log 或 curl/sh 横幅
    const fakeBin = join(tmp, "fakebin");
    const fakeHome = join(tmp, "home");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(
      join(fakeBin, "curl"),
      [
        "#!/bin/sh",
        "cat <<'SH'",
        "echo 'downloading uv installer banner to stdout'",
        "mkdir -p \"$HOME/.local/bin\"",
        "printf '#!/bin/sh\\nexit 0\\n' > \"$HOME/.local/bin/uv\"",
        "chmod +x \"$HOME/.local/bin/uv\"",
        "SH",
      ].join("\n"),
    );
    chmodSync(join(fakeBin, "curl"), 0o755);
    const rUv = runCmd("bash", ["-c", `source "${SETUP_SH}"; ensure_uv "0.11.7"`], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeHome },
    });
    assert.equal(rUv.status, 0, rUv.stderr + rUv.stdout);
    assert.equal(rUv.stdout.trim(), join(fakeHome, ".local", "bin", "uv"));

    // 2. normalize_root 规范化相对路径与尾斜杠
    const relRoot = "./sub/comfy///";
    const rNorm = runCmd("bash", ["-c", `source "${SETUP_SH}"; normalize_root "$1"`, "_", relRoot], { cwd: tmp });
    assert.equal(rNorm.status, 0, rNorm.stderr);
    assert.equal(rNorm.stdout.trim(), join(realpathSync(tmp), "sub", "comfy"));

    // 3. probe_host_for_listen 正确映射 0.0.0.0 / :: / 具体 IP
    const rProbe = runCmd(
      "bash",
      [
        "-c",
        `source "${SETUP_SH}"; printf '%s|%s|%s\\n' "$(probe_host_for_listen 0.0.0.0)" "$(probe_host_for_listen ::)" "$(probe_host_for_listen 192.168.1.9)"`,
      ],
    );
    assert.equal(rProbe.status, 0, rProbe.stderr);
    assert.equal(rProbe.stdout.trim(), "127.0.0.1|[::1]|192.168.1.9");

    // 4. cmd_stop 拒绝非正整数 PID（0 / -1）与非本 root 进程（不误杀）
    const stopRoot = join(tmp, "stop_root");
    mkdirSync(stopRoot, { recursive: true });
    for (const badPid of ["0", "-1", "notanumber"]) {
      writeFileSync(join(stopRoot, "comfyui.pid"), `${badPid}\n`);
      const rStopBad = runCmd("bash", [SETUP_SH, "stop", "--root", `${stopRoot}/`]);
      assert.equal(rStopBad.status, 0, rStopBad.stderr + rStopBad.stdout);
    }
    // 放入当前存在但非 ComfyUI 的进程（sleep 30）PID，cmd_stop 必须拒绝杀停并返回非 0
    const sleeper = spawn("sleep", ["30"]);
    try {
      assert.ok(sleeper.pid && sleeper.pid > 0);
      writeFileSync(join(stopRoot, "comfyui.pid"), `${sleeper.pid}\n`);
      const rStopOther = runCmd("bash", [SETUP_SH, "stop", "--root", `${stopRoot}/`]);
      assert.notEqual(rStopOther.status, 0, "cmd_stop must refuse to kill unrelated process");
      assert.equal(runCmd("kill", ["-0", String(sleeper.pid)]).status, 0, "unrelated process must stay alive");
    } finally {
      sleeper.kill("SIGKILL");
    }

    // 5. restart --wait-idle 正确分流参数，不再向 cmd_start 透传 --wait-idle
    const rRestart = runCmd(
      "bash",
      [
        "-c",
        `source "${SETUP_SH}"
         cmd_stop() { printf 'STOP:%s\\n' "$*"; }
         cmd_start() { printf 'START:%s\\n' "$*"; }
         cmd_restart --root "${stopRoot}/" --port 8199 --wait-idle --listen 127.0.0.1 --tags-dir /tmp/t --allow-missing-models`,
      ],
    );
    assert.equal(rRestart.status, 0, rRestart.stderr + rRestart.stdout);
    const stopLine = rRestart.stdout.split("\n").find((l) => l.startsWith("STOP:")) ?? "";
    const startLine = rRestart.stdout.split("\n").find((l) => l.startsWith("START:")) ?? "";
    assert.ok(stopLine.includes("--root") && stopLine.includes("--wait-idle") && stopLine.includes("--listen 127.0.0.1"), rRestart.stdout);
    assert.ok(!stopLine.includes("--tags-dir") && !stopLine.includes("--allow-missing-models"), rRestart.stdout);
    assert.ok(!startLine.includes("--wait-idle"), rRestart.stdout);
    assert.ok(startLine.includes("--listen 127.0.0.1") && startLine.includes("--tags-dir /tmp/t") && startLine.includes("--allow-missing-models"), rRestart.stdout);

    // 6. Bash 3.2 set -u 下仅传 --models-dir（model_paths 为空）渲染 extra_model_paths.yaml 不得报 unbound variable
    const mDir = join(tmp, "models_only");
    mkdirSync(join(mDir, "loras"), { recursive: true });
    const outYaml = join(tmp, "out_extra.yaml");
    const rArr = runCmd(
      "bash",
      [
        "-c",
        `source "${SETUP_SH}"
         render_extra_paths_if_needed --out "${outYaml}" --models-dir "${mDir}"`,
      ],
    );
    assert.equal(rArr.status, 0, rArr.stderr + rArr.stdout);
    assert.ok(readFileSync(outYaml, "utf8").includes(join(mDir, "loras")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("manifest_tool.py 回归守卫：相对模型路径绝对化、verify-offline 内部软链/漂移/脏仓、verify-online --tags-dir 闭门与结构化解析", { skip: !PYTHON_BIN }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-comfy-mtreg-"));
  const m = loadManifest();
  try {
    // 1. render-extra-paths 相对路径转为规范绝对路径并去重
    const mRel = join(tmp, "rel_models");
    mkdirSync(join(mRel, "loras"), { recursive: true });
    const outYaml = join(tmp, "extra.yaml");
    const rRel = runCmd(
      PYTHON_BIN,
      [
        MANIFEST_TOOL, "render-extra-paths",
        "--manifest", MANIFEST_PATH,
        "--models-dir", "./rel_models",
        "--models-dir", mRel,
        "--model-path", "model_patches=./rel_models/loras",
        "--out", outYaml,
      ],
      { cwd: tmp },
    );
    assert.equal(rRel.status, 0, rRel.stderr + rRel.stdout);
    const yaml = readFileSync(outYaml, "utf8");
    const realLoras = join(realpathSync(mRel), "loras");
    assert.ok(yaml.includes(`loras: "${realLoras}"`), `expected absolute deduplicated single path in yaml:\n${yaml}`);
    assert.ok(!yaml.includes("./rel_models"), `must not emit relative path:\n${yaml}`);

    // 2. verify-offline 检测自研节点内部子文件软链与源码漂移
    const root = join(tmp, "root");
    const ynSrc = join(root, ".yugang-nodes", "nodes");
    const cnDir = join(root, "ComfyUI", "custom_nodes");
    for (const d of m.yugangNodes.dirs) {
      mkdirSync(join(ynSrc, d), { recursive: true });
      writeFileSync(join(ynSrc, d, "node.py"), "v=1\n");
      mkdirSync(join(cnDir, d), { recursive: true });
      writeFileSync(join(cnDir, d, "node.py"), "v=1\n");
    }
    // 替换一个内部文件为软链 + 改坏另一个文件内容
    const innerTarget = join(tmp, "outside.py");
    writeFileSync(innerTarget, "v=1\n");
    rmSync(join(cnDir, m.yugangNodes.dirs[0], "node.py"));
    symlinkSync(innerTarget, join(cnDir, m.yugangNodes.dirs[0], "node.py"));
    writeFileSync(join(cnDir, m.yugangNodes.dirs[1], "node.py"), "v=STALE\n");
    const rOff = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "verify-offline", "--manifest", MANIFEST_PATH, "--root", root, "--skip-python"]);
    assert.notEqual(rOff.status, 0);
    assert.ok(rOff.stderr.includes("symlink"), rOff.stderr);
    assert.ok(rOff.stderr.includes("content mismatch") || rOff.stderr.includes("differs"), rOff.stderr);

    // 3. verify-online 显式传不存在或空 --tags-dir 必须 fail closed，且支持特殊字符 LoRA 文件名（如 + / [ ]）
    const specialLora = "char+v1[test].safetensors";
    const emptyTags = join(tmp, "empty_tags");
    const specialTags = join(tmp, "special_tags");
    mkdirSync(emptyTags, { recursive: true });
    mkdirSync(specialTags, { recursive: true });
    writeFileSync(
      join(specialTags, "custom.json"),
      JSON.stringify([{ key: "c1", lora: specialLora, loras: { v9: { file: "alt'v2.safetensors" } } }]),
    );

    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      res.setHeader("content-type", "application/json");
      if (url === "/system_stats") {
        res.end(JSON.stringify({
          system: {
            pytorch_version: "2.11.0+cu130",
            argv: ["/opt/test/ComfyUI/main.py"],
          },
        }));
        return;
      }
      if (url.startsWith("/object_info/")) {
        const cls = decodeURIComponent(url.slice("/object_info/".length));
        const required: Record<string, unknown> = {};
        if (cls === "UNETLoader") required.unet_name = [m.requiredModels.UNETLoader];
        if (cls === "CLIPLoader") {
          required.clip_name = [m.requiredModels.CLIPLoader];
          required.type = [m.requiredNodeEnums.CLIPLoader.type];
        }
        if (cls === "VAELoader") required.vae_name = [m.requiredModels.VAELoader];
        if (cls === "UpscaleModelLoader") required.model_name = [m.requiredModels.UpscaleModelLoader];
        if (cls === "UltralyticsDetectorProvider") required.model_name = [m.requiredModels.UltralyticsDetectorProvider];
        if (cls === "KSampler") {
          required.sampler_name = [m.requiredNodeEnums.KSampler.sampler_name];
          required.scheduler = [m.requiredNodeEnums.KSampler.scheduler];
        }
        if (cls === "PatchSageAttention") required.backend = [m.requiredNodeEnums.PatchSageAttention.backend];
        if (cls === "LoraLoader") required.lora_name = [[specialLora]]; // 故意缺少 alt'v2.safetensors
        res.end(JSON.stringify({ [cls]: { input: { required } } }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const rMissingDir = await runCmdAsync(PYTHON_BIN, [
        MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl, "--tags-dir", join(tmp, "nope"),
      ]);
      assert.notEqual(rMissingDir.status, 0, "missing --tags-dir must fail closed");

      const rEmptyDir = await runCmdAsync(PYTHON_BIN, [
        MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl, "--tags-dir", emptyTags,
      ]);
      assert.notEqual(rEmptyDir.status, 0, "empty --tags-dir must fail closed");

      const rSpecial = await runCmdAsync(PYTHON_BIN, [
        MANIFEST_TOOL, "verify-online", "--manifest", MANIFEST_PATH, "--url", baseUrl, "--tags-dir", specialTags,
      ]);
      assert.notEqual(rSpecial.status, 0, "missing alt'v2.safetensors from structured loras must fail");
      assert.ok(rSpecial.stderr.includes("alt'v2.safetensors"), rSpecial.stderr);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
