/**
 * 异步子代理全链路端到端集成测试（Plan Task 14 / Review Focus #1–#5）。
 *
 * 与 test/async-jobs.test.ts（协调器 + 假 outcome）、test/subagent-*.test.ts（单个内核 + 假 deps）不同，
 * 这里跑的是真实链路：真实 openFish + 真实主鱼工具面（6 个 dispatch_* + job_control，主鱼模型 mock 真的调工具）
 * + 真实 AsyncJobCoordinator + 真实子代理内核（runCleanSubagent / runForkSubagent）+ 真实新闻 Agent
 * + 真实 outbox / fish.outbound / 用量账本。只 mock 两样：models.streamSimple 与网络 IO（globalThis.fetch）。
 *
 *  ① 调研：主鱼当轮秒回 → 在途期间群友照常聊天（user 尾段带已清洗 [在途任务]）→ job_control 能看到在途任务
 *     → 完成时遇忙排队、空闲后自动回注新轮（trigger.userId 空、带 originMsgId 引用、主人工具被拒、
 *     say_words 只放行 verifiedUrls、摘要里未核验 URL 拒发）→ 子代理用量写入账本。
 *  ② 画师双态：成功直发 outbox 并落 fish.outbound（不唤醒主鱼）；失败脱敏回注开新轮；/draw 机械命令照常。
 *  ③ 表情包：主人派 Clean 多轮表情包管理员扫待收目录收图（独立 systemPrompt、任务帧只带 refs + 最近原话、越权工具被拦、
 *     零写主库、收尾清 jobId 清单）；非主人只能收本轮真实附过的 inbound/*（任意图片 / 动图，gifAutoCollect 只是提示开关）。
 *  ④ 新闻：独立 Agent 定时触发无 10 分钟冻结窗口、群聊不降级（news 角色模型）、改写完立即 outbox 并记 fish.outbound。
 *  ⑤ 停机：stopAsyncJobs 先于 drainOnStop，在途任务全部中止且零回注。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-async-e2e-"));
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
const MEDIA_ROOT = join(RT_HOME, "media");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(join(MEDIA_ROOT, "meme-inbox"), { recursive: true });
mkdirSync(join(MEDIA_ROOT, "inbound"), { recursive: true });

// ── 可用的最小图片：纯色 PNG（>1KB，跨过 gpt 通道的 gpt_image_too_small 门槛）与 GIF89a ──────────────
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]!) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** side×side 的 8 位 RGB 纯色 PNG。 */
function solidPng(side: number, rgb: readonly [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  // 伪随机像素（LCG）：deflate 压不动，稳定超过 gpt 通道 1KB 的 gpt_image_too_small 门槛
  const raw = Buffer.alloc(side * (side * 3 + 1));
  let seed = (rgb[0]! << 16) | (rgb[1]! << 8) | rgb[2]!;
  for (let y = 0; y < side; y++) {
    const rowStart = y * (side * 3 + 1);
    for (let x = 0; x < side * 3; x++) {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      raw[rowStart + 1 + x] = (seed >>> 16) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const CAT_PNG = solidPng(32, [0x33, 0x66, 0xff]);
const DOG_PNG = solidPng(32, [0xff, 0x99, 0x00]);
const DRAWN_PNG = solidPng(32, [0xcc, 0x44, 0x44]);
const GIF_BYTES = Buffer.concat([
  Buffer.from("GIF89a", "ascii"),
  Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]),
  Buffer.from([0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00]),
  Buffer.from([0x3b]),
]);
writeFileSync(join(MEDIA_ROOT, "meme-inbox", "cat.png"), CAT_PNG);
writeFileSync(join(MEDIA_ROOT, "meme-inbox", "dog.png"), DOG_PNG);
writeFileSync(join(MEDIA_ROOT, "inbound", "cat.gif"), GIF_BYTES);

// 新闻时点：今天 00:00 与「现在 - 30 分钟」取晚者，落在调度器 2h 补跑窗内（启动即补跑，不等真实定时）
const newsSlot = ((): string => {
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes() - 30);
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const pick = at < midnight ? midnight : at;
  return `${String(pick.getHours()).padStart(2, "0")}:${String(pick.getMinutes()).padStart(2, "0")}`;
})();

// 隔离环境：纯 API key 本地 provider（地址指向 discard 端口，网络全部由下方 fetch mock 承接）
const modelEntry = (id: string) => ({ id, input: ["text", "image"], reasoning: true, contextWindow: 128000, maxTokens: 8192, thinkingLevelMap: { off: "off", low: "low" } });
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: {
      main: { provider: "p-cloud", model: "m-cloud" },
      vision: { provider: "p-cloud", model: "m-cloud" },
      research: { provider: "p-cloud", model: "m-research" },
      drawer: { provider: "p-cloud", model: "m-drawer" },
      news: { provider: "p-cloud", model: "m-news" },
    },
    providers: {
      "p-cloud": { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: ["m-cloud", "m-research", "m-drawer", "m-news"].map(modelEntry) },
      // draw_remote 的 gpt 通道：provider 条目名固定为 cliproxyapi-codex（auth.json 同名凭据）
      "cliproxyapi-codex": { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [modelEntry("gpt-image-test")] },
    },
  }, null, 2),
);
writeFileSync(
  join(RT_ROOT, "config", "auth.json"),
  JSON.stringify({
    "p-cloud": { type: "api_key", key: "sk-cloud" },
    deepseek: { type: "api_key", key: "sk-search-secret" },
    "cliproxyapi-codex": { type: "api_key", key: "sk-codex-secret" },
  }),
  { mode: 0o600 },
);
writeFileSync(
  join(RT_ROOT, "fish.config.json"),
  JSON.stringify({
    thinking: true,
    compact: { maxTokens: 900_000 },
    gifAutoCollect: true,
    drawRemote: { enabled: true, provider: "gpt", models: { gpt: "gpt-image-test" } },
    news: {
      at: newsSlot,
      targetGroup: "111",
      topics: [{ name: "AI", sources: ["zhihu_daily"], keywords: ["AI", "大模型"], exclude: [] }],
      perTopicInput: 5,
      perTopicOutput: 2,
    },
  }),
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
  SANDBOX_URL: process.env.SANDBOX_URL,
};
process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.PROMPT_ROOT = join(ROOT, "prompt");
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = MEDIA_ROOT;
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");
process.env.YUGANG_CONTAINER = "1";
process.env.GROUPS = "111,222";
process.env.MASTER_QQ = "10001";
// 新闻编辑的沙盒自主翻阅模式需要 sidecar（SANDBOX_URL）：e2e 没有沙盒，显式清掉保证走内联清单（降级路径由 news-agent 单测覆盖）
delete process.env.SANDBOX_URL;

// ── 网络 IO mock：所有 fetch 都在这里应答，零外网 ─────────────────────────────────────────────
const fetchLog: string[] = [];
let drawFail = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  fetchLog.push(url);
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://api.deepseek.com/v1/tools/search")) {
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer sk-search-secret", "search 用 auth.json 的 deepseek key");
    return json({
      results: [
        { title: "大模型周报：本周新发布", url: "https://ok.test/1", summary: "本周有多家厂商发布新模型。", date: "2026-12-15" },
        { title: "脏链接被丢弃", url: "javascript:alert(1)", summary: "" },
      ],
    });
  }
  if (url.startsWith("http://127.0.0.1:9/v1/images/generations")) {
    if (drawFail) return json({ error: { message: "upstream exploded key=sk-codex-secret at /Users/secret/ctx" } }, 500);
    return json({ data: [{ b64_json: DRAWN_PNG.toString("base64") }] });
  }
  if (url.startsWith("https://news-at.zhihu.com/api/4/news/latest")) {
    // 知乎日报日期取真实今天：客户端带 72h 机械时效闸，写死历史日期会被整源判为过期旧闻
    const today = new Date();
    const pad = (n: number): string => String(n).padStart(2, "0");
    return json({
      date: `${today.getFullYear()}${pad(today.getMonth() + 1)}${pad(today.getDate())}`,
      stories: [
        { id: 101, title: "AI 大模型再突破：新架构省一半算力", url: "https://daily.zhihu.com/story/101", hint: "AI" },
        { id: 102, title: "大模型推理成本降至十分之一", url: "https://daily.zhihu.com/story/102", hint: "AI" },
      ],
    });
  }
  throw new Error(`e2e 未预期的网络请求：${url}`);
}) as typeof fetch;

