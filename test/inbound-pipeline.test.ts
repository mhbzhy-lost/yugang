import test from "node:test";
import assert from "node:assert/strict";
import { createInboundPipeline, createMessageCtx } from "../src/inbound/pipeline.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import { createDebouncer, DEBOUNCE_WINDOW_MS, mergeBurstPayload, type PendingBurst } from "../src/channel/debounce.ts";
import type { EngageShardItem } from "../src/channel/engage-next.ts";
import { parseDrawDirectCommand } from "../src/commands/draw.ts";

function fakeMsg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: "qq:group:999999",
    platform: "qq",
    userId: "12345",
    groupId: "999999",
    nickname: "路人",
    text: "hello",
    mentionsBot: false,
    ...overrides,
  };
}

test("createInboundPipeline 零加载期副作用，normalizeInbound 拦截未授权来源且 commandsStage 懒初始化", async () => {
  let fishReadCount = 0;
  let flushCalled = false;
  const pipeline = createInboundPipeline({
    getFish: () => {
      fishReadCount += 1;
      throw new Error("should not access fish on construct or unauthorized drop");
    },
    ctx: {} as never,
    masters: { qq: "10001" },
    groupsByPlatform: { qq: ["100000"] },
    bypassGroups: [],
    drawGroups: [],
    homeDir: "/tmp/yugang-inbound-test",
    mediaRoot: "/tmp/yugang-inbound-media",
    registry: { onMessage: () => {} } as never,
    isAuthorizedChatSource: () => false,
    rawMemoryText: new WeakMap(),
    memoryTextOf: (t) => t,
    recent: new Map(),
    recentCap: () => 30,
    rememberBySender: () => {},
    scrubRecentMessage: () => {},
    nameToQq: new Map(),
    chatlog: { append: () => {} },
    fishConfig: () => ({ config: { drawEnabled: true, drawBackend: "default" } } as never),
    drawRemoteAbort: new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    chatKeyFor: () => undefined,
    mappingKeys: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" as const }),
    conversationFor: async () => { throw new Error("unused"); },
    conversationBusy: () => false,
    sendBusyReplies: async () => {},
    compactWithGuard: async () => { throw new Error("unused"); },
    drainLoop: async () => {},
    collectShard: () => false,
    inlineVisionOn: () => false,
    submitRound: async () => "done",
    onFlushBurst: async () => { flushCalled = true; },
  });

  assert.equal(fishReadCount, 0, "构造时不得读取 fish（避免 TDZ）");
  assert.equal(flushCalled, false);

  // 未授权来源应直接返回，不触发 next() 也不读 fish
  let nextCalled = false;
  await pipeline.normalizeInbound(createMessageCtx(fakeMsg()), async () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(fishReadCount, 0);
});

// ─── pos: / neg: 直通段：入站剥离、/draw-direct 防碰撞、burst / shard 透传 ───

const GROUP = "qq:group:100000";
const MASTER = "10001";

/** 可运行的入站流水线 rig：授权来源放行、主人 10001、群 100000 在白名单；bypassGroups、shard 收集器与文案表可配。 */
function makeRig(opts: { bypassGroups?: string[]; messages?: Record<string, string> } = {}) {
  const shards: EngageShardItem[] = [];
  const flushed: PendingBurst[] = [];
  const pipeline = createInboundPipeline({
    getFish: () => ({
      prompts: { messages: { bypass_placeholder: "（直通）", ...(opts.messages ?? {}) } },
      enqueue: async () => {},
      drainLoop: async () => {},
    }) as never,
    ctx: {} as never,
    masters: { qq: MASTER },
    groupsByPlatform: { qq: ["100000"] },
    bypassGroups: opts.bypassGroups ?? [],
    drawGroups: [],
    homeDir: "/tmp/yugang-inbound-test",
    mediaRoot: "/tmp/yugang-inbound-media",
    registry: { onMessage: () => {} } as never,
    isAuthorizedChatSource: () => true,
    rawMemoryText: new WeakMap(),
    memoryTextOf: (t) => t,
    recent: new Map(),
    recentCap: () => 30,
    rememberBySender: () => {},
    scrubRecentMessage: () => {},
    nameToQq: new Map(),
    chatlog: { append: () => {} },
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
    collectShard: (_chatKey: string, item: EngageShardItem) => {
      shards.push(item);
      return true;
    },
    inlineVisionOn: () => false,
    submitRound: async () => "done",
    onFlushBurst: async (burst) => {
      flushed.push(burst);
    },
  });
  return { pipeline, shards, flushed };
}

/** 依次跑中间件链（与 app.use 的 dispatch 语义一致）。 */
async function runChain(mctx: ReturnType<typeof createMessageCtx>, stages: Array<(mctx: typeof mctx, next: () => Promise<void>) => Promise<void>>): Promise<void> {
  const step = async (index: number): Promise<void> => {
    const stage = stages[index];
    if (!stage) return;
    await stage(mctx, () => step(index + 1));
  };
  await step(0);
}

test("normalizeInbound：普通群聊的 pos: / neg: 直通段剥离成占位 + 载荷；旧语法 bypass: / pbypass: / nbypass: 不再剥离", async () => {
  const { pipeline } = makeRig({ bypassGroups: ["100000"] });

  // 名单群成员：pos 与 neg 同时剥离，进模型的 text 只剩原话
  const mctx = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: "帮我画一只猫 pos: 1girl, cat neg: blurry" }));
  await pipeline.normalizeInbound(mctx, async () => {});
  assert.equal(mctx.msg.text, "帮我画一只猫");
  assert.deepEqual(mctx.bypass, { clean: "帮我画一只猫", pos: "1girl, cat", neg: "blurry" });

  // 只有 neg、无 pos：clean 为空时替换成 bypass_placeholder 占位
  const negOnly = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: "neg：blurry, lowres" }));
  await pipeline.normalizeInbound(negOnly, async () => {});
  assert.equal(negOnly.msg.text, "（直通）");
  assert.deepEqual(negOnly.bypass, { clean: "", neg: "blurry, lowres" });

  // 旧语法彻底下线：不再被识别为直通段，原文原样保留
  for (const legacy of ["帮我画一只猫 bypass: 1girl", "帮我画一只猫 pbypass: 1girl", "帮我画一只猫 nbypass: blurry"]) {
    const old = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: legacy }));
    await pipeline.normalizeInbound(old, async () => {});
    assert.equal(old.bypass, null, `${legacy} 不应再被识别`);
    assert.equal(old.msg.text, legacy);
  }

  // 非主人且群不在 BYPASS_GROUPS：不剥离（权限闸不变）
  const { pipeline: closed } = makeRig();
  const denied = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: "帮我画一只猫 pos: 1girl" }));
  await closed.normalizeInbound(denied, async () => {});
  assert.equal(denied.bypass, null);
  assert.equal(denied.msg.text, "帮我画一只猫 pos: 1girl");
});

