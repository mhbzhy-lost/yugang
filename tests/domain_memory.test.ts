import { describe, expect, it } from "vitest";
import {
  MEMORY_RECEIPTS,
  checkMemoryCliWriteGuard,
  gateMemoryCommand,
  parseMemoryCliArgs,
  parseMemoryCommand,
} from "../src/domain/memory_command_policy.ts";
import {
  MEMORY_LIMITS,
  PENDING_CAP,
  allocatePendingChildIds,
  checkPendingOptimisticLock,
  codePointLength,
  computePendingFingerprint,
  computePendingSignals,
  enqueuePendingItems,
  formatPendingSignalsLabel,
  makePendingId,
  parsePendingId,
  validateExpireBatchLimit,
  validatePendingBatchTargets,
} from "../src/domain/memory_policy.ts";
import {
  DYNAMIC_RECALL_BODY_MAX_CHARS,
  DYNAMIC_RECALL_TITLE,
  HEADER_CHARS_PER_PERSON,
  HEADER_FACTS_PER_PERSON,
  HEADER_SNAPSHOT_MAX_CHARS,
  renderDynamicMemoryRecall,
  renderMemoryHeaderSnapshot,
} from "../src/domain/memory_render.ts";
import type { MemoryFactEntry, MemoryPendingItem } from "../src/domain/ports_ext.ts";

function makeFact(overrides: Partial<MemoryFactEntry> = {}): MemoryFactEntry {
  return {
    id: overrides.id ?? "f-1",
    doc: overrides.doc ?? "people",
    subject: overrides.subject ?? "张三",
    text: overrides.text ?? "喜欢喝乌龙茶",
    updatedAtMs: overrides.updatedAtMs ?? 1000,
    layer: overrides.layer ?? "private",
    ...(overrides.keys !== undefined ? { keys: overrides.keys } : {}),
    ...(overrides.expired !== undefined ? { expired: overrides.expired } : {}),
    ...(overrides.sourceSessionKey !== undefined
      ? { sourceSessionKey: overrides.sourceSessionKey }
      : {}),
  };
}

function makePending(overrides: Partial<MemoryPendingItem> = {}): MemoryPendingItem {
  const base: MemoryPendingItem = {
    id: overrides.id ?? "p-0123456789abcdef01",
    persona: overrides.persona ?? "默认",
    sourceSessionKey: overrides.sourceSessionKey ?? "qq:group:70001",
    doc: overrides.doc ?? "people",
    action: overrides.action ?? "ADD",
    subject: overrides.subject ?? "张三",
    text: overrides.text ?? "住在杭州",
    fingerprint: overrides.fingerprint ?? "",
    createdAtMs: overrides.createdAtMs ?? 1000,
    ...(overrides.parentId !== undefined ? { parentId: overrides.parentId } : {}),
    ...(overrides.targetId !== undefined ? { targetId: overrides.targetId } : {}),
    ...(overrides.keys !== undefined ? { keys: overrides.keys } : {}),
    ...(overrides.quote !== undefined ? { quote: overrides.quote } : {}),
  };
  if (!overrides.fingerprint) {
    base.fingerprint = computePendingFingerprint(base);
  }
  return base;
}

describe("memory_policy constants and IDs", () => {
  it("matches Slice 2 hard limit truth table", () => {
    expect(PENDING_CAP).toBe(200);
    expect(MEMORY_LIMITS.people).toBe(12);
    expect(MEMORY_LIMITS.factsPerPerson).toBe(8);
    expect(MEMORY_LIMITS.textPerPerson).toBe(320);
    expect(MEMORY_LIMITS.namesPerPerson).toBe(5);
    expect(MEMORY_LIMITS.styleChars).toBe(120);
    expect(MEMORY_LIMITS.catchphrasesPerPerson).toBe(8);
    expect(MEMORY_LIMITS.catchphraseChars).toBe(24);
    expect(MEMORY_LIMITS.lore).toBe(40);
    expect(MEMORY_LIMITS.cards).toBe(60);
    expect(MEMORY_LIMITS.factMaxChars).toBe(40);
    expect(MEMORY_LIMITS.expireMaxPerPage).toBe(5);
    expect(MEMORY_LIMITS.expireQuoteMax).toBe(60);
    expect(MEMORY_LIMITS.recallCooldownRounds).toBe(4);
  });

  it("formats pending IDs and allocates non-reused child IDs from #01", () => {
    const parentId = makePendingId("0123456789ABCDEF01");
    expect(parentId).toBe("p-0123456789abcdef01");
    expect(() => makePendingId("short")).toThrow();

    expect(parsePendingId(parentId)).toEqual({ parentId });
    expect(parsePendingId(`${parentId}#03`)).toEqual({ parentId, childIndex: 3 });
    expect(parsePendingId("invalid")).toBeNull();

    expect(allocatePendingChildIds(parentId, 2)).toEqual([`${parentId}#01`, `${parentId}#02`]);
    // #01 was removed, only #02 remains -> must allocate #03, #04 (no reuse)
    expect(allocatePendingChildIds(parentId, 2, [`${parentId}#02`])).toEqual([
      `${parentId}#03`,
      `${parentId}#04`,
    ]);
  });
});

