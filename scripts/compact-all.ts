/**
 * 离线全量压缩换页脚本：把所有活跃会话全部压缩换页（reset + 剖面卡片 + 记忆抽取）。
 *
 *   npm run compact:all
 *   npm run compact:all -- --dry-run
 *   npm run compact:all -- --only qq:group:659976571
 *   npm run compact:all -- --force --best-effort
 *
 * **必须先停鱼再跑**（同一个 var/fish.db 严禁双进程并发写，否则线上鱼的内存 id 计数器
 * 会过期撞号导致整群静默）；默认检测到活鱼即拒跑，可通过 `--dry-run` 只读预演或
 * `--force` 显式绕过。
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ContextView, ConversationId, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  DATA_HOME,
  MEDIA_ROOT,
  MEMORY_VECTORS_PATH,
  PROMPT_ROOT,
  REPO_ROOT,
  WORKSPACE_ROOT,
} from "../src/paths.ts";
import { openFish } from "../src/harness.ts";
import { ChatsDoc } from "../src/store.ts";
import { MEMORY_ENGAGE_KIND, MEMORY_INBOUND_KIND } from "../src/memory/index.ts";
import { baseChatKeyOf } from "../src/memory/scope.ts";
import { MEMORY_WORKER_KIND } from "../src/compact.ts";
import {
  loadFishModels,
  modelsGroupOverrideKey,
  resolveGroupModels,
  type FishModelConfig,
  type FishModelsSelection,
} from "../src/model/config.ts";
import { addFishProvider, createFishModels } from "../src/model/models.ts";
import { createModelCircuitBreaker, type ModelCircuitBreaker } from "../src/model/fallback.ts";
import { createEmbeddingClient } from "../src/slang/embed.ts";
import type { ModelRef } from "../src/fish/types.ts";

export interface CompactAllArgs {
  dryRun: boolean;
  force: boolean;
  bestEffort: boolean;
  only?: Set<string>;
}

export interface AssertNoLiveFishOptions {
  force?: boolean;
  dryRun?: boolean;
  isContainer?: boolean;
  detectHost?: () => string[];
  detectContainer?: () => string[];
  warn?: (message: string) => void;
}

export interface CompactItemResult {
  key: string;
  chatKey: string;
  conversationId: ConversationId;
  status: "compacted" | "skipped" | "failed" | "dry_run";
  reason?: string;
  pendingEntries: number;
  entries?: number;
  chars?: number;
  error?: string;
}

export interface CompactAllSummary {
  total: number;
  compacted: number;
  skipped: number;
  failed: number;
  dryRunCount: number;
  results: CompactItemResult[];
}

export interface CompactAllOptions {
  storage?: Storage;
  models?: Models;
  model?: ModelRef;
  modelOf?: (conversationId: ConversationId) => ModelRef | undefined;
  fallbacksOf?: (conversationId: ConversationId) => readonly ModelRef[];
  publicizeFallbacks?: readonly ModelRef[];
  modelCircuit?: ModelCircuitBreaker;
  memoryEmbedder?: ReturnType<typeof createEmbeddingClient>;
  memoryVectorsPath?: string;
  promptRoot?: string;
  mediaRoot?: string;
  workspaceRoot?: string;
  master?: string;
  only?: ReadonlySet<string>;
  dryRun?: boolean;
  log?: (line: string) => void;
}

export function isDirectMain(importMetaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return resolve(entry) === fileURLToPath(importMetaUrl);
  }
}

export function parseCompactAllArgs(argv: readonly string[]): CompactAllArgs {
  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const bestEffort = argv.includes("--best-effort");
  const onlyList: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--only") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error("--only 需要逗号分隔的 chatKey 列表，例如 --only qq:group:123456");
      }
      for (const item of val.split(",")) {
        const trimmed = item.trim();
        if (trimmed) onlyList.push(trimmed);
      }
      i++;
    } else if (arg.startsWith("--only=")) {
      const val = arg.slice("--only=".length);
      for (const item of val.split(",")) {
        const trimmed = item.trim();
        if (trimmed) onlyList.push(trimmed);
      }
    }
  }

  return {
    dryRun,
    force,
    bestEffort,
    ...(onlyList.length > 0 ? { only: new Set(onlyList) } : {}),
  };
}

/** 检测当前 PID 命名空间内正在运行的 src/index.ts 进程（排除自身）。 */
export function detectHostLiveFish(): string[] {
  try {
    const out = execFileSync("pgrep", ["-fl", "node +(--[^ ]+ +)*[^ ]*src/index\\.ts"], {
      encoding: "utf8",
    });
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => {
        if (!line) return false;
        const pidToken = line.split(/\s+/, 1)[0];
        return Number(pidToken) !== process.pid;
      });
  } catch {
    return [];
  }
}

function canonicalDataPath(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/** 宿主机态检测 OrbStack/Docker 中的 yugang-fish 容器。 */
export function detectContainerLiveFish(): string[] {
  if (canonicalDataPath(DATA_HOME) !== canonicalDataPath(join(REPO_ROOT, "var"))) {
    return [];
  }
  for (const bin of ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "docker"]) {
    if (bin.startsWith("/") && !existsSync(bin)) continue;
    try {
      const out = execFileSync(bin, ["ps", "--filter", "name=yugang-fish", "--format", "{{.Names}}"], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return out
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => `docker: ${name}（容器鱼）`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "EACCES") continue;
      return [];
    }
  }
  return [];
}

