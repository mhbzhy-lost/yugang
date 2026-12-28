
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
import type { MemoryState, PendingMemoryState } from "../src/memory/index.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { MemoryPendingDoc, MemoryPrivateDoc, MemorySnapshotDoc, type MemorySnapshotState } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

async function boot() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    compact: { maxTokens: 1 },
    emit: () => {},
    react: () => {},
  });
  return { faux, open };
}

type FishOpen = Awaited<ReturnType<typeof boot>>["open"];

/** durable 的 doc token 在 strict 下是 JsonObject 宽类型；测试侧统一收口成具体状态类型。 */
async function snapshotDoc<T>(open: FishOpen, token: unknown, key: unknown): Promise<T | undefined> {
  const harness = open.harness as unknown as {
    snapshot(token: unknown, key: unknown, context: unknown): Promise<unknown>;
  };
  return (await harness.snapshot(token, key, ctx)) as T | undefined;
}

async function inboundTurn(
  open: Awaited<ReturnType<typeof boot>>["open"],
  faux: Awaited<ReturnType<typeof boot>>["faux"],
  chatKey: string,
  text: string,
): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["记下了"] }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("好了"),
  ]);
  const conv = await open.group(chatKey);
  await (
    await conv.submit(
      {
        type: "input",
        content: `> 消息起始\n[m:1] 小明(1001): ${text}\n> 消息结束`,
        entry: { kind: "fish.inbound", data: { chatKey, userId: "1001", nickname: "小明", text } },
      },
      ctx,
    )
  ).wait(ctx);
}

test("memory_snapshot_frozen_across_extract: 换页抽取直入私有库后活跃会话快照保持冻结，下次换页才刷新且绝不含 lore/cards", async () => {
  const chatKey = "qq:group:200";
  const { faux, open } = await boot();
  try {
    const conv = await open.group(chatKey);
    const privKey = privateMemoryKeyOf("默认", chatKey);

    const before = await snapshotDoc<MemorySnapshotState>(open, MemorySnapshotDoc, conv.id);
    const textBefore = before?.text ?? "";
    assert.equal(textBefore, "", "建会话时无记忆，稳定块为空");

    await inboundTurn(open, faux, chatKey, "我是新来的做前端的，崩铁是崩坏星穹铁道的简称，上次看图失败被群友笑了");

    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [
            { action: "ADD", type: "profile", subject: "qq:1001", names: ["小明"], style: "说话短，爱怼人", confidence: "high" },
            { action: "ADD", type: "lore", keys: ["崩铁"], text: "崩坏：星穹铁道的简称", kind: "word", confidence: "high" },
            {
              action: "ADD",
              type: "card",
              text: "上次看图连续失败被群友笑，后来查出是视觉 provider 没注册。",
              importance: 4,
              keys: ["看图失败"],
              subjects: ["qq:1001"],
              confidence: "high",
            },
          ],
          skipped: 0,
        }),
      ),
    ]);

    const res = await open.compact(conv, true);
    assert.equal(res.compacted, true);
    // 换页 reset 后的快照基线（抽取任务已入队，可能已在后台跑）
    const afterReset = await snapshotDoc<MemorySnapshotState>(open, MemorySnapshotDoc, conv.id);
    await open.drainCompactionExtracts();

    // 抽取已直入私有库
    const priv = await snapshotDoc<MemoryState>(open, MemoryPrivateDoc, privKey);
    assert.equal(priv?.people["qq:1001"]?.names?.includes("小明"), true);
    assert.equal(priv?.lore.length, 1);
    assert.equal(priv?.cards.length, 1);

    // 活跃会话快照冻结：抽取链路绝不调用 refreshMemorySnapshot
    const frozen = await snapshotDoc<MemorySnapshotState>(open, MemorySnapshotDoc, conv.id);
    assert.equal(frozen?.text ?? "", textBefore, "换页抽取不得刷新活跃会话头部快照");
    assert.equal(frozen?.text ?? "", afterReset?.text ?? "", "抽取前后快照文本必须一致");
    assert.equal(frozen?.refreshedAt, afterReset?.refreshedAt, "抽取不得改写快照刷新时刻");

    // 公有层零自动写入、待审为空
    const pending = await snapshotDoc<PendingMemoryState>(open, MemoryPendingDoc, "默认");
    assert.equal(pending?.entries.length ?? 0, 0, "私有直入不进待审");

    // 下一次换页才刷新头部快照；稳定块只含人物画像，绝不含 lore / cards
    await inboundTurn(open, faux, chatKey, "今天也在写前端");
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ candidates: [], skipped: 1 }))]);
    const res2 = await open.compact(conv, true);
    assert.equal(res2.compacted, true);
    await open.drainCompactionExtracts();

    const refreshed = await snapshotDoc<MemorySnapshotState>(open, MemorySnapshotDoc, conv.id);
    assert.ok((refreshed?.text ?? "").length > 0, "下次换页后稳定块应含人物画像");
    assert.match(refreshed?.text ?? "", /小明/);
    assert.equal((refreshed?.text ?? "").includes("崩坏：星穹铁道的简称"), false, "稳定块绝不含 lore");
    assert.equal((refreshed?.text ?? "").includes("看图失败"), false, "稳定块绝不含 cards");
  } finally {
    await open.close();
  }
});
