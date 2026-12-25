import type { SlangConfig } from "../domain/fish_config_ext.ts";
import {
  MEME_COOLDOWN_REPLY,
  MEME_DEFAULT_COOLDOWN_MINUTES,
  MEME_NO_MATCH_REPLY,
  type MemeIngestDispatchInput,
  type SlangCliArgs,
  checkMemeCooldown,
  parseMemesCliArgs,
  parseSlangCliArgs,
  selectMemeCandidate,
  validateMemeIngestDispatch,
} from "../domain/meme_slang_policy.ts";
import type { Clock, Logger } from "../domain/ports.ts";
import type { MemeRecord, MemeStorePort, SlangEntry, SlangStorePort } from "../domain/ports_ext.ts";

export const SLANG_SYNC_TIMEOUT_MS = 10 * 60_000;
export const SLANG_ENRICH_TIMEOUT_MS = 180_000;
export const SLANG_SHUTDOWN_GRACE_MS = 5_000;
export const MEME_INGEST_TIMEOUT_BUFFER_MS = 60_000;
export const DEFAULT_MAX_UTTERANCES_PER_ROUND = 6;

export interface MemeIngestSettlement {
  added: number;
  duplicates: number;
  updated: number;
  removed: number;
  failed: number;
}

export interface MemeSlangRunnerDeps {
  readonly memes: MemeStorePort;
  readonly slang: SlangStorePort | null;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getCooldownMinutes?: () => number;
  readonly getSlangConfig: () => SlangConfig;
  readonly runnerTimeoutMs?: number;
  readonly sendMemeToGroup: (groupId: string, record: MemeRecord) => Promise<void>;
  readonly computeHash?: (record: MemeRecord) => Promise<string | undefined>;
  readonly runIngestJob?: (req: {
    groupId: string;
    task: string;
    refs: readonly string[];
    fromInbox: boolean;
    signal?: AbortSignal;
  }) => Promise<MemeIngestSettlement>;
  readonly cleanupIngestManifest?: (groupId: string) => Promise<void>;
  readonly onIngestComplete?: (
    groupId: string,
    result: MemeIngestSettlement | { error: string },
  ) => void | Promise<void>;
  readonly runSlangSyncJob?: (req: {
    config: SlangConfig;
    enrichTimeoutMs: number;
    signal: AbortSignal;
  }) => Promise<{ synced: number }>;
  readonly isShuttingDown?: () => boolean;
}

export interface SayMemeRequest {
  groupId: string;
  query: string;
  suggestions?: readonly MemeRecord[];
  roundUtterancesUsed?: number;
  maxUtterancesPerRound?: number;
}

export interface SayMemeResult {
  ok: boolean;
  code?: "cooldown" | "round_limit" | "no_match" | "unsafe_path";
  reply: string;
  record?: MemeRecord;
  source?: "suggestion" | "lexical" | "semantic";
}

export type DispatchMemeIngestResult =
  | {
      ok: true;
      accepted: true;
      taskPromise: Promise<MemeIngestSettlement | { aborted: true } | { error: string }>;
    }
  | { ok: false; code: string; error: string };

export interface SlangLookupResult {
  ok: boolean;
  code?: "disabled" | "unavailable";
  entries: readonly SlangEntry[];
  reply?: string;
}

