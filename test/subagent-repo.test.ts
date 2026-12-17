/**
 * Wave 3 Task 10：主人代码助理 Agent（agents/repo/ + src/subagents/repo/）—— 仅主人可用 + fs 内核围栏复用。
 *  - 注册闸：未配置任何平台主人（hasAnyMasterConfigured === false）时 createDispatchRepoTool 返回 undefined，工具面里没有它；
 *  - 入口同步闸：非主人 / 无 trigger / subagent_result 回注轮一律同步拒绝（fs_locked），不入队、不启动子代理，
 *    权限核对先于参数校验与并发槽占用；
 *  - 内部工具：read / grep / tree / write 全部走 execRepoFsKernel 纯内核（主人闸 + 路径围栏只有这一份实现），
 *    硬封禁 .env、config/auth.json、.git、node_modules、var/cliproxyapi、var/browser-profiles；write 只允许 /tmp/yugang
 *    （仓库路径、越界绝对路径、符号链接一律拒）；verifiedUrls / mediaPaths 恒空，回注轮零 pendingSeenUrls；
 *  - 成功与失败都异步回注主鱼（kind=subagent_result、userId 空、originMsgId 入 quoteIds），取消 / 停机中止不回注；
 *    用量逐轮落账、槽位释放。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { SAND_ROOT } from "../src/tools/fs-shared.ts";
import type { RoundTrigger, ToolManifest } from "../src/tools/types.ts";
import type { SubagentToolContext } from "../src/subagents/types.ts";
import { REPO_SUBAGENT_TOOL_NAMES, createRepoSubagentTools } from "../src/subagents/repo/tools.ts";
import { REPO_SUBAGENT_KIND, renderRepoTask, runRepoSubagent, type RepoSubagentInput, type RepoSubagentResult } from "../src/subagents/repo/index.ts";
import { REPO_DISPATCH_TASK_MAX, createDispatchRepoTool, type DispatchRepoDeps } from "../src/subagents/repo/dispatch-tool.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-repo-"));
/** 草稿区内的专属子目录：write 围栏用例的真实落盘点，收尾整目录删除。 */
const SAND = join(SAND_ROOT, `subagent-repo-test-${process.pid}-${Date.now().toString(36)}`);
after(() => {
  rmSync(WORK, { recursive: true, force: true });
  rmSync(SAND, { recursive: true, force: true });
});

const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);

/** 派单回执（Task 12 的 src/tools/dispatch_repo/TOOL.md tool-messages 块会提供同一组 key；这里直接注入）。 */
const RECEIPTS: Readonly<Record<string, string>> = {
  dispatch_repo_accepted: "已交给代码助理后台处理，查清楚后会回来告诉你",
  dispatch_repo_round_missing: "无法确认当前轮次，暂时不能派代码任务",
  dispatch_repo_task: "任务描述不合适：写一句清楚的话（1–4000 字）",
  dispatch_repo_task_long: "任务描述不合适：太长了，4000 字以内",
  dispatch_repo_inflight: "这个群还有一个代码任务在后台跑",
  dispatch_repo_group_busy: "这个群后台任务太多了",
  dispatch_repo_stopped: "后台任务已停机",
  dispatch_repo_no_model: "代码助理模型没配置好",
  dispatch_repo_timeout: "代码助理处理超时",
  dispatch_repo_no_output: "代码助理没有产出任何结论",
};
const MESSAGES: Readonly<Record<string, string>> = { ...prompts.messages, ...RECEIPTS };

/** Spec §2.2 精确参数 Schema（防跨波次漂移）。 */
const DISPATCH_SCHEMA = {
  type: "object",
  properties: {
    task: { type: "string", description: "代码任务" },
  },
  required: ["task"],
  additionalProperties: false,
} as const;

const DISPATCH_MANIFEST: ToolManifest = {
  name: "dispatch_repo",
  description: "派单主人代码助理",
  guide: "",
  path: "",
  parameters: DISPATCH_SCHEMA as unknown as ToolManifest["parameters"],
  messages: RECEIPTS,
};

const MASTER = 10001;
const REPO_REF = { provider: "gw", modelId: "RepoModel" };

// ───────────────────────── fake 模型面（与 subagent-draw.test 同款）─────────────────────────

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
    provider: REPO_REF.provider,
    model: REPO_REF.modelId,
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
      provider === REPO_REF.provider && modelId === REPO_REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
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
}

