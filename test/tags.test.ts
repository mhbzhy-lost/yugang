import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { CHARACTERS, findCharacter, listCharacters } from "../src/tools/characters.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createTagsTool } from "../src/tools/tags/tool.ts";
import { outfitNames, outfitSections, parseCharacterEntry, resolveCharacter, resolveCharacterOrOutfit } from "../src/tools/characters.ts";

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
import { expandDanbooruAliases, lookupGuide } from "../src/tools/tags/guides.ts";

/**
 * 带临时 danbooru.csv 的 tags 工具夹具：messages 与 loader 同款合并（工具专属回执 key 可断言）。
 * text() 返回拼接后的回执正文；names() 抽出 danbooru 行的 tag 名（按输出顺序）。
 */
function makeTags(csvLines: readonly string[] | null) {
  const dir = csvLines === null ? null : mkdtempSync(join(tmpdir(), "yugang-tags-"));
  const csvPath = csvLines === null ? join(tmpdir(), "nonexistent-danbooru.csv") : join(dir!, "danbooru.csv");
  if (csvLines !== null) writeFileSync(csvPath, csvLines.join("\n"), "utf8");
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
  mergeToolMessages(new Map([["tags", manifest]]), prompts.messages);
  const reg = createTagsTool(manifest, { prompts, tagsCsv: csvPath } as never);
  const exec = (args: Record<string, unknown>): Promise<string> =>
    reg.execute(args as never, {} as never, {} as never).then((res) => (res.output ?? []).map((b) => ("text" in b ? b.text : "")).join("\n"));
  const names = (text: string): string[] =>
    text.split("\n").filter((line) => /（[^（）]*，热度[\d,]+）$/.test(line)).map((line) => line.replace(/（[^（）]*，热度[\d,]+）$/, "").replace(/^\[danbooru\] /, ""));
  const cleanup = (): void => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  };
  return { reg, prompts, csvPath, exec, names, cleanup };
}

const escapeRe = (text: string): string => text.replace(/[.*+?^{}()|[\]\\]/g, "\\$&");
/** 批量回执里的段头（【词】独占一行）；速查手册自己的标题行不算段头。 */
const heads = (text: string): string[] =>
  text.split("\n").filter((line) => /^【.+?】$/.test(line) && line !== "【Anima 双人 / 遮挡构图速查】").map((line) => line.slice(1, -1));

test("tags 工具支持多词 token 全包含匹配（覆盖带括号/换词序的 Danbooru 角色 tag）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-tags-"));
  const csvPath = join(dir, "danbooru.csv");
  writeFileSync(
    csvPath,
    [
      'robin_(honkai:_star_rail),4,12000,"hsr_robin,知更鸟"',
      'robin_(one_piece),4,9500,"nico_robin"',
      'firefly_(honkai:_star_rail),4,25000,"sam"',
      'star_hair_ornament,0,40000,""',
    ].join("\n"),
    "utf8",
  );
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
    const reg = createTagsTool(manifest, { prompts, tagsCsv: csvPath } as never);

    const run = async (keyword: string): Promise<string> => {
      const res = await reg.execute({ keyword }, {} as never, {} as never);
      return res.output.map((b) => ("text" in b ? b.text : "")).join("\n");
    };

    // 换词序 / 省略括号与冒号也能命中
    const bySeries = await run("robin star rail");
    assert.match(bySeries, /robin_\(honkai:_star_rail\)/);
    assert.doesNotMatch(bySeries, /robin_\(one_piece\)/);

    const reversed = await run("honkai robin");
    assert.match(reversed, /robin_\(honkai:_star_rail\)/);

    // 跨 name 与 aliases 联合匹配
    const mixedAlias = await run("firefly sam");
    assert.match(mixedAlias, /firefly_\(honkai:_star_rail\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tags 总表不截断后端角色，且单条详情置顶展示同 LoRA/同角色变体（如遐蝶二套）", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
  const reg = createTagsTool(manifest, { prompts, tagsCsv: join(tmpdir(), "nonexistent.csv") } as never);
  const run = async (keyword?: string): Promise<string> => {
    const res = await reg.execute({ keyword } as never, {} as never, {} as never);
    return res.output.map((b) => ("text" in b ? b.text : "")).join("\n");
  };

  // 1. 平铺总表完整展示全部条目，不把靠后的角色腰斩
  const listText = await run("");
  assert.doesNotMatch(listText, /…$/);
  assert.match(listText, /castorice ·/);
  assert.match(listText, /castorice_gossamer ·/);
  assert.match(listText, /yaoguang ·/);

  // 2. 查「遐蝶」命中默认形态时，同系列首位必须立刻展示二套 castorice_gossamer
  const castoriceDetail = await run("遐蝶");
  assert.match(castoriceDetail, /castorice_gossamer · 遐蝶·Gossamer Flutter/);
  assert.match(castoriceDetail, /castorice_anima_v2\.safetensors/);

  // 3. 其他同 LoRA 多形态角色同样置顶展示变体
  const hyacineDetail = await run("hyacine");
  assert.match(hyacineDetail, /hyacine_cotton/);

  // 4. 多服装角色（如爱莉希雅 17 套）完整列出全部服装名，不腰斩；且不再逐段吐英文触发词
  const elysiaDetail = await run("elysia");
  assert.doesNotMatch(elysiaDetail, /另有.*段|…/);
  // 该夹具未并入工具专属文案，服装清单行退回模板原文（只列名字）；并入后的文案在下方 makeTags 用例断言
  assert.doesNotMatch(elysiaDetail, /ElysiaHi3, Ely_Fiv/);
  for (const outfit of ["Miss Pink Elf♪", "Herrscher of Human: Ego", "Golden Courtyard", "Summer 2026"]) {
    assert.ok(elysiaDetail.includes(outfit), `爱莉详情缺服装：${outfit}`);
  }
  assert.doesNotMatch(elysiaDetail, /gold geometric emblem|ElysiaHi3, Ely_Fiv/, "角色详情不应再吐大段英文触发词");
  assert.doesNotMatch((await run("爱莉")), /gold geometric emblem/, "中文名查爱莉同样不吐英文触发词");
  const edenDetail = await run("伊甸");
  assert.match(edenDetail, /Summer 2024/);
  assert.doesNotMatch(edenDetail, /gold-trimmed dark brown collar|…/);
});

