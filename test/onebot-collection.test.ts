/**
 * 群数据采集底座（Phase 1 · Task 1）：OneBot 入站字段扩展与 5 个只读查询接口。
 *
 * 锁定三件事：
 *  - parseEvent 提取 face / mface / 发送者角色与名片 / message_seq / time / hasVoice；face / mface 另按表情真源表原位拼进
 *    msg.text（[微笑] / [动画表情：xxx]，让鱼看懂表情），但纯 face / mface（未 @、无引用无合集）仍被既有空文本门闸过滤 → null
 *    （门闸与 mediaOnly 按不含表情占位的 gate 判定，零回归）；
 *  - 5 个只读 RPC 在底层 call() 报错时一律向上抛出（快照要能区分「接口失败」与「合法空列表」）；
 *  - groupMsgHistory 升序归一化、groupMembersFull 全量 18 字段、groupAlbumList 分页去重上限 10 页。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { OneBot, parseEvent, type OneBotEvent, type OneBotSegment } from "../src/qq/onebot.ts";
import { EVENTS_DIR, SNAPSHOTS_DIR, DATA_HOME } from "../src/paths.ts";

const SELF = 1000;

function frame(message: OneBotEvent["message"], extra: Partial<OneBotEvent> = {}): OneBotEvent {
  return {
    post_type: "message",
    message_type: "group",
    group_id: 42,
    user_id: 2000,
    message_id: 7,
    sender: { nickname: "张三" },
    message,
    ...extra,
  };
}

/** 把 OneBot.call 打成可编程桩：记录每次 action / params，按 handler 回包（桩内抛错即模拟底层报错）。 */
function stubCall(
  bot: OneBot,
  handler: (action: string, params: Record<string, unknown>) => unknown,
): { action: string; params: Record<string, unknown> }[] {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  (bot as unknown as { call: (action: string, params?: Record<string, unknown>) => Promise<unknown> }).call = async (action, params = {}) => {
    calls.push({ action, params });
    return handler(action, params);
  };
  return calls;
}

// ─── paths：事件流水与快照目录唯一派生自 DATA_HOME ───

test("paths：EVENTS_DIR / SNAPSHOTS_DIR 派生自 DATA_HOME", () => {
  assert.equal(EVENTS_DIR, `${DATA_HOME}/events`);
  assert.equal(SNAPSHOTS_DIR, `${DATA_HOME}/snapshots`);
});

// ─── parseEvent：结构化字段提取 + 纯表情过滤零回归 ───

test("parseEvent：带文本的 face / mface 消息提取 faces / mfaces 与发送者元数据，text 原位带上 [微笑] / [动画表情]", () => {
  const parsed = parseEvent(
    frame(
      [
        { type: "text", data: { text: "你好" } },
        { type: "face", data: { id: "14" } },
        { type: "text", data: { text: "呀" } },
        { type: "mface", data: { summary: "[动画表情]", emoji_id: "a1", emoji_package_id: "p1", key: "k" } },
      ],
      {
        message_id: 7,
        message_seq: 12345,
        time: 1_700_000_000,
        sender: { nickname: "张三", card: "老张", role: "admin" },
      },
    ),
    SELF,
  );
  assert.ok(parsed);
  assert.equal(parsed.text, "你好 [微笑] 呀 [动画表情]", "face / mface 按段序原位拼进 text（mface 通用 summary 只给 [动画表情]）");
  assert.deepEqual(parsed.faces, [{ id: "14" }]);
  assert.deepEqual(parsed.mfaces, [{ emojiId: "a1", emojiPackageId: "p1", summary: "[动画表情]" }]);
  assert.equal(parsed.senderRole, "admin");
  assert.equal(parsed.senderCard, "老张");
  assert.equal(parsed.senderNickname, "张三");
  assert.equal(parsed.messageSeq, 12345);
  assert.equal(parsed.eventTime, 1_700_000_000_000, "eventTime = frame.time * 1000");
  assert.equal(parsed.nickname, "老张", "既有展示名口径（card 优先）不变");
  assert.equal(parsed.hasVoice, undefined, "无语音段时不写 hasVoice");
  assert.equal(parsed.messageId, 7);
});