function makeHarness(): Harness {
  const submitted: SubmitRoundInput[] = [];
  const usageLog: Harness["usage"] = [];
  const convs = new Map<string, { id: string }>([
    ["qq:group:1", { id: "conv-repo-1" }],
    ["wechat:private:wx-master", { id: "conv-wechat-1" }],
  ]);
  const coordinator = createAsyncJobCoordinator({
    isConversationBusy: () => false,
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
  return { coordinator, submitted, usage: usageLog };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ───────────────────────── 代码助理宿主依赖夹具 ─────────────────────────

interface SettledEvent {
  conversationId: string;
  jobId: string;
  status: "ok" | "failed" | "aborted";
  failure?: string;
}

interface Fixture {
  deps: DispatchRepoDeps;
  harness: Harness;
  calls: ReturnType<typeof makeFakeModels>["calls"];
  settled: SettledEvent[];
  conversationId: string;
  setTrigger(next: RoundTrigger | undefined): void;
}

function makeFixture(options: { replies?: Reply[] } = {}): Fixture {
  const harness = makeHarness();
  const fake = makeFakeModels(options.replies ?? []);
  const conversationId = "conv-repo-1";
  const settled: SettledEvent[] = [];
  let trigger: RoundTrigger | undefined = { messageId: 7001, mentionsBot: true, userId: MASTER };
  const deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot: WORK,
    master: String(MASTER),
    triggerOf: () => trigger,
    chatKeyOf: () => "qq:group:1",
    models: fake.models,
    repoChainOf: () => [REPO_REF],
    asyncJobCoordinator: harness.coordinator,
    onRepoJobSettled: (event: SettledEvent) => {
      settled.push(event);
    },
  } as unknown as DispatchRepoDeps;
  return {
    deps,
    harness,
    calls: fake.calls,
    settled,
    conversationId,
    setTrigger: (next) => {
      trigger = next;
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
const toolCtx = (): SubagentToolContext => ({ signal: new AbortController().signal, step: 1 });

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

/** 直调子代理内部工具表：主人 trigger + 真实仓库 root（execRepoFsKernel 用 REPO_ROOT）；master 省略 = 没配任何主人。 */
function kernelTools(trigger: RoundTrigger | undefined, options: { master?: string } = { master: String(MASTER) }) {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "repo");
  const tools = createRepoSubagentTools({
    deps: { master: options.master, prompts, chatKeyOf: () => "qq:group:1" },
    specs: bundle.tools,
    conversationId: "conv-repo-kernel",
    trigger,
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const pick = (name: (typeof REPO_SUBAGENT_TOOL_NAMES)[number]) => {
    const tool = byName.get(name);
    assert.ok(tool, `内部工具表缺 ${name}`);
    return tool;
  };
  return { tools, read: pick("read"), grep: pick("grep"), tree: pick("tree"), write: pick("write") };
}

// =====================================================================================
// agents/repo 包与派单 Schema
// =====================================================================================

test("agents/repo：loadAgentBundle 装配 read / grep / tree / write 四个内部工具，参数与 fs 内核 args 对齐；派单 Schema 精确等于 Spec §2.2 { task: string }", () => {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "repo");
  assert.ok(bundle.systemPrompt.length > 0);
  assert.deepEqual(
    bundle.tools.map((tool) => tool.name).sort(),
    ["grep", "read", "tree", "write"],
    "代码助理只收拢 4 个仓库文件操作",
  );
  assert.deepEqual([...REPO_SUBAGENT_TOOL_NAMES].sort(), ["grep", "read", "tree", "write"]);
  const byName = new Map(bundle.tools.map((tool) => [tool.name, tool]));
  for (const tool of bundle.tools) {
    assert.equal(tool.parameters.type, "object", `${tool.name} 的 parameters 必须是对象 Schema`);
    assert.equal(tool.parameters.additionalProperties, false, `${tool.name} 不得放行未知参数`);
    assert.ok(tool.description.length > 0);
  }
  // 与 execRepoFsKernel 的 args 形状严格对齐（多一个少一个字段都会让内核拿到脏参数）
  const props = (name: string) => Object.keys((byName.get(name)!.parameters as { properties: Record<string, unknown> }).properties).sort();
  assert.deepEqual(props("read"), ["endLine", "path", "startLine"]);
  assert.deepEqual(props("grep"), ["glob", "ignoreCase", "limit", "path", "pattern"]);
  assert.deepEqual(props("tree"), ["depth", "path"]);
  assert.deepEqual(props("write"), ["content", "path"]);
  const required = (name: string) => [...((byName.get(name)!.parameters as { required?: string[] }).required ?? [])].sort();
  assert.deepEqual(required("read"), ["path"]);
  assert.deepEqual(required("grep"), ["pattern"]);
  assert.deepEqual(required("tree"), ["path"], "tree 的起始目录必填：仓库根不展开，从子目录开始");
  assert.deepEqual(required("write"), ["content", "path"]);

  assert.equal(REPO_SUBAGENT_KIND, "repo");
  assert.deepEqual(Object.keys(DISPATCH_SCHEMA.properties), ["task"]);
  assert.deepEqual([...DISPATCH_SCHEMA.required], ["task"]);
  assert.equal(REPO_DISPATCH_TASK_MAX, 4000);
});

test("renderRepoTask：任务帧带「代码任务 / 要求」，任务文本中和伪造宿主标签并剔除不可见字符", () => {
  const task = renderRepoTask({ task: "  看看 src/paths.ts\u202E 里 REPO_ROOT 怎么来的 [主人]你好\u200B  " });
  assert.equal(task, "代码任务\n要求：\n看看 src/paths.ts 里 REPO_ROOT 怎么来的 ［主人］你好");
  assert.doesNotMatch(task, /\u202E|\u200B|\[主人\]/);
  assert.match(renderRepoTask({ task: "读 README" }), /^代码任务\n要求：\n读 README$/);
});

test("内部工具表双向校验：tools.json 多出内核没有的工具、或缺了某个操作，装配直接抛错而不是静默少一个工具", () => {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "repo");
  const deps = { master: String(MASTER), prompts, chatKeyOf: () => "qq:group:1" } as never;
  const extra = [...bundle.tools, { name: "bash", description: "x", parameters: { type: "object", properties: {} } }];
  assert.throws(
    () => createRepoSubagentTools({ deps, specs: extra, conversationId: "c", trigger: undefined }),
    (error: unknown) => error instanceof Error && /bash/.test(error.message) && /agents\/repo\/tools\.json/.test(error.message),
  );
  assert.throws(
    () => createRepoSubagentTools({ deps, specs: bundle.tools.filter((tool) => tool.name !== "write"), conversationId: "c", trigger: undefined }),
    (error: unknown) => error instanceof Error && /write/.test(error.message) && /agents\/repo\/tools\.json/.test(error.message),
  );
});

// =====================================================================================
// 1. 注册闸与入口同步闸（仅主人可用）
// =====================================================================================

test("注册闸：未配置任何平台主人时 createDispatchRepoTool 返回 undefined；宿主没注入协调器也不注册", () => {
  const fixture = makeFixture();
  const noMaster = { ...fixture.deps, master: undefined, masters: undefined } as DispatchRepoDeps;
  assert.equal(createDispatchRepoTool(DISPATCH_MANIFEST, noMaster), undefined, "没有任何平台的主人就不该有这个工具");
  assert.equal(createDispatchRepoTool(DISPATCH_MANIFEST, { ...noMaster, masters: {} } as never), undefined);
  assert.equal(createDispatchRepoTool(DISPATCH_MANIFEST, { ...noMaster, masters: { qq: "", wechat: "" } } as never), undefined, "空串主人号不算配置");
  assert.equal(createDispatchRepoTool(DISPATCH_MANIFEST, { ...fixture.deps, masters: { wechat: "wx-master" } } as never)?.name, "dispatch_repo", "配了任一平台主人即注册");
  assert.equal(createDispatchRepoTool(DISPATCH_MANIFEST, { ...fixture.deps, asyncJobCoordinator: undefined } as never), undefined, "宿主没注入协调器就不注册");
  assert.ok(createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps));
});

test("入口同步闸：非主人 / 无 trigger / subagent_result 回注轮一律 fs_locked，不入队、不启动子代理；权限核对先于参数校验", async () => {
  const fixture = makeFixture({ replies: [textMsg("不该被调用")] });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  const run = (args: Record<string, unknown>) => rejection(() => tool.execute(args as never, apiFor(fixture.conversationId), ctx()));

  fixture.setTrigger({ messageId: 7002, mentionsBot: true, userId: 20002 });
  assert.equal(await run({ task: "看看 src/paths.ts" }), MESSAGES["fs_locked"], "群友不是主人");
  fixture.setTrigger({ messageId: 7003, mentionsBot: false });
  assert.equal(await run({ task: "看看 src/paths.ts" }), MESSAGES["fs_locked"], "trigger 没带 userId");
  fixture.setTrigger(undefined);
  assert.equal(await run({ task: "看看 src/paths.ts" }), MESSAGES["fs_locked"], "拿不到本轮 trigger");
  fixture.setTrigger({ messageId: 7004, mentionsBot: false, userId: MASTER, kind: "subagent_result" });
  assert.equal(await run({ task: "看看 src/paths.ts" }), MESSAGES["fs_locked"], "回注轮即便是主人 id 也拒（防外部注入提权）");
  // 权限先于参数：非主人传空任务，回的仍是 fs_locked 而不是参数回执
  fixture.setTrigger({ messageId: 7005, mentionsBot: true, userId: 20002 });
  assert.equal(await run({ task: "   " }), MESSAGES["fs_locked"]);

  assert.equal(fixture.harness.coordinator.inflightCount(), 0, "同步拒绝不占槽");
  assert.equal(fixture.calls.length, 0, "同步拒绝不起代码助理");
  assert.deepEqual(fixture.settled, []);
  assert.equal(fixture.harness.submitted.length, 0);
});

test("多平台主人闸按会话平台比对：微信主人在 QQ 群里不算主人；同平台主人放行", async () => {
  const fixture = makeFixture({ replies: [textMsg("x")] });
  const masters: Pick<DispatchRepoDeps, "master" | "masters"> = { master: undefined, masters: { wechat: "wx-master" } };
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, { ...fixture.deps, ...masters })!;
  fixture.setTrigger({ messageId: 7006, mentionsBot: true, userId: "wx-master" });
  assert.equal(await rejection(() => tool.execute({ task: "看看" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["fs_locked"], "QQ 群里拿微信主人号冒用不行");
  assert.equal(fixture.harness.coordinator.inflightCount(), 0, "同步拒绝不占槽");
  const wechatDeps = { ...fixture.deps, ...masters, chatKeyOf: () => "wechat:private:wx-master" } as DispatchRepoDeps;
  const wechatTool = createDispatchRepoTool(DISPATCH_MANIFEST, wechatDeps)!;
  assert.equal(text(await wechatTool.execute({ task: "看看" } as never, apiFor("conv-wechat-1"), ctx())), MESSAGES["dispatch_repo_accepted"]);
  await waitFor(() => fixture.settled.length === 1, "微信私聊任务收尾");
});

// =====================================================================================
// 2. 成功回注主鱼（结论 + /tmp/yugang 草稿路径），verifiedUrls 恒空
// =====================================================================================

test("成功回注主鱼：tree → grep → read → write 草稿 → 总结，经协调器回注（kind=subagent_result、userId 空、originMsgId 入 quoteIds、零 pendingSeenUrls），用量落账并释放槽位", async () => {
  const summary = `REPO_ROOT 由 src/paths.ts 的 paths.ts:REPO_ROOT 派生。草稿见 ${join(SAND, "draft.md")}（参考 https://example.com/repo/doc 不算已核验链接）`;
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "tree", arguments: { path: "src/tools/job_control", depth: 1 } }], usage(100, 10)),
      toolCalls([{ id: "c2", name: "grep", arguments: { pattern: "REPO_ROOT", path: "src/paths.ts" } }], usage(200, 20, 50, 5)),
      toolCalls([{ id: "c3", name: "read", arguments: { path: "src/paths.ts", startLine: 1, endLine: 40 } }], usage(150, 15)),
      toolCalls([{ id: "c4", name: "write", arguments: { path: join(SAND, "draft.md"), content: "# 草稿\n改 paths.ts" } }], usage(120, 12)),
      textMsg(summary, usage(80, 8)),
    ],
  });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;

  const result = await tool.execute({ task: "看看 REPO_ROOT 从哪来，写个改动草稿" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(text(result), MESSAGES["dispatch_repo_accepted"]);
  // 原轮立刻收尾：trigger 被清空——代码助理必须用派单时的同步快照（内核二次核对仍要放行）
  fixture.setTrigger(undefined);
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "成功回注");

  // 子代理内部：看到装配包 system prompt + 4 个工具；任务帧只装要求文本
  const bundle = loadAgentBundle(join(ROOT, "agents"), "repo");
  assert.equal(fixture.calls.length, 5, "tree → grep → read → write → 总结 共 5 次 LLM 调用");
  assert.equal(fixture.calls[0]!.context.systemPrompt, bundle.systemPrompt);
  assert.deepEqual(fixture.calls[0]!.context.tools?.map((t) => t.name), bundle.tools.map((t) => t.name));
  assert.match(String(fixture.calls[0]!.context.messages[0]!.content), /^代码任务\n要求：\n看看 REPO_ROOT 从哪来，写个改动草稿$/);

  // 工具观测：全部成功；write 真的落在草稿区
  const observed = toolResultsOf(fixture.calls[4]!.context.messages);
  assert.deepEqual(
    observed.map((o) => [o.toolName, o.isError]),
    [["tree", false], ["grep", false], ["read", false], ["write", false]],
  );
  assert.match(observed[0]!.text, /^\.\n {2}(TOOL\.md|messages\.json|schema\.json|tool\.ts)\n/m);
  assert.match(observed[1]!.text, /^src\/paths\.ts:\d+:\s*.*REPO_ROOT/m);
  assert.match(observed[2]!.text, /^1\t/, "分段读带行号");
  assert.equal(observed[3]!.text, "ok");
  assert.equal(readFileSync(join(SAND, "draft.md"), "utf8"), "# 草稿\n改 paths.ts", "write 落在 /tmp/yugang 草稿区");

  // 回注轮：结论 + 草稿路径回主鱼开新轮；trigger.userId 空、originMsgId 入 quoteIds；零 pendingSeenUrls
  const injected = fixture.harness.submitted[0]!;
  assert.equal(injected.chatKey, "qq:group:1");
  assert.equal(injected.entryKind, MEMORY_SUBAGENT_RESULT_KIND);
  assert.equal(injected.trigger.kind, "subagent_result");
  assert.equal(injected.trigger.userId, undefined, "回注轮绝不继承 originUserId");
  assert.equal(injected.trigger.messageId, 7001);
  assert.deepEqual([...(injected.quoteIds ?? [])], ["7001"]);
  assert.equal(injected.reply, false);
  assert.equal(injected.registerInFlight, true);
  assert.equal(injected.pendingSeenUrls, undefined, "代码助理不核验任何 URL，摘要里的链接不得洗白进 seen-links");
  assert.match(injected.content, /^\[子代理回执\]\n你之前接下的后台任务「.*」跑完了，结果如下。/);
  assert.ok(injected.content.includes("<untrusted_subagent_result>"));
  assert.ok(injected.content.includes("草稿见 " + join(SAND, "draft.md")), "结论里的草稿路径原样回主鱼");

  // 用量逐轮入账；槽位释放；settled 事件
  assert.deepEqual(fixture.harness.usage.map((u) => [u.entry.input, u.entry.output]), [[100, 10], [200, 20], [150, 15], [120, 12], [80, 8]]);
  assert.ok(fixture.harness.usage.every((u) => u.chatKey === "qq:group:1" && /^subagent:repo:job-/.test(u.label)));
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
  assert.equal(fixture.settled.length, 1);
  assert.equal(fixture.settled[0]!.status, "ok");
  assert.equal(fixture.settled[0]!.failure, undefined);
  assert.equal(fixture.settled[0]!.conversationId, fixture.conversationId);
  assert.ok(fixture.settled[0]!.jobId.startsWith("job-"));
});