const ctx = BACKGROUND_CONTEXT;
const state = await import("../src/app/state.ts");
const runtime = await import("../src/app/runtime.ts");
const { createMessageCtx } = await import("../src/inbound/pipeline.ts");
const { OutboxDoc } = await import("../src/store.ts");
const { MEMORY_SUBAGENT_RESULT_KIND } = await import("../src/compact.ts");
const { memeImportJobRefs } = await import("../src/tools/meme_import/shared.ts");
const { seenLinksOf } = await import("../src/egress/seen-links.ts");
const { isTriggeredByMaster } = await import("../src/tools/fs-shared.ts");
const toolMessages = (name: string): Record<string, string> => JSON.parse(readFileSync(join(ROOT, "src", "tools", name, "messages.json"), "utf8")) as Record<string, string>;
const RESEARCH_MSG = toolMessages("dispatch_research");
const MEME_MSG = toolMessages("dispatch_meme_ingest");
const { renderTemplate } = await import("../src/prompt/index.ts");
/** 表情包管理员的装配包（agents/meme-ingest/）：systemPrompt 原文与工具面顺序。 */
const MEME_MANAGER_SYSTEM = readFileSync(join(ROOT, "agents", "meme-ingest", "system.md"), "utf8").trim();
const MEME_MANAGER_TOOL_NAMES = (JSON.parse(readFileSync(join(ROOT, "agents", "meme-ingest", "tools.json"), "utf8")) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
const MEME_MANAGER_MASTER_ONLY = ["meme_inbox_scan", "meme_remove"];

type RoundTrigger = import("../src/tools/types.ts").RoundTrigger;

for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

after(async () => {
  await runtime.stopNews();
  await runtime.stopAsyncJobs();
  await runtime.closeFish();
  globalThis.fetch = realFetch;
  rmSync(WORK, { recursive: true, force: true });
});

// ── 模型 mock：按 model.id 分流（主鱼 / 调研 / 画师 / 新闻），表情包管理员按工具面识别、视觉描述按 ctx 形态识别 ──────
interface ToolResultView { name: string; text: string; isError: boolean }
interface ModelCall {
  model: string;
  /** 表情包管理子代理调用（Clean：独立 systemPrompt + 含 meme_add 的工具面）。 */
  isManager: boolean;
  /** 视觉描述调用（describeImage：ctx 只有 messages，带图块）。 */
  isVision: boolean;
  ctxKeys: string[];
  systemCount: number;
  systemPrompt: string;
  toolNames: string[];
  text: string;
  results: ToolResultView[];
  messages: unknown[];
  subId: string | undefined;
  trigger: RoundTrigger | undefined;
  seen: string[];
}
const modelCalls: ModelCall[] = [];
const submitLog: Array<{ convId: string; id: string; entry?: { kind: string }; content: unknown }> = [];
const sends: Array<{ args: unknown[] }> = [];
const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>();
const script = { managerTryForbiddenOnce: false, nonMasterRef: "inbound/cat.gif", manifestDuringRun: undefined as readonly string[] | undefined };

/** 给某个模型的下一次调用挂门：该调用停在模型处直到 release()。 */
function armGate(modelId: string): { release: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  gates.set(modelId, { promise, resolve });
  return { release: () => { gates.delete(modelId); resolve(); } };
}

/** stopReason 按内容推导：带 toolCall 块 = toolUse（pi-durable 才会执行），否则 stop。 */
function assistantMsg(model: { provider: string; id: string }, content: AssistantMessage["content"], stopReason?: AssistantMessage["stopReason"]): AssistantMessage {
  const derived: AssistantMessage["stopReason"] = stopReason ?? (content.some((block) => block.type === "toolCall") ? "toolUse" : "stop");
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: model.provider,
    model: model.id,
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: derived,
    timestamp: Date.now(),
  };
}
let callSeq = 0;
/** toolCall id 必须全局唯一：say_words 的 outbox 幂等键由它派生，重名会被 sentStore 当成重放吞掉。 */
const toolCall = (name: string, args: Record<string, unknown>) => [{ type: "toolCall", id: `tc-${name}-${++callSeq}`, name, arguments: args }] as unknown as AssistantMessage["content"];
/** 子代理 / Fork 的纯文本收尾（不经出口工具）。 */
const say = (text: string) => [{ type: "text", text }] as unknown as AssistantMessage["content"];
/** 主鱼开口：必须经 say_words 出口工具。 */
const sayWords = (text: string) => toolCall("say_words", { replies: [{ messages: [text] }] });

function lastUserText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; content?: unknown };
    if (message?.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((block) => (block as { text?: string }).text ?? "").join("\n");
  }
  return "";
}
function toolResultsThisTurn(messages: unknown[]): ToolResultView[] {
  const list = messages as Array<{ role?: string; toolName?: string; content?: unknown; isError?: boolean }>;
  let lastUser = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  return list.slice(lastUser + 1).filter((m) => m.role === "toolResult").map((m) => ({
    name: String(m.toolName),
    text: Array.isArray(m.content) ? m.content.map((b) => (b as { text?: string }).text ?? "").join("\n") : String(m.content),
    isError: m.isError === true,
  }));
}

const VERIFIED_URL = "https://ok.test/1";
const UNVERIFIED_URL = "https://evil.test/unverified";

/** 主鱼：按当轮 user 尾段与已到达的工具结果决定下一步（真实工具面，工具真的被 pi-durable 执行）。 */
function mainFishReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  const text = call.text;
  const results = call.results;
  // 每轮唯一后缀：say_words 有同文去重（「刚说过一样的话」），同一句话不能跨轮复用
  const tag = `［${call.trigger?.messageId ?? "?"}］`;
  const said = results.some((r) => r.name === "say_words" && !r.isError);
  if (said) return assistantMsg(model, say("完事"), "stop"); // 已开口：纯文本收尾，不再占出口额度
  if (text.includes("[子代理回执]") && !text.includes("查一下最近大模型的新闻")) {
    return assistantMsg(model, sayWords(`收好了 ${tag}`));
  }
  if (text.includes("[子代理回执]")) {
    // 调研回注轮三连：主人专属派单（dispatch_meme_ingest 收件箱；watch 已于 2026-12-22 迁出工具面）→ 带未核验链接 → 只带已核验链接
    if (!results.some((r) => r.name === "dispatch_meme_ingest")) {
      return assistantMsg(model, toolCall("dispatch_meme_ingest", { task: "把收件箱里的图收进表情包库", fromInbox: true }));
    }
    // 回注轮没被 @：say_words 单条最多 4 段（按标点 / 空格切），这里恰好 4 段
    if (!results.some((r) => r.name === "say_words")) return assistantMsg(model, sayWords(`查到了 ${VERIFIED_URL} 另附 ${UNVERIFIED_URL}`));
    return assistantMsg(model, sayWords(`查到了 ${VERIFIED_URL}`));
  }
  if (results.length > 0) {
    const last = results[results.length - 1]!;
    switch (last.name) {
      case "dispatch_research": return assistantMsg(model, sayWords(`收到，这就去查 ${tag}`));
      case "dispatch_draw": return assistantMsg(model, sayWords(`好，画着呢 ${tag}`));
      case "dispatch_meme_ingest": return assistantMsg(model, sayWords(`收着了 ${tag}`));
      case "job_control": return assistantMsg(model, sayWords(`有一个在查 ${tag}`));
      default: return assistantMsg(model, say("完事"), "stop");
    }
  }
  if (text.includes("帮我查查")) return assistantMsg(model, toolCall("dispatch_research", { task: "查一下最近大模型的新闻" }));
  if (text.includes("来一张")) return assistantMsg(model, toolCall("dispatch_draw", { prompt: "一只橘猫趴在键盘上", mode: "remote" }));
  if (text.includes("待收目录")) return assistantMsg(model, toolCall("dispatch_meme_ingest", { task: "把收件箱里的图收成表情", fromInbox: true }));
  if (text.includes("收录这张动图")) return assistantMsg(model, toolCall("dispatch_meme_ingest", { task: "收录本轮动图", refs: [script.nonMasterRef] }));
  if (text.includes("看看任务")) return assistantMsg(model, toolCall("job_control", { action: "list" }));
  return assistantMsg(model, sayWords(`在的，忙着呢 ${tag}`));
}

