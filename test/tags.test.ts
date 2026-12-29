import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { CHARACTERS, findCharacter, listCharacters } from "../src/tools/characters.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createTagsTool, displayTag, load, normalizeKeyword } from "../src/tools/tags/tool.ts";
import { outfitSections, parseCharacterEntry, resolveCharacterParts } from "../src/tools/characters.ts";

/** 旧签名兼容包装：真源为 resolveCharacterParts（ok=false 视为 undefined）。 */
const resolveCharacter = (...args: Parameters<typeof resolveCharacterParts>) => {
  const res = resolveCharacterParts(...args);
  return res.ok ? res.resolved : undefined;
};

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
import { lookupGuide } from "../src/tools/tags/guides.ts";

/**
 * 受控 danbooru.csv 夹具（`name,category,count,aliases`）：五类各放几条，用于验证加载期保留
 * cat=0 通用（count >= 1000）/ cat=1 画师 / cat=3 作品 / cat=4 角色（后三类不设 1000 门槛），
 * cat=0 冷门（< 1000）与 cat=5 元信息被丢弃。csvLines 传 null 表示不给词表文件（模拟 danbooru.csv 缺失）。
 */
const CSV_LINES = [
  "1girl,0,9000000,\"1girls, one girl\"",
  "wlop,1,12000,\"",
  "ask_(askzy),1,8000,\"askzy\"",
  "small_artist,1,50,\"",
  "honkai_(series),3,5000,\"",
  "blue_archive,3,7000,\"",
  "elysia_(honkai),4,3000,\"",
  "himeko_(honkai:_star_rail),4,2500,\"",
  "cat_ears,0,400000,\"",
  "rare_pose,0,999,\"",
  "score_9,5,9999999,\"",
  "bad,0,1,",
];

/** 写临时 danbooru.csv（每条用例独立路径，绕开 tool.ts 的按路径缓存）；csvLines 为 null 时不写文件。 */
function writeCsv(csvLines: readonly string[] | null): string {
  const dir = mkdtempSync(join(tmpdir(), "yg-tags-csv-"));
  const csvPath = join(dir, "danbooru.csv");
  if (csvLines !== null) writeFileSync(csvPath, csvLines.join("\n") + "\n");
  return csvPath;
}

/**
 * tags 工具夹具：messages 与 loader 同款合并（工具专属回执 key 可断言）。exec() 返回拼接后的回执正文。
 * 默认带受控 danbooru.csv；传 null 模拟词表缺失。
 */
function makeTags(csvLines: readonly string[] | null = CSV_LINES) {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
  mergeToolMessages(new Map([["tags", manifest]]), prompts.messages);
  const csvPath = writeCsv(csvLines);
  const reg = createTagsTool(manifest, { prompts, tagsCsv: csvPath } as never);
  const exec = (args: Record<string, unknown>): Promise<string> =>
    reg.execute(args as never, {} as never, {} as never).then((res) => (res.output ?? []).map((b) => ("text" in b ? b.text : "")).join("\n"));
  const cleanup = (): void => rmSync(join(csvPath, ".."), { recursive: true, force: true });
  return { reg, prompts, exec, cleanup };
}

const escapeRe = (text: string): string => text.replace(/[.*+?^{}()|[\]\\]/g, "\\$&");
/** Danbooru 词条四类合法标注（通用 / 画师 / 作品 / 角色）。 */
const CATEGORY_LABEL = /（通用，热度|（画师，热度|（作品，热度|（角色，热度/;
/** 批量回执里的段头（【词】独占一行）；速查手册标题行与组名标签行不算段头。 */
const NON_HEAD = /^【(Anima 双人 \/ 遮挡构图速查|AI 娘|崩坏3rd|崩坏：星穹铁道|碧蓝档案|明日方舟 \/ 终末地|绝区零|原神|蓝色星原|鸣潮|风格)】$/;
const heads = (text: string): string[] =>
  text.split("\n").filter((line) => /^【.+?】$/.test(line) && !NON_HEAD.test(line)).map((line) => line.slice(1, -1));

