import test from "node:test";
import assert from "node:assert/strict";
import { createInboundPipeline, createMessageCtx } from "../src/inbound/pipeline.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import { mergeBurstPayload } from "../src/channel/debounce.ts";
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
    hasNewsFreeze: () => false,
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

/** 可运行的入站流水线 rig：授权来源放行、主人 10001、群 100000 在白名单；bypassGroups 与 shard 收集器可配。 */
function makeRig(opts: { bypassGroups?: string[] } = {}) {
  const shards: EngageShardItem[] = [];
  const pipeline = createInboundPipeline({
    getFish: () => ({
      prompts: { messages: { bypass_placeholder: "（直通）" } },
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
    hasNewsFreeze: () => false,
    collectShard: (_chatKey: string, item: EngageShardItem) => {
      shards.push(item);
      return true;
    },
    inlineVisionOn: () => false,
    submitRound: async () => "done",
    onFlushBurst: async () => {},
  });
  return { pipeline, shards };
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

test("群聊 burst 路径：@ 消息的 pos 与 neg 同时进 debounce 载荷，被拦 follow-up 并入窗口后整组合并、不丢 neg", async () => {
  const { pipeline } = makeRig({ bypassGroups: ["100000"] });

  // @ 消息：gate 判 mentioned → 进 10 秒窗口，载荷带 pos
  const first = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", mentionsBot: true, text: "画一只猫 pos: cat" }));
  await runChain(first, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage, pipeline.groupWindowStage]);
  const pending = pipeline.debouncer.pending(GROUP, "20002");
  assert.ok(pending, "@ 消息应进入 debounce 窗口");
  assert.deepEqual(pending.messages.at(-1)?.payload, { pos: "cat" });
  assert.ok(!String(pending.messages.at(-1)?.text).includes("pos:"), "窗口内模型可见文本不含直通段");

  // 同发送者的被拦 follow-up（引用合集 → next_pending）并进已有窗口：载荷带 neg
  const followUp = createMessageCtx(fakeMsg({ chatKey: GROUP, groupId: "100000", userId: "20002", repliedForward: true, text: "补一句 neg: blurry" }));
  await runChain(followUp, [pipeline.normalizeInbound, pipeline.commandsStage, pipeline.gateStage]);
  assert.equal(followUp.decision?.enter, false);
  assert.deepEqual(pipeline.debouncer.pending(GROUP, "20002")?.messages.at(-1)?.payload, { neg: "blurry" });
  // 整组合并：pos 与 neg 都在
  assert.deepEqual(mergeBurstPayload(pipeline.debouncer.pending(GROUP, "20002")!.messages), { pos: "cat", neg: "blurry" });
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