test("parseEvent：face 带 resultId / chainCount 时保留；无名片 / 无角色 / 无 seq / 无 time 时对应字段省略", () => {
  const parsed = parseEvent(
    frame([{ type: "text", data: { text: "哈" } }, { type: "face", data: { id: "36", resultId: "r-1", chainCount: 3 } }], {
      sender: { nickname: "李四", card: "" },
    }),
    SELF,
  );
  assert.ok(parsed);
  assert.deepEqual(parsed.faces, [{ id: "36", resultId: "r-1", chainCount: 3 }]);
  assert.equal(parsed.senderCard, undefined, "空名片省略");
  assert.equal(parsed.senderNickname, "李四");
  assert.equal(parsed.senderRole, undefined);
  assert.equal(parsed.messageSeq, undefined);
  assert.equal(parsed.eventTime, undefined);
});

test("parseEvent：含 record 段时写入 hasVoice: true（供水合清空 recordSegments 后仍可判定）", () => {
  const parsed = parseEvent(
    frame([{ type: "record", data: { file: "a.mp3", url: "https://x/a.mp3" } }, { type: "text", data: { text: "听这个" } }]),
    SELF,
  );
  assert.ok(parsed);
  assert.equal(parsed.hasVoice, true);
  assert.equal(parsed.recordSegments?.length, 1, "既有 recordSegments 行为不变（仍交给水合）");
  assert.match(parsed.text, /\[语音#0\]/);
});

test("parseEvent：非 @、无引用无合集的纯 face / 纯 mface 消息仍返回 null（既有空文本门闸零回归）", () => {
  assert.equal(parseEvent(frame([{ type: "face", data: { id: "14" } }]), SELF), null);
  assert.equal(parseEvent(frame([{ type: "mface", data: { emoji_id: "a1", emoji_package_id: "p1" } }]), SELF), null);
  assert.equal(parseEvent(frame([{ type: "face", data: { id: "14" } }, { type: "face", data: { id: "5" } }]), SELF), null);
  // @ 了鱼的纯表情放行且 text 里直接是表情（不再被「被 @ 了一下」占位覆写），表情照常结构化采集
  const atFace = parseEvent(frame([{ type: "at", data: { qq: SELF } }, { type: "face", data: { id: "14" } }]), SELF);
  assert.ok(atFace);
  assert.equal(atFace.mentionsBot, true);
  assert.equal(atFace.text, "[微笑]", "模型看到的是「@ 她发了个微笑」");
  assert.deepEqual(atFace.faces, [{ id: "14" }]);
  const atDoge = parseEvent(frame([{ type: "at", data: { qq: SELF } }, { type: "face", data: { id: "179" } }, { type: "mface", data: { summary: "[滑稽]" } }]), SELF);
  assert.equal(atDoge?.text, "[doge] [动画表情：滑稽]");
  // 裸 @（真的什么都没发）仍走既有占位
  assert.equal(parseEvent(frame([{ type: "at", data: { qq: SELF } }]), SELF)?.text, "（被 @ 了一下，没说话）");
});

test("parseEvent：face / mface 经表情真源表原位拼进 text 让鱼看懂表情；门闸与 mediaOnly 仍按不含表情占位的文本判定（2026-12-21）", () => {
  // 带文字：全量官方名（含扩展段 382 emo / 384 晚安）、未收录 id 回退 [表情#id]、mface 三种形态
  const rich = parseEvent(
    frame([
      { type: "text", data: { text: "看这个" } },
      { type: "face", data: { id: "178" } },
      { type: "text", data: { text: "哈\n哈" } },
      { type: "face", data: { id: "382" } },
      { type: "face", data: { id: "9999" } },
      { type: "mface", data: { summary: "[滑稽]", emoji_id: "a" } },
      { type: "mface", data: { summary: "[动画表情]" } },
      { type: "mface", data: {} },
    ]),
    SELF,
  );
  assert.ok(rich);
  assert.equal(rich.text, "看这个 [斜眼笑] 哈 哈 [emo] [表情#9999] [动画表情：滑稽] [动画表情] [动画表情]", "空白折叠后原位保留");
  assert.deepEqual(rich.faces, [{ id: "178" }, { id: "382" }, { id: "9999" }], "结构化留档不受影响");
  assert.equal(rich.mfaces?.length, 3);
  assert.equal(rich.mediaOnly, undefined, "带字消息不算纯媒体");

  // 纯表情门闸零回归：非 @ 且无引用 / 合集的纯 face / 纯 mface / 混合 仍返回 null；纯符号 + 表情同样丢弃
  assert.equal(parseEvent(frame([{ type: "face", data: { id: "178" } }, { type: "mface", data: { summary: "[滑稽]" } }]), SELF), null);
  assert.equal(parseEvent(frame([{ type: "text", data: { text: "？？？" } }, { type: "face", data: { id: "14" } }]), SELF), null);
  // 带回复 / 合集的纯表情消息照旧放行（正文可能全在引用 / 合集里），且 text 里就是表情
  const replied = parseEvent(frame([{ type: "reply", data: { id: "100" } }, { type: "face", data: { id: "182" } }]), SELF);
  assert.ok(replied);
  assert.equal(replied.text, "[笑哭]");
  // 图 + 表情：text 带表情，但 mediaOnly 判定不含表情占位 → 仍是纯图（gif 自动收图等既有行为不变）
  const imageOnly = parseEvent(frame([{ type: "image", data: { file: "a.jpg", url: "https://x/a.jpg" } }, { type: "face", data: { id: "5" } }]), SELF);
  assert.equal(imageOnly?.text, "[图片#0] [流泪]");
  assert.equal(imageOnly?.mediaOnly, "image");
  const gifOnly = parseEvent(frame([{ type: "image", data: { file: "b.gif", url: "https://x/b.gif" } }, { type: "mface", data: { summary: "[滑稽]" } }]), SELF);
  assert.equal(gifOnly?.mediaOnly, "gif");
  assert.equal(parseEvent(frame([{ type: "image", data: { file: "a.jpg", url: "https://x/a.jpg" } }, { type: "text", data: { text: "看" } }]), SELF)?.mediaOnly, undefined, "带字仍不算纯图");
});

// ─── getMessage ───

test("getMessage：完整保留 emoji_likes_list / sender / group_id / message，id 归一为字符串；空 data 返回 null；底层报错向上抛", async () => {
  const bot = new OneBot("ws://fake");
  stubCall(bot, () => ({
    status: "ok",
    retcode: 0,
    data: {
      message_id: 7,
      message_seq: 12345,
      time: 1_700_000_000,
      group_id: 42,
      group_name: "鱼塘",
      user_id: 2000,
      sender: { user_id: 2000, nickname: "张三", card: "老张", role: "admin" },
      message: [{ type: "text", data: { text: "原文" } }] as OneBotSegment[],
      raw_message: "原文",
      emoji_likes_list: [{ emoji_id: "66", emoji_type: "1", count: 3 }],
    },
  }));
  const msg = await bot.getMessage(7);
  assert.ok(msg);
  assert.equal(msg.message_id, "7");
  assert.equal(msg.message_seq, 12345);
  assert.equal(msg.time, 1_700_000_000);
  assert.equal(msg.group_id, "42");
  assert.equal(msg.group_name, "鱼塘");
  assert.equal(msg.user_id, "2000");
  assert.deepEqual(msg.sender, { user_id: "2000", nickname: "张三", card: "老张", role: "admin" });
  assert.deepEqual(msg.message, [{ type: "text", data: { text: "原文" } }]);
  assert.deepEqual(msg.emoji_likes_list, [{ emoji_id: "66", emoji_type: "1", count: 3 }]);

  // 空 data → null（消息不存在），不算失败
  stubCall(bot, () => ({ status: "ok", retcode: 0, data: null }));
  assert.equal(await bot.getMessage("gone"), null);

  // 底层 call() 报错 → 原样向上抛，不吞成 null
  stubCall(bot, () => {
    throw new Error("OneBot 未连接");
  });
  await assert.rejects(bot.getMessage(7), /OneBot 未连接/);
});

// ─── groupMsgHistory ───

test("groupMsgHistory：count 夹紧 1..50（0→1、999→50、缺省 20），倒序 / 乱序响应统一按 compareMessageChronology 升序（time 优先、同秒按 message_seq）", async () => {
  const bot = new OneBot("ws://fake");
  const calls = stubCall(bot, () => ({ data: { messages: [] } }));
  await bot.groupMsgHistory(42, { count: 0 });
  await bot.groupMsgHistory(42, { count: 999 });
  await bot.groupMsgHistory(42);
  await bot.groupMsgHistory(42, { count: 5, messageSeq: 100, reverseOrder: true });
  assert.deepEqual(
    calls.map((c) => c.params),
    [
      { group_id: 42, count: 1 },
      { group_id: 42, count: 50 },
      { group_id: 42, count: 20 },
      { group_id: 42, count: 5, message_seq: 100, reverse_order: true },
    ],
  );

  stubCall(bot, () => ({
    data: {
      messages: [
        { message_id: 3, message_seq: 303, time: 1700000003, message: [] },
        { message_id: 1, message_seq: 301, time: 1700000001, message: [] },
      ],
    },
  }));
  const history = await bot.groupMsgHistory(42);
  assert.deepEqual(
    history.map((m) => [m.message_id, m.message_seq, m.time]),
    [
      ["1", 301, 1700000001],
      ["3", 303, 1700000003],
    ],
    "按 message_seq 升序（从旧到新），屏蔽 reverse_order 差异",
  );
  // 整批都没有 message_seq（旧实现）：退回按 time 升序；两者都缺的按 0 排最前
  stubCall(bot, () => ({
    data: {
      messages: [
        { message_id: 9, time: 1700000009, message: [] },
        { message_id: 0, message: [] },
        { message_id: 8, time: 1700000008, message: [] },
      ],
    },
  }));
  assert.deepEqual(
    (await bot.groupMsgHistory(42)).map((m) => m.message_id),
    ["0", "8", "9"],
  );

  // 回归：部分消息缺 message_seq 仅带 10 位 time——旧实现 (message_seq ?? time ?? 0) 把 6 位 seq 与 10 位 time 混比，
  // 早发的无 seq 消息被甩到末尾；现在仍严格按时间升序
  stubCall(bot, () => ({
    data: {
      messages: [
        { message_id: 13, message_seq: 400_303, time: 1700000183, message: [] },
        { message_id: 2, time: 1700000120, message: [] },
        { message_id: 8, message_seq: 400_302, time: 1700000170, message: [] },
      ],
    },
  }));
  assert.deepEqual(
    (await bot.groupMsgHistory(42)).map((m) => m.message_id),
    ["2", "8", "13"],
    "缺 message_seq 的早发消息排在最前，绝不与 6 位 seq 混比",
  );
  // 同秒按 message_seq 升序（6 在 5 前）；两边都没有 time 但都有 seq 按 seq（8 最前）；
  // 一边缺 time 但同 seq（6 与 7）比较器判等，稳定排序保持输入相对顺序
  stubCall(bot, () => ({
    data: {
      messages: [
        { message_id: 5, message_seq: 2, time: 1700000200, message: [] },
        { message_id: 6, message_seq: 1, time: 1700000200, message: [] },
        { message_id: 7, message_seq: 1, message: [] },
        { message_id: 8, message_seq: 0, message: [] },
      ],
    },
  }));
  assert.deepEqual(
    (await bot.groupMsgHistory(42)).map((m) => m.message_id),
    ["8", "6", "7", "5"],
  );

  // 兼容纯数组响应
  stubCall(bot, () => [{ message_id: 9, message_seq: 1, message: [] }]);
  assert.deepEqual((await bot.groupMsgHistory(42)).map((m) => m.message_id), ["9"]);

  // 非数组响应 → 抛错（不能当成合法空列表）
  stubCall(bot, () => ({ data: { messages: "oops" } }));
  await assert.rejects(bot.groupMsgHistory(42), /get_group_msg_history/);

  // 底层报错向上抛
  stubCall(bot, () => {
    throw new Error("get_group_msg_history 超时");
  });
  await assert.rejects(bot.groupMsgHistory(42), /超时/);
});

// ─── groupMembersFull ───

function rawMember(index: number): Record<string, unknown> {
  return {
    group_id: 42,
    user_id: 10000 + index,
    nickname: `成员${index}`,
    card: index % 2 === 0 ? `名片${index}` : "",
    role: index === 0 ? "owner" : index === 1 ? "admin" : "member",
    title: index === 1 ? "管理员" : "",
    level: String((index % 5) + 1),
    qq_level: 20 + index,
    sex: index % 2 === 0 ? "male" : "female",
    age: 18 + index,
    area: index === 0 ? "上海" : "",
    join_time: 1_600_000_000 + index,
    last_sent_time: 1_700_000_000 + index,
    title_expire_time: index === 1 ? 1_800_000_000 : 0,
    shut_up_timestamp: 0,
    unfriendly: false,
    card_changeable: true,
    is_robot: index === 3,
  };
}

test("groupMembersFull：解析完整 18 字段（含 groupId）且 35 人全数返回不截断；底层报错向上抛；groupMembers 仍默认 30 条", async () => {
  const bot = new OneBot("ws://fake");
  const calls = stubCall(bot, () => ({ data: Array.from({ length: 35 }, (_, i) => rawMember(i)) }));
  const members = await bot.groupMembersFull(42);
  assert.equal(members.length, 35, "全量返回，不受旧 30 条上限影响");
  assert.deepEqual(calls, [{ action: "get_group_member_list", params: { group_id: 42, no_cache: true } }]);
  assert.deepEqual(members[0], {
    groupId: "42",
    userId: "10000",
    nickname: "成员0",
    card: "名片0",
    role: "owner",
    title: "",
    level: "1",
    qqLevel: 20,
    sex: "male",
    age: 18,
    area: "上海",
    joinTime: 1_600_000_000,
    lastSentTime: 1_700_000_000,
    titleExpireTime: 0,
    shutUpTimestamp: 0,
    unfriendly: false,
    cardChangeable: true,
    isRobot: false,
  });
  assert.equal(Object.keys(members[0]!).length, 18, "恰好 18 个字段");
  assert.deepEqual(members[1], {
    groupId: "42",
    userId: "10001",
    nickname: "成员1",
    card: "",
    role: "admin",
    title: "管理员",
    level: "2",
    qqLevel: 21,
    sex: "female",
    age: 19,
    area: "",
    joinTime: 1_600_000_001,
    lastSentTime: 1_700_000_001,
    titleExpireTime: 1_800_000_000,
    shutUpTimestamp: 0,
    unfriendly: false,
    cardChangeable: true,
    isRobot: false,
  });
  assert.equal(members[3]!.isRobot, true);
  assert.equal(members[2]!.role, "member");

  // 底层报错向上抛（快照据此区分「失败」与「合法空列表」）
  stubCall(bot, () => {
    throw new Error("OneBot 返回 1400");
  });
  await assert.rejects(bot.groupMembersFull(42), /1400/);
  // 非数组响应也抛，不当成空列表
  stubCall(bot, () => ({ data: { list: [] } }));
  await assert.rejects(bot.groupMembersFull(42), /get_group_member_list/);

  // 旧 groupMembers(groupId) 签名与默认 30 条行为零回归
  stubCall(bot, () => ({ data: Array.from({ length: 35 }, (_, i) => rawMember(i)) }));
  const legacy = await bot.groupMembers(42);
  assert.equal(legacy.length, 30);
  assert.deepEqual(legacy[0], { nickname: "名片0", userId: "10000" });
  assert.deepEqual(legacy[1], { nickname: "成员1", userId: "10001" });
  assert.equal((await bot.groupMembers(42, 5)).length, 5);
  // 旧 groupMembers 吞错返回 [] 的行为也保持不变（与新的 groupMembersFull 语义分开）
  stubCall(bot, () => {
    throw new Error("boom");
  });
  assert.deepEqual(await bot.groupMembers(42), []);
});

// ─── groupEssenceList ───

test("groupEssenceList：content 段压平为 ≤300 字单行 preview，保留发送者 / 操作者元数据；底层报错向上抛", async () => {
  const bot = new OneBot("ws://fake");
  const longText = "长".repeat(400);
  stubCall(bot, () => ({
    data: [
      {
        message_id: 7,
        sender_id: 2000,
        sender_nick: "张三",
        sender_time: 1_700_000_000,
        operator_id: 1000,
        operator_nick: "群主",
        operator_time: 1_700_000_100,
        content: [
          { type: "text", data: { text: "第一行\n第二行  " } },
          { type: "face", data: { id: "14" } },
          { type: "mface", data: { summary: "[滑稽]" } },
          { type: "at", data: { qq: "3000" } },
          { type: "image", data: { file: "x.jpg" } },
          { type: "text", data: { text: longText } },
        ],
      },
    ],
  }));
  const list = await bot.groupEssenceList(42);
  assert.equal(list.length, 1);
  const essence = list[0]!;
  assert.equal(essence.messageId, "7");
  assert.equal(essence.senderId, "2000");
  assert.equal(essence.senderNickname, "张三");
  assert.equal(essence.senderTime, 1_700_000_000);
  assert.equal(essence.operatorId, "1000");
  assert.equal(essence.operatorNickname, "群主");
  assert.equal(essence.operatorTime, 1_700_000_100);
  assert.ok(essence.preview.length <= 300, `preview 必须 ≤ 300 字，实际 ${essence.preview.length}`);
  assert.ok(!essence.preview.includes("\n"), "preview 必须是单行");
  assert.match(essence.preview, /^第一行 第二行 \[微笑\] \[动画表情：滑稽\] @3000 \[图片\] 长/, "face / mface 经表情真源表还原（2026-12-21）");

  // 字符串 content 直接用
  stubCall(bot, () => ({ data: [{ message_id: 8, sender_id: 2001, content: "  纯文本\n内容  " }] }));
  const flat = await bot.groupEssenceList(42);
  assert.equal(flat[0]!.preview, "纯文本 内容");

  // 合法空列表
  stubCall(bot, () => ({ data: [] }));
  assert.deepEqual(await bot.groupEssenceList(42), []);

  // 底层报错向上抛
  stubCall(bot, () => {
    throw new Error("get_essence_msg_list 超时");
  });
  await assert.rejects(bot.groupEssenceList(42), /超时/);
});

// ─── groupAlbumList ───

test("groupAlbumList：沿 has_more + attach_info 翻页并按 albumId 去重，硬上限 10 页；兼容纯数组响应；底层报错向上抛", async () => {
  const bot = new OneBot("ws://fake");
  // 3 页：第 2 页与第 1 页有一项重叠（同 album_id），第 3 页 has_more=false 收尾
  const pages: Array<{ list: Array<{ album_id: string; name: string }>; more: boolean }> = [
    { list: [{ album_id: "a1", name: "一" }, { album_id: "a2", name: "二" }], more: true },
    { list: [{ album_id: "a2", name: "二" }, { album_id: "a3", name: "三" }], more: true },
    { list: [{ album_id: "a4", name: "四" }], more: false },
  ];
  const calls = stubCall(bot, (_action, params) => {
    const page = pages[params["attach_info"] === undefined ? 0 : Number(params["attach_info"])];
    return {
      data: {
        album_list: page!.list,
        has_more: page!.more,
        ...(page!.more ? { attach_info: String(pages.indexOf(page!) + 1) } : {}),
      },
    };
  });
  const albums = await bot.groupAlbumList(42);
  assert.deepEqual(
    albums.map((a) => a.albumId),
    ["a1", "a2", "a3", "a4"],
    "翻页合并后按 albumId 去重，保持首次出现顺序",
  );
  assert.equal(albums[0]!.name, "一", "协议返回的原始字段原样保留");
  assert.deepEqual(calls.map((c) => c.params), [
    { group_id: 42 },
    { group_id: 42, attach_info: "1" },
    { group_id: 42, attach_info: "2" },
  ]);

  // 服务端永远 has_more=true：硬上限 10 页即停，不死循环
  calls.length = 0;
  let page = 0;
  const endlessCalls = stubCall(bot, () => {
    page += 1;
    return { data: { album_list: [{ album_id: `x${page}` }], has_more: true, attach_info: String(page) } };
  });
  const capped = await bot.groupAlbumList(42);
  assert.equal(capped.length, 10, "最多翻 10 页");
  assert.equal(page, 10);
  assert.equal(endlessCalls.length, 10);

  // has_more=true 但服务端恒回同一页（attach_info 不变、内容全是已见项）：第 2 次请求发现零进展立即停止，不空转
  const samePageCalls = stubCall(bot, () => ({ data: { album_list: [{ album_id: "same" }], has_more: true, attach_info: "p" } }));
  assert.deepEqual((await bot.groupAlbumList(42)).map((a) => a.albumId), ["same"]);
  assert.equal(samePageCalls.length, 2, "首次无法预知重复；带 attach_info 再请求一次后发现零进展即停");

  // attach_info 一直在变但整页都是已见 albumId：同样视为无进展，停止翻页
  const dupPageCalls = stubCall(bot, (_action, params) => ({
    data: { album_list: [{ album_id: "dup" }], has_more: true, attach_info: `p${params["attach_info"] === undefined ? 0 : 1}` },
  }));
  assert.deepEqual((await bot.groupAlbumList(42)).map((a) => a.albumId), ["dup"]);
  assert.equal(dupPageCalls.length, 2, "整页都是已见 albumId 时视为无进展，停止翻页");

  // 兼容纯数组响应（无分页）
  stubCall(bot, () => ({ data: [{ album_id: "solo", name: "独" }] }));
  const arr = await bot.groupAlbumList(42);
  assert.deepEqual(arr.map((a) => a.albumId), ["solo"]);
  assert.equal(arr[0]!.name, "独");

  // 合法空列表
  stubCall(bot, () => ({ data: { album_list: [], has_more: false } }));
  assert.deepEqual(await bot.groupAlbumList(42), []);

  // 底层报错向上抛
  stubCall(bot, () => {
    throw new Error("get_qun_album_list 超时");
  });
  await assert.rejects(bot.groupAlbumList(42), /超时/);
});

test("groupAlbumList：albumId 兼容 album_id / qun_album_id / albumId / id 四种字段；空 id 不以空串误合并不同相册，改按内容指纹防死循环", async () => {
  const bot = new OneBot("ws://fake");
  // 四种字段名各自被识别（优先级：album_id > qun_album_id > albumId > id）
  stubCall(bot, () => ({
    data: {
      album_list: [
        { album_id: "a", qun_album_id: "ignored", albumId: "ignored", id: "ignored", name: "一" },
        { qun_album_id: "b", albumId: "ignored", id: "ignored", name: "二" },
        { albumId: "c", id: "ignored", name: "三" },
        { id: 4, name: "四" },
        { id: 5, name: "五" },
      ],
      has_more: false,
    },
  }));
  const mixed = await bot.groupAlbumList(42);
  assert.deepEqual(mixed.map((a) => a.albumId), ["a", "b", "c", "4", "5"], "按字段优先级取 id；数字 id 归一为字符串");
  assert.equal(mixed[0]!.name, "一");
  assert.equal(Object.hasOwn(mixed[0]!, "albumId"), true);
  assert.equal((mixed[0] as { albumId: string }).albumId, "a", "协议给的 albumId 字段被归一值覆盖");

  // 整页都没有任何 id 字段（albumId 为空串）：不同相册不得因空串被当成「已见」而丢失
  stubCall(bot, () => ({ data: { album_list: [{ name: "甲", cover: "x" }, { name: "乙", cover: "y" }, { name: "丙", cover: "z" }], has_more: true, attach_info: "p2" } }));
  const noId = await bot.groupAlbumList(42);
  assert.deepEqual(noId.map((a) => a.albumId), ["", "", ""], "空 id 原样为空串");
  assert.deepEqual(noId.map((a) => a.name), ["甲", "乙", "丙"], "三个不同相册全部保留，不被空串误合并");

  // 空 id 但服务端恒回同一页：按内容指纹识别「零进展」，第 2 次请求后即停，不死循环
  const sameCalls = stubCall(bot, () => ({ data: { album_list: [{ name: "重复", cover: "k" }], has_more: true, attach_info: "same" } }));
  const same = await bot.groupAlbumList(42);
  assert.deepEqual(same.map((a) => a.name), ["重复"]);
  assert.equal(sameCalls.length, 2, "首次无法预知重复；带 attach_info 再请求一次后发现零进展即停");

  // 有 id 的相册跨页重复仍按 albumId 去重（既有行为不回归）
  const idPages = stubCall(bot, (_action, params) => ({
    data: { album_list: params["attach_info"] === undefined ? [{ qun_album_id: "x" }, { id: "y" }] : [{ albumId: "x" }, { id: "z" }], has_more: params["attach_info"] === undefined, attach_info: "2" },
  }));
  assert.deepEqual((await bot.groupAlbumList(42)).map((a) => a.albumId), ["x", "y", "z"]);
  assert.equal(idPages.length, 2);
});
