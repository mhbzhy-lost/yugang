import { readFileSync } from "node:fs";
import path from "node:path";
import type { WatchlistEntry, WatchlistStorePort } from "../domain/ports_ext.ts";
import { WATCH_MAX_ENTRIES } from "../domain/recall_look_watch_policy.ts";
import { atomicWriteJsonSync, getFileMtimeMs, isNodeErrno } from "./file_store_io.ts";

function cloneEntry(entry: WatchlistEntry): WatchlistEntry {
  return {
    userId: entry.userId,
    note: entry.note,
    addedAtMs: entry.addedAtMs,
  };
}

function trimFifo(entries: readonly WatchlistEntry[]): WatchlistEntry[] {
  const cloned = entries.map(cloneEntry);
  if (cloned.length <= WATCH_MAX_ENTRIES) return cloned;
  return cloned.slice(cloned.length - WATCH_MAX_ENTRIES);
}

function cloneMap(map: Record<string, WatchlistEntry[]>): Record<string, WatchlistEntry[]> {
  const next: Record<string, WatchlistEntry[]> = {};
  for (const [gid, list] of Object.entries(map)) {
    next[gid] = list.map(cloneEntry);
  }
  return next;
}

export class FileWatchlistStore implements WatchlistStorePort {
  private readonly filePath: string;
  private cache: Record<string, WatchlistEntry[]> | null = null;
  private cachedMtimeMs: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "watchlist.json");
  }

  async list(groupId: string): Promise<readonly WatchlistEntry[]> {
    const map = this.loadMap();
    const list = Object.hasOwn(map, groupId) ? map[groupId] : undefined;
    return list ? list.map(cloneEntry) : [];
  }

  async save(groupId: string, entries: readonly WatchlistEntry[]): Promise<void> {
    await this.serialize(() => {
      const next = cloneMap(this.loadMap());
      next[groupId] = trimFifo(entries);
      const mtime = atomicWriteJsonSync(this.filePath, next);
      this.cache = next;
      this.cachedMtimeMs = mtime;
    });
  }

  private loadMap(): Record<string, WatchlistEntry[]> {
    const diskMtime = getFileMtimeMs(this.filePath);
    if (this.cache !== null && diskMtime === this.cachedMtimeMs) return this.cache;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`Invalid watchlist store format in ${this.filePath}`);
      }
      const next: Record<string, WatchlistEntry[]> = {};
      for (const [gid, value] of Object.entries(parsed)) {
        if (Array.isArray(value)) {
          next[gid] = trimFifo(value as WatchlistEntry[]);
        }
      }
      this.cache = next;
      this.cachedMtimeMs = diskMtime;
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = {};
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
