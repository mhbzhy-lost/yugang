import test, { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-fb-rounds-"));
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(RT_HOME, { recursive: true });

// 构造隔离环境：
// - p-local/m-multi: 本地多模态主模型（thinkingLevelMap: { low: "low", high: "high" }），group "111" 切到此本地主模型并配纯文本兜底 p-text/m-text 与多模态兜底 p-cloud/m-cloud
// - p-cloud/m-cloud: 全局多模态主模型，fallbacks.main = [p-fb1/m-fb1]
// - p-text/m-text: 纯文本兜底
// - group "333": fallbacks.main = [p-text/m-text]（恰好两个模型的双模型链回归组：M1 = p-cloud/m-cloud 多模态 → M2 = p-text/m-text 纯文本）
// - group "999": fallbacks.main = []（无兜底回归组）
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: {
      main: { provider: "p-cloud", model: "m-cloud" },
      vision: { provider: "p-cloud", model: "m-cloud" },
      fallbacks: {
        main: [
          { provider: "p-fb1", model: "m-fb1" },
          { provider: "p-text", model: "m-text" },
        ],
      },
      byGroup: {
        "111": {
          main: { provider: "p-local", model: "m-multi" },
          vision: { provider: "p-local", model: "m-multi" },
          fallbacks: {
            main: [
              { provider: "p-text", model: "m-text" },
              { provider: "p-fb1", model: "m-fb1" },
            ],
          },
        },
        "333": {
          fallbacks: { main: [{ provider: "p-text", model: "m-text" }] },
        },
        "999": {
          fallbacks: { main: [] },
        },
      },
    },
    providers: {
      "p-local": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [
          {
            id: "m-multi",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevelMap: { off: "off", low: "low", high: "high" },
          },
        ],
      },
      "p-cloud": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [
          {
            id: "m-cloud",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevelMap: { off: "off", low: "low" },
          },
        ],
      },
      "p-fb1": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [
          {
            id: "m-fb1",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevelMap: { off: "off", minimal: "minimal", medium: "medium" },
          },
        ],
      },
      "p-text": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [
          {
            id: "m-text",
            input: ["text"],
            reasoning: false,
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  }, null, 2),
);
writeFileSync(
  join(RT_ROOT, "config", "auth.json"),
  JSON.stringify({
    "p-local": { type: "api_key", key: "sk-local" },
    "p-cloud": { type: "api_key", key: "sk-cloud" },
    "p-fb1": { type: "api_key", key: "sk-fb1" },
    "p-text": { type: "api_key", key: "sk-text" },
  }),
  { mode: 0o600 },
);
writeFileSync(
  join(RT_ROOT, "fish.config.json"),
  JSON.stringify({ thinking: true, compact: { maxTokens: 900_000 } }),
);

const savedEnv = {
  YUGANG_ROOT: process.env.YUGANG_ROOT,
  YUGANG_HOME: process.env.YUGANG_HOME,
  YUGANG_FISH_CONFIG: process.env.YUGANG_FISH_CONFIG,
  PROMPT_ROOT: process.env.PROMPT_ROOT,
  AGENTS_ROOT: process.env.AGENTS_ROOT,
  MEDIA_ROOT: process.env.MEDIA_ROOT,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
  YUGANG_CONTAINER: process.env.YUGANG_CONTAINER,
  GROUPS: process.env.GROUPS,
  MASTER_QQ: process.env.MASTER_QQ,
};

process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.PROMPT_ROOT = join(ROOT, "prompt");
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");
process.env.YUGANG_CONTAINER = "1";
process.env.GROUPS = "111,222,333,999";
process.env.MASTER_QQ = "10001";

const state = await import("../src/app/state.ts");
const runtime = await import("../src/app/runtime.ts");

for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

const ctx = BACKGROUND_CONTEXT;

await runtime.bootRuntime();

const qqAdapter = state.registry.forChatKey("qq:group:111") as unknown as {
  groupInfo?: () => Promise<{ count: number }>;
  groupMembers?: () => Promise<Array<{ nickname: string; userId: string }>>;
  send?: () => Promise<{ ok: boolean; messageIds: string[] }>;
};
if (qqAdapter) {
  qqAdapter.groupInfo = async () => ({ count: 2 });
  qqAdapter.groupMembers = async () => [{ nickname: "群友", userId: "1001" }];
  qqAdapter.send = async () => ({ ok: true, messageIds: ["m-out-1"] });
}

after(async () => {
  await runtime.closeFish();
  rmSync(WORK, { recursive: true, force: true });
});

function assistantMsg(
  model: { provider: string; id: string; api?: string },
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: (model.api ?? "openai-completions") as AssistantMessage["api"],
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function makeStream(msg: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      stream.push({ type: "error", reason: msg.stopReason, error: msg });
      stream.end(msg);
      return;
    }
    stream.push({ type: "start", partial: msg });
    stream.push({ type: "done", reason: msg.stopReason, message: msg });
    stream.end(msg);
  });
  return stream;
}

function hasToolResultThisTurn(messages: unknown[]): boolean {
  const list = messages as Array<{ role?: string }>;
  let lastUser = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  return list.slice(lastUser + 1).some((m) => m.role === "toolResult");
}

function hasImageInMessages(messages: unknown[]): boolean {
  return messages.some((m) => {
    const content = (m as { content?: unknown }).content;
    return Array.isArray(content) && content.some((b) => (b as { type?: unknown })?.type === "image");
  });
}

/** Speaker 补全：单条 user 消息、无工具面。 */
function isSpeakerCall(ctxArg: unknown): boolean {
  const ctx = ctxArg as { messages?: unknown[]; tools?: unknown };
  return (ctx.messages?.length ?? 0) === 1 && ctx.tools === undefined;
}

/**
 * Speaker 群聊发言：调 say_words 工具。
 * keepGoing：同跳并行一个必然失败的 look（越界路径，工具错误不 terminate），用于需要「本轮仍有收尾跳」的用例。
 */
function brainHandoff(model: { provider: string; id: string; api?: string }, text = "收到", keepGoing = false) {
  return makeStream(
    assistantMsg(
      model,
      [
        {
          type: "toolCall",
          id: "tc-say",
          name: "say_words",
          arguments: { replies: [{ messages: [text] }] },
        },
        ...(keepGoing
          ? [{ type: "toolCall" as const, id: "tc-say-keep", name: "look", arguments: { ref: "/etc/passwd" } }]
          : []),
      ],
      "toolUse",
    ),
  );
}

/** Speaker 纯文本发言。 */
function speakerSay(model: { provider: string; id: string; api?: string }, text: string) {
  return makeStream(assistantMsg(model, [{ type: "text", text }], "stop"));
}

