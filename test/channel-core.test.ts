/**
 * 平台无关核心契约（Task 1）：三段式地址模型、主人映射、真超集消息类型与适配器注册表。
 *
 * 这些契约是 QQ / 微信平等适配的地基：地址解析必须 fail closed（非法键返回 undefined 而不是
 * 产出 NaN），主人判定必须按平台隔离（QQ 主人号不能冒充微信私聊主人），注册表必须保证
 * 单平台启动失败不拖垮另一平台、逆序停机、带人格后缀的键照常路由。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  baseChatKey,
  formatChatKey,
  formatSubjectId,
  hasAnyMaster,
  isGroupChatKey,
  isMasterPrivateChat,
  isMasterUser,
  isPrivateChatKey,
  normalizeMasters,
  parseChatAddress,
  type ChatKind,
  type PlatformId,
} from "../src/channel/address.ts";
import {
  createSendFailure,
  orderByArrival,
  type AdapterCapabilities,
  type ChannelMessage,
} from "../src/channel/types.ts";
import type { ChannelAdapter } from "../src/channel/adapter.ts";
import { AdapterRegistry } from "../src/channel/registry.ts";

const CAPABILITIES: AdapterCapabilities = {
  groupChat: true,
  privateChat: true,
  react: true,
  quote: true,
  mention: true,
  image: true,
  voice: true,
  video: false,
  groupMembers: true,
  poke: true,
  forward: true,
};

function channelMessage(platform: PlatformId, kind: ChatKind, id: string, text = "hi"): ChannelMessage {
  return {
    chatKey: formatChatKey(platform, kind, id),
    platform,
    kind,
    userId: id,
    nickname: `nick_${id}`,
    text,
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
  };
}

/** 可编程的 mock 适配器：记录生命周期调用顺序，并提供测试侧的事件注入句柄。 */
function mockAdapter(platform: PlatformId, log: string[], options: { startFail?: boolean } = {}) {
  const messages = new Set<(msg: ChannelMessage) => void>();
  const sents = new Set<(chatKey: string) => void>();
  const pokes = new Set<(event: { chatKey: string; userId: string; targetId: string }) => void>();
  const adapter: ChannelAdapter = {
    platform,
    capabilities: CAPABILITIES,
    selfId: `${platform}_self`,
    isConnected: () => true,
    async start() {
      log.push(`start:${platform}`);
      if (options.startFail) throw new Error(`${platform} down`);
    },
    async stop() {
      log.push(`stop:${platform}`);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => {
        messages.delete(handler);
      };
    },
    onSent(handler) {
      sents.add(handler);
      return () => {
        sents.delete(handler);
      };
    },
    onPoke(handler) {
      pokes.add(handler);
      return () => {
        pokes.delete(handler);
      };
    },
    async sendText() {
      return [];
    },
    async sendImage() {
      return undefined;
    },
  };
  return {
    adapter,
    pushMessage: (msg: ChannelMessage) => {
      for (const handler of messages) handler(msg);
    },
    pushSent: (chatKey: string) => {
      for (const handler of sents) handler(chatKey);
    },
    pushPoke: (event: { chatKey: string; userId: string; targetId: string }) => {
      for (const handler of pokes) handler(event);
    },
  };
}

test("parseChatAddress：三段式地址（含人格后缀）正确解析", () => {
  assert.deepEqual(parseChatAddress("qq:group:123456"), { platform: "qq", kind: "group", id: "123456", chatKey: "qq:group:123456" });
  assert.deepEqual(parseChatAddress("qq:group:123456#鲸鱼娘"), { platform: "qq", kind: "group", id: "123456", chatKey: "qq:group:123456" });
  assert.deepEqual(parseChatAddress("wechat:private:wxid_abc_01#爱莉希雅"), {
    platform: "wechat",
    kind: "private",
    id: "wxid_abc_01",
    chatKey: "wechat:private:wxid_abc_01",
  });
  assert.deepEqual(parseChatAddress("wechat:group:123@chatroom"), { platform: "wechat", kind: "group", id: "123@chatroom", chatKey: "wechat:group:123@chatroom" });
  assert.equal(baseChatKey("qq:group:123456#鲸鱼娘"), "qq:group:123456");
  assert.equal(baseChatKey("qq:group:123456"), "qq:group:123456");
  assert.equal(formatChatKey("qq", "group", "123456"), "qq:group:123456");
  assert.equal(formatChatKey("wechat", "private", "wxid_abc_01"), "wechat:private:wxid_abc_01");
});

