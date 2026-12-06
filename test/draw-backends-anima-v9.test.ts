/** DeltaMix 3.8B V9 独立后端（anima3.8b-v9）测试：作者管线、无 shift 节点、0 质量前缀、远景 FaceDetailer 与 multi 拒收。 */
import test from "node:test";
import assert from "node:assert/strict";
import { anima38bBackend, calcRemoteFaceMaxArea } from "../src/tools/draw/backends/anima3.8b/index.ts";
import {
  ANIMA38B_V9_NEGATIVE,
  ANIMA38B_V9_RATIO_SIZES,
  anima38bV9Backend,
  resolveV9Negative,
  resolveV9Positive,
  validateV9GraphInvariants,
} from "../src/tools/draw/backends/anima3.8b-v9/index.ts";
import { listCharacters } from "../src/tools/characters.ts";

const BASE = { width: 1104, height: 1472, hd: false, prompt: "1girl, solo, smile" } as const;
const ROLE = { inject: "ElysiaHi3, long pink hair, 1girl", lora: { file: "elysia.safetensors", weight: 0.9 } } as const;
const STYLE = { file: "watercolor.safetensors", weight: 0.8 } as const;

function allNodes(g: Record<string, { class_type: string }>): string[] {
  return Object.values(g).map((n) => n.class_type);
}

test("anima3.8b-v9 元数据：id / anima 族 / 默认底模 / 能力 / 比例表 / extraModelFileFields", () => {
  assert.equal(anima38bV9Backend.id, "anima3.8b-v9");
  assert.equal(anima38bV9Backend.loraFamily, "anima", "复用 anima 族 LoRA");
  assert.equal(anima38bV9Backend.defaultModelFile, "DeltaMix 3.8B V9.safetensors");
  assert.deepEqual(anima38bV9Backend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: ["single", "fast", "ref"],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });
  assert.deepEqual(anima38bV9Backend.extraModelFileFields, { UltralyticsDetectorProvider: ["model_name"] });
  assert.deepEqual(ANIMA38B_V9_RATIO_SIZES, {
    "1:1": [1280, 1280],
    "3:4": [1104, 1472],
    "4:3": [1472, 1104],
    "2:3": [1040, 1520],
    "3:2": [1520, 1040],
    "9:16": [928, 1648],
    "16:9": [1648, 928],
    "9:21": [800, 1856],
  });
  for (const [w, h] of Object.values(ANIMA38B_V9_RATIO_SIZES)) {
    assert.equal(w % 8, 0);
    assert.equal(h % 8, 0);
  }
  assert.notEqual(anima38bV9Backend.ratioSizes["3:4"], anima38bBackend.ratioSizes["3:4"], "V9 比例表独立于 V8");
  assert.doesNotThrow(() => anima38bV9Backend.validateStartup());
});

