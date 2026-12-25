#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { runDeploy, runDown, runOpsStatus, runUp } from "./runner.mjs";

const USAGE = [
  "Usage: node scripts/ops/cli.mjs <deploy|up|down|ops> [flags]",
  "",
  "Commands:",
  "  deploy   Stop fish, pull --ff-only, run compact:all, compose up -d --build",
  "  up       Start containers via docker compose up -d [--build]",
  "  down     Stop containers via docker compose down (never passes -v)",
  "  ops      Show docker compose ps and optionally probe sidecar /health",
  "",
  "Flags:",
  "  --dry-run        Print/record planned commands without executing them",
  "  --skip-pull      Skip git pull --ff-only during deploy",
  "  --skip-compact   Skip npm run compact:all during deploy",
  "  --build          Pass --build to docker compose up -d",
  "  --check-health   Probe sidecar /health endpoints during ops",
  "  -h, --help       Show this help message",
].join("\n");

/**
 * Parse CLI arguments for ops commands.
 * @param {readonly string[]} argv
 */
export function parseArgs(argv) {
  const positionals = [];
  const flags = {
    dryRun: false,
    skipPull: false,
    skipCompact: false,
    build: false,
    checkHealth: false,
    help: false,
  };

  for (const arg of argv) {
    switch (arg) {
      case "--dry-run":
        flags.dryRun = true;
        break;
      case "--skip-pull":
        flags.skipPull = true;
        break;
      case "--skip-compact":
        flags.skipCompact = true;
        break;
      case "--build":
        flags.build = true;
        break;
      case "--check-health":
        flags.checkHealth = true;
        break;
      case "-h":
      case "--help":
        flags.help = true;
        break;
      default:
        if (arg.startsWith("-")) {
          return { ok: false, error: `Unknown flag: ${arg}` };
        }
        positionals.push(arg);
        break;
    }
  }

  if (flags.help) {
    return { ok: true, command: "help", flags };
  }

  const command = positionals[0];
  if (!command) {
    return { ok: false, error: "Missing command (expected deploy, up, down, or ops)" };
  }
  if (!["deploy", "up", "down", "ops"].includes(command)) {
    return { ok: false, error: `Unknown command: ${command}` };
  }
  if (command === "ops" && positionals[1] !== undefined && positionals[1] !== "status") {
    return { ok: false, error: `Unknown ops subcommand: ${positionals[1]}` };
  }
  if (command !== "ops" && positionals.length > 1) {
    return { ok: false, error: `Unexpected argument: ${positionals[1]}` };
  }

  return { ok: true, command, flags };
}

/**
 * Run the ops CLI with injectable runner options and output writers.
 * @param {readonly string[]} argv
 * @param {{
 *   executor?: Function,
 *   fetchImpl?: typeof globalThis.fetch,
 *   stdout?: (line: string) => void,
 *   stderr?: (line: string) => void,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    stderr(parsed.error);
    stderr(USAGE);
    return 2;
  }

  if (parsed.command === "help") {
    stdout(USAGE);
    return 0;
  }

  const common = {
    dryRun: parsed.flags.dryRun,
    logger: stdout,
    ...(deps.executor ? { executor: deps.executor } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
  };

  let result;
  switch (parsed.command) {
    case "deploy":
      result = await runDeploy({
        ...common,
        skipPull: parsed.flags.skipPull,
        skipCompact: parsed.flags.skipCompact,
      });
      break;
    case "up":
      result = await runUp({
        ...common,
        build: parsed.flags.build,
      });
      break;
    case "down":
      result = await runDown(common);
      break;
    case "ops":
      result = await runOpsStatus({
        ...common,
        checkHealth: parsed.flags.checkHealth,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      if (result.psOutput) {
        stdout(result.psOutput.trimEnd());
      }
      for (const probe of result.health) {
        const statusText = probe.skipped
          ? "skipped"
          : probe.ok
            ? `ok (${probe.status})`
            : `fail (${probe.error ?? probe.status})`;
        stdout(`[health] ${probe.name}: ${statusText}`);
      }
      break;
  }

  if (!result.ok) {
    stderr(`[ops] ${parsed.command} failed at ${result.failedStep ?? "unknown"} (exit ${result.exitCode})`);
  }
  return result.exitCode;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
