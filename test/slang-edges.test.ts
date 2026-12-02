import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadPrompts } from "../src/prompt/index.ts";
import { retrieveSlang } from "../src/slang/retrieve.ts";
import { SlangStore } from "../src/slang/store.ts";
import type { SlangEntryInput } from "../src/slang/types.ts";
import { isBrokenSlangEntry } from "../src/slang/wiki-import.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createSlangLookupTool } from "../src/tools/slang_lookup/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-edges-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

let seq = 0;
function makeDbPath(name: string): string {
  return join(WORK, `${name}-${++seq}.db`);
}

function makeEntry(id: string, canonicalName: string, overrides: Partial<SlangEntryInput> = {}): SlangEntryInput {
  return {
    id,
    canonicalName,
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: `${canonicalName}的释义`,
    usageHint: "测试用法",
    volatility: "evergreen",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "manual",
    ...overrides,
  };
}

test("rebuildEdges：显式相关条目 1.0、entities 0.85、associations 0.7（alias 命中）、双向对称、取最大权重、忽略自环", () => {
  const store = new SlangStore(makeDbPath("edges-basic"));
  try {
    store.upsertEntry(
      makeEntry("a", "哈基米", {
        meaning: "猫咪代称。相关条目：蜂蜜猫、蜜蜂猫",
        entities: ["蜂蜜猫", "哈基米"],
      }),
    );
    store.upsertEntry(makeEntry("b", "蜂蜜猫", { aliases: ["小蜜罐"], confidence: 0.95 }));
    store.upsertEntry(makeEntry("c", "蜜蜂猫"));
    store.upsertEntry(makeEntry("d", "猫圈观察", { entities: ["蜂蜜猫"] }));
    store.upsertEntry(makeEntry("e", "甜品梗", { associations: ["小蜜罐"] }));

    const res = store.rebuildEdges();
    // a<->b(1.0)、a<->c(1.0)、d<->b(0.85)、e<->b(0.7)，各双向 2 条；自环与显式+entities 重叠均去重
    assert.equal(res.edges, 8);
    assert.equal(res.entriesWithEdges, 5);
    assert.equal(store.stats().edgeCount, 8);

    // a 的显式 1.0 覆盖 entities 0.85（同 (src,dst) 取最大 weight）；confidence 决定同权排序
    const fromA = store.getRelatedEntries(["a"]);
    assert.deepEqual(
      fromA.map((r) => [r.canonicalName, r.weight]),
      [["蜂蜜猫", 1.0], ["蜜蜂猫", 1.0]],
    );
    assert.ok(!fromA.some((r) => r.id === "a"), "不得出现自环");

    // 双向对称：从 b 出发能看到显式、entities、associations 三种来源，按 weight 降序
    const fromB = store.getRelatedEntries(["b"]);
    assert.deepEqual(
      fromB.map((r) => [r.canonicalName, r.weight]),
      [["哈基米", 1.0], ["猫圈观察", 0.85], ["甜品梗", 0.7]],
    );

    // 幂等：重复重建结果一致
    assert.deepEqual(store.rebuildEdges(), res);

    // 枢纽词条：蜂蜜猫连接 a/d/e 共 3 条出边
    const hubs = store.topEdgeHubs(1);
    assert.equal(hubs[0]!.canonicalName, "蜂蜜猫");
    assert.equal(hubs[0]!.edgeCount, 3);
  } finally {
    store.close();
  }
});

test("rebuildEdges：泛化 tag 与长度 < 2 的词不建边", () => {
  const store = new SlangStore(makeDbPath("edges-broad"));
  try {
    store.upsertEntry(makeEntry("p", "B站"));
    store.upsertEntry(makeEntry("q", "平台梗", { entities: ["B站"] }));
    store.upsertEntry(makeEntry("r", "斗图梗", { aliases: ["表情包"] }));
    store.upsertEntry(makeEntry("s", "吐槽梗", { associations: ["表情包"] }));
    store.upsertEntry(makeEntry("v", "猫"));
    store.upsertEntry(makeEntry("u", "单字梗", { entities: ["猫"], associations: ["猫"] }));
    const res = store.rebuildEdges();
    assert.equal(res.edges, 0);
    assert.equal(res.entriesWithEdges, 0);
    assert.deepEqual(store.getRelatedEntries(["q", "s", "u"]), []);
  } finally {
    store.close();
  }
});

