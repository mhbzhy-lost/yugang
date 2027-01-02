import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REPLAY_DEFAULT_STEP_SECONDS,
  REPLAY_DEFAULT_WARMUP,
  REPLAY_DEFAULT_WINDOW,
  buildInjectPayload,
  buildSlidingWindowPlan,
  parseChatlogLine,
  formatBeatDoneLine,
  formatBeatStartLine,
  formatBeatToolSummary,
  inferReplayGroupId,
  isChatStyleBeatRun,
  isChatStyleSpokenBeatRun,
  parseReplayArgs,
  renderReplayReport,
  renderPacingInterventionLine,
  summarizePacingLog,
  replayUsage,
  runChatlogReplayCli,
  type ReplayBeatRun,
  type ReplayChatlogLine,
} from "../scripts/itbed/chatlog-replay.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateStyleGroup } from "../scripts/style-eval.ts";

function makeLine(index: number, at: number, overrides?: Partial<ReplayChatlogLine>): ReplayChatlogLine {
  return {
    at,
    chat: "qq:group:659976571",
    from: `u${(index % 4) + 1}`,
    userId: `${1000 + (index % 4)}`,
    nickname: `群友${(index % 4) + 1}`,
    msgId: `m-${index}`,
    text: `第 ${index} 条消息`,
    kind: "in",
    ...overrides,
  };
}

