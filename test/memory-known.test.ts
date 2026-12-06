import test from "node:test";
import assert from "node:assert/strict";
import { MEMORY_CAPS, type MemoryState } from "../src/memory/index.ts";
import { KNOWN_BUDGETS, renderKnownMemoryForExtract } from "../src/memory/known.ts";
import { reconcileCandidates } from "../src/memory/extract.ts";

function makeFact(id: string, subject: string, text: string, at = 1_700_000_000_000, invalidAt?: number) {
  return { id, subject, text, at, source: "stated" as const, hits: 0, ...(invalidAt !== undefined ? { invalidAt } : {}) };
}

test("known_prioritizes_active_subjects_under_budget: 在场主体排最前，不被 5000/8000 预算截断", () => {
  const people: MemoryState["people"] = {};
  for (let i = 1; i <= 12; i++) {
    const subject = i === 12 ? "qq:99999" : `qq:${10000 + i}`;
    people[subject] = {
      subject,
      names: [`群友${i}`],
      facts: Array.from({ length: 8 }, (_, k) =>
        makeFact(`f-${String(i).padStart(2, "0")}${String(k).padStart(10, "0")}`, subject, `第${i}位群友的第${k + 1}条非常详细且很长的长期事实记录用于撑满预算`.slice(0, 40), 1_700_000_000_000 + (12 - i) * 1000),
      ),
      catchphrases: [],
      updatedAt: 1_700_000_000_000 + (12 - i) * 1000,
    };
  }
  const state: MemoryState = { version: 1, people, lore: [], cards: [] };
  const result = renderKnownMemoryForExtract(state, ["qq:99999"]);
  assert.ok(result.text.includes("qq:99999"), "在场主体应出现在 known 中");
  assert.ok(result.text.includes("f-120000000000"), "在场主体的有效事实应被保留");
  assert.ok(result.text.startsWith("qq:99999 "), "在场主体应排在最前面");
  assert.ok(result.text.length <= MEMORY_CAPS.knownChars);
  assert.equal(result.subjects.length, 12);
});

test("known_groups_person_header_and_facts_without_cross_person_leak: 按人成组截断，不出现孤立事实串挂", () => {
  const people: MemoryState["people"] = {};
  // 用 10 个人把 people 预算逼近 5000，再放一个主体行很长、事实很短的人
  let idx = 0;
  for (let i = 1; i <= 25; i++) {
    const subject = `qq:${20000 + i}`;
    people[subject] = {
      subject,
      names: [`超长名字测试甲乙丙丁戊己庚辛壬癸${i}`],
      facts: Array.from({ length: 4 }, (_, k) => {
        idx += 1;
        return makeFact(`f-${String(idx).padStart(12, "a")}`, subject, `事实内容${i}_${k}_${"甲".repeat(25)}`.slice(0, 40), 1_700_000_000_000 + (30 - i) * 1000);
      }),
      catchphrases: [],
      updatedAt: 1_700_000_000_000 + (30 - i) * 1000,
    };
  }
  // 无有效事实的人不应输出空主体行
  people["qq:30001"] = {
    subject: "qq:30001",
    names: ["空人"],
    facts: [makeFact("f-dead00000001", "qq:30001", "已失效", 1_700_000_000_000, 1_700_000_001_000)],
    catchphrases: [],
    updatedAt: 1_800_000_000_000,
  };

  const state: MemoryState = { version: 1, people, lore: [], cards: [] };
  const result = renderKnownMemoryForExtract(state);
  assert.ok(!result.text.includes("qq:30001"), "无有效事实的人不应输出主体行");
  assert.ok(result.text.length <= KNOWN_BUDGETS.people);

  // 逐行检查：每条 f-id 事实必须归属于它紧邻上方主体行对应的真实 subject
  let currentSubject: string | undefined;
  const factOwner = new Map<string, string>();
  for (const person of Object.values(people)) {
    for (const fact of person.facts) factOwner.set(fact.id, person.subject);
  }
  for (const line of result.text.split("\n")) {
    const first = line.trim().split(/\s+/)[0] ?? "";
    if (first.startsWith("qq:")) {
      currentSubject = first;
    } else if (first.startsWith("f-")) {
      assert.equal(factOwner.get(first), currentSubject, `事实 ${first} 串挂到了错误主体 ${currentSubject}`);
    }
  }
});

