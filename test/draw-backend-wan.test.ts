/**
 * Wan 2.7 + DeltaMix 3.8B V8 ComfyUI 原生混合后端（anima3.8b-wan）测试：
 *  - single / single-hd / fast / ref（含 ref+fast、ref+hd）图结构、参数与加速档位；
 *  - S5 禁止自动补 `1girl, solo, ` 前缀；S9 未传 seed 时每次随机化节点 "50" seed；
 *  - C1 / S1 全 8 档 ratioSizes 16 对齐、落在 [256, 2560] 且 ×2.1 ≤ 4096；
 *  - Review Focus 3 ref 守卫；M3 0-LoRA 兼容；Review Focus 1 & 5 注册与隔离守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { anima38bWanBackend, ANIMA38B_WAN_RATIO_SIZES } from "../src/tools/draw/backends/anima3.8b-wan/index.ts";
import { DRAW_BACKEND_IDS, CONFIGURABLE_DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_MODEL_ALIASES, DRAW_MODELS, resolveDrawModel } from "../src/tools/draw/models.ts";
import { buildAnimaCatalogVars } from "../src/tools/draw/local-llm.ts";
import { buildDrawGraph, resolveDrawRequest } from "../src/tools/draw/prepare.ts";

const VALID_REF = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";

/** 按模型文件反查默认底模（等价于已退役的 resolveDrawModelByFile）：按注册顺序先到先得。 */
const resolveDrawModelByFile = (file: string) => {
  const trimmed = file.trim();
  if (!trimmed) return undefined;
  return [...DRAW_MODELS.values()].find((spec) => spec.file === trimmed);
};

