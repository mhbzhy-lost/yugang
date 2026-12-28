/**
 * 极短词起手（shortOpenerProbability，缺省 0.3 热配）：
 *  - 仅群聊日常聊天轮掷骰；私聊 / 子代理回注轮 / worker 轮绝不注入；
 *  - 0 关闭、1 必中、缺省 0.3 边界（0.29 中、0.31 不中）；
 *  - 命中行经 finalizeRoundText.extraHints 并入 <system-reminder kind="round">，位于 round_action_directive 之前；
 *  - submitRound 接线以源码形态钉住（同 test/voice-hints-wiring.test.ts 先例）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shortOpenerHints } from "../src/app/rounds.ts";
import { finalizeRoundText } from "../src/qq/round-input.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";

const messages = loadPrompts(PROMPT_ROOT).messages;
const HINT = messages["round_short_opener_hint"]!;
const fixed = (value: number) => () => value;
/** shortOpenerHints(isGroup, isSubagentResult, roundKind, probability, random, messages) */
const roll = (o: { isGroup?: boolean; isSubagentResult?: boolean; roundKind?: "answer" | "ambient" | "injection" | "worker"; probability: number; random?: () => number }) =>
  shortOpenerHints(o.isGroup ?? true, o.isSubagentResult ?? false, o.roundKind ?? "answer", o.probability, o.random, messages);
const ROOT = new URL("..", import.meta.url);
const ROUNDS_SRC = readFileSync(new URL("src/app/rounds.ts", ROOT), "utf8");

test("文案：round_short_opener_hint 语义为「第一条气泡 5 字以内极短词，后续不限」，零方括号零圆括号", () => {
  assert.ok(HINT.includes("第一条气泡") && HINT.includes("5字以内"), HINT);
  assert.ok(HINT.includes("后续气泡") && HINT.includes("不限"), "不是整轮只说一个词");
  assert.doesNotMatch(HINT, /[（）()\[\]]/);
});

test("shortOpenerHints：缺省 0.3 掷骰（0.29 中、0.31 不中），0 关闭、1 必中", () => {
  assert.deepEqual(roll({ probability: 0.3, random: fixed(0.29) }), [HINT]);
  assert.deepEqual(roll({ probability: 0.3, random: fixed(0.31) }), []);
  assert.deepEqual(roll({ probability: 0, random: fixed(0) }), []);
  assert.deepEqual(roll({ probability: 1 }), [HINT], "1 必中且不消耗随机数");
  assert.ok(roll({ probability: 0.3 }).length <= 1, "缺省 Math.random 不抛错");
});

test("shortOpenerHints：私聊 / 子代理回注轮 / worker 轮即使概率 1 也绝不注入", () => {
  assert.deepEqual(roll({ probability: 1, isGroup: false }), [], "私聊不注入");
  assert.deepEqual(roll({ probability: 1, isSubagentResult: true }), [], "回注轮不注入");
  assert.deepEqual(roll({ probability: 1, roundKind: "worker" }), [], "worker 轮不注入");
  assert.deepEqual(roll({ probability: 1, roundKind: "injection" }), [HINT], "群聊主动交流机会拍属于日常聊天轮");
  assert.deepEqual(roll({ probability: 1, roundKind: "ambient" }), [HINT]);
});

test("finalizeRoundText：extraHints 并入 round 块、位于 round_action_directive 之前；私聊 / 回注轮即使误传也不插行", () => {
  const list = "以下为群聊新消息：\n> 消息起始\n[m:1] 张三(10001): 晚上吃啥\n> 消息结束";
  const out = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01", extraHints: [HINT] });
  const roundOpen = out.indexOf('<system-reminder kind="round"');
  const roundClose = out.indexOf("</system-reminder>", roundOpen);
  const hintIdx = out.indexOf(HINT);
  assert.ok(roundOpen > 0 && hintIdx > roundOpen && hintIdx < roundClose, `起手提示必须在 round 块内：\n${out}`);
  assert.ok(hintIdx < out.indexOf(messages["round_action_directive"]!), "起手提示排在 round_action_directive 之前");
  assert.equal(out.split(HINT).length, 2, "只出现一次");

  const none = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01" });
  assert.equal(none.includes(HINT), false, "未传 extraHints 不插行");
  assert.equal(finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01", extraHints: ["  "] }), none, "空白行不插");
});

test("接线守卫：submitRound 实时读热配 shortOpenerProbability，经 extraHints 传入 finalizeRoundText", () => {
  const body = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function submitRound("), ROUNDS_SRC.indexOf("async function compactWithGuard("));
  assert.match(body, /fishConfig\(\)\.config\.shortOpenerProbability/, "概率必须实时取热配");
  assert.match(body, /extraHints: shortOpenerHints\(isGroup, isSubagentResult, roundKind, /);
  assert.match(ROUNDS_SRC, /if \(!isGroup \|\| isSubagentResult \|\| roundKind === "worker"\) return \[\];/, "私聊 / 回注轮 / worker 轮机械短路");
});
