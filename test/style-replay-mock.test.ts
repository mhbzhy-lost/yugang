/**
 * scripts/style-replay.ts 离线回放三项能力守卫：
 *  - 全量工具假成功 mock（--mock-all-tools）：线上 15 工具面注册完整、非出口工具全部假成功、零真实副作用；
 *  - --model 解析 / 覆盖 / 非法模型报错；
 *  - Token 与等效费用汇总及报告两节渲染。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { installToolSurface, type ToolSurfaceParts } from "../src/fish/tool-surface.ts";
import type { FishBase } from "../src/fish/base.ts";
import type { FishOptions } from "../src/fish/types.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { evaluateStyleGroup } from "../scripts/style-eval.ts";
import {
  buildReplayUsageSummary,
  createReplayMockLayer,
  formatReplayUsage,
  listReplayModelRefs,
  mockToolResult,
  parseReplayModelSpec,
  renderReplayUsageSection,
  resolveReplayModelRef,
  summarizeReplayToolCalls,
} from "../scripts/style-replay-mock.ts";
import { parseReplayArgs, renderReplayReport } from "../scripts/style-replay.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

/** 直接跑装配链第一步（同 test/tools.test.ts 的 surface()），依赖按回放 mock 模式注入。 */
async function surface(mock: ReturnType<typeof createReplayMockLayer>, extra: Partial<FishOptions> = {}): Promise<ToolSurfaceParts> {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts = loadPrompts(PROMPTS);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-replay-surface-"));
  return installToolSurface({
    options: {
      storage: new MemoryStorage(),
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      promptRoot: PROMPTS,
      mediaRoot,
      workspaceRoot: mediaRoot,
      emit: () => {},
      react: () => {},
      master: "1",
      chatKeyOf: () => "qq:group:1",
      // 回放注入面：哑协调器 / 哑截图 / 哑提醒任务（注册前提）+ execute 包装钩子
      asyncJobCoordinator: mock.asyncJobCoordinator,
      asyncJobs: mock.asyncJobs,
      renderQqScreenshot: mock.renderQqScreenshot,
      reminderTask: mock.reminderTask,
      wrapToolExecute: mock.wrapToolExecute,
      ...extra,
    },
    models,
    now: () => 0,
    mediaRoot,
    workspaceRoot: mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    prompts,
    ctx,
    memoryKeyByConversation: new Map(),
    personaByConversation: new Map(),
  } as FishBase);
}

/** say_* 经 api.commit 落 outbox（真实 emit 由 fish.drain 触发，这里捕获入队载荷即可证明走了真实链路）。 */
const queued: unknown[] = [];
const api = {
  conversationId: "conv-replay",
  callId: "call-1",
  snapshot: async () => ({ run: { inputs: [] } }),
  commit: async (fn: (tx: unknown, ctx: unknown) => Promise<void>, c: unknown) => {
    const box = { queue: [] as unknown[] };
    await fn({ appendEntry: async () => {}, doc: async () => box }, c);
    queued.push(...box.queue);
  },
} as never;