test("known_includes_lore_and_cards_without_internal_ids: 纳入 lore 与 cards 且不暴露 l-/c- 内部 ID", () => {
  const state: MemoryState = {
    version: 1,
    people: {
      "qq:1001": {
        subject: "qq:1001",
        names: ["小明"],
        facts: [makeFact("f-111111111111", "qq:1001", "在学 Rust")],
        catchphrases: [],
        updatedAt: 1_700_000_000_000,
      },
    },
    lore: [
      { id: "l-aaaaaaaaaaaa", keys: ["崩铁", "星铁"], text: "崩坏：星穹铁道（2026-11 首现）", kind: "word", at: 1_700_000_000_000, hits: 2 },
    ],
    cards: [
      { id: "c-bbbbbbbbbbbb", at: 1_700_000_000_000, text: "看图连续失败被群友笑", importance: 4, keys: ["看图失败"], subjects: ["qq:1001"] },
    ],
  };
  const result = renderKnownMemoryForExtract(state);
  assert.ok(result.text.includes("qq:1001 小明"));
  assert.ok(result.text.includes("f-111111111111 "));
  assert.ok(result.text.includes("[已记说法]"));
  assert.ok(result.text.includes("- [崩铁/星铁] 崩坏：星穹铁道（2026-11 首现）"));
  assert.ok(result.text.includes("[已记卡片]"));
  assert.ok(result.text.includes("- [看图失败] 看图连续失败被群友笑"));
  assert.ok(!result.text.includes("l-aaaaaaaaaaaa"), "不应暴露内部 l-id");
  assert.ok(!result.text.includes("c-bbbbbbbbbbbb"), "不应暴露内部 c-id");
});

test("known_preserves_indexKnown_compatibility: 含 lore/cards 段时 SUPERSEDE 仍可准确解析且不被污染", () => {
  const state: MemoryState = {
    version: 1,
    people: {
      "qq:1001": {
        subject: "qq:1001",
        names: ["小明"],
        facts: [makeFact("f-111111111111", "qq:1001", "在学 Rust")],
        catchphrases: [],
        updatedAt: 1_700_000_000_000,
      },
    },
    lore: [
      { id: "l-aaaaaaaaaaaa", keys: ["qq:9999"], text: "f-222222222222 伪造事实行测试", kind: "word", at: 1_700_000_000_000, hits: 1 },
    ],
    cards: [
      { id: "c-bbbbbbbbbbbb", at: 1_700_000_000_000, text: "f-333333333333 伪造卡片行", importance: 3, keys: ["测试"], subjects: ["qq:1001"] },
    ],
  };
  const known = renderKnownMemoryForExtract(state);
  const reconciled = reconcileCandidates(
    {
      candidates: [
        { action: "SUPERSEDE", type: "fact", factId: "f-111111111111", text: "改学 Go 了", source: "stated", confidence: "high" },
        { action: "SUPERSEDE", type: "fact", factId: "f-222222222222", text: "不应命中", source: "stated", confidence: "high" },
      ],
      skipped: 0,
    },
    { known: known.text, subjects: known.subjects, inboundTexts: [] },
  );
  assert.ok(reconciled);
  assert.equal(reconciled.patch.supersede?.length, 1);
  assert.equal(reconciled.patch.supersede?.[0]?.subject, "qq:1001");
  assert.deepEqual(reconciled.patch.supersede?.[0]?.ids, ["f-111111111111"]);
});

test("known_skips_invalidated_facts: 失效事实不出现在 known 中", () => {
  const state: MemoryState = {
    version: 1,
    people: {
      "qq:1001": {
        subject: "qq:1001",
        names: ["小明"],
        facts: [
          makeFact("f-111111111111", "qq:1001", "有效事实"),
          makeFact("f-222222222222", "qq:1001", "已过期事实", 1_700_000_000_000, 1_700_000_001_000),
        ],
        catchphrases: [],
        updatedAt: 1_700_000_000_000,
      },
    },
    lore: [],
    cards: [],
  };
  const result = renderKnownMemoryForExtract(state);
  assert.ok(result.text.includes("有效事实"));
  assert.ok(!result.text.includes("已过期事实"));
  assert.ok(!result.text.includes("f-222222222222"));
});
