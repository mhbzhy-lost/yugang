/**
 * 新闻运行时模块：构造零副作用、不冻结群聊、不再向主鱼注入 news_prepare；
 * 发布器只是 fish.enqueue(recordTranscript) + drain 的薄封装。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Fish } from "../src/harness.ts";
import { createNewsModule, createNewsPublisher } from "../src/external/news-runtime.ts";

test("createNewsModule 导入与构造无副作用：无 freezes / assertAdmission / holdBurstForNews，fishOptions 不注入 newsPrepare，未启动时 onStop 幂等", async () => {
  const mod = createNewsModule({
    ctx: {} as never,
    getFish: () => {
      throw new Error("should not call getFish on construct");
    },
    getNewsConfig: () => ({
      topics: [{ name: "科技", sources: ["ithome"], keywords: ["AI"], exclude: [] }],
      perTopicInput: 10,
      perTopicOutput: 3,
      at: "08:30",
      targetGroup: "",
    }),
    qqGroupAllowed: () => true,
    conversationFor: async () => {
      throw new Error("unused");
    },
    personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
    conversations: new Map(),
    chatKeys: new Map(),
    mappingKeys: new Map(),
    conversationDrainable: () => true,
    models: { getModel: () => undefined, streamSimple: () => { throw new Error("unused"); } } as never,
    chainOf: () => [],
    recordUsage: () => {},
  });

  assert.equal(mod.name, "news");
  assert.equal("freezes" in mod, false);
  assert.equal("assertAdmission" in mod, false);
  assert.equal("holdBurstForNews" in mod, false);
  const options = mod.fishOptions?.() ?? {};
  assert.ok(!("newsPrepare" in options), "主鱼工具面不再有 news_prepare");

  // 未 onStart 时调用 onStop 安全幂等
  await mod.onStop?.();
});

test("createNewsPublisher：enqueue 走 recordTranscript，drain 只冲目标会话，outbox 缺省 absent", async () => {
  const calls: string[] = [];
  let drained: number[] = [];
  const fish = {
    enqueue: async (conversationId: number, payload: { key: string; items: string[] }, options?: { recordTranscript?: boolean }) => {
      calls.push(`enqueue:${conversationId}:${payload.key}:${payload.items.join("|")}:${options?.recordTranscript === true}`);
    },
    drain: async (ids?: readonly number[]) => { drained = [...(ids ?? [])]; return ids?.length ?? 0; },
    harness: { snapshot: async () => undefined },
  } as unknown as Fish;
  const publisher = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => true });
  await publisher.enqueue({ conversationId: "7", key: "news:2026-12-15:100", broadcast: { text: "早报", links: ["https://example.com/a"] } });
  assert.deepEqual(calls, ["enqueue:7:news:2026-12-15:100:早报:true"]);
  assert.equal(await publisher.drain("7"), 1);
  assert.deepEqual(drained, [7]);
  assert.equal(await publisher.outbox("7", "news:2026-12-15:100"), "absent");

  const gated = createNewsPublisher({ ctx: {} as never, getFish: () => fish, conversationDrainable: () => false });
  assert.equal(await gated.drain("7"), 0, "会话不可 drain 时直接返回 0 不调用 fish.drain");
  assert.deepEqual(drained, [7]);
});
