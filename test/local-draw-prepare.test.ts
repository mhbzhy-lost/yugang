import test from "node:test";
import assert from "node:assert/strict";
import { buildDrawGraph, resolveDrawRequest, validateDrawArgs } from "../src/tools/draw/prepare.ts";

const MESSAGES: Record<string, string> = {
  draw_prompt: "prompt 不合法",
  draw_hd: "hd 必须布尔",
  draw_fast: "fast 必须布尔",
  draw_quality_boost: "质量词开关（quality_boost）必须是 true 或 false",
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
  draw_outfit_type: "outfit 必须字符串",
  draw_outfit_requires_character: "outfit 必须搭配 character",
  draw_outfit: "角色 {{key}} 没有这套服装：{{outfit}}；可用：{{list}}",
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

  // 9:21（手机竖屏壁纸）合法透传：Anima 与 Krea 2 均认，宽高取各自比例表
  for (const model of [undefined, "Krea 2 Anime-tuned"]) {
    const portrait = resolveDrawRequest(
      { prompt: "1girl, solo, phone wallpaper", ratio: "9:21", ...(model ? { model } : {}) },
      { messages: MESSAGES, animaOnly: !model, allowRef: false },
    );
    assert.equal(portrait.width, 864, model ?? "anima");
    assert.equal(portrait.height, 2016, model ?? "anima");
  }
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl", ratio: "21:9" }, { messages: MESSAGES, animaOnly: true, allowRef: false }),
    /比例不合法/,
    "21:9 横屏不在枚举内",
  );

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

test("outfit 机械注入：单人 character+outfit 与双人 characters[i].outfit 注入该套完整服装触发词；未知 outfit / 类型错误 / 缺 character 均报错", () => {
  const opts = { messages: MESSAGES, animaOnly: true };
  // 1. 单人：爱莉 · 真我人之律者（中文别名）→ 注入 Ely_Fiv 整套，不混入 Ely_One 基础段
  const ego = resolveDrawRequest({ prompt: "1girl, solo, sitting on throne", character: "elysia", outfit: "人之律者" }, opts);
  assert.match(ego.role!.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\) \(honkai impact\)/);
  assert.ok(ego.role!.inject.length > 300, "完整服装触发词应远超旧 300 字符上限");
  assert.doesNotMatch(ego.role!.inject, /Ely_One/);
  // 不传 outfit 沿用精简基础身份词
  const base = resolveDrawRequest({ prompt: "1girl, solo", character: "elysia" }, opts);
  assert.equal(base.role!.inject, "ElysiaHi3, elysia (honkai impact), pointy elf ears");
  // 不含主触发词的分部位段：前置基础 inject
  const cas = resolveDrawRequest({ prompt: "1girl, solo", character: "castorice", outfit: "默认服装" }, opts);
  assert.ok(cas.role!.inject.startsWith("castorice \\(honkai: star rail\\), black tiara, hair flower, hair ornament, white dress"), cas.role!.inject);
  // 2. 双人：characters[i].outfit 各自生效
  const dual = resolveDrawRequest(
    {
      prompt: "2girls, holding hands",
      characters: [
        { character: "elysia", outfit: "Ely_Fiv", description: "smiling" },
        { character: "eden", outfit: "edn_1", description: "singing" },
      ],
    },
    opts,
  );
  assert.match(dual.parts![0]!.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.match(dual.parts![1]!.role!.inject, /^EdenHi3, Edn_1, /);
  // 3. 未知 outfit：明确报错并列出可用服装名供规划器自纠（单人 / 双人均如此）
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", outfit: "不存在的衣服" }, opts),
    (err: unknown) => err instanceof Error && /没有这套服装：不存在的衣服/.test(err.message) && /Miss Pink Elf♪/.test(err.message) && /Golden Courtyard/.test(err.message),
  );
  assert.throws(
    () => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "eden", outfit: "nope", description: "a" }, { description: "b" }] }, opts),
    /没有这套服装：nope.*Golden Diva/,
  );
  // 4. 类型与搭配校验：outfit 非字符串 / 未传 character 单独传 outfit（顶层与双人项）
  assert.throws(() => resolveDrawRequest({ prompt: "1girl", character: "elysia", outfit: 1 } as never, opts), /outfit 必须字符串/);
  assert.throws(() => resolveDrawRequest({ prompt: "1girl", outfit: "ely_one" } as never, opts), /outfit 必须搭配 character/);
  assert.throws(() => validateDrawArgs({ prompt: "1girl", outfit: "ely_one" }, MESSAGES), /outfit 必须搭配 character/);
  assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ outfit: "ely_one", description: "a" }, { description: "b" }] } as never, opts), /outfit 必须搭配 character/);
  assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "elysia", outfit: ["x"], description: "a" }, { description: "b" }] } as never, opts), /outfit 必须字符串/);
  // 空白 outfit 视为不传
  assert.equal(resolveDrawRequest({ prompt: "1girl", character: "elysia", outfit: "  " }, opts).role!.inject, base.role!.inject);
});

test("quality_boost：缺省/false 为 0 质量前缀，true 透传到 backend.buildGraph；非布尔明确报错", () => {
  const opts = { messages: MESSAGES, animaOnly: true, allowRef: false };
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo" }, opts).qualityBoost, false);
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", quality_boost: false }, opts).qualityBoost, false);
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", quality_boost: true }, opts).qualityBoost, true);

  // 透传到 buildGraph：默认图以 V8 尾部质量词收尾、无质量前缀，true 时前置作者质量起手词
  const NO_QUALITY = /masterpiece|best quality|absurdres|chiaroscuro/i;
  const V8_QUALITY_SUFFIX = "masterpiece, best quality, absurdres, score_7";
  const dflt = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo" }, opts));
  const boosted = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo", quality_boost: true }, opts));
  const t = String(dflt.graph["7"]?.inputs.text);
  const bt = String(boosted.graph["7"]?.inputs.text);
  assert.ok(t.startsWith("1girl, solo"), `默认 0 质量前缀：${t}`);
  assert.ok(t.endsWith(V8_QUALITY_SUFFIX), `默认以 V8 尾部质量词收尾：${t}`);
  assert.ok(!NO_QUALITY.test(t.slice(0, -V8_QUALITY_SUFFIX.length)));
  assert.ok(bt.startsWith("masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, 1girl, solo"), bt);

  for (const bad of ["true", 1, null, []]) {
    assert.throws(
      () => validateDrawArgs({ prompt: "1girl, solo", quality_boost: bad } as never, MESSAGES),
      /质量词开关（quality_boost）必须是 true 或 false/,
      `quality_boost=${JSON.stringify(bad)} 应报错`,
    );
    assert.throws(
      () => validateDrawArgs({ prompt: "1girl, solo", quality_boost: bad } as never, {}),
      /draw_quality_boost/,
      "缺文案时回落 key",
    );
  }
});

test("drawer-tool.json 与 draw-llm-tool.json 均登记 quality_boost 布尔属性", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url);
  for (const file of ["drawer-tool.json", "draw-llm-tool.json"]) {
    const schema = JSON.parse(readFileSync(join(root.pathname, "prompt", file), "utf8")) as {
      parameters?: { properties?: Record<string, { type?: string; description?: string }> };
    };
    const prop = schema.parameters?.properties?.quality_boost;
    assert.equal(prop?.type, "boolean", `${file} 缺 quality_boost 布尔属性`);
    assert.ok(prop?.description?.includes("添加质量词"), `${file} quality_boost 说明须点明触发词「添加质量词」`);
  }
});