describe("buildSlidingWindowPlan", () => {
  it("builds 150-message tail window with 30 warmup + dynamic beats and cross-warmup quote lookup", () => {
    const t0 = new Date(2026, 11, 25, 14, 0, 0).getTime();
    const lines: ReplayChatlogLine[] = [];
    // Total 200 inbound messages, spaced 25s apart -> tail 150 starts at index 50
    for (let i = 0; i < 200; i++) {
      lines.push(makeLine(i, t0 + i * 25_000));
    }
    // Message 80 (first message after warmup 50..79) quotes message 65 inside warmup
    lines[80] = makeLine(80, t0 + 80 * 25_000, { quotedMsgId: "m-65", text: "接你刚才那句" });
    // Message 81 quotes message 10 from before the window
    lines[81] = makeLine(81, t0 + 81 * 25_000, { quotedMsgId: "m-10", text: "更早之前说过" });

    const plan = buildSlidingWindowPlan(lines, {
      chatKey: "qq:group:659976571",
      windowSize: 150,
      warmupSize: 30,
      stepSeconds: 90,
    });

    assert.equal(plan.startIndex, 50);
    assert.equal(plan.totalWindowMessages, 150);
    assert.equal(plan.warmup.length, 30);
    assert.equal(plan.warmup[0]?.messageId, "m-50");
    assert.equal(plan.warmup[29]?.messageId, "m-79");

    const beatMsgCount = plan.beats.reduce((sum, b) => sum + b.messages.length, 0);
    assert.equal(beatMsgCount, 120);
    assert.ok(plan.beats.length > 10, `expected >10 beats, got ${plan.beats.length}`);
    assert.equal(plan.beats[0]?.index, 1);
    assert.equal(plan.beats[0]?.messages[0]?.quoted?.id, "m-65");
    assert.equal(plan.beats[0]?.messages[0]?.quoted?.text, "第 65 条消息");
    assert.equal(plan.beats[0]?.messages[1]?.quoted?.id, "m-10");
    assert.equal(plan.beats[0]?.messages[1]?.quoted?.text, "第 10 条消息");
  });

  it("preserves burst beats with >10 messages inside one stepSeconds window", () => {
    const t0 = new Date(2026, 11, 25, 15, 0, 0).getTime();
    const lines: ReplayChatlogLine[] = [];
    // 5 warmup messages spaced 30s apart
    for (let i = 0; i < 5; i++) lines.push(makeLine(i, t0 + i * 30_000));
    // 14 burst messages within 60s (< 90s step)
    const burstBase = t0 + 300_000;
    for (let i = 0; i < 14; i++) lines.push(makeLine(100 + i, burstBase + i * 4_000));
    // 2 quiet messages after a 120s jump
    lines.push(makeLine(200, burstBase + 200_000));
    lines.push(makeLine(201, burstBase + 210_000));

    const plan = buildSlidingWindowPlan(lines, {
      windowSize: 21,
      warmupSize: 5,
      stepSeconds: 90,
    });

    assert.equal(plan.warmup.length, 5);
    assert.equal(plan.beats.length, 2);
    assert.equal(plan.beats[0]?.messages.length, 14);
    assert.equal(plan.beats[1]?.messages.length, 2);
  });

  it("clamps short files, supports offset slicing, and respects maxBeats cap", () => {
    const t0 = new Date(2026, 11, 25, 16, 0, 0).getTime();
    const lines: ReplayChatlogLine[] = [];
    for (let i = 0; i < 12; i++) lines.push(makeLine(i, t0 + i * 60_000));

    // Short file (< windowSize=150) & warmup > available messages
    const shortPlan = buildSlidingWindowPlan(lines, {
      windowSize: 150,
      warmupSize: 30,
      stepSeconds: 90,
    });
    assert.equal(shortPlan.startIndex, 0);
    assert.equal(shortPlan.totalWindowMessages, 12);
    assert.equal(shortPlan.warmup.length, 11);
    assert.equal(shortPlan.beats.length, 1);
    assert.equal(shortPlan.beats[0]?.messages.length, 1);

    // Offset slicing + maxBeats cap
    const sliced = buildSlidingWindowPlan(lines, {
      windowSize: 8,
      warmupSize: 2,
      stepSeconds: 90,
      offset: 2,
      maxBeats: 2,
    });
    assert.equal(sliced.startIndex, 2);
    assert.equal(sliced.totalWindowMessages, 8);
    assert.equal(sliced.warmup.map((m) => m.messageId).join(","), "m-2,m-3");
    assert.equal(sliced.beats.length, 2);
    assert.equal(sliced.beats[0]?.messages[0]?.messageId, "m-4");
  });

  it("parses sliding window CLI defaults, rejects legacy flags, and validates warmup < window", () => {
    const dflt = parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘"]);
    assert.equal(dflt.window, REPLAY_DEFAULT_WINDOW);
    assert.equal(dflt.window, 150);
    assert.equal(dflt.warmup, REPLAY_DEFAULT_WARMUP);
    assert.equal(dflt.warmup, 30);
    assert.equal(dflt.stepSeconds, REPLAY_DEFAULT_STEP_SECONDS);
    assert.equal(dflt.stepSeconds, 90);
    assert.equal(dflt.warmupExplicit, undefined);

    // --window accepts 1..1000 and clamps implicit warmup when window <= default warmup
    const smallWindow = parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--window", "10"]);
    assert.equal(smallWindow.window, 10);
    assert.equal(smallWindow.warmup, 0);

    const parsed = parseReplayArgs([
      "--input",
      "a.jsonl",
      "--persona",
      "鲸鱼娘",
      "--window",
      "150",
      "--warmup",
      "30",
      "--step-seconds",
      "90",
      "--offset",
      "12",
      "--beats",
      "5",
    ]);
    assert.equal(parsed.window, 150);
    assert.equal(parsed.warmup, 30);
    assert.equal(parsed.warmupExplicit, true);
    assert.equal(parsed.stepSeconds, 90);
    assert.equal(parsed.offset, 12);
    assert.equal(parsed.beats, 5);
    assert.equal(parsed.beatsExplicit, true);

    assert.throws(
      () => parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--window", "40", "--warmup", "40"]),
      /--warmup 必须小于 --window/,
    );
    assert.throws(
      () => parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--gap-seconds", "120"]),
      /不认识的参数：--gap-seconds/,
    );
    assert.throws(
      () => parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--mock-all-tools"]),
      /不认识的参数：--mock-all-tools/,
    );
    assert.throws(
      () => parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--no-mock-all-tools"]),
      /不认识的参数：--no-mock-all-tools/,
    );

    const usage = replayUsage();
    assert.doesNotMatch(usage, /--gap-seconds|--mock-all-tools|--no-mock-all-tools/);
    assert.match(usage, /--window/);
  });

  it("auto-clamps implicit warmup to 0 for tiny fixtures in dry-run CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yg-replay-tiny-"));
    const inputPath = join(dir, "qq_group_659976571.jsonl");
    const t0 = new Date(2026, 11, 25, 16, 0, 0).getTime();
    writeFileSync(
      inputPath,
      [
        makeLine(0, t0),
        makeLine(1, t0 + 180_000),
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...items: unknown[]) => { logs.push(items.join(" ")); };
    try {
      const code = await runChatlogReplayCli(["--input", inputPath, "--persona", "鲸鱼娘", "--dry-run"]);
      assert.equal(code, 0);
      assert.match(logs.join("\n"), /连续 2 条（预热 0 条已读 \+ 2 拍滑动推进/);
    } finally {
      console.log = origLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats beat tool summary and sliding window report header", () => {
    const summary = formatBeatToolSummary([
      { tool: "read_stream", mode: "real", ok: true, durationMs: 10 },
      { tool: "grep_stream", mode: "real", ok: true, durationMs: 12 },
      { tool: "read_stream", mode: "real", ok: true, durationMs: 8 },
    ]);
    assert.equal(summary, "read_stream×2, grep_stream×1");

    const t0 = new Date(2026, 11, 25, 16, 0, 0).getTime();
    const beat = {
      index: 1,
      at: t0,
      messages: [
        { messageId: "m-1", userId: "1", nickname: "A", text: "你好", at: t0 },
        { messageId: "m-2", userId: "2", nickname: "B", text: "在吗", at: t0 + 1000 },
      ],
    };
    const runs: ReplayBeatRun[] = [
      {
        beat,
        statusLabel: "完成",
        styleHint: undefined,
        spoken: ["回复一条", "补充一条"],
        spokeCount: 2,
        reactedCount: 0,
        voicedCount: 0,
        hasExpressiveMedia: false,
        toolSummary: "read_stream×1, grep_stream×1",
        status: "done",
      },
    ];
    const report = renderReplayReport({
      persona: "鲸鱼娘",
      chatKey: "qq:group:659976571",
      profile: undefined,
      beats: [beat],
      runs,
      group: evaluateStyleGroup([], undefined, "qq:group:659976571", "鲸鱼娘"),
      files: 1,
      badLines: 0,
      windowMeta: { totalWindowMessages: 150, warmupCount: 30, stepSeconds: 90, startIndex: 0 },
    });
    assert.match(report, /滑窗模式：连续 150 条（预热 30 条已读 \+ 1 拍滑动推进，步长 90s）/);
    assert.match(report, /我方消息占比：全窗 2 \/ 152（1%，倍率 1\.01×）｜活跃拍 2 \/ 4（50%，倍率 2\.00×）/);
    assert.match(report, /新增 2 条，read_stream×1, grep_stream×1/);
    assert.doesNotMatch(report, /自由拍开口率/);
  });
});

