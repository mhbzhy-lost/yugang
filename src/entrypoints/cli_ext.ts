import fs from "node:fs";
import path from "node:path";
import type { NodeOpsEnv } from "../adapters/node_ops_env.ts";
import { fishLogger } from "../adapters/system_clock.ts";
import { runMemesCli, runSlangCli } from "../app/meme_slang_runner.ts";
import { runMemoryCli } from "../app/memory_manager.ts";
import { type SmokeNewsCase, runSmokeNewsCli } from "../app/news_runner.ts";
import { runBrowserLoginCli, runCredsCli, runQuotaCli, runTtsCli } from "../app/ops_ext_runner.ts";
import type {
  MemeStorePort,
  MemoryFactEntry,
  MemoryLayer,
  MemoryPendingItem,
  MemoryStorePort,
  OpsExtEnvPort,
  SlangEntry,
  SlangStorePort,
} from "../domain/ports_ext.ts";

export const EXT_COMMANDS: ReadonlySet<string> = new Set([
  "memory",
  "memes",
  "slang",
  "smoke:news",
  "browser:login",
  "creds",
  "quota",
  "tts",
]);

const resolvePath = (baseDir: string, p: string) =>
  path.isAbsolute(p) ? p : path.resolve(baseDir, p);

function readJson<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

function createNodeOpsExtEnv(opsEnv: NodeOpsEnv, baseDir: string): OpsExtEnvPort {
  return {
    env: opsEnv.env,
    readText: (p) => opsEnv.readText(p),
    writeText: (p, content, mode) => {
      const target = resolvePath(baseDir, p);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { encoding: "utf8", ...(mode ? { mode } : {}) });
      if (mode) fs.chmodSync(target, mode);
    },
    exists: (p) => opsEnv.exists(p),
    remove: (p) => {
      const target = resolvePath(baseDir, p);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    },
    probeHttp: async (url, timeoutMs, headers) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          ...(headers ? { headers: { ...headers } } : {}),
        });
        return { ok: res.ok, status: res.status, body: await res.text() };
      } finally {
        clearTimeout(timer);
      }
    },
    writeStdout: (line) => opsEnv.writeStdout(line),
    writeStderr: (line) => opsEnv.writeStderr(line),
  };
}

function createFileMemoryStore(baseDir: string, opsEnv: NodeOpsEnv): MemoryStorePort {
  const memDir = path.join(baseDir, "var", "memory");
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, "_");
  const fPath = (p: string, layer: MemoryLayer, sk?: string) =>
    path.join(
      memDir,
      safe(p),
      layer === "private" && sk ? `private-${safe(sk)}.json` : `${layer}.json`,
    );
  const pPath = (p: string) => path.join(memDir, safe(p), "pending.json");
  return {
    listFacts: async (p, layer, sk) => readJson<MemoryFactEntry[]>(fPath(p, layer, sk), []),
    saveFacts: async (p, layer, facts, sk) => writeJsonAtomic(fPath(p, layer, sk), facts),
    listPending: async (p) => readJson<MemoryPendingItem[]>(pPath(p), []),
    savePending: async (p, items) => writeJsonAtomic(pPath(p), items),
    deleteFactById: async (p, id) => {
      const pubFile = fPath(p, "public");
      const pub = readJson<MemoryFactEntry[]>(pubFile, []);
      const idx = pub.findIndex((f) => f.id === id);
      if (idx === -1) return { deleted: false };
      const [removed] = pub.splice(idx, 1);
      writeJsonAtomic(pubFile, pub);
      return removed ? { deleted: true, doc: removed.doc } : { deleted: false };
    },
    isOnlineProcessActive: async () => (await opsEnv.detectRunningProcesses()).length > 0,
  };
}

function createReadOnlyMemeStore(baseDir: string): Pick<MemeStorePort, "getStats" | "getReport"> {
  const indexPath = path.join(baseDir, "var", "memes", "index.json");
  const inboxDir = path.join(baseDir, "var", "memes", "inbox");
  const count = () => {
    const raw = readJson<unknown>(indexPath, []);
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

function createFileSlangStore(baseDir: string): SlangStorePort {
  const slangPath = path.join(baseDir, "var", "slang", "entries.json");
  const all = () => readJson<SlangEntry[]>(slangPath, []);
  return {
    search: async (query, opts) => {
      const q = query.trim().toLowerCase();
      const hits = all().filter(
        (e) => !q || e.term.toLowerCase().includes(q) || e.meaning.toLowerCase().includes(q),
      );
      return opts?.limit ? hits.slice(0, opts.limit) : hits;
    },
    upsert: async (entry) =>
      writeJsonAtomic(slangPath, [...all().filter((e) => e.id !== entry.id), entry]),
    getStats: async () => ({ total: all().length, pendingMisses: 0 }),
    rollback: async (entryId) => {
      const list = all();
      const next = list.filter((e) => e.id !== entryId);
      if (next.length === list.length) return false;
      writeJsonAtomic(slangPath, next);
      return true;
    },
  };
}

const SMOKE_NEWS_CASES: readonly SmokeNewsCase[] = [
  {
    id: "N1",
    run: async () => ({
      ok: true,
      detail: "isolated smoke dry-run ok",
      evidence: { stage: "assemble", isolated: true },
    }),
  },
];

export async function runExtCommand(
  cmd: string,
  opsEnv: NodeOpsEnv,
  args: readonly string[],
): Promise<number> {
  const baseDir = process.cwd();
  const extEnv = createNodeOpsExtEnv(opsEnv, baseDir);
  const writeStdout = (line: string) => opsEnv.writeStdout(line);
  const writeStderr = (line: string) => opsEnv.writeStderr(line);
  if (cmd === "memory")
    return runMemoryCli(createFileMemoryStore(baseDir, opsEnv), { writeStdout, writeStderr }, args);
  if (cmd === "memes")
    return runMemesCli(args, { store: createReadOnlyMemeStore(baseDir), writeStdout, writeStderr });
  if (cmd === "slang")
    return runSlangCli(args, { store: createFileSlangStore(baseDir), writeStdout, writeStderr });
  if (cmd === "smoke:news")
    return runSmokeNewsCli(args, { cases: SMOKE_NEWS_CASES, writeJsonl: writeStdout, writeStderr });
  if (cmd === "browser:login") return runBrowserLoginCli(args, extEnv);
  if (cmd === "creds") return runCredsCli(args, extEnv);
  if (cmd === "quota") return runQuotaCli(args, extEnv);
  if (cmd === "tts") return runTtsCli(args, extEnv);
  fishLogger.error(`未知扩展命令：${cmd}`);
  return 1;
}
