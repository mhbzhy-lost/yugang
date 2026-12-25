import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemeStore } from "../src/adapters/file_meme_store.ts";
import { FileReminderStore } from "../src/adapters/file_reminder_store.ts";
import { FileSlangStore } from "../src/adapters/file_slang_store.ts";
import { FileWatchlistStore } from "../src/adapters/file_watchlist_store.ts";
import type { MemeRecord, ReminderRecord, SlangEntry } from "../src/domain/ports_ext.ts";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yugang-stores-"));
  tempDirs.push(dir);
  return dir;
};
const assertNoTmp = (dir: string): void =>
  expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("FileReminderStore", () => {
  const rec = (id: string, groupId = "g1", extra?: Partial<ReminderRecord>): ReminderRecord => ({
    id,
    groupId,
    sessionKey: `qq:group:${groupId}`,
    note: `note-${id}`,
    triggerAtMs: 1_000_000,
    repeat: "none",
    createdAtMs: 900_000,
    ...extra,
  });

  it("handles empty init, restart persistence, cancel and trigger updates", async () => {
    const dir = makeTempDir();
    const s1 = new FileReminderStore(dir);
    expect(await s1.listAllActive()).toEqual([]);
    expect(await s1.listActiveByGroup("g1")).toEqual([]);
    await s1.add(rec("r1", "g1", { by: "u1", target: "u2" }));
    await s1.add(rec("r2", "g2", { repeat: "daily", triggerAtMs: 2_000_000 }));
    await s1.add(rec("r3", "g1"));
    assertNoTmp(dir);

    const s2 = new FileReminderStore(dir);
    expect((await s2.listAllActive()).map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect((await s2.listActiveByGroup("g1")).map((r) => r.id)).toEqual(["r1", "r3"]);
    expect((await s2.listActiveByGroup("g1"))[0]?.by).toBe("u1");
    expect(await s2.cancel("r1")).toBe(true);
    expect(await s2.cancel("r1")).toBe(false);
    await s2.markTriggered("r2", 2_086_400_000);
    await s2.markTriggered("r3");
    assertNoTmp(dir);

    const active = await new FileReminderStore(dir).listAllActive();
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe("r2");
    expect(active[0]?.triggerAtMs).toBe(2_086_400_000);
  });

  it("persists concurrent writes without losing records", async () => {
    const dir = makeTempDir();
    const store = new FileReminderStore(dir);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.add(rec(`rem-${i}`, i % 2 === 0 ? "g1" : "g2"))),
    );
    assertNoTmp(dir);
    const reloaded = new FileReminderStore(dir);
    expect(await reloaded.listAllActive()).toHaveLength(20);
    expect(await reloaded.listActiveByGroup("g1")).toHaveLength(10);
  });
});

describe("FileWatchlistStore", () => {
  it("handles empty init, group isolation, restart recovery and FIFO 20 cap", async () => {
    const dir = makeTempDir();
    const s1 = new FileWatchlistStore(dir);
    expect(await s1.list("g1")).toEqual([]);
    const many = Array.from({ length: 25 }, (_, i) => ({
      userId: `u${i}`,
      note: `note-${i}`,
      addedAtMs: 1_000 + i,
    }));
    await Promise.all([
      s1.save("g1", many),
      s1.save("g2", [{ userId: "x1", note: "watch x1", addedAtMs: 5_000 }]),
    ]);
    assertNoTmp(dir);

    const s2 = new FileWatchlistStore(dir);
    const g1 = await s2.list("g1");
    expect(g1).toHaveLength(20);
    expect([g1[0]?.userId, g1[19]?.userId]).toEqual(["u5", "u24"]);
    expect(await s2.list("g2")).toEqual([{ userId: "x1", note: "watch x1", addedAtMs: 5_000 }]);
  });

  it("serializes concurrent saves across multiple groups", async () => {
    const dir = makeTempDir();
    const store = new FileWatchlistStore(dir);
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store.save(`g-${i}`, [{ userId: `u-${i}`, note: `n-${i}`, addedAtMs: i }]),
      ),
    );
    assertNoTmp(dir);
    const reloaded = new FileWatchlistStore(dir);
    for (let i = 0; i < 12; i += 1) {
      expect(await reloaded.list(`g-${i}`)).toEqual([
        { userId: `u-${i}`, note: `n-${i}`, addedAtMs: i },
      ]);
    }
  });
});