/**
 * 离线双写护栏：检测到活鱼时默认拒绝执行，防止与线上进程并发写同一 var/fish.db。
 * `--dry-run` 只读预演不写库，仅输出提示；`--force` 输出警告后放行。
 */
export function assertNoLiveFishRunning(opts: AssertNoLiveFishOptions = {}): void {
  const isContainer = opts.isContainer ?? process.env.YUGANG_CONTAINER === "1";
  const host = (opts.detectHost ?? detectHostLiveFish)();
  const container = isContainer ? [] : (opts.detectContainer ?? detectContainerLiveFish)();
  const live = [...host, ...container];
  if (live.length === 0) return;

  const warn = opts.warn ?? ((msg: string) => console.error(msg));
  if (opts.dryRun) {
    warn(`ℹ 检测到 ${live.length} 个正在运行的鱼进程，当前为 --dry-run 只读预演模式，不会写库。`);
    return;
  }
  if (opts.force) {
    warn("⚠ 已按 --force 绕过活鱼护栏：写完必须重启鱼（docker compose up -d --force-recreate fish），否则线上进程会撞号。");
    return;
  }
  throw new Error(
    [
      `检测到 ${live.length} 个正在运行的鱼进程：`,
      ...live.map((line) => `  ${line}`),
      "",
      "离线压缩会直接写入 var/fish.db，双进程并发写会导致线上鱼的 id 计数器撞号、整群静默。",
      "请先停鱼：docker compose stop fish",
      "或使用 --dry-run 只读预演；确需强行执行请加 --force。",
    ].join("\n"),
  );
}

/** 统计距最新 pi.reset 之后可计入换页的条目数（与 src/compact.ts 保持同口径）。 */
export function countPendingCompactEntries(view: ContextView): number {
  let count = 0;
  for (const entry of view.entries) {
    if (
      entry.kind === "pi.user" ||
      entry.kind === MEMORY_INBOUND_KIND ||
      entry.kind === MEMORY_ENGAGE_KIND ||
      entry.kind === MEMORY_WORKER_KIND ||
      entry.kind === "fish.outbound"
    ) {
      count++;
    }
  }
  return count;
}

const modelRefOf = (cfg: FishModelConfig): ModelRef => ({
  provider: cfg.providerId,
  modelId: cfg.modelId,
});

/** 将 main、fallbacks.main 以及全部 byGroup 的 main / fallbacks.main 注册进同一 Models 实例。 */
export function buildCompactModels(selection: FishModelsSelection): Models {
  const models = createFishModels(selection.main);
  const registered = new Set<string>([selection.main.providerId]);

  const registerIfNeeded = (cfg: FishModelConfig | undefined): void => {
    if (!cfg || registered.has(cfg.providerId)) return;
    addFishProvider(models, cfg);
    registered.add(cfg.providerId);
  };

  for (const fb of selection.fallbacks.main) {
    registerIfNeeded(fb);
  }
  for (const groupOverride of Object.values(selection.byGroup ?? {})) {
    registerIfNeeded(groupOverride.main);
    for (const fb of groupOverride.fallbacks?.main ?? []) {
      registerIfNeeded(fb);
    }
  }
  return models;
}

