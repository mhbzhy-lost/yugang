import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { loadPrompts } from "../src/prompt/index.ts";
import { createModelCircuitBreaker } from "../src/model/fallback.ts";
import { describeImage } from "../src/media/describe.ts";
import { BrowserSubagentError, runBrowserSubagent } from "../src/browser/agent.ts";
import { createBrowserSandboxSink } from "../src/browser/sandbox-sink.ts";
import type { BrowserActionRequest, BrowserActionResult, BrowserClient } from "../src/browser/client.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { createCompactor } from "../src/compact.ts";
import { extractMemories } from "../src/memory/extract.ts";
import { createMemoryPublicizer } from "../src/memory/approval.ts";
import { openFish } from "../src/harness.ts";
import { splitPendingPatch } from "../src/memory/index.ts";
import { createSlangModule } from "../src/slang/runtime.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS_DIR = join(ROOT, "prompt");
const PROMPTS = loadPrompts(PROMPTS_DIR);

const PRIMARY = { provider: "p-main", modelId: "m-primary" };
const FB1 = { provider: "p-fb1", modelId: "m-fb1" };
const FB2 = { provider: "p-fb2", modelId: "m-fb2" };
/** 1×1 PNG 文件头 + 64 字节载荷：画师子代理 drawExec 桩的出图（内核只落盘与入队，不解码）。 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
/** 画师直出的合法双轨 10 键参数（二级规划器已拍平：内核零 LLM 校验）。 */
const DRAW_VALID_DUAL = {
  layout_prompt: "A silver-haired girl smiles under soft indoor light.",
  prompt: "1girl, solo, silver hair, smile, indoor window light.",
};

function assistantToolCall(name: string, args: Record<string, unknown>) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name, arguments: args }],
    api: "openai-completions",
    provider: "x",
    model: "y",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "toolUse",
    timestamp: 1,
  };
}