test("tags 角色详情（并入工具文案后）：只列服装名与套数，不吐英文触发词；hint 教主模型把服装名写进 instruction", async () => {
  const t = makeTags(null);
  try {
    const elysia = await t.exec({ keyword: "爱莉" });
    assert.match(elysia, /可选服装（17 套）：Miss Pink Elf♪ · Summer Miss Elf♪ ·/);
    assert.match(elysia, / · Golden Courtyard/);
    assert.doesNotMatch(elysia, /gold geometric emblem|ElysiaHi3, Ely_|\{\{/);
    assert.match(elysia, /机械注入/);
    const eden = await t.exec({ keyword: "eden" });
    assert.match(eden, /可选服装（7 套）：Golden Diva · Crimson Carol · Flowing Rhyme · Summer 2024 · Golden Courtyard - Biker · Golden Courtyard - Dress · Evening Gown/);
    const castorice = await t.exec({ keyword: "castorice" });
    assert.match(castorice, /可选服装（1 套）：默认服装/);
    assert.doesNotMatch(castorice, /black tiara/);
    // 普通 danbooru 词 / 总表 / 构图速查行为不变
    assert.match(await t.exec({ keyword: "双人" }), /【Anima 双人 \/ 遮挡构图速查】/);
    assert.match(await t.exec({ keyword: "" }), /【LoRA 总表】/);
    await assert.rejects(() => t.exec({ keyword: "牵手" }), /danbooru\.csv/);
  } finally {
    t.cleanup();
  }
});

test("词表去截断：爱莉 17 套 / 伊甸 7 套完整服装段，零 … 残留，长 inject / tags 不再被 300 字符上限拒收", () => {
  const elysia = CHARACTERS.find((e) => e.key === "elysia")!;
  const eden = CHARACTERS.find((e) => e.key === "eden")!;
  assert.equal(elysia.name, "爱莉希雅（崩坏3 · 17 套）");
  assert.equal(eden.name, "伊甸（崩坏3 · 7 套）");
  // 第 0 段为基础外观，其后 17 / 7 套完整服装
  assert.equal(outfitSections(elysia).length, 17);
  assert.equal(outfitSections(eden).length, 7);
  assert.equal(elysia.inject, "ElysiaHi3, elysia (honkai impact), pointy elf ears");
  assert.equal(eden.inject, "EdenHi3, eden (honkai impact), yellow eyes with white pupils");
  // 全部词表文件零截断
  for (const entry of CHARACTERS) {
    for (const section of entry.sections) assert.doesNotMatch(section.tags, /…/, `${entry.key} / ${section.title} 仍有截断`);
  }
  // 超过 300 字符的 inject 与 tags 均可通过解析
  const long = parseCharacterEntry(
    validRaw({
      inject: "x".repeat(400),
      sections: [
        { title: "基础外观", tags: "y".repeat(400) },
        { title: "A", tags: "z".repeat(1200) },
      ],
    }),
    "long[0]",
  );
  assert.equal(long.inject.length, 400);
  assert.equal(long.sections[1]!.tags.length, 1200);
  // 空 inject / 空 tags 仍拒绝
  assert.throws(() => parseCharacterEntry(validRaw({ inject: "  " }), "e[0]"), /inject/);
  assert.throws(() => parseCharacterEntry(validRaw({ sections: [{ title: "A", tags: " " }] }), "e[1]"), /tags/);
  assert.throws(() => parseCharacterEntry(validRaw({ inject: 1 }), "e[2]"), /inject/);
});

test("resolveCharacter 的 outfit：命中服装段时机械注入该套完整触发词，不混入默认外观；未知 outfit 明确报错", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const ego = resolveCharacter("elysia", target, "Herrscher of Human: Ego")!;
  assert.ok(ego.lora);
  assert.match(ego.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\)/);
  assert.doesNotMatch(ego.inject, /Ely_One|low ponytail, pointy elf ears, feather hair ornament$/);
  // 别名（编号 / 中文 / 去符号）与大小写、首尾空白不敏感
  for (const name of ["Ely_Fiv", "ely_fiv ", "人之律者", "HERRSCHER OF HUMAN", "miss pink elf", "Miss Pink Elf♪", "夏日泳装", "Golden Courtyard", "黄金庭院", "ely_svt"]) {
    const hit = resolveCharacter("elysia", target, name);
    assert.ok(hit, `爱莉 outfit「${name}」应命中`);
    assert.notEqual(hit.inject, resolveCharacter("elysia", target)!.inject);
  }
  assert.match(resolveCharacter("elysia", target, "Miss Pink Elf♪")!.inject, /^ElysiaHi3, Ely_One, /);
  assert.match(resolveCharacter("elysia", target, "黄金庭院")!.inject, /Ely_Svt/);
  assert.match(resolveCharacter("eden", target, "Golden Diva")!.inject, /^EdenHi3, Edn_1, /);
  assert.match(resolveCharacter("eden", target, "机车")!.inject, /Edn_5|biker/i);
  // 不含角色主触发词的分部位段：前置 entry.inject
  const head = resolveCharacter("castorice", target, "默认服装")!;
  assert.equal(head.inject, `${findCharacter("castorice")!.inject}, ${outfitSections(findCharacter("castorice")!)[0]!.tags}`);
  // 未知 outfit：显式标识而非静默回退
  const miss = resolveCharacterOrOutfit("elysia", target, "不存在的衣服");
  assert.equal(miss.ok, false);
  if (!miss.ok) {
    assert.equal(miss.reason, "outfit");
    assert.deepEqual(outfitNames(miss.entry!).slice(0, 2), ["Miss Pink Elf♪", "Summer Miss Elf♪"]);
  }
  assert.equal(resolveCharacter("elysia", target, "不存在的衣服"), undefined);
  assert.equal(resolveCharacterOrOutfit("no_such_key", target, undefined).ok, false);
  assert.equal(resolveCharacterOrOutfit("elysia", target, "").ok, true, "空 outfit 等同不传");
});

