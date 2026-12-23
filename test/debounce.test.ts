/**
 * 10 秒静默合并的状态机与背景栏。
 *
 * 这里锁的是几个真出过事的点：
 *  - 整组按「收到顺序」（arrivalSeq）排，锚点取最后收到的那条，不是最后处理完的那条
 *  - recent 只有 30 条，锚点可能已经被挤掉；背景只能取锚点之前的，不能把后来的话当背景
 *  - 绝不拿「同人同话」删背景：整组自身只按 messageId / arrivalSeq 精确剔除，缺 id / 序号的行宁可保留（同一个人说两次同一句是两件事）
 *  - pos: / neg: 直通段可能落在整组中间（甚至分在多条上），flush 时整组同类合并而不是只看最后一条
 *  - 会话 / 人格在首次 push 时绑住，10 秒内切人格改不动待定组
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "../src/qq/onebot.ts";
import type { RecentChatMessage } from "../src/qq/round-input.ts";
import type { EngageShardItem } from "../src/channel/engage-next.ts";

// 隔离环境（与 engage-policy-integration 同款，纯 API key 本地 provider、不打网络）：`src/app/rounds.ts` 在 import 期经 state.ts 读模型配置，
// 而 paths.ts 在首次 import 时固化 YUGANG_ROOT，所以必须先设环境再动态加载本文件用到的模块。
const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), "yg-debounce-"));
mkdirSync(join(ISOLATED_ROOT, "config"), { recursive: true });
mkdirSync(join(ISOLATED_ROOT, "home"), { recursive: true });
writeFileSync(
  join(ISOLATED_ROOT, "config", "models.json"),
  JSON.stringify({
    models: { main: { provider: "p-local", model: "m-local" } },
    providers: {
      "p-local": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [{ id: "m-local", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }),
);
writeFileSync(join(ISOLATED_ROOT, "config", "auth.json"), JSON.stringify({ "p-local": { type: "api_key", key: "sk-local" } }), { mode: 0o600 });
writeFileSync(join(ISOLATED_ROOT, "fish.config.json"), JSON.stringify({}));
const REPO = fileURLToPath(new URL("..", import.meta.url));
process.env.PROMPT_ROOT = join(REPO, "prompt");
process.env.AGENTS_ROOT = join(REPO, "agents");
process.env.YUGANG_ROOT = ISOLATED_ROOT;
process.env.YUGANG_HOME = join(ISOLATED_ROOT, "home");
process.env.YUGANG_FISH_CONFIG = join(ISOLATED_ROOT, "fish.config.json");
process.env.MEDIA_ROOT = join(ISOLATED_ROOT, "home", "media");
process.env.WORKSPACE_ROOT = join(ISOLATED_ROOT, "home", "workspace");

const {
  createDebouncer,
  backgroundFor,
  mergeBurstPayload,
  senderHistoryFor,
  withContext,
} = await import("../src/qq/debounce.ts");
const { formatMessageSentTime, MESSAGE_SENT_AT_THRESHOLD_MS, renderMessageLine } = await import("../src/channel/model-input.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const rounds = await import("../src/app/rounds.ts");
test.after(() => rmSync(ISOLATED_ROOT, { recursive: true, force: true }));

const CHAT = "qq:group:42";

function msg(overrides: Partial<IncomingMessage> & { userId: number; text: string }): IncomingMessage {
  return {
    chatKey: CHAT,
    nickname: "某人",
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    ...overrides,
  };
}

/** 可手动触发的假时钟：push 会 clear 旧定时器，fireAll 只跑还活着的那批。 */
function fakeClock() {
  let next = 0;
  const timers = new Map<number, () => void>();
  return {
    setTimer(flush: () => void) {
      next += 1;
      timers.set(next, flush);
      return next as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(timer: ReturnType<typeof setTimeout>) {
      timers.delete(timer as unknown as number);
    },
    fireAll() {
      const live = [...timers.values()];
      timers.clear();
      for (const flush of live) flush();
    },
    pendingCount() {
      return timers.size;
    },
  };
}

function setup() {
  const clock = fakeClock();
  const flushed: PendingBurst[] = [];
  const debouncer = createDebouncer({
    now: () => 1_000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFlush: (burst) => {
      flushed.push(burst);
    },
  });
  return { clock, flushed, debouncer };
}

test("整组按 arrivalSeq 排，锚点取最后收到的那条（不是最后处理完的）", () => {
  const { clock, flushed, debouncer } = setup();
  // 入站补充是异步的：后收到的（seq 2）先处理完，先进来；先收到的（seq 1）后完成
  const second = msg({ userId: 7, text: "第二句", messageId: 2, arrivalSeq: 2 });
  const first = msg({ userId: 7, text: "第一句", messageId: 1, arrivalSeq: 1 });

  debouncer.push({ msg: second, text: "第二句" });
  const burst = debouncer.push({ msg: first, text: "第一句" });

  assert.deepEqual(burst.messages.map((m) => m.text), ["第一句", "第二句"], "整组没有按收到顺序排");
  assert.equal(burst.anchor.messageId, 2, "锚点必须是收到顺序最后一条，不是最后处理完的那条");

  clock.fireAll();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].anchor.messageId, 2);
});

