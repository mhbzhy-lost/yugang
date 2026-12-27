/**
 * Speaker 尾部轻量篇幅拨片单测：
 * 覆盖冷启动跳过、mustReply/hasSceneFacts 跳过、休眠 1 拍防连推、
 * 5 档欠账优先级（shorten / single / tiny / short / multi）、滑窗裁剪与 reset。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createSpeakerLengthPacer, WINDOW_BEATS } from "../src/app/speaker-length-pacing.ts";
import type { PersonaStyleProfile } from "../src/prompt/engage-profile.ts";

const PROFILE: PersonaStyleProfile = {
  lengthP50: 16,
  longRatio: 0.2,
  shortRatio: 0.35,
  tinyRatio: 0.1,
  multiMsgRatio: 0.2,
  signatureTokens: [],
};

test("冷启动（< 2 拍）与缺 profile / mustReply / hasSceneFacts 一律跳过", () => {
  const pacer = createSpeakerLengthPacer();
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);
  pacer.record("g1", ["这是一条非常非常非常非常非常非常非常非常非常长的句子"], false);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);

  pacer.record("g1", ["这是一条非常非常非常非常非常非常非常非常非常长的句子"], false);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");
  assert.equal(pacer.pick("g1", { profile: undefined, mustReply: false, hasSceneFacts: false }), undefined);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: true, hasSceneFacts: false }), undefined);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: true }), undefined);
});

test("休眠 1 拍防连推：上一发声拍 nudged=true 时返回 undefined，再记录一拍 nudged=false 后恢复", () => {
  const pacer = createSpeakerLengthPacer();
  const longText = "这是一条非常非常非常非常非常非常非常非常非常长的句子";
  pacer.record("g1", [longText], false);
  pacer.record("g1", [longText], false);
  pacer.record("g1", [longText], true);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);

  pacer.record("g1", [longText], false);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");
});

test("空发言 record 不污染窗口与休眠状态", () => {
  const pacer = createSpeakerLengthPacer();
  const longText = "这是一条非常非常非常非常非常非常非常非常非常长的句子";
  pacer.record("g1", [longText], false);
  pacer.record("g1", [], true);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);
  pacer.record("g1", [longText], false);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");
});

test("single 不饿死 tiny/short：上一轮推过 single 后下一非休眠拍轮转到 tiny 或 short", () => {
  const pacer = createSpeakerLengthPacer();
  const med = "八个字的正常回复";
  for (let i = 0; i < 10; i++) pacer.record("g", [med, med], false);
  assert.equal(pacer.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "single");
  pacer.record("g", [med, med], true);
  assert.equal(pacer.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);
  pacer.record("g", [med, med], false);
  assert.equal(pacer.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "tiny");
});

test("5 档优先级：shorten > single > tiny > short > multi", () => {
  // 1) shorten（长句比例过高）
  const p1 = createSpeakerLengthPacer();
  const longLine = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉";
  for (let i = 0; i < 3; i++) p1.record("g", [longLine, longLine], false);
  assert.equal(p1.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");

  // 1b) shorten（P50 超出目标 + 6，即使 >28 字比例为 0）
  const p1b = createSpeakerLengthPacer();
  const midLine = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅"; // 23 字 > 16 + 6
  for (let i = 0; i < 3; i++) p1b.record("g", [midLine], false);
  assert.equal(p1b.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");

  // 2) single（多条率过高：100% vs 20%+18%）
  const p2 = createSpeakerLengthPacer();
  for (let i = 0; i < 4; i++) p2.record("g", ["好耶", "哈哈哈"], false);
  assert.equal(p2.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "single");

  // 3) tiny（极短词欠账且最近 max(4, round(1/0.1))=10 条里 0 条 <=5 字）
  const p3 = createSpeakerLengthPacer();
  const medLine = "八个字的正常回复";
  for (let i = 0; i < 10; i++) p3.record("g", [medLine], false);
  assert.equal(p3.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "tiny");

  // 4) short（极短词已满足不缺，但短句占比低）
  const p4 = createSpeakerLengthPacer();
  const fourteen = "十四字左右的普通群聊回应话语";
  const tiny = "嗯";
  // 1 条 tiny + 9 条 14字 → tinyRatio=0.10 (达标), shortRatio=0.10 (< 0.35-0.10=0.25), P50=14 (<=22), longRatio=0, multiRatio=0
  p4.record("g", [tiny], false);
  for (let i = 0; i < 9; i++) p4.record("g", [fourteen], false);
  assert.equal(p4.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "short");

  // 5) multi（短句和极短词都满足，但最近 4 拍均为单气泡，多条率 0 < 0.20 - 0.12 = 0.08）
  const p5 = createSpeakerLengthPacer();
  p5.record("g", ["嗯"], false);
  p5.record("g", ["确实不错呢"], false);
  p5.record("g", ["好呀好呀"], false);
  p5.record("g", ["我觉得可以的呀"], false);
  assert.equal(p5.pick("g", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "multi");
});

test("滑窗裁剪至 16 拍与 reset 隔离", () => {
  const pacer = createSpeakerLengthPacer();
  const longLine = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉";
  for (let i = 0; i < 5; i++) pacer.record("g1", [longLine], false);
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");

  // 连续写入 WINDOW_BEATS 拍合规短句，旧长句全部滑出窗口
  for (let i = 0; i < WINDOW_BEATS; i++) {
    pacer.record("g1", i % 5 === 0 ? ["好耶", "冲"] : ["嗯嗯挺好的"], false);
  }
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);

  // reset 只清目标群
  pacer.record("g2", [longLine], false);
  pacer.record("g2", [longLine], false);
  pacer.record("g2", [longLine], false);
  pacer.reset("g1");
  assert.equal(pacer.pick("g1", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), undefined);
  assert.equal(pacer.pick("g2", { profile: PROFILE, mustReply: false, hasSceneFacts: false }), "shorten");
});
