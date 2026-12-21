/**
 * QQ（OneBot v11）下沉为平等 ChannelAdapter 并接入 AdapterRegistry（Task 4）。
 *
 * 契约：入站经 toChannelMessage 无损转成平台无关 ChannelMessage（id 统一 string）；出站按 chatKey
 * 路由到群 / 私聊发送，带人格后缀的键照常解析且绝不产出 NaN；发送失败抛 ChannelSendFailure
 * （部分成功带 sentIds、确定未送出带 notSent）；OneBot 客户端面由结构化窄接口 QqOneBotClient 声明，
 * 真实 OneBot 类在运行时按方法面逐项核对（编译期闭包有存量告警，见 tsconfig include 说明）。
 * 大图改发文件：sendImage 先 stat 体积，严格大于阈值（可注入）只走 sendFileGroup / sendFilePrivate，不发图片消息。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../src/channel/registry.ts";
import { formatChatKey } from "../src/channel/address.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { IncomingMessage, OneBotSendFailure } from "../src/qq/types.ts";
import {
  QQ_CAPABILITIES,
  QQ_IMAGE_AS_FILE_THRESHOLD_BYTES,
  createQqAdapter,
  toChannelMessage,
  type QqOneBotClient,
} from "../src/adapters/qq/index.ts";

type PokeHandler = (event: { groupId: number; userId: number }) => void | Promise<void>;

/** sendImage 要 stat 真实文件：临时目录里放一张小图（远低于阈值）。 */
const IMG_DIR = mkdtempSync(join(tmpdir(), "yg-qq-adapter-"));
const SMALL_IMAGE = join(IMG_DIR, "x.png");
writeFileSync(SMALL_IMAGE, Buffer.from("small-image"));
test.after(() => rmSync(IMG_DIR, { recursive: true, force: true }));

/** 可编程的 OneBot 窄客户端 mock：记录每次委托的参数，并在真实发送成功时逐条触发 onSent。 */
function mockOnebot(options: { connected?: boolean; partialFail?: boolean } = {}) {
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string, ...args: unknown[]): void => {
    (calls[name] ??= []).push(args);
  };
  const messages = new Set<(msg: IncomingMessage) => void>();
  const sent = new Set<(chatKey: string) => void>();
  const pokes = new Set<PokeHandler>();
  const client: QqOneBotClient = {
    selfId: 10001,
    isConnected: () => options.connected ?? true,
    onMessage(handler) {
      messages.add(handler);
      return () => {
        messages.delete(handler);
      };
    },
    onSent(handler) {
      sent.add(handler);
      return () => {
        sent.delete(handler);
      };
    },
    onPoke(handler) {
      pokes.add(handler);
      return () => {
        pokes.delete(handler);
      };
    },
    async connect() {
      record("connect");
    },
    close() {
      record("close");
    },
    async sendGroup(groupId, texts, sendOptions) {
      record("sendGroup", groupId, [...texts], sendOptions);
      if (options.partialFail && texts.length > 1) {
        const failure = new Error("发送中途失败") as OneBotSendFailure;
        failure.sentIds = [11];
        for (const handler of sent) handler(`qq:group:${groupId}`);
        throw failure;
      }
      return texts.map((text, index) => {
        for (const handler of sent) handler(`qq:group:${groupId}`);
        return `${100 + index}:${text}`;
      });
    },
    async sendPrivate(userId, texts) {
      record("sendPrivate", userId, [...texts]);
      for (const _ of texts) for (const handler of sent) handler(`qq:private:${userId}`);
    },
    async sendImageGroup(groupId, filePath, sendOptions) {
      record("sendImageGroup", groupId, filePath, sendOptions);
      for (const handler of sent) handler(`qq:group:${groupId}`);
      return 777;
    },
    async sendImagePrivate(userId, filePath) {
      record("sendImagePrivate", userId, filePath);
      for (const handler of sent) handler(`qq:private:${userId}`);
    },
    async sendFileGroup(groupId, filePath, name) {
      record("sendFileGroup", groupId, filePath, name);
      for (const handler of sent) handler(`qq:group:${groupId}`);
    },
    async sendFilePrivate(userId, filePath, name) {
      record("sendFilePrivate", userId, filePath, name);
      for (const handler of sent) handler(`qq:private:${userId}`);
    },
    async sendVoiceGroup(groupId, bytes) {
      record("sendVoiceGroup", groupId, bytes);
      for (const handler of sent) handler(`qq:group:${groupId}`);
    },
    async sendVoicePrivate(userId, bytes) {
      record("sendVoicePrivate", userId, bytes);
      for (const handler of sent) handler(`qq:private:${userId}`);
    },
    async react(messageId, emoji) {
      record("react", messageId, emoji);
    },
    async sendPoke(groupId, userId) {
      record("sendPoke", groupId, userId);
    },
    async groupInfo(groupId) {
      record("groupInfo", groupId);
      return { name: "鱼塘", count: 3, owner: "2000" };
    },
    async groupMembers(groupId, limit) {
      record("groupMembers", groupId, limit);
      return [{ nickname: "张三", userId: "2000" }];
    },
    async videoUrl(source, groupId, signal) {
      record("videoUrl", source, groupId, signal);
      return "https://example.invalid/v.mp4";
    },
  };
  return {
    client,
    calls,
    pushMessage: (msg: IncomingMessage) => {
      for (const handler of messages) handler(msg);
    },
    pushPoke: (event: { groupId: number; userId: number }) => {
      for (const handler of pokes) void handler(event);
    },
  };
}