test("不同发送者的窗口互不干扰，A-B-A 里 B 只在背景", () => {
  const { debouncer } = setup();
  const a1 = msg({ userId: 7, nickname: "A", text: "我想说", messageId: 1, arrivalSeq: 1 });
  const b1 = msg({ userId: 8, nickname: "B", text: "插一句", messageId: 2, arrivalSeq: 2 });
  const a2 = msg({ userId: 7, nickname: "A", text: "两件事", messageId: 3, arrivalSeq: 3 });

  debouncer.push({ msg: a1, text: a1.text });
  debouncer.push({ msg: b1, text: b1.text });
  const burstA = debouncer.push({ msg: a2, text: a2.text });

  assert.equal(burstA.messages.length, 2, "同一发送者的两句应该在同一组");
  assert.equal(burstA.anchor.messageId, 3);
  assert.equal(debouncer.pending(CHAT, 8)?.messages.length, 1, "B 的窗口被 A 的 push 动了");

  const bucket = [a1, b1, a2].map((m) => ({
    arrivalSeq: m.arrivalSeq,
    messageId: m.messageId,
    userId: m.userId,
    nickname: m.nickname,
    text: m.text,
    at: 0,
  }));
  const background = backgroundFor(a2, bucket, burstA.messages);
  assert.deepEqual(background.map((line) => line.text), ["插一句"], "A 自己的第一句不该重复出现在背景里");
});

test("锚点被 30 条 recent 挤掉时，背景不能取到锚点之后的消息", () => {
  // 群里刷屏：流水里只剩最近 30 条（11..40），锚点 seq=5 已经不在里面
  const bucket = Array.from({ length: 30 }, (_, index) => ({
    arrivalSeq: 11 + index,
    userId: 100 + index,
    nickname: `u${100 + index}`,
    text: `后来的第 ${11 + index} 条`,
    at: 0,
  }));
  const anchor = msg({ userId: 7, text: "锚点", messageId: 5, arrivalSeq: 5 });
  assert.deepEqual(backgroundFor(anchor, bucket, []), [], "锚点之前没有消息，后来的 30 条一条都不该当背景");
});

test("背景只取锚点之前，且整组自己不出现在背景里", () => {
  const bucket = Array.from({ length: 30 }, (_, index) => ({
    arrivalSeq: index + 1,
    userId: 100 + index,
    nickname: `u${100 + index}`,
    text: `t${index + 1}`,
    at: 0,
  }));
  const anchor = msg({ userId: 7, text: "锚点", messageId: 20, arrivalSeq: 20 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "某人", text: "前一句", at: 0, mentionsBot: false, replyIds: [], messageId: 19, arrivalSeq: 19 },
    { userId: 7, nickname: "某人", text: "锚点", at: 0, mentionsBot: false, replyIds: [], messageId: 20, arrivalSeq: 20 },
  ];
  // 2026-11-06 合并：backgroundLimit 缺省 = 全量未读（answer 轮语义）；设了才截最近 N 条
  const full = backgroundFor(anchor, bucket, burst);
  assert.deepEqual(full.map((line) => line.text), Array.from({ length: 18 }, (_, i) => `t${i + 1}`));
  const capped = backgroundFor(anchor, bucket, burst, 10);
  assert.deepEqual(capped.map((line) => line.text), ["t9", "t10", "t11", "t12", "t13", "t14", "t15", "t16", "t17", "t18"]);
});

test("整组自身只按 messageId / arrivalSeq 精确剔除；缺 seq/id 的背景行绝不按「同人同话」误删，锚点定位不到时整段保留", () => {
  // 1. 有 id / 序号：同一个人隔一会儿再说一次同一句「好」是两件事——seq 2 那条是真背景，不能被文本匹配删掉
  const anchor = msg({ userId: 7, text: "好", messageId: 3, arrivalSeq: 3 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "好", at: 0, mentionsBot: false, replyIds: [], messageId: 1, arrivalSeq: 1 },
    { userId: 7, nickname: "A", text: "好", at: 0, mentionsBot: false, replyIds: [], messageId: 3, arrivalSeq: 3 },
  ];
  const bucket = [
    { arrivalSeq: 1, messageId: 1, userId: 7, nickname: "A", text: "好", at: 0 },
    { arrivalSeq: 2, messageId: 2, userId: 7, nickname: "A", text: "好", at: 0 },
    { arrivalSeq: 3, messageId: 3, userId: 7, nickname: "A", text: "好", at: 0 },
  ];
  assert.deepEqual(backgroundFor(anchor, bucket, burst).map((line) => line.messageId), [2]);
  // 只带 id 或只带序号的行同样精确命中：只有整组里真有的那一条才剔，同一人的另一条保留
  assert.deepEqual(
    backgroundFor(anchor, bucket.map(({ arrivalSeq: _seq, ...rest }) => rest), burst).map((line) => line.messageId),
    [2],
    "只带 messageId 的行按 id 精确剔除",
  );
  assert.deepEqual(
    backgroundFor(anchor, bucket.map(({ messageId: _id, ...rest }) => rest), burst).map((line) => line.arrivalSeq),
    [2],
    "只带 arrivalSeq 的行按序号精确剔除",
  );

  // 2. 无序号旧流水（fixture / 外部构造）：背景与整组都是同一人的同一句「好」，谁也证明不了
  //    「背景里那条就是整组里那一条」——宁可整条保留（至多多注入一句重复的话），绝不按文本误删真背景
  const legacyBucket = [
    { userId: 7, nickname: "A", text: "好", at: 0 },
    { userId: 8, nickname: "B", text: "插话", at: 0 },
    { userId: 7, nickname: "A", text: "好", at: 0 },
  ];
  const legacyBurst: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "好", at: 0, mentionsBot: false, replyIds: [] },
    { userId: 7, nickname: "A", text: "好", at: 0, mentionsBot: false, replyIds: [] },
  ];
  const legacyAnchor = msg({ userId: 7, text: "好" });
  assert.deepEqual(
    backgroundFor(legacyAnchor, legacyBucket, legacyBurst).map((line) => line.text),
    ["好", "插话", "好"],
    "缺 seq/id 的背景行绝不按同人同话误删",
  );
  // 发送者历史补读走同一套匹配：同样不按文本剔
  assert.deepEqual(
    senderHistoryFor(legacyAnchor, legacyBucket, legacyBurst, 5).map((line) => line.text),
    ["好", "好"],
    "发送者历史同样不按同人同话误删",
  );

  // 3. 锚点在流水里定位不到（无序号、id 也不在）：不再按「同一个人的最后一条」猜位置——
  //    猜错会把锚点之后的话当背景或把真背景切掉；整段流水都当锚点之前的候选，交给 seenSeq / backgroundLimit 收口
  const lostAnchor = msg({ userId: 7, text: "好", messageId: 99 });
  const mixed = [
    { userId: 8, nickname: "B", text: "插话", at: 0 },
    { userId: 7, nickname: "A", text: "好", at: 0 },
    { userId: 8, nickname: "B", text: "又一句", at: 0 },
  ];
  assert.deepEqual(
    backgroundFor(lostAnchor, mixed, []).map((line) => line.text),
    ["插话", "好", "又一句"],
    "锚点定位不到时不按同人猜位置",
  );
});