/** 调研子代理：先 search（真实 fetch mock）再出结论；结论里混一条未核验链接考验 say_words。 */
function researchReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  if (call.results.length === 0) return assistantMsg(model, toolCall("search", { query: "大模型 新闻" }));
  return assistantMsg(model, say(`调研结论：本周多家厂商发布新模型。参考 ${VERIFIED_URL} 另见 ${UNVERIFIED_URL}`), "stop");
}

/** 画师子代理：调 draw_remote（真实 fetch mock）；工具报错后以文本收尾（失败路径）。 */
function drawerReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  if (call.results.length === 0) return assistantMsg(model, toolCall("draw_remote", { prompt: "一只橘猫趴在键盘上" }));
  const last = call.results[call.results.length - 1]!;
  return assistantMsg(model, say(last.isError ? "画不了" : "画好了"), "stop");
}

/** 新闻子代理（内联清单模式）：读候选清单后直接 submit_news_digest；候选行形如 `[n] (来源 · 日期) 标题 — 简介`，sourceRef 原样回引、标题去掉来源日期前缀作 summary（只选首条，其余候选不得进播报）。 */
function newsReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  if (call.results.length > 0) return assistantMsg(model, say("播报已提交"), "stop");
  const topic = /## (\S[^\n]*)/.exec(call.text)?.[1]?.trim() ?? "AI";
  const items = [...call.text.matchAll(/^\[(\d+)\] (.+)$/gm)].slice(0, 1).map((m) => ({ summary: m[2]!.replace(/^\([^)]*\) /, "").slice(0, 30), sourceRef: m[1]! }));
  return assistantMsg(model, toolCall("submit_news_digest", { sections: [{ topic, items }], closing: "今天就这些" }));
}

/** 视觉描述（describeImage）：ctx 只有 messages 且带图块，不传 systemPrompt / tools；图注是外部不可信文本。 */
function visionReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  assert.equal(call.systemPrompt, "", "视觉描述不带 systemPrompt");
  assert.deepEqual(call.toolNames, [], "视觉描述不带工具");
  return assistantMsg(model, say(`图注：这是一张方块风格的小图 ${call.messages.length}`), "stop");
}

/**
 * 表情包管理子代理（Clean 多轮）：按已到达的工具结果推进——扫待收目录（fromInbox 帧）→ 逐张 look → 逐张 meme_add → 总结。
 * 非主人任务先试一次越权的 meme_remove（工具面里没有它，运行器机械拦下）；GIF 看不了（没 ffmpeg）就如实收尾。
 */
function memeManagerReply(model: { provider: string; id: string }, call: ModelCall): AssistantMessage {
  const results = call.results;
  const done = (name: string) => results.some((r) => r.name === name);
  const lastText = (name: string) => results.filter((r) => r.name === name).at(-1)?.text ?? "";
  if (results.length === 0 && script.managerTryForbiddenOnce) {
    script.managerTryForbiddenOnce = false;
    return assistantMsg(model, toolCall("meme_remove", { file: "nope.png" }), "toolUse");
  }
  if (results.some((r) => r.text.includes("unknown_tool")) && results.length === 1) {
    // 越权工具被拦下后回到正轨：按首轮处理
    if (call.text.includes("meme_inbox_scan")) return assistantMsg(model, toolCall("meme_inbox_scan", {}), "toolUse");
  }
  if (call.text.includes("meme_inbox_scan") && !done("meme_inbox_scan")) return assistantMsg(model, toolCall("meme_inbox_scan", {}), "toolUse");
  if (done("meme_inbox_scan") && !done("look")) {
    script.manifestDuringRun = memeImportJobRefs(latestMemeJobId());
    return assistantMsg(model, toolCall("look", { ref: "meme-inbox/cat.png" }), "toolUse");
  }
  if (done("meme_inbox_scan") && done("look") && lastText("look").includes("cat.png")) {
    return assistantMsg(model, toolCall("look", { ref: "meme-inbox/dog.png" }), "toolUse");
  }
  const refs = call.text.includes("meme_inbox_scan")
    ? ["meme-inbox/cat.png", "meme-inbox/dog.png"]
    : [.../^本次可收的图：(.+)$/m.exec(call.text)?.[1]?.split("、") ?? []];
  const looks = results.filter((r) => r.name === "look");
  if (looks.length > 0 && looks.some((r) => r.isError)) {
    return assistantMsg(model, say(`看不了：${looks.filter((r) => r.isError).map((r) => r.text).join("；")}`), "stop");
  }
  if (refs.length > 0 && !done("look")) return assistantMsg(model, toolCall("look", { ref: refs[0]! }), "toolUse");
  const added = results.filter((r) => r.name === "meme_add");
  if (added.length < refs.length) {
    const ref = refs[added.length]!;
    return assistantMsg(
      model,
      toolCall("meme_add", ref.endsWith("cat.png") ? { ref, caption: "蓝色方块猫：开心到发光", tags: ["开心", "猫", "方块"] } : ref.endsWith("dog.png") ? { ref, caption: "橙色方块狗：无语了", tags: ["无语", "狗"] } : { ref, caption: "动图猫：无语摊手", tags: ["无语", "猫", "动图"] }),
      "toolUse",
    );
  }
  return assistantMsg(model, say(`收好了：${added.map((r) => r.text).join("；")}`), "stop");
}