function incoming(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    chatKey: "qq:group:42",
    groupId: 42,
    userId: 2000,
    nickname: "张三",
    text: "你好 [图片 inbound/a.png]",
    mentionsBot: true,
    mentions: [{ qq: "10001", name: "鱼", kind: "bot" }],
    arrivalSeq: 7,
    atOthers: ["2001"],
    atOtherNames: ["李四"],
    messageId: 4242,
    images: [{ ref: "inbound/a.png" }],
    videos: [{ ref: "qqvideo:abc", name: "v.mp4" }],
    videoSegments: [{ type: "video", data: { file: "v.mp4" } }],
    imageSegments: [{ type: "image", data: { file: "a.png" } }],
    replyIds: ["4241"],
    forwardIds: ["fwd-1"],
    forward: { id: "fwd-1", sourceMessageId: 4000, total: 1, children: [{ position: 1, messageId: 4001, userId: "2001", nickname: "李四", text: "子消息", images: [] }], truncated: false },
    quoted: { id: "4241", nickname: "李四", userId: "2001", text: "被引的", images: ["inbound/q.png"] },
    repliedForward: true,
    cards: [{ title: "哔哩哔哩", desc: "视频", url: "https://b23.tv/x" }],
    mediaOnly: "image",
    ...overrides,
  };
}

test("toChannelMessage：逐字段无损转换，userId / groupId / messageId 为 string，补 platform / kind", () => {
  const msg = incoming();
  const channel = toChannelMessage(msg);
  assert.equal(channel.platform, "qq");
  assert.equal(channel.kind, "group");
  assert.equal(channel.chatKey, "qq:group:42");
  assert.equal(channel.userId, "2000");
  assert.equal(channel.groupId, "42");
  assert.equal(channel.messageId, "4242");
  assert.equal(channel.nickname, "张三");
  assert.equal(channel.text, msg.text);
  assert.equal(channel.mentionsBot, true);
  assert.deepEqual(channel.mentions, msg.mentions);
  assert.equal(channel.arrivalSeq, 7);
  assert.deepEqual(channel.atOthers, ["2001"]);
  assert.deepEqual(channel.atOtherNames, ["李四"]);
  assert.deepEqual(channel.images, [{ ref: "inbound/a.png" }]);
  assert.deepEqual(channel.videos, msg.videos);
  assert.deepEqual(channel.videoSegments, msg.videoSegments);
  assert.deepEqual(channel.imageSegments, msg.imageSegments);
  assert.deepEqual(channel.replyIds, ["4241"]);
  assert.deepEqual(channel.forwardIds, ["fwd-1"]);
  assert.equal(channel.forward, msg.forward);
  assert.equal(channel.quoted, msg.quoted);
  assert.equal(channel.repliedForward, true);
  assert.deepEqual(channel.cards, msg.cards);
  assert.equal(channel.mediaOnly, "image");
  assert.equal(channel.voiceTranscript, undefined, "未转写时不带 voiceTranscript");
  assert.equal(toChannelMessage(incoming({ voiceTranscript: "晚上吃啥" })).voiceTranscript, "晚上吃啥", "QQ 入站语音转写原样透传");

  const dm = toChannelMessage(incoming({ chatKey: "qq:private:2000", groupId: undefined, messageId: "9001" }));
  assert.equal(dm.kind, "private");
  assert.equal(dm.groupId, undefined);
  assert.equal(dm.messageId, "9001");
  assert.throws(() => toChannelMessage(incoming({ chatKey: "worker:news" })), /会话键非法/, "非法键 fail closed");
});

