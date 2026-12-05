import test from "node:test";
import assert from "node:assert/strict";
import { buildDrawGraph, resolveDrawRequest, validateDrawArgs } from "../src/tools/draw/prepare.ts";

const MESSAGES: Record<string, string> = {
  draw_prompt: "prompt 不合法",
  draw_hd: "hd 必须布尔",
  draw_fast: "fast 必须布尔",
  draw_model_type: "model 必须字符串",
  draw_character_type: "character 必须字符串",
  draw_style_type: "style 必须字符串",
  draw_ref_type: "ref 不合法：{{ref}}",
  draw_fast_scope: "fast 冲突",
  draw_composition: "构图参数枚举错",
  draw_composition_multi: "单人禁止构图参数",
  draw_characters_conflict: "character 与 characters 互斥",
  draw_multi_unsupported: "双人不支持 style/ref",
  draw_characters_count: "characters 必须恰好 2 项",
  draw_multi_sides: "双人每侧 description 必填",
  draw_region_retired: "region 已废弃",
  draw_multi_length: "单侧 description 过长",
  draw_model_unknown: "未知底模：{{key}}",
  draw_backend_unknown: "未知后端",
  draw_mode_unsupported: "不支持模式：{{mode}}",
  draw_hd_unsupported: "不支持高清",
  draw_style_mode_unsupported: "该模式不支持 style",
  draw_composition_unsupported: "该底模不支持双人构图参数",
  draw_ratio: "比例不合法",
  draw_character: "未知角色：{{key}}",
  draw_style: "未知画风：{{key}}",
  draw_style_backend_unsupported: "该底模不支持画风：{{key}}",
};

test("resolveDrawRequest + buildDrawGraph：单人与双人合法参数正常装配", () => {
  const single = resolveDrawRequest(
    { prompt: "1girl, solo, silver hair, red eyes", ratio: "3:4" },
    { messages: MESSAGES, animaOnly: true, allowRef: false },
  );
  assert.equal(single.backend.loraFamily, "anima");
  assert.equal(single.mode, "single");
  const singleGraph = buildDrawGraph(single);
  assert.ok(Object.keys(singleGraph.graph).length > 5);

  const multi = resolveDrawRequest(
    {
      prompt: "2girls, holding hands, wide quiet street",
      ratio: "16:9",
      layout: "left_right",
      framing: "wide",
      placement: "right",
      characters: [
        { description: "long black hair, white sweater" },
        { description: "short blonde hair, dark jacket" },
      ],
    },
    { messages: MESSAGES, animaOnly: true, allowRef: false },
  );
  assert.equal(multi.mode, "multi");
  assert.equal(multi.parts?.length, 2);
  const multiGraph = buildDrawGraph(multi);
  assert.ok(Object.keys(multiGraph.graph).length > 5);
});

test("animaOnly=true：显式指定非 Anima 底模拒绝，缺省且默认后端非 Anima 时自动回落 anima3.8b", () => {
  assert.throws(
    () => resolveDrawRequest(
      { prompt: "1girl, solo", model: "Krea 2 Anime-tuned" },
      { messages: MESSAGES, animaOnly: true, allowRef: false },
    ),
    /Krea 2 Anime-tuned|Anima/,
  );

  const fallback = resolveDrawRequest(
    { prompt: "1girl, solo" },
    { messages: MESSAGES, drawBackend: () => "krea2", animaOnly: true, allowRef: false },
  );
  assert.equal(fallback.backend.id, "anima3.8b");
  assert.equal(fallback.backend.loraFamily, "anima");
});

test("allowRef=false：传入 ref 直接拒绝", () => {
  assert.throws(
    () => validateDrawArgs({ prompt: "1girl, solo", ref: "inbound/a.png" }, MESSAGES, { allowRef: false }),
    /ref|改图/,
  );
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", ref: "inbound/a.png" }, { messages: MESSAGES, animaOnly: true, allowRef: false }),
    /ref|改图/,
  );
});

test("参数校验：单人传构图参数、characters 仅 1 项、双人挂 style、未知角色/画风均抛错", () => {
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", framing: "wide" }, { messages: MESSAGES, animaOnly: true }),
    /单人禁止构图参数/,
  );
  assert.throws(
    () => resolveDrawRequest(
      { prompt: "1girl", characters: [{ description: "only one" }] },
      { messages: MESSAGES, animaOnly: true },
    ),
    /必须恰好 2 项/,
  );
  assert.throws(
    () => resolveDrawRequest(
      {
        prompt: "2girls",
        style: "flat",
        characters: [{ description: "left" }, { description: "right" }],
      },
      { messages: MESSAGES, animaOnly: true },
    ),
    /双人不支持 style/,
  );
  assert.throws(
    () => resolveDrawRequest(
      { prompt: "1girl, solo", character: "definitely_nonexistent_char_xyz" },
      { messages: MESSAGES, animaOnly: true },
    ),
    /未知角色：definitely_nonexistent_char_xyz/,
  );
  assert.throws(
    () => resolveDrawRequest(
      { prompt: "1girl, solo", style: "definitely_nonexistent_style_xyz" },
      { messages: MESSAGES, animaOnly: true },
    ),
    /未知画风：definitely_nonexistent_style_xyz/,
  );
});