describe("MEM-01..MEM-04 command gate and receipts", () => {
  it("MEM-01: redirects group /记忆 with exact prompt and no execute action", () => {
    const res = gateMemoryCommand({ text: "/记忆", isMaster: true, isGroup: true });
    expect(res).toEqual({
      handled: true,
      action: "reply",
      text: "记忆审批在私聊里做，单独发我 /记忆 就行",
    });
  });

  it("silences non-master and ignores unrelated prefixes like /记忆力", () => {
    expect(gateMemoryCommand({ text: "/记忆", isMaster: false, isGroup: false })).toEqual({
      handled: true,
      action: "silent",
    });
    expect(gateMemoryCommand({ text: "/记忆力真好", isMaster: true, isGroup: false })).toEqual({
      handled: false,
    });
  });

  it("MEM-02: defaults /记忆 同意 track to private", () => {
    const res = gateMemoryCommand({
      text: "/记忆 同意 p-0123456789abcdef01",
      isMaster: true,
      isGroup: false,
    });
    expect(res).toEqual({
      handled: true,
      action: "execute",
      command: { kind: "approve", id: "p-0123456789abcdef01", track: "private" },
    });
    expect(MEMORY_RECEIPTS.approved("p-0123456789abcdef01", "private", "摘要", 0)).toBe(
      "已批准 p-0123456789abcdef01 并入私有记忆：摘要；剩余 0 项（0 即本批已审完）",
    );
  });

  it("MEM-03: parses public approve and generates exact publicize failure receipt", () => {
    expect(parseMemoryCommand("/记忆 同意 p-0123456789abcdef01 公共")).toEqual({
      kind: "approve",
      id: "p-0123456789abcdef01",
      track: "public",
    });
    expect(MEMORY_RECEIPTS.publicizeFailed("p-0123456789abcdef01")).toBe(
      "这条公共记忆的 AI 脱敏没有通过，没有入库：可以重发一次 /记忆 同意 p-0123456789abcdef01 公共，或改批私有",
    );
  });

  it("MEM-04: rejects mutated pending items via optimistic lock fingerprint", () => {
    const original = makePending({ id: "p-0123456789abcdef01#01", text: "原始文本" });
    const mutated = makePending({
      id: "p-0123456789abcdef01#01",
      text: "被改动的文本",
      createdAtMs: original.createdAtMs,
    });
    expect(checkPendingOptimisticLock(original.fingerprint, original).ok).toBe(true);
    expect(checkPendingOptimisticLock(original.fingerprint, mutated).ok).toBe(false);
    expect(MEMORY_RECEIPTS.fingerprintChanged("p-0123456789abcdef01#01")).toBe(
      "这批待审在脱敏期间发生了变化，没有做任何改动：p-0123456789abcdef01#01；请重新查看后再批准",
    );
  });

  it("parses view, reject, delete, and invalid usage subcommands", () => {
    expect(parseMemoryCommand("/记忆 查看 p-0123456789abcdef01")).toEqual({
      kind: "view",
      parentId: "p-0123456789abcdef01",
    });
    expect(parseMemoryCommand("/记忆 拒绝 全部")).toEqual({ kind: "reject", target: "全部" });
    expect(parseMemoryCommand("/记忆 删除 f-123")).toEqual({ kind: "delete", id: "f-123" });
    expect(parseMemoryCommand("/记忆 同意 p-0123456789abcdef01 未知轨道")).toEqual({
      kind: "usage",
    });
    expect(MEMORY_RECEIPTS.noPending()).toBe("现在没有待审的记忆");
    expect(MEMORY_RECEIPTS.rejectedOne("p-1")).toBe("已拒绝：p-1");
    expect(MEMORY_RECEIPTS.rejectedAll(3)).toBe("已拒绝全部 3 条待审");
    expect(MEMORY_RECEIPTS.deleted("f-1", "people")).toBe("已删除记忆 f-1（people）");
    expect(MEMORY_RECEIPTS.deleteMissing("f-9")).toBe("没有这条记忆：f-9");
  });
});

