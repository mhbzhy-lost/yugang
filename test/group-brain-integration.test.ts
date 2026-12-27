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
import { SPEAKER_TRACE_ENTRY_KIND, createGroupBrainBridge, writeSpeakerReplyFeedback, writeSpeakerTrace } from "../src/app/group-brain-bridge.ts";
import { createGroupStreamHost } from "../src/app/group-stream-host.ts";
import { runGroupSpeaker, type SpeakerCompletionRequest } from "../src/app/group-speaker.ts";
import { SPEAKER_REPLY_ENTRY_KIND, renderCountedEntriesFromView } from "../src/compact.ts";
import { openFish } from "../src/harness.ts";
import { createModelCircuitBreaker } from "../src/model/fallback.ts";
import type { SubagentUsageEntry } from "../src/subagents/types.ts";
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

test("群聊集成 2b：bridge.handoff spoke 分支端到端——人格透传、第 2 拍 selfFeedback 带上第 1 拍我方发言、引用 / usage / recordBotSpeak 全部生效", async () => {
  const chatKey = "qq:group:777002b";
  const requests: SpeakerCompletionRequest[] = [];
  const usage: { chatKey: string; entry: SubagentUsageEntry; at: number }[] = [];
  const enqueued: { quote: boolean; quoteId?: string; quoteForce?: boolean; at: number; items: string[]; recordTranscript: boolean }[] = [];
  let clock = 10_000;
  const bridge = createGroupBrainBridge({
    prompts,
    candidatesForChat: () => [{ provider: "test", modelId: "speaker-1" }],
    isUncensoredModelOf: () => false,
    now: () => clock,
    socialNow: () => clock,
    recordUsage: (key, entry, at) => { usage.push({ chatKey: key, entry, at }); },
    completeText: async (req) => {
      requests.push(req);
      const text = requests.length === 1 ? "[引用:901]走啊，九点见" : "九点老地方";
      return { text, usage: { provider: "test", model: "speaker-1", input: 5, output: 4, cacheRead: 0, cacheWrite: 0 } };
    },
  });
  const brief: SituationBrief = { action: "handoff", reason: "群友邀约", scene: "约游戏", threads: [], references: [], focusMsgIds: ["901"] };
  const recent: ContextMessage[] = [{ msgId: "901", speakerId: "1", speakerName: "乙", text: "今晚打游戏吗", at: clock }];
  bridge.recordPeerMessage(chatKey, recent[0]!);
  const first = await bridge.handoff({
    chatKey,
    convId: chatKey,
    beat: "[m:901] 乙(1): 今晚打游戏吗",
    brief,
    mustAnswer: true,
    recentMessages: recent,
    quoteIds: ["901"],
    seenLinks: new Set(),
    enqueue: async (payload, options) => {
      enqueued.push({
        quote: payload.quote === true,
        ...(payload.quoteId !== undefined ? { quoteId: String(payload.quoteId) } : {}),
        ...(payload.quoteForce !== undefined ? { quoteForce: payload.quoteForce === true } : {}),
        at: payload.at,
        items: payload.items,
        recordTranscript: options?.recordTranscript === true,
      });
    },
  });
  assert.equal(first.status, "spoke");
  assert.deepEqual([...first.spokenTexts], ["走啊，九点见"]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.systemPrompt.includes(prompts.persona.slice(0, 40)), "personaName 指向的人格书必须注入 Speaker system prompt");
  assert.doesNotMatch(requests[0]!.userPrompt, /走啊，九点见/, "首拍尚无我方发言可回灌");
  // @ 必答拍 + 行首合法 [引用:901]：首气泡带引用与 quoteForce
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]!.quote, true);
  assert.equal(enqueued[0]!.quoteId, "901");
  assert.equal(enqueued[0]!.quoteForce, true);
  assert.equal(enqueued[0]!.recordTranscript, true);
  assert.equal(enqueued[0]!.at, clock, "出站墙钟取 deps.now");
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.chatKey, chatKey);
  assert.equal(usage[0]!.entry.model, "speaker-1");
  assert.equal(usage[0]!.at, clock);
  assert.deepEqual([...bridge.snapshot(chatKey).recentSelfUtterances], [{ text: "走啊，九点见", at: clock }]);

  // 第 2 拍：selfFeedback 必须带上第 1 拍我方发言
  clock += 5_000;
  const second = await bridge.handoff({
    chatKey,
    convId: chatKey,
    beat: "[m:901] 乙(1): 今晚打游戏吗",
    brief,
    mustAnswer: true,
    recentMessages: [],
    quoteIds: ["901"],
    seenLinks: new Set(),
    enqueue: async () => {},
  });
  assert.equal(second.status, "spoke");
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.userPrompt, /走啊，九点见/);
});