test("整组单侧缺 messageId 时仍按 arrivalSeq 精确去重：bucket 行同时带 id 与 seq、整组同行只带 seq，不得把整组自己重复拼进背景", () => {
  // 生产入站的 bucket 行一律同时带 messageId 与 arrivalSeq；整组消息可能只带其中一侧（早期快照 / 外部构造）。
  // 匹配必须「任一侧精确命中即整组自己」：先查 id 不命中就放弃，会把整组自己当真背景重复拼进去。
  const anchor = msg({ userId: 7, text: "整组第二句", messageId: 3, arrivalSeq: 3 });
  const bucket = [
    { arrivalSeq: 1, messageId: 1, userId: 7, nickname: "A", text: "整组第一句", at: 0 },
    { arrivalSeq: 2, messageId: 2, userId: 7, nickname: "A", text: "真背景", at: 0 },
    { arrivalSeq: 3, messageId: 3, userId: 7, nickname: "A", text: "整组第二句", at: 0 },
  ];
  // 整组只带 arrivalSeq：seq 1 / seq 3 必须按序号精确剔除，只剩 seq 2
  const seqOnlyBurst: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "整组第一句", at: 0, mentionsBot: false, replyIds: [], arrivalSeq: 1 },
    { userId: 7, nickname: "A", text: "整组第二句", at: 0, mentionsBot: false, replyIds: [], arrivalSeq: 3 },
  ];
  assert.deepEqual(
    backgroundFor(anchor, bucket, seqOnlyBurst).map((line) => line.messageId),
    [2],
    "整组自己必须按 arrivalSeq 精确剔除，不得重复拼进背景",
  );
  assert.deepEqual(
    senderHistoryFor(anchor, bucket, seqOnlyBurst, 5).map((line) => line.messageId),
    [2],
    "发送者历史补读走同一套匹配",
  );
  // 镜像：整组只带 messageId → 按 id 精确剔除
  const idOnlyBurst: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "整组第一句", at: 0, mentionsBot: false, replyIds: [], messageId: 1 },
    { userId: 7, nickname: "A", text: "整组第二句", at: 0, mentionsBot: false, replyIds: [], messageId: 3 },
  ];
  assert.deepEqual(backgroundFor(anchor, bucket, idOnlyBurst).map((line) => line.messageId), [2]);
  // 两者都不命中的行（seq / id 都不在整组里）仍然是真背景
  const otherLine = { arrivalSeq: 4, messageId: 4, userId: 8, nickname: "B", text: "插话", at: 0 };
  assert.deepEqual(
    backgroundFor(anchor, [...bucket, otherLine], seqOnlyBurst).map((line) => line.messageId),
    [2],
    "锚点之后的行照旧不进背景，与去重无关",
  );
});

