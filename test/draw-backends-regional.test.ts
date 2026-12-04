import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph, Link, Node } from "../src/tools/draw/engine.ts";
import type { DrawMultiLayout, DrawMultiPart, DrawPromptProfile } from "../src/tools/draw/backends/types.ts";
import {
  ANIMA38B_RATIO_SIZES,
  joinPromptSegments,
  normalizeAnimaPrompt,
} from "../src/tools/draw/backends/anima3.8b/index.ts";
import {
  buildDualBasePrompt,
  buildRegionalMultiGraph,
  computeDisjointRects,
  type RegionalMultiDeps,
} from "../src/tools/draw/backends/anima3.8b/regional-multi.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SINGLE_TEMPLATE = JSON.parse(
  readFileSync(join(ROOT, "src/tools/draw/backends/anima3.8b/workflow-interaction-single.json"), "utf8"),
) as Graph;
const INTERACTION_TEMPLATE = JSON.parse(
  readFileSync(join(ROOT, "src/tools/draw/backends/anima3.8b/workflow-interaction.json"), "utf8"),
) as Graph;

function stripRoleSubjectTags(text: string): string {
  return text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t && !/^(?:\d+(?:girl|boy)s?|solo|multiple\s+(?:girls|boys))$/i.test(t))
    .join(", ");
}

function normalizeTagForm(text: string): string {
  return text.replace(/([A-Za-z0-9]+)_\(([^()]*)\)/g, (_m, head: string, inner: string) => `${head} \\(${inner.replace(/_/g, " ")}\\)`);
}

function escapeInjected(text: string): string {
  return text.replace(/(?<!\\)([()])/g, "\\$1");
}

function stripTrailingComma(text: string): string {
  return text.trim().replace(/,\s*$/, "");
}

function assertValidLora(file: string, weight: number, errorMessage: string): void {
  if (!/^[\w .@()-]+\.safetensors$/.test(file) || !Number.isFinite(weight) || weight < 0.4 || weight > 1.1) {
    throw new Error(errorMessage);
  }
}

function validateParts(parts: readonly DrawMultiPart[]): void {
  if (parts.length !== 2) throw new Error("invalid multi parts count");
  for (const p of parts) {
    if (!p.text || p.text.length > 800) throw new Error("invalid multi part text");
    if (p.role?.lora !== undefined) assertValidLora(p.role.lora.file, p.role.lora.weight, "invalid multi role");
  }
}