it("回放报告节奏引导干预率：从 fish.log 解析 [鱼缸] pacing / pacing-split 观测行（兼容时间戳前缀），无日志时省略", () => {
  const log = [
    "[20:21:15] [鱼缸] 换页 12条/300字",
    "[20:21:16] [鱼缸] pacing qq:group:1 kind=short_opener effShort=0.30 effConcise=0.38 obsShort=0.00 obsConcise=0.00 n=8",
    "[20:21:16] [鱼缸] pacing-split qq:group:1 opener=3 rest=7",
    "[20:21:25] [鱼缸] pacing qq:group:1 kind=cooldown effShort=0.24 effConcise=0.31 obsShort=0.25 obsConcise=0.25 n=8",
    "[鱼缸] pacing qq:group:1 kind=concise_reply effShort=0.20 effConcise=0.31 obsShort=0.25 obsConcise=0.25 n=8",
    "[20:21:40] [鱼缸] pacing qq:group:1 kind=none effShort=0.20 effConcise=0.25 obsShort=0.20 obsConcise=0.25 n=8",
    "[20:21:40] [鱼缸] pacing-split qq:group:1 opener=2 rest=9",
  ].join("\n");
  assert.deepEqual(summarizePacingLog(log), { freeBeats: 4, shortOpener: 1, conciseReply: 1, cooldown: 1, splits: 2, catchphraseSuppress: 0 });
  assert.equal(
    renderPacingInterventionLine(summarizePacingLog(log)!),
    "- 节奏引导干预率：2 / 4 自由拍（50%，极短词起手 1 次 / 中句引导 1 次 / 冷却跳过 1 次 / 机械拆气泡 2 次）",
  );
  assert.equal(summarizePacingLog(undefined), undefined);
  assert.equal(summarizePacingLog("[鱼缸] 私聊合并 3 条\n"), undefined, "无观测行时省略");
});

