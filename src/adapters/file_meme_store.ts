import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MemeRecord, MemeStorePort } from "../domain/ports_ext.ts";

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

function isNodeErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

function atomicWriteJsonSync(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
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

function cloneMeme(record: MemeRecord): MemeRecord {
  return {
    id: record.id,
    path: record.path,
    caption: record.caption,
    tags: [...record.tags],
    ...(record.emotion !== undefined ? { emotion: record.emotion } : {}),
    ...(record.score !== undefined ? { score: record.score } : {}),
    ...(record.hash !== undefined ? { hash: record.hash } : {}),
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
      const state = this.loadState();
      const cloned = cloneMeme(record);
      const idIdx = state.records.findIndex((r) => r.id === cloned.id);
      if (idIdx !== -1) {
        state.records[idIdx] = cloned;
        atomicWriteJsonSync(this.filePath, state);
        outcome = "updated";
        return;
      }
      const dup = state.records.find(
        (r) =>
          (cloned.hash !== undefined && cloned.hash !== "" && r.hash === cloned.hash) ||
          r.path === cloned.path,
      );
      if (dup) {
        outcome = "duplicate";
        return;
      }
      state.records.push(cloned);
      atomicWriteJsonSync(this.filePath, state);
      outcome = "added";
    });
    return outcome;
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.serialize(() => {
      const state = this.loadState();
      const next = state.records.filter((r) => r.id !== id);
      if (next.length === state.records.length) return;
      state.records = next;
      atomicWriteJsonSync(this.filePath, state);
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
      const state = this.loadState();
      const entry: SentMemeEntry = {
        groupId,
        path: memePath,
        atMs,
        ...(hash !== undefined ? { hash } : {}),
      };
      state.sentLog.push(entry);
      if (state.sentLog.length > MAX_SENT_LOG) {
        state.sentLog = state.sentLog.slice(state.sentLog.length - MAX_SENT_LOG);
      }
      atomicWriteJsonSync(this.filePath, state);
    });
  }

  private countInbox(): number {
    try {
      return readdirSync(this.inboxDir).length;
    } catch {
      return 0;
    }
  }

  private loadState(): MemeStoreState {
    if (this.cache !== null) return this.cache;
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
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = { records: [], sentLog: [] };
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