test("tags：category 过滤 danbooru 分类（general 过滤掉 character / artist / copyright / meta），非法值以 tool 错误返回", async () => {
  // wing 不在任何角色 / 风格 key 或别名里，保证走 danbooru 路径
  assert.equal(findCharacter("wing"), undefined);
  const t = makeTags([
    'wing_(artist),1,20000,""',
    'wing_hair_ornament,0,40000,""',
    'wing_(series),3,8000,""',
    'hoshino_(wing),4,30000,""',
    'wing,5,600,""',
  ]);
  try {
    // 不过滤：精确 → 词段边界（按热度）→ 其余
    assert.deepEqual(t.names(await t.exec({ keyword: "wing" })), ["wing", "wing_hair_ornament", "hoshino_(wing)", "wing_(artist)", "wing_(series)"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: "general" })), ["wing_hair_ornament"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: "character" })), ["hoshino_(wing)"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: "artist" })), ["wing_(artist)"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: "copyright" })), ["wing_(series)"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: "meta" })), ["wing"]);
    // 大小写 / 首尾空白不敏感；空串等于不过滤
    assert.deepEqual(t.names(await t.exec({ keyword: "wing", category: " General " })), ["wing_hair_ornament"]);
    assert.equal(t.names(await t.exec({ keyword: "wing", category: "" })).length, 5);
    // 非法分类：以 tool 错误返回模型，不静默当成不过滤
    await assert.rejects(() => t.exec({ keyword: "wing", category: "generalx" }), new RegExp(escapeRe(t.prompts.messages["tags_category_invalid"]!)));
    await assert.rejects(() => t.exec({ keyword: "wing", category: 0 }), new RegExp(escapeRe(t.prompts.messages["tags_category_invalid"]!)));
    // category 只作用于 danbooru：LoRA 条目照常命中
    const elysia = await t.exec({ keyword: "elysia", category: "general" });
    assert.match(elysia, /Elysia_Hi3_Part01_Anima-01\.safetensors/);
  } finally {
    t.cleanup();
  }
});

