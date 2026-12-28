/**
 * voice_hints 群聊 + 私聊接线（2026-12-28 恢复）：
 *  - 概率缺省 0.2（热配 fish.config.json voiceHintProbability：0 关、1 必中），无语音能力 fail-closed；
 *  - 掷出的语音提醒经 finalizeRoundText 并入 <system-reminder kind="round">，排在 round_action_directive 之前；
 *  - 生产态群聊（burst / shard）补传 brainIdentity，输出含「你当前的身份为：…」；
 *  - 宿主 / 入站接线以源码形态断言钉住（同 test/round-image-strip.test.ts 先例）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MASTER_VOICE_HINT_PROBABILITY, WATCHED_VOICE_HINT_PROBABILITY, appendVoiceHintLines, shouldHintMasterVoice } from "../src/egress/voice-hint.ts";
import { finalizeRoundText } from "../src/qq/round-input.ts";
import { withContext } from "../src/channel/debounce.ts";
import { renderOpenMessageList } from "../src/qq/round-input.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";

const messages = loadPrompts(PROMPT_ROOT).messages;
const ROOT = new URL("..", import.meta.url);
const ROUNDS_SRC = readFileSync(new URL("src/app/rounds.ts", ROOT), "utf8");
const PIPELINE_SRC = readFileSync(new URL("src/inbound/pipeline.ts", ROOT), "utf8");

const fixed = (value: number) => () => value;

test("voice_hints 缺省概率 0.2，文案为第二人称命令式且不含括号", () => {
  assert.equal(WATCHED_VOICE_HINT_PROBABILITY, 0.2);
  assert.equal(MASTER_VOICE_HINT_PROBABILITY, 0.2);
  for (const key of ["engage_policy_watched_voice", "engage_policy_master_voice", "private_master_voice_hint"] as const) {
    const line = messages[key];
    assert.ok(line.startsWith("语音提醒："), `${key} 应为语音提醒头`);
    assert.ok(line.includes("say_voice"), `${key} 应指向 say_voice`);
    assert.ok(!/[（(]/.test(line), `${key} 不得含括号动作`);
    assert.ok(!line.includes("人格"), `${key} 统一用「身份」而非旧「人格」措辞`);
  }
  assert.ok(messages["engage_policy_watched_voice"]!.includes("[特别关注]"));
  assert.ok(messages["engage_policy_master_voice"]!.includes("[主人]"));
});

test("群聊 [特别关注]：缺省 0.2 掷骰（0.19 中、0.21 不中），热配 0 关闭、1 必中；无语音能力 fail-closed", () => {
  const base = () => ({ lines: [] as string[], isGroup: true, hasVoiceCapability: true, hasWatchedSpeaker: true, messages });
  assert.deepEqual(appendVoiceHintLines({ ...base(), random: fixed(0.19) }), [messages["engage_policy_watched_voice"]], "缺省 0.2：0.19 命中");
  assert.deepEqual(appendVoiceHintLines({ ...base(), random: fixed(0.21) }), [], "缺省 0.2：0.21 未命中");
  assert.deepEqual(appendVoiceHintLines({ ...base(), probability: 0, random: fixed(0) }), [], "热配 0：必不触发");
  assert.deepEqual(appendVoiceHintLines({ ...base(), probability: 1 }), [messages["engage_policy_watched_voice"]], "热配 1：必触发");
  assert.deepEqual(appendVoiceHintLines({ ...base(), hasVoiceCapability: false, probability: 1 }), [], "无语音能力 fail-closed");
  assert.deepEqual(appendVoiceHintLines({ ...base(), isGroup: false }), [], "非群聊不追加");
});

test("群聊 [主人]：仅在无 [特别关注] 发言者时掷骰，命中追加 engage_policy_master_voice；缺省 0.2", () => {
  const base = () => ({ lines: [] as string[], isGroup: true, hasVoiceCapability: true, hasWatchedSpeaker: false, hasMasterSpeaker: true, messages });
  assert.deepEqual(appendVoiceHintLines({ ...base(), random: fixed(0.19) }), [messages["engage_policy_master_voice"]]);
  assert.deepEqual(appendVoiceHintLines({ ...base(), random: fixed(0.21) }), []);
  assert.deepEqual(
    appendVoiceHintLines({ ...base(), probability: 0, hasWatchedSpeaker: true, random: fixed(0) } as never),
    [],
    "有特别关注发言者时只判特别关注，不回退掷主人",
  );
  assert.deepEqual(appendVoiceHintLines({ ...base(), probability: 0, random: fixed(0) }), []);
  assert.deepEqual(appendVoiceHintLines({ ...base(), probability: 1, hasMasterSpeaker: false }), [], "无主人发言不推");
});

test("私聊 [主人]：shouldHintMasterVoice 同一概率口径（缺省 0.2、0 关、1 必中、无语音能力 fail-closed）", () => {
  const base = () => ({ hasVoiceCapability: true, hasMasterSpeaker: true });
  assert.equal(shouldHintMasterVoice({ ...base(), random: fixed(0.19) }), true);
  assert.equal(shouldHintMasterVoice({ ...base(), random: fixed(0.21) }), false);
  assert.equal(shouldHintMasterVoice({ ...base(), probability: 0, random: fixed(0) }), false);
  assert.equal(shouldHintMasterVoice({ ...base(), probability: 1 }), true);
  assert.equal(shouldHintMasterVoice({ ...base(), hasVoiceCapability: false, probability: 1 }), false);
  assert.equal(shouldHintMasterVoice({ ...base(), hasMasterSpeaker: false, probability: 1 }), false);
});

test("finalizeRoundText：voiceHints 并入 <system-reminder kind=\"round\">，位于 round_action_directive 之前；空数组不插行", () => {
  const list = "以下为群聊新消息：\n> 消息起始\n[m:1] 张三(10001): 晚上吃啥\n> 消息结束";
  const withHint = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "v01", voiceHints: [messages["engage_policy_master_voice"]!] });
  const roundOpen = withHint.indexOf('<system-reminder kind="round"');
  const roundClose = withHint.indexOf("</system-reminder>", roundOpen);
  const hintIdx = withHint.indexOf(messages["engage_policy_master_voice"]!);
  const directiveIdx = withHint.indexOf(messages["round_action_directive"]!);
  assert.ok(roundOpen > 0 && hintIdx > roundOpen && hintIdx < roundClose, `语音提醒必须在 round 块内：\n${withHint}`);
  assert.ok(hintIdx < directiveIdx, "语音提醒排在 round_action_directive 之前");
  assert.ok(withHint.indexOf("</untrusted_group_chat>") < roundOpen, "round 块在非信任围栏之外");

  const none = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "v01", voiceHints: [] });
  assert.equal(none.includes(messages["engage_policy_master_voice"]!), false);
  assert.equal(finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "v01", voiceHints: ["  "] }), none, "空白行不插");
});

test("接线守卫：submitRound 实时读热配 voiceHintProbability，群聊走 appendVoiceHintLines、私聊走 shouldHintMasterVoice，无语音能力 fail-closed", () => {
  const submitBody = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function submitRound("), ROUNDS_SRC.indexOf("async function compactWithGuard("));
  assert.match(submitBody, /fishConfig\(\)\.config\.voiceHintProbability/, "概率必须实时取热配");
  assert.match(submitBody, /registry\.forChatKey\(chatKey\)\?\.capabilities\.voice !== false/, "平台无语音能力 fail-closed");
  assert.match(submitBody, /voiceConfigFor\(mappingKeys\.get\(String\(conv\.id\)\) \?\? chatKey\)\?\.url/, "未配音色 fail-closed");
  assert.match(submitBody, /if \(isGroup\) \{\s*appendVoiceHintLines\(\{/);
  assert.match(submitBody, /isPrivateChatKey\(chatKey\) && shouldHintMasterVoice\(\{/);
  assert.match(submitBody, /renderPrivateMasterVoiceHint\(fish\.prompts\.messages\)/);
  assert.match(submitBody, /const activePersona = personaOf\(mappingKeys\.get\(String\(conv\.id\)\) \?\? chatKey\)/, "activePersona 必须按当前会话解析");
  assert.match(submitBody, /voiceHints,\s*persona: (?:personaOf\(|activePersona)/, "voiceHints 必须传给 finalizeRoundText");
  const privateCall = PIPELINE_SRC.slice(PIPELINE_SRC.indexOf("const roundPromise = submitRound("), PIPELINE_SRC.indexOf("const roundPromise = submitRound(") + 1200);
  assert.match(privateCall, /hasMasterSpeaker: entries\.some\(\(entry\) => isMasterUserOn\(masters, platformOfChatKey\(chatKey\), entry\.msg\.userId\)\),/, "私聊入站必须按本批发言人传 hasMasterSpeaker");
  assert.match(privateCall, /hasLookImages: true \} : \{\}\)/, "私聊入站 look 提示走 hasLookImages");
});

test("生产态群聊 burst / shard 补传 brainIdentity，输出含「你当前的身份为：…」；私聊不传", () => {
  const burstBody = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function runDirectBurstSpeaker("), ROUNDS_SRC.indexOf("async function runDirectShardSpeaker("));
  assert.match(burstBody, /\.\.\.\(isGroupChatKey\(burstKey\) \? \{ brainIdentity: personaOf\(mappingKeys\.get\(String\(conv\.id\)\) \?\? burstKey\) \} : \{\}\)/);
  assert.match(burstBody, /hasWatchedSpeaker: messages\.some\(/, "burst 必须按本批判定特别关注发言者");
  assert.match(burstBody, /hasMasterSpeaker: messages\.some\(/, "burst 必须按本批判定主人发言者");
  const shardBody = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function runDirectShardSpeaker("), ROUNDS_SRC.indexOf("const fallbackWorkerLocks"));
  assert.match(shardBody, /brainIdentity: shardPersona/);
  assert.match(shardBody, /personaOf\(mappingKeys\.get\(String\(conv\.id\)\) \?\? chatKey\)/);
  assert.match(shardBody, /hasWatchedSpeaker: fresh\.some\(/);
  assert.match(shardBody, /hasMasterSpeaker: fresh\.some\(/);
  assert.ok(!shardBody.includes('messages["image_look_hint"]'), "shard 不再外置拼 image_look_hint，统一走 hasLookImages");
  assert.match(shardBody, /\.\.\.\(hasLookImages \? \{ hasLookImages: true \} : \{\}\),/);

  // 渲染真源：brainIdentity → brain_identity_line
  const anchor = { chatKey: "qq:group:42", messageId: 1, userId: 2000, nickname: "张三", text: "早上好", at: 1_700_000_000_000 } as never;
  const rendered = withContext(anchor, [], [], { master: "1000", messages, now: 1_700_000_000_000, brainIdentity: "爱莉希雅" }).content;
  assert.ok(rendered.includes(`你当前的身份为：爱莉希雅`), rendered);
  const plain = withContext(anchor, [], [], { master: "1000", messages, now: 1_700_000_000_000 }).content;
  assert.ok(!plain.includes("你当前的身份为"), "私聊（不传 brainIdentity）不出现身份行");
  const list = renderOpenMessageList([{ messageId: "1", userId: "2000", nickname: "张三", text: "早上好" }], messages, () => false, () => false, { referenceNow: 1_700_000_000_000, brainIdentity: "claude" });
  assert.ok(list.includes("你当前的身份为：claude"));
});