/** 画师子代理（runDrawSubagent）最小夹具：agents/draw bundle + 默认 anima3.8b-wan 后端 + drawExec 桩；onWan 断言每张图都走默认底模。 */
async function painterFixture(t: { after: (fn: () => void) => void }) {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-drawer-fallback-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const { runDrawSubagent } = await import("../src/subagents/draw/index.ts");
  const { loadAgentBundle } = await import("../src/prompt/index.ts");
  const bundle = loadAgentBundle(join(ROOT, "agents"), "draw");
  const graphs: unknown[] = [];
  const deps = {
    prompts: PROMPTS,
    mediaRoot,
    comfyUrl: "http://127.0.0.1:8188",
    drawBackends: new Map([["anima3.8b-wan", anima38bWanBackend]]),
    drawExec: async (_url: string, graph: unknown, opts: { onSubmitted: () => void }) => {
      graphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  } as never;
  const run = (input: {
    models: Models;
    candidates: readonly { provider: string; modelId: string }[];
    circuit: ReturnType<typeof createModelCircuitBreaker>;
    jobId: string;
    signal?: AbortSignal;
  }) =>
    runDrawSubagent({
      conversationId: `conv-${input.jobId}`,
      jobId: input.jobId,
      prompt: "画一个银发少女",
      mode: "local",
      refs: [],
      snapshot: {},
      signal: input.signal ?? new AbortController().signal,
      deps,
      deliverOutbound: async () => {},
      systemPrompt: bundle.systemPrompt,
      specs: bundle.tools,
      models: input.models,
      circuit: input.circuit,
      candidates: input.candidates,
    } as never);
  const onWan = () => graphs.every((graph) => Object.values(graph as Record<string, { class_type: string }>).some((node) => node.class_type === "YugangDashScopeImage"));
  return { run, graphs, onWan };
}

test("vision (describeImage)：3 级兜底链、熔断后直跳 fb1、400/1301 不熔断、全链失败兼容旧 reason", async () => {
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, log: () => {} });
  const calls: string[] = [];
  let mode: "primary_down_fb1_503" | "filtered_primary" | "all_fail" | "all_filtered" = "primary_down_fb1_503";

  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      calls.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (mode === "primary_down_fb1_503") {
            if (model.provider === PRIMARY.provider) throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
            if (model.provider === FB1.provider) return { content: [], stopReason: "error", errorMessage: "503 Service Unavailable" };
            return { content: [{ type: "text", text: "fb2看到的图" }], stopReason: "stop" };
          }
          if (mode === "filtered_primary") {
            if (model.provider === PRIMARY.provider) return { content: [], stopReason: "error", errorMessage: '400 {"code":"1301"}' };
            return { content: [{ type: "text", text: "fb1绕过审核看到" }], stopReason: "stop" };
          }
          if (mode === "all_filtered") {
            return { content: [], stopReason: "error", errorMessage: '400 {"code":"1301"}' };
          }
          return { content: [], stopReason: "error", errorMessage: "500 server error" };
        },
      };
    },
  } as unknown as Models;

  // 1) primary ECONNREFUSED + fb1 503 -> fb2 成功，primary 与 fb1 均立刻 open
  const r1 = await describeImage(
    {
      models,
      prompts: PROMPTS,
      visionModel: PRIMARY,
      visionFallbacks: [FB1, FB2],
      circuit,
    } as never,
    "AAAA",
    "image/png",
  );
  assert.deepEqual(r1, { ok: true, text: "fb2看到的图" });
  assert.deepEqual(calls, ["p-main/m-primary", "p-fb1/m-fb1", "p-fb2/m-fb2"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");
  assert.equal(circuit.snapshot(FB1).state, "open");

  // 2) 重置熔断后测 400/1301：切兜底 fb1 成功且 primary 保持 closed；下一次仍会先试 primary
  circuit.reset();
  calls.length = 0;
  mode = "filtered_primary";
  const r2 = await describeImage(
    {
      models,
      prompts: PROMPTS,
      visionModel: PRIMARY,
      visionFallbacks: [FB1, FB2],
      circuit,
    } as never,
    "AAAA",
    "image/png",
  );
  assert.deepEqual(r2, { ok: true, text: "fb1绕过审核看到" });
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");

  // 3) primary 被熔断后第 2 次跳过 primary 直走 fb1；全链被拒返回 fallback_filtered，全链错误返回 fallback_failed
  circuit.recordFailure(PRIMARY, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  calls.length = 0;
  mode = "all_filtered";
  const r3 = await describeImage(
    {
      models,
      prompts: PROMPTS,
      visionModel: PRIMARY,
      visionFallbacks: [FB1],
      circuit,
    } as never,
    "AAAA",
    "image/png",
  );
  assert.deepEqual(r3, { ok: false, reason: "fallback_filtered" });
  assert.deepEqual(calls, ["p-fb1/m-fb1"], "primary 熔断期间应跳过主视觉直接走 fb1");

  calls.length = 0;
  mode = "all_fail";
  const r4 = await describeImage(
    {
      models,
      prompts: PROMPTS,
      visionModel: PRIMARY,
      visionFallbacks: [FB1],
      circuit,
    } as never,
    "AAAA",
    "image/png",
  );
  assert.deepEqual(r4, { ok: false, reason: "fallback_failed" });
});

test("drawer (runDrawSubagent) & Review Focus #1：upstream 切云端兜底后画师仍走默认 anima3.8b-wan；draw 参数报错只同模型自纠不切模型", async (t) => {
  const { run, graphs, onWan } = await painterFixture(t);
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, log: () => {} });
  const called: string[] = [];
  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      called.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (model.provider === PRIMARY.provider) {
            throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
          }
          return assistantToolCall("draw", DRAW_VALID_DUAL);
        },
      };
    },
  } as unknown as Models;
  // 1) primary ECONNREFUSED → 同一工具步内切兜底 fb1 → 画师在 fb1 上写出合法双轨 10 键参数 → 内核零 LLM 校验放行；primary 立刻 open
  const ok = await run({ models, candidates: [PRIMARY, FB1], circuit, jobId: "job-upstream" });
  assert.equal(ok.outcome.status, "ok");
  assert.equal(ok.failure, undefined);
  assert.equal(ok.delivered.length, 1, "兜底模型上的画师照常交付");
  assert.deepEqual(called, ["p-main/m-primary", "p-fb1/m-fb1"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");
  assert.equal(circuit.snapshot(FB1).state, "closed", "兜底成功的候选不记熔断");
  assert.equal(graphs.length, 1);
  assert.ok(onWan(), "切兜底后仍严格路由至默认 anima3.8b-wan（底模由 drawMainBackend 决定，与模型无关）");

  // 2) invalid_args 只走同模型自纠（工具 isError 回给画师），不切兜底也不熔断：第 2 次写对即交付
  const circuit2 = createModelCircuitBreaker({ cooldownMs: 180_000, log: () => {} });
  const badCalls: string[] = [];
  const badModels = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      badCalls.push(`${model.provider}/${model.id}`);
      const first = badCalls.length === 1;
      return {
        result: async () => assistantToolCall("draw", first ? { layout_prompt: "", prompt: "中文不行" } : DRAW_VALID_DUAL),
      };
    },
  } as unknown as Models;
  const corrected = await run({ models: badModels, candidates: [PRIMARY, FB1], circuit: circuit2, jobId: "job-invalid-args" });
  assert.deepEqual(badCalls, ["p-main/m-primary", "p-main/m-primary"], "invalid_args 只自纠同模型 2 次，绝不切兜底");
  assert.equal(circuit2.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit2.snapshot(PRIMARY).failures, 0, "工具参数报错不是模型失败，不记熔断");
  assert.equal(corrected.outcome.status, "ok");
  assert.equal(corrected.delivered.length, 1, "修正后同任务重试交付成功");
});

