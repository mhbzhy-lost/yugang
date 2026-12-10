/**
 * 热梗本地词典反向预匹配（src/slang/prematch.ts）与消息尾段接入：
 * 长词直出 / ASCII 词边界 / 短词必须共现 / 实体+意象双元素 / 3 条上限 /
 * assembleRoundContent 段序 / 不进换页历史投影。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { formatSlangPreMatchHint, SlangPreMatcher, stripHostNoise } from "../src/slang/prematch.ts";
import { assembleRoundContent } from "../src/qq/round-input.ts";
import { SlangStore } from "../src/slang/store.ts";
import type { SlangEntryInput } from "../src/slang/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-prematch-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const HEADER = loadPrompts(join(ROOT, "prompt")).messages["slang_hint_header"];
assert.ok(HEADER?.startsWith("[热梗参考]"), "prompt/messages.md 必须提供 slang_hint_header");

function entry(id: string, patch: Partial<SlangEntryInput> = {}): SlangEntryInput {
  return {
    id,
    canonicalName: id,
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: `${id}的释义`,
    usageHint: "",
    volatility: "seasonal",
    confidence: 0.9,
    sourceKind: "seed",
    ...patch,
  };
}

function openStore(entries: readonly SlangEntryInput[]): SlangStore {
  const store = new SlangStore(":memory:");
  for (const item of entries) store.upsertEntry(item);
  return store;
}

const names = (matcher: SlangPreMatcher, texts: readonly string[]) => matcher.match(texts).map((hit) => hit.entry.canonicalName);

test("长梗在长闲聊中直出命中", () => {
  const store = openStore([
    entry("哈基米", { entities: ["猫"], associations: ["可爱"] }),
    entry("遥遥领先"),
    entry("无关词条", { entities: ["甲"], associations: ["乙"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  const chatter = "今天下班路上堵了快一个小时，回家还得做饭洗碗遛狗，感觉一天下来根本没什么自己的时间，累得很。";
  assert.deepEqual(names(matcher, [chatter]), []);
  assert.deepEqual(names(matcher, [chatter.replace("遛狗", "听哈基米的歌")]), ["哈基米"]);
  assert.deepEqual(names(matcher, ["这波操作简直遥遥领先啊"]), ["遥遥领先"]);
  store.close();
});

test("纯 ASCII 英文梗需词边界，不匹配其他单词的子串", () => {
  const store = openStore([entry("yyds", { aliases: ["cute"] }), entry("forever")]);
  const matcher = new SlangPreMatcher(store);
  // execute / recorder / disclose 里都含 cute 子串，但前后是字母 → 不命中
  assert.deepEqual(names(matcher, ["I will execute the plan", "the recorder is cuter"]), []);
  assert.deepEqual(names(matcher, ["this is Cute!"]), ["yyds"]);
  assert.deepEqual(names(matcher, ["永远滴神 yyds！"]), ["yyds"]);
  // forever 命中，但 forevermore 不算
  assert.deepEqual(names(matcher, ["forevermore"]), []);
  assert.deepEqual(names(matcher, ["Forever and ever"]), ["forever"]);
  store.close();
});

test("2 字短词单独出现不误报，与同词条实体/关联意象共现才命中", () => {
  const store = openStore([
    entry("红温", { entities: ["主播"], associations: ["破防"] }),
    entry("牢大", { aliases: ["曼巴"], entities: ["科比"], associations: ["直升机"] }),
    entry("典中典", { aliases: ["太典了"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["这也太典了"]), ["典中典"]); // 3 字别名直出
  assert.deepEqual(names(matcher, ["他有点红温了"]), []); // 短词单独出现
  assert.deepEqual(names(matcher, ["主播红温了"]), ["红温"]); // 实体共现
  assert.deepEqual(names(matcher, ["牢大又破防了"]), []); // 别名短词 + 别的词条的意象不共现
  assert.deepEqual(names(matcher, ["直升机来了，牢大经典"]), ["牢大"]);
  // 共现线索长度 < 2 的不算
  const store2 = openStore([entry("急了", { entities: ["气"], associations: ["怒"] })]);
  assert.deepEqual(names(new SlangPreMatcher(store2), ["急了 怒 气"]), []);
  store2.close();
  store.close();
});

test("实体 + 关联意象双元素共现命中（词面完全没出现）", () => {
  const store = openStore([
    entry("鼠鼠文学", { kind: "entity_trope", entities: ["老鼠", "下水道"], associations: ["自卑", "打工人"] }),
    entry("无人问津", { entities: ["丙"], associations: ["丁"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["我就是下水道里的一只打工人"]), ["鼠鼠文学"]);
  assert.deepEqual(names(matcher, ["下水道堵了"]), []); // 只有实体
  assert.deepEqual(names(matcher, ["有点自卑"]), []); // 只有意象
  store.close();
});

test("归档与低置信词条跳过；索引按 vectors_rev 自动失效", () => {
  const store = openStore([
    entry("哈基米", { sourceKind: "wiki" }),
    entry("低置信梗", { confidence: 0.5, sourceKind: "wiki" }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["哈基米 低置信梗"]), ["哈基米"]);
  store.upsertEntry(entry("新上架", { confidence: 0.95 }));
  store.archiveStale(Date.now() + 365 * 86_400_000);
  assert.deepEqual(store.getEntry("哈基米")?.archived, true);
  assert.deepEqual(names(matcher, ["哈基米 新上架 低置信梗"]), ["新上架"]);
  store.close();
});

test("命中超过 3 条时按 长词直出 > 双元素 > 短词共现、置信度降序严格截断为 3 条", () => {
  const store = openStore([
    entry("甲梗", { confidence: 0.7, entities: ["甲实体"], associations: ["甲意象"] }),
    entry("乙梗", { confidence: 0.95, entities: ["乙实体"], associations: ["乙意象"] }),
    entry("长词甲", { confidence: 0.7 }),
    entry("长词乙", { confidence: 0.8 }),
    entry("长词丙", { confidence: 0.6 }),
  ]);
  const matcher = new SlangPreMatcher(store);
  const hits = matcher.match(["长词甲 长词乙 长词丙 甲实体 甲意象 乙实体 乙意象"]);
  assert.deepEqual(
    hits.map((hit) => [hit.entry.canonicalName, hit.level]),
    [
      ["长词乙", "term"],
      ["长词甲", "term"],
      ["长词丙", "term"],
    ],
  );
  assert.deepEqual(
    matcher.match(["甲实体 甲意象 乙实体 乙意象"]).map((hit) => hit.entry.canonicalName),
    ["乙梗", "甲梗"],
  );
  assert.deepEqual(names(new SlangPreMatcher(store, { maxHits: 1 }), ["长词甲 长词乙"]), ["长词乙"]);
  store.close();
});

test("formatSlangPreMatchHint：无命中返回空串；有命中首行用传入 header，每条一行并截断", () => {
  assert.equal(formatSlangPreMatchHint([], HEADER), "");
  const store = openStore([
    entry("哈基米", { meaning: "原指蜂蜜，\n后成为猫咪代称", usageHint: "用来称呼可爱的猫\n不要乱用" }),
    entry("超长释义梗", { confidence: 0.7, meaning: "释".repeat(300), usageHint: "玩".repeat(200) }),
  ]);
  const hits = new SlangPreMatcher(store).match(["哈基米 超长释义梗"]);
  const hint = formatSlangPreMatchHint(hits, HEADER);
  const lines = hint.split("\n");
  assert.equal(lines[0], HEADER);
  assert.equal(lines[1], `- 哈基米：原指蜂蜜， 后成为猫咪代称（用来称呼可爱的猫 不要乱用）`);
  assert.ok(lines[2]!.startsWith("- 超长释义梗：释"));
  assert.ok(lines[2]!.includes("释…（玩"), "释义截断后仍接玩法");
  assert.ok(lines[2]!.endsWith("…）"), "玩法同样截断");
  const body = hint.slice(HEADER.length);
  assert.equal(body.split("\n").length, 3, "首行 header + 两条单行命中，命中行内不得有换行");
  store.close();
});

test("assembleRoundContent 把 [热梗参考] 放在 tags 之后、lookHint 之前；未命中不留空行", () => {
  const messages = { image_look_hint: "[本轮要求] 使用 look 工具读取消息中的图片。", forward_header: "[转发合集 {{count}} 条]" };
  const hint = `${HEADER}\n- 哈基米：猫咪代称`;
  const withHint = assembleRoundContent("列表", { tags: ["[图片#1 a]"], slangHint: hint, lookHint: true }, messages);
  assert.equal(withHint, `列表\n\n[图片#1 a]\n\n${hint}\n\n${messages.image_look_hint}`);
  for (const empty of [undefined, ""]) {
    const content = assembleRoundContent("列表", { tags: ["[图片#1 a]"], slangHint: empty, lookHint: true }, messages);
    assert.equal(content, `列表\n\n[图片#1 a]\n\n${messages.image_look_hint}`);
    assert.ok(!content.includes("热梗参考"));
  }
  assert.equal(
    assembleRoundContent("列表", { slangHint: hint }, messages),
    `列表\n\n${hint}`,
  );
});

test("[热梗参考] 尾段不在换页历史附件白名单内（只认引用原文与合集）", () => {
  const hint = `${HEADER}\n- 哈基米：猫咪代称`;
  assert.ok(!hint.startsWith("[引用原文]") && !hint.startsWith("[转发合集"));
  assert.ok(!hint.split("\n").some((line) => line.startsWith("[引用原文]") || line.startsWith("[转发合集")));
  // 与 compact.ts historyInputProjection 同式的白名单判定
  const rest = [`[引用原文][m:1] 某人：「原话」`, hint].join("\n\n").trim();
  const attachments = rest
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part.startsWith("[引用原文]") || part.startsWith("[转发合集"));
  assert.deepEqual(attachments, [`[引用原文][m:1] 某人：「原话」`]);
});

test("pair 自重叠：同词或子串重叠的 entity/association 只算一个线索，两个独立线索才触发", () => {
  const store = openStore([
    entry("自重叠梗", { entities: ["御坂美琴"], associations: ["御坂美琴", "御坂美琴的视频"] }),
    entry("独立梗", { entities: ["下水道"], associations: ["打工人"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  // 同词自重叠 / 子串包含（「御坂美琴」⊂「御坂美琴的视频」）都不再误触发 pair
  assert.deepEqual(names(matcher, ["御坂美琴来了"]), []);
  assert.deepEqual(names(matcher, ["在看御坂美琴的视频"]), []);
  // 两个词面独立的线索共现才触发
  assert.deepEqual(names(matcher, ["下水道里的打工人"]), ["独立梗"]);
  store.close();
});

test("short 自重叠：短词与自身相同/子串包含的线索不再误触发，独立线索才命中", () => {
  const store = openStore([
    entry("急了", { entities: ["急了"], associations: ["急了的表情"] }),
    entry("牢大", { entities: ["科比"], associations: ["直升机"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["他急了"]), []); // 线索与短词同词
  assert.deepEqual(names(matcher, ["急了的表情包"]), []); // 线索包含短词
  assert.deepEqual(names(matcher, ["牢大坐直升机"]), ["牢大"]); // 独立线索正常命中
  store.close();
});

test("stripHostNoise 剥离宿主占位标签、URL 与 B 站分享标题后缀", () => {
  assert.equal(stripHostNoise("[图片 inbound/xxx.jpg]"), " ");
  assert.equal(stripHostNoise("[视频 a.mp4][语音 x][文件 y][B站视频卡片][转发合集 3 条]"), "     ");
  assert.equal(stripHostNoise("看这个 https://b23.tv/Av123 挺好"), "看这个   挺好");
  assert.equal(stripHostNoise("【标题-哔哩哔哩】"), "【标题 ");
  assert.equal(stripHostNoise("标题 - 哔哩哔哩"), "标题 ");
  // 非贪婪：不吞掉两个占位标签之间的真实正文
  assert.equal(stripHostNoise("[图片 a.jpg]哈基米[图片 b.png]"), " 哈基米 ");
});

test("宿主标记与链接噪声不触发 Oo.jpg / C站 / 御坂美琴；真实正文命中不受影响", () => {
  const store = openStore([
    entry("Oo.jpg", { aliases: [".jpg", ".gif"] }),
    entry("C站", { entities: ["B站"], associations: ["B站视频"] }),
    entry("御坂美琴", { aliases: ["哔哩哔哩", "misaka"] }),
    entry("哈基米", { entities: ["猫"], associations: ["可爱"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["[图片 inbound/ooo.jpg]"]), []);
  assert.deepEqual(names(matcher, ["[B站视频卡片]"]), []);
  assert.deepEqual(names(matcher, ["https://b23.tv/Av12345"]), []);
  assert.deepEqual(names(matcher, ["【某科学的超电磁炮-哔哩哔哩】"]), []);
  assert.deepEqual(names(matcher, ["https://space.bilibili.com/misaka"]), []);
  assert.deepEqual(names(matcher, ["[视频 inbound/御坂美琴.mp4]"]), []);
  // 占位标签剥离后，真实正文里的有效命中不受影响
  assert.deepEqual(names(matcher, ["[图片 inbound/cat.jpg] 这猫也太哈基米了"]), ["哈基米"]);
  store.close();
});

test("裸文件扩展名 .jpg/.gif/.png/.moe 不进 longTerms；带词干的扩展名词面不受影响", () => {
  const store = openStore([
    entry("文件梗", { aliases: [".jpg", ".gif", ".png", ".moe", ".avi"] }),
    entry("Oo.jpg"),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["发个 .jpg 和 .gif 还有 .png .moe .avi"]), []);
  // 「Oo.jpg」不是裸扩展名，仍正常直出
  assert.deepEqual(names(matcher, ["看这个 oo.jpg"]), ["Oo.jpg"]);
  store.close();
});

test("泛化平台/元描述 tag 被过滤（含主词自身），有效命中不受影响", () => {
  const store = openStore([
    entry("哈基米", { aliases: ["表情包", "B站", "哔哩哔哩", "吐槽"], entities: ["猫"], associations: ["可爱"] }),
    entry("型月帝国", { entities: ["fate"], associations: ["月世界"] }),
    entry("表情包", { entities: ["熊猫头"], associations: ["斗图"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(names(matcher, ["表情包 B站 哔哩哔哩 吐槽"]), []);
  assert.deepEqual(names(matcher, ["哈基米"]), ["哈基米"]);
  assert.deepEqual(names(matcher, ["型月帝国"]), ["型月帝国"]);
  // 泛化主词不直出，但独立线索共现仍可 pair 命中
  assert.deepEqual(names(matcher, ["熊猫头斗图"]), ["表情包"]);
  store.close();
});

test("非主词别名 DF 兜底：过热别名不直出，主词自身豁免（df 统计含低置信活跃词条）", () => {
  const store = openStore([
    ...Array.from({ length: 3 }, (_, i) => entry(`冷门${i}`, { aliases: ["高频别名"], confidence: 0.5 })),
    entry("高频梗", { aliases: ["高频别名"] }),
    entry("高频别名"),
  ]);
  // df=4（3 条低置信 + 高频梗）≥ 3：别名不直出，只剩主词自身豁免的那条
  const strict = new SlangPreMatcher(store, { aliasDfLimit: 3 });
  assert.deepEqual(names(strict, ["高频别名"]), ["高频别名"]);
  // 阈值放宽到 5：别名恢复直出
  const loose = new SlangPreMatcher(store, { aliasDfLimit: 5 });
  assert.deepEqual(names(loose, ["高频别名"]).sort(), ["高频别名", "高频梗"]);
  store.close();
});

test("默认 DF 阈值 25：达到即过滤，未达保留", () => {
  const mk = (n: number) =>
    openStore([
      ...Array.from({ length: n }, (_, i) => entry(`甲${i}`, { aliases: ["大众别名"], confidence: 0.5 })),
      entry("大众梗", { aliases: ["大众别名"] }),
    ]);
  const atLimit = mk(24); // df=25
  assert.deepEqual(names(new SlangPreMatcher(atLimit), ["大众别名"]), []);
  atLimit.close();
  const below = mk(23); // df=24
  assert.deepEqual(names(new SlangPreMatcher(below), ["大众别名"]), ["大众梗"]);
  below.close();
});

test("日常高频通用词别名与单字主词条不触发预匹配，原热梗主词不受影响", () => {
  const store = openStore([
    entry("布吉岛", { aliases: ["不知道"] }),
    entry("蕾米莉亚·斯卡蕾特", { aliases: ["大小姐", "姐姐"], entities: ["红魔馆"] }),
    entry("弹死你", { aliases: ["一口气", "一鼓作气"] }),
    entry("我叫oo，是个侦探", { aliases: ["自我介绍", "复读"] }),
    entry("圣光", { aliases: ["马赛克"] }),
    entry("点", { associations: ["评价", "加分", "BGM"] }),
  ]);
  const matcher = new SlangPreMatcher(store);
  assert.deepEqual(
    names(matcher, ["我也不知道千问大小姐什么时候一口气做完自我介绍，把马斯克打成马赛克，这点评价真加分"]),
    [],
    "日常高频词别名与单字主词条均不应触发预匹配",
  );
  // 真正说出热梗主词时仍正常直出
  assert.deepEqual(names(matcher, ["布吉岛 弹死你"]), ["布吉岛", "弹死你"]);
  store.close();
});
