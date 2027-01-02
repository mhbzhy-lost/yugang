/**
 * 互联网热梗百科（Slang Wiki）运维与冷启动 CLI（不进鱼的工具面）。
 *
 * 用法：
 *   npm run slang -- --probe
 *   npm run slang -- --seed [path] [--no-embed]
 *   npm run slang -- --search "<query>" [--entities a,b] [--clues c,d] [--limit 3]
 *   npm run slang -- --sync
 *   npm run slang -- --import-chime [pathOrUrl] [--limit N] [--batch-size N] [--concurrency N] [--no-embed] [--force] [--skip-llm]
 *   npm run slang -- --import-moegirl [--categories a,b] [--api <url>] [--limit N] [--batch-size N] [--concurrency N] [--no-embed] [--force] [--skip-llm]
 *   npm run slang -- --stats
 *   npm run slang -- --report [--days N] [--json]
 *   npm run slang -- --clean-broad-tags [--dry-run] [--no-embed]
 *   npm run slang -- --re-enrich-broken [--dry-run] [--limit N] [--batch-size N] [--no-embed]
 *   npm run slang -- --rebuild-edges
 *   npm run slang -- --rollback <entryId>
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadFishConfig } from "../src/fish-config.ts";
import { loadFishModels, type EmbeddingModelConfig } from "../src/model/config.ts";
import { assertModelExists, createFishModels } from "../src/model/models.ts";
import { AGENTS_ROOT, DATA_HOME, FISH_CONFIG_PATH, PROMPT_ROOT, REPO_ROOT, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import {
  createEmbeddingClient,
  EmbeddingUnavailableError,
  type EmbeddingClient,
} from "../src/slang/embed.ts";
import { runSlangSync, type SlangSyncReport } from "../src/slang/etl.ts";
import { filterBroadSlangTags } from "../src/slang/broad-tags.ts";
import { normalizeTerm } from "../src/slang/store.ts";
import { createUsageLedger, localDay, type UsageSnapshot } from "../src/records/usage.ts";
import {
  addEmbedUsage,
  addLlmUsage,
  appendSlangSyncLog,
  createEmptyTokenSummary,
  formatSyncLogLine,
  readLastSlangSyncLog,
  type SlangSyncLogRecord,
} from "../src/slang/sync-log.ts";
import {
  parseChimeDataset,
  importWikiDataset,
  isBrokenSlangEntry,
  reEnrichSlangEntries,
  BROKEN_MEANING_NOISE_RE,
  type WikiImportReport,
} from "../src/slang/wiki-import.ts";
import { fetchMoegirlDataset } from "../src/slang/moegirl.ts";
import { retrieveSlang } from "../src/slang/retrieve.ts";
import { buildSlangReport, formatSlangReport } from "../src/slang/report.ts";
import { SlangStore } from "../src/slang/store.ts";
import type {
  SlangEntryInput,
  SlangKind,
  SlangSourceKind,
  SlangVectorView,
  SlangVolatility,
} from "../src/slang/types.ts";

const OPS_WRITE_HINT =
  "提示：线上容器运行时推荐执行 docker compose exec fish node scripts/slang.ts ...（同 OS 避免跨 OS WAL 锁竞争）；容器侧已凭 meta.vectors_rev 零重启自动热刷新向量缓存。";

const VALID_KINDS = new Set<SlangKind>(["slang", "entity_trope", "template", "event"]);
const VALID_VOLATILITY = new Set<SlangVolatility>(["evergreen", "seasonal", "ephemeral"]);
const VALID_SOURCE_KINDS = new Set<SlangSourceKind>(["seed", "wiki", "hotlist", "web_feedback", "manual"]);

export interface SlangCliContext {
  readonly paths: {
    readonly repoRoot: string;
    readonly dataHome: string;
    readonly slangDbPath: string;
    readonly syncLogPath: string;
    readonly promptRoot: string;
    readonly agentsRoot?: string;
    readonly fishConfigPath?: string;
  };
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

interface ResolvedSlangCliContext {
  readonly paths: {
    readonly repoRoot: string;
    readonly dataHome: string;
    readonly slangDbPath: string;
    readonly syncLogPath: string;
    readonly promptRoot: string;
    readonly agentsRoot: string;
    readonly fishConfigPath: string;
  };
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

function resolveSlangCliContext(ctx?: Partial<SlangCliContext>): ResolvedSlangCliContext {
  const env = ctx?.env ?? process.env;
  let paths: ResolvedSlangCliContext["paths"];
  if (ctx?.paths) {
    const repoRoot = resolve(ctx.paths.repoRoot);
    paths = {
      repoRoot,
      dataHome: resolve(ctx.paths.dataHome),
      slangDbPath: resolve(ctx.paths.slangDbPath),
      syncLogPath: resolve(ctx.paths.syncLogPath),
      promptRoot: resolve(ctx.paths.promptRoot),
      agentsRoot: resolve(ctx.paths.agentsRoot ?? env.AGENTS_ROOT ?? join(repoRoot, "agents")),
      fishConfigPath: resolve(ctx.paths.fishConfigPath ?? env.YUGANG_FISH_CONFIG ?? join(repoRoot, "fish.config.json")),
    };
  } else if (ctx?.env) {
    const repoRoot = resolve(env.YUGANG_ROOT ?? REPO_ROOT);
    const dataHome = resolve(env.YUGANG_HOME ?? join(repoRoot, "var"));
    paths = {
      repoRoot,
      dataHome,
      slangDbPath: resolve(env.SLANG_DB_PATH ?? join(dataHome, "slang.db")),
      syncLogPath: resolve(env.SLANG_SYNC_LOG_PATH ?? join(dataHome, "slang-sync.jsonl")),
      promptRoot: resolve(env.PROMPT_ROOT ?? join(repoRoot, "prompt")),
      agentsRoot: resolve(env.AGENTS_ROOT ?? join(repoRoot, "agents")),
      fishConfigPath: resolve(env.YUGANG_FISH_CONFIG ?? join(repoRoot, "fish.config.json")),
    };
  } else {
    paths = {
      repoRoot: REPO_ROOT,
      dataHome: DATA_HOME,
      slangDbPath: SLANG_DB_PATH,
      syncLogPath: SLANG_SYNC_LOG_PATH,
      promptRoot: PROMPT_ROOT,
      agentsRoot: AGENTS_ROOT,
      fishConfigPath: FISH_CONFIG_PATH,
    };
  }
  return {
    paths,
    env,
    stdout: ctx?.stdout ?? ((line) => console.log(line)),
    stderr: ctx?.stderr ?? ((line) => console.error(line)),
  };
}

function loadModelsForCtx(ctx: ResolvedSlangCliContext) {
  return loadFishModels({
    modelsPath: join(ctx.paths.repoRoot, "config", "models.json"),
    credentialsPath: join(ctx.paths.repoRoot, "config", "auth.json"),
  });
}

function loadConfigForCtx(ctx: ResolvedSlangCliContext) {
  return loadFishConfig({
    path: ctx.paths.fishConfigPath,
  });
}

function printHelp(ctx: ResolvedSlangCliContext): void {
  ctx.stdout(`用法：npm run slang -- <命令> [选项]

命令：
  --probe                                探测 models.embedding (dashscope) 连通性（脱敏零 key）
  --seed [path] [--no-embed]             幂等导入种子 JSON（默认 config/slang-seed.json）
  --search "<query>" [--entities a,b] [--clues c,d] [--limit N]
                                         本地调试四路混合召回与诊断
  --sync                                 手动执行一次全自动 ETL 同步（miss_log + 热榜）
  --import-chime [pathOrUrl]             批量分析导入开源梗百科（默认 yuboxie/chime 全量 JSON）
                                         可选：--limit N --batch-size N --concurrency N --no-embed --force --skip-llm
  --import-moegirl                       抓取萌娘百科（moegirl.uk）8 大梗分类并批量分析导入
                                         可选：--categories a,b --api <url> --limit N --batch-size N --concurrency N --no-embed --force --skip-llm
  --stats                                查看词条总数、向量覆盖率、待处理 miss_log 与 Top 命中
  --report [--days N] [--json]           召回效果评估报表（严格只读 fish.db + slang.db；默认近 3 天，N 限 1–30）
                                         含词库底盘 / 按天召回总览 / 预匹配误报抽样 / lookup 与 search 明细 / 最近 sync
  --clean-broad-tags [--dry-run] [--no-embed]
                                         清理存量词条里的泛化平台/元描述 tag、裸扩展名与 entity/association 重叠项
                                         默认建议先带 --dry-run 预览；写库后自动重算变更词条三视图向量（--no-embed 跳过）并重建关联边
  --re-enrich-broken [--dry-run] [--limit N] [--batch-size N] [--no-embed]
                                         重富化半成品词条（entities/associations 全空、usageHint 为空或 meaning 含 wiki 模板噪声）
  --rebuild-edges                        重建轻量 1 跳关联词条边（entry_edges）并输出枢纽词条样例
  --rollback <entryId>                   回滚词条至上一版 entry_history 快照`);
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return undefined;
  return next;
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function buildEntryViewTexts(entry: SlangEntryInput): [string, string, string] {
  const entityAlias = [entry.canonicalName, ...entry.aliases, ...entry.entities].filter(Boolean).join(" ");
  const association = [...entry.entities, ...entry.associations, entry.usageHint].filter(Boolean).join(" ");
  const meaning = `${entry.canonicalName} ${entry.meaning}`.trim();
  return [entityAlias || entry.canonicalName, association || entry.canonicalName, meaning || entry.canonicalName];
}

function tryCreateEmbedder(
  ctx: ResolvedSlangCliContext,
): { embedder?: EmbeddingClient; config?: EmbeddingModelConfig; note?: string } {
  try {
    const selection = loadModelsForCtx(ctx);
    if (!selection.embedding) {
      return { note: "models.json 未配置 models.embedding" };
    }
    if (!selection.embedding.apiKey.trim()) {
      return { config: selection.embedding, note: `config/auth.json 缺少 ${selection.embedding.provider} API key` };
    }
    return {
      embedder: createEmbeddingClient(selection.embedding),
      config: selection.embedding,
    };
  } catch (err) {
    return { note: err instanceof Error ? err.message : String(err) };
  }
}

function validateSeedEntries(raw: unknown, filePath: string): SlangEntryInput[] {
  if (!Array.isArray(raw)) {
    throw new Error(`种子文件根结构必须是数组：${filePath}`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`种子第 ${idx + 1} 条不是对象`);
    }
    const rec = item as Record<string, unknown>;
    const asStringArray = (field: string): string[] => {
      const val = rec[field];
      if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
        throw new Error(`种子第 ${idx + 1} 条 ${field} 必须是字符串数组`);
      }
      return val as string[];
    };
    const id = rec.id;
    const canonicalName = rec.canonicalName;
    const kind = rec.kind;
    const meaning = rec.meaning;
    const usageHint = rec.usageHint;
    const volatility = rec.volatility;
    const confidence = rec.confidence;
    const sourceKind = rec.sourceKind;
    const firstSeen = rec.firstSeen;

    if (typeof id !== "string" || !id.trim()) throw new Error(`种子第 ${idx + 1} 条缺少 id`);
    if (typeof canonicalName !== "string" || !canonicalName.trim()) {
      throw new Error(`种子第 ${idx + 1} 条(${id})缺少 canonicalName`);
    }
    if (typeof kind !== "string" || !VALID_KINDS.has(kind as SlangKind)) {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 kind：${String(kind)}`);
    }
    if (typeof meaning !== "string" || !meaning.trim()) {
      throw new Error(`种子第 ${idx + 1} 条(${id})缺少 meaning`);
    }
    if (typeof usageHint !== "string") {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 usageHint`);
    }
    if (typeof volatility !== "string" || !VALID_VOLATILITY.has(volatility as SlangVolatility)) {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 volatility：${String(volatility)}`);
    }
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 confidence`);
    }
    if (typeof sourceKind !== "string" || !VALID_SOURCE_KINDS.has(sourceKind as SlangSourceKind)) {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 sourceKind：${String(sourceKind)}`);
    }
    if (firstSeen !== undefined && firstSeen !== null && typeof firstSeen !== "string") {
      throw new Error(`种子第 ${idx + 1} 条(${id})非法 firstSeen`);
    }

    return {
      id: id.trim(),
      canonicalName: canonicalName.trim(),
      kind: kind as SlangKind,
      aliases: asStringArray("aliases"),
      entities: asStringArray("entities"),
      associations: asStringArray("associations"),
      meaning: meaning.trim(),
      usageHint: usageHint.trim(),
      volatility: volatility as SlangVolatility,
      firstSeen: firstSeen ?? null,
      confidence,
      sourceKind: sourceKind as SlangSourceKind,
    };
  });
}

async function cmdProbe(ctx: ResolvedSlangCliContext): Promise<number> {
  let embCfg: EmbeddingModelConfig | undefined;
  try {
    embCfg = loadModelsForCtx(ctx).embedding;
  } catch (err) {
    ctx.stderr(`探测失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!embCfg) {
    ctx.stderr("探测失败：config/models.json 未配置 models.embedding 角色");
    return 1;
  }
  const client = createEmbeddingClient(embCfg);
  const res = await client.probe();
  ctx.stdout(`provider: ${embCfg.provider}`);
  ctx.stdout(`model: ${embCfg.modelId}`);
  ctx.stdout(`configuredDimensions: ${embCfg.dimensions}`);
  if (res.ok) {
    ctx.stdout(`status: ok`);
    ctx.stdout(`dimensions: ${res.dimensions}`);
    ctx.stdout(`latencyMs: ${res.latencyMs}`);
    return 0;
  }
  ctx.stdout(`status: fail`);
  ctx.stderr(`reason: ${res.reason}`);
  return 1;
}

async function cmdSeed(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const noEmbed = args.includes("--no-embed");
  const customPath = flagValue(args, "--seed");
  const seedPath = customPath ? resolve(customPath) : join(ctx.paths.repoRoot, "config", "slang-seed.json");
  if (!existsSync(seedPath)) {
    ctx.stderr(`找不到种子文件：${seedPath}`);
    return 1;
  }

  const entries = validateSeedEntries(JSON.parse(readFileSync(seedPath, "utf8")), seedPath);

  // S11：向量计算一律在事务外批量完成后再写库
  let vectorsByIndex: (Partial<Record<SlangVectorView, Float32Array>> | undefined)[] | undefined;
  let usedEmbedder: EmbeddingClient | undefined;
  if (!noEmbed) {
    const loaded = tryCreateEmbedder(ctx);
    if (!loaded.embedder) {
      ctx.stderr(`[slang] 未启用向量化（${loaded.note ?? "无可用 embedding"}），将执行纯词面导入`);
    } else {
      usedEmbedder = loaded.embedder;
      const flatTexts: string[] = [];
      for (const entry of entries) {
        flatTexts.push(...buildEntryViewTexts(entry));
      }
      try {
        const flatVectors = await loaded.embedder.embedTexts(flatTexts);
        if (flatVectors.length === entries.length * 3) {
          vectorsByIndex = entries.map((_entry, idx) => ({
            entity_alias: flatVectors[idx * 3]!,
            association: flatVectors[idx * 3 + 1]!,
            meaning: flatVectors[idx * 3 + 2]!,
          }));
        }
      } catch (err) {
        const reason = err instanceof EmbeddingUnavailableError ? `${err.reason}: ${err.message}` : "向量请求失败";
        ctx.stderr(`[slang] 向量批量计算失败（${reason}），降级为纯词面导入`);
      }
    }
  }

  const store = new SlangStore(ctx.paths.slangDbPath);
  let inserted = 0;
  let updated = 0;
  let vectorized = 0;
  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const existed = store.getEntry(entry.id) !== undefined;
      const vecs = vectorsByIndex?.[i];
      store.upsertEntry(entry, vecs, "seed");
      if (existed) updated += 1;
      else inserted += 1;
      if (vecs) vectorized += 1;
    }
    if (usedEmbedder && vectorized > 0) {
      store.setMeta("embedding_model", usedEmbedder.modelId);
      store.setMeta("embedding_dim", String(usedEmbedder.dimensions));
    }
    const stats = store.stats();
    ctx.stdout(
      `种子导入完成：共 ${entries.length} 条（新增 ${inserted} / 更新 ${updated} / 向量化 ${vectorized}），库内总计 ${stats.totalEntries} 条（vectors_rev=${stats.vectorsRev}）`,
    );
    ctx.stdout(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

async function cmdSearch(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const query = (flagValue(args, "--search") ?? "").trim();
  const entities = splitCsv(flagValue(args, "--entities"));
  const clues = splitCsv(flagValue(args, "--clues"));
  const limitRaw = flagValue(args, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;

  if (!query && entities.length === 0 && clues.length === 0) {
    ctx.stderr('请至少提供 --search "<query>"、--entities 或 --clues 之一');
    return 1;
  }

  const { embedder } = tryCreateEmbedder(ctx);
  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const res = await retrieveSlang(store, embedder, {
      ...(query ? { query } : {}),
      ...(entities.length > 0 ? { entities } : {}),
      ...(clues.length > 0 ? { clues } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    });

    ctx.stdout(`matchLevel: ${res.matchLevel}`);
    ctx.stdout(`bridgeMatched: ${String(res.bridgeMatched)}`);
    ctx.stdout(`degraded: ${String(res.degraded)}${res.degradedReason ? ` (${res.degradedReason})` : ""}`);
    ctx.stdout(
      `suggestedSearchQueries: ${res.suggestedSearchQueries.length > 0 ? res.suggestedSearchQueries.join(" | ") : "(none)"}`,
    );
    ctx.stdout(`hits (${res.hits.length}):`);
    res.hits.forEach((hit, idx) => {
      ctx.stdout(
        `  ${idx + 1}. ${hit.entry.canonicalName} [${hit.entry.id}] (${hit.entry.kind}) score=${hit.score.toFixed(4)}`,
      );
      ctx.stdout(
        `     entityMatched=${String(hit.entityMatched)} bridgeMatched=${String(hit.bridgeMatched)} sources=${hit.sources.join(",")}`,
      );
      ctx.stdout(`     matchedAssociations=${hit.matchedAssociations.join(",") || "(none)"}`);
      ctx.stdout(`     meaning: ${hit.entry.meaning}`);
      ctx.stdout(`     usageHint: ${hit.entry.usageHint}`);
    });
    return 0;
  } finally {
    store.close();
  }
}

async function cmdSync(ctx: ResolvedSlangCliContext): Promise<number> {
  const selection = loadModelsForCtx(ctx);
  const prompts = loadPrompts(ctx.paths.promptRoot, ctx.paths.agentsRoot);
  const slangConfig = loadConfigForCtx(ctx).config.slang;
  const usage = createUsageLedger(join(ctx.paths.dataHome, "usage"));
  const tokens = createEmptyTokenSummary();
  const startedAt = Date.now();
  let usageSeq = 0;

  // 本次 sync 专属 embedding client：token 累加与日常 lookup 分账，消耗同时写日账本 system:slang-embed 桶
  const embedder =
    selection.embedding && selection.embedding.apiKey.trim()
      ? createEmbeddingClient(selection.embedding, {
          onUsage: (event) => {
            addEmbedUsage(tokens, event);
            usage.append(
              "system:slang-embed",
              { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
              Date.now(),
              `slang-embed-${Date.now()}-${++usageSeq}`,
            );
          },
        })
      : undefined;

  const extractJson = createMainExtractJson(ctx, (u) => {
    addLlmUsage(tokens, u);
    usage.append("system:slang", u, Date.now(), `slang-${Date.now()}-${++usageSeq}`);
  });

  const store = new SlangStore(ctx.paths.slangDbPath);
  let report: SlangSyncReport | undefined;
  let errorMessage: string | undefined;
  try {
    report = await runSlangSync({
      store,
      embedder,
      extractJson,
      promptTemplate: prompts.slangExtract,
      hotlistSources: slangConfig.hotlistSources,
      maxMissPerSync: slangConfig.maxMissPerSync,
      ...(ctx.env.SIXTY_BASE_URL ? { api60sRoot: ctx.env.SIXTY_BASE_URL } : {}),
    });
    ctx.stdout("SlangSyncReport:");
    ctx.stdout(`  missesProcessed: ${report.missesProcessed}`);
    ctx.stdout(`  hotlistFetched:  ${report.hotlistFetched}`);
    ctx.stdout(`  ingested:        ${report.ingested}`);
    ctx.stdout(`  merged:          ${report.merged}`);
    ctx.stdout(`  rejected:        ${report.rejected}`);
    ctx.stdout(`  archived:        ${report.archived}`);
    ctx.stdout(OPS_WRITE_HINT);
    return 0;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    store.close();
    // 成功失败都留痕：终端 token 消耗汇总 + var/slang-sync.jsonl 同步历史
    const at = Date.now();
    const record: SlangSyncLogRecord = {
      at,
      day: localDay(at),
      trigger: "cli",
      ok: report !== undefined,
      durationMs: Math.max(0, at - startedAt),
      llmModel: `${selection.main.providerId}/${selection.main.modelId}`,
      ...(selection.embedding
        ? { embedModel: `${selection.embedding.provider}/${selection.embedding.modelId}` }
        : {}),
      ...(report ? { report } : {}),
      tokens,
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    };
    ctx.stdout(formatSyncLogLine(record));
    appendSlangSyncLog(ctx.paths.syncLogPath, record);
  }
}

/** models.main 纯文本 JSON 调用器（--sync 与 --import-chime 共用；onUsage 仅 --sync 传入记账）。 */
function createMainExtractJson(
  ctx: ResolvedSlangCliContext,
  onUsage?: (usage: UsageSnapshot) => void,
): (prompt: string, signal?: AbortSignal) => Promise<string> {
  const selection = loadModelsForCtx(ctx);
  const models = createFishModels(selection.main);
  assertModelExists(models, selection.main.providerId, selection.main.modelId);
  const mainModel = models.getModel(selection.main.providerId, selection.main.modelId)!;
  return async (prompt, signal) => {
    const effectiveSignal = signal ?? AbortSignal.timeout(180_000);
    const stream = models.streamSimple(
      mainModel,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { signal: effectiveSignal },
    );
    const message = await stream.result();
    if (message.usage && onUsage) {
      const input = message.usage.input ?? 0;
      const output = message.usage.output ?? 0;
      const cacheRead = message.usage.cacheRead ?? 0;
      const cacheWrite = message.usage.cacheWrite ?? 0;
      const total = message.usage.totalTokens ?? input + output;
      const cost = message.usage.cost?.total ?? 0;
      onUsage({ input, output, cacheRead, cacheWrite, total, cost });
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(`slang_sync_${message.stopReason}`);
    }
    return message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  };
}

