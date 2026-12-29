/**
 * 门：next-only 判定单一权威套件（2026-11 起 legacy 搭话判定已下线，限流/随机门/回复合集不再参与）。
 *  - 私聊只认主人，陌生人一律不进
 *  - 群里任何人 @（含裸 @、@ 且回复合集）硬通行，零模型调用；@ 优先于一切窗口与合集判定
 *  - 引用合集 / 自带合集无 @ 一律拒（不展开、不进模型）；普通回复（replyIds）不改变闸语义
 *  - 特别关注判定已随 legacy 删除：非 @ 群消息一律走自由拍收集器
 *  - 其余非 @ 群消息按开窗两态：open → free_pass，closed / 未跟踪 → next_pending
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGate, type GateOptions } from "../src/channel/gate.ts";
import type { IncomingMessage } from "../src/qq/onebot.ts";

const MASTER = "1000";

function msg(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    chatKey: "qq:group:42",
    groupId: 42,
    userId: 2000,
    nickname: "张三",
    text: "今天好热",
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    ...over,
  };
}

function build(over: Partial<GateOptions> = {}) {
  return createGate({
    masters: { qq: MASTER },
    groupsByPlatform: { qq: [] },
    ...over,
  });
}

test("陌生人私聊不进，主人的私聊直接进", async () => {
  const gate = build();
  const stranger = await gate.decide({ msg: msg({ chatKey: "qq:private:2000" }) });
  assert.equal(stranger.enter, false);
  assert.equal(stranger.reason, "stranger_private");

  const master = await gate.decide({ msg: msg({ chatKey: "qq:private:1000", userId: 1000 }) });
  assert.equal(master.enter, true);
  assert.equal(master.reason, "private");
});

test("任何群友 @ 都硬通行", async () => {
  const gate = build();
  const mentioned = await gate.decide({ msg: msg({ mentionsBot: true }) });
  assert.equal(mentioned.enter, true);
  assert.equal(mentioned.reason, "mentioned");
});

test("自由模式：GROUPS 群非 @ 一律 free_pass（无 closed/open 相位）", async () => {
  const gate = build();
  const passed = await gate.decide({ msg: msg() });
  assert.equal(passed.enter, true);
  assert.equal(passed.reason, "free_pass");
  // 无相位可翻：重复判定稳定
  const again = await gate.decide({ msg: msg() });
  assert.equal(again.enter, true);
  assert.equal(again.reason, "free_pass");
});

test("群白名单照旧拒掉名单外的群", async () => {
  const gate = build({ groupsByPlatform: { qq: ["42"] } });
  const other = await gate.decide({ msg: msg({ groupId: 99, chatKey: "qq:group:99" }) });
  assert.equal(other.enter, false);
  assert.equal(other.reason, "group_not_allowed");
});

test("必答闸严格回归只有 @：非 @（含引用）走 free_pass；合集硬闸仍拦 next_pending；真 @ 返回 mentioned", async () => {
  const gate = build();
  // 非 @ 群消息（即使历史上曾传过 repliedToBot 字段，运行时也不再直通必答）
  assert.deepEqual(
    await gate.decide({ msg: { ...msg(), mentionsBot: false, ...({ repliedToBot: true } as object) } }),
    { enter: true, reason: "free_pass" },
  );
  // 引用合集仍被合集硬闸拦截
  assert.deepEqual(
    await gate.decide({ msg: { ...msg(), mentionsBot: false, repliedForward: true } }),
    { enter: false, reason: "next_pending" },
  );
  // 自带合集同理
  assert.deepEqual(
    await gate.decide({ msg: { ...msg(), mentionsBot: false, forwardIds: ["f1"] } }),
    { enter: false, reason: "next_pending" },
  );
  // 真 @ 返回 mentioned
  assert.deepEqual(
    await gate.decide({ msg: { ...msg(), mentionsBot: true } }),
    { enter: true, reason: "mentioned" },
  );
  // 默认非 @ 照常 free_pass
  assert.deepEqual(await gate.decide({ msg: msg() }), { enter: true, reason: "free_pass" });
});

test("@ 优先于回复合集：@ + repliedForward 必须 mentioned；普通 replyIds 回复仍走 free_pass", async () => {
  const gate = build();
  // @ 且引用合集：@ 优先，展开语义不变
  const replyWithAt = await gate.decide({ msg: msg({ mentionsBot: true, repliedForward: true }) });
  assert.equal(replyWithAt.enter, true, "@ 优先于回复合集，展开语义不变");
  assert.equal(replyWithAt.reason, "mentioned");

  // 普通回复（不是合集）不改变闸语义：非 @ 走自由拍收集器
  const plain = await gate.decide({ msg: msg({ replyIds: ["123"] }) });
  assert.equal(plain.enter, true);
  assert.equal(plain.reason, "free_pass");
});

test("特别关注者的非 @ 消息同样走自由拍（关注判定已不在闸内）", async () => {
  const gate = build();
  const passed = await gate.decide({ msg: msg({ userId: 3001 }) });
  assert.equal(passed.enter, true);
  assert.equal(passed.reason, "free_pass");
});
