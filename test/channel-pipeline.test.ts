/**
 * 平台无关管线（Task 2）：门外规则闸、10 秒静默合并、自由拍、宵禁与消息渲染上提到 src/channel/。
 *
 * 这些模块原先住在 src/qq/ 并以 `qq:group:` 前缀正则与数字 userId 判定；上提后必须对
 * `wechat:group:room1@chatroom` 与字符串 userId（`wxid_abc`）照常工作，QQ 的数字 id 与
 * `qq:group:123` 行为逐字不变（src/qq/* 只剩薄 re-export）。src/channel/ 零 ../qq/ 导入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatChatKey } from "../src/channel/address.ts";
import { createDebouncer, type PendingBurst } from "../src/channel/debounce.ts";
import { createEngageNext, engageGroupsIncludes, type EngageShardItem } from "../src/channel/engage-next.ts";
import { engageModeOf } from "../src/channel/engage-mode.ts";
import { createGate } from "../src/channel/gate.ts";
import { renderMessageList } from "../src/channel/model-input.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";
import { isCurfewAt } from "../src/channel/curfew.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import * as channelCurfew from "../src/channel/curfew.ts";
import * as channelEngageMode from "../src/channel/engage-mode.ts";
import * as channelEngageNext from "../src/channel/engage-next.ts";
import * as channelGate from "../src/channel/gate.ts";
import * as channelModelInput from "../src/channel/model-input.ts";
import * as qqCurfew from "../src/qq/curfew.ts";
import * as qqEngageMode from "../src/qq/engage-mode.ts";
import * as qqEngageNext from "../src/qq/engage-next.ts";
import * as qqGate from "../src/qq/gate.ts";
import * as qqModelInput from "../src/qq/model-input.ts";

const CHANNEL_DIR = fileURLToPath(new URL("../src/channel/", import.meta.url));

function channelMessage(platform: "qq" | "wechat", kind: "group" | "private", id: string, userId: string, text: string): ChannelMessage {
  return {
    chatKey: formatChatKey(platform, kind, id),
    platform,
    kind,
    ...(kind === "group" ? { groupId: id } : {}),
    userId,
    nickname: `nick_${userId}`,
    text,
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
  };
}

test("gate 微信私聊：主人放行、陌生人拒掉、QQ 主人号不算微信主人", async () => {
  const gate = createGate({
    masters: { qq: "1001", wechat: "wx_master" },
    groupsByPlatform: { qq: ["42"], wechat: ["room1@chatroom"] },
  });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "wechat:private:wx_master", mentionsBot: false } }), { enter: true, reason: "private" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "wechat:private:wx_stranger", mentionsBot: false } }), { enter: false, reason: "stranger_private" });
  assert.deepEqual(
    await gate.decide({ msg: { chatKey: "wechat:private:1001", mentionsBot: false } }),
    { enter: false, reason: "stranger_private" },
    "QQ 主人号发到微信私聊拒掉",
  );
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:private:1001#默认", mentionsBot: false } }), { enter: true, reason: "private" });
});

test("gate 微信预留群聊：白名单内 @ 必答，白名单外拒掉", async () => {
  const gate = createGate({
    masters: { wechat: "wx_master" },
    groupsByPlatform: { qq: ["42"], wechat: ["room1@chatroom"] },
  });
  const mentioned = await gate.decide({ msg: { chatKey: "wechat:group:room1@chatroom", mentionsBot: true } });
  assert.deepEqual(mentioned, { enter: true, reason: "mentioned" });
  const pass = await gate.decide({ msg: { chatKey: "wechat:group:room1@chatroom", mentionsBot: false } });
  assert.deepEqual(pass, { enter: true, reason: "free_pass" });
  const outside = await gate.decide({ msg: { chatKey: "wechat:group:room2@chatroom", mentionsBot: true } });
  assert.deepEqual(outside, { enter: false, reason: "group_not_allowed" });
  const crossPlatform = await gate.decide({ msg: { chatKey: "wechat:group:42", mentionsBot: true } });
  assert.deepEqual(crossPlatform, { enter: false, reason: "group_not_allowed" }, "QQ 群号不能借用为微信群白名单");
  const invalid = await gate.decide({ msg: { chatKey: "worker:news", mentionsBot: true } });
  assert.deepEqual(invalid, { enter: false, reason: "group_not_allowed" }, "非法键 fail closed");
});

test("gate 旧形态（master 字符串 + groups）保持 QQ 行为逐字不变", async () => {
  const gate = createGate({ master: "1000", groups: ["42"] });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:private:1000", mentionsBot: false } }), { enter: true, reason: "private" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:private:2000", mentionsBot: false } }), { enter: false, reason: "stranger_private" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:group:42", groupId: 42, mentionsBot: true } }), { enter: true, reason: "mentioned" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:group:99", groupId: 99, mentionsBot: true } }), { enter: false, reason: "group_not_allowed" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:group:42", groupId: 42, mentionsBot: false, repliedForward: true } }), { enter: false, reason: "next_pending" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "qq:group:42", groupId: 42, mentionsBot: false } }), { enter: true, reason: "free_pass" });
  // 旧形态只认 QQ：QQ 群号不能放行同号的微信群，QQ 主人号也不是微信主人
  assert.deepEqual(await gate.decide({ msg: { chatKey: "wechat:group:42", mentionsBot: true } }), { enter: false, reason: "group_not_allowed" });
  assert.deepEqual(await gate.decide({ msg: { chatKey: "wechat:private:1000", mentionsBot: false } }), { enter: false, reason: "stranger_private" });
});

test("debounce：字符串 userId 与微信群键正确聚合 15 秒静默窗口", () => {
  const flushed: PendingBurst[] = [];
  const timers: { flush: () => void; ms: number }[] = [];
  let now = 1_000;
  const debouncer = createDebouncer({
    now: () => now,
    setTimer: (flush, ms) => {
      timers.push({ flush, ms });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      timers.length = 0;
    },
    onFlush: (burst) => {
      flushed.push(burst);
    },
  });
  const chatKey = "wechat:group:room1@chatroom";
  const first = channelMessage("wechat", "group", "room1@chatroom", "wxid_abc", "hello");
  const second = channelMessage("wechat", "group", "room1@chatroom", "wxid_abc", "world");
  const burst = debouncer.push({ msg: first, text: "hello" });
  assert.equal(burst.userId, "wxid_abc");
  assert.equal(burst.chatKey, chatKey);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 15_000);
  const merged = debouncer.push({ msg: second, text: "world" });
  assert.equal(merged, burst, "同一发送者 15 秒内并进同一组");
  assert.deepEqual(burst.messages.map((m) => m.text), ["hello", "world"]);
  assert.equal(debouncer.pending(chatKey, "wxid_abc"), burst);
  assert.equal(debouncer.pending(chatKey, "wxid_other"), undefined);
  assert.equal(debouncer.pending("wechat:group:room2@chatroom", "wxid_abc"), undefined, "不同群不并窗");

  now = 11_000;
  timers[0]!.flush();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]!.anchor, second, "最后一条是锚点");
  assert.equal(debouncer.pending(chatKey, "wxid_abc"), undefined, "冲刷后清空");
});

test("debounce：QQ 数字 userId 与字符串形式互相等价，drop / pending 归一化", () => {
  const debouncer = createDebouncer({
    now: () => 0,
    setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => {},
    onFlush: () => {},
  });
  const msg = { ...channelMessage("qq", "group", "42", "10001", "hi"), userId: 10001 } as unknown as ChannelMessage & { userId: number };
  debouncer.push({ msg: msg as unknown as ChannelMessage, text: "hi" });
  assert.equal(debouncer.pending("qq:group:42", 10001)?.userId, 10001);
  assert.equal(debouncer.pending("qq:group:42", "10001"), debouncer.pending("qq:group:42", 10001), "数字与字符串 userId 指向同一组");
  assert.equal(debouncer.drop("qq:group:42", "10001"), true);
  assert.equal(debouncer.pending("qq:group:42", 10001), undefined);
  assert.equal(debouncer.drop("qq:group:42", 10001), false, "已丢弃再 drop 返回 false");
});

test("engage-mode / engage-next：QQ 与微信群键都识别，平台隔离", () => {
  const groupsByPlatform = { qq: ["123"], wechat: ["room1@chatroom"] };
  assert.equal(engageModeOf("qq:group:123", ["123"]), "free");
  assert.equal(engageModeOf("qq:group:123#鲸鱼娘", ["123"]), "free");
  assert.equal(engageModeOf("qq:group:124", ["123"]), "legacy");
  assert.equal(engageModeOf("qq:private:123", ["123"]), "legacy");
  assert.equal(engageModeOf("wechat:group:room1@chatroom", groupsByPlatform), "free");
  assert.equal(engageModeOf("wechat:group:room1@chatroom#爱莉希雅", groupsByPlatform), "free");
  assert.equal(engageModeOf("wechat:private:123", groupsByPlatform), "legacy");
  assert.equal(engageModeOf("qq:group:123", { wechat: ["123"] }), "legacy", "微信群名单放行不了 QQ 群");

  assert.equal(engageGroupsIncludes(["123"], "qq:group:123#鲸鱼娘"), true, "旧形态 (groups, chatKey) 参数顺序不变");
  assert.equal(engageGroupsIncludes(["123"], "wechat:group:123"), false);
  assert.equal(engageGroupsIncludes(groupsByPlatform, "wechat:group:room1@chatroom"), true);
  assert.equal(engageGroupsIncludes(groupsByPlatform, "wechat:group:room2@chatroom"), false);
  assert.equal(engageGroupsIncludes(groupsByPlatform, "qq:private:123"), false);
  assert.equal(engageGroupsIncludes([], "qq:group:123"), false);
});

test("engage-next：字符串 userId 的微信 shard 照常收集并在拍到期提交", async () => {
  const shards: { chatKey: string; messages: readonly EngageShardItem[] }[] = [];
  // 显式白天本地时间：宵禁判定按本机时区取小时，不能再依赖 `new Date(0)` 的时区巧合
  const base = new Date(2026, 11, 8, 10, 0).getTime();
  let now = base;
  let timer: { flush: () => void } | undefined;
  const engage = createEngageNext({
    groups: () => ["qq:group:123", "wechat:group:room1@chatroom"],
    busy: () => false,
    onShard: (chatKey, messages) => {
      shards.push({ chatKey, messages });
    },
    config: () => ({ freeSeconds: 1, freeBrowsePerHour: 0, freeBatchMax: 50 }),
    now: () => now,
    setTimer: (flush) => {
      timer = { flush };
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      timer = undefined;
    },
    tickMs: 1_000,
    random: () => 0.99,
  });
  engage.start();
  assert.equal(engage.collectShard("wechat:group:room1@chatroom", { userId: "wxid_abc", nickname: "A", text: "hi", at: 100 }), true);
  assert.equal(engage.collectShard("qq:group:123", { userId: 10001, nickname: "B", text: "yo", at: 200 }), true);
  now = base + 1_001;
  timer!.flush();
  await Promise.resolve();
  assert.deepEqual(shards.map((s) => [s.chatKey, s.messages.map((m) => String(m.userId))]), [
    ["qq:group:123", ["10001"]],
    ["wechat:group:room1@chatroom", ["wxid_abc"]],
  ]);
  engage.stop();
});

test("model-input：平台无关渲染接受字符串与数字 userId", () => {
  const messages = { ...loadDefaultMessages(), message_master: "[主人]" };
  const text = renderMessageList(
    [
      { userId: "wxid_abc", nickname: "A", text: "hi", mentionsBot: false, replyIds: [], master: false, watched: false },
      { userId: 10001, nickname: "B", text: "yo", mentionsBot: true, replyIds: [], master: true, watched: false },
    ],
    messages,
    "group",
  );
  assert.ok(text.includes("A(wxid_abc): hi"));
  assert.ok(text.includes("[主人] B(10001): yo"));
  assert.equal(isCurfewAt(new Date(2026, 11, 8, 3, 0).getTime()), true);
  assert.equal(isCurfewAt(new Date(2026, 11, 8, 10, 0).getTime()), false);
});

test("src/qq/ 的对应模块是 src/channel/ 的薄 re-export（同一实现）", () => {
  assert.equal(qqGate.createGate, channelGate.createGate);
  assert.equal(qqCurfew.isCurfewAt, channelCurfew.isCurfewAt);
  assert.equal(qqEngageMode.engageModeOf, channelEngageMode.engageModeOf);
  assert.equal(qqEngageNext.createEngageNext, channelEngageNext.createEngageNext);
  assert.equal(qqEngageNext.engageGroupsIncludes, channelEngageNext.engageGroupsIncludes);
  assert.equal(qqModelInput.renderMessageList, channelModelInput.renderMessageList);
});

test("src/channel/ 零 ../qq/ 导入（严格单向依赖）", () => {
  const offenders: string[] = [];
  for (const name of readdirSync(CHANNEL_DIR)) {
    if (!name.endsWith(".ts")) continue;
    const source = readFileSync(join(CHANNEL_DIR, name), "utf8");
    if (/from\s+"\.\.\/qq\//.test(source)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});