describe("batch target validation, expire limits, and signals", () => {
  it("rolls back entire batch when any EXPIRE or SUPERSEDE target is missing or expired", () => {
    const known = [
      makeFact({ id: "f-ok", doc: "people" }),
      makeFact({ id: "f-exp", doc: "people", expired: true }),
      makeFact({ id: "l-1", doc: "lore" }),
    ];
    const okBatch = [makePending({ action: "EXPIRE", doc: "people", targetId: "f-ok" })];
    expect(validatePendingBatchTargets(okBatch, known)).toEqual({ ok: true });

    const missingBatch = [
      makePending({ id: "p-1", action: "ADD", doc: "people" }),
      makePending({ id: "p-2", action: "SUPERSEDE", doc: "people", targetId: "f-exp" }),
    ];
    const res = validatePendingBatchTargets(missingBatch, known);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.missingTargetId).toBe("f-exp");
      expect(res.itemId).toBe("p-2");
    }

    const wrongDoc = validatePendingBatchTargets(
      [makePending({ action: "EXPIRE", doc: "people", targetId: "l-1" })],
      known,
    );
    expect(wrongDoc.ok).toBe(false);
  });

  it("enforces expire max per page (5) and quote <= 60 code points", () => {
    const five = Array.from({ length: 5 }, (_, i) =>
      makePending({ id: `p-${i}`, action: "EXPIRE", quote: "😀".repeat(60) }),
    );
    expect(validateExpireBatchLimit(five).ok).toBe(true);

    const six = [...five, makePending({ id: "p-5", action: "EXPIRE", quote: "ok" })];
    expect(validateExpireBatchLimit(six).ok).toBe(false);

    const tooLongQuote = [makePending({ id: "p-q", action: "EXPIRE", quote: "中".repeat(61) })];
    const qRes = validateExpireBatchLimit(tooLongQuote);
    expect(qRes.ok).toBe(false);
    expect(qRes.invalidQuoteIds).toEqual(["p-q"]);
  });

  it("computes mechanical signal labels and omits zero counts", () => {
    const known = [makeFact({ id: "f-1", doc: "people", subject: "张三", text: "旧事实" })];
    expect(formatPendingSignalsLabel(computePendingSignals([], known))).toBe("");

    const signals = computePendingSignals(
      [
        makePending({ id: "p-1", doc: "people", subject: "张三", text: "新事实" }),
        makePending({ id: "p-2", doc: "lore", subject: "门派", text: "青云门", action: "ADD" }),
      ],
      known,
    );
    expect(signals.knownPeopleCount).toBe(1);
    expect(signals.factConflictCount).toBe(1);
    expect(formatPendingSignalsLabel(signals)).toBe("已知人物×1 事实冲突×1");
  });
});

