import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Conversation } from "@earendil-works/pi-durable";
import { withContext, type BurstMessage } from "../src/channel/debounce.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import { createInboundPipeline, createMessageCtx } from "../src/inbound/pipeline.ts";
import { startReplayControlServer } from "../src/app/replay-control.ts";
import type { SubmitRoundInput } from "../src/app/rounds.ts";
import { readFileSync } from "node:fs";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";

const prompts = loadPrompts(PROMPT_ROOT);
const PRIVATE_CHAT = "qq:private:1000101";
const MASTER_QQ = "1000002";
const FRIEND_QQ = "1000101";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makePrivateMsg(seq: number, text: string, overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    platform: "qq",
    chatKey: PRIVATE_CHAT,
    userId: FRIEND_QQ,
    nickname: "小明",
    text,
    messageId: String(seq),
    arrivalSeq: seq,
    mentionsBot: false,
    replyIds: [],
    images: [],
    videos: [],
    cards: [],
    ...overrides,
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRig(opts: {
  mediaRoot?: string;
  sandboxRoot?: string;
  inlineVision?: boolean;
  conversationBusy?: () => boolean;
  conversationFor?: (chatKey: string) => Promise<Conversation>;
  recallMemoryHint?: () => Promise<string | undefined>;
  submitRound?: (input: SubmitRoundInput) => Promise<"done">;
  onConversationReset?: (convId: Conversation["id"]) => Promise<void> | void;
  onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>;
  privateWhitelist?: string[];
  enqueue?: (conv: Conversation, text: string) => Promise<void>;
} = {}) {
  const conv = {
    id: "conv-private-1" as Conversation["id"],
    reset: async () => {},
  } as unknown as Conversation;
  const submitted: SubmitRoundInput[] = [];
  const busyReplies: Array<readonly (number | string | undefined)[]> = [];
  const recent = new Map();
  const rawMemoryText = new WeakMap<ChannelMessage, string>();
  const mappingKeys = new Map<string, string>([[String(conv.id), PRIVATE_CHAT]]);
  const chatlogEntries: unknown[] = [];

  const pipeline = createInboundPipeline({
    getFish: () => ({
      prompts,
      recallMemoryHint: async () => (opts.recallMemoryHint ? opts.recallMemoryHint() : undefined),
      enqueue: async (c: Conversation, text: string) => {
        if (opts.enqueue) await opts.enqueue(c, text);
      },
      drainLoop: async () => {},
      personas: ["默认", "猫娘"],
      openers: {},
      harness: {
        commit: async () => {},
      },
      sessionToolChangeFor: () => ({}),
      currentPersona: () => "默认",
      switchPersona: async () => true,
      resetConversation: async () => {},
    }) as never,
    ctx: {} as never,
    masters: { qq: MASTER_QQ },
    groupsByPlatform: { qq: ["424242"] },
    bypassGroups: [],
    drawGroups: [],
    homeDir: "/tmp/yg-coalesce-home",
    mediaRoot: opts.mediaRoot ?? "/tmp/yg-coalesce-media",
    ...(opts.sandboxRoot ? { sandboxRoot: opts.sandboxRoot } : {}),
    registry: { onMessage: () => {} } as never,
    isAuthorizedChatSource: () => true,
    rawMemoryText,
    memoryTextOf: (t) => t,
    recent,
    recentCap: () => 30,
    rememberBySender: () => {},
    scrubRecentMessage: () => {},
    nameToQq: new Map(),
    chatlog: { append: (e) => { chatlogEntries.push(e); } },
    fishConfig: () => ({
      config: {
        privateWhitelist: opts.privateWhitelist ?? [FRIEND_QQ],
        drawEnabled: false,
        drawBackend: "default",
      },
    }) as never,
    drawRemoteAbort: new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    chatKeyFor: (id) => (String(id) === String(conv.id) ? PRIVATE_CHAT : undefined),
    mappingKeys,
    publicizePendingForApproval: async () => ({ status: "missing" as const }),
    conversationFor: opts.conversationFor ?? (async () => conv),
    conversationBusy: opts.conversationBusy ?? (() => false),
    sendBusyReplies: async (_c, ids) => {
      busyReplies.push(ids);
    },
    compactWithGuard: async () => {
      throw new Error("unused");
    },
    drainLoop: async () => {},
    collectShard: () => false,
    inlineVisionOn: () => opts.inlineVision ?? false,
    submitRound: async (input) => {
      submitted.push(input);
      if (opts.submitRound) return opts.submitRound(input);
      return "done";
    },
    onFlushBurst: async () => {},
    ...(opts.onConversationReset ? { onConversationReset: opts.onConversationReset } : {}),
    ...(opts.onPersonaSwitched ? { onPersonaSwitched: opts.onPersonaSwitched } : {}),
  });

  const dispatch = async (msg: ChannelMessage) => {
    const mctx = createMessageCtx(msg);
    await pipeline.normalizeInbound(mctx, async () => {
      await pipeline.commandsStage(mctx, async () => {
        await pipeline.privateChatStage(mctx, async () => {});
      });
    });
  };

  return { pipeline, conv, submitted, busyReplies, dispatch, rawMemoryText };
}

test("withContext 私聊分支：burst=[] 保持单条行为，burst 非空按到达序仅渲染 burst 且不重复 anchor", () => {
  const anchor = makePrivateMsg(2, "原始未重写 [图片 inbound/a.png]");
  const single = withContext(anchor, [], [], { master: { qq: MASTER_QQ }, messages: prompts.messages });
  assert.equal(single.seen.length, 1);
  assert.match(single.content, /原始未重写 \[图片 inbound\/a\.png\]/);

  const burst: BurstMessage[] = [
    {
      arrivalSeq: 1,
      messageId: "1",
      userId: FRIEND_QQ,
      nickname: "小明",
      text: "第一句 [图片#1 inbound/a.png]",
      mentionsBot: false,
      replyIds: [],
      at: 1,
      quoted: { messageId: "90", nickname: " fish", text: "被引用A", fromSelf: true },
    },
    {
      arrivalSeq: 2,
      messageId: "2",
      userId: FRIEND_QQ,
      nickname: "小明",
      text: "第二句",
      mentionsBot: false,
      replyIds: [],
      at: 2,
      forward: {
        id: "fwd-1",
        total: 1,
        truncated: false,
        children: [{ position: 1, nickname: "路人", text: "合集子句", images: [] }],
      },
    },
  ];
  const merged = withContext(anchor, [], burst, { master: { qq: MASTER_QQ }, messages: prompts.messages });
  assert.equal(merged.seen.length, 2);
  assert.equal(merged.content.includes("原始未重写"), false, "burst 非空时绝不能重复渲染原始 anchor");
  assert.ok(merged.content.indexOf("第一句 [图片#1 inbound/a.png]") < merged.content.indexOf("第二句"));
  assert.match(merged.content, /被引用A/);
  assert.match(merged.content, /合集子句/);
});

test("空闲首条私聊零延迟直发，结束后无积压", async () => {
  const rig = createRig();
  await rig.dispatch(makePrivateMsg(1, "你好呀"));
  assert.equal(rig.submitted.length, 1);
  assert.match(rig.submitted[0]!.content, /你好呀/);
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), false);
});

