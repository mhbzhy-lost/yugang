import type { ExecutorFn } from "./runner.mjs";

export interface CliFlags {
  dryRun: boolean;
  skipPull: boolean;
  skipCompact: boolean;
  build: boolean;
  checkHealth: boolean;
  help: boolean;
}

export type ParseArgsResult =
  | { ok: true; command: "deploy" | "up" | "down" | "ops" | "help"; flags: CliFlags }
  | { ok: false; error: string };

export interface CliDeps {
  executor?: ExecutorFn;
  fetchImpl?: typeof globalThis.fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function parseArgs(argv: readonly string[]): ParseArgsResult;
export function runCli(argv: readonly string[], deps?: CliDeps): Promise<number>;
