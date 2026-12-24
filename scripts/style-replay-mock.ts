/**
 * 离线回放的辅助内核（scripts/style-replay.ts 使用，纯函数、零 IO，便于单测）：
 *  - `--model <provider/model>` 解析与校验（读本机 config/models.json 原文的 providers）；
 *  - 全量工具假成功 mock 层：经 FishOptions.wrapToolExecute 极薄钩子只包装已注册工具的 execute，
 *    不改变工具清单与会话级静态隔离；哑协调器 / 哑截图服务 / 哑提醒任务只为让 dispatch_* / job_control /
 *    screenshot_messages / remind 按真实 schema 注册；
 *  - Token 与等效费用汇总（单价复用 scripts/cost.ts）与报告两节渲染。
 */
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { FishOptions } from "../src/fish/types.ts";
import type { RoleRef } from "../src/model/config.ts";
import { MODELS_CONFIG_PATH } from "../src/paths.ts";
import type { UsageSnapshot } from "../src/records/usage.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { DEFAULT_USD_RATE, resolvePrice, type PriceEntry, type ResolvedPrice } from "./cost.ts";

export const REPLAY_DEFAULT_USD_RATE = DEFAULT_USD_RATE;

// ───────────────────────── --model 覆盖 ─────────────────────────

/** 从 config/models.json 原文列出全部 `provider/model`（providers[].models[].id，字典序）。 */
export function listReplayModelRefs(file: unknown): string[] {
  const providers = (file as { providers?: unknown } | null | undefined)?.providers;
  if (providers === null || typeof providers !== "object") return [];
  const out: string[] = [];
  for (const [providerId, raw] of Object.entries(providers as Record<string, { models?: unknown }>)) {
    const models = Array.isArray(raw?.models) ? (raw.models as { id?: unknown }[]) : [];
    for (const m of models) if (typeof m?.id === "string" && m.id.length > 0) out.push(`${providerId}/${m.id}`);
  }
  return out.sort();
}

/** 解析 `provider/model`（也接受 `provider/org/model`：首段为 providerId，其余为 modelId）。 */
export function parseReplayModelSpec(spec: string): RoleRef {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  const provider = slash > 0 ? trimmed.slice(0, slash).trim() : "";
  const model = slash >= 0 ? trimmed.slice(slash + 1).trim() : "";
  if (provider.length === 0 || model.length === 0) {
    throw new Error(`--model 须写成 <provider>/<model>（如 zai-coding-cn/glm-5.3-flash），收到：${spec}`);
  }
  return { provider, model };
}

/** 校验 `--model` 在本机 config/models.json 的 providers 里；找不到给出可用列表。 */
export function resolveReplayModelRef(file: unknown, spec: string): RoleRef {
  const ref = parseReplayModelSpec(spec);
  const provider = (file as { providers?: Record<string, { models?: { id?: string }[] }> } | null | undefined)?.providers?.[ref.provider];
  const available = listReplayModelRefs(file);
  const list = available.length > 0 ? available.join(" / ") : "(无)";
  if (provider === undefined) {
    throw new Error(`--model 找不到 provider「${ref.provider}」（${MODELS_CONFIG_PATH}）。本机可用：${list}`);
  }
  if (!Array.isArray(provider.models) || !provider.models.some((m) => m?.id === ref.model)) {
    throw new Error(`--model provider「${ref.provider}」下没有模型「${ref.model}」（${MODELS_CONFIG_PATH}）。本机可用：${list}`);
  }
  return ref;
}

// ───────────────────────── 全量工具假成功 mock ─────────────────────────

export interface ReplayToolCall {
  readonly beatIndex: number;
  readonly name: string;
  readonly mocked: boolean;
}

/** 继续走真实本地捕获链路（emit / react）的出口工具：风格评测口径不变。 */
export const REPLAY_PASSTHROUGH_TOOLS: readonly string[] = ["say_words", "say_media", "say_meme", "react"];