function makeDeps(): RegionalMultiDeps {
  return {
    singleTemplate: SINGLE_TEMPLATE,
    defaultQualityPrefix: String(INTERACTION_TEMPLATE["11"].inputs.prompt),
    defaultNegative: String(INTERACTION_TEMPLATE["11"].inputs.negative_prompt),
    defaultStyleSuffix: "detailed, intricate, film grain, depth of field, ",
    normalizeAnimaPrompt,
    joinPromptSegments,
    stripRoleSubjectTags,
    normalizeTagForm,
    escapeInjected,
    validateParts,
    loraLoader(model: Link, clip: Link, file: string, weight: number, mode = "remap"): Node {
      assertValidLora(file, weight, "invalid draw lora");
      if (mode === "native") {
        return { class_type: "LoraLoader", inputs: { model, clip, lora_name: file, strength_model: weight, strength_clip: weight } };
      }
      return {
        class_type: "AnimaLoRARemapTagLoader",
        inputs: {
          model, clip, text: `<lora:${file}:${weight}>`,
          default_weight: 1, weight_multiplier: 1, auto_remap: true,
          save_remapped: false, extend_to_new_layers: false, extend_strength: 0.5, manifest: "Auto (Recommended)",
        },
      };
    },
    resolveQualityPrefix(defaultQuality: string, profile?: DrawPromptProfile): string {
      return normalizeAnimaPrompt(profile?.qualityPrefix ?? defaultQuality, { stripScoreTags: profile?.stripScoreTags });
    },
    resolveNegative(defaultNegative: string, profile?: DrawPromptProfile): string {
      const base = profile?.negativeBaseline ?? defaultNegative;
      if (profile?.stripScoreTags !== true) return stripTrailingComma(base);
      return base.split(",").map((p) => p.trim()).filter((p) => p && !/^score_\d+$/i.test(p)).join(", ");
    },
    stripTrailingComma,
    applyStage2b(g: Graph, opts): void {
      const image = g[opts.outNode].inputs.images;
      g["196"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: [opts.upscaleLoaderId, 0], image } };
      g["197"] = { class_type: "ImageScaleBy", inputs: { image: ["196", 0], upscale_method: "lanczos", scale_by: 0.35 } };
      g["198"] = { class_type: "VAEEncode", inputs: { pixels: ["197", 0], vae: opts.vaeLink } };
      g["199"] = {
        class_type: "KSampler",
        inputs: {
          model: ["99", 0], positive: opts.positiveLink, negative: opts.negativeLink, latent_image: ["198", 0],
          seed: opts.seed ?? 123, steps: 14, cfg: 4.5, sampler_name: "er_sde", scheduler: "simple", denoise: 0.24,
        },
      };
      g["200"] = { class_type: "VAEDecode", inputs: { samples: ["199", 0], vae: opts.vaeLink } };
      g[opts.outNode].inputs.images = ["200", 0];
    },
    applyConditionalFaceDetailer(g: Graph, opts): void {
      const image = g[opts.outNode].inputs.images;
      const localPositive = [opts.qualityPrefix, "detailed eyes, detailed face", opts.roleInject].filter(Boolean).join(", ");
      g["210"] = { class_type: "UltralyticsDetectorProvider", inputs: { model_name: "bbox/face_yolov8m.pt" } };
      g["211"] = { class_type: "SEGSRangeFilterDetailerHookProvider", inputs: { target: "area(=w*h)", mode: true, min_value: 0, max_value: 100 } };
      g["212"] = { class_type: "CLIPTextEncode", inputs: { text: localPositive, clip: opts.clipLink } };
      g["213"] = {
        class_type: "FaceDetailer",
        inputs: {
          image, model: ["99", 0], clip: opts.clipLink, vae: opts.vaeLink,
          positive: ["212", 0], negative: opts.negativeLink, bbox_detector: ["210", 0], detailer_hook: ["211", 0],
        },
      };
      g[opts.outNode].inputs.images = ["213", 0];
    },
    applyHd(g: Graph, hd: boolean | undefined, outNode: string): void {
      if (hd !== true) return;
      const image = g[outNode].inputs.images;
      g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
      g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
      g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
      g[outNode].inputs.images = ["97", 0];
    },
  };
}

