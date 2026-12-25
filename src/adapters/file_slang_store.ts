import { readFileSync } from "node:fs";
import path from "node:path";
import type { SlangEntry, SlangStorePort } from "../domain/ports_ext.ts";
import { atomicWriteJsonSync, getFileMtimeMs, isNodeErrno } from "./file_store_io.ts";

const MAX_MISSES = 200;

export interface SlangMissEntry {
  readonly query: string;
  readonly count: number;
  readonly lastSeenAtMs: number;
}

interface SlangStoreState {
  entries: SlangEntry[];
  misses: SlangMissEntry[];
}

function cloneEntry(entry: SlangEntry): SlangEntry {
  return {
    id: entry.id,
    term: entry.term,
    meaning: entry.meaning,
    updatedAtMs: entry.updatedAtMs,
    ...(Array.isArray(entry.tags) ? { tags: entry.tags.map(String) } : {}),
  };
}

function cloneState(state: SlangStoreState): SlangStoreState {
  return {
    entries: state.entries.map(cloneEntry),
    misses: state.misses.map((m) => ({ ...m })),
  };
}

function scoreEntry(
  entry: SlangEntry,
  query: string,
  entities: readonly string[],
  clues: readonly string[],
): number {
  const term = entry.term.toLowerCase();
  const meaning = entry.meaning.toLowerCase();
  const tags = (entry.tags ?? []).map((t) => t.toLowerCase());
  let score = 0;
  if (query) {
    if (term === query) score += 10;
    else if (term.includes(query)) score += 6;
    if (tags.some((t) => t === query)) score += 5;
    else if (tags.some((t) => t.includes(query))) score += 3;
    if (meaning.includes(query)) score += 2;
  }
  for (const entity of entities) {
    const e = entity.trim().toLowerCase();
    if (!e) continue;
    if (term.includes(e)) score += 4;
    if (tags.some((t) => t.includes(e))) score += 3;
    if (meaning.includes(e)) score += 1;
  }
  for (const clue of clues) {
    const c = clue.trim().toLowerCase();
    if (!c) continue;
    if (term.includes(c)) score += 3;
    if (tags.some((t) => t.includes(c))) score += 2;
    if (meaning.includes(c)) score += 1;
  }
  return score;
}

export class FileSlangStore implements SlangStorePort {
  private readonly filePath: string;
  private cache: SlangStoreState | null = null;
  private cachedMtimeMs: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "slang.json");
  }

  async search(
    query: string,
    opts?: { limit?: number; entities?: readonly string[]; clues?: readonly string[] },
  ): Promise<readonly SlangEntry[]> {
    const state = this.loadState();
    const q = query.trim().toLowerCase();
    const entities = opts?.entities ?? [];
    const clues = opts?.clues ?? [];
    const hasFilter = q.length > 0 || entities.length > 0 || clues.length > 0;
    const scored: { entry: SlangEntry; score: number }[] = [];
    for (const entry of state.entries) {
      const score = hasFilter ? scoreEntry(entry, q, entities, clues) : 1;
      if (score > 0) scored.push({ entry, score });
    }
    scored.sort((a, b) => b.score - a.score || b.entry.updatedAtMs - a.entry.updatedAtMs);
    const limit = opts?.limit !== undefined && opts.limit > 0 ? opts.limit : scored.length;
    return scored.slice(0, limit).map((item) => cloneEntry(item.entry));
  }

  async upsert(entry: SlangEntry): Promise<void> {
    await this.upsertMany([entry]);
  }

  async upsertMany(entries: readonly SlangEntry[]): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    if (entries.length === 0) return { added, updated };
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const resolvedTerms = new Set<string>();
      for (const raw of entries) {
        const cloned = cloneEntry(raw);
        resolvedTerms.add(cloned.term.trim().toLowerCase());
        const idx = next.entries.findIndex((e) => e.id === cloned.id);
        if (idx === -1) {
          next.entries.push(cloned);
          added += 1;
        } else {
          next.entries[idx] = cloned;
          updated += 1;
        }
      }
      if (resolvedTerms.size > 0 && next.misses.length > 0) {
        next.misses = next.misses.filter((m) => !resolvedTerms.has(m.query.trim().toLowerCase()));
      }
      this.commit(next);
    });
    return { added, updated };
  }

  async recordMiss(query: string, atMs = Date.now()): Promise<void> {
    const normalized = query.trim();
    if (!normalized) return;
    const key = normalized.toLowerCase();
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const idx = next.misses.findIndex((m) => m.query.trim().toLowerCase() === key);
      if (idx === -1) {
        next.misses.push({ query: normalized, count: 1, lastSeenAtMs: atMs });
        if (next.misses.length > MAX_MISSES) {
          next.misses = next.misses.slice(next.misses.length - MAX_MISSES);
        }
      } else {
        const prev = next.misses[idx];
        if (prev)
          next.misses[idx] = { query: prev.query, count: prev.count + 1, lastSeenAtMs: atMs };
      }
      this.commit(next);
    });
  }

  async listMisses(): Promise<readonly SlangMissEntry[]> {
    return this.loadState().misses.map((m) => ({ ...m }));
  }

  async getStats(): Promise<{ total: number; pendingMisses: number }> {
    const state = this.loadState();
    return { total: state.entries.length, pendingMisses: state.misses.length };
  }

  async rollback(entryId: string): Promise<boolean> {
    let removed = false;
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const filtered = next.entries.filter((e) => e.id !== entryId);
      if (filtered.length === next.entries.length) return;
      next.entries = filtered;
      this.commit(next);
      removed = true;
    });
    return removed;
  }

  private commit(next: SlangStoreState): void {
    const mtime = atomicWriteJsonSync(this.filePath, next);
    this.cache = next;
    this.cachedMtimeMs = mtime;
  }

  private loadState(): SlangStoreState {
    const diskMtime = getFileMtimeMs(this.filePath);
    if (this.cache !== null && diskMtime === this.cachedMtimeMs) return this.cache;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.cache = { entries: parsed.map((e) => cloneEntry(e as SlangEntry)), misses: [] };
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as { entries?: unknown; misses?: unknown };
        this.cache = {
          entries: Array.isArray(obj.entries)
            ? obj.entries.map((e) => cloneEntry(e as SlangEntry))
            : [],
          misses: Array.isArray(obj.misses) ? (obj.misses as SlangMissEntry[]) : [],
        };
      } else {
        throw new Error(`Invalid slang store format in ${this.filePath}`);
      }
      this.cachedMtimeMs = diskMtime;
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = { entries: [], misses: [] };
        this.cachedMtimeMs = null;
      } else {
        throw err;
      }
    }
    return this.cache;
  }

  private serialize(task: () => void): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }
}