test("忙时攒批、零机械忙碌语、解除阻塞一次性合并为 1 轮", async () => {
  let busy = true;
  const rig = createRig({ conversationBusy: () => busy });

  await rig.dispatch(makePrivateMsg(1, "第1条"));
  await rig.dispatch(makePrivateMsg(2, "第2条", { mentionsBot: true }));
  await rig.dispatch(makePrivateMsg(3, "第3条", { replyIds: ["888"] }));
  await rig.dispatch(makePrivateMsg(4, "第4条"));

  assert.equal(rig.submitted.length, 0);
  assert.equal(rig.busyReplies.length, 0, "私聊忙态不再回机械忙碌语");
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), true);

  busy = false;
  const flushed = await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT);
  assert.equal(flushed, true);
  assert.equal(rig.submitted.length, 1);
  const round = rig.submitted[0]!;
  assert.ok(round.content.indexOf("第1条") < round.content.indexOf("第2条"));
  assert.ok(round.content.indexOf("第2条") < round.content.indexOf("第3条"));
  assert.ok(round.content.indexOf("第3条") < round.content.indexOf("第4条"));
  assert.equal(round.trigger.messageId, "4");
  assert.equal(round.reply, true);
  assert.equal(round.memory?.inbound.text, "第1条\n第2条\n第3条\n第4条");
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), false);
});