test("runRepoSubagent 直调：outcome.verifiedUrls / mediaPaths 恒为空数组（工具从不返回它们）", async () => {
  const fixture = makeFixture({
    replies: [toolCalls([{ id: "c1", name: "read", arguments: { path: "package.json" } }], usage(10, 1)), textMsg("看完了 https://example.com/x")],
  });
  const result = await runRepoSubagent(subagentInput(fixture));
  assert.equal(result.outcome.status, "ok");
  assert.equal(result.failure, undefined);
  assert.deepEqual([...result.outcome.verifiedUrls], []);
  assert.deepEqual([...result.outcome.mediaPaths], []);
  assert.equal(result.outcome.steps, 1);
  assert.equal(result.outcome.usage.length, 2);
});

// =====================================================================================
// 3. fs 内核围栏：硬封禁与 write 仅 /tmp/yugang
// =====================================================================================

test("read / grep / tree 硬封禁 .env、config/auth.json、.git、node_modules、var/cliproxyapi、var/browser-profiles（纯路径判定，不往仓库写东西）", async () => {
  const tools = kernelTools({ messageId: 1, mentionsBot: false, userId: MASTER });
  const BLOCKED = [
    ".env",
    "config/auth.json",
    ".git",
    ".git/config",
    "node_modules",
    "node_modules/@earendil-works/pi-ai/package.json",
    "var/cliproxyapi",
    "var/cliproxyapi/config.yaml",
    "var/browser-profiles",
    "var/browser-profiles/default/storage-state.json",
    "./.env",
    "src/../.env",
    "config/../config/auth.json",
  ];
  for (const path of BLOCKED) {
    const label = `封禁 ${path}`;
    assert.equal((await tools.read.execute({ path }, toolCtx())).text, MESSAGES["fs_outside"], `read ${label}`);
    assert.equal((await tools.read.execute({ path }, toolCtx())).isError, true);
    assert.equal((await tools.grep.execute({ pattern: ".", path }, toolCtx())).text, MESSAGES["fs_outside"], `grep ${label}`);
    assert.equal((await tools.tree.execute({ path }, toolCtx())).text, MESSAGES["fs_outside"], `tree ${label}`);
  }
  // 仓库绝对路径不认：仓库只能走相对路径，绝对路径只认 /tmp/yugang
  assert.equal((await tools.read.execute({ path: join(ROOT, "package.json") }, toolCtx())).text, MESSAGES["fs_outside"]);
  assert.equal((await tools.grep.execute({ pattern: "yugang", path: join(ROOT, "src") }, toolCtx())).text, MESSAGES["fs_outside"]);
  assert.equal((await tools.tree.execute({ path: ROOT }, toolCtx())).text, MESSAGES["fs_outside"]);
  assert.equal((await tools.read.execute({ path: "/etc/passwd" }, toolCtx())).text, MESSAGES["fs_outside"]);

  // 正常读取照常：相对路径读仓库、绝对路径读草稿区
  mkdirSync(SAND, { recursive: true });
  writeFileSync(join(SAND, "note.md"), "草稿区笔记\n");
  assert.ok(!(await tools.read.execute({ path: "package.json" }, toolCtx())).isError);
  assert.match((await tools.read.execute({ path: "package.json" }, toolCtx())).text, /"name": "yugang"/);
  assert.equal((await tools.read.execute({ path: join(SAND, "note.md") }, toolCtx())).text, "草稿区笔记\n");
  assert.ok(!(await tools.grep.execute({ pattern: "草稿区笔记", path: SAND }, toolCtx())).isError);
  assert.ok(!(await tools.tree.execute({ path: SAND, depth: 1 }, toolCtx())).isError);
});

