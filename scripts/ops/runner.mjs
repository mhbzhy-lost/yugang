import { spawnSync } from "node:child_process";

export const DEFAULT_HEALTH_URLS = Object.freeze([
  Object.freeze({ name: "sandbox", url: "http://127.0.0.1:8090/health" }),
  Object.freeze({ name: "renderer", url: "http://127.0.0.1:9340/health" }),
  Object.freeze({ name: "browser", url: "http://127.0.0.1:9333/health" }),
]);

export const DEFAULT_HEALTH_SERVICES = Object.freeze([
  Object.freeze({ name: "sandbox", url: "http://127.0.0.1:8090/health" }),
  Object.freeze({ name: "renderer", url: "http://127.0.0.1:9340/health" }),
  Object.freeze({ name: "browser", url: "http://127.0.0.1:9333/health" }),
]);

/**
 * Format a command and argument array for logging and diagnostics.
 * @param {string} cmd
 * @param {readonly string[]} args
 * @returns {string}
 */
export function formatCommand(cmd, args) {
  return [cmd, ...args].join(" ");
}

/**
 * Default synchronous process executor backed by `node:child_process`.
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function defaultExecutor(cmd, args, options = {}) {
  const result = spawnSync(cmd, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: "pipe",
  });
  return {
    exitCode: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? result.error.message : ""),
  };
}

/**
 * Normalize an executor result into `{ exitCode, stdout, stderr }`.
 * @param {unknown} raw
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function normalizeExecResult(raw) {
  if (typeof raw === "number") {
    return { exitCode: raw, stdout: "", stderr: "" };
  }
  if (raw && typeof raw === "object") {
    const exitCode =
      typeof raw.exitCode === "number"
        ? raw.exitCode
        : typeof raw.status === "number"
          ? raw.status
          : 0;
    return {
      exitCode,
      stdout: typeof raw.stdout === "string" ? raw.stdout : "",
      stderr: typeof raw.stderr === "string" ? raw.stderr : "",
    };
  }
  return { exitCode: 0, stdout: "", stderr: "" };
}

/**
 * Execute one step (or record without side effects when `dryRun` is true).
 * @param {{
 *   name: string,
 *   cmd: string,
 *   args: string[],
 *   dryRun: boolean,
 *   executor: Function,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: (line: string) => void,
 * }} step
 */
async function runStep(step) {
  const command = formatCommand(step.cmd, step.args);
  if (step.logger) {
    step.logger(step.dryRun ? `[dry-run] ${command}` : `[run] ${command}`);
  }
  if (step.dryRun) {
    return {
      name: step.name,
      cmd: step.cmd,
      args: [...step.args],
      command,
      exitCode: 0,
      stdout: "",
      stderr: "",
      dryRun: true,
    };
  }
  const execOpts = {};
  if (step.cwd !== undefined) execOpts.cwd = step.cwd;
  if (step.env !== undefined) execOpts.env = step.env;
  const raw = await step.executor(step.cmd, [...step.args], execOpts);
  const res = normalizeExecResult(raw);
  return {
    name: step.name,
    cmd: step.cmd,
    args: [...step.args],
    command,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    dryRun: false,
  };
}

/**
 * Build the strict deploy plan:
 *   0. git status --porcelain       (unless skipPull)
 *   1. docker compose stop -t 16 fish
 *   2. git pull --ff-only           (unless skipPull)
 *   3. docker compose run --rm fish npm run compact:all (unless skipCompact)
 *   4. docker compose up -d --build
 *
 * @param {{ skipPull?: boolean, skipCompact?: boolean }} [opts]
 * @returns {Array<{ name: string, cmd: string, args: string[] }>}
 */
export function buildDeployPlan(opts = {}) {
  const plan = [];
  if (!opts.skipPull) {
    plan.push({ name: "git-clean-check", cmd: "git", args: ["status", "--porcelain"] });
  }
  plan.push({ name: "stop-fish", cmd: "docker", args: ["compose", "stop", "-t", "16", "fish"] });
  if (!opts.skipPull) {
    plan.push({ name: "git-pull", cmd: "git", args: ["pull", "--ff-only"] });
  }
  if (!opts.skipCompact) {
    plan.push({
      name: "compact-all",
      cmd: "docker",
      args: ["compose", "run", "--rm", "fish", "npm", "run", "compact:all"],
    });
  }
  plan.push({ name: "compose-up", cmd: "docker", args: ["compose", "up", "-d", "--build"] });
  return plan;
}

/**
 * Execute the production deploy pipeline in strict order, aborting on the first failure.
 * @param {{
 *   dryRun?: boolean,
 *   skipPull?: boolean,
 *   skipCompact?: boolean,
 *   executor?: Function,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: (line: string) => void,
 * }} [opts]
 */
export async function runDeploy(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const executor = opts.executor ?? defaultExecutor;
  const plan = buildDeployPlan({
    skipPull: Boolean(opts.skipPull),
    skipCompact: Boolean(opts.skipCompact),
  });

  const steps = [];
  const commands = [];
  let fishStopped = false;

  for (const item of plan) {
    const result = await runStep({
      ...item,
      dryRun,
      executor,
      cwd: opts.cwd,
      env: opts.env,
      logger: opts.logger,
    });
    steps.push(result);
    commands.push(result.command);

    if (item.name === "git-clean-check" && !dryRun && result.exitCode === 0 && result.stdout.trim() !== "") {
      return {
        ok: false,
        exitCode: 1,
        failedStep: item.name,
        recoveryHint: "Working tree has uncommitted changes. Commit or stash before deploying.",
        steps,
        commands,
        dryRun,
      };
    }

    if (result.exitCode !== 0) {
      const recoveryHint = fishStopped
        ? "fish container is stopped. Fix the error above and run: docker compose up -d"
        : undefined;
      return {
        ok: false,
        exitCode: result.exitCode,
        failedStep: item.name,
        ...(recoveryHint ? { recoveryHint } : {}),
        steps,
        commands,
        dryRun,
      };
    }

    if (item.name === "stop-fish") {
      fishStopped = true;
    }
  }

  return {
    ok: true,
    exitCode: 0,
    steps,
    commands,
    dryRun,
  };
}