test("主对话硬不可用自动切兜底 + 冷却跳过 + 冷却到期自动探活回切 + thinkingLevel 同步", async (t) => {
  const fish = state.getFish();
  const conv = await runtime.conversationFor("qq:group:222");
  state.modelCircuit.reset();

  let fakeNow = 1_000_000;
  t.mock.method(Date, "now", () => fakeNow);

  const calls: Array<{ model: string; thinking?: unknown }> = [];
  let cloudUp = false;

  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  state.models.streamSimple = ((model: { provider: string; id: string }, _ctx: unknown, opts?: { reasoning?: unknown }) => {
    const key = `${model.provider}/${model.id}`;
    if (isSpeakerCall(_ctx)) return speakerSay(model, `来自 ${key}`);
    calls.push({ model: key, thinking: opts?.reasoning });
    if (key === "p-cloud/m-cloud" && !cloudUp) {
      return makeStream(assistantMsg(model, [], "error", "SSE 首包无响应超时（25s）"));
    }
    // Brain 交棒后收尾
    const hadToolResult = hasToolResultThisTurn((_ctx as { messages?: unknown[] }).messages ?? []);
    if (!hadToolResult) return brainHandoff(model);
    return makeStream(assistantMsg(model, [{ type: "text", text: "ok" }], "stop"));
  }) as unknown as typeof state.models.streamSimple;

  // 第 1 轮：主模型 SSE 首包超时 → 本轮切 fb1（同步 thinkingLevel 为 minimal）并回复
  const r1 = await runtime.submitRound({
    chatKey: "qq:group:222",
    conv,
    content: "> 消息起始\n[m:1] 群友: 你好\n> 消息结束",
    trigger: { messageId: "1", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(r1, "done");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).state, "open");
  assert.ok(calls.some((c) => c.model === "p-cloud/m-cloud"));
  assert.ok(calls.some((c) => c.model === "p-fb1/m-fb1" && c.thinking === "minimal"), "切到 fb1 后应同步更新 thinkingLevel=minimal");

  // 确认没有破坏性强制换页
  const viewAfterR1 = await conv.context(ctx);
  assert.equal(viewAfterR1.entries.some((e) => e.kind === "pi.reset"), false, "有兜底切模不得触发破坏性强制换页");

  // 第 2 轮（冷却期内）：0 次打向死掉的 p-cloud/m-cloud
  calls.length = 0;
  const r2 = await runtime.submitRound({
    chatKey: "qq:group:222",
    conv,
    content: "> 消息起始\n[m:2] 群友: 在吗\n> 消息结束",
    trigger: { messageId: "2", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(r2, "done");
  assert.equal(calls.some((c) => c.model === "p-cloud/m-cloud"), false, "冷却期内不得再试探死掉的主模型");
  assert.ok(calls.every((c) => c.model === "p-fb1/m-fb1"));

  // 第 3 轮：推进时钟越过 180s 冷却期 → 自动探活主模型，主模型仍挂 → 重新冷却并切回 fb1
  fakeNow += 180_001;
  calls.length = 0;
  const r3 = await runtime.submitRound({
    chatKey: "qq:group:222",
    conv,
    content: "> 消息起始\n[m:3] 群友: 恢复了吗\n> 消息结束",
    trigger: { messageId: "3", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(r3, "done");
  assert.equal(calls[0]?.model, "p-cloud/m-cloud", "冷却到期应首先试探主模型");
  assert.ok(calls.some((c) => c.model === "p-fb1/m-fb1"));
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).state, "open");

  // 第 4 轮：再次推进时钟并恢复主模型 → 探活成功恢复 closed，且同步回主模型 thinkingLevel=low
  fakeNow += 180_001;
  cloudUp = true;
  calls.length = 0;
  const r4 = await runtime.submitRound({
    chatKey: "qq:group:222",
    conv,
    content: "> 消息起始\n[m:4] 群友: 现在呢\n> 消息结束",
    trigger: { messageId: "4", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(r4, "done");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).state, "closed");
  assert.ok(calls.every((c) => c.model === "p-cloud/m-cloud" && c.thinking === "low"));

  // 校验 setConversationModel 幂等缓存键包含 thinkingLevel（同模型不同 thinkingLevel 必触发 commit）
  let commits = 0;
  const origCommit = fish.harness.commit.bind(fish.harness);
  fish.harness.commit = (async (...args: Parameters<typeof origCommit>) => {
    commits += 1;
    return origCommit(...args);
  }) as typeof fish.harness.commit;
  t.after(() => {
    fish.harness.commit = origCommit;
  });

  await fish.setConversationModel(conv.id, { model: { provider: "p-cloud", modelId: "m-cloud" }, thinkingLevel: "low" });
  const c0 = commits;
  await fish.setConversationModel(conv.id, { model: { provider: "p-cloud", modelId: "m-cloud" }, thinkingLevel: "low" });
  assert.equal(commits, c0, "同模型同 thinkingLevel 应命中缓存跳过 commit");
  await fish.setConversationModel(conv.id, { model: { provider: "p-cloud", modelId: "m-cloud" }, thinkingLevel: "off" });
  assert.equal(commits, c0 + 1, "同模型不同 thinkingLevel 必须重新 commit");
});

test("Review Focus #2 & #1：多模态主模型轮内降级纯文本兜底（剥离 entry + 剥离 submitContent + inlineVisionOn=false）", async (t) => {
  state.modelCircuit.reset();
  const conv = await runtime.conversationFor("qq:group:111");

  const seenByModel: Array<{ model: string; hasImage: boolean; inlineDuringRun: boolean }> = [];
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const key = `${model.provider}/${model.id}`;
    seenByModel.push({
      model: key,
      hasImage: hasImageInMessages(ctxArg.messages),
      inlineDuringRun: state.inlineVisionOn("qq:group:111"),
    });
    if (key === "p-local/m-multi") {
      return makeStream(assistantMsg(model, [], "error", "SSE 首包无响应超时（25s）"));
    }
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    if (!hadToolResult) {
      return makeStream(assistantMsg(model, [{ type: "toolCall", id: "tc1", name: "say_words", arguments: { replies: [{ messages: ["纯文本兜底收到"] }] } }], "toolUse"));
    }
    return makeStream(assistantMsg(model, [{ type: "text", text: "done" }], "stop"));
  }) as unknown as typeof state.models.streamSimple;

  const status = await runtime.submitRound({
    chatKey: "qq:group:111",
    conv,
    content: "> 消息起始\n[m:10] 群友: 看这张图\n> 消息结束",
    trigger: { messageId: "10", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
    imageBlocks: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  });
  assert.equal(status, "done");

  // 1) 主模型看到带图输入且期间 inlineVisionOn=true；兜底纯文本模型看到无图输入且期间 inlineVisionOn=false
  assert.equal(seenByModel[0]?.model, "p-local/m-multi");
  assert.equal(seenByModel[0]?.hasImage, true);
  assert.equal(seenByModel[0]?.inlineDuringRun, true);

  const textFallbackCalls = seenByModel.filter((c) => c.model === "p-text/m-text");
  assert.ok(textFallbackCalls.length >= 1);
  for (const c of textFallbackCalls) {
    assert.equal(c.hasImage, false, "切到纯文本兜底时不得传入任何 image block");
    assert.equal(c.inlineDuringRun, false, "切到纯文本兜底期间 inlineVisionOn 必须为 false 以解锁 look");
  }

  // 2) conv 上的已落盘 entry 已被 stripRoundImagesWithStatus 剥离图片块
  const view = await conv.context(ctx);
  for (const contrib of view.contributions) {
    assert.equal(hasImageInMessages(contrib), false, "落盘 entry 的 image block 必须已被剥离");
  }

  // 3) 冷却期内后续查 inlineVisionOn 仍为 false（因当前活跃模型是纯文本 p-text/m-text）
  assert.equal(state.inlineVisionOn("qq:group:111"), false);
  // 4) 会话原配置主模型仍保持 p-local（不被兜底链覆写）
  const resolved = state.modelsForChat("qq:group:111");
  assert.equal(resolved.main.providerId, "p-local");
});

test("Review Focus #3：私聊已开口轮（sayCount > 0）收尾 model_error 绝不 failover 防止重复回复", async (t) => {
  state.modelCircuit.reset();
  const conv = await runtime.conversationFor("qq:private:10001");
  const called: string[] = [];

  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const key = `${model.provider}/${model.id}`;
    called.push(key);
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    if (!hadToolResult) {
      // 同跳并行一个必然失败的 look（越界路径，工具错误不 terminate），保留收尾跳以观察尾流 model_error
      return makeStream(assistantMsg(model, [
        { type: "toolCall", id: "tc1", name: "say_words", arguments: { replies: [{ messages: ["我已经说话了"] }] } },
        { type: "toolCall", id: "tc1-keep", name: "look", arguments: { ref: "/etc/passwd" } },
      ], "toolUse"));
    }
    // 尾流报 model_error
    return makeStream(assistantMsg(model, [], "error", "SSE 流中断/无响应超时（5s）"));
  }) as unknown as typeof state.models.streamSimple;

  const status = await runtime.submitRound({
    chatKey: "qq:private:10001",
    conv,
    content: "> 消息起始\n[m:20] 主人: 在吗\n> 消息结束",
    trigger: { messageId: "20", mentionsBot: false, userId: 10001, kind: "answer" },
    reply: true,
  });
  assert.equal(status, "unanswered");
  assert.equal(called.some((m) => m !== "p-cloud/m-cloud"), false, "已开口后严禁切兜底重投");
});

test("Review Focus #5 & Critical #2：无兜底保持 3 次重试+末次强制换页；并发 @ 轮跳过 setConversationModel 与探针且 token 栈互不误删", async (t) => {
  // A) 无兜底群 "999"（byGroup["999"].fallbacks.main = []）：model_error 仍跑 3 次并触发末次强制换页
  state.modelCircuit.reset();
  const conv999 = await runtime.conversationFor("qq:group:999");
  // F-1c5128ce045b：统计本轮 conv.context 调用次数
  const origContext999 = conv999.context.bind(conv999);
  /** 仅统计 submitRound 自身帧发起的读取（换页等其它链路读上下文不算）。 */
  let contextReadsDuring999 = 0;
  t.after(() => {
    conv999.context = origContext999;
  });
  conv999.context = ((...a: Parameters<typeof origContext999>) => {
    if (/\bat submitRound \(/.test(new Error().stack ?? "")) contextReadsDuring999 += 1;
    return origContext999(...a);
  }) as typeof conv999.context;
  let calls999 = 0;
  const resetEvents999: string[] = [];
  spyReset(t, conv999, resetEvents999);
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: Array<{ content?: unknown }> }) => {
    if (isMemoryExtractPrompt(ctxArg.messages)) {
      return makeStream(assistantMsg(model, [{ type: "text", text: '{"candidates":[],"skipped":0}' }], "stop"));
    }
    calls999 += 1;
    return makeStream(assistantMsg(model, [], "error", "model_error"));
  }) as unknown as typeof state.models.streamSimple;

  const status999 = await runtime.submitRound({
    chatKey: "qq:group:999",
    conv: conv999,
    content: "> 消息起始\n[m:30] 群友: 试试\n> 消息结束",
    trigger: { messageId: "30", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(status999, "unanswered");
  assert.equal(calls999, 3, "无兜底群应保持 MAX_MODEL_ATTEMPTS = 3");
  // 换页改为机械原话切片零 LLM：验证第 3 次尝试前真实调用了 conv.reset 强制换页
  assert.equal(resetEvents999.includes("compact"), true, "无兜底群第 3 次尝试前触发统一强制换页");
  // 生产模式（YUGANG_CONTAINER=1 → isReplayModeAllowed=false）submitRound 自身绝不为回放观测读 conv.context
  assert.equal(contextReadsDuring999, 0, "生产模式每轮不得为回放观测调用 conv.context");
  // F-d28a4c1a56de：失败 / 熔断轮同样登记 outcome 且带脱敏原因，不再被回放记成「沉默」
  const outcome999 = runtime.lastRoundOutcomeOf("qq:group:999");
  assert.ok(outcome999, "失败轮应登记 outcome");
  assert.equal(outcome999.status, status999);
  assert.equal(outcome999.spokeCount, 0);
  assert.equal(outcome999.assistantCalls, 0);
  assert.match(outcome999.error ?? "", /model_error|unanswered/, "outcome.error 带失败原因");

  // B) 并发 @ 轮（wasBusyOnEntry === true）：跳过 setConversationModel 与 half-open 探针，token 栈互不误删
  state.modelCircuit.reset();
  let fakeNow = 5_000_000;
  t.mock.method(Date, "now", () => fakeNow);
  // 让 p-cloud/m-cloud 先进入 half_open 状态
  state.modelCircuit.recordFailure({ provider: "p-cloud", modelId: "m-cloud" }, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  fakeNow += 180_001;
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).state, "half_open");

  const conv222 = await runtime.conversationFor("qq:group:222");
  const fish = state.getFish();
  let setModelCalls = 0;
  const origSetModel = fish.setConversationModel;
  fish.setConversationModel = (async (...args: Parameters<typeof origSetModel>) => {
    setModelCalls += 1;
    return origSetModel(...args);
  }) as typeof fish.setConversationModel;
  t.after(() => {
    fish.setConversationModel = origSetModel;
  });

  // 模拟轮 1 已进入并将 conv 置为半开探针运行中
  let releaseRound1!: () => void;
  const round1Gate = new Promise<void>((resolve) => {
    releaseRound1 = resolve;
  });
  let round1Started!: () => void;
  const round1StartedPromise = new Promise<void>((resolve) => {
    round1Started = resolve;
  });

  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const key = `${model.provider}/${model.id}`;
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    const stream = createAssistantMessageEventStream();
    void (async () => {
      if (key === "p-cloud/m-cloud" && !hadToolResult) {
        round1Started();
        await round1Gate;
      }
      const msg = !hadToolResult
        ? assistantMsg(model, [{ type: "toolCall", id: "tc1", name: "say_words", arguments: { replies: [{ messages: ["ok"] }] } }], "toolUse")
        : assistantMsg(model, [{ type: "text", text: "done" }], "stop");
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    })();
    return stream;
  }) as unknown as typeof state.models.streamSimple;

  const p1 = runtime.submitRound({
    chatKey: "qq:group:222",
    conv: conv222,
    content: "> 消息起始\n[m:40] 群友: 第一条\n> 消息结束",
    trigger: { messageId: "40", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  await round1StartedPromise;
  const setCountAfterR1 = setModelCalls;

  // 在轮 1 未结算前并发提交轮 2（wasBusyOnEntry === true）
  const p2 = runtime.submitRound({
    chatKey: "qq:group:222",
    conv: conv222,
    content: "> 消息起始\n[m:41] 群友: 第二条\n> 消息结束",
    trigger: { messageId: "41", mentionsBot: true, userId: 1002, kind: "answer" },
    reply: true,
  });
  // 等 p2 跨过 absorbSecrets 进入 conv.submit 排队，再核对未触发 setConversationModel 与探针
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(setModelCalls, setCountAfterR1, "并发轮 2 在 wasBusyOnEntry=true 时必须跳过 setConversationModel");
  assert.equal(state.effectiveMainForChat("qq:group:222").modelId, "m-cloud");

  releaseRound1();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(s1, "done");
  assert.equal(s2, "done");
  assert.equal(setModelCalls, setCountAfterR1, "并发轮 2 结算全程均未重设模型");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).state, "closed");
});

test("F-763db3d87a10 & F-5cab52925ca1：submitRound 提前成功/setConversationModel 抛错释放全部半开租约；并发无法切模时不误污染兜底熔断器", async (t) => {
  state.modelCircuit.reset();
  let fakeNow = Date.now();
  const origDateNow = Date.now;
  Date.now = () => fakeNow;
  t.after(() => {
    Date.now = origDateNow;
    state.modelCircuit.reset();
  });

  const conv = await runtime.conversationFor("qq:group:111");
  const fish = state.getFish();

  // 场景 A：主模型与兜底模型同时 half_open，主模型首轮成功 → 兜底模型 probing 必须被释放
  state.modelCircuit.recordFailure({ provider: "p-local", modelId: "m-multi" }, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  state.modelCircuit.recordFailure({ provider: "p-text", modelId: "m-text" }, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  fakeNow += 180_001;
  assert.equal(state.modelCircuit.snapshot({ provider: "p-local", modelId: "m-multi" }).state, "half_open");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-text", modelId: "m-text" }).state, "half_open");

  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    if (!hadToolResult) {
      return makeStream(assistantMsg(model, [{ type: "toolCall", id: "tc1", name: "say_words", arguments: { replies: [{ messages: ["ok"] }] } }], "toolUse"));
    }
    return makeStream(assistantMsg(model, [{ type: "text", text: "done" }], "stop"));
  }) as unknown as typeof state.models.streamSimple;

  const sOk = await runtime.submitRound({
    chatKey: "qq:group:111",
    conv,
    content: "> 消息起始\n[m:50] 群友: 半开恢复测试\n> 消息结束",
    trigger: { messageId: "50", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(sOk, "done");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-local", modelId: "m-multi" }).state, "closed");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-text", modelId: "m-text" }).probing, false, "提前成功后后续半开候选探针租约不得泄漏");

  // 场景 B：setConversationModel 抛错时，所有已获取的 half_open 探针租约同样必须释放
  state.modelCircuit.recordFailure({ provider: "p-local", modelId: "m-multi" }, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  fakeNow += 180_001;
  const origSetModel = fish.setConversationModel;
  fish.setConversationModel = (async () => {
    throw new Error("sqlite busy");
  }) as typeof fish.setConversationModel;
  try {
    await assert.rejects(
      () => runtime.submitRound({
        chatKey: "qq:group:111",
        conv,
        content: "> 消息起始\n[m:51] 群友: configure 抛错测试\n> 消息结束",
        trigger: { messageId: "51", mentionsBot: true, userId: 1001, kind: "answer" },
        reply: true,
      }),
      /sqlite busy/,
    );
  } finally {
    fish.setConversationModel = origSetModel;
  }
  assert.equal(state.modelCircuit.snapshot({ provider: "p-local", modelId: "m-multi" }).probing, false, "setConversationModel 抛错后探针租约不得泄漏");

  // 场景 C（F-5cab52925ca1）：并发轮 2 以 wasBusyOnEntry=true 进入，当轮 2 失败且另一并发轮（轮 3）仍在途（无法安全切模）时，不得把旧模型失败误记入兜底模型熔断器
  state.modelCircuit.reset();
  let releaseR1!: () => void;
  const r1Gate = new Promise<void>((resolve) => { releaseR1 = resolve; });
  let r1Started!: () => void;
  const r1StartedPromise = new Promise<void>((resolve) => { r1Started = resolve; });
  let releaseR3!: () => void;
  const r3Gate = new Promise<void>((resolve) => { releaseR3 = resolve; });
  let r3Started!: () => void;
  const r3StartedPromise = new Promise<void>((resolve) => { r3Started = resolve; });

  let r2Attempted = 0;
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    const serialized = JSON.stringify(ctxArg.messages);
    const stream = createAssistantMessageEventStream();
    void (async () => {
      if (serialized.includes("并发占位1") && !serialized.includes("并发占位2") && !serialized.includes("并发占位3")) {
        if (!hadToolResult) {
          r1Started();
          await r1Gate;
        }
        const msg = !hadToolResult
          ? assistantMsg(model, [{ type: "toolCall", id: "tc-c1", name: "say_words", arguments: { replies: [{ messages: ["r1"] }] } }], "toolUse")
          : assistantMsg(model, [{ type: "text", text: "r1-done" }], "stop");
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: msg.stopReason, message: msg });
        stream.end(msg);
        return;
      }
      if (serialized.includes("并发占位2") && !serialized.includes("并发占位3")) {
        r2Attempted += 1;
        const errMsg = assistantMsg(model, [], "error", "401: Unauthorized");
        stream.push({ type: "start", partial: errMsg });
        stream.push({ type: "error", reason: "error", error: errMsg });
        stream.end(errMsg);
        return;
      }
      if (!hadToolResult) {
        r3Started();
        await r3Gate;
      }
      const msg = !hadToolResult
        ? assistantMsg(model, [{ type: "toolCall", id: "tc-c3", name: "say_words", arguments: { replies: [{ messages: ["r3"] }] } }], "toolUse")
        : assistantMsg(model, [{ type: "text", text: "r3-done" }], "stop");
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    })();
    return stream;
  }) as unknown as typeof state.models.streamSimple;

  const c1 = runtime.submitRound({
    chatKey: "qq:group:111",
    conv,
    content: "> 消息起始\n[m:52] 群友: 并发占位1\n> 消息结束",
    trigger: { messageId: "52", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  await r1StartedPromise;

  const c2 = runtime.submitRound({
    chatKey: "qq:group:111",
    conv,
    content: "> 消息起始\n[m:53] 群友: 并发占位2\n> 消息结束",
    trigger: { messageId: "53", mentionsBot: true, userId: 1002, kind: "answer" },
    reply: true,
  });
  const c3 = runtime.submitRound({
    chatKey: "qq:group:111",
    conv,
    content: "> 消息起始\n[m:54] 群友: 并发占位3\n> 消息结束",
    trigger: { messageId: "54", mentionsBot: true, userId: 1003, kind: "answer" },
    reply: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  releaseR1();
  const s2 = await c2;
  await r3StartedPromise;
  releaseR3();
  const [s1, s3] = await Promise.all([c1, c3]);

  assert.equal(s1, "done");
  assert.notEqual(s2, "done");
  assert.equal(s3, "done");
  assert.equal(r2Attempted, 1, "并发无法切模时轮 2 不得拿着旧模型重复尝试兜底循环");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-text", modelId: "m-text" }).state, "closed", "未切模时不得把旧模型失败误记入兜底模型 p-text/m-text 熔断器");
});

// ── 单候选 / 多候选提交循环合并为同一 candidateLoop 后的细微语义回归 ─────────────────────
// 四条分别锁定：末次尝试前的预置强制换页、runSubmission 的 recordEntry 差异、已开口轮的候选环早退与记账、
// 末级候选的同模型重试（sameModelRetried）。两分支的这些差异是刻意的，合并时不得被静默抹平。

type RoundConv = Awaited<ReturnType<typeof runtime.conversationFor>>;
type SubmitSeen = { type: string; entry: unknown };

/** 换页后台异步记忆抽提请求（与主模型同模型，会打到同一个 streamSimple mock）：单独识别并不计入 calls。 */
function isMemoryExtractPrompt(messages: Array<{ content?: unknown }>): boolean {
  const first = typeof messages[0]?.content === "string" ? messages[0].content : "";
  return first.includes("试金石");
}

/** 换页改为机械原话切片零 LLM：直接监听 conv.reset 记录真实换页发生时机。 */
function spyReset(t: TestContext, conv: RoundConv, events: string[]): void {
  const origReset = conv.reset.bind(conv);
  conv.reset = (async (...args: Parameters<typeof conv.reset>) => {
    events.push("compact");
    return origReset(...args);
  }) as typeof conv.reset;
  t.after(() => {
    conv.reset = origReset;
  });
}

/** 折叠连续的 compact 标记（单次换页视为不可分割单元）。 */
function collapseCompactions(events: string[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event !== "compact" || out[out.length - 1] !== "compact") out.push(event);
  }
  return out;
}

/** 记录每次 conv.submit 的形态（type 与 input 的 entry：null = 未记 entry），不改变行为。 */
function spySubmits(t: TestContext, conv: RoundConv): SubmitSeen[] {
  const seen: SubmitSeen[] = [];
  const origSubmit = conv.submit.bind(conv);
  conv.submit = (async (...args: Parameters<typeof conv.submit>) => {
    const [draft] = args;
    seen.push({ type: draft.type, entry: draft.type === "input" ? (draft.entry ?? null) : null });
    return origSubmit(...args);
  }) as typeof conv.submit;
  t.after(() => {
    conv.submit = origSubmit;
  });
  return seen;
}

test("候选循环合并回归 #1：单候选末次尝试前的预置强制换页——非 immediate 类恰好一次且在第 3 次提交之前；immediate 类与单次尝试均不预置换页", async (t) => {
  const conv = await runtime.conversationFor("qq:group:999");
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  const run = async (detail: string, messageId: string, modelAttempts?: number): Promise<string[]> => {
    state.modelCircuit.reset();
    const events: string[] = [];
    spyReset(t, conv, events);
    state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
      if (isMemoryExtractPrompt(ctxArg.messages as Array<{ content?: unknown }>)) {
        return makeStream(assistantMsg(model, [{ type: "text", text: '{"candidates":[],"skipped":0}' }], "stop"));
      }
      events.push(`${model.provider}/${model.id}`);
      return makeStream(assistantMsg(model, [], "error", detail));
    }) as unknown as typeof state.models.streamSimple;
    const status = await runtime.submitRound({
      chatKey: "qq:group:999",
      conv,
      content: `> 消息起始\n[m:${messageId}] 群友: 预置换页\n> 消息结束`,
      trigger: { messageId, mentionsBot: true, userId: 1001, kind: "answer" },
      reply: true,
      ...(modelAttempts !== undefined ? { modelAttempts } : {}),
    });
    assert.equal(status, "unanswered");
    return collapseCompactions(events);
  };

  // A) 普通权重错误（upstream / normal）：第 3 次（末次）尝试之前恰好预置换页一次，随后仍打满 3 次
  assert.deepEqual(
    await run("model_error", "60"),
    ["p-cloud/m-cloud", "p-cloud/m-cloud", "compact", "p-cloud/m-cloud"],
  );
  // B) 硬不可用（unavailable / immediate）：不预置换页，3 次尝试全部打向同一候选
  assert.deepEqual(
    await run("SSE 首包无响应超时（25s）", "61"),
    ["p-cloud/m-cloud", "p-cloud/m-cloud", "p-cloud/m-cloud"],
  );
  // C) 只允许 1 次尝试：没有「末次尝试前」可言（MAX_MODEL_ATTEMPTS > 1 不成立），不预置换页
  assert.deepEqual(await run("model_error", "64", 1), ["p-cloud/m-cloud"]);
});

test("候选循环合并回归 #2：context_overflow 强制换页后的重投——单候选仅首次尝试记 entry，多候选无落盘 entry 即重记 entry", async (t) => {
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  const run = async (chatKey: string, messageId: string): Promise<{ status: string; inputs: SubmitSeen[]; calls: string[] }> => {
    state.modelCircuit.reset();
    const conv = await runtime.conversationFor(chatKey);
    const seen = spySubmits(t, conv);
    const calls: string[] = [];
    spyReset(t, conv, calls);
    state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
      const key = `${model.provider}/${model.id}`;
      if (isMemoryExtractPrompt(ctxArg.messages as Array<{ content?: unknown }>)) {
        return makeStream(assistantMsg(model, [{ type: "text", text: '{"candidates":[],"skipped":0}' }], "stop"));
      }
      calls.push(key);
      if (isSpeakerCall(ctxArg)) return speakerSay(model, "换页后收到");
      const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
      // 首次尝试上下文溢出 → 强制换页；换页后的重投正常回话
      if (!hadToolResult && calls.filter((c) => c === key).length === 1) {
        return makeStream(assistantMsg(model, [], "error", "context_length_exceeded"));
      }
      if (!hadToolResult) return brainHandoff(model, "换页后收到", true);
      return makeStream(assistantMsg(model, [{ type: "text", text: "ok" }], "stop"));
    }) as unknown as typeof state.models.streamSimple;
    const status = await runtime.submitRound({
      chatKey,
      conv,
      content: `> 消息起始\n[m:${messageId}] 群友: 溢出\n> 消息结束`,
      trigger: { messageId, mentionsBot: true, userId: 1001, kind: "answer" },
      reply: true,
    });
    return { status, inputs: seen.filter((s) => s.type === "input"), calls: collapseCompactions(calls) };
  };

  // A) 单候选（无兜底群 999）：第 2 次尝试的 input 不重记 entry（recordEntry 仅 attempt === 1 为 true）
  const single = await run("qq:group:999", "62");
  assert.equal(single.status, "done");
  assert.deepEqual(single.calls, ["p-cloud/m-cloud", "compact", "p-cloud/m-cloud", "p-cloud/m-cloud"], "context_overflow 触发统一强制换页后重投成功");
  assert.equal(single.inputs.length, 2, "换页前后各一次 input 提交");
  assert.notEqual(single.inputs[0]!.entry, null, "首次尝试记 entry");
  assert.equal(single.inputs[1]!.entry, null, "单候选第 2 次尝试即便 lastPlacedEntryId 已被换页清掉也不重记 entry");

  // B) 多候选（222：m-cloud → fb1 → text）：context_overflow 不切候选；换页后的重投没有落盘 entry 就重记 entry
  const multi = await run("qq:group:222", "63");
  assert.equal(multi.status, "done");
  assert.deepEqual(multi.calls, ["p-cloud/m-cloud", "compact", "p-cloud/m-cloud", "p-cloud/m-cloud"], "context_overflow 不得切下一候选");
  assert.equal(multi.inputs.length, 2);
  assert.notEqual(multi.inputs[0]!.entry, null);
  assert.notEqual(multi.inputs[1]!.entry, null, "多候选 lastPlacedEntryId === undefined 时重投必须重记 entry");
});

