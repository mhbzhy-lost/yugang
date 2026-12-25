import { describe, expect, it } from "vitest";
import {
  type EgressState,
  MAX_UTTERANCES_PER_ROUND,
  shouldNudgeZeroEgress,
  validateEgress,
} from "../src/domain/egress_policy.ts";
import {
  countSegments,
  detectForbiddenMarkdown,
  detectSecretOrPath,
  extractNormalizedUrls,
  longestCommonSubstringLen,
  normalizeForDedup,
  splitGroupBubble,
} from "../src/domain/egress_text_checks.ts";
import {
  OUTBOX_PENDING_EXPIRE_MS,
  applySendOutcome,
  buildIdempotencyKey,
  computeInflightGraceMs,
  decideNextOutboxAction,
} from "../src/domain/outbox_policy.ts";
import type { OutboxRecord } from "../src/domain/ports.ts";

const st = (o: Partial<EgressState> = {}): EgressState => ({
  chatKind: "group",
  freeTurn: false,
  utterancesSent: 0,
  recentSent: [],
  recentSources: [],
  toolUrlsThisRound: [],
  groupMembers: ["1", "2", "3", "4", "10001"],
  windowMessageIds: ["m:1", "m:2"],
  ...o,
});

const rec = (o: Partial<OutboxRecord> = {}): OutboxRecord => ({
  id: "rec-1",
  sessionKey: "qq:group:70001",
  idempotencyKey: "qq:group:70001:call-1",
  payload: { text: "hi" },
  status: "pending",
  attempts: 0,
  createdAtMs: 0,
  ...o,
});

const say = (text: string, state: EgressState = st()) =>
  validateEgress({ kind: "say_words", messages: [text] }, state);

describe("egress_text_checks", () => {
  it("counts segments, detects markdown/secrets, normalizes dedup, LCS, URLs, splits", () => {
    const segs: [string, number][] = [
      ["今天 天气 不错 我们 出去 玩吧", 6],
      ["看这个 https://example.com/a/b?x=1，挺好", 3],
      ["他说「你好世界」啊", 1],
      ["价格是1,000.50元，涨了20%", 2],
      ["don't use gpt-4o", 3],
      ["你好~世界～啊", 3],
      ["，。！？", 0],
      ["2025/12/25 12:30", 2],
    ];
    for (const [t, n] of segs) expect(countSegments(t)).toBe(n);

    const md: [string, string | null][] = [
      ["# 标题", "不要用 标题"],
      ["###### 小标题", "不要用 标题"],
      ["```ts\nconst a = 1;\n```", "不要用 代码块"],
      ["- 列表", "不要用 无序列表"],
      ["* 列表", "不要用 无序列表"],
      ["+ 列表", "不要用 无序列表"],
      ["1. 第一项", "不要用 有序列表"],
      ["1) 第一项", "不要用 有序列表"],
      ["| a | b |", "不要用 表格"],
      ["**加粗**", "不要用 加粗"],
      ["> 引用", "不要用 引用块"],
      ["普通文本 #tag 2*3", null],
    ];
    for (const [t, e] of md) expect(detectForbiddenMarkdown(t)).toBe(e);

    const sec: [string, string | null][] = [
      ["sk-abcdefgh123456", "里面有疑似 API key"],
      ["/Users/me/x", "里面有本机绝对路径"],
      ["/home/me/x", "里面有本机绝对路径"],
      ["~/x", "里面有本机路径"],
      ["eyJhbGciOiJIUzI1NiJ9", "里面有疑似 token"],
      ["Bearer abcdefghijk", "里面有鉴权头"],
      ["everything is fine", null],
    ];
    for (const [t, e] of sec) expect(detectSecretOrPath(t)).toBe(e);

    expect(normalizeForDedup("今天天气不错啊。")).toBe(normalizeForDedup(" 今天 天气 不错啊！~… "));
    expect(normalizeForDedup("Hello, World!")).toBe("helloworld");
    const src = "这段话是我从工具结果里一字不差抄来的二十四个字以上的内容";
    expect(longestCommonSubstringLen(`前面的 ${src} 后面的`, src)).toBeGreaterThanOrEqual(24);
    const url = "https://example.com/very/long/path/that/exceeds/twenty/four/characters";
    expect(longestCommonSubstringLen(url, url)).toBe(0);
    const raw = "看 HTTPS://example.com/a，还有 http://example.org/b)。重复 https://example.com/a";
    expect(extractNormalizedUrls(raw)).toEqual(["https://example.com/a", "http://example.org/b"]);
    expect(splitGroupBubble("第一行\n第二行\n第三行")).toEqual(["第一行", "第二行", "第三行"]);
    for (const unchanged of [
      "1. 第一\n2. 第二",
      "- 第一\n- 第二",
      "• 第一\n• 第二",
      "一\n二\n三\n四",
      `${"字".repeat(119)}\n啊`,
    ]) {
      expect(splitGroupBubble(unchanged)).toEqual([unchanged]);
    }
  });
});

