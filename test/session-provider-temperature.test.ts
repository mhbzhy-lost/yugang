/**
 * 会话级 temperature 作用域（withScopedTemperature）线上键匹配集成测试：
 * pi-durable 传给 streamSimple 的 opts.sessionId 是 ProviderDoc 的 uuidv7（不是 Conversation.id），
 * 会话解析域必须把 providerSessionId → chatKey 登记进映射表，chatKeyFor 才能反查到群并精准注入 temperature。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, ProviderDoc, type Conversation } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { createSessionResolver } from "../src/app/sessions.ts";
import { withScopedTemperature } from "../src/model/models.ts";
import type { AdapterRegistry } from "../src/channel/registry.ts";
import { REPO_ROOT } from "../src/paths.ts";
import type { Fish } from "../src/fish/types.ts";

const GROUP = "qq:group:1001";
const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test("真实 openFish + conv.submit：withScopedTemperature 经 ProviderDoc.sessionId 反查群聊并真实注入 temperature", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const modelRef = { provider: faux.provider.id, modelId: faux.models[0]!.id };

  // 底层模型入口：记录每次真实请求的 opts（sessionId / temperature）
  const captured: Array<{ sessionId?: string; temperature?: number }> = [];
  const origStream = models.stream.bind(models);
  const origStreamSimple = models.streamSimple.bind(models);
  models.stream = ((_m: unknown, _c: unknown, opts?: { sessionId?: string }) => {
    captured.push({ sessionId: opts?.sessionId, temperature: (opts as { temperature?: number } | undefined)?.temperature });
    return origStream(_m as never, _c as never, opts as never);
  }) as typeof models.stream;
  models.streamSimple = ((_m: unknown, _c: unknown, opts?: { sessionId?: string }) => {
    captured.push({ sessionId: opts?.sessionId, temperature: (opts as { temperature?: number } | undefined)?.temperature });
    return origStreamSimple(_m as never, _c as never, opts as never);
  }) as typeof models.streamSimple;

  const chatKeys = new Map<string, string>();
  const conversations = new Map<string, Conversation>();
  const ctx = BACKGROUND_CONTEXT;
  let fishRef: Fish | undefined;
  const resolver = createSessionResolver({
    getFish: () => {
      if (!fishRef) throw new Error("fish not opened");
      return fishRef;
    },
    ctx,
    masters: {},
    registry: { forChatKey: () => undefined } as unknown as AdapterRegistry,
    chatKeys,
    mappingKeys: new Map<string, string>(),
    conversations,
    conversationLoading: new Map(),
    drainLoop: async () => {},
  });

  // 与 src/app/boot.ts 同款：按 opts.sessionId 反查 chatKey 命中才注入
  const scoped = withScopedTemperature(models, (_model, opts) => (resolver.chatKeyFor(opts?.sessionId ?? "") === GROUP ? 1.0 : undefined));

  const fish = await openFish({
    storage: new MemoryStorage(),
    models: scoped,
    model: modelRef,
    promptRoot: join(REPO_ROOT, "prompt"),
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-spt-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-spt-w-")),
    master: "999999",
    emit: () => {},
    react: () => {},
  });
  fishRef = fish;
  try {
    const conv = await resolver.conversationFor(GROUP);
    assert.equal(resolver.chatKeyFor(conv.id), GROUP, "conv.id 反查不受影响");
    const providerDoc = await fish.harness.snapshot(ProviderDoc, conv.id, ctx);
    assert.ok(providerDoc?.sessionId, "会话必须有 ProviderDoc.sessionId");
    assert.match(providerDoc.sessionId, UUIDV7_RE, "ProviderDoc.sessionId 是 uuidv7，不是 Conversation.id");
    assert.notEqual(String(conv.id), providerDoc.sessionId);
    assert.equal(resolver.chatKeyFor(providerDoc.sessionId), GROUP, "providerSessionId 必须反查到对应群");

    // 真实提交一轮：pi-durable generation 用 ensureProviderSessionId 作为 opts.sessionId 调 streamSimple
    faux.setResponses([fauxAssistantMessage("收到")]);
    const settled = await conv.submit({ type: "input", content: "群里有人说话" }, ctx);
    await settled.wait(ctx);
    await fish.drain();

    const hit = captured.find((c) => c.sessionId === providerDoc.sessionId);
    assert.ok(hit, `真实请求必须带 ProviderDoc.sessionId（captured=${JSON.stringify(captured)}）`);
    assert.equal(hit.temperature, 1.0, "命中群聊会话必须真实注入 temperature");
    assert.equal(chatKeys.has(providerDoc.sessionId), false, "providerSessionId 不混入 chatKeys（那边按 conv.id 迭代）");

    // 二次 conversationFor（缓存命中路径）同样保持映射
    const again = await resolver.conversationFor(GROUP);
    assert.equal(again.id, conv.id);
    assert.equal(resolver.chatKeyFor(providerDoc.sessionId), GROUP);
  } finally {
    await fish.close();
  }
});
