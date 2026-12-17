/**
 * Wave 4 Task 11：Context-Fork 表情包入库 Agent（agents/meme-ingest/ + src/subagents/meme-ingest/）—— Review Focus #3 / #4
 *  - 双态入口硬闸：非主人 fromInbox / 非 GIF / inbox 引用一律同步拒绝（不入队、不起子代理）；gifAutoCollect 开启且 refs
 *    全部为本轮真实附过的 inbound/*.gif 才允许非主人自动收录（开关关 / 不在本轮仍拒）；isCompacting → subagent_busy_compacting；
 *  - 完整前缀蹭缓存：派单当轮调用栈内同步 captureForkSnapshot（已剥离未完成尾部）；runForkSubagent 调 streamSimple 的 context
 *    不含 systemPrompt / tools，messages 严格 = [...trimmed, taskUserMessage]；
 *  - 图片分批：12 张按 ≤8 分成 [8, 4] 两批；越权工具调用机械 fork_tool_blocked 零宿主触达；首次输出缺一级情绪词同前缀自纠 1 次；
 *  - 宿主确定性循环 addMeme 入库（库内 md5 去重 / 来源校验照旧），回注汇总是宿主渲染文本，verifiedUrls 恒空；
 *  - finally 自动清理 clearMemeImportJob(jobId)；停机 / cancel 中止不回注但照样清理；零 var/fish.db 写入（全程不触碰 Conversation 写方法）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { loadAgentForkTemplate, loadPrompts } from "../src/prompt/index.ts";
import { createAsyncJobCoordinator } from "../src/app/async-jobs.ts";
import type { SubmitRoundInput } from "../src/app/rounds.ts";
import { MEMORY_SUBAGENT_RESULT_KIND } from "../src/compact.ts";
import type { RoundTrigger } from "../src/tools/types.ts";
import { loadMemeIndex } from "../src/media/meme-store.ts";
import { clearMemeImportJob, memeImportJobRefs } from "../src/tools/meme_import/shared.ts";
import type { MemeIngestPrepareBatch } from "../src/subagents/meme-ingest/index.ts";
import {
  fenceMemeIngestRef,
  isInboundGifRef,
  MEME_INGEST_DISPATCH_TASK_MAX,
  createDispatchMemeIngestTool,
  type DispatchMemeIngestDeps,
  type MemeIngestJobSettledEvent,
} from "../src/subagents/meme-ingest/dispatch-tool.ts";
import {
  MAX_INLINE_IMAGES_PER_FORK_BATCH,
  MEME_INGEST_SUBAGENT_KIND,
  buildMemeIngestTaskMessage,
  parseMemeIngestTagging,
  planMemeIngestBatches,
  prepareMemeIngestBatch,
  renderMemeIngestForkTask,
  runMemeIngestSubagent,
  validateMemeIngestItems,
} from "../src/subagents/meme-ingest/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AGENTS = join(ROOT, "agents");
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-meme-ingest-"));
after(() => {
  rmSync(WORK, { recursive: true, force: true });
});

const prompts = loadPrompts(join(ROOT, "prompt"));
const TEMPLATE = loadAgentForkTemplate(AGENTS, "meme-ingest");
const PNG = readFileSync(fileURLToPath(new URL("./fixtures/dot.png", import.meta.url)));

/** 派单回执（Task 12 的 src/tools/dispatch_meme_ingest/messages.json 提供同一组 key；这里直接注入）。 */
const RECEIPTS: Readonly<Record<string, string>> = {
  dispatch_meme_ingest_accepted: "收到，{{count}} 张我慢慢过目打标，收好了告诉你",
  dispatch_meme_ingest_round_missing: "无法确认当前轮次，暂时不能收表情",
  dispatch_meme_ingest_task: "任务描述不合适：写一句清楚的话（1–2000 字）",
  dispatch_meme_ingest_task_long: "任务描述不合适：太长了，2000 字以内",
  dispatch_meme_ingest_refs: "没说要收哪些图：refs 填本轮消息里的图片路径（inbound/…），或者 fromInbox=true 收本地待收目录",
  dispatch_meme_ingest_refs_many: "一次最多收 {{max}} 张",
  dispatch_meme_ingest_ref_bad: "这张收不了：{{ref}}",
  dispatch_meme_ingest_master: "只有主人能让图长期留在库里，这批不收",
  dispatch_meme_ingest_not_this_round: "这些动图不是本轮群里出现的，收不了：{{refs}}",
  dispatch_meme_ingest_no_conv: "拿不到当前会话，暂时不能收表情",
  dispatch_meme_ingest_no_model: "会话没解析出主模型，收不了",
  dispatch_meme_ingest_inflight: "这个群还有一个表情入库任务在后台跑",
  dispatch_meme_ingest_group_busy: "这个群后台任务太多了",
  dispatch_meme_ingest_stopped: "后台任务已停机",
  subagent_busy_compacting: "正在整理对话记忆，稍后再派后台任务",
  dispatch_meme_ingest_timeout: "表情入库超时",
  dispatch_meme_ingest_no_output: "表情入库没有产出任何结果",
  dispatch_meme_ingest_inbox_empty: "待导入目录里没有能收的图片了",
  dispatch_meme_ingest_inbox_nodir: "还没有 meme-inbox 这个待导入目录",
  dispatch_meme_ingest_inbox_denied: "meme-inbox 打不开",
  dispatch_meme_ingest_inbox_linkdir: "meme-inbox 本身是个符号链接",
  dispatch_meme_ingest_retry_prev: "[你上一次的输出]",
  dispatch_meme_ingest_retry_head: "[宿主校验] 上一次输出不合格：",
  dispatch_meme_ingest_retry_tail: "只输出修正后的完整 JSON，仍然不要调用任何工具。",
  dispatch_meme_ingest_summary_added: "入库 {{count}} 张：{{files}}",
  dispatch_meme_ingest_summary_duplicate: "重复 {{count}} 张：{{files}}",
  dispatch_meme_ingest_summary_failed: "{{count}} 张没收成：{{items}}",
};
const MESSAGES: Readonly<Record<string, string>> = { ...prompts.messages, ...RECEIPTS };

/** Spec §2.2 精确参数 Schema（防跨波次漂移）。 */
const DISPATCH_SCHEMA = {
  type: "object",
  properties: {
    task: { type: "string", description: "入库任务" },
    refs: { type: "array", items: { type: "string" }, description: "要收的图片引用" },
    fromInbox: { type: "boolean", description: "扫本地待收目录" },
  },
  required: ["task"],
  additionalProperties: false,
} as const;

const MANIFEST = {
  name: "dispatch_meme_ingest",
  description: "派单表情包入库",
  guide: "",
  path: "",
  parameters: DISPATCH_SCHEMA as never,
  messages: RECEIPTS,
} as unknown as Parameters<typeof createDispatchMemeIngestTool>[0];

const MASTER = 10001;
const STRANGER = 20002;
const MAIN_REF = { provider: "gw", modelId: "MainModel" };
const CHAT = "qq:group:1";
const CONV = "conv-meme-1";

// ───────────────────────── fake 模型面 ─────────────────────────

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: Record<string, number> };
const usage = (input: number, output: number, cacheRead = 0): Usage =>
  ({ input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: {} });

interface StreamCall {
  systemPrompt?: unknown;
  messages: Message[];
  tools?: unknown;
}

type Reply =
  | AssistantMessage
  | ((call: { index: number; context: StreamCall; signal?: AbortSignal }) => Promise<AssistantMessage> | AssistantMessage);