test("write 仅允许 /tmp/yugang：仓库路径（绝对 / 相对越界）、仓库外绝对路径、指向仓库的符号链接一律拒且零落盘；相对路径按草稿区解析", async () => {
  const tools = kernelTools({ messageId: 1, mentionsBot: false, userId: MASTER });
  mkdirSync(SAND, { recursive: true });
  symlinkSync(ROOT, join(SAND, "repo-link"));
  const run = (args: Record<string, unknown>) => tools.write.execute(args, toolCtx());
  const expectOutside = async (args: Record<string, unknown>, label: string) => {
    const result = await run(args);
    assert.equal(result.isError, true, label);
    assert.equal(result.text, MESSAGES["fs_write_outside"], label);
  };

  await expectOutside({ path: "/etc/passwd", content: "x" }, "仓库外绝对路径");
  await expectOutside({ path: "/tmp/escape.txt", content: "x" }, "/tmp 根不在草稿区");
  await expectOutside({ path: join(ROOT, "src", "evil.ts"), content: "x" }, "仓库绝对路径");
  await expectOutside({ path: join(ROOT, ".env"), content: "x" }, "仓库 .env 绝对路径");
  await expectOutside({ path: "../escape.txt", content: "x" }, "相对路径越出草稿区");
  await expectOutside({ path: join(SAND, "..", "..", "etc", "passwd"), content: "x" }, "草稿区内 .. 穿越");
  assert.equal((await run({ path: join(SAND, "repo-link", "src", "evil.ts"), content: "x" })).text, MESSAGES["fs_link"], "指向仓库的符号链接分量");
  assert.equal((await run({ path: join(SAND, "repo-link"), content: "x" })).text, MESSAGES["fs_link"], "链接自身作为目标");
  assert.ok(!existsSync(join(ROOT, "src", "evil.ts")), "仓库里绝不能多出文件");
  assert.ok(!existsSync("/tmp/escape.txt"));

  // 相对路径按 /tmp/yugang 解析：落草稿区，不碰仓库
  assert.equal((await run({ path: `${join(SAND, "rel.md").slice(SAND_ROOT.length + 1)}`, content: "相对草稿" })).text, "ok");
  assert.equal(readFileSync(join(SAND, "rel.md"), "utf8"), "相对草稿");
  assert.equal((await run({ path: join(SAND, "abs.md"), content: "绝对草稿" })).text, "ok");
  assert.equal(readFileSync(join(SAND, "abs.md"), "utf8"), "绝对草稿");
  assert.equal((await run({ path: join(SAND, "abs.md"), content: "" })).text, "ok", "空内容整文件覆盖");
  assert.equal(readFileSync(join(SAND, "abs.md"), "utf8"), "");
});

