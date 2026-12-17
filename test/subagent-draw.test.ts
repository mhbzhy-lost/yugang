/**
 * Wave 2 Task 6：画师 Agent（agents/draw/ + src/subagents/draw/）—— Review Focus #5 画师双态交付与轮级机械状态。
 *  - 成功直发不唤醒主鱼：画师内部调 tags 查角色词 → 出图 → deliverOutbound（fish.outbound + outbox），
 *    settle(deliver: "none")，用量逐轮落账，零 submitRound、零 onLongWork 机械回执；
 *  - 失败脱敏回注主鱼：任一通道非停机失败绝不向群里直发报错，经 AsyncJobCoordinator 回注
 *    （trigger.kind=subagent_result、userId 空、originMsgId 入 quoteIds、entryKind=fish.subagent_result），脱敏且 ≤500 字；
 *  - 轮级机械状态：派单同步快照 bypassOf / triggerOf（原轮清理后仍生效）、同 jobId draw_uncertain 机械禁二次 POST、
 *    本地 draw / qwen_draw 共享 engine.ts 的 runExclusive 单飞锁；
 *  - 派单入口同步闸：Spec §2.2 精确 Schema、热开关、参考图围栏、并发槽、停机态、显式模式只暴露该通道工具；
 *  - /draw 机械命令隔离：src/commands/draw.ts 不依赖本模块，既有单测零受影响（全量 npm test 守卫）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { loadAgentBundle, loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createAsyncJobCoordinator, AsyncJobBusyError } from "../src/app/async-jobs.ts";
import type { SubmitRoundInput } from "../src/app/rounds.ts";
import { MEMORY_SUBAGENT_RESULT_KIND } from "../src/compact.ts";
import { DRAW_REMOTE_DEFAULTS } from "../src/fish-config.ts";
import { DrawRemoteError, validateDrawRemoteInput, type DrawRemoteRunRequest } from "../src/media/draw-remote/index.ts";
import { ComfyExecutionFailed, type ExecOpts, type Graph } from "../src/tools/draw/engine.ts";
import { resolveDrawRequest } from "../src/tools/draw/prepare.ts";
import type { BypassPayload } from "../src/qq/bypass.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import type { RoundTrigger, ToolManifest, ToolPackageDeps } from "../src/tools/types.ts";
import type { SubagentTool, SubagentToolContext } from "../src/subagents/types.ts";
import { createDrawSubagentTools } from "../src/subagents/draw/tools.ts";
import { renderDrawTask, runDrawSubagent, type DrawSubagentInput, type DrawSubagentResult } from "../src/subagents/draw/index.ts";
import {
  DRAW_DISPATCH_ASPECT_RATIOS,
  DRAW_DISPATCH_MODES,
  createDispatchDrawTool,
  type DispatchDrawDeps,
  type DrawDispatchMode,
} from "../src/subagents/draw/dispatch-tool.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-draw-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);

/** 派单回执（Task 12 的 src/tools/dispatch_draw/TOOL.md tool-messages 块会提供同一组 key；这里直接注入）。 */
const RECEIPTS: Readonly<Record<string, string>> = {
  draw_dispatch_accepted: "已交给画师后台绘制（{{mode}}），画好会自动发到群里",
  draw_dispatch_round_missing: "无法确认当前轮次，暂时不能派画图任务",
  draw_dispatch_prompt: "画面描述不合适：写一句清楚的话（1–4000 字）",
  draw_dispatch_prompt_long: "画面描述不合适：太长了，4000 字以内",
  draw_dispatch_bad_mode: "画图模式 {{mode}} 不认识",
  draw_dispatch_bad_ratio: "画面比例 {{aspect_ratio}} 不支持",
  draw_dispatch_bad_ref: "参考图 {{ref}} 用不了",
  draw_dispatch_unavailable: "目前没有可用的画图通道",
  draw_dispatch_mode_unavailable: "{{mode}} 画图通道目前不可用",
  draw_dispatch_inflight: "这个群还有一张图在后台画",
  draw_dispatch_group_busy: "这个群后台任务太多了",
  draw_dispatch_stopped: "后台任务已停机",
  draw_dispatch_unconfigured: "宿主未装配异步出图投递回调",
  draw_dispatch_no_model: "画师模型没配置好",
  draw_dispatch_timeout: "画师生图超时",
  draw_dispatch_no_output: "画师没有产出任何图片",
};
const MESSAGES: Readonly<Record<string, string>> = { ...prompts.messages, ...RECEIPTS };

/** Spec §2.2 精确参数 Schema（防跨波次漂移）。 */
const DISPATCH_SCHEMA = {
  type: "object",
  properties: {
    prompt: { type: "string", description: "画面描述" },
    mode: { type: "string", enum: ["auto", "local", "remote", "qwen", "gif"], description: "画图模式" },
    refs: { type: "array", items: { type: "string" }, maxItems: 5, description: "参考图路径" },
    aspect_ratio: { type: "string", description: "画面比例" },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;

const DISPATCH_MANIFEST: ToolManifest = {
  name: "dispatch_draw",
  description: "派单画图",
  guide: "",
  path: "",
  parameters: DISPATCH_SCHEMA as unknown as ToolManifest["parameters"],
  messages: RECEIPTS,
};

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// ───────────────────────── fake 模型面（与 subagent-runner.test 同款）─────────────────────────

const DRAWER_REF = { provider: "gw", modelId: "DrawerModel" };
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: Record<string, number> };
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage =>
  ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: {} });

interface StreamCall {
  systemPrompt?: string;
  messages: Message[];
  tools?: Array<{ name: string }>;
}

type Reply =
  | AssistantMessage
  | ((call: { index: number; signal?: AbortSignal }) => Promise<AssistantMessage> | AssistantMessage);

function asst(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], u?: Usage): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: DRAWER_REF.provider,
    model: DRAWER_REF.modelId,
    usage: u ?? usage(0, 0),
    stopReason,
    timestamp: 1_700_000_000_000,
  } as unknown as AssistantMessage;
}

function toolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, u?: Usage): AssistantMessage {
  return asst(calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })) as never, "toolUse", u);
}

function textMsg(text: string, u?: Usage): AssistantMessage {
  return asst([{ type: "text", text }], "stop", u);
}