test("normalizeInbound：主人的 /draw-direct pos: ... neg: ... 不提前剥离，parseDrawDirectCommand 完整拿到 pos 与 neg", async () => {
  const { pipeline } = makeRig({ bypassGroups: ["100000"] });
  const raw = "/draw-direct pos: 1girl, standing outdoors neg: blurry, lowres";

  // 主人：命令体自带的 pos: / neg: 原样保留给 commandsStage 的 /draw-direct 解析器
  const master = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: MASTER, text: raw }));
  await pipeline.normalizeInbound(master, async () => {});
  assert.equal(master.bypass, null, "/draw-direct 命令不做全局直通段剥离");
  assert.equal(master.msg.text, raw);
  const command = parseDrawDirectCommand(master.msg.text);
  assert.equal(command?.kind, "draw-direct");
  assert.equal(command?.kind === "draw-direct" ? command.pos : "", "1girl, standing outdoors");
  assert.equal(command?.kind === "draw-direct" ? command.neg : undefined, "blurry, lowres");

  // 私聊主人同样跳过（与群聊一致）
  const dm = createMessageCtx(fakeMsg({ chatKey: "qq:private:" + MASTER, groupId: undefined, userId: MASTER, text: raw }));
  await pipeline.normalizeInbound(dm, async () => {});
  assert.equal(dm.bypass, null);
  assert.equal(parseDrawDirectCommand(dm.msg.text)?.kind, "draw-direct");

  // 非主人（名单群成员）发 /draw-direct：命令层不受理，照常剥离，直通词不进模型
  const stranger = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: raw }));
  await pipeline.normalizeInbound(stranger, async () => {});
  assert.deepEqual(stranger.bypass, { clean: "/draw-direct", pos: "1girl, standing outdoors", neg: "blurry, lowres" });
  assert.equal(stranger.msg.text, "/draw-direct");
  assert.equal(parseDrawDirectCommand(stranger.msg.text)?.kind, "usage");

  // /draw 不是 /draw-direct：它的 pos: / neg: 仍是全局直通段，照常剥离
  const draw = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: MASTER, text: "/draw 一只猫 pos: 1girl neg: blurry" }));
  await pipeline.normalizeInbound(draw, async () => {});
  assert.deepEqual(draw.bypass, { clean: "/draw 一只猫", pos: "1girl", neg: "blurry" });
  assert.equal(draw.msg.text, "/draw 一只猫");
});

