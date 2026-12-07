/**
 * 角色与风格词表多底模 LoRA 解析测试（Spec §3.3 / Plan Task 1）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  CHARACTERS,
  defaultClothesSection,
  findShoeSection,
  findVariantSection,
  isFootwearSection,
  listCharacters,
  loraBook,
  outfitNames,
  outfitSections,
  resolveCharacter,
  resolveCharacterParts,
  resolveStyle,
  sectionInject,
  sectionsInject,
  styleBook,
  normalizeLoraFamily,
  parseCharacterEntry,
  resolveEntryLora,
  variantNames,
} from "../src/tools/characters.ts";

function validRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "test_char",
    group: "aigirls",
    name: "测试角色",
    lora: "test_legacy.safetensors",
    inject: "test_char, silver hair",
    weight: 1.0,
    base: "Anima",
    source: "",
    match: ["test_char"],
    sections: [{ title: "基础外观", tags: "test_char, silver hair" }],
    ...overrides,
  };
}

test("既有词表导出与旧签名零回归", () => {
  assert.ok(CHARACTERS.length > 0);
  const claude = loraBook("claude");
  assert.ok(claude);
  assert.equal(claude.file, "claude_girl_anima_lora_clean.safetensors");
  assert.equal(claude.weight, 0.8);
  assert.ok(claude.inject.includes("claude_girl"));

  const hsr = styleBook("hsr");
  assert.ok(hsr);
  assert.equal(hsr.file, "HSR Anima.safetensors");
  assert.equal(hsr.weight, 0.7);

  assert.equal(loraBook("hsr"), undefined);
  assert.equal(styleBook("claude"), undefined);
});

test("normalizeLoraFamily 做 trim 与 lower-case 归一化", () => {
  assert.equal(normalizeLoraFamily("Anima"), "anima");
  assert.equal(normalizeLoraFamily("  SDXL  "), "sdxl");
  assert.equal(normalizeLoraFamily("Anima "), "anima");
  assert.equal(normalizeLoraFamily(""), "");
});

test("byKey 归一化同样作用于 resolveCharacter 与 resolveStyle", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const exact = resolveCharacter("the_herta", target);
  const normalized = resolveCharacter("  The-Herta ", target);
  const fullwidth = resolveCharacter("ｔｈｅ_ｈｅｒｔａ", target);
  assert.ok(exact);
  assert.deepEqual(normalized, exact);
  assert.deepEqual(fullwidth, exact);

  const styleExact = resolveStyle("hsr", target);
  const styleNorm = resolveStyle(" HSR ", target);
  assert.ok(styleExact);
  assert.deepEqual(styleNorm, styleExact);
});

test("同族多后端共享 anima LoRA（Review Focus #2）", () => {
  const from38 = resolveCharacter("claude", { backendId: "anima3.8b", loraFamily: "anima" });
  const from2b = resolveCharacter("claude", { backendId: "anima2b", loraFamily: "anima" });
  assert.ok(from38?.lora);
  assert.equal(from38.lora.file, "claude_girl_anima_lora_clean.safetensors");
  assert.equal(from38.lora.weight, 0.8);
  assert.deepEqual(from2b, from38);

  const style2b = resolveStyle("hsr", { backendId: "anima2b", loraFamily: "anima" });
  assert.deepEqual(style2b, { lora: { file: "HSR Anima.safetensors", weight: 0.7 } });
});

test("跨族角色自动降级纯 tag、画风返回无 lora、跨组与未知 key 返回 undefined", () => {
  const sdxlTarget = { backendId: "sdxl", loraFamily: "sdxl" };
  const claudeSdxl = resolveCharacter("claude", sdxlTarget);
  assert.ok(claudeSdxl);
  assert.equal(claudeSdxl.inject, loraBook("claude")?.inject);
  assert.equal(claudeSdxl.lora, undefined);

  const hsrSdxl = resolveStyle("hsr", sdxlTarget);
  assert.ok(hsrSdxl);
  assert.equal(hsrSdxl.lora, undefined);

  assert.equal(resolveCharacter("hsr", sdxlTarget), undefined);
  assert.equal(resolveStyle("claude", sdxlTarget), undefined);
  assert.equal(resolveCharacter("unknown_key_xyz", sdxlTarget), undefined);
  assert.equal(resolveStyle("unknown_key_xyz", sdxlTarget), undefined);
});

test("LoRA 解析优先级：backendId > loraFamily > legacy base", () => {
  const entry = parseCharacterEntry(
    validRaw({
      loras: {
        anima: { file: "char_anima.safetensors" },
        "anima2.9b": { file: "char_anima29b.safetensors", weight: 0.9 },
        sdxl: { file: "char_sdxl.safetensors", weight: 0.85 },
      },
    }),
    "test[0]",
  );

  // 1. 命中精确 backendId（覆盖 loraFamily）
  assert.deepEqual(
    resolveEntryLora(entry, { backendId: "anima2.9b", loraFamily: "anima" }),
    { file: "char_anima29b.safetensors", weight: 0.9 },
  );

  // 2. 未命中 backendId → 回落 loraFamily，且缺省 weight 沿用条目 weight (1.0)
  assert.deepEqual(
    resolveEntryLora(entry, { backendId: "anima2b", loraFamily: "anima" }),
    { file: "char_anima.safetensors", weight: 1.0 },
  );

  // 3. 命中 sdxl 族
  assert.deepEqual(
    resolveEntryLora(entry, { backendId: "sdxl", loraFamily: "sdxl" }),
    { file: "char_sdxl.safetensors", weight: 0.85 },
  );

  // 4. 未声明的族且不匹配 legacy base → undefined
  assert.equal(
    resolveEntryLora(entry, { backendId: "krea", loraFamily: "krea" }),
    undefined,
  );

  // 5. loras 仅含 sdxl 时，anima 仍回退到 legacy base ("Anima")
  const partial = parseCharacterEntry(
    validRaw({
      weight: 0.8,
      loras: {
        sdxl: { file: "only_sdxl.safetensors", weight: 0.75 },
      },
    }),
    "test[1]",
  );
  assert.deepEqual(
    resolveEntryLora(partial, { backendId: "anima3.8b", loraFamily: "anima" }),
    { file: "test_legacy.safetensors", weight: 0.8 },
  );

  // 6. SDXL 子系列 base（如 Illustrious）不靠字面匹配 sdxl，需通过 loras 显式声明
  const illustrious = parseCharacterEntry(
    validRaw({
      base: "Illustrious",
      loras: {
        sdxl: { file: "via_loras_sdxl.safetensors", weight: 0.85 },
      },
    }),
    "test[2]",
  );
  assert.deepEqual(
    resolveEntryLora(illustrious, { backendId: "sdxl", loraFamily: "sdxl" }),
    { file: "via_loras_sdxl.safetensors", weight: 0.85 },
  );
  assert.equal(
    resolveEntryLora(illustrious, { backendId: "anima3.8b", loraFamily: "anima" }),
    undefined,
  );
});

test("parseCharacterEntry 对 loras 的合法边界与非法输入校验", () => {
  // 边界合法权重（0.4 与 1.1）与合法键名（含点号/横杠/下划线）
  const ok = parseCharacterEntry(
    validRaw({
      loras: {
        "anima2.9b": { file: "a_b-1 (v2).safetensors", weight: 0.4 },
        "sdxl_1-0": { file: "SDXL Model@1.safetensors", weight: 1.1 },
      },
    }),
    "ok[0]",
  );
  assert.equal(ok.loras?.["anima2.9b"]?.weight, 0.4);
  assert.equal(ok.loras?.["sdxl_1-0"]?.weight, 1.1);

  const badLorasCases: unknown[] = [
    null,
    [],
    "anima",
    123,
    {},
    { "": { file: "a.safetensors" } },
    { "-bad": { file: "a.safetensors" } },
    { ".hidden": { file: "a.safetensors" } },
    { Anima: { file: "a.safetensors" } },
    { "a/b": { file: "a.safetensors" } },
    { anima: null },
    { anima: [] },
    { anima: "a.safetensors" },
    { anima: { file: "" } },
    { anima: { file: 123 } },
    { anima: { file: "a.ckpt" } },
    { anima: { file: ".safetensors" } },
    { anima: { file: "sub/a.safetensors" } },
    { anima: { file: "sub\\a.safetensors" } },
    { anima: { file: "../a.safetensors" } },
    { anima: { file: "a.safetensors", weight: 0.39 } },
    { anima: { file: "a.safetensors", weight: 1.11 } },
    { anima: { file: "a.safetensors", weight: Number.NaN } },
    { anima: { file: "a.safetensors", weight: Number.POSITIVE_INFINITY } },
    { anima: { file: "a.safetensors", weight: "1.0" } },
  ];

  for (const loras of badLorasCases) {
    assert.throws(
      () => parseCharacterEntry(validRaw({ loras }), "bad[0]"),
      /characters\.json:/,
      `应当拒绝非法 loras: ${JSON.stringify(loras)}`,
    );
  }
});

test("碧蓝档案、明日方舟与绝区零词表加载正常，且人物特征、服饰与鞋三块严格分离", () => {
  const ba = listCharacters("bluearchive");
  const ak = listCharacters("arknights");
  const zzz = listCharacters("zzz");
  assert.equal(ba.length, 23);
  assert.equal(ak.length, 29);
  assert.equal(zzz.length, 41);

  const zzzStyle = styleBook("zzz_style");
  assert.equal(zzzStyle?.file, "zzz_style_anima.safetensors");
  assert.equal(zzzStyle?.weight, 0.8);

  const footwearRe = /\b(shoes?|boots?|heels?|sneakers?|sandals?|slippers?|footwear)\b/i;
  for (const entry of [...ba, ...ak, ...zzz]) {
    assert.doesNotMatch(entry.inject, footwearRe, `${entry.key}.inject 不得混入鞋类词`);
    for (const sec of outfitSections(entry)) {
      assert.equal(isFootwearSection(sec), false, `${entry.key} 的鞋段不应进入 outfitSections`);
      assert.doesNotMatch(sec.tags, footwearRe, `${entry.key}/${sec.title} 服饰段不得混入鞋类词`);
    }
  }

  const hasumi = resolveCharacter("hasumi", { backendId: "anima3.8b", loraFamily: "anima" }, { clothes: true });
  assert.ok(hasumi?.lora);
  assert.doesNotMatch(hasumi.inject, footwearRe);
  const wisadel = resolveCharacter("wisadel", { backendId: "anima3.8b", loraFamily: "anima" }, { variant: "Supernova" });
  assert.ok(wisadel?.lora);
  assert.doesNotMatch(wisadel.inject, footwearRe);
  const evelyn = resolveCharacter("evelyn", { backendId: "anima3.8b", loraFamily: "anima" }, { clothes: true });
  assert.ok(evelyn?.lora);
  assert.doesNotMatch(evelyn.inject, footwearRe);
});

test("resolveCharacterParts 默认只注人物特征：clothes / shoes 永远默认 false，只传 variant（或 clothes: false）也不注衣服和鞋；省略、空白 variant 与非法类型的开关同样只注人物", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const base = resolveCharacter("yuuka", target)!;
  assert.equal(base.inject, yuuka.inject);
  assert.doesNotMatch(base.inject, /jacket|boots|sneakers/);
  // 显式 false 与省略等价
  assert.deepEqual(resolveCharacter("yuuka", target, { clothes: false, shoes: false }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, {}), base);
  // 只传 variant 不自动穿衣：clothes 缺省 / 显式 false 都只注人物特征（variant 仍会被校验，见「未知 variant」用例）
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "体操服" }), base, "只传 variant 不注衣服");
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "泳装", clothes: false }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "体操服", clothes: false, shoes: false }), base);
  // 空白 variant 等同不传
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "  " }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "", shoes: false }), base);
  // 非布尔的 clothes / shoes（LLM 偶发输出）在词表层视为未传，类型校验由 prepare 负责
  assert.deepEqual(resolveCharacter("yuuka", target, { clothes: "true" as never }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, { shoes: 1 as never }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, { variant: "体操服", clothes: "true" as never }), base);
  // 仍然带 LoRA
  const lookup = resolveCharacterParts("yuuka", target);
  assert.equal(lookup.ok, true);
  if (lookup.ok) {
    assert.equal(lookup.entry, yuuka);
    assert.ok(lookup.resolved.lora);
  }
});

test("clothes: true 注默认衣服、shoes: true 注对应鞋、两者同传注人物 + 衣服 + 鞋（顺序固定：衣服段 → 鞋段）", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const sec = (title: string) => yuuka.sections.find((s) => s.title === title)!;
  const trim = (s: string) => s.replace(/,\s*$/, "");

  // 只要衣服：人物特征 + 默认服装，不注鞋
  const only = resolveCharacter("yuuka", target, { clothes: true })!;
  assert.equal(only.inject, `${yuuka.inject}, ${trim(sec("默认服装").tags)}`);
  assert.doesNotMatch(only.inject, /boots|shoes|sneakers/);
  assert.ok(only.lora);
  // 只要鞋：人物特征 + 「鞋 / 默认服装」（无 variant 时按默认服装找鞋）
  assert.equal(resolveCharacter("yuuka", target, { shoes: true })!.inject, `${yuuka.inject}, ${trim(sec("鞋 / 默认服装").tags)}`);
  assert.doesNotMatch(resolveCharacter("yuuka", target, { shoes: true })!.inject, /black jacket|school uniform/i);
  // 衣服 + 鞋：人物特征 + 默认服装 + 鞋 / 默认服装（原皮全身）
  const full = resolveCharacter("yuuka", target, { clothes: true, shoes: true })!;
  assert.equal(full.inject, `${yuuka.inject}, ${trim(sec("默认服装").tags)}, ${trim(sec("鞋 / 默认服装").tags)}`);
  assert.ok(full.inject.endsWith("black ankle boots"), full.inject);
  // sectionsInject 空列表回退 entry.inject；sectionInject 为其单段特例
  assert.equal(sectionsInject(yuuka, []), yuuka.inject);
  assert.equal(sectionInject(yuuka, sec("鞋 / 默认服装")), `${yuuka.inject}, ${trim(sec("鞋 / 默认服装").tags)}`);

  // 独立二套角色：不穿衣服时也自带独立触发词，穿衣服时不重复原皮触发词
  const astraChandelier = listCharacters("zzz").find((e) => e.key === "astra_yao_chandelier")!;
  assert.match(resolveCharacter("astra_yao_chandelier", target)!.inject, /^astra yao \\\(chandelier\\\) \\\(zenless zone zero\\\)/);
  assert.doesNotMatch(resolveCharacter("astra_yao_chandelier", target, { clothes: true })!.inject, /astra yao \\\(zenless zone zero\\\)/);
  // 独立皮肤带鞋段：clothes / shoes 各自正交
  const rio = listCharacters("bluearchive").find((e) => e.key === "rio")!;
  const rioSec = (title: string) => rio.sections.find((s) => s.title === title)!;
  assert.equal(resolveCharacter("rio", target, { clothes: true })!.inject, `${rio.inject}, ${trim(rioSec("默认服装").tags)}`);
  assert.equal(resolveCharacter("rio", target, { shoes: true })!.inject, `${rio.inject}, ${trim(rioSec("鞋 / 默认服装").tags)}`);
  assert.equal(resolveCharacter("rio", target, { clothes: true, shoes: true })!.inject, `${rio.inject}, ${trim(rioSec("默认服装").tags)}, ${trim(rioSec("鞋 / 默认服装").tags)}`);
  // 没有「鞋 / 默认服装」的角色：shoes: true 退到首个鞋段
  const velina = listCharacters("zzz").find((e) => e.key === "velina")!;
  const velinaSec = (title: string) => velina.sections.find((s) => s.title === title)!;
  assert.equal(resolveCharacter("velina", target, { shoes: true })!.inject, `${velina.inject}, ${trim(velinaSec("鞋 / Shade of Leisure").tags)}`);
  assert.equal(resolveCharacter("velina", target, { clothes: true, shoes: true })!.inject, `${velina.inject}, ${trim(velinaSec("默认服装").tags)}, ${trim(velinaSec("鞋 / Shade of Leisure").tags)}`);
  // 不含主触发词的分部位段：前置基础 inject
  const castorice = listCharacters("honkai3rd").find((e) => e.key === "castorice")!;
  assert.equal(resolveCharacter("castorice", target, { clothes: true })!.inject, `${castorice.inject}, ${trim(outfitSections(castorice)[0]!.tags)}`);
});

test("variant 只选定皮肤：variant + clothes: true 才注该套衣服，variant + clothes: true + shoes: true 再配「鞋 / <变体>」；只传 variant + shoes: true 只注该变体的鞋；无独立鞋段静默跳过", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const sec = (title: string) => yuuka.sections.find((s) => s.title === title)!;
  const trim = (s: string) => s.replace(/,\s*$/, "");

  // 只传 variant：不注衣服、不注鞋（只注人物特征）
  assert.equal(resolveCharacter("yuuka", target, { variant: "体操服" })!.inject, yuuka.inject);
  // variant + clothes: true：穿上该套衣服，不注鞋
  const gym = resolveCharacter("yuuka", target, { variant: "体操服", clothes: true })!;
  assert.equal(gym.inject, `${yuuka.inject}, ${trim(sec("体操服").tags)}`);
  assert.doesNotMatch(gym.inject, /sneakers/);
  // variant + clothes: true + shoes: true → 该套衣服 + 「鞋 / 体操服」
  const gymShoes = resolveCharacter("yuuka", target, { variant: "体操服", clothes: true, shoes: true })!;
  assert.equal(gymShoes.inject, `${yuuka.inject}, ${trim(sec("体操服").tags)}, ${trim(sec("鞋 / 体操服").tags)}`);
  assert.ok(gymShoes.inject.endsWith("blue sneakers"), gymShoes.inject);
  // 只传 variant + shoes: true（clothes 缺省 / false）：只注人物 + 该变体的鞋，不注衣服
  assert.equal(resolveCharacter("yuuka", target, { variant: "体操服", shoes: true })!.inject, `${yuuka.inject}, ${trim(sec("鞋 / 体操服").tags)}`);
  assert.equal(resolveCharacter("yuuka", target, { variant: "体操服", clothes: false, shoes: true })!.inject, `${yuuka.inject}, ${trim(sec("鞋 / 体操服").tags)}`);
  // 变体名 / 别名 / 大小写 / 首尾空白不敏感
  for (const name of ["泳装", "C108 泳装", "c108 swimsuit", "比基尼", " idol ", "舰长服", "utnapishtim operator"]) {
    const hit = resolveCharacter("yuuka", target, { variant: name, clothes: true });
    assert.ok(hit, `优香 variant「${name}」应命中`);
    assert.notEqual(hit.inject, yuuka.inject);
    assert.doesNotMatch(hit.inject, /blue track jacket/, `「${name}」不应混入别的变体`);
  }
  assert.equal(resolveCharacter("yuuka", target, { variant: "泳装", clothes: true })!.inject, `${yuuka.inject}, ${trim(sec("C108 泳装").tags)}`);
  // 没有独立鞋段的变体：shoes: true 静默跳过、不报错，也不乱配默认鞋
  assert.equal(resolveCharacter("yuuka", target, { variant: "泳装", clothes: true, shoes: true })!.inject, `${yuuka.inject}, ${trim(sec("C108 泳装").tags)}`);
  assert.equal(resolveCharacter("yuuka", target, { variant: "泳装", shoes: true })!.inject, yuuka.inject);
  const hasumi = listCharacters("bluearchive").find((e) => e.key === "hasumi")!;
  const hasumiSwim = resolveCharacter("hasumi", target, { variant: "泳装", clothes: true, shoes: true })!;
  assert.equal(hasumiSwim.inject, `${hasumi.inject}, ${trim(hasumi.sections.find((s) => s.title === "泳装")!.tags)}`);
  // 崩坏 3：首段以主触发词起手 → 以该段起手、不重复拼 entry.inject；没有鞋段，shoes: true 静默跳过
  const elysia = listCharacters("honkai3rd").find((e) => e.key === "elysia")!;
  const eSec = (title: string) => elysia.sections.find((s) => s.title === title)!;
  const ego = resolveCharacter("elysia", target, { variant: "人之律者", clothes: true, shoes: true })!;
  assert.match(ego.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\) \(honkai impact\)/);
  assert.ok(ego.lora);
  assert.ok(ego.inject.length > 300, "完整服装触发词应远超旧 300 字符上限");
  assert.doesNotMatch(ego.inject, /Ely_One|elysia \(honkai impact\), pointy elf ears$/);
  assert.deepEqual(resolveCharacter("elysia", target, { variant: "Herrscher of Human: Ego", clothes: true }), ego);
  assert.equal(resolveCharacter("elysia", target, { variant: "人之律者" })!.inject, elysia.inject, "只传 variant 只注人物特征");
  assert.equal(resolveCharacter("elysia", target, { variant: "人之律者", shoes: true })!.inject, elysia.inject, "崩坏 3 没有鞋段，variant + shoes 也只注人物特征");
  for (const name of ["Ely_Fiv", "ely_fiv ", "HERRSCHER OF HUMAN", "miss pink elf", "Miss Pink Elf♪", "夏日泳装", "Golden Courtyard", "黄金庭院", "ely_svt"]) {
    const hit = resolveCharacter("elysia", target, { variant: name, clothes: true });
    assert.ok(hit, `爱莉 variant「${name}」应命中`);
    assert.notEqual(hit.inject, resolveCharacter("elysia", target)!.inject);
  }
  assert.match(resolveCharacter("elysia", target, { variant: "Miss Pink Elf♪", clothes: true })!.inject, /^ElysiaHi3, Ely_One, /);
  assert.match(resolveCharacter("elysia", target, { variant: "黄金庭院", clothes: true })!.inject, /Ely_Svt/);
  // 没有「默认服装」段的角色：clothes: true（无 variant）落到第一套变体
  assert.equal(resolveCharacter("elysia", target, { clothes: true })!.inject, trim(eSec("Miss Pink Elf♪").tags));
  const eden = listCharacters("honkai3rd").find((e) => e.key === "eden")!;
  assert.match(resolveCharacter("eden", target, { variant: "Golden Diva", clothes: true })!.inject, /^EdenHi3, Edn_1, /);
  assert.match(resolveCharacter("eden", target, { variant: "机车", clothes: true })!.inject, /Edn_5|biker/i);
});

test("未知 variant 明确标识（reason: variant）且附带条目；人物基础段与鞋段不能当 variant；未知角色 reason: character", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  for (const name of ["不存在的衣服", "鞋 / 默认服装", "鞋", "触发词", "人物特征"]) {
    const miss = resolveCharacterParts("yuuka", target, { variant: name });
    assert.equal(miss.ok, false, `「${name}」不应命中变体`);
    if (!miss.ok) {
      assert.equal(miss.reason, "variant", `「${name}」应报 variant 错误`);
      assert.equal(miss.entry, yuuka);
    }
    assert.equal(resolveCharacter("yuuka", target, { variant: name }), undefined);
    assert.equal(findVariantSection(yuuka, name), undefined);
  }
  // 变体 + 开关同传时，未知变体优先报错
  const miss = resolveCharacterParts("yuuka", target, { variant: "不存在的衣服", clothes: true, shoes: true });
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.reason, "variant");
  // 未知角色 / 风格 key
  assert.deepEqual(resolveCharacterParts("no_such_key", target, { variant: "默认服装" }), { ok: false, reason: "character" });
  assert.deepEqual(resolveCharacterParts("hsr", target, { clothes: true }), { ok: false, reason: "character" });
  assert.equal(resolveCharacter("no_such_key", target, { variant: "默认服装" }), undefined);
});

test("variantNames / outfitNames 只列纯服装 / 变体名（不含人物基础段与「鞋 / …」鞋段）；defaultClothesSection 与 findShoeSection 按规则定位", () => {
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  assert.deepEqual(variantNames(yuuka), ["默认服装", "体操服", "睡衣", "C108 泳装", "偶像装", "舰长服"]);
  assert.deepEqual(outfitNames(yuuka), variantNames(yuuka), "outfitNames 为 variantNames 的兼容别名");
  assert.doesNotMatch(variantNames(yuuka).join("|"), /鞋/, "鞋段不再进入变体清单");
  for (const entry of listCharacters()) {
    if (entry.group === "style") continue;
    const names = variantNames(entry);
    assert.equal(names.length, outfitSections(entry).length, `${entry.key} 变体清单应与 outfitSections 一一对应`);
    assert.doesNotMatch(names.join("|"), /^触发词|\|触发词|基础外观/, `${entry.key} 的变体清单不得混入人物基础段`);
    for (const section of entry.sections) {
      if (isFootwearSection(section)) assert.equal(names.includes(section.title), false, `${entry.key} 的鞋段 ${section.title} 不应出现在变体清单`);
    }
    // 默认服装：优先「默认服装」标题，否则第一套服装段
    const expected = entry.sections.find((s) => s.title === "默认服装" && !isFootwearSection(s)) ?? outfitSections(entry)[0];
    assert.equal(defaultClothesSection(entry), expected, `${entry.key} 的默认服装段`);
    // 鞋段：有服装段严格匹配「鞋 / <标题>」，没匹配返回 undefined；没服装段依次「鞋 / 默认服装」→ 首个鞋段
    const shoes = entry.sections.filter(isFootwearSection);
    for (const clothes of outfitSections(entry)) {
      const hit = shoes.find((s) => s.title === `鞋 / ${clothes.title}`);
      assert.equal(findShoeSection(entry, clothes), hit, `${entry.key} 鞋段 / ${clothes.title}`);
    }
    assert.equal(findShoeSection(entry), shoes.find((s) => s.title === "鞋 / 默认服装") ?? shoes[0]);
  }
  const castorice = listCharacters("honkai3rd").find((e) => e.key === "castorice")!;
  assert.deepEqual(variantNames(castorice), ["默认服装"]);
  const elysia = listCharacters("honkai3rd").find((e) => e.key === "elysia")!;
  assert.deepEqual(variantNames(elysia).slice(0, 2), ["Miss Pink Elf♪", "Summer Miss Elf♪"]);
  assert.equal(variantNames(elysia).length, 17);
  assert.equal(findShoeSection(elysia, defaultClothesSection(elysia)), undefined, "崩坏 3 没有独立鞋段");
  // 独立二套角色的鞋段匹配
  const anbySilver = listCharacters("zzz").find((e) => e.key === "anby_silver")!;
  assert.equal(findShoeSection(anbySilver, defaultClothesSection(anbySilver))?.title, "鞋 / 默认服装");
});

