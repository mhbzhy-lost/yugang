/**
 * 群聊 Brain → Speaker 端到端集成回归测试（Task 6）：
 * 1) 自由拍主鱼 submit_situation_brief({ action: "ignore" }) → 终止轮次、零 Speaker 调用、socialState.consecutiveQuietBeats 递增；
 * 2) handoff → 零工具 Speaker 发声 → enqueue(recordTranscript: true) 出站 → writeSpeakerReplyFeedback 写入 fish.speaker_reply（摘要防双计）；
 * 3) @ 拍主鱼未交棒（brief: undefined）→ buildFallbackBrief 自动兜底交棒 Speaker 发声，绝不裸发主鱼正文。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { buildFallbackBrief, type ContextMessage, type SituationBrief } from "@yugang/context";
import { brainContextMessages } from "../src/app/context-templates.ts";
import { createGroupBrainBridge, writeSpeakerReplyFeedback } from "../src/app/group-brain-bridge.ts";
import { runGroupSpeaker, type SpeakerCompletionRequest } from "../src/app/group-speaker.ts";
import { SPEAKER_REPLY_ENTRY_KIND, renderCountedEntriesFromView } from "../src/compact.ts";
import { openFish } from "../src/harness.ts";
import { createModelCircuitBreaker } from "../src/model/fallback.ts";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";

const ctx = BACKGROUND_CONTEXT;
const prompts = loadPrompts(PROMPT_ROOT, AGENTS_ROOT);
const templates = brainContextMessages(prompts.messages);

test("群聊集成 1：自由拍主鱼调 submit_situation_brief(ignore) 后立刻终止且零 Speaker 调用，socialState 记沉默拍", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-gbi-m-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-gbi-w-"));
  const briefs = new Map<string, SituationBrief>();
  const emitted: string[] = [];
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot,
    workspaceRoot,
    emit: (_convId, p) => { emitted.push(...p.items); },
    react: () => {},
    triggerOf: () => ({ quoteIds: ["501"] }),
    onSituationBrief: (subId, brief) => { briefs.set(subId, brief); },
  });
  try {
    const conv = await open.group("qq:group:777001");
    let modelCalls = 0;
    const origStream = models.streamSimple.bind(models);
    models.streamSimple = ((...args) => {
      modelCalls += 1;
      return origStream(...args);
    }) as typeof models.streamSimple;

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_situation_brief", { action: "ignore", reason: "纯水群表情", scene: "闲聊", threads: [], references: [], focusMsgIds: [] })], { stopReason: "toolUse" }),
    ]);
    const sub = await conv.submit({ type: "input", content: "[m:501] 甲(1): 哈哈" }, ctx);
    await sub.wait(ctx);
    assert.equal(modelCalls, 1, "submit_situation_brief 必须立刻 terminate，不得发第二次主鱼请求");
    const brief = briefs.get(String(sub.id)) ?? [...briefs.values()][0];
    assert.equal(brief?.action, "ignore");

    const bridge = createGroupBrainBridge();
    bridge.recordPeerMessage("qq:group:777001", { msgId: "501", speakerId: "1", speakerName: "甲", text: "哈哈", at: 1000 });
    const outcome = await bridge.handoff({
      chatKey: "qq:group:777001",
      convId: "qq:group:777001",
      beat: "[m:501] 甲(1): 哈哈",
      brief,
      mustAnswer: false,
      recentMessages: [{ msgId: "501", speakerId: "1", speakerName: "甲", text: "哈哈", at: 1000 }],
      quoteIds: ["501"],
      seenLinks: new Set(),
      enqueue: async () => { throw new Error("ignore 路径不得唤起出站"); },
    });
    assert.equal(outcome.status, "brain_ignore");
    assert.deepEqual([...outcome.spokenTexts], []);
    assert.equal(bridge.snapshot("qq:group:777001").consecutiveQuietBeats, 0, "有新消息的当拍 markBeat 先归零 messagesSinceBeat");
    const outcome2 = await bridge.handoff({
      chatKey: "qq:group:777001",
      convId: "qq:group:777001",
      beat: "",
      brief,
      mustAnswer: false,
      recentMessages: [],
      quoteIds: [],
      seenLinks: new Set(),
      enqueue: async () => { throw new Error("ignore 路径不得唤起出站"); },
    });
    assert.equal(outcome2.status, "brain_ignore");
    assert.equal(bridge.snapshot("qq:group:777001").consecutiveQuietBeats, 1, "连续无新消息沉默拍后 consecutiveQuietBeats 递增");
    assert.deepEqual(emitted, []);
  } finally {
    await open.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("群聊集成 2：handoff → Speaker 零工具发声 → enqueue(recordTranscript) 与 fish.speaker_reply 回写防双计", async () => {
  const bridge = createGroupBrainBridge();
  const chatKey = "qq:group:777002";
  const recent: ContextMessage[] = [{ msgId: "601", speakerId: "1", speakerName: "乙", text: "今晚打游戏吗", at: 2000 }];
  bridge.recordPeerMessage(chatKey, recent[0]!);

  const requests: SpeakerCompletionRequest[] = [];
  const enqueued: { items: string[]; recordTranscript: boolean }[] = [];
  const speakerResult = await runGroupSpeaker({
    prompts,
    chatKey,
    conversationId: chatKey,
    packet: {
      beat: "[m:601] 乙(1): 今晚打游戏吗",
      brief: { action: "handoff", reason: "群友邀约", scene: "约游戏", threads: [], references: [], focusMsgIds: ["601"] },
      snapshot: bridge.snapshot(chatKey),
      recentMessages: recent,
    },
    candidates: [{ provider: "test", modelId: "speaker-1" }],
    circuit: createModelCircuitBreaker(),
    isUncensoredModelOf: () => false,
    quoteIds: ["601"],
    mustReply: false,
    seenLinks: new Set(),
    enqueue: async (payload, options) => {
      enqueued.push({ items: payload.items, recordTranscript: options?.recordTranscript === true });
    },
    completeText: async (req) => {
      requests.push(req);
      return { text: "走啊，九点见", usage: { provider: "test", model: "speaker-1", input: 5, output: 4, cacheRead: 0, cacheWrite: 0 } };
    },
  });
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0]!, "tools"), false);
  assert.deepEqual([...speakerResult.spokenTexts], ["走啊，九点见"]);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]!.recordTranscript, true);

  bridge.recordBotSpeak(chatKey, speakerResult.spokenTexts, 2005);
  assert.deepEqual([...bridge.snapshot(chatKey).recentSelfUtterances], [{ text: "走啊，九点见", at: 2005 }]);

  const written: unknown[] = [];
  await writeSpeakerReplyFeedback(
    { submit: async (submission) => { written.push(submission); } },
    ctx,
    speakerResult.spokenTexts,
    templates.brainSelfFeedbackPrefix,
  );
  assert.equal(written.length, 1);
  const entry = (written[0] as { entry: { kind: string; model: { role: string; content: { text: string }[] }[] } }).entry;
  assert.equal(entry.kind, SPEAKER_REPLY_ENTRY_KIND);
  assert.equal(entry.model[0]!.role, "assistant");
  assert.ok(entry.model[0]!.content[0]!.text.includes("走啊，九点见"));

  // renderCountedEntriesFromView 跳过 fish.speaker_reply，防与 fish.outbound 双计
  const counted = renderCountedEntriesFromView({
    entries: [
      { kind: "fish.outbound", data: { items: ["走啊，九点见"], at: 2005 } },
      { kind: SPEAKER_REPLY_ENTRY_KIND, model: entry.model },
    ],
  } as never);
  const rendered = counted.flatMap((c) => c.lines).join("\n");
  assert.equal(rendered.split("走啊，九点见").length - 1, 1, "fish.speaker_reply 不得造成我方发言双计");
});

test("群聊集成 3：@ 拍主鱼未交棒 → buildFallbackBrief 兜底交棒 Speaker 正常出站，零裸正文泄露", async () => {
  const recent: ContextMessage[] = [{ msgId: "701", speakerId: "2", speakerName: "丙", text: "@鱼 在吗", at: 3000 }];
  const fallbackBrief = buildFallbackBrief(recent, templates.brainFallbackScene);
  assert.equal(fallbackBrief.action, "handoff");

  const enqueued: string[] = [];
  const result = await runGroupSpeaker({
    prompts,
    chatKey: "qq:group:777003",
    conversationId: "qq:group:777003",
    packet: {
      beat: "[m:701] 丙(2): @鱼 在吗",
      brief: fallbackBrief,
      snapshot: createGroupBrainBridge().snapshot("qq:group:777003"),
      recentMessages: recent,
    },
    candidates: [{ provider: "test", modelId: "speaker-1" }],
    circuit: createModelCircuitBreaker(),
    isUncensoredModelOf: () => false,
    quoteIds: ["701"],
    anchorMsgId: "701",
    mustReply: true,
    seenLinks: new Set(),
    enqueue: async (payload) => { enqueued.push(...payload.items); },
    completeText: async () => ({
      text: "在呢",
      usage: { provider: "test", model: "speaker-1", input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
    }),
  });
  assert.equal(result.silent, false);
  assert.deepEqual([...result.spokenTexts], ["在呢"]);
  assert.deepEqual(enqueued, ["在呢"]);
});

test("群聊集成 4：离线回放历史事件时钟下，Speaker 出站 payload.at 仍走真实墙钟，不被 drain 误当过期消息丢弃", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-gbi-m4-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-gbi-w4-"));
  const emitted: string[] = [];
  const wallNow = Date.now();
  const historicalAt = wallNow - 5 * 24 * 3600_000;
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot,
    workspaceRoot,
    now: () => wallNow,
    emit: (_convId, p) => { emitted.push(...p.items); },
    react: () => {},
  });
  try {
    const conv = await open.group("qq:group:777004");
    const result = await runGroupSpeaker({
      prompts,
      chatKey: "qq:group:777004",
      conversationId: String(conv.id),
      packet: {
        beat: "[m:801] 丁(3): 今晚吃啥",
        brief: { action: "handoff", reason: "闲聊", scene: "约饭", threads: [], references: [], focusMsgIds: ["801"] },
        snapshot: createGroupBrainBridge().snapshot("qq:group:777004"),
        recentMessages: [{ msgId: "801", speakerId: "3", speakerName: "丁", text: "今晚吃啥", at: historicalAt }],
      },
      candidates: [{ provider: "test", modelId: "speaker-1" }],
      circuit: createModelCircuitBreaker(),
      isUncensoredModelOf: () => false,
      quoteIds: ["801"],
      mustReply: false,
      seenLinks: new Set(),
      now: () => wallNow,
      enqueue: async (payload, options) => {
        assert.equal(payload.at, wallNow, "出站 payload.at 必须是墙钟，不得填历史回放时间");
        await open.enqueue(conv.id, payload, options);
      },
      completeText: async () => ({
        text: "吃火锅去",
        usage: { provider: "test", model: "speaker-1", input: 5, output: 4, cacheRead: 0, cacheWrite: 0 },
      }),
    });
    assert.deepEqual([...result.spokenTexts], ["吃火锅去"]);
    const sent = await open.drain([conv.id]);
    assert.equal(sent, 1, "墙钟时间戳的出站消息必须被 drain 正常发出");
    assert.deepEqual(emitted, ["吃火锅去"]);
  } finally {
    await open.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