test("tags：按 _ 切分的完整词段命中排在子串 / 前缀命中之前（查 side：from_side 在 outside、sidelocks 之前）", async () => {
  assert.equal(findCharacter("side"), undefined);
  const t = makeTags([
    'outside,0,90000,""',
    'sidelocks,0,80000,""',
    'inside,0,70000,""',
    'from_side,0,5000,""',
    'on_side,0,4000,""',
    'side_view,0,300,""',
    'countryside,0,100000,""',
    'profile,0,60000,"side face"',
  ]);
  try {
    // 词段边界桶（from_side / on_side / side_view）整体排在更热的前缀桶（sidelocks）与
    // 子串 / 别名桶（countryside / outside / inside / profile←别名 side face）之前；各桶内按热度
    assert.deepEqual(t.names(await t.exec({ keyword: "side" })), ["from_side", "on_side", "side_view", "sidelocks", "countryside", "outside", "inside", "profile"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "side", category: "general" })), ["from_side", "on_side", "side_view", "sidelocks", "countryside", "outside", "inside", "profile"]);
    // 精确命中仍排最前
    assert.equal(t.names(await t.exec({ keyword: "from_side" }))[0], "from_side");
  } finally {
    t.cleanup();
  }
});

test("tags：中文 / 直译习语自动映射到标准 danbooru tag 并按映射顺序置于最前（背人→piggyback、背后抱→hug_from_behind、侧视图→from_side）", async () => {
  const t = makeTags([
    'arm_hugging,0,30000,""',
    'backpack,0,70000,""',
    'back,0,60000,""',
    'profile,0,50000,""',
    'on_side,0,40000,""',
    'hug_from_behind,0,15000,""',
    'piggyback,0,12000,""',
    'from_side,0,90000,""',
    'side,0,99000,""',
    'sidecar,0,80000,""',
  ]);
  try {
    // 背人 → piggyback（CSV 里没有「背人」字面，全靠映射）
    assert.deepEqual(t.names(await t.exec({ keyword: "背人" })), ["piggyback"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "背着" })), ["piggyback"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "carry on back" })), ["piggyback"]);
    // 背后抱 → hug_from_behind 在前、arm_hugging 在后：按映射表顺序（主概念在前），不按热度（arm_hugging 更热）
    assert.deepEqual(t.names(await t.exec({ keyword: "背后抱" })), ["hug_from_behind", "arm_hugging"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "从背后抱" })), ["hug_from_behind", "arm_hugging"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "back hug" })), ["hug_from_behind", "arm_hugging"]);
    // 侧视图 → from_side / profile / on_side 置顶，再补足常规召回
    assert.deepEqual(t.names(await t.exec({ keyword: "侧视图" })), ["from_side", "profile", "on_side"]);
    assert.deepEqual(t.names(await t.exec({ keyword: "side view" })), ["from_side", "profile", "on_side"]);
    // 映射词去重后补足常规召回：查 profile（本身就是精确命中）不重复出现
    assert.deepEqual(t.names(await t.exec({ keyword: "侧脸" })), ["from_side", "profile", "on_side"]);
    // 映射了但 CSV 里没有该 tag：退回常规召回 / 没有的回执，不报错
    assert.match(await t.exec({ keyword: "公主抱" }), new RegExp(escapeRe(t.prompts.messages["tags_none"]!).replace("\\{\\{keyword\\}\\}", "公主抱")));
    // 未映射、也不是角色别名的中文词照常走常规路径（没有就回 tags_none）
    assert.equal(findCharacter("围巾"), undefined);
    assert.match(await t.exec({ keyword: "围巾" }), /词表里没有「围巾」/);
    // expandDanbooruAliases 纯函数：英文不做子串、空串无命中、中文子串命中、输出已去重且顺序稳定
    assert.deepEqual(expandDanbooruAliases("side"), []);
    assert.deepEqual(expandDanbooruAliases(""), []);
    assert.deepEqual(expandDanbooruAliases("   "), []);
    assert.deepEqual(expandDanbooruAliases("公主抱她"), ["princess_carry"]);
    assert.deepEqual(expandDanbooruAliases("３/４"), ["three-quarter_view", "from_side"]);
    assert.deepEqual(expandDanbooruAliases("依偎"), ["cuddling", "spooning", "lying", "on_side"]);
    assert.deepEqual(expandDanbooruAliases("贴身相拥"), ["spooning"]);
  } finally {
    t.cleanup();
  }
});

