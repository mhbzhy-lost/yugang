import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { MemeRecord, MemeStorePort } from "../domain/ports_ext.ts";
import { atomicWriteJsonSync, getFileMtimeMs, isNodeErrno } from "./file_store_io.ts";

const DAY_MS = 86_400_000;
const MAX_SENT_LOG = 500;

interface SentMemeEntry {
  groupId: string;
  path: string;
  atMs: number;
  hash?: string;
}

interface MemeStoreState {
  records: MemeRecord[];
  sentLog: SentMemeEntry[];
}

function cloneMeme(record: MemeRecord): MemeRecord {
  const rawTags: unknown = record.tags;
  return {
    id: record.id,
    path: record.path,
    caption: record.caption,
    tags: Array.isArray(rawTags) ? rawTags.map(String) : [],
    ...(record.emotion !== undefined ? { emotion: record.emotion } : {}),
    ...(record.score !== undefined ? { score: record.score } : {}),
    ...(record.hash !== undefined ? { hash: record.hash } : {}),
  };
}

function cloneState(state: MemeStoreState): MemeStoreState {
  return {
    records: state.records.map(cloneMeme),
    sentLog: state.sentLog.map((e) => ({ ...e })),
  };
}

function tokenizeQuery(raw: string): string[] {
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function scoreMeme(
  record: MemeRecord,
  tokens: readonly string[],
  emotion: string | undefined,
  recentSet: ReadonlySet<string>,
): number {
  let score = 0;
  const caption = record.caption.toLowerCase();
  const tags = record.tags.map((t) => t.toLowerCase());
  const recEmotion = record.emotion?.toLowerCase() ?? "";
  const recPath = record.path.toLowerCase();
  if (emotion && recEmotion === emotion) score += 5;
  for (const token of tokens) {
    if (caption.includes(token)) score += 3;
    if (tags.some((t) => t === token)) score += 4;
    else if (tags.some((t) => t.includes(token))) score += 2;
    if (recEmotion.includes(token)) score += 2;
    if (recPath.includes(token)) score += 1;
  }
  if (tokens.length === 0 && (!emotion || recEmotion === emotion)) score += 1;
  return score > 0 && recentSet.has(record.path) ? score - 10 : score;
}

export class FileMemeStore implements MemeStorePort {
  private readonly filePath: string;
  private readonly inboxDir: string;
  private cache: MemeStoreState | null = null;
  private cachedMtimeMs: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "memes.json");
    this.inboxDir = path.join(dataDir, "memes", "inbox");
  }

  async search(
    query: string,
    opts?: { emotion?: string; recentPaths?: readonly string[] },
  ): Promise<readonly MemeRecord[]> {
    const tokens = tokenizeQuery(query);
    const emotion = opts?.emotion?.trim().toLowerCase() || undefined;
    const recentSet = new Set(opts?.recentPaths ?? []);
    const emptySet = new Set<string>();
    const scored = this.loadState()
      .records.filter(
        (r) => (tokens.length === 0 && !emotion) || scoreMeme(r, tokens, emotion, emptySet) > 0,
      )
      .map((record) => ({ record, matchScore: scoreMeme(record, tokens, emotion, recentSet) }));
    scored.sort(
      (a, b) => b.matchScore - a.matchScore || (b.record.score ?? 0) - (a.record.score ?? 0),
    );
    return scored.map((item) => cloneMeme(item.record));
  }

  async listAll(): Promise<readonly MemeRecord[]> {
    return this.loadState().records.map(cloneMeme);
  }

  async upsert(record: MemeRecord): Promise<"added" | "updated" | "duplicate"> {
    let outcome: "added" | "updated" | "duplicate" = "added";
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const cloned = cloneMeme(record);
      const idIdx = next.records.findIndex((r) => r.id === cloned.id);
      if (idIdx !== -1) {
        next.records[idIdx] = cloned;
        this.commit(next);
        outcome = "updated";
        return;
      }
      const dup = next.records.find(
        (r) =>
          (cloned.hash !== undefined && cloned.hash !== "" && r.hash === cloned.hash) ||
          r.path === cloned.path,
      );
      if (dup) {
        outcome = "duplicate";
        return;
      }
      next.records.push(cloned);
      this.commit(next);
      outcome = "added";
    });
    return outcome;
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const filtered = next.records.filter((r) => r.id !== id);
      if (filtered.length === next.records.length) return;
      next.records = filtered;
      this.commit(next);
      removed = true;
    });
    return removed;
  }

  async getStats(): Promise<{ total: number; inboxCount: number }> {
    const state = this.loadState();
    return { total: state.records.length, inboxCount: this.countInbox() };
  }

  async getReport(days: number): Promise<Record<string, unknown>> {
    const state = this.loadState();
    const safeDays = Number.isFinite(days) && days > 0 ? days : 7;
    const cutoffMs = Date.now() - safeDays * DAY_MS;
    const sentCount = state.sentLog.filter((item) => item.atMs >= cutoffMs).length;
    return {
      days: safeDays,
      total: state.records.length,
      inboxCount: this.countInbox(),
      sentCount,
      readOnly: true,
    };
  }

  async recordSent(groupId: string, memePath: string, atMs: number, hash?: string): Promise<void> {
    await this.serialize(() => {
      const next = cloneState(this.loadState());
      const entry: SentMemeEntry = {
        groupId,
        path: memePath,
        atMs,
        ...(hash !== undefined ? { hash } : {}),
      };
      next.sentLog.push(entry);
      if (next.sentLog.length > MAX_SENT_LOG) {
        next.sentLog = next.sentLog.slice(next.sentLog.length - MAX_SENT_LOG);
      }
      this.commit(next);
    });
  }

  private commit(next: MemeStoreState): void {
    const mtime = atomicWriteJsonSync(this.filePath, next);
    this.cache = next;
    this.cachedMtimeMs = mtime;
  }

  private countInbox(): number {
    try {
      return readdirSync(this.inboxDir).length;
    } catch {
      return 0;
    }
  }

  private loadState(): MemeStoreState {
    const diskMtime = getFileMtimeMs(this.filePath);
    if (this.cache !== null && diskMtime === this.cachedMtimeMs) return this.cache;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.cache = { records: parsed.map((r) => cloneMeme(r as MemeRecord)), sentLog: [] };
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as { records?: unknown; sentLog?: unknown };
        this.cache = {
          records: Array.isArray(obj.records)
            ? obj.records.map((r) => cloneMeme(r as MemeRecord))
            : [],
          sentLog: Array.isArray(obj.sentLog) ? (obj.sentLog as SentMemeEntry[]) : [],
        };
      } else {
        throw new Error(`Invalid meme store format in ${this.filePath}`);
      }
      this.cachedMtimeMs = diskMtime;
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = { records: [], sentLog: [] };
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