test("createQqAdapter：sendText / sendImage / sendVoice / react / groupInfo / groupMembers 正确委托，onSent 逐条触发", async () => {
  const mock = mockOnebot();
  const adapter = createQqAdapter(mock.client);
  assert.equal(adapter.platform, "qq");
  assert.deepEqual(adapter.capabilities, { ...QQ_CAPABILITIES, video: false });
  assert.equal(adapter.selfId, "10001");
  assert.equal(adapter.isConnected(), true);

  const sentKeys: string[] = [];
  adapter.onSent((chatKey) => sentKeys.push(chatKey));

  const ids = await adapter.sendText("qq:group:42#鲸鱼娘", ["一", "二"], { quote: "4241", mentions: ["2001"] });
  assert.deepEqual(ids, ["100:一", "101:二"]);
  assert.deepEqual(mock.calls["sendGroup"], [[42, ["一", "二"], { quote: "4241", mentions: ["2001"] }]], "带人格后缀的键剥后缀取数字群号，quote 字符串透传");
  assert.deepEqual(sentKeys, ["qq:group:42", "qq:group:42"], "每条物理消息触发一次 onSent");

  assert.deepEqual(await adapter.sendText("qq:private:2000", ["私聊"]), []);
  assert.deepEqual(mock.calls["sendPrivate"], [[2000, ["私聊"]]]);

  const imageId = await adapter.sendImage("qq:group:42", SMALL_IMAGE, { quote: "4241" });
  assert.equal(imageId, "777");
  assert.deepEqual(mock.calls["sendImageGroup"], [[42, SMALL_IMAGE, { quote: "4241" }]]);
  assert.equal(mock.calls["sendFileGroup"], undefined, "远低于阈值（默认 6 MiB）的图照常走图片消息");
  assert.equal(await adapter.sendImage("qq:private:2000", SMALL_IMAGE), undefined);
  assert.deepEqual(mock.calls["sendImagePrivate"], [[2000, SMALL_IMAGE]]);
  assert.equal(mock.calls["sendFilePrivate"], undefined);

  const bytes = Uint8Array.from([1, 2, 3]);
  await adapter.sendVoice!("qq:group:42", bytes);
  assert.deepEqual(mock.calls["sendVoiceGroup"], [[42, Buffer.from(bytes)]]);
  await adapter.sendVoice!("qq:private:2000", bytes);
  assert.deepEqual(mock.calls["sendVoicePrivate"], [[2000, Buffer.from(bytes)]]);

  await adapter.react!("qq:group:42", "4242", "124");
  assert.deepEqual(mock.calls["react"], [[4242, "124"]], "QQ 的消息 id 是数字，字符串形态在委托前还原为 number");
  await adapter.sendPoke!("qq:group:42", "2001");
  assert.deepEqual(mock.calls["sendPoke"], [[42, 2001]]);

  assert.deepEqual(await adapter.groupInfo!("qq:group:42"), { name: "鱼塘", count: 3, owner: "2000" });
  assert.deepEqual(mock.calls["groupInfo"], [[42]]);
  assert.deepEqual(await adapter.groupMembers!("qq:group:42", 10), [{ nickname: "张三", userId: "2000" }]);
  assert.deepEqual(mock.calls["groupMembers"], [[42, 10]]);
});