test("群聊集成 2c：回放拨钟下 peers / self / tracker 共用 socialNow，1v1 交替与 selfShare 正常推进", async () => {
  const chatKey = "qq:group:777002c";
  let clock = 1_000;
  const requests: SpeakerCompletionRequest[] = [];
  const bridge = createGroupBrainBridge({
    prompts,
    candidatesForChat: () => [{ provider: "test", modelId: "speaker-1" }],
    isUncensoredModelOf: () => false,
    now: () => clock,
    socialNow: () => clock,
    recordUsage: () => {},
    completeText: async (req) => {
      requests.push(req);
      return { text: "在呢", usage: { provider: "test", model: "speaker-1", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
    },
  });
  const speak = (msgId: string, text: string) =>
    bridge.handoff({
      chatKey,
      convId: chatKey,
      beat: `[m:${msgId}] 乙(1): ${text}`,
      brief: { action: "handoff", reason: "被点名", scene: "闲聊", threads: [], references: [], focusMsgIds: [msgId] },
      mustAnswer: true,
      recentMessages: [{ msgId, speakerId: "1", speakerName: "乙", text, at: clock }],
      quoteIds: [msgId],
      seenLinks: new Set(),
      enqueue: async () => {},
    });
  bridge.recordPeerMessage(chatKey, { msgId: "a1", speakerId: "1", speakerName: "乙", text: "在吗", at: clock });
  await speak("a1", "在吗");
  clock += 1_000;
  bridge.recordPeerMessage(chatKey, { msgId: "a2", speakerId: "1", speakerName: "乙", text: "再说一句", at: clock });
  const snapshot = bridge.snapshot(chatKey);
  assert.equal(snapshot.messageCount, 3, "peers 两条 + self 一条都在同一拨钟滑窗内，不得因墙钟与回放钟错位被滑出");
  assert.equal(snapshot.selfShare, 1 / 3);
  assert.equal(snapshot.oneOnOne.active, true, "乙 → 我 → 乙 交替后 1v1 激活");
  assert.equal(snapshot.oneOnOne.alternations, 3);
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

test("群聊集成 5：三触发自主流召回（定时拍/必答拍/自由拍 fail-closed/异步回注不推进未读/重试共享 3 次预算）", async () => {
  const host = createGroupStreamHost();
  const chatKey = "qq:group:777005";
  // 无未读时 planTimedWindow 返回 undefined（定时拍 skipped）
  assert.equal(await host.planTimedWindow(chatKey), undefined);

  host.appendInbound(chatKey, { id: "901", userId: "1", nickname: "甲", text: "今天天气不错", at: 1000 });
  host.appendInbound(chatKey, { id: "902", userId: "2", nickname: "乙", text: "@Elysia 晚上打游戏吗", mentionsBot: true, at: 2000 });

  // 定时拍规划 + 绑定共享预算（重试时 old/new subId 共用 3 次）
  const timedPlan = await host.planTimedWindow(chatKey, { x: 10, y: 20 });
  assert.ok(timedPlan);
  assert.equal(timedPlan.unreadCount, 2);
  const sharedBudget = host.createRoundBudget(3);
  host.bindRoundWindow("sub-a", chatKey, timedPlan.window, sharedBudget);
  host.bindRoundWindow("sub-b", chatKey, timedPlan.window, sharedBudget);

  const r1 = host.readForRound("sub-a", {});
  assert.equal(r1.ok, true);
  if (r1.ok) assert.ok(r1.msgIds.includes("902"));
  const r2 = host.grepForRound("sub-a", { query: "天气" });
  assert.equal(r2.ok, true);
  const r3 = host.readForRound("sub-b", { fromSeq: timedPlan.window.minSeq });
  assert.equal(r3.ok, true);
  const r4 = host.readForRound("sub-b", {});
  assert.equal(r4.ok, false);
  if (!r4.ok) assert.equal(r4.code, "budget_exceeded");

  // speakerPacketSliceOf 提供 beat / recentMessages / quoteIds
  const slice = host.speakerPacketSliceOf("sub-a");
  assert.ok(slice.beat.includes("[m:902]"));
  assert.ok(slice.quoteIds.includes("901"));
  assert.ok(slice.quoteIds.includes("902"));

  // 标记已读 + appendSelf 自反馈进流
  host.markReadUpTo(chatKey, timedPlan.window.maxSeq);
  assert.equal(await host.planTimedWindow(chatKey), undefined);
  host.appendSelf(chatKey, { text: "走啊九点见", at: 3000 });

  // 自由拍：window === undefined → 流工具 fail-closed
  host.bindRoundWindow("sub-free", chatKey, undefined, host.createRoundBudget(3));
  const rf = host.readForRound("sub-free", {});
  assert.equal(rf.ok, false);
  if (!rf.ok) assert.equal(rf.code, "unavailable");

  // 异步回注：appendJobDone + planMentionWindow 可回看起源对话且不推进未读
  host.appendInbound(chatKey, { id: "903", userId: "3", nickname: "丙", text: "新未读消息", at: 4000 });
  host.appendJobDone(chatKey, { jobId: "job-1", summary: "调研完成", at: 4500 });
  const jobPlan = await host.planMentionWindow(chatKey, "902", { z: 10 });
  assert.ok(jobPlan);
  host.bindRoundWindow("sub-job", chatKey, jobPlan.window, host.createRoundBudget(3));
  const rj = host.readForRound("sub-job", {});
  assert.equal(rj.ok, true);
  if (rj.ok) assert.ok(rj.text.includes("902"));
  // 未推进未读，新消息 903 仍为未读
  const nextTimed = await host.planTimedWindow(chatKey);
  assert.ok(nextTimed);
  assert.equal(nextTimed.unreadCount, 1);

  for (const id of ["sub-a", "sub-b", "sub-free", "sub-job"]) host.clearRound(id);
});

test("群聊集成 5：bridge.handoff 自动经 readSpeakerContext 直连 <watched>/<memory> 并透传 recallHints", async () => {
  const chatKey = "qq:group:777005";
  const requests: SpeakerCompletionRequest[] = [];
  const readCalls: string[] = [];
  const bridge = createGroupBrainBridge({
    prompts,
    candidatesForChat: () => [{ provider: "test", modelId: "speaker-1" }],
    isUncensoredModelOf: () => false,
    recordUsage: () => {},
    readSpeakerContext: async (convId) => {
      readCalls.push(convId);
      return {
        watchedSection: "特别关注名单：\n玛导(1452290058)：爱加班",
        memorySection: "- B站有声书 523 小时",
      };
    },
    completeText: async (req) => {
      requests.push(req);
      return { text: "玛导又听有声书啦", usage: { provider: "test", model: "speaker-1", input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } };
    },
  });
  const recallHint = "[热梗参考]\n玛导：周末加班王";
  const out = await bridge.handoff({
    chatKey,
    convId: "conv-777005",
    beat: "[m:801] 玛导(1452290058): 我又在公司",
    brief: { action: "handoff", reason: "必答", scene: "", threads: [], references: [], focusMsgIds: ["801"] },
    mustAnswer: true,
    recentMessages: [{ msgId: "801", speakerId: "1452290058", speakerName: "玛导", text: "我又在公司", at: 5000 }],
    quoteIds: ["801"],
    recallHints: [recallHint],
    seenLinks: new Set(),
    enqueue: async () => {},
  });
  assert.equal(out.status, "spoke");
  assert.deepEqual(readCalls, ["conv-777005"]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.systemPrompt.includes("<watched>\n特别关注名单：\n玛导(1452290058)：爱加班\n</watched>"));
  assert.ok(requests[0]!.systemPrompt.includes("<memory>\n- B站有声书 523 小时\n</memory>"));
  assert.ok(!requests[0]!.systemPrompt.includes(recallHint));
  assert.ok(requests[0]!.userPrompt.includes(recallHint));
  assert.ok(out.trace, "bridge.handoff 必须透传 trace");
  assert.equal(out.trace?.actions[0]?.kind, "text");
  assert.equal(out.trace?.actions[0]?.ok, true);
});

test("群聊集成 6：writeSpeakerTrace 写入 fish.speaker_trace（model: []）且不进入 conv.context LLM 对话流", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-gbi-trace-m-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-gbi-trace-w-"));
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot,
    workspaceRoot,
    emit: () => {},
    react: () => {},
  });
  try {
    const conv = await open.group("qq:group:777006");
    const trace = {
      at: 9000,
      chatKey: "qq:group:777006",
      persona: "默认",
      model: "qwen-flash-character",
      silent: false,
      retryCount: 1,
      pacingHint: "简短一点",
      actions: [{ kind: "meme" as const, ok: true, memeToken: "m1", memeRef: "memes/a.png", memeCaption: "笑" }],
    };
    await writeSpeakerTrace(conv, ctx, trace);
    const view = await conv.context(ctx);
    const idx = view.entries.findIndex((e) => e.kind === SPEAKER_TRACE_ENTRY_KIND);
    assert.ok(idx >= 0, "应写入 fish.speaker_trace 条目");
    const entry = view.entries[idx] as { kind: string; model?: unknown[]; data?: typeof trace };
    assert.equal(entry.kind, "fish.speaker_trace");
    assert.deepEqual(entry.model, [], "model 必须严格为空数组");
    assert.deepEqual(entry.data, trace, "data 应包含完整 trace");
    assert.deepEqual(view.contributions[idx] ?? [], [], "不得向 Brain LLM 对话流贡献消息");
  } finally {
    await open.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
