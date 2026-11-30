/** krea2 单阶段画图后端测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execGraph } from "../src/tools/draw/engine.ts";
import { KREA2_RATIO_SIZES, krea2Backend, validateKrea2Template } from "../src/tools/draw/backends/krea2/index.ts";

test("krea2 模板契约校验与 16 倍数比例尺寸约束", () => {
  validateKrea2Template();
  krea2Backend.validateStartup();
  assert.throws(() => validateKrea2Template({}), /draw krea2 workflow contract mismatch/);

  for (const [ratio, [w, h]] of Object.entries(KREA2_RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width ${w} must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height ${h} must be multiple of 16`);
  }
});

test("krea2 能力声明与 single / fast / ref / hd / role 构图", () => {
  assert.equal(krea2Backend.id, "krea2");
  assert.equal(krea2Backend.loraFamily, "krea");
  assert.equal(krea2Backend.defaultModelFile, "Moody-Krea2-Mix-v7-fp8.safetensors");
  assert.deepEqual(krea2Backend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
  });

  // single: 12 steps, cfg 1, euler_ancestral / beta
  const single = krea2Backend.buildGraph({
    mode: "single", fast: false, prompt: "A girl on a rooftop at dusk", width: 960, height: 1280, hd: false,
    role: { inject: "claude_girl, orange hair" },
  });
  assert.equal(single.outputNode, "9");
  assert.equal(single.outputType, "temp");
  assert.equal(single.graph["1"]?.inputs.unet_name, "Moody-Krea2-Mix-v7-fp8.safetensors");
  assert.equal(single.graph["2"]?.inputs.clip_name, "qwen3vl_4b_fp8_scaled.safetensors");
  assert.equal(single.graph["2"]?.inputs.type, "krea2");
  assert.equal(single.graph["3"]?.inputs.vae_name, "qwen_image_vae.safetensors");
  assert.equal(single.graph["4"]?.inputs.width, 960);
  assert.equal(single.graph["4"]?.inputs.height, 1280);
  assert.equal(single.graph["6"]?.class_type, "ConditioningZeroOut");
  assert.equal(single.graph["7"]?.inputs.steps, 12);
  assert.equal(single.graph["7"]?.inputs.cfg, 1);
  assert.equal(single.graph["7"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(single.graph["7"]?.inputs.scheduler, "beta");
  assert.equal(single.graph["7"]?.inputs.denoise, 1);
  assert.ok(String(single.graph["5"]?.inputs.text).includes("claude_girl, orange hair"));
  assert.ok(String(single.graph["5"]?.inputs.text).includes("A girl on a rooftop at dusk"));
  assert.ok(!Object.values(single.graph).some((n) => n.class_type.includes("Lora") || n.class_type.includes("LoRA")));

  // fast: 8 steps + modelFile override without mutating template
  const fast = krea2Backend.buildGraph({
    mode: "fast", fast: true, prompt: "sunset", width: 1024, height: 1024, hd: false,
    modelFile: "custom-krea2.safetensors",
  });
  assert.equal(fast.graph["1"]?.inputs.unet_name, "custom-krea2.safetensors");
  assert.equal(fast.graph["7"]?.inputs.steps, 8);
  assert.equal(fast.workingVariant, "draw_fast");

  const afterFast = krea2Backend.buildGraph({ mode: "single", fast: false, prompt: "sunset", width: 1024, height: 1024, hd: false });
  assert.equal(afterFast.graph["1"]?.inputs.unet_name, "Moody-Krea2-Mix-v7-fp8.safetensors");

  // ref: deletes EmptyLatentImage, inserts LoadImage + VAEEncode
  const ref = krea2Backend.buildGraph({
    mode: "ref", fast: false, prompt: "change lighting to night", width: 960, height: 1280, hd: false,
    refInputName: "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
  });
  assert.equal(ref.graph["4"], undefined);
  assert.equal(ref.graph["19"]?.class_type, "LoadImage");
  assert.equal(ref.graph["20"]?.class_type, "VAEEncode");
  assert.deepEqual(ref.graph["7"]?.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["7"]?.inputs.denoise, 0.55);

  assert.throws(
    () => krea2Backend.buildGraph({ mode: "ref", fast: false, prompt: "x", width: 960, height: 1280, hd: false, refInputName: "../evil.png" }),
    /invalid draw input name/,
  );

  // hd: 3-node post-decode upscale without extra diffusion
  const hd = krea2Backend.buildGraph({ mode: "single", fast: false, prompt: "city", width: 1024, height: 1024, hd: true });
  assert.equal(hd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(hd.graph["95"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal(hd.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(hd.graph["97"]?.class_type, "ImageScaleBy");
  assert.equal(hd.graph["97"]?.inputs.scale_by, 0.375);
  assert.deepEqual(hd.graph["9"]?.inputs.images, ["97", 0]);

  // multi unsupported
  assert.throws(
    () => krea2Backend.buildGraph({ mode: "multi", fast: false, prompt: "x", width: 1024, height: 1024, hd: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode/,
  );
});

test("execGraph 在 /object_info/CLIPLoader 缺少 qwen3vl_4b_fp8_scaled.safetensors 时提前拒绝", async () => {
  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/queue") {
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === "/object_info/UNETLoader") {
      res.end(JSON.stringify({ UNETLoader: { input: { required: { unet_name: [["Moody-Krea2-Mix-v7-fp8.safetensors"], {}] } } } }));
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