test("异步准备期拦截并发 + 零间隙锁接力给 submitRound（notifyIdle 不死锁）", async () => {
  const recallGate = makeDeferred<string | undefined>();
  const roundGate = makeDeferred<"done">();
  let busy = false;
  let callIndex = 0;
  let sawPreparingFalseWhileRoundRunning = false;
  let nestedFlushResult = false;
  const rig = createRig({
    conversationBusy: () => busy,
    recallMemoryHint: () => (callIndex++ === 0 ? recallGate.promise : Promise.resolve(undefined)),
    submitRound: async () => {
      const idx = callIndex;
      if (idx === 1) {
        busy = true;
        await roundGate.promise;
        busy = false;
        // 模拟 submitRound finally 调 notifyIdle -> flushPrivateBacklog
        nestedFlushResult = await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT);
      }
      return "done";
    },
  });

  const p1 = rig.dispatch(makePrivateMsg(1, "首条"));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rig.pipeline.isPrivatePreparing(PRIVATE_CHAT), true);

  // 第 2 条在准备期到达：必须被同步 preparing 锁拦入 backlog，不并发提交
  await rig.dispatch(makePrivateMsg(2, "准备期追发"));
  assert.equal(rig.submitted.length, 0);
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), true);

  // 放行准备期 → submitRound 同步递增忙态后，preparing 必须已在同一同步 tick 释放
  recallGate.resolve(undefined);
  await new Promise((r) => setTimeout(r, 15));
  sawPreparingFalseWhileRoundRunning = !rig.pipeline.isPrivatePreparing(PRIVATE_CHAT);
  assert.equal(sawPreparingFalseWhileRoundRunning, true, "进入 submitRound 后 preparing 必须已同步释放");

  roundGate.resolve("done");
  await p1;

  assert.equal(nestedFlushResult, true, "轮末 notifyIdle 必须成功消费准备期积压");
  assert.equal(rig.submitted.length, 2);
  assert.match(rig.submitted[1]!.content, /准备期追发/);
});

test("合并轮期间继续狂打进入下一批；准备期抛错不泄漏 preparing 并自动微任务恢复", async () => {
  // Part A: 合并轮期间继续连发
  let busy = true;
  const rig = createRig({ conversationBusy: () => busy });
  await rig.dispatch(makePrivateMsg(1, "波1-a"));
  await rig.dispatch(makePrivateMsg(2, "波1-b"));

  busy = false;
  const round1 = rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT);
  assert.equal(await round1, true);
  assert.equal(rig.submitted.length, 1);

  busy = true;
  await rig.dispatch(makePrivateMsg(3, "波2-a"));
  await rig.dispatch(makePrivateMsg(4, "波2-b"));
  busy = false;
  assert.equal(await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT), true);
  assert.equal(rig.submitted.length, 2);
  assert.match(rig.submitted[1]!.content, /波2-a[\s\S]*波2-b/);

  // Part B: 准备期抛错释放锁并自动唤醒后续消息
  const failGate = makeDeferred<string | undefined>();
  let attempt = 0;
  const errRig = createRig({
    recallMemoryHint: () => {
      attempt += 1;
      if (attempt === 1) return failGate.promise;
      return Promise.resolve(undefined);
    },
  });
  const failing = errRig.dispatch(makePrivateMsg(10, "坏消息"));
  await new Promise((r) => setTimeout(r, 10));
  await errRig.dispatch(makePrivateMsg(11, "好消息"));
  failGate.reject(new Error("boom"));
  await assert.rejects(failing, /boom/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(errRig.pipeline.isPrivatePreparing(PRIVATE_CHAT), false);
  assert.equal(errRig.submitted.length, 1);
  assert.match(errRig.submitted[0]!.content, /好消息/);
});

