import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGroupPresenceTracker, formatGroupPresenceStatus } from "../src/channel/group-presence.ts";
import { renderMessageList } from "../src/channel/model-input.ts";
import { appendGroupSelfGateHint, applyGroupInjectionGuard, renderBrowseOpportunity, renderOpenQuotedText } from "../src/qq/round-input.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import {
  buildReplayBeatsFromChatlog,
  createReplayRoundCollector,
  isSilentReplyText,
  renderReplayReport,
} from "../scripts/itbed/chatlog-replay.ts";
import { evaluateStyleGroup } from "../scripts/style-eval.ts";

const messages = loadPrompts(PROMPT_ROOT).messages;

test("createGroupPresenceTracker：初始态、跳过累加、开口清零并累加连说、按群隔离、reset", () => {
  const tracker = createGroupPresenceTracker();
  assert.deepEqual(tracker.snapshot("qq:group:100"), { skippedBeats: 0, consecutiveSpeaks: 0 });
  assert.equal(formatGroupPresenceStatus(tracker.snapshot("qq:group:100")), "旁听中");

  tracker.recordOutcome("qq:group:100", false);
  tracker.recordOutcome("qq:group:100", false);
  assert.deepEqual(tracker.snapshot("qq:group:100"), { skippedBeats: 2, consecutiveSpeaks: 0 });
  assert.equal(formatGroupPresenceStatus(tracker.snapshot("qq:group:100")), "已连续潜水 2 拍");

  // 按群隔离
  assert.deepEqual(tracker.snapshot("qq:group:200"), { skippedBeats: 0, consecutiveSpeaks: 0 });

  tracker.recordOutcome("qq:group:100", true);
  assert.deepEqual(tracker.snapshot("qq:group:100"), { skippedBeats: 0, consecutiveSpeaks: 1 });
  assert.equal(formatGroupPresenceStatus(tracker.snapshot("qq:group:100")), "已连续接话 1 拍");

  tracker.recordOutcome("qq:group:100", true);
  assert.deepEqual(tracker.snapshot("qq:group:100"), { skippedBeats: 0, consecutiveSpeaks: 2 });

  // @ 拍强制显示有人@了你
  assert.equal(formatGroupPresenceStatus(tracker.snapshot("qq:group:100"), { mentionsBot: true }), "有人@了你");

  // reset 只清目标群
  tracker.recordOutcome("qq:group:200", false);
  tracker.reset("qq:group:100");
  assert.deepEqual(tracker.snapshot("qq:group:100"), { skippedBeats: 0, consecutiveSpeaks: 0 });
  assert.deepEqual(tracker.snapshot("qq:group:200"), { skippedBeats: 1, consecutiveSpeaks: 0 });
});

test("recordOutcome(\"reacted\")：清零 skippedBeats 但不递增 consecutiveSpeaks", () => {
  const tracker = createGroupPresenceTracker();
  tracker.recordOutcome("qq:group:300", "spoke");
  tracker.recordOutcome("qq:group:300", "spoke");
  assert.deepEqual(tracker.snapshot("qq:group:300"), { skippedBeats: 0, consecutiveSpeaks: 2 });

  tracker.recordOutcome("qq:group:300", "reacted");
  assert.deepEqual(tracker.snapshot("qq:group:300"), { skippedBeats: 0, consecutiveSpeaks: 2 });

  tracker.recordOutcome("qq:group:300", "skipped");
  tracker.recordOutcome("qq:group:300", "skipped");
  tracker.recordOutcome("qq:group:300", "skipped");
  assert.deepEqual(tracker.snapshot("qq:group:300"), { skippedBeats: 3, consecutiveSpeaks: 0 });

  tracker.recordOutcome("qq:group:300", "reacted");
  assert.deepEqual(tracker.snapshot("qq:group:300"), { skippedBeats: 0, consecutiveSpeaks: 0 });
});

test("renderMessageList groupWindow 与 appendGroupSelfGateHint：仅传 groupWindow 渲染窗口头，自由拍加 [潜水] 提示，主动交流机会不受影响", () => {
  const line = {
    messageId: "42",
    userId: "12345",
    nickname: "阿蓝",
    text: "晚上吃啥",
    mentionsBot: false,
    replyIds: [],
    master: false,
    watched: false,
  };
  const plain = renderMessageList([line], messages, "group");
  assert.ok(plain.startsWith(messages["message_group_header"]!), "未传 groupWindow 时维持原头部");

  const windowed = renderMessageList([line], messages, "group", {
    groupWindow: { persona: "鲸鱼娘", status: "已连续潜水 2 拍" },
  });
  assert.ok(windowed.startsWith("# QQ群聊（我：鲸鱼娘｜已连续潜水 2 拍）\n> 消息起始"));

  const withHint = appendGroupSelfGateHint(windowed, messages);
  assert.ok(withHint.includes("[群聊提示]"));
  assert.ok(withHint.includes("[潜水]"));
  assert.equal(appendGroupSelfGateHint(withHint, messages), withHint, "幂等");

  const guarded = applyGroupInjectionGuard(withHint, { messages, persona: "鲸鱼娘", nonce: "abcd" });
  const closeIdx = guarded.indexOf("</untrusted_group_chat>");
  const hintIdx = guarded.indexOf("[群聊提示]");
  const anchorIdx = guarded.indexOf("[身份锚点]");
  assert.ok(hintIdx > closeIdx && anchorIdx > hintIdx, "[群聊提示] 必须在闭合围栏外、身份锚点之前");

  const browse = renderBrowseOpportunity(messages, "AI");
  assert.equal(applyGroupInjectionGuard(browse, { messages, persona: "鲸鱼娘", nonce: "abcd" }), browse);
});

