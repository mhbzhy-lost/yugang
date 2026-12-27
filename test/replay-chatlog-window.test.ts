import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSlidingWindowPlan,
  formatBeatToolSummary,
  parseReplayArgs,
  renderReplayReport,
  type ReplayBeatRun,
  type ReplayChatlogLine,
} from "../scripts/itbed/chatlog-replay.ts";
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

  it("parses sliding window CLI flags and validates warmup < window", () => {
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
    assert.equal(parsed.stepSeconds, 90);
    assert.equal(parsed.offset, 12);
    assert.equal(parsed.beats, 5);
    assert.equal(parsed.beatsExplicit, true);

    assert.throws(
      () => parseReplayArgs(["--input", "a.jsonl", "--persona", "鲸鱼娘", "--window", "40", "--warmup", "40"]),
      /--warmup 必须小于 --window/,
    );
  });

  it("formats beat tool summary and sliding window report header", () => {
    const summary = formatBeatToolSummary([
      { tool: "read_stream", ok: true, durationMs: 10 },
      { tool: "grep_stream", ok: true, durationMs: 12 },
      { tool: "read_stream", ok: true, durationMs: 8 },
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
        spoken: [],
        spokeCount: 0,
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
    assert.match(report, /新增 2 条，read_stream×1, grep_stream×1/);
  });
});