test("候选循环合并回归 #3：多候选（私聊）已开口轮收尾 model_error 只记失败并立即中止候选环——不切下一候选、不同模型重试", async (t) => {
  state.modelCircuit.reset();
  const conv = await runtime.conversationFor("qq:private:10001");
  const calls: string[] = [];
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    calls.push(`${model.provider}/${model.id}`);
    if (!hasToolResultThisTurn(ctxArg.messages)) {
      // 并行挂一个必然失败的 look，确保首跳不因 say_words.terminate 提前结束，从而稳定进入收尾 model_error 路径
      return makeStream(
        assistantMsg(
          model,
          [
            { type: "toolCall", id: "tc1", name: "say_words", arguments: { replies: [{ messages: ["我已经说话了"] }] } },
            { type: "toolCall", id: "tc2", name: "look", arguments: { ref: "/etc/passwd" } },
          ],
          "toolUse",
        ),
      );
    }
    // 尾流报普通权重错误（upstream / normal，failover=true）：若没有「已开口」早退，这里会切下一候选
    return makeStream(assistantMsg(model, [], "error", "model_error"));
  }) as unknown as typeof state.models.streamSimple;

  const status = await runtime.submitRound({
    chatKey: "qq:private:10001",
    conv,
    content: "> 消息起始\n[m:65] 主人: 在吗\n> 消息结束",
    trigger: { messageId: "65", mentionsBot: false, userId: 10001, kind: "answer" },
    reply: true,
  });
  assert.equal(status, "unanswered");
  assert.deepEqual(calls, ["p-cloud/m-cloud", "p-cloud/m-cloud"], "已开口后只允许收尾那一次失败，不得再打向任何候选");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-cloud", modelId: "m-cloud" }).failures, 1, "收尾 model_error 必须记到当前候选的熔断器");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-fb1", modelId: "m-fb1" }).failures, 0, "未切到的候选不得被记账");
  assert.equal(state.modelCircuit.snapshot({ provider: "p-text", modelId: "m-text" }).failures, 0);
});

