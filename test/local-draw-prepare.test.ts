import test from "node:test";
import assert from "node:assert/strict";
import { buildDrawGraph, resolveDrawRequest, validateDrawArgs } from "../src/tools/draw/prepare.ts";
import { listCharacters } from "../src/tools/characters.ts";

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
  draw_variant_type: "variant 必须是变体名字符串",
  draw_variant_requires_character: "variant 必须搭配 character",
  draw_clothes_type: "clothes 开关必须是 true 或 false",
  draw_shoes_type: "shoes 开关必须是 true 或 false",
  draw_part_requires_character: "clothes / shoes 必须搭配 character",
  draw_variant: "角色 {{key}} 没有这个变体：{{variant}}；可用变体：{{list}}",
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

test("角色四字段机械注入：默认只注人物（只传 variant 也不穿衣）；variant + clothes 注该套衣服；双人 characters[i] 同样支持；未知 variant 报错并列出可用变体", () => {
  const opts = { messages: MESSAGES, animaOnly: true };
  // 1. 默认只注人物特征（不传 variant / clothes / shoes；只传 variant 也不自动穿衣）
  const base = resolveDrawRequest({ prompt: "1girl, solo", character: "elysia" }, opts);
  assert.equal(base.role!.inject, "ElysiaHi3, elysia (honkai impact), pointy elf ears");
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", clothes: false, shoes: false }, opts).role!.inject, base.role!.inject);
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", variant: "  " }, opts).role!.inject, base.role!.inject, "空白 variant 视为不传");
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", variant: "人之律者" }, opts).role!.inject, base.role!.inject, "只传 variant 不注衣服");
  // 2. variant + clothes：爱莉 · 真我人之律者（中文别名）→ 穿上 Ely_Fiv 整套，不混入 Ely_One 基础段
  const ego = resolveDrawRequest({ prompt: "1girl, solo, sitting on throne", character: "elysia", variant: "人之律者", clothes: true }, opts);
  assert.match(ego.role!.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\) \(honkai impact\)/);
  assert.ok(ego.role!.inject.length > 300, "完整服装触发词应远超旧 300 字符上限");
  assert.doesNotMatch(ego.role!.inject, /Ely_One/);
  // 不含主触发词的分部位段：前置基础 inject
  const cas = resolveDrawRequest({ prompt: "1girl, solo", character: "castorice", clothes: true }, opts);
  assert.ok(cas.role!.inject.startsWith("castorice \\(honkai: star rail\\), black tiara, hair flower, hair ornament, white dress"), cas.role!.inject);
  // 3. 双人：characters[i] 的 variant / clothes / shoes 各自生效
  const dual = resolveDrawRequest(
    {
      prompt: "2girls, holding hands",
      characters: [
        { character: "elysia", variant: "Ely_Fiv", clothes: true, description: "smiling" },
        { character: "eden", variant: "edn_1", description: "singing" },
      ],
    },
    opts,
  );
  assert.match(dual.parts![0]!.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.equal(dual.parts![1]!.role!.inject, "EdenHi3, eden (honkai impact), yellow eyes with white pupils", "只传 variant 的一侧只注人物特征");
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const sec = (title: string) => yuuka.sections.find((s) => s.title === title)!;
  const dualParts = resolveDrawRequest(
    {
      prompt: "2girls",
      characters: [
        { character: "yuuka", variant: "体操服", clothes: true, shoes: true, description: "smiling" },
        { character: "yuuka", clothes: true, description: "standing" },
      ],
    },
    opts,
  );
  assert.equal(dualParts.parts![0]!.role!.inject, `${yuuka.inject}, ${sec("体操服").tags}, ${sec("鞋 / 体操服").tags}`);
  assert.equal(dualParts.parts![1]!.role!.inject, `${yuuka.inject}, ${sec("默认服装").tags}`);
  // 4. 未知 variant：明确报错并列出可用变体名供规划器自纠（单人 / 双人均如此）；清单不含鞋段
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", variant: "不存在的皮肤" }, opts),
    (err: unknown) =>
      err instanceof Error && /没有这个变体：不存在的皮肤/.test(err.message) && /Miss Pink Elf♪/.test(err.message) && /Golden Courtyard/.test(err.message),
  );
  assert.throws(
    () => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "yuuka", variant: "nope", description: "a" }, { description: "b" }] }, opts),
    (err: unknown) => err instanceof Error && /没有这个变体：nope/.test(err.message) && /可用变体：默认服装 · 体操服/.test(err.message) && !/鞋/.test(err.message),
  );
  // 鞋段不能当 variant
  assert.throws(() => resolveDrawRequest({ prompt: "1girl", character: "yuuka", variant: "鞋 / 默认服装" }, opts), /没有这个变体：鞋 \/ 默认服装/);
});

