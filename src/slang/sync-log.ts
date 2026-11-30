/**
 * 热梗百科同步的 token 消耗汇总与同步历史留痕（夜间定时与 CLI --sync 共用）。
 *
 * - `SlangSyncTokenSummary`：单次 sync 的 LLM / embedding 消耗累加器。调用方为每次 sync
 *   新建实例（embedding 走该次专属 `createEmbeddingClient(..., { onUsage })`），
 *   与日常群聊 `slang_lookup` 的 embedding 消耗严格分账，不用全局可变计数器混算。
 * - `appendSlangSyncLog`：向 `var/slang-sync.jsonl` 追加一行 JSON（成功失败都留痕）；
 *   写失败只 warn，绝不阻断同步主流程。error 属外部可污染文本，落盘/展示前经 `sanitizeExternalText`。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { sanitizeExternalText } from "../external/sanitize.ts";
import type { UsageSnapshot } from "../records/usage.ts";
import type { EmbeddingUsageEvent } from "./embed.ts";
import type { SlangSyncReport } from "./etl.ts";

export interface SlangSyncTokenSummary {
  llm: { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };
  embed: { requests: number; texts: number; promptTokens: number; totalTokens: number };
}

export interface SlangSyncLogRecord {
  at: number;
  day: string;
  trigger: "scheduled" | "cli";
  ok: boolean;
  durationMs: number;
  llmModel?: string;
  embedModel?: string;
  report?: SlangSyncReport;
  tokens: SlangSyncTokenSummary;
  error?: string;
}

export function createEmptyTokenSummary(): SlangSyncTokenSummary {
  return {
    llm: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 },
    embed: { requests: 0, texts: 0, promptTokens: 0, totalTokens: 0 },
  };
}

/** 累加一次 LLM 请求的用量（与 usage.append("system:slang", ...) 同一份快照）。 */
export function addLlmUsage(tokens: SlangSyncTokenSummary, usage: UsageSnapshot): void {
  tokens.llm.requests += 1;
  tokens.llm.input += usage.input;
  tokens.llm.output += usage.output;
  tokens.llm.cacheRead += usage.cacheRead;
  tokens.llm.cacheWrite += usage.cacheWrite;
  tokens.llm.total += usage.total;
  tokens.llm.cost += usage.cost;
}

/** 累加一次成功 embedding 分片的用量（与 usage.append("system:slang-embed", ...) 同源）。 */
export function addEmbedUsage(tokens: SlangSyncTokenSummary, event: EmbeddingUsageEvent): void {
  tokens.embed.requests += 1;
  tokens.embed.texts += event.batchCount;
  tokens.embed.promptTokens += event.promptTokens;
  tokens.embed.totalTokens += event.totalTokens;
}

function formatTokenPart(tokens: SlangSyncTokenSummary): string {
  const { llm, embed } = tokens;
  return (
    `llm(req=${llm.requests} in=${llm.input} out=${llm.output} cache=${llm.cacheRead} total=${llm.total})` +
    ` embed(req=${embed.requests} texts=${embed.texts} tokens=${embed.totalTokens})`
  );
}

/** 人类易读的一行同步汇总（成功带 report 计数，失败带脱敏后的错误原因）。 */
export function formatSyncLogLine(record: SlangSyncLogRecord): string {
  let head: string;
  if (record.ok) {
    const report = record.report;
    head = report
      ? `slang sync 完成：miss=${report.missesProcessed} hotlist=${report.hotlistFetched} +${report.ingested} ~${report.merged} -${report.rejected} archived=${report.archived}`
      : "slang sync 完成";
  } else {
    const reason = sanitizeExternalText(record.error ?? "", { maxLen: 200 }) || "未知错误";
    head = `slang sync 失败：${reason}`;
  }
  return `[鱼缸] ${head} | ${formatTokenPart(record.tokens)} ${record.durationMs}ms`;
}

/** 追加一行同步历史；目录自动创建，写失败仅 warn 不抛错阻断主流程。 */
export function appendSlangSyncLog(logPath: string, record: SlangSyncLogRecord): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const safe: SlangSyncLogRecord =
      record.error === undefined
        ? record
        : { ...record, error: sanitizeExternalText(record.error, { maxLen: 300 }) };
    appendFileSync(logPath, `${JSON.stringify(safe)}\n`);
  } catch (error) {
    console.warn(
      `[鱼缸] slang 同步日志写入失败（不阻断）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 读最近一条同步记录（--stats 展示用）；文件缺失 / 为空 / 损坏一律静默返回 undefined。 */
export function readLastSlangSyncLog(logPath: string): SlangSyncLogRecord | undefined {
  try {
    if (!existsSync(logPath)) return undefined;
    const lines = readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim().length > 0);
    const last = lines.at(-1);
    if (!last) return undefined;
    const parsed = JSON.parse(last) as SlangSyncLogRecord;
    if (!parsed || typeof parsed !== "object" || typeof parsed.day !== "string" || !parsed.tokens?.llm || !parsed.tokens?.embed) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}
