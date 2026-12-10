/**
 * 热梗入库准入的泛化 tag 清洗（src/slang/broad-tags.ts + src/slang/guard.ts）：
 * 平台/社区词与元描述泛词剔除、裸扩展名剔除、entity/association 自重叠去重、
 * 主词自身豁免、作品/IP 实体不误伤，以及清洗与 hotlist 门槛的先后关系。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { filterBroadSlangTags, isBareFileExtension, isBroadSlangTag } from "../src/slang/broad-tags.ts";
import { mergeSlangEntry, validateAutoSlangCandidate, validateWikiSlangCandidate } from "../src/slang/guard.ts";
import type { SlangEntry, SlangEntryInput } from "../src/slang/types.ts";

function wikiRaw(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    canonical_name: "哈基米",
    kind: "slang",
    meaning: "原指蜂蜜，后成为猫咪代称",
    usage_hint: "用来称呼可爱的猫",
    aliases: [],
    entities: [],
    associations: [],
    ...patch,
  };
}

function existingEntry(patch: Partial<SlangEntry> = {}): SlangEntry {
  return {
    id: "korea-sun",
    canonicalName: "太阳恩情梗",
    kind: "entity_trope",
    aliases: [],
    entities: ["金正恩"],
    associations: ["太阳", "升温"],
    meaning: "释义",
    usageHint: "玩法",
    volatility: "seasonal",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "wiki",
    archived: false,
    hitCount: 0,
    lastHitAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function incoming(patch: Partial<SlangEntryInput> = {}): SlangEntryInput {
  return {
    id: "korea-sun",
    canonicalName: "太阳恩情梗",
    kind: "entity_trope",
    aliases: [],
    entities: [],
    associations: [],
    meaning: "新释义",
    usageHint: "新玩法",
    volatility: "ephemeral",
    firstSeen: null,
    confidence: 0.85,
    sourceKind: "hotlist",
    ...patch,
  };
}

test("isBroadSlangTag：归一化精确匹配平台/元描述词，不误伤作品/IP 与具体梗词面", () => {
  for (const tag of [
    "B站", "bilibili", "哔哩哔哩", "C站", "P站", "N站", "贴吧", "微博", "抖音", "萌娘百科", "QQ", "steam",
    "表情包", "弹幕", "吐槽", "鬼畜", "二次元", "空耳",
    "不知道", "大小姐", "姐姐", "一辈子", "一口气", "一鼓作气", "自我介绍", "复读", "马赛克", "打马赛克", "孩子们", "家人们",
  ]) {
    assert.ok(isBroadSlangTag(tag), `应命中泛化 tag：${tag}`);
  }
  assert.ok(isBroadSlangTag(" Ｂ站 "), "NFKC + trim + 小写归一化后命中");
  assert.ok(isBroadSlangTag("BILIBILI"));
  for (const keep of ["英雄联盟", "东方Project", "JOJO的奇妙冒险", "原神", "Fate/Grand Order", "哔哩哔哩干杯", "贴吧老哥", "哈基米", "型月帝国", "家人们谁懂啊", "布吉岛", "弹死你"]) {
    assert.ok(!isBroadSlangTag(keep), `不应误伤：${keep}`);
  }
});

test("isBareFileExtension：只认裸扩展名，不认带词干的文件名", () => {
  for (const ext of [".jpg", ".gif", ".png", ".avi", ".moe", ".JPEG", ".webp"]) {
    assert.ok(isBareFileExtension(ext), `应命中裸扩展名：${ext}`);
  }
  for (const keep of ["jpg", "oo.jpg", "Oo.jpg", ".j", ".toolong", ".", "表情包"]) {
    assert.ok(!isBareFileExtension(keep), `不应命中：${keep}`);
  }
});

test("filterBroadSlangTags：保留原词面与顺序，excludeCanonical 豁免主词，dropBareExtensions 默认关", () => {
  assert.deepEqual(filterBroadSlangTags(["B站", "蜂蜜猫", ".jpg", "吐槽"]), ["蜂蜜猫", ".jpg"]);
  assert.deepEqual(filterBroadSlangTags(["B站", "蜂蜜猫", ".jpg"], { dropBareExtensions: true }), ["蜂蜜猫"]);
  assert.deepEqual(filterBroadSlangTags(["表情包", "B站"], { excludeCanonical: "表情包" }), ["表情包"]);
});

test("wiki 准入：剔除 aliases/entities/associations 里的泛化 tag、裸扩展名与 entity 重叠项", () => {
  const res = validateWikiSlangCandidate(
    wikiRaw({
      aliases: ["哔哩哔哩", ".jpg", "蜂蜜猫"],
      entities: ["B站", "猫"],
      associations: ["猫", "表情包", "可爱", "蜂蜜"],
    }),
  );
  assert.ok(res.ok);
  assert.deepEqual(res.entry.aliases, ["蜂蜜猫"]);
  assert.deepEqual(res.entry.entities, ["猫"]);
  assert.deepEqual(res.entry.associations, ["可爱", "蜂蜜"]);
});

test("wiki 准入：作品/IP 实体不误伤，主词自身恰好是泛词时豁免", () => {
  const ip = validateWikiSlangCandidate(
    wikiRaw({
      canonical_name: "型月帝国",
      entities: ["英雄联盟", "东方Project", "JOJO的奇妙冒险", "原神", "Fate/Grand Order"],
      associations: ["月世界"],
    }),
  );
  assert.ok(ip.ok);
  assert.deepEqual(ip.entry.entities, ["英雄联盟", "东方Project", "JOJO的奇妙冒险", "原神", "Fate/Grand Order"]);

  const self = validateWikiSlangCandidate(wikiRaw({ canonical_name: "表情包", aliases: ["表情包", "B站"] }));
  assert.ok(self.ok);
  assert.deepEqual(self.entry.aliases, ["表情包"], "等于主词归一化值的别名不误删");
});

test("hotlist 门槛按清洗后的 associations 计数：泛词凑数不再蒙混过关", () => {
  const base = {
    canonical_name: "哈基米",
    kind: "slang",
    meaning: "猫咪代称",
    usage_hint: "称呼可爱的猫",
    confidence: 0.85,
    entities: [],
    aliases: [],
  };
  const ok = validateAutoSlangCandidate(
    { ...base, associations: ["表情包", "弹幕", "猫", "蜂蜜"] },
    "hotlist",
  );
  assert.ok(ok.ok);
  assert.deepEqual(ok.entry.associations, ["猫", "蜂蜜"]);

  const rejected = validateAutoSlangCandidate({ ...base, associations: ["表情包", "弹幕", "猫"] }, "hotlist");
  assert.ok(!rejected.ok);
  assert.equal(rejected.reason, "insufficient_associations");
});

test("web_feedback 佐证不受清洗影响：canonical 锚点仍闭环", () => {
  const res = validateAutoSlangCandidate(
    {
      canonical_name: "哈基米",
      kind: "slang",
      meaning: "猫咪代称",
      usage_hint: "称呼猫",
      confidence: 0.8,
      aliases: ["哔哩哔哩"],
      entities: ["B站"],
      associations: ["猫", "蜂蜜"],
    },
    "web_feedback",
    { snippets: ["哈基米是最近流行的猫咪代称"] },
  );
  assert.ok(res.ok);
  assert.deepEqual(res.entry.aliases, []);
  assert.deepEqual(res.entry.entities, []);
});

test("merge：存量脏词面在合并时被清洗，entity/association 重叠去重，正常合并语义不退化", () => {
  const merged = mergeSlangEntry(
    existingEntry({
      aliases: ["B站", "旧别名"],
      entities: ["贴吧", "金正恩"],
      associations: ["微博", "太阳", "金正恩", "升温"],
    }),
    incoming({
      aliases: [".gif", "新别名"],
      entities: ["朝鲜"],
      associations: ["放晴", "朝鲜"],
    }),
  );
  assert.deepEqual(merged.aliases, ["旧别名", "新别名"]);
  assert.deepEqual(merged.entities, ["金正恩", "朝鲜"]);
  assert.deepEqual(merged.associations, ["太阳", "升温", "放晴"]);
  assert.equal(merged.canonicalName, "太阳恩情梗");
  assert.equal(merged.confidence, 0.9);
});