test("多图 + bypass + 秒撤回：剔除撤回项后仅保留有效图片编号与合并 bypass", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-coalesce-media-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const inboundDir = join(mediaRoot, "inbound");
  mkdirSync(inboundDir, { recursive: true });
  writeFileSync(join(inboundDir, "a.png"), PNG_1X1);
  writeFileSync(join(inboundDir, "b.png"), PNG_1X1);

  let busy = true;
  const rig = createRig({
    mediaRoot,
    inlineVision: true,
    conversationBusy: () => busy,
  });

  await rig.dispatch(
    makePrivateMsg(1, "[图片 inbound/a.png] pos: smile", {
      messageId: "101",
      userId: MASTER_QQ,
      images: [{ ref: "inbound/a.png" }],
    }),
  );
  await rig.dispatch(
    makePrivateMsg(2, "撤回消息 [图片 inbound/b.png] pos: bad", {
      messageId: "102",
      userId: MASTER_QQ,
      images: [{ ref: "inbound/b.png" }],
    }),
  );
  await rig.dispatch(
    makePrivateMsg(3, "补充 neg: blurry", {
      messageId: "103",
      userId: MASTER_QQ,
    }),
  );

  // 撤回第 2 条
  assert.equal(rig.pipeline.scrubPrivateBacklog(PRIVATE_CHAT, "102"), true);

  busy = false;
  assert.equal(await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT), true);
  assert.equal(rig.submitted.length, 1);
  const round = rig.submitted[0]!;
  assert.deepEqual(round.mediaRefs, ["inbound/a.png"]);
  assert.match(round.content, /（图片1，见末尾附图）/);
  assert.equal(round.content.includes("（图片2"), false, "被撤回的图片不得占用编号");
  assert.equal(round.content.includes("撤回消息"), false);
  assert.equal(round.content.includes("inbound/b.png"), false);
  assert.deepEqual(round.bypass, { pos: "smile", neg: "blurry" });
});

test("/new 与 /切换人格 即使未传外层回调也无条件清空该会话旧 backlog", async () => {
  // /new
  let busy = true;
  const rig = createRig({ conversationBusy: () => busy });
  await rig.dispatch(makePrivateMsg(1, "旧话1"));
  await rig.dispatch(makePrivateMsg(2, "旧话2"));
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), true);

  busy = false;
  await rig.dispatch(makePrivateMsg(3, "/new"));
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), false);
  assert.equal(await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT), false);

  // /切换人格（主人私聊）
  const masterChat = `qq:private:${MASTER_QQ}`;
  let mBusy = true;
  const masterRig = createRig({
    conversationBusy: () => mBusy,
    conversationFor: async () => ({ id: "conv-private-1" as Conversation["id"] } as unknown as Conversation),
  });
  await masterRig.dispatch(makePrivateMsg(10, "旧人格话", { chatKey: masterChat, userId: MASTER_QQ }));
  assert.equal(masterRig.pipeline.hasPrivateBacklogPending(), true);
  mBusy = false;
  await masterRig.dispatch(makePrivateMsg(11, "/切换人格 猫娘", { chatKey: masterChat, userId: MASTER_QQ }));
  assert.equal(masterRig.pipeline.hasPrivateBacklogPending(), false);
});