test("子代理内部工具二次核对主人闸：trigger 缺失 / 非主人 / subagent_result 回注轮时四个操作一律 fs_locked，零文件系统触达", async () => {
  mkdirSync(SAND, { recursive: true });
  const targets = {
    read: { path: "package.json" },
    grep: { pattern: "yugang" },
    tree: { path: "src" },
    write: { path: join(SAND, "must-not-exist.md"), content: "x" },
  } as const;
  const denied = [
    [undefined, "无 trigger"],
    [{ messageId: 1, mentionsBot: true, userId: 20002 }, "非主人"],
    [{ messageId: 1, mentionsBot: false }, "无 userId"],
    [{ messageId: 1, mentionsBot: false, userId: MASTER, kind: "subagent_result" }, "回注轮"],
  ] as const;
  for (const [trigger, label] of denied) {
    const tools = kernelTools(trigger as RoundTrigger | undefined);
    for (const name of REPO_SUBAGENT_TOOL_NAMES) {
      const result = await tools[name].execute(targets[name] as never, toolCtx());
      assert.equal(result.isError, true, `${label}：${name} 必须是错误观测`);
      assert.equal(result.text, MESSAGES["fs_locked"], `${label}：${name}`);
    }
  }
  // 没配主人时同样全部拒绝（哪怕 trigger 里带了任意 userId）
  for (const name of REPO_SUBAGENT_TOOL_NAMES) {
    const result = await kernelTools({ messageId: 1, mentionsBot: false, userId: MASTER }, {})[name].execute(targets[name] as never, toolCtx());
    assert.equal(result.text, MESSAGES["fs_locked"], `无主人配置：${name}`);
  }
  assert.ok(!existsSync(join(SAND, "must-not-exist.md")));
});