test("群聊 burst 路径：@ 消息进入 15 秒静默窗口，同发送者后续发言（含 free_pass 与被拦 follow-up）并入整组、不丢上下文与载荷", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pipeline, shards, flushed } = makeRig({ bypassGroups: ["100000"] });
  assert.equal(DEBOUNCE_WINDOW_MS, 15_000);

  try {
    // 1. 先 @ 鱼：gate 判 mentioned → 进 15 秒窗口，不立刻 flush
    const first = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", mentionsBot: true, text: "画一只猫 pos: cat" }));
    await runChain(first, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage, pipeline.groupWindowStage]);
    assert.equal(flushed.length, 0, "@ 消息应等待 15 秒静默窗口，不立刻 flush");
    const pending = pipeline.debouncer.pending(GROUP, "20002");
    assert.ok(pending, "@ 消息应进入 debounce 窗口");
    assert.deepEqual(pending.messages.at(-1)?.payload, { pos: "cat" });
    assert.ok(!String(pending.messages.at(-1)?.text).includes("pos:"), "窗口内模型可见文本不含直通段");

    // 2. 10 秒后同发送者补一句不带 @ 的正常消息（free_pass）：必须并入已有窗口、重置 15 秒计时，不进 shard
    t.mock.timers.tick(10_000);
    assert.equal(flushed.length, 0, "未满 15 秒不应提前 flush");
    const followFree = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", mentionsBot: false, text: "要银发蓝瞳的" }));
    await runChain(followFree, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage, pipeline.groupWindowStage]);
    assert.equal(shards.length, 0, "已有 @ 窗口时，同发送者的后续 free_pass 消息不得掉进 shard");
    assert.equal(pipeline.debouncer.pending(GROUP, "20002")?.messages.length, 2);

    // 3. 10 秒后再补一条被拦 follow-up（引用合集 → next_pending）：同样并入窗口、保留 neg 且重置计时
    t.mock.timers.tick(10_000);
    assert.equal(flushed.length, 0, "后续消息应重置 15 秒静默计时");
    const followBlocked = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", repliedForward: true, text: "补一句 neg: blurry" }));
    await runChain(followBlocked, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage]);
    assert.equal(followBlocked.decision?.enter, false);
    assert.equal(pipeline.debouncer.pending(GROUP, "20002")?.messages.length, 3);
    assert.deepEqual(mergeBurstPayload(pipeline.debouncer.pending(GROUP, "20002")!.messages), { pos: "cat", neg: "blurry" });

    // 4. 再过 14.9 秒仍不 flush，满 15 秒后整组一次性提交且 mustAnswer=true
    t.mock.timers.tick(14_999);
    assert.equal(flushed.length, 0);
    t.mock.timers.tick(1);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.mustAnswer, true);
    assert.equal(flushed[0]!.messages.length, 3);
    assert.deepEqual(mergeBurstPayload(flushed[0]!.messages), { pos: "cat", neg: "blurry" });
  } finally {
    pipeline.debouncer.dropAll();
  }

  // createDebouncer(windowMs: 0)：显式设 0 时不注册定时器，直接同步触发 onFlush
  let timerCount = 0;
  const immediate: PendingBurst[] = [];
  const d = createDebouncer({
    windowMs: 0,
    setTimer: () => {
      timerCount += 1;
      return timerCount as unknown as ReturnType<typeof setTimeout>;
    },
    onFlush: (burst) => {
      immediate.push(burst);
    },
  });
  d.push({ msg: fakeMsg({ chatKey: GROUP, userId: "20002", mentionsBot: true, text: "立刻答" }), text: "立刻答" });
  assert.equal(timerCount, 0, "windowMs=0 不应注册定时器");
  assert.equal(d.size(), 0, "windowMs=0 flush 后不留 pending");
  assert.equal(immediate.length, 1);
});

test("群聊 shard 路径：free_pass 分片的 payload 同时带 pos 与 neg，分片文本不含直通段", async () => {
  const { pipeline, shards } = makeRig({ bypassGroups: ["100000"] });
  const mctx = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", text: "画一只猫 pos: cat neg: blurry" }));
  await runChain(mctx, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage, pipeline.groupWindowStage]);
  assert.equal(mctx.decision?.reason, "free_pass");
  assert.equal(shards.length, 1);
  assert.deepEqual(shards[0]?.payload, { pos: "cat", neg: "blurry" });
  assert.equal(shards[0]?.text, "画一只猫");
  assert.ok(!String(shards[0]?.text).includes("pos:") && !String(shards[0]?.text).includes("neg:"));
});

test("normalizeInbound：分享卡片渲染用函数替换，title / desc / url 含 $& / $` / $' / $$ 时原样进入正文，不触发替换模式污染", async () => {
  const { pipeline } = makeRig({ messages: { card_link: "[链接：{{title}}｜{{desc}}｜{{url}}]" } });
  const rendered = "[链接：标题$&$`$'$1$<｜描述$'｜https://e.test/a?b=$&]";
  const mctx = createMessageCtx(
    fakeMsg({
      chatKey: GROUP,
      groupId: "100000",
      userId: "20002",
      text: "看看这个 [卡片#0]",
      cards: [{ title: "标题$&$`$'$1$<", desc: "描述$'", url: "https://e.test/a?b=$&" }],
      quoted: { id: "9001", nickname: "甲", userId: "20003", text: "原话 [卡片#0]", images: [] },
    }),
  );
  await pipeline.normalizeInbound(mctx, async () => {});
  // String.replace(str, str) 会把渲染结果里的 $& / $` / $' / $n 当替换模式展开（外部 title 可借此注入正文前后缀）；
  // 改成函数替换后必须逐字原样
  assert.equal(mctx.msg.text, `看看这个 ${rendered}`);
  assert.equal(mctx.msg.quoted?.text, `原话 ${rendered}`, "引用原文里的占位同样逐字替换");
  assert.equal(mctx.rawMemoryText, undefined);
});
