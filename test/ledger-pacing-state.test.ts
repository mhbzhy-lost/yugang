import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import {
  ledgerCasualSentCount,
  ledgerOf,
  ledgerSentCount,
  recordPromptTokens,
  recordSent,
  recordVoiceSent,
  resetPromptTokens,
} from "../src/egress/ledger.ts";
import { REPO_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { createSayVoiceTool } from "../src/tools/say_voice/tool.ts";
import type { RoundTrigger } from "../src/tools/types.ts";

const prompts = loadPrompts(join(REPO_ROOT, "prompt"));
const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
mergeToolMessages(manifests, prompts.messages);
const sayWordsManifest = manifests.get("say_words")!;
const sayVoiceManifest = manifests.get("say_voice")!;
const mediaRoot = join(REPO_ROOT, "var", "sandbox", "test-ledger-media");

test("ledger：recordSent 区分 casual/非 casual 计数且 ledgerCasualSentCount 严格单调", () => {
  const convId = "ledger-casual-monotonic";
  const l = ledgerOf(convId);
  // 模拟旧测试直接 push 无 casual 字段的条目
  l.recent.push({ text: "旧条一", at: 100 }, { text: "旧条二", at: 200 });
  assert.equal(ledgerCasualSentCount(l), 2);

  // 追加一条自由拍条目后绝不可倒退为 1
  recordSent(convId, ["自由拍三"], 300, "g1", "b1", true);
  assert.equal(l.recent.at(-1)?.casual, true);
  assert.ok(ledgerCasualSentCount(l) >= 2, "已有旧条目时追加记录不得破坏单调性");
  assert.equal(ledgerCasualSentCount(l), 3);

  // 追加一条 @ 必答非自由拍条目：只增 sentCount，不增 casualSentCount
  const beforeSent = ledgerSentCount(l);
  const beforeCasual = ledgerCasualSentCount(l);
  recordSent(convId, ["这是一条很长的@排障回复"], 400, "g2", "b2", false);
  assert.equal(l.recent.at(-1)?.casual, false);
  assert.equal(ledgerSentCount(l), beforeSent + 1);
  assert.equal(ledgerCasualSentCount(l), beforeCasual);

  // 省略 casual 时保持向后兼容：不写 entry.casual，且视为自由拍递增
  recordSent(convId, ["兼容默认"], 500, "g3", "b3");
  assert.equal("casual" in (l.recent.at(-1) ?? {}), false);
  assert.equal(ledgerCasualSentCount(l), beforeCasual + 1);

  // 200 条滑窗淘汰回归（F-238b39d2686f）：预置 200 条无 casual 旧条目后再写入非自由拍，不得因淘汰队首导致 casualSentCount 倒退
  const convEvict = "ledger-casual-evict-200";
  const le = ledgerOf(convEvict);
  for (let i = 0; i < 200; i += 1) le.recent.push({ text: `旧自由拍${i}`, at: 1000 + i });
  assert.equal(ledgerCasualSentCount(le), 200);
  recordSent(convEvict, ["非自由拍长排障"], 5000, "ge", "be", false);
  assert.equal(le.recent.length, 200);
  assert.equal(ledgerCasualSentCount(le), 200, "200 条滑窗淘汰不得导致 ledgerCasualSentCount 倒退");
});

test("ledger：recordVoiceSent、recordPromptTokens 与 resetPromptTokens 正常记录并忽略非法水位", () => {
  const convId = "ledger-voice-tokens";
  const l = ledgerOf(convId);
  recordVoiceSent(convId, 12_345);
  assert.equal(l.lastVoiceAt, 12_345);

  recordPromptTokens(convId, 16_500);
  assert.equal(l.lastPromptTokens, 16_500);

  // 非法水位值忽略，保留原值
  recordPromptTokens(convId, Number.NaN);
  recordPromptTokens(convId, -10);
  recordPromptTokens(convId, Number.POSITIVE_INFINITY);
  assert.equal(l.lastPromptTokens, 16_500);

  resetPromptTokens(convId);
  assert.equal(l.lastPromptTokens, 0);
});

function makeSayWordsRunner(
  convId: string,
  opts: { chatKey: string; trigger: RoundTrigger | undefined },
) {
  const tool = createSayWordsTool(sayWordsManifest, {
    prompts,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    mediaRoot,
    now: () => 1_766_100_000_000,
    chatKeyOf: () => opts.chatKey,
    membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
    isStyleGuardModelOf: () => false,
    triggerOf: () => opts.trigger,
  })!;
  let callSeq = 0;
  const api = {
    conversationId: convId,
    get callId() {
      callSeq += 1;
      return `c-${convId}-${callSeq}`;
    },
    snapshot: async () => ({ run: { inputs: [`r-${convId}-${callSeq}`] } }),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      await fn({ doc: async () => ({ queue: [] }), appendEntry: async () => {} });
    },
  };
  return async (text: string) => {
    await tool.execute({ replies: [{ messages: [text] }] } as never, api as never, BACKGROUND_CONTEXT);
  };
}

