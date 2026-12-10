import test from "node:test";
import assert from "node:assert/strict";
import { MemoryRecallCooldown, DEFAULT_MEMORY_COOLDOWN_TURNS } from "../src/memory/cooldown.ts";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";

const MESSAGES: Record<string, string> = {
  memory_recall_header: "[记忆参考] 以下仅供参考",
  memory_people_header: "【关于在场的人】",
  memory_mentioned_people_header: "【提到的其他人】",
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

test("基础冷却窗口：第 1 轮注入，第 2–5 轮跳过，第 6 轮恢复，reset 立即清零", async () => {
  assert.equal(DEFAULT_MEMORY_COOLDOWN_TURNS, 4);
  const cooldown = new MemoryRecallCooldown();
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["小明"],
        facts: [{ id: "f-1", subject: "qq:1", text: "爱吃火锅", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
    },
    lore: [{ id: "l-1", keys: ["火锅"], text: "群里约饭固定项目", kind: "word", at: 100, hits: 1 }],
  };
  const scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "今晚吃火锅" };

  // 第 1 轮命中
  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r1?.includes("爱吃火锅"));
  assert.ok(r1?.includes("群里约饭固定项目"));

  // 第 2–5 轮全部冷却跳过
  for (let round = 2; round <= 5; round++) {
    const r = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
    assert.equal(r, undefined, `第 ${round} 轮仍在冷却期内应跳过`);
  }

  // 第 6 轮冷却到期恢复
  const r6 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r6?.includes("爱吃火锅"));
  assert.ok(r6?.includes("群里约饭固定项目"));

  // reset 立即清零，下一轮立刻恢复
  cooldown.reset();
  const afterReset = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(afterReset?.includes("爱吃火锅"));
});

test("冷却腾出槽位：7 条规则命中 lore 第 1 轮出前 5 条，第 2 轮后 2 条自动顶上", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const lore = Array.from({ length: 7 }, (_, i) => ({
    id: `l-${i + 1}`,
    keys: ["开黑"],
    text: `开黑说法编号${i + 1}`,
    kind: "word" as const,
    at: 700 - i * 10,
    hits: 1,
  }));
  const state: MemoryState = { ...emptyMemory(), lore };
  const scope = { speakers: [], text: "今晚开黑吗" };

  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r1);
  assert.equal(r1.includes("开黑说法编号1"), true);
  assert.equal(r1.includes("开黑说法编号5"), true);
  assert.equal(r1.includes("开黑说法编号6"), false);

  const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r2, "第 2 轮应由第 6、7 条候补顶上");
  assert.equal(r2.includes("开黑说法编号1"), false);
  assert.equal(r2.includes("开黑说法编号6"), true);
  assert.equal(r2.includes("开黑说法编号7"), true);
});

test("尾裁丢弃的条目不得误记冷却，下一轮预算腾出后正常召回（Review Focus #1）", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const people: MemoryState["people"] = {};
  const speakers = [];
  for (let i = 1; i <= 5; i++) {
    const subject = `qq:${i}`;
    speakers.push({ subject, name: `群友${i}` });
    people[subject] = {
      subject,
      names: [`群友${i}`],
      facts: [
        { id: `f-${i}a`, subject, text: `这是群友${i}的一条比较长的背景事实甲说明文字内容补充字数`, at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 },
        { id: `f-${i}b`, subject, text: `这是群友${i}的一条比较长的背景事实乙说明文字内容补充字数`, at: Date.UTC(2026, 10, 2), source: "stated", hits: 1 },
        { id: `f-${i}c`, subject, text: `这是群友${i}的一条比较长的背景事实丙说明文字内容补充字数`, at: Date.UTC(2026, 10, 3), source: "stated", hits: 1 },
      ],
      style: "说话很风趣",
      catchphrases: ["稳如老狗"],
      updatedAt: 100,
    };
  }
  const state: MemoryState = {
    ...emptyMemory(),
    people,
    lore: [
      { id: "l-1", keys: ["团建"], text: "每年秋天去郊区露营烤肉的群传统说法补充说明长度", kind: "word", at: 200, hits: 1 },
    ],
    cards: [
      { id: "c-tail", at: Date.UTC(2026, 9, 15), text: "上次团建半夜搭帐篷下暴雨全员落汤鸡", importance: 5, keys: ["团建"], subjects: [] },
    ],
  };
  const scope = { speakers, text: "今年还搞团建吗" };

  // 第 1 轮：3 位在场人物已吃满 600 字预算，末尾 card 应被尾裁丢掉
  const r1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r1);
  assert.equal(r1.includes("群友1"), true);
  assert.equal(r1.includes("全员落汤鸡"), false, "第 1 轮末尾卡片应被 600 字预算尾裁");

  // 第 2 轮：前 3 位人物已进入冷却，第 1 轮被裁掉的卡片未记冷却，本轮立刻成功展示
  const r2 = await recallDynamicMemoryHint(state, scope, MESSAGES, { cooldown });
  assert.ok(r2);
  assert.equal(r2.includes("全员落汤鸡"), true, "上一轮被尾裁的卡片不得被误记冷却");
});

