/**
 * 原话簿 ChatlogEntry v2（Phase 1 · Task 3）：结构化字段只收有值项、v1 旧行零回归、入站 hasVoice 不因水合清空而丢失、
 * 出站多条文本逐条精准映射 msgId（quote / mentions 只挂首条，图片 id 绝不混入文本行）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatlog, type ChatlogEntry } from "../src/records/chatlog.ts";
import { localDay } from "../src/records/usage.ts";
import { weeklyStats, weeklyStatsAsync } from "../src/records/stats.ts";
import { createInboundPipeline } from "../src/inbound/pipeline.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import { orderByArrival } from "../src/channel/types.ts";
import { createEmit } from "../src/app/emit.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";

// ─── createChatlog：有值才写、空值省略 ───

test("createChatlog：v2 字段保留非空值，省略 undefined / 空数组 / 空对象；文件名与 v1 完全一致", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-chatlog-v2-"));
  try {
    const at = new Date(2026, 11, 19, 12, 0, 0).getTime();
    const chatlog = createChatlog(root);
    chatlog.append({
      at,
      chat: "qq:group:42",
      from: "老张",
      text: "看这个",
      kind: "in",
      msgId: "7",
      msgSeq: 12345,
      eventAt: 1_700_000_000_000,
      userId: "2000",
      nickname: "张三",
      card: "老张",
      role: "admin",
      quotedMsgId: "900",
      mentions: ["1000"],
      faces: [{ id: "14" }, { id: "36", resultId: "r", chainCount: 2 }],
      mfaces: [{ emojiId: "a1", emojiPackageId: "p1", summary: "[动画表情]" }],
      attachments: { images: ["inbound/2026/a.jpg"], videos: ["video/x.mp4"], hasVoice: true, voiceTranscript: "哈喽", cards: [{ title: "标题", url: "https://x" }] },
    });
    // 全空值：写出的行必须与 v1 旧行逐字节一致
    chatlog.append({
      at,
      chat: "qq:group:42",
      from: "鱼",
      text: "   ",
      kind: "out",
      msgId: undefined,
      mentions: [],
      faces: [],
      mfaces: [],
      attachments: { images: [], videos: [], cards: [] },
    });
    const file = join(root, localDay(at), "qq_group_42.jsonl");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0], {
      at,
      chat: "qq:group:42",
      from: "老张",
      text: "看这个",
      kind: "in",
      msgId: "7",
      msgSeq: 12345,
      eventAt: 1_700_000_000_000,
      userId: "2000",
      nickname: "张三",
      card: "老张",
      role: "admin",
      quotedMsgId: "900",
      mentions: ["1000"],
      faces: [{ id: "14" }, { id: "36", resultId: "r", chainCount: 2 }],
      mfaces: [{ emojiId: "a1", emojiPackageId: "p1", summary: "[动画表情]" }],
      attachments: { images: ["inbound/2026/a.jpg"], videos: ["video/x.mp4"], hasVoice: true, voiceTranscript: "哈喽", cards: [{ title: "标题", url: "https://x" }] },
    });
    assert.deepEqual(lines[1], { at, chat: "qq:group:42", from: "鱼", text: "   ", kind: "out" }, "空数组 / undefined / 空对象一律不进 JSON");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createChatlog：同一文件混写 v1 旧行与 v2 新行，weeklyStats 与 weeklyStatsAsync 结果零误差", async () => {
  const root = mkdtempSync(join(tmpdir(), "yg-chatlog-mix-"));
  try {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime();
    const day = localDay(now);
    const chatlog = createChatlog(root);
    // v1 旧行（不经 createChatlog，直接写文件，模拟历史存量）
    mkdirSync(join(root, day), { recursive: true });
    const file = join(root, day, "qq_group_777.jsonl");
    writeFileSync(
      file,
      [
        { at: now - 3_600_000, chat: "qq:group:777", from: "u1", text: "早", kind: "in" },
        { at: now - 3_500_000, chat: "qq:group:777", from: "fish", text: "早啊", kind: "out" },
      ]
        .map((e) => `${JSON.stringify(e)}\n`)
        .join(""),
    );
    // v2 新行
    chatlog.append({ at: now - 60_000, chat: "qq:group:777", from: "u2", text: "晚", kind: "in", msgId: "1", userId: "2002", faces: [{ id: "14" }] });
    chatlog.append({ at: now - 30_000, chat: "qq:group:777", from: "u1", text: "晚好", kind: "in", msgId: "2", userId: "2001", attachments: { hasVoice: true, voiceTranscript: "晚好" } });
    chatlog.append({ at: now - 20_000, chat: "qq:group:777", from: "fish", text: "都在", kind: "out", msgId: "3", quotedMsgId: "2" });
    const sync = weeklyStats(root, "qq:group:777", now);
    const asyncResult = await weeklyStatsAsync(root, "qq:group:777", now);
    assert.ok(sync && asyncResult);
    assert.deepEqual(asyncResult, sync, "异步流式统计与同步统计必须逐字段一致");
    assert.equal(sync.totalIn, 3, "v1 与 v2 入站行一视同仁（v1 1 条 + v2 2 条）");
    assert.equal(sync.totalOut, 2);
    assert.deepEqual(sync.topSpeakers, [
      { nickname: "u1", count: 2 },
      { nickname: "u2", count: 1 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── 入站：normalizeInbound 落盘 v2 ───

const GROUP = "qq:group:100000";
const MASTER = "10001";

/** 可运行的入站流水线 rig（口径同 inbound-pipeline.test.ts）：授权来源放行、原话簿可观测。 */
function makeRig(appended: ChatlogEntry[]) {
  const recent = new Map<string, ReturnType<typeof orderByArrival>>();
  const pipeline = createInboundPipeline({
    getFish: () => ({
      prompts: {
        messages: { ...loadDefaultMessages(), card_link: "[卡片 {{title}} {{url}}]", card_bilibili: "[B {{title}} {{url}}]", video_attachment: "[视频 {{ref}} {{name}}]" },
      },
      enqueue: async () => {},
      drainLoop: async () => {},
    }) as never,
    ctx: {} as never,
    masters: { qq: MASTER },
    groupsByPlatform: { qq: ["100000"] },
    bypassGroups: [],
    drawGroups: [],
    homeDir: "/tmp/yugang-inbound-test",
    mediaRoot: "/tmp/yugang-inbound-media",
    registry: { onMessage: () => {} } as never,
    isAuthorizedChatSource: () => true,
    rawMemoryText: new WeakMap(),
    memoryTextOf: (t) => t,
    recent,
    recentCap: () => 30,
    rememberBySender: () => {},
    scrubRecentMessage: () => {},
    nameToQq: new Map(),
    chatlog: { append: (entry: ChatlogEntry) => appended.push(entry) },
    fishConfig: () => ({ config: { drawEnabled: true, drawBackend: "default" } } as never),
    drawRemoteAbort: new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    chatKeyFor: () => undefined,
    mappingKeys: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" as const }),
    conversationFor: async () => ({ id: "conv-1" }) as never,
    conversationBusy: () => false,
    sendBusyReplies: async () => {},
    compactWithGuard: async () => { throw new Error("unused"); },
    drainLoop: async () => {},
    collectShard: () => false,
    inlineVisionOn: () => false,
    submitRound: async () => "done",
    onFlushBurst: async () => {},
  });
  return pipeline;
}