test("replay-control /idle 纳入 hasPrivateBacklogPending 判定", async (t) => {
  let pending = true;
  const server = await startReplayControlServer({
    port: 0,
    token: "tok-test",
    deps: {
      engageNext: {
        flushNow: async () => "flushed",
        pendingShardIds: () => [],
        hasPendingWork: () => false,
      },
      hasDebouncerPending: () => false,
      hasPrivateBacklogPending: () => pending,
      isConversationBusy: () => false,
      conversations: () => [],
      asyncJobsIdle: () => true,
      pendingAsyncJobs: () => 0,
      hasPendingOutbox: async () => false,
      usageSnapshotOf: async () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 }),
      lastRoundOutcomeOf: () => undefined,
      drainLoop: async () => {},
    },
  });
  t.after(() => server.close());

  const getIdle = async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/idle`, {
      headers: { Authorization: "Bearer tok-test" },
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { idle: boolean; privateBacklogPending?: boolean };
  };

  const first = await getIdle();
  assert.equal(first.idle, false);
  assert.equal(first.privateBacklogPending, true);

  pending = false;
  const second = await getIdle();
  assert.equal(second.idle, true);
  assert.equal(second.privateBacklogPending, false);
});

test("runtime notifyIdle 优先消费私聊积压，无积压才放行 asyncJobs.notifyIdle", () => {
  const runtimeSrc = readFileSync(new URL("../src/app/runtime.ts", import.meta.url), "utf8");
  assert.match(runtimeSrc, /inbound\.flushPrivateBacklog\(chatKey\)\.then\(\(flushed\) => \{\s*if \(flushed\) return;\s*return asyncJobsModule\.notifyIdle\(chatKey\);/);
  assert.match(runtimeSrc, /isChatConversationBusy/);
  assert.match(runtimeSrc, /hasPrivateBacklogPending: \(\) => inbound\.hasPrivateBacklogPending\(\)/);
  assert.match(runtimeSrc, /inbound\.scrubPrivateBacklog\(chatKey, messageId\)/);
  assert.match(runtimeSrc, /inbound\.clearPrivateBacklog\(\)/);
});

test("compactWithGuard 在异常退出时仍经 finally 触发 notifyIdle（不挂死积压）", () => {
  const roundsSrc = readFileSync(new URL("../src/app/rounds.ts", import.meta.url), "utf8");
  const start = roundsSrc.indexOf("async function compactWithGuard");
  const end = roundsSrc.indexOf("async function flushBurst", start);
  const body = roundsSrc.slice(start, end);
  assert.match(body, /try\s*\{\s*return await compactQueue\.enqueue/);
  assert.match(body, /finally\s*\{\s*[\s\S]*?if \(notifyIdle !== undefined && !isConversationBusy\(conv\.id\)\) notifyIdle\(chatKey\);/);
});

test("flushPrivateBacklog：take 之前 conversationFor 持续 reject 时不自旋、不饿死事件循环，恢复后可继续消费", async () => {
  let busy = true;
  let shouldReject = false;
  let convCalls = 0;
  const rig = createRig({
    conversationBusy: () => busy,
    conversationFor: async () => {
      convCalls += 1;
      if (shouldReject) {
        // 防测试进程被旧版无限微任务自旋卡死：超过 5 次主动退出故障态以暴露多调缺陷
        if (convCalls < 5) throw new Error("SessionFailed: storage unavailable");
        shouldReject = false;
      }
      return { id: "conv-private-1" as Conversation["id"] } as unknown as Conversation;
    },
  });

  await rig.dispatch(makePrivateMsg(1, "攒批消息1"));
  await rig.dispatch(makePrivateMsg(2, "攒批消息2"));
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), true);

  busy = false;
  shouldReject = true;
  convCalls = 0;

  let timerFired = false;
  const timerDone = new Promise<void>((resolve) => {
    setTimeout(() => {
      timerFired = true;
      resolve();
    }, 10);
  });

  const ok = await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT);
  await timerDone;

  assert.equal(ok, false);
  assert.equal(timerFired, true, "事件循环定时器必须正常触发，不得被微任务自旋饿死");
  assert.equal(convCalls, 1, "take 之前 conversationFor 失败不得触发无退避自旋重试");
  assert.equal(rig.pipeline.hasPrivateBacklogPending(), true, "未 take 的积压消息应保留，待恢复后再消费");

  // 故障恢复后，下一次 flush 可正常合并消费这 2 条积压
  shouldReject = false;
  const recovered = await rig.pipeline.flushPrivateBacklog(PRIVATE_CHAT);
  assert.equal(recovered, true);
  assert.equal(rig.submitted.length, 1);
  assert.match(rig.submitted[0]!.content, /攒批消息1/);
  assert.match(rig.submitted[0]!.content, /攒批消息2/);
});