state.models.streamSimple = ((model: { provider: string; id: string }, streamCtx: unknown, opts?: unknown) => {
  const messages = (streamCtx as { messages?: unknown[] }).messages ?? [];
  const text = lastUserText(messages);
  const ctxKeys = Object.keys(streamCtx as object);
  const toolNames = ((streamCtx as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
  const isManager = toolNames.includes("meme_add");
  // pi-durable 的主鱼调用 ctx 也只有消息（system / tools 编码进 messages），子代理走 runCleanSubagent（systemPrompt + tools），
  // 视觉描述（describeImage）才是「无 systemPrompt / 无 tools / 零 system 消息」
  const hasSystemMessage = messages.some((m) => (m as { role?: string })?.role === "system");
  const isVision = !isManager && toolNames.length === 0 && !hasSystemMessage && String((streamCtx as { systemPrompt?: unknown }).systemPrompt ?? "") === "";
  const subId = submitLog.at(-1)?.id;
  const call: ModelCall = {
    model: model.id,
    isManager,
    isVision,
    ctxKeys,
    systemCount: (messages as Array<{ role?: string }>).filter((m) => m?.role === "system").length,
    systemPrompt: String((streamCtx as { systemPrompt?: unknown }).systemPrompt ?? ""),
    toolNames,
    text,
    results: toolResultsThisTurn(messages),
    messages,
    subId,
    trigger: subId !== undefined ? runtime.roundView.triggerOf(subId) : undefined,
    seen: subId !== undefined ? [...seenLinksOf(subId)] : [],
  };
  modelCalls.push(call);
  const gate = gates.get(model.id);
  if (gate) gates.delete(model.id);
  const stream = createAssistantMessageEventStream();
  void (async () => {
    void opts;
    if (gate) await gate.promise;
    let message: AssistantMessage;
    if (isManager) message = memeManagerReply(model, call);
    else if (isVision) message = visionReply(model, call);
    else if (model.id === "m-cloud") message = mainFishReply(model, call);
    else if (model.id === "m-research") message = researchReply(model, call);
    else if (model.id === "m-drawer") message = drawerReply(model, call);
    else if (model.id === "m-news") message = newsReply(model, call);
    else throw new Error(`e2e 未预期的模型：${model.id}`);
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end(message);
  })();
  return stream;
}) as unknown as typeof state.models.streamSimple;

const tracked = new WeakSet<Conversation>();
function trackSubmits(conv: Conversation): void {
  if (tracked.has(conv)) return; // 同一会话只包一层，否则一次 submit 记多条
  tracked.add(conv);
  const orig = conv.submit.bind(conv);
  (conv as unknown as { submit: unknown }).submit = async (input: { entry?: { kind: string }; content?: unknown }, c: unknown) => {
    const submission = await orig(input as never, c as never);
    submitLog.push({ convId: String(conv.id), id: String(submission.id), entry: input.entry, content: input.content });
    return submission;
  };
}
const contentText = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content));

async function tick(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`等待超时：${what}`);
    await tick(10);
  }
}
function readUsageLines(): Array<Record<string, unknown>> {
  const root = join(RT_HOME, "usage");
  const out: Array<Record<string, unknown>> = [];
  if (!existsSync(root)) return out;
  for (const day of readdirSync(root)) {
    const file = join(root, day, "usage.jsonl");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}
type OutboundEntry = { kind: string; data: { items?: string[]; media?: string } };
async function outboundsOf(conv: Conversation): Promise<OutboundEntry[]> {
  const view = await conv.context(ctx);
  return view.entries.filter((entry) => entry.kind === "fish.outbound") as never;
}
const sendsWithText = (needle: string): unknown[] => sends.filter((send) => JSON.stringify(send.args).includes(needle));
const memeFiles = (): string[] => readdirSync(join(MEDIA_ROOT, "memes")).filter((f) => f !== "index.json");
const managerCalls = (): ModelCall[] => modelCalls.filter((call) => call.isManager);
const mainCalls = (): ModelCall[] => modelCalls.filter((call) => call.model === "m-cloud" && !call.isManager && !call.isVision);

await runtime.bootRuntime();

// 观测协调器入队（不改行为）：每个任务的 chatKey / kind / originMsgId / brief 都从这里核对
const jobLog: Array<{ jobId: string; chatKey: string; kind: string; brief: string; originMsgId?: number | string }> = [];
{
  const coordinator = runtime.asyncJobs as unknown as { enqueue: (input: { chatKey: string; kind: string; brief: string; originMsgId?: number | string }) => { jobId: string } };
  const origEnqueue = coordinator.enqueue.bind(coordinator);
  coordinator.enqueue = (input) => {
    const handle = origEnqueue(input);
    jobLog.push({ jobId: handle.jobId, chatKey: input.chatKey, kind: input.kind, brief: input.brief, ...(input.originMsgId !== undefined ? { originMsgId: input.originMsgId } : {}) });
    return handle;
  };
}
function latestMemeJobId(): string {
  return jobLog.filter((job) => job.kind === "meme_ingest").at(-1)?.jobId ?? "";
}

for (const chatKey of ["qq:group:111", "qq:group:222", "qq:private:10001"]) {
  const adapter = state.registry.forChatKey(chatKey) as unknown as {
    groupInfo?: () => Promise<{ count: number }>;
    groupMembers?: () => Promise<Array<{ nickname: string; userId: string }>>;
    isConnected?: () => boolean;
    send?: (...args: unknown[]) => Promise<{ ok: boolean; messageIds: string[] }>;
    sendText?: (chatKey: string, items: string[], options?: unknown) => Promise<string[]>;
    sendImage?: (chatKey: string, file: string, options?: unknown) => Promise<string | undefined>;
  };
  if (!adapter) continue;
  // drainLoop 只冲在线平台：测试里没有 WS，显式声明在线
  adapter.isConnected = () => true;
  adapter.groupInfo = async () => ({ count: 2 });
  adapter.groupMembers = async () => [{ nickname: "群友", userId: "20002" }, { nickname: "主人", userId: "10001" }];
  adapter.send = async (...args: unknown[]) => {
    sends.push({ args });
    return { ok: true, messageIds: ["m-out"] };
  };
  adapter.sendText = async (chatKey: string, items: string[]) => {
    sends.push({ args: [chatKey, items] });
    return ["m-out"];
  };
  adapter.sendImage = async (chatKey: string, file: string) => {
    sends.push({ args: [chatKey, file] });
    return "m-img";
  };
}

const GROUP = "qq:group:222";
const PRIVATE = "qq:private:10001";
const NEWS_GROUP = "qq:group:111";
const roundText = (id: number, who: string, line: string) => `> 消息起始\n[m:${id}] ${who}: ${line}\n> 消息结束`;
const masterTrigger = (messageId: number): RoundTrigger => ({ messageId, mentionsBot: true, userId: 10001, kind: "answer" });
const friendTrigger = (messageId: number): RoundTrigger => ({ messageId, mentionsBot: true, userId: 20002, kind: "answer" });

// ───────────────────────────────── ① 调研 ─────────────────────────────────
test("① 调研：派单当轮秒回、在途期间照常聊天、遇忙排队空闲回注、回注轮防提权防洗白、用量入账", async () => {
  const conv = await runtime.conversationFor(GROUP);
  trackSubmits(conv);

  // 主人 @鱼：主鱼调 dispatch_research → 受理回执 → 当轮 say_words 收尾（子代理模型被门卡住，证明零阻塞）
  const researchGate = armGate("m-research");
  const before = submitLog.length;
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(1, "主人", "@鱼 帮我查查最近大模型的新闻"), trigger: masterTrigger(1), reply: false });
  assert.equal(submitLog.length, before + 1);
  await waitFor(() => sendsWithText("收到，这就去查").length >= 1, "派单当轮主鱼秒回，不等子代理");
  const jobs = runtime.asyncJobs.listForChat(GROUP);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.kind, "research");
  assert.equal(jobs[0]?.status, "running");
  const researchJobId = jobs[0]!.jobId;
  assert.deepEqual(jobLog.at(-1), { jobId: researchJobId, chatKey: GROUP, kind: "research", brief: "查一下最近大模型的新闻", originMsgId: 1 }, "调研任务登记：按群隔离、简述=任务、带原消息 id");

  // 在途期间群友 @鱼：照常起轮，user 尾段带 [在途任务]
  const inFlight = mainCalls().length;
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(2, "群友", "@鱼 在吗"), trigger: friendTrigger(2), reply: false });
  const chatCall = mainCalls()[inFlight]!;
  assert.ok(chatCall, "在途期间群友的轮必须到达模型");
  assert.ok(chatCall.text.includes("[在途任务]") && chatCall.text.includes("查一下最近大模型的新闻"), "在途尾段进入当轮 user 尾部");
  await waitFor(() => sendsWithText("在的，忙着呢").length >= 1, "在途期间主鱼照常聊天");
  assert.equal(runtime.asyncJobs.listForChat(GROUP)[0]?.status, "running");

  // 主人 @鱼 看看任务：job_control 能看到在途任务
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(3, "主人", "@鱼 看看任务"), trigger: masterTrigger(3), reply: false });
  const listCall = mainCalls().filter((call) => call.text.includes("看看任务")).at(-1)!;
  const listResult = listCall.results.find((r) => r.name === "job_control");
  assert.ok(listResult && !listResult.isError, "job_control list 成功");
  assert.ok(listResult!.text.includes("research") && listResult!.text.includes(researchJobId), "job_control 列出在途调研任务");
  await waitFor(() => sendsWithText("有一个在查").length >= 1, "job_control 回执后主鱼收尾");

  // 让群聊重新忙起来（门卡住一轮），此时放行调研 → 完成后只能排队
  const busyGate = armGate("m-cloud");
  const beforeBusy = modelCalls.length;
  const busyRound = runtime.submitRound({ chatKey: GROUP, conv, content: roundText(4, "群友", "@鱼 早"), trigger: friendTrigger(4), reply: false });
  await waitFor(() => modelCalls.length === beforeBusy + 1, "忙轮到达模型");
  assert.equal(runtime.isConversationBusy(conv.id), true);
  const submittedBeforeIdle = submitLog.length;
  researchGate.release();
  await waitFor(() => runtime.asyncJobs.pendingCount(GROUP) === 1, "调研完成但遇忙排队");
  assert.equal(runtime.asyncJobs.inflightCount(), 0, "在途已归零，结果在 pending");
  assert.ok(fetchLog.some((url) => url.startsWith("https://api.deepseek.com/v1/tools/search")), "调研子代理真的搜了（fetch mock）");
  assert.equal(submitLog.length, submittedBeforeIdle, "忙时不提交回注轮");
  busyGate.release();
  await busyRound;
  await waitFor(() => submitLog.length >= submittedBeforeIdle + 1, "空闲后自动回注新轮");
  const reinjection = submitLog.slice(submittedBeforeIdle).find((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND);
  assert.ok(reinjection, "回注轮必须提交");
  assert.equal(reinjection.convId, String(conv.id));

  // 回注轮：trigger.userId 空、messageId = originMsgId、seen-links 只含 verifiedUrls、主人专属派单被拒、未核验链接拒发、已核验放行
  await waitFor(() => sendsWithText(VERIFIED_URL).length >= 1, "只带已核验链接的 say_words 放行");
  await waitFor(() => runtime.asyncJobs.pendingCount(GROUP) === 0 && !runtime.isConversationBusy(conv.id), "回注轮收尾");
  const reinjCalls = mainCalls().filter((call) => call.subId === reinjection.id);
  assert.deepEqual(
    reinjCalls.map((call) => call.results.map((r) => `${r.name}:${r.isError ? "err" : "ok"}`)),
    [[], ["dispatch_meme_ingest:err"], ["dispatch_meme_ingest:err", "say_words:err"], ["dispatch_meme_ingest:err", "say_words:err", "say_words:ok"]],
    "主人专属派单被拒 → 带未核验链接被拒 → 只带已核验链接放行 → 纯文本收尾",
  );
  const observed = reinjCalls[0]!;
  assert.ok(observed.text.includes("[子代理回执]") && observed.text.includes("调研结论"), "回注正文带子代理结论");
  assert.equal(observed.trigger?.kind, "subagent_result");
  assert.equal(observed.trigger?.userId, undefined, "回注轮 trigger.userId 必空");
  assert.equal(observed.trigger?.messageId, 1, "回注轮引用派单原消息");
  assert.deepEqual([...(observed.trigger?.quoteIds ?? [])], ["1"]);
  assert.equal(isTriggeredByMaster({ master: "10001", chatKeyOf: () => GROUP }, String(conv.id), observed.trigger), false, "回注轮不得被视作主人");
  assert.deepEqual(observed.seen, [VERIFIED_URL], "seen-links 只含显式 verifiedUrls");
  assert.ok(reinjCalls[1]!.results[0]!.text.includes("只有主人能这样做"), "主人专属派单 dispatch_meme_ingest(fromInbox) 在回注轮被拒（dispatch_meme_ingest_master 回执）");
  assert.ok(reinjCalls[2]!.results.find((r) => r.name === "say_words")!.text.includes(UNVERIFIED_URL), "未核验链接被 say_words 拒发");
  assert.ok(!sendsWithText(UNVERIFIED_URL).length, "摘要里未核验的 URL 永不出境");
  assert.equal(seenLinksOf(reinjection.id).size, 0, "回注轮收尾后 seen-links 清理");
  assert.equal(runtime.roundView.triggerOf(reinjection.id), undefined);

  // 用量入账：subagent:research:<jobId>:<step>
  const usage = readUsageLines().find((line) => String(line.conv).startsWith(`subagent:research:${researchJobId}:`));
  assert.ok(usage, "子代理用量必须写入 var/usage/<day>/usage.jsonl");
  assert.equal(usage.chat, GROUP);
});

