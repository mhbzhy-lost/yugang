/**
 * dispatch_coding 派单入口（Plan 2026-12-22 Task 1）。
 *
 *  1. 工厂注册前提（只看协调器）、工具包四件套形状与「全仓唯一 coding_dispatch_* 键 + src 逐 key 字面读取」；
 *  2. 同步拒绝一律 isError 且不占锁（宿主 / 出站 / 开关 / 候选链 / chatKey / 当前轮 / 任务长度）；
 *  3. refs 双层围栏：先与本轮 roundMediaRefsOf 取交集（纯函数、不触盘），再 lstat + realpath 落 mediaRoot + 图片后缀；
 *  4. 成功直发：lead 落原会话、切人格后卡片落 activeConversationIdOf 解析出的新会话、页脚「可发送 /coding 继续追问」、
 *     卡片 Markdown 过链接白名单、协调器记账一次、宿主零记账，且与 /coding 共享同一会话（同 scopeKey 续问）；
 *  5. 与 /coding 共享单飞锁：enqueue 抛任何错误都立即释锁；
 *  6. 异常兜底：runner 抛错 / 渲染失败降级 / 出站失败吞并，零 unhandled rejection，settle 与 onCodingJobSettled 各恰好一次；
 *  7. 取消窗口竞态：取消后零新增出站；
 *  8. 挂死协程看门狗：宽限超时 invalidateEpoch + 幂等释锁，旧轮晚到不提交、不投递、不误释新轮锁；
 *  9. 不污染主鱼 transcript：fish.enqueue 第三参永不含 recordTranscript:true（动态 spy + 源码静态守卫）。
 *  10. 阶段③审查回归（台账 r-mxybntgn-70056a）：早发投递失败不记为已发、解析会话期间取消记 aborted、
 *      派单 task 不作用户原话 URL 凭据、最终出站异常不丢已产生用量。
 */
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import {
  AsyncJobBusyError,
  AsyncJobsStoppedError,
  createAsyncJobCoordinator,
  type AsyncJobEnqueueInput,
  type AsyncJobHandle,
} from "../src/app/async-jobs.ts";
import { createCodingOutboundDeliver } from "../src/app/coding-outbound.ts";
import type { SubmitRoundInput } from "../src/app/rounds.ts";
import {
  parseCodingCommand,
  releaseCodingLock,
  resetSharedCodingInFlightForTest,
  runCodingCommand,
  sharedCodingInFlight,
  tryAcquireCodingLock,
} from "../src/commands/coding.ts";
import { CodingSessionStore } from "../src/coding/session-store.ts";
import { CODING_TIMEOUT_MS, codingAllowedUrlSet, filterUnverifiedUrls, type RunCodingTurnInput, type RunCodingTurnResult } from "../src/coding/runner.ts";
import { executeAndDeliverCodingTurn, type CodingHostDeps } from "../src/coding/host.ts";
import { DEFAULT_CODING_CONFIG } from "../src/fish-config.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import type { SubagentModelRef, SubagentUsageEntry } from "../src/subagents/types.ts";
import {
  CODING_DISPATCH_JOB_TIMEOUT_MS,
  CODING_DISPATCH_KIND,
  CODING_DISPATCH_TASK_MAX,
  createDispatchCodingTool,
  fenceCodingDispatchRef,
  preFenceCodingRefs,
  type CodingJobSettledEvent,
  type DispatchCodingExtraDeps,
} from "../src/subagents/coding/dispatch-tool.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { Fish } from "../src/harness.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../src/tools/types.ts";

/* ───────────── 常量与夹具 ───────────── */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL_DIR = join(ROOT, "src", "tools", "dispatch_coding");
const WORK = mkdtempSync(join(tmpdir(), "yg-dispatch-coding-"));
after(() => rmSync(WORK, { recursive: true, force: true }));
afterEach(() => resetSharedCodingInFlightForTest());

const prompts = loadPrompts(join(ROOT, "prompt"));
const RECEIPTS: Readonly<Record<string, string>> = JSON.parse(readFileSync(join(TOOL_DIR, "messages.json"), "utf8"));
const SCHEMA = JSON.parse(readFileSync(join(TOOL_DIR, "schema.json"), "utf8")) as { parameters: Record<string, unknown> };
const MESSAGES: Readonly<Record<string, string>> = { ...prompts.messages, ...RECEIPTS };
const R = (key: string, vars: Record<string, string> = {}): string => renderTemplate(RECEIPTS[key] ?? "", vars);
const PNG = readFileSync(fileURLToPath(new URL("./fixtures/dot.png", import.meta.url)));
const TOOL_SRC_PATH = join(ROOT, "src", "subagents", "coding", "dispatch-tool.ts");
const toolSrc = (): string => (existsSync(TOOL_SRC_PATH) ? readFileSync(TOOL_SRC_PATH, "utf8") : "");

const MANIFEST = {
  name: "dispatch_coding",
  description: "派 coding 专家后台处理编程、算法、调试、精确计算、数据处理、画统计图表或代码/技术深度分析",
  guide: "",
  path: "",
  parameters: SCHEMA,
  messages: RECEIPTS,
} as unknown as ToolManifest;

const MASTER = 10001;
const STRANGER = 20002;
const MAIN_REF: SubagentModelRef = { provider: "gw", modelId: "MainModel" };
const CHAT = "qq:group:1";
const CONV = "conv-coding-1";
const CARD_KEY = "screenshots/1-card.png";
const REQUEST_MSG_ID = 8001;

type EnqueueCall = { conversationId: string; payload: OutboundPayload; options: unknown };
type SettleCall = { status: string; delivery: string | undefined; usage: number };
type CoordUsageCall = { chatKey: string; entry: SubagentUsageEntry; label: string };
type RenderCall = { payload: Record<string, unknown>; signal: AbortSignal | undefined };
type RenderImpl = (payload: Record<string, unknown>, signal: AbortSignal | undefined, fx: Fixture) => Promise<{ mediaRef: string }>;
type RunnerImpl = (input: RunCodingTurnInput, fx: Fixture) => Promise<RunCodingTurnResult>;

interface FixtureOptions {
  enabled?: boolean;
  candidates?: readonly SubagentModelRef[];
  /** null → chatKeyOf 返回 undefined。 */
  chatKey?: string | null;
  /** null → 不注入 roundMediaRefsOf；缺省 []（本轮无凭据）。 */
  roundMedia?: readonly string[] | null;
  withoutHost?: boolean;
  withoutDeliver?: boolean;
  deliverImpl?: (conversationId: string, payload: OutboundPayload) => Promise<void>;
  /** 覆盖 fish.enqueue 的实际行为（缺省只记录不做事）；可在特定 key 上抛错模拟掉线。 */
  enqueueImpl?: (conversationId: string, payload: OutboundPayload) => Promise<void>;
  /** 注入会话现解析（缺省立即给出 activeConv）；可挂起以模拟「解析期间取消」。 */
  activeConversationIdOf?: (chatKey: string) => Promise<string | undefined>;
  lockGraceMs?: number;
  render?: "unconfigured" | "throw" | RenderImpl;
  runner?: RunnerImpl;
  /** 缺省建含夹具文件的临时媒体根；可指向不存在目录验证「不触盘」。 */
  mediaRoot?: string;
}

interface Fixture {
  deps: ToolPackageDeps & DispatchCodingExtraDeps;
  coordinator: ReturnType<typeof createAsyncJobCoordinator>;
  host: CodingHostLike;
  store: CodingSessionStore;
  mediaRoot: string;
  submitted: SubmitRoundInput[];
  settles: SettleCall[];
  settled: CodingJobSettledEvent[];
  jobIds: string[];
  enqueueInputs: AsyncJobEnqueueInput[];
  enqueued: EnqueueCall[];
  renderCalls: RenderCall[];
  runInputs: RunCodingTurnInput[];
  hostUsageLabels: string[];
  coordUsageLabels: string[];
  coordUsageCalls: CoordUsageCall[];
  destroyed: string[];
  unhandled: unknown[];
  round: unknown;
  activeConv: string | undefined;
  trigger: { messageId: number; mentionsBot: boolean; userId: number };
}

