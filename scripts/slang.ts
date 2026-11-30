/**
 * 互联网热梗百科（Slang Wiki）运维与冷启动 CLI（不进鱼的工具面）。
 *
 * 用法：
 *   npm run slang -- --probe
 *   npm run slang -- --seed [path] [--no-embed]
 *   npm run slang -- --search "<query>" [--entities a,b] [--clues c,d] [--limit 3]
 *   npm run slang -- --sync
 *   npm run slang -- --stats
 *   npm run slang -- --rollback <entryId>
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadFishConfig } from "../src/fish-config.ts";
import { loadFishModels, type EmbeddingModelConfig } from "../src/model/config.ts";
import { assertModelExists, createFishModels } from "../src/model/models.ts";
import { PROMPT_ROOT, REPO_ROOT, SLANG_DB_PATH } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import {
  createEmbeddingClient,
  EmbeddingUnavailableError,
  type EmbeddingClient,
} from "../src/slang/embed.ts";
import { runSlangSync } from "../src/slang/etl.ts";
import { retrieveSlang } from "../src/slang/retrieve.ts";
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

function printHelp(): void {
  console.log(`用法：npm run slang -- <命令> [选项]

命令：
  --probe                                探测 models.embedding (dashscope) 连通性（脱敏零 key）
  --seed [path] [--no-embed]             幂等导入种子 JSON（默认 config/slang-seed.json）
  --search "<query>" [--entities a,b] [--clues c,d] [--limit N]
                                         本地调试四路混合召回与诊断
  --sync                                 手动执行一次全自动 ETL 同步（miss_log + 热榜）
  --stats                                查看词条总数、向量覆盖率、待处理 miss_log 与 Top 命中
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

function tryCreateEmbedder(): { embedder?: EmbeddingClient; config?: EmbeddingModelConfig; note?: string } {
  try {
    const selection = loadFishModels();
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

async function cmdProbe(): Promise<number> {
  let embCfg: EmbeddingModelConfig | undefined;
  try {
    embCfg = loadFishModels().embedding;
  } catch (err) {
    console.error(`探测失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!embCfg) {
    console.error("探测失败：config/models.json 未配置 models.embedding 角色");
    return 1;
  }
  const client = createEmbeddingClient(embCfg);
  const res = await client.probe();
  console.log(`provider: ${embCfg.provider}`);
  console.log(`model: ${embCfg.modelId}`);
  console.log(`configuredDimensions: ${embCfg.dimensions}`);
  if (res.ok) {
    console.log(`status: ok`);
    console.log(`dimensions: ${res.dimensions}`);
    console.log(`latencyMs: ${res.latencyMs}`);
    return 0;
  }
  console.log(`status: fail`);
  console.error(`reason: ${res.reason}`);
  return 1;
}

async function cmdSeed(args: readonly string[]): Promise<number> {
  const noEmbed = args.includes("--no-embed");
  const customPath = flagValue(args, "--seed");
  const seedPath = customPath ? resolve(customPath) : join(REPO_ROOT, "config", "slang-seed.json");
  if (!existsSync(seedPath)) {
    console.error(`找不到种子文件：${seedPath}`);
    return 1;
  }

  const entries = validateSeedEntries(JSON.parse(readFileSync(seedPath, "utf8")), seedPath);

  // S11：向量计算一律在事务外批量完成后再写库
  let vectorsByIndex: (Partial<Record<SlangVectorView, Float32Array>> | undefined)[] | undefined;
  let usedEmbedder: EmbeddingClient | undefined;
  if (!noEmbed) {
    const loaded = tryCreateEmbedder();
    if (!loaded.embedder) {
      console.warn(`[slang] 未启用向量化（${loaded.note ?? "无可用 embedding"}），将执行纯词面导入`);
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
        console.warn(`[slang] 向量批量计算失败（${reason}），降级为纯词面导入`);
      }
    }
  }

  const store = new SlangStore(SLANG_DB_PATH);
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
    console.log(
      `种子导入完成：共 ${entries.length} 条（新增 ${inserted} / 更新 ${updated} / 向量化 ${vectorized}），库内总计 ${stats.totalEntries} 条（vectors_rev=${stats.vectorsRev}）`,
    );
    console.log(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

async function cmdSearch(args: readonly string[]): Promise<number> {
  const query = (flagValue(args, "--search") ?? "").trim();
  const entities = splitCsv(flagValue(args, "--entities"));
  const clues = splitCsv(flagValue(args, "--clues"));
  const limitRaw = flagValue(args, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;

  if (!query && entities.length === 0 && clues.length === 0) {
    console.error('请至少提供 --search "<query>"、--entities 或 --clues 之一');
    return 1;
  }

  const { embedder } = tryCreateEmbedder();
  const store = new SlangStore(SLANG_DB_PATH);
  try {
    const res = await retrieveSlang(store, embedder, {
      ...(query ? { query } : {}),
      ...(entities.length > 0 ? { entities } : {}),
      ...(clues.length > 0 ? { clues } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    });

    console.log(`matchLevel: ${res.matchLevel}`);
    console.log(`bridgeMatched: ${String(res.bridgeMatched)}`);
    console.log(`degraded: ${String(res.degraded)}${res.degradedReason ? ` (${res.degradedReason})` : ""}`);
    console.log(
      `suggestedSearchQueries: ${res.suggestedSearchQueries.length > 0 ? res.suggestedSearchQueries.join(" | ") : "(none)"}`,
    );
    console.log(`hits (${res.hits.length}):`);
    res.hits.forEach((hit, idx) => {
      console.log(
        `  ${idx + 1}. ${hit.entry.canonicalName} [${hit.entry.id}] (${hit.entry.kind}) score=${hit.score.toFixed(4)}`,
      );
      console.log(
        `     entityMatched=${String(hit.entityMatched)} bridgeMatched=${String(hit.bridgeMatched)} sources=${hit.sources.join(",")}`,
      );
      console.log(`     matchedAssociations=${hit.matchedAssociations.join(",") || "(none)"}`);
      console.log(`     meaning: ${hit.entry.meaning}`);
      console.log(`     usageHint: ${hit.entry.usageHint}`);
    });
    return 0;
  } finally {
    store.close();
  }
}

async function cmdSync(): Promise<number> {
  const selection = loadFishModels();
  const models = createFishModels(selection.main);
  assertModelExists(models, selection.main.providerId, selection.main.modelId);
  const mainModel = models.getModel(selection.main.providerId, selection.main.modelId)!;
  const prompts = loadPrompts(PROMPT_ROOT);
  const slangConfig = loadFishConfig().config.slang;
  const embedder =
    selection.embedding && selection.embedding.apiKey.trim()
      ? createEmbeddingClient(selection.embedding)
      : undefined;

  const extractJson = async (prompt: string, signal?: AbortSignal): Promise<string> => {
    const effectiveSignal = signal ?? AbortSignal.timeout(180_000);
    const stream = models.streamSimple(
      mainModel,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { signal: effectiveSignal },
    );
    const message = await stream.result();
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(`slang_sync_${message.stopReason}`);
    }
    return message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  };

  const store = new SlangStore(SLANG_DB_PATH);
  try {
    const report = await runSlangSync({
      store,
      embedder,
      extractJson,
      promptTemplate: prompts.slangExtract,
      hotlistSources: slangConfig.hotlistSources,
      maxMissPerSync: slangConfig.maxMissPerSync,
    });
    console.log("SlangSyncReport:");
    console.log(`  missesProcessed: ${report.missesProcessed}`);
    console.log(`  hotlistFetched:  ${report.hotlistFetched}`);
    console.log(`  ingested:        ${report.ingested}`);
    console.log(`  merged:          ${report.merged}`);
    console.log(`  rejected:        ${report.rejected}`);
    console.log(`  archived:        ${report.archived}`);
    console.log(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

function cmdStats(): number {
  const store = new SlangStore(SLANG_DB_PATH);
  try {
    const s = store.stats();
    const coverage = s.activeEntries > 0 ? ((s.vectorizedEntries / s.activeEntries) * 100).toFixed(1) : "0.0";
    console.log(`dbPath: ${SLANG_DB_PATH}`);
    console.log(`totalEntries: ${s.totalEntries}`);
    console.log(`activeEntries: ${s.activeEntries}`);
    console.log(`archivedEntries: ${s.archivedEntries}`);
    console.log(`vectorCoverage: ${s.vectorizedEntries}/${s.activeEntries} (${coverage}%), vectorCount=${s.vectorCount}`);
    console.log(`vectorsRev: ${s.vectorsRev}`);
    if (s.embeddingModel) {
      console.log(`embedding: ${s.embeddingModel} (dim=${s.embeddingDim ?? "?"})`);
    }
    if (s.lastSyncAt !== undefined) {
      console.log(`lastSyncAt: ${new Date(s.lastSyncAt).toISOString()}`);
    }
    console.log(`missLog: pending=${s.pendingMisses}, ingested=${s.ingestedMisses}, ignored=${s.ignoredMisses}`);
    if (s.topHits.length === 0) {
      console.log("topHits: (none)");
    } else {
      console.log("topHits:");
      for (const hit of s.topHits) {
        console.log(`  - ${hit.canonicalName} [${hit.id}] hits=${hit.hitCount}`);
      }
    }
    return 0;
  } finally {
    store.close();
  }
}

async function cmdRollback(args: readonly string[]): Promise<number> {
  const entryId = flagValue(args, "--rollback")?.trim();
  if (!entryId) {
    console.error("--rollback 需要传入 <entryId>");
    return 1;
  }
  if (!existsSync(SLANG_DB_PATH)) {
    console.error(`热梗库不存在：${SLANG_DB_PATH}`);
    return 1;
  }

  // 在写事务外先读取上一版历史快照并按需计算向量，防止长事务持锁或旧向量漂移 (C4 + S11)
  let snapshot: SlangEntryInput | undefined;
  const ro = new DatabaseSync(SLANG_DB_PATH, { readOnly: true, timeout: 5000 });
  try {
    const row = ro
      .prepare("SELECT snapshot_json FROM entry_history WHERE entry_id = ? ORDER BY id DESC LIMIT 1")
      .get(entryId) as { snapshot_json: string } | undefined;
    if (row) snapshot = JSON.parse(row.snapshot_json) as SlangEntryInput;
  } finally {
    ro.close();
  }

  if (!snapshot) {
    console.error(`未找到词条「${entryId}」的可回滚历史快照`);
    return 1;
  }

  let vectors: Partial<Record<SlangVectorView, Float32Array>> | undefined;
  const { embedder } = tryCreateEmbedder();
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
      console.warn(`[slang] 回滚向量重算失败（${reason}），将清空旧向量防漂移`);
    }
  }

  const store = new SlangStore(SLANG_DB_PATH);
  try {
    const restored = store.rollbackEntry(entryId, vectors);
    if (!restored) {
      console.error(`未找到词条「${entryId}」的可回滚历史快照`);
      return 1;
    }
    if (embedder && vectors) {
      store.setMeta("embedding_model", embedder.modelId);
      store.setMeta("embedding_dim", String(embedder.dimensions));
    }
    console.log(
      `已回滚词条：${restored.canonicalName} [${restored.id}]，向量状态=${vectors ? "已重算" : "已清空防漂移"}`,
    );
    console.log(OPS_WRITE_HINT);
    return 0;
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  const modes = (["--probe", "--seed", "--search", "--sync", "--stats", "--rollback"] as const).filter((m) =>
    args.includes(m),
  );
  if (modes.length === 0) {
    printHelp();
    process.exit(1);
  }
  if (modes.length > 1) {
    console.error(`以下子命令互斥，一次只能执行一个：${modes.join(" ")}`);
    process.exit(1);
  }

  const mode = modes[0]!;
  let code = 1;
  switch (mode) {
    case "--probe":
      code = await cmdProbe();
      break;
    case "--seed":
      code = await cmdSeed(args);
      break;
    case "--search":
      code = await cmdSearch(args);
      break;
    case "--sync":
      code = await cmdSync();
      break;
    case "--stats":
      code = cmdStats();
      break;
    case "--rollback":
      code = await cmdRollback(args);
      break;
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(`slang CLI 执行失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