// ───────────────────────────────── ② 画师双态 + /draw 机械命令 ─────────────────────────────────
test("② 画师：成功直发 outbox + fish.outbound 且不唤醒主鱼；失败脱敏回注开新轮；/draw 机械命令照常", async () => {
  const conv = await runtime.conversationFor(GROUP);
  trackSubmits(conv);
  const outboundsBefore = (await outboundsOf(conv)).length;
  const submitsBefore = submitLog.length;

  // 成功路径：群友 @鱼 画一只 → dispatch_draw → 受理 → 主鱼收尾；画师直发
  const drawerGate = armGate("m-drawer");
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(10, "群友", "@鱼 来一张橘猫"), trigger: friendTrigger(10), reply: false });
  await waitFor(() => sendsWithText("好，画着呢").length >= 1, "派画当轮主鱼收尾");
  assert.equal(runtime.asyncJobs.listForChat(GROUP)[0]?.kind, "draw", "派单后画师在途");
  assert.equal(runtime.asyncJobs.listForChat(GROUP)[0]?.status, "running");
  drawerGate.release();
  await waitFor(() => sendsWithText("gen/").length >= 1, "画师成功直发");
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0, "直发后任务归零");
  const outbounds = await outboundsOf(conv);
  assert.equal(outbounds.length, outboundsBefore + 2, "派单轮的 say_words + 画师直发各落一条 fish.outbound");
  const delivered = outbounds.slice(outboundsBefore).find((entry) => entry.data.media?.startsWith("gen/"));
  assert.ok(delivered, "fish.outbound 里是 gen/ 作品");
  assert.deepEqual(delivered!.data.items, [], "直发只有图，不带文字");
  assert.equal(modelCalls.filter((call) => call.model === "m-drawer").length, 1, "成功路径画师恰一次出图模型调用：draw_remote 交付成功即终结早退，不再多跑收尾轮");
  assert.ok(fetchLog.some((url) => url.startsWith("http://127.0.0.1:9/v1/images/generations")), "gpt 通道真的 POST 了");
  assert.equal(submitLog.slice(submitsBefore).some((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND), false, "成功直发不回注");
  assert.equal(mainCalls().filter((call) => call.text.includes("[子代理回执]") && call.text.includes("画")).length, 0, "成功直发不唤醒主鱼");
  assert.equal(runtime.asyncJobs.inflightCount(), 0);

  // /draw 机械命令照常：主人在群里发 /draw reset → 走机械回执，不进模型，不碰协调器
  const modelBefore = modelCalls.length;
  const sendsBefore = sends.length;
  let nextCalled = false;
  await runtime.commandsStage(createMessageCtx({
    chatKey: GROUP, platform: "qq", kind: "group", groupId: "222", userId: "10001", nickname: "主人",
    text: "/draw reset", messageId: "60", mentionsBot: false, images: [], imageSegments: [], replyIds: [],
  } as never), async () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false, "机械命令被 commandsStage 吃掉");
  assert.equal(modelCalls.length, modelBefore, "/draw 不进模型");
  assert.equal(sends.length, sendsBefore + 1, "机械回执经 outbox 发出");
  assert.equal(runtime.asyncJobs.inflightCount(), 0, "协调器不受影响");

  // 失败路径：上游 500 → 画师工具报错 → 脱敏失败回注开新轮
  drawFail = true;
  const failBefore = submitLog.length;
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(11, "群友", "@鱼 来一张橘猫"), trigger: friendTrigger(11), reply: false });
  await waitFor(() => submitLog.slice(failBefore).some((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND), "失败回注开新轮");
  const failReinjection = submitLog.slice(failBefore).find((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND)!;
  const failText = contentText(failReinjection.content);
  assert.ok(failText.includes("HTTP 500"), "失败回注带上游状态");
  // 脱敏口径：凭据与本机路径（HOME / 仓库根 / 媒体目录 / 临时目录）绝不进回注；上游正文里的任意字符串不在此列
  for (const secret of ["sk-codex-secret", RT_HOME, RT_ROOT, MEDIA_ROOT, tmpdir()]) assert.ok(!failText.includes(secret), `失败回注不得含 ${secret}`);
  assert.ok(!failText.includes("sk-codex-secret"), "凭据已脱敏");
  const failCall = modelCalls.filter((call) => call.model === "m-drawer").at(-1)!;
  const drawerError = failCall.results.find((r) => r.name === "draw_remote")!;
  assert.ok(redacted(drawerError.text), "画师看到的是脱敏后的上游错误");
  assert.ok(drawerError.text.includes("HTTP 500"));
  await waitFor(() => mainCalls().some((call) => call.text.includes("[子代理回执]") && call.text.includes("HTTP 500")), "主鱼在回注轮里看到失败摘要");
  assert.ok(!sendsWithText("sk-codex-secret").length, "凭据永不出境");
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0, "失败任务收尾");
  drawFail = false;
});

