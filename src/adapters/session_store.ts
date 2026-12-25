import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionRecord, SessionStore } from "../domain/ports.ts";

function isNodeErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, filePath);
}

function cloneRecord(record: SessionRecord): SessionRecord {
  return {
    ...record,
    entries: record.entries.map((e) => ({ ...e })),
    ...(record.members !== undefined ? { members: [...record.members] } : {}),
    ...(record.lastUsage !== undefined ? { lastUsage: { ...record.lastUsage } } : {}),
  };
}

export class FileSessionStore implements SessionStore {
  private readonly filePath: string;
  private cache: Record<string, SessionRecord> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "sessions.json");
  }

  async load(sessionKey: string): Promise<SessionRecord | null> {
    const map = await this.loadMap();
    const found = Object.hasOwn(map, sessionKey) ? map[sessionKey] : undefined;
    return found ? cloneRecord(found) : null;
  }

  async save(record: SessionRecord): Promise<void> {
    await this.serialize(async () => {
      const map = await this.loadMap();
      map[record.sessionKey] = cloneRecord(record);
      await atomicWriteJson(this.filePath, map);
    });
  }

  async listKeys(): Promise<readonly string[]> {
    const map = await this.loadMap();
    return Object.keys(map);
  }

  async reset(sessionKey: string, persona: string): Promise<SessionRecord> {
    const next: SessionRecord = {
      sessionKey,
      persona,
      entries: [],
    };
    await this.serialize(async () => {
      const map = await this.loadMap();
      map[sessionKey] = cloneRecord(next);
      await atomicWriteJson(this.filePath, map);
    });
    return cloneRecord(next);
  }

  private async loadMap(): Promise<Record<string, SessionRecord>> {
    if (this.cache !== null) return this.cache;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      this.cache =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, SessionRecord>)
          : {};
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = {};
      } else {
        throw err;
      }
    }
    return this.cache;
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }
}