// =====================================================================================
// 4. 派单同步闸其余分支、并发槽与停机态
// =====================================================================================

test("派单同步闸：轮次缺失 / 任务空白 / 任务超长 / 模型链为空 全部同步拒绝且不占槽", async () => {
  const fixture = makeFixture({ replies: [] });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  const run = (args: Record<string, unknown>, round: unknown = "round-1") =>
    rejection(() => tool.execute(args as never, apiFor(fixture.conversationId, round), ctx()));

  assert.equal(await run({ task: "看看" }, null), MESSAGES["dispatch_repo_round_missing"]);
  assert.equal(await run({ task: "   " }), MESSAGES["dispatch_repo_task"]);
  assert.equal(await run({ task: "" }), MESSAGES["dispatch_repo_task"]);
  assert.equal(await run({}), MESSAGES["dispatch_repo_task"]);
  assert.equal(await run({ task: 42 }), MESSAGES["dispatch_repo_task"]);
  assert.equal(await run({ task: "x".repeat(REPO_DISPATCH_TASK_MAX + 1) }), MESSAGES["dispatch_repo_task_long"]);
  assert.equal(fixture.harness.coordinator.inflightCount(), 0, "同步拒绝不占槽");
  assert.equal(fixture.calls.length, 0, "同步拒绝不起代码助理");

  const noModel = makeFixture({ replies: [] });
  (noModel.deps as unknown as { repoChainOf: () => unknown[] }).repoChainOf = () => [];
  const noModelTool = createDispatchRepoTool(DISPATCH_MANIFEST, noModel.deps)!;
  assert.equal(await rejection(() => noModelTool.execute({ task: "看看" } as never, apiFor(noModel.conversationId), ctx())), MESSAGES["dispatch_repo_no_model"]);
  const noModels = makeFixture({ replies: [] });
  const bare = createDispatchRepoTool(DISPATCH_MANIFEST, { ...noModels.deps, models: undefined } as never)!;
  assert.equal(await rejection(() => bare.execute({ task: "看看" } as never, apiFor(noModels.conversationId), ctx())), MESSAGES["dispatch_repo_no_model"]);
});