test("tags：keywords 批量查词分段汇总（LoRA 角色 + 中文动作词 + 英文 tag），合并去重；超 10 项 / 单项超长 / 非法类型以 tool 错误返回", async () => {
  const t = makeTags([
    'outside,0,90000,""',
    'sidelocks,0,80000,""',
    'inside,0,70000,""',
    'from_side,0,5000,""',
    'on_side,0,4000,""',
    'side_view,0,300,""',
    'piggyback,0,12000,""',
    'cat_ears,0,30000,""',
  ]);
  const tooLong = new RegExp(escapeRe(t.prompts.messages["tags_keyword_too_long"]!));
  const tooMany = new RegExp(escapeRe(t.prompts.messages["tags_too_many_keywords"]!));
  const invalid = new RegExp(escapeRe(t.prompts.messages["tags_keywords_invalid"]!));
  try {
    // 一轮返回三段，顺序 = 传入顺序，段头为【词】
    const batch = await t.exec({ keywords: ["elysia", "背人", "side"] });
    assert.deepEqual(heads(batch), ["elysia", "背人", "side"]);
    const [elysiaPart, piggyPart, sidePart] = batch.split(/^【.+?】$/m).slice(1);
    assert.match(elysiaPart!, /Elysia_Hi3_Part01_Anima-01\.safetensors/);
    assert.match(elysiaPart!, /同系列/);
    assert.deepEqual(t.names(piggyPart!), ["piggyback"]);
    // 每段 danbooru 最多 5 条，保持输出精炼
    assert.equal(t.names(sidePart!).length, 5);
    assert.deepEqual(t.names(sidePart!), ["from_side", "on_side", "side_view", "sidelocks", "outside"]);
    // 单条 keyword 仍是 10 条上限（向后兼容）
    assert.equal(t.names(await t.exec({ keyword: "side" })).length, 6);

    // keyword 与 keywords 同传：合并去重（大小写 / 空白不敏感），keyword 排最前
    const merged = await t.exec({ keyword: "elysia", keywords: ["Elysia ", "背人", "side"] });
    assert.deepEqual(heads(merged), ["elysia", "背人", "side"]);
    const merged2 = await t.exec({ keyword: "cat_ears", keywords: ["elysia"] });
    assert.deepEqual(heads(merged2), ["cat_ears", "elysia"]);
    // 列表词 / 构图主题 / 空结果在批量里同样按段返回
    const mixed = await t.exec({ keywords: ["双人", "lora", "zzz_no_such_tag_xyz"] });
    assert.deepEqual(heads(mixed), ["双人", "lora", "zzz_no_such_tag_xyz"]);
    assert.match(mixed, /【Anima 双人 \/ 遮挡构图速查】/);
    assert.match(mixed, /【LoRA 总表】/);
    // category 对批量每段生效
    const general = await t.exec({ keywords: ["side", "背人"], category: "general" });
    assert.equal(t.names(general).length, 6);

    // 超过 10 项（含与 keyword 合并后超过）：tool 错误
    await assert.rejects(() => t.exec({ keywords: Array.from({ length: 11 }, (_, i) => `tag_${i}`) }), tooMany);
    await assert.rejects(() => t.exec({ keyword: "elysia", keywords: Array.from({ length: 10 }, (_, i) => `tag_${i}`) }), tooMany);
    // 恰好 10 项可用
    assert.equal(heads(await t.exec({ keywords: Array.from({ length: 10 }, (_, i) => `tag_${i}`) })).length, 10);
    // 单项超长（> 80）：原 tags_keyword_too_long；恰好 80 可用
    await assert.rejects(() => t.exec({ keywords: ["x".repeat(81)] }), tooLong);
    await assert.rejects(() => t.exec({ keywords: ["elysia", "x".repeat(81)] }), tooLong);
    assert.match(await t.exec({ keywords: ["x".repeat(80)] }), /词表里没有/);
    // 非法类型 / 空数组 / 空串项 / 非字符串项：tool 错误，不静默丢弃
    await assert.rejects(() => t.exec({ keywords: "elysia" }), invalid);
    await assert.rejects(() => t.exec({ keywords: [] }), invalid);
    await assert.rejects(() => t.exec({ keywords: ["  "] }), invalid);
    await assert.rejects(() => t.exec({ keywords: ["elysia", 42] }), invalid);
    await assert.rejects(() => t.exec({ keywords: [null] }), invalid);
    await assert.rejects(() => t.exec({ keywords: {} }), invalid);
    // keyword 自身长度规则不变（200）
    await assert.rejects(() => t.exec({ keyword: "x".repeat(201) }), tooLong);
    assert.match(await t.exec({ keyword: "x".repeat(200) }), /词表里没有/);
  } finally {
    t.cleanup();
  }
});

