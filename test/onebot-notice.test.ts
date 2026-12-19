/**
 * 群数据采集底座（Phase 1 · Task 2）：12 类群 notice 的结构化解析与 onGroupNotice 钩子。
 *
 * 锁定三件事：
 *  - parseGroupNotice 覆盖 12 类群通知并精确映射字段；非群通知（缺 group_id）、未知 notice_type / sub_type、
 *    post_type 不是 notice、畸形帧一律返回 null 且绝不抛错；
 *  - 巨型载荷机械截断：raw_info ≤ 2000 字符、likes ≤ 50 项、名称类字段 ≤ 500 字符；
 *  - onGroupNotice 回调抛错不得阻断同帧后续链路：group_upload 视频照常转消息投递入站、notify/poke 照常回戳。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OneBot, parseGroupNotice, type IncomingMessage } from "../src/qq/onebot.ts";

const NOW = 1_700_000_000_000;

/** 带 post_type / 群号的 notice 帧；extra 覆盖其余字段。 */
function notice(noticeType: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { post_type: "notice", notice_type: noticeType, group_id: 42, ...extra };
}

// ─── 12 类群通知：精确映射 ───

test("parseGroupNotice：12 类群通知逐类精确映射（recall / 表情回应 / 精华 / 增减员 / 名片 / 禁言 / 管理员 / 戳一戳 / 头衔 / 群名 / 上传）", () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [notice("group_recall", { user_id: 2000, operator_id: 1000, message_id: 7 }), { kind: "group_recall", userId: "2000", operatorId: "1000", messageId: "7" }],
    [
      notice("group_msg_emoji_like", { message_id: 7, sender_id: 2000, likes: [{ user_id: 3000, emoji_id: "66", emoji_type: "1" }, { user_id: 3001 }] }),
      { kind: "group_msg_emoji_like", userId: "2000", messageId: "7", likes: [{ userId: "3000", emojiId: "66", emojiType: "1" }, { userId: "3001" }] },
    ],
    [notice("essence", { sub_type: "add", sender_id: 2000, operator_id: 1000, message_id: 7 }), { kind: "essence", subType: "add", userId: "2000", operatorId: "1000", messageId: "7" }],
    [notice("essence", { sub_type: "delete", sender_id: 2000, operator_id: 1000, message_id: 7 }), { kind: "essence", subType: "delete", userId: "2000", operatorId: "1000", messageId: "7" }],
    [notice("group_increase", { sub_type: "invite", operator_id: 1000, user_id: 2000 }), { kind: "group_increase", subType: "invite", userId: "2000", operatorId: "1000" }],
    [notice("group_increase", { sub_type: "approve", operator_id: 1000, user_id: 2000 }), { kind: "group_increase", subType: "approve", userId: "2000", operatorId: "1000" }],
    [notice("group_decrease", { sub_type: "kick", operator_id: 1000, user_id: 2000 }), { kind: "group_decrease", subType: "kick", userId: "2000", operatorId: "1000" }],
    [notice("group_decrease", { sub_type: "leave", user_id: 2000 }), { kind: "group_decrease", subType: "leave", userId: "2000" }],
    [notice("group_card", { user_id: 2000, card_old: "老张", card_new: "新张" }), { kind: "group_card", userId: "2000", cardOld: "老张", cardNew: "新张" }],
    [notice("group_ban", { sub_type: "ban", operator_id: 1000, user_id: 2000, duration: 600 }), { kind: "group_ban", subType: "ban", userId: "2000", operatorId: "1000", durationMs: 600_000 }],
    [notice("group_ban", { sub_type: "lift_ban", operator_id: 1000, user_id: 2000, duration: 0 }), { kind: "group_ban", subType: "lift_ban", userId: "2000", operatorId: "1000" }],
    [notice("group_admin", { sub_type: "set", user_id: 2000 }), { kind: "group_admin", subType: "set", userId: "2000" }],
    [notice("group_admin", { sub_type: "unset", user_id: 2000 }), { kind: "group_admin", subType: "unset", userId: "2000" }],
    [
      notice("notify", { sub_type: "poke", user_id: 2000, target_id: 1000, raw_info: '{"poke":"戳一戳"}' }),
      { kind: "poke", userId: "2000", targetId: "1000", rawInfo: '{"poke":"戳一戳"}' },
    ],
    [notice("notify", { sub_type: "title", user_id: 2000, title: "卷王" }), { kind: "title", userId: "2000", title: "卷王" }],
    [notice("notify", { sub_type: "group_name", user_id: 1000, name_new: "鱼塘" }), { kind: "group_name", userId: "1000", nameNew: "鱼塘" }],
    [
      notice("group_upload", { user_id: 2000, file: { id: "f1", name: "cat.mp4", size: 1024, busid: 1 } }),
      { kind: "group_upload", userId: "2000", fileName: "cat.mp4" },
    ],
  ];
  const kinds = new Set<string>();
  for (const [frame, expected] of cases) {
    const event = parseGroupNotice(frame, NOW);
    assert.ok(event, `${String(frame["notice_type"])}/${String(frame["sub_type"] ?? "")} 应解析成功`);
    assert.deepEqual(event, { at: NOW, groupId: "42", ...expected });
    kinds.add(event.kind);
  }
  assert.equal(kinds.size, 12, "恰好覆盖 12 类群通知");
  assert.deepEqual(
    [...kinds].sort(),
    ["essence", "group_admin", "group_ban", "group_card", "group_decrease", "group_increase", "group_msg_emoji_like", "group_name", "group_recall", "group_upload", "poke", "title"],
  );
});