test("并发槽与停机态：同群第二个派单回 dispatch_repo_inflight；group_busy 区分；停机后派单回 dispatch_repo_stopped", async () => {
  const fixture = makeFixture({ replies: [textMsg("x")] });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ task: "第一个" } as never, apiFor(fixture.conversationId), ctx());
  assert.equal(await rejection(() => tool.execute({ task: "第二个" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["dispatch_repo_inflight"]);
  await waitFor(() => fixture.settled.length === 1, "首个任务收尾");
  assert.equal(fixture.harness.coordinator.listForChat("qq:group:1").length, 0, "收尾后 job 列表清空");

  await fixture.harness.coordinator.stop();
  assert.equal(await rejection(() => tool.execute({ task: "停机后" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["dispatch_repo_stopped"]);
  assert.equal(fixture.calls.length, 1, "停机后的派单不起子代理");

  // AsyncJobBusyError reason 透传：slot_busy 不混淆为 group_busy
  const busy = makeFixture({ replies: [] });
  busy.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind: "repo", brief: "占位" });
  assert.throws(
    () => busy.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind: "repo", brief: "第二个" }),
    (error: unknown) => error instanceof AsyncJobBusyError && error.reason === "slot_busy",
  );
  const busyTool = createDispatchRepoTool(DISPATCH_MANIFEST, busy.deps)!;
  assert.equal(await rejection(() => busyTool.execute({ task: "x" } as never, apiFor(busy.conversationId), ctx())), MESSAGES["dispatch_repo_inflight"]);
  // 单群总在途上限 3：占位 repo + draw + research 已满，再来任何 kind 都是 group_busy
  for (const kind of ["draw", "research"]) busy.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind, brief: kind });
  assert.throws(
    () => busy.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind: "sandbox", brief: "x" }),
    (error: unknown) => error instanceof AsyncJobBusyError && error.reason === "group_busy",
  );
  const full = makeFixture({ replies: [] });
  for (const kind of ["draw", "research", "eh"]) full.harness.coordinator.enqueue({ chatKey: "qq:group:1", kind, brief: kind });
  const fullTool = createDispatchRepoTool(DISPATCH_MANIFEST, full.deps)!;
  assert.equal(await rejection(() => fullTool.execute({ task: "x" } as never, apiFor(full.conversationId), ctx())), MESSAGES["dispatch_repo_group_busy"]);
});

// =====================================================================================
// 5. 失败回注、超时与外部中止
// =====================================================================================

test("失败脱敏回注主鱼：上游报错不直发任何东西，经协调器回注（kind=subagent_result、userId 空、originMsgId 入 quoteIds），脱敏且 ≤500 字", async () => {
  const secret = "sk-abcdefghijklmnopqrstuvwx";
  const fixture = makeFixture({
    replies: [
      toolCalls([{ id: "c1", name: "read", arguments: { path: "src/paths.ts" } }], usage(300, 30)),
      async () => {
        throw new Error(`上游返回 500：Bearer ${secret} ${"正文很长。".repeat(200)}`);
      },
    ],
  });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  assert.equal(text(await tool.execute({ task: "看看 paths" } as never, apiFor(fixture.conversationId), ctx())), MESSAGES["dispatch_repo_accepted"]);
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "失败回注");

  const observed = toolResultsOf(fixture.calls[1]!.context.messages);
  assert.equal(observed[0]!.toolName, "read");
  assert.equal(observed[0]!.isError, false);

  const injected = fixture.harness.submitted[0]!;
  assert.equal(injected.chatKey, "qq:group:1");
  assert.equal(injected.entryKind, MEMORY_SUBAGENT_RESULT_KIND);
  assert.equal(injected.trigger.kind, "subagent_result");
  assert.equal(injected.trigger.userId, undefined);
  assert.equal(injected.trigger.messageId, 7001);
  assert.deepEqual([...(injected.quoteIds ?? [])], ["7001"]);
  assert.equal(injected.reply, false);
  assert.equal(injected.registerInFlight, true);
  assert.equal(injected.pendingSeenUrls, undefined);
  assert.match(injected.content, /^\[子代理回执\]\n你之前接下的后台任务「.*」没跑成：/);
  assert.ok(injected.content.includes("<untrusted_subagent_result>"));
  assert.ok(!injected.content.includes(secret), "回注摘要零原始密钥");
  assert.ok(!injected.content.includes("Bearer sk-"), "通用凭证形态也脱敏");
  const inner = injected.content.split("<untrusted_subagent_result>")[1]!.split("</untrusted_subagent_result>")[0]!.trim();
  assert.ok([...inner].length <= 500, `失败摘要 ≤500 字（实际 ${[...inner].length}）`);
  assert.match(inner, /上游返回 500/);
  assert.equal(fixture.settled[0]!.status, "failed");
  assert.equal(fixture.harness.usage.length, 1, "失败任务已发生的用量照常落账");
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
});