test("bypass 直通段整组合并：指令落在中间不丢、pos 与 neg 同时保留、多条同类逗号拼接", () => {
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "画一只猫", at: 0, mentionsBot: false, replyIds: [], payload: { pos: "1girl, cat", neg: "blurry" } },
    { userId: 7, nickname: "A", text: "快点", at: 0, mentionsBot: false, replyIds: [] },
  ];
  assert.deepEqual(mergeBurstPayload(burst), { pos: "1girl, cat", neg: "blurry" });
  assert.deepEqual(mergeBurstPayload([...burst, { userId: 7, nickname: "A", text: "呢", at: 0, mentionsBot: false, replyIds: [] }]), { pos: "1girl, cat", neg: "blurry" });
  assert.equal(mergeBurstPayload([]), undefined);
  assert.equal(mergeBurstPayload([{ userId: 7, nickname: "A", text: "呢", at: 0, mentionsBot: false, replyIds: [] }]), undefined);
  // 多条分片各带一段：同类逗号合并，neg 不被丢弃
  const split: BurstMessage[] = [
    { userId: 7, nickname: "A", text: "画一只猫 pos: cat", at: 0, mentionsBot: false, replyIds: [], payload: { pos: "cat" } },
    { userId: 7, nickname: "A", text: "再来 neg: lowres", at: 0, mentionsBot: false, replyIds: [], payload: { neg: "lowres" } },
    { userId: 7, nickname: "A", text: "补一句 pos: solo", at: 0, mentionsBot: false, replyIds: [], payload: { pos: "solo" } },
  ];
  assert.deepEqual(mergeBurstPayload(split), { pos: "cat, solo", neg: "lowres" });
});

test("会话/人格在首次 push 时绑住，后续 push 改不动", () => {
  const { clock, flushed, debouncer } = setup();
  const first = msg({ userId: 7, text: "第一句", messageId: 1, arrivalSeq: 1 });
  const second = msg({ userId: 7, text: "第二句", messageId: 2, arrivalSeq: 2 });

  debouncer.push({ msg: first, text: first.text, binding: "persona-A" });
  // 10 秒里主人 /切换人格 了：新消息带着新人格进来，但不能把整组的落点改掉
  const burst = debouncer.push({ msg: second, text: second.text, binding: "persona-B" });
  assert.equal(burst.binding, "persona-A");

  // 被闸拦下的 follow-up 不带 binding 也不会把绑定抹掉
  debouncer.push({ msg: msg({ userId: 7, text: "第三句", messageId: 3, arrivalSeq: 3 }), text: "第三句" });
  assert.equal(debouncer.pending(CHAT, 7)?.binding, "persona-A");

  clock.fireAll();
  assert.equal(flushed[0].binding, "persona-A");
});

/** @ 发起者历史补读（engage.answerSenderHistorySize）：锁的是「补读不受背景上限约束、
 *  但绝不越过已读标记、与群背景去重、不重复整组、排回真实时间线」。 */
function line(seq: number, userId: number, text: string): RecentChatMessage {
  return { arrivalSeq: seq, messageId: seq, userId, nickname: `u${userId}`, text, at: seq };
}

test("senderHistoryFor：只取 @ 发起者本人在锚点前的最近 N 条，整组内与他人的都不算", () => {
  const source = [line(1, 7, "早"), line(2, 8, "插话"), line(3, 7, "甲一"), line(4, 7, "甲二"), line(5, 7, "@鱼 看这个")];
  const anchor = msg({ userId: 7, text: "@鱼 看这个", mentionsBot: true, messageId: 5, arrivalSeq: 5 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "u7", text: "@鱼 看这个", at: 5, mentionsBot: true, replyIds: [], messageId: 5, arrivalSeq: 5 },
  ];
  assert.deepEqual(senderHistoryFor(anchor, source, burst, 2).map((l) => l.text), ["甲一", "甲二"]);
  assert.deepEqual(senderHistoryFor(anchor, source, burst, 10).map((l) => l.text), ["早", "甲一", "甲二"], "整组内那条不重复");
  assert.deepEqual(senderHistoryFor(anchor, source, burst, 0), [], "0 = 关闭");
  assert.deepEqual(senderHistoryFor(anchor, source, burst), [], "未设 = 关闭");
});