export async function openSlangStoreSafely(
  opener: () => Promise<SlangStorePort>,
  logger: Logger,
): Promise<SlangStorePort | null> {
  try {
    return await opener();
  } catch (err) {
    logger.warn(
      `slang store open failed (degraded): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export class MemeSlangRunner {
  private readonly lastMemeSentMs = new Map<string, number>();
  private readonly recentMemePaths = new Map<string, string[]>();
  private readonly ingestInFlightGroups = new Set<string>();
  private syncInFlight = false;

  constructor(private readonly deps: MemeSlangRunnerDeps) {}

  async sayMeme(req: SayMemeRequest): Promise<SayMemeResult> {
    const maxPerRound = req.maxUtterancesPerRound ?? DEFAULT_MAX_UTTERANCES_PER_ROUND;
    if ((req.roundUtterancesUsed ?? 0) >= maxPerRound) {
      return { ok: false, code: "round_limit", reply: "本轮发言次数已达上限" };
    }

    const cooldownMinutes = this.deps.getCooldownMinutes?.() ?? MEME_DEFAULT_COOLDOWN_MINUTES;
    const preCheck = checkMemeCooldown(
      this.lastMemeSentMs.get(req.groupId),
      this.deps.clock.nowMs(),
      cooldownMinutes,
    );
    if (!preCheck.allowed) {
      return { ok: false, code: "cooldown", reply: MEME_COOLDOWN_REPLY };
    }

    const recent = this.recentMemePaths.get(req.groupId) ?? [];
    const candidates = await this.deps.memes.search(req.query, { recentPaths: recent });
    const selection = selectMemeCandidate(req.query, candidates, req.suggestions ?? [], recent);
    if (!selection.ok) {
      return { ok: false, code: selection.reason, reply: MEME_NO_MATCH_REPLY };
    }

    // Re-check cooldown after async search
    const postCheck = checkMemeCooldown(
      this.lastMemeSentMs.get(req.groupId),
      this.deps.clock.nowMs(),
      cooldownMinutes,
    );
    if (!postCheck.allowed) {
      return { ok: false, code: "cooldown", reply: MEME_COOLDOWN_REPLY };
    }

    await this.deps.sendMemeToGroup(req.groupId, selection.record);
    const sentAtMs = this.deps.clock.nowMs();
    this.lastMemeSentMs.set(req.groupId, sentAtMs);
    this.pushRecentPath(req.groupId, selection.record.path);

    let hash: string | undefined = selection.record.hash;
    if (this.deps.computeHash) {
      try {
        hash = await this.deps.computeHash(selection.record);
      } catch (err) {
        this.deps.logger.warn(
          `meme hash computation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (this.deps.memes.recordSent) {
      await this.deps.memes.recordSent(req.groupId, selection.record.path, sentAtMs, hash);
    }

    return {
      ok: true,
      reply: selection.reply,
      record: selection.record,
      source: selection.source,
    };
  }

  dispatchMemeIngest(
    groupId: string,
    input: MemeIngestDispatchInput,
    isMaster: boolean,
    signal?: AbortSignal,
  ): DispatchMemeIngestResult {
    const validation = validateMemeIngestDispatch(
      input,
      isMaster,
      this.ingestInFlightGroups.has(groupId),
    );
    if (!validation.ok) return validation;

    this.ingestInFlightGroups.add(groupId);
    const taskPromise = this.runIngestBackground(groupId, validation, signal);
    return { ok: true, accepted: true, taskPromise };
  }

  private async runIngestBackground(
    groupId: string,
    validation: { task: string; refs: readonly string[]; fromInbox: boolean },
    signal?: AbortSignal,
  ): Promise<MemeIngestSettlement | { aborted: true } | { error: string }> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    const hardTimeoutMs =
      (this.deps.runnerTimeoutMs ?? SLANG_SYNC_TIMEOUT_MS) + MEME_INGEST_TIMEOUT_BUFFER_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!this.deps.runIngestJob) {
        const empty: MemeIngestSettlement = {
          added: 0,
          duplicates: 0,
          updated: 0,
          removed: 0,
          failed: 0,
        };
        if (!this.deps.isShuttingDown?.() && !signal?.aborted) {
          await this.deps.onIngestComplete?.(groupId, empty);
        }
        return empty;
      }
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error(`meme ingest timeout after ${hardTimeoutMs}ms`));
        }, hardTimeoutMs);
      });
      const result = await Promise.race([
        this.deps.runIngestJob({
          groupId,
          task: validation.task,
          refs: validation.refs,
          fromInbox: validation.fromInbox,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      if (this.deps.isShuttingDown?.() || signal?.aborted) return { aborted: true };
      await this.deps.onIngestComplete?.(groupId, result);
      return result;
    } catch (err) {
      if (!timedOut && (this.deps.isShuttingDown?.() || signal?.aborted)) return { aborted: true };
      const message = err instanceof Error ? err.message : String(err);
      await this.deps.onIngestComplete?.(groupId, { error: message });
      return { error: message };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
      try {
        await this.deps.cleanupIngestManifest?.(groupId);
      } finally {
        this.ingestInFlightGroups.delete(groupId);
      }
    }
  }

  async slangLookup(
    query: string,
    opts?: { limit?: number; entities?: readonly string[]; clues?: readonly string[] },
  ): Promise<SlangLookupResult> {
    if (!this.deps.getSlangConfig().enabled) {
      return { ok: false, code: "disabled", entries: [], reply: "梗百科已关闭" };
    }
    if (!this.deps.slang) {
      return { ok: false, code: "unavailable", entries: [], reply: "梗百科暂不可用" };
    }
    const entries = await this.deps.slang.search(query, opts);
    return { ok: true, entries };
  }

  async runScheduledSlangSync(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; synced?: number; skipped?: string; error?: string }> {
    const config = this.deps.getSlangConfig();
    if (!config.enabled) return { ok: false, skipped: "disabled" };
    if (config.syncSlots.length === 0) return { ok: false, skipped: "no_slots" };
    if (!this.deps.slang) return { ok: false, skipped: "store_unavailable" };
    if (this.syncInFlight) return { ok: false, skipped: "in_flight" };
    if (!this.deps.runSlangSyncJob) return { ok: false, skipped: "no_sync_job" };

    this.syncInFlight = true;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), SLANG_SYNC_TIMEOUT_MS);
    try {
      const res = await this.deps.runSlangSyncJob({
        config,
        enrichTimeoutMs: SLANG_ENRICH_TIMEOUT_MS,
        signal: controller.signal,
      });
      return { ok: true, synced: res.synced };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
      this.syncInFlight = false;
    }
  }

  private pushRecentPath(groupId: string, path: string): void {
    const list = this.recentMemePaths.get(groupId) ?? [];
    list.push(path);
    if (list.length > 20) list.shift();
    this.recentMemePaths.set(groupId, list);
  }
}

