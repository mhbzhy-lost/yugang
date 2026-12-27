/**
 * 统一离线回放工具策略、费用模块与 CLI 参数守卫（已自旧 style-replay-mock 迁移）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { createReplayToolHooks, recordReplaySpeakerEvent } from "../src/app/replay-hooks.ts";
import { mockToolResult, parseReplayToolPolicy, REPLAY_DEFAULT_REAL_TOOLS } from "../src/app/replay-tool-policy.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { evaluateStyleGroup } from "../scripts/style-eval.ts";
import {
  buildReplayUsageSummary,
  formatReplayUsage,
  listReplayModelRefs,
  parseReplayModelSpec,
  readToolCallLog,
  renderReplayUsageSection,
  resolveReplayModelRef,
} from "../scripts/itbed/replay-pricing.ts";
import {
  groupOfFileName,
  inferReplayGroupId,
  listChatlogFiles,
  loadChatlogLines,
  parseReplayArgs,
  renderReplayReport,
  isSpokeBeatRun,
  summarizeBeatToolCalls,
} from "../scripts/itbed/chatlog-replay.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

async function surface(
  hooks: ReturnType<typeof createReplayToolHooks>,
  extra: Partial<FishOptions> = {},
): Promise<ToolSurfaceParts> {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts = loadPrompts(PROMPTS);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-replay-surface-"));
  const unreachable = (what: string) => (): never => {
    throw new Error(`离线回放：${what} 不应被真实执行`);
  };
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
      asyncJobCoordinator: { enqueue: unreachable("派单") },
      asyncJobs: { listForChat: () => [], cancel: () => false },
      renderQqScreenshot: unreachable("消息截图"),
      reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
      wrapToolExecute: hooks.wrapToolExecute,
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
  const result = (await tool.execute(args as never, api, ctx as never)) as { output?: { type: string; text?: string }[]; content?: unknown };
  if (Array.isArray(result.output)) {
    return result.output.map((b) => b.text ?? "").join("");
  }
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

test("per-tool policy: mock returns pi-durable { output } without side effects; say_* / react stay real", async () => {
  const reacted: string[] = [];
  const policy = parseReplayToolPolicy({ default: "mock", real: [...REPLAY_DEFAULT_REAL_TOOLS] });
  const hooks = createReplayToolHooks({ policy });
  const parts = await surface(hooks, {
    react: (_id, emoji) => {
      reacted.push(String(emoji));
    },
  });

  const dispatched = await callTool(parts, "dispatch", { task: "量子纠缠 科普" });
  assert.match(dispatched, /已交给调研代理|mock-job-\d+|已受理/);
  assert.match(dispatched, /mock-job-\d+ 已受理/);
  assert.match(await callTool(parts, "say_voice", { text: "在干嘛" }), /语音已发送/);
  assert.match(mockToolResult("remind", { action: "add", offset_minutes: 30, note: "喝水" }, 1), /已设好：\+30min 喝水/);
  assert.match(mockToolResult("job_control", { action: "list" }, 2), /mock-job-/);
  assert.match(mockToolResult("screenshot_messages", { anchor_message_id: "m1", count: 5 }, 3), /截图已生成（5 条消息）/);
  assert.match(mockToolResult("recall_messages", { query: "昨天" }, 4), /<untrusted_chat_history>/);
  assert.match(mockToolResult("dispatch_draw", { prompt: "猫" }, 5), /已受理/);
  assert.match(mockToolResult("dispatch_meme_ingest", { task: "收" }, 6), /已受理/);
  assert.match(mockToolResult("dispatch_coding", { task: "算" }, 7), /已受理/);
  assert.match(await callTool(parts, "video", { url: "https://www.bilibili.com/video/BV1xx" }), /模拟视频/);
  assert.match(await callTool(parts, "look", { ref: "inbound/a.png" }), /离线回放 mock/);
  assert.match(mockToolResult("some_new_tool", {}, 9), /some_new_tool 已执行（离线回放 mock/);

  await callTool(parts, "say_words", { replies: [{ messages: ["在忙呢"] }] });
  const spoken = queued.filter((q) => typeof (q as { items?: unknown }).items !== "undefined") as { items: string[] }[];
  assert.deepEqual(spoken.at(-1)?.items, ["在忙呢"]);
  await callTool(parts, "react", { emoji: "滑稽" });
  assert.equal(reacted.length, 1);
});

test("model spec parsing and validation", () => {
  assert.deepEqual(parseReplayModelSpec("zai-coding-cn/glm-5.3-flash"), { provider: "zai-coding-cn", model: "glm-5.3-flash" });
  assert.deepEqual(parseReplayModelSpec("openrouter/anthropic/claude-x"), { provider: "openrouter", model: "anthropic/claude-x" });
  assert.throws(() => parseReplayModelSpec("glm-5.3-flash"), /须写成 <provider>\/<model>/);

  const file = {
    providers: {
      "zai-coding-cn": { models: [{ id: "glm-5.3-flash" }, { id: "glm-5.4" }] },
      deepseek: { models: [{ id: "deepseek-chat" }] },
    },
  };
  assert.deepEqual(listReplayModelRefs(file), ["deepseek/deepseek-chat", "zai-coding-cn/glm-5.3-flash", "zai-coding-cn/glm-5.4"]);
  assert.deepEqual(resolveReplayModelRef(file, "deepseek/deepseek-chat"), { provider: "deepseek", model: "deepseek-chat" });
  assert.throws(() => resolveReplayModelRef(file, "nope/glm-5.4"), /找不到 provider「nope」/);
});

test("回放口径：纯 mock say_voice 拍计入发言拍、失败/超时拍不统计、表达类媒体按成功拍去重（F-738f25cedf41）", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-replay-toolcalls-"));
  const logPath = join(dir, "tool-calls.jsonl");
  const line = (tool: string, ok: boolean, conversationId = "c1") => JSON.stringify({ tool, mode: "mock", ok, conversationId });
  writeFileSync(logPath, [line("say_voice", true), line("say_meme", false), line("say_voice", true), line("react", true, "c2")].join("\n"));
  const calls = readToolCallLog(logPath);
  // 纯语音拍：只切到本拍第一条 say_voice，计入 voicedCount 且无 outbound 文字
  assert.deepEqual(summarizeBeatToolCalls(calls.slice(0, 1)), { voicedCount: 1, hasExpressiveMedia: true });
  assert.deepEqual(summarizeBeatToolCalls(calls.slice(1, 3)), { voicedCount: 1, hasExpressiveMedia: true }, "失败的 say_meme 不计");
  assert.deepEqual(summarizeBeatToolCalls([]), { voicedCount: 0, hasExpressiveMedia: false });
  const beat = { index: 1, at: 0, messages: [] } as unknown as Parameters<typeof renderReplayReport>[0]["runs"][number]["beat"];
  const voicedRun = {
    beat,
    statusLabel: "完成",
    styleHint: undefined,
    spoken: [],
    spokeCount: 0,
    reactedCount: 0,
    voicedCount: 1,
    hasExpressiveMedia: true,
    silentTag: false,
    status: "done",
  };
  const errorRun = { ...voicedRun, voicedCount: 0, hasExpressiveMedia: false, statusLabel: "失败", status: "error", error: "注入/冲刷失败：超时" };
  const silentRun = { ...voicedRun, voicedCount: 0, hasExpressiveMedia: false };
  assert.equal(isSpokeBeatRun(voicedRun), true, "纯语音拍算发言");
  assert.equal(isSpokeBeatRun(errorRun), false, "失败拍不算发言");
  assert.equal(isSpokeBeatRun(silentRun), false);
  const report = renderReplayReport({
    persona: "默认",
    chatKey: "qq:group:1",
    profile: undefined,
    beats: [beat],
    runs: [voicedRun, errorRun, silentRun],
    group: evaluateStyleGroup([], undefined, "qq:group:1", "默认", {
      roundSpokeCounts: [],
      totalBeats: 3,
      spokeBeats: 1,
      expressiveMediaCount: 1,
    }),
    files: 1,
    badLines: 0,
  });
  assert.match(report, /逐拍发言：1 \/ 3 拍（33%）/);
  assert.match(report, /主鱼：语音 ×1/);
  const media = evaluateStyleGroup([], undefined, "qq:group:1", "默认", {
    roundSpokeCounts: [],
    totalBeats: 2,
    spokeBeats: 1,
    expressiveMediaCount: 1,
  });
  assert.ok(media.mediaRate <= 1, `mediaRate 应 ≤ 1：${media.mediaRate}`);
  rmSync(dir, { recursive: true, force: true });
});

test("回放口径：summarizeBeatToolCalls 识别 speaker_voice / speaker_meme / speaker_react，且生产模式 recordReplaySpeakerEvent 为 no-op", () => {
  const spkCalls = [
    { tool: "speaker_voice", mode: "real" as const, ok: true, conversationId: "c1" },
    { tool: "speaker_meme", mode: "real" as const, ok: true, conversationId: "c1" },
    { tool: "speaker_react", mode: "real" as const, ok: true, conversationId: "c1" },
    { tool: "speaker_voice", mode: "real" as const, ok: false, conversationId: "c1" },
  ];
  assert.deepEqual(summarizeBeatToolCalls(spkCalls), { voicedCount: 1, hasExpressiveMedia: true });
  assert.deepEqual(summarizeBeatToolCalls(spkCalls.slice(1, 3)), { voicedCount: 0, hasExpressiveMedia: true });
  assert.deepEqual(summarizeBeatToolCalls(spkCalls.slice(3)), { voicedCount: 0, hasExpressiveMedia: false });

  const dir = mkdtempSync(join(tmpdir(), "yg-replay-spk-noop-"));
  const logPath = join(dir, "tool-calls.jsonl");
  const prevReplay = process.env.YUGANG_REPLAY;
  const prevContainer = process.env.YUGANG_CONTAINER;
  try {
    createReplayToolHooks({ policy: { default: "real", mock: [], real: [] }, logPath });
    delete process.env.YUGANG_REPLAY;
    delete process.env.YUGANG_CONTAINER;
    recordReplaySpeakerEvent({ conversationId: "c1", chatKey: "qq:group:1", tool: "speaker_voice", ok: true, argsSummary: "hi", resultSummary: "voice/a.wav" });
    assert.deepEqual(readToolCallLog(logPath), [], "生产环境不得落盘虚拟事件");

    process.env.YUGANG_REPLAY = "1";
    recordReplaySpeakerEvent({ conversationId: "c1", chatKey: "qq:group:1", tool: "speaker_meme", ok: true, argsSummary: "token=secret123", resultSummary: "memes/a.png" });
    const rows = readToolCallLog(logPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.tool, "speaker_meme");
    assert.equal(rows[0]!.mode, "real");
    assert.ok(!JSON.stringify(rows[0]).includes("secret123"), "敏感参数必须脱敏");
  } finally {
    if (prevReplay === undefined) delete process.env.YUGANG_REPLAY;
    else process.env.YUGANG_REPLAY = prevReplay;
    if (prevContainer === undefined) delete process.env.YUGANG_CONTAINER;
    else process.env.YUGANG_CONTAINER = prevContainer;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --tool-default / --mock-tools / --real-tools / --model / --usd-rate / --prices", () => {
  const base = ["--input", "chatlog", "--persona", "默认"];
  const dflt = parseReplayArgs(base);
  assert.equal(dflt.toolDefault, "mock");
  assert.deepEqual(dflt.realTools, [...REPLAY_DEFAULT_REAL_TOOLS]);

  const explicit = parseReplayArgs([
    ...base,
    "--model",
    "zai-coding-cn/glm-5.3-flash",
    "--tool-default",
    "real",
    "--mock-tools",
    "dispatch_research,remind",
    "--usd-rate",
    "7.3",
    "--prices",
    "/tmp/p.json",
  ]);
  assert.equal(explicit.model, "zai-coding-cn/glm-5.3-flash");
  assert.equal(explicit.toolDefault, "real");
  assert.deepEqual(explicit.mockTools, ["dispatch_research", "remind"]);
  assert.equal(explicit.usdRate, 7.3);
  assert.equal(explicit.prices, "/tmp/p.json");

  assert.throws(() => parseReplayArgs([...base, "--no-mock-all-tools"]), /不认识的参数：--no-mock-all-tools/);
  assert.throws(() => parseReplayArgs([...base, "--mock-all-tools"]), /不认识的参数：--mock-all-tools/);
  assert.throws(() => parseReplayArgs([...base, "--gap-seconds", "60"]), /不认识的参数：--gap-seconds/);
  assert.throws(() => parseReplayArgs([...base, "--usd-rate", "-1"]), /--usd-rate 必须是正数/);
  assert.throws(() => parseReplayArgs([...base, "--tool-default", "mock", "--mock-tools", "say_words", "--real-tools", "say_words"]), /冲突/);
  assert.equal(dflt.beatTimeoutMs, 180_000, "--beat-timeout-ms 缺省 180s");
  assert.equal(parseReplayArgs([...base, "--beat-timeout-ms", "30000"]).beatTimeoutMs, 30_000);
  assert.throws(() => parseReplayArgs([...base, "--beat-timeout-ms", "0"]), /--beat-timeout-ms 必须是/);
  assert.throws(() => parseReplayArgs([...base, "--beat-timeout-ms", "1.5"]), /--beat-timeout-ms 必须是/);
});

test("缺省 --group：按日目录名 / 纯日期文件名绝不被当成群号，改从文件名或首条入站记录 chat 推断（F-542a4c24e9eb）", () => {
  const root = mkdtempSync(join(tmpdir(), "yugang-replay-group-"));
  try {
    const line = (chat: string, at: number) => `${JSON.stringify({ at, chat, from: "1", nickname: "甲", text: "你好", kind: "in", msgId: String(at) })}\n`;
    const dayDir = join(root, "20251220");
    mkdirSync(dayDir);
    writeFileSync(join(dayDir, "20251220.jsonl"), line("qq:group:123456", 1));
    const loaded = loadChatlogLines(dayDir);
    assert.equal(inferReplayGroupId(dayDir, listChatlogFiles(dayDir), loaded.lines), "123456", "日目录 + 日文件名 → 从入站记录 chat 推断");
    assert.equal(groupOfFileName(join(dayDir, "20251220.jsonl")), "20251220", "旧 helper 单独调用仍按文件名取（目录场景不再用它）");

    const namedDir = join(root, "20251221");
    mkdirSync(namedDir);
    writeFileSync(join(namedDir, "group_659976571_20251221.jsonl"), line("qq:group:659976571", 1));
    const named = loadChatlogLines(namedDir);
    assert.equal(inferReplayGroupId(namedDir, listChatlogFiles(namedDir), named.lines), "659976571", "非日期文件名优先");

    const single = join(root, "group_888888_20251222.jsonl");
    writeFileSync(single, line("qq:group:777777", 1));
    assert.equal(inferReplayGroupId(single, [single], []), "888888", "--input 是文件时仍从文件名取");

    const unknownDir = join(root, "20991220");
    mkdirSync(unknownDir);
    writeFileSync(join(unknownDir, "20991220.jsonl"), `${JSON.stringify({ at: 1, chat: "weixin:group:x", from: "1", nickname: "甲", text: "你好", kind: "in" })}\n`);
    const unknown = loadChatlogLines(unknownDir);
    assert.equal(inferReplayGroupId(unknownDir, listChatlogFiles(unknownDir), unknown.lines), undefined, "取不到返回 undefined 由调用方回落缺省群号");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Token/Cost summary and report sections", () => {
  const usage = { input: 1_000_000, output: 100_000, cacheRead: 3_000_000, cacheWrite: 0, total: 4_100_000, cost: 0 };
  const custom = { "glm-x": { input: 2, cacheRead: 0.2, output: 8, currency: "CNY" as const } };
  const s = buildReplayUsageSummary({ model: "glm-x", usage, calls: 10, beats: 5, usdRate: 7.1, custom });
  assert.equal(s.priced, true);
  assert.equal(s.cacheHitRate, 0.75);
  assert.ok(Math.abs(s.cny - 3.4) < 1e-9);
  assert.match(formatReplayUsage(s), /glm-x · 10 次模型调用 \/ 5 拍/);

  const calls = [
    { tool: "search", mode: "mock" as const, ok: true },
    { tool: "say_words", mode: "real" as const, ok: true },
  ];
  const section = renderReplayUsageSection({ summary: s, toolCalls: calls, policyLabel: "default=mock" });
  assert.match(section, /^## Token 与等效开支$/m);
  assert.match(section, /^## 工具调用统计$/m);
  assert.match(section, /- search：1 次（mocked 1 \/ 真实 0）/);
  assert.match(section, /- say_words：1 次（mocked 0 \/ 真实 1）/);

  const group = evaluateStyleGroup([], undefined, "qq:group:1", "默认", { roundSpokeCounts: [] });
  const report = renderReplayReport({
    persona: "默认",
    chatKey: "qq:group:1",
    profile: undefined,
    beats: [],
    runs: [],
    files: 1,
    badLines: 0,
    group,
    usage: { summary: s, toolCalls: calls, policyLabel: "default=mock" },
  });
  assert.match(report, /离线风格红绿灯评测[\s\S]*## Token 与等效开支[\s\S]*## 工具调用统计/);
});