test("rebuildEdges：高歧义别名（>3 词条）不乱建边，<=3 允许，canonicalName 精确命中优先", () => {
  const ambiguous = new SlangStore(makeDbPath("edges-ambiguous"));
  try {
    for (let i = 1; i <= 4; i++) {
      ambiguous.upsertEntry(makeEntry(`g${i}`, `共享梗${i}`, { aliases: ["共享别名"] }));
    }
    ambiguous.upsertEntry(makeEntry("h", "引用者", { entities: ["共享别名"] }));
    assert.equal(ambiguous.rebuildEdges().edges, 0, "4 个词条共享同一别名时不得作为锚点");
  } finally {
    ambiguous.close();
  }

  const lowAmbiguity = new SlangStore(makeDbPath("edges-low-ambiguity"));
  try {
    for (let i = 1; i <= 3; i++) {
      lowAmbiguity.upsertEntry(makeEntry(`g${i}`, `共享梗${i}`, { aliases: ["共享别名"] }));
    }
    lowAmbiguity.upsertEntry(makeEntry("h", "引用者", { entities: ["共享别名"] }));
    const res = lowAmbiguity.rebuildEdges();
    assert.equal(res.edges, 6, "3 个词条共享别名允许建边（3 对双向）");
    assert.equal(lowAmbiguity.getRelatedEntries(["h"]).length, 3);
  } finally {
    lowAmbiguity.close();
  }

  const canonicalPriority = new SlangStore(makeDbPath("edges-canonical"));
  try {
    canonicalPriority.upsertEntry(makeEntry("i", "唯一锚点"));
    for (let k = 1; k <= 3; k++) {
      canonicalPriority.upsertEntry(makeEntry(`x${k}`, `干扰梗${k}`, { aliases: ["唯一锚点"] }));
    }
    canonicalPriority.upsertEntry(makeEntry("j", "引用者乙", { entities: ["唯一锚点"] }));
    const res = canonicalPriority.rebuildEdges();
    assert.equal(res.edges, 2, "canonicalName 精确命中优先，即使词面总歧义数 > 3");
    assert.deepEqual(
      canonicalPriority.getRelatedEntries(["j"]).map((r) => r.id),
      ["i"],
    );
  } finally {
    canonicalPriority.close();
  }
});

test("getRelatedEntries：weight/confidence/词面排序、excludeIds、limit、archived 过滤与空输入", () => {
  const t0 = 1_760_000_000_000;
  const store = new SlangStore(makeDbPath("edges-order"), { now: () => t0 });
  try {
    store.upsertEntry(
      makeEntry("src", "源头梗", {
        entities: ["词条乙"],
        associations: ["词条丙", "词条甲", "词条丁"],
      }),
    );
    store.upsertEntry(makeEntry("t2", "词条乙", { confidence: 0.8 }));
    store.upsertEntry(makeEntry("t3", "词条丙", { confidence: 0.95 }));
    store.upsertEntry(makeEntry("t1", "词条甲", { confidence: 0.95 }));
    store.upsertEntry(
      makeEntry("t4", "词条丁", { confidence: 0.9, volatility: "ephemeral", sourceKind: "wiki" }),
    );
    store.rebuildEdges();

    // weight DESC → confidence DESC → canonical_name ASC（丙 U+4E19 < 甲 U+7532）
    assert.deepEqual(
      store.getRelatedEntries(["src"]).map((r) => r.canonicalName),
      ["词条乙", "词条丙", "词条甲", "词条丁"],
    );
    assert.deepEqual(
      store.getRelatedEntries(["src"], { limit: 2 }).map((r) => r.canonicalName),
      ["词条乙", "词条丙"],
    );
    assert.deepEqual(
      store.getRelatedEntries(["src"], { excludeIds: new Set(["t2"]) }).map((r) => r.canonicalName),
      ["词条丙", "词条甲", "词条丁"],
    );
    assert.deepEqual(store.getRelatedEntries([]), []);
    assert.deepEqual(store.getRelatedEntries(["not-exist"]), []);

    // 归档词条既不参与建边也不出现在关联结果中
    const archived = store.archiveStale(t0 + 40 * 86_400_000);
    assert.ok(archived.archivedIds.includes("t4"));
    store.rebuildEdges();
    assert.deepEqual(
      store.getRelatedEntries(["src"]).map((r) => r.canonicalName),
      ["词条乙", "词条丙", "词条甲"],
    );
    assert.deepEqual(store.getRelatedEntries(["t4"]), [], "归档词条作为源也不得返回边");
  } finally {
    store.close();
  }
});