test("候选循环合并回归 #4：多候选末级候选遇 normal 权重错误仅同模型再试一次（sameModelRetried），immediate 权重不重试", async (t) => {
  const conv = await runtime.conversationFor("qq:group:222");
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  const run = async (detail: string, messageId: string, lastCandidateRecovers = false): Promise<{ status: string; calls: string[] }> => {
    state.modelCircuit.reset();
    const calls: string[] = [];
    state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
      const key = `${model.provider}/${model.id}`;
      if (isSpeakerCall(ctxArg)) return speakerSay(model, "末级重试成功");
      calls.push(key);
      const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
      if (hadToolResult) {
        return makeStream(assistantMsg(model, [{ type: "text", text: "ok" }], "stop"));
      }
      if (lastCandidateRecovers && key === "p-text/m-text" && calls.filter((c) => c === key).length === 2) {
        return brainHandoff(model, "收到", true);
      }
      return makeStream(assistantMsg(model, [], "error", detail));
    }) as unknown as typeof state.models.streamSimple;
    const status = await runtime.submitRound({
      chatKey: "qq:group:222",
      conv,
      content: `> 消息起始\n[m:${messageId}] 群友: 全链失败\n> 消息结束`,
      trigger: { messageId, mentionsBot: true, userId: 1001, kind: "answer" },
      reply: true,
    });
    return { status, calls };
  };

  // A) 普通权重错误：主 → fb1 → 末级 text 失败后同模型再试一次，仍失败即中止（不会第 3 次打向 text）
  const a = await run("model_error", "70");
  assert.equal(a.status, "unanswered");
  assert.deepEqual(a.calls, ["p-cloud/m-cloud", "p-fb1/m-fb1", "p-text/m-text", "p-text/m-text"]);
  // B) 硬不可用（immediate）：末级候选不重试
  const b = await run("SSE 首包无响应超时（25s）", "71");
  assert.equal(b.status, "unanswered");
  assert.deepEqual(b.calls, ["p-cloud/m-cloud", "p-fb1/m-fb1", "p-text/m-text"]);
  // C) 末级候选的同模型重试是一次真实重投：say_words 成功后再收尾
  const c = await run("model_error", "72", true);
  assert.equal(c.status, "done");
  assert.deepEqual(c.calls, ["p-cloud/m-cloud", "p-fb1/m-fb1", "p-text/m-text", "p-text/m-text", "p-text/m-text"]);
});