test("withContext：未读的发送者历史落在 backgroundLimit 之外，补出最近 3 条并按 arrivalSeq 排入群消息顺序", () => {
  // flag 在 seq 2：甲（7）seq 3/5/8 三句都未读，但背景只给最近 5 条（seq 7–11）时全被挤出
  // 群友 userId 各不相同，昵称 u<seq> 唯一，便于按行断言顺序与条数
  const bucket = [
    line(1, 7, "甲-已读"), line(2, 902, "乙"), line(3, 7, "甲-a"), line(4, 904, "乙"), line(5, 7, "甲-b"),
    line(6, 906, "乙"), line(7, 907, "乙"), line(8, 7, "甲-c"), line(9, 909, "乙"), line(10, 910, "乙"),
    line(11, 7, "@鱼 你说呢"),
  ];
  const anchor = msg({ userId: 7, nickname: "u7", text: "@鱼 你说呢", mentionsBot: true, messageId: 11, arrivalSeq: 11 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "u7", text: "@鱼 你说呢", at: 11, mentionsBot: true, replyIds: [], messageId: 11, arrivalSeq: 11 },
  ];
  const without = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 5, seenSeq: 2 }).content;
  assert.ok(!without.includes("甲-a") && !without.includes("甲-b"), `未开补读时背景上限外的甲的话不出现：\n${without}`);

  const content = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 5, seenSeq: 2, senderHistoryLimit: 3 }).content;
  const order = ["甲-a", "甲-b", "u906", "甲-c", "u909", "u910", "@鱼 你说呢"].map((t) => content.indexOf(t));
  assert.ok(order.every((i) => i >= 0), `三句未读历史都要出现：\n${content}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "按 arrivalSeq 排回群消息真实到达顺序");
  assert.ok(!content.includes("甲-已读"), "早于 flag 的绝不注入");
  // 背景最近 5 条（seq 6–10）加发送者历史补回的 seq 3/5，合并去重后恰为 seq 3/5/6–10 + 整组
  const seqs = [...content.matchAll(/^\[m:(\d+)\]/gm)].map((m) => Number(m[1]));
  assert.deepEqual(seqs, [3, 5, 6, 7, 8, 9, 10, 11], "严格按到达顺序，一条不多一条不少");

  // 独立发送者历史源（宿主 recentBySender）同样生效
  const content2 = withContext(anchor, bucket, burst, {
    master: "", messages: {}, backgroundLimit: 5, seenSeq: 2, senderHistoryLimit: 3,
    senderHistory: [line(1, 7, "甲-已读"), line(3, 7, "甲-a"), line(5, 7, "甲-b"), line(8, 7, "甲-c"), line(11, 7, "@鱼 你说呢")],
  }).content;
  assert.equal(content2, content, "独立历史源与群流水取到的一致");
});

test("withContext：早于或等于 seenSeq（flag）的发送者历史绝不被注入", () => {
  const bucket = [line(1, 7, "甲-a"), line(2, 7, "甲-b"), line(3, 7, "甲-c"), line(4, 7, "甲-d"), line(5, 9, "乙"), line(6, 7, "@鱼 嗯")];
  const anchor = msg({ userId: 7, nickname: "u7", text: "@鱼 嗯", mentionsBot: true, messageId: 6, arrivalSeq: 6 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "u7", text: "@鱼 嗯", at: 6, mentionsBot: true, replyIds: [], messageId: 6, arrivalSeq: 6 },
  ];
  const history = [line(1, 7, "甲-a"), line(2, 7, "甲-b"), line(3, 7, "甲-c"), line(4, 7, "甲-d")];
  const all = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 1, senderHistoryLimit: 4, senderHistory: history }).content;
  assert.ok(all.includes("甲-a") && all.includes("甲-d"), `不传 seenSeq 时全补：\n${all}`);

  // flag 已推到 seq 3：甲只剩 seq 4 那句可补
  const content = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 1, seenSeq: 3, senderHistoryLimit: 4, senderHistory: history }).content;
  assert.ok(!content.includes("甲-a") && !content.includes("甲-b") && !content.includes("甲-c"), `≤ flag 的绝不注入：\n${content}`);
  const idx = ["甲-d", "乙", "@鱼 嗯"].map((t) => content.indexOf(t));
  assert.ok(idx.every((i) => i >= 0) && idx.every((i, n) => n === 0 || i > idx[n - 1]!), `剩余按真实到达顺序：\n${content}`);
  assert.equal((content.match(/u7\(7\)/g) ?? []).length, 2, "甲-d 一次 + 整组一次");
});

test("withContext：发送者历史与群背景重叠去重，0 或未设不注入", () => {
  const bucket = [line(1, 7, "甲-a"), line(2, 7, "甲-b"), line(3, 7, "甲-c"), line(4, 7, "甲-d"), line(5, 9, "乙")];
  // 锚点（seq 6）已被刷出 recent：背景取锚点前最近 3 条（甲-c/甲-d/乙），发送者历史取最近 3 条
  //（甲-b/甲-c/甲-d），各剔整组后合并去重 = 甲-b/甲-c/甲-d/乙
  // 锚点 seq 6 不在 bucket 里（已被刷出 recent）
  const anchor = msg({ userId: 7, nickname: "u7", text: "@鱼 嗯", mentionsBot: true, messageId: 6, arrivalSeq: 6 });
  const burst: BurstMessage[] = [
    { userId: 7, nickname: "u7", text: "@鱼 嗯", at: 6, mentionsBot: true, replyIds: [], messageId: 6, arrivalSeq: 6 },
  ];
  const history = [line(1, 7, "甲-a"), line(2, 7, "甲-b"), line(3, 7, "甲-c"), line(4, 7, "甲-d")];
  const content = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 3, senderHistoryLimit: 3, senderHistory: history }).content;
  const order = ["甲-b", "甲-c", "甲-d", "乙", "@鱼 嗯"].map((t) => content.indexOf(t));
  assert.ok(order.every((i) => i >= 0), `都要出现：\n${content}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "合并后仍是真实时间线顺序");
  assert.deepEqual([...content.matchAll(/^\[m:(\d+)\]/gm)].map((m) => Number(m[1])), [2, 3, 4, 5, 6], "甲-c 两边都有只渲染一次；整组内那条（m:6）不重复进历史");
  assert.equal((content.match(/u9\(9\)/g) ?? []).length, 1);

  for (const limit of [0, undefined]) {
    const off = withContext(anchor, bucket, burst, { master: "", messages: {}, backgroundLimit: 1, senderHistoryLimit: limit, senderHistory: history }).content;
    assert.ok(!off.includes("甲-b"), `limit=${limit} 不额外补读（甲-b 只能来自发送者历史）：\n${off}`);
  }
});