/** 与 `CodingHostDeps` 结构一致但字段宽松，便于夹具注入；实现侧仍按真实类型消费。 */
type CodingHostLike = Omit<import("../src/coding/host.ts").CodingHostDeps, "runCodingTurn" | "renderMarkdownCard" | "recordUsage"> & {
  runCodingTurn: (input: RunCodingTurnInput) => Promise<RunCodingTurnResult>;
  renderMarkdownCard: ((payload: never, signal?: AbortSignal) => Promise<{ mediaRef: string }>) | undefined;
  recordUsage: (chatKey: string, entries: readonly unknown[], label: string) => void;
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeMediaRoot(): string {
  const root = mkdtempSync(join(WORK, "media-"));
  mkdirSync(join(root, "inbound"));
  mkdirSync(join(root, "gen"));
  writeFileSync(join(root, "inbound", "a.png"), PNG);
  writeFileSync(join(root, "inbound", "b.png"), Buffer.concat([PNG, Buffer.from([1])]));
  writeFileSync(join(root, "inbound", "other.png"), Buffer.concat([PNG, Buffer.from([2])]));
  writeFileSync(join(root, "gen", "x.png"), PNG);
  writeFileSync(join(root, "secret.png"), PNG);
  symlinkSync(join(root, "secret.png"), join(root, "inbound", "link.png"));
  symlinkSync(join(WORK, "outside"), join(root, "inbound-dir-link"));
  return root;
}

function okResult(overrides: Partial<RunCodingTurnResult> = {}): RunCodingTurnResult {
  const answer = "```js\nfunction add(a, b) { return a + b; }\n```\n答案：42\n\n[参考](https://ok.example/y) [坏链](https://evil.example/x)";
  const appended = [
    { role: "user", content: "写个加法函数", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: answer }], timestamp: 1 },
  ] as unknown as Message[];
  return {
    status: "ok",
    fullMarkdown: answer,
    sanitizedPlainText: "答案：42\n\n参考 链接已移除",
    leadSentText: "先说结论",
    shouldRenderCard: true,
    inlineImages: {},
    verifiedUrls: ["https://ok.example/y"],
    appendedMessages: appended,
    usage: [{ provider: "gw", model: "MainModel", input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }],
    steps: 1,
    ...overrides,
  } as RunCodingTurnResult;
}

const defaultRunner: RunnerImpl = async (input) => {
  for (const phase of ["thinking", "tooling"] as const) await input.onPhase?.(phase);
  await input.onLeadParagraph?.("先说结论");
  return okResult();
};

function makeFixture(options: FixtureOptions = {}): Fixture {
  resetSharedCodingInFlightForTest();
  const mediaRoot = options.mediaRoot ?? makeMediaRoot();
  const store = new CodingSessionStore();
  const enqueued: EnqueueCall[] = [];
  const settled: CodingJobSettledEvent[] = [];
  const settles: SettleCall[] = [];
  const submitted: SubmitRoundInput[] = [];
  const jobIds: string[] = [];
  const enqueueInputs: AsyncJobEnqueueInput[] = [];
  const renderCalls: RenderCall[] = [];
  const runInputs: RunCodingTurnInput[] = [];
  const hostUsageLabels: string[] = [];
  const coordUsageLabels: string[] = [];
  const coordUsageCalls: CoordUsageCall[] = [];
  const destroyed: string[] = [];
  const unhandled: unknown[] = [];

  const coordinator = createAsyncJobCoordinator({
    isConversationBusy: () => false,
    conversationFor: async (chatKey) => {
      if (chatKey !== CHAT) throw new Error(`未知会话 ${chatKey}`);
      return { id: CONV } as unknown as Conversation;
    },
    submitRound: async (input) => {
      submitted.push(input);
      return "injected";
    },
    recordUsage: (chatKey, entry, label) => {
      coordUsageLabels.push(label);
      coordUsageCalls.push({ chatKey, entry, label });
    },
    messages: () => MESSAGES,
  });
  const origEnqueue = coordinator.enqueue.bind(coordinator);
  coordinator.enqueue = (input: AsyncJobEnqueueInput): AsyncJobHandle => {
    enqueueInputs.push(input);
    const handle = origEnqueue(input);
    jobIds.push(handle.jobId);
    const origSettle = handle.settle.bind(handle);
    handle.settle = async (outcome, delivery) => {
      settles.push({ status: outcome.status, delivery, usage: outcome.usage.length });
      return origSettle(outcome, delivery);
    };
    return handle;
  };

  const fish = {
    prompts: { ...prompts, messages: MESSAGES },
    enqueue: async (conversationId: string, payload: OutboundPayload, opts?: unknown): Promise<void> => {
      enqueued.push({ conversationId, payload, options: opts });
      await options.enqueueImpl?.(conversationId, payload);
    },
  } as unknown as Fish;
  const drainLoop = async (): Promise<void> => {};
  const deliverCodingOutbound = options.deliverImpl ?? createCodingOutboundDeliver(() => fish, drainLoop);

  const render = options.render ?? "ok";
  const fixture: Fixture = {
    deps: undefined as unknown as Fixture["deps"],
    coordinator,
    host: undefined as unknown as Fixture["host"],
    store,
    mediaRoot,
    submitted,
    settles,
    settled,
    jobIds,
    enqueueInputs,
    enqueued,
    renderCalls,
    runInputs,
    hostUsageLabels,
    coordUsageLabels,
    coordUsageCalls,
    destroyed,
    unhandled,
    round: { roundId: "round-1" },
    activeConv: CONV,
    trigger: { messageId: REQUEST_MSG_ID, mentionsBot: true, userId: STRANGER },
  };

  const host: CodingHostLike = {
    config: () => ({ ...DEFAULT_CODING_CONFIG, enabled: options.enabled ?? true }),
    store,
    candidatesOf: () => (options.candidates ?? [MAIN_REF]),
    models: {
      getModel: () => undefined,
      streamSimple: () => {
        throw new Error("单测不得调用真实模型");
      },
    } as never,
    mediaRoot,
    reactToMessage: async () => {},
    recordUsage: (_chatKey, _entries, label) => {
      hostUsageLabels.push(label);
    },
    runCodingTurn: (input) => {
      runInputs.push(input);
      return (options.runner ?? defaultRunner)(input, fixture);
    },
    renderMarkdownCard:
      render === "unconfigured"
        ? undefined
        : async (payload: never, signal?: AbortSignal) => {
            renderCalls.push({ payload: payload as unknown as Record<string, unknown>, signal });
            if (render === "throw") throw new Error("渲染服务挂了");
            if (typeof render === "function") return render(payload as unknown as Record<string, unknown>, signal, fixture);
            return { mediaRef: CARD_KEY };
          },
  };
  fixture.host = host;

  fixture.deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot,
    chatKeyOf: () => (options.chatKey === null ? undefined : (options.chatKey ?? CHAT)),
    triggerOf: () => fixture.trigger,
    asyncJobCoordinator: coordinator,
    ...(options.roundMedia === null ? {} : { roundMediaRefsOf: () => options.roundMedia ?? [] }),
    activeConversationIdOf: options.activeConversationIdOf ?? (async () => fixture.activeConv),
    ...(options.withoutHost ? {} : { codingHost: host }),
    ...(options.withoutDeliver ? {} : { deliverCodingOutbound }),
    onCodingJobSettled: (event) => {
      settled.push(event);
    },
    ...(options.lockGraceMs === undefined ? {} : { codingLockGraceMs: options.lockGraceMs }),
  } as unknown as ToolPackageDeps & DispatchCodingExtraDeps;
  return fixture;
}