function asst(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], u?: Usage): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: MAIN_REF.provider,
    model: MAIN_REF.modelId,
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
      provider === MAIN_REF.provider && modelId === MAIN_REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    streamSimple: (model: { id: string; provider: string }, context: StreamCall, options?: Record<string, unknown>) => {
      const index = calls.length;
      calls.push({ model, context, options });
      return {
        result: async () => {
          const reply = replies[index];
          if (!reply) throw new Error(`unexpected extra LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, context, signal: options?.signal as AbortSignal | undefined }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls };
}

/** 主鱼前缀：system / user / assistant / user / 末尾未完成的 assistant tool-use（派单轮自己）。 */
const PREFIX: Message[] = [
  { role: "system", content: "你是鱼", timestamp: 0 } as unknown as Message,
  { role: "user", content: "群里聊到一张搞笑动图", timestamp: 1 } as unknown as Message,
  { role: "assistant", content: [{ type: "text", text: "哈哈" }], timestamp: 2 } as unknown as Message,
  { role: "user", content: { type: "text", text: "[图片#1 inbound/1.gif]" }, timestamp: 3 } as unknown as Message,
  toolCalls([{ id: "c0", name: "dispatch_meme_ingest", arguments: {} }], usage(10, 0, 100)),
];
const TRIMMED = PREFIX.slice(0, 4);

// ───────────────────────── 协调器 / 宿主依赖夹具 ─────────────────────────

interface Harness {
  coordinator: ReturnType<typeof createAsyncJobCoordinator>;
  submitted: SubmitRoundInput[];
}

function makeHarness(): Harness {
  const submitted: SubmitRoundInput[] = [];
  const convs = new Map<string, { id: string }>([[CHAT, { id: CONV }]]);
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
    recordUsage: () => {},
    messages: () => MESSAGES,
  });
  return { coordinator, submitted };
}

interface FixtureOptions {
  replies?: Reply[];
  master?: string | null;
  gifAutoCollect?: boolean;
  inline?: boolean;
  roundGifs?: readonly string[];
}

interface Fixture {
  deps: DispatchMemeIngestDeps;
  harness: Harness;
  calls: ReturnType<typeof makeFakeModels>["calls"];
  settled: MemeIngestJobSettledEvent[];
  mediaRoot: string;
  contextCalls: unknown[];
  setTrigger(next: RoundTrigger | undefined): void;
  setCompacting(next: boolean): void;
}

function mediaRootOf(): string {
  const mediaRoot = mkdtempSync(join(WORK, "media-"));
  for (const dir of ["inbound", "memes", "meme-inbox", "gen"]) mkdirSync(join(mediaRoot, dir), { recursive: true });
  return mediaRoot;
}

/** 真实图片文件（文件头合法、md5 互不相同）。 */
function writeImage(mediaRoot: string, ref: string, seed: number): string {
  const full = join(mediaRoot, ref);
  const bytes = ref.toLowerCase().endsWith(".gif")
    ? Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(64, seed)])
    : Buffer.concat([PNG, Buffer.from([seed & 0xff, (seed >> 8) & 0xff])]);
  writeFileSync(full, bytes);
  return ref;
}

let seq = 0;

/** 测试注入的取图：每张 GIF 出 2 帧、静态图 1 块（不跑 sips / ffmpeg）；mode=record 供断言。 */
function stubPrepare() {
  const modes: string[] = [];
  const prepare = async (refs: readonly string[], mode: "inline" | "caption") => {
    modes.push(`${mode}:${refs.length}`);
    return refs.map((ref) => {
      if (ref.endsWith("broken.png")) return { ref, error: "看不了（压缩失败）" } as const;
      const count = ref.toLowerCase().endsWith(".gif") ? 2 : 1;
      return {
        ref,
        ...(mode === "inline"
          ? { blocks: Array.from({ length: count }, (_, i) => ({ type: "image" as const, data: Buffer.from(`${ref}#${i}`).toString("base64"), mimeType: "image/jpeg" })) }
          : { caption: `描述:${ref}` }),
      } as const;
    });
  };
  return { prepare, modes };
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const harness = makeHarness();
  const fake = makeFakeModels(options.replies ?? []);
  const mediaRoot = mediaRootOf();
  const settled: MemeIngestJobSettledEvent[] = [];
  const contextCalls: unknown[] = [];
  let trigger: RoundTrigger | undefined = { messageId: 8001, mentionsBot: true, userId: MASTER };
  let compacting = false;
  const convSource = {
    context: async (ctx: unknown) => {
      contextCalls.push(ctx);
      return { messages: PREFIX, entries: [] };
    },
    agent: async () => ({ model: MAIN_REF, thinkingLevel: "low" }),
    submit: () => {
      throw new Error("Context-Fork 子代理绝不调用 conv.submit");
    },
    fork: () => {
      throw new Error("Context-Fork 子代理绝不调用 conv.fork");
    },
  };
  const master = options.master === null ? undefined : (options.master ?? String(MASTER));
  const deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot,
    ...(master !== undefined ? { master } : {}),
    triggerOf: () => trigger,
    chatKeyOf: () => CHAT,
    models: fake.models,
    gifAutoCollect: () => options.gifAutoCollect ?? false,
    inlineVisionOn: () => options.inline ?? true,
    asyncJobCoordinator: harness.coordinator,
    roundConversationOf: () => convSource,
    isCompactingOf: () => compacting,
    gifRefsOf: () => options.roundGifs,
    onMemeIngestJobSettled: (event: MemeIngestJobSettledEvent) => {
      settled.push(event);
    },
    agentsRoot: AGENTS,
    prepareBatch: stubPrepare().prepare,
  } as unknown as DispatchMemeIngestDeps;
  return {
    deps,
    harness,
    calls: fake.calls,
    settled,
    mediaRoot,
    contextCalls,
    setTrigger: (next) => {
      trigger = next;
    },
    setCompacting: (next) => {
      compacting = next;
    },
  };
}

