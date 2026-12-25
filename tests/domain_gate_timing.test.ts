import { describe, expect, it } from "vitest";
import { COALESCE_WINDOW_MS, CoalescerState } from "../src/domain/coalescer.ts";
import {
  canUseBypass,
  canUseDraw,
  evaluateGate,
  isGroupAllowed,
  parseGroupsEnv,
} from "../src/domain/gate.ts";
import type { NormalizedMessage } from "../src/domain/message_normalize.ts";
import {
  AutonomousBrowseState,
  BROWSE_MAX_TICK_MS,
  FreeBeatCollector,
  QUIET_THRESHOLD_MS,
  advanceLurkState,
  computeBrowseIntervalSec,
  computeLurkHeader,
  isCurfewHour,
  resetLurkState,
  resolveEngageConfig,
} from "../src/domain/timing_policy.ts";

function msg(o: Partial<NormalizedMessage> = {}): NormalizedMessage {
  const kind = o.kind ?? "group";
  const groupId = kind === "group" ? (o.groupId ?? "70001") : undefined;
  const userId = o.userId ?? "10001";
  const base: NormalizedMessage = {
    sessionKey: o.sessionKey ?? (kind === "group" ? `qq:group:${groupId}` : `qq:private:${userId}`),
    kind,
    userId,
    senderName: o.senderName ?? userId,
    timestampMs: o.timestampMs ?? 0,
    gateText: o.gateText ?? "你好",
    modelText: o.modelText ?? "你好",
    mentioned: o.mentioned ?? kind === "private",
    hasReply: o.hasReply ?? false,
    hasForward: o.hasForward ?? false,
    forwardIds: o.forwardIds ?? [],
    isBareAt: o.isBareAt ?? false,
    mediaCount: o.mediaCount ?? 0,
    imageIds: o.imageIds ?? [],
    atIds: o.atIds ?? [],
  };
  if (groupId !== undefined) base.groupId = groupId;
  if (o.messageId !== undefined) base.messageId = o.messageId;
  if (o.replyId !== undefined) base.replyId = o.replyId;
  return base;
}

describe("gate (GATE-01..GATE-09)", () => {
  it("GATE-01/02/03: private chat master, friend whitelist, stranger", () => {
    const p = (uid: string) => msg({ kind: "private", userId: uid });
    const ctx = (wl: string[]) => ({ masterQq: "10001", privateWhitelist: wl });
    expect(evaluateGate(p("10001"), ctx([]))).toMatchObject({ allow: true, isMaster: true });
    expect(evaluateGate(p("20002"), ctx(["20002"]))).toMatchObject({
      allow: true,
      isMaster: false,
      isWhitelistedFriend: true,
    });
    expect(evaluateGate(p("30003"), ctx(["20002"]))).toEqual({
      allow: false,
      reason: "stranger_private",
    });
  });

  it("GATE-04/05/06: GROUPS undefined rejects all, empty allows all, non-empty filters", () => {
    const base = { masterQq: "10001", privateWhitelist: [] as string[] };
    const m = (gid: string) => msg({ groupId: gid, mentioned: true });
    expect(isGroupAllowed("70001", undefined)).toBe(false);
    expect(evaluateGate(m("70001"), { ...base, groups: parseGroupsEnv(undefined) })).toEqual({
      allow: false,
      reason: "groups_unconfigured",
    });
    expect(parseGroupsEnv("")).toEqual([]);
    expect(evaluateGate(m("70002"), { ...base, groups: parseGroupsEnv("") })).toMatchObject({
      allow: true,
      route: "mandatory",
      isMaster: true,
    });
    expect(evaluateGate(m("70003"), { ...base, groups: parseGroupsEnv("70001, 70002") })).toEqual({
      allow: false,
      reason: "group_not_whitelisted",
    });
  });

  it("GATE-07/08/09 & C6: group routing order and permissions", () => {
    const base = { masterQq: "10001", privateWhitelist: [] as string[], groups: ["70001"] };
    const gate = (o: Partial<NormalizedMessage>, active = false) =>
      evaluateGate(msg({ userId: "10002", ...o }), { ...base, hasActiveCoalesceWindow: active });
    expect(gate({ mentioned: true })).toMatchObject({ route: "mandatory", reason: "mentioned" });
    expect(gate({ hasForward: true, mentioned: false }, true)).toEqual({
      allow: false,
      reason: "forward_unmentioned",
    });
    expect(gate({ mentioned: false }, true)).toMatchObject({
      route: "mandatory",
      reason: "active_coalesce_window",
    });
    expect(gate({ userId: "10003", hasReply: true, mentioned: false })).toEqual({
      allow: true,
      route: "free_beat",
      mandatory: false,
      isMaster: false,
    });
    expect(canUseDraw("70001", "10001", { masterQq: "10001", drawGroups: [] })).toBe(true);
    expect(canUseDraw("70001", "10002", { masterQq: "10001", drawGroups: [] })).toBe(false);
    expect(canUseDraw("70001", "10002", { masterQq: "10001", drawGroups: ["70001"] })).toBe(true);
    expect(canUseBypass("70001", "10001", { masterQq: "10001" })).toBe(true);
    expect(canUseBypass("70001", "10002", { masterQq: "10001", bypassGroups: ["70002"] })).toBe(
      false,
    );
    expect(canUseBypass("70002", "10002", { masterQq: "10001", bypassGroups: ["70002"] })).toBe(
      true,
    );
  });
});