test("V9 全模式无 ModelSamplingAuraFlow / HaDeS：UNETLoader 直连（经 LoRA 链）→ KSampler；CLIP/VAE 为 Qwen 文本编码器", () => {
  const graphs = [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"a".repeat(36)}.png` }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, style: STYLE, role: ROLE, hd: true }),
  ];
  for (const built of graphs) {
    const classes = allNodes(built.graph);
    assert.ok(!classes.includes("ModelSamplingAuraFlow"), "严禁挂 shift 节点");
    assert.ok(!classes.includes("HaDeSAnimaAttentionGuidance"));
    assert.equal(built.graph["1"]?.class_type, "UNETLoader");
    assert.equal(built.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V9.safetensors");
    assert.deepEqual(built.graph["2"]?.inputs, { clip_name: "qwen_3_06b_base.safetensors", type: "qwen_image", device: "default" });
    assert.deepEqual(built.graph["3"]?.inputs, { vae_name: "qwen_image_vae.safetensors" });
    assert.equal(built.outputNode, "9");
    assert.equal(built.outputType, "temp");
    assert.doesNotThrow(() => validateV9GraphInvariants(built.graph));
  }
  // 无 LoRA 时 Stage 1 / Stage 2a 模型直连 UNETLoader
  const plain = graphs[0]!.graph;
  assert.equal((plain["7"]?.inputs.model as unknown[])[0], "1");
  assert.equal((plain["72"]?.inputs.model as unknown[])[0], "1");
  assert.equal((plain["4"]?.inputs.clip as unknown[])[0], "2");
});

test("V9 正向：默认 0 质量前缀、0 styleSuffix，按 [bypass, pbypass, 正文/角色注入] 拼装；负向为作者基线 + nbypass", () => {
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { bypass: "night", pbypass: "rain", roleInject: "red eyes" }),
    "night, rain, 1girl, solo, smile, red eyes",
  );
  assert.equal(resolveV9Positive("1girl, solo, smile", {}), "1girl, solo, smile");
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { profile: { qualityPrefix: "masterpiece, best quality, " } }),
    "masterpiece, best quality, 1girl, solo, smile",
  );
  assert.equal(
    resolveV9Positive("2girls, holding hands", { roleInject: "red eyes" }),
    "2girls, red eyes, holding hands",
    "多主体 + 单角色时 inject 插在人数词之后",
  );
  assert.equal(resolveV9Negative(), ANIMA38B_V9_NEGATIVE);
  assert.equal(resolveV9Negative(undefined, "extra fingers"), `${ANIMA38B_V9_NEGATIVE}, extra fingers`);
  assert.equal(resolveV9Negative({ negativeBaseline: "lowres" }, "blurry"), "lowres, blurry");
  assert.equal(ANIMA38B_V9_NEGATIVE, "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands");

  const g = anima38bV9Backend.buildGraph({
    ...BASE,
    mode: "single",
    fast: false,
    bypass: "night",
    pbypass: "rain",
    nbypass: "extra fingers",
    role: { inject: "ElysiaHi3, long pink hair, 1girl" },
  }).graph;
  assert.equal(g["4"]?.inputs.text, "night, rain, 1girl, solo, smile, ElysiaHi3, long pink hair");
  assert.equal(g["5"]?.inputs.text, `${ANIMA38B_V9_NEGATIVE}, extra fingers`);
  assert.ok(!/masterpiece|best quality|film grain|depth of field/.test(String(g["4"]?.inputs.text)));
});

test("V9 Stage 1：euler_ancestral / simple / cfg 5.0；single 40 步、fast 28 步、ref 38/28 步且 denoise=refStrength", () => {
  const single = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, seed: 7 });
  assert.deepEqual(
    (({ steps, cfg, sampler_name, scheduler, denoise }) => ({ steps, cfg, sampler_name, scheduler, denoise }))(single.graph["7"]!.inputs as never),
    { steps: 40, cfg: 5, sampler_name: "euler_ancestral", scheduler: "simple", denoise: 1 },
  );
  assert.equal(single.graph["7"]?.inputs.seed, 7);
  assert.equal(single.workingVariant, "draw_interaction");
  assert.deepEqual(single.graph["6"]?.inputs, { width: 1104, height: 1472, batch_size: 1 });

  const fast = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true });
  assert.equal(fast.graph["7"]?.inputs.steps, 28);
  assert.equal(fast.graph["7"]?.inputs.denoise, 1);
  assert.equal(fast.workingVariant, "draw_fast");

  const ref = anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"b".repeat(36)}.png` });
  assert.equal(ref.graph["7"]?.inputs.steps, 38);
  assert.equal(ref.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(ref.graph["19"]?.class_type, "LoadImage");
  assert.equal(ref.graph["20"]?.class_type, "VAEEncode");
  assert.deepEqual(ref.graph["7"]?.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["6"], undefined);
  assert.equal(ref.workingVariant, "draw");
  const refFast = anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: true, refInputName: `yugang-ref-${"b".repeat(36)}.png`, refStrength: 0.6 });
  assert.equal(refFast.graph["7"]?.inputs.steps, 28);
  assert.equal(refFast.graph["7"]?.inputs.denoise, 0.6);
  assert.equal(refFast.workingVariant, "draw_fast");
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: "../../etc/passwd.png" }),
    /invalid draw input name/,
  );
});