/** 脱敏口径：凭据与本机路径（HOME / 仓库根 / 媒体目录 / 临时目录）绝不外泄。 */
function redacted(text: string): boolean {
  return !["sk-codex-secret", "sk-search-secret", RT_HOME, RT_ROOT, MEDIA_ROOT, tmpdir()].some((secret) => text.includes(secret));
}

// ───────────────────────────────── ③ 表情包：Clean 多轮表情包管理子代理 + 权限矩阵 ─────────────────────────────────
test("③ 表情包：主人派 Clean 多轮管理员扫待收目录收图（独立 systemPrompt / 任务帧 / 越权工具被拦 / 零写主库 / 清 jobId）；非主人收本轮动图（gifAutoCollect 已是提示开关）", async () => {
  // 2026-12-16 工具面瘦身：入库场景在群聊由主人派单；2026-12-17 表情包管理改造 Wave 0 把 dispatch_meme_ingest 移出 GROUP_ONLY_TOOL_NAMES，
  // Wave 1 Group A 把入库子代理改成 Clean 多轮管理员（不再 Context-Fork 转述整段会话前缀，任务帧只带本次 refs + 最近 15 条原话）；
  // 先等上一场景（画师失败回注）的群聊轮次彻底收尾，下面的「零写主库」计数才只含本场景的轮次
  const priv = await runtime.conversationFor(PRIVATE);
  assert.ok((await priv.agent(ctx)).tools.some((t) => t.name === "dispatch_meme_ingest"), "私聊会话工具面含 dispatch_meme_ingest（Wave 0 开放，不再被静态剔除）");
  const privBefore = submitLog.length;
  await runtime.submitRound({ chatKey: PRIVATE, conv: priv, content: roundText(19, "主人", "在吗"), trigger: masterTrigger(19), reply: false });
  assert.equal(runtime.asyncJobs.listForChat(PRIVATE).length, 0, "私聊不派单轮不入队");
  assert.equal(submitLog.slice(privBefore).some((entry) => entry.convId === String(priv.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND), false, "私聊不回注");

  const group = await runtime.conversationFor(GROUP);
  trackSubmits(group);
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0 && !runtime.isConversationBusy(group.id), "上一场景（画师失败回注）已收尾");
  const before = submitLog.length;
  const entriesBefore = (await group.context(ctx)).entries.length;
  const indexFile = join(MEDIA_ROOT, "memes", "index.json");
  assert.equal(existsSync(indexFile), false, "前置：库里还没有表情包");
  const managerBefore = managerCalls().length;

  await runtime.submitRound({ chatKey: GROUP, conv: group, content: roundText(20, "主人", "@鱼 把待收目录里的图收成表情"), trigger: masterTrigger(20), reply: false });
  await waitFor(() => sendsWithText("收着了").length >= 1, "派单当轮收尾");
  await waitFor(() => submitLog.slice(before).some((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND), "收图后回注");
  await waitFor(() => !runtime.isConversationBusy(group.id) && sendsWithText("收好了 ［20］").length >= 1, "回注轮收尾");
  const turns = managerCalls().slice(managerBefore);
  assert.ok(turns.length >= 5, "管理员多轮：扫目录 → 看 2 张 → 收 2 张 → 总结");
  for (const call of turns) {
    assert.deepEqual(call.ctxKeys, ["systemPrompt", "messages", "tools"], "Clean 子代理：独立 systemPrompt + 任务帧 + 极窄工具面，不借用任何会话前缀");
    assert.equal(call.systemPrompt, MEME_MANAGER_SYSTEM, "systemPrompt 是 agents/meme-ingest/system.md 原文");
    assert.equal(call.systemCount, 0, "messages 里没有 system 消息（system 只在 ctx.systemPrompt）");
    assert.ok(!call.systemPrompt.includes("把待收目录里的图收成表情"), "任务数据绝不进 systemPrompt");
    assert.ok(!call.text.includes("查一下最近大模型的新闻"), "任务帧不是会话前缀：不含前面场景的派单原话");
  }
  assert.deepEqual(turns[0]!.toolNames, MEME_MANAGER_TOOL_NAMES, "主人任务工具面 9 个全开");
  assert.equal((turns[0]!.messages as unknown[]).length, 1, "首轮只有任务帧一条 user 消息");
  const firstFrame = turns[0]!.text;
  assert.match(firstFrame, /^表情包管理任务\n派单身份：主人/, "任务帧标明派单身份");
  assert.ok(firstFrame.includes("把收件箱里的图收成表情"), "任务帧带主鱼转述的派单要求");
  assert.ok(firstFrame.includes("meme_inbox_scan"), "fromInbox 帧提示先扫目录");
  assert.ok(firstFrame.includes("一级情绪词"), "任务帧列出一级情绪词");
  assert.ok(turns.every((call) => call.toolNames.length === 9 || call.toolNames.length === 9), "主人每一轮工具面一致");

  // 入库结果：memes/index.json 两条、图片落 memes/、jobId 清单收尾清空
  assert.ok(existsSync(indexFile), "表情包索引已写入");
  const index = JSON.parse(readFileSync(indexFile, "utf8")) as Array<{ file: string; caption: string; tags: string[]; md5?: string }>;
  assert.equal(index.length, 2, "两张图都入库");
  assert.deepEqual(index.map((e) => e.caption).sort(), ["橙色方块狗：无语了", "蓝色方块猫：开心到发光"].sort(), "落库的是子代理写的描述");
  assert.ok(index.every((e) => typeof e.md5 === "string" && e.md5.length === 32), "每条都带 md5");
  assert.equal(memeFiles().length, 2, "图片文件落 memes/");
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0, "收图任务已收尾");
  const reinjection = submitLog.slice(before).find((entry) => entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND)!;
  const reinjectionText = contentText(reinjection.content);
  assert.ok(reinjectionText.includes("收好了：") && reinjectionText.includes("宿主核对") && reinjectionText.includes("入库 2 张"), "回注 = 模型总结 + 宿主核对的库变动清单");
  assert.ok(!reinjectionText.includes("https://"), "回注里没有链接（子代理从不核验 URL）");
  // jobId 清单：子代理 meme_inbox_scan 后登记扫出的 refs（宿主可观测），收尾后必须清空（没有残留 ref 可被下一轮伪造）
  const memeJob = jobLog.find((job) => job.kind === "meme_ingest" && job.chatKey === GROUP && job.originMsgId === 20)!;
  assert.ok(memeJob, "收图任务经协调器入队（群聊）");
  assert.equal(memeJob.originMsgId, 20, "收图任务带派单原消息 id");
  assert.deepEqual(script.manifestDuringRun, ["meme-inbox/cat.png", "meme-inbox/dog.png"], "任务期 jobId 清单已登记扫出的 refs");
  assert.deepEqual(memeImportJobRefs(memeJob.jobId), [], "任务收尾后 jobId 清单已清");

  // 零写主库：除两轮（派单轮 + 回注轮）自身的条目外，没有其它条目（子代理全程不写库）
  const entriesAfter = (await group.context(ctx)).entries;
  const added = entriesAfter.slice(entriesBefore);
  const kinds = added.map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === "fish.outbound").length, 2, "只有两次 say_words 写了 fish.outbound");
  assert.equal(kinds.some((k) => /meme|subagent/i.test(k) && k !== "fish.subagent_result"), false, "没有表情包子代理自身的条目");
  assert.equal(kinds.filter((k) => /subagent/i.test(k)).length, 1, "除那一条回注外没有任何 subagent 条目");
  assert.equal(added.filter((e) => e.kind === "fish.subagent_result").length, 1, "恰一条回注");

  // 权限矩阵：非主人（群友 20002）只能收本轮真实附过的 inbound/*（任意图片 / 动图，gifAutoCollect 不再是闸）
  const filesBefore = memeFiles().length;
  const reinjBefore = submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).length;
  // 本轮只有 cat.gif；模型拿 dog.gif 来 → not_this_round
  script.nonMasterRef = "inbound/dog.gif";
  await runtime.submitRound({ chatKey: GROUP, conv: group, content: roundText(30, "群友", "@鱼 收录这张动图"), trigger: friendTrigger(30), reply: false, gifRefs: ["inbound/cat.gif"] });
  let results = mainCalls().filter((call) => call.text.includes("收录这张动图")).at(-1)!.results;
  assert.ok(results.some((r) => r.name === "dispatch_meme_ingest" && r.isError && r.text.includes(renderTemplate(MEME_MSG["dispatch_meme_ingest_not_this_round"]!, { refs: "inbound/dog.gif" }))), "非本轮动图被拒");
  assert.equal(runtime.asyncJobs.listForChat(GROUP).length, 0, "被拒的派单不入队");
  // 本轮静态图（roundMediaRefsOf）→ 受理，不受 gifAutoCollect 限制（e2e 配置里 gifAutoCollect=true，但入口已不读它；单测覆盖 false）
  script.nonMasterRef = "inbound/dog.png";
  writeFileSync(join(MEDIA_ROOT, "inbound", "dog.png"), DRAWN_PNG); // 与待收目录里已入库的 dog.png 内容不同，才会真入库而不是撞 md5
  const managerBeforeStatic = managerCalls().length;
  await runtime.submitRound({ chatKey: GROUP, conv: group, content: roundText(31, "群友", "@鱼 收录这张动图"), trigger: friendTrigger(31), reply: false, gifRefs: ["inbound/cat.gif"], mediaRefs: ["inbound/cat.gif", "inbound/dog.png"] });
  results = mainCalls().filter((call) => call.text.includes("收录这张动图")).at(-1)!.results;
  assert.ok(results.some((r) => r.name === "dispatch_meme_ingest" && !r.isError && r.text.includes(renderTemplate(MEME_MSG["dispatch_meme_ingest_accepted"]!, { count: "1" }))), "本轮静态图受理（非主人、任意图片）");
  await waitFor(() => submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).length === reinjBefore + 1, "静态图任务收尾后回注");
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0, "静态图收图任务收尾");
  const staticTurns = managerCalls().slice(managerBeforeStatic);
  assert.ok(staticTurns.length >= 3, "非主人任务多轮跑完");
  assert.deepEqual(staticTurns[0]!.toolNames, MEME_MANAGER_TOOL_NAMES.filter((name) => !MEME_MANAGER_MASTER_ONLY.includes(name)), "非主人工具面 7 个：没有 meme_remove / meme_inbox_scan");
  assert.match(staticTurns[0]!.text, /派单身份：群友/, "任务帧标明群友身份");
  assert.equal(memeFiles().length, filesBefore + 1, "本轮静态图入库");
  const staticReinjection = submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).at(-1)!;
  assert.ok(contentText(staticReinjection.content).includes("入库 1 张"), "非主人任务同样回注宿主核对清单");

  // 非主人越权：子代理先试 meme_remove（工具面里没有）→ 运行器机械拦下 → 回到正轨；本轮动图 GIF 看不看得成取决于机器有没有 ffmpeg
  const reinjBeforeGif = submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).length;
  const managerBeforeGif = managerCalls().length;
  const filesBeforeGif = memeFiles().length;
  script.managerTryForbiddenOnce = true;
  script.nonMasterRef = "inbound/cat.gif";
  await runtime.submitRound({ chatKey: GROUP, conv: group, content: roundText(32, "群友", "@鱼 收录这张动图"), trigger: friendTrigger(32), reply: false, gifRefs: ["inbound/cat.gif"] });
  results = mainCalls().filter((call) => call.text.includes("收录这张动图")).at(-1)!.results;
  assert.ok(results.some((r) => r.name === "dispatch_meme_ingest" && !r.isError && r.text.includes(renderTemplate(MEME_MSG["dispatch_meme_ingest_accepted"]!, { count: "1" }))), "本轮动图受理");
  await waitFor(() => submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).length === reinjBeforeGif + 1, "动图任务收尾后回注");
  await waitFor(() => runtime.asyncJobs.listForChat(GROUP).length === 0, "动图收图任务收尾");
  const gifTurns = managerCalls().slice(managerBeforeGif);
  const blocked = gifTurns.find((call) => call.results.some((r) => r.text.includes("unknown_tool")));
  assert.ok(blocked, "越权工具调用被机械拦下（非主人工具面里没有 meme_remove）");
  assert.equal(script.managerTryForbiddenOnce, false, "越权工具只试一次");
  const gifReinjection = submitLog.filter((entry) => entry.convId === String(group.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).at(-1)!;
  const gifText = contentText(gifReinjection.content);
  // 入库结果取决于机器上有没有 ffmpeg（GIF 抽帧依赖它）：有则真入库，没有则如实回注「看不了」——两者都是入口放行后的正常收尾
  const ingested = memeFiles().length === filesBeforeGif + 1;
  if (ingested) {
    assert.ok(gifText.includes("入库 1 张"), "有 ffmpeg：动图入库并回注宿主核对");
  } else {
    assert.equal(memeFiles().length, filesBeforeGif, "没 ffmpeg：不入库");
    assert.ok(gifText.includes("看不了"), "没 ffmpeg：如实回注看不了，而不是静默吞掉");
  }
});