test("isBrokenSlangEntry：空字段与原始 wiki 模板噪声识别", () => {
  const healthy = { entities: ["实体"], associations: ["意象"], usageHint: "用法", meaning: "正常释义" };
  assert.equal(isBrokenSlangEntry(healthy), false);
  assert.equal(isBrokenSlangEntry({ ...healthy, entities: [], associations: [] }), true);
  assert.equal(isBrokenSlangEntry({ ...healthy, entities: [] }), false, "仅一侧为空不算半成品");
  assert.equal(isBrokenSlangEntry({ ...healthy, usageHint: "   " }), true);
  for (const noise of [
    "【用语信息】这个梗很有趣",
    "本条目格式与同类条目不符",
    "本条目内容中立性存疑",
    "本条目需要补充来源",
    "欢迎正在阅读这个条目的您协助编辑",
    "重定向至其它条目",
  ]) {
    assert.equal(isBrokenSlangEntry({ ...healthy, meaning: noise }), true, `应识别噪声：${noise}`);
  }
});

test("retrieveSlang：命中附带 relatedEntries，不改变 hits 排序与 matchLevel", async () => {
  const store = new SlangStore(makeDbPath("retrieve-related"));
  try {
    store.upsertEntry(makeEntry("a", "哈基米", { entities: ["蜂蜜猫"] }));
    store.upsertEntry(makeEntry("b", "蜂蜜猫"));

    // 建边前基线（无关联提示）
    const before = await retrieveSlang(store, undefined, { query: "哈基米" });
    assert.equal(before.relatedEntries, undefined);

    store.rebuildEdges();
    const after = await retrieveSlang(store, undefined, { query: "哈基米" });
    assert.equal(after.matchLevel, before.matchLevel);
    assert.deepEqual(
      after.hits.map((h) => [h.entry.id, h.score]),
      before.hits.map((h) => [h.entry.id, h.score]),
      "hits 排序与分值不得因关联边改变",
    );
    assert.deepEqual(after.relatedEntries, ["蜂蜜猫"]);

    // 关联目标自身已命中时被 excludeIds 排除，不重复透出
    const both = await retrieveSlang(store, undefined, { query: "哈基米 蜂蜜猫" });
    assert.ok(both.hits.length >= 1);
    const hitNames = new Set(both.hits.map((h) => h.entry.canonicalName));
    for (const name of both.relatedEntries ?? []) {
      assert.ok(!hitNames.has(name), "relatedEntries 不得包含已命中词条");
    }
  } finally {
    store.close();
  }
});

test("slang_lookup 工具：命中末尾渲染关联词条行，无关联时不出现", async () => {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("slang_lookup")!;
  assert.equal(prompts.messages["slang_related_line"], "关联词条（可按需继续查询）：{{entries}}");

  const sampleEntry = {
    ...makeEntry("a", "哈基米", { entities: ["蜂蜜猫"] }),
    archived: false,
    hitCount: 0,
    lastHitAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
  let related: string[] | undefined = ["蜂蜜猫", "蜜蜂猫"];
  const tool = createSlangLookupTool(manifest, {
    prompts,
    mediaRoot: WORK,
    react: () => {},
    slangLookup: async () => ({
      hits: [
        {
          entry: sampleEntry,
          score: 0.9,
          entityMatched: true,
          bridgeMatched: true,
          matchedAssociations: [],
          sources: ["entity" as const],
        },
      ],
      matchLevel: "high" as const,
      bridgeMatched: true,
      suggestedSearchQueries: [],
      degraded: false,
      ...(related ? { relatedEntries: related } : {}),
    }),
  });
  const makeApi = (round: unknown) =>
    ({
      conversationId: "conv-edges",
      callId: `call-${++seq}`,
      snapshot: async () => ({ run: { inputs: [round] } }),
    }) as never;

  const res = (await tool.execute({ query: "哈基米" } as never, makeApi({ r: 1 }), ctx)) as {
    output: { text: string }[];
  };
  const text = res.output[0]!.text;
  assert.match(text, /关联词条（可按需继续查询）：蜂蜜猫、蜜蜂猫/);
  assert.ok(text.indexOf("哈基米") < text.indexOf("关联词条"), "关联行必须位于命中结果末尾");

  related = undefined;
  const res2 = (await tool.execute({ query: "哈基米" } as never, makeApi({ r: 2 }), ctx)) as {
    output: { text: string }[];
  };
  assert.doesNotMatch(res2.output[0]!.text, /关联词条/);
});