describe("FileMemeStore", () => {
  const meme = (id: string, extra?: Partial<MemeRecord>): MemeRecord => ({
    id,
    path: `memes/${id}.gif`,
    caption: `caption ${id}`,
    tags: ["funny"],
    ...extra,
  });

  it("supports empty init, upsert dedup/update, remove, search, stats and report", async () => {
    const dir = makeTempDir();
    const s1 = new FileMemeStore(dir);
    expect(await s1.getStats()).toEqual({ total: 0, inboxCount: 0 });
    expect(await s1.search("cat")).toEqual([]);
    const m1 = { caption: "laughing cat", tags: ["cat", "laugh"], emotion: "happy", hash: "h1" };
    expect(await s1.upsert(meme("m1", { ...m1, score: 2 }))).toBe("added");
    expect(await s1.upsert(meme("m2", { path: "memes/m1.gif" }))).toBe("duplicate");
    expect(await s1.upsert(meme("m3", { hash: "h1" }))).toBe("duplicate");
    const m1Up = { caption: "orange cat", tags: ["cat", "orange"], emotion: "happy", hash: "h1" };
    expect(await s1.upsert(meme("m1", { ...m1Up, score: 5 }))).toBe("updated");
    await s1.upsert(meme("m4", { caption: "sleepy cat", tags: ["cat"], emotion: "calm" }));
    const now = Date.now();
    await s1.recordSent("g1", "memes/m1.gif", now - 1_000, "h1");
    await s1.recordSent("g1", "memes/m4.gif", now - 10 * 86_400_000);
    assertNoTmp(dir);

    const inboxDir = path.join(dir, "memes", "inbox");
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(path.join(inboxDir, "a.png"), "x");
    writeFileSync(path.join(inboxDir, "b.png"), "y");

    const s2 = new FileMemeStore(dir);
    expect(await s2.getStats()).toEqual({ total: 2, inboxCount: 2 });
    const report = await s2.getReport(7);
    expect(report).toMatchObject({ days: 7, total: 2, inboxCount: 2, sentCount: 1 });
    expect((await s2.search("orange", { emotion: "happy" }))[0]?.id).toBe("m1");
    expect((await s2.search("cat", { recentPaths: ["memes/m1.gif"] }))[0]?.id).toBe("m4");
    expect(await s2.remove("m4")).toBe(true);
    expect(await s2.remove("m4")).toBe(false);
    expect(await new FileMemeStore(dir).getStats()).toEqual({ total: 1, inboxCount: 2 });
  });

  it("handles concurrent upserts safely", async () => {
    const dir = makeTempDir();
    const store = new FileMemeStore(dir);
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        store.upsert(meme(`c-${i}`, { hash: `hash-${i}`, tags: [`tag-${i}`] })),
      ),
    );
    assertNoTmp(dir);
    expect((await new FileMemeStore(dir).getStats()).total).toBe(15);
  });
});

describe("FileSlangStore", () => {
  const entry = (id: string, term: string, meaning: string, ms: number, tags?: string[]) =>
    ({ id, term, meaning, updatedAtMs: ms, ...(tags ? { tags } : {}) }) satisfies SlangEntry;

  it("supports empty init, search, upsertMany, misses tracking, rollback and restart", async () => {
    const dir = makeTempDir();
    const s1 = new FileSlangStore(dir);
    expect(await s1.getStats()).toEqual({ total: 0, pendingMisses: 0 });
    expect(await s1.search("yyds")).toEqual([]);
    await s1.recordMiss("YYDS", 100);
    await s1.recordMiss("yyds", 200);
    await s1.recordMiss("awsl", 300);
    expect(await s1.getStats()).toEqual({ total: 0, pendingMisses: 2 });
    expect((await s1.listMisses()).find((m) => m.query === "YYDS")?.count).toBe(2);

    expect(
      await s1.upsertMany([
        entry("s1", "yyds", "永远的神", 1_000, ["赞美"]),
        entry("s2", "xswl", "笑死我了", 2_000, ["搞笑"]),
      ]),
    ).toEqual({ added: 2, updated: 0 });
    expect(await s1.getStats()).toEqual({ total: 2, pendingMisses: 1 });
    expect(
      await s1.upsertMany([
        entry("s1", "yyds", "永远的神（经典）", 3_000, ["赞美", "梗"]),
        entry("s3", "awsl", "啊我死了", 4_000, ["可爱"]),
      ]),
    ).toEqual({ added: 1, updated: 1 });
    assertNoTmp(dir);

    const s2 = new FileSlangStore(dir);
    expect(await s2.getStats()).toEqual({ total: 3, pendingMisses: 0 });
    expect((await s2.search("yyds"))[0]?.meaning).toBe("永远的神（经典）");
    expect((await s2.search("", { clues: ["可爱"], limit: 1 }))[0]?.id).toBe("s3");
    expect(await s2.rollback("s2")).toBe(true);
    expect(await s2.rollback("s2")).toBe(false);
    expect(await new FileSlangStore(dir).getStats()).toEqual({ total: 2, pendingMisses: 0 });
  });

  it("handles concurrent upserts and miss records safely", async () => {
    const dir = makeTempDir();
    const store = new FileSlangStore(dir);
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => store.upsert(entry(`e-${i}`, `t-${i}`, `m-${i}`, i))),
      ...Array.from({ length: 5 }, (_, i) => store.recordMiss(`miss-${i}`, i)),
    ]);
    assertNoTmp(dir);
    expect(await new FileSlangStore(dir).getStats()).toEqual({ total: 10, pendingMisses: 5 });
  });
});