test("tags：批量模式下 danbooru.csv 缺失只影响走到词表那一级的分段（LoRA 条目 / 构图速照常返回），单条仍抛 tags_empty", async () => {
  const t = makeTags(null);
  const text = await t.exec({ keywords: ["elysia", "双人", "cat_ears"] });
  assert.deepEqual(heads(text), ["elysia", "双人", "cat_ears"]);
  assert.match(text, /Elysia_Hi3_Part01_Anima-01\.safetensors/);
  assert.match(text, /【Anima 双人 \/ 遮挡构图速查】/);
  assert.match(text, new RegExp(escapeRe(t.prompts.messages["tags_empty"]!)));
  await assert.rejects(() => t.exec({ keyword: "cat_ears" }), /danbooru\.csv/);
  // keyword 与 keywords 合并后去重：elysia 只出现一段
  const merged = await t.exec({ keyword: "elysia", keywords: ["elysia"] });
  assert.equal([...merged.matchAll(/^【elysia】$/gm)].length, 1);
});

test("tags：双人 / 遮挡等构图主题返回 Anima 双人/遮挡构图速查，且绝不误拦任何现有角色 / 风格 key", async () => {
  const t = makeTags(null);
  const topics = ["双人", "多人", "两人", "同框", "互动", "遮挡", "视角", "构图", "构图指南", "双人构图", "多人构图", "双人互动", "双人构图指南", "姿势", "动作", "站位", "dual", "duo", "couple", "occlusion", "overlap", "pose", "camera", "view", "angle", "framing", "composition", "interaction", "multi", "multiple"];
  const needles = [
    "【Anima 双人 / 遮挡构图速查】",
    "人数 tag → 场景与视角 → 每人独立英文整句 + 空间锚定 → 互动收尾",
    "standing_side_by_side, looking_at_another, holding_hands → On the left, ... / On the right, ...",
    "piggyback → Carrying her in front, ... / Riding on her back, ...",
    "hug_from_behind, three-quarter view",
    "Standing in front, ... / Hugging her from behind, partially visible behind her shoulder, wrapping arms around her waist, ...",
    "lying, on_side, from_side, cuddling, spooning → In the foreground closer to the viewer, ... / Lying closely behind her, ...",
    "princess_carry（公主抱）", "lap_pillow（膝枕）", "arm_hugging（挽手）", "forehead-to-forehead（额头相抵）", "spooning（贴身相拥卧）", "interlocked_fingers（十指相扣）",
    "1-LoRA 三类用法", "① 角色 LoRA + 普通人", "② 单 LoRA 多角色", "③ 风格 LoRA + 双人",
  ];
  // 1. 每个主题词都返回同一份手册，不依赖 danbooru.csv
  for (const topic of topics) {
    const text = await t.exec({ keyword: topic });
    for (const needle of needles) assert.ok(text.includes(needle), `主题「${topic}」的速查缺段落：${needle}`);
  }
  // 2. 纯函数：精确 / 归一化匹配（全角、大小写、首尾空白、下划线折空格），不做子串 / 模糊
  assert.ok(lookupGuide("ＰＯＳＥ"));
  assert.ok(lookupGuide(" Camera "));
  assert.ok(lookupGuide("Couple"));
  assert.ok(lookupGuide("双人"));
  assert.equal(lookupGuide("cat_ears"), null);
  assert.equal(lookupGuide("双"), null);
  assert.equal(lookupGuide("双人xxxx"), null);
  assert.equal(lookupGuide("camera_holder"), null);
  assert.equal(lookupGuide(""), null);
  assert.equal(lookupGuide("   "), null);
  // 3. 主题词与角色 / 风格词表的 key、match 别名零交集：任何现有条目都不会被构图主题词拦截
  for (const entry of listCharacters()) {
    assert.equal(lookupGuide(entry.key), null, `构图主题词撞了角色 key：${entry.key}`);
    for (const alias of entry.match) assert.equal(lookupGuide(alias), null, `构图主题词撞了 ${entry.key} 的别名：${alias}`);
    const detail = await t.exec({ keyword: entry.key });
    assert.doesNotMatch(detail, /构图速查/, `查 ${entry.key} 被构图指南误拦`);
    assert.match(detail, /\.safetensors/, `查 ${entry.key} 应返回 LoRA 条目`);
  }
  // findCharacter 在 lookupGuide 之前：中文名 / 英文 key 查询照旧
  assert.match(await t.exec({ keyword: "爱莉希雅" }), /Elysia_Hi3_Part01_Anima-01\.safetensors/);
  assert.match(await t.exec({ keyword: "hsr" }), /HSR Anima\.safetensors/);
  assert.doesNotMatch(await t.exec({ keyword: "hsr" }), /构图速查/);
  // 4. 构图主题在 keywords 批量里同样按段返回
  const batch = await t.exec({ keywords: ["双人", "遮挡"] });
  assert.deepEqual(heads(batch), ["双人", "遮挡"]);
  assert.equal([...batch.matchAll(/【Anima 双人 \/ 遮挡构图速查】/g)].length, 2);
});

