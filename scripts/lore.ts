/**
 * 人格 Lorebook（`prompt/personas/<名>/lore.md`）召回观测与单点诊断 CLI（不进鱼的工具面，严格只读）。
 *
 *   npm run lore -- --report [--days N] [--persona <名>] [--json]
 *   npm run lore -- --search "<query>" --persona <名> [--no-embed]
 *   npm run lore -- --help
 *
 * - `--report`：按天 / 按人格 / 按词条统计 `[人设参考]` 尾段的实际命中（只读 `<DATA_HOME>/fish.db`），
 *   并按 `textContentKey` 精确校验 `persona-lore-vectors.json` 的覆盖率与 stale key；
 * - `--search`：对一句话复现某人格的规则命中（含具体命中的 `keys:` 表达式）与全部词条的余弦分数；
 *   只读向量缓存文件，不写缓存、不写任何 DB、不打印任何 key。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadFishModels } from "../src/model/config.ts";
import { cosineDot } from "../src/memory/vectors.ts";
import { DATA_HOME, PERSONA_LORE_VECTORS_PATH, PROMPT_ROOT } from "../src/paths.ts";
import {
  LORE_MAX_HITS,
  PERSONA_LORE_SEMANTIC_THRESHOLD,
  explainPersonaLoreRuleHits,
} from "../src/prompt/lore.ts";
import {
  LORE_REPORT_DEFAULT_DAYS,
  LORE_REPORT_MAX_DAYS,
  buildPersonaLoreReport,
  formatPersonaLoreReport,
  loadPersonaLoreInventory,
  readPersonaLoreVectorCache,
} from "../src/prompt/lore-report.ts";
import { createEmbeddingClient, type EmbeddingClient } from "../src/slang/embed.ts";

function printHelp(): void {
  console.log(`用法：npm run lore -- <命令> [选项]

命令：
  --report [--days N] [--persona <名>] [--json]
                                         人格 Lorebook 召回效果报表（严格只读 fish.db + persona-lore-vectors.json；默认近 ${LORE_REPORT_DEFAULT_DAYS} 天，N 限 1–${LORE_REPORT_MAX_DAYS}）
                                         含人格词条底盘与向量缓存覆盖 / 按天召回总览 / 按人格指标 / Top 命中词条 / 0 命中词条 / 最近命中抽样
  --search "<query>" --persona <名> [--no-embed]
                                         单点诊断：列出该人格 lore.md 的规则命中词条（含命中的 keys: 表达式），
                                         并在可用时对 <query> 算向量，按余弦相似度降序打印全部词条分数与 ${PERSONA_LORE_SEMANTIC_THRESHOLD.toFixed(2)} 阈值判定
                                         （只读向量缓存，不写缓存、不写库、不打印 key；--no-embed 跳过语义部分）
  --help                                打印本说明`);
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return undefined;
  return next;
}

function tryCreateEmbedder(): { embedder?: EmbeddingClient; note?: string } {
  try {
    const selection = loadFishModels();
    if (!selection.embedding) return { note: "models.json 未配置 models.embedding" };
    if (!selection.embedding.apiKey.trim()) {
      return { note: `config/auth.json 缺少 ${selection.embedding.provider} API key` };
    }
    return { embedder: createEmbeddingClient(selection.embedding) };
  } catch (err) {
    return { note: err instanceof Error ? err.message : String(err) };
  }
}

function cmdReport(args: readonly string[]): number {
  const daysRaw = flagValue(args, "--days");
  const days = daysRaw !== undefined ? Number(daysRaw) : undefined;
  if (daysRaw !== undefined && (days === undefined || !Number.isInteger(days) || days < 1 || days > LORE_REPORT_MAX_DAYS)) {
    console.error(`--days 需要 1–${LORE_REPORT_MAX_DAYS} 的整数，收到：${daysRaw}`);
    return 1;
  }
  const personaRaw = flagValue(args, "--persona")?.trim();
  const persona = personaRaw && personaRaw.length > 0 ? personaRaw : undefined;

  const report = buildPersonaLoreReport({
    fishDbPath: join(DATA_HOME, "fish.db"),
    promptRoot: PROMPT_ROOT,
    vectorsPath: PERSONA_LORE_VECTORS_PATH,
    ...(days !== undefined ? { days } : {}),
    ...(persona !== undefined ? { persona } : {}),
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatPersonaLoreReport(report));
  }
  return 0;
}

async function cmdSearch(args: readonly string[]): Promise<number> {
  const query = (flagValue(args, "--search") ?? "").trim();
  const persona = flagValue(args, "--persona")?.trim();
  if (!query) {
    console.error('请提供 --search "<query>"');
    return 1;
  }
  if (!persona) {
    console.error("请提供 --persona <名>（单点诊断只针对一个人格的 lore.md）");
    return 1;
  }

  const inventory = loadPersonaLoreInventory(PROMPT_ROOT, persona);
  const book = inventory[0];
  if (!book) {
    console.error(`人格 ${persona} 未配置 lore.md（promptRoot=${PROMPT_ROOT}）`);
    return 1;
  }
  const entries = book.entries.map((item) => item.entry);
  console.log(`人格：${persona}（lore.md 共 ${entries.length} 条词条）`);
  console.log(`查询：${JSON.stringify(query)}`);
  if ([...query].length < 2) {
    console.log("告警：查询不足 2 码点，运行时语义兜底不会触发（仅规则命中生效）");
  }
  console.log("");

  // ① 规则命中（不截断，排序与运行时 matchPersonaLore 一致）
  const ruleHits = explainPersonaLoreRuleHits(entries, [query]);
  console.log(`【① 规则命中（matchPersonaLore）】全部命中 ${ruleHits.length} 条：`);
  if (ruleHits.length === 0) console.log("(无)");
  for (const hit of ruleHits) {
    console.log(`- ${hit.entry.id}  命中 keys: ${hit.matchedKeys.join(" | ")}`);
  }
  const selected = ruleHits.slice(0, LORE_MAX_HITS).map((hit) => hit.entry.id);
  console.log(`截断至 LORE_MAX_HITS=${LORE_MAX_HITS} 后本轮实际入选：${selected.length > 0 ? selected.join("、") : "(无)"}`);
  console.log("");

  // ② 语义兜底：只读向量缓存 + 现算查询向量（不落盘）
  console.log(`【② 语义兜底（余弦相似度，阈值 ${PERSONA_LORE_SEMANTIC_THRESHOLD.toFixed(2)}）】`);
  if (args.includes("--no-embed")) {
    console.log("(--no-embed 已跳过)");
    return 0;
  }
  if (!existsSync(PERSONA_LORE_VECTORS_PATH)) {
    console.log(`向量缓存不存在：${PERSONA_LORE_VECTORS_PATH}（运行时首轮后会后台预热；本工具不写缓存）`);
    return 0;
  }
  const cache = readPersonaLoreVectorCache(PERSONA_LORE_VECTORS_PATH);
  for (const w of cache.warnings) console.log(`告警：${w}`);
  if (cache.cachedKeys === 0) {
    console.log("向量缓存里没有任何可用向量，无法计算分数。");
    return 0;
  }
  const { embedder, note } = tryCreateEmbedder();
  if (!embedder) {
    console.log(`无法构造 models.embedding 客户端：${note ?? "未知原因"}`);
    return 0;
  }
  if (cache.modelId !== undefined && cache.modelId !== embedder.modelId) {
    console.log(`告警：缓存 modelId=${cache.modelId} 与 models.embedding（${embedder.modelId}）不一致，分数仅供参考`);
  }
  if (cache.dimensions !== undefined && cache.dimensions !== embedder.dimensions) {
    console.log(`告警：缓存 dim=${cache.dimensions} 与 models.embedding（${embedder.dimensions}）不一致，分数仅供参考`);
  }

  let queryVec: Float32Array | undefined;
  try {
    [queryVec] = await embedder.embedTexts([query]);
  } catch (err) {
    console.log(`查询向量计算失败（${err instanceof Error ? err.message : String(err)}），运行时同样会 fail-open 只用规则结果。`);
    return 0;
  }
  if (!queryVec) {
    console.log("查询向量计算返回空，无法计算分数。");
    return 0;
  }

  const invalidKeys = new Set(cache.invalidKeys);
  const scored = book.entries
    .map(({ entry, key }) => {
      const vec = cache.vectors.get(key);
      return {
        id: entry.id,
        score: vec ? cosineDot(queryVec, vec) : undefined,
        stale: !vec && invalidKeys.has(key),
      };
    })
    .sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  console.log(`缓存：model=${cache.modelId ?? "?"} dim=${cache.dimensions ?? "?"} key 总数=${cache.cachedKeys}；该人格词条覆盖 ${scored.filter((s) => s.score !== undefined).length}/${scored.length}`);
  console.log("分数    判定            词条");
  for (const s of scored) {
    const verdict = s.score === undefined
      ? (s.stale ? "向量无效(stale)" : "无缓存向量")
      : s.score >= PERSONA_LORE_SEMANTIC_THRESHOLD ? "✓ 过阈值" : "未达阈值";
    console.log(`${s.score === undefined ? "  --  " : s.score.toFixed(4)}  ${verdict.padEnd(14)}  ${s.id}`);
  }
  console.log(
    `说明：运行时语义兜底会先排除规则已入选的词条，再按分数补位至 LORE_MAX_HITS=${LORE_MAX_HITS}；冷缓存（awaitWarm=false）首轮会短路跳过查询向量。`,
  );
  return 0;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  const modes = (["--report", "--search"] as const).filter((m) => args.includes(m));
  if (modes.length === 0) {
    printHelp();
    process.exit(1);
  }
  if (modes.length > 1) {
    console.error(`以下子命令互斥，一次只能执行一个：${modes.join(" ")}`);
    process.exit(1);
  }

  let code = 1;
  switch (modes[0]) {
    case "--report":
      code = cmdReport(args);
      break;
    case "--search":
      code = await cmdSearch(args);
      break;
  }
  process.exit(code);
}

void main();