test("createQqAdapter：sendImage 体积 ≤ 阈值走图片消息；> 阈值仅走 sendFileGroup / sendFilePrivate（不发图片消息、返回 undefined）", async () => {
  assert.equal(QQ_IMAGE_AS_FILE_THRESHOLD_BYTES, 6 * 1024 * 1024, "默认阈值 6 MiB");
  const dir = mkdtempSync(join(tmpdir(), "yg-qq-adapter-big-"));
  // 阈值注入为 16 字节：刚好等于阈值的 boundary.png 仍是图片，多 1 字节的 big.png 改发文件
  const boundary = join(dir, "boundary.png");
  const big = join(dir, "big.png");
  writeFileSync(boundary, Buffer.alloc(16));
  writeFileSync(big, Buffer.alloc(17));
  try {
    const mock = mockOnebot();
    const adapter = createQqAdapter(mock.client, { imageAsFileThresholdBytes: 16 });
    const sentKeys: string[] = [];
    adapter.onSent((chatKey) => sentKeys.push(chatKey));
    // 以函数取次数：assert.equal(x, undefined) 的 asserts 签名会把后续同作用域的 x 收窄成 undefined
    const countOf = (name: string): number => mock.calls[name]?.length ?? 0;

    assert.equal(await adapter.sendImage("qq:group:42", boundary, { quote: "4241" }), "777");
    assert.deepEqual(mock.calls["sendImageGroup"], [[42, boundary, { quote: "4241" }]], "等于阈值：照常图片消息，quote 透传");
    assert.equal(countOf("sendFileGroup"), 0);

    assert.equal(await adapter.sendImage("qq:group:42", big, { quote: "4241", mentions: ["2001"] }), undefined, "文件没有 message_id");
    assert.deepEqual(mock.calls["sendFileGroup"], [[42, big, undefined]], "只发文件：群号 + 路径，name 交给客户端取路径末段");
    assert.equal(countOf("sendImageGroup"), 1, "超阈值不再发图片消息");

    assert.equal(await adapter.sendImage("qq:private:2000", big), undefined);
    assert.deepEqual(mock.calls["sendFilePrivate"], [[2000, big, undefined]]);
    assert.equal(countOf("sendImagePrivate"), 0, "私聊同样只发文件");
    assert.deepEqual(sentKeys, ["qq:group:42", "qq:group:42", "qq:private:2000"], "文件也是一条物理消息，逐条触发 onSent");

    await assert.rejects(() => adapter.sendImage("qq:group:42", join(dir, "missing.png")), /ENOENT/, "stat 失败原样抛出（与原先 readFile 失败同语义）");
    assert.equal(countOf("sendImageGroup"), 1);
    assert.equal(countOf("sendFileGroup"), 1);

    // 缺省阈值（6 MiB）下 17 字节照常走图片消息
    const defaultMock = mockOnebot();
    assert.equal(await createQqAdapter(defaultMock.client).sendImage("qq:group:42", big), "777");
    assert.deepEqual(defaultMock.calls["sendImageGroup"], [[42, big, {}]]);
    assert.equal(defaultMock.calls["sendFileGroup"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createQqAdapter：sendFile 群聊委托 sendFileGroup、私聊委托 sendFilePrivate（人格后缀剥掉、name 原样透传、每条触发 onSent）；file 能力为 true；未连接 notSent", async () => {
  assert.equal(QQ_CAPABILITIES.file, true, "QQ 协议端有现成的 upload_group_file / upload_private_file");
  const mock = mockOnebot();
  const adapter = createQqAdapter(mock.client);
  assert.equal(typeof adapter.sendFile, "function");
  const sentKeys: string[] = [];
  adapter.onSent((chatKey) => sentKeys.push(chatKey));

  const zip = join(IMG_DIR, "pack.zip");
  writeFileSync(zip, Buffer.from("PK\x03\x04"));
  await adapter.sendFile!("qq:group:42#鲸鱼娘", zip, "fries-4404649-p1-5.zip");
  assert.deepEqual(mock.calls["sendFileGroup"], [[42, zip, "fries-4404649-p1-5.zip"]], "群号取数字、展示名原样透传");
  await adapter.sendFile!("qq:private:2000", zip);
  assert.deepEqual(mock.calls["sendFilePrivate"], [[2000, zip, undefined]], "私聊走 sendFilePrivate；不传 name 由客户端取路径末段");
  assert.deepEqual(sentKeys, ["qq:group:42", "qq:private:2000"], "每条物理消息触发一次 onSent");
  assert.equal(mock.calls["sendImageGroup"], undefined, "发文件绝不当图片消息发");

  // 非法键 fail closed（notSent，不产 NaN）；群号非数字同样拒绝
  await assert.rejects(adapter.sendFile!("wechat:private:1", zip), (error: unknown) => (error as { notSent?: boolean }).notSent === true);
  await assert.rejects(adapter.sendFile!("qq:group:abc", zip), (error: unknown) => (error as { notSent?: boolean }).notSent === true);

  const offline = createQqAdapter(mockOnebot({ connected: false }).client);
  await assert.rejects(offline.sendFile!("qq:group:42", zip), (error: unknown) => (error as { notSent?: boolean }).notSent === true, "未连接 → notSent（drain 丢队首不卡死）");
});

test("createQqAdapter：sendText 精确透传 itemIntervalMs（未传则不含该键）；sendImage 绝不透传 itemIntervalMs", async () => {
  const mock = mockOnebot();
  const adapter = createQqAdapter(mock.client);

  await adapter.sendText("qq:group:42", ["板块1", "板块2"], { quote: "4241", mentions: ["2001"], itemIntervalMs: 3000 });
  assert.deepEqual(
    mock.calls["sendGroup"],
    [[42, ["板块1", "板块2"], { quote: "4241", mentions: ["2001"], itemIntervalMs: 3000 }]],
    "多板块固定间隔 itemIntervalMs 随 quote / mentions 精确透传给 sendGroup",
  );

  await adapter.sendText("qq:group:42", ["普通"]);
  assert.deepEqual(mock.calls["sendGroup"]?.at(-1), [42, ["普通"], {}], "未传 itemIntervalMs 时 options 不含该键");

  await adapter.sendImage("qq:group:42", SMALL_IMAGE, { quote: "4241", itemIntervalMs: 3000 });
  assert.deepEqual(
    mock.calls["sendImageGroup"],
    [[42, SMALL_IMAGE, { quote: "4241" }]],
    "图片不是多板块文本：sendImage 即使收到 itemIntervalMs 也绝不透传给 sendImageGroup",
  );
});

test("createQqAdapter：onMessage 转成 ChannelMessage 汇流，退订后不再收到；onPoke 填 chatKey / userId / targetId", () => {
  const mock = mockOnebot();
  const adapter = createQqAdapter(mock.client);
  const seen: ChannelMessage[] = [];
  const off = adapter.onMessage((msg) => seen.push(msg));
  mock.pushMessage(incoming());
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.userId, "2000");
  assert.equal(seen[0]!.platform, "qq");
  mock.pushMessage(incoming({ chatKey: "worker:news" }));
  assert.equal(seen.length, 1, "非法会话键丢弃");
  off();
  mock.pushMessage(incoming());
  assert.equal(seen.length, 1, "退订后不再汇流");

  const poked: { chatKey: string; userId: string; targetId: string }[] = [];
  adapter.onPoke!((event) => {
    poked.push(event);
  });
  mock.pushPoke({ groupId: 42, userId: 2000 });
  assert.deepEqual(poked, [{ chatKey: "qq:group:42", userId: "2000", targetId: "10001" }]);
});

test("createQqAdapter：未连接抛带 notSent 的 ChannelSendFailure；部分失败保留 sentIds: string[]；非法键 fail closed", async () => {
  const offline = createQqAdapter(mockOnebot({ connected: false }).client);
  await assert.rejects(
    () => offline.sendText("qq:group:42", ["hi"]),
    (error: unknown) => error instanceof Error && (error as { notSent?: boolean }).notSent === true,
  );
  assert.equal(mockOnebot({ connected: false }).calls["sendGroup"], undefined, "未连接不发起发送");

  const partial = createQqAdapter(mockOnebot({ partialFail: true }).client);
  await assert.rejects(
    () => partial.sendText("qq:group:42", ["一", "二"]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.deepEqual((error as { sentIds?: string[] }).sentIds, ["11"]);
      assert.notEqual((error as { notSent?: boolean }).notSent, true, "部分成功不算整条未送出");
      return true;
    },
  );

  const adapter = createQqAdapter(mockOnebot().client);
  await assert.rejects(() => adapter.sendText("wechat:private:wx_u1", ["hi"]), (error: unknown) => error instanceof Error && (error as { notSent?: boolean }).notSent === true, "非 QQ 键拒绝");
  await assert.rejects(() => adapter.sendText("qq:group:abc", ["hi"]), (error: unknown) => error instanceof Error && /非法|notSent/.test(error.message), "QQ 群号非数字拒绝而非 NaN");
});

test("AdapterRegistry.forChatKey：带 #鲸鱼娘 后缀的 QQ 键正确路由且不产生 NaN", async () => {
  const mock = mockOnebot();
  const registry = new AdapterRegistry();
  registry.register(createQqAdapter(mock.client));
  assert.equal(registry.forChatKey("qq:group:123456#鲸鱼娘")?.platform, "qq");
  assert.equal(registry.forChatKey("qq:private:10001#默认")?.platform, "qq");
  assert.equal(registry.forChatKey("wechat:private:wx_u1"), undefined);
  const seen: string[] = [];
  registry.onSent((chatKey) => seen.push(chatKey));
  await registry.forChatKey("qq:group:123456#鲸鱼娘")!.sendText("qq:group:123456#鲸鱼娘", ["你好"]);
  assert.deepEqual(mock.calls["sendGroup"], [[123456, ["你好"], { }]]);
  assert.ok(!JSON.stringify(mock.calls["sendGroup"]).includes("NaN"));
  assert.deepEqual(seen, ["qq:group:123456"]);
  assert.equal(formatChatKey("qq", "group", "123456"), "qq:group:123456");
  await registry.stopAll();
  assert.equal(mock.calls["close"]?.length, 1);
});

test("运行时一致性：OneBot.prototype 覆盖 QqOneBotClient 方法面与 selfId 访问器", async () => {
  // 经变量说明符动态 import：src/qq/onebot.ts 的传递闭包含 strict 历史告警，不进 typecheck 根集合（见 tsconfig）
  const specifier = "../src/qq/onebot.ts";
  const { OneBot } = (await import(specifier)) as { OneBot: new (url: string) => unknown };
  const client = new OneBot("ws://127.0.0.1:1") as unknown as Record<string, unknown>;
  const required = ["isConnected", "onMessage", "onSent", "onPoke", "sendGroup", "sendPrivate", "sendImageGroup", "sendImagePrivate", "sendFileGroup", "sendFilePrivate", "sendVoiceGroup", "sendVoicePrivate", "react", "sendPoke", "groupInfo", "groupMembers", "videoUrl", "connect", "close"] as const;
  for (const name of required) {
    assert.equal(typeof client[name], "function", `OneBot.${name} 必须存在且为方法`);
  }
  assert.equal(typeof Object.getOwnPropertyDescriptor(Object.getPrototypeOf(client), "selfId")?.get, "function", "selfId 访问器");
  assert.equal(client.selfId, 0, "未连接时 selfId 为 0");
});