test("computeDisjointRects：全 7 种比例 × 3 布局边界与互斥合法，小画布和非法尺寸抛错", () => {
  const layouts: DrawMultiLayout[] = ["left_right", "top_bottom", "foreground_background"];
  const sizes = [...Object.values(ANIMA38B_RATIO_SIZES), [64, 64] as const];

  for (const [w, h] of sizes) {
    for (const layout of layouts) {
      const { rect0, rect1, subtractFrom } = computeDisjointRects(w, h, layout);
      for (const r of [rect0, rect1]) {
        assert.ok(r.x >= 0 && r.y >= 0, `negative origin for ${w}x${h} ${layout}`);
        assert.ok(r.w >= 8 && r.h >= 8, `too small rect for ${w}x${h} ${layout}`);
        assert.ok(r.x + r.w <= w && r.y + r.h <= h, `out of bounds for ${w}x${h} ${layout}`);
        assert.equal(r.x % 8, 0);
        assert.equal(r.y % 8, 0);
        assert.equal(r.w % 8, 0);
        assert.equal(r.h % 8, 0);
      }
      if (layout === "left_right") {
        assert.equal(rect0.x + rect0.w, rect1.x);
        assert.equal(subtractFrom, 0);
      } else {
        assert.equal(subtractFrom, 2);
      }

      const cols = w / 8;
      const rows = h / 8;
      const inRect = (r: { x: number; y: number; w: number; h: number }, x: number, y: number) =>
        x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
      let area0 = 0;
      let area1 = 0;
      let overlap = 0;
      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const x = gx * 8;
          const y = gy * 8;
          const raw0 = inRect(rect0, x, y);
          const raw1 = inRect(rect1, x, y);
          const m0 = subtractFrom === 1 ? raw0 && !raw1 : raw0;
          const m1 = subtractFrom === 2 ? raw1 && !raw0 : raw1;
          if (m0) area0++;
          if (m1) area1++;
          if (m0 && m1) overlap++;
        }
      }
      assert.ok(area0 > 0, `empty mask0 for ${w}x${h} ${layout}`);
      assert.ok(area1 > 0, `empty mask1 for ${w}x${h} ${layout}`);
      assert.equal(overlap, 0, `non-zero overlap for ${w}x${h} ${layout}`);
    }
  }

  for (const [badW, badH] of [[0, 64], [-8, 64], [32, 64], [64, 56], [910, 1216], [100.5, 128]]) {
    assert.throws(() => computeDisjointRects(badW, badH, "left_right"), /invalid interaction canvas/);
  }
});

test("buildRegionalMultiGraph：先校验再钳制 LoRA 权重且非法画布抛错", () => {
  const deps = makeDeps();
  assert.throws(
    () => buildRegionalMultiGraph({
      prompt: "cafe",
      width: 910,
      height: 1216,
      parts: [{ text: "left" }, { text: "right" }],
    }, deps),
    /invalid interaction canvas/,
  );

  for (const badWeight of [0.2, 1.5]) {
    assert.throws(
      () => buildRegionalMultiGraph({
        prompt: "cafe",
        width: 912,
        height: 1216,
        parts: [
          { text: "left", role: { inject: "claude_girl", lora: { file: "claude.safetensors", weight: badWeight } } },
          { text: "right" },
        ],
      }, deps),
      /invalid multi role/,
    );
  }
});