export interface MemesCliDeps {
  readonly store: Pick<MemeStorePort, "getStats" | "getReport">;
  readonly writeStdout: (line: string) => void;
  readonly writeStderr: (line: string) => void;
}

export async function runMemesCli(argv: readonly string[], deps: MemesCliDeps): Promise<number> {
  const parsed = parseMemesCliArgs(argv);
  if (!parsed.ok) {
    deps.writeStderr(parsed.error);
    return 1;
  }
  if (parsed.command === "status") {
    const stats = await deps.store.getStats();
    deps.writeStdout(`memes total=${stats.total} inbox=${stats.inboxCount}`);
    return 0;
  }
  const report = deps.store.getReport
    ? await deps.store.getReport(parsed.days)
    : { days: parsed.days, total: (await deps.store.getStats()).total };
  deps.writeStdout(
    parsed.json
      ? JSON.stringify(report)
      : `memes report days=${parsed.days} ${JSON.stringify(report)}`,
  );
  return 0;
}

export interface SlangCliDeps {
  readonly store: SlangStorePort | null;
  readonly writeStdout: (line: string) => void;
  readonly writeStderr: (line: string) => void;
  readonly handlers?: Partial<
    Record<
      Exclude<SlangCliArgs, { ok: false }>["command"],
      (args: Extract<SlangCliArgs, { ok: true }>) => Promise<string | undefined>
    >
  >;
}

export async function runSlangCli(argv: readonly string[], deps: SlangCliDeps): Promise<number> {
  const parsed = parseSlangCliArgs(argv);
  if (!parsed.ok) {
    deps.writeStderr(parsed.error);
    return 1;
  }
  const custom = deps.handlers?.[parsed.command];
  if (custom) {
    const out = await custom(parsed);
    if (out) deps.writeStdout(out);
    return 0;
  }
  if (!deps.store) {
    deps.writeStderr("slang store unavailable");
    return 1;
  }
  if (parsed.command === "stats") {
    const stats = await deps.store.getStats();
    deps.writeStdout(JSON.stringify(stats));
    return 0;
  }
  if (parsed.command === "search") {
    const entries = await deps.store.search(parsed.target ?? "", {
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.entities !== undefined ? { entities: parsed.entities } : {}),
      ...(parsed.clues !== undefined ? { clues: parsed.clues } : {}),
    });
    deps.writeStdout(JSON.stringify(entries));
    return 0;
  }
  if (parsed.command === "rollback") {
    if (!deps.store.rollback) {
      deps.writeStderr("rollback unsupported");
      return 1;
    }
    const ok = await deps.store.rollback(parsed.target ?? "");
    deps.writeStdout(ok ? `rolled back ${parsed.target}` : `not found ${parsed.target}`);
    return ok ? 0 : 1;
  }
  const stats = await deps.store.getStats();
  deps.writeStdout(JSON.stringify({ command: parsed.command, ok: true, ...stats }));
  return 0;
}
