/**
 * 特别关注名单：内存镜像必须整份替换，撤销要立即生效。
 *
 * 这里锁的是两个真出过事的点：
 *  - 以前 onChanged 只带 ids 做增量合并，watch remove 之后内存里还留着那个人
 *    → 名单上已经没人了，他照样能让鱼主动 @ 别人（撤销要等重启才生效）
 *  - remove 以前也要过群成员校验，人一旦退群就再也撤不掉
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { replaceWatched, watchedMapFor, type WatchedMap } from "../src/qq/watch-state.ts";
import type { WatchedPerson } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function person(userId: string, note = "备注"): WatchedPerson {
  return { userId, note, at: 0 };
}

test("名单整体替换：删掉的人立刻从镜像消失，空名单删 key", () => {
  const store = new Map<string, WatchedMap>();
  replaceWatched(store, "qq:group:42", [person("2000"), person("2001")]);
  assert.deepEqual([...(store.get("qq:group:42")?.keys() ?? [])], ["2000", "2001"]);

  // watch remove 之后宿主拿到的是整份新名单：旧条目必须一起消失
  replaceWatched(store, "qq:group:42", [person("2000")]);
  assert.equal(store.get("qq:group:42")?.has("2001"), false, "删掉的人还留在内存镜像里，撤销没有生效");

  replaceWatched(store, "qq:group:42", []);
  assert.equal(store.has("qq:group:42"), false, "空名单应该删 key，否则这个群看起来永远有特别关注");
});

test("镜像按 QQ 号去重，空号码与非名单一起被丢掉", () => {
  const map = watchedMapFor([person("2000", "叫他宝宝"), person("2000", "后写的赢"), { userId: "  ", note: "x", at: 0 }]);
  assert.equal(map?.size, 1);
  assert.equal(map?.get("2000")?.note, "后写的赢");
});

function boot() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-media-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-ws-"));
  const mirror = new Map<string, WatchedMap>();
  const changed: string[][] = [];
  // 群里还有谁：remove 不该被这张名单卡住（人退群了就验不到）
  let members = [{ nickname: "张三", userId: "2000" }, { nickname: "李四", userId: "2001" }];

  const fish = openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot,
    emit: () => {},
    react: () => {},
    master: "1",
    // 每一轮都当成主人触发（本轮身份闸只认 triggerOf）
    triggerOf: () => ({ messageId: 1, mentionsBot: true, userId: 1 }),
    groupMembersOf: async () => members,
    onWatchChanged: (_conversationId, people) => {
      changed.push(people.map((p) => p.userId));
      replaceWatched(mirror, "qq:group:42", people);
    },
  });
  return {
    faux,
    fish,
    mirror,
    changed,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    dropMember(userId: string) {
      members = members.filter((m) => m.userId !== userId);
    },
  };
}

test("watch add→remove：内存镜像立即撤权，退群的人也能被移除", async () => {
  const { faux, fish, mirror, changed, model, dropMember } = boot();
  const open = await fish;
  try {
    await open.group("qq:group:42");
    const root = await open.harness.root(ctx, { agent: { model } });

    faux.setResponses([
      // watch 是静态 eager 工具，工具面上直接可见可调
      fauxAssistantMessage([fauxToolCall("watch", { action: "add", userId: "2000", note: "叫他宝宝" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("记住了"),
    ]);
    await (await root.submit({ type: "input", content: "关注张三" }, ctx)).wait(ctx);
    assert.equal(mirror.get("qq:group:42")?.has("2000"), true);

    // 张三退群：群成员名单里已经没有他，remove 仍然必须成功
    dropMember("2000");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("watch", { action: "remove", userId: "2000" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("不记了"),
    ]);
    await (await root.submit({ type: "input", content: "别关注了" }, ctx)).wait(ctx);

    assert.equal(mirror.has("qq:group:42"), false, "撤销后内存镜像还留着人 → 同进程内他仍能让鱼主动 @");
    assert.deepEqual(changed.at(-1), [], "onChanged 必须推整份名单（这里应该已经空了）");
  } finally {
    await open.close();
  }
});

test("watch remove 不依赖群成员名单：退群的人照样能撤销", async () => {
  const { faux, fish, mirror, model, dropMember } = boot();
  const open = await fish;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    await open.group("qq:group:42");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("watch", { action: "add", userId: "2001", note: "留意" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好"),
    ]);
    await (await root.submit({ type: "input", content: "关注李四" }, ctx)).wait(ctx);
    assert.equal(mirror.get("qq:group:42")?.has("2001"), true);

    dropMember("2001");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("watch", { action: "remove", userId: "2001" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好"),
    ]);
    await (await root.submit({ type: "input", content: "不关注了" }, ctx)).wait(ctx);
    assert.equal(mirror.get("qq:group:42")?.has("2001") ?? false, false);
  } finally {
    await open.close();
  }
});

test("loadActiveWatches：同群多历史人格并发存量下只装载当前活跃人格 WatchDoc（含空名单与悬空回退）", async () => {
  const { loadActiveWatches } = await import("../src/qq/watch-state.ts");
  const mirror = new Map<string, WatchedMap>();
  const watchDocs = new Map<number, WatchedPerson[]>([
    [10, [person("1001", "默认关注张三")]],
    [20, [person("1002", "qwen关注李四")]],
    [30, [person("1003", "grok关注王五")]],
    [40, [person("1004", "其他群默认")]],
    [50, [person("1005", "未注册人格")]],
  ]);

  await loadActiveWatches(
    {
      chats: {
        "qq:group:659": 10,
        "qq:group:659#qwen": 20,
        "qq:group:659#grok": 30,
        "qq:group:700": 40,
        "qq:group:700#deleted": 50,
        "worker:bg:1": 99,
      },
      personas: {
        "qq:group:659": "grok",
        "qq:group:700": "deleted",
      },
    },
    ["默认", "qwen", "grok"],
    async (convId) => ({ people: watchDocs.get(convId) ?? [] }),
    (chatKey, people) => replaceWatched(mirror, chatKey, people),
  );

  // 659 群活跃人格为 grok -> 仅含 1003（绝不含默认的 1001 或 qwen 的 1002）
  assert.deepEqual([...(mirror.get("qq:group:659")?.keys() ?? [])], ["1003"]);
  // 700 群配置了已删除人格 -> 回退默认 -> 仅含 1004
  assert.deepEqual([...(mirror.get("qq:group:700")?.keys() ?? [])], ["1004"]);
  // worker 会话不进 mirror
  assert.equal(mirror.has("worker:bg:1"), false);

  // 活跃人格尚无历史会话 -> 必须清空旧名单
  await loadActiveWatches(
    {
      chats: {
        "qq:group:659": 10,
        "qq:group:659#qwen": 20,
      },
      personas: { "qq:group:659": "grok" },
    },
    ["默认", "qwen", "grok"],
    async (convId) => ({ people: watchDocs.get(convId) ?? [] }),
    (chatKey, people) => replaceWatched(mirror, chatKey, people),
  );
  assert.equal(mirror.has("qq:group:659"), false, "活跃人格无会话时必须清空旧名单");
});

test("createPersonaSwitchWatchRefresher：快速连续 A→B 乱序完成时，慢返回的 A（含异常）绝不覆盖或清空 B 的 WatchDoc", async () => {
  const { createPersonaSwitchWatchRefresher } = await import("../src/qq/watch-state.ts");
  const mirror = new Map<string, WatchedMap>();
  const resolvers = new Map<number, () => void>();
  const rejectors = new Map<number, (err: Error) => void>();

  const refresher = createPersonaSwitchWatchRefresher({
    getPersonas: () => ["默认", "A", "B"],
    snapshotChats: async () => ({
      chats: { "qq:group:659#A": 101, "qq:group:659#B": 102 },
    }),
    snapshotWatch: (convId) =>
      new Promise<{ people?: WatchedPerson[] } | undefined>((resolve, reject) => {
        resolvers.set(convId, () =>
          resolve({ people: [person(String(convId), convId === 101 ? "旧A" : "新B")] }),
        );
        rejectors.set(convId, reject);
      }),
    apply: (chatKey, people) => replaceWatched(mirror, chatKey, people),
  });

  // 1) A 已进入 snapshotWatch(101) 后挂起，B 启动并先完成 snapshotWatch(102) -> 慢返回的 A 不得覆盖 B
  const pA = refresher("qq:group:659", "A");
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolvers.has(101), "前置：A 已进入 snapshotWatch(101)");
  const pB = refresher("qq:group:659", "B");
  await new Promise((r) => setTimeout(r, 5));
  resolvers.get(102)!();
  await pB;
  assert.deepEqual([...(mirror.get("qq:group:659")?.keys() ?? [])], ["102"]);

  resolvers.get(101)!();
  await pA;
  assert.deepEqual(
    [...(mirror.get("qq:group:659")?.keys() ?? [])],
    ["102"],
    "慢返回的 A 不得覆盖 B 的特别关注名单",
  );

  // 2) A2 已进入 snapshotWatch(101) 后抛错，B2 先完成 -> A2 异常不得清空 B2 的名单
  resolvers.clear();
  rejectors.clear();
  const pA2 = refresher("qq:group:659", "A");
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(rejectors.has(101), "前置：A2 已进入 snapshotWatch(101)");
  const pB2 = refresher("qq:group:659", "B");
  await new Promise((r) => setTimeout(r, 5));
  resolvers.get(102)!();
  await pB2;
  assert.deepEqual([...(mirror.get("qq:group:659")?.keys() ?? [])], ["102"]);

  rejectors.get(101)!(new Error("stale A failed"));
  await pA2;
  assert.deepEqual(
    [...(mirror.get("qq:group:659")?.keys() ?? [])],
    ["102"],
    "慢返回且抛错的 A 不得清空 B 的特别关注名单",
  );

  // 3) A3 仍卡在 snapshotChats 时 B3 启动 -> A3 醒来后直接跳过，不调用 snapshotWatch(101)
  let watchCalledForA3 = false;
  let releaseChatsA3!: () => void;
  let chatsCount = 0;
  const r3 = createPersonaSwitchWatchRefresher({
    getPersonas: () => ["默认", "A", "B"],
    snapshotChats: async () => {
      chatsCount += 1;
      if (chatsCount === 1) {
        await new Promise<void>((res) => { releaseChatsA3 = res; });
      }
      return { chats: { "qq:group:659#A": 101, "qq:group:659#B": 102 } };
    },
    snapshotWatch: async (convId) => {
      if (convId === 101) watchCalledForA3 = true;
      return { people: [person(String(convId))] };
    },
    apply: (chatKey, people) => replaceWatched(mirror, chatKey, people),
  });
  const pA3 = r3("qq:group:659", "A");
  const pB3 = r3("qq:group:659", "B");
  await pB3;
  releaseChatsA3();
  await pA3;
  assert.equal(watchCalledForA3, false, "过期切换不得再发起旧 snapshotWatch");
  assert.deepEqual([...(mirror.get("qq:group:659")?.keys() ?? [])], ["102"]);
});
