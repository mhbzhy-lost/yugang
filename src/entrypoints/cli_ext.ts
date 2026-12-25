import fs from "node:fs";
import path from "node:path";
import { FileMemeStore } from "../adapters/file_meme_store.ts";
import { FileSlangStore } from "../adapters/file_slang_store.ts";
import type { NodeOpsEnv } from "../adapters/node_ops_env.ts";
import { fishLogger, systemClock } from "../adapters/system_clock.ts";
import {
  createCompactSessionOps,
  createSlangHandlers,
  makeSmokeNewsCases,
  writeFileAtomicSync,
} from "../app/cli_ext_helpers.ts";
import { runMemesCli, runSlangCli } from "../app/meme_slang_runner.ts";
import { runMemoryCli } from "../app/memory_manager.ts";
import { runSmokeNewsCli } from "../app/news_runner.ts";
import { runBrowserLoginCli, runCredsCli, runQuotaCli, runTtsCli } from "../app/ops_ext_runner.ts";
import { runCompactAllOps } from "../app/ops_runner.ts";
import type { RoundOrchestrator } from "../app/round_orchestrator.ts";
import { createFileMemoryStore } from "../app/runtime_ext.ts";
import { DEFAULT_PERSONA_NAME } from "../domain/personas.ts";
import type { SessionStore } from "../domain/ports.ts";
import type { OpsExtEnvPort } from "../domain/ports_ext.ts";

export function runCompactCommand(
  opsEnv: NodeOpsEnv,
  args: readonly string[],
  sessionStore: SessionStore,
  orchestrator: RoundOrchestrator,
): Promise<number> {
  return runCompactAllOps(
    opsEnv,
    args,
    createCompactSessionOps(sessionStore, orchestrator, fishLogger),
  );
}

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
    writeFileAtomic: (p, content, mode) =>
      writeFileAtomicSync(resolvePath(baseDir, p), content, mode),
    exists: (p) => opsEnv.exists(p),
    remove: (p) => {
      const t = resolvePath(baseDir, p);
      if (fs.existsSync(t)) fs.unlinkSync(t);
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

export async function runExtCommand(
  cmd: string,
  opsEnv: NodeOpsEnv,
  args: readonly string[],
): Promise<number> {
  const baseDir = process.cwd();
  const extEnv = createNodeOpsExtEnv(opsEnv, baseDir);
  const writeStdout = (line: string) => opsEnv.writeStdout(line);
  const writeStderr = (line: string) => opsEnv.writeStderr(line);
  if (cmd === "memory") {
    const base = createFileMemoryStore(path.join(baseDir, "var"));
    const store = {
      ...base,
      isOnlineProcessActive: async () => (await opsEnv.detectRunningProcesses()).length > 0,
    };
    return runMemoryCli(
      store,
      {
        persona: DEFAULT_PERSONA_NAME,
        publicize: async (items) => items,
        writeStdout,
        writeStderr,
      },
      args,
    );
  }
  if (cmd === "memes")
    return runMemesCli(args, {
      store: new FileMemeStore(path.join(baseDir, "var")),
      writeStdout,
      writeStderr,
    });
  if (cmd === "slang") {
    const store = new FileSlangStore(path.join(baseDir, "var"));
    return runSlangCli(args, {
      store,
      handlers: createSlangHandlers(store),
      writeStdout,
      writeStderr,
    });
  }
  if (cmd === "smoke:news")
    return runSmokeNewsCli(args, {
      cases: makeSmokeNewsCases(systemClock, fishLogger),
      writeJsonl: writeStdout,
      writeStderr,
    });
  if (cmd === "browser:login") return runBrowserLoginCli(args, extEnv);
  if (cmd === "creds") return runCredsCli(args, extEnv);
  if (cmd === "quota") return runQuotaCli(args, extEnv);
  if (cmd === "tts") return runTtsCli(args, extEnv);
  fishLogger.error(`未知扩展命令：${cmd}`);
  return 1;
}