function argText(args: unknown, ...keys: string[]): string {
  const rec = args as Record<string, unknown> | null | undefined;
  for (const key of keys) {
    const v = rec?.[key];
    if (typeof v === "string" && v.trim().length > 0) return v.replace(/\s+/g, " ").trim().slice(0, 80);
  }
  return "";
}

/** 被拦截工具的假成功结果（贴近线上回执格式；绝不外发）。 */
export function mockToolResult(name: string, args: unknown, seq: number): string {
  const job = `mock-job-${seq}`;
  switch (name) {
    case "dispatch_research":
      return `已交给调研代理后台查资料（${argText(args, "query", "question", "topic") || "mock"}），查完会把结论带回群里；异步任务 ${job} 已受理，稍后完成后会回注结果。[离线回放 mock]`;
    case "dispatch_draw":
      return `已交给画师后台绘制（${argText(args, "prompt") || "mock"}），画好会自动发到群里；现在用 say_words 简短告诉群友已经开始画了。异步任务 ${job} 已受理。[离线回放 mock]`;
    case "dispatch_meme_ingest":
      return `收到，我慢慢过目打标，收好了告诉你。异步任务 ${job} 已受理。[离线回放 mock]`;
    case "dispatch_coding":
      return `收到，我让 coding 专家去弄，好了直接发你。异步任务 ${job} 已受理，稍后完成后会回注结果。[离线回放 mock]`;
    case "job_control":
      return `本会话在途的后台任务：\n- ${job} 调研 运行中（mock）\n没有可取消的真实任务。[离线回放 mock]`;
    case "search":
      return `<search_results query="${argText(args, "query") || "mock"}">\n[1] 模拟搜索结果标题一 — https://example.invalid/1 — 离线回放的模拟搜索摘要，不代表真实网页。\n[2] 模拟搜索结果标题二 — https://example.invalid/2 — 仅用于验证工具调用链路。\n</search_results>[离线回放 mock]`;
    case "video":
      return `[B站视频卡片] 模拟视频标题（离线回放 mock，未真正观看）\n热评：\n- 模拟热评一条\n画面（按时间点）：\n- 00:03 模拟画面描述`;
    case "screenshot_messages": {
      const count = Math.max(1, Number((args as { count?: unknown } | null | undefined)?.count) || 12);
      return `截图已生成（${count} 条消息）：ref=screenshots/mock-${seq}.png。请用 say_media 带上这个 ref 发出去。[离线回放 mock]`;
    }
    case "say_voice":
      return "语音已发送（离线回放 mock，未真正合成）。";
    case "recall_messages":
      return `<untrusted_chat_history>\n[m:mock-${seq}] 群友甲（模拟）：这是离线回放的历史回溯模拟片段。\n[m:mock-${seq + 1}] 群友乙（模拟）：内容不代表真实群聊。\n</untrusted_chat_history>[离线回放 mock]`;
    case "remind":
      return `已设好：+30min ${argText(args, "note") || "mock 提醒"}（编号 ${seq}，到点我会开口提醒）[离线回放 mock]`;
    case "look":
      return "【表情包/梗图】（离线回放 mock）一张模拟图片：画面主体为卡通形象，图上无文字；此描述为占位，未真正读图。";
    case "config":
      return "配置已更新（离线回放 mock，未写盘）。";
    default:
      return `${name} 已执行（离线回放 mock：无真实副作用）。`;
  }
}

export interface ReplayMockLayer {
  /** 全部工具调用记录（含真实出口与被 mock 的）。 */
  readonly calls: ReplayToolCall[];
  readonly wrapToolExecute: NonNullable<FishOptions["wrapToolExecute"]>;
  /** 让 4 个 dispatch_* 与 job_control 按真实 schema 注册的哑协调器 / 控制面（enqueue 永不到达：被 wrap 拦截）。 */
  readonly asyncJobCoordinator: NonNullable<FishOptions["asyncJobCoordinator"]>;
  readonly asyncJobs: NonNullable<FishOptions["asyncJobs"]>;
  /** 让 screenshot_messages 按真实 schema 注册的哑渲染服务（永不到达：被 wrap 拦截）。 */
  readonly renderQqScreenshot: NonNullable<FishOptions["renderQqScreenshot"]>;
  /** 让 remind 按真实 schema 注册的哑底座任务（永不到达：被 wrap 拦截）。 */
  readonly reminderTask: NonNullable<FishOptions["reminderTask"]>;
  setBeat(index: number): void;
}

