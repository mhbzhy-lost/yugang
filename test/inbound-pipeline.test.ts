import test from "node:test";
import assert from "node:assert/strict";
import { createInboundPipeline, createMessageCtx } from "../src/inbound/pipeline.ts";
import type { ChannelMessage } from "../src/channel/types.ts";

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