test("parseGroupNotice：operatorId 与 userId 相同或缺失时省略；群号与各 id 归一为字符串；now 缺省取当前时钟", () => {
  const selfRecall = parseGroupNotice(notice("group_recall", { user_id: 2000, operator_id: 2000, message_id: "m-9" }), NOW);
  assert.deepEqual(selfRecall, { at: NOW, kind: "group_recall", groupId: "42", userId: "2000", messageId: "m-9" });
  const stringIds = parseGroupNotice(notice("group_card", { user_id: "2000", card_old: "a", card_new: "b", group_id: "100200300" }), NOW);
  assert.deepEqual(stringIds, { at: NOW, kind: "group_card", groupId: "100200300", userId: "2000", cardOld: "a", cardNew: "b" });
  const defaulted = parseGroupNotice(notice("group_admin", { sub_type: "set", user_id: 2000 }));
  assert.ok(defaulted);
  assert.ok(Math.abs(defaulted.at - Date.now()) < 5_000, "now 缺省 = Date.now()");
});

test("parseGroupNotice：非群通知、未知 notice_type / sub_type、非 notice 帧、畸形帧一律 null 且不抛错", () => {
  // 缺 group_id（好友撤回 / 私聊事件）与非法群号
  assert.equal(parseGroupNotice({ post_type: "notice", notice_type: "group_recall", user_id: 1, message_id: 2 }, NOW), null);
  assert.equal(parseGroupNotice({ post_type: "notice", notice_type: "friend_recall", user_id: 1, message_id: 2 }, NOW), null);
  assert.equal(parseGroupNotice({ post_type: "notice", notice_type: "friend_add", user_id: 1 }, NOW), null);
  assert.equal(parseGroupNotice(notice("group_recall", { group_id: "abc" }), NOW), null);
  assert.equal(parseGroupNotice(notice("group_recall", { group_id: null }), NOW), null);
  assert.equal(parseGroupNotice(notice("group_recall", { group_id: -1 }), NOW), null);
  // 未知 notice_type 与未知 notify 子类型（含原型链键：普通对象查表会被 constructor / toString 等键误命中）
  assert.equal(parseGroupNotice(notice("hive_get", {}), NOW), null);
  assert.equal(parseGroupNotice(notice("notify", { sub_type: "profile_like", user_id: 1 }), NOW), null);
  assert.equal(parseGroupNotice(notice("notify", { user_id: 1 }), NOW), null);
  for (const protoKey of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    assert.equal(parseGroupNotice(notice(protoKey, {}), NOW), null, `notice_type=${protoKey} 必须拒绝`);
    assert.equal(parseGroupNotice(notice("notify", { sub_type: protoKey, user_id: 1 }), NOW), null, `sub_type=${protoKey} 必须拒绝`);
  }
  // post_type 不是 notice（消息帧恰好带 notice_type 也拒）
  assert.equal(parseGroupNotice(notice("group_ban", { post_type: "message", sub_type: "ban" }), NOW), null);
  // 畸形帧：null / 数组 / 标量 / 字段类型错乱，都不得抛错
  for (const bad of [null, undefined, [], "x", 42, { notice_type: 42 }, { post_type: "notice", notice_type: "group_ban", group_id: 42, user_id: {}, duration: "abc", likes: "nope", raw_info: {} }]) {
    assert.doesNotThrow(() => parseGroupNotice(bad as Record<string, unknown>, NOW));
  }
  assert.equal(parseGroupNotice(null as unknown as Record<string, unknown>, NOW), null);
  const weird = parseGroupNotice({ post_type: "notice", notice_type: "group_ban", group_id: 42, user_id: {}, duration: "abc", likes: "nope", raw_info: {} }, NOW);
  assert.deepEqual(weird, { at: NOW, kind: "group_ban", groupId: "42" }, "类型错乱的字段按缺失处理");
});

