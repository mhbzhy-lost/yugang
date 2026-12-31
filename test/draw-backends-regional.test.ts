import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph, Link, Node } from "../src/tools/draw/engine.ts";
import type { DrawMultiLayout, DrawMultiPart } from "../src/tools/draw/backends/types.ts";
import {
  ANIMA38B_RATIO_SIZES,
  FBCACHE_PROFILES,
  joinPromptSegments,
  normalizeAnimaPrompt,
  validateAnima38bAccelInvariants,
} from "../src/tools/draw/backends/anima3.8b/index.ts";
// 本文件覆盖 anima3.8b（V8）专属 RS 区域管线；2.9B 族（保留 shift 98/99）的独立副本经各后端 buildGraph 覆盖（见 draw-backends-anima.test.ts）。
import {
  buildDualBasePrompt,
  buildRegionalMultiGraph,
  computeRsLayoutConfig,
  type RegionalMultiDeps,
  type RsRegionBox,
} from "../src/tools/draw/backends/anima3.8b/regional-multi.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MULTI_FAST_TEMPLATE = JSON.parse(
  readFileSync(join(ROOT, "src/tools/draw/backends/anima3.8b/multi-fast.json"), "utf8"),
) as Graph;
const MULTI_TEMPLATE = JSON.parse(
  readFileSync(join(ROOT, "src/tools/draw/backends/anima3.8b/multi.json"), "utf8"),
) as Graph;
const MULTI_HD_TEMPLATE = JSON.parse(
  readFileSync(join(ROOT, "src/tools/draw/backends/anima3.8b/multi-hd.json"), "utf8"),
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
    multiTemplates: {
      fast: MULTI_FAST_TEMPLATE,
      standard: MULTI_TEMPLATE,
      hd: MULTI_HD_TEMPLATE,
    },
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
  };
}

function boxMetrics(a: RsRegionBox, b: RsRegionBox) {
  const ax0 = Math.max(0, a.x - a.width / 2);
  const ax1 = Math.min(1, a.x + a.width / 2);
  const ay0 = Math.max(0, a.y - a.height / 2);
  const ay1 = Math.min(1, a.y + a.height / 2);
  const bx0 = Math.max(0, b.x - b.width / 2);
  const bx1 = Math.min(1, b.x + b.width / 2);
  const by0 = Math.max(0, b.y - b.height / 2);
  const by1 = Math.min(1, b.y + b.height / 2);
  const ow = Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0));
  const oh = Math.max(0, Math.min(ay1, by1) - Math.max(ay0, by0));
  const areaA = Math.max(0, ax1 - ax0) * Math.max(0, ay1 - ay0);
  const areaB = Math.max(0, bx1 - bx0) * Math.max(0, by1 - by0);
  const overlapArea = ow * oh;
  return { areaA, areaB, overlapArea, exclusiveA: areaA - overlapArea, exclusiveB: areaB - overlapArea };
}

test("computeRsLayoutConfig：3 布局 × together/apart × 同/异 LoRA 全覆盖与交叠/互斥几何验证", () => {
  // 1. left_right + isSharedOrZeroLora = true（统一交叠框 + delay6 贴近互动，sep=0.95/hold=4 防同权重串件）
  const lrSharedTogether = computeRsLayoutConfig("left_right", "together", true);
  assert.deepEqual(lrSharedTogether, {
    geometry: "box",
    pos0: { x: 0.33, y: 0.56, width: 0.58, height: 0.88 },
    pos1: { x: 0.67, y: 0.46, width: 0.58, height: 0.88 },
    interactionPreset: "delay6",
    spatialSeparation: 0.95,
    boundaryHoldSteps: 4,
  });
  const lrSharedMetrics = boxMetrics(lrSharedTogether.pos0, lrSharedTogether.pos1);
  assert.ok(lrSharedMetrics.overlapArea > 0, "left_right together 同/0-LoRA 应有正交叠区支持亲密贴近");
  assert.ok(lrSharedMetrics.exclusiveA > 0 && lrSharedMetrics.exclusiveB > 0, "left_right together 同/0-LoRA 应各有非重叠独占区");
  const lrSharedApart = computeRsLayoutConfig("left_right", "apart", true);
  assert.deepEqual(lrSharedApart, {
    geometry: "box",
    pos0: { x: 0.24, y: 0.5, width: 0.44, height: 0.9 },
    pos1: { x: 0.76, y: 0.5, width: 0.44, height: 0.9 },
    interactionPreset: "delay6",
    spatialSeparation: 0.95,
    boundaryHoldSteps: 4,
  });
  assert.equal(boxMetrics(lrSharedApart.pos0, lrSharedApart.pos1).overlapArea, 0);

  // 2. left_right + isSharedOrZeroLora = false（1-LoRA / 2-LoRA）
  const lrDiffTogether = computeRsLayoutConfig("left_right", "together", false);
  assert.deepEqual(lrDiffTogether, {
    geometry: "box",
    pos0: { x: 0.33, y: 0.56, width: 0.58, height: 0.88 },
    pos1: { x: 0.67, y: 0.46, width: 0.58, height: 0.88 },
    interactionPreset: "delay6",
    spatialSeparation: 0.9,
    boundaryHoldSteps: 3,
  });
  const lrDiffMetrics = boxMetrics(lrDiffTogether.pos0, lrDiffTogether.pos1);
  assert.ok(lrDiffMetrics.overlapArea > 0, "left_right together 异 LoRA 应有正交叠区");
  assert.ok(lrDiffMetrics.exclusiveA > 0 && lrDiffMetrics.exclusiveB > 0, "left_right together 异 LoRA 应各有非重叠独占区");

  const lrDiffApart = computeRsLayoutConfig("left_right", "apart", false);
  assert.deepEqual(lrDiffApart, {
    geometry: "box",
    pos0: { x: 0.24, y: 0.5, width: 0.44, height: 0.9 },
    pos1: { x: 0.76, y: 0.5, width: 0.44, height: 0.9 },
    interactionPreset: "delay6",
    spatialSeparation: 0.9,
    boundaryHoldSteps: 3,
  });
  assert.equal(boxMetrics(lrDiffApart.pos0, lrDiffApart.pos1).overlapArea, 0, "apart 必须互斥无交叠");

  // 3. top_bottom（同/异 LoRA × together/apart）
  for (const spacing of ["together", "apart"] as const) {
    for (const shared of [true, false]) {
      const tb = computeRsLayoutConfig("top_bottom", spacing, shared);
      assert.deepEqual(tb, {
        geometry: "box",
        pos0: { x: 0.36, y: 0.62, width: 0.62, height: 0.76 },
        pos1: { x: 0.62, y: 0.36, width: 0.64, height: 0.72 },
        interactionPreset: "delay6",
        spatialSeparation: shared ? 0.95 : 0.9,
        boundaryHoldSteps: shared ? 4 : 3,
      });
      const m = boxMetrics(tb.pos0, tb.pos1);
      assert.ok(m.overlapArea > 0 && m.exclusiveA > 0 && m.exclusiveB > 0);
    }
  }

  // 4. foreground_background（同/异 LoRA × together/apart）
  for (const spacing of ["together", "apart"] as const) {
    for (const shared of [true, false]) {
      const fg = computeRsLayoutConfig("foreground_background", spacing, shared);
      assert.deepEqual(fg, {
        geometry: "box",
        pos0: { x: 0.36, y: 0.6, width: 0.64, height: 0.78 },
        pos1: { x: 0.64, y: 0.4, width: 0.64, height: 0.78 },
        interactionPreset: "delay6",
        spatialSeparation: shared ? 0.95 : 0.9,
        boundaryHoldSteps: shared ? 4 : 3,
      });
      const m = boxMetrics(fg.pos0, fg.pos1);
      assert.ok(m.overlapArea > 0 && m.exclusiveA > 0 && m.exclusiveB > 0);
    }
  }

  // 5. 全部 7 种比例尺寸均为 16 的倍数
  for (const [w, h] of Object.values(ANIMA38B_RATIO_SIZES)) {
    assert.equal(w % 16, 0);
    assert.equal(h % 16, 0);
  }
});

