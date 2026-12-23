import test from "node:test";
import assert from "node:assert/strict";
import {
  DESCRIPTION_SEPARATOR_BACKEND_IDS,
  assembleDrawPrompt,
  buildDrawGraph,
  resolveDescriptionSlots,
  resolveDrawRequest,
  tagOnlyDescriptionError,
  usesDescriptionSeparator,
  validateDrawArgs,
} from "../src/tools/draw/prepare.ts";
import { listCharacters } from "../src/tools/characters.ts";
import { resolveDrawModel } from "../src/tools/draw/models.ts";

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
  draw_description_type: "description 必须是字符串",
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

  // 9:19.5（手机竖屏壁纸）合法透传：Anima 与 Krea 2 均认，宽高取各自比例表
  for (const [model, expectedW, expectedH] of [
    [undefined, 944, 2048],
    ["oneObsessionAnima_v30", 816, 1760],
    ["Krea 2 Anime-tuned", 896, 1936],
  ] as const) {
    const portrait = resolveDrawRequest(
      { prompt: "1girl, solo, phone wallpaper", ratio: "9:19.5", ...(model ? { model } : {}) },
      { messages: MESSAGES, animaOnly: model !== "Krea 2 Anime-tuned", allowRef: false },
    );
    assert.equal(portrait.width, expectedW, model ?? "anima");
    assert.equal(portrait.height, expectedH, model ?? "anima");
  }
  assert.throws(
    () => resolveDrawRequest({ prompt: "1girl", ratio: "21:9" }, { messages: MESSAGES, animaOnly: true, allowRef: false }),
    /比例不合法/,
    "21:9 横屏不在枚举内",
  );

  const multi = resolveDrawRequest(
    {
      prompt: "2girls, holding hands, wide quiet street",
      model: "DeltaMix 3.8B V8",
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

test("角色三字段机械注入：默认只注人物；clothes / shoes 正交控制衣服与鞋；双人 characters[i] 各自生效", () => {
  const opts = { messages: MESSAGES, animaOnly: true };
  const elysia = listCharacters("honkai3rd").find((e) => e.key === "elysia")!;
  // 1. 默认只注人物特征
  const base = resolveDrawRequest({ prompt: "1girl, solo", character: "elysia" }, opts);
  assert.equal(base.role!.inject, elysia.inject);
  assert.equal(resolveDrawRequest({ prompt: "1girl, solo", character: "elysia", clothes: false, shoes: false }, opts).role!.inject, base.role!.inject);
  // 2. 独立皮肤 key：爱莉 · 真我人之律者 → 穿上 Ely_Fiv 整套，不混入 Ely_One
  const ego = resolveDrawRequest({ prompt: "1girl, solo, sitting on throne", character: "elysia_herrscher_of_human", clothes: true }, opts);
  assert.match(ego.role!.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\) \(honkai impact\)/);
  assert.ok(ego.role!.inject.length > 300, "完整服装触发词应远超旧 300 字符上限");
  assert.doesNotMatch(ego.role!.inject, /Ely_One/);
  // 不含主触发词的分部位段：前置基础 inject
  const cas = resolveDrawRequest({ prompt: "1girl, solo", character: "castorice", clothes: true }, opts);
  assert.ok(cas.role!.inject.startsWith("castorice \\(honkai: star rail\\), black tiara, hair flower, hair ornament, white dress"), cas.role!.inject);
  // 3. 双人：characters[i] 的 character / clothes / shoes 各自生效
  const eden = listCharacters("honkai3rd").find((e) => e.key === "eden")!;
  const dual = resolveDrawRequest(
    {
      prompt: "2girls, holding hands",
      model: "DeltaMix 3.8B V8",
      characters: [
        { character: "elysia_herrscher_of_human", clothes: true, description: "smiling" },
        { character: "eden", description: "singing" },
      ],
    },
    opts,
  );
  assert.match(dual.parts![0]!.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.equal(dual.parts![1]!.role!.inject, eden.inject);
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const yuukaGym = listCharacters("bluearchive").find((e) => e.key === "yuuka_gym")!;
  const sec = (entry: typeof yuuka, title: string) => entry.sections.find((s) => s.title === title)!;
  const dualParts = resolveDrawRequest(
    {
      prompt: "2girls",
      model: "DeltaMix 3.8B V8",
      characters: [
        { character: "yuuka_gym", clothes: true, shoes: true, description: "smiling" },
        { character: "yuuka", clothes: true, description: "standing" },
      ],
    },
    opts,
  );
  assert.equal(dualParts.parts![0]!.role!.inject, `${yuukaGym.inject}, ${sec(yuukaGym, "默认服装").tags}, ${sec(yuukaGym, "鞋 / 默认服装").tags}`);
  assert.equal(dualParts.parts![1]!.role!.inject, `${yuuka.inject}, ${sec(yuuka, "默认服装").tags}`);
});

test("clothes / shoes 开关永远正交；无独立鞋段静默跳过；类型错误 / 缺 character 均报错", () => {
  const opts = { messages: MESSAGES, animaOnly: true };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const yuukaGym = listCharacters("bluearchive").find((e) => e.key === "yuuka_gym")!;
  const yuukaSwim = listCharacters("bluearchive").find((e) => e.key === "yuuka_swimsuit")!;
  const sec = (entry: typeof yuuka, title: string) => entry.sections.find((s) => s.title === title)!;
  const inject = (args: Parameters<typeof resolveDrawRequest>[0]) => resolveDrawRequest(args, opts).role!.inject;

  // 1. 只注人物
  const bare = inject({ prompt: "1girl, solo", character: "yuuka" });
  assert.equal(bare, yuuka.inject);
  assert.doesNotMatch(bare, /jacket|boots|sneakers/);
  // 2. 只要原皮衣服（半身 / 赤脚）
  assert.equal(inject({ prompt: "1girl, upper body", character: "yuuka", clothes: true }), `${yuuka.inject}, ${sec(yuuka, "默认服装").tags}`);
  // 3. 只要原皮鞋
  assert.equal(inject({ prompt: "1girl, feet", character: "yuuka", shoes: true }), `${yuuka.inject}, ${sec(yuuka, "鞋 / 默认服装").tags}`);
  // 4. 原皮全身：人物特征 + 默认服装 + 鞋 / 默认服装（顺序固定：衣服 → 鞋）
  const full = inject({ prompt: "1girl, full body", character: "yuuka", clothes: true, shoes: true });
  assert.equal(full, `${yuuka.inject}, ${sec(yuuka, "默认服装").tags}, ${sec(yuuka, "鞋 / 默认服装").tags}`);
  assert.ok(full.endsWith("black ankle boots"), full);
  // 5. 独立皮肤（优香体操服）：各自独立的衣服与鞋
  const gym = inject({ prompt: "1girl", character: "yuuka_gym", clothes: true, shoes: true });
  assert.equal(gym, `${yuukaGym.inject}, ${sec(yuukaGym, "默认服装").tags}, ${sec(yuukaGym, "鞋 / 默认服装").tags}`);
  assert.ok(gym.endsWith("blue sneakers"), gym);
  assert.equal(inject({ prompt: "1girl", character: "yuuka_gym", shoes: true }), `${yuukaGym.inject}, ${sec(yuukaGym, "鞋 / 默认服装").tags}`);
  // 6. 没有独立鞋段的皮肤：shoes: true 静默跳过、不报错
  assert.equal(inject({ prompt: "1girl", character: "yuuka_swimsuit", clothes: true, shoes: true }), `${yuukaSwim.inject}, ${sec(yuukaSwim, "默认服装").tags}`);
  // 7. 类型校验：clothes / shoes 非布尔（顶层与双人项一致）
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
  // 8. 搭配校验：未传 character 却单独传 clothes / shoes（顶层与双人项一致）
  for (const flag of ["clothes", "shoes"] as const) {
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", [flag]: true } as never, opts), /clothes \/ shoes 必须搭配 character/);
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", [flag]: false } as never, opts), /clothes \/ shoes 必须搭配 character/, "显式 false 也要求搭配 character");
    assert.throws(() => validateDrawArgs({ prompt: "1girl", [flag]: true }, MESSAGES), /clothes \/ shoes 必须搭配 character/);
    assert.throws(() => resolveDrawRequest({ prompt: "2girls", characters: [{ [flag]: true, description: "a" }, { description: "b" }] } as never, opts), /clothes \/ shoes 必须搭配 character/);
  }
});

test("V8 默认无头部锚点、末尾追加二次元锚点与质量词", () => {
  const opts = { messages: MESSAGES, animaOnly: true, allowRef: false };
  const V8_TAIL = ", anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7";
  const t = String(buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo", model: "DeltaMix 3.8B V8" }, opts)).graph["7"]?.inputs.text);
  assert.equal(t, `1girl, solo${V8_TAIL}`, `无头部锚点、末尾追加默认二次元与质量词：${t}`);
});

test("description 槽校验：非字符串拒绝（draw_description_type）、null / 空白视为未传、trim 后回填、超长复用 draw_prompt；纯 tag 底模拒收 description", () => {
  const opts = { messages: MESSAGES, animaOnly: true, allowRef: false };
  // 形态：trim 回填；空白 / null / 未传 → undefined
  assert.equal(validateDrawArgs({ prompt: "1girl", description: "  On a sunlit beach.  " }, MESSAGES).description, "On a sunlit beach.");
  assert.equal(validateDrawArgs({ prompt: "1girl", description: "   " }, MESSAGES).description, undefined);
  assert.equal(validateDrawArgs({ prompt: "1girl", description: null }, MESSAGES).description, undefined, "null 视为未传（OpenAI 兼容模型常把没填吐成 null）");
  assert.equal(validateDrawArgs({ prompt: "1girl" }, MESSAGES).description, undefined);
  for (const bad of [123, true, [], {}, ["a"]]) {
    assert.throws(() => validateDrawArgs({ prompt: "1girl", description: bad } as never, MESSAGES), /description 必须是字符串/, JSON.stringify(bad));
    assert.throws(() => resolveDrawRequest({ prompt: "1girl", description: bad } as never, opts), /description 必须是字符串/, JSON.stringify(bad));
  }
  // 长度：缺省 2000（/draw 路径不传 maxPromptLength）；传了 maxPromptLength 则与之同限；超长复用 draw_prompt 文案
  assert.throws(() => validateDrawArgs({ prompt: "1girl", description: `A${"b".repeat(2000)}` }, MESSAGES), /prompt 不合法/);
  assert.doesNotThrow(() => validateDrawArgs({ prompt: "1girl", description: "a".repeat(2000) }, MESSAGES));
  assert.throws(() => validateDrawArgs({ prompt: "1girl", description: "a".repeat(501) }, MESSAGES, { maxPromptLength: 500 }), /prompt 不合法/);
  assert.doesNotThrow(() => validateDrawArgs({ prompt: "1girl", description: "a".repeat(500) }, MESSAGES, { maxPromptLength: 500 }));
  // 纯 tag 底模（oneObsessionAnima_v30）：description 非空直接拒（英文自纠），即使 prompt 本身是纯 tag；空白放行
  const expected = tagOnlyDescriptionError("anima2b-v30").message;
  assert.match(expected, /^Model "oneObsessionAnima_v30" only accepts pure comma-separated Danbooru tags\. Omit "description" and put only concise Danbooru tags in "prompt"\.$/);
  assert.throws(() => resolveDrawRequest({ prompt: "1girl, solo, smile", description: "On a sunlit beach.", model: "oneObsessionAnima_v30" }, opts), (e: unknown) => e instanceof Error && e.message === expected);
  // 宿主 drawBackend 指到纯 tag 底模、LLM 未传 model 时同样拒
  assert.throws(() => resolveDrawRequest({ prompt: "1girl, solo", description: "On a sunlit beach." }, { ...opts, drawBackend: () => "anima2b-v30" }), /Omit "description"/);
  assert.doesNotThrow(() => resolveDrawRequest({ prompt: "1girl, solo", description: "   " }, { ...opts, drawBackend: () => "anima2b-v30" }));
  assert.equal(tagOnlyDescriptionError().message, 'This model only accepts pure comma-separated Danbooru tags. Omit "description" and put only concise Danbooru tags in "prompt".');
  assert.ok(tagOnlyDescriptionError("unknown-backend").message.startsWith('Model "unknown-backend" only accepts'));
});

test("双槽机械拼接：非 Q35 自然语言底模把 description 以 `. ` 并入 prompt（V8 节点 7 / 25 与 Wan 双轨 V8 精修段）；无 description 时 prompt 100% 原样；RS 双人不被破坏", () => {
  const opts = { messages: MESSAGES, animaOnly: true, allowRef: false };
  const V8_TAIL = ", anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7";
  // V8 尾部锚点由 joinPromptSegments 衔接：正文以句号收尾时用空格（不产生 `.,`），否则用 `, `
  const V8_TAIL_AFTER_PERIOD = ` ${V8_TAIL.slice(2)}`;
  // DeltaMix 3.8B V8（anima3.8b）：tag 区末尾标点清掉、description 误写的前缀去重后以 `. ` 衔接
  const v8 = resolveDrawRequest({ prompt: "1girl, solo, beach.,", description: "Description: On a sunlit beach.", model: "DeltaMix 3.8B V8" }, opts);
  assert.equal(v8.positive, "1girl, solo, beach.,", "resolved.positive 仍是模型原话，拼接只发生在 buildDrawGraph");
  assert.equal(v8.description, "Description: On a sunlit beach.");
  const v8Graph = buildDrawGraph(v8).graph;
  assert.equal(v8Graph["7"]!.inputs.text, `1girl, solo, beach. On a sunlit beach.${V8_TAIL_AFTER_PERIOD}`);
  assert.equal(v8Graph["25"]!.inputs.text, v8Graph["7"]!.inputs.text);
  // 无 description：prompt 原样（句号 / 逗号一个不动）
  const plain = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach. On a sunlit beach.", model: "DeltaMix 3.8B V8" }, opts)).graph;
  assert.equal(plain["7"]!.inputs.text, `1girl, solo, beach. On a sunlit beach.${V8_TAIL_AFTER_PERIOD}`);
  // description 不以句号收尾时与 V8 尾部锚点照常用 `, ` 衔接
  const undotted = buildDrawGraph(resolveDrawRequest({ prompt: "1girl, solo, beach", description: "Waves roll in", model: "DeltaMix 3.8B V8" }, opts)).graph;
  assert.equal(undotted["7"]!.inputs.text, `1girl, solo, beach. Waves roll in${V8_TAIL}`);
  // 其余自然语言底模同样 `. `（2.9B / krea2 / 2B e25 等），只有 Q35 走 `, Description: `
  for (const model of ["Anima DeltaMix 2.9B V8", "Krea 2 Anime-tuned", "Anima-Aesthetic v30e25", "Glossline_Anima_3.8B"]) {
    assert.equal(assembleDrawPrompt(resolveDrawModel(model)!.backendId, "1girl, solo, beach", "Waves roll in."), "1girl, solo, beach. Waves roll in.", model);
  }
  // Wan 双轨主底模（anima3.8b-wan）：description 只进 V8 精修段（节点 25 / 7），Wan 2.7 打底 layout_prompt 原样
  const wan = buildDrawGraph(
    resolveDrawRequest(
      { prompt: "1girl, solo, beach", layout_prompt: "A girl on a sunlit beach", description: "Waves roll in.", model: "Wan + DeltaMix 3.8B V8" },
      { ...opts, animaOnly: false },
    ),
  ).graph;
  assert.ok(String(wan["25"]!.inputs.text).startsWith("1girl, solo, beach. Waves roll in."), String(wan["25"]!.inputs.text));
  assert.equal(wan["7"]!.inputs.text, wan["25"]!.inputs.text);
  assert.equal(
    wan["50"]!.inputs.prompt,
    "A girl on a sunlit beach, flat cel-shaded anime illustration, clean outlines, no text, no calligraphy, no watermark",
    "Wan 2.7 打底词不吃 description",
  );
  // RS 双人 + description：并入公共 prompt，双人模式原样保留（Q35 不支持双人，到不了这里）
  const multi = resolveDrawRequest(
    {
      prompt: "2girls, holding hands",
      description: "Two girls walk hand in hand.",
      model: "DeltaMix 3.8B V8",
      layout: "left_right",
      characters: [{ description: "white sweater" }, { description: "black jacket" }],
    },
    opts,
  );
  assert.equal(multi.mode, "multi");
  assert.equal(multi.parts?.length, 2);
  assert.equal(multi.description, "Two girls walk hand in hand.");
  assert.ok(Object.keys(buildDrawGraph(multi).graph).length > 5);
});

test("assembleDrawPrompt / resolveDescriptionSlots 纯函数：Q35 `, Description: ` + 单字段兜底；其它底模 `. `；无 description 原样；纯 tag 底模抛英文自纠错", () => {
  // Q35：显式 description / 误写前缀 / 单字段兜底 / 纯 tag / 小数省略号 / 已含 Description:
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, beach", "On a sunlit beach."), "1girl, solo, beach, Description: On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, beach.,", "Description: On a sunlit beach."), "1girl, solo, beach, Description: On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, beach. On a sunlit beach."), "1girl, solo, beach, Description: On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, beach"), "1girl, solo, beach");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, 1.5, beach..."), "1girl, solo, 1.5, beach...");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "1girl, solo, beach, Description: On a sunlit beach."), "1girl, solo, beach, Description: On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b-q35", "  1girl, solo, beach  "), "1girl, solo, beach");
  // 其它自然语言底模：`. ` 衔接；无 description 原样返回（连首尾空白都不动）；空白 description 等同没传
  assert.equal(assembleDrawPrompt("anima3.8b", "1girl, solo, beach", "On a sunlit beach."), "1girl, solo, beach. On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b", "1girl, solo, beach.,", "description : On a sunlit beach."), "1girl, solo, beach. On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima3.8b", " 1girl, solo, beach. On a sunlit beach. ", undefined), " 1girl, solo, beach. On a sunlit beach. ");
  assert.equal(assembleDrawPrompt("anima3.8b", "1girl, solo, beach", "   "), "1girl, solo, beach");
  assert.equal(assembleDrawPrompt("anima3.8b-wan", "1girl, solo, beach", "On a sunlit beach."), "1girl, solo, beach. On a sunlit beach.");
  assert.equal(assembleDrawPrompt("anima2b-v30e25", "1girl, solo, beach", "On a sunlit beach."), "1girl, solo, beach. On a sunlit beach.");
  // 纯 tag 底模：传了 description 抛自纠错；没传则原样
  assert.throws(
    () => assembleDrawPrompt("anima2b-v30", "1girl, solo", "On a sunlit beach."),
    /Model "oneObsessionAnima_v30" only accepts pure comma-separated Danbooru tags\. Omit "description"/,
  );
  assert.equal(assembleDrawPrompt("anima2b-v30", "1girl, solo"), "1girl, solo");
  // resolveDescriptionSlots：显式优先；兜底只拆首个句号；无边界 / 已含 Description: / 空白 description 保持单槽
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach", "On a sunlit beach."), { tags: "1girl, solo, beach", description: "On a sunlit beach." });
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach", "Description: On a sunlit beach."), { tags: "1girl, solo, beach", description: "On a sunlit beach." });
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach. On a sunlit beach. Waves roll in."), { tags: "1girl, solo, beach", description: "On a sunlit beach. Waves roll in." });
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach"), { tags: "1girl, solo, beach" });
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach", "   "), { tags: "1girl, solo, beach" });
  assert.deepEqual(resolveDescriptionSlots("1girl, solo, beach, Description: On a sunlit beach."), { tags: "1girl, solo, beach, Description: On a sunlit beach." });
  // 登记：唯一分隔底模
  assert.deepEqual([...DESCRIPTION_SEPARATOR_BACKEND_IDS], ["anima3.8b-q35"]);
  assert.equal(usesDescriptionSeparator("anima3.8b-q35"), true);
  assert.equal(usesDescriptionSeparator("anima3.8b"), false);
});