test("引用回复鱼且未 @ 别人：burst.mustAnswer=false 但仍渲染 [这条消息回复了你]；@鱼 同时引用不重复标；引用鱼但 @ 别人指向别人", () => {
  const messages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const quotedSelf: QuotedMessage = { id: "1", nickname: "鱼", userId: "bot", text: "我之前说的", images: [], fromSelf: true };
  const line = (m: BurstMessage): string => renderMessageLine({ ...m, master: false, watched: false }, messages);

  // 1. quoted.fromSelf=true 且无 @ → mustAnswer=false（必答闸严格只有 @），行内仍保留 [这条消息回复了你] 且不含 [这条消息@了你]
  {
    const { clock, flushed, debouncer } = setup();
    debouncer.push({ msg: msg({ userId: 1, text: "这句怎么讲", quoted: quotedSelf }), text: "这句怎么讲" });
    clock.fireAll();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.mustAnswer, false, "非 @ 的引用回复鱼不再置必答");
    const out = line(flushed[0]!.messages[0]!);
    assert.match(out, /\[这条消息回复了你\]/);
    assert.doesNotMatch(out, /\[这条消息@了你\]/);
    assert.doesNotMatch(out, /接收对象是/, "引用鱼不得被标成「接收对象是别人」");
  }

  // 2. mentionsBot=true 且 quoted.fromSelf=true → 只含 [这条消息@了你]，绝不重复出现 [这条消息回复了你]
  {
    const { clock, flushed, debouncer } = setup();
    debouncer.push({ msg: msg({ userId: 1, text: "鱼你看", mentionsBot: true, quoted: quotedSelf }), text: "鱼你看" });
    clock.fireAll();
    assert.equal(flushed[0]!.mustAnswer, true);
    const out = line(flushed[0]!.messages[0]!);
    assert.match(out, /\[这条消息@了你\]/);
    assert.doesNotMatch(out, /\[这条消息回复了你\]/, "@鱼 同时引用鱼不重复标");
  }

  // 3. Review Focus #2：quoted.fromSelf=true 且 @ 别人 → mustAnswer=false，行内含 [此消息的接收对象是张三，不是你] 且不含 [这条消息回复了你]
  {
    const { clock, flushed, debouncer } = setup();
    const mentions = [{ name: "张三", kind: "other" as const }];
    debouncer.push({
      msg: msg({ userId: 1, text: "张三你说呢", mentions, quoted: quotedSelf }),
      text: "张三你说呢",
    });
    clock.fireAll();
    assert.equal(flushed[0]!.mustAnswer, false, "引用鱼但明确 @ 别人 → 不是对鱼说，不置必答");
    const out = line(flushed[0]!.messages[0]!);
    assert.match(out, /\[此消息的接收对象是张三，不是你\]/);
    assert.doesNotMatch(out, /\[这条消息回复了你\]/);
  }

  // 4. 引用别人（fromSelf 缺省）且无 @ → 沿用原「接收对象是别人」逻辑，不置必答
  {
    const { clock, flushed, debouncer } = setup();
    const quotedOther: QuotedMessage = { id: "2", nickname: "李四", userId: "4", text: "原文", images: [] };
    debouncer.push({ msg: msg({ userId: 1, text: "这句怎么讲", quoted: quotedOther }), text: "这句怎么讲" });
    clock.fireAll();
    assert.equal(flushed[0]!.mustAnswer, false);
    const out = line(flushed[0]!.messages[0]!);
    assert.match(out, /\[此消息的接收对象是李四，不是你\]/);
    assert.doesNotMatch(out, /\[这条消息回复了你\]/);
  }

  // 5. 背景行只带 quotedAuthorIsSelf（无完整 quoted）同样渲染回复标签
  {
    const out = renderMessageLine(
      { userId: 1, nickname: "张三", text: "这句怎么讲", mentionsBot: false, replyIds: ["1"], master: false, watched: false, quotedAuthor: "鱼", quotedAuthorIsSelf: true },
      messages,
    );
    assert.match(out, /\[这条消息回复了你\]/);
  }
});

