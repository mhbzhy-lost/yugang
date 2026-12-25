import fs from "node:fs";
import path from "node:path";
import { DEFAULT_NEWS_CONFIG } from "../domain/fish_config_ext.ts";
import type { Clock, Logger, OutboxRecord, OutboxStore } from "../domain/ports.ts";
import type { SessionStore } from "../domain/ports.ts";
import type { MemeStorePort, SlangEntry, SlangStorePort } from "../domain/ports_ext.ts";
import { parseSessionKey } from "../domain/session_key.ts";
import type { SlangCliDeps } from "./meme_slang_runner.ts";
import { NewsRunner, type SmokeNewsCase } from "./news_runner.ts";
import type { CompactAllSessionOps } from "./ops_runner.ts";
import { OutboxDispatcher } from "./outbox_dispatcher.ts";
import type { RoundOrchestrator } from "./round_orchestrator.ts";

export function createCompactSessionOps(
  sessionStore: SessionStore,
  orchestrator: RoundOrchestrator,
  logger: Logger,
): CompactAllSessionOps {
  return {
    listSessionKeys: () => sessionStore.listKeys(),
    compactSession: async (key, { dryRun }) => {
      const rec = await sessionStore.load(key);
      if (!rec?.entries.length) return "skipped";
      if (dryRun) return "will_compact";
      try {
        const p = parseSessionKey(key);
        const res = await orchestrator.compactSession(
          key,
          p?.kind === "group" ? p.id : undefined,
          rec.persona,
        );
        return res.compacted ? "compacted" : "skipped";
      } catch (err) {
        logger.error(`压缩失败 ${key}: ${err instanceof Error ? err.message : String(err)}`);
        return "failed";
      }
    },
  };
}

export const readJsonFileSafe = <T>(fp: string, fb: T): T => {
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8")) as T;
  } catch {
    return fb;
  }
};

export function writeFileAtomicSync(target: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

export const writeJsonAtomicSync = (fp: string, data: unknown, mode = 0o600): void =>
  writeFileAtomicSync(fp, `${JSON.stringify(data, null, 2)}\n`, mode);

export function createReadOnlyMemeStore(
  baseDir: string,
): Pick<MemeStorePort, "getStats" | "getReport"> {
  const indexPath = path.join(baseDir, "var", "memes", "index.json");
  const inboxDir = path.join(baseDir, "var", "memes", "inbox");
  const count = () => {
    const raw = readJsonFileSafe<unknown>(indexPath, []);
    let inboxCount = 0;
    try {
      inboxCount = fs.readdirSync(inboxDir).length;
    } catch {
      inboxCount = 0;
    }
    return { total: Array.isArray(raw) ? raw.length : 0, inboxCount };
  };
  return {
    getStats: async () => count(),
    getReport: async (days) => ({ days, ...count(), readOnly: true }),
  };
}

export function createFileSlangStore(baseDir: string): SlangStorePort {
  const slangPath = path.join(baseDir, "var", "slang", "entries.json");
  const all = () => readJsonFileSafe<SlangEntry[]>(slangPath, []);
  return {
    search: async (query, opts) => {
      const q = query.trim().toLowerCase();
      const hits = all().filter(
        (e) => !q || e.term.toLowerCase().includes(q) || e.meaning.toLowerCase().includes(q),
      );
      return opts?.limit ? hits.slice(0, opts.limit) : hits;
    },
    upsert: async (entry) =>
      writeJsonAtomicSync(slangPath, [...all().filter((e) => e.id !== entry.id), entry]),
    getStats: async () => ({ total: all().length, pendingMisses: 0 }),
    rollback: async (entryId) => {
      const list = all();
      const next = list.filter((e) => e.id !== entryId);
      if (next.length === list.length) return false;
      writeJsonAtomicSync(slangPath, next);
      return true;
    },
  };
}

export function createSlangHandlers(store: SlangStorePort): NonNullable<SlangCliDeps["handlers"]> {
  const ok = (cmd: string) => async () =>
    JSON.stringify({ command: cmd, ok: true, ...(await store.getStats()) });
  return {
    probe: ok("probe"),
    seed: ok("seed"),
    search: async (a) =>
      JSON.stringify(
        await store.search(a.target ?? "", { ...(a.limit ? { limit: a.limit } : {}) }),
      ),
    sync: ok("sync"),
    "import-chime": ok("import-chime"),
    "import-moegirl": ok("import-moegirl"),
    stats: async () => JSON.stringify(await store.getStats()),
    report: ok("report"),
    "clean-broad-tags": ok("clean-broad-tags"),
    "re-enrich-broken": ok("re-enrich-broken"),
    "rebuild-edges": ok("rebuild-edges"),
    rollback: async (a) =>
      JSON.stringify({
        ok: Boolean(await store.rollback?.(a.target ?? "")),
        target: a.target ?? "",
      }),
  };
}

export function makeSmokeNewsCases(clock: Clock, logger: Logger): readonly SmokeNewsCase[] {
  const runCase = async (id: string, group: string, topic: string) => {
    const records: OutboxRecord[] = [];
    const sent: OutboxRecord[] = [];
    const store: OutboxStore = {
      enqueue: async (b) => void records.push(...b),
      listBySession: async (sk) => records.filter((r) => r.sessionKey === sk),
      listAllSessions: async () => [...new Set(records.map((r) => r.sessionKey))],
      markInflight: async (rid, at) => {
        const r = records.find((x) => x.id === rid);
        if (r) Object.assign(r, { status: "inflight", inflightAtMs: at });
      },
      remove: async (rid) => {
        const i = records.findIndex((x) => x.id === rid);
        if (i !== -1) records.splice(i, 1);
      },
      hasSentKey: async () => false,
      recordSentKey: async () => undefined,
    };
    const outbox = new OutboxDispatcher({
      store,
      clock,
      logger,
      getPacingSec: () => 0,
      sender: async (r) => {
        sent.push(r);
        return { kind: "sent" };
      },
      scheduleTimer: (_ms, cb) => {
        cb();
        return 0;
      },
      cancelTimer: () => undefined,
    });
    const runner = new NewsRunner({
      clock,
      logger,
      outbox,
      getConfig: () => ({
        ...DEFAULT_NEWS_CONFIG,
        targetGroup: group,
        topics: [{ name: topic, sources: ["zhihu_hot"], maxOutput: 2 }],
      }),
      hotlist: {
        fetchSource: async () => [
          {
            ref: "r1",
            source: "zhihu_hot",
            title: `${id} 测试标题`,
            url: "https://example.com/news",
          },
        ],
      },
      writer: {
        writeSections: async () => [{ topic, items: [{ summary: `${id} 摘要`, sourceRef: "r1" }] }],
      },
    });
    const res = await runner.runDailyBroadcast();
    return {
      ok: res.ok && sent.length > 0,
      detail: `enqueued=${res.enqueuedCount} sent=${sent.length}`,
      evidence: { caseId: id, stage: "drained", sentCount: sent.length },
    };
  };
  return [
    { id: "N1", run: () => runCase("N1", "10001", "科技") },
    { id: "N2", run: () => runCase("N2", "10002", "财经") },
    { id: "N3", run: () => runCase("N3", "10003", "ACG") },
  ];
}
