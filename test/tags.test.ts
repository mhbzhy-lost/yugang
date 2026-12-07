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
import { createTagsTool, displayTag, load, normalizeKeyword } from "../src/tools/tags/tool.ts";
import { outfitSections, parseCharacterEntry, resolveCharacter, resolveCharacterParts, variantNames } from "../src/tools/characters.ts";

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
 * 受控 danbooru.csv 夹具（`name,category,count,aliases`）：五类各放几条，用于验证加载期只保留 画师(1) / 作品(3) / 角色(4)，
 * cat=0 通用 tag 与 cat=5 元信息被丢弃。csvLines 传 null 表示不给词表文件（模拟 danbooru.csv 缺失）。
 */
const CSV_LINES = [
  "1girl,0,9000000,\"1girls, one girl\"",
  "wlop,1,12000,\"",
  "ask_(askzy),1,8000,\"askzy\"",
  "honkai_(series),3,5000,\"",
  "blue_archive,3,7000,\"",
  "elysia_(honkai),4,3000,\"",
  "himeko_(honkai:_star_rail),4,2500,\"",
  "cat_ears,0,400000,\"",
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
/** Danbooru 词条三类合法标注（画师 / 作品 / 角色）。 */
const CATEGORY_LABEL = /（画师，热度|（作品，热度|（角色，热度/;
/** 批量回执里的段头（【词】独占一行）；速查手册标题行与组名标签行不算段头。 */
const NON_HEAD = /^【(Anima 双人 \/ 遮挡构图速查|AI 娘|崩坏3rd|碧蓝档案|明日方舟 \/ 终末地|绝区零|风格)】$/;
const heads = (text: string): string[] =>
  text.split("\n").filter((line) => /^【.+?】$/.test(line) && !NON_HEAD.test(line)).map((line) => line.slice(1, -1));

test("tags 总表不截断后端角色，且单条详情置顶展示同 LoRA/同角色变体（如遐蝶二套）", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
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

test("tags danbooru：加载期只保留 画师(1) / 作品(3) / 角色(4)，cat=0 通用 tag 与 cat=5 元信息被丢弃", () => {
  const csvPath = writeCsv(CSV_LINES);
  const rows = load(csvPath);
  assert.deepEqual(rows.map((r) => r.name).sort(), ["ask_(askzy)", "blue_archive", "elysia_(honkai)", "himeko_(honkai:_star_rail)", "honkai_(series)", "wlop"]);
  assert.ok(rows.every((r) => r.category === 1 || r.category === 3 || r.category === 4));
  rmSync(join(csvPath, ".."), { recursive: true, force: true });
});

test("tags danbooru：画师词条渲染带 @ 前缀，带 @ 查询也能命中；通用 tag / 元信息查不到；category 只接受 character / artist / copyright", async () => {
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
    // 别名也能命中
    assert.match(await t.exec({ keyword: "askzy" }), /@ask_\(askzy\)/);

    // 作品 / 角色不带 @，按类别标注
    const honkai = await t.exec({ keyword: "honkai" });
    assert.match(honkai, /honkai_\(series\)（作品，热度5,000）/);
    assert.match(honkai, /elysia_\(honkai\)（角色，热度3,000）/);
    assert.doesNotMatch(honkai, /@/);
    // 同名词段完整命中排在子串之前：wlop 精确命中置顶，且单条最多 10 条
    const lines = (await t.exec({ keyword: "a" })).split("\n");
    assert.ok(lines.length <= 10 && lines.length > 0, `单条最多 10 条，实际 ${lines.length}`);
    assert.ok(lines.every((line) => CATEGORY_LABEL.test(line)));

    // cat=0 通用 tag（1girl / cat_ears）与 cat=5 元信息（score_9）已在加载期丢弃：查不到（落到相近 LoRA 建议或 tags_none）
    const girl = await t.exec({ keyword: "cat_ears" });
    assert.doesNotMatch(girl, /cat_ears（通用|\[danboorú?\]/);
    const score = await t.exec({ keyword: "score_9" });
    assert.doesNotMatch(score, /score_9（/);
    // 不存在的路径 → 空索引（不抛错）
    assert.deepEqual(load(join(tmpdir(), "nonexistent-danbooru.csv")), []);

    // 未命中任何实体名时给相近 LoRA 建议（suggestCharacters 在 danbooru 之后兜底）
    const near = await t.exec({ keyword: "castoric" });
    assert.match(near, /相近的条目：.*castorice/);
    assert.doesNotMatch(near, /【角色】|【风格】/);

    // category 过滤：只接受 character / artist / copyright；general / meta / 其它一律 tags_category_invalid
    const invalid = new RegExp(escapeRe(t.prompts.messages["tags_category_invalid"]!));
    for (const bad of ["general", "meta", "styles", "", 1, null]) {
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

test("resolveCharacter 的角色部件：variant + clothes 命中变体段时机械注入该套完整触发词，不混入默认外观（只传 variant 不穿衣）；未知 variant 明确报错", () => {
  const target = { backendId: "anima3.8b", loraFamily: "anima" };
  const ego = resolveCharacter("elysia", target, { variant: "Herrscher of Human: Ego", clothes: true })!;
  assert.ok(ego.lora);
  assert.match(ego.inject, /^ElysiaHi3, Ely_Fiv, elysia \(herrscher of human: ego\)/);
  assert.doesNotMatch(ego.inject, /Ely_One|low ponytail, pointy elf ears, feather hair ornament$/);
  // 只传 variant 不自动穿衣：只注人物特征
  assert.equal(resolveCharacter("elysia", target, { variant: "Herrscher of Human: Ego" })!.inject, "ElysiaHi3, elysia (honkai impact), pointy elf ears");
  // 别名（编号 / 中文 / 去符号）与大小写、首尾空白不敏感
  for (const name of ["Ely_Fiv", "ely_fiv ", "人之律者", "HERRSCHER OF HUMAN", "miss pink elf", "Miss Pink Elf♪", "夏日泳装", "Golden Courtyard", "黄金庭院", "ely_svt"]) {
    const hit = resolveCharacter("elysia", target, { variant: name, clothes: true });
    assert.ok(hit, `爱莉 variant「${name}」应命中`);
    assert.notEqual(hit.inject, resolveCharacter("elysia", target)!.inject);
  }
  assert.match(resolveCharacter("elysia", target, { variant: "Miss Pink Elf♪", clothes: true })!.inject, /^ElysiaHi3, Ely_One, /);
  assert.match(resolveCharacter("elysia", target, { variant: "黄金庭院", clothes: true })!.inject, /Ely_Svt/);
  assert.match(resolveCharacter("eden", target, { variant: "Golden Diva", clothes: true })!.inject, /^EdenHi3, Edn_1, /);
  assert.match(resolveCharacter("eden", target, { variant: "机车", clothes: true })!.inject, /Edn_5|biker/i);
  // 默认只注人物；clothes: true 注默认服装段（不含主触发词的分部位段：前置 entry.inject）
  const castorice = findCharacter("castorice")!;
  assert.equal(resolveCharacter("castorice", target)!.inject, castorice.inject);
  assert.equal(resolveCharacter("castorice", target, { clothes: true })!.inject, `${castorice.inject}, ${outfitSections(castorice)[0]!.tags}`);
  // 未知 variant：显式标识而非静默回退
  const miss = resolveCharacterParts("elysia", target, { variant: "不存在的衣服" });
  assert.equal(miss.ok, false);
  if (!miss.ok) {
    assert.equal(miss.reason, "variant");
    assert.deepEqual(variantNames(miss.entry!).slice(0, 2), ["Miss Pink Elf♪", "Summer Miss Elf♪"]);
  }
  assert.equal(resolveCharacter("elysia", target, { variant: "不存在的衣服" }), undefined);
  assert.equal(resolveCharacterParts("no_such_key", target).ok, false);
  assert.equal(resolveCharacterParts("elysia", target, { variant: "" }).ok, true, "空 variant 等同不传");
  assert.equal(resolveCharacterParts("elysia", target, { variant: "  " }).ok, true, "空白 variant 等同不传");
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
  assert.match(elysiaPart!, /同系列/);
  assert.match(elysiaPart!, /可选服装（17 套）/);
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

test("tags 文档与 Schema 契约：keyword / keywords / category 均可选，category 仅三值；文案同步且无过时说法", () => {
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "schema.json"), "utf8")) as {
    parameters: { type: string; required?: string[]; properties: Record<string, Record<string, unknown>> };
  };
  assert.equal(schema.parameters.type, "object");
  assert.equal(schema.parameters.required, undefined, "三个参数都必须可选");
  const props = schema.parameters.properties;
  assert.deepEqual(Object.keys(props), ["keyword", "keywords", "category"]);
  const category = props["category"] ?? {};
  assert.equal(category["type"], "string");
  assert.deepEqual(category["enum"], ["character", "artist", "copyright"]);
  const keyword = props["keyword"] ?? {};
  assert.equal(keyword["type"], "string");
  assert.equal(keyword["maxLength"], 200);
  const keywords = props["keywords"] ?? {};
  assert.equal(keywords["type"], "array");
  assert.equal(keywords["minItems"], 1);
  assert.equal(keywords["maxItems"], 10);
  assert.deepEqual(keywords["items"], { type: "string", maxLength: 80 });
  // 回执 key 都有文案（且都被 tool.ts 引用，死文案由 prompts.test 守卫）
  for (const key of ["tags_batch_head", "tags_keywords_invalid", "tags_too_many_keywords", "tags_category_invalid", "tags_character_outfits", "tags_character_danbooru", "tags_empty", "tags_suggest", "tags_none"]) {
    assert.match(readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8"), new RegExp(`"${key}"\\s*:`));
  }
  // TOOL.md：过时文案已修正，新能力与构图速查用法有说明
  const toolMd = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "TOOL.md"), "utf8");
  assert.doesNotMatch(toolMd, /姿态线忽略|fast\/ref 直出生效/);
  // draw 已收敛为自然语言 instruction：tags 文档教的是把角色名/画风名写进 instruction，不再教主模型传 13 个 draw 参数
  assert.match(toolMd, /draw 只收自然语言 `instruction`/);
  assert.doesNotMatch(toolMd, /`characters\[i\]\.character=<key>`|`style=<key>`|`layout`（`left_right`/);
  assert.match(toolMd, /机械注入/, "tags/TOOL.md 须说明触发词与服装词由宿主机械注入");
  for (const needle of ["keywords=[...]", "`category`", "可选服装名", "画师 / 作品 / 角色名", "必须写成 `@名字` 才生效", 'tags(keyword="双人")', 'tags(keyword="遮挡")', "Anima 双人 / 遮挡构图速查"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺说明：${needle}`);
  }
  // 服装用法与 draw 的四字段分工（character 默认只注人物 / clothes 原皮衣服 / shoes 原皮鞋 / variant 选皮肤）对齐
  for (const needle of ["「人物 / 衣服 / 鞋」三个粒度", "默认只注人物特征", "想穿回执里列出的某套", "穿默认服装 / 原皮", "默认服装和默认的鞋"]) {
    assert.ok(toolMd.includes(needle), `tags/TOOL.md 缺服装用法说明：${needle}`);
  }
  assert.doesNotMatch(toolMd, /outfit/, "tags/TOOL.md 不得再教已下线的 outfit 字段");
  // 已瘦身：不再教查通用 danbooru tag（中文动作 / 视角别名映射已删）
  assert.doesNotMatch(toolMd, /## 查 danbooru tag|背人→piggyback|侧视图→from_side/);
  const tagsMessagesJson = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "messages.json"), "utf8");
  assert.match(tagsMessagesJson, /tags_category_invalid": "category 只能是 character \/ artist \/ copyright 之一/);
  const tagsTool = readFileSync(join(REPO_ROOT, "src", "tools", "tags", "tool.ts"), "utf8");
  assert.doesNotMatch(tagsTool, /expandDanbooruAliases|general: 0|meta: 5/);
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