test("computeRsLayoutConfig：normal/wide × center/left/right × together/apart × 横竖屏(16:9/4:3/9:16) × 3 布局全矩阵验证", () => {
  const layouts: readonly DrawMultiLayout[] = ["left_right", "top_bottom", "foreground_background"];
  const framings = ["normal", "wide", "very_wide"] as const;
  const placements = ["center", "left", "center_left", "center_right", "right"] as const;
  const spacings = ["together", "apart"] as const;
  const ratios = [
    { name: "16:9", value: 16 / 9, isPortrait: false },
    { name: "4:3", value: 4 / 3, isPortrait: false },
    { name: "9:16", value: 9 / 16, isPortrait: true },
  ] as const;

  for (const layout of layouts) {
    for (const framing of framings) {
      for (const placement of placements) {
        for (const spacing of spacings) {
          for (const ratio of ratios) {
            for (const shared of [true, false]) {
              const cfg = computeRsLayoutConfig(layout, spacing, shared, framing, placement, ratio.value);
              const tag = `${layout}/${framing}/${placement}/${spacing}/${ratio.name}/shared=${shared}`;
              assert.equal(cfg.geometry, "box", tag);
              assert.equal(cfg.interactionPreset, "delay6", tag);
              assert.equal(cfg.spatialSeparation, shared ? 0.95 : 0.9, tag);
              assert.equal(cfg.boundaryHoldSteps, shared ? 4 : 3, tag);

              for (const [idx, box] of [cfg.pos0, cfg.pos1].entries()) {
                const left = box.x - box.width / 2;
                const right = box.x + box.width / 2;
                const top = box.y - box.height / 2;
                const bottom = box.y + box.height / 2;
                assert.ok(left >= -1e-9 && right <= 1 + 1e-9, `${tag} pos${idx} x越界 [${left}, ${right}]`);
                assert.ok(top >= -1e-9 && bottom <= 1 + 1e-9, `${tag} pos${idx} y越界 [${top}, ${bottom}]`);
                assert.ok(left >= 0.02 - 1e-9 && right <= 0.98 + 1e-9, `${tag} pos${idx} 左右留白不足 [${left}, ${right}]`);
              }

              const m = boxMetrics(cfg.pos0, cfg.pos1);
              if (layout === "left_right" && spacing === "apart") {
                assert.equal(m.overlapArea, 0, `${tag} apart 下必须严格无交叠`);
                if (placement === "left") {
                  assert.ok(cfg.pos1.x < 0.5 && cfg.pos1.x + cfg.pos1.width / 2 <= 0.55, `${tag} left/apart 应位于左半区`);
                } else if (placement === "right") {
                  assert.ok(cfg.pos0.x > 0.5 && cfg.pos0.x - cfg.pos0.width / 2 >= 0.45, `${tag} right/apart 应位于右半区`);
                }
              } else {
                assert.ok(m.overlapArea > 0, `${tag} 应有正交叠区`);
                assert.ok(m.exclusiveA > 0 && m.exclusiveB > 0, `${tag} 应各有独占区`);
              }

              // 横屏 together 时偏置必须让另一半区严格干净
              if (!ratio.isPortrait && spacing === "together") {
                if (placement === "right") {
                  assert.ok(cfg.pos0.x - cfg.pos0.width / 2 >= 0.5, `${tag} 横屏偏右时左半区必须干净`);
                } else if (placement === "left") {
                  assert.ok(cfg.pos1.x + cfg.pos1.width / 2 <= 0.5, `${tag} 横屏偏左时右半区必须干净`);
                }
              }

              // very_wide 高度显著小于 wide（留足大景天空/街道空间）
              if (framing === "very_wide") {
                const wideCfg = computeRsLayoutConfig(layout, spacing, shared, "wide", placement, ratio.value);
                assert.ok(cfg.pos0.height < wideCfg.pos0.height, `${tag} pos0 height 应小于 wide`);
                assert.ok(cfg.pos1.height < wideCfg.pos1.height, `${tag} pos1 height 应小于 wide`);
              }
            }
          }
        }
      }
    }
  }

  // wide + center + together 的交叠区宽度显著小于 normal + center + together（消除宽屏第三人）
  for (const ratio of [16 / 9, 4 / 3, 9 / 16]) {
    const normalCfg = computeRsLayoutConfig("left_right", "together", false, "normal", "center", ratio);
    const wideCfg = computeRsLayoutConfig("left_right", "together", false, "wide", "center", ratio);
    const overlapW = (cfg: ReturnType<typeof computeRsLayoutConfig>) =>
      Math.max(0, Math.min(cfg.pos0.x + cfg.pos0.width / 2, cfg.pos1.x + cfg.pos1.width / 2) - Math.max(cfg.pos0.x - cfg.pos0.width / 2, cfg.pos1.x - cfg.pos1.width / 2));
    assert.ok(overlapW(wideCfg) < overlapW(normalCfg) * 0.7, `ratio=${ratio} wide 交叠宽度应显著小于 normal`);
  }

  // 关键档位精确值校验
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "apart", false, "wide", "center", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.2, y: 0.52, width: 0.32, height: 0.84 },
      pos1: { x: 0.8, y: 0.52, width: 0.32, height: 0.84 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "apart", false, "normal", "left", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.16, y: 0.52, width: 0.24, height: 0.84 },
      pos1: { x: 0.42, y: 0.52, width: 0.24, height: 0.84 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "apart", false, "normal", "right", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.58, y: 0.52, width: 0.24, height: 0.84 },
      pos1: { x: 0.84, y: 0.52, width: 0.24, height: 0.84 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "together", false, "wide", "right", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.665, y: 0.54, width: 0.28, height: 0.84 },
      pos1: { x: 0.835, y: 0.5, width: 0.28, height: 0.84 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );

  // very_wide 关键档位精确值校验（缩到画面高度 ~34% 并下沉，right 时两角色落 0.765 / 0.875）
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "together", false, "very_wide", "right", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.765, y: 0.78, width: 0.14, height: 0.34 },
      pos1: { x: 0.875, y: 0.77, width: 0.14, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "together", false, "very_wide", "center", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.445, y: 0.78, width: 0.14, height: 0.34 },
      pos1: { x: 0.555, y: 0.77, width: 0.14, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "together", true, "very_wide", "left", 9 / 16),
    {
      geometry: "box",
      pos0: { x: 0.13, y: 0.79, width: 0.2, height: 0.3 },
      pos1: { x: 0.27, y: 0.78, width: 0.2, height: 0.3 },
      interactionPreset: "delay6",
      spatialSeparation: 0.95,
      boundaryHoldSteps: 4,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "apart", false, "very_wide", "left", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.14, y: 0.78, width: 0.19, height: 0.34 },
      pos1: { x: 0.37, y: 0.78, width: 0.19, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("left_right", "apart", false, "very_wide", "right", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.63, y: 0.78, width: 0.19, height: 0.34 },
      pos1: { x: 0.86, y: 0.78, width: 0.19, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("top_bottom", "together", false, "very_wide", "center", 16 / 9),
    {
      geometry: "box",
      pos0: { x: 0.445, y: 0.76, width: 0.18, height: 0.34 },
      pos1: { x: 0.555, y: 0.7, width: 0.18, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  assert.deepEqual(
    computeRsLayoutConfig("foreground_background", "together", false, "very_wide", "right", 9 / 16),
    {
      geometry: "box",
      pos0: { x: 0.72, y: 0.75, width: 0.22, height: 0.34 },
      pos1: { x: 0.86, y: 0.72, width: 0.22, height: 0.34 },
      interactionPreset: "delay6",
      spatialSeparation: 0.9,
      boundaryHoldSteps: 3,
    },
  );
  // 5 档 cx 阶梯：横图 0.25 / 0.37 / 0.5 / 0.63 / 0.75 严格递增且关于 0.5 对称
  const ladder = (["left", "center_left", "center", "center_right", "right"] as const)
    .map((p) => computeRsLayoutConfig("left_right", "together", false, "wide", p, 16 / 9).pos0.x);
  assert.ok(ladder[0]! < ladder[1]! && ladder[1]! < ladder[2]! && ladder[2]! < ladder[3]! && ladder[3]! < ladder[4]!);
  assert.ok(Math.abs(ladder[0]! + ladder[4]! - 2 * ladder[2]!) < 1e-9);
  assert.ok(Math.abs(ladder[1]! + ladder[3]! - 2 * ladder[2]!) < 1e-9);
});

test("buildRegionalMultiGraph：先校验再钳制 LoRA 权重且非法画布（%16 / <64 / >4096）抛错", () => {
  const deps = makeDeps();
  for (const [badW, badH] of [
    [904, 1216],
    [912, 1208],
    [48, 64],
    [64, 48],
    [4112, 1024],
    [1024, 4112],
    [912.5, 1216],
  ]) {
    assert.throws(
      () => buildRegionalMultiGraph({
        prompt: "cafe",
        width: badW,
        height: badH,
        parts: [{ text: "left" }, { text: "right" }],
      }, deps),
      /invalid interaction canvas/,
    );
  }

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

test("buildRegionalMultiGraph：2-LoRA 拓扑清理、RS 节点链、Stage 1/2a/2b 参数、无 NAG/FaceDetailer 与权重钳制", () => {
  const deps = makeDeps();
  const gLeft = buildRegionalMultiGraph({
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    seed: 101,
    passSeed: 202,
    layout: "left_right",
    pos: "bp_common",
    neg: "bn_common",
    parts: [
      { text: "smiling", role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1.0 } } },
      { text: "waving", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } },
    ],
  }, deps);

  // 单人模板无用节点与 NAG/FaceDetailer/旧节点清理
  for (const deletedId of ["4", "7", "8", "10", "14", "101", "210", "211", "212", "213"]) {
    assert.equal(gLeft[deletedId], undefined, `不应存在节点 ${deletedId}`);
  }
  for (const node of Object.values(gLeft)) {
    assert.notEqual(node.class_type, "RegionalSampler");
    assert.notEqual(node.class_type, "FeatherMask");
    assert.notEqual(node.class_type, "YugangPoseLayout");
    assert.notEqual(node.class_type, "RSMultiCharacterPose3D");
    assert.notEqual(node.class_type, "HaDeSAnimaAttentionGuidance");
    assert.notEqual(node.class_type, "FaceDetailer");
  }

  // V8 无 shift 节点：RS 采样器（Stage 1）直连未挂 901/902 的 UNETLoader，Stage 2a 走 PatchSageAttention；采样器统一 dpmpp_2m / sgm_uniform
  assert.equal(gLeft["98"], undefined);
  assert.equal(gLeft["99"], undefined);
  assert.deepEqual(gLeft["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
  assert.equal(gLeft["902"], undefined, "非 fast 不挂 AnimaFirstBlockCache");
  assert.deepEqual(gLeft["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(gLeft["27"]?.inputs.model, ["901", 0]);
  assert.equal(gLeft["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gLeft["11"]?.inputs.scheduler, "sgm_uniform");
  for (const id of ["25", "26"]) {
    assert.deepEqual(gLeft[id]?.inputs.clip, ["2", 0]);
  }

  // RS 节点链 301 -> 302 -> 303 -> 304 -> 305
  assert.equal(gLeft["301"]?.class_type, "RSMultiCharacterPrompt");
  assert.equal(gLeft["301"]?.inputs.character_count, 2);
  assert.equal(gLeft["301"]?.inputs.character1_enable, true);
  assert.equal(gLeft["301"]?.inputs.character2_enable, true);
  for (let i = 3; i <= 10; i++) {
    assert.equal(gLeft["301"]?.inputs[`character${i}_enable`], false);
  }
  for (let i = 1; i <= 10; i++) {
    assert.equal(gLeft["301"]?.inputs[`character${i}_kind`], "character");
  }
  const c1 = String(gLeft["301"]?.inputs.character1);
  const c2 = String(gLeft["301"]?.inputs.character2);
  assert.equal(c1, "claude_girl, orange hair, smiling", "人物槽不再前置人物级直通词");
  assert.equal(c2, "aigirls, blue hair, waving");
  assert.ok(!c1.includes("aigirls") && !c2.includes("claude_girl"));

  assert.equal(gLeft["302"]?.class_type, "RSMultiCharacterLoRA");
  assert.deepEqual(gLeft["302"]?.inputs.building_pipe, ["301", 0]);
  assert.equal(gLeft["302"]?.inputs.lora_application_mode, "normal");
  assert.equal(gLeft["302"]?.inputs.character1_lora, "claude.safetensors");
  assert.equal(gLeft["302"]?.inputs.character1_lora_strength, 0.9);
  assert.equal(gLeft["302"]?.inputs.character1_lora_clip_strength, 0.9);
  assert.equal(gLeft["302"]?.inputs.character2_lora, "aigirls.safetensors");
  assert.equal(gLeft["302"]?.inputs.character2_lora_strength, 0.85);
  assert.equal(gLeft["302"]?.inputs.character2_lora_clip_strength, 0.85);
  for (let i = 3; i <= 10; i++) {
    assert.equal(gLeft["302"]?.inputs[`character${i}_lora`], "None");
    assert.equal(gLeft["302"]?.inputs[`character${i}_lora_strength`], 1);
    assert.equal(gLeft["302"]?.inputs[`character${i}_lora_clip_strength`], 1);
  }

  assert.equal(gLeft["303"]?.class_type, "RSMultiCharacterPosition");
  assert.deepEqual(gLeft["303"]?.inputs.building_pipe, ["302", 0]);
  assert.equal(gLeft["303"]?.inputs.character1_geometry, "box");
  assert.equal(gLeft["303"]?.inputs.character1_x, 0.33);
  assert.equal(gLeft["303"]?.inputs.character1_y, 0.56);
  assert.equal(gLeft["303"]?.inputs.character1_width, 0.58);
  assert.equal(gLeft["303"]?.inputs.character1_height, 0.88);
  assert.equal(gLeft["303"]?.inputs.character2_geometry, "box");
  assert.equal(gLeft["303"]?.inputs.character2_x, 0.67);
  assert.equal(gLeft["303"]?.inputs.character2_y, 0.46);
  for (let i = 3; i <= 10; i++) {
    assert.equal(gLeft["303"]?.inputs[`character${i}_geometry`], "point");
    assert.equal(gLeft["303"]?.inputs[`character${i}_x`], 0.5);
    assert.equal(gLeft["303"]?.inputs[`character${i}_y`], 0.5);
    assert.equal(gLeft["303"]?.inputs[`character${i}_width`], 0.4);
    assert.equal(gLeft["303"]?.inputs[`character${i}_height`], 0.8);
  }

  assert.equal(gLeft["304"]?.class_type, "RSMultiCharacterInteraction");
  assert.deepEqual(gLeft["304"]?.inputs, {
    preset: "delay6",
    delay_steps: 6,
    decrement: 0.2,
    building_pipe: ["303", 0],
  });

  assert.equal(gLeft["305"]?.class_type, "RSMultiCharacterFinalize");
  assert.deepEqual(gLeft["305"]?.inputs, { building_pipe: ["304", 0] });

  // Stage 1 RSMultiCharacterSampler 仅公共场景词 + 精确参数
  assert.equal(gLeft["11"]?.class_type, "RSMultiCharacterSampler");
  const stage1Prompt = String(gLeft["11"]?.inputs.prompt);
  assert.ok(
    stage1Prompt.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, bp_common, 2girls, talking in cafe"),
    `Stage 1 拼接顺序：预设正向词 → 用户 pos → 公共场景词：${stage1Prompt}`,
  );
  assert.ok(stage1Prompt.includes("2girls, talking in cafe"));
  assert.ok(stage1Prompt.includes("bp_common"), "Stage 1 公共场景词带 pos 直通词");
  assert.ok(!stage1Prompt.includes("bn_common"), "neg 直通词绝不混进 Stage 1 正向词");
  assert.ok(String(gLeft["11"]?.inputs.negative_prompt).endsWith(", bn_common"), `Stage 1 负向词尾带 neg 直通词：${gLeft["11"]?.inputs.negative_prompt}`);
  assert.ok(!stage1Prompt.includes("claude_girl"));
  assert.ok(!stage1Prompt.includes("aigirls"));
  assert.ok(!stage1Prompt.includes("smiling"));
  assert.ok(!stage1Prompt.includes("waving"));
  assert.deepEqual(gLeft["11"]?.inputs, {
    model: ["1", 0],
    clip: ["2", 0],
    vae: ["3", 0],
    character_pipe: ["305", 0],
    prompt: stage1Prompt,
    negative_prompt: String(gLeft["26"]?.inputs.text),
    width: 1216,
    height: 912,
    seed: 101,
    steps: 30,
    cfg: 4.5,
    sampler_name: "dpmpp_2m",
    scheduler: "sgm_uniform",
    autosave: false,
    save_format: "PNG",
    webp_quality: 90,
    prompt_syntax: "ComfyUI",
    use_image_settings: false,
    region_feather: 0.04,
    initial_common_prior: 0.05,
    common_after_step3_boost: 0.1,
    initial_character_gain: 1.7,
    initial_spatial_separation: 0.9,
    boundary_hold_steps: 3,
    boundary_decrement: 0.2,
    layout_method: "regional",
  });
  assert.deepEqual(gLeft["12"]?.inputs.images, ["11", 0]);
  assert.equal(gLeft["12"]?.inputs.filename_prefix, "interaction/sit-haystack/initial");

  // Stage 2a / 2b 锁瞳色轻精修
  assert.deepEqual(gLeft["22"]?.inputs.image, ["11", 0]);
  const text25 = String(gLeft["25"]?.inputs.text);
  assert.ok(!text25.includes("deepseek"));
  assert.ok(!text25.includes("cetacean tail"));
  assert.ok(
    text25.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, "),
    `V8 multi Stage 2 拼接顺序：预设正向词 → 用户 pos → agent 正文：${text25}`,
  );
  assert.ok(text25.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, bp_common, 2girls, talking in cafe"));
  assert.ok(!text25.includes("bp_part"), "Stage 2 不再有人物级头部注入");
  assert.ok(String(gLeft["26"]?.inputs.text).endsWith(", bn_common"), `Stage 2 负向词尾带 neg 直通词：${gLeft["26"]?.inputs.text}`);
  assert.ok(text25.includes("2girls, talking in cafe. On the left, claude_girl, orange hair, smiling. On the right, aigirls, blue hair, waving."));
  assert.ok(text25.includes("official art"));
  assert.ok(text25.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, "), `头部预设词置于最前：${text25}`);

  assert.equal(gLeft["27"]?.inputs.seed, 202);
  assert.equal(gLeft["27"]?.inputs.steps, 14);
  assert.equal(gLeft["27"]?.inputs.cfg, 4.2);
  assert.equal(gLeft["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gLeft["27"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(gLeft["27"]?.inputs.denoise, 0.12);

  // 正常模式（hd !== true）：仅 Stage 2a，38 直接接 Stage 2a 解码图；无 Stage 2b / 像素超分节点
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97"]) assert.equal(gLeft[id], undefined, `正常模式不应存在节点 ${id}`);
  assert.equal(gLeft["28"]?.class_type, "VAEDecode");
  assert.deepEqual(gLeft["38"]?.inputs.images, ["28", 0]);

  // HD 模式：扩散止步于 Stage 2a，仅在最终图后接 95/96/97 净 1.5x 纯像素超分（0 扩散），无 Stage 2b
  const gLeftHd = buildRegionalMultiGraph({
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    seed: 101,
    passSeed: 202,
    hd: true,
    layout: "left_right",
    pos: "bp_common",
    neg: "bn_common",
    parts: [
      { text: "smiling", role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1.0 } } },
      { text: "waving", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } },
    ],
  }, deps);
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(gLeftHd[id], undefined, `HD 不应存在 Stage 2b 节点 ${id}`);
  assert.equal(gLeftHd["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(gLeftHd["95"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.deepEqual(gLeftHd["96"]?.inputs.image, ["28", 0]);
  assert.deepEqual(gLeftHd["96"]?.inputs.upscale_model, ["95", 0]);
  assert.deepEqual(gLeftHd["97"]?.inputs, { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 });
  assert.deepEqual(gLeftHd["38"]?.inputs.images, ["97", 0]);
  // HD 不改动 Stage 1 / Stage 2a 采样参数
  for (const id of ["11", "22", "23", "27", "28"]) assert.deepEqual(gLeftHd[id], gLeft[id], `HD 节点 ${id} 应与正常模式一致`);
  for (const g of [gLeft, gLeftHd]) {
    for (const [id, node] of Object.entries(g)) {
      for (const value of Object.values(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string") assert.ok(g[value[0]], `节点 ${id} 断链 → ${value[0]}`);
      }
    }
  }
  assert.equal(gLeftHd["38"]?.inputs.filename_prefix, "interaction/sit-haystack/final");
});

test("buildRegionalMultiGraph：0-LoRA、同文件共享 LoRA、1-LoRA、hd 与 promptProfile", () => {
  const deps = makeDeps();

  // 1. 0-LoRA
  const gZero = buildRegionalMultiGraph({
    prompt: "walking",
    width: 912,
    height: 1216,
    layout: "left_right",
    spacing: "apart",
    parts: [
      { text: "red hair, red eyes", role: { inject: "1girl, girl_a" } },
      { text: "blue hair, blue eyes", role: { inject: "1girl, girl_b" } },
    ],
  }, deps);
  assert.equal(gZero["4"], undefined);
  assert.deepEqual(gZero["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(gZero["27"]?.inputs.model, ["901", 0]);
  assert.equal(gZero["98"], undefined);
  assert.equal(gZero["99"], undefined);
  assert.deepEqual(gZero["11"]?.inputs.clip, ["2", 0]);
  assert.deepEqual(gZero["25"]?.inputs.clip, ["2", 0]);
  for (let i = 1; i <= 10; i++) assert.equal(gZero["302"]?.inputs[`character${i}_lora`], "None");
  assert.equal(gZero["303"]?.inputs.character1_geometry, "box");
  assert.equal(gZero["303"]?.inputs.character1_x, 0.24);
  assert.equal(gZero["304"]?.inputs.preset, "delay6");
  assert.equal(gZero["11"]?.inputs.initial_spatial_separation, 0.95);
  assert.equal(gZero["11"]?.inputs.boundary_hold_steps, 4);

  // 2. 同文件共享 LoRA（remap + native）
  const gSameRemap = buildRegionalMultiGraph({
    prompt: "standing",
    width: 1216,
    height: 912,
    layout: "left_right",
    parts: [
      { text: "crimson eyes", role: { inject: "deepseek_girl", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } },
      { text: "amber eyes", role: { inject: "glm_girl", lora: { file: "aigrilsV1.0.safetensors", weight: 1.05 } } },
    ],
  }, deps);
  assert.equal(gSameRemap["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gSameRemap["4"]?.inputs.text, "<lora:aigrilsV1.0.safetensors:1>");
  assert.deepEqual(gSameRemap["4"]?.inputs.model, ["1", 0], "共享 LoRA 吃未挂 901/902 的基础模型");
  assert.deepEqual(gSameRemap["901"]?.inputs.model, ["4", 0], "Stage 2 经 901 同时吃到共享 LoRA + SageAttention");
  assert.deepEqual(gSameRemap["11"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSameRemap["27"]?.inputs.model, ["901", 0]);
  assert.equal(gSameRemap["98"], undefined);
  assert.equal(gSameRemap["99"], undefined);
  assert.deepEqual(gSameRemap["11"]?.inputs.clip, ["4", 1]);
  assert.deepEqual(gSameRemap["25"]?.inputs.clip, ["4", 1]);
  assert.deepEqual(gSameRemap["26"]?.inputs.clip, ["4", 1]);
  for (let i = 1; i <= 10; i++) assert.equal(gSameRemap["302"]?.inputs[`character${i}_lora`], "None");
  assert.equal(gSameRemap["303"]?.inputs.character1_geometry, "box");
  assert.equal(gSameRemap["303"]?.inputs.character1_x, 0.33);
  assert.equal(gSameRemap["303"]?.inputs.character2_x, 0.67);
  assert.equal(gSameRemap["304"]?.inputs.preset, "delay6");
  assert.equal(gSameRemap["11"]?.inputs.initial_spatial_separation, 0.95);
  assert.equal(gSameRemap["11"]?.inputs.boundary_hold_steps, 4);

  // V8 固定 remap（AnimaLoRARemapTagLoader），不再有 native 开关；native 仅 anima2b 后端自带
  assert.notEqual(gSameRemap["4"]?.class_type, "LoraLoader", "V8 RS 共享 LoRA 不走 native LoraLoader");

  // 3. 1-LoRA + 普通人、hd、modelFile 覆盖与 stripScoreTags
  const profile: DrawPromptProfile = {
    qualityPrefix: "masterpiece, best quality, score_9, anime",
    styleSuffix: "",
    negativeBaseline: "worst quality, score_1, blurry",
    stripScoreTags: true,
  };
  const g1Lora = buildRegionalMultiGraph({
    prompt: "",
    width: 912,
    height: 1216,
    hd: true,
    pos: "bp_scene",
    neg: "bn_char",
    modelFile: "custom_38b.safetensors",
    promptProfile: profile,
    parts: [
      { text: "smiling", role: { inject: "castorice_hsr, lavender hair", lora: { file: "castorice.safetensors", weight: 0.95 } } },
      { text: "black hair, glasses" },
    ],
  }, deps);

  assert.equal(g1Lora["1"]?.inputs.unet_name, "custom_38b.safetensors");
  assert.equal(g1Lora["4"], undefined);
  assert.equal(g1Lora["302"]?.inputs.character1_lora, "castorice.safetensors");
  assert.equal(g1Lora["302"]?.inputs.character1_lora_strength, 0.9);
  assert.equal(g1Lora["302"]?.inputs.character2_lora, "None");
  assert.equal(g1Lora["302"]?.inputs.character2_lora_strength, 1);
  assert.equal(g1Lora["199"], undefined, "V8 HD 无 Stage 2b 二次扩散");
  assert.equal(g1Lora["97"]?.class_type, "ImageScaleBy", "V8 HD 叠加纯像素超分");
  assert.deepEqual(g1Lora["38"]?.inputs.images, ["97", 0]);

  const pos11 = String(g1Lora["11"]?.inputs.prompt);
  const pos25 = String(g1Lora["25"]?.inputs.text);
  assert.ok(!pos11.includes("castorice_hsr"));
  assert.ok(!pos11.includes("bn_char"));
  assert.ok(!pos11.includes("score_"));
  assert.ok(!pos25.includes("2girls, ."));
  assert.ok(!pos25.includes("score_"));
  assert.ok(pos25.includes("bp_scene"));
  assert.ok(!pos25.includes("bn_char"), "neg 直通词绝不混进 Stage 2 正向词");
  assert.ok(pos25.includes("castorice_hsr"));
  assert.equal(String(g1Lora["26"]?.inputs.text), "worst quality, blurry, bn_char");
  assert.equal(String(g1Lora["11"]?.inputs.negative_prompt), "worst quality, blurry, bn_char");
});

test("buildDualBasePrompt：人数词保留、framing/spacing 注入、方位去重与句末标点保护", () => {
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
  assert.ok(pBoyGirl.includes("standing apart."));
  assert.ok(pBoyGirl.includes("On the left, claude_girl, orange hair, wearing jacket."));
  assert.equal(pBoyGirl.match(/On the right,/gi)?.length, 1);
  assert.ok(pBoyGirl.endsWith("On the right, wearing hoodie."));

  const pBoys = buildDualBasePrompt({
    prompt: "2boys, sparring",
    layout: "top_bottom",
    parts: [
      { text: "In the lower-left foreground, crouching" },
      { text: "jumping!" },
    ],
  }, deps);
  assert.ok(!pBoys.includes("2girls"));
  assert.equal(pBoys.match(/In the lower-left foreground,/gi)?.length, 1);
  assert.ok(pBoys.includes("In the upper-right, jumping!"));
  assert.ok(!pBoys.includes("jumping!."));

  const pTopBottomCompat = buildDualBasePrompt({
    prompt: "2girls, piggyback?",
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
  assert.ok(pTopBottomCompat.includes("2girls, piggyback? In the lower front, claude_girl, orange hair, carrying. Above, aigirls, blue hair, riding."));

  const pFgBg = buildDualBasePrompt({
    prompt: "",
    layout: "foreground_background",
    parts: [
      { text: "looking back,", role: { inject: "claude_girl, orange hair" } },
      { text: "In the right background, waving", role: { inject: "aigirls, blue hair" } },
    ],
  }, deps);
  assert.ok(pFgBg.startsWith("2girls."));
  assert.ok(!pFgBg.includes("2girls, ."));
  assert.ok(pFgBg.includes("In the left foreground, claude_girl, orange hair, looking back."));
  assert.equal(pFgBg.match(/In the right background,/gi)?.length, 1);
  assert.ok(pFgBg.includes("In the right background, aigirls, blue hair, waving."));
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
  assert.ok(pMultipleBoys.startsWith("multiple boys, sparring."));
  assert.ok(!pMultipleBoys.includes("2girls"));

  const pBoyOther = buildDualBasePrompt({
    prompt: "1boy, 1other, standing",
    layout: "left_right",
    parts: [{ text: "smiling" }, { text: "waving" }],
  }, deps);
  assert.ok(pBoyOther.startsWith("1boy, 1other, standing."));
  assert.ok(!pBoyOther.includes("2girls"));

  const pTenBoys = buildDualBasePrompt({
    prompt: "10boys, cheering",
    layout: "left_right",
    parts: [{ text: "left group" }, { text: "right group" }],
  }, deps);
  assert.ok(pTenBoys.startsWith("10boys, cheering."));
  assert.ok(!pTenBoys.includes("2girls"));

  const pTwoBoysInferred = buildDualBasePrompt({
    prompt: "",
    layout: "left_right",
    parts: [
      { text: "1boy, smiling", role: { inject: "1boy, short black hair" } },
      { text: "waving", role: { inject: "1boy, silver hair" } },
    ],
  }, deps);
  assert.ok(pTwoBoysInferred.startsWith("2boys."));
  assert.ok(!pTwoBoysInferred.includes("2girls"));

  const pMixedInferred = buildDualBasePrompt({
    prompt: "",
    layout: "left_right",
    parts: [
      { text: "smiling", role: { inject: "1boy, short black hair" } },
      { text: "1girl, waving" },
    ],
  }, deps);
  assert.ok(pMixedInferred.startsWith("1girl, 1boy."));
  assert.ok(!pMixedInferred.includes("2girls"));
});

test("buildSceneSegment：场景句末带 . / ! 时 framing/spacing 逗号并入第一句并在句末还原标点", () => {
  const deps = makeDeps();

  const pDot = buildDualBasePrompt({
    prompt: "2girls, standing in a sunlit park.",
    layout: "left_right",
    framing: "wide",
    spacing: "apart",
    parts: [
      { text: "smiling" },
      { text: "waving" },
    ],
  }, deps);
  assert.equal(
    pDot,
    "2girls, standing in a sunlit park, wide shot, full body, standing apart. On the left, smiling. On the right, waving.",
  );

  const pBang = buildDualBasePrompt({
    prompt: "2girls, standing in a sunlit park!",
    layout: "left_right",
    framing: "wide",
    spacing: "apart",
    parts: [
      { text: "smiling" },
      { text: "waving" },
    ],
  }, deps);
  assert.equal(
    pBang,
    "2girls, standing in a sunlit park, wide shot, full body, standing apart! On the left, smiling. On the right, waving.",
  );

  const pNoPrefix = buildDualBasePrompt({
    prompt: "A sunlit cherry blossom park.",
    layout: "left_right",
    framing: "wide",
    spacing: "apart",
    parts: [
      { text: "smiling" },
      { text: "waving" },
    ],
  }, deps);
  assert.equal(
    pNoPrefix,
    "2girls, A sunlit cherry blossom park, wide shot, full body, standing apart. On the left, smiling. On the right, waving.",
  );

  const gDot = buildRegionalMultiGraph({
    prompt: "2girls, standing in a sunlit park.",
    width: 1216,
    height: 912,
    framing: "wide",
    spacing: "apart",
    parts: [
      { text: "smiling" },
      { text: "waving" },
    ],
  }, deps);
  const pos11 = String(gDot["11"]?.inputs.prompt);
  const pos25 = String(gDot["25"]?.inputs.text);
  assert.ok(pos11.includes("2girls, standing in a sunlit park, wide shot, full body, standing apart."));
  assert.ok(!pos11.includes("park. wide shot"));
  assert.ok(pos25.includes("2girls, standing in a sunlit park, wide shot, full body, standing apart. On the left, smiling. On the right, waving."));
});

test("buildDualBasePrompt & buildRegionalMultiGraph：placement left/right 方位词注入、去重、句末标点与 RS 框联动", () => {
  const deps = makeDeps();

  // 1. placement="right" / "left" 自动追加方位短语并保留句末标点
  const pRightDot = buildDualBasePrompt({
    prompt: "2girls, holding hands, walking on wide quiet street.",
    layout: "left_right",
    framing: "wide",
    placement: "right",
    parts: [{ text: "smiling" }, { text: "looking at viewer" }],
  }, deps);
  assert.equal(
    pRightDot,
    "2girls, holding hands, walking on wide quiet street, wide shot, full body, on the right side of the frame. On the left, smiling. On the right, looking at viewer.",
  );

  const pLeftBang = buildDualBasePrompt({
    prompt: "2girls, sitting on a bench!",
    layout: "left_right",
    placement: "left",
    parts: [{ text: "reading" }, { text: "drinking tea" }],
  }, deps);
  assert.equal(
    pLeftBang,
    "2girls, sitting on a bench, on the left side of the frame! On the left, reading. On the right, drinking tea.",
  );

  // 2. 已有方位表达时不重复追加；center/undefined 不追加
  const pRightDedup = buildDualBasePrompt({
    prompt: "2girls, wide street on the left, girls on the right side.",
    layout: "left_right",
    placement: "right",
    parts: [{ text: "a" }, { text: "b" }],
  }, deps);
  assert.ok(!pRightDedup.includes("on the right side of the frame"));
  assert.equal(pRightDedup.match(/right side/gi)?.length, 1);

  const pLeftDedup = buildDualBasePrompt({
    prompt: "2girls, girls on the left side of the frame.",
    layout: "left_right",
    placement: "left",
    parts: [{ text: "a" }, { text: "b" }],
  }, deps);
  assert.equal(pLeftDedup.match(/left side/gi)?.length, 1);

  const pCenter = buildDualBasePrompt({
    prompt: "2girls, walking.",
    layout: "left_right",
    placement: "center",
    parts: [{ text: "a" }, { text: "b" }],
  }, deps);
  assert.ok(!pCenter.includes("side of the frame"));

  // 3. buildRegionalMultiGraph 联动 16:9 + wide + right 到 RS 框与 Stage 1/2 prompt
  const gRight = buildRegionalMultiGraph({
    prompt: "2girls, holding hands, wide quiet street.",
    width: 1280,
    height: 720,
    framing: "wide",
    spacing: "together",
    placement: "right",
    parts: [{ text: "silver hair" }, { text: "black hair" }],
  }, deps);
  assert.equal(gRight["303"]?.inputs.character1_x, 0.665);
  assert.equal(gRight["303"]?.inputs.character1_y, 0.54);
  assert.equal(gRight["303"]?.inputs.character1_width, 0.28);
  assert.equal(gRight["303"]?.inputs.character2_x, 0.835);
  assert.equal(gRight["303"]?.inputs.character2_y, 0.5);
  assert.equal(gRight["303"]?.inputs.character2_width, 0.28);
  const gRightStage1 = String(gRight["11"]?.inputs.prompt);
  assert.ok(gRightStage1.includes("wide shot, scenery. Wide quiet street.") || gRightStage1.includes("wide quiet street"), `Stage 1 保留场景：${gRightStage1}`);
  assert.ok(!gRightStage1.includes("on the right side of the frame"), "偏置方位词已从 Stage 1 common 剥离");
  assert.ok(!/holding hands|full body/i.test(gRightStage1), "互动/全身词已从 Stage 1 common 剥离");
  assert.ok(String(gRight["301"]?.inputs.character1).includes("holding hands"), "互动词回填到角色槽");
  assert.ok(String(gRight["301"]?.inputs.character1).includes("full body"), "wide 时 full body 回填到角色槽");
  assert.ok(String(gRight["25"]?.inputs.text).includes("wide shot, full body, on the right side of the frame. On the left, silver hair. On the right, black hair."));
});

test("very_wide 提示词注入、多句并入首句、短语级 placement 去重与偏置中性上下/前后前缀", () => {
  const deps = makeDeps();

  // 1. very_wide 注入 very wide shot, full body, scenery，且不注入 distant
  const pVeryWide = buildDualBasePrompt({
    prompt: "2girls, holding hands, walking along a riverside",
    layout: "left_right",
    framing: "very_wide",
    parts: [{ text: "smiling" }, { text: "waving" }],
  }, deps);
  assert.ok(pVeryWide.includes("very wide shot, full body, scenery."));
  assert.ok(!/\bdistant\b/i.test(pVeryWide));

  // 2. 多句 prompt：extras 并入第一句末尾标点前，保留后续留白句不变
  const pMultiSent = buildDualBasePrompt({
    prompt: "2girls, holding hands, walking together. Wide quiet street taking up the left side of the frame.",
    layout: "left_right",
    framing: "very_wide",
    placement: "right",
    parts: [{ text: "white dress" }, { text: "black jacket" }],
  }, deps);
  assert.equal(
    pMultiSent,
    "2girls, holding hands, walking together, very wide shot, full body, scenery, on the right side of the frame. Wide quiet street taking up the left side of the frame. On the left, white dress. On the right, black jacket.",
  );

  // 3. placement 去重：已有 "girls on the right" 不重复补；只有反侧 "wide street on the left" 时仍补目标侧
  const pDedupRight = buildDualBasePrompt({
    prompt: "2girls, wide street on the left, girls on the right.",
    layout: "left_right",
    placement: "right",
    parts: [{ text: "a" }, { text: "b" }],
  }, deps);
  assert.ok(!pDedupRight.includes("on the right side of the frame"));

  const pOppositeOnly = buildDualBasePrompt({
    prompt: "2girls, wide street on the left, walking together",
    layout: "left_right",
    placement: "right",
    parts: [{ text: "a" }, { text: "b" }],
  }, deps);
  assert.ok(pOppositeOnly.includes("on the right side of the frame"));

  // 4. placement !== "center" 时 top_bottom / foreground_background 改用中性前缀（保留 starter 去重），center 保持原样
  const pTbRight = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    placement: "right",
    parts: [{ text: "carrying" }, { text: "riding" }],
  }, deps);
  assert.ok(pTbRight.includes("In the lower foreground, carrying."));
  assert.ok(pTbRight.includes("In the upper part, riding."));
  assert.ok(!pTbRight.includes("lower-left"));
  assert.ok(!pTbRight.includes("upper-right"));

  const pTbStarter = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    placement: "left",
    parts: [{ text: "In the lower front, carrying" }, { text: "Above, riding" }],
  }, deps);
  assert.ok(pTbStarter.includes("In the lower front, carrying."));
  assert.ok(pTbStarter.includes("Above, riding."));

  const pFgLeft = buildDualBasePrompt({
    prompt: "2girls, hug from behind",
    layout: "foreground_background",
    placement: "left",
    parts: [{ text: "standing" }, { text: "hugging" }],
  }, deps);
  assert.ok(pFgLeft.includes("In the foreground, standing."));
  assert.ok(pFgLeft.includes("In the background, hugging."));
  assert.ok(!pFgLeft.includes("left foreground"));
  assert.ok(!pFgLeft.includes("right background"));

  const pFgStarter = buildDualBasePrompt({
    prompt: "2girls, hug from behind",
    layout: "foreground_background",
    placement: "right",
    parts: [{ text: "In the foreground, standing" }, { text: "In the background, hugging" }],
  }, deps);
  assert.equal(pFgStarter.match(/In the foreground,/gi)?.length, 1);
  assert.equal(pFgStarter.match(/In the background,/gi)?.length, 1);

  const pTbCenter = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    placement: "center",
    parts: [{ text: "carrying" }, { text: "riding" }],
  }, deps);
  assert.ok(pTbCenter.includes("In the lower-left foreground, carrying."));
  assert.ok(pTbCenter.includes("In the upper-right, riding."));

  // 5. SHIFTED_LAYOUT_PREFIXES 中性前缀与偏置同侧起手词均完整匹配去重，不截断也不双写
  const pTbNeutralStarter = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    placement: "right",
    parts: [
      { text: "In the lower foreground, carrying", role: { inject: "claude_girl" } },
      { text: "In the upper part, riding", role: { inject: "aigirls" } },
    ],
  }, deps);
  assert.ok(pTbNeutralStarter.includes("In the lower foreground, claude_girl, carrying."));
  assert.ok(pTbNeutralStarter.includes("In the upper part, aigirls, riding."));

  const pTbSameSideStarter = buildDualBasePrompt({
    prompt: "2girls, piggyback",
    layout: "top_bottom",
    placement: "right",
    parts: [
      { text: "In the lower-right foreground, carrying", role: { inject: "claude_girl" } },
      { text: "In the upper-left, riding", role: { inject: "aigirls" } },
    ],
  }, deps);
  assert.ok(pTbSameSideStarter.includes("In the lower-right foreground, claude_girl, carrying."));
  assert.ok(pTbSameSideStarter.includes("In the upper-left, aigirls, riding."));
  assert.ok(!pTbSameSideStarter.includes(", -right"));

  const pFgSameSideStarter = buildDualBasePrompt({
    prompt: "2girls, hug from behind",
    layout: "foreground_background",
    placement: "right",
    parts: [
      { text: "In the right foreground, standing", role: { inject: "claude_girl" } },
      { text: "In the left background, hugging", role: { inject: "aigirls" } },
    ],
  }, deps);
  assert.ok(pFgSameSideStarter.includes("In the right foreground, claude_girl, standing."));
  assert.ok(pFgSameSideStarter.includes("In the left background, aigirls, hugging."));
  assert.ok(!pFgSameSideStarter.includes("In the foreground, claude_girl, In the right foreground"));
});

test("splitSceneForRegionalStage1：剥离人数/全身/方位/互动词，仅留纯净场景并保留句尾标点", async () => {
  const { splitSceneForRegionalStage1 } = await import("../src/tools/draw/backends/anima3.8b/regional-multi.ts");
  const a = splitSceneForRegionalStage1("2girls, holding hands, walking together, wide quiet street taking up the left side of the frame, girls on the right side, warm sunlight, wide shot, full body, scenery, on the right side of the frame. River bank on the left.");
  assert.equal(a.cleanScene, "wide quiet street taking up the left side of the frame, warm sunlight, wide shot, scenery. River bank on the left.");
  assert.deepEqual(a.interactionTags, ["holding hands", "walking together"]);
  assert.equal(a.fullBody, true);

  const b = splitSceneForRegionalStage1("1girl, 1boy, looking at viewer, walking towards viewer, from behind, back view, night city.");
  assert.equal(b.cleanScene, "night city.");
  assert.deepEqual(b.interactionTags, ["looking at viewer", "walking towards viewer", "from behind", "back view"]);

  const c = splitSceneForRegionalStage1("2boys, standing apart.");
  assert.equal(c.cleanScene, "");
  assert.deepEqual(c.interactionTags, []);

  const d = splitSceneForRegionalStage1("holding hands, holding hands, cherry blossom park");
  assert.deepEqual(d.interactionTags, ["holding hands"], "互动词去重");
  assert.equal(d.cleanScene, "cherry blossom park");
});

test("空景留白框 + character_count 一致性：layout × framing × spacing × placement × ratio 笛卡尔积全部几何不越界", async () => {
  const deps = makeDeps();
  const layouts: DrawMultiLayout[] = ["left_right", "top_bottom", "foreground_background"];
  const framings = ["normal", "wide", "very_wide"] as const;
  const spacings = ["together", "apart"] as const;
  const placements = ["center", "left", "center_left", "center_right", "right"] as const;
  const ratios = [16 / 9, 9 / 16];
  const MARGIN = 0.005;
  let checked = 0;
  for (const layout of layouts) for (const framing of framings) for (const spacing of spacings) for (const placement of placements) for (const ratio of ratios) {
    const [w, h] = ratio > 1 ? [1280, 720] : [720, 1280];
    const g = buildRegionalMultiGraph({
      prompt: "2girls, holding hands, girls on the right side, full body, wide quiet street on the left side, warm sunlight",
      width: w,
      height: h,
      framing,
      spacing,
      layout,
      placement,
      parts: [{ text: "silver hair, smile" }, { text: "black hair, ponytail" }],
    }, deps);
    const promptNode = g["301"]!.inputs as Record<string, unknown>;
    const loraNode = g["302"]!.inputs as Record<string, unknown>;
    const posNode = g["303"]!.inputs as Record<string, unknown>;
    const total = promptNode["character_count"] as number;
    assert.equal(loraNode["character_count"], total, `${layout}/${framing}/${spacing}/${placement}/${ratio}: 302 character_count`);
    assert.equal(posNode["character_count"], total, `${layout}/${framing}/${spacing}/${placement}/${ratio}: 303 character_count`);
    const needsScenery = placement !== "center" || framing === "very_wide";
    if (!needsScenery) assert.equal(total, 2, "普通居中保持 2 槽向后兼容");
    else assert.ok(total >= 3 && total <= 5, `${layout}/${framing}/${spacing}/${placement}/${ratio}: 空景槽数 ${total}`);
    let enabled = 0;
    for (let i = 1; i <= 10; i++) {
      const on = promptNode[`character${i}_enable`] === true;
      if (!on) {
        assert.equal(posNode[`character${i}_geometry`], "point", "未启用槽保持 point");
        continue;
      }
      enabled++;
      const x = posNode[`character${i}_x`] as number;
      const y = posNode[`character${i}_y`] as number;
      const bw = posNode[`character${i}_width`] as number;
      const bh = posNode[`character${i}_height`] as number;
      assert.equal(posNode[`character${i}_geometry`], "box");
      // 遗留双人角色框允许贴边 [0,1]；新增空景框必须留 0.005 安全边距（防 RSMultiCharacterFinalize 报 box outside image）
      const m = i > 2 ? MARGIN : 0;
      assert.ok(x - bw / 2 >= m - 1e-6 && x + bw / 2 <= 1 - m + 1e-6, `${layout}/${framing}/${spacing}/${placement}/${ratio}: #${i} x 越界 ${x}±${bw / 2}`);
      assert.ok(y - bh / 2 >= m - 1e-6 && y + bh / 2 <= 1 - m + 1e-6, `${layout}/${framing}/${spacing}/${placement}/${ratio}: #${i} y 越界 ${y}±${bh / 2}`);
      const text = String(promptNode[`character${i}`]);
      if (i > 2) {
        assert.ok(total > 2);
        assert.match(text, /^no humans, (?:empty scenery|sky, upper scenery), /);
        assert.doesNotMatch(text, /holding hands|girls on the right|full body|\bright side of the frame\b/);
        assert.equal(loraNode[`character${i}_lora`], "None");
        assert.equal(loraNode[`character${i}_lora_strength`], 1);
        assert.equal(loraNode[`character${i}_lora_clip_strength`], 1);
      }
    }
    assert.equal(enabled, total);
    // 空景框不得与角色框重叠面积 > 角色框与空景框的 1%（仅允许边距级接触）
    for (let i = 3; i <= total; i++) {
      for (const j of [1, 2]) {
        const a = { x: posNode[`character${i}_x`] as number, y: posNode[`character${i}_y`] as number, w: posNode[`character${i}_width`] as number, h: posNode[`character${i}_height`] as number };
        const b = { x: posNode[`character${j}_x`] as number, y: posNode[`character${j}_y`] as number, w: posNode[`character${j}_width`] as number, h: posNode[`character${j}_height`] as number };
        const ox = Math.max(0, Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2));
        const oy = Math.max(0, Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2));
        assert.ok(ox * oy <= 0.01 * Math.min(a.w * a.h, b.w * b.h), `${layout}/${framing}/${spacing}/${placement}/${ratio}: 空景框#${i} 与角色#${j} 重叠`);
      }
    }
    checked++;
  }
  assert.equal(checked, layouts.length * framings.length * spacings.length * placements.length * ratios.length);
});

test("偏置/超远景空景框拓扑：left 补右侧框、right 补左侧框、very_wide 补压顶框，Stage 2 轻精修保持不变", async () => {
  const deps = makeDeps();
  const { computeSceneryBoxes } = await import("../src/tools/draw/backends/anima3.8b/regional-multi.ts");
  const parts = [{ text: "silver hair, smile" }, { text: "black hair, ponytail" }];
  const wideLeft = buildRegionalMultiGraph({ prompt: "2girls, holding hands, wide quiet street", width: 1280, height: 720, framing: "wide", spacing: "together", layout: "left_right", placement: "left", parts }, deps);
  const wlPos = wideLeft["303"]!.inputs as Record<string, unknown>;
  assert.equal(wlPos["character_count"], 3);
  assert.equal(wlPos["character3_x"], 0.737);
  assert.equal(wlPos["character3_width"], 0.515);
  assert.equal(wlPos["character3_y"], 0.5);
  assert.equal(wlPos["character3_height"], 0.99);
  assert.match(String((wideLeft["301"]!.inputs as Record<string, unknown>)["character3"]), /^no humans, empty scenery, wide quiet street, wide shot/);
  assert.equal((wideLeft["302"]!.inputs as Record<string, unknown>)["character3_lora"], "None");

  const vwCenter = buildRegionalMultiGraph({ prompt: "2girls, holding hands, walking towards viewer, cherry blossom river", width: 1280, height: 720, framing: "very_wide", spacing: "together", layout: "left_right", placement: "center", parts }, deps);
  const vcPos = vwCenter["303"]!.inputs as Record<string, unknown>;
  const vcPrompt = vwCenter["301"]!.inputs as Record<string, unknown>;
  assert.equal(vcPos["character_count"], 5);
  assert.match(String(vcPrompt["character3"]), /^no humans, sky, upper scenery, /);
  assert.equal(vcPos["character3_y"], 0.3, "压顶框 [0.005, 0.005, 0.995, topEdge-0.005]，topEdge 取联合顶边 0.6");
  assert.equal(vcPos["character3_height"], 0.59);
  assert.equal(vcPos["character3_width"], 0.99);
  assert.match(String(vcPrompt["character4"]), /^no humans, empty scenery, /);
  assert.ok((vcPos["character4_x"] as number) + (vcPos["character4_width"] as number) / 2 <= 0.38);
  assert.ok((vcPos["character5_x"] as number) - (vcPos["character5_width"] as number) / 2 >= 0.62);
  assert.ok(String(vcPrompt["character1"]).includes("walking towards viewer") && String(vcPrompt["character2"]).includes("walking towards viewer"));
  assert.ok(String(vcPrompt["character1"]).includes("full body"));
  assert.ok(!String(vwCenter["11"]!.inputs.prompt).includes("2girls"));
  // Stage 2 轻精修不变
  const s2 = String(vwCenter["25"]?.inputs.text);
  assert.ok(s2.includes("On the left, silver hair, smile") && s2.includes("On the right, black hair, ponytail"));
  assert.equal(vwCenter["199"], undefined, "正常模式无 Stage 2b");
  assert.equal(vwCenter["97"], undefined, "正常模式无 HD 像素超分");
  assert.equal(vwCenter["27"]?.inputs.denoise, 0.12, "Stage 2a 保持 0.12");
  assert.equal(vwCenter["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(vwCenter["99"], undefined);
  assert.deepEqual(vwCenter["27"]?.inputs.model, ["901", 0]);

  // computeSceneryBoxes 直接几何：小框偏右 → 左侧框 + 压顶框，均留 0.005 边距
  const slots = computeSceneryBoxes({ x: 0.8, y: 0.78, width: 0.14, height: 0.34 }, { x: 0.91, y: 0.78, width: 0.14, height: 0.34 }, "sunset");
  assert.equal(slots.length, 2);
  assert.deepEqual(slots[0]!.box, { x: 0.5, y: 0.305, width: 0.99, height: 0.6 });
  assert.deepEqual(slots[1]!.box, { x: 0.365, y: 0.802, width: 0.72, height: 0.385 });
  for (const { box } of slots) {
    assert.ok(box.x - box.width / 2 >= 0.005 - 1e-9 && box.x + box.width / 2 <= 0.995 + 1e-9);
    assert.ok(box.y - box.height / 2 >= 0.005 - 1e-9 && box.y + box.height / 2 <= 0.995 + 1e-9);
  }
});

test("buildRegionalMultiGraph：fast 跳过 HD 像素超分、Stage 1 22 步、Stage 2a 1.2x/8 步；非 fast 保持原样", () => {
  const deps = makeDeps();
  const base = {
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    seed: 101,
    passSeed: 202,
    parts: [
      { text: "smiling", role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1.0 } } },
      { text: "waving", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } },
    ],
  } as const;

  const gFast = buildRegionalMultiGraph({ ...base, fast: true }, deps);
  // 推理加速：全模式 PatchSageAttention，fast 再串 AnimaFirstBlockCache（仅 Stage 2a 取链尾，RS 采样器不吃 patch）
  assert.deepEqual(gFast["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
  assert.deepEqual(gFast["902"], {
    class_type: "AnimaFirstBlockCache",
    inputs: { model: ["901", 0], residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
  });
  assert.deepEqual(gFast["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(gFast["27"]?.inputs.model, ["902", 0]);
  // Stage 1：仅降步数，RS 隔离参数完整保留
  assert.equal(gFast["11"]?.inputs.steps, 22);
  assert.equal(gFast["11"]?.inputs.cfg, 4.5);
  assert.equal(gFast["304"]?.inputs.preset, "delay6");
  assert.equal(gFast["304"]?.inputs.delay_steps, 6);
  // Stage 2a：1.2x + 8 步，锁瞳色轻精修参数不变
  assert.equal(gFast["23"]?.inputs.scale_by, 0.3);
  assert.equal(gFast["27"]?.inputs.steps, 8);
  assert.equal(gFast["27"]?.inputs.cfg, 4.2);
  assert.equal(gFast["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gFast["27"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(gFast["27"]?.inputs.denoise, 0.12);
  // fast 跳过 HD 像素超分且无 196–200 二次扩散链，38 直接接 Stage 2a 的 VAEDecode(28)
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97"]) assert.equal(gFast[id], undefined, `fast 不应存在节点 ${id}`);
  assert.equal(gFast["28"]?.class_type, "VAEDecode");
  assert.deepEqual(gFast["28"]?.inputs.samples, ["27", 0]);
  assert.deepEqual(gFast["38"]?.inputs.images, ["28", 0]);
  assert.equal(gFast["38"]?.inputs.filename_prefix, "interaction/sit-haystack/final");

  const gSlow = buildRegionalMultiGraph({ ...base }, deps);
  assert.deepEqual(gSlow["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(gSlow["27"]?.inputs.model, ["901", 0]);
  assert.equal(gSlow["902"], undefined);
  assert.equal(gSlow["11"]?.inputs.steps, 30);
  assert.equal(gSlow["23"]?.inputs.scale_by, 0.35);
  assert.equal(gSlow["27"]?.inputs.steps, 14);
  // 非 fast 正常模式：同样只有 Stage 2a，无 Stage 2b / 无 HD 像素超分
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97"]) assert.equal(gSlow[id], undefined, `正常模式不应存在节点 ${id}`);
  assert.deepEqual(gSlow["38"]?.inputs.images, ["28", 0]);

  // HD（非 fast）：扩散止步于 Stage 2a，最终接 95/96/97 净 1.5x 纯像素超分
  const gHd = buildRegionalMultiGraph({ ...base, hd: true }, deps);
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(gHd[id], undefined, `HD 不应存在 Stage 2b 节点 ${id}`);
  assert.deepEqual(gHd["96"]?.inputs.image, ["28", 0]);
  assert.equal(gHd["97"]?.inputs.scale_by, 0.375);
  assert.deepEqual(gHd["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(Object.keys(gHd).filter((id) => gHd[id].class_type === "KSampler"), Object.keys(gSlow).filter((id) => gSlow[id].class_type === "KSampler"), "HD 0 扩散");
  const gFastHd = buildRegionalMultiGraph({ ...base, fast: true, hd: true }, deps);
  for (const id of ["95", "96", "97", "199"]) assert.equal(gFastHd[id], undefined, `fast+hd 忽略 hd：不应存在节点 ${id}`);
  assert.deepEqual(gFastHd["38"]?.inputs.images, ["28", 0]);

  const gExplicitFalse = buildRegionalMultiGraph({ ...base, fast: false }, deps);
  assert.deepEqual(gExplicitFalse, gSlow);
});

test("RS 多角色采样器上游绝不经过 901/902（standard / fast / hd × 不同 / 零 / 同 LoRA），Stage 2 仍经 PatchSageAttention", () => {
  const deps = makeDeps();
  const scenarios: Record<string, readonly DrawMultiPart[]> = {
    distinct: [
      { text: "left", role: { inject: "girl_a", lora: { file: "claude.safetensors", weight: 1.0 } } },
      { text: "right", role: { inject: "girl_b", lora: { file: "aigirls.safetensors", weight: 0.85 } } },
    ],
    zero: [
      { text: "left", role: { inject: "girl_a" } },
      { text: "right", role: { inject: "girl_b" } },
    ],
    same: [
      { text: "left", role: { inject: "girl_a", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } },
      { text: "right", role: { inject: "girl_b", lora: { file: "aigrilsV1.0.safetensors", weight: 1.05 } } },
    ],
  };
  const modes = [
    { name: "standard", fast: false, hd: false },
    { name: "fast", fast: true, hd: false },
    { name: "hd", fast: false, hd: true },
  ] as const;
  for (const mode of modes) {
    for (const [name, parts] of Object.entries(scenarios)) {
      const g = buildRegionalMultiGraph({
        prompt: "talking in cafe",
        width: 1216,
        height: 912,
        fast: mode.fast,
        hd: mode.hd,
        parts: [...parts],
      }, deps);
      const label = `${mode.name}/${name}`;
      // Stage 1：RS 采样器只吃未挂 901/902 的基础模型（同 LoRA 时为共享 LoRA 装配节点）
      assert.deepEqual(g["11"]?.inputs.model, name === "same" ? ["4", 0] : ["1", 0], `${label} RS 采样器上游`);
      if (name === "same") {
        assert.deepEqual(g["4"]?.inputs.model, ["1", 0], `${label} 共享 LoRA 吃未挂 901/902 的基础模型`);
        assert.deepEqual(g["901"]?.inputs.model, ["4", 0], `${label} Stage 2 经 901 吃到共享 LoRA + Sage`);
      } else {
        assert.deepEqual(g["901"]?.inputs.model, ["1", 0], `${label} 901 直取 UNETLoader`);
      }
      // 上游链路逐跳回溯，绝不经过 901/902
      const seen = new Set<string>();
      const stack = [String((g["11"]?.inputs.model as Link)[0])];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (seen.has(id) || g[id] === undefined) continue;
        seen.add(id);
        assert.notEqual(g[id].class_type, "PatchSageAttention", `${label} RS 上游不得含 901`);
        assert.notEqual(g[id].class_type, "AnimaFirstBlockCache", `${label} RS 上游不得含 902`);
        const src = g[id].inputs.model;
        if (Array.isArray(src) && typeof src[0] === "string") stack.push(src[0]);
      }
      // Stage 2：KSampler 仍经 901（fast 再串 902）
      assert.deepEqual(g["27"]?.inputs.model, mode.fast ? ["902", 0] : ["901", 0], `${label} Stage 2 加速链`);
      assert.doesNotThrow(() => validateAnima38bAccelInvariants(g), label);
    }
  }

  // 反例：把 901 / 902 接进 RS 采样器上游一律拒跑
  const bad = buildRegionalMultiGraph({ prompt: "cafe", width: 1216, height: 912, parts: [...scenarios.zero!] }, deps);
  const withSage = structuredClone(bad);
  withSage["11"]!.inputs.model = ["901", 0];
  assert.throws(() => validateAnima38bAccelInvariants(withSage), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
  const fastBad = buildRegionalMultiGraph({ prompt: "cafe", width: 1216, height: 912, fast: true, parts: [...scenarios.zero!] }, deps);
  const withCache = structuredClone(fastBad);
  withCache["11"]!.inputs.model = ["902", 0];
  assert.throws(() => validateAnima38bAccelInvariants(withCache), /RSMultiCharacterSampler upstream must not pass AnimaFirstBlockCache/);
  // 反例：共享 LoRA 节点吃 901 再喂 RS 采样器
  const sameBad = structuredClone(buildRegionalMultiGraph({ prompt: "cafe", width: 1216, height: 912, parts: [...scenarios.same!] }, deps));
  sameBad["4"]!.inputs.model = ["901", 0];
  assert.throws(() => validateAnima38bAccelInvariants(sameBad), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
  // 反例：普通 KSampler 绕过 901 仍严禁
  const bypass = structuredClone(bad);
  bypass["27"]!.inputs.model = ["1", 0];
  assert.throws(() => validateAnima38bAccelInvariants(bypass), /bypasses PatchSageAttention/);
});