it("回放报告节奏引导干预率：新日志格式（shortDrought= 干涸计数）与旧历史格式（effShort=）同口径兼容", () => {
  const log = [
    "[20:21:16] [鱼缸] pacing qq:group:1 kind=short_opener shortDrought=4 conciseDrought=4 shortThreshold=4 conciseThreshold=3 n=4 catchphrase=none streak=0 maxStreak=5",
    "[20:21:25] [鱼缸] pacing qq:group:1 kind=concise_reply shortDrought=1 conciseDrought=3 shortThreshold=4 conciseThreshold=3 n=3 catchphrase=suppress streak=5 maxStreak=5 via=router",
    "[20:21:30] [鱼缸] pacing qq:group:1 kind=none shortDrought=0 conciseDrought=1 shortThreshold=off conciseThreshold=off n=1 catchphrase=none streak=0 maxStreak=0",
    "[20:21:40] [鱼缸] pacing qq:group:1 kind=short_opener effShort=0.30 effConcise=0.38 obsShort=0.00 obsConcise=0.00 n=8",
  ].join("\n");
  assert.deepEqual(summarizePacingLog(log), { freeBeats: 4, shortOpener: 2, conciseReply: 1, cooldown: 0, splits: 0, catchphraseSuppress: 1 });
  assert.equal(
    renderPacingInterventionLine(summarizePacingLog(log)!),
    "- 节奏引导干预率：3 / 4 自由拍（75%，极短词起手 2 次 / 中句引导 1 次 / 冷却跳过 0 次 / 机械拆气泡 0 次 / 口癖压制 1 次）",
  );
});