test("say_words：仅群聊自由拍记 casual=true；@必答、定时无trigger、私聊记 casual=false；subagent_result 不入账", async () => {
  // 1. 群聊自由拍 -> casual: true
  const convCasual = "sw-casual-true";
  await makeSayWordsRunner(convCasual, {
    chatKey: "qq:group:10001",
    trigger: { messageId: "1", mentionsBot: false, userId: "123456", kind: "ambient", quoteIds: new Set(["1"]) },
  })("日常随口接一句");
  assert.equal(ledgerOf(convCasual).recent.at(-1)?.casual, true);
  assert.equal(ledgerCasualSentCount(ledgerOf(convCasual)), 1);

  // 2. 群聊 @ 必答 -> casual: false
  const convAt = "sw-casual-at";
  await makeSayWordsRunner(convAt, {
    chatKey: "qq:group:10001",
    trigger: { messageId: "2", mentionsBot: true, userId: "123456", kind: "answer", quoteIds: new Set(["2"]) },
  })("这是一段很长的正经排障步骤说明");
  assert.equal(ledgerOf(convAt).recent.at(-1)?.casual, false);
  assert.equal(ledgerCasualSentCount(ledgerOf(convAt)), 0);

  // 3. 群聊无 trigger（如定时提醒轮）-> casual: false
  const convRemind = "sw-casual-no-trigger";
  await makeSayWordsRunner(convRemind, {
    chatKey: "qq:group:10001",
    trigger: undefined,
  })("定时提醒到点啦");
  assert.equal(ledgerOf(convRemind).recent.at(-1)?.casual, false);
  assert.equal(ledgerCasualSentCount(ledgerOf(convRemind)), 0);

  // 4. 私聊 -> casual: false
  const convPriv = "sw-casual-private";
  await makeSayWordsRunner(convPriv, {
    chatKey: "qq:private:123456",
    trigger: { messageId: "3", mentionsBot: false, userId: "123456", kind: "answer", quoteIds: new Set(["3"]) },
  })("私聊消息");
  assert.equal(ledgerOf(convPriv).recent.at(-1)?.casual, false);

  // 5. subagent_result -> 不写入账本
  const convSub = "sw-casual-subagent";
  await makeSayWordsRunner(convSub, {
    chatKey: "qq:group:10001",
    trigger: { mentionsBot: false, kind: "subagent_result" },
  })("后台回执摘要");
  assert.equal(ledgerOf(convSub).recent.length, 0);
});

test("say_voice：语音入队成功后写入 ledger.lastVoiceAt", async () => {
  const convId = "sv-last-voice-at";
  const ts = 1_766_200_000_000;
  const tmpMedia = mkdtempSync(join(tmpdir(), "yugang-ledger-voice-"));
  try {
    const tool = createSayVoiceTool(sayVoiceManifest, {
      prompts,
      limits: { ...DEFAULT_LIMITS, mediaRoot: tmpMedia },
      mediaRoot: tmpMedia,
      sandboxRoot: tmpMedia,
      now: () => ts,
      chatKeyOf: () => "qq:group:10001",
      ttsOf: () => ({ engine: "qwen-tts", url: "https://example.test", model: "m", voice: "v", apiKey: "k" }),
      ttsSynthesize: async (_cfg, _text, writeRoot) => {
        mkdirSync(join(writeRoot, "voice"), { recursive: true });
        writeFileSync(join(writeRoot, "voice", "test.mp3"), Buffer.from("ID3\0"));
        return { ref: "voice/test.mp3", bytes: 4 };
      },
      triggerOf: () => ({ messageId: "9", mentionsBot: false, userId: "123456", kind: "ambient" }),
    })!;
    const api = {
      conversationId: convId,
      callId: "cv1",
      snapshot: async () => ({ run: { inputs: ["rv1"] } }),
      commit: async (fn: (tx: unknown) => Promise<void>) => {
        await fn({ doc: async () => ({ queue: [] }), appendEntry: async () => {} });
      },
    };
    await tool.execute({ text: "嗨，想我了吗" } as never, api as never, BACKGROUND_CONTEXT);
    assert.equal(ledgerOf(convId).lastVoiceAt, ts);
  } finally {
    rmSync(tmpMedia, { recursive: true, force: true });
  }
});
