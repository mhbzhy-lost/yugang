import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ReminderRecord, ReminderStorePort } from "../domain/ports_ext.ts";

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
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "reminders.json");
  }

  async listActiveByGroup(groupId: string): Promise<readonly ReminderRecord[]> {
    const list = this.loadList();
    return list.filter((r) => r.groupId === groupId && !r.cancelled).map(cloneReminder);
  }

  async listAllActive(): Promise<readonly ReminderRecord[]> {
    const list = this.loadList();
    return list.filter((r) => !r.cancelled).map(cloneReminder);
  }

  async add(record: ReminderRecord): Promise<void> {
    await this.serialize(() => {
      const list = this.loadList();
      const cloned = cloneReminder(record);
      const idx = list.findIndex((r) => r.id === cloned.id);
      if (idx === -1) {
        list.push(cloned);
      } else {
        list[idx] = cloned;
      }
      atomicWriteJsonSync(this.filePath, list);
    });
  }

  async cancel(id: string): Promise<boolean> {
    let cancelled = false;
    await this.serialize(() => {
      const list = this.loadList();
      const idx = list.findIndex((r) => r.id === id && !r.cancelled);
      if (idx === -1) return;
      const existing = list[idx];
      if (!existing) return;
      list[idx] = { ...existing, cancelled: true };
      atomicWriteJsonSync(this.filePath, list);
      cancelled = true;
    });
    return cancelled;
  }

  async markTriggered(id: string, nextTriggerAtMs?: number): Promise<void> {
    await this.serialize(() => {
      const list = this.loadList();
      const idx = list.findIndex((r) => r.id === id);
      if (idx === -1) return;
      const existing = list[idx];
      if (!existing) return;
      list[idx] =
        nextTriggerAtMs !== undefined
          ? { ...existing, triggerAtMs: nextTriggerAtMs }
          : { ...existing, cancelled: true };
      atomicWriteJsonSync(this.filePath, list);
    });
  }

  private loadList(): ReminderRecord[] {
    if (this.cache !== null) return this.cache;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error(`Invalid reminders store format in ${this.filePath}`);
      }
      this.cache = parsed.map((item) => cloneReminder(item as ReminderRecord));
    } catch (err) {
      if (isNodeErrno(err, "ENOENT")) {
        this.cache = [];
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