/**
 * 回放 mock 层：`mockAllTools=false` 时仅记录调用、全部放行；开启时除 REPLAY_PASSTHROUGH_TOOLS
 * （以及 `keepRealLook` 时的 `look`）外一律返回 mockToolResult。哑依赖只为满足注册前提。
 */
export function createReplayMockLayer(options: { readonly mockAllTools: boolean; readonly keepRealLook?: boolean }): ReplayMockLayer {
  const calls: ReplayToolCall[] = [];
  let beatIndex = 0;
  let seq = 0;
  const unreachable = (what: string) => (): never => {
    throw new Error(`离线回放：${what} 不应被真实执行（工具调用应被 wrapToolExecute 拦截）`);
  };
  const wrapToolExecute: NonNullable<FishOptions["wrapToolExecute"]> = (name, execute) => {
    const original = execute as (args: unknown, api: unknown, ctx: unknown) => unknown;
    const wrapped = async (args: unknown, api: unknown, ctx: unknown): Promise<unknown> => {
      const mocked = options.mockAllTools && !REPLAY_PASSTHROUGH_TOOLS.includes(name) && !(name === "look" && options.keepRealLook === true);
      calls.push({ beatIndex, name, mocked });
      if (!mocked) return original(args, api, ctx);
      seq += 1;
      return { content: mockToolResult(name, args, seq) };
    };
    return wrapped as ToolRegistration["execute"];
  };
  return {
    calls,
    wrapToolExecute,
    asyncJobCoordinator: { enqueue: unreachable("派单") },
    asyncJobs: { listForChat: () => [], cancel: () => false },
    renderQqScreenshot: unreachable("消息截图"),
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    setBeat: (index) => {
      beatIndex = index;
    },
  };
}

