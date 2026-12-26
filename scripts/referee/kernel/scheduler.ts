/**
 * L1 lane-aware bounded-concurrency slot scheduler with workspace-fingerprint caching.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ArchitectureSpec,
  Lane,
  SlotContext,
  SlotResult,
  SlotRunner,
} from "./contracts.ts";
import { writeRawLog } from "./distiller.ts";
import { listChangedFiles, resolveBaseRef, runGit, sha256Text } from "./guard.ts";

export interface ScheduleOptions {
  repoRoot: string;
  lane: Lane;
  slots: readonly SlotRunner[];
  spec: ArchitectureSpec;
  concurrency?: number;
  noCache?: boolean;
  cachePath?: string;
  logDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ScheduleOutcome {
  slots: SlotResult[];
  durationMs: number;
  skippedCount: number;
  overrideActive: boolean;
}

interface CacheEntry {
  fingerprint: string;
  result: SlotResult;
}

export function computeWorkspaceFingerprint(repoRoot: string, specPath: string): string {
  const hash = createHash("sha256");
  hash.update(runGit(repoRoot, ["rev-parse", "HEAD"])?.trim() ?? "NO_HEAD");
  hash.update("\0");
  const rawStatus = runGit(repoRoot, ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]) ?? "";
  const statusLines = rawStatus
    .split("\n")
    .filter((line) => line.trimEnd().length >= 4 && !line.slice(3).trim().replace(/^"|"$/g, "").startsWith(".harness/"));
  hash.update(statusLines.join("\n"));
  hash.update("\0");
  if (existsSync(specPath)) {
    hash.update(sha256Text(readFileSync(specPath)));
  }
  hash.update("\0");

  const dirtyPaths = new Set<string>();
  for (const rawLine of statusLines) {
    const line = rawLine.trimEnd();
    if (line.length < 4) continue;
    for (const part of line.slice(3).trim().split(" -> ")) {
      const cleaned = part.replace(/^"|"$/g, "");
      if (cleaned && !cleaned.startsWith(".harness/")) dirtyPaths.add(cleaned);
    }
  }
  for (const rel of Array.from(dirtyPaths).sort()) {
    hash.update(rel);
    hash.update("=");
    const full = join(repoRoot, rel);
    if (existsSync(full) && statSync(full).isFile()) {
      hash.update(sha256Text(readFileSync(full)));
    } else {
      hash.update("MISSING");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readCache(cachePath: string): Record<string, CacheEntry> {
  if (!existsSync(cachePath)) return {};
  try {
    return JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, CacheEntry>;
  } catch {
    return {};
  }
}

function writeCache(cachePath: string, data: Record<string, CacheEntry>): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function runOneSlot(
  slot: SlotRunner,
  ctx: SlotContext,
): Promise<SlotResult> {
  const started = performance.now();
  try {
    const res = await slot.run(ctx);
    const elapsed = res.durationMs > 0 ? res.durationMs : Math.round(performance.now() - started);
    const violations = [...res.violations];
    if (elapsed > slot.manifest.budgetMs) {
      violations.push({
        severity: "L1",
        slotId: slot.manifest.id,
        rule: "budget-breach",
        file: ".",
        line: 1,
        message: `slot took ${elapsed}ms > budget ${slot.manifest.budgetMs}ms`,
        fixHint: "optimize slow checks or adjust slot budget in manifest",
      });
    }
    return { ...res, durationMs: elapsed, violations, cached: false };
  } catch (err) {
    const elapsed = Math.round(performance.now() - started);
    const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
    const rawLogPath = writeRawLog(ctx.logDir, slot.manifest.id, detail);
    return {
      slotId: slot.manifest.id,
      ok: false,
      durationMs: elapsed,
      targetsPassed: 0,
      targetsTotal: 1,
      skippedCount: 0,
      violations: [
        {
          severity: "L0",
          slotId: slot.manifest.id,
          rule: "slot-crash",
          file: ".",
          line: 1,
          message: err instanceof Error ? err.message : String(err),
          fixHint: `inspect raw log ${rawLogPath}`,
        },
      ],
      failures: [],
      rawLogPath,
      cached: false,
    };
  }
}

export async function runSlots(opts: ScheduleOptions): Promise<ScheduleOutcome> {
  const startAll = performance.now();
  const env = opts.env ?? process.env;
  const logDir = opts.logDir ?? join(opts.repoRoot, ".harness", "logs");
  const cachePath = opts.cachePath ?? join(opts.repoRoot, ".harness", "cache.json");
  const effectiveNoCache = opts.lane === "gate" ? true : Boolean(opts.noCache);
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const specPath = join(opts.repoRoot, "spec", "architecture.json");

  const resolved = resolveBaseRef(opts.repoRoot);
  const changedFiles = listChangedFiles(opts.repoRoot, resolved.baseRef, resolved.onMainHead);
  const ctx: SlotContext = {
    repoRoot: opts.repoRoot,
    spec: opts.spec,
    changedFiles,
    logDir,
    baseRef: resolved.baseRef,
    onMainHead: resolved.onMainHead,
    env,
  };

  const selected = opts.slots.filter((s) => s.manifest.lanes.includes(opts.lane));
  const fingerprint = effectiveNoCache ? "" : computeWorkspaceFingerprint(opts.repoRoot, specPath);
  const cache = effectiveNoCache ? {} : readCache(cachePath);
  const results: SlotResult[] = new Array(selected.length);

  let nextIdx = 0;
  const workerCount = Math.min(concurrency, Math.max(1, selected.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= selected.length) return;
      const slot = selected[idx]!;
      const canCache = !effectiveNoCache && slot.manifest.cacheable === true;
      const cached = canCache ? cache[slot.manifest.id] : undefined;
      if (cached && cached.fingerprint === fingerprint && cached.result.ok) {
        results[idx] = { ...cached.result, cached: true };
        continue;
      }
      const res = await runOneSlot(slot, ctx);
      results[idx] = res;
      if (canCache && res.ok && !res.violations.some((v) => v.severity === "L0")) {
        cache[slot.manifest.id] = { fingerprint, result: res };
      }
    }
  });
  await Promise.all(workers);

  if (!effectiveNoCache) {
    writeCache(cachePath, cache);
  }

  const skippedCount = results.reduce((sum, r) => sum + r.skippedCount, 0);
  const overrideActive =
    env[opts.spec.protected_zone.override_env] === "1" ||
    env[opts.spec.kernel.override_env] === "1" ||
    env[opts.spec.protected_zone.ci_approved_env] === "1";

  return {
    slots: results,
    durationMs: Math.round(performance.now() - startAll),
    skippedCount,
    overrideActive,
  };
}