test("parseGroupNotice：巨型载荷机械截断——raw_info ≤ 2000、likes ≤ 50、名称类字段 ≤ 500", () => {
  const likes = Array.from({ length: 80 }, (_, i) => ({ user_id: 10_000 + i, emoji_id: "66" }));
  const poke = parseGroupNotice(
    notice("notify", { sub_type: "poke", user_id: 2000, target_id: 1000, raw_info: "戳".repeat(5000) }),
    NOW,
  );
  assert.ok(poke);
  assert.equal(poke.rawInfo!.length, 2000);
  assert.equal(Array.from(poke.rawInfo!).length, 2000, "按码点截断");
  const like = parseGroupNotice(notice("group_msg_emoji_like", { message_id: 7, sender_id: 2000, likes }), NOW);
  assert.ok(like);
  assert.equal(like.likes!.length, 50, "likes 截断到 50 项");
  assert.equal(like.likes![0]!.userId, "10000");
  assert.equal(like.likes![49]!.userId, "10049");
  const names = parseGroupNotice(
    notice("group_card", { user_id: 2000, card_old: "旧".repeat(600), card_new: "新".repeat(501) }),
    NOW,
  );
  assert.ok(names);
  assert.equal(names.cardOld!.length, 500);
  assert.equal(names.cardNew!.length, 500);
  const title = parseGroupNotice(notice("notify", { sub_type: "title", user_id: 2000, title: "🏆".repeat(520) }), NOW);
  assert.ok(title);
  assert.equal(Array.from(title.title!).length, 500, "emoji 按码点截断不切断代理对");
  const group = parseGroupNotice(notice("notify", { sub_type: "group_name", user_id: 1, name_new: "群".repeat(700) }), NOW);
  assert.equal(group!.nameNew!.length, 500);
  const upload = parseGroupNotice(notice("group_upload", { user_id: 2000, file: { id: "f", name: "f".repeat(900) } }), NOW);
  assert.equal(upload!.fileName!.length, 500);
  // file 缺失 / 非对象不抛错，只省略 fileName
  assert.deepEqual(parseGroupNotice(notice("group_upload", { user_id: 2000 }), NOW), { at: NOW, kind: "group_upload", groupId: "42", userId: "2000" });
});

// ─── onGroupNotice 钩子：与 group_upload 视频、poke 回戳同帧共存 ───

/** 假 WebSocket：connect() 立刻打开；测试用 receive() 喂帧。 */
class FakeSocket {
  static last: FakeSocket | undefined;
  readyState = 1;
  #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  sent: string[] = [];

  constructor(_url: string) {
    FakeSocket.last = this;
    queueMicrotask(() => this.#fire("open", {}));
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((l) => l !== listener));
  }

  receive(frame: unknown): void {
    this.#fire("message", { data: JSON.stringify(frame) });
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.readyState = 3;
  }

