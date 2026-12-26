/**
 * Replay model-ref validation, tool-calls.jsonl reader/summarizer, and Token/Cost reporting.
 * Reuses pricing resolution from scripts/cost.ts.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoleRef } from "../../src/model/config.ts";
import { MODELS_CONFIG_PATH } from "../../src/paths.ts";
import type { UsageSnapshot } from "../../src/records/usage.ts";
import { DEFAULT_USD_RATE, resolvePrice, type PriceEntry, type ResolvedPrice } from "../cost.ts";

export const REPLAY_DEFAULT_USD_RATE = DEFAULT_USD_RATE;

/** List all `provider/model` entries from a models.json object. */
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

/** Parse `<provider>/<model>` (supports `<provider>/<org>/<model>`). */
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

/** Validate `<provider>/<model>` against models.json providers. */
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

export interface ReplayToolCall {
  readonly tool: string;
  readonly mode: "real" | "mock";
  readonly ok: boolean;
  readonly at?: string;
  readonly conversationId?: string;
  readonly chatKey?: string;
  readonly durationMs?: number;
  readonly argsSummary?: string;
  readonly resultSummary?: string;
  readonly error?: string;
}

/** Read tool-calls.jsonl emitted by replay hooks. Returns [] if absent. */
export function readToolCallLog(logPath: string | undefined): ReplayToolCall[] {
  if (!logPath || !existsSync(logPath)) return [];
  return parseToolCallLog(readFileSync(logPath, "utf8"));
}

/** 解析 tool-calls.jsonl 文本（可传某拍新增的片段），供回放按拍切分统计。 */
export function parseToolCallLog(raw: string): ReplayToolCall[] {
  const out: ReplayToolCall[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<ReplayToolCall>;
      if (typeof parsed.tool === "string" && (parsed.mode === "real" || parsed.mode === "mock")) {
        out.push({
          tool: parsed.tool,
          mode: parsed.mode,
          ok: parsed.ok !== false,
          ...(typeof parsed.at === "string" ? { at: parsed.at } : {}),
          ...(typeof parsed.conversationId === "string" ? { conversationId: parsed.conversationId } : {}),
          ...(typeof parsed.chatKey === "string" ? { chatKey: parsed.chatKey } : {}),
          ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
          ...(typeof parsed.argsSummary === "string" ? { argsSummary: parsed.argsSummary } : {}),
          ...(typeof parsed.resultSummary === "string" ? { resultSummary: parsed.resultSummary } : {}),
          ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        });
      }
    } catch {
      // skip malformed line
    }
  }
  return out;
}

export function summarizeReplayToolCalls(calls: readonly ReplayToolCall[]): Array<{ readonly name: string; readonly calls: number; readonly mocked: number }> {
  const map = new Map<string, { name: string; calls: number; mocked: number }>();
  for (const c of calls) {
    const row = map.get(c.tool) ?? { name: c.tool, calls: 0, mocked: 0 };
    row.calls += 1;
    if (c.mode === "mock") row.mocked += 1;
    map.set(c.tool, row);
  }
  return [...map.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

function emptyUsage(): UsageSnapshot {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

function addUsage(acc: UsageSnapshot, cur: Partial<UsageSnapshot>): UsageSnapshot {
  const input = acc.input + (Number(cur.input) || 0);
  const output = acc.output + (Number(cur.output) || 0);
  const cacheRead = acc.cacheRead + (Number(cur.cacheRead) || 0);
  const cacheWrite = acc.cacheWrite + (Number(cur.cacheWrite) || 0);
  const total = acc.total + (Number(cur.total) || 0);
  const cost = acc.cost + (Number(cur.cost) || 0);
  return { input, output, cacheRead, cacheWrite, total, cost };
}

/** Read sandbox var/usage/<day>/usage.jsonl totals across all days and chats. */
export function readSandboxUsageTotals(sandboxVarDir: string): { total: UsageSnapshot; byChat: Record<string, UsageSnapshot> } {
  const usageRoot = join(sandboxVarDir, "usage");
  let total = emptyUsage();
  const byChat: Record<string, UsageSnapshot> = {};
  if (!existsSync(usageRoot)) return { total, byChat };
  for (const day of readdirSync(usageRoot)) {
    const file = join(usageRoot, day, "usage.jsonl");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        // 真实格式（src/records/usage.ts write）：{ at, day, chat, input, output, cacheRead, cacheWrite, total, cost, conv? }
        // 兼容旧回放沙盒的 { key, delta } 形状。
        const rec = JSON.parse(trimmed) as Record<string, unknown>;
        let key: string | undefined;
        let delta: Partial<UsageSnapshot> | undefined;
        if (typeof rec.delta === "object" && rec.delta !== null) {
          key = typeof rec.key === "string" ? rec.key : undefined;
          delta = rec.delta as Partial<UsageSnapshot>;
        } else if (typeof rec.input === "number") {
          key = typeof rec.chat === "string" ? rec.chat : (typeof rec.key === "string" ? rec.key : undefined);
          delta = rec as Partial<UsageSnapshot>;
        } else {
          continue;
        }
        total = addUsage(total, delta);
        if (key) byChat[key] = addUsage(byChat[key] ?? emptyUsage(), delta);
      } catch {
        // skip malformed line
      }
    }
  }
  return { total, byChat };
}

export interface ReplayUsageSummary {
  readonly model: string;
  readonly calls: number;
  readonly beats: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number;
  readonly priceSource: ResolvedPrice["source"];
  readonly usdRate: number;
  readonly cny: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly cnyPerBeat: number;
}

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

export function formatReplayUsage(summary: ReplayUsageSummary): string {
  const money = summary.priced
    ? `¥${fmtMoney(summary.cny)} / $${fmtMoney(summary.usd)}（每拍均价 ¥${fmtMoney(summary.cnyPerBeat)}，汇率 ${summary.usdRate}）`
    : `未命中内置单价表 / models.json cost / --prices，无法估算（可用 --prices 指定 ${summary.model} 单价）`;
  return `${summary.model} · ${summary.calls} 次模型调用 / ${summary.beats} 拍 · input ${summary.input} / cacheRead ${summary.cacheRead} / cacheWrite ${summary.cacheWrite} / output ${summary.output} / total ${summary.totalTokens} · 缓存命中率 ${(summary.cacheHitRate * 100).toFixed(1)}% · 等效 ${money}`;
}

export function renderReplayUsageSection(input: {
  readonly summary: ReplayUsageSummary | undefined;
  readonly toolCalls: readonly ReplayToolCall[];
  readonly policyLabel?: string;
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
    out.push(
      s.priced
        ? `- 等效费用：¥${fmtMoney(s.cny)} / $${fmtMoney(s.usd)}（单价来源 ${s.priceSource}，汇率 ${s.usdRate}）`
        : `- 等效费用：未命中内置单价表（${s.model}），可用 --prices <path> 指定单价后估算`,
    );
    out.push(`- 每拍均价：¥${fmtMoney(s.cnyPerBeat)}`);
  }
  out.push("");
  out.push("## 工具调用统计");
  out.push("");
  if (input.policyLabel) out.push(`- 策略：${input.policyLabel}`);
  const rows = summarizeReplayToolCalls(input.toolCalls);
  out.push(`- 工具调用合计 ${input.toolCalls.length} 次，${rows.length} 种工具`);
  for (const row of rows) out.push(`- ${row.name}：${row.calls} 次（mocked ${row.mocked} / 真实 ${row.calls - row.mocked}）`);
  return out.join("\n");
}