describe("MEM-05 pending cap and memory rendering", () => {
  it("MEM-05: evicts oldest when pending queue exceeds 200", () => {
    const existing = Array.from({ length: 200 }, (_, i) =>
      makePending({ id: `p-${String(i).padStart(18, "0")}`, createdAtMs: i }),
    );
    const incoming = [makePending({ id: "p-ffffffffffffffff01", createdAtMs: 999 })];
    const res = enqueuePendingItems(existing, incoming);
    expect(res.items).toHaveLength(200);
    expect(res.evictedIds).toEqual(["p-000000000000000000"]);
    expect(res.items.at(-1)?.id).toBe("p-ffffffffffffffff01");
  });

  it("MEM-05: renders people-only header snapshot <= 2500 chars with whole-line tail trim", () => {
    const people: MemoryFactEntry[] = [];
    for (let p = 0; p < 12; p += 1) {
      const subject = `人物${String(p).padStart(2, "0")}`;
      for (let f = 0; f < 7; f += 1) {
        people.push(
          makeFact({
            id: `f-${p}-${f}`,
            doc: "people",
            subject,
            text: `这是一条非常详细的测试事实内容第${p}人第${f}条内容补充字段`,
            updatedAtMs: 2000 - p * 10 + f,
          }),
        );
      }
    }
    people.push(makeFact({ id: "l-1", doc: "lore", subject: "不应该出现", text: "设定" }));
    people.push(makeFact({ id: "f-exp", doc: "people", subject: "过期人", expired: true }));

    const rendered = renderMemoryHeaderSnapshot(people);
    expect(rendered).not.toContain("不应该出现");
    expect(rendered).not.toContain("过期人");
    expect(codePointLength(rendered)).toBeLessThanOrEqual(HEADER_SNAPSHOT_MAX_CHARS);

    const lines = rendered.split("\n");
    const bodyLines = lines.slice(1);
    for (const line of bodyLines) {
      expect(line.startsWith("- 人物")).toBe(true);
      expect(codePointLength(line)).toBeLessThanOrEqual(HEADER_CHARS_PER_PERSON);
      expect(line.split("；").length).toBeLessThanOrEqual(HEADER_FACTS_PER_PERSON);
    }
    // Check sorting: 人物00 is newest, then 人物01
    expect(bodyLines[0]).toContain("人物00");
    expect(bodyLines[1]).toContain("人物01");
  });

  it("renders dynamic recall with budgets, 4-round cooldown, and orphan heading cleanup", () => {
    const lore = Array.from({ length: 6 }, (_, i) =>
      makeFact({
        id: `l-${i}`,
        doc: "lore",
        subject: `设定${i}`,
        keys: ["关键词"],
        text: "这是测试设定文本用来检查预算裁剪",
        updatedAtMs: 100 + i,
      }),
    );
    const cards = Array.from({ length: 3 }, (_, i) =>
      makeFact({
        id: `c-${i}`,
        doc: "cards",
        subject: `卡片${i}`,
        keys: ["关键词"],
        text: "这是非常长的卡片描述文本".repeat(5),
        updatedAtMs: 200 + i,
      }),
    );

    const cooldown = new Map<string, number>([
      ["l-5", 10], // round 12 -> delta 2 < 4 (cooldown)
      ["c-2", 8], // round 12 -> delta 4 >= 4 (allowed)
    ]);

    const res = renderDynamicMemoryRecall(lore, cards, "聊聊关键词", "群友A", 12, cooldown);
    expect(res.text.startsWith(`${DYNAMIC_RECALL_TITLE}\n`)).toBe(true);
    const body = res.text.slice(DYNAMIC_RECALL_TITLE.length + 1);
    expect(codePointLength(body)).toBeLessThanOrEqual(DYNAMIC_RECALL_BODY_MAX_CHARS);
    expect(res.recalledIds).not.toContain("l-5");
    expect(res.recalledIds).toContain("c-2");

    // Force body budget so card lines are trimmed -> orphan "### 卡片" must disappear
    const tight = renderDynamicMemoryRecall(lore, cards, "聊聊关键词", "群友A", 12, new Map(), {
      bodyMaxChars: 90,
      loreMaxItems: 2,
      cardsMaxItems: 1,
    });
    expect(tight.text).not.toContain("### 卡片");
    expect(tight.recalledIds.every((id) => id.startsWith("l-"))).toBe(true);
  });
});

describe("MEM-06 CLI args and live-process write guard", () => {
  it("MEM-06: rejects live-process writes without --force and allows with --force", () => {
    const parsed = parseMemoryCliArgs(["--approve", "p-0123456789abcdef01"]);
    expect(parsed).toEqual({
      ok: true,
      action: {
        mode: "write",
        op: "approve",
        id: "p-0123456789abcdef01",
        track: "private",
        persona: "默认",
        force: false,
        json: false,
      },
    });
    const parsedWithPersona = parseMemoryCliArgs([
      "--approve",
      "p-0123456789abcdef01",
      "--persona",
      "凯尔希",
    ]);
    expect(parsedWithPersona).toMatchObject({
      ok: true,
      action: { mode: "write", op: "approve", persona: "凯尔希" },
    });
    const blocked = checkMemoryCliWriteGuard(true, false);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toContain("--force");
    expect(checkMemoryCliWriteGuard(true, true)).toEqual({ ok: true, warnRestart: true });
  });

  it("enforces mutual exclusions between report, persona/chat, and read/write flags", () => {
    expect(parseMemoryCliArgs(["--report", "--persona", "默认"])).toEqual({
      ok: true,
      action: { mode: "read", report: true, days: 7, json: false, persona: "默认" },
    });
    expect(parseMemoryCliArgs(["--persona", "默认", "--chat", "qq:group:1"]).ok).toBe(false);
    expect(parseMemoryCliArgs(["--pending", "--delete", "f-1"]).ok).toBe(false);
    expect(parseMemoryCliArgs(["--days", "7"]).ok).toBe(false);
    expect(parseMemoryCliArgs(["--report", "--days", "14", "--json"])).toEqual({
      ok: true,
      action: { mode: "read", report: true, days: 14, json: true, persona: "默认" },
    });
  });
});
