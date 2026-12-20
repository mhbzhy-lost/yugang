/**
 * 同源初始会话 Prompt 观测 · ~token 估算与默认夹具。
 *
 * 为 `inspectInitialSessionPrompt` 提供缺省 GroupProfile / 特别关注 / 记忆夹具，
 * 以及全部观测视图共用的 ~token 估算口径；纯函数、零 I/O。
 */
import { parseChatAddress } from "../../channel/address.ts";
import type { GroupProfile } from "../../harness.ts";
import { emptyMemory, type MemoryState } from "../../memory/index.ts";
import type { WatchedPerson } from "../../store.ts";

/** 估算 token 数：CJK 字符按 ~1.5 字/tok，ASCII/其它按 ~4 字/tok。 */
export function estimateApproxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

/** 构造默认群档案夹具（用于冷启动 group 会话）。 */
export function defaultGroupProfileFixture(chatKey: string, master: string): GroupProfile {
  const parsed = parseChatAddress(chatKey);
  const groupId = parsed?.id ?? "10001";
  return {
    groupId,
    count: 42,
    master,
    members: [
      { nickname: "主人", userId: master },
      { nickname: "张三", userId: "100001" },
      { nickname: "李四", userId: "100002" },
    ],
  };
}

/** 构造默认特别关注夹具（--with-watched 时使用）。 */
export function defaultWatchedFixture(now = 1_700_000_000_000): WatchedPerson[] {
  return [
    { userId: "100001", name: "张三", note: "群里老熟人，爱发猫图", at: now },
  ];
}

/** 构造默认记忆夹具（--with-memory 时使用）。 */
export function defaultMemoryFixture(now = 1_700_000_000_000): MemoryState {
  const state = emptyMemory();
  state.people["100001"] = {
    subject: "100001",
    names: ["张三"],
    facts: [
      {
        id: "f-inspect-1",
        subject: "100001",
        text: "养了两只橘猫，经常半夜发猫片",
        at: now - 86_400_000,
        source: "stated",
        hits: 1,
      },
    ],
    catchphrases: [],
    updatedAt: now - 86_400_000,
  };
  state.lore = [
    {
      id: "l-inspect-1",
      keys: ["晚上", "吃什么", "新番"],
      text: "群里每周五晚上常约着聊新番和独立游戏",
      kind: "rule",
      at: now - 86_400_000,
      hits: 1,
    },
  ];
  state.cards = [
    {
      id: "c-inspect-1",
      at: now - 86_400_000,
      text: "上次群里一起讨论晚饭去哪家拉面馆，张三强烈推荐豚骨拉面",
      importance: 4,
      keys: ["晚饭", "吃什么", "拉面"],
      subjects: ["100001"],
    },
  ];
  return state;
}