describe("coalescer (TIME-01, TIME-02)", () => {
  it("TIME-01: resets 15s timer, anchors last message, locks initial persona", () => {
    const c = new CoalescerState();
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001#默认",
      persona: "默认",
      message: msg({ messageId: "m1", mentioned: true }),
      nowMs: 0,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001#凯尔希",
      persona: "凯尔希",
      message: msg({ messageId: "m2", mentioned: false }),
      nowMs: 5_000,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001#grok",
      persona: "grok",
      message: msg({ messageId: "m3", mentioned: false }),
      nowMs: 10_000,
    });
    expect(c.hasActiveWindow("qq:group:70001", "10001")).toBe(true);
    expect(c.collectReady(10_000 + COALESCE_WINDOW_MS - 1)).toEqual([]);
    const ready = c.collectReady(25_000);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ anchorMessageId: "m3", persona: "默认", mandatory: true });
    expect(c.hasActiveWindow("qq:group:70001", "10001")).toBe(false);
  });

  it("TIME-02: isolates senders, marks mandatory & shouldQuote for group", () => {
    const c = new CoalescerState();
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: msg({ messageId: "m1", mentioned: true }),
      nowMs: 0,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: msg({ messageId: "m2", mentioned: false, hasReply: true }),
      nowMs: 3_000,
      replyToOther: true,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10002",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: msg({ userId: "10002", messageId: "o1", mentioned: false }),
      nowMs: 2_000,
    });
    expect(c.collectReady(17_000)[0]?.senderId).toBe("10002");
    expect(c.collectReady(18_000)[0]).toMatchObject({
      mandatory: true,
      shouldQuote: true,
      anchorMessageId: "m2",
    });
  });
});