it("回放报告口癖压制：pacing 行 catchphrase=suppress 计数并渲染，profile 仅含 signatureTokens + streakLimit 时观测目标显示连发上限", () => {
  const log = [
    "[鱼缸] pacing qq:group:1 kind=none effShort=0.20 effConcise=0.25 obsShort=0.20 obsConcise=0.25 n=8 catchphrase=suppress streak=3 maxStreak=3",
    "[20:21:40] [鱼缸] pacing qq:group:1 kind=none effShort=0.20 effConcise=0.25 obsShort=0.20 obsConcise=0.25 n=8 catchphrase=none streak=1 maxStreak=3",
    "[鱼缸] pacing qq:group:1 kind=cooldown effShort=0.24 effConcise=0.31 obsShort=0.25 obsConcise=0.25 n=8 catchphrase=suppress streak=5 maxStreak=3",
  ].join("\n");
  const stats = summarizePacingLog(log)!;
  assert.equal(stats.catchphraseSuppress, 2);
  assert.equal(
    renderPacingInterventionLine(stats),
    "- 节奏引导干预率：0 / 3 自由拍（0%，极短词起手 0 次 / 中句引导 0 次 / 冷却跳过 1 次 / 机械拆气泡 0 次 / 口癖压制 2 次）",
  );
  assert.equal(
    renderPacingInterventionLine({ freeBeats: 3, shortOpener: 1, conciseReply: 0, cooldown: 0, splits: 0, catchphraseSuppress: 0 }),
    "- 节奏引导干预率：1 / 3 自由拍（33%，极短词起手 1 次 / 中句引导 0 次 / 冷却跳过 0 次 / 机械拆气泡 0 次）",
    "无口癖压制时保持原文案",
  );
  const report = renderReplayReport({
    persona: "gemini",
    chatKey: "qq:group:1",
    profile: { signatureTokens: ["喵", "～"], streakLimit: 3 },
    beats: [],
    runs: [],
    group: evaluateStyleGroup([], { signatureTokens: ["喵", "～"], streakLimit: 3 }, "qq:group:1", "gemini"),
    files: 0,
    badLines: 0,
    fishLog: log,
  });
  assert.match(report, /- 观测目标：口癖连发上限 3 条（喵、～）\n/);
  const off = renderReplayReport({
    persona: "gemini", chatKey: "qq:group:1", profile: { signatureTokens: ["喵"], streakLimit: 0 },
    beats: [], runs: [], group: evaluateStyleGroup([], { signatureTokens: ["喵"], streakLimit: 0 }, "qq:group:1", "gemini"),
    files: 0, badLines: 0, fishLog: log,
  });
  assert.match(off, /- 观测目标：口癖连发上限 关闭（喵）\n/);
  assert.doesNotMatch(report, /观测目标：\s*\n|观测目标：\n/, "不打印空观测目标行");
  assert.match(report, /口癖压制 2 次/);
});

it("流式进度日志：格式化每拍开始与完成行（发言截断/沉默/失败）", () => {
  const at = new Date(2026, 11, 28, 12, 14, 10).getTime();
  assert.equal(
    formatBeatStartLine(2, 16, at, 3),
    "[replay-chatlog] ▶ 拍 2/16 12:14:10（新增 3 条）",
  );
  assert.equal(
    formatBeatDoneLine({
      beatIndex: 2,
      totalBeats: 16,
      at,
      statusLabel: "完成",
      elapsedMs: 8420,
      spoken: ["一二三四五六七八九十一二三四五六七八九十一二三四五六", "第二条"],
      toolSummary: "say_words×2",
    }),
    "[replay-chatlog] ✓ 拍 2/16 12:14:10 · 完成 · 8.4s · say_words×2 · 发 2 条(26字/3字)「一二三四五六七八九十一二三四五六七八九十一二三四…」",
  );
  assert.equal(
    formatBeatDoneLine({
      beatIndex: 3,
      totalBeats: 16,
      at,
      statusLabel: "完成",
      elapsedMs: 2100,
      spoken: [],
    }),
    "[replay-chatlog] ✓ 拍 3/16 12:14:10 · 完成 · 2.1s · 沉默",
  );
  assert.equal(
    formatBeatDoneLine({
      beatIndex: 4,
      totalBeats: 16,
      at,
      statusLabel: "失败",
      elapsedMs: 180000,
      spoken: [],
      error: "注入/冲刷失败：等待空闲超时",
    }),
    "[replay-chatlog] ✖ 拍 4/16 12:14:10 · 失败 · 180.0s · 注入/冲刷失败：等待空闲超时",
  );
  assert.equal(isChatStyleBeatRun({ status: "router_worker" }), false, "后台调研拍不计入闲聊风格统计");
  assert.equal(isChatStyleBeatRun({ status: "router_draw" }), false, "后台直派画图拍不计入闲聊风格统计");
  assert.equal(isChatStyleBeatRun({ status: "done" }), true);
  assert.equal(isChatStyleBeatRun({ status: "router_ignore" }), true);
  assert.equal(isChatStyleSpokenBeatRun({ status: "done" }), true, "仅主鱼完成拍计入闲聊发言样本");
  assert.equal(isChatStyleSpokenBeatRun({ status: "router_ignore" }), false, "延迟 Worker 回注落在 router_ignore 拍时不计入闲聊风格样本");
  assert.equal(isChatStyleSpokenBeatRun({ status: "router_worker" }), false);
  assert.equal(isChatStyleSpokenBeatRun({ status: "router_draw" }), false);
  assert.equal(isChatStyleSpokenBeatRun({ status: "error" }), false);
});

