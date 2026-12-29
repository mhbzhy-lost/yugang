/**
 * 角色与风格词表多底模 LoRA 解析测试（Spec §3.3 / Plan Task 1）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DRAW_CARDS_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadAvailableCharacterCards } from "../src/tools/draw/character-cards.ts";
import {
  CHARACTERS,
  DEFAULT_CARD_LORA_WEIGHT,
  MAX_CARD_LORA_WEIGHT,
  MIN_CARD_LORA_WEIGHT,
  defaultClothesSection,
  findCharacters,
  findShoeSection,
  isFootwearSection,
  listCharacters,
  loraBook,
  outfitSections,
  resolveCharacterParts,
  resolveStyle,
  sameCharacterSkins,
  sectionsInject,
  normalizeLoraFamily,
  parseCharacterEntry,
  recallCharactersForQuery,
  resolveEntryLora,
} from "../src/tools/characters.ts";

/** 旧签名兼容包装：真源为 resolveCharacterParts（ok=false 视为 undefined）。 */
const resolveCharacter = (...args: Parameters<typeof resolveCharacterParts>) => {
  const res = resolveCharacterParts(...args);
  return res.ok ? res.resolved : undefined;
};
/** 风格条目的 LoRA 事实（file / weight）：真源为 resolveStyle（style 组专用，角色 key 返回 undefined）。 */
const styleBook = (key: string) => resolveStyle(key, { backendId: "anima3.8b", loraFamily: "anima" })?.lora;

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

test("全量词表严格遵循「1 皮肤 = 1 条目」，且人物特征、服饰与鞋三块严格分离", () => {
  const ba = listCharacters("bluearchive");
  const ak = listCharacters("arknights");
  const zzz = listCharacters("zzz");
  const h3 = listCharacters("honkai3rd");
  const sr = listCharacters("starrail");
  const ai = listCharacters("aigirls");
  const genshin = listCharacters("genshin");
  const azur = listCharacters("azurpromilia");
  const ww = listCharacters("wutheringwaves");
  for (const [group, list] of [["aigirls", ai], ["honkai3rd", h3], ["starrail", sr], ["bluearchive", ba], ["arknights", ak], ["zzz", zzz], ["genshin", genshin], ["azurpromilia", azur], ["wutheringwaves", ww]] as const) {
    assert.ok(list.length > 0, `${group} 词表不得为空`);
  }

  const zzzStyle = styleBook("zzz_style");
  assert.equal(zzzStyle?.file, "zzz_style_anima.safetensors");
  assert.equal(zzzStyle?.weight, 0.8);

  const footwearRe = /\b(shoes?|boots?|heels?|sneakers?|sandals?|slippers?|footwear)\b/i;
  for (const entry of [...ai, ...h3, ...sr, ...ba, ...ak, ...zzz, ...genshin, ...azur, ...ww]) {
    const outfits = outfitSections(entry);
    const shoes = entry.sections.filter(isFootwearSection);
    assert.equal(outfits.length, 1, `${entry.key} 应恰有 1 套服装段`);
    assert.ok(shoes.length <= 1, `${entry.key} 最多 1 个鞋段`);
    if (shoes.length === 1) assert.equal(shoes[0]!.title, "鞋 / 默认服装", `${entry.key} 鞋段标题须为 鞋 / 默认服装`);
    assert.doesNotMatch(entry.inject, footwearRe, `${entry.key}.inject 不得混入鞋类词`);
    assert.doesNotMatch(outfits[0]!.tags, footwearRe, `${entry.key}/${outfits[0]!.title} 服饰段不得混入鞋类词`);
  }

  const hasumi = resolveCharacter("hasumi", { backendId: "anima3.8b", loraFamily: "anima" }, { clothes: true });
  assert.ok(hasumi?.lora);
  assert.doesNotMatch(hasumi.inject, footwearRe);
  const wisadel = resolveCharacter("wisadel_supernova", { backendId: "anima3.8b", loraFamily: "anima" }, { clothes: true });
  assert.ok(wisadel?.lora);
  assert.doesNotMatch(wisadel.inject, footwearRe);
  const evelyn = resolveCharacter("evelyn", { backendId: "anima3.8b", loraFamily: "anima" }, { clothes: true });
  assert.ok(evelyn?.lora);
  assert.doesNotMatch(evelyn.inject, footwearRe);
});

test("resolveCharacterParts 默认只注人物特征：clothes / shoes 永远默认 false，非法类型的开关视为未传", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const base = resolveCharacter("yuuka", target)!;
  assert.equal(base.inject, yuuka.inject);
  assert.doesNotMatch(base.inject, /jacket|boots|sneakers/);
  // 显式 false 与省略等价
  assert.deepEqual(resolveCharacter("yuuka", target, { clothes: false, shoes: false }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, {}), base);
  // 非布尔的 clothes / shoes（LLM 偶发输出）在词表层视为未传，类型校验由 prepare 负责
  assert.deepEqual(resolveCharacter("yuuka", target, { clothes: "true" as never }), base);
  assert.deepEqual(resolveCharacter("yuuka", target, { shoes: 1 as never }), base);
  // 仍然带 LoRA
  const lookup = resolveCharacterParts("yuuka", target);
  assert.equal(lookup.ok, true);
  if (lookup.ok) {
    assert.equal(lookup.entry, yuuka);
    assert.ok(lookup.resolved.lora);
  }
  // 未知角色 / 风格 key
  assert.deepEqual(resolveCharacterParts("no_such_key", target), { ok: false, reason: "character" });
  assert.deepEqual(resolveCharacterParts("hsr", target, { clothes: true }), { ok: false, reason: "character" });
  assert.equal(resolveCharacter("no_such_key", target), undefined);
});