test("formatMessageSentTime / renderMessageLine / withContext：距当轮 >= 15 分钟打 [发送于…]，当拍实时消息零额外标签，[m:id] 锚点保持句首", () => {
  const messages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const refSameDay = new Date(2026, 11, 22, 8, 40, 0).getTime(); // 本地 2026-12-22 08:40
  const sentMidnight = new Date(2026, 11, 22, 0, 10, 33).getTime(); // 同日 00:10
  const sentJustUnder = refSameDay - MESSAGE_SENT_AT_THRESHOLD_MS + 1_000; // 14m59s
  const sentExactThreshold = refSameDay - MESSAGE_SENT_AT_THRESHOLD_MS; // 15m00s -> 08:25
  const sentPrevDay = new Date(2026, 11, 21, 23, 50, 0).getTime(); // 同年跨日 12-21 23:50
  const sentPrevYear = new Date(2025, 11, 31, 23, 50, 0).getTime(); // 跨年 2025-12-31 23:50

  assert.equal(formatMessageSentTime(undefined, refSameDay), undefined);
  assert.equal(formatMessageSentTime(sentMidnight, undefined), undefined);
  assert.equal(formatMessageSentTime(1_001, refSameDay), undefined, "单测单调序号不误打 1970 标签");
  assert.equal(formatMessageSentTime(sentJustUnder, refSameDay), undefined, "不足 15 分钟不打标签");
  assert.equal(formatMessageSentTime(refSameDay + 60_000, refSameDay), undefined, "未来时间戳不打标签");
  assert.equal(formatMessageSentTime(sentExactThreshold, refSameDay), "08:25", "满 15 分钟同日渲染 HH:mm");
  assert.equal(formatMessageSentTime(sentMidnight, refSameDay), "00:10", "同日半夜消息渲染 00:10");
  assert.equal(formatMessageSentTime(sentPrevDay, refSameDay), "12-21 23:50", "同年跨日渲染 MM-DD HH:mm");
  assert.equal(formatMessageSentTime(sentPrevYear, refSameDay), "2025-12-31 23:50", "跨年渲染 YYYY-MM-DD HH:mm");

  // 标签顺序：[m:id] 必须在句首，[发送于…] 位于身份/头衔之后、昵称之前
  const oldLine = renderMessageLine(
    {
      messageId: 101,
      userId: 7,
      nickname: "夜猫子",
      text: "我想夜宵",
      mentionsBot: false,
      replyIds: [],
      master: false,
      watched: false,
      senderRole: "owner",
      senderTitle: "谷孝子",
      at: sentMidnight,
    },
    messages,
    { referenceNow: refSameDay },
  );
  assert.equal(oldLine, "[m:101][群主][头衔:谷孝子][发送于00:10] 夜猫子(7): 我想夜宵");

  // withContext：背景旧消息打 [发送于…]，当拍实时消息不打
  const anchor = msg({ userId: 8, nickname: "早起鸟", text: "@鱼 早安", mentionsBot: true, messageId: 102, arrivalSeq: 2 });
  const recentBucket: RecentChatMessage[] = [
    { userId: 7, nickname: "夜猫子", text: "我想夜宵", at: sentMidnight, messageId: 101, arrivalSeq: 1 },
    { userId: 8, nickname: "早起鸟", text: "@鱼 早安", at: refSameDay - 5_000, messageId: 102, arrivalSeq: 2 },
  ];
  const burst: BurstMessage[] = [
    { userId: 8, nickname: "早起鸟", text: "@鱼 早安", at: refSameDay - 5_000, mentionsBot: true, replyIds: [], messageId: 102, arrivalSeq: 2 },
  ];
  const ctxOut = withContext(anchor, recentBucket, burst, {
    master: "",
    messages,
    backgroundLimit: 5,
    now: refSameDay,
  }).content;
  assert.match(ctxOut, /^\[m:101\]\[发送于00:10\] 夜猫子\(7\): 我想夜宵$/m);
  assert.match(ctxOut, /^\[m:102\]\[这条消息@了你\] 早起鸟\(8\): @鱼 早安$/m, "当拍新消息不带 [发送于…]");
});

// ───────────────── 撤回同步清理（审查 F-c2306b40cad5）─────────────────

test("撤回同步清理：跳拍暂存 + recent 里的消息被撤回后，下一放行拍合并出的列表不再含该消息（流水 / 发送者历史 / 队列同步剔除）", async () => {
    const recent = new Map<string, RecentChatMessage[]>();
  const recentBySender = new Map<string, RecentChatMessage[]>();
  const backlog = new Map<string, EngageShardItem[]>();
  const scrubber = rounds.createRecallScrubber({ recent, recentBySender, backlog });
  const at = 1_000;
  const item = (seq: number, text: string) => ({ arrivalSeq: seq, messageId: `m${seq}`, userId: seq, nickname: `群友${seq}`, text, at: at + seq });
  const line = (seq: number, text: string): RecentChatMessage => ({ arrivalSeq: seq, messageId: `m${seq}`, userId: seq, nickname: `群友${seq}`, text, at: at + seq });

  // 第 1 拍 skip：消息 1 进跳拍队列，同时也在 recent / recentBySender 里
  backlog.set("conv", rounds.stashSkippedShardItems([], [item(1, "甲：这句会被撤回"), item(2, "乙：这句留着")], 0, 10));
  recent.set(CHAT, [line(1, "甲：这句会被撤回"), line(2, "乙：这句留着")]);
  recentBySender.set(`${CHAT}\0${1}`, [line(1, "甲：这句会被撤回")]);
  recentBySender.set(`${CHAT}\0${2}`, [line(2, "乙：这句留着")]);
  recentBySender.set("qq:group:99\0" + 1, [line(1, "别群同 id 不动")]);
  // 撤回消息 1
  scrubber.scrub(CHAT, "m1");
  assert.deepEqual(recent.get(CHAT)?.map((m) => m.messageId), ["m2"], "recent 同步剔除");
  assert.equal(recentBySender.get(`${CHAT}\0${1}`), undefined, "发送者历史同步剔除");
  assert.deepEqual(recentBySender.get("qq:group:99\0" + 1)?.map((m) => m.messageId), ["m1"], "别的会话同 id 不受影响");
  assert.deepEqual(backlog.get("conv")?.map((m) => m.messageId), ["m2"], "跳拍待补齐队列同步剔除");

  // 第 2 拍 allow：队列 + 本拍 incoming + recent 降级副本合并，撤回消息不得回流
  const recalled = scrubber.recalledMessageIds();
  const merged = rounds.mergeSkippedShardItems(backlog.get("conv") ?? [], [item(1, "甲：这句会被撤回"), item(3, "丙：本拍")], 0, 10, { recalledMessageIds: recalled });
  const fresh = rounds.mergeSkippedRecentItems(
    // 降级副本只补 fresh 之前的未读（arrivalSeq < fresh 最小序号 2）：撤回消息的副本与另一条未读副本同序并存
    [{ ...line(1, "甲：这句会被撤回"), arrivalSeq: 1 }, recent.get(CHAT)![0]!, { ...line(4, "丁：未读副本"), arrivalSeq: 1 }],
    merged,
    0,
    10,
    { recalledMessageIds: recalled },
  );
  assert.deepEqual(fresh.map((m) => m.messageId), ["m4", "m2", "m3"], "撤回消息在队列、incoming 与 recent 副本三路都被兜底过滤");
  assert.ok(!JSON.stringify(fresh).includes("会被撤回"));
});