describe("egress_policy (EGR-01..EGR-08)", () => {
  it("EGR-01: enforces MAX_UTTERANCES_PER_ROUND=6 without incrementing on rejection", () => {
    expect(MAX_UTTERANCES_PER_ROUND).toBe(6);
    let cur = st();
    for (let i = 0; i < 6; i += 1) {
      const r = say(`第${i + 1}句`, cur);
      expect(r.ok).toBe(true);
      if (r.ok) cur = st({ utterancesSent: r.nextUtterancesSent });
    }
    expect(say("第7句", cur)).toEqual({ ok: false, reason: "这一轮发得太密了，先停一下" });
    expect(say("  ", st({ utterancesSent: 2 }))).toEqual({
      ok: false,
      reason: "空消息，没什么可说的",
    });
  });

  it("EGR-02: caps group say_words at 3, auto-splits 2-3 lines, quote/@ first only", () => {
    const req = {
      kind: "say_words" as const,
      messages: ["一", "二", "三", "四"],
      mentions: ["10001"],
      replyTo: "m:1",
    };
    const capped = validateEgress(req, st());
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.bubbles.map((b) => b.text)).toEqual(["一", "二", "三"]);
      expect(capped.bubbles[0]?.mentions).toEqual(["10001"]);
      expect(capped.bubbles[0]?.replyTo).toBe("m:1");
      expect(capped.bubbles[1]?.mentions).toEqual([]);
      expect(capped.bubbles[1]?.replyTo).toBeUndefined();
    }
    const split = validateEgress(
      { kind: "say_words", messages: ["早\n午\n晚"], mentions: ["10001"] },
      st({ forceQuoteMessageId: "m:2" }),
    );
    expect(split.ok).toBe(true);
    if (split.ok) {
      expect(split.bubbles.map((b) => b.text)).toEqual(["早", "午", "晚"]);
      expect(split.bubbles[0]?.replyTo).toBe("m:2");
      expect(split.bubbles[1]?.replyTo).toBeUndefined();
    }
  });

  it("EGR-03..EGR-05: rejects md/secrets, dedup/plagiarism, and free-turn >4 segments", () => {
    const cases: [string, string][] = [
      ["# 标题", "不要用 标题"],
      ["**加粗**", "不要用 加粗"],
      ["- 列表", "不要用 无序列表"],
      ["sk-abcdefgh123456", "里面有疑似 API key"],
      ["/Users/me/x", "里面有本机绝对路径"],
      ["~/x", "里面有本机路径"],
      ["Bearer abcdefghijk", "里面有鉴权头"],
    ];
    for (const [text, reason] of cases) expect(say(text)).toEqual({ ok: false, reason });
    expect(say("今天天气不错啊", st({ recentSent: ["今天天气不错啊。"] }))).toEqual({
      ok: false,
      reason: "刚说过一样的话，换个说法或者别说",
    });
    const thought = "这段话是我从工具结果里一字不差抄来的二十四个字以上的内容";
    const plag = say(`说：${thought}`, st({ recentSources: [thought] }));
    expect(plag.ok).toBe(false);
    if (!plag.ok) expect(plag.reason).toContain("这段是从思考或工具结果里抄的（连续");
    const six = "今天 天气 不错 我们 出去 玩吧";
    expect(say(six, st({ freeTurn: true }))).toEqual({
      ok: false,
      reason: "没被 @ 自由接话时单条最多 4 段（这段切成了 6 段）",
    });
    expect(say(six).ok).toBe(true);
    expect(say(six, st({ chatKind: "private", freeTurn: true })).ok).toBe(true);
  });

  it("EGR-06..EGR-08 & mutex: URL whitelist, mentions, quote dedup, mutex, zero-egress", () => {
    const msg = "看这个 https://example.com/a";
    expect(say(msg)).toEqual({
      ok: false,
      reason: "这个链接不是你这轮工具结果里出现过的（https://example.com/a）",
    });
    const okUrl = "看这个 HTTPS://example.com/a";
    expect(say(okUrl, st({ toolUrlsThisRound: ["https://example.com/a"] })).ok).toBe(true);
    const badMentions: [string[], EgressState][] = [
      [["all"], st()],
      [["1", "2", "3", "4"], st()],
      [["99999"], st()],
      [["1"], st({ groupMembers: null })],
    ];
    for (const [mentions, s] of badMentions) {
      expect(validateEgress({ kind: "say_words", messages: ["hi"], mentions }, s).ok).toBe(false);
    }
    expect(validateEgress({ kind: "say_words", messages: ["hi"], replyTo: "m:99" }, st()).ok).toBe(
      false,
    );
    const dq = validateEgress(
      { kind: "say_words", messages: ["hi"], replyTo: "m:1" },
      st({ quotedTargetsThisRound: ["m:1"] }),
    );
    expect(dq.ok).toBe(true);
    if (dq.ok) expect(dq.attachedQuote).toBeUndefined();
    expect(validateEgress({ kind: "say_media", hasMedia: true, hasVoice: true }, st()).ok).toBe(
      false,
    );
    expect(validateEgress({ kind: "say_media", hasFile: true, hasMedia: true }, st()).ok).toBe(
      false,
    );
    expect(validateEgress({ kind: "say_voice", hasFile: true, hasVoice: true }, st()).ok).toBe(
      false,
    );
    const ctx = {
      isMandatoryAtTurn: true,
      utterancesSent: 0,
      alreadyNudged: false,
      hasDirectSendToolCall: false,
      isSilentTurn: false,
      hasMixedNonAtInPendingWindow: false,
    };
    expect(shouldNudgeZeroEgress(ctx)).toBe(true);
    expect(shouldNudgeZeroEgress({ ...ctx, alreadyNudged: true })).toBe(false);
    expect(shouldNudgeZeroEgress({ ...ctx, isMandatoryAtTurn: false })).toBe(false);
    expect(shouldNudgeZeroEgress({ ...ctx, hasMixedNonAtInPendingWindow: true })).toBe(false);
  });
});

