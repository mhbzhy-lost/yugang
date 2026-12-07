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

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const ok = runCmd(PYTHON_BIN, [MANIFEST_TOOL, "check-launch-args", "--manifest", MANIFEST_PATH, "--", "--listen", "0.0.0.0", "--port", "8188", "--highvram"]);
  assert.equal(ok.status, 0, ok.stderr);
  for (const badArgs of [
    ["--highvram", "--fast"],
    ["--highvram", "--fast", "cublas_ops"],
    ["--highvram", "--use-sage-attention"],
    ["--highvram", "fp16_accumulation"],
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
      argv: ["/opt/test-comfy/ComfyUI/main.py", "--listen", "0.0.0.0", "--port", "8188", "--highvram"],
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
        argv: ["/opt/test-comfy/ComfyUI/main.py", "--highvram", "--fast"],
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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