test("buildRegionalMultiGraph：2-LoRA 拓扑清理、2A-Clean 节点参数、互斥 mask 与权限钳制", () => {
  const deps = makeDeps();
  const gLeft = buildRegionalMultiGraph({
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    seed: 101,
    passSeed: 202,
    layout: "left_right",
    bypass: "bp_common",
    pbypass: "bp_part",
    parts: [
      { text: "smiling", role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1.0 } } },
      { text: "waving", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } },
    ],
  }, deps);

  // 残留清理
  assert.equal(gLeft["4"], undefined);
  for (const id of ["7", "8", "25", "26"]) {
    assert.deepEqual(gLeft[id]?.inputs.clip, ["2", 0]);
  }
  assert.deepEqual(gLeft["98"]?.inputs.model, ["1", 0]);
  assert.deepEqual(gLeft["99"]?.inputs.model, ["1", 0]);
  const text25 = String(gLeft["25"]?.inputs.text);
  assert.ok(!text25.includes("deepseek"));
  assert.ok(!text25.includes("cetacean tail"));
  assert.ok(text25.includes("masterpiece"));
  assert.ok(text25.includes("bp_common"));
  assert.ok(text25.includes("bp_part"));
  assert.ok(text25.includes("claude_girl, orange hair"));
  assert.ok(text25.includes("aigirls, blue hair"));
  assert.ok(text25.includes("film grain"));

  // 无 FeatherMask / RSMultiCharacter*
  for (const node of Object.values(gLeft)) {
    assert.notEqual(node.class_type, "FeatherMask");
    assert.ok(!node.class_type.startsWith("RSMultiCharacter"));
  }

  // RegionalSampler 精确参数
  assert.equal(gLeft["11"]?.class_type, "RegionalSampler");
  assert.deepEqual(gLeft["11"]?.inputs, {
    seed: 101,
    seed_2nd: 0,
    seed_2nd_mode: "ignore",
    steps: 34,
    base_only_steps: 10,
    denoise: 1.0,
    samples: ["10", 0],
    base_sampler: ["401", 0],
    regional_prompts: ["450", 0],
    overlap_factor: 16,
    restore_latent: true,
    additional_mode: "DISABLE",
    additional_sampler: "AUTO",
    additional_sigma_ratio: 0.3,
  });

  // Base + 2 Regions pipe/provider/LoRA 钳制
  for (const id of ["400", "415", "435"]) assert.equal(gLeft[id]?.class_type, "ToBasicPipe");
  for (const id of ["401", "416", "436"]) {
    assert.equal(gLeft[id]?.class_type, "KSamplerAdvancedProvider");
    assert.equal(gLeft[id]?.inputs.cfg, 4.8);
    assert.equal(gLeft[id]?.inputs.sampler_name, "euler");
    assert.equal(gLeft[id]?.inputs.scheduler, "sgm_uniform");
    assert.equal(gLeft[id]?.inputs.sigma_factor, 1.0);
  }
  assert.equal(gLeft["410"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gLeft["410"]?.inputs.text, "<lora:claude.safetensors:0.9>");
  assert.equal(gLeft["411"]?.class_type, "ModelSamplingAuraFlow");
  assert.equal(gLeft["411"]?.inputs.shift, 6);
  assert.equal(gLeft["412"]?.class_type, "HaDeSAnimaAttentionGuidance");
  assert.equal(gLeft["430"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gLeft["430"]?.inputs.text, "<lora:aigirls.safetensors:0.85>");
  assert.equal(gLeft["431"]?.class_type, "ModelSamplingAuraFlow");
  assert.equal(gLeft["432"]?.class_type, "HaDeSAnimaAttentionGuidance");

  // 全画布互斥 SolidMask + MaskComposite(or)
  assert.equal(gLeft["420"]?.class_type, "SolidMask");
  assert.equal(gLeft["420"]?.inputs.value, 0);
  assert.equal(gLeft["420"]?.inputs.width, 1216);
  assert.equal(gLeft["420"]?.inputs.height, 912);
  assert.equal(gLeft["421"]?.class_type, "SolidMask");
  assert.equal(gLeft["421"]?.inputs.value, 1);
  assert.equal(gLeft["422"]?.class_type, "MaskComposite");
  assert.equal(gLeft["422"]?.inputs.operation, "or");
  assert.equal(gLeft["445"], undefined);

  // Stage 2a / 2b / FaceDetailer 隔离参数
  assert.equal(gLeft["27"]?.inputs.denoise, 0.28);
  assert.equal(gLeft["199"]?.inputs.denoise, 0.18);
  assert.ok(!String(gLeft["212"]?.inputs.text).includes("claude_girl"));
  assert.ok(!String(gLeft["212"]?.inputs.text).includes("aigirls"));

  // top_bottom 与 foreground_background 生成 g["445"] subtract
  for (const layout of ["top_bottom", "foreground_background"] as const) {
    const gSub = buildRegionalMultiGraph({
      prompt: "hugging",
      width: 912,
      height: 1216,
      layout,
      parts: [
        { text: "girl a", role: { inject: "claude_girl", lora: { file: "claude.safetensors", weight: 0.9 } } },
        { text: "girl b", role: { inject: "aigirls", lora: { file: "aigirls.safetensors", weight: 0.9 } } },
      ],
    }, deps);
    assert.equal(gSub["445"]?.class_type, "MaskComposite");
    assert.equal(gSub["445"]?.inputs.operation, "subtract");
    assert.deepEqual(gSub["445"]?.inputs.destination, ["442", 0]);
    assert.deepEqual(gSub["445"]?.inputs.source, ["422", 0]);
    assert.deepEqual(gSub["437"]?.inputs.mask, ["445", 0]);
  }
});