  #fire(type: string, event: { data?: unknown }): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("onGroupNotice 抛错不阻断同帧链路：group_upload 视频照常转消息投递入站，notify/poke 照常回戳；错误只记日志", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-notice-"));
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((item) => (item instanceof Error ? item.message : String(item))).join(" "));
  };
  const seen: IncomingMessage[] = [];
  const pokes: { groupId: number; userId: number }[] = [];
  let notices = 0;
  try {
    const bot = new OneBot("ws://fake", undefined, mediaRoot, {
      videoGroupAllowed: () => true,
      onGroupNotice: () => {
        notices += 1;
        throw new Error("磁盘满");
      },
      onPoke: (event) => {
        pokes.push(event);
      },
    });
    await bot.connect();
    bot.onMessage((msg) => seen.push(msg));
    const socket = FakeSocket.last!;

    // 白名单群的群文件视频上传：notice 先进 onGroupNotice（抛错），随后照常转成入站消息
    socket.receive({
      post_type: "notice",
      self_id: 1000,
      notice_type: "group_upload",
      group_id: 42,
      user_id: 2000,
      file: { id: "f1", name: "cat.mp4", size: 1024, busid: 1 },
    });
    // 戳一戳：onGroupNotice 同样抛错，1 秒后照常回戳
    socket.receive({
      post_type: "notice",
      self_id: 1000,
      notice_type: "notify",
      sub_type: "poke",
      group_id: 42,
      user_id: 2000,
      target_id: 1000,
    });
    // 一条普通群消息：不经 onGroupNotice，照常入站
    socket.receive({
      post_type: "message",
      self_id: 1000,
      message_type: "group",
      group_id: 42,
      user_id: 2000,
      message_id: 8,
      sender: { nickname: "张三" },
      message: [{ type: "text", data: { text: "视频好看" } }],
    });

    await settle();
    t.mock.timers.tick(1_000);
    await settle();

    assert.equal(notices, 2, "两条群 notice 都先经过了 onGroupNotice");
    assert.equal(errors.length, 2, "回调抛错逐次记日志");
    assert.ok(errors.every((line) => line.includes("群通知采集失败") && line.includes("磁盘满")));
    assert.equal(seen.length, 2, "视频转消息 + 普通消息都照常投递入站");
    assert.equal(seen[0]!.videos?.length, 1, "group_upload 视频照常登记为视频附件");
    assert.equal(seen[0]!.chatKey, "qq:group:42");
    assert.equal(seen[0]!.userId, 2000, "IncomingMessage.userId 保持 QQ 侧 number 口径（适配器转 ChannelMessage 时才转 string）");
    assert.equal(seen[1]!.text, "视频好看");
    assert.deepEqual(pokes, [{ groupId: 42, userId: 2000 }], "poke 回戳照常触发");
    bot.close();
  } finally {
    console.error = originalError;
    globalThis.WebSocket = original;
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("未注入 onGroupNotice 时 notice 链路零变化：poke 照常回戳、群上传视频照常入站、不报错", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-notice-plain-"));
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  const seen: IncomingMessage[] = [];
  const pokes: number[] = [];
  try {
    const bot = new OneBot("ws://fake", undefined, mediaRoot, {
      videoGroupAllowed: () => true,
      onPoke: (event) => {
        pokes.push(event.userId);
      },
    });
    await bot.connect();
    bot.onMessage((msg) => seen.push(msg));
    const socket = FakeSocket.last!;
    socket.receive({ post_type: "notice", self_id: 1000, notice_type: "notify", sub_type: "poke", group_id: 42, user_id: 2000, target_id: 1000 });
    socket.receive({ post_type: "notice", self_id: 1000, notice_type: "group_upload", group_id: 42, user_id: 2000, file: { id: "f1", name: "cat.mp4" } });
    await settle();
    t.mock.timers.tick(1_000);
    await settle();
    assert.deepEqual(pokes, [2000]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.videos?.length, 1);
    assert.deepEqual(errors, []);
    bot.close();
  } finally {
    console.error = originalError;
    globalThis.WebSocket = original;
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});