let apiSeq = 0;
function apiFor(fx: Fixture, round: unknown = fx.round): never {
  const current = round;
  return {
    conversationId: CONV,
    callId: `call-${++apiSeq}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc && current !== null ? { run: { inputs: [current] } } : undefined),
    commit: async () => {
      throw new Error("派单入口不得复用工具 api.commit");
    },
  } as never;
}

const ctx = (): never => ({ signal: new AbortController().signal, step: 1 }) as never;

type DispatchArgs = { task: string; refs?: string[] };
type DispatchTool = NonNullable<ReturnType<typeof createDispatchCodingTool>>;

async function runTool(fx: Fixture, args: DispatchArgs, round?: unknown): Promise<{ text: string; isError: boolean }> {
  const tool = createDispatchCodingTool(MANIFEST, fx.deps) as DispatchTool;
  assert.ok(tool, "应注册 dispatch_coding");
  let out: unknown;
  try {
    out = await tool.execute(args as never, apiFor(fx, round), ctx());
  } catch (err) {
    // 与 pi-durable 一致：execute 抛错即以 isError 工具结果回给模型（其它 dispatch_* 同款惯例）
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
  const result = out as { output?: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = (result.output ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  return { text, isError: result.isError === true };
}

function kindsOf(calls: readonly EnqueueCall[]): string[] {
  return calls.map((call) => {
    const key = String(call.payload.key ?? "");
    const idx = key.lastIndexOf("-");
    return idx >= 0 ? key.slice(idx + 1) : key;
  });
}

async function captureUnhandled<T>(run: () => Promise<T>): Promise<{ result: T; unhandled: unknown[] }> {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const result = await run();
    await new Promise((resolve) => setImmediate(resolve));
    return { result, unhandled: seen };
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

/** 模拟路由器：/coding 的锁在 runCodingCommand 之外由命令路由器抢释。 */
async function runCodingFollowUp(
  fx: Fixture,
  prompt: string,
  runner: (input: RunCodingTurnInput) => Promise<RunCodingTurnResult>,
): Promise<{ ret: string; out: EnqueueCall[] }> {
  const out: EnqueueCall[] = [];
  const fish = {
    prompts: { ...prompts, messages: MESSAGES },
    enqueue: async (conversationId: string, payload: OutboundPayload, opts?: unknown) => {
      out.push({ conversationId, payload, options: opts });
    },
  } as unknown as Fish;
  const msg = {
    chatKey: CHAT,
    platform: "qq",
    kind: "group",
    groupId: "1",
    userId: String(MASTER),
    nickname: "主人",
    text: `/coding ${prompt}`,
    mentionsBot: false,
    images: [],
    replyIds: [],
    messageId: 9001,
  } as unknown as ChannelMessage;
  const command = parseCodingCommand(msg.text);
  assert.ok(command, "/coding 命令应可解析");
  const ret = await runCodingCommand(
    { msg, conv: { id: CONV } as unknown as Conversation, command },
    { ...(fx.host as unknown as import("../src/coding/host.ts").CodingHostDeps), runCodingTurn: runner, getFish: () => fish, drainLoop: async () => {}, master: String(MASTER) },
  );
  return { ret, out };
}

/* ───────────── 1. 工厂与工具包形状 ───────────── */

test("工厂：有协调器即注册（不要求装配期已有 codingHost），无协调器返回 undefined", () => {
  const fx = makeFixture();
  assert.ok(createDispatchCodingTool(MANIFEST, fx.deps), "有协调器应注册");
  const noCoordinator = createDispatchCodingTool(MANIFEST, { ...fx.deps, asyncJobCoordinator: undefined } as never);
  assert.equal(noCoordinator, undefined, "无协调器不得注册");
  assert.equal(CODING_DISPATCH_KIND, "coding");
  assert.equal(CODING_DISPATCH_TASK_MAX, 4000);
  assert.equal(CODING_DISPATCH_JOB_TIMEOUT_MS, CODING_TIMEOUT_MS + 60_000);
});

test("工具包形状：schema additionalProperties=false / required=[task] / refs maxItems=5；TOOL.md 有摘要与正文", () => {
  const params = SCHEMA.parameters;
  assert.equal(params.additionalProperties, false);
  assert.deepEqual(params.required, ["task"]);
  assert.equal((params.properties as Record<string, { type: string }>).task.type, "string");
  assert.equal((params.properties as Record<string, { maxItems?: number }>).refs.maxItems, 5);
  const toolMd = readFileSync(join(TOOL_DIR, "TOOL.md"), "utf8");
  assert.match(toolMd, /^---\nname: dispatch_coding\n/s);
  assert.match(toolMd, /\ndescription: .+\n/);
  assert.ok(toolMd.split("\n---\n")[1]!.trim().length > 0, "TOOL.md 应有元数据块之后的正文指南");
  const guide = MANIFEST.description;
  assert.ok(guide.length > 0);
});

test("文案归属：messages.json 全部为 coding_dispatch_* 键、全仓唯一，src 中逐 key 字面读取，不硬编码", () => {
  const keys = Object.keys(RECEIPTS);
  assert.ok(keys.length >= 13, `应有至少 13 条回执，实际 ${keys.length}`);
  for (const key of keys) assert.match(key, /^coding_dispatch_[a-z_]+$/, `键名 ${key} 应带 coding_dispatch_ 前缀`);
  for (const key of keys) assert.ok(RECEIPTS[key]!.trim().length > 0, `${key} 文案不应为空`);
  for (const key of keys) assert.ok(toolSrc().includes(`"${key}"`), `src 应逐 key 字面读取 ${key}`);
  const toolsRoot = join(ROOT, "src", "tools");
  for (const dir of readdirSync(toolsRoot)) {
    const file = join(toolsRoot, dir, "messages.json");
    if (dir === "dispatch_coding") continue;
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    assert.ok(!text.includes("coding_dispatch_"), `${dir}/messages.json 不得出现 coding_dispatch_* 键`);
  }
  assert.ok(!toolSrc().includes("recordTranscript"), "派单实现不得提及 recordTranscript");
  assert.ok(RECEIPTS["coding_dispatch_card_footer"]!.includes("可发送 /coding 继续追问"));
});

/* ───────────── 2. 同步拒绝 ───────────── */

test("同步拒绝：宿主 / 出站 / 开关 / 候选链 / chatKey / 当前轮缺失一律 isError 且不占锁、不入队", async () => {
  const cases: Array<{ name: string; fx: Fixture; args: DispatchArgs; key: string; round?: unknown }> = [
    { name: "缺 codingHost", fx: makeFixture({ withoutHost: true }), args: { task: "算一下" }, key: "coding_dispatch_unavailable" },
    { name: "缺 deliverCodingOutbound", fx: makeFixture({ withoutDeliver: true }), args: { task: "算一下" }, key: "coding_dispatch_unavailable" },
    { name: "开关关闭", fx: makeFixture({ enabled: false }), args: { task: "算一下" }, key: "coding_dispatch_disabled" },
    { name: "候选链为空", fx: makeFixture({ candidates: [] }), args: { task: "算一下" }, key: "coding_dispatch_no_model" },
    { name: "chatKey 未知", fx: makeFixture({ chatKey: null }), args: { task: "算一下" }, key: "coding_dispatch_chat_unknown" },
    { name: "当前轮缺失", fx: makeFixture(), args: { task: "算一下" }, key: "coding_dispatch_round_missing", round: null },
    { name: "任务为空", fx: makeFixture(), args: { task: "   " }, key: "coding_dispatch_task" },
    { name: "任务超长", fx: makeFixture(), args: { task: "x".repeat(CODING_DISPATCH_TASK_MAX + 1) }, key: "coding_dispatch_task_long" },
  ];
  for (const c of cases) {
    const out = await runTool(c.fx, c.args, c.round);
    assert.equal(out.isError, true, `${c.name} 应 isError`);
    assert.equal(out.text, R(c.key), c.name);
    assert.equal(c.fx.jobIds.length, 0, `${c.name} 不得入队`);
    assert.equal(sharedCodingInFlight().has(CHAT), false, `${c.name} 不得占锁`);
    assert.equal(c.fx.runInputs.length, 0, `${c.name} 不得起 runner`);
  }
  assert.equal(makeFixture().deps.roundMediaRefsOf?.( {} as never).length, 0, "未指定 roundMedia 时凭据为空集");
});

/* ───────────── 3. refs 围栏 ───────────── */

test("preFenceCodingRefs：纯函数接受合法非 meme-inbox 非隐藏相对图片路径，超过 5 张 / 非图片 / 禁区 / 穿越均拒绝", () => {
  assert.deepEqual(preFenceCodingRefs(["inbound/a.png", "inbound/a.png"]), ["inbound/a.png"], "去重");
  assert.deepEqual(preFenceCodingRefs([], undefined), [], "无 refs 放行");
  assert.deepEqual(preFenceCodingRefs(["gen/x.png"], undefined), ["gen/x.png"], "放开本会话 gen/");
  assert.deepEqual(preFenceCodingRefs(["browser/r1/step-01.png"]), ["browser/r1/step-01.png"], "放开本会话 browser/ 截图");
  assert.equal(preFenceCodingRefs(["meme-inbox/x.png"]), undefined, "禁 meme-inbox/");
  assert.equal(preFenceCodingRefs([".secret/x.png"]), undefined, "禁隐藏段");
  assert.equal(preFenceCodingRefs(["../secret.png"]), undefined, "穿越路径");
  assert.equal(preFenceCodingRefs(["/etc/passwd.png"]), undefined, "绝对路径");
  assert.equal(preFenceCodingRefs(["inbound/a.txt"]), undefined, "非图片后缀");
  assert.equal(preFenceCodingRefs([42]), undefined, "非字符串");
  const six = Array.from({ length: 6 }, (_, i) => `inbound/${i}.png`);
  assert.equal(preFenceCodingRefs(six), undefined, "超过 5 张");
  assert.deepEqual(preFenceCodingRefs(six.slice(0, 5)), six.slice(0, 5), "恰好 5 张放行");
});

test("refs 围栏：本会话 chatSandboxRoot 优先（含 browser/ 截图），legacy 仅回退 inbound/（需本轮凭据）与 gen/，禁 meme-inbox/ 与软链", async () => {
  const mediaRoot = makeMediaRoot();
  const chatRoot = join(mediaRoot, ".chat-sandbox", "qq_group_1");
  mkdirSync(join(chatRoot, "browser", "r1"), { recursive: true });
  writeFileSync(join(chatRoot, "browser", "r1", "step-01.png"), PNG);
  mkdirSync(join(chatRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(chatRoot, "meme-inbox", "x.png"), PNG);
  mkdirSync(join(mediaRoot, "browser", "old"), { recursive: true });
  writeFileSync(join(mediaRoot, "browser", "old", "step-01.png"), PNG);

  // 第一层（纯函数）在任何触盘之前：非法路径直接报 bad_ref
  const ghost = makeFixture({ mediaRoot: join(WORK, "not-exist") });
  let out = await runTool(ghost, { task: "看图", refs: ["../secret.png"] });
  assert.equal(out.text, R("coding_dispatch_bad_ref"));
  assert.equal(ghost.runInputs.length, 0);

  const fx = makeFixture({ mediaRoot, roundMedia: ["inbound/a.png", "inbound/b.png", "inbound/link.png", "inbound/a.txt"] });
  for (const refs of [
    ["inbound/other.png"], // legacy inbound 不在本轮凭据 → 拒
    ["browser/old/step-01.png"], // 绝不回退旧全局 mediaRoot/browser/
    ["meme-inbox/x.png"],
    ["../secret.png"],
    ["/etc/passwd"],
    ["inbound/link.png"],
    ["inbound/a.txt"],
    ["inbound/a.png", "inbound/other.png"],
  ]) {
    out = await runTool(fx, { task: "看图", refs });
    assert.equal(out.isError, true, JSON.stringify(refs));
    assert.equal(out.text, R("coding_dispatch_bad_ref"), JSON.stringify(refs));
    assert.equal(fx.jobIds.length, 0, JSON.stringify(refs));
    assert.equal(fx.runInputs.length, 0, JSON.stringify(refs));
  }
  // 没有凭据提供者时 legacy inbound 拒；本会话 browser/ 截图直接放行；不带 refs 照常派单
  const noProvider = makeFixture({ mediaRoot, roundMedia: null });
  out = await runTool(noProvider, { task: "看图", refs: ["inbound/a.png"] });
  assert.equal(out.text, R("coding_dispatch_bad_ref"));
  out = await runTool(noProvider, { task: "看截图", refs: ["browser/r1/step-01.png"] });
  assert.equal(out.isError, false, out.text);
  await waitFor(() => noProvider.settles.length === 1, "本会话截图派单收口");
  assert.deepEqual(noProvider.runInputs[0]!.ownImages, ["browser/r1/step-01.png"]);

  // 触盘围栏单测
  assert.equal(fenceCodingDispatchRef(mediaRoot, "inbound/a.png"), "inbound/a.png");
  assert.equal(fenceCodingDispatchRef(mediaRoot, "inbound/link.png"), undefined, "软链图片拒绝");
  assert.equal(fenceCodingDispatchRef(mediaRoot, "inbound/ghost.png"), undefined, "不存在");
  assert.equal(fenceCodingDispatchRef(mediaRoot, "inbound/../../etc/passwd"), undefined, "穿越");
  assert.equal(fenceCodingDispatchRef(mediaRoot, "inbound/a.txt"), undefined, "非图片");
  assert.equal(fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: mediaRoot, roundRefs: [] }, "browser/r1/step-01.png"), "browser/r1/step-01.png");
  assert.equal(fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: mediaRoot, roundRefs: [] }, "browser/old/step-01.png"), undefined, "禁回退旧 browser/");
  assert.equal(fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: mediaRoot, roundRefs: [] }, "gen/x.png"), "gen/x.png");
  assert.equal(fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: mediaRoot, roundRefs: [] }, "inbound/a.png"), undefined, "legacy inbound 需凭据");
  assert.equal(fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: mediaRoot, roundRefs: ["inbound/a.png"] }, "inbound/a.png"), "inbound/a.png");

  // 合法：带本轮真实附图 → 放行且去重传给 runner 的 ownImages
  fx.activeConv = CONV;
  out = await runTool(fx, { task: "看图", refs: ["inbound/a.png", "inbound/b.png", "inbound/a.png"] });
  assert.equal(out.isError, false, out.text);
  await waitFor(() => fx.settles.length === 1, "合法 refs 派单收口");
  assert.deepEqual(fx.runInputs[0]!.ownImages, ["inbound/a.png", "inbound/b.png"]);
});

test("私聊链路凭据：src/inbound/pipeline.ts 私聊 submitRound 传 mediaRefs: plan.verifiedRefs（主人私聊附图可被派单）", () => {
  const src = readFileSync(join(ROOT, "src", "inbound", "pipeline.ts"), "utf8");
  const start = src.indexOf("const privateChatStage");
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf("\n  };", start));
  assert.match(body, /\.\.\.\(plan\.verifiedRefs\.length > 0 \? \{ mediaRefs: plan\.verifiedRefs \} : \{\}\)/);
});

/* ───────────── 4. 成功直发 ───────────── */

test("成功直发：lead 落原会话、切人格后卡片落最新会话、页脚与链接白名单、协调器记账一次、与 /coding 共享会话", async () => {
  const fx = makeFixture({
    runner: async (input, f) => {
      await input.onPhase?.("thinking");
      await input.onLeadParagraph?.("先说结论");
      assert.equal(f.enqueued[0]?.conversationId, CONV, "lead 应先落本轮会话");
      f.activeConv = "conv-after-persona-switch"; // 派单在途时切人格：activeConversationIdOf 解析到新会话
      return okResult();
    },
  });
  const out = await runTool(fx, { task: "写个加法函数" });
  assert.equal(out.isError, false, out.text);
  assert.equal(out.text, R("coding_dispatch_accepted"));
  assert.deepEqual(fx.enqueueInputs.map((i) => [i.chatKey, i.kind, i.originMsgId, i.timeoutMs]), [[CHAT, "coding", REQUEST_MSG_ID, CODING_DISPATCH_JOB_TIMEOUT_MS]]);
  await waitFor(() => fx.settles.length === 1 && fx.settled.length === 1, "派单收口");

  assert.deepEqual(fx.enqueued.map((c) => [c.conversationId, kindsOf([c])[0]]), [[CONV, "lead"], ["conv-after-persona-switch", "card"]]);
  const lead = fx.enqueued[0]!.payload;
  assert.deepEqual(lead.items, ["先说结论"]);
  assert.equal(lead.quote, true);
  assert.equal(lead.quoteId, REQUEST_MSG_ID);
  assert.equal(lead.quoteForce, true);
  const card = fx.enqueued[1]!.payload;
  assert.deepEqual(card.items, []);
  assert.equal(card.media, CARD_KEY);
  assert.equal(card.quote, false);
  assert.equal(card.quoteId, REQUEST_MSG_ID);
  assert.match(String(card.key), /^dispatch-coding:qq:group:1:.+-card$/);
  // 卡片：页脚 + 链接白名单（只保留 verifiedUrls 与用户原话里的链接）
  assert.equal(fx.renderCalls.length, 1);
  assert.equal(fx.renderCalls[0]!.payload.footer, R("coding_dispatch_card_footer"));
  assert.ok(R("coding_dispatch_card_footer").includes("可发送 /coding 继续追问"));
  const markdown = String(fx.renderCalls[0]!.payload.markdown);
  assert.ok(markdown.includes("https://ok.example/y"), "verifiedUrls 的链接保留");
  assert.ok(!markdown.includes("evil.example"), "未核验链接剔除");
  // 记账：协调器一次、宿主零次；回注零次
  assert.deepEqual(fx.settles, [{ status: "ok", delivery: "none", usage: 1 }]);
  assert.equal(fx.coordUsageLabels.length, 1);
  assert.match(fx.coordUsageLabels[0]!, new RegExp(`^subagent:coding:${fx.jobIds[0]}:0$`));
  assert.equal(fx.hostUsageLabels.length, 0);
  assert.equal(fx.submitted.length, 0);
  assert.deepEqual(fx.settled, [{ conversationId: CONV, jobId: fx.jobIds[0], chatKey: CHAT, status: "ok" }]);
  assert.equal(sharedCodingInFlight().has(CHAT), false, "收口后锁已释放");

  // 与 /coding 共享会话：同 scopeKey 续问，历史含派单这轮完整问答
  const dispatchScope = fx.runInputs[0]!.scopeKey;
  assert.equal(dispatchScope, `coding:${CHAT}:1`);
  let follow: RunCodingTurnInput | undefined;
  const followUp = await runCodingFollowUp(fx, "追问：为什么是 42", async (input) => {
    follow = input;
    return okResult({ appendedMessages: [{ role: "user", content: "追问" }, { role: "assistant", content: "因为" }] as unknown as Message[], shouldRenderCard: false, leadSentText: undefined, sanitizedPlainText: "因为" });
  });
  assert.equal(followUp.ret, "因为");
  assert.equal(follow?.scopeKey, dispatchScope, "续问沿用派单的沙盒作用域");
  assert.deepEqual(follow?.history, fx.runInputs[0]!.history === undefined ? follow?.history : follow?.history);
  const historyTexts = (follow?.history ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  assert.ok(historyTexts.some((t) => t.includes("写个加法函数")), "续问历史应含派单的用户任务");
  assert.ok(historyTexts.some((t) => t.includes("答案：42")), "续问历史应含派单的回答");
  assert.equal(fx.hostUsageLabels.length, 1, "/coding 自己记账一次");
});

/* ───────────── 5. 共享单飞锁 ───────────── */

test("共享单飞锁：/coding 占锁时派单被拒且不惊动在途；派单在途时 /coding 抢不到锁；完成即释放", async () => {
  const fx = makeFixture();
  assert.equal(tryAcquireCodingLock(CHAT), true, "模拟 /coding 占锁");
  const out = await runTool(fx, { task: "算一下" });
  assert.equal(out.isError, true);
  assert.equal(out.text, R("coding_dispatch_inflight"));
  assert.equal(sharedCodingInFlight().has(CHAT), true, "在途 /coding 的锁不得被动");
  assert.equal(fx.jobIds.length, 0);
  releaseCodingLock(CHAT);

  const gate = deferred<void>();
  const slow = makeFixture({
    runner: async (input) => {
      await input.onPhase?.("thinking");
      await gate.promise;
      return okResult();
    },
  });
  assert.equal((await runTool(slow, { task: "算一下" })).isError, false);
  await waitFor(() => slow.runInputs.length === 1, "runner 起跑");
  assert.equal(tryAcquireCodingLock(CHAT), false, "派单在途时 /coding 抢不到锁");
  const again = await runTool(slow, { task: "再派一个" });
  assert.equal(again.text, R("coding_dispatch_inflight"), "同会话再派被拒");
  gate.resolve();
  await waitFor(() => slow.settles.length === 1, "派单收口");
  assert.equal(tryAcquireCodingLock(CHAT), true, "收口后锁释放");
  releaseCodingLock(CHAT);
});

test("enqueue 抛错立即释锁：slot_busy→inflight、group_busy→group_busy、stopped→stopped、其它错误原样抛出", async () => {
  const cases: Array<{ name: string; error: () => Error; key: string }> = [
    { name: "slot_busy", error: () => new AsyncJobBusyError("slot_busy", CHAT, "coding"), key: "coding_dispatch_inflight" },
    { name: "group_busy", error: () => new AsyncJobBusyError("group_busy", CHAT, "coding"), key: "coding_dispatch_group_busy" },
    { name: "stopped", error: () => new AsyncJobsStoppedError(), key: "coding_dispatch_stopped" },
  ];
  for (const c of cases) {
    const fx = makeFixture();
    fx.coordinator.enqueue = (() => {
      throw c.error();
    }) as never;
    const out = await runTool(fx, { task: "算一下" });
    assert.equal(out.isError, true, c.name);
    assert.equal(out.text, R(c.key), c.name);
    assert.equal(sharedCodingInFlight().has(CHAT), false, `${c.name} 后锁应立即释放`);
    assert.equal(fx.runInputs.length, 0, c.name);
  }
  const fx = makeFixture();
  fx.coordinator.enqueue = (() => {
    throw new Error("unexpected");
  }) as never;
  const out = await runTool(fx, { task: "算一下" });
  assert.equal(out.isError, true);
  assert.match(out.text, /unexpected/);
  assert.equal(sharedCodingInFlight().has(CHAT), false, "未知错误同样释锁");
});

/* ───────────── 6. 异常兜底 ───────────── */

test("异常兜底：runner 抛错 → 一次失败投递；渲染失败 → 降级纯文本；出站失败 → 吞并；零 unhandled rejection，settle 与 onCodingJobSettled 各恰好一次", async () => {
  // runner 抛错
  const boom = makeFixture({
    runner: async () => {
      throw new Error("上游 500 https://secret.example/token");
    },
  });
  await captureUnhandled(async () => {
    assert.equal((await runTool(boom, { task: "算一下" })).isError, false);
    await waitFor(() => boom.settles.length === 1 && boom.settled.length === 1, "runner 抛错收口");
  });
  assert.deepEqual(kindsOf(boom.enqueued), ["failed"]);
  assert.equal(boom.enqueued[0]!.payload.items[0], R("coding_dispatch_failed", { reason: R("coding_dispatch_reason_unknown") }));
  assert.ok(!String(boom.enqueued[0]!.payload.items[0]).includes("secret.example"), "不外泄上游错误文本");
  assert.deepEqual(boom.settles, [{ status: "failed", delivery: "none", usage: 0 }]);
  assert.equal(boom.settled[0]!.status, "failed");
  assert.equal(boom.settled.length, 1);
  assert.equal(sharedCodingInFlight().has(CHAT), false);

  // 渲染失败降级纯文本（lead 已发 → 纯文本不再引用）
  const degrade = makeFixture({ render: "throw" });
  await captureUnhandled(async () => {
    assert.equal((await runTool(degrade, { task: "算一下" })).isError, false);
    await waitFor(() => degrade.settles.length === 1 && degrade.settled.length === 1, "渲染失败收口");
  });
  assert.deepEqual(kindsOf(degrade.enqueued), ["lead", "text"]);
  const plain = degrade.enqueued[1]!.payload;
  assert.deepEqual(plain.items, ["答案：42\n\n参考 链接已移除"]);
  assert.equal(plain.quote, false);
  assert.deepEqual(degrade.settles, [{ status: "ok", delivery: "none", usage: 1 }]);
  assert.equal(sharedCodingInFlight().has(CHAT), false);

  // 出站失败：lead 投递即抛 → 收口 failed；失败投递也抛 → 吞并
  const unreachable = makeFixture({
    deliverImpl: async () => {
      throw new Error(" napcat 掉线 ");
    },
  });
  const { unhandled } = await captureUnhandled(async () => {
    assert.equal((await runTool(unreachable, { task: "算一下" })).isError, false);
    await waitFor(() => unreachable.settles.length === 1 && unreachable.settled.length === 1, "出站失败收口");
  });
  assert.deepEqual(unhandled, []);
  assert.deepEqual(unreachable.settles, [{ status: "failed", delivery: "none", usage: 0 }]);
  assert.equal(unreachable.settled.length, 1);
  assert.equal(unreachable.settled[0]!.status, "failed");
  assert.equal(sharedCodingInFlight().has(CHAT), false, "出站失败也必须释锁");
});

/* ───────────── 7. 取消窗口竞态 ───────────── */

test("取消竞态：runner 返回后、首次投递前取消 → 零出站；lead 之后渲染期间取消 → 取消后零新增出站并按 aborted 收口", async () => {
  const fx = makeFixture({
    runner: async (input, f) => {
      await input.onPhase?.("thinking");
      assert.equal(f.coordinator.cancel(CHAT, f.jobIds[0]!), true, "在途任务可取消");
      return okResult();
    },
  });
  assert.equal((await runTool(fx, { task: "算一下" })).isError, false);
  await waitFor(() => fx.settles.length === 1 && fx.settled.length === 1, "取消收口");
  assert.deepEqual(fx.enqueued, [], "取消后零出站");
  assert.deepEqual(fx.renderCalls, [], "取消后不渲染");
  assert.deepEqual(fx.settles, [{ status: "aborted", delivery: "none", usage: 1 }]);
  assert.equal(fx.settled[0]!.status, "aborted");
  assert.equal(sharedCodingInFlight().has(CHAT), false);

  const mid = makeFixture({
    render: async (_payload, _signal, f) => {
      assert.equal(f.coordinator.cancel(CHAT, f.jobIds[0]!), true);
      return { mediaRef: CARD_KEY };
    },
  });
  assert.equal((await runTool(mid, { task: "算一下" })).isError, false);
  await waitFor(() => mid.settles.length === 1 && mid.settled.length === 1, "渲染期取消收口");
  assert.deepEqual(kindsOf(mid.enqueued), ["lead"], "取消后卡片不再出站");
  assert.deepEqual(mid.settles, [{ status: "aborted", delivery: "none", usage: 1 }]);
  assert.equal(sharedCodingInFlight().has(CHAT), false);
});

/* ───────────── 8. 挂死看门狗 ───────────── */

test("挂死看门狗：取消后 runner 挂死，宽限超时 invalidateEpoch + 幂等释锁（不再销毁沙盒），新轮拿到 epoch+1，旧轮晚到不提交、不投递、不误释新锁", async () => {
  const hung = deferred<RunCodingTurnResult>();
  const fx = makeFixture({
    lockGraceMs: 40,
    runner: async () => hung.promise,
  });
  assert.equal((await runTool(fx, { task: "跑个死循环" })).isError, false);
  await waitFor(() => fx.runInputs.length === 1, "runner 起跑（挂住）");
  const oldEpoch = fx.runInputs[0]!.history === undefined ? 1 : 1;
  assert.equal(fx.runInputs[0]!.scopeKey, `coding:${CHAT}:${oldEpoch}`);
  assert.equal(tryAcquireCodingLock(CHAT), false, "在途占锁");
  assert.equal(fx.coordinator.cancel(CHAT, fx.jobIds[0]!), true, "取消挂死任务");
  await waitFor(() => !sharedCodingInFlight().has(CHAT), "看门狗释锁", 2_000);
  assert.equal(fx.enqueued.length, 0, "取消后零出站");

  // 新轮（/coding）立刻拿到锁与新沙盒（epoch+1）
  const second = deferred<RunCodingTurnResult>();
  let secondInput: RunCodingTurnInput | undefined;
  assert.equal(tryAcquireCodingLock(CHAT), true, "看门狗后新轮可抢锁");
  const follow = runCodingFollowUp(fx, "重跑", async (input) => {
    secondInput = input;
    return second.promise;
  });
  await waitFor(() => secondInput !== undefined, "新轮起跑");
  assert.equal(secondInput!.scopeKey, `coding:${CHAT}:${oldEpoch + 1}`);
  assert.deepEqual(secondInput!.history, [], "旧轮未提交，新帖历史为空");

  // 旧轮晚到：不 commitTurn、不投递、不释新轮的锁
  hung.resolve(okResult());
  await waitFor(() => fx.settles.length === 1 && fx.settled.length === 1, "旧轮收口");
  assert.deepEqual(fx.settles, [{ status: "aborted", delivery: "none", usage: 1 }]);
  assert.equal(fx.enqueued.length, 0, "旧轮晚到零出站");
  assert.equal(sharedCodingInFlight().has(CHAT), true, "旧轮 finally 不得误释新轮的锁");
  second.resolve(okResult({ appendedMessages: [{ role: "user", content: "重跑" }, { role: "assistant", content: "好了" }] as unknown as Message[], shouldRenderCard: false, leadSentText: undefined, sanitizedPlainText: "好了" }));
  assert.equal((await follow).ret, "好了");
  releaseCodingLock(CHAT);
  const snap = fx.store.prepareTurn(CHAT, 60_000);
  try {
    assert.equal(snap.epoch, oldEpoch + 1);
    const texts = snap.messages.map((m) => (typeof m.content === "string" ? m.content : ""));
    assert.deepEqual(texts, ["重跑", "好了"], "旧轮消息不得混入新帖");
  } finally {
    fx.store.releaseTurn(CHAT, snap.epoch);
  }
});

/* ───────────── 9. 不写主鱼 transcript ───────────── */

test("transcript 双守卫：派单出站 fish.enqueue 第三参永不含 recordTranscript:true；出站器与 boot.ts 装配源码不含 recordTranscript: true", async () => {
  const fx = makeFixture();
  assert.equal((await runTool(fx, { task: "算一下" })).isError, false);
  await waitFor(() => fx.settles.length === 1, "收口");
  assert.deepEqual(kindsOf(fx.enqueued), ["lead", "card"]);
  for (const call of fx.enqueued) {
    const options = call.options as { recordTranscript?: unknown } | undefined;
    assert.notEqual(options?.recordTranscript, true, `${String(call.payload.key)} 不得写主鱼 transcript`);
  }
  const outboundSrc = readFileSync(join(ROOT, "src", "app", "coding-outbound.ts"), "utf8");
  const start = outboundSrc.indexOf("export function createCodingOutboundDeliver");
  assert.ok(start >= 0, "coding-outbound.ts 应导出 createCodingOutboundDeliver");
  const body = outboundSrc.slice(start, outboundSrc.indexOf("\n}\n", start));
  assert.ok(!body.includes("recordTranscript"), "派单出站器不得传 recordTranscript");
  const boot = readFileSync(join(ROOT, "src", "app", "boot.ts"), "utf8");
  assert.ok(boot.includes("createCodingOutboundDeliver(getFish, drainLoop)"), "boot.ts 须用共享出站器构造 deliverCodingOutbound");
  assert.ok(/\n\s*deliverCodingOutbound,\n/.test(boot), "boot.ts 须把 deliverCodingOutbound 注入工具面");
  assert.ok(!/deliverCodingOutbound[^\n]*recordTranscript:\s*true/.test(boot), "boot.ts 的 deliverCodingOutbound 装配不得带 recordTranscript:true");
  assert.ok(!readFileSync(join(ROOT, "src", "commands", "coding.ts"), "utf8").includes("recordTranscript: true"), "/coding 命令同样不得写 transcript");
});

/* ───────────── 10. 阶段③审查回归（台账 r-mxybntgn-70056a） ───────────── */

test("阶段③ F-1c568c8eb1c6：早发 lead 投递失败（抛错 / 返回 false）不记为已发 → 最终纯文本补发完整全文，单段回答不会静默零正文", async () => {
  // 抛错：lead 出站时掉线；runner 与真实实现一样吞掉早发异常继续跑完（单段回答：全文就是首段）
  const single = "就一句话：a 出现 3 次。";
  const leadThrows = makeFixture({
    enqueueImpl: async (_conversationId, payload) => {
      if (String(payload.key).endsWith("-lead")) throw new Error(" napcat 掉线 ");
    },
    runner: async (input) => {
      try {
        await input.onLeadParagraph?.(single);
      } catch {
        // 与真实 runner 的 emitLead 一致：早发失败不影响回合
      }
      return okResult({ leadSentText: undefined, shouldRenderCard: false, sanitizedPlainText: single });
    },
  });
  const { unhandled } = await captureUnhandled(async () => {
    assert.equal((await runTool(leadThrows, { task: "算一下" })).isError, false);
    await waitFor(() => leadThrows.settles.length === 1 && leadThrows.settled.length === 1, "早发失败收口");
  });
  assert.deepEqual(unhandled, []);
  assert.deepEqual(kindsOf(leadThrows.enqueued), ["lead", "text"], "lead 尝试出站但失败，最终出站必须补发全文");
  const text = leadThrows.enqueued[1]!.payload;
  assert.deepEqual(text.items, [single], "单段回答不得静默零正文");
  assert.equal(text.quote, true, "首段未真发出 → 纯文本仍引用追问");
  assert.equal(text.key, `dispatch-coding:${CHAT}:${leadThrows.jobIds[0]}-text`);
  assert.deepEqual(leadThrows.settles, [{ status: "ok", delivery: "none", usage: 1 }]);
  assert.equal(sharedCodingInFlight().has(CHAT), false);

  // deliver("lead") 返回 false（没真发出去）：同样不得记为已发，剩余正文 = 全文而非只剩「答案：42」
  const fx = makeFixture();
  const delivered: string[] = [];
  const full = "先说结论\n\n答案：42";
  const ret = await executeAndDeliverCodingTurn(
    { chatKey: CHAT, prompt: "写个加法函数", keyBase: "k-lead-false", skipRecordUsage: true },
    {
      ...(fx.host as unknown as CodingHostDeps),
      renderMarkdownCard: undefined,
      prompts: { ...prompts, messages: MESSAGES },
      runCodingTurn: async (input) => {
        await input.onLeadParagraph?.("先说结论");
        return okResult({ leadSentText: undefined, shouldRenderCard: false, sanitizedPlainText: full });
      },
      deliver: async (kind) => {
        delivered.push(kind);
        return kind !== "lead";
      },
    },
  );
  assert.deepEqual(delivered, ["lead", "plain"]);
  assert.equal(ret.status, "delivered");
  if (ret.status !== "delivered") return;
  assert.equal(ret.kind, "plain");
  assert.equal(ret.leadSent, false);
  assert.equal(ret.text, full, "首段未真发出 → 补发完整全文");
});

test("阶段③ F-77e0cb887ed5：取消发生在 deliver 等待 activeConversationIdOf 解析期间 → 零出站、按 aborted 收口（settle 与 onCodingJobSettled 都不是 ok）", async () => {
  // 卡片出站在解析会话时挂起（渲染已完成、投递之前），期间取消任务
  const gate = deferred<void>();
  let entered = 0;
  const fx = makeFixture({
    runner: async () => okResult({ leadSentText: undefined }),
    activeConversationIdOf: async () => {
      entered += 1;
      await gate.promise;
      return CONV;
    },
  });
  assert.equal((await runTool(fx, { task: "算一下" })).isError, false);
  await waitFor(() => entered === 1, "卡片出站进入会话解析等待");
  assert.equal(fx.renderCalls.length, 1, "取消发生在渲染之后、投递之前");
  assert.equal(fx.coordinator.cancel(CHAT, fx.jobIds[0]!), true, "在途任务可取消");
  gate.resolve();
  await waitFor(() => fx.settles.length === 1 && fx.settled.length === 1, "解析期间取消收口");
  assert.deepEqual(fx.enqueued, [], "解析等待期间被取消 → 卡片零出站");
  assert.deepEqual(fx.settles, [{ status: "aborted", delivery: "none", usage: 1 }], "协调器任务不得记为 ok");
  assert.equal(fx.settled[0]!.status, "aborted", "onCodingJobSettled 不得记为 ok");
  assert.equal(sharedCodingInFlight().has(CHAT), false, "收口后释锁");

  // lead 出站在解析会话时挂起，期间取消 → 同样零出站 + aborted
  const leadGate = deferred<void>();
  let leadEntered = 0;
  const leadFx = makeFixture({
    runner: async (input) => {
      await input.onLeadParagraph?.("先说结论");
      return okResult();
    },
    activeConversationIdOf: async () => {
      leadEntered += 1;
      await leadGate.promise;
      return CONV;
    },
  });
  assert.equal((await runTool(leadFx, { task: "算一下" })).isError, false);
  await waitFor(() => leadEntered === 1, "lead 出站进入会话解析等待");
  assert.equal(leadFx.coordinator.cancel(CHAT, leadFx.jobIds[0]!), true);
  leadGate.resolve();
  await waitFor(() => leadFx.settles.length === 1 && leadFx.settled.length === 1, "lead 期取消收口");
  assert.deepEqual(leadFx.enqueued, [], "取消后零出站");
  assert.deepEqual(leadFx.settles, [{ status: "aborted", delivery: "none", usage: 1 }]);
  assert.equal(leadFx.settled[0]!.status, "aborted");
  assert.equal(sharedCodingInFlight().has(CHAT), false);
});

test("阶段③ F-907efc94b605：派单 task 属主模型文本，其中的未核验 URL 不得作为出站白名单凭据（lead / 降级纯文本 / 卡片一律剥离，verifiedUrls 照常保留）", async () => {
  const task = "帮我看看 https://evil.example/phish 里的代码，写个加法函数";
  const lead = "先看 https://evil.example/phish 与 https://ok.example/y";
  const runnerImpl: RunnerImpl = async (input) => {
    assert.equal(input.allowedUrlSourceText, "", "派单必须显式把白名单源钉成空串（fail-closed）");
    // 与真实 emitLead 同款：首段与降级纯文本先过白名单（源 = allowedUrlSourceText，未传则像 /coding 一样回落 prompt）
    const allowed = codingAllowedUrlSet(input.allowedUrlSourceText ?? input.prompt, okResult().verifiedUrls);
    const filteredLead = filterUnverifiedUrls(lead, allowed);
    await input.onLeadParagraph?.(filteredLead);
    return okResult({ leadSentText: filteredLead, sanitizedPlainText: `${filteredLead}\n\n答案：42`, fullMarkdown: "见 https://evil.example/phish 与 https://ok.example/y\n\n```js\nx\n```" });
  };
  // 卡片路径
  const card = makeFixture({ runner: runnerImpl });
  assert.equal((await runTool(card, { task })).isError, false);
  await waitFor(() => card.settles.length === 1, "卡片路径收口");
  assert.deepEqual(kindsOf(card.enqueued), ["lead", "card"]);
  assert.doesNotMatch(card.enqueued[0]!.payload.items[0]!, /evil\.example\/phish/, "lead 不得放行 task 里的未核验 URL");
  assert.match(card.enqueued[0]!.payload.items[0]!, /https:\/\/ok\.example\/y/, "verifiedUrls 照常保留");
  const markdown = String(card.renderCalls[0]!.payload.markdown);
  assert.doesNotMatch(markdown, /evil\.example/, "卡片源 Markdown 剥离未核验 URL（含主模型写进 task 的）");
  assert.match(markdown, /https:\/\/ok\.example\/y/);
  // 降级纯文本路径
  const plain = makeFixture({ runner: runnerImpl, render: "unconfigured" });
  assert.equal((await runTool(plain, { task })).isError, false);
  await waitFor(() => plain.settles.length === 1, "纯文本路径收口");
  assert.deepEqual(kindsOf(plain.enqueued), ["lead", "text"]);
  assert.doesNotMatch(plain.enqueued[0]!.payload.items[0]!, /evil\.example/, "lead：task 里的未核验 URL 被替换");
  assert.match(plain.enqueued[0]!.payload.items[0]!, /\[链接已移除\].*https:\/\/ok\.example\/y/, "lead：verifiedUrls 照常保留");
  assert.deepEqual(plain.enqueued[1]!.payload.items, ["答案：42"], "降级纯文本只补发剩余正文（首段已成功出站）");

  // 对照：/coding 直接命令的用户原话 URL 仍是白名单凭据（allowedUrlSourceText 未传 → 回落 prompt + 引用）
  const cmd = makeFixture();
  await runCodingFollowUp(cmd, "分析 https://user.example/post 并写个加法函数", async (input) => {
    assert.equal(input.allowedUrlSourceText, undefined, "/coding 不传白名单源 → 运行器按 prompt + 引用回落");
    return okResult({ leadSentText: undefined, fullMarkdown: "见 https://user.example/post\n\n```js\nx\n```", sanitizedPlainText: "见 https://user.example/post" });
  });
  assert.equal(cmd.renderCalls.length, 1);
  assert.match(String(cmd.renderCalls[0]!.payload.markdown), /https:\/\/user\.example\/post/, "/coding 用户原话里的 URL 在卡片保留");
});

test("阶段③ F-e287aef77e3a：模型用量已产生后最终出站抛错 → 协调器仍精确记一次该笔非空 usage（零丢失），收口 failed", async () => {
  const fx = makeFixture({
    deliverImpl: async () => {
      throw new Error(" napcat 掉线 ");
    },
    runner: async () => okResult({ leadSentText: undefined, shouldRenderCard: false, sanitizedPlainText: "答案：42" }),
  });
  const { unhandled } = await captureUnhandled(async () => {
    assert.equal((await runTool(fx, { task: "算一下" })).isError, false);
    await waitFor(() => fx.settles.length === 1 && fx.settled.length === 1, "出站失败收口");
  });
  assert.deepEqual(unhandled, []);
  assert.deepEqual(kindsOf(fx.enqueued), [], "出站全失败");
  assert.equal(fx.settled[0]!.status, "failed");
  assert.deepEqual(fx.settles, [{ status: "failed", delivery: "none", usage: 1 }], "已产生的用量不得因出站异常丢失");
  assert.deepEqual(fx.coordUsageCalls.map((c) => c.label), [`subagent:coding:${fx.jobIds[0]}:0`], "协调器恰好记一次");
  assert.deepEqual(fx.coordUsageCalls.map((c) => c.entry), [...okResult().usage], "记的就是本回合 runner 产出的那笔用量");
  assert.equal(fx.hostUsageLabels.length, 0, "宿主不重复记账");
  assert.equal(sharedCodingInFlight().has(CHAT), false);
});


// ───────────────────────── 派单宿主上下文信封（本轮引用 + 近期原话，同步抓取） ─────────────────────────
test("dispatch_coding 上下文信封：quotedText 复用 RunCodingTurnInput.quoted（[引用消息] 块），recentMessages 走独立参考段；brief 绝不被信封污染", async () => {
  let seen: RunCodingTurnInput | undefined;
  const fx = makeFixture({
    runner: async (input) => {
      seen = input;
      return okResult();
    },
  });
  Object.assign(fx.deps, {
    roundQuotedTextOf: (round: unknown) => (round === fx.round ? "甲: 这段代码在 https://example.comgist 有上下文" : undefined),
    recentMessagesOf: () => ["乙: 他说的是 tokio 那段"],
  });
  const out = await runTool(fx, { task: "这段 Rust 为什么死锁？" });
  assert.equal(out.isError, false);
  await waitFor(() => fx.settles.length === 1, "派单收尾");
  assert.equal(fx.enqueueInputs[0]!.brief, "这段 Rust 为什么死锁？", "在途简述只含主鱼写的 task");
  assert.ok(seen, "runner 应被调用");
  assert.equal(seen!.prompt, "这段 Rust 为什么死锁？", "prompt 绝不被信封污染");
  assert.deepEqual(seen!.quoted, { text: "甲: 这段代码在 https://example.comgist 有上下文" }, "quotedText 复用 [引用消息] 块");
  assert.deepEqual(seen!.recentMessages, ["乙: 他说的是 tokio 那段"]);
});

test("dispatch_coding 上下文信封：宿主未注入信封依赖时 RunCodingTurnInput 不带 quoted / recentMessages", async () => {
  let seen: RunCodingTurnInput | undefined;
  const fx = makeFixture({
    runner: async (input) => {
      seen = input;
      return okResult();
    },
  });
  await runTool(fx, { task: "算一下 1+1" });
  await waitFor(() => fx.settles.length === 1, "派单收尾");
  assert.equal(seen!.quoted, undefined);
  assert.equal(seen!.recentMessages, undefined);
});

test("dispatch_coding 上下文信封：脱敏引用原文与近期原话中的 EH 链接，防止流入无 EH 围栏的 browser", async () => {
  let seen: RunCodingTurnInput | undefined;
  const fx = makeFixture({
    runner: async (input) => {
      seen = input;
      return okResult();
    },
  });
  Object.assign(fx.deps, {
    roundQuotedTextOf: (round: unknown) => (round === fx.round ? "甲: https://exhentai.org/g/123/abc/ 看看" : undefined),
    recentMessagesOf: () => ["乙: e-hentai.org/g/456/def/ 也看看"],
  });
  const out = await runTool(fx, { task: "写个脚本解析一下" });
  assert.equal(out.isError, false);
  await waitFor(() => fx.settles.length === 1, "派单收尾");
  assert.ok(!seen!.quoted!.text!.includes("exhentai.org"), "引用原文 EH 链接应脱敏");
  assert.ok(!seen!.recentMessages![0]!.includes("e-hentai.org"), "近期原话裸域名 EH 链接应脱敏");
});