test("tags 总表不截断后端角色，且单条详情置顶展示同 LoRA/同角色变体（如遐蝶二套）", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
  mergeToolMessages(new Map([["tags", manifest]]), prompts.messages);
  const reg = createTagsTool(manifest, { prompts } as never);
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

  // 2. 查「遐蝶」同时列出全部皮肤条目（castorice 与 castorice_gossamer）
  const castoriceDetail = await run("遐蝶");
  assert.match(castoriceDetail, /castorice · 遐蝶/);
  assert.match(castoriceDetail, /castorice_gossamer · 遐蝶·Gossamer Flutter/);
  assert.match(castoriceDetail, /castorice_anima_v2\.safetensors/);

  // 3. 其他同 LoRA 多皮肤角色同样一次列出全部皮肤
  const hyacineDetail = await run("hyacine");
  assert.match(hyacineDetail, /hyacine_cotton/);

  // 4. 多皮肤角色（如爱莉希雅 17 套）一次列出全部独立皮肤 key，且不吐英文触发词
  const elysiaDetail = await run("elysia");
  assert.doesNotMatch(elysiaDetail, /另有.*段|…/);
  assert.doesNotMatch(elysiaDetail, /ElysiaHi3, Ely_Fiv/);
  for (const skinKey of ["elysia ·", "elysia_herrscher_of_human ·", "elysia_golden_courtyard ·", "elysia_summer_2026 ·"]) {
    assert.ok(elysiaDetail.includes(skinKey), `爱莉多皮肤列表缺：${skinKey}`);
  }
  assert.doesNotMatch(elysiaDetail, /gold geometric emblem|ElysiaHi3, Ely_Fiv/, "角色详情不应再吐大段英文触发词");
  assert.doesNotMatch((await run("爱莉")), /gold geometric emblem/, "中文名查爱莉同样不吐英文触发词");
  const edenDetail = await run("伊甸");
  assert.match(edenDetail, /eden_summer_2024/);
  assert.doesNotMatch(edenDetail, /gold-trimmed dark brown collar|…/);
});