test("撤回名单带上限：超过 keep 时淘汰最旧 id", async () => {
    const scrubber = rounds.createRecallScrubber({ recent: new Map(), recentBySender: new Map(), backlog: new Map(), keep: 2 });
  scrubber.scrub(CHAT, "a");
  scrubber.scrub(CHAT, "b");
  scrubber.scrub(CHAT, "c");
  assert.deepEqual([...scrubber.recalledMessageIds()].sort(), ["b", "c"]);
  scrubber.scrub(CHAT, "b");
  scrubber.scrub(CHAT, "d");
  assert.deepEqual([...scrubber.recalledMessageIds()], ["b", "d"], "重复撤回刷新到最新位置（a / c 被淘汰）");
});

// ───────────────── look toolCallId 兜底集合逐个删除（审查 F-537818059e99）─────────────────

test("removePendingIds：只删本次已处理的 toolCallId，并发轮交错登记的新 id 不丢；清空后才删会话键", async () => {
    const map = new Map<string, Set<string>>();
  map.set("conv", new Set(["c1"]));
  // 并发轮在剥离进行中又登记了 c2
  map.get("conv")!.add("c2");
  rounds.removePendingIds(map, "conv", ["c1"]);
  assert.deepEqual([...map.get("conv") ?? []], ["c2"], "未剥离的 c2 必须保留");
  rounds.removePendingIds(map, "conv", ["c2"]);
  assert.equal(map.has("conv"), false, "集合清空后删除会话键");
  rounds.removePendingIds(map, "missing", ["x"]);
  // 接线守卫：成功路径必须按本次 callIds 逐个删除，不得整键 delete
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  assert.match(src, /clearPendingStripToolCallIds\(convKey, callIds\);/, "成功路径按本次 callIds 逐个删除");
  assert.doesNotMatch(src, /clearPendingStripToolCallIds\(convKey\)[;,)]/, "不得整会话清空");
  const stateSrc = readFileSync(fileURLToPath(new URL("../src/app/state.ts", import.meta.url)), "utf8");
  assert.match(stateSrc, /group_recall[\s\S]*recallTombstones\.append\([\s\S]*?scrubRecalledMessage\(formatChatKey\("qq", "group", event\.groupId\), event\.messageId\)/, "群撤回写完墓碑后同步清理");
  assert.match(stateSrc, /onFriendRecall:[\s\S]*?recallTombstones\.append\([\s\S]*?scrubRecalledMessage\(formatChatKey\("qq", "private", event\.userId\), event\.messageId\)/, "好友撤回写完墓碑后同步清理");
  const runtimeSrc = readFileSync(fileURLToPath(new URL("../src/app/runtime.ts", import.meta.url)), "utf8");
  assert.match(runtimeSrc, /state\.setRecallScrubHook\(roundEngine\.scrubRecalledMessage\)/, "runtime 把撤回清理接到轮引擎");
});

test("F-f7188fed0e16 gateShardBeat：engagePolicy.evaluate 返回后重取撤回集再过滤，被撤回消息不进 skip backlog 也不进 fresh（源码守卫）", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  const start = src.indexOf("const decision = await engagePolicy.evaluate(");
  assert.ok(start > 0, "gateShardBeat 必须调用 engagePolicy.evaluate");
  const end = src.indexOf("return { fresh, policyGuidance", start);
  assert.ok(end > start, "gateShardBeat 的合并段必须存在");
  const tail = src.slice(start, end);
  const reEvalIdx = tail.indexOf("const postEvalRecalledIds = recallScrubber.recalledMessageIds();");
  assert.ok(reEvalIdx > 0, "evaluate 之后必须重取 recalledMessageIds");
  const settledIdx = tail.indexOf("const settledIncoming = liveIncoming.filter(");
  assert.ok(settledIdx > reEvalIdx, "必须用重取的撤回集再次过滤 liveIncoming");
  assert.match(tail, /stashSkippedShardItems\([^;]*settledIncoming/, "skip 分支只暂存撤回过滤后的消息");
  assert.match(tail, /mergeSkippedShardItems\([^;]*settledIncoming[^;]*recalledMessageIds: postEvalRecalledIds/, "backlog 合并用重取的撤回集");
  assert.match(tail, /mergeSkippedRecentItems\([^;]*recalledMessageIds: postEvalRecalledIds/, "fresh 合并用重取的撤回集");
  assert.doesNotMatch(tail, /stashSkippedShardItems\([^;]*liveIncoming/, "skip 分支不得再把未经二次过滤的 liveIncoming 入 backlog");
});