/**
 * Start containers via `docker compose up -d [--build]`.
 * @param {{
 *   build?: boolean,
 *   dryRun?: boolean,
 *   executor?: Function,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: (line: string) => void,
 * }} [opts]
 */
export async function runUp(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const executor = opts.executor ?? defaultExecutor;
  const args = ["compose", "up", "-d"];
  if (opts.build) {
    args.push("--build");
  }

  const result = await runStep({
    name: "compose-up",
    cmd: "docker",
    args,
    dryRun,
    executor,
    cwd: opts.cwd,
    env: opts.env,
    logger: opts.logger,
  });

  return {
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    ...(result.exitCode !== 0 ? { failedStep: result.name } : {}),
    steps: [result],
    commands: [result.command],
    dryRun,
  };
}

/**
 * Stop containers via `docker compose down`.
 * Never passes `-v` or `--volumes` to protect persistent data.
 * @param {{
 *   dryRun?: boolean,
 *   executor?: Function,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: (line: string) => void,
 * }} [opts]
 */
export async function runDown(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const executor = opts.executor ?? defaultExecutor;
  const args = ["compose", "down"];

  const result = await runStep({
    name: "compose-down",
    cmd: "docker",
    args,
    dryRun,
    executor,
    cwd: opts.cwd,
    env: opts.env,
    logger: opts.logger,
  });

  return {
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    ...(result.exitCode !== 0 ? { failedStep: result.name } : {}),
    steps: [result],
    commands: [result.command],
    dryRun,
  };
}

/**
 * Normalize health probe target specifications.
 * @param {Array<string | { name?: string, url: string }> | undefined} rawTargets
 * @param {boolean} checkHealth
 * @returns {Array<{ name: string, url: string }>}
 */
function resolveHealthTargets(rawTargets, checkHealth) {
  if (Array.isArray(rawTargets)) {
    return rawTargets.map((entry) => {
      if (typeof entry === "string") {
        return { name: entry, url: entry };
      }
      return { name: entry.name ?? entry.url, url: entry.url };
    });
  }
  if (checkHealth) {
    return DEFAULT_HEALTH_URLS.map((item) => ({ name: item.name, url: item.url }));
  }
  return [];
}

/**
 * Query `docker compose ps` and optionally probe sidecar `/health` endpoints.
 * @param {{
 *   dryRun?: boolean,
 *   checkHealth?: boolean,
 *   healthUrls?: Array<string | { name?: string, url: string }>,
 *   healthTimeoutMs?: number,
 *   fetchImpl?: typeof globalThis.fetch,
 *   executor?: Function,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: (line: string) => void,
 * }} [opts]
 */
export async function runOpsStatus(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const executor = opts.executor ?? defaultExecutor;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    typeof opts.healthTimeoutMs === "number" && opts.healthTimeoutMs > 0
      ? opts.healthTimeoutMs
      : 5000;

  const psResult = await runStep({
    name: "compose-ps",
    cmd: "docker",
    args: ["compose", "ps"],
    dryRun,
    executor,
    cwd: opts.cwd,
    env: opts.env,
    logger: opts.logger,
  });

  if (psResult.exitCode !== 0) {
    return {
      ok: false,
      exitCode: psResult.exitCode,
      failedStep: psResult.name,
      steps: [psResult],
      commands: [psResult.command],
      psOutput: psResult.stdout,
      health: [],
      dryRun,
    };
  }

  const targets = resolveHealthTargets(opts.healthUrls, Boolean(opts.checkHealth));
  const useExecProbe = !Array.isArray(opts.healthUrls) && Boolean(opts.checkHealth) && !opts.fetchImpl;
  const health = [];

  for (const target of targets) {
    if (dryRun) {
      health.push({
        name: target.name,
        url: target.url,
        ok: true,
        status: null,
        skipped: true,
      });
      continue;
    }

    if (useExecProbe) {
      const probeExpr = `fetch('${target.url}').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`;
      const probeRes = await runStep({
        name: `health-${target.name}`,
        cmd: "docker",
        args: ["compose", "exec", "-T", target.name, "node", "-e", probeExpr],
        dryRun: false,
        executor,
        cwd: opts.cwd,
        env: opts.env,
        logger: opts.logger,
      });
      health.push({
        name: target.name,
        url: target.url,
        ok: probeRes.exitCode === 0,
        status: probeRes.exitCode === 0 ? 200 : null,
        ...(probeRes.exitCode !== 0 && probeRes.stderr ? { error: probeRes.stderr.trim() } : {}),
        skipped: false,
      });
      continue;
    }

    try {
      const response = await fetchImpl(target.url, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      health.push({
        name: target.name,
        url: target.url,
        ok: response.ok,
        status: response.status,
        skipped: false,
      });
    } catch (error) {
      health.push({
        name: target.name,
        url: target.url,
        ok: false,
        status: null,
        error: error instanceof Error ? error.message : String(error),
        skipped: false,
      });
    }
  }

  const allHealthOk = health.every((item) => item.ok);

  return {
    ok: allHealthOk,
    exitCode: allHealthOk ? 0 : 1,
    ...(allHealthOk ? {} : { failedStep: "health-probe" }),
    steps: [psResult],
    commands: [psResult.command],
    psOutput: psResult.stdout,
    health,
    dryRun,
  };
}