test("tags 角色检索（并入工具文案后）：多皮肤角色一次列全部皮肤，单皮肤角色报可注入部件，不吐英文触发词", async () => {
  const t = makeTags(null);
  try {
    const elysia = await t.exec({ keyword: "爱莉" });
    assert.match(elysia, /【角色皮肤】「爱莉」共有 17 个皮肤条目/);
    assert.match(elysia, /elysia_herrscher_of_human/);
    assert.match(elysia, /elysia_golden_courtyard/);
    assert.doesNotMatch(elysia, /gold geometric emblem|ElysiaHi3, Ely_|\{\{/);
    const eden = await t.exec({ keyword: "eden" });
    assert.match(eden, /【角色皮肤】「eden」共有 7 个皮肤条目/);
    assert.match(eden, /eden_evening_gown/);
    const castorice = await t.exec({ keyword: "castorice" });
    assert.match(castorice, /【角色皮肤】「castorice」共有 2 个皮肤条目/);
    assert.match(castorice, /castorice_gossamer/);
    const castoriceGossamer = await t.exec({ keyword: "castorice_gossamer" });
    assert.match(castoriceGossamer, /可注入部件：人物 \/ 衣服/);
    assert.doesNotMatch(castoriceGossamer, /black tiara/);
    // 画风条目照常命中并带风格 hint
    const hsr = await t.exec({ keyword: "hsr" });
    assert.match(hsr, /【风格】/);
    assert.match(hsr, /HSR Anima\.safetensors/);
    assert.doesNotMatch(hsr, /可选服装/);
    // 总表 / 构图速查 / 词表缺失行为不变：LoRA 条目命中与构图速查先于 danbooru 词表，不受词表缺失影响；
    // 走到 danbooru 那一级才发现词表缺失 → tags_empty
    assert.match(await t.exec({ keyword: "双人" }), /【Anima 双人 \/ 遮挡构图速查】/);
    assert.match(await t.exec({ keyword: "" }), /【LoRA 总表】/);
    assert.equal(findCharacter("qqqq"), undefined);
    await assert.rejects(() => t.exec({ keyword: "qqqq" }), /danbooru\.csv/);
    // 批量：词表缺失只影响走到 danbooru 那一级的分段，其余分段照常
    const batch = await t.exec({ keywords: ["elysia", "qqqq"] });
    assert.deepEqual(heads(batch), ["elysia", "qqqq"]);
    assert.match(batch, /Elysia_Hi3_Part01_Anima-01\.safetensors/);
    assert.match(batch, /danbooru\.csv/);
  } finally {
    t.cleanup();
  }
});

test("tags danbooru：加载期保留 通用(0, count>=1000) / 画师(1) / 作品(3) / 角色(4)，冷门通用与 cat=5 元信息被丢弃", () => {
  const csvPath = writeCsv(CSV_LINES);
  const rows = load(csvPath);
  assert.deepEqual(rows.map((r) => r.name).sort(), [
    "1girl",
    "ask_(askzy)",
    "blue_archive",
    "cat_ears",
    "elysia_(honkai)",
    "himeko_(honkai:_star_rail)",
    "honkai_(series)",
    "small_artist",
    "wlop",
  ]);
  assert.ok(rows.every((r) => r.category === 0 || r.category === 1 || r.category === 3 || r.category === 4));
  assert.ok(rows.filter((r) => r.category === 0).every((r) => r.count >= 1000));
  rmSync(join(csvPath, ".."), { recursive: true, force: true });
});

test("tags danbooru：画师词条渲染带 @ 前缀，高频通用 tag 可查，冷门通用 / 元信息查不到；category 接受四值拒 meta", async () => {
  const t = makeTags();
  try {
    // 画师：回执带 @，查 @wlop 与 wlop 等价
    assert.equal(displayTag({ name: "wlop", category: 1 }), "@wlop");
    assert.equal(displayTag({ name: "ask_(askzy)", category: 1 }), "@ask_(askzy)");
    assert.equal(displayTag({ name: "honkai_(series)", category: 3 }), "honkai_(series)");
    assert.equal(normalizeKeyword("@Wlop"), "wlop");
    const wlop = await t.exec({ keyword: "wlop" });
    assert.match(wlop, /\[danbooru\] @wlop（画师，热度12,000）/);
    const atWlop = await t.exec({ keyword: "@wlop" });
    assert.equal(atWlop, wlop);
    assert.match(await t.exec({ keyword: "@ask_(askzy)" }), /@ask_\(askzy\)（画师/);
    // 别名也能命中；低热度画师（count=50）保留
    assert.match(await t.exec({ keyword: "askzy" }), /@ask_\(askzy\)/);
    assert.match(await t.exec({ keyword: "small_artist" }), /@small_artist（画师，热度50）/);

    // 作品 / 角色不带 @，按类别标注
    const honkai = await t.exec({ keyword: "honkai" });
    assert.match(honkai, /honkai_\(series\)（作品，热度5,000）/);
    assert.match(honkai, /elysia_\(honkai\)（角色，热度3,000）/);
    assert.doesNotMatch(honkai, /@/);
    // 单条最多 10 条
    const lines = (await t.exec({ keyword: "a" })).split("\n");
    assert.ok(lines.length <= 10 && lines.length > 0, `单条最多 10 条，实际 ${lines.length}`);
    assert.ok(lines.every((line) => CATEGORY_LABEL.test(line)));

    // cat=0 高频通用 tag（cat_ears / 1girl）可查；cat=0 冷门（rare_pose=999）与 cat=5 元信息（score_9）已丢弃
    const catEars = await t.exec({ keyword: "cat_ears" });
    assert.match(catEars, /\[danbooru\] cat_ears（通用，热度400,000）/);
    const catGeneral = await t.exec({ keyword: "cat_ears", category: "general" });
    assert.equal(catGeneral, catEars);
    const rare = await t.exec({ keyword: "rare_pose" });
    assert.doesNotMatch(rare, /rare_pose（通用/);
    const score = await t.exec({ keyword: "score_9" });
    assert.doesNotMatch(score, /score_9（/);
    // 不存在的路径 → 空索引（不抛错）
    assert.deepEqual(load(join(tmpdir(), "nonexistent-danbooru.csv")), []);

    // 未命中任何词条时给相近 LoRA 建议（suggestCharacters 在 danbooru 之后兜底）
    const near = await t.exec({ keyword: "castoric" });
    assert.match(near, /相近的条目：.*castorice/);
    assert.doesNotMatch(near, /【角色】|【风格】/);

    // category 过滤：接受 general / character / artist / copyright；meta / 其它一律 tags_category_invalid
    const invalid = new RegExp(escapeRe(t.prompts.messages["tags_category_invalid"]!));
    for (const bad of ["meta", "styles", "", 1, null]) {
      if (bad === "" || bad === null) continue; // 空串 / null = 不过滤
      await assert.rejects(() => t.exec({ keyword: "honkai", category: bad }), invalid);
    }
    // artist 过滤下 honkai 无画师词条 → 越过 danbooru 落到相近 LoRA 建议
    assert.match(await t.exec({ keyword: "honkai", category: "artist" }), /没找到「honkai」，相近的条目：/);
    const charOnly = await t.exec({ keyword: "honkai", category: "character" });
    assert.deepEqual(charOnly.split("\n"), ["[danbooru] elysia_(honkai)（角色，热度3,000）", "[danbooru] himeko_(honkai:_star_rail)（角色，热度2,500）"]);
    const copyrightOnly = await t.exec({ keyword: "honkai", category: "copyright" });
    assert.deepEqual(copyrightOnly.split("\n"), ["[danbooru] honkai_(series)（作品，热度5,000）"]);
    // category 大小写不敏感；空串 = 不过滤
    assert.equal(await t.exec({ keyword: "honkai", category: "COPYRIGHT" }), copyrightOnly);
    assert.equal(await t.exec({ keyword: "honkai", category: "" }), honkai);
    // category 只作用于 danbooru 词表，不影响 LoRA 条目与构图速查
    assert.match(await t.exec({ keyword: "elysia", category: "artist" }), /Elysia_Hi3_Part01_Anima-01/);
    assert.match(await t.exec({ keyword: "双人", category: "artist" }), /【Anima 双人 \/ 遮挡构图速查】/);

    // 批量：danbooru 每段最多 5 条；画师段同样带 @；category 同样生效
    const batch = await t.exec({ keywords: ["wlop", "honkai"], category: "artist" });
    assert.deepEqual(heads(batch), ["wlop", "honkai"]);
    assert.match(batch, /【wlop】\n\[danbooru\] @wlop（画师/);
    assert.doesNotMatch(batch, /honkai_\(series\)（作品/);
  } finally {
    t.cleanup();
  }
});

test("词表去截断：爱莉 / 伊甸基础 key 与独立子皮肤条目并存，零 … 残留，长 inject / tags 不再被 300 字符上限拒收", () => {
  const elysiaSkins = CHARACTERS.filter((e) => e.key === "elysia" || e.key.startsWith("elysia_"));
  const edenSkins = CHARACTERS.filter((e) => e.key === "eden" || e.key.startsWith("eden_"));
  assert.ok(elysiaSkins.some((e) => e.key === "elysia"), "elysia 基础 key 必须存在");
  assert.ok(elysiaSkins.some((e) => e.key.startsWith("elysia_")), "elysia 必须含独立子皮肤条目");
  assert.ok(edenSkins.some((e) => e.key === "eden"), "eden 基础 key 必须存在");
  assert.ok(edenSkins.some((e) => e.key.startsWith("eden_")), "eden 必须含独立子皮肤条目");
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

test("resolveCharacter 独立皮肤条目：默认只注人物特征，clothes / shoes 各自正交控制", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const ego = resolveCharacter("elysia_herrscher_of_human", target, { clothes: true })!;
  assert.ok(ego.lora);
  assert.match(ego.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\)/);
  assert.doesNotMatch(ego.inject, /Ely_One/);
  // 不传 clothes 只注人物特征
  const egoBare = resolveCharacter("elysia_herrscher_of_human", target)!;
  assert.match(egoBare.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\)/);
  assert.ok(egoBare.inject.length < ego.inject.length);
  // 默认只注人物；clothes: true 注默认服装段
  const castorice = findCharacter("castorice")!;
  assert.equal(resolveCharacter("castorice", target)!.inject, castorice.inject);
  assert.equal(resolveCharacter("castorice", target, { clothes: true })!.inject, `${castorice.inject}, ${outfitSections(castorice)[0]!.tags}`);
  assert.equal(resolveCharacterParts("no_such_key", target).ok, false);
});

test("tags：keywords 批量查词分段汇总（LoRA 角色 + 构图主题 + 画风），合并去重；超 10 项 / 单项超长 / 非法类型以 tool 错误返回", async () => {
  const t = makeTags();
  const tooLong = new RegExp(escapeRe(t.prompts.messages["tags_keyword_too_long"]!));
  const tooMany = new RegExp(escapeRe(t.prompts.messages["tags_too_many_keywords"]!));
  const invalid = new RegExp(escapeRe(t.prompts.messages["tags_keywords_invalid"]!));
  // 一轮返回三段，顺序 = 传入顺序，段头为【词】
  const batch = await t.exec({ keywords: ["elysia", "双人", "hsr"] });
  assert.deepEqual(heads(batch), ["elysia", "双人", "hsr"]);
  const [elysiaPart, , , hsrPart] = batch.split(/^【.+?】$/m).slice(1);
  assert.match(elysiaPart!, /Elysia_Hi3_Part01_Anima-01\.safetensors/);
  assert.match(elysiaPart!, /共有 17 个皮肤条目/);
  assert.match(batch, /【双人】\n【Anima 双人 \/ 遮挡构图速查】/);
  assert.match(hsrPart!, /【风格】/);
  assert.match(hsrPart!, /HSR Anima\.safetensors/);

  // keyword 与 keywords 同传：合并去重（大小写 / 空白不敏感），keyword 排最前
  const merged = await t.exec({ keyword: "elysia", keywords: ["Elysia ", "双人", "hsr"] });
  assert.deepEqual(heads(merged), ["elysia", "双人", "hsr"]);
  const merged2 = await t.exec({ keyword: "双人", keywords: ["elysia"] });
  assert.deepEqual(heads(merged2), ["双人", "elysia"]);
  // 组名 / 空结果在批量里同样按段返回
  const mixed = await t.exec({ keywords: ["lora", "zzz", "qqqq"] });
  assert.deepEqual(heads(mixed), ["lora", "zzz", "qqqq"]);
  assert.match(mixed, /【LoRA 总表】/);
  assert.match(mixed, /【绝区零】/);
  assert.match(mixed, /词表里没有「qqqq」/);
  // 新增分组：组名查询按「组标签 + 组内总表」返回，组标签行不算段头
  const groups = await t.exec({ keywords: ["genshin", "azurpromilia", "wutheringwaves"] });
  assert.deepEqual(heads(groups), ["genshin", "azurpromilia", "wutheringwaves"]);
  assert.match(groups, /【原神】\n【LoRA 总表】共 19 条/);
  assert.match(groups, /【蓝色星原】\n【LoRA 总表】共 8 条/);
  assert.match(groups, /columbina · /);
  assert.match(groups, /starborn_maid · /);
  assert.match(groups, /【鸣潮】\n【LoRA 总表】共 11 条/);
  assert.match(groups, /lily · /);
  assert.match(groups, /suoming · /);
  assert.match(groups, /hsin_illumining · /);
  assert.match(groups, /female_rover · /);
  assert.match(groups, /yinlin · /);
  assert.match(groups, /cartethyia · /);
  assert.match(groups, /fleurdelys · /);
  assert.match(groups, /iuno · /);
  assert.match(groups, /augusta · /);
  assert.match(groups, /phoebe · /);

  // 星铁独立分组：组名查询返回组标签 + 组内总表，且不遮蔽同名风格 hsr
  const sr = await t.exec({ keywords: ["starrail"] });
  assert.deepEqual(heads(sr), ["starrail"]);
  assert.match(sr, /【崩坏：星穹铁道】\n【LoRA 总表】共 24 条/);
  assert.match(sr, /castorice · /);
  const hsrStyle = await t.exec({ keyword: "hsr" });
  assert.match(hsrStyle, /【风格】/);
  assert.match(hsrStyle, /HSR Anima\.safetensors/);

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
});

test("tags：双人 / 遮挡等构图主题返回 Anima 双人/遮挡构图速查，且绝不误拦任何现有角色 / 风格 key", async () => {
  const t = makeTags();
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
  // 1. 每个主题词都返回同一份手册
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

test("tags 文档与 Schema 契约：keyword / keywords / category 均可选，category 为四值；文案同步且无过时说法", () => {
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "schema.json"), "utf8")) as {
    parameters: { type: string; required?: string[]; properties: Record<string, Record<string, unknown>> };
  };
  assert.equal(schema.parameters.type, "object");
  assert.equal(schema.parameters.required, undefined, "三个参数都必须可选");
  const props = schema.parameters.properties;
  assert.deepEqual(Object.keys(props), ["keyword", "keywords", "category"]);
  const category = props["category"] ?? {};
  assert.equal(category["type"], "string");
  assert.deepEqual(category["enum"], ["general", "character", "artist", "copyright"]);
  const keyword = props["keyword"] ?? {};
  assert.equal(keyword["type"], "string");
  assert.equal(keyword["maxLength"], 200);
  const keywords = props["keywords"] ?? {};
  assert.equal(keywords["type"], "array");
  assert.equal(keywords["minItems"], 1);
  assert.equal(keywords["maxItems"], 10);
  assert.deepEqual(keywords["items"], { type: "string", maxLength: 80 });
  // 回执 key 都有文案（且都被 tool.ts 引用，死文案由 prompts.test 守卫）
  for (const key of ["tags_batch_head", "tags_keywords_invalid", "tags_too_many_keywords", "tags_category_invalid", "tags_character_parts", "tags_multi_head", "tags_multi_hint", "tags_character_danbooru", "tags_empty", "tags_suggest", "tags_none"]) {
    assert.match(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8"), new RegExp(`"${key}"\\s*:`));
  }
  // TOOL.md：过时文案已修正，新能力与构图速查用法有说明
  const toolMd = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "TOOL.md"), "utf8");
  assert.doesNotMatch(toolMd, /姿态线忽略|fast\/ref 直出生效/);
  // draw 已拍平为 10 键直传（没有第二层规划模型）：tags 文档教的是把角色 key 直接传给 draw，不再提已下线的 instruction
  assert.match(toolMd, /没有第二层规划模型/);
  assert.doesNotMatch(toolMd, /instruction/);
  assert.doesNotMatch(toolMd, /`characters\[i\]\.character=<key>`|`style=<key>`|`layout`（`left_right`/);
  assert.match(toolMd, /机械注入/, "tags/TOOL.md 须说明触发词与服装词由宿主机械注入");
  for (const needle of ["keywords=[...]", "`category`", "全部皮肤条目", "画师 / 作品 / 角色名", "必须写成 `@名字` 才生效", 'tags(keyword="双人")', 'tags(keyword="遮挡")', "Anima 双人 / 遮挡构图速查"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺说明：${needle}`);
  }
  // 服装用法与 draw 的三字段分工（character 选皮肤默认只注人物 / clothes 原皮衣服 / shoes 原皮鞋）对齐
  for (const needle of ["「人物 / 衣服 / 鞋」三块", "默认只注人物特征", "`clothes: true`", "`shoes: true`", "`character: \"<key>\"`", "`characters: [\"<key>\"]`"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺服装用法说明：${needle}`);
  }
  assert.doesNotMatch(toolMd, /outfit/, "tags/TOOL.md 不得再教已下线的 outfit 字段");
  // 已瘦身：不再教查通用 danbooru tag（中文动作 / 视角别名映射已删）
  assert.doesNotMatch(toolMd, /## 查 danbooru tag|背人→piggyback|侧视图→from_side/);
  const tagsMessagesJson = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8");
  assert.match(tagsMessagesJson, /tags_category_invalid": "category 只能是 general \/ character \/ artist \/ copyright 之一/);
  const tagsTool = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "tool.ts"), "utf8");
  assert.doesNotMatch(tagsTool, /expandDanbooruAliases|general: 0|meta: 5/);
  // draw/TOOL.md：拍平后的 10 键双轨契约（layout_prompt / prompt / character / characters / clothes / shoes / ref / reset），无 instruction、无底模切换与 LoRA 查表引导
  const drawMd = readFileSync(join(REPO_ROOT, "src", "tools", "draw", "TOOL.md"), "utf8");
  for (const needle of ["`layout_prompt`", "`prompt`", "`character`", "`characters`", "`clothes`", "`shoes`", "`ref`", "`reset`", "原样保留群友点名的要求", "编造路径会被拒绝"]) {
    assert.ok(drawMd.includes(needle), `draw/TOOL.md 缺：${needle}`);
  }
  assert.doesNotMatch(drawMd, /`instruction`|`characters\[i\]`|`placement="left"`|4 段式|On the left \/ On the right|姿态线忽略|暂时屏蔽|切勿传 `characters`|先用 tags|专属 LoRA|Krea 2 Anime-tuned/);
  const guideText = lookupGuide("双人")!;
  assert.doesNotMatch(guideText, /instruction/);
  assert.match(guideText, /left_right/);

  // agents/local-draw/tool.json / agents/local-draw/system.md / guides.ts 四向构图（placement + framing + spacing）与 prompt 分工一致性断言
  const localDrawSchema = JSON.parse(readFileSync(join(AGENTS_ROOT, "local-draw", "tool.json"), "utf8")) as {
    parameters: { properties: Record<string, { enum?: unknown; description?: string }> };
  };
  const placementProp = localDrawSchema.parameters.properties["placement"];
  assert.deepEqual(placementProp?.enum, ["center", "left", "center_left", "center_right", "right"]);
  const framingProp = localDrawSchema.parameters.properties["framing"];
  assert.deepEqual(framingProp?.enum, ["normal", "wide", "very_wide"]);
  assert.match(framingProp?.description ?? "", /very_wide/);
  assert.match(localDrawSchema.parameters.properties["prompt"]?.description ?? "", /人数/);
  assert.match(localDrawSchema.parameters.properties["spacing"]?.description ?? "", /apart/);
  const localDrawMd = readFileSync(join(AGENTS_ROOT, "local-draw", "system.md"), "utf8");
  for (const needle of ["`layout`", "`framing`", "`spacing`", "`placement`", "`left_right`", "`top_bottom`", "`foreground_background`", "`wide`", "`very_wide`", "`apart`", "另一侧留白环境"]) {
    assert.ok(localDrawMd.includes(needle), `agents/local-draw/system.md 缺四向构图说明：${needle}`);
  }
  // 手册把四向构图讲成画师直写的英文锚定句式 + 括注本地 /draw 双人模式的底层档位
  for (const needle of ["left_right", "very_wide", "apart", "靠左", "靠右", "分列两边", "超远景"]) {
    assert.ok(guideText.includes(needle), `构图速查手册缺：${needle}`);
  }
  // tags/TOOL.md：教画师把构图拓扑按锚定句式写进 layout_prompt / prompt，并保留构图速查入口
  for (const needle of ["双人 / 遮挡构图速查", "背人", "背后抱", "靠左留白", "tags(keyword=\"遮挡\")", "`layout_prompt`", "`prompt`"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺双人构图同步说明：${needle}`);
  }
  // 回执文案与构图速查手册：统一指向拍平后的 10 键直传契约（character / characters / clothes / shoes / layout_prompt / prompt），不再提 instruction 与旧 13 参数写法
  const tagsMessages = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8");
  for (const key of ["tags_character_hint", "tags_style_hint", "tags_list_hint", "tags_multi_hint"]) {
    const line = tagsMessages.split("\n").find((l) => l.includes(`"${key}"`)) ?? "";
    assert.doesNotMatch(line, /instruction/, `${key} 不得再指向已下线的 instruction`);
    assert.match(line, /character|layout_prompt/, `${key} 应指向 draw 的 character 或 layout_prompt / prompt`);
    assert.ok(!/character=<key>|style=<key>/.test(line), `${key} 不得再教传 character=/style=：${line}`);
  }
  // 禁的是旧 13 参数写法（=<key> 记法、characters[i].x=、framing= 等枚举赋值）；本地 /draw 双人模式的底层档位名（layout（left_right…）允许作括注
  const legacyParams = /character\s*=\s*<key>|style\s*=\s*<key>|characters\[i\]\.|characters（2 项|framing\s*=|spacing\s*=|placement\s*=|只传 style/;
  assert.doesNotMatch(guideText, legacyParams, "构图速查手册不得再教主模型传旧 draw 参数");
  assert.match(guideText, /layout_prompt/);
  assert.match(guideText, /left_right|左右并排/);
  assert.match(guideText, /piggyback/);
});