test("anima3.8b-wan 元信息、能力声明、尺寸守卫（C1/S1）与隔离注册（Review Focus 1 & 5）", () => {
  assert.equal(anima38bWanBackend.id, "anima3.8b-wan");
  assert.equal(anima38bWanBackend.loraFamily, "anima-wan");
  assert.equal(anima38bWanBackend.defaultModelFile, "DeltaMix 3.8B V8.safetensors");
  assert.equal(anima38bWanBackend.noRetryOnExecError, true);
  assert.deepEqual(anima38bWanBackend.extraModelFileFields, {
    UltralyticsDetectorProvider: ["model_name"],
  });
  assert.deepEqual(anima38bWanBackend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    characterCards: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });

  // 全 8 档尺寸：16 对齐、[256, 2560]、动态 Stage 2a 精修后长边 ≤ 2500、HD 后长边 ≤ 4096
  assert.deepEqual(ANIMA38B_WAN_RATIO_SIZES, {
    "1:1": [1376, 1376],
    "3:4": [1200, 1600],
    "4:3": [1600, 1200],
    "2:3": [1120, 1680],
    "3:2": [1680, 1120],
    "9:16": [1040, 1840],
    "16:9": [1840, 1040],
    "9:19.5": [944, 2048],
  });
  for (const [ratio, [w, h]] of Object.entries(ANIMA38B_WAN_RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width ${w} must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height ${h} must be multiple of 16`);
    assert.ok(w >= 256 && w <= 2560 && h >= 256 && h <= 2560, `${ratio} out of [256, 2560]: ${w}x${h}`);
    const built = anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: true,
      prompt: "1girl, smile",
      layoutPrompt: "A smiling girl",
      width: w,
      height: h,
      seed: 42,
    });
    const scaleBy = Number(built.graph["23"]?.inputs.scale_by);
    const stage2aScale = Math.round(scaleBy * 4 * 1000) / 1000;
    const refinedW = Math.round(w * stage2aScale);
    const refinedH = Math.round(h * stage2aScale);
    assert.ok(Math.max(refinedW, refinedH) <= 2500, `${ratio} Stage 2a exceeds 2500: ${refinedW}x${refinedH}`);
    assert.ok(Math.round(Math.max(refinedW, refinedH) * 1.5) <= 4096, `${ratio} hd exceeds 4096`);
    assert.equal(built.graph["211"]?.inputs.max_value, Math.round(refinedW * refinedH * 0.04 * 4), `${ratio} FaceDetailer max_value`);
  }
  // 显式核对 3:4 / 9:16 / 9:19.5 三档动态倍率
  for (const [ratio, expectedScaleBy] of [["3:4", 0.35], ["9:16", 0.325], ["9:19.5", 0.3]] as const) {
    const [w, h] = ANIMA38B_WAN_RATIO_SIZES[ratio];
    const built = anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl, smile",
      layoutPrompt: "A smiling girl",
      width: w,
      height: h,
      seed: 42,
    });
    assert.equal(built.graph["23"]?.inputs.scale_by, expectedScaleBy, `anima3.8b-wan ${ratio}`);
  }

  // Review Focus 1 & 5
  assert.ok((DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-wan"));
  assert.equal((CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-wan"), false);
  assert.equal(resolveDrawModel("Wan + DeltaMix 3.8B V8")?.backendId, "anima3.8b-wan");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.backendId, "anima3.8b");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.key, "DeltaMix 3.8B V8");
  assert.equal(DRAW_MODEL_ALIASES["Wan + DeltaMix 3.8B V8"], undefined);
  assert.equal(buildAnimaCatalogVars().models.includes("Wan + DeltaMix 3.8B V8"), false);

  const fallback = resolveDrawRequest(
    { prompt: "1girl" },
    { messages: {}, animaOnly: true, drawBackend: () => "anima3.8b-wan" },
  );
  assert.equal(fallback.backend.id, "anima3.8b");
});

test("anima3.8b-wan single / single-hd / fast 图结构、双轨槽位、采样步数与加速档位", () => {
  // 1. single
  const single = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, twilight rooftop, warm rim light",
    layoutPrompt: "A girl stands near the railing at dusk looking right.",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 777,
  });
  assert.equal(single.outputNode, "38");
  assert.equal(single.outputType, "output");
  assert.equal(single.workingVariant, "draw_interaction");
  assert.equal(single.graph["50"]?.class_type, "YugangDashScopeImage");
  assert.equal(single.graph["50"]?.inputs.model, "wan2.7-image");
  assert.equal(single.graph["50"]?.inputs.width, 1248);
  assert.equal(single.graph["50"]?.inputs.height, 1664);
  assert.equal(single.graph["50"]?.inputs.seed, 777);
  assert.equal(single.graph["50"]?.inputs.match_reference_aspect, false);
  assert.ok(String(single.graph["50"]?.inputs.prompt).startsWith("A girl stands near the railing at dusk looking right."));
  assert.ok(String(single.graph["50"]?.inputs.prompt).includes("flat cel-shaded anime illustration"));
  assert.equal(single.graph["51"]?.class_type, "VAEEncode");
  assert.deepEqual(single.graph["51"]?.inputs.pixels, ["50", 0]);
  assert.deepEqual(single.graph["11"]?.inputs.latent_image, ["51", 0]);
  assert.equal(single.graph["11"]?.inputs.steps, 30);
  assert.equal(single.graph["11"]?.inputs.cfg, 4.5);
  assert.equal(single.graph["11"]?.inputs.denoise, 0.75);
  assert.equal(single.graph["27"]?.inputs.steps, 16);
  assert.equal(single.graph["27"]?.inputs.denoise, 0.32);
  assert.equal(single.graph["213"]?.class_type, "FaceDetailer");
  assert.equal(single.graph["213"]?.inputs.steps, 16);
  assert.equal(single.graph["213"]?.inputs.denoise, 0.34);
  assert.equal(single.graph["901"]?.class_type, "PatchSageAttention");
  assert.equal(single.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.equal(single.graph["902"]?.inputs.residual_diff_threshold, 0.06);

  // 2. single-hd：无 902，有 95/96/97
  const hd = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, starry sky",
    layoutPrompt: "A girl under starry sky",
    width: 1248,
    height: 1664,
    hd: true,
    seed: 888,
  });
  assert.equal(hd.graph["902"], undefined);
  assert.equal(hd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(hd.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(hd.graph["97"]?.class_type, "ImageScaleBy");
  assert.deepEqual(hd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(hd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });

  // 3. fast：26 步 + Stage 2a 16 步 + 902 fast 档，fitFastBaseSize
  const fast = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "1girl, smiling",
    layoutPrompt: "Girl smiling at camera",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 999,
  });
  assert.equal(fast.outputNode, "9");
  assert.equal(fast.outputType, "temp");
  assert.equal(fast.workingVariant, "draw_fast");
  assert.equal(fast.graph["50"]?.inputs.width, 864);
  assert.equal(fast.graph["50"]?.inputs.height, 1152);
  assert.equal(fast.graph["7"]?.inputs.steps, 26);
  assert.equal(fast.graph["7"]?.inputs.denoise, 0.75);
  assert.equal(fast.graph["72"]?.inputs.steps, 16);
  assert.equal(fast.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(fast.graph["902"]?.inputs.residual_diff_threshold, 0.1);
  assert.equal(fast.graph["213"], undefined);
});

test("anima3.8b-wan single 与 card 的 pos 直通词位于预设正向词之后、agent 正文之前", () => {
  const WAN_HEAD = "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, ";
  const singlePos = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, twilight rooftop, warm rim light",
    layoutPrompt: "A girl stands near the railing at dusk looking right.",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 777,
    pos: "bp_wan",
  });
  const singleText = String(singlePos.graph["7"]?.inputs.text);
  assert.ok(
    singleText.startsWith(`${WAN_HEAD}bp_wan, 1girl, twilight rooftop, warm rim light`),
    `wan single 拼接顺序：预设正向词 → 用户 pos → agent 正文：${singleText}`,
  );
  assert.equal(String(singlePos.graph["25"]?.inputs.text), singleText);

  const cardPos = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "1girl, garden tea party",
    layoutPrompt: "Image 1 character having tea in a sunlit garden.",
    width: 1248,
    height: 1664,
    seed: 555,
    pos: "bp_wan",
    cardRefNames: [`yugang-card-claude-${"a".repeat(12)}.jpg`],
  });
  const cardText = String(cardPos.graph["25"]?.inputs.text);
  assert.ok(
    cardText.startsWith(`${WAN_HEAD}bp_wan, 1girl, garden tea party`),
    `wan card 拼接顺序：预设正向词 → 用户 pos → agent 正文：${cardText}`,
  );
});

test("anima3.8b-wan S5 禁止自动补 1girl, solo 与 S9 未传 seed 随机化", () => {
  const twoGirls = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "2girls, standing on a cliff, sunset",
    layoutPrompt: "Two girls stand together on a sea cliff.",
    width: 1248,
    height: 1664,
    hd: false,
  });
  assert.ok(!String(twoGirls.graph["7"]?.inputs.text).includes("1girl, solo"));
  assert.ok(!String(twoGirls.graph["25"]?.inputs.text).includes("1girl, solo"));

  const scenery = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "coastal landscape, no humans, waves",
    layoutPrompt: "Rocky coast with crashing waves at dawn.",
    width: 1664,
    height: 1248,
    hd: false,
  });
  assert.ok(!String(scenery.graph["4"]?.inputs.text).includes("1girl, solo"));
  assert.ok(!String(scenery.graph["71"]?.inputs.text).includes("1girl, solo"));

  // S9：未传 seed 时两次 buildGraph 节点 "50" seed 不同
  const a = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
  });
  const b = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
  });
  assert.notEqual(a.graph["50"]?.inputs.seed, b.graph["50"]?.inputs.seed);
});

test("anima3.8b-wan ref 守卫（Review Focus 3）与 M3 0-LoRA / multi 拒绝守卫", () => {
  // ref 正常
  const refSingle = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "night city lights, neon reflections",
    layoutPrompt: "Change background to rainy night street while keeping the character pose.",
    width: 1248,
    height: 1664,
    hd: false,
    refInputName: VALID_REF,
  });
  assert.equal(refSingle.graph["52"]?.class_type, "LoadImage");
  assert.equal(refSingle.graph["52"]?.inputs.image, VALID_REF);
  assert.deepEqual(refSingle.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.equal(refSingle.graph["50"]?.inputs.match_reference_aspect, true);
  assert.equal(refSingle.graph["50"]?.inputs.width, 1248);
  assert.equal(refSingle.graph["50"]?.inputs.height, 1664);

  // fast + ref 按 fitFastBaseSize 设置 "50" 宽高（~1MP）
  const refFast = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: true,
    prompt: "night city",
    layoutPrompt: "Night street edit",
    width: 1248,
    height: 1664,
    hd: false,
    refInputName: VALID_REF,
  });
  assert.equal(refFast.graph["52"]?.inputs.image, VALID_REF);
  assert.deepEqual(refFast.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.equal(refFast.graph["50"]?.inputs.match_reference_aspect, true);
  assert.equal(refFast.graph["50"]?.inputs.width, 864);
  assert.equal(refFast.graph["50"]?.inputs.height, 1152);
  assert.equal(refFast.outputNode, "9");

  // ref + hd
  const refHd = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "night city",
    layoutPrompt: "Night street edit",
    width: 1248,
    height: 1664,
    hd: true,
    refInputName: VALID_REF,
  });
  assert.equal(refHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(refHd.graph["902"], undefined);

  // 非法 refInputName 抛错
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "ref",
      fast: false,
      prompt: "test",
      width: 1248,
      height: 1664,
      hd: false,
      refInputName: "../bad.png",
    }),
    /invalid draw input name/,
  );

  // M3：无 lora 的 role 只并入正向词、不注 LoRA 节点、不改图拓扑
  const noRole = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 7,
  });
  const withBareRole = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 7,
    role: { inject: "blue hair" },
  });
  assert.ok(!Object.values(withBareRole.graph).some((n) => n.class_type.includes("Lora") || n.class_type.includes("LoRA")));
  const barePositive = String(withBareRole.graph["7"]?.inputs.text);
  assert.ok(barePositive.includes("blue hair"), "无 lora 的 role.inject 仍并入 V8 正向词");
  assert.ok(barePositive.indexOf("1girl") < barePositive.indexOf("blue hair"), "角色词插在人数词之后");
  assert.ok(!String(withBareRole.graph["50"]?.inputs.prompt).includes("blue hair"), "Wan 2.7 layoutPrompt 不受 role 影响");
  assert.ok(String(withBareRole.graph["212"]?.inputs.text).includes("blue hair"), "单人时 FaceDetailer 带角色词");
  // 27 / 213 的 seed 每次随机，比较时排除；其余节点必须完全一致
  const { "7": _a, "25": _b, "212": _c, "27": _s27, "213": _s213, ...restWithRole } = withBareRole.graph;
  const { "7": _d, "25": _e, "212": _f, "27": _t27, "213": _t213, ...restNoRole } = noRole.graph;
  assert.deepEqual(restWithRole, restNoRole, "无 lora 的 role 不改变其它任何节点");

  // style / multi 明确抛错（role.lora 已放开，见下方专项测试）
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      hd: false,
      style: { file: "s.safetensors", weight: 0.7 },
    }),
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "multi",
      fast: false,
      prompt: "2girls",
      width: 1248,
      height: 1664,
      hd: false,
      parts: [{ text: "a" }, { text: "b" }],
    }),
  );
});

test("anima3.8b-wan 角色卡模式：card / card-hd / fast、6 槽参考图、310–312 轻 LoRA 无撞车与下划线标签保留", () => {
  const cardRefs4 = [
    "yugang-card-claude-0123456789ab.jpg",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];

  // 1. 标准 card 模式：跳 Stage 1（无 11/51），50 直连 22，27 锁死 40步/cfg 4.0/d=0.40/model=["101",0]
  const card = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "1girl, garden tea party",
    layoutPrompt: "Image 1 character having tea in a sunlit garden, matching the style of Images 2, 3, and 4.",
    width: 1248,
    height: 1664,
    seed: 555,
    cardRefNames: cardRefs4,
  });
  assert.equal(card.outputNode, "38");
  assert.equal(card.outputType, "output");
  assert.equal(card.graph["11"], undefined);
  assert.equal(card.graph["51"], undefined);
  assert.deepEqual(card.graph["22"]?.inputs.image, ["50", 0]);
  assert.equal(card.graph["50"]?.inputs.match_reference_aspect, false);
  assert.ok(!String(card.graph["50"]?.inputs.prompt).includes("flat cel-shaded"));
  assert.ok(String(card.graph["50"]?.inputs.prompt).includes("detailed Japanese anime illustration"));
  assert.equal(card.graph["52"]?.inputs.image, cardRefs4[0]);
  assert.equal(card.graph["53"]?.inputs.image, cardRefs4[1]);
  assert.equal(card.graph["54"]?.inputs.image, cardRefs4[2]);
  assert.equal(card.graph["55"]?.inputs.image, cardRefs4[3]);
  assert.equal(card.graph["56"], undefined);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_2, ["53", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_3, ["54", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_4, ["55", 0]);
  assert.equal(card.graph["27"]?.inputs.steps, 40);
  assert.equal(card.graph["27"]?.inputs.cfg, 4.0);
  assert.equal(card.graph["27"]?.inputs.denoise, 0.4);
  assert.deepEqual(card.graph["27"]?.inputs.model, ["101", 0]);
  assert.equal(card.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.deepEqual(card.stageMap, { refine: ["22", "27"], detail: ["213"] });

  // 2. fast + cardRefNames：复用 card.json（steps=30, d=0.40, outputNode="38", fitFastBaseSize）
  const cardFast = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    hd: false,
    prompt: "1girl, garden",
    layoutPrompt: "Image 1 character in garden",
    width: 1248,
    height: 1664,
    seed: 666,
    cardRefNames: cardRefs4,
  });
  assert.equal(cardFast.outputNode, "38");
  assert.equal(cardFast.outputType, "output");
  assert.equal(cardFast.workingVariant, "draw_fast");
  assert.equal(cardFast.graph["50"]?.inputs.width, 864);
  assert.equal(cardFast.graph["50"]?.inputs.height, 1152);
  assert.equal(cardFast.graph["27"]?.inputs.steps, 30);
  assert.equal(cardFast.graph["27"]?.inputs.denoise, 0.4);
  assert.equal(cardFast.graph["9"], undefined);

  // fast && hd 互斥拒绝
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: true,
      hd: true,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: cardRefs4,
    }),
    /fast.*hd|互斥/,
  );

  // 3. hd + 3 异文件 cardLoras + 6 槽参考图：LoRA 占 310..312 不与 95 UpscaleModelLoader 撞车，保留 95–97 且无 902
  const sixRefs = [
    "yugang-card-deepseek-0123456789ab.jpg",
    "yugang-card-qwen-0123456789ab.jpg",
    "yugang-card-elysia-0123456789ab.png",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];
  const cardHd = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: true,
    prompt: "3girls, tea party",
    layoutPrompt: "Three girls having tea",
    width: 1248,
    height: 1664,
    seed: 777,
    cardRefNames: sixRefs,
    cardLoras: [
      { file: "aigrilsV1.0.safetensors", weight: 0.45 },
      { file: "Elysia_Hi3_Part01_Anima-01.safetensors", weight: 0.5 },
      { file: "third_char.safetensors", weight: 0.42 },
    ],
    cardPromptTags: ["aigirls（deepseek）, Ely_One"],
  });
  assert.equal(cardHd.graph["902"], undefined);
  assert.equal(cardHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.deepEqual(cardHd.graph["96"]?.inputs.upscale_model, ["95", 0]);
  assert.deepEqual(cardHd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(cardHd.stageMap, { refine: ["22", "27"], detail: ["213", "96"] });
  assert.deepEqual(cardHd.graph["50"]?.inputs.reference_image_6, ["57", 0]);
  assert.equal(cardHd.graph["310"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["310"]?.inputs.model, ["901", 0]);
  assert.equal(cardHd.graph["311"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["311"]?.inputs.model, ["310", 0]);
  assert.equal(cardHd.graph["312"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["312"]?.inputs.model, ["311", 0]);
  assert.deepEqual(cardHd.graph["101"]?.inputs.model, ["312", 0]);
  assert.deepEqual(cardHd.graph["27"]?.inputs.model, ["101", 0]);
  assert.deepEqual(cardHd.graph["213"]?.inputs.model, ["312", 0]);
  for (const clipConsumer of ["25", "26", "212", "213"]) {
    assert.deepEqual(cardHd.graph[clipConsumer]?.inputs.clip, ["312", 1]);
  }
  // cardPromptTags 保留下划线与全角括号仅并入 25，212 FaceDetailer 保持纯 detailed eyes, detailed face
  const pos25 = String(cardHd.graph["25"]?.inputs.text);
  assert.ok(pos25.includes("aigirls（deepseek）"), pos25);
  assert.ok(pos25.includes("Ely_One"), pos25);
  assert.equal(cardHd.graph["212"]?.inputs.text, "detailed eyes, detailed face");

  // 4. 非法权重、非法 ref 名、超 6 张、mode=ref 互斥均抛错
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "ref",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      refInputName: VALID_REF,
      cardRefNames: cardRefs4,
    }),
    /ref/,
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: ["../bad.jpg"],
    }),
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: [...sixRefs, "yugang-style-04-abcdef012345.jpg"],
    }),
  );
  for (const badWeight of [0.35, 0.65]) {
    assert.throws(
      () => anima38bWanBackend.buildGraph({
        mode: "single",
        fast: false,
        hd: false,
        prompt: "1girl",
        width: 1248,
        height: 1664,
        cardRefNames: cardRefs4,
        cardLoras: [{ file: "aigrilsV1.0.safetensors", weight: badWeight }],
      }),
    );
  }
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: cardRefs4,
      cardLoras: [{ file: "../evil.safetensors", weight: 0.45 }],
    }),
  );
});

test("anima3.8b-wan 角色卡 tag 去重（含句号前末词）与人数词后/光影句前逗号插入（F-d324af9d0728）", () => {
  const cardRefs4 = [
    "yugang-card-deepseek-0123456789ab.jpg",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];
  const built = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "1girl, blue hair. Soft warm afternoon sunlight filters through glass.",
    layoutPrompt: "Image 1 character sitting by a window.",
    width: 1200,
    height: 1600,
    seed: 123,
    cardRefNames: cardRefs4,
    cardPromptTags: ["aigirls（deepseek）, blue hair, whale print"],
  });
  const pos25 = String(built.graph["25"]?.inputs.text);
  assert.ok(
    pos25.includes("1girl, aigirls（deepseek）, whale print, blue hair. Soft warm afternoon sunlight filters through glass."),
    `unexpected pos25: ${pos25}`,
  );
  assert.equal(pos25.match(/blue hair/g)?.length ?? 0, 1, `blue hair 不得重复注入: ${pos25}`);
  assert.doesNotMatch(pos25, /glass\. aigirls/);
});

test("anima3.8b-wan 无角色卡单人路径按需在 310 挂 Anima 角色 LoRA（single / fast / hd / ref）并改接全部下游消费者", () => {
  const role = {
    inject: "EdenHi3, Edn_1, eden (golden diva) (honkai impact), 1girl, solo, long brown hair, aigirls（deepseek）",
    lora: { file: "EdenHi3_Anima.safetensors", weight: 0.8 },
  };
  const cases = [
    { mode: "single" as const, fast: false, hd: false, baseNode: "902", samplers: ["101", "27", "213"], clips: ["7", "8", "25", "26", "212", "213"], passthrough: "11", posNode: "7", negNode: "8" },
    { mode: "fast" as const, fast: true, hd: false, baseNode: "902", samplers: ["101", "72"], clips: ["4", "5", "71"], passthrough: "7", posNode: "4", negNode: "5" },
    { mode: "single" as const, fast: false, hd: true, baseNode: "901", samplers: ["101", "27", "213"], clips: ["7", "8", "25", "26", "212", "213"], passthrough: "11", posNode: "7", negNode: "8" },
    { mode: "ref" as const, fast: false, hd: false, baseNode: "902", samplers: ["101", "27", "213"], clips: ["7", "8", "25", "26", "212", "213"], passthrough: "11", posNode: "7", negNode: "8" },
    { mode: "ref" as const, fast: true, hd: false, baseNode: "902", samplers: ["101", "72"], clips: ["4", "5", "71"], passthrough: "7", posNode: "4", negNode: "5" },
  ];
  for (const c of cases) {
    const built = anima38bWanBackend.buildGraph({
      mode: c.mode,
      fast: c.fast,
      hd: c.hd,
      prompt: "1girl, solo, standing outdoors, long brown hair",
      layoutPrompt: "A girl standing outdoors",
      width: 1200,
      height: 1600,
      seed: 42,
      refInputName: c.mode === "ref" ? VALID_REF : undefined,
      role,
    });
    const g = built.graph;
    // 310 = AnimaLoRARemapTagLoader，接在 902（无 902 的 hd 为 901）与 CLIPLoader 2 之后
    assert.deepEqual(g["310"], {
      class_type: "AnimaLoRARemapTagLoader",
      inputs: {
        model: [c.baseNode, 0],
        clip: ["2", 0],
        text: "<lora:EdenHi3_Anima.safetensors:0.8>",
        default_weight: 1,
        weight_multiplier: 1,
        auto_remap: true,
        save_remapped: false,
        extend_to_new_layers: false,
        extend_strength: 0.5,
        manifest: "Auto (Recommended)",
      },
    });
    for (const id of c.samplers) assert.deepEqual(g[id]?.inputs.model, ["310", 0], `${c.mode}/${c.hd ? "hd" : c.fast ? "fast" : "std"} 节点 ${id} model 应改接 310`);
    for (const id of c.clips) assert.deepEqual(g[id]?.inputs.clip, ["310", 1], `${c.mode} 节点 ${id} clip 应改接 310`);
    // 已接在 101 之后的采样器保持 ["101", 0]（经 101 间接吃到 LoRA）
    assert.deepEqual(g[c.passthrough]?.inputs.model, ["101", 0]);
    // Wan 2.7 打底节点 50 不经 LoRA 模型，layoutPrompt 原样
    assert.equal(g["50"]?.class_type, "YugangDashScopeImage");
    assert.ok(String(g["50"]?.inputs.prompt).startsWith("A girl standing outdoors"), `layoutPrompt 原样: ${g["50"]?.inputs.prompt}`);
    assert.ok(!String(g["50"]?.inputs.prompt).includes("EdenHi3"), "Wan 2.7 layoutPrompt 不得混入角色触发词");
    // V8 正向词：人数词后插入角色词（solo 不是人数词，与 anima3.8b / 角色卡路径同语义），保留下划线与全角触发词，括号转义，去重（prompt 已有 long brown hair / 1girl / solo）
    const positive = String(g[c.posNode]?.inputs.text);
    assert.ok(positive.includes("1girl, EdenHi3, Edn_1, eden \\(golden diva\\) \\(honkai impact\\), aigirls（deepseek）, solo, standing outdoors, long brown hair"), `unexpected positive: ${positive}`);
    assert.equal(positive.match(/long brown hair/g)?.length, 1, `不得重复注入: ${positive}`);
    if (!c.fast) {
      assert.equal(String(g["25"]?.inputs.text), positive, "25 与 7 正向词一致");
      // 单人：FaceDetailer 212 带角色词
      assert.ok(String(g["212"]?.inputs.text).includes("EdenHi3, Edn_1"), "单人 FaceDetailer 应带角色触发词");
    }
    // 负向词只换 clip 来源，内容不含角色词
    assert.ok(!String(g[c.negNode]?.inputs.text).includes("EdenHi3"));
  }

  // 多人：FaceDetailer 212 不带角色词（防瞳色 / 发色串染），但 V8 正向词仍并入角色词
  const multi = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "2girls, standing outdoors",
    layoutPrompt: "Two girls standing outdoors",
    width: 1200,
    height: 1600,
    seed: 42,
    role,
  });
  assert.ok(!String(multi.graph["212"]?.inputs.text).includes("EdenHi3"), "多人 FaceDetailer 不得带角色词");
  assert.ok(String(multi.graph["7"]?.inputs.text).includes("2girls, EdenHi3, Edn_1"), "多人 V8 正向词人数词后仍并入角色词");

  // 非法 LoRA（权重越界 / 文件名带路径）拒绝
  for (const bad of [
    { file: "EdenHi3_Anima.safetensors", weight: 0.3 },
    { file: "EdenHi3_Anima.safetensors", weight: 1.5 },
    { file: "../evil.safetensors", weight: 0.8 },
  ]) {
    assert.throws(
      () => anima38bWanBackend.buildGraph({
        mode: "single",
        fast: false,
        hd: false,
        prompt: "1girl",
        width: 1200,
        height: 1600,
        role: { inject: "EdenHi3", lora: bad },
      }),
      /invalid draw lora/,
    );
  }

  // 角色卡路径与 role.lora 互斥
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1200,
      height: 1600,
      cardRefNames: ["yugang-card-deepseek-0123456789ab.jpg", "yugang-style-01-abcdef012345.jpg", "yugang-style-02-abcdef012345.jpg", "yugang-style-03-abcdef012345.jpg"],
      role,
    }),
    /cannot be combined with role LoRA/,
  );

  // 零回归：无 role 时不出现 310，也没有任何节点链接到 310
  for (const [mode, fast, hd] of [["single", false, false], ["fast", true, false], ["single", false, true]] as const) {
    const g = anima38bWanBackend.buildGraph({ mode, fast, hd, prompt: "1girl, smile", width: 1200, height: 1600, seed: 1 }).graph;
    assert.equal(g["310"], undefined, `${mode} 无 role 不得挂 310`);
    for (const node of Object.values(g)) {
      for (const value of Object.values(node.inputs)) {
        if (Array.isArray(value)) assert.notEqual(value[0], "310", `${mode} 无 role 不得链接到 310`);
      }
    }
    assert.ok(!Object.values(g).some((n) => n.class_type === "AnimaLoRARemapTagLoader"));
  }

  // roleLoraFamily 让 prepare 能为 anima3.8b-wan 解析出 Anima 家族 LoRA，而 loraFamily 仍保持 anima-wan（本地画图目录隔离不变）
  assert.equal(anima38bWanBackend.roleLoraFamily, "anima");
  const resolved = resolveDrawRequest(
    { prompt: "1girl", layout_prompt: "A girl", character: "eden", clothes: true, shoes: true },
    { messages: {}, drawBackend: () => "anima3.8b-wan", maxPromptLength: 2000 },
  );
  assert.deepEqual(resolved.role?.lora, { file: "Eden_Hi3_Anima-01.safetensors", weight: 0.8 });
  assert.ok(resolved.role?.inject.includes("EdenHi3"));
  const wanGraph = buildDrawGraph(resolved);
  assert.equal(wanGraph.graph["310"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.ok(String(wanGraph.graph["7"]?.inputs.text).includes("EdenHi3"));
});