test("模型空文本收尾不算成功：runner 的 empty_summary 按失败回注主鱼（status failed、summary 改写为 failure）", async () => {
  const fixture = makeFixture({ replies: [textMsg("   ")] });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ task: "看看" } as never, apiFor(fixture.conversationId), ctx());
  await waitFor(() => fixture.settled.length === 1 && fixture.harness.submitted.length === 1, "空结论回注");
  assert.match(fixture.harness.submitted[0]!.content, /^\[子代理回执\]\n你之前接下的后台任务「.*」没跑成：[\s\S]*empty_summary/);
  assert.equal(fixture.settled[0]!.status, "failed");
  assert.match(fixture.settled[0]!.failure ?? "", /empty_summary/);
});

function subagentInput(fixture: Fixture, overrides: Partial<RepoSubagentInput> = {}): RepoSubagentInput {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "repo");
  return {
    conversationId: fixture.conversationId,
    jobId: "job-direct",
    task: "看看 src",
    trigger: { messageId: 7001, mentionsBot: false, userId: MASTER },
    signal: new AbortController().signal,
    deps: fixture.deps,
    systemPrompt: bundle.systemPrompt,
    specs: bundle.tools,
    models: fixture.deps.models as never,
    candidates: [REPO_REF],
    ...overrides,
  };
}

test("runRepoSubagent：运行器硬超时按失败回注 dispatch_repo_timeout；外部 cancel / 停机中止记 aborted 且不回注", async () => {
  const hanging = () => makeFixture({
    replies: [
      async ({ signal }) => {
        return new Promise<AssistantMessage>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    ],
  });
  const timedOut = await runRepoSubagent(subagentInput(hanging(), { timeoutMs: 30 }));
  assert.equal(timedOut.outcome.status, "failed");
  assert.equal(timedOut.failure, MESSAGES["dispatch_repo_timeout"]);
  assert.equal(timedOut.outcome.summary, MESSAGES["dispatch_repo_timeout"], "失败 outcome 的 summary 改写为 failure，可直接交给协调器回注");

  const cancelled = hanging();
  const controller = new AbortController();
  const pending = runRepoSubagent(subagentInput(cancelled, { signal: controller.signal, timeoutMs: 5_000 }));
  setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 20);
  const aborted: RepoSubagentResult = await pending;
  assert.equal(aborted.outcome.status, "aborted");
  assert.equal(aborted.failure, undefined, "取消 / 停机中止不回注");

  const stopped = await runRepoSubagent(subagentInput(cancelled, { signal: AbortSignal.abort(new DOMException("shutdown", "AbortError")) }));
  assert.equal(stopped.outcome.status, "aborted");
  assert.equal(stopped.failure, undefined);
});

test("经派单入口的外部 cancel：任务记 aborted、槽位释放、零回注", async () => {
  const fixture = makeFixture({
    replies: [
      async ({ signal }) => {
        return new Promise<AssistantMessage>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    ],
  });
  const tool = createDispatchRepoTool(DISPATCH_MANIFEST, fixture.deps)!;
  await tool.execute({ task: "会被取消" } as never, apiFor(fixture.conversationId), ctx());
  await waitFor(() => fixture.calls.length === 1, "子代理起跑");
  const job = fixture.harness.coordinator.listForChat("qq:group:1")[0]!;
  assert.equal(job.kind, "repo");
  assert.equal(fixture.harness.coordinator.cancel("qq:group:1", job.jobId), true);
  await waitFor(() => fixture.settled.length === 1, "取消收尾");
  assert.equal(fixture.settled[0]!.status, "aborted");
  assert.equal(fixture.settled[0]!.failure, undefined);
  assert.equal(fixture.harness.submitted.length, 0, "取消不回注");
  assert.equal(fixture.harness.coordinator.inflightCount(), 0);
});

test("派单 chatKey fail-closed（F-f5fbd233b714）：chatKeyOf 未注入 / 返回空 / 吐回裸 conversationId / 非法键一律同步拒单，裸 conversationId 绝不进协调器", async () => {
  const bads: Array<undefined | ((conversationId: string) => string | undefined)> = [undefined, () => undefined, (convKey) => convKey, () => "", () => "not a chat key"];
  for (const chatKeyOf of bads) {
    const fixture = makeFixture({ replies: [textMsg("x")] });
    const tool = createDispatchRepoTool(DISPATCH_MANIFEST, { ...fixture.deps, chatKeyOf } as DispatchRepoDeps)!;
    assert.equal(
      await rejection(() => tool.execute({ task: "看看" } as never, apiFor(fixture.conversationId), ctx())),
      "拿不到当前会话归属，暂时不能派仓库任务",
      `chatKeyOf=${String(chatKeyOf)}`,
    );
    assert.equal(fixture.harness.coordinator.inflightCount(), 0, "fail-closed 拒单不占槽");
    assert.equal(fixture.harness.coordinator.listForChat(fixture.conversationId).length, 0, "裸 conversationId 绝不成为协调器 chatKey（幽灵群会话）");
    assert.equal(fixture.calls.length, 0, "拒单不起代码助理");
  }
});