describe("timing policy (TIME-03..TIME-09)", () => {
  it("TIME-05 & TIME-09: curfew [2, 9) never blocks @ mandatory", () => {
    expect([isCurfewHour(1), isCurfewHour(2), isCurfewHour(8), isCurfewHour(9)]).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(
      evaluateGate(msg({ mentioned: true }), {
        masterQq: "10001",
        privateWhitelist: [],
        groups: ["70001"],
      }).allow,
    ).toBe(true);
  });

  it("TIME-03/04: backpressure defers and requeueFront preserves order without loss", () => {
    const col = new FreeBeatCollector();
    const tick = (t: number, h: number, busy = false, at = false) =>
      col.tick(t, { localHour: h, isSessionBusy: () => busy, hasActiveAtWindow: () => at });
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "f1" }), 0);
    expect(tick(60_000, 12, true, false)).toEqual([]);
    expect(tick(65_000, 12, false, true)).toEqual([]);
    expect(tick(70_000, 3, false, false)).toEqual([]);
    const flushed = tick(120_000, 12);
    expect(flushed).toHaveLength(1);
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "f2" }), 121_000);
    if (flushed[0]) col.requeueFront("qq:group:70001", flushed[0], 122_000);
    expect(tick(123_000, 12)[0]?.messages.map((m) => m.messageId)).toEqual(["f1", "f2"]);
  });

  it("TIME-06/07: tail guard, hard cut at +20s, and cap at 50 dropping oldest", () => {
    const col = new FreeBeatCollector();
    const ctx = { localHour: 12, isSessionBusy: () => false, hasActiveAtWindow: () => false };
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "a" }), 0);
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "b" }), 55_000);
    expect(col.tick(60_000, ctx)).toEqual([]);
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "c" }), 70_000);
    col.enqueue("qq:group:70001", "70001", msg({ messageId: "d" }), 78_000);
    expect(col.tick(79_000, ctx)).toEqual([]);
    expect(col.tick(80_000, ctx)[0]?.hardCutoff).toBe(true);

    const capped = new FreeBeatCollector();
    for (let i = 1; i <= 60; i += 1)
      capped.enqueue("qq:group:70001", "70001", msg({ messageId: `m${i}` }), 0);
    expect(capped.totalDroppedCount("qq:group:70001")).toBe(10);
    const out = capped.tick(60_000, ctx);
    expect(out[0]?.messages[0]?.messageId).toBe("m11");
    expect(out[0]?.messages[49]?.messageId).toBe("m60");
    expect(
      resolveEngageConfig("70002", { freeSeconds: 60, byGroup: { "70002": { freeSeconds: 30 } } })
        .freeSeconds,
    ).toBe(30);
  });

  it("TIME-08 & lurk header: interval formula, quiet gate, 10s cap, persona reset", () => {
    expect(computeBrowseIntervalSec(0, 0.5)).toBeNull();
    expect(computeBrowseIntervalSec(1, 0)).toBeCloseTo(2520, 5);
    expect(computeBrowseIntervalSec(1, 1)).toBeCloseTo(4680, 5);
    const s = new AutonomousBrowseState();
    s.recordActivity("70001", 0);
    const base = {
      ratePerHour: 1,
      localHour: 12,
      hasUnreadBuffer: false,
      inFlightEval: false,
      sessionBusy: false,
      rand01: 0,
    };
    expect(
      s.tick("70001", { ...base, nowMs: 5 * 60_000, deltaMs: 60_000 }).accumulatedSilentMs,
    ).toBe(BROWSE_MAX_TICK_MS);
    let openedCount = 0;
    let firstWinId = "";
    let now = 5 * 60_000;
    for (let i = 0; i < 251; i += 1) {
      now += BROWSE_MAX_TICK_MS;
      const res = s.tick("70001", { ...base, nowMs: now, deltaMs: BROWSE_MAX_TICK_MS });
      if (res.open) {
        openedCount += 1;
        if (!firstWinId) firstWinId = res.windowId;
      }
      if (now < QUIET_THRESHOLD_MS) expect(res.open).toBe(false);
    }
    expect(openedCount).toBe(1);
    expect(firstWinId).toMatch(/^free-/);
    expect(s.getAccumulatedSilentMs("70001")).toBe(0);
    let lurk = resetLurkState();
    expect(computeLurkHeader(lurk)).toBe("旁听中");
    expect(computeLurkHeader({ ...lurk, mentioned: true })).toBe("有人@了你");
    lurk = advanceLurkState(lurk, false);
    expect(computeLurkHeader(lurk)).toBe("已连续潜水 1 拍");
    lurk = advanceLurkState(lurk, true);
    expect(computeLurkHeader(lurk)).toBe("已连续接话 1 拍");
    expect(computeLurkHeader(resetLurkState())).toBe("旁听中");
  });
});
