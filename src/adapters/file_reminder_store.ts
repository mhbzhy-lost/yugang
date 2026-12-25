import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReminderRecord, ReminderStorePort } from "../domain/ports_ext.ts";
import { atomicWriteJsonSync, getFileMtimeMs, isNodeErrno } from "./file_store_io.ts";

function cloneReminder(record: ReminderRecord): ReminderRecord {
  return {
    id: record.id,
    groupId: record.groupId,
    sessionKey: record.sessionKey,
    note: record.note,
    triggerAtMs: record.triggerAtMs,
    repeat: record.repeat,
    createdAtMs: record.createdAtMs,
    ...(record.by !== undefined ? { by: record.by } : {}),
    ...(record.target !== undefined ? { target: record.target } : {}),
    ...(record.cancelled !== undefined ? { cancelled: record.cancelled } : {}),
  };
}

export class FileReminderStore implements ReminderStorePort {
  private readonly filePath: string;
  private cache: ReminderRecord[] | null = null;
  private cachedMtimeMs: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "reminders.json");
  }

  async listActiveByGroup(groupId: string): Promise<readonly ReminderRecord[]> {
    return this.loadList()
      .filter((r) => r.groupId === groupId && !r.cancelled)
      .map(cloneReminder);
  }

  async listAllActive(): Promise<readonly ReminderRecord[]> {
    return this.loadList()
      .filter((r) => !r.cancelled)
      .map(cloneReminder);
  }

  async add(record: ReminderRecord): Promise<void> {
    await this.serialize(() => {
      const next = this.loadList().map(cloneReminder);
      const cloned = cloneReminder(record);
      const idx = next.findIndex((r) => r.id === cloned.id);
      if (idx === -1) next.push(cloned);
      else next[idx] = cloned;
      this.commit(next);
    });
  }

  async cancel(id: string): Promise<boolean> {
    let cancelled = false;
    await this.serialize(() => {
      const next = this.loadList().map(cloneReminder);
      const idx = next.findIndex((r) => r.id === id && !r.cancelled);
      if (idx === -1) return;
      const existing = next[idx];
      if (!existing) return;
      next[idx] = { ...existing, cancelled: true };
      this.commit(next);
      cancelled = true;
    });
    return cancelled;
  }

  async markTriggered(id: string, nextTriggerAtMs?: number): Promise<void> {
    await this.serialize(() => {
      const next = this.loadList().map(cloneReminder);
      const idx = next.findIndex((r) => r.id === id);
      if (idx === -1) return;
      const existing = next[idx];
      if (!existing) return;
      next[idx] =
        nextTriggerAtMs !== undefined
          ? { ...existing, triggerAtMs: nextTriggerAtMs }
          : { ...existing, cancelled: true };
      this.commit(next);
    });
  }

  private commit(next: ReminderRecord[]): void {
    const mtime = atomicWriteJsonSync(this.filePath, next);
    this.cache = next;
    this.cachedMtimeMs = mtime;
  }

  private loadList(): ReminderRecord[] {
    const diskMtime = getFileMtimeMs(this.filePath);
    if (this.cache !== null && diskMtime === this.cachedMtimeMs) return this.cache;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error(`Invalid reminders store format in ${this.filePath}`);
      }
      this.cache = parsed.map((item) => cloneReminder(item as ReminderRecord));
      this.cachedMtimeMs = diskMtime;
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = [];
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
