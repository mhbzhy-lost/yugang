import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OutboxRecord, OutboxStore } from "../domain/ports.ts";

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

export class FileOutboxStore implements OutboxStore {
  private readonly outboxPath: string;
  private readonly sentKeysPath: string;
  private records: OutboxRecord[] | null = null;
  private sentKeys: Record<string, number> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.outboxPath = path.join(dataDir, "outbox.json");
    this.sentKeysPath = path.join(dataDir, "sent_keys.json");
  }

  async enqueue(records: readonly OutboxRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.serialize(async () => {
      const list = await this.loadRecords();
      for (const rec of records) {
        list.push({ ...rec, payload: { ...rec.payload } });
      }
      await atomicWriteJson(this.outboxPath, list);
    });
  }

  async listBySession(sessionKey: string): Promise<readonly OutboxRecord[]> {
    const list = await this.loadRecords();
    return list
      .filter((r) => r.sessionKey === sessionKey)
      .map((r) => ({ ...r, payload: { ...r.payload } }));
  }

  async listAllSessions(): Promise<readonly string[]> {
    const list = await this.loadRecords();
    const seen = new Set<string>();
    for (const r of list) seen.add(r.sessionKey);
    return [...seen];
  }

  async markInflight(id: string, atMs: number): Promise<void> {
    await this.serialize(async () => {
      const list = await this.loadRecords();
      const idx = list.findIndex((r) => r.id === id);
      if (idx === -1) return;
      const existing = list[idx];
      if (!existing) return;
      list[idx] = { ...existing, status: "inflight", inflightAtMs: atMs };
      await atomicWriteJson(this.outboxPath, list);
    });
  }

  async remove(id: string): Promise<void> {
    await this.serialize(async () => {
      const list = await this.loadRecords();
      const next = list.filter((r) => r.id !== id);
      if (next.length === list.length) return;
      this.records = next;
      await atomicWriteJson(this.outboxPath, next);
    });
  }

  async hasSentKey(idempotencyKey: string): Promise<boolean> {
    const keys = await this.loadSentKeys();
    return Object.hasOwn(keys, idempotencyKey);
  }

  async recordSentKey(idempotencyKey: string, sentAtMs: number): Promise<void> {
    await this.serialize(async () => {
      const keys = await this.loadSentKeys();
      if (Object.hasOwn(keys, idempotencyKey)) return;
      keys[idempotencyKey] = sentAtMs;
      await atomicWriteJson(this.sentKeysPath, keys);
    });
  }

  private async loadRecords(): Promise<OutboxRecord[]> {
    if (this.records !== null) return this.records;
    try {
      const raw = await readFile(this.outboxPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      this.records = Array.isArray(parsed) ? (parsed as OutboxRecord[]) : [];
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.records = [];
      } else {
        throw err;
      }
    }
    return this.records;
  }

  private async loadSentKeys(): Promise<Record<string, number>> {
    if (this.sentKeys !== null) return this.sentKeys;
    try {
      const raw = await readFile(this.sentKeysPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      this.sentKeys =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, number>)
          : {};
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.sentKeys = {};
      } else {
        throw err;
      }
    }
    return this.sentKeys;
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }
}