test("完整渲染内容指纹变更时立刻穿透冷却（fact 话题切换 & lore 更新）（Review Focus #2）", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["阿强"],
        facts: [
          { id: "f-old", subject: "qq:1", text: "在杭州做 iOS 客户端", at: Date.UTC(2026, 1, 1), source: "stated", hits: 1 },
          { id: "f-2", subject: "qq:1", text: "养了两只布偶猫", at: Date.UTC(2026, 8, 1), source: "stated", hits: 1 },
          { id: "f-3", subject: "qq:1", text: "刚换了静电容键盘", at: Date.UTC(2026, 9, 1), source: "stated", hits: 1 },
          { id: "f-4", subject: "qq:1", text: "本周在加班赶版本", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 },
        ],
        catchphrases: [],
        updatedAt: 100,
      },
    },
    lore: [{ id: "l-1", keys: ["暗语"], text: "旧版本含义", kind: "word", at: 100, hits: 1 }],
  };

  // 第 1 轮：普通闲聊，渲染阿强最新 3 条 + 暗语旧版本
  const r1 = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:1", name: "阿强" }], text: "聊聊暗语" },
    MESSAGES,
    { cooldown },
  );
  assert.ok(r1?.includes("本周在加班赶版本"));
  assert.ok(r1?.includes("旧版本含义"));

  // 第 2 轮：话题切到杭州 iOS（阿强渲染行内容变化），同时 lore text 更新为新版本
  const updatedState: MemoryState = {
    ...state,
    lore: [{ id: "l-1", keys: ["暗语"], text: "新版本含义", kind: "word", at: 200, hits: 2 }],
  };
  const r2 = await recallDynamicMemoryHint(
    updatedState,
    { speakers: [{ subject: "qq:1", name: "阿强" }], text: "聊聊暗语，杭州 ios 怎么样" },
    MESSAGES,
    { cooldown },
  );
  assert.ok(r2?.includes("在杭州做 iOS 客户端"), "人物渲染行变更应穿透冷却");
  assert.ok(r2?.includes("新版本含义"), "lore 内容变更应穿透冷却");
});

test("ambient 模式推进轮次衰减冷却但不污染在场人物冷却", async () => {
  const cooldown = new MemoryRecallCooldown(4);
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["小明"],
        facts: [{ id: "f-1", subject: "qq:1", text: "喜欢喝拿铁", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
    },
  };
  const scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "早上好" };

  // 先走一轮 ambient（跳过在场人物），下一轮 answer 仍应正常注入在场人物
  assert.equal(await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "ambient", cooldown }), undefined);
  const a1 = await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "answer", cooldown });
  assert.ok(a1?.includes("喜欢喝拿铁"));

  // 经过 4 次 ambient 轮次后，answer 轮在场人物冷却到期自动恢复
  for (let i = 0; i < 4; i++) {
    await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "ambient", cooldown });
  }
  const a2 = await recallDynamicMemoryHint(state, scope, MESSAGES, { mode: "answer", cooldown });
  assert.ok(a2?.includes("喜欢喝拿铁"));
});
