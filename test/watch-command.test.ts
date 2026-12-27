/**
 * `/关注` 机械命令（2026-12-22 回溯瘦身：watch 从主鱼工具面迁出为闸前机械命令，主人专属）：
 * - 解析（Review Focus #3）：`/关注列表` 先于 `/关注` 匹配；`/取消关注` 支持引用回复 / @某人 / 纯号码三种目标形态；
 *   手机 QQ 引用回复自动带上的被引作者 `@` 前缀只在精确匹配被引 userId 时剥离；
 * - 路由：①闸放行 → ③非主人静默 null → ⑦槽位同步 scrubRecentMessage、经 fish.harness.commit + tx.doc(WatchDoc, conv.id)
 *   写入当前活跃人格会话、经 groupMembersOf 校验并补 name、触发 onWatchChanged；
 * - 规则：主人关注自己拒绝、超 20 人 FIFO、私聊拒绝、移除不依赖群成员名单（目标退群后仍可取消）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { parseJsoncMessageTable } from "../src/prompt/jsonc.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import { isWatchCommandText, parseWatchCommand, runWatchCommand } from "../src/commands/watch.ts";
import { WatchDoc, type WatchedPerson } from "../src/store.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { Fish } from "../src/harness.ts";
import type { RecentChatMessage } from "../src/channel/debounce.ts";
import type { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import type { MemoryApprovalPreparation } from "../src/memory/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = loadPrompts(join(ROOT, "prompt")).messages;
const GROUP = "qq:group:10001";
const PRIVATE = "qq:private:1";
const MASTER = "1";

interface Member {
  userId: string;
  nickname: string;
}

interface Enqueued {
  id: unknown;
  payload: { key: string; items: unknown[]; quote?: boolean; quoteId?: string; quoteForce?: boolean };
}

function makeRig(options: { master?: string; members?: Member[]; people?: WatchedPerson[] } = {}) {
  const events: string[] = [];
  const enqueued: Enqueued[] = [];
  const scrubs: unknown[][] = [];
  const notified: Array<{ convId: string; people: readonly WatchedPerson[] }> = [];
  const watchDoc: { people: WatchedPerson[] } = { people: [...(options.people ?? [])] };
  const conv = {
    id: 7,
    context: async () => ({ entries: [] }),
    reset: async () => {},
  } as unknown as Conversation;
  const tx = {
    doc: async (doc: unknown, id: unknown) => {
      assert.equal(doc, WatchDoc, "写入必须经 tx.doc(WatchDoc, …)");
      events.push(`doc:${String(id)}`);
      return watchDoc;
    },
  };
  const fish = {
    prompts: { messages },
    harness: {
      commit: async (fn: (t: typeof tx) => Promise<void>) => {
        events.push("commit");
        await fn(tx);
      },
      snapshot: async (doc: unknown, id: unknown) => {
        assert.equal(doc, WatchDoc, "读名单必须经 snapshot(WatchDoc, …)");
        events.push(`snapshot:${String(id)}`);
        return watchDoc;
      },
      conversation: async () => undefined,
    },
    enqueue: async (id: unknown, payload: Enqueued["payload"]) => {
      events.push(`enqueue:${payload.key}`);
      enqueued.push({ id, payload });
    },
  } as unknown as Fish;

  const deps: CommandHandlerDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    homeDir: "/tmp",
    chatKeyFor: () => GROUP,
    mappingKeys: new Map<string, string>(),
    recent: new Map<string, readonly RecentChatMessage[]>(),
    publicizePendingForApproval: async () => ({ status: "ok" as const, preparation: {} as MemoryApprovalPreparation }),
    master: options.master ?? MASTER,
    drawGroups: new Set<string>(),
    conversationFor: async (chatKey: string) => {
      events.push(`conversationFor:${chatKey}`);
      return conv;
    },
    drainLoop: async () => {
      events.push("drain");
    },
    scrubRecentMessage: (...args: unknown[]) => {
      events.push("scrub");
      scrubs.push(args);
    },
    getLocalDrawStore: () => ({}) as LocalDrawSessionStore,
    drawEnabled: () => true,
    drawBackend: () => "anima",
    comfyUrl: () => undefined,
    localDrawLlmUrl: () => undefined,
    drawRemoteAbort: () => new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    mediaRoot: "/tmp",
    setLookDisabled: () => {},
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: true, entries: 3, chars: 100, tokens: 50 }),
    groupMembersOf: async (conversationId: string) => {
      events.push(`members:${conversationId}`);
      return options.members ?? [];
    },
    onWatchChanged: (conversationId: string, people: readonly WatchedPerson[]) => {
      notified.push({ convId: conversationId, people });
    },
  };
  return { events, enqueued, scrubs, notified, watchDoc, handler: createCommandHandler(deps) };
}

function msgOf(text: string, extra: Partial<ChannelMessage> = {}): ChannelMessage {
  return { chatKey: GROUP, userId: MASTER, text, mentionsBot: true, messageId: "m-1", ...extra } as ChannelMessage;
}

const QUOTED = { id: "q-1", nickname: "前辈", userId: "10002", text: "在吗", images: [] as string[] };
const textOf = (rig: { enqueued: Enqueued[] }, index = 0): string => rig.enqueued[index]!.payload.items[0] as string;

test("解析：/关注列表 先于 /关注；/取消关注 支持引用 / @某人 / 纯号码；被引作者 @ 前缀只在精确匹配时剥离", () => {
  assert.deepEqual(parseWatchCommand("/关注列表"), { action: "list" });
  assert.deepEqual(parseWatchCommand("@前辈(10002) /关注 下次叫前辈", "10002"), { action: "add", targetToken: "10002", note: "下次叫前辈" });
  // `@某人` 只是显示名：目标由路由按 msg.atOthers 补，解析只负责把它从备注里摘掉
  assert.deepEqual(parseWatchCommand("/关注 @某人 这是老师"), { action: "add", note: "这是老师" });
  assert.deepEqual(parseWatchCommand("/关注 10002 备注"), { action: "add", targetToken: "10002", note: "备注" });
  assert.deepEqual(parseWatchCommand("/关注"), { action: "add", note: "" });
  assert.deepEqual(parseWatchCommand("/取消关注", "10002"), { action: "remove", targetToken: "10002" });
  assert.deepEqual(parseWatchCommand("/取消关注 @某人"), { action: "remove" });
  assert.deepEqual(parseWatchCommand("/取消关注 10002"), { action: "remove", targetToken: "10002" });
  // 非纯数字 / 位数不对的首词一律当备注，不会被误认成号码（微信 id 只能经引用或 @ 传入）
  assert.deepEqual(parseWatchCommand("/关注 wxid_abc 备注A"), { action: "add", note: "wxid_abc 备注A" });
  assert.deepEqual(parseWatchCommand("/关注 2023年考过试"), { action: "add", note: "2023年考过试" });
  // 非本命令：命令名后紧跟其它字符、或普通聊天里出现「关注」
  assert.equal(parseWatchCommand("/关注一下我"), null);
  assert.equal(parseWatchCommand("关注一下我"), null);
  assert.equal(parseWatchCommand("@别人(10003) /关注 下次叫他", "10002"), null, "被引作者 @ 不匹配时不算本命令");

  assert.equal(isWatchCommandText("@前辈(10002) /关注 下次叫前辈", "10002"), true);
  assert.equal(isWatchCommandText("/关注列表"), true);
  assert.equal(isWatchCommandText("@别人(10003) /关注 下次叫他", "10002"), false);
  assert.equal(isWatchCommandText("帮我关注一下他"), false);
});

test("路由：手机 QQ 引用群友发 @被引作者 /关注 备注 → ①闸放行、先 scrub 再取会话、写入当前会话 WatchDoc、补 name、onWatchChanged", async () => {
  const rig = makeRig({ members: [{ userId: "10002", nickname: "前辈" }] });
  const text = await rig.handler(msgOf("@前辈(10002) /关注 下次叫前辈", { quoted: QUOTED }));
  assert.equal(text, "记住了：前辈(10002)——下次叫前辈");
  assert.deepEqual(rig.events, ["scrub", `conversationFor:${GROUP}`, "members:7", "commit", "doc:7", "enqueue:cmd:m-1", "drain"]);
  assert.deepEqual(rig.scrubs.length, 1, "命令原文必须同步从旁听簿抹掉");
  const now = Date.now();
  assert.equal(rig.watchDoc.people.length, 1);
  assert.equal(rig.watchDoc.people[0]!.userId, "10002");
  assert.equal(rig.watchDoc.people[0]!.name, "前辈", "name 必须由 groupMembersOf 的群名片补齐");
  assert.equal(rig.watchDoc.people[0]!.note, "下次叫前辈");
  assert.ok(Math.abs(rig.watchDoc.people[0]!.at - now) < 5_000);
  assert.deepEqual(rig.notified, [{ convId: "7", people: rig.watchDoc.people }]);
  assert.equal(rig.enqueued[0]!.id, 7, "回执进当前活跃人格会话的 outbox");
  assert.equal(rig.enqueued[0]!.payload.key, "cmd:m-1");
  assert.equal(rig.enqueued[0]!.payload.quote, true);
  assert.equal(rig.enqueued[0]!.payload.quoteId, "m-1");
  assert.equal(rig.enqueued[0]!.payload.quoteForce, true);
});

test("路由：直接发 /关注 @某人 备注 走 msg.atOthers；/关注 纯号码 备注 走号码 token", async () => {
  const rig = makeRig({ members: [{ userId: "20003", nickname: "老师" }, { userId: "10002", nickname: "前辈" }] });
  const byAt = await rig.handler(msgOf("/关注 @老师 这是老师", { atOthers: ["20003"] }));
  assert.equal(byAt, "记住了：老师(20003)——这是老师");
  const byId = await rig.handler(msgOf("/关注 10002 备注"));
  assert.equal(byId, "记住了：前辈(10002)——备注");
  assert.deepEqual(rig.watchDoc.people.map((p) => p.userId), ["20003", "10002"]);
  assert.equal(rig.notified.length, 2);
});

test("/关注列表 返回当前清单（先于 /关注 匹配，不当成 add）；空名单回 watch_empty", async () => {
  const rig = makeRig({ people: [{ userId: "10002", name: "前辈", note: "叫前辈", at: 1 }] });
  const text = await rig.handler(msgOf("/关注列表"));
  assert.equal(text, "前辈(10002)：叫前辈");
  assert.deepEqual(rig.events, [`conversationFor:${GROUP}`, "snapshot:7", "enqueue:cmd:m-1", "drain"], "列名单不写库、不拉群成员");
  const empty = makeRig();
  assert.equal(await empty.handler(msgOf("/关注列表")), messages["watch_empty"]);
});

test("/取消关注：支持引用 / atOthers / 纯号码；目标已退群不在 groupMembersOf 名单时仍能移除", async () => {
  const people: WatchedPerson[] = [
    { userId: "10002", name: "前辈", note: "a", at: 1 },
    { userId: "20003", name: "老师", note: "b", at: 2 },
    { userId: "30004", note: "c", at: 3 },
  ];
  const rig = makeRig({ people, members: [] });
  assert.equal(await rig.handler(msgOf("@前辈(10002) /取消关注", { quoted: QUOTED })), "不再关注 10002 了");
  assert.equal(await rig.handler(msgOf("/取消关注 @老师", { atOthers: ["20003"] })), "不再关注 20003 了");
  assert.equal(await rig.handler(msgOf("/取消关注 30004")), "不再关注 30004 了");
  assert.deepEqual(rig.watchDoc.people, [], "群成员名单为空（目标已退群）也必须照常移除");
  assert.equal(rig.notified.length, 3);
  assert.equal(await rig.handler(msgOf("/取消关注 10002")), "本来就没记过 10002");
  assert.equal(rig.notified.length, 3, "本来就没记过时不触发 onWatchChanged");
  assert.ok(!rig.events.includes("members:7"), "移除不依赖群成员名单");
});

test("主人关注自己 → watch_is_master；超 20 人按 FIFO 截断", async () => {
  const self = makeRig({ members: [{ userId: MASTER, nickname: "主人" }] });
  assert.equal(await self.handler(msgOf(`/关注 ${MASTER} 这是我自己`)), messages["watch_is_master"]);
  assert.deepEqual(self.watchDoc.people, []);
  assert.equal(self.notified.length, 0);

  const people = Array.from({ length: 20 }, (_, i): WatchedPerson => ({ userId: String(20000 + i), note: `n${i}`, at: i + 1 }));
  const rig = makeRig({ people, members: [{ userId: "10002", nickname: "新人" }] });
  await rig.handler(msgOf("/关注 10002 最后进来的"));
  assert.equal(rig.watchDoc.people.length, 20);
  assert.deepEqual(rig.watchDoc.people[0], { userId: "20001", note: "n1", at: 2 }, "最早记的那条被挤出");
  assert.equal(rig.watchDoc.people[19]!.userId, "10002");
  assert.equal(rig.notified[0]!.people.length, 20, "onWatchChanged 拿到的是截断后的整份名单");
});

test("私聊发 /关注 → watch_group_only；非主人发 /关注 在 ③ 静默返回 null（不 scrub、不取会话、不入队）", async () => {
  const priv = makeRig({ members: [{ userId: "10002", nickname: "前辈" }] });
  assert.equal(await priv.handler(msgOf("/关注 10002 备注", { chatKey: PRIVATE })), messages["watch_group_only"]);
  assert.deepEqual(priv.watchDoc.people, []);
  assert.equal(priv.notified.length, 0);
  // 私聊不是群：连群成员名单都不该去拉
  assert.ok(!priv.events.includes("members:7"));

  const stranger = makeRig({ master: "9" });
  assert.equal(await stranger.handler(msgOf("@前辈(10002) /关注 下次叫前辈", { quoted: QUOTED })), null);
  assert.equal(await stranger.handler(msgOf("/关注列表")), null);
  assert.deepEqual(stranger.events, []);
  assert.deepEqual(stranger.enqueued, []);
});

test("目标无法解析 → watch_need_id；备注为空 → watch_need_note；号码不在群 → watch_unknown_member；拿不到名单 → watch_no_members", async () => {
  const rig = makeRig({ members: [{ userId: "10002", nickname: "前辈" }] });
  assert.equal(await rig.handler(msgOf("/关注 记得请他吃饭")), messages["watch_need_id"]);
  assert.equal(await rig.handler(msgOf("/关注 10002")), messages["watch_need_note"]);
  assert.equal(await rig.handler(msgOf("/关注 99999 号码抄错了")), renderTemplate(messages["watch_unknown_member"], { userId: "99999" }));
  assert.deepEqual(rig.events.filter((e) => e === "commit"), [], "校验不过不写库");
  const blind = makeRig({ members: [] });
  assert.equal(await blind.handler(msgOf("/关注 10002 备注")), messages["watch_no_members"]);
  const bare = makeRig();
  assert.equal(await bare.handler(msgOf("/取消关注 张三")), messages["watch_need_id"]);
});

test("runWatchCommand 直接调用：未注入 onWatchChanged / groupMembersOf 时照常处理、不崩", async () => {
  const watchDoc = { people: [] as WatchedPerson[] };
  const conv = { id: 3 } as unknown as Conversation;
  const deps = {
    getFish: () => ({
      prompts: { messages },
      harness: {
        commit: async (fn: (tx: { doc: () => Promise<typeof watchDoc> }) => Promise<void>) => {
          await fn({ doc: async () => watchDoc });
        },
        snapshot: async () => watchDoc,
      },
    }) as unknown as Fish,
    ctx: {} as Context,
    master: MASTER,
  };
  const cmd = { action: "add", targetToken: "10002", note: "备注" } as const;
  const msg = msgOf("/关注 10002 备注");
  assert.equal(await runWatchCommand(deps, conv, msg, cmd), messages["watch_no_members"]);
  assert.equal(await runWatchCommand(deps, conv, msg, { action: "list" }), messages["watch_empty"]);
  assert.deepEqual(watchDoc.people, []);
});

test("文案迁入中心：prompt/messages/*.jsonc 收齐 watch_* 回执，src/tools/watch 四件套已删除", () => {
  // watch_section_header（进模型的特别关注头）住 context-memory.jsonc；机械回执 watch_* 住 human-commands.jsonc
  const merged = ["context-memory.jsonc", "human-commands.jsonc"]
    .map((file) => parseJsoncMessageTable(readFileSync(join(ROOT, "prompt", "messages", file), "utf8"), file).table)
    .reduce((acc, table) => ({ ...acc, ...table }), {} as Record<string, string>);
  for (const key of [
    "watch_section_header", "watch_added", "watch_removed", "watch_not_found", "watch_empty", "watch_need_id",
    "watch_need_note", "watch_unknown_member", "watch_no_members", "watch_is_master", "watch_group_only",
  ]) {
    assert.ok(Object.hasOwn(messages, key), `中心文案缺 ${key}`);
    assert.ok(merged[key]?.trim().length > 0, `中心文案 ${key} 为空`);
  }
  assert.equal(existsSync(join(ROOT, "src", "tools", "watch")), false, "watch 工具包已整目录删除");
});