function msg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    platform: "qq",
    kind: "group",
    groupId: "100000",
    userId: "2000",
    nickname: "老张",
    text: "hello",
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    ...overrides,
  };
}

test("入站落盘 v2：语音水合清空 recordSegments 后 hasVoice 仍为 true，附件 / msgId / msgSeq / eventAt / userId / role / quotedMsgId / mentions / faces / mfaces 齐全", async () => {
  const appended: ChatlogEntry[] = [];
  const pipeline = makeRig(appended);
  const hydrated = msg({
    // 水合后的形态：recordSegments 已清空，只剩 hasVoice + voiceTranscript + 正文里的 [语音] 文本
    text: "[语音] 哈喽 [图片 inbound/2026/a.jpg] [图片 读不到] @张三(12) 看这个",
    messageId: "7",
    messageSeq: 12345,
    eventTime: 1_700_000_000_000,
    senderRole: "admin",
    senderCard: "老张",
    senderNickname: "张三",
    hasVoice: true,
    voiceTranscript: "哈喽",
    faces: [{ id: "14" }],
    mfaces: [{ emojiId: "a1", emojiPackageId: "p1", summary: "[动画表情]" }],
    images: [{ ref: "inbound/2026/a.jpg" }, { ref: "" }],
    videos: [{ ref: "video/x.mp4", name: "x.mp4" }],
    cards: [{ title: "标题", url: "https://x" }, { title: "无链接" }],
    mentions: [
      { qq: "1000", name: "鱼", kind: "bot" },
      { qq: "12", name: "张三", kind: "other" },
    ],
    quoted: { id: "900", nickname: "李四", userId: "3000", text: "原文", images: [] },
    replyIds: ["900"],
  });
  await pipeline.normalizeInbound({ msg: hydrated, bucket: [], bypass: null, burstText: hydrated.text }, async () => {});
  assert.equal(appended.length, 1);
  const entry = appended[0]!;
  assert.equal(entry.kind, "in");
  assert.equal(entry.chat, GROUP);
  assert.equal(entry.from, "老张", "from 仍按展示名（card 优先）口径，不变");
  // 既有行为：chatlog.text 在视频 / 卡片宿主渲染之后落盘（原占位符已被替换），这里只锁语义不锁全文
  assert.ok(entry.text.startsWith("[语音] 哈喽"), "语音转写文本进原话簿");
  assert.ok(entry.text.includes("[视频 video/x.mp4 x.mp4]"), "视频附件按既有宿主文案渲染进正文");
  assert.equal(typeof entry.at, "number");
  assert.equal(entry.msgId, "7");
  assert.equal(entry.msgSeq, 12345);
  assert.equal(entry.eventAt, 1_700_000_000_000);
  assert.equal(entry.userId, "2000");
  assert.equal(entry.nickname, "张三");
  assert.equal(entry.card, "老张");
  assert.equal(entry.role, "admin");
  assert.equal(entry.quotedMsgId, "900");
  assert.deepEqual(entry.mentions, ["1000", "12"]);
  assert.deepEqual(entry.faces, [{ id: "14" }]);
  assert.deepEqual(entry.mfaces, [{ emojiId: "a1", emojiPackageId: "p1", summary: "[动画表情]" }]);
  assert.equal(entry.attachments?.hasVoice, true, "recordSegments 已清空，hasVoice 仍来自 parseEvent 阶段的标志");
  assert.equal(entry.attachments?.voiceTranscript, "哈喽");
  assert.deepEqual(entry.attachments?.images, ["inbound/2026/a.jpg"], "空串 ref（下载失败）被过滤");
  assert.deepEqual(entry.attachments?.videos, ["video/x.mp4"]);
  assert.deepEqual(entry.attachments?.cards, [{ title: "标题", url: "https://x" }, { title: "无链接" }]);
});