export async function compactAllConversations(options: CompactAllOptions = {}): Promise<CompactAllSummary> {
  const log = options.log ?? ((line: string) => console.log(line));
  const dryRun = options.dryRun === true;

  let selection: FishModelsSelection | undefined;
  if (!options.models || !options.model) {
    selection = loadFishModels();
  }

  const models = options.models ?? buildCompactModels(selection!);
  const mainModel = options.model ?? modelRefOf(selection!.main);
  const storage = options.storage ?? (await openNodeSqliteStorage(join(DATA_HOME, "fish.db")));
  const modelCircuit = options.modelCircuit ?? createModelCircuitBreaker();
  const memoryEmbedder =
    options.memoryEmbedder ??
    (selection?.embedding?.apiKey.trim() ? createEmbeddingClient(selection.embedding) : undefined);

  const chatKeyByConv = new Map<string, string>();

  const modelOf =
    options.modelOf ??
    (selection
      ? (conversationId: ConversationId) => {
          const chatKey = chatKeyByConv.get(String(conversationId));
          const groupKey = chatKey ? modelsGroupOverrideKey(chatKey) : undefined;
          const overrideMain = groupKey ? selection!.byGroup?.[groupKey]?.main : undefined;
          return overrideMain ? modelRefOf(overrideMain) : undefined;
        }
      : undefined);

  const fallbacksOf =
    options.fallbacksOf ??
    (selection
      ? (conversationId: ConversationId) => {
          const chatKey = chatKeyByConv.get(String(conversationId));
          return resolveGroupModels(selection!, chatKey).fallbacks.main.map(modelRefOf);
        }
      : undefined);

  const publicizeFallbacks =
    options.publicizeFallbacks ??
    (selection ? selection.fallbacks.main.map(modelRefOf) : undefined);

  const fish = await openFish({
    storage,
    models,
    model: mainModel,
    modelCircuit,
    ...(memoryEmbedder ? { memoryEmbedder } : {}),
    memoryVectorsPath: options.memoryVectorsPath ?? MEMORY_VECTORS_PATH,
    promptRoot: options.promptRoot ?? PROMPT_ROOT,
    mediaRoot: options.mediaRoot ?? MEDIA_ROOT,
    workspaceRoot: options.workspaceRoot ?? WORKSPACE_ROOT,
    master: options.master ?? process.env.MASTER_QQ ?? "",
    chatKeyOf: (conversationId) => chatKeyByConv.get(String(conversationId)),
    compact: {
      model: mainModel,
      ...(modelOf ? { modelOf } : {}),
      ...(fallbacksOf ? { fallbacksOf } : {}),
      ...(publicizeFallbacks ? { publicizeFallbacks } : {}),
      maxTokens: 1,
    },
    emit: () => {},
    react: () => {},
  });

  const results: CompactItemResult[] = [];
  try {
    const snapshot = await fish.harness.snapshot(ChatsDoc, BACKGROUND_CONTEXT);
    const allChats = Object.entries(snapshot?.chats ?? {});

    for (const [key, conversationId] of allChats) {
      if (key.startsWith("worker:")) continue;
      chatKeyByConv.set(String(conversationId), baseChatKeyOf(key));
    }

    const targets = allChats.filter(([key]) => {
      if (key.startsWith("worker:")) return false;
      if (!options.only || options.only.size === 0) return true;
      return options.only.has(key) || options.only.has(baseChatKeyOf(key));
    });

    log(`共 ${targets.length} 个目标会话${dryRun ? "（--dry-run 预演）" : ""}`);

    for (const [key, conversationId] of targets) {
      const chatKey = baseChatKeyOf(key);
      const conv = await fish.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      if (!conv) {
        log(`  跳过 ${key}（会话不存在）`);
        results.push({
          key,
          chatKey,
          conversationId,
          status: "skipped",
          reason: "missing",
          pendingEntries: 0,
        });
        continue;
      }

      const view = await conv.context(BACKGROUND_CONTEXT);
      const pendingEntries = countPendingCompactEntries(view);
      if (pendingEntries === 0) {
        log(`  跳过 ${key}（无新内容，skipped(empty)）`);
        results.push({
          key,
          chatKey,
          conversationId,
          status: "skipped",
          reason: "empty",
          pendingEntries: 0,
        });
        continue;
      }

      if (dryRun) {
        log(`  [dry-run] 将换页 ${key}（待换页条目 ${pendingEntries}）`);
        results.push({
          key,
          chatKey,
          conversationId,
          status: "dry_run",
          pendingEntries,
        });
        continue;
      }

      try {
        const res = await fish.compact(conv, true);
        if (res.compacted) {
          log(
            `  已换页 ${key}（${res.entries ?? pendingEntries}条/${res.chars ?? 0}字）`,
          );
          results.push({
            key,
            chatKey,
            conversationId,
            status: "compacted",
            pendingEntries,
            entries: res.entries,
            chars: res.chars,
            error: undefined,
          });
        } else if (res.reason === "empty") {
          log(`  跳过 ${key}（skipped(empty)）`);
          results.push({
            key,
            chatKey,
            conversationId,
            status: "skipped",
            reason: "empty",
            pendingEntries,
          });
        } else {
          log(`  失败 ${key}（${res.reason ?? "unknown"}）`);
          results.push({
            key,
            chatKey,
            conversationId,
            status: "failed",
            reason: res.reason ?? "failed",
            pendingEntries,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`  失败 ${key}（${msg}）`);
        results.push({
          key,
          chatKey,
          conversationId,
          status: "failed",
          reason: "exception",
          pendingEntries,
          error: msg,
        });
      }
    }
  } finally {
    await fish.close();
  }

  const compacted = results.filter((r) => r.status === "compacted").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const dryRunCount = results.filter((r) => r.status === "dry_run").length;

  return {
    total: results.length,
    compacted,
    skipped,
    failed,
    dryRunCount,
    results,
  };
}

async function main(): Promise<void> {
  const args = parseCompactAllArgs(process.argv.slice(2));
  assertNoLiveFishRunning({ force: args.force, dryRun: args.dryRun });
  const summary = await compactAllConversations({
    only: args.only,
    dryRun: args.dryRun,
  });
  if (args.dryRun) {
    console.log(
      `[dry-run] 汇总：will_compact=${summary.dryRunCount} / skipped=${summary.skipped} / failed=${summary.failed}（共 ${summary.total} 个）`,
    );
  } else {
    console.log(
      `汇总：compacted=${summary.compacted} / skipped=${summary.skipped} / failed=${summary.failed}（共 ${summary.total} 个）`,
    );
  }
  if (summary.failed > 0 && !args.bestEffort) {
    process.exitCode = 1;
  }
}

if (isDirectMain(import.meta.url)) {
  await main();
}
