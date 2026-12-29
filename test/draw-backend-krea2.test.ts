/** krea2（Krea 2 Anime-tuned Hybrid：Raw + Turbo）画图后端测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execGraph } from "../src/tools/draw/engine.ts";
import { KREA2_RATIO_SIZES, krea2Backend, validateKrea2Template } from "../src/tools/draw/backends/krea2/index.ts";
import { assertDrawBackendRegistered } from "./helpers/draw-backend-conformance.ts";

/** krea2 Hybrid Stage 1（Raw）所用模型文件（工作流 JSON 唯一事实源）。 */
const KREA2_RAW_MODEL_FILE = "krea2_anime_tuned_raw_fp8_scaled.safetensors";

test("krea2 模板契约校验与 16 倍数比例尺寸约束", () => {
  validateKrea2Template();
  krea2Backend.validateStartup();
  assert.throws(() => validateKrea2Template({}), /draw krea2 workflow contract mismatch/);

  for (const [ratio, [w, h]] of Object.entries(KREA2_RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width ${w} must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height ${h} must be multiple of 16`);
  }
  // 9:19.5（手机竖屏壁纸）：16 倍数、1.735MP 与 9:16 同档、单边 ≤ 2048；16 倍数下精确 9:19.5（= 6:13，需 m 为 16 倍数）必超 2048，故取宽高比最接近的规整尺寸
  assert.deepEqual(KREA2_RATIO_SIZES["9:19.5"], [896, 1936]);
  assert.ok(Math.abs(896 / 1936 - 9 / 19.5) < 0.004);
  assert.ok(KREA2_RATIO_SIZES["9:19.5"][1] <= 2048 && KREA2_RATIO_SIZES["9:19.5"][0] <= 2048);
});

test("krea2 能力声明与 Hybrid / fast / ref / hd / role 构图", () => {
  assertDrawBackendRegistered({ id: "krea2", configurable: true });
  assert.equal(krea2Backend.id, "krea2");
  assert.equal(krea2Backend.loraFamily, "krea");
  assert.equal(krea2Backend.defaultModelFile, "krea2_anime_tuned_turbo_fp8_scaled.safetensors");
  assert.deepEqual(krea2Backend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });

  // single（fast: false）：完整 Hybrid —— 2 步 Raw（cfg 2.5）+ 6 步 Turbo（cfg 1）
  const single = krea2Backend.buildGraph({
    mode: "single", fast: false, prompt: "1girl, rooftop, dusk", width: 960, height: 1280, hd: false, seed: 7,
    role: { inject: "claude_girl, orange hair" },
  });
  assert.equal(single.outputNode, "9");
  assert.equal(single.outputType, "temp");
  assert.equal(single.workingVariant, "draw");
  assert.equal(single.graph["1"]?.class_type, "UNETLoader");
  assert.equal(single.graph["1"]?.inputs.unet_name, KREA2_RAW_MODEL_FILE);
  assert.equal(single.graph["1"]?.inputs.weight_dtype, "default");
  assert.equal(single.graph["10"]?.class_type, "UNETLoader");
  assert.equal(single.graph["10"]?.inputs.unet_name, "krea2_anime_tuned_turbo_fp8_scaled.safetensors");
  assert.equal(single.graph["10"]?.inputs.weight_dtype, "default");
  assert.equal(single.graph["2"]?.inputs.clip_name, "qwen3vl_4b_fp8_scaled.safetensors");
  assert.equal(single.graph["2"]?.inputs.type, "krea2");
  assert.equal(single.graph["2"]?.inputs.device, "default");
  assert.equal(single.graph["3"]?.inputs.vae_name, "qwen_image_vae.safetensors");
  assert.deepEqual([single.graph["4"]?.inputs.width, single.graph["4"]?.inputs.height, single.graph["4"]?.inputs.batch_size], [960, 1280, 1]);
  assert.equal(single.graph["5"]?.class_type, "CLIPTextEncode");
  assert.deepEqual(single.graph["5"]?.inputs.text, ["14", 0]);
  assert.deepEqual(single.graph["5"]?.inputs.clip, ["2", 0]);
  // 节点 14：Krea2AnimeCapgen 把 danbooru tags 装配成训练风格 caption，seed 与采样器同步
  const capgen = single.graph["14"];
  assert.equal(capgen?.class_type, "Krea2AnimeCapgen");
  assert.equal(capgen?.inputs.seed, 7);
  assert.deepEqual(
    [capgen?.inputs.length, capgen?.inputs.wild, capgen?.inputs.overlay_text, capgen?.inputs.scene_text, capgen?.inputs.mix_look],
    ["long", 1.0, false, true, true],
  );
  assert.equal(capgen?.inputs.tags, "1girl, rooftop, dusk, claude_girl, orange hair, -white background, -simple background");

  assert.equal(single.graph["6"]?.class_type, "CLIPTextEncode");
  assert.equal(single.graph["6"]?.inputs.text, "");
  assert.deepEqual(single.graph["6"]?.inputs.clip, ["2", 0]);
  for (const id of ["11", "12"]) {
    assert.equal(single.graph[id]?.class_type, "ModelSamplingFlux");
    assert.equal(single.graph[id]?.inputs.max_shift, 1.15);
    assert.equal(single.graph[id]?.inputs.base_shift, 1.15);
    assert.equal(single.graph[id]?.inputs.width, 960);
    assert.equal(single.graph[id]?.inputs.height, 1280);
  }
  assert.deepEqual(single.graph["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(single.graph["12"]?.inputs.model, ["10", 0]);
  const raw = single.graph["7"]?.inputs;
  assert.equal(single.graph["7"]?.class_type, "KSamplerAdvanced");
  assert.deepEqual([raw?.model, raw?.add_noise, raw?.noise_seed, raw?.steps, raw?.cfg, raw?.sampler_name, raw?.scheduler], [["11", 0], "enable", 7, 8, 2.5, "euler", "simple"]);
  assert.deepEqual([raw?.positive, raw?.negative, raw?.latent_image, raw?.start_at_step, raw?.end_at_step, raw?.return_with_leftover_noise], [["5", 0], ["6", 0], ["4", 0], 0, 2, "enable"]);
  const turbo = single.graph["13"]?.inputs;
  assert.equal(single.graph["13"]?.class_type, "KSamplerAdvanced");
  assert.deepEqual([turbo?.model, turbo?.add_noise, turbo?.noise_seed, turbo?.steps, turbo?.cfg, turbo?.sampler_name, turbo?.scheduler], [["12", 0], "disable", 7, 8, 1, "euler", "simple"]);
  assert.deepEqual([turbo?.positive, turbo?.negative, turbo?.latent_image, turbo?.start_at_step, turbo?.end_at_step, turbo?.return_with_leftover_noise], [["5", 0], ["6", 0], ["7", 0], 2, 10000, "disable"]);
  assert.equal(single.graph["8"]?.inputs.samples?.[0], "13");
  assert.deepEqual(single.graph["8"]?.inputs.vae, ["3", 0]);
  assert.deepEqual(single.graph["9"]?.inputs.images, ["8", 0]);
  assert.equal(single.graph["14"]?.inputs.tags, "1girl, rooftop, dusk, claude_girl, orange hair, -white background, -simple background");
  assert.ok(!Object.values(single.graph).some((n) => n.class_type.includes("Lora") || n.class_type.includes("LoRA")));

  // fast：纯 Turbo 8 步 —— 删除 Raw 节点 1 / 11 / 7，节点 13 从空 latent 加噪跑满 8 步；modelFile 覆盖写入 Turbo UNET
  const fast = krea2Backend.buildGraph({
    mode: "fast", fast: true, prompt: "sunset", width: 1024, height: 1024, hd: false, seed: 9,
    modelFile: "custom-krea2.safetensors",
  });
  assert.equal(fast.workingVariant, "draw_fast");
  assert.equal(fast.graph["1"], undefined);
  assert.equal(fast.graph["11"], undefined);
  assert.equal(fast.graph["7"], undefined);
  assert.equal(fast.graph["10"]?.inputs.unet_name, "custom-krea2.safetensors");
  assert.equal(fast.graph["4"]?.inputs.width, 1024);
  assert.equal(fast.graph["12"]?.inputs.width, 1024);
  assert.equal(fast.graph["12"]?.inputs.height, 1024);
  const ft = fast.graph["13"]?.inputs;
  assert.deepEqual([ft?.add_noise, ft?.noise_seed, ft?.start_at_step, ft?.end_at_step, ft?.latent_image, ft?.return_with_leftover_noise], ["enable", 9, 0, 8, ["4", 0], "disable"]);
  assert.equal(ft?.steps, 8);
  assert.equal(ft?.cfg, 1);
  assert.equal(fast.graph["8"]?.inputs.samples?.[0], "13");

  const afterFast = krea2Backend.buildGraph({ mode: "single", fast: false, prompt: "sunset", width: 1024, height: 1024, hd: false });
  assert.equal(afterFast.graph["1"]?.inputs.unet_name, KREA2_RAW_MODEL_FILE);
  assert.equal(afterFast.graph["10"]?.inputs.unet_name, "krea2_anime_tuned_turbo_fp8_scaled.safetensors");
  assert.equal(afterFast.graph["7"]?.inputs.noise_seed, afterFast.graph["13"]?.inputs.noise_seed);
  assert.equal(afterFast.graph["13"]?.inputs.noise_seed, afterFast.graph["14"]?.inputs.seed);
  assert.equal(fast.graph["14"]?.inputs.seed, 9);
  assert.equal(fast.graph["14"]?.inputs.tags, "sunset, -white background, -simple background");
  assert.deepEqual(fast.graph["5"]?.inputs.text, ["14", 0]);
  assert.deepEqual(fast.graph["13"]?.inputs.positive, ["5", 0]);

  // 角色名 `character (series)` 括号原样保留，供 Capgen 识别
  const paren = krea2Backend.buildGraph({
    mode: "single", fast: false, prompt: "1girl, smile", width: 960, height: 1280, hd: false, seed: 1,
    role: { inject: "hong meiling (touhou), long hair" },
  });
  assert.equal(paren.graph["14"]?.inputs.tags, "1girl, smile, hong meiling (touhou), long hair, -white background, -simple background");
  assert.deepEqual(paren.graph["5"]?.inputs.text, ["14", 0]);
  assert.equal(paren.graph["14"]?.inputs.seed, 1);

  // ref 高强度（默认 strength 0.55 → startStep 4 ≥ 2）：删 4，插 LoadImage + VAEEncode，走纯 Turbo
  const ref = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "night, 1girl", width: 960, height: 1280, hd: false,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(ref.graph["4"], undefined);
  assert.equal(ref.graph["19"]?.class_type, "LoadImage");
  assert.equal(ref.graph["19"]?.inputs.image, "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png");
  assert.equal(ref.graph["20"]?.class_type, "VAEEncode");
  assert.deepEqual(ref.graph["20"]?.inputs, { pixels: ["19", 0], vae: ["3", 0] });
  assert.equal(ref.graph["1"], undefined);
  assert.equal(ref.graph["11"], undefined);
  assert.equal(ref.graph["7"], undefined);
  assert.equal(ref.graph["10"]?.inputs.unet_name, "krea2_anime_tuned_turbo_fp8_scaled.safetensors");
  const rt = ref.graph["13"]?.inputs;
  assert.deepEqual([rt?.add_noise, rt?.start_at_step, rt?.end_at_step, rt?.latent_image, rt?.return_with_leftover_noise], ["enable", 4, 8, ["20", 0], "disable"]);

  // ref 低强度（strength 0.9 → startStep round(0.8)=1 < 2）：走 Hybrid，Raw 从第 1 步起到第 2 步交给 Turbo
  const refLow = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "night", width: 960, height: 1280, hd: false, seed: 3, refStrength: 0.9,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(refLow.graph["1"]?.inputs.unet_name, KREA2_RAW_MODEL_FILE);
  assert.equal(refLow.graph["4"], undefined);
  assert.deepEqual([refLow.graph["7"]?.inputs.start_at_step, refLow.graph["7"]?.inputs.end_at_step, refLow.graph["7"]?.inputs.latent_image], [1, 2, ["20", 0]]);
  assert.deepEqual([refLow.graph["13"]?.inputs.add_noise, refLow.graph["13"]?.inputs.start_at_step, refLow.graph["13"]?.inputs.end_at_step, refLow.graph["13"]?.inputs.latent_image, refLow.graph["13"]?.inputs.return_with_leftover_noise], ["disable", 2, 10000, ["7", 0], "disable"]);
  assert.equal(refLow.graph["13"]?.inputs.noise_seed, 3);
  assert.equal(refLow.graph["7"]?.inputs.noise_seed, 3);

  // 强度 0.75 → startStep 2：恰好落在纯 Turbo 分支
  const refMid = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "x", width: 960, height: 1280, hd: false, refStrength: 0.75,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(refMid.graph["7"], undefined);
  assert.equal(refMid.graph["13"]?.inputs.start_at_step, 2);

  // ref × hd 2×2 矩阵：startStep >= 2 与 < 2 在 hd=true 时均保留 95/96/97
  const refHighHd = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "night", width: 960, height: 1280, hd: true, refStrength: 0.55,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(refHighHd.graph["1"], undefined);
  assert.equal(refHighHd.graph["7"], undefined);
  assert.equal(refHighHd.graph["13"]?.inputs.start_at_step, 4);
  assert.deepEqual(refHighHd.graph["9"]?.inputs.images, ["97", 0]);
  assert.equal(refHighHd.graph["97"]?.inputs.scale_by, 0.5);

  const refLowHd = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "night", width: 960, height: 1280, hd: true, refStrength: 0.9,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(refLowHd.graph["1"]?.inputs.unet_name, KREA2_RAW_MODEL_FILE);
  assert.equal(refLowHd.graph["7"]?.inputs.start_at_step, 1);
  assert.deepEqual(refLowHd.graph["9"]?.inputs.images, ["97", 0]);

  assert.throws(
    () => krea2Backend.buildGraph({ mode: "ref", fast: false, prompt: "x", width: 960, height: 1280, hd: false, refInputName: "../evil.png" }),
    /invalid draw input name/,
  );

  // hd: 3-node post-decode upscale without extra diffusion
  const hd = krea2Backend.buildGraph({ mode: "single", fast: false, prompt: "city", width: 1024, height: 1024, hd: true });
  assert.equal(hd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(hd.graph["95"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal(hd.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(hd.graph["96"]?.inputs.image, ["8", 0]);
  assert.equal(hd.graph["97"]?.class_type, "ImageScaleBy");
  assert.equal(hd.graph["97"]?.inputs.scale_by, 0.5);
  assert.deepEqual(hd.graph["9"]?.inputs.images, ["97", 0]);
  assert.equal(hd.graph["7"]?.inputs.end_at_step, 2);

  // multi unsupported
  assert.throws(
    () => krea2Backend.buildGraph({ mode: "multi", fast: false, prompt: "x", width: 1024, height: 1024, hd: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode/,
  );
});

test("execGraph 在 Raw 模型缺失时于提交前拒绝（Hybrid 节点 1 / 11 / 7 参与 object_info 校验）", async () => {
  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/queue") {
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === "/object_info/UNETLoader") {
      res.end(JSON.stringify({ UNETLoader: { input: { required: { unet_name: [["krea2_anime_tuned_turbo_fp8_scaled.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/CLIPLoader") {
      res.end(JSON.stringify({ CLIPLoader: { input: { required: { clip_name: [["qwen3vl_4b_fp8_scaled.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/VAELoader") {
      res.end(JSON.stringify({ VAELoader: { input: { required: { vae_name: [["qwen_image_vae.safetensors"], {}] } } } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  try {
    let submitted = false;
    const built = krea2Backend.buildGraph({ mode: "single", fast: false, prompt: "sky", width: 1024, height: 1024, hd: false });
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, built.graph, {
        deadline: 5000,
        outputNode: built.outputNode,
        outputType: built.outputType,
        onSubmitted: () => { submitted = true; },
      }),
      /ComfyUI model files missing:.*krea2_anime_tuned_raw_fp8_scaled\.safetensors/,
    );
    assert.equal(submitted, false);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("execGraph 在 /object_info/CLIPLoader 缺少 qwen3vl_4b_fp8_scaled.safetensors 时提前拒绝", async () => {
  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/queue") {
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === "/object_info/UNETLoader") {
      res.end(JSON.stringify({ UNETLoader: { input: { required: { unet_name: [["krea2_anime_tuned_raw_fp8_scaled.safetensors", "krea2_anime_tuned_turbo_fp8_scaled.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/CLIPLoader") {
      res.end(JSON.stringify({ CLIPLoader: { input: { required: { clip_name: [["qwen_3_06b_base.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/VAELoader") {
      res.end(JSON.stringify({ VAELoader: { input: { required: { vae_name: [["qwen_image_vae.safetensors"], {}] } } } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  try {
    let submitted = false;
    const built = krea2Backend.buildGraph({ mode: "fast", fast: true, prompt: "sky", width: 1024, height: 1024, hd: false });
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, built.graph, {
        deadline: 5000,
        outputNode: built.outputNode,
        outputType: built.outputType,
        onSubmitted: () => { submitted = true; },
      }),
      /ComfyUI model files missing:.*qwen3vl_4b_fp8_scaled\.safetensors/,
    );
    assert.equal(submitted, false);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