test("clothes / shoes 开关正交组合，每套独立皮肤自带人物、衣服、鞋三块触发词", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const sec = (entry: typeof yuuka, title: string) => entry.sections.find((s) => s.title === title)!;
  const trim = (s: string) => s.replace(/,\s*$/, "");

  // 只要衣服：人物特征 + 默认服装，不注鞋
  const only = resolveCharacter("yuuka", target, { clothes: true })!;
  assert.equal(only.inject, `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}`);
  assert.doesNotMatch(only.inject, /boots|shoes|sneakers/);
  assert.ok(only.lora);
  // 只要鞋：人物特征 + 「鞋 / 默认服装」
  assert.equal(resolveCharacter("yuuka", target, { shoes: true })!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`);
  assert.doesNotMatch(resolveCharacter("yuuka", target, { shoes: true })!.inject, /black jacket|school uniform/i);
  // 衣服 + 鞋：人物特征 + 默认服装 + 鞋 / 默认服装（原皮全身）
  const full = resolveCharacter("yuuka", target, { clothes: true, shoes: true })!;
  assert.equal(full.inject, `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`);
  assert.ok(full.inject.endsWith("black ankle boots"), full.inject);
  // sectionsInject 空列表回退 entry.inject；单段即 sectionsInject(entry, [section])
  assert.equal(sectionsInject(yuuka, []), yuuka.inject);
  assert.equal(sectionsInject(yuuka, [sec(yuuka, "鞋 / 默认服装")]), `${yuuka.inject}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`);

  // 优香体操服独立皮肤：带独立发型与蓝色球鞋
  const yuukaGym = listCharacters("bluearchive").find((e) => e.key === "yuuka_gym")!;
  assert.equal(resolveCharacter("yuuka_gym", target, { clothes: true, shoes: true })!.inject, `${yuukaGym.inject}, ${trim(sec(yuukaGym, "默认服装").tags)}, ${trim(sec(yuukaGym, "鞋 / 默认服装").tags)}`);
  assert.ok(resolveCharacter("yuuka_gym", target, { shoes: true })!.inject.endsWith("blue sneakers"));
  // 无鞋段的皮肤（优香泳装）：shoes: true 静默跳过
  const yuukaSwim = listCharacters("bluearchive").find((e) => e.key === "yuuka_swimsuit")!;
  assert.equal(resolveCharacter("yuuka_swimsuit", target, { clothes: true, shoes: true })!.inject, `${yuukaSwim.inject}, ${trim(sec(yuukaSwim, "默认服装").tags)}`);
  assert.equal(resolveCharacter("yuuka_swimsuit", target, { shoes: true })!.inject, yuukaSwim.inject);

  // 耀嘉音二套：不穿衣服自带独立触发词，穿衣服不重复原皮触发词
  assert.match(resolveCharacter("astra_yao_chandelier", target)!.inject, /^astra yao \\\(chandelier\\\) \\\(zenless zone zero\\\)/);
  assert.doesNotMatch(resolveCharacter("astra_yao_chandelier", target, { clothes: true })!.inject, /astra yao \\\(zenless zone zero\\\)/);

  // 爱莉希雅人之律者独立条目：不穿衣也带 Ely_Fiv 人物特征，穿衣带完整服装，不混入 Ely_One
  const ego = resolveCharacter("elysia_herrscher_of_human", target, { clothes: true })!;
  assert.match(ego.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\) \(honkai impact\)/);
  assert.ok(ego.inject.length > 300, "完整服装触发词应远超旧 300 字符上限");
  assert.doesNotMatch(ego.inject, /Ely_One/);

  // 独立皮肤带鞋段：rio / anby_silver
  const rio = listCharacters("bluearchive").find((e) => e.key === "rio")!;
  assert.equal(resolveCharacter("rio", target, { clothes: true, shoes: true })!.inject, `${rio.inject}, ${trim(sec(rio, "默认服装").tags)}, ${trim(sec(rio, "鞋 / 默认服装").tags)}`);
  const anbySilver = listCharacters("zzz").find((e) => e.key === "anby_silver")!;
  assert.equal(findShoeSection(anbySilver)?.title, "鞋 / 默认服装");
});

test("findCharacters / sameCharacterSkins：搜基础角色名返回全部皮肤，搜具体非基础皮肤只返回该条", () => {
  assert.deepEqual(findCharacters("遐蝶").map((e) => e.key), ["castorice", "castorice_gossamer"]);
  assert.deepEqual(findCharacters("castorice_gossamer").map((e) => e.key), ["castorice_gossamer"]);
  assert.deepEqual(findCharacters("耀嘉音").map((e) => e.key), ["astra_yao", "astra_yao_chandelier"]);
  assert.deepEqual(findCharacters("astra_yao_chandelier").map((e) => e.key), ["astra_yao_chandelier"]);
  const elysiaHits = findCharacters("爱莉");
  assert.ok(elysiaHits.length >= 2 && elysiaHits.some((e) => e.key === "elysia") && elysiaHits.some((e) => e.key.startsWith("elysia_")), elysiaHits.map((e) => e.key).join(","));
  assert.ok(elysiaHits.every((e) => e.key === "elysia" || e.key.startsWith("elysia_")), elysiaHits.map((e) => e.key).join(","));
  const edenHits = findCharacters("伊甸");
  assert.ok(edenHits.length >= 2 && edenHits.some((e) => e.key === "eden") && edenHits.some((e) => e.key.startsWith("eden_")), edenHits.map((e) => e.key).join(","));
  assert.ok(edenHits.every((e) => e.key === "eden" || e.key.startsWith("eden_")), edenHits.map((e) => e.key).join(","));
  const yuukaHits = findCharacters("优香");
  assert.ok(yuukaHits.length >= 2 && yuukaHits.some((e) => e.key === "yuuka") && yuukaHits.some((e) => e.key.startsWith("yuuka_")), yuukaHits.map((e) => e.key).join(","));
  assert.ok(yuukaHits.every((e) => e.key === "yuuka" || e.key.startsWith("yuuka_")), yuukaHits.map((e) => e.key).join(","));
  // AI 娘同用合集 LoRA 时按前缀归组，不互相串联
  assert.deepEqual(sameCharacterSkins(listCharacters("aigirls").find((e) => e.key === "qwen")!).map((e) => e.key), ["qwen"]);
  assert.deepEqual(sameCharacterSkins(listCharacters("aigirls").find((e) => e.key === "deepseek")!).map((e) => e.key), ["deepseek", "deepseek_winter"]);
  assert.deepEqual(findCharacters("hsr").map((e) => e.key), ["hsr"]);
  assert.deepEqual(findCharacters("no_such_key"), []);
});

test("原神 / 蓝色星原新词表：字段严格对齐词表契约，统一 0.8 权重，人物段与 inject 逐字一致且不含 1girl / 1boy / solo", () => {
  const allowedKeys = new Set(["key", "group", "name", "lora", "inject", "weight", "base", "source", "match", "sections"]);
  const allowedSectionKeys = new Set(["title", "tags", "alias"]);
  for (const [file, group] of [["genshin.json", "genshin"], ["azur-promilia.json", "azurpromilia"]] as const) {
    const rows = JSON.parse(readFileSync(join(REPO_ROOT, "src", "tools", "tags", file), "utf8")) as Record<string, unknown>[];
    assert.ok(rows.length > 0, `${file} 词表不得为空`);
    for (const row of rows) {
      assert.equal(row["group"], group);
      assert.deepEqual(
        Object.keys(row).filter((k) => !allowedKeys.has(k)),
        [],
        `${file}/${String(row["key"])} 不得混入 notes / vid / mid / civitaiFileName 等非词表字段`,
      );
      for (const section of row["sections"] as Record<string, unknown>[]) {
        assert.deepEqual(Object.keys(section).filter((k) => !allowedSectionKeys.has(k)), [], `${file}/${String(row["key"])} 段字段非法`);
      }
    }
  }

  const wanTarget = { backendId: "anima3.8b-wan", loraFamily: "anima" } as const;
  for (const entry of [...listCharacters("genshin"), ...listCharacters("azurpromilia")]) {
    assert.equal(entry.weight, 0.8, `${entry.key} 权重统一 0.8`);
    assert.equal(entry.base, "Anima", `${entry.key} 底模为 Anima`);
    const [look] = entry.sections;
    assert.equal(look?.title, "触发词 / 人物特征", `${entry.key} 首段须为人物特征段`);
    assert.equal(look?.tags, entry.inject, `${entry.key}.inject 必须与人物特征段逐字一致`);
    for (const section of entry.sections) {
      assert.doesNotMatch(section.tags, /\b(1girl|1boy|solo)\b/i, `${entry.key}/${section.title} 不得含 1girl / 1boy / solo`);
    }
    // 默认只注人物特征，并能挂上 anima 族 LoRA
    const resolved = resolveCharacter(entry.key, wanTarget)!;
    assert.ok(resolved.lora, `${entry.key} 应能挂上 LoRA`);
    assert.equal(resolved.lora.file, entry.lora);
    assert.equal(resolved.lora.weight, 0.8);
    assert.equal(resolved.inject, entry.inject);
  }
});

test("原神 / 蓝色星原关键条目按文件头核验值落盘：触发词原样、LoRA 文件名、服装与鞋拆段", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" } as const;
  const genshin = listCharacters("genshin");
  const azur = listCharacters("azurpromilia");
  const pick = <T extends { readonly key: string }>(list: readonly T[], key: string): T => {
    const entry = list.find((e) => e.key === key);
    assert.ok(entry, `缺少条目 ${key}`);
    return entry!;
  };

  // 星临者两套皮肤共用同一 LoRA，人物特征自洽；女仆装差异只在服装 / 鞋段（不逐字镜像触发词）
  const starborn = pick(azur, "starborn");
  const starbornMaid = pick(azur, "starborn_maid");
  const trimTrailing = (s: string) => s.replace(/,\s*$/, "");
  for (const skin of [starborn, starbornMaid]) {
    assert.equal(skin.sections[0]?.title, "触发词 / 人物特征");
    assert.equal(skin.sections[0]?.tags, skin.inject, `${skin.key}.inject 必须与人物特征段逐字一致`);
    assert.equal(findShoeSection(skin)?.title, "鞋 / 默认服装");
    assert.equal(
      resolveCharacter(skin.key, target, { clothes: true, shoes: true })!.inject,
      `${skin.inject}, ${trimTrailing(defaultClothesSection(skin)!.tags)}, ${trimTrailing(findShoeSection(skin)!.tags)}`,
    );
    for (const section of skin.sections) {
      assert.doesNotMatch(section.tags, /\b(1girl|1boy|solo)\b/i, `${skin.key}/${section.title} 不得含 1girl / 1boy / solo`);
    }
  }
  assert.equal(starborn.lora, starbornMaid.lora, "星临者两套皮肤共用同一 LoRA");
  assert.deepEqual(findCharacters("星临者").map((e) => e.key), ["starborn", "starborn_maid"]);
  assert.deepEqual(findCharacters("starborn maid").map((e) => e.key), ["starborn_maid"]);

  // 阿比：首触发词按文件头与作者原文（斜杠括号），鞋段拼写 blue footwear
  const abby = pick(azur, "abby");
  assert.equal(abby.lora, "abby.safetensors");
  assert.equal(abby.inject, "abby /(azur promilia/), dragon girl, blue hair, horns, blue eyes, two side up, bangs, long hair, twintails, dragon tail");
  assert.equal(findShoeSection(abby)?.tags, "blue footwear, shoes");

  // 涂山小玉：服装段以文件头专属词 xytui 起手；match 不放泛化的「小玉」
  const xiaoyu = pick(azur, "tushan_xiaoyu");
  assert.equal(xiaoyu.lora, "tushanxiaoyu-v6-xytui.safetensors");
  assert.ok(defaultClothesSection(xiaoyu)?.tags.startsWith("xytui, chinese clothes, mandarin collar"));
  assert.deepEqual(xiaoyu.match, ["tushan xiaoyu", "tushanxiaoyu", "涂山小玉"]);

  // 米砂宿舍皮：赤足无鞋段，shoes: true 静默跳过
  const mishaDorm = pick(azur, "misha_dorm");
  assert.equal(mishaDorm.lora, "misha-v2.safetensors");
  assert.ok(mishaDorm.inject.endsWith("mishablind, black nails"));
  assert.equal(findShoeSection(mishaDorm), undefined);
  assert.deepEqual(mishaDorm.match, ["misha dorm", "米砂宿舍", "米砂宿舍皮"]);
  assert.equal(resolveCharacter("misha_dorm", target, { clothes: true, shoes: true })!.inject, `${mishaDorm.inject}, black dress, black thighhighs, bridal gauntlets`);

  // 原神：达达利亚 / 阿罗夏 / 瓦列里 / 阿蕾奇诺 的触发词按文件头与 Civitai trainedWords 原样落盘
  const tartaglia = pick(genshin, "tartaglia");
  assert.equal(tartaglia.lora, "bdbe2e6c-b509-44ef-bfec-1f52181493fb.TA_trained (1).safetensors");
  assert.equal(tartaglia.inject, "tartaglia, tartaglia \\(genshin impact\\), orange hair, short hair, hair between eyes, crossed bangs, ahoge, blue eyes, single earring");
  assert.equal(defaultClothesSection(tartaglia)?.tags, "grey jacket, red scarf, mask on head, red mask, black gloves, grey pants, collared shirt");
  assert.equal(findShoeSection(tartaglia), undefined);
  assert.deepEqual(tartaglia.match, ["tartaglia", "tartaglia (genshin impact)", "childe", "达达利亚", "愚人众公子"]);

  const alyosha = pick(genshin, "alyosha");
  assert.equal(alyosha.lora, "aluoxia-000014.safetensors");
  assert.equal(alyosha.inject, "aluoxia \\(genshin), green hair, yellow eyes, short hair, ahoge");
  assert.equal(findShoeSection(alyosha)?.tags, "boots");
  assert.deepEqual(alyosha.match, ["alyosha", "aluoxia", "aluoxia (genshin)", "阿罗夏", "阿廖沙"]);

  const valeriy = pick(genshin, "valeriy");
  assert.equal(valeriy.lora, "valeriy.safetensors");
  assert.equal(valeriy.inject, "valeriy (genshin impact), short black hair, purple eyes, hair between eyes, ahoge");

  const arlecchino = pick(genshin, "arlecchino");
  assert.equal(arlecchino.lora, "genshin-arlecchino-ingame-anima-lora-nochekaiser.safetensors");
  assert.ok(arlecchino.inject.startsWith("genshin arlecchino, arlecchino (genshin impact), short hair, black hair with white streaks"), arlecchino.inject);
  assert.ok(arlecchino.inject.endsWith("mature female, large breasts"), arlecchino.inject);

  // 关键查找：单译名 / 双译名 / 限定词别名均唯一命中目标条目
  for (const [alias, key] of [
    ["达达利亚", "tartaglia"], ["愚人众公子", "tartaglia"], ["阿蕾奇诺", "arlecchino"], ["愚人众仆人", "arlecchino"],
    ["桑多涅", "sandrone"], ["愚人众木偶", "sandrone"], ["哥伦比娅", "columbina"], ["科伦比娜", "columbina"], ["月之少女", "columbina"],
    ["冰神", "tsaritsa"], ["冰之女皇", "tsaritsa"], ["阿纳斯塔西娅", "tsaritsa"], ["安娜斯塔西亚", "tsaritsa"],
    ["奥黛塔", "odette"], ["奥黛特", "odette"], ["薇斯纳", "vesna"], ["薇丝娜", "vesna"], ["达妮卡", "danica"], ["达尼察", "danica"],
    ["莉奈娅", "linnea"], ["琳妮亚", "linnea"], ["原神妮可", "nicole_genshin"], ["妮可芮恩", "nicole_genshin"], ["爱丽丝原神", "alice_genshin"],
    ["星临者女仆", "starborn_maid"], ["米砂宿舍皮", "misha_dorm"], ["阿比", "abby"], ["枫糖", "maple"], ["夏尔", "char"],
  ] as const) {
    assert.deepEqual(findCharacters(alias).map((e) => e.key), [key], `查「${alias}」应唯一命中 ${key}`);
  }
});

test("鸣潮新词表：字段严格对齐词表契约，莉莉人物 / 衣服 / 鞋三槽分离且人物段与 inject 逐字一致", () => {
  const allowedKeys = new Set(["key", "group", "name", "lora", "inject", "weight", "base", "source", "match", "sections"]);
  const allowedSectionKeys = new Set(["title", "tags", "alias"]);
  const rows = JSON.parse(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "wuthering-waves.json"), "utf8")) as Record<string, unknown>[];
  assert.ok(rows.length > 0, "wuthering-waves.json 词表不得为空");
  for (const row of rows) {
    assert.equal(row["group"], "wutheringwaves");
    assert.deepEqual(
      Object.keys(row).filter((k) => !allowedKeys.has(k)),
      [],
      `wuthering-waves.json/${String(row["key"])} 不得混入非词表字段`,
    );
    for (const section of row["sections"] as Record<string, unknown>[]) {
      assert.deepEqual(Object.keys(section).filter((k) => !allowedSectionKeys.has(k)), [], `${String(row["key"])} 段字段非法`);
    }
  }

  const ww = listCharacters("wutheringwaves");
  assert.ok(ww.length > 0, "鸣潮词表不得为空");
  const lily = ww.find((e) => e.key === "lily")!;
  assert.ok(lily, "缺少鸣潮条目 lily");
  assert.equal(lily.group, "wutheringwaves");
  assert.equal(lily.name, "莉莉（鸣潮 · 默认）");
  assert.equal(lily.base, "Anima");
  assert.deepEqual(lily.match, ["lily", "lili", "莉莉", "鸣潮莉莉", "lily (wuthering waves)"]);
  assert.equal(lily.sections[0]?.title, "触发词 / 人物特征");
  assert.equal(lily.sections[0]?.tags, lily.inject, "lily.inject 必须与人物特征段逐字一致");
  assert.deepEqual(defaultClothesSection(lily)?.alias, ["default", "默认", "原皮"]);
  assert.equal(findShoeSection(lily)?.title, "鞋 / 默认服装");
  assert.equal(outfitSections(lily).length, 1, "lily 应恰有 1 套服装段");
  for (const section of lily.sections) {
    assert.doesNotMatch(section.tags, /\b(1girl|1boy|solo)\b/i, `lily/${section.title} 不得含 1girl / 1boy / solo`);
  }

  // 默认只注人物特征；clothes / shoes 各自正交（预期值全部由词表派生，不逐字镜像触发词）
  const target = { backendId: "anima3.8b", loraFamily: "anima" } as const;
  const trimTrailing = (s: string) => s.replace(/,\s*$/, "");
  const look = lily.inject;
  const clothes = trimTrailing(defaultClothesSection(lily)!.tags);
  const shoes = trimTrailing(findShoeSection(lily)!.tags);
  const bare = resolveCharacter("lily", target)!;
  assert.ok(bare.lora, "lily 应能挂上 LoRA");
  assert.equal(bare.inject, look);
  assert.equal(resolveCharacter("lily", target, { clothes: true })!.inject, `${look}, ${clothes}`);
  assert.equal(resolveCharacter("lily", target, { shoes: true })!.inject, `${look}, ${shoes}`);
  assert.equal(resolveCharacter("lily", target, { clothes: true, shoes: true })!.inject, `${look}, ${clothes}, ${shoes}`);

  for (const alias of ["lily", "lili", "莉莉", "鸣潮莉莉", "lily (wuthering waves)"]) {
    assert.deepEqual(findCharacters(alias).map((e) => e.key), ["lily"], `查「${alias}」应唯一命中 lily`);
  }
});

test("鸣潮追加条目：8 名角色共 10 条，字段 / 三槽分离 / 括号约定与唯一命中全部合规", () => {
  const ww = listCharacters("wutheringwaves");
  assert.deepEqual(
    ww.map((e) => e.key),
    [
      "lily",
      "suoming",
      "hsin",
      "hsin_illumining",
      "female_rover",
      "yinlin",
      "cartethyia",
      "fleurdelys",
      "iuno",
      "augusta",
      "phoebe",
    ],
  );

  const expected: Record<string, { name: string; lora: string; weight: number; source: string; match: string[]; look: string; clothes: string; shoes?: string }> = {
    suoming: {
      name: "锁暝（鸣潮 · 默认）",
      lora: "suoming_anima_v2.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2891158?modelVersionId=3352541",
      match: ["suoming", "suomingwuwa", "锁暝", "鎖暝", "suoming (wuthering waves)"],
      look: "suomingwuwa, red hair, twin buns, long hair, twintails, grey-tipped hair, red eyes, red chest tattoo",
      clothes: "black dress, strapless dress, detached sleeves, black jacket, jacket on shoulders, choker, hair bell",
    },
    hsin: {
      name: "心月狐（鸣潮 · 默认）",
      lora: "hsin_anima_v5.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2864523?modelVersionId=3507437",
      match: ["hsin", "hsinwuwa", "心月狐", "hsin (wuthering waves)"],
      look: "hsinwuwa, fox ears, white hair, black hair tips, long hair, red-rimmed amber eyes, forehead mark, chest markings, arm markings, fang",
      clothes: "bare shoulders, off shoulder, black dress, red sleeves, detached sleeves, wide sleeves, fur trim, chest jewel, red bow, forehead jewel, hair ornament, earrings, necklace, jewelry, bracelet, red nails, tassel, high-slit dress",
      shoes: "sandals",
    },
    hsin_illumining: {
      name: "心月狐·辉耀形态（鸣潮 · 二形态）",
      lora: "hsin_anima_v5.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2864523?modelVersionId=3507437",
      match: ["hsin illumining", "hsinmoon", "心月狐辉耀", "心月狐二形态", "心月狐月蚀"],
      look: "hsinmoon, fox ears, white hair, blonde hair tips, long hair, yellow eyes, forehead mark, chest markings, arm markings, fang",
      clothes: "bare shoulders, off shoulder, white dress, gold dress, detached sleeves, wide sleeves, white sleeves, chest jewel, black bow, forehead jewel, hair ornament, earrings, jewelry, single glove, gold nails, tassel, high-slit dress",
      shoes: "sandals",
    },
    female_rover: {
      name: "女漂泊者（鸣潮 · 默认）",
      lora: "wuwa_femalerover_animaBaseV1-DEFAULT.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2723187?modelVersionId=3060516",
      match: ["female rover", "rover female", "女漂泊者", "漂泊者女", "鸣潮女漂泊者", "female rover (wuthering waves)"],
      look: "long hair, colored inner hair, black hair, white hair, hair ribbon, yellow ribbon, hairclip, yellow eyes, large breasts",
      clothes: "triangle earrings, black dress, sideboob, neck ribbon, black ribbon, black sash, black belt, belt pouch, elbow pads, black gloves, partially fingerless gloves, pelvic curtain, thigh strap, black thighhighs, bare shoulders, cleavage",
    },
    yinlin: {
      name: "吟霖（鸣潮 · 默认）",
      lora: "character_yinlin.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2944423?modelVersionId=3333907",
      match: ["yinlin", "吟霖", "yinlin (wuthering waves)"],
      look: "yinlin, long hair, very long hair, ponytail, high ponytail, red hair, purple eyes, bangs, mole, mole under eye, pointy ears",
      clothes: "hair ornament, hairband, jewelry, earrings, underboob, bare shoulders, tattoo, dress, black dress, clothing cutout, covered navel, gloves, black gloves, elbow gloves",
    },
    cartethyia: {
      name: "卡提希娅（鸣潮 · 默认）",
      lora: "cartethyia_anima_v1.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/3023415?modelVersionId=3433310",
      match: ["cartethyia", "卡提希娅", "卡提西亚", "cartethyia (wuthering waves)"],
      look: "cartethyia (wuthering waves), long hair, blonde hair, blue eyes, pointy ears, tacet mark",
      clothes: "crown of thorns, circlet, multiple earrings, necklace, black collar, white tabard, white dress, black dress, sleeveless dress, breast curtains, fleur-de-lis, bracelet",
    },
    fleurdelys: {
      name: "芙露德莉斯（鸣潮 · 卡提希娅二形态）",
      lora: "cartethyia_anima_v1.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/3023415?modelVersionId=3433310",
      match: ["fleurdelys", "芙露德莉斯", "卡提希娅大形态", "fleurdelys (wuthering waves)"],
      look: "fleurdelys (wuthering waves), long hair, blonde hair, blue inner hair, blue eyes, pointy ears, single golden horn, blue thorn halo",
      clothes: "crown of thorns, floating earrings, necklace, black collar, white tabard, black dress, sleeveless dress, breast curtains, center opening, black gloves, gauntlets",
    },
    iuno: {
      name: "尤诺（鸣潮 · 默认）",
      lora: "iuno_anima_v1.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/2999749?modelVersionId=3402574",
      match: ["iuno", "尤诺", "iuno (wuthering waves)"],
      look: "iuno (wuthering waves), very long hair, dark blue hair, pale blue hair tips, twintails, ahoge, blue-violet eyes",
      clothes: "laurel crown, hair ornament, hair belt, jewelry, bare shoulders, gold bra, greco-roman clothes, white dress, armlet, gold bracer, black skirt, thighlet, leg wrap",
    },
    augusta: {
      name: "奥古斯塔（鸣潮 · 默认）",
      lora: "Augusta_wuthering_Anima.safetensors",
      weight: 0.85,
      source: "https://civitai.com/models/2996360?modelVersionId=3398356",
      match: ["augusta", "奥古斯塔", "奧古斯塔", "augusta (wuthering waves)"],
      look: "Angusta_Anima, red hair, orange hair, long hair, wavy hair, bangs, hair between eyes, red eyes",
      clothes: "crown, white dress, dress, red cape, cape, armor, vambraces, bracer, jewelry, earrings, necklace, choker, bare legs",
      shoes: "high heels, sandals",
    },
    phoebe: {
      name: "菲比（鸣潮 · 默认）",
      lora: "_phoebe_wuwa-elesico-anima.safetensors",
      weight: 0.9,
      source: "https://civitai.com/models/1124219?modelVersionId=3320696",
      match: ["phoebe", "wwpheeb", "菲比", "phoebe (wuthering waves)"],
      look: "wwpheeb, very long hair, blonde hair, blunt bangs, blue eyes, multicolored eyes, hair ribbon, x hair ornament, one side up, small breasts",
      clothes: "defpibww, white hairband, black ribbon, white headwear, sun hat, crown of thorns, black collar, puritan collar, white jacket, double-breasted, capelet, long sleeves, black gloves, half-gloves, layered sleeves, pinstripe sleeves, buttons, blue brooch, blue ribbon, pinstripe pattern, blue sash, shoulder sash, fringe-trimmed sash, gold trim, medallion, waist chain, jewelry, white skirt with black details, high-waist skirt, white pantyhose, thighband pantyhose, tacet mark, leg tattoo",
      shoes: "white footwear",
    },
  };

  const footwearRe = /\b(shoes?|boots?|heels?|sneakers?|sandals?|slippers?|footwear)\b/i;
  for (const [key, want] of Object.entries(expected)) {
    const entry = ww.find((e) => e.key === key)!;
    assert.ok(entry, `缺少鸣潮条目 ${key}`);
    assert.equal(entry.group, "wutheringwaves");
    assert.equal(entry.base, "Anima");
    assert.equal(entry.name, want.name);
    assert.equal(entry.lora, want.lora);
    assert.equal(entry.weight, want.weight);
    assert.equal(entry.source, want.source);
    assert.deepEqual(entry.match, want.match);
    assert.equal(entry.inject, want.look, `${key}.inject`);
    assert.equal(entry.sections[0]?.title, "触发词 / 人物特征");
    assert.equal(entry.sections[0]?.tags, entry.inject, `${key}.inject 必须与人物特征段逐字一致`);
    assert.deepEqual(defaultClothesSection(entry)?.alias, ["default", "默认", "原皮"]);
    assert.equal(defaultClothesSection(entry)?.tags, want.clothes);
    assert.equal(outfitSections(entry).length, 1, `${key} 应恰有 1 套服装段`);
    if (want.shoes === undefined) {
      assert.equal(findShoeSection(entry), undefined, `${key} 不应有鞋段`);
    } else {
      assert.equal(findShoeSection(entry)?.title, "鞋 / 默认服装");
      assert.equal(findShoeSection(entry)?.tags, want.shoes);
    }
    assert.doesNotMatch(entry.inject, footwearRe, `${key}.inject 不得混入鞋类词`);
    assert.doesNotMatch(defaultClothesSection(entry)!.tags, footwearRe, `${key} 服装段不得混入鞋类词`);
    for (const section of entry.sections) {
      assert.doesNotMatch(section.tags, /\b(1girl|1boy|solo)\b/i, `${key}/${section.title} 不得含 1girl / 1boy / solo`);
    }
  }

  // 同 LoRA 多形态联带：搜基础名返回全部皮肤，搜具体形态只返该条
  assert.deepEqual(findCharacters("hsin").map((e) => e.key), ["hsin", "hsin_illumining"]);
  assert.deepEqual(findCharacters("心月狐").map((e) => e.key), ["hsin", "hsin_illumining"]);
  assert.deepEqual(findCharacters("hsin illumining").map((e) => e.key), ["hsin_illumining"]);
  assert.deepEqual(findCharacters("cartethyia").map((e) => e.key), ["cartethyia", "fleurdelys"]);
  assert.deepEqual(findCharacters("fleurdelys").map((e) => e.key), ["fleurdelys"]);

  // 单条唯一命中
  for (const [alias, key] of [
    ["suoming", "suoming"], ["锁暝", "suoming"], ["suomingwuwa", "suoming"],
    ["yinlin", "yinlin"], ["吟霖", "yinlin"],
    ["female rover", "female_rover"], ["女漂泊者", "female_rover"],
    ["iuno", "iuno"], ["尤诺", "iuno"],
    ["augusta", "augusta"], ["奥古斯塔", "augusta"],
    ["phoebe", "phoebe"], ["菲比", "phoebe"],
  ] as const) {
    assert.deepEqual(findCharacters(alias).map((e) => e.key), [key], `查「${alias}」应唯一命中 ${key}`);
  }

  // 默认只注人物特征；clothes / shoes 各自正交
  const target = { backendId: "anima3.8b", loraFamily: "anima" } as const;
  for (const [key, want] of Object.entries(expected)) {
    const bare = resolveCharacter(key, target)!;
    assert.ok(bare.lora, `${key} 应能挂上 LoRA`);
    assert.equal(bare.lora.file, want.lora);
    assert.equal(bare.lora.weight, want.weight);
    assert.equal(bare.inject, want.look);
    assert.equal(resolveCharacter(key, target, { clothes: true })!.inject, `${want.look}, ${want.clothes}`);
    if (want.shoes !== undefined) {
      assert.equal(resolveCharacter(key, target, { shoes: true })!.inject, `${want.look}, ${want.shoes}`);
      assert.equal(
        resolveCharacter(key, target, { clothes: true, shoes: true })!.inject,
        `${want.look}, ${want.clothes}, ${want.shoes}`,
      );
    }
  }
});

test("原神 / 蓝色星原多皮肤联带与重名防线：同 LoRA 皮肤搜基础名返回全部、搜具体皮肤只返该条；泛词不自动召回", () => {
  // 多皮肤（同组同 LoRA）：vodyanitsa / starborn / misha
  assert.deepEqual(findCharacters("vodyanitsa").map((e) => e.key), ["vodyanitsa", "vodyanitsa_water_imp"]);
  assert.deepEqual(findCharacters("沃雅妮莎").map((e) => e.key), ["vodyanitsa", "vodyanitsa_water_imp"]);
  assert.deepEqual(findCharacters("vodyanitsa water imp").map((e) => e.key), ["vodyanitsa_water_imp"]);
  assert.deepEqual(findCharacters("薇佳妮察水妖").map((e) => e.key), ["vodyanitsa_water_imp"]);
  assert.deepEqual(findCharacters("星临者").map((e) => e.key), ["starborn", "starborn_maid"]);
  assert.deepEqual(findCharacters("starborn maid").map((e) => e.key), ["starborn_maid"]);
  assert.deepEqual(findCharacters("米砂").map((e) => e.key), ["misha", "misha_dorm"]);
  assert.deepEqual(findCharacters("misha_dorm").map((e) => e.key), ["misha_dorm"]);
  assert.deepEqual(
    sameCharacterSkins(listCharacters("genshin").find((e) => e.key === "vodyanitsa_water_imp")!).map((e) => e.key),
    ["vodyanitsa", "vodyanitsa_water_imp"],
  );

  // 重名防线：爱丽丝 / 妮可 以限定词 key 隔离，裸词绝不落到原神条目（爱丽丝仍归碧蓝档案 arisu；裸 alice 与 zzz 爱丽丝并列最高分，不猜）
  assert.deepEqual(findCharacters("原神爱丽丝").map((e) => e.key), ["alice_genshin"]);
  assert.deepEqual(findCharacters("alice genshin").map((e) => e.key), ["alice_genshin"]);
  assert.equal(findCharacters("alice zzz")[0]?.key, "alice_zzz");
  assert.equal(findCharacters("爱丽丝")[0]?.group, "bluearchive");
  assert.deepEqual(findCharacters("alice"), []);
  assert.ok(!listCharacters("genshin").some((e) => e.key === "alice" || e.match.includes("alice") || e.match.includes("爱丽丝")));
  assert.ok(!listCharacters("genshin").some((e) => e.key === "nicole" || e.match.includes("nicole") || e.match.includes("妮可")));
  assert.ok(!listCharacters("genshin").some((e) => e.match.includes("少女")));

  // 自动召回（entryMatchesQuery）：裸「少女 / 小玉 / 妮可 / 公子 / 仆人 / 木偶」不命中任何原神 / 蓝色星原条目；char 按词边界不撞 character
  const wanTarget = { backendId: "anima3.8b-wan", loraFamily: "anima" } as const;
  const newGroupKeys = (list: readonly { readonly key: string; readonly group: string }[]) =>
    list.filter((e) => e.group === "genshin" || e.group === "azurpromilia").map((e) => e.key);
  for (const query of ["画一位少女站在花园里", "画一个小玉", "画一位妮可", "画一位公子", "画一位仆人", "画一个木偶", "draw a character standing in the rain"]) {
    assert.deepEqual(newGroupKeys(recallCharactersForQuery(query, { loraTarget: wanTarget })), [], `「${query}」不得自动召回原神 / 蓝色星原条目`);
  }
  // 带限定词的别名照常召回，并按同角色多皮肤联带
  assert.deepEqual(recallCharactersForQuery("画一张愚人众少女", { loraTarget: wanTarget }).map((e) => e.key), ["columbina"]);
  assert.deepEqual(recallCharactersForQuery("画 char 站在花园里", { loraTarget: wanTarget }).map((e) => e.key), ["char"]);
  assert.deepEqual(recallCharactersForQuery("画一张薇佳妮察水妖", { loraTarget: wanTarget }).map((e) => e.key), ["vodyanitsa", "vodyanitsa_water_imp"]);
  // 「沃雅妮莎」同样召回（zzz 星见雅的单字别名「雅」是其子串，会一并带出 miyabi，故此处只断言原神侧）
  assert.deepEqual(newGroupKeys(recallCharactersForQuery("画一张沃雅妮莎", { loraTarget: wanTarget })), ["vodyanitsa", "vodyanitsa_water_imp"]);
  assert.deepEqual(recallCharactersForQuery("画一张薇佳妮察水妖", { loraTarget: { backendId: "krea2", loraFamily: "krea" } }), []);
});

test("DRAW_CARDS_ROOT 与角色卡元数据字段校验与 ai-girls 原设合规", () => {
  assert.equal(DRAW_CARDS_ROOT, join(REPO_ROOT, "assets", "draw-cards"));
  assert.equal(DEFAULT_CARD_LORA_WEIGHT, 0.45);
  assert.equal(MIN_CARD_LORA_WEIGHT, 0.4);
  assert.equal(MAX_CARD_LORA_WEIGHT, 0.6);

  const ok = parseCharacterEntry(
    validRaw({
      card: "deepseek.jpg",
      cardSummary: "蓝发鲸鱼耳鳍女仆装",
      cardV8Tags: "aigirls（deepseek）, blue hair, whale print",
      cardLoraWeight: 0.45,
    }),
    "card_ok[0]",
  );
  assert.equal(ok.card, "deepseek.jpg");
  assert.equal(ok.cardLoraWeight, 0.45);

  const okZero = parseCharacterEntry(
    validRaw({
      card: "claude.png",
      cardSummary: "橘发白色欧式连衣裙",
      cardLoraWeight: 0,
    }),
    "card_ok[1]",
  );
  assert.equal(okZero.cardLoraWeight, 0);

  for (const badCard of ["../secret.jpg", "sub/a.png", "a.gif", ".jpg", "", 123]) {
    assert.throws(
      () => parseCharacterEntry(validRaw({ card: badCard }), "card_bad"),
      /characters\.json:/,
      `应当拒绝非法 card: ${String(badCard)}`,
    );
  }

  for (const badWeight of [-0.1, 0.3, 0.39, 0.61, 0.65, Number.NaN, Number.POSITIVE_INFINITY, "0.45"]) {
    assert.throws(
      () => parseCharacterEntry(validRaw({ cardLoraWeight: badWeight }), "weight_bad"),
      /characters\.json:/,
      `应当拒绝非法 cardLoraWeight: ${String(badWeight)}`,
    );
  }

  for (const field of ["cardSummary", "cardV8Tags"] as const) {
    for (const badText of ["", "   ", 123]) {
      assert.throws(
        () => parseCharacterEntry(validRaw({ [field]: badText }), "text_bad"),
        /characters\.json:/,
        `应当拒绝非法 ${field}: ${String(badText)}`,
      );
    }
  }

  const bareWhaleRe = /(?:^|,)\s*whale\s*(?:,|$)/i;
  const aiGirls = listCharacters("aigirls");
  for (const entry of aiGirls) {
    assert.doesNotMatch(entry.inject, bareWhaleRe, `${entry.key}.inject 不得含裸 whale`);
    for (const sec of entry.sections) {
      assert.doesNotMatch(sec.tags, bareWhaleRe, `${entry.key}/${sec.title} 不得含裸 whale`);
    }
    if (entry.cardV8Tags) {
      assert.doesNotMatch(entry.cardV8Tags, bareWhaleRe, `${entry.key}.cardV8Tags 不得含裸 whale`);
      assert.doesNotMatch(entry.cardV8Tags, /\bear fins\b/i, `${entry.key}.cardV8Tags 不得含 ear fins`);
    }
  }

  const deepseek = aiGirls.find((e) => e.key === "deepseek")!;
  const deepseekWinter = aiGirls.find((e) => e.key === "deepseek_winter")!;
  assert.match(defaultClothesSection(deepseek)!.tags, /\bwhale print\b/);
  assert.match(defaultClothesSection(deepseekWinter)!.tags, /\bwhale print\b/);

  for (const key of ["claude", "deepseek", "qwen", "glm", "kimi", "gpt", "gemini", "grok"]) {
    const entry = aiGirls.find((e) => e.key === key)!;
    assert.equal(entry.card, `${key}.jpg`, `${key} 缺少合法 card`);
    assert.ok(entry.cardSummary && entry.cardSummary.trim().length > 0, `${key} 缺少 cardSummary`);
    assert.ok(entry.cardV8Tags && entry.cardV8Tags.trim().length > 0, `${key} 缺少 cardV8Tags`);
  }
  const claude = aiGirls.find((e) => e.key === "claude")!;
  assert.equal(claude.cardLoraWeight, undefined);
  assert.match(claude.cardV8Tags ?? "", /\bclaude_girl\b/);

  const elysia = listCharacters("honkai3rd").find((e) => e.key === "elysia")!;
  assert.equal(elysia.card, "elysia.jpg");
  assert.ok(elysia.cardSummary && elysia.cardSummary.trim().length > 0);
  assert.match(elysia.cardV8Tags ?? "", /ElysiaHi3/);
  assert.match(elysia.cardV8Tags ?? "", /Ely_One/);

  const hsrCardKeys = [
    "cyrene", "cyrene_small", "cyrene_small_holiday", "aglaea",
    "castorice", "castorice_gossamer", "evanescia", "evernight",
    "feixiao", "himeko_nova", "hyacine", "hyacine_cotton",
    "hysilens", "kuchiba", "nihilux", "nihilux_aha",
    "pearl", "rappa", "robin_summeretto", "sparxie",
    "sparxie_candy", "the_herta", "yaoguang", "fugue",
  ];
  const srList = listCharacters("starrail");
  for (const key of hsrCardKeys) {
    const entry = srList.find((e) => e.key === key);
    assert.ok(entry, `缺少崩铁条目 ${key}`);
    assert.equal(entry.card, `${key}.jpg`, `${key} 缺少合法 card`);
    assert.ok(entry.cardSummary && entry.cardSummary.trim().length > 0, `${key} 缺少 cardSummary`);
    assert.ok(entry.cardV8Tags && entry.cardV8Tags.trim().length > 0, `${key} 缺少 cardV8Tags`);
  }

  // 仓库内资产闭合守卫：角色卡与风格锚点随仓库入 git，声明与磁盘文件严格 1:1
  const catalog = loadAvailableCharacterCards(DRAW_CARDS_ROOT);
  assert.equal(catalog.ready, true, "仓库内 assets/draw-cards 应默认就绪");
  assert.equal(catalog.styleAnchors.length, 3, "应包含 3 张风格锚点图");
  const declaredCardFiles = new Set<string>();
  for (const entry of CHARACTERS) {
    if (!entry.card) continue;
    declaredCardFiles.add(entry.card);
    assert.ok(catalog.byKey.has(entry.key), `已声明 card 的条目 ${entry.key} 缺少磁盘文件 ${entry.card}`);
  }
  const diskCardFiles = readdirSync(join(DRAW_CARDS_ROOT, "characters")).filter((f) => !f.startsWith("."));
  assert.deepEqual(
    [...diskCardFiles].sort(),
    [...declaredCardFiles].sort(),
    "assets/draw-cards/characters 与词表 card 声明必须 1:1 对应（无悬空声明、无孤儿图片）",
  );
});


test("recallCharactersForQuery：中文子串 + 英文词边界 + 同角色多皮肤联带；排除 style / excludeKeys；仅返回目标下有 LoRA 的条目且上限 16", () => {
  const wanTarget = { backendId: "anima3.8b-wan", loraFamily: "anima" } as const;
  const animaTarget = { backendId: "anima3.8b", loraFamily: "anima" } as const;
  const cardKeys = new Set(["claude", "deepseek", "qwen", "glm", "kimi", "gpt", "gemini", "grok", "elysia"]);

  // 中文别名子串命中：伊甸 → eden 及其全部皮肤（联带）
  const eden = recallCharactersForQuery("画一张伊甸的海边照", { excludeKeys: cardKeys, loraTarget: wanTarget });
  assert.ok(eden.length >= 1);
  assert.ok(eden.every((e) => e.key === "eden" || e.key.startsWith("eden_")), eden.map((e) => e.key).join(","));
  assert.equal(eden[0]!.key, "eden", "保持词表顺序，基础皮肤在前");
  assert.ok(eden.every((e) => e.group !== "style" && !e.card), "不得混入 style 组或已落盘角色卡的角色");

  // 英文别名词边界命中（eden 命中，但 golden 不应作为子串误命中）
  const english = recallCharactersForQuery("a girl named Eden, portrait", { loraTarget: wanTarget });
  assert.ok(english.some((e) => e.key === "eden"));
  const noHit = recallCharactersForQuery("golden retriever running on the beach", { loraTarget: wanTarget });
  assert.equal(noHit.length, 0, "英文别名必须按词边界匹配，不做子串匹配");

  // 同角色多皮肤反向联带：命中皮肤 eden_biker 时也带回基础 eden
  const skin = recallCharactersForQuery("eden biker", { loraTarget: wanTarget });
  assert.ok(skin.some((e) => e.key === "eden_biker"));
  assert.ok(skin.some((e) => e.key === "eden"));

  // excludeKeys：已落盘角色卡的 claude 不返回，且不因联带误返回
  const claude = recallCharactersForQuery("画一张克劳德", { excludeKeys: cardKeys, loraTarget: wanTarget });
  assert.equal(claude.length, 0);
  const claudeNoExclude = recallCharactersForQuery("画一张克劳德", { loraTarget: wanTarget });
  assert.ok(claudeNoExclude.some((e) => e.key === "claude"));

  // loraTarget 过滤：同 anima 家族的 anima3.8b 与 anima3.8b-wan 均可解析；无关目标（krea）返回空
  const anima = recallCharactersForQuery("画一张伊甸", { loraTarget: animaTarget });
  assert.equal(anima.length, eden.length);
  assert.deepEqual(anima.map((e) => e.key), eden.map((e) => e.key));
  assert.equal(recallCharactersForQuery("画一张伊甸", { loraTarget: { backendId: "krea2", loraFamily: "krea" } }).length, 0);
  const noTarget = recallCharactersForQuery("画一张克劳德", {});
  assert.ok(noTarget.some((e) => e.key === "claude"), "不传 loraTarget 时不过滤 LoRA 可用性");

  // 上限：默认 16 条，可显式覆盖
  const capped = recallCharactersForQuery("画一张伊甸", { loraTarget: wanTarget });
  assert.ok(capped.length <= 16);
  assert.equal(recallCharactersForQuery("画一张伊甸", { loraTarget: wanTarget, maxResults: 3 }).length, 3);

  // 无副作用：连续调用结果一致，且词表未被修改
  const again = recallCharactersForQuery("画一张伊甸的海边照", { excludeKeys: cardKeys, loraTarget: wanTarget });
  assert.deepEqual(again.map((e) => e.key), eden.map((e) => e.key));
  assert.equal(recallCharactersForQuery("一个没有任何角色的风景", { loraTarget: wanTarget }).length, 0);

  // 真珠译名修正与青衣文件头主触发词回归断言
  const pearl = findCharacters("真珠");
  assert.deepEqual(pearl.map((e) => e.key), ["pearl"]);
  assert.equal(pearl[0]!.name, "真珠（崩铁）");
  assert.match(resolveCharacter("qingyi", animaTarget)!.inject, /^zzz qingyi, qingyi,/);
});
