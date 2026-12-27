import assert from "node:assert/strict";
import { test } from "node:test";
import { createSocialStateTracker } from "../src/index.ts";
import { msg } from "./fixtures.ts";

test("10 分钟滑窗：过期消息滑出、占屏比与活跃人数随之变化", () => {
  let now = 10 * 60_000;
  const tracker = createSocialStateTracker({ now: () => now });
  tracker.observe(msg(1, { at: now - 9 * 60_000, isSelf: true }));
  tracker.observe(msg(2, { at: now - 5 * 60_000 }));
  tracker.observe(msg(3, { at: now - 1 * 60_000 }));
  let snap = tracker.snapshot();
  assert.equal(snap.messageCount, 3);
  assert.equal(snap.activeSpeakers, 3);
  assert.equal(snap.windowMs, 10 * 60_000);
  assert.ok(Math.abs(snap.selfShare - 1 / 3) < 1e-9);
  now += 2 * 60_000;
  snap = tracker.snapshot();
  assert.equal(snap.messageCount, 2);
  assert.equal(snap.selfShare, 0);
});

test("consecutiveQuietBeats：每拍无新消息则递增，有新消息归零", () => {
  const tracker = createSocialStateTracker();
  assert.equal(tracker.markBeat().consecutiveQuietBeats, 1);
  assert.equal(tracker.markBeat().consecutiveQuietBeats, 2);
  tracker.observe(msg(1, { at: Date.now() }));
  assert.equal(tracker.markBeat().consecutiveQuietBeats, 0);
  assert.equal(tracker.markBeat().consecutiveQuietBeats, 1);
});

test("1v1 交替计数无硬上限，firstSpeakAt 锚定首句；第三人插话归零", () => {
  const tracker = createSocialStateTracker();
  tracker.observe(msg(1, { speakerId: "me", isSelf: true, at: 5 }));
  assert.equal(tracker.snapshot().oneOnOne.active, false);
  for (let i = 2; i <= 40; i++) {
    tracker.observe(msg(i, { speakerId: i % 2 === 0 ? "other" : "me", isSelf: i % 2 === 1, at: 5 + i }));
  }
  let one = tracker.snapshot().oneOnOne;
  assert.equal(one.active, true);
  assert.equal(one.alternations, 40);
  assert.equal(one.firstSpeakAt, 5);
  assert.deepEqual([...one.speakers].sort(), ["me", "other"]);
  tracker.observe(msg(41, { speakerId: "third", at: 100 }));
  one = tracker.snapshot().oneOnOne;
  assert.equal(one.active, false);
  assert.equal(one.alternations, 0);
  assert.equal(one.firstSpeakAt, undefined);
});

test("同一人连说不算交替：计数从头开始", () => {
  const tracker = createSocialStateTracker();
  tracker.observe(msg(1, { speakerId: "me", isSelf: true }));
  tracker.observe(msg(2, { speakerId: "other" }));
  tracker.observe(msg(3, { speakerId: "other" }));
  const one = tracker.snapshot().oneOnOne;
  assert.equal(one.alternations, 1);
  assert.equal(one.firstSpeakAt, msg(3).at);
});

test("错序到达的旧消息不打断当前 1v1", () => {
  const tracker = createSocialStateTracker();
  tracker.observe(msg(1, { speakerId: "me", isSelf: true, at: 10 }));
  tracker.observe(msg(2, { speakerId: "other", at: 11 }));
  tracker.observe(msg(3, { speakerId: "third", at: 3 }));
  const one = tracker.snapshot().oneOnOne;
  assert.equal(one.active, true);
  assert.equal(one.alternations, 2);
  assert.equal(one.firstSpeakAt, 10);
});

test("recentSelfUtterances 为有界环，只保留最近 maxSelfUtterances 条并按时间升序", () => {
  const tracker = createSocialStateTracker({ maxSelfUtterances: 3 });
  for (let i = 1; i <= 5; i++) {
    tracker.observe(msg(i, { speakerId: "me", isSelf: true, text: `我说${i}` }));
    tracker.observe(msg(100 + i, { speakerId: "other" }));
  }
  const snap = tracker.snapshot();
  assert.deepEqual(snap.recentSelfUtterances.map((item) => item.text), ["我说3", "我说4", "我说5"]);
  assert.equal(snap.recentSelfUtterances[2].at, msg(5).at);
});