const CHIME_DEFAULT_URL = "https://raw.githubusercontent.com/yuboxie/chime/main/data/chime_full.json";

function positiveIntFlag(args: readonly string[], flag: string): number | undefined {
  const raw = flagValue(args, flag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} 需要正整数，收到：${raw}`);
  }
  return value;
}

function printWikiImportReport(report: WikiImportReport, ctx: ResolvedSlangCliContext): void {
  ctx.stdout("WikiImportReport:");
  ctx.stdout(`  total:         ${report.total}`);
  ctx.stdout(`  batches:       ${report.batches}`);
  ctx.stdout(`  ingested:      ${report.ingested}`);
  ctx.stdout(`  merged:        ${report.merged}`);
  ctx.stdout(`  skipped:       ${report.skipped}`);
  ctx.stdout(`  rejected:      ${report.rejected}`);
  ctx.stdout(`  failedBatches: ${report.failedBatches}`);
  ctx.stdout(`  vectorized:    ${report.vectorized}`);
  ctx.stdout(OPS_WRITE_HINT);
}

async function cmdImportChime(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const source = flagValue(args, "--import-chime") ?? CHIME_DEFAULT_URL;
  const skipLlm = args.includes("--skip-llm");
  const noEmbed = args.includes("--no-embed");
  const force = args.includes("--force");
  const limit = positiveIntFlag(args, "--limit");
  const batchSize = positiveIntFlag(args, "--batch-size");
  const concurrency = positiveIntFlag(args, "--concurrency");

  let rawJson: unknown;
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source, {
      signal: AbortSignal.timeout(60_000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      ctx.stderr(`拉取 CHIME 数据集失败：HTTP ${res.status} ${source}`);
      return 1;
    }
    rawJson = await res.json();
  } else {
    const filePath = resolve(source);
    if (!existsSync(filePath)) {
      ctx.stderr(`找不到 CHIME 数据集文件：${filePath}`);
      return 1;
    }
    rawJson = JSON.parse(readFileSync(filePath, "utf8"));
  }
  const dataset = parseChimeDataset(rawJson);
  if (dataset.length === 0) {
    ctx.stderr("CHIME 数据集为空或无合法词条");
    return 1;
  }
  ctx.stdout(`数据集就绪：${dataset.length} 条（去重后），来源 ${source}`);

  const prompts = loadPrompts(ctx.paths.promptRoot, ctx.paths.agentsRoot);
  const enrichBatch = skipLlm ? undefined : createMainExtractJson(ctx);
  let embedder: EmbeddingClient | undefined;
  if (!noEmbed) {
    const loaded = tryCreateEmbedder(ctx);
    if (!loaded.embedder) {
      ctx.stderr(`[slang] 未启用向量化（${loaded.note ?? "无可用 embedding"}），将执行纯词面导入`);
    } else {
      embedder = loaded.embedder;
    }
  }

  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const report = await importWikiDataset({
      store,
      dataset,
      promptTemplate: prompts.slangWikiEnrich,
      ...(enrichBatch ? { enrichBatch } : {}),
      ...(embedder ? { embedder } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(batchSize !== undefined ? { batchSize } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      force,
      skipLlm,
      onProgress: (line) => ctx.stdout(line),
    });
    printWikiImportReport(report, ctx);
    return 0;
  } finally {
    store.close();
  }
}

async function cmdImportMoegirl(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const skipLlm = args.includes("--skip-llm");
  const noEmbed = args.includes("--no-embed");
  const force = args.includes("--force");
  const limit = positiveIntFlag(args, "--limit");
  const batchSize = positiveIntFlag(args, "--batch-size");
  const concurrency = positiveIntFlag(args, "--concurrency");
  const categories = splitCsv(flagValue(args, "--categories"));
  const api = flagValue(args, "--api");

  const prompts = loadPrompts(ctx.paths.promptRoot, ctx.paths.agentsRoot);
  const enrichBatch = skipLlm ? undefined : createMainExtractJson(ctx);
  let embedder: EmbeddingClient | undefined;
  if (!noEmbed) {
    const loaded = tryCreateEmbedder(ctx);
    if (!loaded.embedder) {
      ctx.stderr(`[slang] 未启用向量化（${loaded.note ?? "无可用 embedding"}），将执行纯词面导入`);
    } else {
      embedder = loaded.embedder;
    }
  }

  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    // 断点续传前置闸：已完整导入的标题根本不发 revisions 正文请求，保护公益镜像站
    const dataset = await fetchMoegirlDataset({
      ...(api ? { api } : {}),
      ...(categories.length > 0 ? { categories } : {}),
      ...(limit !== undefined ? { limit } : {}),
      skipTitle: (title) => {
        if (force) return false;
        const existing = store.findByCanonicalName(title);
        return (
          existing !== undefined &&
          existing.sourceKind === "wiki" &&
          (embedder ? store.hasVectors(existing.id) : true)
        );
      },
    });
    if (dataset.length === 0) {
      ctx.stdout("萌娘百科：无需要导入的新词条（已完整导入的标题均在拉取正文前跳过）");
      return 0;
    }
    ctx.stdout(`数据集就绪：${dataset.length} 条（去重与残页过滤后），来源 ${api ?? "moegirl.uk"}`);
    const report = await importWikiDataset({
      store,
      dataset,
      promptTemplate: prompts.slangWikiEnrich,
      ...(enrichBatch ? { enrichBatch } : {}),
      ...(embedder ? { embedder } : {}),
      ...(batchSize !== undefined ? { batchSize } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      force,
      skipLlm,
      idPrefix: "moegirl",
      onProgress: (line) => ctx.stdout(line),
    });
    printWikiImportReport(report, ctx);
    return 0;
  } finally {
    store.close();
  }
}

function cmdStats(ctx: ResolvedSlangCliContext): number {
  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const s = store.stats();
    const coverage = s.activeEntries > 0 ? ((s.vectorizedEntries / s.activeEntries) * 100).toFixed(1) : "0.0";
    ctx.stdout(`dbPath: ${ctx.paths.slangDbPath}`);
    ctx.stdout(`totalEntries: ${s.totalEntries}`);
    ctx.stdout(`activeEntries: ${s.activeEntries}`);
    ctx.stdout(`archivedEntries: ${s.archivedEntries}`);
    ctx.stdout(`vectorCoverage: ${s.vectorizedEntries}/${s.activeEntries} (${coverage}%), vectorCount=${s.vectorCount}`);
    ctx.stdout(`vectorsRev: ${s.vectorsRev}`);
    if (s.embeddingModel) {
      ctx.stdout(`embedding: ${s.embeddingModel} (dim=${s.embeddingDim ?? "?"})`);
    }
    if (s.lastSyncAt !== undefined) {
      ctx.stdout(`lastSyncAt: ${new Date(s.lastSyncAt).toISOString()}`);
    }
    ctx.stdout(`missLog: pending=${s.pendingMisses}, ingested=${s.ingestedMisses}, ignored=${s.ignoredMisses}`);
    if (s.topHits.length === 0) {
      ctx.stdout("topHits: (none)");
    } else {
      ctx.stdout("topHits:");
      for (const hit of s.topHits) {
        ctx.stdout(`  - ${hit.canonicalName} [${hit.id}] hits=${hit.hitCount}`);
      }
    }
    // 最近一次同步的 token 消耗摘要（同步日志缺失/为空时静默略过）
    const lastSync = readLastSlangSyncLog(ctx.paths.syncLogPath);
    if (lastSync) {
      ctx.stdout(
        `lastSyncTokens: day=${lastSync.day} llmTotal=${lastSync.tokens.llm.total} embedTokens=${lastSync.tokens.embed.totalTokens} (trigger=${lastSync.trigger}, ok=${lastSync.ok})`,
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

function cmdReport(args: readonly string[], ctx: ResolvedSlangCliContext): number {
  const daysRaw = flagValue(args, "--days");
  let days: number | undefined;
  if (args.includes("--days") && daysRaw === undefined) {
    ctx.stderr("--days 需要一个 1–30 的整数值");
    return 1;
  }
  if (daysRaw !== undefined) {
    days = Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      ctx.stderr(`--days 需要 1–30 的整数，收到：${daysRaw}`);
      return 1;
    }
  }
  try {
    const report = buildSlangReport({
      fishDbPath: join(ctx.paths.dataHome, "fish.db"),
      slangDbPath: ctx.paths.slangDbPath,
      syncLogPath: ctx.paths.syncLogPath,
      ...(days !== undefined ? { days } : {}),
    });
    if (args.includes("--json")) {
      ctx.stdout(JSON.stringify(report, null, 2));
    } else {
      ctx.stdout(formatSlangReport(report));
    }
    return 0;
  } catch (err) {
    ctx.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function cmdCleanBroadTags(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const dryRun = args.includes("--dry-run");
  const noEmbed = args.includes("--no-embed");
  if (!existsSync(ctx.paths.slangDbPath)) {
    ctx.stderr(`热梗库不存在：${ctx.paths.slangDbPath}`);
    return 1;
  }
  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const entries = store.listActiveEntries();
    let removedTotal = 0;
    const samples: string[] = [];
    const changedEntries: SlangEntryInput[] = [];
    for (const entry of entries) {
      const aliases = filterBroadSlangTags(entry.aliases, {
        excludeCanonical: entry.canonicalName,
        dropBareExtensions: true,
      });
      const entities = filterBroadSlangTags(entry.entities, {
        excludeCanonical: entry.canonicalName,
        dropBareExtensions: true,
      });
      const entityNorms = new Set(entities.map((item) => normalizeTerm(item)));
      const associations = filterBroadSlangTags(entry.associations, {
        excludeCanonical: entry.canonicalName,
        dropBareExtensions: true,
      }).filter((item) => !entityNorms.has(normalizeTerm(item)));
      const removed = [
        ...entry.aliases.filter((x) => !aliases.includes(x)),
        ...entry.entities.filter((x) => !entities.includes(x)),
        ...entry.associations.filter((x) => !associations.includes(x)),
      ];
      if (removed.length === 0) continue;
      removedTotal += removed.length;
      if (samples.length < 10) {
        samples.push(`  - ${entry.canonicalName} [${entry.id}] 剔除 ${removed.length} 项：${removed.join("、")}`);
      }
      changedEntries.push({ ...entry, aliases, entities, associations });
    }
    const changed = changedEntries.length;

    // S11：写事务外批量重算变更词条三视图向量；--no-embed / 无 embedder / 失败时降级清旧向量防漂移 (C4)
    let vectorsByIndex: (Partial<Record<SlangVectorView, Float32Array>> | undefined)[] | undefined;
    let usedEmbedder: EmbeddingClient | undefined;
    if (!dryRun && !noEmbed && changed > 0) {
      const loaded = tryCreateEmbedder(ctx);
      if (!loaded.embedder) {
        ctx.stderr(`[slang] 未启用向量重算（${loaded.note ?? "无可用 embedding"}），变更词条将清空旧向量防漂移`);
      } else {
        usedEmbedder = loaded.embedder;
        try {
          const flatVectors = await loaded.embedder.embedTexts(changedEntries.flatMap(buildEntryViewTexts));
          if (flatVectors.length === changed * 3) {
            vectorsByIndex = changedEntries.map((_entry, idx) => ({
              entity_alias: flatVectors[idx * 3]!,
              association: flatVectors[idx * 3 + 1]!,
              meaning: flatVectors[idx * 3 + 2]!,
            }));
          }
        } catch (err) {
          const reason = err instanceof EmbeddingUnavailableError ? `${err.reason}: ${err.message}` : "向量请求失败";
          ctx.stderr(`[slang] 向量批量重算失败（${reason}），降级为清空旧向量防漂移`);
        }
      }
    }

    let vectorized = 0;
    if (!dryRun) {
      for (let i = 0; i < changedEntries.length; i++) {
        const vectors = vectorsByIndex?.[i];
        store.upsertEntry(changedEntries[i]!, vectors, "clean-broad-tags");
        if (vectors) vectorized += 1;
      }
      if (usedEmbedder && vectorized > 0) {
        store.setMeta("embedding_model", usedEmbedder.modelId);
        store.setMeta("embedding_dim", String(usedEmbedder.dimensions));
      }
    }

    ctx.stdout(`泛化 tag 清理${dryRun ? "预览（--dry-run，未写库）" : "完成"}：`);
    ctx.stdout(`  扫描条数：${entries.length}`);
    ctx.stdout(`  变更条数：${changed}`);
    ctx.stdout(`  清理 tag 总数：${removedTotal}`);
    if (samples.length > 0) {
      ctx.stdout(`  样例（前 ${samples.length} 条）：`);
      for (const line of samples) ctx.stdout(line);
    }
    if (!dryRun) {
      if (changed > 0) {
        if (vectorized > 0) {
          ctx.stdout(`已重算 ${vectorized}/${changed} 条变更词条的三视图向量（未重算的旧向量已清空防漂移）；vectors_rev 已自增，容器侧零重启热刷新。`);
        } else {
          ctx.stdout("变更词条的旧向量已清空防漂移，可经 --seed / 重新导入重建；vectors_rev 已自增，容器侧零重启热刷新。");
        }
      }
      const edgeStats = store.rebuildEdges();
      ctx.stdout(`边重建：edges=${edgeStats.edges} entriesWithEdges=${edgeStats.entriesWithEdges}`);
      if (changed > 0) ctx.stdout(OPS_WRITE_HINT);
    }
    return 0;
  } finally {
    store.close();
  }
}

async function cmdReEnrichBroken(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const dryRun = args.includes("--dry-run");
  const noEmbed = args.includes("--no-embed");
  const limit = positiveIntFlag(args, "--limit");
  const batchSize = positiveIntFlag(args, "--batch-size");
  if (!existsSync(ctx.paths.slangDbPath)) {
    ctx.stderr(`热梗库不存在：${ctx.paths.slangDbPath}`);
    return 1;
  }
  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const entries = store.listActiveEntries();
    const broken = entries.filter(isBrokenSlangEntry);

    if (dryRun) {
      ctx.stdout("半成品词条重富化预览（--dry-run，不调 LLM、不写库）：");
      ctx.stdout(`  扫描总数：${entries.length}`);
      ctx.stdout(`  半成品条数：${broken.length}`);
      const samples = broken.slice(0, 15);
      if (samples.length > 0) {
        ctx.stdout(`  样例（前 ${samples.length} 条）：`);
        for (const entry of samples) {
          const reasons: string[] = [];
          if (entry.entities.length === 0 && entry.associations.length === 0) reasons.push("entities/associations 全空");
          if (entry.usageHint.trim().length === 0) reasons.push("usageHint 为空");
          if (BROKEN_MEANING_NOISE_RE.test(entry.meaning)) reasons.push("meaning 含 wiki 模板噪声");
          ctx.stdout(`  - ${entry.canonicalName} [${entry.id}]：${reasons.join("；")}`);
        }
      }
      return 0;
    }

    const selected = limit !== undefined ? broken.slice(0, limit) : broken;
    let fixed = 0;
    let rejected = 0;
    let failedBatches = 0;
    let vectorized = 0;
    if (selected.length > 0) {
      const prompts = loadPrompts(ctx.paths.promptRoot, ctx.paths.agentsRoot);
      const enrichBatch = createMainExtractJson(ctx);
      let embedder: EmbeddingClient | undefined;
      if (!noEmbed) {
        const loaded = tryCreateEmbedder(ctx);
        if (!loaded.embedder) {
          ctx.stderr(`[slang] 未启用向量化（${loaded.note ?? "无可用 embedding"}），将执行纯词面重富化`);
        } else {
          embedder = loaded.embedder;
        }
      }
      const report = await reEnrichSlangEntries({
        store,
        entries: selected,
        promptTemplate: prompts.slangWikiEnrich,
        enrichBatch,
        ...(embedder ? { embedder } : {}),
        batchSize: batchSize ?? 10,
        onProgress: (line) => ctx.stdout(line),
      });
      fixed = report.fixed;
      rejected = report.rejected;
      failedBatches = report.failedBatches;
      vectorized = report.vectorized;
    }

    const edgeStats = store.rebuildEdges();
    ctx.stdout("半成品词条重富化完成：");
    ctx.stdout(`  scanned: ${entries.length}`);
    ctx.stdout(`  broken: ${broken.length}`);
    ctx.stdout(`  selected: ${selected.length}`);
    ctx.stdout(`  fixed: ${fixed}`);
    ctx.stdout(`  rejected: ${rejected}`);
    ctx.stdout(`  failed: ${failedBatches}`);
    ctx.stdout(`  vectorized: ${vectorized}`);
    ctx.stdout(`  edges: ${edgeStats.edges}`);
    ctx.stdout(`  entriesWithEdges: ${edgeStats.entriesWithEdges}`);
    ctx.stdout(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

function cmdRebuildEdges(ctx: ResolvedSlangCliContext): number {
  if (!existsSync(ctx.paths.slangDbPath)) {
    ctx.stderr(`热梗库不存在：${ctx.paths.slangDbPath}`);
    return 1;
  }
  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const res = store.rebuildEdges();
    ctx.stdout("关联词条边重建完成：");
    ctx.stdout(`  edges: ${res.edges}`);
    ctx.stdout(`  entriesWithEdges: ${res.entriesWithEdges}`);
    const hubs = store.topEdgeHubs(10);
    if (hubs.length > 0) {
      ctx.stdout("枢纽词条（边数 Top 10）：");
      for (const hub of hubs) {
        ctx.stdout(`  - ${hub.canonicalName} [${hub.id}] edges=${hub.edgeCount}`);
      }
    }
    ctx.stdout(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

async function cmdRollback(args: readonly string[], ctx: ResolvedSlangCliContext): Promise<number> {
  const entryId = flagValue(args, "--rollback")?.trim();
  if (!entryId) {
    ctx.stderr("--rollback 需要传入 <entryId>");
    return 1;
  }
  if (!existsSync(ctx.paths.slangDbPath)) {
    ctx.stderr(`热梗库不存在：${ctx.paths.slangDbPath}`);
    return 1;
  }

  // 在写事务外先读取上一版历史快照并按需计算向量，防止长事务持锁或旧向量漂移 (C4 + S11)
  let snapshot: SlangEntryInput | undefined;
  const ro = new DatabaseSync(ctx.paths.slangDbPath, { readOnly: true, timeout: 5000 });
  try {
    const row = ro
      .prepare("SELECT snapshot_json FROM entry_history WHERE entry_id = ? ORDER BY id DESC LIMIT 1")
      .get(entryId) as { snapshot_json: string } | undefined;
    if (row) snapshot = JSON.parse(row.snapshot_json) as SlangEntryInput;
  } finally {
    ro.close();
  }

  if (!snapshot) {
    ctx.stderr(`未找到词条「${entryId}」的可回滚历史快照`);
    return 1;
  }

  let vectors: Partial<Record<SlangVectorView, Float32Array>> | undefined;
  const { embedder } = tryCreateEmbedder(ctx);
  if (embedder) {
    try {
      const vecs = await embedder.embedTexts(buildEntryViewTexts(snapshot));
      if (vecs.length === 3) {
        vectors = {
          entity_alias: vecs[0],
          association: vecs[1],
          meaning: vecs[2],
        };
      }
    } catch (err) {
      const reason = err instanceof EmbeddingUnavailableError ? `${err.reason}: ${err.message}` : "向量请求失败";
      ctx.stderr(`[slang] 回滚向量重算失败（${reason}），将清空旧向量防漂移`);
    }
  }

  const store = new SlangStore(ctx.paths.slangDbPath);
  try {
    const restored = store.rollbackEntry(entryId, vectors);
    if (!restored) {
      ctx.stderr(`未找到词条「${entryId}」的可回滚历史快照`);
      return 1;
    }
    if (embedder && vectors) {
      store.setMeta("embedding_model", embedder.modelId);
      store.setMeta("embedding_dim", String(embedder.dimensions));
    }
    ctx.stdout(
      `已回滚词条：${restored.canonicalName} [${restored.id}]，向量状态=${vectors ? "已重算" : "已清空防漂移"}`,
    );
    ctx.stdout(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

export async function runSlangCli(
  argv: readonly string[],
  ctx?: Partial<SlangCliContext>,
): Promise<number> {
  const resolved = resolveSlangCliContext(ctx);
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
      printHelp(resolved);
      return 0;
    }

    const modes = (
      ["--probe", "--seed", "--search", "--sync", "--import-chime", "--import-moegirl", "--stats", "--report", "--clean-broad-tags", "--re-enrich-broken", "--rebuild-edges", "--rollback"] as const
    ).filter((m) => argv.includes(m));
    if (modes.length === 0) {
      printHelp(resolved);
      return 1;
    }
    if (modes.length > 1) {
      resolved.stderr(`以下子命令互斥，一次只能执行一个：${modes.join(" ")}`);
      return 1;
    }

    const mode = modes[0]!;
    switch (mode) {
      case "--probe":
        return await cmdProbe(resolved);
      case "--seed":
        return await cmdSeed(argv, resolved);
      case "--search":
        return await cmdSearch(argv, resolved);
      case "--sync":
        return await cmdSync(resolved);
      case "--import-chime":
        return await cmdImportChime(argv, resolved);
      case "--import-moegirl":
        return await cmdImportMoegirl(argv, resolved);
      case "--stats":
        return cmdStats(resolved);
      case "--report":
        return cmdReport(argv, resolved);
      case "--clean-broad-tags":
        return await cmdCleanBroadTags(argv, resolved);
      case "--re-enrich-broken":
        return await cmdReEnrichBroken(argv, resolved);
      case "--rebuild-edges":
        return cmdRebuildEdges(resolved);
      case "--rollback":
        return await cmdRollback(argv, resolved);
    }
  } catch (err) {
    resolved.stderr(`slang CLI 执行失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runSlangCli(process.argv.slice(2));
}
