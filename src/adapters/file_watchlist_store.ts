import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { WatchlistEntry, WatchlistStorePort } from "../domain/ports_ext.ts";
import { WATCH_MAX_ENTRIES } from "../domain/recall_look_watch_policy.ts";

function isNodeErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function atomicWriteJsonSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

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

export class FileWatchlistStore implements WatchlistStorePort {
  private readonly filePath: string;
  private cache: Record<string, WatchlistEntry[]> | null = null;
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
      const map = this.loadMap();
      map[groupId] = trimFifo(entries);
      atomicWriteJsonSync(this.filePath, map);
    });
  }

  private loadMap(): Record<string, WatchlistEntry[]> {
    if (this.cache !== null) return this.cache;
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
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = {};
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