// ── 双模型链 [M1, M2] 的候选环边界（阶段 ③ 审查 F-8632f8ce1748 / F-42ad09af33de / F-3f027c60163c / F-1f2bbcdb88a2）──
// 群 333 的配置链恰好两个模型。单 / 多模型链的分叉只看配置链长度，不看本轮 selectCandidates 过滤后剩下的候选数：
// M1 熔断打开后只剩 [M2] 仍是「有兜底的链」，不得退化成无兜底单模型的 3 次重试 + 预置强制换页；
// 熔断器记账永远记到实际发起请求的模型上；并发切模闸必须在 await submitOnce() 之后按实时在途轮数裁定。

const CHAIN2_M1 = { provider: "p-cloud", modelId: "m-cloud" };
const CHAIN2_M2 = { provider: "p-text", modelId: "m-text" };
const TRIP_IMMEDIATE = { failover: true, tripWeight: "immediate", kind: "unavailable" } as const;

test("双模型链 (a)：M1 open、M2 closed、忙态轮沿用 M1 失败时故障只记到 M1，绝不污染未调用的健康兜底 M2", async (t) => {
  state.modelCircuit.reset();
  const conv = await runtime.conversationFor("qq:group:333");
  let releaseR1!: () => void;
  const r1Gate = new Promise<void>((resolve) => { releaseR1 = resolve; });
  let r1Started!: () => void;
  const r1StartedPromise = new Promise<void>((resolve) => { r1Started = resolve; });
  const calls: string[] = [];
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const key = `${model.provider}/${model.id}`;
    if (isSpeakerCall(ctxArg)) return speakerSay(model, "r1");
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    const serialized = JSON.stringify(ctxArg.messages);
    const isR1 = serialized.includes("链二占位A") && !serialized.includes("链二占位B");
    const isR2 = serialized.includes("链二占位B");
    const stream = createAssistantMessageEventStream();
    void (async () => {
      calls.push(key);
      if (isR1 && !hadToolResult) {
        r1Started();
        await r1Gate;
      }
      // 轮 2 沿用 M1 发请求并硬不可用（immediate）；轮 1 正常调用 say_words 收尾
      const msg = isR2
        ? assistantMsg(model, [], "error", "SSE 首包无响应超时（25s）")
        : hadToolResult
          ? assistantMsg(model, [{ type: "text", text: "ok" }], "stop")
          : assistantMsg(model, [
              { type: "toolCall", id: "tc-2a", name: "say_words", arguments: { replies: [{ messages: ["r1"] }] } },
              { type: "toolCall", id: "tc-2a-keep", name: "look", arguments: { ref: "/etc/passwd" } },
            ], "toolUse");
      if (msg.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: msg });
        stream.end(msg);
        return;
      }
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    })();
    return stream;
  }) as unknown as typeof state.models.streamSimple;

  const r1 = runtime.submitRound({
    chatKey: "qq:group:333",
    conv,
    content: "> 消息起始\n[m:80] 群友: 链二占位A\n> 消息结束",
    trigger: { messageId: "80", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  await r1StartedPromise;
  // 轮 1 仍在 M1 上等待期间，进程级共享熔断器（其它角色 / 会话记的账）把 M1 判为硬不可用：忙态入场的轮 2 只剩 [M2] 可选
  state.modelCircuit.recordFailure(CHAIN2_M1, TRIP_IMMEDIATE);
  assert.equal(state.modelCircuit.snapshot(CHAIN2_M1).state, "open");
  assert.equal(state.modelCircuit.snapshot(CHAIN2_M2).state, "closed");

  const r2 = runtime.submitRound({
    chatKey: "qq:group:333",
    conv,
    content: "> 消息起始\n[m:81] 群友: 链二占位B\n> 消息结束",
    trigger: { messageId: "81", mentionsBot: true, userId: 1002, kind: "answer" },
    reply: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  releaseR1();
  const [s1, s2] = await Promise.all([r1, r2]);

  assert.equal(s1, "done");
  assert.notEqual(s2, "done", "并发在途无法切模：轮 2 沿用 M1 失败后只能中止");
  assert.equal(calls.filter((c) => c === "p-text/m-text").length, 0, "并发无法切模时轮 2 从未调用 M2");
  assert.equal(calls.filter((c) => c === "p-cloud/m-cloud").length, 3, "轮 1（say_words + 收尾）2 次 + 轮 2 仅一次：忙态轮不得按单候选连试 3 次");
  assert.equal(state.modelCircuit.snapshot(CHAIN2_M2).failures, 0, "忙态沿用 M1 的失败绝不能记到健康兜底 M2 的熔断器");
  assert.equal(state.modelCircuit.snapshot(CHAIN2_M2).state, "closed");
  assert.equal(state.modelCircuit.snapshot(CHAIN2_M1).state, "open", "故障记在实际发起请求的 M1 上");
});

test("双模型链 (b)：M1 open、空闲轮仅剩 [M2] 时，M2 遇 immediate 不连试 3 次、遇 normal 最多同模型重试 1 次且绝不预置强制换页", async (t) => {
  const conv = await runtime.conversationFor("qq:group:333");
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });

  const run = async (detail: string, messageId: string): Promise<{ status: string; events: string[] }> => {
    state.modelCircuit.reset();
    const events: string[] = [];
    spyReset(t, conv, events);
    state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
      if (isMemoryExtractPrompt(ctxArg.messages as Array<{ content?: unknown }>)) {
        return makeStream(assistantMsg(model, [{ type: "text", text: '{"candidates":[],"skipped":0}' }], "stop"));
      }
      events.push(`${model.provider}/${model.id}`);
      return makeStream(assistantMsg(model, [], "error", detail));
    }) as unknown as typeof state.models.streamSimple;
    state.modelCircuit.recordFailure(CHAIN2_M1, TRIP_IMMEDIATE);
    const status = await runtime.submitRound({
      chatKey: "qq:group:333",
      conv,
      content: `> 消息起始\n[m:${messageId}] 群友: 只剩兜底\n> 消息结束`,
      trigger: { messageId, mentionsBot: true, userId: 1001, kind: "answer" },
      reply: true,
    });
    return { status, events: collapseCompactions(events) };
  };

  // A) immediate：M2 只打 1 次即中止（有兜底的链不连试 3 次）
  const a = await run("SSE 首包无响应超时（25s）", "82");
  assert.equal(a.status, "unanswered");
  assert.deepEqual(a.events, ["p-text/m-text"]);
  // B) normal：末级同模型最多重试 1 次，且绝不预置破坏性强制换页
  const b = await run("model_error", "83");
  assert.equal(b.status, "unanswered");
  assert.deepEqual(b.events, ["p-text/m-text", "p-text/m-text"], "双模型链只剩 M2 时同模型最多重试 1 次且不得预置强制换页");
});