test("V9 Stage 2a：4x-AnimeSharp → 1.4×(fast 1.2×) → 精修 denoise ≤ 0.40（fast 0.25 / 常规 0.30），euler_ancestral/normal/cfg 3.5，无 shift", () => {
  for (const fast of [false, true]) {
    const built = anima38bV9Backend.buildGraph({ ...BASE, mode: fast ? "fast" : "single", fast });
    const g = built.graph;
    assert.equal(g["90"]?.class_type, "UpscaleModelLoader");
    assert.equal(g["90"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
    assert.equal(g["91"]?.class_type, "ImageUpscaleWithModel");
    assert.equal(g["92"]?.class_type, "ImageScaleBy");
    assert.equal(g["92"]?.inputs.scale_by, fast ? 0.3 : 0.35);
    assert.equal(g["70"]?.class_type, "VAEEncode");
    const s2 = g["72"]!.inputs;
    assert.equal(s2.steps, fast ? 8 : 18);
    assert.equal(s2.cfg, 3.5);
    assert.equal(s2.sampler_name, "euler_ancestral");
    assert.equal(s2.scheduler, "normal");
    assert.equal(s2.denoise, fast ? 0.25 : 0.3);
    assert.ok(Number(s2.denoise) <= 0.4);
    assert.deepEqual(s2.latent_image, ["70", 0]);
    assert.deepEqual(s2.positive, ["4", 0]);
    assert.deepEqual(s2.negative, ["5", 0]);
    assert.equal(g["73"]?.class_type, "VAEDecode");
    assert.deepEqual(built.stageMap?.sketch, ["43", "91"]);
    assert.deepEqual(built.stageMap?.refine, fast ? undefined : ["91", "72"]);
  }
});

test("V9 远景小脸 FaceDetailer：仅 single 非 fast 启用，面积 <4% 阈值、denoise ≤ 0.38，局部正向独立且含 roleInject；多主体不带单角色词", () => {
  const withRole = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, role: { ...ROLE, inject: "ElysiaHi3, long pink hair (braid), 1girl" } });
  const d = withRole.graph["213"]!.inputs;
  assert.equal(withRole.graph["210"]?.class_type, "UltralyticsDetectorProvider");
  assert.equal(withRole.graph["210"]?.inputs.model_name, "bbox/face_yolov8m.pt");
  assert.equal(withRole.graph["211"]?.class_type, "SEGSRangeFilterDetailerHookProvider");
  // Stage 2a 累计 1.4×，面积阈值 = w*h*0.04*(crop_factor 2)²
  assert.equal(withRole.graph["211"]?.inputs.max_value, calcRemoteFaceMaxArea(1546, 2061), "复用 V8 同款远景小脸面积 <4% 阈值");
  assert.equal(withRole.graph["212"]?.inputs.text, "detailed eyes, detailed face, ElysiaHi3, long pink hair \\(braid\\)");
  assert.equal(d.denoise, 0.35);
  assert.ok(Number(d.denoise) <= 0.38);
  assert.equal(d.cfg, 4.0);
  assert.equal(d.sampler_name, "euler_ancestral");
  assert.equal(d.scheduler, "normal");
  assert.deepEqual(d.positive, ["212", 0]);
  assert.deepEqual(d.negative, ["5", 0]);
  assert.deepEqual(d.bbox_detector, ["210", 0]);
  assert.deepEqual(d.detailer_hook, ["211", 0]);
  assert.equal((d.model as unknown[])[0], "93", "FaceDetailer 走 LoRA 链尾模型");
  assert.deepEqual(withRole.graph["9"]?.inputs.images, ["213", 0]);

  for (const built of [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"c".repeat(36)}.png` }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: true, refInputName: `yugang-ref-${"c".repeat(36)}.png` }),
  ]) {
    assert.equal(built.graph["213"], undefined, "fast / ref 不启用远景 FaceDetailer");
    assert.equal(built.graph["210"], undefined);
  }

  const multiSubject = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, prompt: "1girl, 1boy, holding hands", role: ROLE });
  assert.equal(multiSubject.graph["212"]?.inputs.text, "detailed eyes, detailed face", "多主体不把单角色特征词刷进所有人脸");
});

test("V9 Anima LoRA 正常挂接：style → role 链式 AnimaLoRARemapTagLoader，CLIP/MODEL 取链尾；内置角色全族可用", () => {
  const built = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, style: STYLE, role: ROLE, hd: true });
  const g = built.graph;
  assert.equal(g["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal((g["88"]?.inputs.model as unknown[])[0], "1");
  assert.equal((g["88"]?.inputs.clip as unknown[])[0], "2");
  assert.equal(g["88"]?.inputs.text, "<lora:watercolor.safetensors:0.8>");
  assert.equal(g["88"]?.inputs.auto_remap, true);
  assert.equal(g["93"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal((g["93"]?.inputs.model as unknown[])[0], "88");
  assert.equal((g["93"]?.inputs.clip as unknown[])[0], "88");
  assert.equal((g["7"]?.inputs.model as unknown[])[0], "93");
  assert.equal((g["72"]?.inputs.model as unknown[])[0], "93");
  assert.equal((g["213"]?.inputs.model as unknown[])[0], "93");
  for (const id of ["4", "5", "212"]) assert.equal((g[id]?.inputs.clip as unknown[])[0], "93");
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, role: { inject: "", lora: { file: "../x.safetensors", weight: 1 } } }),
    /invalid draw lora/,
  );
  // 全部内置 Anima 角色 LoRA 均可经 V9 后端挂接
  let checked = 0;
  for (const entry of listCharacters()) {
    if (entry.group === "style" || !entry.lora) continue;
    assert.doesNotThrow(() =>
      anima38bV9Backend.buildGraph({
        ...BASE,
        mode: "single",
        fast: false,
        role: { inject: entry.inject, lora: { file: entry.lora, weight: 1 } },
      })
    , entry.key);
    checked += 1;
  }
  assert.ok(checked >= 90, `应覆盖全部 Anima 角色 LoRA，实际 ${checked}`);
});

test("V9 HD：最终解码图后净 1.5× 像素超分（4x × 0.375），严禁在 3× latent 上扩散", () => {
  const g = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, hd: true }).graph;
  assert.equal(g["95"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal((g["96"]?.inputs.image as unknown[])[0], "213", "HD 接在 FaceDetailer 之后");
  assert.equal(g["97"]?.inputs.scale_by, 0.375);
  assert.deepEqual(g["9"]?.inputs.images, ["97", 0]);
  const samplers = Object.values(g).filter((n) => n.class_type === "KSampler");
  assert.equal(samplers.length, 2, "HD 不引入额外扩散节点");
  const fast = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, hd: true }).graph;
  assert.equal((fast["96"]?.inputs.image as unknown[])[0], "73");
  assert.deepEqual(fast["9"]?.inputs.images, ["97", 0]);
});

test("V9 拒收 multi，且 modelFile 覆盖不污染默认底模", () => {
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "multi", fast: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode: multi/,
  );
  const override = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, modelFile: "custom38.safetensors" });
  assert.equal(override.graph["1"]?.inputs.unet_name, "custom38.safetensors");
  const after = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true });
  assert.equal(after.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V9.safetensors");
  assert.equal(anima38bV9Backend.defaultModelFile, "DeltaMix 3.8B V9.safetensors");
});

test("V9 qualityBoost：single / fast / ref 默认 0 质量前缀，qualityBoost=true 才前置作者质量起手词", () => {
  const BOOST_PREFIX = "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ";
  const NO_QUALITY = /masterpiece|best quality|absurdres|score_\d|chiaroscuro/i;
  for (const mode of [
    { mode: "single" as const, fast: false },
    { mode: "fast" as const, fast: true },
    { mode: "ref" as const, fast: false, refInputName: `yugang-ref-${"d".repeat(36)}.png` },
  ]) {
    const dflt = anima38bV9Backend.buildGraph({ ...BASE, ...mode }).graph;
    const off = anima38bV9Backend.buildGraph({ ...BASE, ...mode, qualityBoost: false }).graph;
    const boosted = anima38bV9Backend.buildGraph({ ...BASE, ...mode, qualityBoost: true }).graph;
    const t = String(dflt["4"]?.inputs.text);
    assert.ok(!NO_QUALITY.test(t), `V9 ${mode.mode} 默认应 0 质量前缀：${t}`);
    assert.equal(String(off["4"]?.inputs.text), t);
    const bt = String(boosted["4"]?.inputs.text);
    assert.ok(bt.startsWith(BOOST_PREFIX), `V9 ${mode.mode} qualityBoost 应前置作者质量词：${bt}`);
    assert.equal(bt.slice(BOOST_PREFIX.length), t);
    const s2 = String(boosted["14"]?.inputs.text ?? boosted["13"]?.inputs.text ?? "");
    assert.ok(s2 === "" || !NO_QUALITY.test(s2) || s2.startsWith(BOOST_PREFIX), "Stage 2 不混入其它质量词");
  }
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { profile: { qualityPrefix: "" }, qualityBoost: true }),
    `${BOOST_PREFIX.trimEnd()} 1girl, solo, smile`,
  );
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { profile: { qualityBoostPrefix: "hq, " }, qualityBoost: true }),
    "hq, 1girl, solo, smile",
    "promptProfile.qualityBoostPrefix 可覆写内置作者词",
  );
});