test("入站落盘 v2：普通无附件消息写出的行与 v1 完全一致（不膨胀空键）；无引用时不写 quotedMsgId", async () => {
  const appended: ChatlogEntry[] = [];
  const pipeline = makeRig(appended);
  await pipeline.normalizeInbound({ msg: msg({ text: "在吗" }), bucket: [], bypass: null, burstText: "在吗" }, async () => {});
  assert.equal(appended.length, 1);
  assert.deepEqual(Object.keys(appended[0]!).sort(), ["at", "chat", "from", "kind", "text", "userId"]);
  assert.deepEqual([appended[0]!.chat, appended[0]!.from, appended[0]!.text, appended[0]!.kind, appended[0]!.userId], [GROUP, "老张", "在吗", "in", "2000"]);
  // 无引用 / 无 @ / 无附件：对应 v2 键一律不出现
  assert.equal(appended[0]!.quotedMsgId, undefined);
  assert.equal(appended[0]!.mentions, undefined);
  assert.equal(appended[0]!.attachments, undefined);
});

// ─── 出站：createEmit 逐条精准映射 ───

test("出站落盘 v2：多条文本逐条映射 textSentIds[i]，quote / mentions 只挂首条，图片 id 绝不混入文本行", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-v2-"));
  const appended: ChatlogEntry[] = [];
  try {
    mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
    writeFileSync(join(mediaRoot, "inbound", "a.png"), "png");
    const emit = createEmit({
      sentStore: { has: () => false, mark: () => {}, size: 0 } as never,
      chatKeys: new Map([["1", "qq:group:9"]]),
      registry: {
        forChatKey: () => ({
          platform: "qq",
          capabilities: { voice: false, image: true },
          sendText: async (_chatKey: string, items: string[]) => {
            assert.deepEqual(items, ["第一句", "第二句"]);
            return ["m1", "m2"];
          },
          sendImage: async () => "m3",
        }),
      } as never,
      mediaRoot,
      chatlog: { append: (entry: ChatlogEntry) => appended.push(entry) },
    });
    const ids = await emit("1" as never, {
      items: ["第一句", "第二句"],
      media: "inbound/a.png",
      at: 1_700_000_000_000,
      key: "k1",
      quote: true,
      quoteId: "900",
      mentions: ["10001"],
    } as never);
    assert.deepEqual(ids, ["m1", "m2", "m3"], "返回给 drain 的 sentIds 仍为全部成功条（文本 + 图片）");
    assert.equal(appended.length, 2, "两条文本 → 两行；纯图不额外拼伪文本行");
    assert.deepEqual(appended[0], { at: 1_700_000_000_000, chat: "qq:group:9", from: "fish", text: "第一句", kind: "out", origin: "say", msgId: "m1", quotedMsgId: "900", mentions: ["10001"] });
    assert.deepEqual(appended[1], { at: 1_700_000_000_000, chat: "qq:group:9", from: "fish", text: "第二句", kind: "out", origin: "say", msgId: "m2" });
    assert.ok(!appended.some((e) => e.msgId === "m3"), "图片 id 绝不写进文本行");
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("出站落盘 v2：无 quote 无 @ 时只写 msgId；sendText 少回 id 时对应行省略 msgId；纯图无文本不落文本行", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-v2b-"));
  const appended: ChatlogEntry[] = [];
  try {
    mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
    writeFileSync(join(mediaRoot, "inbound", "a.png"), "png");
    let textIds: (string | number)[] = ["m1", "m2"];
    const emit = createEmit({
      sentStore: { has: () => false, mark: () => {}, size: 0 } as never,
      chatKeys: new Map([["1", "qq:group:9"]]),
      registry: {
        forChatKey: () => ({
          platform: "qq",
          capabilities: { voice: false, image: true },
          sendText: async () => textIds,
          sendImage: async () => "img-1",
        }),
      } as never,
      mediaRoot,
      chatlog: { append: (entry: ChatlogEntry) => appended.push(entry) },
    });
    await emit("1" as never, { items: ["a", "b"], at: 1, key: "k" } as never);
    assert.deepEqual(appended, [
      { at: 1, chat: "qq:group:9", from: "fish", text: "a", kind: "out", origin: "say", msgId: "m1" },
      { at: 1, chat: "qq:group:9", from: "fish", text: "b", kind: "out", origin: "say", msgId: "m2" },
    ]);

    // 适配器少回一个 id：第 2 行省略 msgId，不越界读别人的 id
    appended.length = 0;
    textIds = ["only"];
    await emit("1" as never, { items: ["a", "b"], at: 1, key: "k2" } as never);
    assert.deepEqual(appended, [
      { at: 1, chat: "qq:group:9", from: "fish", text: "a", kind: "out", origin: "say", msgId: "only" },
      { at: 1, chat: "qq:group:9", from: "fish", text: "b", kind: "out", origin: "say" },
    ]);

    // 纯图无文本：维持现有行为，不拼伪文本行
    appended.length = 0;
    await emit("1" as never, { items: [], media: "inbound/a.png", at: 1, key: "k3" } as never);
    assert.deepEqual(appended, []);
    assert.deepEqual(readdirSync(join(mediaRoot, "inbound")).sort(), ["a.png"], "测试自身不残留其它文件");
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});