// ───────────────────────────────── ④ 独立新闻 Agent ─────────────────────────────────
test("④ 新闻：独立 Agent 定时触发无冻结窗口、群聊不降级、改写完立即 outbox + fish.outbound", async () => {
  const conv = await runtime.conversationFor(NEWS_GROUP);
  trackSubmits(conv);
  const sendsBefore = sends.length;
  const outboundsBefore = (await outboundsOf(conv)).length;
  const mainBefore = mainCalls().length;

  // 门卡住新闻 Agent 的首次调用：期间群聊不冻结、不降级
  const newsGate = armGate("m-news");
  await runtime.startNews();
  await waitFor(() => modelCalls.some((call) => call.model === "m-news"), "补跑触发新闻 Agent");
  assert.equal(runtime.isConversationBusy(conv.id), false, "新闻在途不占用群聊");
  const newsFirst = modelCalls.find((call) => call.model === "m-news")!;
  assert.deepEqual(newsFirst.ctxKeys, ["systemPrompt", "messages", "tools"], "子代理走 runCleanSubagent：独立 system prompt + 极窄工具面");
  assert.equal((modelCalls.find((call) => call.model === "m-news")!.messages as unknown[]).length, 1, "任务就是候选清单本身，不借用任何会话");
  // 候选行带来源与日期（+08:00）供编辑剔除旧闻；顶部标播报日期
  assert.ok(newsFirst.text.includes("## AI") && /\[0\] \(知乎日报 · \d{4}-\d{2}-\d{2}\) AI 大模型再突破/.test(newsFirst.text), "候选清单是任务本体");
  // 顶部标播报日期；其后标各板块独立配额（与可选的重点来源），再接清单本体
  assert.match(newsFirst.text, /^播报日期：\d{4}-\d{2}-\d{2}\n\n(?:板块配额：[^\n]+\n\n)?(?:重点来源：[^\n]+\n\n)?## AI/, "内联清单顶部标播报日期");
  assert.match(newsFirst.text, /板块配额：AI（最多 2 条）/, "内联任务帧标出各板块独立配额，编辑不必再猜");
  assert.ok(!newsFirst.text.includes("https://"), "URL 只在宿主索引里，不进任务正文");
  assert.ok(fetchLog.some((url) => url.startsWith("https://news-at.zhihu.com/api/4/news/latest")), "新闻客户端真的取数了（fetch mock）");

  // 期间群友 @鱼 照常起轮
  await runtime.submitRound({ chatKey: NEWS_GROUP, conv, content: roundText(40, "群友", "@鱼 在吗"), trigger: friendTrigger(40), reply: false });
  await waitFor(() => mainCalls().length >= mainBefore + 1 && sendsWithText("在的，忙着呢 ［40］").length >= 1, "新闻在途群聊照常");
  assert.equal(submitLog.filter((entry) => entry.convId === String(conv.id) && entry.entry?.kind === MEMORY_SUBAGENT_RESULT_KIND).length, 0, "新闻不走回注轮");

  // 放行 → 改写 → 立即进 outbox 并记 fish.outbound
  newsGate.release();
  await waitFor(() => sends.slice(sendsBefore).some((send) => JSON.stringify(send.args).includes("AI 大模型再突破")), "新闻改写完立即出站");
  const outbounds = await outboundsOf(conv);
  assert.equal(outbounds.length, outboundsBefore + 2, "群友那轮的 say_words + 新闻播报各一条");
  const newsOutbound = outbounds.slice(outboundsBefore).find((entry) => JSON.stringify(entry.data).includes("AI 大模型再突破"))!;
  assert.ok(newsOutbound, "新闻播报记 fish.outbound");
  assert.ok(JSON.stringify(newsOutbound.data).includes("AI 大模型再突破") && JSON.stringify(newsOutbound.data).includes("https://daily.zhihu.com/story/101"), "播报正文带标题与宿主索引的链接");
  // 未入选候选（story/102）绝不进播报：链接只由宿主按入选 sourceRef 索引渲染，不得把整份候选都带上
  assert.ok(!JSON.stringify(newsOutbound.data).includes("story/102"), "未入选候选 story/102 不得出现在播报里");
  assert.ok(!JSON.stringify(newsOutbound.data).includes("大模型推理成本降至十分之一"), "未入选候选标题同样不得出现");
  assert.equal((JSON.stringify(newsOutbound.data).match(/https:\/\/daily\.zhihu\.com\/story\//g) ?? []).length, 1, "播报只带入选那一条链接");
  assert.equal(mainCalls().filter((call) => call.text.includes("## AI")).length, 0, "群聊不降级：候选清单从不进主鱼");
  assert.equal(modelCalls.filter((call) => call.model === "m-news").length, 1, "新闻 Agent 恰一步：submit_news_digest 校验通过即终结早退，不再多跑收尾轮");
  const newsUsage = readUsageLines().find((line) => String(line.conv) === "news");
  assert.ok(newsUsage, "新闻 Agent 用量入账");
  assert.equal(newsUsage.chat, NEWS_GROUP);
  const box = await state.getFish().harness.snapshot(OutboxDoc, conv.id, ctx) as { items?: unknown[] } | undefined;
  assert.equal((box?.items ?? []).length, 0, "outbox 已冲刷");
  await runtime.stopNews();
});

// ───────────────────────────────── ⑤ 停机 ─────────────────────────────────
test("⑤ 停机：stopAsyncJobs 先于 drainOnStop，在途任务全部中止且零回注", async () => {
  const conv = await runtime.conversationFor(GROUP);
  const before = submitLog.length;
  const researchGate = armGate("m-research");
  await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(50, "主人", "@鱼 再帮我查查大模型"), trigger: masterTrigger(50), reply: false });
  const job = runtime.asyncJobs.listForChat(GROUP)[0];
  assert.ok(job && job.status === "running", "停机前有在途任务");
  assert.equal(runtime.asyncJobs.inflightCount(), 1);

  // 与 src/index.ts 的 onStop 逆序一致：先 stopAsyncJobs 再 drainOnStop
  await runtime.stopAsyncJobs();
  assert.equal(runtime.asyncJobs.inflightCount(), 0, "在途任务全部中止");
  assert.equal(runtime.asyncJobs.listForChat(GROUP).length, 0);
  await runtime.drainOnStop();
  researchGate.release();
  await tick(80);
  assert.equal(submitLog.length, before + 1, "停机后零回注（只有派单轮自身）");
  assert.equal(runtime.asyncJobs.pendingCount(GROUP), 0);
  // 停机后再派单被拒
  const rejected = await runtime.submitRound({ chatKey: GROUP, conv, content: roundText(51, "主人", "@鱼 帮我查查别的"), trigger: masterTrigger(51), reply: false });
  void rejected;
  const last = mainCalls().at(-1)!;
  assert.ok(last.results.some((r) => r.name === "dispatch_research" && r.isError && r.text.includes(RESEARCH_MSG["research_dispatch_stopped"]!)), "停机后派单入口拒绝");
  assert.equal(sendsWithText(RESEARCH_MSG["research_dispatch_stopped"]!).length, 0, "拒绝回执不出境");
});