test("parseChatAddress：id 含 # / :、未知平台、段数不对一律 undefined（fail closed）", () => {
  assert.equal(parseChatAddress("wechat:private:a#b#c"), undefined);
  assert.equal(parseChatAddress("wechat:private:a:b"), undefined);
  assert.equal(parseChatAddress("worker:news"), undefined);
  assert.equal(parseChatAddress("invalid"), undefined);
  assert.equal(parseChatAddress("qq:group:"), undefined);
  assert.equal(parseChatAddress("telegram:group:123"), undefined);
  assert.equal(parseChatAddress("qq:channel:123"), undefined);
});

test("isGroupChatKey / isPrivateChatKey：先剥人格后缀再判类型", () => {
  assert.equal(isGroupChatKey("qq:group:123#鲸鱼娘"), true);
  assert.equal(isGroupChatKey("wechat:group:123@chatroom"), true);
  assert.equal(isGroupChatKey("qq:private:10001"), false);
  assert.equal(isPrivateChatKey("qq:private:10001#默认"), true);
  assert.equal(isPrivateChatKey("wechat:private:wxid_abc_01"), true);
  assert.equal(isPrivateChatKey("qq:group:123"), false);
  assert.equal(isPrivateChatKey("worker:news"), false);
  assert.equal(isGroupChatKey(""), false);
});

test("主人映射：兼容旧单字符串，按平台隔离，空串视作无主人", () => {
  assert.deepEqual(normalizeMasters("1001"), { qq: "1001" });
  assert.deepEqual(normalizeMasters(""), {});
  assert.deepEqual(normalizeMasters(undefined), {});
  assert.deepEqual(normalizeMasters({ qq: "1001", wechat: "wx_master" }), { qq: "1001", wechat: "wx_master" });
  assert.deepEqual(normalizeMasters({ qq: "", wechat: "wx_master" }), { wechat: "wx_master" });

  const masters = { qq: "1001", wechat: "wx_master" };
  assert.equal(isMasterPrivateChat(masters, "qq:private:1001#默认"), true);
  assert.equal(isMasterPrivateChat(masters, "wechat:private:1001"), false, "QQ 主人号发到微信私聊不算主人");
  assert.equal(isMasterPrivateChat(masters, "wechat:private:wx_master"), true);
  assert.equal(isMasterPrivateChat(masters, "qq:group:1001"), false, "群聊不是主人私聊");
  assert.equal(isMasterPrivateChat(masters, "qq:private:1002"), false);

  assert.equal(isMasterUser(masters, "qq", 1001), true, "数字 userId 与字符串主人号同源比较");
  assert.equal(isMasterUser(masters, "wechat", "1001"), false);
  assert.equal(isMasterUser("1001", "qq", "1001"), true, "旧单字符串等价于 QQ 主人");
  assert.equal(isMasterUser("1001", "wechat", "1001"), false);
  assert.equal(isMasterUser(undefined, "qq", "1001"), false);

  assert.equal(hasAnyMaster(undefined), false);
  assert.equal(hasAnyMaster(""), false);
  assert.equal(hasAnyMaster({}), false);
  assert.equal(hasAnyMaster({ wechat: "wx_master" }), true);
  assert.equal(hasAnyMaster("1001"), true);
});

test("formatSubjectId：记忆主体按平台派生", () => {
  assert.equal(formatSubjectId("qq", 10001), "qq:10001");
  assert.equal(formatSubjectId("wechat", "wx_u1"), "wechat:wx_u1");
});

test("orderByArrival：按 arrivalSeq 恢复收到顺序，缺 seq 的条目原地不动", () => {
  const items = [
    { id: "a", arrivalSeq: 3 },
    { id: "b" },
    { id: "c", arrivalSeq: 1 },
    { id: "d", arrivalSeq: 2 },
  ];
  // 有 seq 的三个槽位（下标 0/2/3）按 seq 升序回填为 c(1)/d(2)/a(3)，无 seq 的 b 留在下标 1
  assert.deepEqual(orderByArrival(items).map((item) => item.id), ["c", "b", "d", "a"]);
  assert.deepEqual(items.map((item) => item.id), ["a", "b", "c", "d"], "不改原数组");
  assert.deepEqual(orderByArrival([{ id: "x", at: 1 }]).map((item) => item.id), ["x"]);
  assert.deepEqual(orderByArrival([]), []);
});

