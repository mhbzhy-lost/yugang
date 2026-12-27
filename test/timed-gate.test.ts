import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WARM_EAR_MAX_CONSECUTIVE_BEATS,
  WARM_EAR_WINDOW_MS,
  createTimedGate,
} from "../src/channel/timed-gate.ts";

describe("createTimedGate", () => {
  it("潜水态按 timedChance 抽签，timedChance=0/1 边界准确", () => {
    const gate = createTimedGate();
    const chat = "qq:group:1";
    assert.deepEqual(
      gate.decide(chat, { now: 1000, hasReplyToSelf: false, timedChance: 0.2, random: () => 0.19 }),
      { allow: true, reason: "chance_hit" },
    );
    assert.deepEqual(
      gate.decide(chat, { now: 1000, hasReplyToSelf: false, timedChance: 0.2, random: () => 0.2 }),
      { allow: false, reason: "chance_miss" },
    );
    assert.deepEqual(
      gate.decide(chat, { now: 1000, hasReplyToSelf: false, timedChance: 0, random: () => 0 }),
      { allow: false, reason: "chance_miss" },
    );
    assert.deepEqual(
      gate.decide(chat, { now: 1000, hasReplyToSelf: false, timedChance: 1, random: () => 0.999 }),
      { allow: true, reason: "chance_hit" },
    );
  });

  it("hasReplyToSelf=true 在 timedChance=0 时依然豁免放行（reply_to_self）", () => {
    const gate = createTimedGate();
    assert.deepEqual(
      gate.decide("qq:group:2", { now: 5000, hasReplyToSelf: true, timedChance: 0, random: () => 0.99 }),
      { allow: true, reason: "reply_to_self" },
    );
  });

  it("发言后 120s 内进入 warm_ear 豁免概率门，超时回落 timedChance", () => {
    const gate = createTimedGate();
    const chat = "qq:group:3";
    gate.noteOutcome(chat, { spoke: true, now: 10_000 });
    assert.deepEqual(
      gate.decide(chat, { now: 10_000 + WARM_EAR_WINDOW_MS, hasReplyToSelf: false, timedChance: 0, random: () => 0.99 }),
      { allow: true, reason: "warm_ear" },
    );
    assert.deepEqual(
      gate.decide(chat, { now: 10_000 + WARM_EAR_WINDOW_MS + 1, hasReplyToSelf: false, timedChance: 0.2, random: () => 0.99 }),
      { allow: false, reason: "chance_miss" },
    );
  });

  it("连续热耳发言满 3 拍后第 4 拍自动退出热耳回落 timedChance", () => {
    const gate = createTimedGate();
    const chat = "qq:group:4";
    assert.equal(WARM_EAR_MAX_CONSECUTIVE_BEATS, 3);
    gate.noteOutcome(chat, { spoke: true, now: 1_000 }); // beat 1
    assert.equal(gate.decide(chat, { now: 11_000, hasReplyToSelf: false, timedChance: 0 }).reason, "warm_ear");
    gate.noteOutcome(chat, { spoke: true, now: 11_000 }); // beat 2
    assert.equal(gate.decide(chat, { now: 21_000, hasReplyToSelf: false, timedChance: 0 }).reason, "warm_ear");
    gate.noteOutcome(chat, { spoke: true, now: 21_000 }); // beat 3 -> cap reached
    assert.deepEqual(
      gate.decide(chat, { now: 31_000, hasReplyToSelf: false, timedChance: 0.2, random: () => 0.99 }),
      { allow: false, reason: "chance_miss" },
    );
  });

  it("热耳期内收到 spoke=false（ignore/沉默）立刻退出热耳回落 timedChance", () => {
    const gate = createTimedGate();
    const chat = "qq:group:5";
    gate.noteOutcome(chat, { spoke: true, now: 1_000 });
    assert.equal(gate.decide(chat, { now: 5_000, hasReplyToSelf: false, timedChance: 0 }).reason, "warm_ear");
    gate.noteOutcome(chat, { spoke: false, now: 5_000 });
    assert.deepEqual(
      gate.decide(chat, { now: 6_000, hasReplyToSelf: false, timedChance: 0.2, random: () => 0.99 }),
      { allow: false, reason: "chance_miss" },
    );
  });

  it("reset(chatKey) 彻底清空热耳状态且不影响其他群", () => {
    const gate = createTimedGate();
    gate.noteOutcome("qq:group:a", { spoke: true, now: 1_000 });
    gate.noteOutcome("qq:group:b", { spoke: true, now: 1_000 });
    gate.reset("qq:group:a");
    assert.deepEqual(
      gate.decide("qq:group:a", { now: 5_000, hasReplyToSelf: false, timedChance: 0 }),
      { allow: false, reason: "chance_miss" },
    );
    assert.deepEqual(
      gate.decide("qq:group:b", { now: 5_000, hasReplyToSelf: false, timedChance: 0 }),
      { allow: true, reason: "warm_ear" },
    );
  });
});