test("browser (runBrowserSubagent)：503/ECONNREFUSED 步内切兜底并共享熔断；invalid_schema/abort 不切兜底", async () => {
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, log: () => {} });
  const called: string[] = [];
  let fbStep = 0;

  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      called.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (model.provider === PRIMARY.provider) {
            return {
              role: "assistant",
              content: [],
              stopReason: "error",
              errorMessage: "503 Service Unavailable",
              timestamp: 1_700_000_000_000,
            };
          }
          fbStep += 1;
          if (fbStep === 1) {
            return {
              role: "assistant",
              content: [{ type: "toolCall", id: "n1", name: "navigate", arguments: { url: "https://example.com" } }],
              stopReason: "toolUse",
              timestamp: 1_700_000_000_000,
            };
          }
          return {
            role: "assistant",
            content: [{ type: "text", text: "兜底浏览器完成" }],
            stopReason: "stop",
            timestamp: 1_700_000_000_000,
          };
        },
      };
    },
  } as unknown as Models;

  const sandboxClient: SandboxClient = {
    write: async (req) => ({ path: req.path, bytes: Buffer.byteLength(req.content, "utf8") }),
  } as unknown as SandboxClient;
  const client: BrowserClient = {
    async action(req: BrowserActionRequest): Promise<BrowserActionResult> {
      return { ok: true, action: req.action, finalUrl: "https://example.com", title: "Example", text: "ok" };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  const sink = createBrowserSandboxSink({ runId: "run-fb-1", conversationId: "conv-1", sandboxClient });
  const res = await runBrowserSubagent({
    runId: "run-fb-1",
    persona: "爱莉希雅",
    task: "看一眼网页",
    models,
    modelRef: PRIMARY,
    fallbackModelRefs: [FB1],
    circuit,
    prompts: PROMPTS,
    client,
    sandboxSink: sink,
  } as never);
  assert.equal(res.aborted, false);
  assert.equal(res.summary, "兜底浏览器完成");
  assert.deepEqual(called, ["p-main/m-primary", "p-fb1/m-fb1", "p-fb1/m-fb1"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");

  // invalid_schema 不切兜底
  await assert.rejects(
    () => runBrowserSubagent({
      runId: "run-fb-2",
      persona: "爱莉希雅",
      task: "看一眼网页",
      models,
      modelRef: PRIMARY,
      fallbackModelRefs: [FB1],
      circuit,
      prompts: { ...PROMPTS, browserToolsSchema: { tools: [] } },
      client,
      sandboxSink: sink,
    } as never),
    (err: unknown) => err instanceof BrowserSubagentError && err.code === "invalid_schema",
  );

  // signal.aborted 不切兜底
  const ac = new AbortController();
  ac.abort();
  const abortRes = await runBrowserSubagent({
    runId: "run-fb-3",
    persona: "爱莉希雅",
    task: "看一眼网页",
    models,
    modelRef: PRIMARY,
    fallbackModelRefs: [FB1],
    circuit,
    prompts: PROMPTS,
    client,
    sandboxSink: sink,
    signal: ac.signal,
  } as never);
  assert.equal(abortRes.aborted, true);
});

test("compact + extractMemories + fish/compactor(reconcile) + publicizePendingForApproval + slang：全链路兜底与 Critical #1", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-consumers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, log: () => {} });

  // 1) extractMemories：主模型 stopReason=error 携带 errorMessage=ECONNREFUSED -> 立刻熔断并切兜底返回 ok
  const extractCalls: string[] = [];
  const extractModels = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      extractCalls.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (model.provider === PRIMARY.provider) {
            return {
              content: [],
              stopReason: "error",
              errorMessage: "connect ECONNREFUSED 127.0.0.1:8080",
            };
          }
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                candidates: [{ action: "ADD", type: "fact", subject: "qq:1001", text: "喜欢喝乌龙茶", source: "stated", confidence: "high" }],
                skipped: 0,
              }),
            }],
            stopReason: "stop",
          };
        },
      };
    },
  } as unknown as Models;

  const extracted = await extractMemories(
    {
      models: extractModels,
      model: PRIMARY,
      fallbacks: [FB1],
      circuit,
      prompts: PROMPTS,
    } as never,
    {
      transcript: "[m:1] 小明(1001): 我超喜欢喝乌龙茶",
      known: "qq:1001 小明",
      subjects: [{ subject: "qq:1001", name: "小明" }],
      inboundTexts: ["我超喜欢喝乌龙茶"],
    },
  );
  assert.equal(extracted.status, "ok");
  assert.deepEqual(extractCalls, ["p-main/m-primary", "p-fb1/m-fb1"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");

  // 2) compact 剖面生成：主模型 ECONNREFUSED 立即切兜底完成换页（不重试死模型 3 次、不退化机械换页）
  circuit.reset();
  const compactCalls: string[] = [];
  const compactModels = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      compactCalls.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (model.provider === PRIMARY.provider) {
            throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
          }
          return {
            content: [{ type: "text", text: '{"threads":[],"promises":[{"quote":"今晚一起打游戏","status":"open"}],"mood":"开心"}' }],
            stopReason: "stop",
          };
        },
      };
    },
  } as unknown as Models;

  let resetContent = "";
  const fakeConversation = {
    id: "conv-compact-1",
    context: async () => ({
      entries: [
        {
          kind: "fish.inbound",
          at: 1_700_000_000_000,
          model: [{ role: "user", content: [{ type: "text", text: "> 消息起始\n[m:1] 小明(1001): 今晚一起打游戏\n> 消息结束" }], timestamp: 1_700_000_000_000 }],
          data: { chatKey: "qq:group:1", userId: "1001", nickname: "小明", text: "今晚一起打游戏", messageId: "1" },
        },
      ],
    }),
    reset: async (content: string) => {
      resetContent = content;
    },
  } as never;

  const compactor = createCompactor({
    models: compactModels,
    model: PRIMARY,
    fallbacksOf: () => [FB1],
    circuit,
    prompts: PROMPTS,
    maxTokens: 1,
  } as never);
  const compactRes = await compactor.maybeCompact(fakeConversation, true);
  assert.equal(compactRes.compacted, true);
  assert.equal(compactRes.fallback, undefined, "切兜底生成剖面成功，不应走机械降级");
  assert.match(resetContent, /今晚一起打游戏/);
  assert.deepEqual(compactCalls, ["p-main/m-primary", "p-fb1/m-fb1"], "死掉的主模型只打 1 次即切兜底");

  // 3) fish/compactor.ts 冲突裁判 (completeWith) + publicizePendingForApproval：Critical #1 stopReason=error 携带 errorMessage 触发熔断并切兜底
  circuit.reset();
  const reconcileCalls: string[] = [];
  const pMain = fauxProvider({ provider: PRIMARY.provider, models: [{ id: PRIMARY.modelId }] });
  const pFb1 = fauxProvider({ provider: FB1.provider, models: [{ id: FB1.modelId }] });
  const fishModels = createModels();
  fishModels.setProvider(pMain.provider);
  fishModels.setProvider(pFb1.provider);
  fishModels.streamSimple = ((model: { provider: string; id: string }, context: { messages: Array<{ content: string }> }) => {
    reconcileCalls.push(`${model.provider}/${model.id}`);
    const text = String(context.messages[0]?.content ?? "");
    return {
      result: async () => {
        if (model.provider === PRIMARY.provider) {
          return {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "connect ECONNREFUSED 127.0.0.1:8080",
            timestamp: 1_700_000_000_000,
          };
        }
        if (text.includes('"decisions"') || text.includes("冲突") || text.includes("新候选") || text.includes("已有")) {
          return {
            role: "assistant",
            content: [{ type: "text", text: '{"decisions":[{"index":0,"decision":"keep"}]}' }],
            stopReason: "stop",
            timestamp: 1_700_000_000_000,
          };
        }
        if (text.includes("candidates") || text.includes("抽取")) {
          return {
            role: "assistant",
            content: [{
              type: "text",
              text: JSON.stringify({
                candidates: [{ action: "ADD", type: "fact", subject: "qq:1001", text: "养了两只猫", source: "stated", confidence: "high" }],
                skipped: 0,
              }),
            }],
            stopReason: "stop",
            timestamp: 1_700_000_000_000,
          };
        }
        if (text.includes("公共") || text.includes("脱敏")) {
          return {
            role: "assistant",
            content: [{
              type: "text",
              text: JSON.stringify({ people: [{ subject: "qq:1001", facts: ["养了两只猫"] }], lore: [], cards: [] }),
            }],
            stopReason: "stop",
            timestamp: 1_700_000_000_000,
          };
        }
        return {
          role: "assistant",
          content: [{ type: "text", text: '{"threads":[],"promises":[],"mood":"平和"}' }],
          stopReason: "stop",
          timestamp: 1_700_000_000_000,
        };
      },
    };
  }) as unknown as Models["streamSimple"];

  const fish = await openFish({
    storage: new MemoryStorage(),
    models: fishModels,
    model: PRIMARY,
    promptRoot: PROMPTS_DIR,
    mediaRoot: join(dir, "media"),
    workspaceRoot: join(dir, "ws"),
    modelCircuit: circuit,
    compact: {
      maxTokens: 1,
      fallbacksOf: () => [FB1],
      publicizeFallbacks: [FB1],
    },
    emit: () => {},
    react: () => {},
  } as never);
  try {
    // 验证 publicizePendingForApproval 主模型 stopReason=error 携带 errorMessage 时切兜底完成脱敏
    const fakePendingPatch = { people: [{ subject: "qq:1001", facts: [{ text: "养了两只猫", source: "stated" as const }] }] };
    const pubCalls: string[] = [];
    const pubModels = {
      getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
      streamSimple: (model: { provider: string; id: string }) => {
        pubCalls.push(`${model.provider}/${model.id}`);
        return {
          result: async () => {
            if (model.provider === PRIMARY.provider) {
              return { content: [], stopReason: "error", errorMessage: "connect ECONNREFUSED 127.0.0.1:8080" };
            }
            return {
              content: [{ type: "text", text: JSON.stringify({ people: [{ subject: "qq:1001", facts: ["养了两只猫"] }], lore: [], cards: [] }) }],
              stopReason: "stop",
            };
          },
        };
      },
    } as unknown as Models;
    circuit.reset();
    const publicize = createMemoryPublicizer({
      getFish: () => ({
        prompts: PROMPTS,
        pendingMemories: async () => [{
          persona: "默认",
          entries: [{
            id: "p-1",
            originChatKey: "qq:group:1",
            at: 1_700_000_000_000,
            patch: fakePendingPatch,
            items: splitPendingPatch("p-1", fakePendingPatch),
          }],
        }],
      }) as never,
      models: pubModels,
      mainModel: PRIMARY,
      mainFallbacks: [FB1],
      circuit,
    } as never);
    const pubRes = await publicize("p-1");
    assert.equal(pubRes.status, "ok");
    assert.deepEqual(pubCalls, ["p-main/m-primary", "p-fb1/m-fb1"]);
    assert.equal(circuit.snapshot(PRIMARY).state, "open");

    // 4) fish/compactor.ts 冲突裁判 (reconcileExtractedPatch inside savePendingMemories)
    // 通过 compact 触发真实 savePendingMemories 链路（预置冲突旧记忆让 reconcile 必调 completeWith）
    circuit.reset();
    const { MemoryDoc, MemoryPrivateDoc } = await import("../src/store.ts");
    const gConv = await fish.group("qq:group:1");
    await fish.harness.commit(async (tx) => {
      const priv = await tx.doc(MemoryPrivateDoc, "默认::qq:group:1", "默认::qq:group:1");
      priv.people["qq:1001"] = {
        subject: "qq:1001",
        names: ["小明"],
        facts: [{ id: "f-old111111111", subject: "qq:1001", text: "不养宠物", at: 1_700_000_000_000, source: "stated", hits: 0 }],
        catchphrases: [],
        updatedAt: 1_700_000_000_000,
      };
      await tx.doc(MemoryDoc, "默认", "默认");
    }, ctx);
    await fish.harness.commit(async (tx) => {
      const { UserEntry } = await import("@earendil-works/pi-durable");
      await tx.appendEntry(UserEntry, gConv.id, {
        kind: "fish.inbound",
        at: 1_700_000_000_000,
        model: [{ role: "user", content: [{ type: "text", text: "> 消息起始\n[m:1] 小明(1001): 我其实养了两只猫\n> 消息结束" }], timestamp: 1_700_000_000_000 }],
        data: { chatKey: "qq:group:1", userId: "1001", nickname: "小明", text: "我其实养了两只猫", messageId: "1" },
      });
    }, ctx);
    reconcileCalls.length = 0;
    const gRes = await fish.compact(gConv, true);
    assert.equal(gRes.compacted, true);
    assert.ok(reconcileCalls.includes("p-fb1/m-fb1"), `reconcile/compact 应切到兜底模型: ${reconcileCalls.join(",")}`);
  } finally {
    await fish.close();
  }

  // 5) slang (createSlangModule)：主模型不可用切 mainFallbacks[0]
  circuit.reset();
  const slangCalls: string[] = [];
  const slangModels = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      slangCalls.push(`${model.provider}/${model.id}`);
      return {
        result: async () => {
          if (model.provider === PRIMARY.provider) {
            return { content: [], stopReason: "error", errorMessage: "connect ECONNREFUSED 127.0.0.1:8080" };
          }
          return { content: [{ type: "text", text: '{"entries":[]}' }], stopReason: "stop" };
        },
      };
    },
  } as unknown as Models;
  const { createSlangJsonExtractor } = await import("../src/slang/runtime.ts");
  const extractSlang = createSlangJsonExtractor({
    models: slangModels,
    mainModel: PRIMARY,
    mainFallbacks: [FB1],
    circuit,
    appendUsage: () => {},
  });
  const slangOut = await extractSlang("抽取热梗");
  assert.equal(slangOut, '{"entries":[]}');
  assert.deepEqual(slangCalls, ["p-main/m-primary", "p-fb1/m-fb1"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");
});

