import test from "node:test";
import assert from "node:assert/strict";
import type { Conversation } from "@earendil-works/pi-durable";
import { createNewsModule, NewsDeadlineError } from "../src/external/news-runtime.ts";
import { NewsFrozenError } from "../src/external/news-freeze.ts";

test("createNewsModule 导入与构造无副作用，冻结拦截非 news 轮，未启动时 onStop 幂等", async () => {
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
      preparationMinutes: 5,
    }),
    qqGroupAllowed: () => true,
    conversationFor: async () => {
      throw new Error("unused");
    },
    personaOfChatKey: async () => ({ persona: "默认", effective: "默认" }),
    conversations: new Map(),
    chatKeys: new Map(),
    mappingKeys: new Map(),
    conversationBusy: () => false,
    conversationDrainable: () => true,
    drainLoop: async () => {},
    collectShard: () => {},
    submitNewsRound: async () => "completed",
  });

  assert.equal(mod.name, "news");
  assert.equal(new NewsDeadlineError().name, "NewsDeadlineError");

  mod.freezes.freeze("qq:group:100", {
    runId: "2026-12-09 100",
    conversationId: "1",
    attempt: 1,
    publishAt: Date.now() + 60_000,
  });

  const fakeConv = { id: 1 } as unknown as Conversation;
  assert.throws(
    () => mod.assertAdmission("qq:group:100", fakeConv, { mentionsBot: true, kind: "answer" }),
    NewsFrozenError,
  );
  assert.doesNotThrow(() =>
    mod.assertAdmission("qq:group:100", fakeConv, {
      mentionsBot: false,
      kind: "news",
      newsRunId: "2026-12-09 100",
      newsAttempt: 1,
    }),
  );

  // 未 onStart 时调用 onStop 安全幂等
  await mod.onStop?.();
});