describe("outbox_policy (OBX-01..OBX-03)", () => {
  it("computes grace ms, idempotency keys, decisions, and outcome effects", () => {
    expect(computeInflightGraceMs(6, 0)).toBe(30_000);
    expect(computeInflightGraceMs(10, 20)).toBe(45_000);
    const k1 = buildIdempotencyKey({
      kind: "utterance",
      sessionKey: "qq:group:1",
      toolCallId: "c1",
    });
    const k2 = buildIdempotencyKey({
      kind: "utterance",
      sessionKey: "qq:group:1",
      toolCallId: "c1",
      bubbleIndex: 2,
    });
    const k3 = buildIdempotencyKey({
      kind: "receipt",
      receiptType: "busy",
      triggerMessageId: "m:5",
    });
    expect([k1, k2, k3]).toEqual(["qq:group:1:c1", "qq:group:1:c1:2", "busy:m:5"]);
    const inf = rec({ status: "inflight", inflightAtMs: 0 });
    expect(decideNextOutboxAction(inf, 40_000, { pacingSec: 6, nextAllowedSendMs: 0 })).toEqual({
      action: "drop_interrupted",
      ageSec: 40,
      log: "丢弃中断的发送 40s",
    });
    expect(decideNextOutboxAction(inf, 20_000, { pacingSec: 6, nextAllowedSendMs: 0 })).toEqual({
      action: "wait",
      waitMs: 10_000,
    });
    expect(OUTBOX_PENDING_EXPIRE_MS).toBe(600_000);
    const p = rec({ createdAtMs: 0 });
    expect(decideNextOutboxAction(p, 601_000, { pacingSec: 6, nextAllowedSendMs: 0 })).toEqual({
      action: "drop_expired",
      ageSec: 601,
      log: "丢弃过期消息",
    });
    expect(decideNextOutboxAction(p, 1_000, { pacingSec: 6, nextAllowedSendMs: 5_000 })).toEqual({
      action: "wait",
      waitMs: 4_000,
    });
    expect(decideNextOutboxAction(p, 5_000, { pacingSec: 6, nextAllowedSendMs: 5_000 })).toEqual({
      action: "send",
      nextReadyAtMs: 11_000,
    });
    expect(applySendOutcome({ kind: "sent" }, 5_000, 11_000)).toEqual({
      recordSentKey: true,
      removeRecord: true,
      nextAllowedSendMs: 11_000,
    });
    expect(applySendOutcome({ kind: "not_sent", reason: "rejected" }, 5_000, 11_000)).toEqual({
      recordSentKey: false,
      removeRecord: true,
      nextAllowedSendMs: 5_000,
    });
    expect(applySendOutcome({ kind: "uncertain", reason: "timeout" }, 5_000, 11_000)).toEqual({
      recordSentKey: false,
      removeRecord: false,
      nextAllowedSendMs: 11_000,
    });
  });
});