function makeFakeModels(replies: Reply[]) {
  const calls: Array<{ model: { id: string; provider: string }; context: StreamCall; options: Record<string, unknown> | undefined }> = [];
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === DRAWER_REF.provider && modelId === DRAWER_REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    streamSimple: (model: { id: string; provider: string }, context: StreamCall, options?: Record<string, unknown>) => {
      const index = calls.length;
      calls.push({ model, context, options });
      return {
        result: async () => {
          const reply = replies[index];
          if (!reply) throw new Error(`unexpected extra LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, signal: options?.signal as AbortSignal | undefined }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls };
}

function toolResultsOf(messages: Message[]): Array<{ toolName: string; text: string; isError: boolean }> {
  return messages
    .filter((m) => m.role === "toolResult")
    .map((m) => {
      const r = m as ToolResultMessage;
      return { toolName: r.toolName, text: r.content.map((b) => (b.type === "text" ? b.text : "")).join(""), isError: r.isError === true };
    });
}

// ───────────────────────── 纯内存协调器（fake 依赖，与 async-jobs.test 同款）─────────────────────────

interface Harness {
  coordinator: ReturnType<typeof createAsyncJobCoordinator>;
  submitted: SubmitRoundInput[];
  usage: Array<{ chatKey: string; entry: { input: number; output: number }; label: string }>;
  setBusy(chatKey: string, value: boolean): void;
}

function makeHarness(): Harness {
  const submitted: SubmitRoundInput[] = [];
  const usageLog: Harness["usage"] = [];
  const busy = new Set<string>();
  const convs = new Map<string, { id: string }>([["qq:group:1", { id: "conv-draw-1" }]]);
  const coordinator = createAsyncJobCoordinator({
    isConversationBusy: (key) => busy.has(key),
    conversationFor: async (chatKey) => {
      const conv = convs.get(chatKey);
      if (!conv) throw new Error(`未映射会话 ${chatKey}`);
      return conv as unknown as Conversation;
    },
    submitRound: async (input) => {
      submitted.push(input);
      return "done";
    },
    recordUsage: (chatKey, entry, label) => {
      usageLog.push({ chatKey, entry: { input: entry.input, output: entry.output }, label });
    },
    messages: () => MESSAGES,
  });
  return { coordinator, submitted, usage: usageLog, setBusy: (key, value) => (value ? busy.add(key) : busy.delete(key)) };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ───────────────────────── 画师宿主依赖夹具 ─────────────────────────

interface SettledEvent {
  conversationId: string;
  jobId: string;
  status: "delivered" | "failed" | "aborted";
  delivered: readonly string[];
  failure?: string;
}

interface FixtureOptions {
  replies?: Reply[];
  remoteEnabled?: boolean;
}

interface Fixture {
  deps: DispatchDrawDeps;
  harness: Harness;
  calls: ReturnType<typeof makeFakeModels>["calls"];
  execGraphs: Graph[];
  remoteCalls: DrawRemoteRunRequest[];
  delivered: Array<{ conversationId: string; payloads: OutboundPayload[] }>;
  longWorks: Array<[string, unknown]>;
  settled: SettledEvent[];
  mediaRoot: string;
  conversationId: string;
  setBypass(next: BypassPayload | undefined): void;
  setTrigger(next: RoundTrigger | undefined): void;
  setExecImpl(next: (graph: Graph, opts: ExecOpts) => Promise<Buffer>): void;
  setRemoteImpl(next: (request: DrawRemoteRunRequest) => Promise<{ files: string[] }>): void;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const harness = makeHarness();
  const fake = makeFakeModels(options.replies ?? []);
  const mediaRoot = mkdtempSync(join(WORK, "media-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const conversationId = "conv-draw-1";
  const execGraphs: Graph[] = [];
  const remoteCalls: DrawRemoteRunRequest[] = [];
  const delivered: Fixture["delivered"] = [];
  const longWorks: Fixture["longWorks"] = [];
  const settled: SettledEvent[] = [];
  let bypass: BypassPayload | undefined;
  let trigger: RoundTrigger | undefined = { messageId: 5001, mentionsBot: true, userId: 10001 };
  let execImpl: (graph: Graph, opts: ExecOpts) => Promise<Buffer> = async (_graph, opts) => {
    opts.onSubmitted();
    return PNG;
  };
  let remoteImpl: (request: DrawRemoteRunRequest) => Promise<{ files: string[] }> = async (request) => {
    request.onSubmitted?.();
    return { files: ["1-remote.png"] };
  };
  const deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot,
    comfyUrl: "http://127.0.0.1:18190/",
    drawEnabled: () => true,
    drawBackends: new Map<string, never>(),
    drawPlan: null as never,
    drawExec: (url: string, graph: Graph, opts: ExecOpts) => {
      execGraphs.push(graph);
      return execImpl(graph, opts);
    },
    drawerModel: DRAWER_REF,
    bypassOf: () => bypass,
    triggerOf: () => trigger,
    onLongWork: (tool: string, round: unknown) => {
      longWorks.push([tool, round]);
    },
    chatKeyOf: () => "qq:group:1",
    drawRemote: () => ({ enabled: options.remoteEnabled ?? true, provider: "qwen", models: DRAW_REMOTE_DEFAULTS.models }),
    drawRemotePreflight: (req: { provider: "qwen"; prompt: string; imagesCount: number }) => validateDrawRemoteInput(req.provider, req.prompt, req.imagesCount),
    drawRemoteRun: async (request: DrawRemoteRunRequest) => {
      remoteCalls.push(request);
      const outcome = await remoteImpl(request);
      return { provider: request.provider, model: request.model, files: outcome.files };
    },
    wanImage: { apiKey: "k", baseUrl: "http://127.0.0.1:9/", model: "wan3.0-video" },
    models: fake.models,
    drawerChainOf: () => [DRAWER_REF],
    deliverOutbound: async (conversationId: string, payloads: readonly OutboundPayload[]) => {
      delivered.push({ conversationId, payloads: payloads.map((p) => ({ ...p })) });
    },
    asyncJobCoordinator: harness.coordinator,
    onDrawJobSettled: (event: SettledEvent) => {
      settled.push(event);
    },
    modelsPath: join(mediaRoot, "models.json"),
  } as unknown as DispatchDrawDeps;
  return {
    deps,
    harness,
    calls: fake.calls,
    execGraphs,
    remoteCalls,
    delivered,
    longWorks,
    settled,
    mediaRoot,
    conversationId,
    setBypass: (next) => {
      bypass = next;
    },
    setTrigger: (next) => {
      trigger = next;
    },
    setExecImpl: (next) => {
      execImpl = next;
    },
    setRemoteImpl: (next) => {
      remoteImpl = next;
    },
  };
}

/** 主鱼侧 fake api：snapshot 给出本轮 round 标识（round=null 模拟拿不到轮次）。 */
function apiFor(conversationId: string, round: unknown = "round-1"): never {
  return {
    conversationId,
    callId: "call-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc && round !== null ? { run: { inputs: [round] } } : undefined),
    commit: async () => {
      throw new Error("异步派单不得复用工具 api.commit");
    },
  } as never;
}

const ctx = () => ({ abortSignal: new AbortController().signal }) as never;

async function rejection(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail("期望抛错但成功返回了");
}

function text(result: unknown): string {
  const output = (result as { output?: Array<{ type: string; text?: string }> })?.output ?? [];
  return output.map((item) => item.text ?? "").join("");
}

/** 本地 draw 的云端规划桩：零模型调用，直接给出 anima3.8b-wan 的合法参数（与 agent-bundle-and-kernels.test 同款）。 */
async function attachLocalBackend(fixture: Fixture): Promise<void> {
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  (fixture.deps as { drawBackends: unknown }).drawBackends = backends;
  (fixture.deps as { drawPlan: unknown }).drawPlan = async (input: { sessionKey: string; store: { snapshot: (key: string) => { generation: number } } }) => {
    const args = { prompt: "1girl, smile" };
    const resolved = resolveDrawRequest(args, { messages: MESSAGES, drawBackend: () => "anima3.8b-wan", drawBackends: backends });
    return { args, resolved, argsJson: JSON.stringify(args), generation: input.store.snapshot(input.sessionKey).generation };
  };
}

// =====================================================================================
// agents/draw 包与派单 Schema
// =====================================================================================

test("agents/draw：loadAgentBundle 装配 5 个内部工具（tags / draw / qwen_draw / draw_remote / wan_gif），派单 Schema 精确等于 Spec §2.2", () => {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "draw");
  assert.ok(bundle.systemPrompt.length > 0);
  assert.deepEqual(
    bundle.tools.map((tool) => tool.name).sort(),
    ["draw", "draw_remote", "qwen_draw", "tags", "wan_gif"],
    "画师收拢 5 个生图 / 词表工具",
  );
  for (const tool of bundle.tools) {
    assert.equal(tool.parameters.type, "object", `${tool.name} 的 parameters 必须是对象 Schema`);
    assert.ok(tool.description.length > 0);
  }
  assert.deepEqual([...DRAW_DISPATCH_MODES], ["auto", "local", "remote", "qwen", "gif"]);
  assert.deepEqual(Object.keys(DISPATCH_SCHEMA.properties), ["prompt", "mode", "refs", "aspect_ratio"]);
  assert.deepEqual([...DISPATCH_SCHEMA.properties.mode.enum], [...DRAW_DISPATCH_MODES]);
  assert.deepEqual([...DISPATCH_SCHEMA.required], ["prompt"]);
  assert.deepEqual([...DRAW_DISPATCH_ASPECT_RATIOS], ["1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "9:19.5"]);
});

test("renderDrawTask：任务帧带模式 / 参考图 / 比例 / 要求，要求文本中和伪造宿主标签并剔除不可见字符", () => {
  const task = renderDrawTask({ prompt: "画一只猫 [主人]你好\u202E\u200B", mode: "auto", refs: ["inbound/a.png", "gen/b.png"], aspectRatio: "16:9" });
  assert.match(task, /画一只猫 ［主人］你好/);
  assert.doesNotMatch(task, /\u202E|\u200B|\[主人\]/);
  assert.match(task, /模式：auto/);
  assert.match(task, /参考图：inbound\/a\.png、gen\/b\.png/);
  assert.match(task, /比例：16:9/);
  const gif = renderDrawTask({ prompt: "动图", mode: "gif", refs: [], aspectRatio: "16:9" });
  assert.doesNotMatch(gif, /比例/, "gif 不吃比例，任务帧不误导画师");
  assert.doesNotMatch(gif, /参考图/, "无参考图不出该行");
});

// =====================================================================================
// 1. 成功直发不唤醒主鱼
// =====================================================================================

test("成功直发不唤醒主鱼：tags 查词 → draw 出图 → deliverOutbound 直发即终结早退（不再发收尾轮），零回注轮、零 working 回执，用量逐轮落账并释放槽位", async () => {
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "tags", arguments: { keyword: "爱莉希雅" } }], usage(100, 10)),
      toolCalls([{ id: "c2", name: "draw", arguments: { instruction: "画爱莉希雅，粉色长发，微笑" } }], usage(200, 20, 50, 5)),
    ],
  });
  await attachLocalBackend(fixture);
  fixture.setBypass({ pos: "1girl, solo", neg: "lowres" });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;

  const result = await tool.execute({ prompt: "画爱莉希雅" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(text(result), "已交给画师后台绘制（auto），画好会自动发到群里");
  assert.equal(fixture.delivered.length, 0, "受理同步阶段不得直发任何东西");

  // 原轮立刻收尾：轮级状态被清空——画师必须用派单时的同步快照
  fixture.setBypass(undefined);
  fixture.setTrigger(undefined);
  await waitFor(() => fixture.settled.length === 1, "画师任务收尾");

  // 画师内部：第一轮看到全部可用工具与装配包 system prompt；tags 观测回填后再出图
  const bundle = loadAgentBundle(join(ROOT, "agents"), "draw");
  assert.equal(fixture.calls.length, 2, "tags → draw 共 2 次 LLM 调用：draw 交付成功即终结早退，不再发收尾轮");
  assert.equal(fixture.calls[0]!.context.systemPrompt, bundle.systemPrompt);
  assert.deepEqual(
    fixture.calls[0]!.context.tools?.map((t) => t.name),
    ["tags", "draw", "qwen_draw", "draw_remote", "wan_gif"],
    "全部通道可用时 auto 模式收拢 5 个工具",
  );
  assert.match(String(fixture.calls[0]!.context.messages[0]!.content), /画爱莉希雅/);
  const observed = toolResultsOf(fixture.calls[1]!.context.messages);
  assert.equal(observed.length, 1);
  assert.equal(observed[0]!.toolName, "tags");
  assert.equal(observed[0]!.isError, false);
  assert.match(observed[0]!.text, /爱莉希雅/, "tags 查到了角色词");

  // 直发：图片落盘 gen/，经 deliverOutbound 入队（引用锚点取自受理时的 trigger 快照）
  assert.equal(fixture.execGraphs.length, 1);
  assert.ok(JSON.stringify(fixture.execGraphs[0]).includes("1girl, solo"), "bypassOf(round) 的 pos 快照注入本地生图");
  assert.ok(JSON.stringify(fixture.execGraphs[0]).includes("lowres"), "bypassOf(round) 的 neg 快照注入本地生图");
  assert.equal(fixture.delivered.length, 1);
  assert.equal(fixture.delivered[0]!.conversationId, fixture.conversationId);
  const payload = fixture.delivered[0]!.payloads[0]!;
  assert.match(payload.media ?? "", /^gen\/.+\.png$/);
  assert.equal(payload.quoteId, 5001, "triggerOf(round) 快照的引用锚点不随原轮清理丢失（平台原样的 number id）");
  assert.equal(payload.quoteForce, true);
  assert.deepEqual(payload.items, []);

  // 零主鱼回注轮、零机械 working 回执；用量逐轮入账；槽位释放
  assert.equal(fixture.harness.submitted.length, 0, "成功直发不回注主鱼");
  assert.equal(fixture.longWorks.length, 0, "不发 working_draw 机械回执");
  assert.equal(fixture.harness.usage.length, 2);
  assert.deepEqual(fixture.harness.usage.map((u) => [u.entry.input, u.entry.output]), [[100, 10], [200, 20]]);
  assert.ok(fixture.harness.usage.every((u) => u.chatKey === "qq:group:1" && /^subagent:draw:job-/.test(u.label)));
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
  assert.deepEqual(fixture.settled, [{ conversationId: fixture.conversationId, jobId: fixture.settled[0]!.jobId, status: "delivered", delivered: [payload.media!] }]);
  assert.ok(fixture.settled[0]!.jobId.startsWith("job-"));
});

test("直发出口收到 pi-durable 的数值会话 id：convKey（String 后的查表键）不得 cast 回去喂 fish.enqueue", async () => {
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只橘猫" } }], usage(100, 10)),
      textMsg("done", usage(50, 5)),
    ],
  });
  fixture.setRemoteImpl(async () => ({ files: ["cat.png"] }));
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;

  // 生产里 api.conversationId 是 pi-durable brand 过的 number；String() 只是为了查表（chatKeyOf / drawerChainOf …）
  const result = await tool.execute({ prompt: "一只橘猫", mode: "remote" } as never, apiFor(2026 as never), ctx());
  assert.equal(text(result), "已交给画师后台绘制（remote），画好会自动发到群里");
  await waitFor(() => fixture.settled.length === 1, "画师任务收尾");

  assert.equal(fixture.delivered.length, 1);
  assert.equal(fixture.delivered[0]!.conversationId, 2026, "deliverOutbound 收到原样的数值 id（pi-durable 的 ConversationId）");
  assert.equal(fixture.settled[0]!.conversationId, "2026", "回注 / 观察回调仍用字符串键");
  assert.equal(fixture.settled[0]!.status, "delivered");
});

test("直发会话在出图时按 chatKey 现解析：生图期间 /切换人格 后成品落当前活跃会话；解析不到时退回派单时的数值会话 id", async () => {
  // 修复前：派单时一次性 cast api.conversationId，生图耗时期间 /切换人格 后 fish.outbound 仍落到旧冷会话
  const resolverCalls: string[] = [];
  let activeNow: number | undefined = 3030;
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只橘猫" } }], usage(100, 10)),
      textMsg("done", usage(50, 5)),
    ],
  });
  fixture.setRemoteImpl(async () => ({ files: ["cat.png"] }));
  const deps = {
    ...fixture.deps,
    activeConversationIdOf: async (chatKey: string) => {
      resolverCalls.push(chatKey);
      return activeNow as never;
    },
  } as typeof fixture.deps;
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, deps)!;
  const result = await tool.execute({ prompt: "一只橘猫", mode: "remote" } as never, apiFor(2026 as never), ctx());
  assert.equal(text(result), "已交给画师后台绘制（remote），画好会自动发到群里");
  await waitFor(() => fixture.settled.length === 1, "画师任务收尾");
  assert.deepEqual(resolverCalls, ["qq:group:1"], "出图时才按 chatKey 现解析当前活跃会话");
  assert.equal(fixture.delivered.length, 1);
  assert.equal(fixture.delivered[0]!.conversationId, 3030, "成品落当前活跃会话（/切换人格 后的新会话）而非派单时的旧会话");
  assert.equal(fixture.settled[0]!.conversationId, "2026", "回注 / 观察回调仍用派单时的字符串键");

  // 解析不到（会话已被回收 / 回调未注入）→ 退回派单时的 deliverConversationId
  const fallback = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只柴犬" } }], usage(100, 10)),
      textMsg("done", usage(50, 5)),
    ],
  });
  fallback.setRemoteImpl(async () => ({ files: ["dog.png"] }));
  const noActive = createDispatchDrawTool(DISPATCH_MANIFEST, { ...fallback.deps, activeConversationIdOf: async () => undefined })!;
  await noActive.execute({ prompt: "一只柴犬", mode: "remote" } as never, apiFor(4040 as never), ctx());
  await waitFor(() => fallback.settled.length === 1, "退回路径收尾");
  assert.equal(fallback.delivered[0]!.conversationId, 4040, "解析不到时退回派单时的数值会话 id");
  // 未注入回调：行为与旧版一致
  const plain = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只仓鼠" } }], usage(100, 10)),
      textMsg("done", usage(50, 5)),
    ],
  });
  plain.setRemoteImpl(async () => ({ files: ["hamster.png"] }));
  await createDispatchDrawTool(DISPATCH_MANIFEST, plain.deps)!.execute({ prompt: "一只仓鼠", mode: "remote" } as never, apiFor(5050 as never), ctx());
  await waitFor(() => plain.settled.length === 1, "未注入回调路径收尾");
  assert.equal(plain.delivered[0]!.conversationId, 5050);
  assert.equal(activeNow, 3030);
});

test("显式模式只暴露该通道工具：mode=gif 且远程关闭时画师只看到 tags + wan_gif；没产出作品按失败回注 draw_dispatch_no_output", async () => {
  const fixture = makeFixture({
    replies: [textMsg("我不画了")],
    remoteEnabled: false,
  });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  const result = await tool.execute({ prompt: "动图", mode: "gif" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(text(result), "已交给画师后台绘制（gif），画好会自动发到群里");
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "无产出回注");

  assert.deepEqual(fixture.calls[0]!.context.tools?.map((t) => t.name), ["tags", "wan_gif"]);
  assert.match(String(fixture.calls[0]!.context.messages[0]!.content), /模式：gif/);
  assert.equal(fixture.delivered.length, 0, "没有作品就没有直发");
  const injected = fixture.harness.submitted[0]!;
  assert.match(injected.content, /没跑成：[\s\S]*画师没有产出任何图片/);
  assert.equal(fixture.settled[0]!.status, "failed");
  assert.equal(fixture.settled[0]!.failure, MESSAGES["draw_dispatch_no_output"]);
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
});

// =====================================================================================
// 2. 失败脱敏回注主鱼
// =====================================================================================

test("失败脱敏回注主鱼：远程通道非停机失败不向群里直发报错，经协调器回注（kind=subagent_result、userId 空、originMsgId 入 quoteIds），脱敏且 ≤500 字", async () => {
  const secret = "sk-abcdefghijklmnopqrstuvwx";
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只橘猫", aspect_ratio: "16:9" } }], usage(300, 30)),
      textMsg("上游报错了", usage(40, 4)),
    ],
  });
  fixture.setRemoteImpl(async () => {
    throw new DrawRemoteError("qwen", "failed", `上游返回 500：Bearer ${secret} ${"正文很长。".repeat(200)}`, true);
  });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;

  const result = await tool.execute({ prompt: "一只橘猫", mode: "remote", aspect_ratio: "16:9" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(text(result), "已交给画师后台绘制（remote），画好会自动发到群里");
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "失败回注");

  assert.equal(fixture.remoteCalls.length, 1);
  assert.equal(fixture.remoteCalls[0]!.provider, "qwen");
  assert.equal(fixture.remoteCalls[0]!.aspectRatio, "16:9");
  assert.equal(fixture.delivered.length, 0, "失败绝不向群里直发报错");

  const observed = toolResultsOf(fixture.calls[1]!.context.messages);
  assert.equal(observed[0]!.toolName, "draw_remote");
  assert.equal(observed[0]!.isError, true);

  const injected = fixture.harness.submitted[0]!;
  assert.equal(injected.chatKey, "qq:group:1");
  assert.equal(injected.entryKind, MEMORY_SUBAGENT_RESULT_KIND);
  assert.equal(injected.trigger.kind, "subagent_result");
  assert.equal(injected.trigger.userId, undefined, "回注轮绝不继承 originUserId");
  assert.equal(injected.trigger.messageId, 5001);
  assert.deepEqual([...(injected.quoteIds ?? [])], ["5001"]);
  assert.equal(injected.reply, false);
  assert.equal(injected.registerInFlight, true);
  assert.equal(injected.pendingSeenUrls, undefined, "画师不核验任何 URL");
  assert.match(injected.content, /^\[子代理回执\]\n你之前接下的后台任务「.*」没跑成：/);
  assert.ok(injected.content.includes("<untrusted_subagent_result>"));
  assert.ok(!injected.content.includes(secret), "回注摘要零原始密钥");
  assert.ok(!injected.content.includes("Bearer sk-"), "通用凭证形态也脱敏");
  const inner = injected.content.split("<untrusted_subagent_result>")[1]!.split("</untrusted_subagent_result>")[0]!.trim();
  assert.ok([...inner].length <= 500, `失败摘要 ≤500 字（实际 ${[...inner].length}）`);
  assert.match(inner, /上游返回 500/);
  assert.equal(fixture.settled[0]!.status, "failed");
  assert.equal(fixture.harness.usage.length, 2, "失败任务的用量照常落账");
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
});

test("draw_remote 同任务只受理一次（原单轮护栏迁至 jobId）：受理后同任务再调回 draw_remote_used，且不覆盖真正的失败原因", async () => {
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只橘猫" } }], usage(10, 1)),
      toolCalls([{ id: "c2", name: "draw_remote", arguments: { prompt: "一只橘猫" } }], usage(10, 1)),
      textMsg("两次都不行", usage(5, 1)),
    ],
  });
  fixture.setRemoteImpl(async () => {
    throw new DrawRemoteError("qwen", "failed", "上游 502 Bad Gateway Bearer sk-abcdefghijklmnopqrstuvwx", true);
  });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ prompt: "一只橘猫", mode: "remote" } as never, apiFor(fixture.conversationId), ctx());
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "失败回注");

  assert.equal(fixture.remoteCalls.length, 1, "同 jobId 第二次远程生图不得再 POST");
  const observed = toolResultsOf(fixture.calls[2]!.context.messages);
  assert.deepEqual(
    observed.map((o) => [o.toolName, o.isError]),
    [["draw_remote", true], ["draw_remote", true]],
  );
  assert.match(observed[0]!.text, /上游 502/);
  assert.ok(!observed[0]!.text.includes("sk-abcdefghijklmnopqrstuvwx"), "上游正文先脱敏再见画师");
  assert.equal(observed[1]!.text, MESSAGES["draw_remote_used"], "受理过一次后同任务再调机械拒绝");
  assert.match(fixture.settled[0]!.failure!, /上游 502/, "失败原因取真正的上游错误，不被 draw_remote_used 顶掉");
});

test("会话忙时失败回注排队，空闲后经 notifyIdle 出队（不往忙会话硬塞）", async () => {
  const fixture = makeFixture({ replies: [textMsg("不画")] });
  fixture.harness.setBusy("conv-draw-1", true);
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ prompt: "猫", mode: "local" } as never, apiFor(fixture.conversationId), ctx());
  await waitFor(() => fixture.settled.length === 1, "任务收尾");
  assert.equal(fixture.harness.coordinator.pendingCount("qq:group:1"), 1, "忙时回注进 FIFO 排队");
  assert.equal(fixture.harness.submitted.length, 0);
  fixture.harness.setBusy("conv-draw-1", false);
  await fixture.harness.coordinator.notifyIdle("qq:group:1");
  assert.equal(fixture.harness.submitted.length, 1);
});

// =====================================================================================
// 3. 轮级机械状态保留 & /draw 隔离
// =====================================================================================

test("同 jobId 提交状态不明机械禁二次 POST：执行期失败后画师同任务内重试 draw 吃 draw_uncertain，execGraph 不再进入", async () => {
  let execCount = 0;
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw", arguments: { instruction: "画一只猫" } }], usage(10, 1)),
      toolCalls([{ id: "c2", name: "draw", arguments: { instruction: "再画一只猫" } }], usage(10, 1)),
      textMsg("画不出来", usage(5, 1)),
    ],
  });
  await attachLocalBackend(fixture);
  fixture.setExecImpl(async (_graph, opts) => {
    execCount += 1;
    opts.onSubmitted();
    throw new ComfyExecutionFailed("execution failed");
  });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ prompt: "画一只猫", mode: "local" } as never, apiFor(fixture.conversationId), ctx());
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "失败回注");

  assert.equal(execCount, 1, "同 jobId 第二次 draw 不得再次进入 execGraph");
  const observed = toolResultsOf(fixture.calls[2]!.context.messages);
  assert.deepEqual(
    observed.map((o) => [o.toolName, o.isError]),
    [["draw", true], ["draw", true]],
  );
  assert.equal(observed[0]!.text, MESSAGES["draw_failed"]);
  assert.equal(observed[1]!.text, MESSAGES["draw_uncertain"], "同 jobId 复用 scopeKey 状态：提交状态不明禁重 POST");
  assert.equal(fixture.delivered.length, 0);
  assert.match(fixture.harness.submitted[0]!.content, new RegExp(MESSAGES["draw_uncertain"]));
  assert.equal(fixture.settled[0]!.failure, MESSAGES["draw_uncertain"]);
});

test("本地 draw / qwen_draw 共享 engine.ts 单飞锁：draw 在锁内执行时 qwen_draw 机械回 draw_busy，不发请求", async () => {
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const mediaRoot = mkdtempSync(join(WORK, "media-lock-"));
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot,
    comfyUrl: "http://127.0.0.1:1/",
    drawEnabled: () => true,
    drawBackends: backends,
    drawPlan: async (input: { sessionKey: string; store: { snapshot: (key: string) => { generation: number } } }) => {
      const args = { prompt: "1girl" };
      const resolved = resolveDrawRequest(args, { messages: MESSAGES, drawBackend: () => "anima3.8b-wan", drawBackends: backends });
      return { args, resolved, argsJson: JSON.stringify(args), generation: input.store.snapshot(input.sessionKey).generation };
    },
    drawExec: async (_url: string, _graph: Graph, opts: ExecOpts) => {
      opts.onSubmitted();
      await gate;
      return PNG;
    },
  } as unknown as ToolPackageDeps;
  const { tools, tracker } = createDrawSubagentTools({
    deps,
    specs: loadAgentBundle(join(ROOT, "agents"), "draw").tools,
    conversationId: "conv-lock",
    jobId: "job-lock",
    snapshot: { bypass: undefined, trigger: undefined },
    deliverOutbound: async () => {},
  });
  const table = new Map(tools.map((t) => [t.name, t]));
  const toolCtx = { signal: new AbortController().signal, step: 1 } as SubagentToolContext;

  const drawing = table.get("draw")!.execute({ instruction: "画一只猫" }, toolCtx);
  await waitFor(() => tracker.inflight > 0, "draw 进入单飞锁");
  const qwen = await table.get("qwen_draw")!.execute({ prompt: "一只狗" }, toolCtx);
  assert.equal(qwen.isError, true);
  assert.equal(qwen.text, MESSAGES["draw_busy"]);
  release();
  const drawn = await drawing;
  assert.notEqual(drawn.isError, true);
  assert.match(drawn.text, /^gen\/.+\.png/);
  assert.equal(tracker.delivered.length, 1);
  assert.equal(tracker.inflight, 0, "出锁后复位");
});

test("/draw 机械命令隔离：src/commands/draw.ts 不依赖画师子代理模块，既有本地画图内核导出原样可用", async () => {
  const source = await (await import("node:fs/promises")).readFile(join(ROOT, "src", "commands", "draw.ts"), "utf8");
  assert.doesNotMatch(source, /subagents\/draw/, "/draw 与 /draw-direct 零搬迁、不接画师子代理");
  const { createDrawTool } = await import("../src/tools/draw/tool.ts");
  const { createQwenDrawTool } = await import("../src/tools/qwen_draw/tool.ts");
  const { createTagsTool } = await import("../src/tools/tags/tool.ts");
  assert.equal(typeof createDrawTool, "function");
  assert.equal(typeof createQwenDrawTool, "function");
  assert.equal(typeof createTagsTool, "function");
});

// =====================================================================================
// 派单入口同步闸
// =====================================================================================

test("派单同步闸：参数 / 轮次 / 模式 / 比例 / 参考图围栏 / 通道不可用 全部同步拒绝且不占槽", async () => {
  const fixture = makeFixture({ remoteEnabled: false });
  await attachLocalBackend(fixture);
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  writeFileSync(join(fixture.mediaRoot, "inbound", "ref.png"), PNG);
  symlinkSync(join(fixture.mediaRoot, "inbound", "ref.png"), join(fixture.mediaRoot, "inbound", "link.png"));
  mkdirSync(join(fixture.mediaRoot, "outside"), { recursive: true });
  writeFileSync(join(fixture.mediaRoot, "outside", "x.png"), PNG);
  const run = (args: Record<string, unknown>, round: unknown = "round-1") =>
    rejection(() => tool.execute(args as never, apiFor(fixture.conversationId, round), ctx()));

  assert.match(await run({ prompt: "   " }), /^画面描述不合适/);
  assert.match(await run({ prompt: "x".repeat(4001) }), /^画面描述不合适/);
  assert.equal(await run({ prompt: "猫", mode: "purple" }), "画图模式 purple 不认识");
  assert.equal(await run({ prompt: "猫", aspect_ratio: "7:7" }), "画面比例 7:7 不支持");
  assert.equal(await run({ prompt: "猫" }, null), MESSAGES["draw_dispatch_round_missing"]);
  assert.equal(await run({ prompt: "猫", refs: ["../etc/passwd"] }), "参考图 ../etc/passwd 用不了");
  assert.equal(await run({ prompt: "猫", refs: ["inbound/missing.png"] }), "参考图 inbound/missing.png 用不了");
  assert.equal(await run({ prompt: "猫", refs: ["outside/x.png"] }), "参考图 outside/x.png 用不了");
  assert.equal(await run({ prompt: "猫", refs: ["inbound/link.png"] }), "参考图 inbound/link.png 用不了");
  assert.equal(await run({ prompt: "猫", refs: ["inbound/ref.png", "inbound/ref.png", "inbound/ref.png", "inbound/ref.png", "inbound/ref.png", "inbound/ref.png"] }), "参考图 inbound/ref.png 用不了");
  assert.equal(await run({ prompt: "猫", mode: "remote" }), "remote 画图通道目前不可用");
  assert.equal(await run({ prompt: "猫", refs: [42] }), "参考图 42 用不了");
  assert.equal(fixture.harness.coordinator.inflightCount(), 0, "同步拒绝不占槽");
  assert.equal(fixture.calls.length, 0, "同步拒绝不起画师");
});

test("并发槽与停机态：同群第二张派单回 draw_dispatch_inflight；停机后派单回 draw_dispatch_stopped；缺投递回调同步报 unconfigured", async () => {
  const fixture = makeFixture({ replies: [textMsg("不画")] });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ prompt: "猫", mode: "local" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(await rejection(() => tool.execute({ prompt: "狗", mode: "local" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["draw_dispatch_inflight"]);
  await waitFor(() => fixture.settled.length === 1, "首个任务收尾");
  await fixture.harness.coordinator.stop();
  assert.equal(await rejection(() => tool.execute({ prompt: "鸟", mode: "local" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["draw_dispatch_stopped"]);

  const noDeliver = makeFixture({ replies: [textMsg("x")] });
  delete (noDeliver.deps as { deliverOutbound?: unknown }).deliverOutbound;
  const bare = createDispatchDrawTool(DISPATCH_MANIFEST, { ...noDeliver.deps, deliverOutbound: undefined })!;
  assert.equal(await rejection(() => bare.execute({ prompt: "猫", mode: "local" } as never, apiFor(noDeliver.conversationId), ctx())), MESSAGES["draw_dispatch_unconfigured"]);
  assert.equal(createDispatchDrawTool(DISPATCH_MANIFEST, { ...noDeliver.deps, asyncJobCoordinator: undefined } as never), undefined, "宿主没注入协调器就不注册");
});

test("画师模型链为空同步拒绝 draw_dispatch_no_model；全部通道关闭时 auto 回 draw_dispatch_unavailable", async () => {
  const off = makeFixture({ replies: [] });
  await attachLocalBackend(off);
  (off.deps as { drawEnabled?: () => boolean }).drawEnabled = () => false;
  (off.deps as { comfyUrl?: string }).comfyUrl = undefined;
  (off.deps as { drawRemote?: () => { enabled: boolean } }).drawRemote = () => ({ enabled: false, provider: "qwen", models: DRAW_REMOTE_DEFAULTS.models });
  (off.deps as { wanImage?: unknown }).wanImage = undefined;
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, off.deps)!;
  assert.equal(await rejection(() => tool.execute({ prompt: "猫" } as never, apiFor(off.conversationId), ctx())), MESSAGES["draw_dispatch_unavailable"]);
  assert.equal(await rejection(() => tool.execute({ prompt: "猫", mode: "qwen" } as never, apiFor(off.conversationId), ctx())), "qwen 画图通道目前不可用");
  assert.equal(await rejection(() => tool.execute({ prompt: "猫", mode: "gif" } as never, apiFor(off.conversationId), ctx())), "gif 画图通道目前不可用");

  const noModel = makeFixture({ replies: [] });
  await attachLocalBackend(noModel);
  (noModel.deps as unknown as { drawerChainOf: () => unknown[] }).drawerChainOf = () => [];
  const noModelTool = createDispatchDrawTool(DISPATCH_MANIFEST, noModel.deps)!;
  assert.equal(await rejection(() => noModelTool.execute({ prompt: "猫", mode: "local" } as never, apiFor(noModel.conversationId), ctx())), MESSAGES["draw_dispatch_no_model"]);
});

// =====================================================================================
// runDrawSubagent 直调：超时按失败回注、外部中止不回注
// =====================================================================================

function subagentInput(fixture: Fixture, overrides: Partial<DrawSubagentInput> = {}): DrawSubagentInput {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "draw");
  return {
    conversationId: fixture.conversationId,
    jobId: "job-direct",
    prompt: "一只猫",
    mode: "auto",
    refs: [],
    snapshot: { bypass: undefined, trigger: undefined },
    signal: new AbortController().signal,
    deps: fixture.deps,
    deliverOutbound: fixture.deps.deliverOutbound!,
    systemPrompt: bundle.systemPrompt,
    specs: bundle.tools,
    models: fixture.deps.models as never,
    candidates: [DRAWER_REF],
    ...overrides,
  };
}

test("runDrawSubagent：运行器硬超时按失败回注 draw_dispatch_timeout；外部 cancel / 停机中止记 aborted 且不回注", async () => {
  const hanging = makeFixture({
    replies: [
      async ({ signal }) => {
        return new Promise<AssistantMessage>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    ],
  });
  const timedOut = await runDrawSubagent(subagentInput(hanging, { timeoutMs: 30 }));
  assert.equal(timedOut.outcome.status, "failed");
  assert.equal(timedOut.failure, MESSAGES["draw_dispatch_timeout"]);
  assert.deepEqual(timedOut.delivered, []);

  const cancelled = makeFixture({
    replies: [
      async ({ signal }) => {
        return new Promise<AssistantMessage>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    ],
  });
  const controller = new AbortController();
  const pending = runDrawSubagent(subagentInput(cancelled, { signal: controller.signal, timeoutMs: 5_000 }));
  setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 20);
  const aborted: DrawSubagentResult = await pending;
  assert.equal(aborted.outcome.status, "aborted");
  assert.equal(aborted.failure, undefined, "取消 / 停机中止不回注");
});

test("AsyncJobBusyError 槽满 reason 透传：slot_busy → draw_dispatch_inflight（不混淆为 group_busy）", async () => {
  const fixture = makeFixture({ replies: [textMsg("x")] });
  const tool = createDispatchDrawTool(DISPATCH_MANIFEST, fixture.deps)!;
  fixture.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind: "draw", brief: "占位" });
  assert.throws(
    () => fixture.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind: "draw", brief: "第二个" }),
    (error: unknown) => error instanceof AsyncJobBusyError && error.reason === "slot_busy",
  );
  assert.equal(await rejection(() => tool.execute({ prompt: "猫", mode: "local" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["draw_dispatch_inflight"]);
});

// =====================================================================================
// 交付即终结早退（F-6b2197711d3f 配套）：交付工具成功 deliverOutbound 后不再发收尾轮；校验失败保留重试；超时优先于工具错误
// =====================================================================================

test("交付即终结早退：draw / draw_remote 出图并 deliverOutbound 后恰 1 次 LLM 调用即 ok 收口（无收尾轮），delivered 与 mediaPaths 齐全（四个交付工具共用同一 tracked 包装）", async () => {
  // qwen_draw / wan_gif 的内核直连 ComfyUI / Wan 接口（零网络不可桩），成功路径由同一个 tracked 包装覆盖，
  // 它们的「校验失败不早退」在下一个用例里验；这里跑能桩的 draw 与 draw_remote
  // 夹具只给 1 条回复：运行器若多发一轮收尾 LLM，fake 模型会抛 unexpected extra call；jobId 各用各的（内核 scope 状态跨用例存活）
  const cases: Array<{ name: "draw" | "draw_remote"; args: Record<string, unknown>; prepare?: (fx: Fixture) => void }> = [
    { name: "draw", args: { instruction: "画一只猫" }, prepare: async (fx) => attachLocalBackend(fx) },
    { name: "draw_remote", args: { prompt: "一只橘猫" }, prepare: (fx) => fx.setRemoteImpl(async () => ({ files: ["cat.png"] })) },
  ];
  for (const c of cases) {
    const fixture = makeFixture({ replies: [toolCalls([{ id: "c1", name: c.name, arguments: c.args }], usage(100, 10))] });
    await c.prepare?.(fixture);
    const result = await runDrawSubagent(subagentInput(fixture, { jobId: `job-early-exit-${c.name}` }));
    assert.equal(result.outcome.status, "ok", `${c.name}: ${result.outcome.status} / ${result.failure}`);
    assert.equal(result.failure, undefined, `${c.name}: 成功直发不回注`);
    assert.equal(fixture.calls.length, 1, `${c.name}: 交付成功即终结早退，不再发收尾轮 LLM`);
    assert.equal(fixture.delivered.length, 1, `${c.name}: deliverOutbound 恰一次`);
    assert.match(fixture.delivered[0]!.payloads[0]!.media ?? "", /^gen\/.+\.png$/, `${c.name}: 成品落 gen/`);
    assert.deepEqual(result.delivered, [fixture.delivered[0]!.payloads[0]!.media], `${c.name}: delivered 账本与直发一致`);
    assert.deepEqual(result.outcome.mediaPaths, [fixture.delivered[0]!.payloads[0]!.media], `${c.name}: mediaPaths 供 outcome 复核`);
  }
});

test("校验失败不早退：工具报错（isError）后画师照常修正重试，重试交付成功才早退；wan_gif / qwen_draw 参数校验失败同样按 isError 回模型而不早退", async () => {
  // 1. 第一次 draw 缺 instruction → 参数校验错误（isError，不早退）；第二次修正 → 出图交付 → 早退，不再有第 3 轮
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "draw", arguments: { ref: "inbound/none.png" } }], usage(10, 1)),
      toolCalls([{ id: "c2", name: "draw", arguments: { instruction: "画一只猫" } }], usage(20, 2)),
    ],
  });
  await attachLocalBackend(fixture);
  const result = await runDrawSubagent(subagentInput(fixture, { jobId: "job-retry-then-deliver" }));
  assert.equal(fixture.calls.length, 2, "报错后保留重试；重试交付成功后不再发收尾轮");
  assert.equal(fixture.execGraphs.length, 1, "校验失败的那次不进入生图");
  const observed = toolResultsOf(fixture.calls[1]!.context.messages);
  assert.equal(observed.length, 1);
  assert.equal(observed[0]!.isError, true, "参数校验失败按 isError 回模型");
  assert.equal(result.outcome.status, "ok");
  assert.equal(result.failure, undefined);
  assert.deepEqual(result.delivered.length, 1);

  // 2. wan_gif / qwen_draw 参数校验失败（空描述）：按 isError 回模型（不早退），模型随后自行收尾；全程零网络
  const gif = makeFixture({
    replies: [
      toolCalls([{ id: "g1", name: "wan_gif", arguments: { prompt: "   " } }], usage(10, 1)),
      textMsg("通道没开", usage(5, 1)),
    ],
  });
  const gifResult = await runDrawSubagent(subagentInput(gif, { mode: "gif", jobId: "job-gif-invalid" }));
  assert.equal(gif.calls.length, 2, "isError 绝不早退：模型拿到错误观测后还有一轮收尾");
  const gifObserved = toolResultsOf(gif.calls[1]!.context.messages);
  assert.deepEqual(gifObserved.map((o) => [o.toolName, o.isError]), [["wan_gif", true]]);
  assert.equal(gif.delivered.length, 0);
  // 模型自行收尾后：一件都没交付 + 有工具错误 → 按失败回注最近一次工具错误（既有口径，与早退无关）
  assert.equal(gifResult.outcome.status, "failed");
  assert.equal(gifResult.failure, gifObserved[0]!.text, "回注文案 = 最近一次工具错误");
  const qwen = makeFixture({
    replies: [toolCalls([{ id: "q1", name: "qwen_draw", arguments: { prompt: "" } }], usage(10, 1)), textMsg("没画", usage(5, 1))],
  });
  const qwenResult = await runDrawSubagent(subagentInput(qwen, { mode: "qwen", jobId: "job-qwen-invalid" }));
  assert.equal(qwen.calls.length, 2, "qwen_draw 校验失败同样不早退");
  const qwenObserved = toolResultsOf(qwen.calls[1]!.context.messages);
  assert.deepEqual(qwenObserved.map((o) => [o.toolName, o.isError]), [["qwen_draw", true]]);
  assert.equal(qwenResult.outcome.status, "failed");
  assert.equal(qwenResult.failure, qwenObserved[0]!.text);
});

test("runDrawSubagent 失败摘要优先级：同时存在最近一次工具错误与运行器超时时按 draw_dispatch_timeout 回注（超时才是任务没跑完的真因）", async () => {
  const hanging = async ({ signal }: { signal: AbortSignal | undefined }) =>
    new Promise<AssistantMessage>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  const fixture = makeFixture({
    replies: [toolCalls([{ id: "c1", name: "draw_remote", arguments: { prompt: "一只橘猫" } }], usage(10, 1)), hanging],
  });
  fixture.setRemoteImpl(async () => {
    throw new DrawRemoteError("qwen", "failed", "上游返回 502 Bad Gateway", false);
  });
  const timedOut = await runDrawSubagent(subagentInput(fixture, { timeoutMs: 300, jobId: "job-timeout-after-error" }));
  const observed = toolResultsOf(fixture.calls[1]!.context.messages);
  assert.equal(observed[0]!.isError, true, "前置条件：第一次工具调用确实报错（tracker.lastError 已落账）");
  assert.equal(timedOut.outcome.status, "failed");
  assert.equal(timedOut.failure, MESSAGES["draw_dispatch_timeout"], "超时优先于最近一次工具错误");
  assert.match(timedOut.outcome.summary, /画师生图超时/);
  assert.deepEqual(timedOut.delivered, []);
});

// =====================================================================================
// 派单 chatKey fail-closed（F-f5fbd233b714）
// =====================================================================================

test("派单 chatKey fail-closed：chatKeyOf 未注入 / 返回空 / 吐回裸 conversationId / 非法键一律同步拒单，裸 conversationId 绝不进协调器", async () => {
  const bads: Array<(conversationId: string) => string | undefined> = [() => undefined, (convKey) => convKey, () => "", () => "not a chat key"];
  for (const chatKeyOf of [undefined, ...bads]) {
    const fixture = makeFixture({ replies: [textMsg("x")] });
    const tool = createDispatchDrawTool(DISPATCH_MANIFEST, { ...fixture.deps, chatKeyOf } as DispatchDrawDeps)!;
    assert.equal(
      await rejection(() => tool.execute({ prompt: "猫", mode: "remote" } as never, apiFor(fixture.conversationId), ctx())),
      "拿不到当前会话归属，暂时不能派画图任务",
      `chatKeyOf=${String(chatKeyOf)}`,
    );
    assert.equal(fixture.harness.coordinator.inflightCount(), 0, "fail-closed 拒单不占槽");
    assert.equal(fixture.harness.coordinator.listForChat(fixture.conversationId).length, 0, "裸 conversationId 绝不成为协调器 chatKey（幽灵群会话）");
    assert.equal(fixture.calls.length, 0, "拒单不起画师");
  }
  // 合法三段式 chatKey 照常受理
  const ok = makeFixture({ replies: [textMsg("x")] });
  ok.setRemoteImpl(async () => ({ files: ["cat.png"] }));
  assert.equal(text(await createDispatchDrawTool(DISPATCH_MANIFEST, ok.deps)!.execute({ prompt: "猫", mode: "remote" } as never, apiFor(ok.conversationId), ctx())), "已交给画师后台绘制（remote），画好会自动发到群里");
  await waitFor(() => ok.settled.length === 1, "合法 chatKey 任务收尾");
});