test("buildRegionalMultiGraph：1-LoRA + 普通人、hd、modelFile 覆盖与 stripScoreTags", () => {
  const deps = makeDeps();
  const profile: DrawPromptProfile = {
    qualityPrefix: "masterpiece, best quality, score_9, anime",
    styleSuffix: "",
    negativeBaseline: "worst quality, score_1, blurry",
    stripScoreTags: true,
  };
  const g = buildRegionalMultiGraph({
    prompt: "",
    width: 912,
    height: 1216,
    hd: true,
    bypass: "bp_scene",
    pbypass: "pb_char",
    modelFile: "custom_38b.safetensors",
    promptProfile: profile,
    parts: [
      { text: "smiling", role: { inject: "castorice_hsr, lavender hair", lora: { file: "castorice.safetensors", weight: 0.95 } } },
      { text: "black hair, glasses" },
    ],
  }, deps);

  assert.equal(g["1"]?.inputs.unet_name, "custom_38b.safetensors");
  assert.equal(g["410"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(g["410"]?.inputs.text, "<lora:castorice.safetensors:0.9>");
  assert.equal(g["430"], undefined);
  assert.deepEqual(g["435"]?.inputs.model, ["101", 0]);
  assert.deepEqual(g["435"]?.inputs.clip, ["2", 0]);
  assert.equal(g["95"]?.class_type, "UpscaleModelLoader");
  assert.deepEqual(g["38"]?.inputs.images, ["97", 0]);

  const pos7 = String(g["7"]?.inputs.text);
  const pos25 = String(g["25"]?.inputs.text);
  assert.equal(pos7, pos25);
  assert.ok(!pos7.includes("2girls, ."));
  assert.ok(!pos7.includes("score_"));
  assert.ok(pos7.includes("bp_scene"));
  assert.ok(pos7.includes("pb_char"));
  assert.ok(pos7.includes("castorice_hsr"));
  assert.equal(String(g["8"]?.inputs.text), "worst quality, blurry");
});

test("buildDualBasePrompt：人数词保留、framing/spacing 注入、方位去重与下划线保护", () => {
  const deps = makeDeps();

  const pBoyGirl = buildDualBasePrompt({
    prompt: "1girl, 1boy, walking in park",
    layout: "left_right",
    framing: "wide",
    spacing: "apart",
    parts: [
      { text: "wearing jacket", role: { inject: "claude_girl, orange hair" } },
      { text: "On the right, wearing hoodie" },
    ],
  }, deps);
  assert.ok(pBoyGirl.includes("1girl, 1boy, walking in park"));
  assert.ok(!pBoyGirl.includes("2girls"));
  assert.ok(pBoyGirl.includes("wide shot, full body"));
  assert.ok(pBoyGirl.includes("standing apart"));
  assert.ok(pBoyGirl.includes("On the left,"));
  assert.equal(pBoyGirl.match(/On the right,/gi)?.length, 1);
  assert.ok(pBoyGirl.includes("claude_girl"));

  const pBoys = buildDualBasePrompt({
    prompt: "2boys, sparring",
    layout: "top_bottom",
    parts: [
      { text: "In the lower-left foreground, crouching" },
      { text: "jumping" },
    ],
  }, deps);
  assert.ok(!pBoys.includes("2girls"));
  assert.equal(pBoys.match(/In the lower-left foreground,/gi)?.length, 1);
  assert.ok(pBoys.includes("In the upper-right,"));

  const pTopBottomCompat = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    parts: [
      { text: "In the lower front, carrying", role: { inject: "claude_girl, orange hair" } },
      { text: "Above, riding", role: { inject: "aigirls, blue hair" } },
    ],
  }, deps);
  assert.equal(pTopBottomCompat.match(/In the lower-left foreground,/gi), null);
  assert.equal(pTopBottomCompat.match(/In the lower front,/gi)?.length, 1);
  assert.equal(pTopBottomCompat.match(/In the upper-right,/gi), null);
  assert.equal(pTopBottomCompat.match(/Above,/gi)?.length, 1);
  assert.ok(pTopBottomCompat.includes("In the lower front, claude_girl, orange hair, carrying"));
  assert.ok(pTopBottomCompat.includes("Above, aigirls, blue hair, riding"));

  const pFgBg = buildDualBasePrompt({
    prompt: "",
    layout: "foreground_background",
    parts: [
      { text: "looking back", role: { inject: "claude_girl, orange hair" } },
      { text: "In the right background, waving", role: { inject: "aigirls, blue hair" } },
    ],
  }, deps);
  assert.ok(pFgBg.startsWith("2girls,"));
  assert.ok(!pFgBg.includes("2girls, ."));
  assert.ok(pFgBg.includes("In the left foreground,"));
  assert.equal(pFgBg.match(/In the right background,/gi)?.length, 1);
  assert.ok(pFgBg.includes("claude_girl"));
  assert.ok(pFgBg.includes("aigirls"));
});