test("双模型链 (c)：空闲入场轮 1 等待 M1 期间并发轮 2 进入，轮 1 遇 failover 错误时不切模到 M2，群聊有图拍结束后不再写 fish.image_strip", async (t) => {
  state.modelCircuit.reset();
  const conv = await runtime.conversationFor("qq:group:333");
  const fish = state.getFish();
  const setModelCalls: string[] = [];
  const origSetModel = fish.setConversationModel;
  fish.setConversationModel = (async (...args: Parameters<typeof origSetModel>) => {
    const [, cfg] = args;
    setModelCalls.push(`${cfg.model.provider}/${cfg.model.modelId}`);
    return origSetModel(...args);
  }) as typeof fish.setConversationModel;
  t.after(() => {
    fish.setConversationModel = origSetModel;
  });

  let releaseR1!: () => void;
  const r1Gate = new Promise<void>((resolve) => { releaseR1 = resolve; });
  let r1Started!: () => void;
  const r1StartedPromise = new Promise<void>((resolve) => { r1Started = resolve; });
  const calls: string[] = [];
  let r1SawImage = false;
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  state.models.streamSimple = ((model: { provider: string; id: string }, ctxArg: { messages: unknown[] }) => {
    const key = `${model.provider}/${model.id}`;
    if (isSpeakerCall(ctxArg)) return speakerSay(model, "r");
    const hadToolResult = hasToolResultThisTurn(ctxArg.messages);
    const serialized = JSON.stringify(ctxArg.messages);
    const isR1 = serialized.includes("链二占位C") && !serialized.includes("链二占位D");
    const isR2 = serialized.includes("链二占位D");
    const stream = createAssistantMessageEventStream();
    void (async () => {
      calls.push(key);
      if (isR1 && !hadToolResult) {
        r1SawImage = hasImageInMessages(ctxArg.messages);
        r1Started();
        await r1Gate;
      }
      // 轮 1 首次调用：M1 硬不可用（可切兜底的 immediate 类）；其余调用（含被错切到 M2 时）正常回话，便于观测
      const msg = isR1 && !hadToolResult
        ? assistantMsg(model, [], "error", "SSE 首包无响应超时（25s）")
        : hadToolResult
          ? assistantMsg(model, [{ type: "text", text: "ok" }], "stop")
          : assistantMsg(model, [
              { type: "toolCall", id: "tc-2c", name: "say_words", arguments: { replies: [{ messages: ["r"] }] } },
              { type: "toolCall", id: "tc-2c-keep", name: "look", arguments: { ref: "/etc/passwd" } },
            ], "toolUse");
      if (msg.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: msg });
        stream.end(msg);
        return;
      }
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    })();
    return stream;
  }) as unknown as typeof state.models.streamSimple;

  const r1 = runtime.submitRound({
    chatKey: "qq:group:333",
    conv,
    content: "> 消息起始\n[m:84] 群友: 链二占位C\n> 消息结束",
    trigger: { messageId: "84", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
    imageBlocks: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  });
  await r1StartedPromise;
  // 轮 1 空闲入场（wasBusyOnEntry=false）等待 M1 期间，并发轮 2 进入使 activeSubmitRounds = 2
  // 并发轮 2 不带图
  const r2 = runtime.submitRound({
    chatKey: "qq:group:333",
    conv,
    content: "> 消息起始\n[m:85] 群友: 链二占位D\n> 消息结束",
    trigger: { messageId: "85", mentionsBot: true, userId: 1002, kind: "answer" },
    reply: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  releaseR1();
  const [s1, s2] = await Promise.all([r1, r2]);

  assert.notEqual(s1, "done", "轮 1 无法安全切模时只能中止");
  assert.equal(r1SawImage, true, "轮 1 首次调用必须真实带图（否则不剥图断言无意义）");
  assert.equal(s2, "done", "轮 2 沿 M1 正常完成");
  assert.equal(calls.filter((c) => c === "p-text/m-text").length, 0, "并发在途时轮 1 不得切到 M2");
  assert.equal(setModelCalls.includes("p-text/m-text"), false, "并发在途时不得把会话模型改写为 M2");
  assert.equal(calls.filter((c) => c === "p-cloud/m-cloud").length, 3, "轮 1 仅一次（immediate 不重试）+ 轮 2（say_words + 收尾）2 次");
  // 群聊不再拍末剥图：有图拍结束后不得写入 fish.image_strip（图片留在上下文吃前缀缓存）
  const afterR1 = await conv.context(ctx);
  assert.equal(
    afterR1.entries.some((entry) => entry.kind === "fish.image_strip"),
    false,
    "群聊有图拍结束后不得写入 fish.image_strip",
  );
});

test("纯文本首选入场时全页剥图返回 unanswered：安全中止候选环且不抛 TypeError", async (t) => {
  state.modelCircuit.reset();
  // 打开双模型链 M1 的熔断器，使纯文本兜底 M2 成为 idx === 0 首选候选
  state.modelCircuit.recordFailure(CHAIN2_M1, TRIP_IMMEDIATE);
  t.after(() => state.modelCircuit.reset());

  const conv = await runtime.conversationFor("qq:group:333");
  const origStream = state.models.streamSimple;
  t.after(() => {
    state.models.streamSimple = origStream;
  });
  let textCalled = false;
  state.models.streamSimple = ((model: { provider: string; id: string }) => {
    if (model.provider === "p-text") textCalled = true;
    const stream = createAssistantMessageEventStream();
    const msg = assistantMsg(model, [{ type: "text", text: "ok" }], "stop");
    stream.push({ type: "start", partial: msg });
    stream.push({ type: "done", reason: "stop", message: msg });
    stream.end(msg);
    return stream;
  }) as unknown as typeof state.models.streamSimple;

  // 先在活跃页写入一条带图 entry
  const seed = await conv.submit(
    {
      type: "input",
      content: [
        { type: "text", text: "> 消息起始\n[m:90] 群友: 老图\n> 消息结束" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    },
    ctx,
  );
  await seed.wait(ctx);

  // 拦截 conv.submit，让 fish.image_strip write 返回 unanswered
  const origSubmit = conv.submit.bind(conv);
  t.after(() => {
    conv.submit = origSubmit;
  });
  const fish = state.getFish();
  const setModelCalls: string[] = [];
  const origSetModel = fish.setConversationModel;
  fish.setConversationModel = (async (...args: Parameters<typeof origSetModel>) => {
    const [, cfg] = args;
    setModelCalls.push(`${cfg.model.provider}/${cfg.model.modelId}`);
    return origSetModel(...args);
  }) as typeof fish.setConversationModel;
  t.after(() => {
    fish.setConversationModel = origSetModel;
  });
  conv.submit = (async (req: Parameters<typeof conv.submit>[0], c: Parameters<typeof conv.submit>[1]) => {
    if (req.type === "write" && (req as { entry?: { kind?: string } }).entry?.kind === "fish.image_strip") {
      return {
        id: "strip-unanswered",
        status: async () => ({ status: "unanswered" as const }),
        wait: async () => ({ status: "unanswered" as const }),
      };
    }
    return origSubmit(req, c);
  }) as typeof conv.submit;

  const status = await runtime.submitRound({
    chatKey: "qq:group:333",
    conv,
    content: "> 消息起始\n[m:91] 群友: 追问\n> 消息结束",
    trigger: { messageId: "91", mentionsBot: true, userId: 1001, kind: "answer" },
    reply: true,
  });
  assert.equal(status, "error", "全页剥图 unanswered 必须安全中止并返回 error，绝不抛 TypeError");
  assert.equal(textCalled, false, "剥图未确认时绝不得放行带图上下文给纯文本模型");
  assert.equal(setModelCalls.includes("p-text/m-text"), false, "剥图未确认前绝不得把 AgentDoc.model 改写为纯文本模型");
});