async function callTool(parts: ToolSurfaceParts, name: string, args: unknown): Promise<string> {
  const tool = parts.tools.find((t) => t.name === name);
  assert.ok(tool, `${name} 必须在册`);
  const result = (await tool.execute(args as never, api, ctx as never)) as { content: unknown };
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

test("--mock-all-tools：群聊工具面注册完整（4 个 dispatch_* / job_control / screenshot_messages / remind）", async () => {
  const mock = createReplayMockLayer({ mockAllTools: true });
  const parts = await surface(mock);
  const names = new Set(parts.tools.map((t) => t.name));
  for (const want of ["dispatch_research", "dispatch_draw", "dispatch_meme_ingest", "dispatch_coding", "job_control", "screenshot_messages", "remind"]) {
    assert.ok(names.has(want), `缺工具：${want}（实有 ${[...names].join(",")}）`);
  }
  // 包装钩子只包 execute：工具清单与未包装的 registered 一致
  assert.deepEqual([...names].sort(), [...parts.registered.keys()].sort());
});

test("--mock-all-tools：非出口工具全部假成功、零真实副作用；say_* / react 仍走真实链路", async () => {
  const emitted: string[] = [];
  const reacted: string[] = [];
  const mock = createReplayMockLayer({ mockAllTools: true });
  mock.setBeat(3);
  const parts = await surface(mock, {
    emit: (_id, payload) => {
      emitted.push(payload.items.join("|"));
    },
    react: (_id, emoji) => {
      reacted.push(String(emoji));
    },
  });

  // search 已是子代理内部包（不在主鱼工具面）；mockToolResult 仍保留其假成功分支供未来 / 内核复用
  assert.match(mockToolResult("search", { query: "猫" }, 1), /模拟搜索/);
  const research = await callTool(parts, "dispatch_research", { query: "量子纠缠 科普" });
  assert.match(research, /已交给调研代理/);
  assert.match(research, /mock-job-\d+ 已受理/);
  for (const name of ["dispatch_draw", "dispatch_meme_ingest", "dispatch_coding"]) {
    assert.match(await callTool(parts, name, { prompt: "猫" }), /已受理/);
  }
  assert.match(await callTool(parts, "job_control", { action: "list" }), /mock-job-/);
  const shot = await callTool(parts, "screenshot_messages", { anchor_message_id: "m1", count: 5 });
  assert.match(shot, /截图已生成（5 条消息）/);
  assert.match(shot, /ref=screenshots\/mock-\d+\.png/);
  assert.match(await callTool(parts, "say_voice", { text: "在干嘛" }), /语音已发送/);
  assert.match(await callTool(parts, "recall_messages", { query: "昨天" }), /<untrusted_chat_history>/);
  assert.match(await callTool(parts, "remind", { action: "add", offset_minutes: 30, note: "喝水" }), /已设好：\+30min 喝水/);
  assert.match(await callTool(parts, "video", { url: "https://www.bilibili.com/video/BV1xx" }), /模拟视频/);
  assert.match(await callTool(parts, "look", { ref: "inbound/a.png" }), /离线回放 mock/);

  // 出口工具不被 mock：照常走 emit / react
  await callTool(parts, "say_words", { messages: ["在忙呢"] });
  const spoken = queued.filter((q) => typeof (q as { items?: unknown }).items !== "undefined") as { items: string[] }[];
  assert.deepEqual(spoken.at(-1)?.items, ["在忙呢"], "say_words 必须仍走真实 outbox 入站链路");
  await callTool(parts, "react", { emoji: "滑稽" });
  assert.equal(reacted.length, 1, "react 必须仍走宿主 react");

  // 全部调用被记录，且 mocked 标记与是否出口一致
  const rows = summarizeReplayToolCalls(mock.calls);
  assert.equal(mock.calls.length, 13);
  assert.ok(rows.every((r) => r.calls > 0));
  assert.deepEqual(mock.calls.filter((c) => !c.mocked).map((c) => c.name), ["say_words", "react"]);
  assert.ok(mock.calls.every((c) => c.beatIndex === 3));
  const mocked = rows.filter((r) => r.name !== "say_words" && r.name !== "react");
  assert.ok(mocked.every((r) => r.mocked === r.calls));
});

test("--mock-all-tools：keepRealLook 时 look 放行真实实现；关闭 mock 时全部放行仅记录", async () => {
  const keep = createReplayMockLayer({ mockAllTools: true, keepRealLook: true });
  const parts = await surface(keep);
  await assert.rejects(() => callTool(parts, "look", { ref: "inbound/nope.png" }), /找不到这张图/);
  assert.equal(keep.calls[0]?.mocked, false);

  const off = createReplayMockLayer({ mockAllTools: false });
  const offParts = await surface(off);
  // 关闭 mock：仅记录、全部放行（screenshot_messages 走真实实现的锚点校验，而不是假成功）
  await assert.rejects(() => callTool(offParts, "screenshot_messages", { anchor_message_id: "m1", count: 3 }), /不在可截范围内/);
  assert.equal(off.calls[0]?.name, "screenshot_messages");
  assert.equal(off.calls[0]?.mocked, false);
});

test("mockToolResult：未来新增的非出口工具也有兜底假成功", () => {
  assert.match(mockToolResult("some_new_tool", {}, 9), /some_new_tool 已执行（离线回放 mock/);
});

test("--model：解析、校验、覆盖与非法模型报错", () => {
  assert.deepEqual(parseReplayModelSpec("zai-coding-cn/glm-5.3-flash"), { provider: "zai-coding-cn", model: "glm-5.3-flash" });
  assert.deepEqual(parseReplayModelSpec("openrouter/anthropic/claude-x"), { provider: "openrouter", model: "anthropic/claude-x" });
  assert.deepEqual(parseReplayModelSpec(" openrouter / anthropic "), { provider: "openrouter", model: "anthropic" });
  assert.throws(() => parseReplayModelSpec("glm-5.3-flash"), /须写成 <provider>\/<model>/);
  assert.throws(() => parseReplayModelSpec("/glm"), /须写成/);

  const file = {
    providers: {
      "zai-coding-cn": { models: [{ id: "glm-5.3-flash" }, { id: "glm-5.4" }] },
      deepseek: { models: [{ id: "deepseek-chat" }] },
      empty: {},
    },
  };
  assert.deepEqual(listReplayModelRefs(file), ["deepseek/deepseek-chat", "zai-coding-cn/glm-5.3-flash", "zai-coding-cn/glm-5.4"]);
  assert.deepEqual(listReplayModelRefs({}), []);
  assert.deepEqual(resolveReplayModelRef(file, "deepseek/deepseek-chat"), { provider: "deepseek", model: "deepseek-chat" });
  assert.throws(() => resolveReplayModelRef(file, "nope/glm-5.4"), (e: unknown) =>
    e instanceof Error && /找不到 provider「nope」/.test(e.message) && /deepseek\/deepseek-chat/.test(e.message) && /zai-coding-cn\/glm-5.4/.test(e.message));
  assert.throws(() => resolveReplayModelRef(file, "deepseek/glm-5.4"), /没有模型「glm-5.4」.*本机可用：.*zai-coding-cn\/glm-5.4/);
});

test("CLI：--model / --mock-all-tools / --no-mock-all-tools / --usd-rate / --prices 解析", () => {
  const base = ["--input", "chatlog", "--persona", "默认"];
  const dflt = parseReplayArgs(base);
  assert.equal(dflt.mockAllTools, true, "缺省开启 mock");
  assert.equal(dflt.usdRate, 7.1);
  assert.equal(dflt.model, undefined);
  const on = parseReplayArgs([...base, "--model", "zai-coding-cn/glm-5.3-flash", "--mock-all-tools", "--usd-rate", "7.3", "--prices", "/tmp/p.json"]);
  assert.equal(on.model, "zai-coding-cn/glm-5.3-flash");
  assert.equal(on.mockAllTools, true);
  assert.equal(on.usdRate, 7.3);
  assert.equal(on.prices, "/tmp/p.json");
  assert.equal(parseReplayArgs([...base, "--no-mock-all-tools"]).mockAllTools, false);
  assert.throws(() => parseReplayArgs([...base, "--usd-rate", "-1"]), /--usd-rate 必须是正数/);
});

test("Token 与等效费用：汇总公式、命中率、每拍均价与未命中单价提示", () => {
  const usage = { input: 1_000_000, output: 100_000, cacheRead: 3_000_000, cacheWrite: 0, total: 4_100_000, cost: 0 };
  const custom = { "glm-x": { input: 2, cacheRead: 0.2, output: 8, currency: "CNY" as const } };
  const s = buildReplayUsageSummary({ model: "glm-x", usage, calls: 10, beats: 5, usdRate: 7.1, custom });
  assert.equal(s.priced, true);
  assert.equal(s.priceSource, "custom");
  assert.equal(s.cacheHitRate, 0.75);
  assert.ok(Math.abs(s.cny - 3.4) < 1e-9);
  assert.equal(s.usd, 0);
  assert.ok(Math.abs(s.cnyPerBeat - 0.68) < 1e-9);
  const usd = buildReplayUsageSummary({ model: "gpt-x", usage, calls: 1, beats: 2, usdRate: 7.1, custom: { "gpt-x": { input: 1, cacheRead: 0, output: 0, currency: "USD" } } });
  assert.equal(usd.usd, 1);
  assert.equal(usd.cnyPerBeat, 3.55);
  const miss = buildReplayUsageSummary({ model: "totally-unknown-model", usage, calls: 1, beats: 1, usdRate: 7.1 });
  assert.equal(miss.priced, false);
  assert.equal(miss.priceSource, "none");
  assert.match(formatReplayUsage(miss), /未命中内置单价表/);
  assert.match(formatReplayUsage(s), /glm-x · 10 次模型调用 \/ 5 拍/);
  assert.match(formatReplayUsage(s), /缓存命中率 75\.0%/);
  assert.match(formatReplayUsage(s), /¥3\.40 \/ \$0\.00（每拍均价 ¥0\.68/);
});

test("报告：Token 与等效开支 + 工具调用统计两个 Markdown 章节", () => {
  const group = evaluateStyleGroup([], undefined, "qq:group:1", "默认", { roundSpokeCounts: [] });
  const calls = [
    { beatIndex: 0, name: "search", mocked: true },
    { beatIndex: 0, name: "say_words", mocked: false },
    { beatIndex: 1, name: "search", mocked: true },
    { beatIndex: 1, name: "look", mocked: true },
  ];
  const s = buildReplayUsageSummary({
    model: "glm-x",
    usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, total: 4200, cost: 0 },
    calls: 2, beats: 2, usdRate: 7.1,
    custom: { "glm-x": { input: 2, cacheRead: 0.2, output: 8, currency: "CNY" } },
  });
  const section = renderReplayUsageSection({ summary: s, toolCalls: calls, mockAllTools: true });
  assert.match(section, /^## Token 与等效开支$/m);
  assert.match(section, /- 模型：glm-x/);
  assert.match(section, /- Tokens：input 1000 \/ cacheRead 3000 \/ cacheWrite 0 \/ output 200 \/ total 4200/);
  assert.match(section, /- 缓存命中率：75\.0%/);
  assert.match(section, /- 等效费用：¥0\.0042 \/ \$0\.00（单价来源 custom，汇率 7\.1）/);
  assert.match(section, /^## 工具调用统计$/m);
  assert.match(section, /- 工具调用合计 4 次，3 种工具/);
  assert.match(section, /- search：2 次（mocked 2 \/ 真实 0）/);
  assert.match(section, /- look：1 次（mocked 1 \/ 真实 0）/);
  assert.match(section, /- say_words：1 次（mocked 0 \/ 真实 1）/);
  assert.match(renderReplayUsageSection({ summary: undefined, toolCalls: [], mockAllTools: false }), /未采集到会话 usage/);

  const report = renderReplayReport({
    persona: "默认", chatKey: "qq:group:1", profile: undefined, beats: [], runs: [], files: 1, badLines: 0,
    group,
    usage: { summary: s, toolCalls: calls, mockAllTools: true },
  });
  assert.match(report, /## Token 与等效开支[\s\S]*## 工具调用统计[\s\S]*## 红绿灯汇总/);
});