test("buildDualBasePrompt：命中起手方位词时 roleInject 置于方位之后且句末标点不串句", () => {
  const deps = makeDeps();
  const res = buildDualBasePrompt({
    prompt: "2girls, standing in a cafe.",
    layout: "left_right",
    parts: [
      {
        text: "On the left, wearing a white dress and smiling.",
        role: { inject: "aigirls, aigirls（deepseek）, blue hair" },
      },
      {
        text: "On the right, wearing a black blouse.",
      },
    ],
  }, deps);

  const idxLeft = res.indexOf("On the left,");
  const idxInject = res.indexOf("aigirls（deepseek）");
  const idxRest = res.indexOf("wearing a white dress and smiling.");
  const idxRight = res.indexOf("On the right,");
  assert.ok(idxLeft >= 0 && idxInject > idxLeft && idxRest > idxInject && idxRight > idxRest);
  assert.ok(res.includes("wearing a white dress and smiling. On the right, wearing a black blouse."));
});

test("buildDualBasePrompt：多人人数词识别（下划线/10-19/other）及按 parts 性别词推断默认前缀", () => {
  const deps = makeDeps();

  const pMultipleBoys = buildDualBasePrompt({
    prompt: "multiple_boys, sparring",
    layout: "left_right",
    parts: [{ text: "punching" }, { text: "blocking" }],
  }, deps);
  assert.ok(pMultipleBoys.startsWith("multiple boys, sparring,"));
  assert.ok(!pMultipleBoys.includes("2girls"));

  const pBoyOther = buildDualBasePrompt({
    prompt: "1boy, 1other, standing",
    layout: "left_right",
    parts: [{ text: "smiling" }, { text: "waving" }],
  }, deps);
  assert.ok(pBoyOther.startsWith("1boy, 1other, standing,"));
  assert.ok(!pBoyOther.includes("2girls"));

  const pTenBoys = buildDualBasePrompt({
    prompt: "10boys, cheering",
    layout: "left_right",
    parts: [{ text: "left group" }, { text: "right group" }],
  }, deps);
  assert.ok(pTenBoys.startsWith("10boys, cheering,"));
  assert.ok(!pTenBoys.includes("2girls"));

  const pTwoBoysInferred = buildDualBasePrompt({
    prompt: "",
    layout: "left_right",
    parts: [
      { text: "1boy, smiling", role: { inject: "1boy, short black hair" } },
      { text: "waving", role: { inject: "1boy, silver hair" } },
    ],
  }, deps);
  assert.ok(pTwoBoysInferred.startsWith("2boys,"));
  assert.ok(!pTwoBoysInferred.includes("2girls"));

  const pMixedInferred = buildDualBasePrompt({
    prompt: "",
    layout: "left_right",
    parts: [
      { text: "smiling", role: { inject: "1boy, short black hair" } },
      { text: "1girl, waving" },
    ],
  }, deps);
  assert.ok(pMixedInferred.startsWith("1girl, 1boy,"));
  assert.ok(!pMixedInferred.includes("2girls"));
});
