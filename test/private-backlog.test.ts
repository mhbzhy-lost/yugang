import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelMessage } from "../src/channel/types.ts";
import {
  PRIVATE_BACKLOG_MAX,
  createPrivateBacklog,
  type PrivateBacklogEntry,
} from "../src/inbound/private-backlog.ts";

function makeEntry(seq: number, text: string, opts?: { messageId?: string }): PrivateBacklogEntry {
  const msg: ChannelMessage = {
    platform: "qq",
    chatKey: "qq:private:1000101",
    kind: "private",
    userId: "1000101",
    nickname: "小明",
    text,
    messageId: opts?.messageId ?? String(seq),
    arrivalSeq: seq,
    mentionsBot: false,
    replyIds: [],
    images: [],
    videos: [],
    cards: [],
  };
  return {
    msg,
    burstText: text,
    memoryText: text,
  };
}

test("按到达序 push 并原子 take 清空，同时正确更新 has/hasAny/hasPendingWork", () => {
  const backlog = createPrivateBacklog();
  const chatKey = "qq:private:1000101";

  assert.equal(backlog.has(chatKey), false);
  assert.equal(backlog.hasAny(), false);
  assert.equal(backlog.hasPendingWork(), false);

  assert.deepEqual(backlog.push(chatKey, makeEntry(1, "第一条")), { size: 1, dropped: 0 });
  assert.deepEqual(backlog.push(chatKey, makeEntry(2, "第二条")), { size: 2, dropped: 0 });

  assert.equal(backlog.has(chatKey), true);
  assert.equal(backlog.hasAny(), true);
  assert.equal(backlog.hasPendingWork(), true);

  const taken = backlog.take(chatKey);
  assert.deepEqual(
    taken.map((e) => e.burstText),
    ["第一条", "第二条"],
  );
  assert.equal(backlog.has(chatKey), false);
  assert.equal(backlog.hasAny(), false);
  assert.equal(backlog.hasPendingWork(), false);
  assert.deepEqual(backlog.take(chatKey), []);
});

test("超出 maxPerChat（默认 PRIVATE_BACKLOG_MAX）时丢弃最旧条目并返回 dropped", () => {
  assert.equal(PRIVATE_BACKLOG_MAX, 20);
  const backlog = createPrivateBacklog({ maxPerChat: 3 });
  const chatKey = "qq:private:1000101";

  assert.deepEqual(backlog.push(chatKey, makeEntry(1, "m1")), { size: 1, dropped: 0 });
  assert.deepEqual(backlog.push(chatKey, makeEntry(2, "m2")), { size: 2, dropped: 0 });
  assert.deepEqual(backlog.push(chatKey, makeEntry(3, "m3")), { size: 3, dropped: 0 });
  assert.deepEqual(backlog.push(chatKey, makeEntry(4, "m4")), { size: 3, dropped: 1 });
  assert.deepEqual(backlog.push(chatKey, makeEntry(5, "m5")), { size: 3, dropped: 1 });

  const taken = backlog.take(chatKey);
  assert.deepEqual(
    taken.map((e) => e.burstText),
    ["m3", "m4", "m5"],
  );
});

test("markPreparing 同步占位防重入并驱动 isPreparing/hasPreparing/hasPendingWork", () => {
  const backlog = createPrivateBacklog();
  const chatKey = "qq:private:1000101";

  assert.equal(backlog.isPreparing(chatKey), false);
  assert.equal(backlog.hasPreparing(), false);
  assert.equal(backlog.hasPendingWork(), false);

  assert.equal(backlog.markPreparing(chatKey), true);
  assert.equal(backlog.markPreparing(chatKey), false);
  assert.equal(backlog.isPreparing(chatKey), true);
  assert.equal(backlog.hasPreparing(), true);
  assert.equal(backlog.hasPendingWork(), true);

  backlog.clearPreparing(chatKey);
  assert.equal(backlog.isPreparing(chatKey), false);
  assert.equal(backlog.hasPreparing(), false);
  assert.equal(backlog.hasPendingWork(), false);
});

test("scrubMessage 按 messageId（归一化）或 arrivalSeq 精确剔除，空队列自动移除", () => {
  const backlog = createPrivateBacklog();
  const chatKey = "qq:private:1000101";

  backlog.push(chatKey, makeEntry(10, "a", { messageId: "1001" }));
  backlog.push(chatKey, makeEntry(11, "b", { messageId: "1002" }));
  backlog.push(chatKey, makeEntry(12, "c", { messageId: "1003" }));

  assert.equal(backlog.scrubMessage(chatKey, 1002), true);
  assert.equal(backlog.scrubMessage(chatKey, "9999"), false);
  assert.equal(backlog.scrubMessage(chatKey, undefined, 10), true);
  assert.equal(backlog.scrubMessage(chatKey, "1003"), true);

  assert.equal(backlog.has(chatKey), false);
  assert.equal(backlog.hasAny(), false);
  assert.equal(backlog.hasPendingWork(), false);
});

test("clearChat 按会话隔离清理，clearAll 清空所有队列而不抹掉在途 preparing", () => {
  const backlog = createPrivateBacklog();
  const chatA = "qq:private:1000101";
  const chatB = "qq:private:1000102";

  backlog.push(chatA, makeEntry(1, "a1"));
  backlog.push(chatA, makeEntry(2, "a2"));
  backlog.push(chatB, makeEntry(3, "b1"));
  backlog.markPreparing(chatA);

  assert.equal(backlog.clearChat(chatA), 2);
  assert.equal(backlog.has(chatA), false);
  assert.equal(backlog.has(chatB), true);
  assert.equal(backlog.isPreparing(chatA), true);

  backlog.clearAll();
  assert.equal(backlog.hasAny(), false);
  assert.equal(backlog.isPreparing(chatA), true);
  assert.equal(backlog.hasPendingWork(), true);

  backlog.clearPreparing(chatA);
  assert.equal(backlog.hasPendingWork(), false);
});