test("clothes / shoes 开关永远正交：只传 variant 不穿衣；variant + clothes 注该套衣服，配 shoes 再注对应鞋；无独立鞋段静默跳过；类型错误 / 缺 character 均报错", () => {
  const opts = { messages: MESSAGES, animaOnly: true };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const sec = (title: string) => yuuka.sections.find((s) => s.title === title)!;
  const inject = (args: Parameters<typeof resolveDrawRequest>[0]) => resolveDrawRequest(args, opts).role!.inject;

  // 1. 只注人物
  const bare = inject({ prompt: "1girl, solo", character: "yuuka" });
  assert.equal(bare, yuuka.inject);
  assert.doesNotMatch(bare, /jacket|boots|sneakers/);
  // 2. 只要原皮衣服（半身 / 赤脚）
  assert.equal(inject({ prompt: "1girl, upper body", character: "yuuka", clothes: true }), `${yuuka.inject}, ${sec("默认服装").tags}`);
  // 3. 只要原皮鞋
  assert.equal(inject({ prompt: "1girl, feet", character: "yuuka", shoes: true }), `${yuuka.inject}, ${sec("鞋 / 默认服装").tags}`);
  // 4. 原皮全身：人物特征 + 默认服装 + 鞋 / 默认服装（顺序固定：衣服 → 鞋）
  const full = inject({ prompt: "1girl, full body", character: "yuuka", clothes: true, shoes: true });
  assert.equal(full, `${yuuka.inject}, ${sec("默认服装").tags}, ${sec("鞋 / 默认服装").tags}`);
  assert.ok(full.endsWith("black ankle boots"), full);
  // 5. 变体只选定皮肤：只传 variant（或 clothes: false）不注衣服；variant + clothes 注该套衣服；再加 shoes 自动匹配「鞋 / <变体>」
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "体操服" }), yuuka.inject);
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "体操服", clothes: false }), yuuka.inject);
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "体操服", clothes: true }), `${yuuka.inject}, ${sec("体操服").tags}`);
  const gym = inject({ prompt: "1girl", character: "yuuka", variant: "体操服", clothes: true, shoes: true });
  assert.equal(gym, `${yuuka.inject}, ${sec("体操服").tags}, ${sec("鞋 / 体操服").tags}`);
  assert.ok(gym.endsWith("blue sneakers"), gym);
  // variant + shoes: true（不传 clothes）只注人物 + 该变体的鞋
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "体操服", shoes: true }), `${yuuka.inject}, ${sec("鞋 / 体操服").tags}`);
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "体操服", clothes: false, shoes: true }), `${yuuka.inject}, ${sec("鞋 / 体操服").tags}`);
  // 6. 没有独立鞋段的变体 / 角色：shoes: true 静默跳过、不报错，也不乱配别的鞋
  assert.equal(inject({ prompt: "1girl", character: "yuuka", variant: "泳装", clothes: true, shoes: true }), `${yuuka.inject}, ${sec("C108 泳装").tags}`);
  assert.equal(inject({ prompt: "1girl", character: "elysia", variant: "人之律者", clothes: true, shoes: true }), egoInject());
  assert.equal(inject({ prompt: "1girl", character: "elysia", clothes: true, shoes: true }), inject({ prompt: "1girl", character: "elysia", clothes: true }));
  // 7. 类型校验：variant 非字符串、clothes / shoes 非布尔（顶层与双人项一致）
  assert.throws(() => resolveDrawRequest({ prompt: "1girl", character: "yuuka", variant: ["体操服"] } as never, opts), /variant 必须是变体名字符串/);
  assert.throws(() => validateDrawArgs({ prompt: "1girl", character: "yuuka", variant: 1 }, MESSAGES), /variant 必须是变体名字符串/);
  for (const bad of ["true", 1, null, [], {}]) {
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", character: "yuuka", clothes: bad } as never, opts), /clothes 开关必须是 true 或 false/, JSON.stringify(bad));
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", character: "yuuka", shoes: bad } as never, opts), /shoes 开关必须是 true 或 false/, JSON.stringify(bad));
    assert.throws(() => validateDrawArgs({ prompt: "1girl", character: "yuuka", clothes: bad }, MESSAGES), /clothes 开关必须是 true 或 false/, JSON.stringify(bad));
    assert.throws(() => validateDrawArgs({ prompt: "1girl", character: "yuuka", shoes: bad }, MESSAGES), /shoes 开关必须是 true 或 false/, JSON.stringify(bad));
    assert.throws(
      () => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "yuuka", clothes: bad, description: "a" }, { description: "b" }] } as never, opts),
      /clothes 开关必须是 true 或 false/,
      JSON.stringify(bad),
    );
    assert.throws(
      () => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "yuuka", shoes: bad, description: "a" }, { description: "b" }] } as never, opts),
      /shoes 开关必须是 true 或 false/,
      JSON.stringify(bad),
    );
  }
  assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ character: "yuuka", variant: true, description: "a" }, { description: "b" }] } as never, opts), /variant 必须是变体名字符串/);
  // 8. 搭配校验：未传 character 却单独传 variant / clothes / shoes（顶层与双人项一致）；空白 variant 不算传
  assert.throws(() => resolveDrawRequest({ prompt: "1girl", variant: "体操服" } as never, opts), /variant 必须搭配 character/);
  assert.throws(() => validateDrawArgs({ prompt: "1girl", variant: "体操服" }, MESSAGES), /variant 必须搭配 character/);
  assert.equal(validateDrawArgs({ prompt: "1girl", variant: "  " }, MESSAGES).positive, "1girl", "空白 variant 等同未传，不要求 character");
  for (const flag of ["clothes", "shoes"] as const) {
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", [flag]: true } as never, opts), /clothes \/ shoes 必须搭配 character/);
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", [flag]: false } as never, opts), /clothes \/ shoes 必须搭配 character/, "显式 false 也要求搭配 character");
    assert.throws(() => validateDrawArgs({ prompt: "1girl", [flag]: true }, MESSAGES), /clothes \/ shoes 必须搭配 character/);
    assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ [flag]: true, description: "a" }, { description: "b" }] } as never, opts), /clothes \/ shoes 必须搭配 character/);
  }
  assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ variant: "体操服", description: "a" }, { description: "b" }] } as never, opts), /variant 必须搭配 character/);
});

/** 爱莉「人之律者」整套皮肤的注入串（主触发词起手，不重复拼 entry.inject），供上方用例对照。 */
function egoInject(): string {
  const elysia = listCharacters("honkai3rd").find((e) => e.key === "elysia")!;
  return elysia.sections.find((s) => s.title === "Herrscher of Human: Ego")!.tags.replace(/,\s*$/, "");
}

test("V8 默认无头部锚点、末尾追加二次元锚点与质量词", () => {
  const opts = { messages: MESSAGES, animaOnly: true, allowRef: false };
  const V8_TAIL = ", anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7";
  const t = String(buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo" }, opts)).graph["7"]?.inputs.text);
  assert.equal(t, `1girl, solo${V8_TAIL}`, `无头部锚点、末尾追加默认二次元与质量词：${t}`);
});