test("tags 文档与 Schema 契约：keyword 向后兼容，keywords / category 为可选新参；文案同步且无过时说法", () => {
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "schema.json"), "utf8")) as {
    parameters: { type: string; required?: string[]; properties: Record<string, Record<string, unknown>> };
  };
  assert.equal(schema.parameters.type, "object");
  assert.equal(schema.parameters.required, undefined, "三个参数都必须可选");
  const props = schema.parameters.properties;
  assert.deepEqual(Object.keys(props), ["keyword", "keywords", "category"]);
  const keyword = props["keyword"] ?? {};
  assert.equal(keyword["type"], "string");
  assert.equal(keyword["maxLength"], 200);
  const keywords = props["keywords"] ?? {};
  assert.equal(keywords["type"], "array");
  assert.equal(keywords["minItems"], 1);
  assert.equal(keywords["maxItems"], 10);
  assert.deepEqual(keywords["items"], { type: "string", maxLength: 80 });
  const category = props["category"] ?? {};
  assert.equal(category["type"], "string");
  assert.deepEqual(category["enum"], ["general", "artist", "copyright", "character", "meta"]);
  // 四个新回执 key 都有文案（且都被 tool.ts 引用，死文案由 prompts.test 守卫）
  for (const key of ["tags_batch_head", "tags_keywords_invalid", "tags_too_many_keywords", "tags_category_invalid", "tags_character_outfits"]) {
    assert.match(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8"), new RegExp(`"${key}"\\s*:`));
  }
  // TOOL.md：过时文案已修正，新能力与构图速查用法有说明
  const toolMd = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "TOOL.md"), "utf8");
  assert.doesNotMatch(toolMd, /姿态线忽略|fast\/ref 直出生效/);
  // draw 已收敛为自然语言 instruction：tags 文档教的是把角色名/画风名写进 instruction，不再教主模型传 13 个 draw 参数
  assert.match(toolMd, /draw 只收自然语言 `instruction`/);
  assert.doesNotMatch(toolMd, /`characters\[i\]\.character=<key>`|`style=<key>`|`layout`（`left_right`/);
  assert.match(toolMd, /机械注入/, "tags/TOOL.md 须说明触发词与服装词由宿主机械注入");
  for (const needle of ["keywords=[...]", "`category`", "背人→piggyback", "背后抱→hug_from_behind", "侧视图→from_side", 'tags(keyword="双人")', 'tags(keyword="遮挡")', "Anima 双人 / 遮挡构图速查"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺说明：${needle}`);
  }
  // draw/TOOL.md：只教自然语言 instruction / ref / reset 三参数，不再教 13 个底层参数；保留先查 tags 的提示
  const drawMd = readFileSync(join(REPO_ROOT, "src", "tools", "draw", "TOOL.md"), "utf8");
  for (const needle of ["`instruction`", "`ref`", "`reset`", "先用 tags", "原样保留群友点名的要求", "不要编"]) {
    assert.ok(drawMd.includes(needle), `draw/TOOL.md 缺：${needle}`);
  }
  assert.doesNotMatch(drawMd, /`characters\[i\]`|`placement="left"`|4 段式|On the left \/ On the right|姿态线忽略|暂时屏蔽|切勿传 `characters`/);
  const guideText = lookupGuide("双人")!;
  assert.match(guideText, /instruction/);
  assert.match(guideText, /left_right/);

  // prompt/drawer-tool.json / prompt/drawer.md / guides.ts 四向构图（placement + framing + spacing）与 prompt 分工一致性断言
  // （主模型 draw/schema.json 只剩 instruction / ref / reset，底层参数全部由云端 drawer 承载）
  const drawerSchema = JSON.parse(readFileSync(join(REPO_ROOT, "prompt", "drawer-tool.json"), "utf8")) as {
    parameters: { properties: Record<string, { enum?: unknown; description?: string }> };
  };
  const placementProp = drawerSchema.parameters.properties["placement"];
  assert.deepEqual(placementProp?.enum, ["center", "left", "center_left", "center_right", "right"]);
  assert.match(placementProp?.description ?? '', /center_left/);
  assert.match(placementProp?.description ?? '', /center_right/);
  const framingProp = drawerSchema.parameters.properties["framing"];
  assert.deepEqual(framingProp?.enum, ["normal", "wide", "very_wide"]);
  assert.match(framingProp?.description ?? "", /very_wide/);
  assert.match(drawerSchema.parameters.properties["prompt"]?.description ?? "", /人数/);
  assert.match(framingProp?.description ?? "", /placement/);
  assert.match(drawerSchema.parameters.properties["spacing"]?.description ?? "", /placement/);
  const drawerMd = readFileSync(join(REPO_ROOT, "prompt", "drawer.md"), "utf8");
  for (const needle of ["`layout`", "`framing`", "`spacing`", "`placement`", "`left_right`", "`top_bottom`", "`foreground_background`", "`wide`", "`very_wide`", "`apart`", "另一侧留白环境"]) {
    assert.ok(drawerMd.includes(needle), `prompt/drawer.md 缺四向构图说明：${needle}`);
  }
  // 手册把四向构图讲成中文说法 + 括注底层档位，主模型只需写进 instruction
  for (const needle of ["left_right", "very_wide", "apart", "靠左", "靠右", "分列两边", "超远景"]) {
    assert.ok(guideText.includes(needle), `构图速查手册缺：${needle}`);
  }
  // tags/TOOL.md：不再教主模型传构图参数，只教把构图拓扑用中文写进 instruction，并保留构图速查入口
  for (const needle of ["双人 / 遮挡构图速查", "背人", "背后抱", "靠左留白", "tags(keyword=\"遮挡\")"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺双人构图同步说明：${needle}`);
  }
  // 回执文案与构图速查手册：统一指向 draw 的 instruction，不再教主模型给 draw 传 character=/style=/characters/layout/framing/spacing/placement
  const tagsMessages = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8");
  for (const key of ["tags_character_hint", "tags_style_hint", "tags_list_hint"]) {
    const line = tagsMessages.split("\n").find((l) => l.includes(`"${key}"`)) ?? "";
    assert.match(line, /instruction/, `${key} 应指向 draw 的 instruction`);
    assert.ok(!/character=<key>|style=<key>/.test(line), `${key} 不得再教传 character=/style=：${line}`);
  }
  const legacyParams = /character\s*=\s*<key>|style\s*=\s*<key>|characters\[i\]|characters（2 项|framing\s*=|spacing\s*=|placement\s*=|layout（left_right|传 characters|传 character|传 style|只传 style/;
  assert.doesNotMatch(guideText, legacyParams, "构图速查手册不得再教主模型传旧 draw 参数");
  assert.match(guideText, /instruction/);
  assert.match(guideText, /left_right|左右并排/);
  assert.match(guideText, /piggyback/);
});