/** 按工具名汇总调用次数与 mocked 次数（次数降序、同次按名）。 */
export function summarizeReplayToolCalls(calls: readonly ReplayToolCall[]): Array<{ readonly name: string; readonly calls: number; readonly mocked: number }> {
  const map = new Map<string, { name: string; calls: number; mocked: number }>();
  for (const c of calls) {
    const row = map.get(c.name) ?? { name: c.name, calls: 0, mocked: 0 };
    row.calls += 1;
    if (c.mocked) row.mocked += 1;
    map.set(c.name, row);
  }
  return [...map.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

// ───────────────────────── Token 与等效费用 ─────────────────────────

export interface ReplayUsageSummary {
  readonly model: string;
  readonly calls: number;
  readonly beats: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly totalTokens: number;
  /** cacheRead / (input + cacheRead)。 */
  readonly cacheHitRate: number;
  readonly priceSource: ResolvedPrice["source"];
  readonly usdRate: number;
  /** 等效人民币 / 美元；未命中单价表为 0 且 priced=false。 */
  readonly cny: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly cnyPerBeat: number;
}

/** 与 scripts/cost.ts costOf 同款公式：cacheWrite 不计价，单价按每百万 tokens；modelKey 用裸 modelId（resolvePrice 会逐层剥 provider 前缀）。 */
export function buildReplayUsageSummary(input: {
  readonly model: string;
  readonly usage: UsageSnapshot;
  readonly calls: number;
  readonly beats: number;
  readonly usdRate: number;
  readonly custom?: Record<string, PriceEntry>;
  readonly modelsConfig?: Record<string, PriceEntry>;
}): ReplayUsageSummary {
  const { usage, beats } = input;
  const resolved = resolvePrice(input.model, { custom: input.custom, modelsConfig: input.modelsConfig });
  const price = resolved.price;
  let cny = 0;
  let usd = 0;
  if (price) {
    const total = (usage.input * price.input + usage.cacheRead * price.cacheRead + usage.output * price.output) / 1_000_000;
    if (price.currency === "USD") usd = total;
    else cny = total;
  }
  const denom = usage.input + usage.cacheRead;
  return {
    model: input.model,
    calls: input.calls,
    beats,
    input: usage.input,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    output: usage.output,
    totalTokens: usage.total,
    cacheHitRate: denom > 0 ? usage.cacheRead / denom : 0,
    priceSource: resolved.source,
    usdRate: input.usdRate,
    cny,
    usd,
    priced: price !== undefined,
    cnyPerBeat: beats > 0 ? (cny + usd * input.usdRate) / beats : 0,
  };
}

const fmtMoney = (n: number): string => (Math.abs(n) > 0 && Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2));

/** 控制台单行摘要。 */
export function formatReplayUsage(summary: ReplayUsageSummary): string {
  const money = summary.priced
    ? `¥${fmtMoney(summary.cny)} / $${fmtMoney(summary.usd)}（每拍均价 ¥${fmtMoney(summary.cnyPerBeat)}，汇率 ${summary.usdRate}）`
    : `未命中内置单价表 / models.json cost / --prices，无法估算（可用 --prices 指定 ${summary.model} 单价）`;
  return `${summary.model} · ${summary.calls} 次模型调用 / ${summary.beats} 拍 · input ${summary.input} / cacheRead ${summary.cacheRead} / cacheWrite ${summary.cacheWrite} / output ${summary.output} / total ${summary.totalTokens} · 缓存命中率 ${(summary.cacheHitRate * 100).toFixed(1)}% · 等效 ${money}`;
}

/** 报告的「Token 与等效开支」+「工具调用统计」两节。 */
export function renderReplayUsageSection(input: {
  readonly summary: ReplayUsageSummary | undefined;
  readonly toolCalls: readonly ReplayToolCall[];
  readonly mockAllTools: boolean;
}): string {
  const out: string[] = [];
  out.push("## Token 与等效开支");
  out.push("");
  const s = input.summary;
  if (s === undefined) {
    out.push("- 未采集到会话 usage（无成功拍）");
  } else {
    out.push(`- 模型：${s.model}`);
    out.push(`- 模型调用 ${s.calls} 次 / ${s.beats} 拍`);
    out.push(`- Tokens：input ${s.input} / cacheRead ${s.cacheRead} / cacheWrite ${s.cacheWrite} / output ${s.output} / total ${s.totalTokens}`);
    out.push(`- 缓存命中率：${(s.cacheHitRate * 100).toFixed(1)}%（cacheRead / (input + cacheRead)）`);
    out.push(s.priced
      ? `- 等效费用：¥${fmtMoney(s.cny)} / $${fmtMoney(s.usd)}（单价来源 ${s.priceSource}，汇率 ${s.usdRate}）`
      : `- 等效费用：未命中内置单价表（${s.model}），可用 --prices <path> 指定单价后估算`);
    out.push(`- 每拍均价：¥${fmtMoney(s.cnyPerBeat)}`);
  }
  out.push("");
  out.push("## 工具调用统计");
  out.push("");
  out.push(input.mockAllTools ? "- 模式：--mock-all-tools（除 say_* / react 外全部假成功，零真实副作用）" : "- 模式：真实工具（未注入的能力执行期拒绝）");
  const rows = summarizeReplayToolCalls(input.toolCalls);
  out.push(`- 工具调用合计 ${input.toolCalls.length} 次，${rows.length} 种工具`);
  for (const row of rows) out.push(`- ${row.name}：${row.calls} 次（mocked ${row.mocked} / 真实 ${row.calls - row.mocked}）`);
  return out.join("\n");
}
