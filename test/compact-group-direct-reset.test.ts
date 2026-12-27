/**
 * 群聊按事件流读取条数直接起新页（零 compact LLM 总结、记忆抽提异步解耦）。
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
import { createCompactor, type CompactorOptions } from "../src/compact.ts";
import { GROUP_PAGE_HIGH_WATER_TOKENS } from "../src/compact-group.ts";
import { loadPrompts } from "../src/prompt/index.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

async function boot() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    compact: { model: { provider: faux.provider.id, modelId: faux.models[0].id }, maxTokens: 35_000 },
    emit: () => {},
    react: () => {},
  });
  const root = await fish.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
  return { faux, fish, root };
}

async function seedRound(faux: ReturnType<typeof fauxProvider>, root: Awaited<ReturnType<typeof boot>>["root"], text: string) {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["好的"] }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("好了"),
  ]);
  await (await root.submit(
    { type: "input", content: `> 消息起始\n[m:1] 群友: ${text}\n> 消息结束`, entry: { kind: "fish.inbound", data: { chatKey: "qq:group:42", userId: "10001", nickname: "群友", text } } },
    ctx,
  )).wait(ctx);
}

test("群聊读满 maxReadMessages 直接起新页：零摘要调用、空 reset 无 handoff、onReset 调用、抽提异步不阻塞", async () => {
  const { faux, fish, root } = await boot();
  try {
    await seedRound(faux, root, "今天一起去钓鱼吧");
    let resets = 0;
    let saved = 0;
    let extractCalls = 0;
    const errors: unknown[] = [];
    const models = createModels();
    models.setProvider(faux.provider);
    const base: CompactorOptions = {
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      prompts: loadPrompts(PROMPTS),
      maxTokens: 1,
      onError: (e) => errors.push(e),
      onAfterReset: async () => {
        resets += 1;
      },
      memoryKeyOf: () => "elysia",
      extract: { models, model: { provider: faux.provider.id, modelId: faux.models[0].id }, prompts: loadPrompts(PROMPTS) },
      savePendingMemories: async () => {
        saved += 1;
      },
    };

    let readCount = 0;
    const compactor = createCompactor({
      ...base,
      groupPagePolicy: () => ({
        readCount,
        maxReadMessages: 200,
        onReset: () => {
          readCount = 0;
        },
      }),
    });

    // 未满 200 条：即使 maxTokens=1（私聊口径早已超 token 阈值）也不抢先换页
    const below = await compactor.maybeCompact(root);
    assert.equal(below.compacted, false);
    assert.equal(below.reason, "below_threshold");
    assert.equal(below.readCount, 0);
    assert.equal(resets, 0);

    // 读满 200：直接起新页；faux 队列里不放任何摘要 / 抽提响应也能完成
    readCount = 200;
    const done = await compactor.maybeCompact(root);
    assert.equal(done.compacted, true);
    assert.equal(done.directReset, true);
    assert.equal(done.readCount, 200);
    assert.equal(readCount, 0, "onReset 必须归零读取计数");
    assert.equal(resets, 1, "reset 后必须刷新头部记忆快照");
    assert.ok((done.entries ?? 0) > 0 && (done.chars ?? 0) > 0);
    assert.equal(done.fallback, undefined, "不是机械降级");

    assertEmptyResetPage(await root.context(ctx));
  } finally {
    await fish.close();
  }
});

test("群聊抽提异步触发且不阻塞 reset 返回；抽提失败只走 onError 不产生 unhandledRejection", async () => {
  const { faux, fish, root } = await boot();
  try {
    await seedRound(faux, root, "我记得他上周说过要去爬山");
    const errors: unknown[] = [];
    let extractStarted = 0;
    const compactor = createCompactor({
      models: createModels(),
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      prompts: loadPrompts(PROMPTS),
      maxTokens: 35_000,
      onError: (e) => errors.push(e),
      memoryKeyOf: () => "elysia",
      knownMemory: async () => {
        extractStarted += 1;
        throw new Error("known_memory_boom");
      },
      extract: { models: createModels(), model: { provider: faux.provider.id, modelId: faux.models[0].id }, prompts: loadPrompts(PROMPTS) },
      savePendingMemories: async () => {
        throw new Error("must not save");
      },
      groupPagePolicy: () => ({ readCount: 200, maxReadMessages: 200 }),
    });
    const done = await compactor.maybeCompact(root);
    assert.equal(done.compacted, true);
    assert.equal(done.directReset, true);
    assertEmptyResetPage(await root.context(ctx));
    // 抽提在后台独立进行：等待其收敛后只应看到 MemoryExtractError 包裹的失败
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(extractStarted, 1, "记忆抽提必须被触发");
    assert.equal(errors.length, 1);
    assert.match(String((errors[0] as Error).message), /known_memory_boom/);
  } finally {
    await fish.close();
  }
});

test("私聊（groupPagePolicy 返回 undefined）仍走原 token 阈值 + 摘要换页", async () => {
  const { faux, fish, root } = await boot();
  try {
    await seedRound(faux, root, "在吗");
    const compactor = createCompactor({
      models: createModels(),
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      prompts: loadPrompts(PROMPTS),
      maxTokens: 1,
      groupPagePolicy: () => undefined,
    });
    faux.setResponses([fauxAssistantMessage('{"threads":[],"promises":[{"quote":"好的","status":"open"}],"mood":"闲聊"}')]);
    const done = await compactor.maybeCompact(root);
    assert.equal(done.compacted, true);
    assert.equal(done.directReset, undefined, "私聊不是直接起新页");
    assert.equal(done.readCount, undefined);
    const view = await root.context(ctx);
    assert.ok(view.entries.length > 0, "私聊摘要换页后新页带 handoff 文本");
  } finally {
    await fish.close();
  }
});

type RootConversation = Awaited<ReturnType<typeof boot>>["root"];

/** 纯空 reset：只剩无任何消息贡献的 pi.reset 标记，没有 handoff 文本 / user / assistant。 */
function assertEmptyResetPage(view: Awaited<ReturnType<RootConversation["context"]>>) {
  assert.ok(view.entries.length > 0, "reset 标记存在");
  for (const [i, entry] of view.entries.entries()) {
    assert.equal(entry.kind, "pi.reset");
    assert.deepEqual(view.contributions[i] ?? [], [], "pi.reset 不得携带 handoff 文本");
  }
}
test("群聊高水位熔断常量为 200k 且 force 无视读取条数", async () => {
  assert.equal(GROUP_PAGE_HIGH_WATER_TOKENS, 200_000);
  const { faux, fish, root } = await boot();
  try {
    await seedRound(faux, root, "随便聊聊");
    const compactor = createCompactor({
      models: createModels(),
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      prompts: loadPrompts(PROMPTS),
      maxTokens: 35_000,
      groupPagePolicy: () => ({ readCount: 0, maxReadMessages: 200 }),
    });
    const forced = await compactor.maybeCompact(root, true);
    assert.equal(forced.compacted, true);
    assert.equal(forced.directReset, true);
  } finally {
    await fish.close();
  }
});