test("style-replay 新链路辅助函数：识别 [潜水]、react 计入 spokeCount、报告含发言率/潜水率且 --dry-run 可运行", () => {
  assert.equal(isSilentReplyText("[潜水]"), true);
  assert.equal(isSilentReplyText("  [潜水]  "), true);
  assert.equal(isSilentReplyText("哈哈 [潜水]"), false);
  assert.equal(isSilentReplyText("晚安"), false);

  const collector = createReplayRoundCollector();
  collector.onReact("赞");
  const reacted = collector.drain();
  assert.equal(reacted.spokeCount, 0, "react 不得混入 spokeCount（防虚高 multiMsgRatio）");
  assert.equal(reacted.reactedCount, 1);

  const beats = buildReplayBeatsFromChatlog(
    [
      { at: 1_000, chat: "qq:group:659976571", from: "1", nickname: "甲", text: "今天好冷", kind: "in", msgId: "1" },
      { at: 2_000, chat: "qq:group:659976571", from: "2", nickname: "乙", text: "确实", kind: "in", msgId: "2", quotedMsgId: "1" },
      { at: 3_000, chat: "qq:group:659976571", from: "1", nickname: "甲", text: "走吃火锅", kind: "in", msgId: "3", quotedMsgId: "2" },
      { at: 200_000, chat: "qq:group:659976571", from: "2", nickname: "乙", text: "吃火锅去", kind: "in", msgId: "4" },
    ],
    { gapMs: 120_000 },
  );
  assert.equal(beats.length, 2);
  assert.equal(beats[0]!.messages[1]!.quoted?.id, "1");
  assert.equal(beats[0]!.messages[1]!.quoted?.userId, "1");
  assert.deepEqual(beats[0]!.messages[1]!.replyIds, ["1"]);
  const quotedText = renderOpenQuotedText(beats[0]!.messages, messages);
  assert.ok(quotedText.includes("[m:1]") && quotedText.includes("[m:2]"), `两处引用不得被 undefined 去重丢弃：${quotedText}`);
  assert.ok(!quotedText.includes("undefined"), quotedText);
  assert.ok(messages["group_self_gate_hint"]?.includes("按群友直觉自判要不要接"), "group_self_gate_hint 应为自然群友姿态文案");
  assert.ok(messages["group_self_gate_hint"]?.includes("已调用发言或贴表情工具后直接结束，不要再输出 [潜水]"), "group_self_gate_hint 应禁止发完话后尾随 [潜水]");

  const group = evaluateStyleGroup([], undefined, "qq:group:659976571", "鲸鱼娘", { roundSpokeCounts: [1] });
  const report = renderReplayReport({
    persona: "鲸鱼娘",
    chatKey: "qq:group:659976571",
    profile: undefined,
    beats,
    runs: [
      { beat: beats[0]!, statusLabel: "旁听中", styleHint: undefined, spoken: [], spokeCount: 0, reactedCount: 0, silentTag: true, status: "done" },
      { beat: beats[1]!, statusLabel: "已连续潜水 1 拍", styleHint: undefined, spoken: ["走啊"], spokeCount: 1, reactedCount: 0, silentTag: false, status: "done" },
    ],
    group,
    files: 1,
    badLines: 0,
  });
  assert.ok(report.includes("发言 1 / 2（50%）"), report);
  assert.ok(report.includes("潜水 1 / 2（50%，显式 [潜水] 1 拍）"), report);
  assert.ok(report.includes("[潜水]"), report);
  assert.ok(!report.includes("Planner："), "报告不应残留外置 Planner 字段");

  const dir = mkdtempSync(join(tmpdir(), "yg-replay-dry-"));
  try {
    const file = join(dir, "qq_group_659976571.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ at: 1_766_000_000_000, chat: "qq:group:659976571", from: "1", nickname: "甲", text: "晚饭吃啥", kind: "in", msgId: "1" })}\n`,
    );
    const res = spawnSync(
      process.execPath,
      ["scripts/itbed/replay.ts", "chatlog", "--input", file, "--persona", "鲸鱼娘", "--dry-run"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(res.stdout.includes("dry-run"), res.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