/** 主鱼侧 fake api：snapshot 给出本轮 round 标识（round=null 模拟拿不到轮次）。 */
function apiFor(round: unknown = "round-1"): never {
  return {
    conversationId: CONV,
    callId: `call-${++seq}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc && round !== null ? { run: { inputs: [round] } } : undefined),
    commit: async () => {
      throw new Error("异步派单不得复用工具 api.commit");
    },
  } as never;
}

function ctxOf(): { ctx: never; obj: object } {
  const obj = { abortSignal: new AbortController().signal };
  return { ctx: obj as never, obj };
}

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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function jsonOf(refs: readonly string[], opts: { skip?: readonly number[]; noMood?: readonly number[]; badRef?: number } = {}): string {
  const items = refs
    .map((ref, index) => ({ ref, index }))
    .filter(({ index }) => !(opts.skip ?? []).includes(index))
    .map(({ ref, index }) => ({
      ref: opts.badRef === index ? "inbound/not-listed.gif" : ref,
      caption: `梗${index}`,
      tags: (opts.noMood ?? []).includes(index) ? ["自由词"] : ["开心", `词${index}`],
    }));
  return JSON.stringify({ items });
}

function taskTextOf(message: Message): string {
  const content = (message as UserMessage).content;
  if (typeof content === "string") return content;
  return content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("");
}

function imageCountOf(message: Message): number {
  const content = (message as UserMessage).content;
  return Array.isArray(content) ? content.filter((b) => b.type === "image").length : 0;
}

// =====================================================================================
// 装配包 / Schema / 纯函数
// =====================================================================================

test("agents/meme-ingest/fork.md 与派单 Schema：模板三变量齐全且只认 {{task}}/{{refs}}/{{moods}}；Schema 精确等于 Spec §2.2", () => {
  assert.ok(TEMPLATE.length > 0);
  assert.match(TEMPLATE, /\{\{task\}\}/);
  assert.match(TEMPLATE, /\{\{refs\}\}/);
  assert.match(TEMPLATE, /\{\{moods\}\}/);
  const vars = [...TEMPLATE.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)].map((m) => m[1]);
  assert.deepEqual([...new Set(vars)].sort(), ["moods", "refs", "task"], "模板不得声明其它变量");
  assert.doesNotThrow(() => renderMemeIngestForkTask(TEMPLATE, { task: "收一下", refs: ["inbound/a.gif"], moods: ["开心"] }));
  assert.equal(MEME_INGEST_SUBAGENT_KIND, "meme_ingest");
  assert.equal(MAX_INLINE_IMAGES_PER_FORK_BATCH, 8);
  assert.equal(MEME_INGEST_DISPATCH_TASK_MAX, 2000);
  assert.deepEqual(Object.keys(DISPATCH_SCHEMA.properties).sort(), ["fromInbox", "refs", "task"]);
  assert.deepEqual([...DISPATCH_SCHEMA.required], ["task"]);
  assert.equal(DISPATCH_SCHEMA.additionalProperties, false);
});

test("planMemeIngestBatches：≤8 分批保持顺序；parseMemeIngestTagging 容忍围栏与散话但形状必须对；validateMemeIngestItems 逐条报错", () => {
  const refs = Array.from({ length: 12 }, (_, i) => `inbound/${i}.gif`);
  assert.deepEqual(planMemeIngestBatches(refs).map((b) => b.length), [8, 4]);
  assert.deepEqual(planMemeIngestBatches(refs.slice(0, 8)).map((b) => b.length), [8]);
  assert.deepEqual(planMemeIngestBatches([]), []);

  const parsed = parseMemeIngestTagging('好的，这是结果：\n```json\n{"items":[{"ref":"inbound/a.gif","caption":"假笑","tags":["开心","x"]}]}\n```');
  assert.deepEqual(parsed, [{ ref: "inbound/a.gif", caption: "假笑", tags: ["开心", "x"] }]);
  assert.throws(() => parseMemeIngestTagging("没有 JSON"), /meme_ingest_not_json/);
  assert.throws(() => parseMemeIngestTagging('{"items": "oops"}'), /meme_ingest_bad_shape/);
  assert.throws(() => parseMemeIngestTagging('{"items":[{"ref":1,"caption":"x","tags":[]}]}'), /meme_ingest_bad_item/);
  assert.throws(() => parseMemeIngestTagging('{"items":[}'), /meme_ingest_bad_json/);

  const moods = prompts.memeTags;
  const allowed = new Set(["inbound/a.gif", "inbound/b.gif"]);
  assert.deepEqual(validateMemeIngestItems([], allowed, moods), ["items 为空：至少给一张图打标"]);
  assert.deepEqual(
    validateMemeIngestItems([{ ref: "inbound/a.gif", caption: "假笑", tags: [moods[0]!] }], allowed, moods),
    [],
  );
  const errors = validateMemeIngestItems(
    [
      { ref: "inbound/zzz.gif", caption: "", tags: [] },
      { ref: "inbound/a.gif", caption: "x".repeat(61), tags: ["自由词"] },
      { ref: "inbound/a.gif", caption: "重复", tags: ["开心"] },
    ],
    allowed,
    moods,
  );
  assert.equal(errors.length, 6);
  assert.match(errors.join("\n"), /items\[0\]\.ref 不在本批清单内/);
  assert.match(errors.join("\n"), /items\[0\]\.caption 必须是 1–60 字/);
  assert.match(errors.join("\n"), /items\[0\]\.tags 需要 1–8 个/);
  assert.match(errors.join("\n"), /items\[1\]\.tags 至少一个一级情绪词/);
  assert.match(errors.join("\n"), /items\[2\]\.ref 重复/);
  // 大小写不敏感的一级情绪词
  assert.deepEqual(validateMemeIngestItems([{ ref: "inbound/b.gif", caption: "ok", tags: [moods[0]!.toUpperCase()] }], allowed, moods), []);
});

test("renderMemeIngestForkTask / buildMemeIngestTaskMessage：编号清单 + 词表 + 分批注记；图注模式列图注；图块按编号顺序附后", () => {
  const inline = renderMemeIngestForkTask(TEMPLATE, { task: "收一下", refs: ["inbound/a.gif", "inbound/b.png"], moods: ["开心", "无语"], batch: { index: 1, total: 2 } });
  assert.match(inline, /收一下（本批第 1\/2 批）/);
  assert.match(inline, /#1 inbound\/a\.gif\n#2 inbound\/b\.png/);
  assert.match(inline, /开心、无语/);
  const captioned = renderMemeIngestForkTask(TEMPLATE, {
    task: "收一下",
    refs: ["inbound/a.gif"],
    moods: ["开心"],
    captions: new Map([["inbound/a.gif", "一只猫捂嘴"]]),
  });
  assert.match(captioned, /#1 inbound\/a\.gif\n   图注：一只猫捂嘴/);
  const message = buildMemeIngestTaskMessage("T", [
    { ref: "a.gif", blocks: [{ type: "image", data: "MQ==", mimeType: "image/jpeg" }, { type: "image", data: "Mg==", mimeType: "image/jpeg" }] },
    { ref: "b.png", blocks: [{ type: "image", data: "Mw==", mimeType: "image/png" }] },
  ]);
  assert.equal(message.role, "user");
  const content = message.content as Array<{ type: string; data?: string }>;
  assert.deepEqual(content.map((b) => b.type), ["text", "image", "image", "image"]);
  assert.deepEqual(content.slice(1).map((b) => b.data), ["MQ==", "Mg==", "Mw=="]);
});

test("ref 形态与围栏：isInboundGifRef 只认 inbound/<file>.gif；fenceMemeIngestRef 拒越界 / 子目录 / 非图片 / 符号链接 / 不存在", () => {
  assert.equal(isInboundGifRef("inbound/1.gif"), true);
  assert.equal(isInboundGifRef("inbound/1.GIF"), true);
  assert.equal(isInboundGifRef("inbound/sub/1.gif"), false);
  assert.equal(isInboundGifRef("meme-inbox/1.gif"), false);
  assert.equal(isInboundGifRef("inbound/1.png"), false);

  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/ok.gif", 1);
  writeImage(mediaRoot, "meme-inbox/ok.png", 2);
  writeFileSync(join(mediaRoot, "inbound", "junk.txt"), "nope");
  symlinkSync(join(mediaRoot, "inbound", "ok.gif"), join(mediaRoot, "inbound", "link.gif"));
  assert.equal(fenceMemeIngestRef(mediaRoot, "[inbound/ok.gif]", 10 * 1024 * 1024), "inbound/ok.gif");
  assert.equal(fenceMemeIngestRef(mediaRoot, "./meme-inbox/ok.png", 10 * 1024 * 1024), "meme-inbox/ok.png");
  assert.equal(fenceMemeIngestRef(mediaRoot, "../inbound/ok.gif", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "inbound/sub/ok.gif", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "gen/ok.gif", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "inbound/junk.txt", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "inbound/link.gif", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "inbound/missing.gif", 10 * 1024 * 1024), undefined);
  assert.equal(fenceMemeIngestRef(mediaRoot, "inbound/ok.gif", 10), undefined, "超限拒");
});

// =====================================================================================
// 注册闸 + 双态入口硬闸 + 换页避让
// =====================================================================================

test("注册闸：无协调器不注册；无主人且 gifAutoCollect 关不注册；无主人但 gifAutoCollect 开 / 有主人 → 注册", () => {
  const fx = makeFixture({ master: null });
  assert.equal(createDispatchMemeIngestTool(MANIFEST, { ...fx.deps, asyncJobCoordinator: undefined }), undefined);
  assert.equal(createDispatchMemeIngestTool(MANIFEST, fx.deps), undefined, "无主人且开关关：两条路径都不通");
  assert.ok(createDispatchMemeIngestTool(MANIFEST, { ...fx.deps, gifAutoCollect: () => true }));
  assert.ok(createDispatchMemeIngestTool(MANIFEST, makeFixture().deps));
});

test("双态入口硬闸：非主人 fromInbox / 非 GIF / inbox 引用一律同步拒绝（不入队）；subagent_result 回注轮与无 trigger 同拒", async () => {
  const fx = makeFixture({ gifAutoCollect: false });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  fx.setTrigger({ messageId: 1, mentionsBot: true, userId: STRANGER });
  writeImage(fx.mediaRoot, "inbound/pic.png", 1);
  writeImage(fx.mediaRoot, "inbound/1.gif", 2);
  writeImage(fx.mediaRoot, "meme-inbox/a.png", 3);

  const { ctx } = ctxOf();
  assert.equal(await rejection(() => tool.execute({ task: "收", fromInbox: true } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/pic.png"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif", "inbound/pic.png"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["meme-inbox/a.png"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  // 回注轮（subagent_result）即便带主人 userId 也拒；无 trigger 拒
  fx.setTrigger({ messageId: 1, mentionsBot: true, userId: MASTER, kind: "subagent_result" });
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  fx.setTrigger(undefined);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);
  assert.equal(fx.harness.coordinator.inflightCount(), 0, "被拒的调用不占槽");
  assert.equal(fx.calls.length, 0, "被拒的调用不起子代理");
  assert.equal(fx.contextCalls.length, 0, "权限闸先于快照抓取");
});

test("gifAutoCollect 非主人路径：开关开 + refs 全为本轮 inbound/*.gif → 允许入队；开关关 → 拒；不在本轮 / 夹带非 GIF → 拒", async () => {
  const on = makeFixture({ gifAutoCollect: true, roundGifs: ["inbound/1.gif", "inbound/2.gif"], replies: [textMsg(jsonOf(["inbound/1.gif", "inbound/2.gif"]))] });
  const tool = createDispatchMemeIngestTool(MANIFEST, on.deps)!;
  on.setTrigger({ messageId: 5, mentionsBot: false, userId: STRANGER });
  writeImage(on.mediaRoot, "inbound/1.gif", 1);
  writeImage(on.mediaRoot, "inbound/2.gif", 2);
  writeImage(on.mediaRoot, "inbound/old.gif", 3);
  const { ctx } = ctxOf();
  const accepted = await tool.execute({ task: "收", refs: ["[inbound/1.gif]", "inbound/2.gif"] } as never, apiFor(), ctx);
  assert.match(text(accepted), /收到，2 张/);
  await waitFor(() => on.settled.length === 1, "非主人动图入库收尾");
  assert.equal(on.settled[0]!.status, "ok");
  assert.deepEqual([...on.settled[0]!.added], ["inbound/1.gif", "inbound/2.gif"]);
  assert.equal(on.harness.submitted.length, 1, "非主人路径同样回注汇总");
  assert.equal(on.harness.submitted[0]!.trigger.userId, undefined, "回注轮 userId 必空");
  assert.equal(on.harness.submitted[0]!.trigger.kind, "subagent_result");
  assert.equal(on.harness.submitted[0]!.entryKind, MEMORY_SUBAGENT_RESULT_KIND);
  assert.equal(on.harness.submitted[0]!.pendingSeenUrls, undefined, "Fork 不核验任何链接");

  const off = makeFixture({ gifAutoCollect: false, roundGifs: ["inbound/1.gif"] });
  const offTool = createDispatchMemeIngestTool(MANIFEST, off.deps)!;
  off.setTrigger({ messageId: 5, mentionsBot: false, userId: STRANGER });
  writeImage(off.mediaRoot, "inbound/1.gif", 1);
  assert.equal(await rejection(() => offTool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_master"]);

  const stale = makeFixture({ gifAutoCollect: true, roundGifs: ["inbound/1.gif"] });
  const staleTool = createDispatchMemeIngestTool(MANIFEST, stale.deps)!;
  stale.setTrigger({ messageId: 5, mentionsBot: false, userId: STRANGER });
  writeImage(stale.mediaRoot, "inbound/1.gif", 1);
  writeImage(stale.mediaRoot, "inbound/old.gif", 2);
  writeImage(stale.mediaRoot, "inbound/p.png", 3);
  assert.equal(
    await rejection(() => staleTool.execute({ task: "收", refs: ["inbound/1.gif", "inbound/old.gif"] } as never, apiFor(), ctx)),
    "这些动图不是本轮群里出现的，收不了：inbound/old.gif",
  );
  assert.equal(
    await rejection(() => staleTool.execute({ task: "收", refs: ["inbound/1.gif", "inbound/p.png"] } as never, apiFor(), ctx)),
    RECEIPTS["dispatch_meme_ingest_master"],
    "夹带非 GIF 走主人分支",
  );
  assert.equal(stale.harness.coordinator.inflightCount(), 0);
  assert.equal(stale.calls.length, 0);
});

test("同步拒绝：isCompacting → subagent_busy_compacting；round 缺失 / 任务空或超长 / 无 refs / ref 围栏不过 / 无会话 → 拒且不占槽", async () => {
  const fx = makeFixture();
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  writeImage(fx.mediaRoot, "inbound/1.gif", 1);
  const { ctx } = ctxOf();

  fx.setCompacting(true);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["subagent_busy_compacting"]);
  assert.equal(fx.contextCalls.length, 0, "换页期间不抓快照");
  fx.setCompacting(false);

  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(null), ctx)), RECEIPTS["dispatch_meme_ingest_round_missing"]);
  assert.equal(await rejection(() => tool.execute({ task: "  ", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_task"]);
  assert.equal(await rejection(() => tool.execute({ task: "x".repeat(2001), refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_task_long"]);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: [] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_refs"]);
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["gen/x.png"] } as never, apiFor(), ctx)), "这张收不了：gen/x.png");
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["../inbound/1.gif"] } as never, apiFor(), ctx)), "这张收不了：../inbound/1.gif");
  assert.equal(
    await rejection(() => tool.execute({ task: "收", refs: Array.from({ length: 51 }, (_, i) => `inbound/${i}.gif`) } as never, apiFor(), ctx)),
    "一次最多收 50 张",
  );
  const noConv = createDispatchMemeIngestTool(MANIFEST, { ...fx.deps, roundConversationOf: () => undefined })!;
  assert.equal(await rejection(() => noConv.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_no_conv"]);
  assert.equal(fx.harness.coordinator.inflightCount(), 0, "全部同步拒绝：不占槽");
  assert.equal(fx.calls.length, 0, "全部同步拒绝：不起子代理");
});

test("缺 models 必须在占槽与登记清单之前同步拒绝：不留幽灵在途任务、不登记 jobId 清单", async () => {
  const fx = makeFixture({ replies: [textMsg(jsonOf(["inbound/1.gif"]))] });
  const { models: _drop, ...rest } = fx.deps as unknown as Record<string, unknown>;
  const noModels = createDispatchMemeIngestTool(MANIFEST, rest as unknown as DispatchMemeIngestDeps)!;
  writeImage(fx.mediaRoot, "inbound/1.gif", 1);
  const { ctx } = ctxOf();
  // 修复前：先 enqueue 占槽 + registerMemeImportJob 再检查 models → 抛 no_model 但槽位与清单已留下，且后台协程照跑
  assert.equal(await rejection(() => noModels.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_no_model"]);
  assert.equal(fx.harness.coordinator.inflightCount(), 0, "不占槽");
  assert.equal(fx.harness.coordinator.listForChat(CHAT).length, 0, "没有幽灵在途任务");
  assert.equal(fx.calls.length, 0, "不起子代理");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fx.settled.length, 0, "没有后台协程收尾事件");
  const jobsBefore = fx.harness.coordinator.listForChat(CHAT).length;
  assert.equal(jobsBefore, 0);
});

// =====================================================================================
// 完整前缀蹭缓存 + 图片分批 + 越权拦截 + 自纠 + 批量入库 + finally 清理
// =====================================================================================

test("完整前缀蹭缓存：当轮调用栈内同步截取已剥离未完成尾部的快照；streamSimple 不传 systemPrompt / tools，messages = [...trimmed, task]", async () => {
  const refs = ["inbound/1.gif"];
  const fx = makeFixture({ replies: [textMsg(jsonOf(refs))] });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  writeImage(fx.mediaRoot, refs[0]!, 1);
  const { ctx, obj } = ctxOf();
  await tool.execute({ task: "收一下", refs } as never, apiFor(), ctx);
  // 快照在 execute 返回前已用当轮 context 同步抓取
  assert.equal(fx.contextCalls.length, 1);
  assert.equal(fx.contextCalls[0], obj, "captureForkSnapshot 必须用当轮调用栈内的 context");
  await waitFor(() => fx.settled.length === 1, "入库收尾");
  assert.equal(fx.calls.length, 1);
  const call = fx.calls[0]!;
  assert.equal(call.model.id, MAIN_REF.modelId, "Fork 用主鱼当前 AgentDoc.model");
  assert.equal("systemPrompt" in call.context, false, "不得重传 systemPrompt");
  assert.equal("tools" in call.context, false, "不得重传 tools");
  assert.equal(call.options!.reasoning, "low", "thinkingLevel 透传为 reasoning");
  // 严格 = [...trimmed（末尾未完成的 assistant tool-use 已剥掉）, taskUserMessage]
  assert.equal(call.context.messages.length, TRIMMED.length + 1);
  assert.deepEqual(call.context.messages.slice(0, TRIMMED.length), TRIMMED);
  const task = call.context.messages[TRIMMED.length]!;
  assert.equal(task.role, "user");
  assert.match(taskTextOf(task), /收一下/);
  assert.match(taskTextOf(task), /#1 inbound\/1\.gif/);
  assert.match(taskTextOf(task), new RegExp(prompts.memeTags.join("、")));
  assert.equal(imageCountOf(task), 2, "GIF 两帧附在任务消息里");
  assert.ok(!taskTextOf(task).includes("[图片#1 inbound/1.gif]\n\n[表情包入库]"), "派单轮自己的 tool-use 不在前缀里");
});

test("12 张按 ≤8 分批 [8, 4]；越权调 say_words 机械 fork_tool_blocked 零宿主触达；首次缺一级情绪词同前缀自纠 1 次；循环 addMeme 入库 12 张；finally 清理 jobId 清单", async () => {
  const refs = Array.from({ length: 12 }, (_, i) => `inbound/${i}.gif`);
  const batch1 = refs.slice(0, 8);
  const batch2 = refs.slice(8);
  const fx = makeFixture({
    replies: [
      // 第 1 批首次：模型试图调 say_words → fork_tool_blocked
      toolCalls([{ id: "k1", name: "say_words", arguments: { text: "我收好了" } }, { id: "k2", name: "config", arguments: {} }]),
      // 第 1 批第二次：第 3 条缺一级情绪词
      textMsg(jsonOf(batch1, { noMood: [2] })),
      // 第 1 批自纠：合格
      textMsg(jsonOf(batch1)),
      // 第 2 批：合格
      (call) => {
        // 清单在 Fork 之前已按 jobId 登记齐全（12 张）
        const jobId = fx.harness.coordinator.listForChat(CHAT)[0]!.jobId;
        assert.deepEqual([...memeImportJobRefs(jobId)], refs);
        return textMsg(jsonOf(batch2));
      },
    ],
  });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  for (const [i, ref] of refs.entries()) writeImage(fx.mediaRoot, ref, i + 1);
  const { ctx } = ctxOf();
  const accepted = await tool.execute({ task: "把这些都收了", refs } as never, apiFor(), ctx);
  assert.match(text(accepted), /收到，12 张/);
  await waitFor(() => fx.settled.length === 1, "入库收尾");

  assert.equal(fx.calls.length, 4, "8 + 4 两批，第 1 批多一次拦截轮与一次自纠");
  for (const call of fx.calls) {
    assert.equal("systemPrompt" in call.context, false);
    assert.equal("tools" in call.context, false);
    assert.deepEqual(call.context.messages.slice(0, TRIMMED.length), TRIMMED, "每次请求前缀逐字节一致（蹭缓存）");
  }
  // 拦截轮：assistant 工具调用 + 两条 isError 的 fork_tool_blocked 紧随其后，且仍在同前缀之后
  const blockedTail = fx.calls[1]!.context.messages.slice(TRIMMED.length);
  assert.equal(blockedTail.length, 4);
  assert.equal(blockedTail[2]!.role, "toolResult");
  assert.equal((blockedTail[2] as ToolResultMessage).toolName, "say_words");
  assert.equal((blockedTail[2] as ToolResultMessage).isError, true);
  assert.match(JSON.stringify((blockedTail[2] as ToolResultMessage).content), /fork_tool_blocked/);
  assert.match(JSON.stringify((blockedTail[3] as ToolResultMessage).content), /fork_tool_blocked/);
  // 自纠轮：同前缀，任务尾部回放上一次输出 + 逐条错误
  const correction = fx.calls[2]!.context.messages[TRIMMED.length]!;
  const correctionText = taskTextOf(correction);
  assert.match(correctionText, /\[你上一次的输出\]/);
  assert.match(correctionText, /"items"/);
  assert.match(correctionText, /\[宿主校验\] 上一次输出不合格：\n- items\[2\]\.tags 至少一个一级情绪词/);
  assert.equal(imageCountOf(correction), 16, "自纠轮照样附本批 8 张 GIF × 2 帧");
  // 分批：第 2 批只有 4 张
  const task2 = fx.calls[3]!.context.messages[TRIMMED.length]!;
  assert.match(taskTextOf(task2), /本批第 2\/2 批/);
  assert.equal(imageCountOf(task2), 8);
  assert.match(taskTextOf(fx.calls[0]!.context.messages[TRIMMED.length]!), /本批第 1\/2 批/);

  // 宿主确定性循环 addMeme：12 张全部入库（md5 互不相同）
  assert.equal(fx.settled[0]!.status, "ok");
  assert.deepEqual([...fx.settled[0]!.added], refs);
  assert.equal(fx.settled[0]!.duplicates.length, 0);
  assert.equal(fx.settled[0]!.failed.length, 0);
  assert.equal(loadMemeIndex(fx.mediaRoot).length, 12);
  const entry = loadMemeIndex(fx.mediaRoot).find((e) => e.caption === "梗0")!;
  assert.deepEqual(entry.tags, ["开心", "词0"]);
  // 回注：宿主渲染的汇总（不是模型原文），verifiedUrls 恒空
  assert.equal(fx.harness.submitted.length, 1);
  assert.match(String(fx.harness.submitted[0]!.content), /入库 12 张：inbound\/0\.gif、inbound\/1\.gif/);
  assert.equal(fx.harness.submitted[0]!.pendingSeenUrls, undefined);
  assert.equal(fx.harness.submitted[0]!.trigger.messageId, 8001, "originMsgId 进回注轮供引用");
  // finally：jobId 清单已清理；用量逐批落账后槽位释放
  assert.equal(memeImportJobRefs(fx.settled[0]!.jobId).length, 0);
  assert.equal(fx.harness.coordinator.inflightCount(), 0);
});

test("重复 / 看不了 / 自纠仍不合格分别计：重复不入库、看不了的不进清单、自纠失败按条计失败；全部重复按 ok、一张没入成按 failed 回注", async () => {
  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/a.gif", 1);
  writeImage(mediaRoot, "inbound/b.gif", 2);
  writeImage(mediaRoot, "inbound/broken.png", 3);
  // a 已在库里
  const harness = makeHarness();
  const fake = makeFakeModels([
    textMsg(jsonOf(["inbound/a.gif", "inbound/b.gif"])),
    textMsg(jsonOf(["inbound/a.gif", "inbound/b.gif"])),
    textMsg(jsonOf(["inbound/a.gif", "inbound/b.gif"], { noMood: [0, 1] })),
    textMsg(jsonOf(["inbound/a.gif", "inbound/b.gif"], { noMood: [1] })),
  ]);
  const stub = stubPrepare();
  const deps = {
    prompts: { ...prompts, messages: MESSAGES },
    mediaRoot,
    master: String(MASTER),
    chatKeyOf: () => CHAT,
    inlineVisionOn: () => true,
  } as unknown as DispatchMemeIngestDeps;
  const snapshot = { activeModel: MAIN_REF, thinkingLevel: "low", trimmedMessages: TRIMMED, removedTailCount: 1 } as const;
  const first = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-t1", task: "收", refs: ["inbound/a.gif", "inbound/b.gif"], snapshot, signal: new AbortController().signal,
    deps, models: fake.models, template: TEMPLATE, prepareBatch: stub.prepare,
  });
  assert.equal(first.outcome.status, "ok");
  assert.deepEqual([...first.added], ["inbound/a.gif", "inbound/b.gif"]);
  assert.equal(first.batches, 1);

  const second = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-t2", task: "收", refs: ["inbound/a.gif", "inbound/b.gif", "inbound/broken.png"], snapshot, signal: new AbortController().signal,
    deps, models: fake.models, template: TEMPLATE, prepareBatch: stub.prepare,
  });
  assert.equal(second.outcome.status, "ok", "全部重复也算 ok");
  assert.deepEqual([...second.duplicates], ["inbound/a.gif", "inbound/b.gif"]);
  assert.deepEqual(second.failed, [{ ref: "inbound/broken.png", reason: "看不了（压缩失败）" }]);
  assert.match(second.outcome.summary, /重复 2 张：inbound\/a\.gif、inbound\/b\.gif；1 张没收成：inbound\/broken\.png（看不了（压缩失败））/);
  assert.equal(memeImportJobRefs("job-t2").length, 3, "runMemeIngestSubagent 自身不清清单：清理由派单入口 finally 统一做");
  clearMemeImportJob("job-t2");
  assert.equal(memeImportJobRefs("job-t2").length, 0);

  const third = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-t3", task: "收", refs: ["inbound/a.gif", "inbound/b.gif"], snapshot, signal: new AbortController().signal,
    deps, models: fake.models, template: TEMPLATE, prepareBatch: stub.prepare,
  });
  assert.equal(third.outcome.status, "failed", "自纠两次都缺一级情绪词 → 一张没入成按失败回注");
  assert.equal(third.batches, 2, "首批 + 自纠 1 次，不再多");
  assert.equal(third.failed.length, 2);
  assert.match(third.outcome.summary, /items\[1\]\.tags 至少一个一级情绪词/, "自纠仍不合格时回注的是最后一次的逐条错误");
  assert.equal(third.outcome.verifiedUrls.length, 0);
  assert.equal(third.outcome.usage.length, 2, "两次 Fork 的用量都落账");
  for (const jobId of ["job-t1", "job-t3"]) clearMemeImportJob(jobId);
});

test("caption 模式（inlineVisionOn=false）：图注拼进任务文本、不附图块；看不了的图不入清单且计失败", async () => {
  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/a.gif", 1);
  writeImage(mediaRoot, "inbound/b.png", 2);
  const fake = makeFakeModels([textMsg(jsonOf(["inbound/a.gif"]))]);
  const stub = stubPrepare();
  const deps = { prompts: { ...prompts, messages: MESSAGES }, mediaRoot, chatKeyOf: () => CHAT, inlineVisionOn: () => false } as unknown as DispatchMemeIngestDeps;
  const result = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-cap", task: "收", refs: ["inbound/a.gif", "inbound/nope.png"], snapshot: { activeModel: MAIN_REF, thinkingLevel: "off", trimmedMessages: TRIMMED, removedTailCount: 1 },
    signal: new AbortController().signal, deps, models: fake.models, template: TEMPLATE, prepareBatch: async (refs, mode) => {
      assert.equal(mode, "caption");
      const prepared = await stub.prepare(refs, mode);
      return prepared.map((image) => (image.ref === "inbound/nope.png" ? { ref: image.ref, error: "看不了" } : image));
    },
  });
  assert.equal(result.outcome.status, "ok");
  const task = fake.calls[0]!.context.messages[TRIMMED.length]!;
  assert.equal(imageCountOf(task), 0);
  assert.match(taskTextOf(task), /图注：描述:inbound\/a\.gif/);
  assert.doesNotMatch(taskTextOf(task), /inbound\/nope\.png/);
  assert.equal(fake.calls[0]!.options!.reasoning, undefined, "thinkingLevel=off 不传 reasoning");
  assert.deepEqual(result.failed, [{ ref: "inbound/nope.png", reason: "看不了" }]);
  clearMemeImportJob("job-cap");
});

test("cancel 中止：settle none 不回注，清单照样清理；运行器超时按失败回注", async () => {
  const fx = makeFixture({
    replies: [
      ({ signal }) => new Promise<AssistantMessage>((resolve) => {
        signal!.addEventListener("abort", () => resolve(asst([], "aborted")));
        setTimeout(() => resolve(textMsg(jsonOf(["inbound/1.gif"]))), 2_000);
      }),
    ],
  });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  writeImage(fx.mediaRoot, "inbound/1.gif", 1);
  const { ctx } = ctxOf();
  await tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx);
  const job = fx.harness.coordinator.listForChat(CHAT)[0]!;
  assert.equal(job.kind, MEME_INGEST_SUBAGENT_KIND);
  assert.equal(memeImportJobRefs(job.jobId).length, 1);
  assert.equal(fx.harness.coordinator.cancel("qq:group:other", job.jobId), false, "他群取消不了");
  assert.equal(fx.harness.coordinator.cancel(CHAT, job.jobId), true);
  await waitFor(() => fx.settled.length === 1, "取消收尾");
  assert.equal(fx.settled[0]!.status, "aborted");
  assert.equal(fx.harness.submitted.length, 0, "中止不回注");
  assert.equal(memeImportJobRefs(job.jobId).length, 0, "finally 清理");
  assert.equal(fx.harness.coordinator.inflightCount(), 0);
});

test("cancel 落在分批之间（第 2 批预处理期）：第 1 批已入库结果保留、按 aborted 收尾且不再写第 2 批；addMeme 循环内每次落盘前查 signal", async () => {
  // 9 张 → [8, 1] 两批；第 1 批 Fork ok 并全部入库，第 2 批预处理期间 cancel
  const refs = Array.from({ length: 9 }, (_, i) => `inbound/g${i + 1}.gif`);
  const fx = makeFixture({
    replies: [textMsg(jsonOf(refs.slice(0, 8))), textMsg(jsonOf(refs.slice(8)))],
  });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  for (const [i, ref] of refs.entries()) writeImage(fx.mediaRoot, ref, i + 1);
  const stub = stubPrepare();
  let prepareCalls = 0;
  (fx.deps as unknown as { prepareBatch: typeof stub.prepare }).prepareBatch = async (...args: Parameters<typeof stub.prepare>) => {
    prepareCalls += 1;
    const out = await stub.prepare(...args);
    if (prepareCalls === 2) {
      const job = fx.harness.coordinator.listForChat(CHAT)[0]!;
      assert.equal(fx.harness.coordinator.cancel(CHAT, job.jobId), true, "第 2 批预处理期 cancel");
    }
    return out;
  };
  const { ctx } = ctxOf();
  await tool.execute({ task: "收", refs } as never, apiFor(), ctx);
  await waitFor(() => fx.settled.length === 1, "取消收尾");
  assert.equal(prepareCalls, 2, "第 2 批确实进了预处理");
  assert.equal(fx.calls.length, 1, "第 2 批不再起 Fork");
  // 修复前：第 2 批 pre-Fork 检查 break 后被当成「自纠仍不合格」计 failed(no_output)，整体按 ok 收尾（取消被流成成功）
  assert.equal(fx.settled[0]!.status, "aborted", "取消后按 aborted 收尾");
  assert.deepEqual([...fx.settled[0]!.added], refs.slice(0, 8), "第 1 批已入库结果原样保留（不被丢弃也不重写）");
  assert.equal(fx.settled[0]!.duplicates.length, 0);
  assert.deepEqual(fx.settled[0]!.failed, [], "取消不是入库失败，不得伪造 no_output 失败条目");
  assert.equal(loadMemeIndex(fx.mediaRoot).length, 8, "只落盘第 1 批 8 张");
  assert.equal(fx.harness.submitted.length, 0, "取消零回注");
  assert.equal(fx.harness.coordinator.inflightCount(), 0, "收尾后释槽");
  // 源码形态：addMeme 写入循环内每次落盘前都查 signal.aborted（cancel 在循环内到达时不再继续写盘）
  const src = readFileSync(join(ROOT, "src/subagents/meme-ingest/index.ts"), "utf8");
  const loopStart = src.indexOf("for (const item of accepted) {");
  assert.ok(loopStart > 0, "未找到 addMeme 写入循环");
  const loopEnd = src.indexOf("// 5. 汇总", loopStart);
  const loopBody = src.slice(loopStart, loopEnd);
  const guardIdx = loopBody.indexOf("input.signal.aborted");
  assert.ok(guardIdx > -1, "写入循环内必须有 signal.aborted 检查");
  assert.ok(guardIdx < loopBody.indexOf("addMeme("), "检查必须在 addMeme 落盘之前");
  assert.ok(!/addMeme\([\s\S]*addMeme\(/.test(loopBody) || loopBody.split("addMeme(").length - 1 === 1, "单次 addMeme 调用点，守卫在其前");
});

test("fromInbox 主人路径：后台确定性扫 meme-inbox（跳过符号链接 / 非图片，稳定排序）并按 jobId 登记；空目录按失败回注", async () => {
  const fx = makeFixture({
    replies: [
      () => {
        const jobId = fx.harness.coordinator.listForChat(CHAT)[0]!.jobId;
        assert.deepEqual([...memeImportJobRefs(jobId)], ["meme-inbox/a.png", "meme-inbox/b.png"]);
        return textMsg(jsonOf(["meme-inbox/a.png", "meme-inbox/b.png"]));
      },
    ],
  });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  writeImage(fx.mediaRoot, "meme-inbox/b.png", 1);
  writeImage(fx.mediaRoot, "meme-inbox/a.png", 2);
  writeFileSync(join(fx.mediaRoot, "meme-inbox", "notes.txt"), "不是图");
  symlinkSync(join(fx.mediaRoot, "meme-inbox", "a.png"), join(fx.mediaRoot, "meme-inbox", "link.png"));
  const { ctx } = ctxOf();
  const accepted = await tool.execute({ task: "收待收目录", fromInbox: true } as never, apiFor(), ctx);
  assert.match(text(accepted), /收到，… 张/);
  await waitFor(() => fx.settled.length === 1, "inbox 入库收尾");
  assert.equal(fx.settled[0]!.status, "ok");
  assert.deepEqual([...fx.settled[0]!.added], ["meme-inbox/a.png", "meme-inbox/b.png"]);
  assert.match(taskTextOf(fx.calls[0]!.context.messages[TRIMMED.length]!), /#1 meme-inbox\/a\.png\n#2 meme-inbox\/b\.png/);
  assert.doesNotMatch(taskTextOf(fx.calls[0]!.context.messages[TRIMMED.length]!), /link\.png|notes\.txt/);
  assert.equal(loadMemeIndex(fx.mediaRoot).length, 2);

  const empty = makeFixture({ replies: [] });
  const emptyTool = createDispatchMemeIngestTool(MANIFEST, empty.deps)!;
  await emptyTool.execute({ task: "收", fromInbox: true } as never, apiFor(), ctx);
  await waitFor(() => empty.settled.length === 1, "空目录收尾");
  assert.equal(empty.settled[0]!.status, "failed");
  assert.equal(empty.calls.length, 0, "没图不起 Fork");
  assert.equal(empty.harness.submitted.length, 1, "失败原因回注");
  assert.match(String(empty.harness.submitted[0]!.content), /没有能收的图片/);
});

test("同群同 kind 单飞：第二个派单同步回执 inflight 且不占槽", async () => {
  const fx = makeFixture({
    replies: [({ signal }) => new Promise<AssistantMessage>((resolve) => {
      signal!.addEventListener("abort", () => resolve(asst([], "aborted")));
      setTimeout(() => resolve(textMsg(jsonOf(["inbound/1.gif"]))), 1_500);
    })],
  });
  const tool = createDispatchMemeIngestTool(MANIFEST, fx.deps)!;
  writeImage(fx.mediaRoot, "inbound/1.gif", 1);
  const { ctx } = ctxOf();
  await tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx);
  assert.equal(await rejection(() => tool.execute({ task: "再收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_inflight"]);
  assert.equal(fx.calls.length, 1);
  await fx.harness.coordinator.stop();
  assert.equal(await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)), RECEIPTS["dispatch_meme_ingest_stopped"]);
});

test("默认取图实现：inline 用真实 PNG（sips 压缩）出块；caption 走注入的 describe 出图注、审核拦下计错误", async () => {
  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/real.png", 7);
  writeImage(mediaRoot, "inbound/real2.png", 8);
  const deps = { prompts, mediaRoot, chatKeyOf: () => CHAT } as unknown as DispatchMemeIngestDeps;
  const signal = new AbortController().signal;
  if (process.platform === "darwin") {
    const inline = await prepareMemeIngestBatch(["inbound/real.png", "inbound/real2.png", "inbound/missing.png"], "inline", signal, { mediaRoot, maxBytes: 10 * 1024 * 1024, deps });
    assert.equal(inline[0]!.blocks?.length, 1);
    assert.match(inline[0]!.blocks?.[0]?.mimeType ?? "", /^image\//);
    assert.ok((inline[0]!.blocks?.[0]?.data.length ?? 0) > 0);
    assert.equal(inline[1]!.blocks?.length, 1);
    assert.equal(inline[2]!.error, "看不了（压缩失败）");
  }
  const described: string[] = [];
  const caption = await prepareMemeIngestBatch(["inbound/real.png", "inbound/real2.png"], "caption", signal, {
    mediaRoot,
    maxBytes: 10 * 1024 * 1024,
    deps,
    describe: (async (_d, data) => {
      described.push(data.slice(0, 12));
      return described.length === 1 ? { ok: true, text: "一个点" } : { ok: false, reason: "filtered" };
    }) as never,
  });
  assert.equal(described.length, 2);
  assert.equal(caption[0]!.caption, "一个点");
  assert.equal(caption[1]!.error, "看不了（被内容审核拦下）");
  assert.ok(existsSync(join(mediaRoot, "inbound", "real.png")));
});

test("看图附件不落 var/fish.db：全程只读快照，不调用任何 Conversation 写方法", async () => {
  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/1.gif", 1);
  const fake = makeFakeModels([textMsg(jsonOf(["inbound/1.gif"]))]);
  const writes: string[] = [];
  const conv = {
    context: async () => ({ messages: PREFIX, entries: [] }),
    agent: async () => ({ model: MAIN_REF, thinkingLevel: "low" }),
  };
  for (const method of ["submit", "fork", "commit", "configure", "reset", "compact"]) {
    (conv as unknown as Record<string, unknown>)[method] = () => {
      writes.push(method);
      throw new Error(`不得调用 conv.${method}`);
    };
  }
  const deps = { prompts: { ...prompts, messages: MESSAGES }, mediaRoot, master: String(MASTER), chatKeyOf: () => CHAT, inlineVisionOn: () => true } as unknown as DispatchMemeIngestDeps;
  const result = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-ro", task: "收", refs: ["inbound/1.gif"], snapshot: { activeModel: MAIN_REF, thinkingLevel: "low", trimmedMessages: TRIMMED, removedTailCount: 1 },
    signal: new AbortController().signal, deps, models: fake.models, template: TEMPLATE, prepareBatch: stubPrepare().prepare,
  });
  assert.equal(result.outcome.status, "ok");
  assert.deepEqual(writes, []);
  assert.equal(readdirSync(join(mediaRoot, "memes")).filter((f) => f !== "index.json").length, 1, "唯一落盘点是 memes/ 库");
  clearMemeImportJob("job-ro");
});

test("宿主注入缝 prepareMemeIngestBatch 必须被派单入口采用（不再只认测试用的 prepareBatch 字段）", async () => {
  // 修复前：派单入口只读 deps.prepareBatch，宿主经 ToolPackageDeps.prepareMemeIngestBatch 注入的实现被静默忽略
  const fx = makeFixture({ inline: false, replies: [textMsg(jsonOf(["inbound/1.gif"]))] });
  writeImage(fx.mediaRoot, "inbound/1.gif", 1);
  const seen: string[] = [];
  const hostPrepare: MemeIngestPrepareBatch = async (refs, mode) => {
    seen.push(`${mode}:${refs.join(",")}`);
    return refs.map((ref) => ({ ref, caption: `宿主图注:${ref}` }));
  };
  const { prepareBatch: _dropped, ...rest } = fx.deps as unknown as Record<string, unknown>;
  const tool = createDispatchMemeIngestTool(MANIFEST, { ...rest, prepareMemeIngestBatch: hostPrepare } as unknown as DispatchMemeIngestDeps)!;
  await tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctxOf().ctx);
  await waitFor(() => fx.settled.length === 1, "收尾");
  assert.deepEqual(seen, ["caption:inbound/1.gif"], "宿主注入的取图实现必须被采用");
  const taskText = JSON.stringify(fx.calls[0]!.context.messages.at(-1)?.content ?? "");
  assert.ok(taskText.includes("宿主图注:inbound/1.gif"), `宿主图注拼进任务文本：${taskText.slice(0, 200)}`);
  assert.equal(fx.settled[0]!.status, "ok");
  // 测试注入 prepareBatch 仍优先
  const fx2 = makeFixture({ inline: false, replies: [textMsg(jsonOf(["inbound/1.gif"]))] });
  writeImage(fx2.mediaRoot, "inbound/1.gif", 1);
  const seen2: string[] = [];
  const tool2 = createDispatchMemeIngestTool(MANIFEST, {
    ...fx2.deps,
    prepareBatch: (async (refs: readonly string[], mode: string) => {
      seen2.push(`${mode}:${refs.join(",")}`);
      return refs.map((ref) => ({ ref, caption: `测试图注:${ref}` }));
    }) as MemeIngestPrepareBatch,
    prepareMemeIngestBatch: async () => {
      seen2.push("host");
      return [];
    },
  } as unknown as DispatchMemeIngestDeps)!;
  await tool2.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctxOf().ctx);
  await waitFor(() => fx2.settled.length === 1, "收尾");
  assert.deepEqual(seen2, ["caption:inbound/1.gif"], "显式 prepareBatch 优先于 prepareMemeIngestBatch");
});

test("caption 模式：视觉模型与兜底链按会话现解析（visionModelOf / visionFallbacksOf），/关看图 后显式失败不再强调视觉模型", async () => {
  const mediaRoot = mediaRootOf();
  writeImage(mediaRoot, "inbound/real.png", 7);
  const signal = new AbortController().signal;
  const captured: Array<{ visionModel?: { modelId: string }; visionFallbacks?: readonly { modelId: string }[] }> = [];
  const base = { prompts: { ...prompts, messages: MESSAGES }, mediaRoot, chatKeyOf: () => CHAT } as unknown as DispatchMemeIngestDeps;
  const sessionDeps = {
    ...base,
    visionModel: { provider: "g", modelId: "vision-global" },
    visionFallbacks: [{ provider: "g", modelId: "fb-global" }],
    visionModelOf: (conversationId: string) => ({ provider: "g", modelId: `vision-${conversationId}` }),
    visionFallbacksOf: (conversationId: string) => [{ provider: "g", modelId: `fb-${conversationId}` }],
  } as unknown as DispatchMemeIngestDeps;
  const described = await prepareMemeIngestBatch(["inbound/real.png"], "caption", signal, {
    mediaRoot,
    maxBytes: 10 * 1024 * 1024,
    deps: sessionDeps,
    conversationId: "qq:group-42",
    describe: (async (d) => {
      captured.push({ visionModel: d.visionModel, visionFallbacks: d.visionFallbacks });
      return { ok: true, text: "一个点" };
    }) as never,
  });
  assert.equal(described[0]!.caption, "一个点");
  assert.equal(captured[0]!.visionModel?.modelId, "vision-qq:group-42", "视觉模型按会话现解析（models.byGroup），不用全局静态值");
  assert.deepEqual(captured[0]!.visionFallbacks?.map((f) => f.modelId), ["fb-qq:group-42"], "视觉兜底链同样按会话现解析");
  // /关看图：caption 模式显式失败，零视觉请求（修复前会继续调 vision 描述，等于绕过主人的关图指令）
  let visionCalls = 0;
  const off = await prepareMemeIngestBatch(["inbound/real.png"], "caption", signal, {
    mediaRoot,
    maxBytes: 10 * 1024 * 1024,
    deps: sessionDeps,
    conversationId: "qq:group-42",
    lookDisabled: () => true,
    describe: (async () => {
      visionCalls += 1;
      return { ok: true, text: "不该被调用" };
    }) as never,
  });
  assert.equal(visionCalls, 0, "/关看图 后不得再调视觉模型");
  assert.equal(off[0]!.error, "看不了（已关看图）", "显式失败并说明原因");
  assert.equal(off[0]!.caption, undefined);
  // 未注入回调时缺省读宿主开关（inline 模式不受影响）
  if (process.platform === "darwin") {
    const inline = await prepareMemeIngestBatch(["inbound/real.png"], "inline", signal, { mediaRoot, maxBytes: 10 * 1024 * 1024, deps: sessionDeps, conversationId: "qq:group-42", lookDisabled: () => true });
    assert.equal(inline[0]!.blocks?.length, 1, "inline 模式不关心看图开关");
  }
});

test("跨批次总超时预算：前序批次已入库结果保留并随超时失败一并回注（绝不静默丢弃）", async () => {
  // 17 张 → [8, 8, 1] 三批；第 1 批正常入库 8 张，第 2 批 Fork 期间总预算（80ms）耗尽 → 运行器超时按失败收尾，
  // 但第 1 批 added 必须原样保留并随失败摘要一并回注（修复前：每批各 300s 硬超时、无跨批次总预算，摘要只有「超时」）
  const mediaRoot = mediaRootOf();
  const refs = Array.from({ length: 17 }, (_, i) => `inbound/t${i + 1}.gif`);
  for (const [i, ref] of refs.entries()) writeImage(mediaRoot, ref, i + 1);
  const fake = makeFakeModels([
    textMsg(jsonOf(refs.slice(0, 8))),
    ({ signal }) => new Promise<AssistantMessage>((resolve) => {
      signal!.addEventListener("abort", () => resolve(asst([], "aborted")));
      setTimeout(() => resolve(asst([], "aborted")), 1_500); // 修复前无总预算时的快速失败护栏
    }),
  ]);
  const deps = { prompts: { ...prompts, messages: MESSAGES }, mediaRoot, master: String(MASTER), chatKeyOf: () => CHAT, inlineVisionOn: () => true } as unknown as DispatchMemeIngestDeps;
  const result = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-budget", task: "收", refs, snapshot: { activeModel: MAIN_REF, thinkingLevel: "low", trimmedMessages: TRIMMED, removedTailCount: 1 },
    signal: new AbortController().signal, deps, models: fake.models, template: TEMPLATE, prepareBatch: stubPrepare().prepare,
    totalTimeoutMs: 80,
  });
  clearMemeImportJob("job-budget");
  assert.equal(result.outcome.status, "failed", "总预算耗尽按失败收尾（非 aborted：这是预算超时不是外部取消）");
  assert.match(result.outcome.summary, /超时/, `失败原因是超时：${result.outcome.summary}`);
  assert.match(result.outcome.summary, /入库 8 张/, `失败摘要必须带上前序已入库汇总：${result.outcome.summary}`);
  assert.ok(result.outcome.summary.includes("inbound/t1.gif") && result.outcome.summary.includes("inbound/t8.gif"), `带上已入库文件清单：${result.outcome.summary}`);
  assert.ok(!result.outcome.summary.includes("inbound/t9.gif"), "未入库的不得出现在已入库清单");
  assert.deepEqual([...result.added], refs.slice(0, 8), "第 1 批已入库 8 张原样保留");
  assert.equal(result.batches, 2, "第 3 批不再起 Fork");
  assert.equal(fake.calls.length, 2);
  assert.equal(loadMemeIndex(mediaRoot).length, 8, "只落盘第 1 批");
  // 预算充足时行为不变：单批正常 ok，summary 只有入库汇总
  const okFake = makeFakeModels([textMsg(jsonOf(refs.slice(0, 2)))]);
  const ok = await runMemeIngestSubagent({
    conversationId: CONV, jobId: "job-budget-ok", task: "收", refs: refs.slice(0, 2), snapshot: { activeModel: MAIN_REF, thinkingLevel: "low", trimmedMessages: TRIMMED, removedTailCount: 1 },
    signal: new AbortController().signal, deps, models: okFake.models, template: TEMPLATE, prepareBatch: stubPrepare().prepare,
  });
  clearMemeImportJob("job-budget-ok");
  assert.equal(ok.outcome.status, "ok");
  assert.doesNotMatch(ok.outcome.summary, /超时/);
});

test("派单 chatKey fail-closed（F-f5fbd233b714）：chatKeyOf 未注入 / 返回空 / 吐回裸 conversationId / 非法键一律同步拒单（复用「拿不到当前会话」回执），裸 conversationId 绝不进协调器", async () => {
  const bads: Array<undefined | ((conversationId: string) => string | undefined)> = [undefined, () => undefined, (convKey) => convKey, () => "", () => "not a chat key"];
  for (const chatKeyOf of bads) {
    const fx = makeFixture({ replies: [textMsg(jsonOf(["inbound/1.gif"]))] });
    writeImage(fx.mediaRoot, "inbound/1.gif", 1);
    const tool = createDispatchMemeIngestTool(MANIFEST, { ...fx.deps, chatKeyOf } as never)!;
    const { ctx } = ctxOf();
    assert.equal(
      await rejection(() => tool.execute({ task: "收", refs: ["inbound/1.gif"] } as never, apiFor(), ctx)),
      RECEIPTS["dispatch_meme_ingest_no_conv"],
      `chatKeyOf=${String(chatKeyOf)}`,
    );
    assert.equal(fx.harness.coordinator.inflightCount(), 0, "fail-closed 拒单不占槽");
    assert.equal(fx.harness.coordinator.listForChat(CONV).length, 0, "裸 conversationId 绝不成为协调器 chatKey（幽灵群会话）");
    assert.equal(fx.calls.length, 0, "拒单不起表情包入库子代理");
  }
});