it("chatlog-replay：引用历史 fish 出站消息保留 fromSelf=true 且命中 PROTOCOL_QQ 的 mentions 还原为 @bot", () => {
  const outLine = parseChatlogLine(
    JSON.stringify({ at: 1000, chat: "qq:group:659976571", from: "fish", text: "我刚说的", kind: "out", msgId: "m-out" }),
  )!;
  const peerLine = parseChatlogLine(
    JSON.stringify({ at: 1500, chat: "qq:group:659976571", from: "甲", userId: "20001", text: "别人说的", kind: "in", msgId: "m-peer" }),
  )!;
  const replySelfAndMention = parseChatlogLine(
    JSON.stringify({
      at: 2000,
      chat: "qq:group:659976571",
      from: "乙",
      userId: "20002",
      text: "你的正当防卫就是这样吗",
      kind: "in",
      msgId: "m-2",
      quotedMsgId: "m-out",
      mentions: ["3768557204"],
    }),
  )!;
  const replyPeer = parseChatlogLine(
    JSON.stringify({
      at: 2500,
      chat: "qq:group:659976571",
      from: "丙",
      userId: "20003",
      text: "回别人",
      kind: "in",
      msgId: "m-3",
      quotedMsgId: "m-peer",
      mentions: ["20001"],
    }),
  )!;
  const plan = buildSlidingWindowPlan([outLine, peerLine, replySelfAndMention, replyPeer], {
    chatKey: "qq:group:659976571",
    botSelfId: "3768557204",
    windowSize: 10,
    warmupSize: 0,
    stepSeconds: 90,
  });
  const msgs = plan.beats.flatMap((b) => b.messages);
  const m2 = msgs.find((m) => m.messageId === "m-2")!;
  const m3 = msgs.find((m) => m.messageId === "m-3")!;
  assert.equal(m2.mentionsBot, true);
  assert.equal(m2.quoted?.fromSelf, true);
  assert.equal(m3.mentionsBot, undefined);
  assert.equal(m3.quoted?.fromSelf, false);

  const p2 = buildInjectPayload(659976571, m2, 3001, new Map()) as { at?: string[]; seedQuoted?: { userId?: string; fromSelf?: boolean } };
  assert.deepEqual(p2.at, ["bot"]);
  assert.equal(p2.seedQuoted?.userId, "bot");
  assert.equal(p2.seedQuoted?.fromSelf, true);

  const p3 = buildInjectPayload(659976571, m3, 3001, new Map()) as { at?: string[]; seedQuoted?: { userId?: string; fromSelf?: boolean } };
  assert.equal(p3.at, undefined);
  assert.equal(p3.seedQuoted?.userId, "20001");
  assert.equal(p3.seedQuoted?.fromSelf, undefined);
});

it("inferReplayGroupId falls back to first inbound chat when single file name has no digits", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-replay-infer-"));
  try {
    const file = join(dir, "adult-innuendo.jsonl");
    const line = parseChatlogLine(
      JSON.stringify({ at: 1_700_000_000_000, chat: "qq:group:659976572", from: "10001", text: "hi", kind: "in" }),
    )!;
    writeFileSync(file, "{}\n", "utf8");
    assert.equal(inferReplayGroupId(file, [file], [line]), "659976572");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