test("F-b71412ff3481：describeImage 多视觉候选同为 half_open 时首候选成功返回必须释放后续探针租约", async () => {
  let now = 5_000_000;
  const circuit = createModelCircuitBreaker({ cooldownMs: 10_000, now: () => now, log: () => {} });
  circuit.recordFailure(PRIMARY, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  circuit.recordFailure(FB1, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  now += 10_001;
  assert.equal(circuit.snapshot(PRIMARY).state, "half_open");
  assert.equal(circuit.snapshot(FB1).state, "half_open");

  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: () => ({
      result: async () => ({ content: [{ type: "text", text: "看图正常" }], stopReason: "stop" }),
    }),
  } as unknown as Models;

  const res = await describeImage(
    { models, visionModel: PRIMARY, visionFallbacks: [FB1], circuit, prompts: PROMPTS },
    "AQID",
    "image/png",
  );
  assert.equal(res.ok, true);
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit.snapshot(FB1).probing, false, "describeImage 成功返回后 FB1 探针租约不得泄漏");
});

test("F-dac6d3504247：画师单次模型请求超时归类为 upstream 并触发熔断与兜底切换（区别于外部 signal.abort）", async (t) => {
  const { run } = await painterFixture(t);
  const circuit = createModelCircuitBreaker({ cooldownMs: 60_000, log: () => {} });
  const called: string[] = [];
  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      called.push(`${model.provider}/${model.id}`);
      return {
        // primary：模拟 pi-ai 的首包超时（运行器 signal 未中止，错误由上游抛出）；fb1 正常写参数
        result: () => (model.provider === PRIMARY.provider
          ? Promise.reject(new Error("SSE 首包无响应超时（30s）"))
          : Promise.resolve(assistantToolCall("draw", { layout_prompt: "少女在夕阳屋顶", prompt: "1girl, solo, sunset rooftop, masterpiece, best quality", ratio: "3:4" }))),
      };
    },
  } as unknown as Models;

  // 1) 单次请求超时：upstream（immediate unavailable）→ 同一工具步内切兜底 fb1 → 交付成功；primary 记熔断，fb1 不记
  const timedOut = await run({ models, candidates: [PRIMARY, FB1], circuit, jobId: "job-timeout" });
  assert.equal(timedOut.outcome.status, "ok");
  assert.equal(timedOut.delivered.length, 1);
  assert.deepEqual(called, ["p-main/m-primary", "p-fb1/m-fb1"]);
  assert.equal(circuit.snapshot(PRIMARY).state, "open");
  assert.equal(circuit.snapshot(FB1).state, "closed");

  // 2) 外部 signal.abort：aborted 收口，绝不切兜底、不记熔断（与单次请求超时严格区分）
  called.length = 0;
  const controller = new AbortController();
  controller.abort();
  const aborted = await run({ models, candidates: [PRIMARY, FB1], circuit, jobId: "job-abort", signal: controller.signal });
  assert.equal(aborted.outcome.status, "aborted");
  assert.equal(aborted.outcome.error, "aborted");
  assert.equal(aborted.failure, undefined, "外部取消不回注");
  assert.deepEqual(called, [], "外部取消直接中止，不再请求任何候选");
  assert.equal(circuit.snapshot(FB1).state, "closed");
});