test("createSendFailure：带 sentIds / notSent 的渠道发送错误", () => {
  const failure = createSendFailure("未连接", { notSent: true });
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "未连接");
  assert.equal(failure.notSent, true);
  assert.equal(failure.sentIds, undefined);
  const partial = createSendFailure("部分失败", { sentIds: ["1", "2"] });
  assert.deepEqual(partial.sentIds, ["1", "2"]);
  assert.equal(partial.notSent, undefined);
});

test("AdapterRegistry：重复注册同平台抛错，forChatKey 剥离人格后缀后路由", () => {
  const log: string[] = [];
  const qq = mockAdapter("qq", log);
  const wechat = mockAdapter("wechat", log);
  const registry = new AdapterRegistry();
  registry.register(qq.adapter);
  registry.register(wechat.adapter);
  assert.throws(() => registry.register(mockAdapter("qq", log).adapter), /qq/);

  assert.equal(registry.get("qq"), qq.adapter);
  assert.equal(registry.get("wechat"), wechat.adapter);
  assert.equal(registry.get("telegram" as PlatformId), undefined);
  assert.deepEqual(registry.list(), [qq.adapter, wechat.adapter]);
  assert.equal(registry.forChatKey("qq:group:123456#鲸鱼娘"), qq.adapter);
  assert.equal(registry.forChatKey("wechat:private:u1#默认"), wechat.adapter);
  assert.equal(registry.forChatKey("worker:news"), undefined);
  assert.equal(registry.forChatKey("qq:group:"), undefined);
});

test("AdapterRegistry：onMessage / onSent / onPoke 汇流双平台，退订后不再收到", () => {
  const log: string[] = [];
  const qq = mockAdapter("qq", log);
  const wechat = mockAdapter("wechat", log);
  const registry = new AdapterRegistry();
  const seen: string[] = [];
  const sent: string[] = [];
  const poked: string[] = [];
  const offMessage = registry.onMessage((msg) => {
    seen.push(msg.chatKey);
  });
  registry.onSent((chatKey) => {
    sent.push(chatKey);
  });
  registry.onPoke((event) => {
    poked.push(`${event.chatKey}:${event.userId}->${event.targetId}`);
  });
  // 先订阅后注册也要汇流（注册时把既有订阅者接上）
  registry.register(qq.adapter);
  registry.register(wechat.adapter);

  qq.pushMessage(channelMessage("qq", "group", "123"));
  wechat.pushMessage(channelMessage("wechat", "private", "u1"));
  qq.pushSent("qq:group:123");
  wechat.pushSent("wechat:private:u1");
  qq.pushPoke({ chatKey: "qq:group:123", userId: "10001", targetId: "999" });

  assert.deepEqual(seen, ["qq:group:123", "wechat:private:u1"]);
  assert.deepEqual(sent, ["qq:group:123", "wechat:private:u1"]);
  assert.deepEqual(poked, ["qq:group:123:10001->999"]);

  offMessage();
  qq.pushMessage(channelMessage("qq", "group", "123"));
  assert.deepEqual(seen, ["qq:group:123", "wechat:private:u1"], "退订后不再汇流");
});

test("AdapterRegistry：startAll 单平台失败不阻塞另一平台，stopAll 逆序停机", async () => {
  const log: string[] = [];
  const qq = mockAdapter("qq", log, { startFail: true });
  const wechat = mockAdapter("wechat", log);
  const registry = new AdapterRegistry();
  registry.register(qq.adapter);
  registry.register(wechat.adapter);

  await registry.startAll();
  assert.ok(log.includes("start:wechat"), "微信照常启动");
  assert.ok(log.includes("start:qq"));
  log.length = 0;

  await registry.stopAll();
  assert.deepEqual(log, ["stop:wechat", "stop:qq"], "按注册逆序停机");

  const empty = new AdapterRegistry();
  await empty.startAll();
  await empty.stopAll();
});
