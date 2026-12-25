import { describe, expect, it } from "vitest";
import { parseArgs, runCli } from "../scripts/ops/cli.mjs";
import {
  DEFAULT_HEALTH_URLS,
  runDeploy,
  runDown,
  runOpsStatus,
  runUp,
} from "../scripts/ops/runner.mjs";

interface RecordedCall {
  cmd: string;
  args: string[];
  command: string;
}

interface MockExecutorResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

function createMockExecutor(
  handler?: (call: RecordedCall) => MockExecutorResult | Promise<MockExecutorResult>,
) {
  const calls: RecordedCall[] = [];
  const executor = async (cmd: string, args: string[]) => {
    const call: RecordedCall = { cmd, args: [...args], command: [cmd, ...args].join(" ") };
    calls.push(call);
    if (handler) {
      return handler(call);
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, executor };
}

describe("scripts/ops/runner.mjs", () => {
  it("runs deploy in strict order with git clean check, -t 16 stop, container compact:all", async () => {
    const mock = createMockExecutor();
    const res = await runDeploy({ executor: mock.executor });

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.dryRun).toBe(false);
    expect(mock.calls.map((c) => c.command)).toEqual([
      "git status --porcelain",
      "docker compose stop -t 16 fish",
      "git pull --ff-only",
      "docker compose run --rm fish npm run compact:all",
      "docker compose up -d --build",
    ]);

    const stopIdx = mock.calls.findIndex((c) => c.command === "docker compose stop -t 16 fish");
    const compactIdx = mock.calls.findIndex(
      (c) => c.command === "docker compose run --rm fish npm run compact:all",
    );
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(compactIdx).toBeGreaterThan(stopIdx);
  });

  it("supports skipPull and skipCompact while preserving stop fish before compose up", async () => {
    const mock = createMockExecutor();
    const res = await runDeploy({
      executor: mock.executor,
      skipPull: true,
      skipCompact: true,
    });

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(mock.calls.map((c) => c.command)).toEqual([
      "docker compose stop -t 16 fish",
      "docker compose up -d --build",
    ]);
  });

  it("short-circuits deploy immediately on failure and returns recoveryHint when stopped", async () => {
    const mock = createMockExecutor((call) => {
      if (call.command === "git pull --ff-only") {
        return { exitCode: 128, stderr: "not possible to fast-forward" };
      }
      return { exitCode: 0 };
    });

    const res = await runDeploy({ executor: mock.executor });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(128);
    expect(res.failedStep).toBe("git-pull");
    expect(res.recoveryHint).toContain("docker compose up -d");
    expect(mock.calls.map((c) => c.command)).toEqual([
      "git status --porcelain",
      "docker compose stop -t 16 fish",
      "git pull --ff-only",
    ]);
  });

  it("aborts deploy before stop fish when working tree is dirty", async () => {
    const mock = createMockExecutor((call) => {
      if (call.command === "git status --porcelain") {
        return { exitCode: 0, stdout: " M src/app/prod_scheduler.ts\n" };
      }
      return { exitCode: 0 };
    });

    const res = await runDeploy({ executor: mock.executor });
    expect(res.ok).toBe(false);
    expect(res.failedStep).toBe("git-clean-check");
    expect(mock.calls.map((c) => c.command)).toEqual(["git status --porcelain"]);
  });

  it("aborts deploy before compose up when compact:all fails", async () => {
    const mock = createMockExecutor((call) => {
      if (call.command === "docker compose run --rm fish npm run compact:all") {
        return { exitCode: 2, stderr: "compact failed" };
      }
      return { exitCode: 0 };
    });

    const res = await runDeploy({ executor: mock.executor });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.failedStep).toBe("compact-all");
    expect(mock.calls.map((c) => c.command)).toEqual([
      "git status --porcelain",
      "docker compose stop -t 16 fish",
      "git pull --ff-only",
      "docker compose run --rm fish npm run compact:all",
    ]);
  });

  it("records deploy steps without executing commands in dryRun mode", async () => {
    const mock = createMockExecutor();
    const logs: string[] = [];
    const res = await runDeploy({
      executor: mock.executor,
      dryRun: true,
      logger: (line) => logs.push(line),
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(res.commands).toEqual([
      "git status --porcelain",
      "docker compose stop -t 16 fish",
      "git pull --ff-only",
      "docker compose run --rm fish npm run compact:all",
      "docker compose up -d --build",
    ]);
    expect(logs.every((line) => line.startsWith("[dry-run] "))).toBe(true);
  });

  it("runs up without and with --build flag", async () => {
    const mock1 = createMockExecutor();
    const res1 = await runUp({ executor: mock1.executor });
    expect(res1.ok).toBe(true);
    expect(res1.exitCode).toBe(0);
    expect(mock1.calls.map((c) => c.command)).toEqual(["docker compose up -d"]);

    const mock2 = createMockExecutor();
    const res2 = await runUp({ executor: mock2.executor, build: true });
    expect(res2.ok).toBe(true);
    expect(res2.exitCode).toBe(0);
    expect(mock2.calls.map((c) => c.command)).toEqual(["docker compose up -d --build"]);
  });

  it("runs down strictly without -v or --volumes", async () => {
    const mock = createMockExecutor();
    const res = await runDown({ executor: mock.executor });

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.command).toBe("docker compose down");
    expect(mock.calls[0]?.args).not.toContain("-v");
    expect(mock.calls[0]?.args).not.toContain("--volumes");
  });

  it("propagates non-zero exit code when up or down fails", async () => {
    const mockUp = createMockExecutor(() => ({ exitCode: 1 }));
    const resUp = await runUp({ executor: mockUp.executor });
    expect(resUp.ok).toBe(false);
    expect(resUp.exitCode).toBe(1);

    const mockDown = createMockExecutor(() => ({ exitCode: 1 }));
    const resDown = await runDown({ executor: mockDown.executor });
    expect(resDown.ok).toBe(false);
    expect(resDown.exitCode).toBe(1);
  });

  it("runs ops status and probes sidecar health endpoints", async () => {
    const mock = createMockExecutor(() => ({
      exitCode: 0,
      stdout: "NAME\tSTATUS\nyugang-fish\tUp\n",
    }));
    const probedUrls: string[] = [];
    const fetchMock = (async (url: string | URL | Request) => {
      probedUrls.push(String(url));
      return { ok: true, status: 200 } as Response;
    }) as typeof globalThis.fetch;

    const res = await runOpsStatus({
      executor: mock.executor,
      checkHealth: true,
      fetchImpl: fetchMock,
    });

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(mock.calls.map((c) => c.command)).toEqual(["docker compose ps"]);
    expect(probedUrls).toEqual(DEFAULT_HEALTH_URLS.map((t) => t.url));
    expect(res.health).toHaveLength(DEFAULT_HEALTH_URLS.length);
    expect(res.health.every((h) => h.ok && h.status === 200)).toBe(true);
  });

  it("returns exitCode 1 when a sidecar health probe fails", async () => {
    const mock = createMockExecutor(() => ({ exitCode: 0, stdout: "" }));
    const fetchMock = (async (url: string | URL | Request) => {
      if (String(url).includes("9340")) {
        throw new Error("connection refused");
      }
      return { ok: true, status: 200 } as Response;
    }) as typeof globalThis.fetch;

    const res = await runOpsStatus({
      executor: mock.executor,
      healthUrls: [
        { name: "sandbox", url: "http://127.0.0.1:8090/health" },
        { name: "renderer", url: "http://127.0.0.1:9340/health" },
      ],
      fetchImpl: fetchMock,
    });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.failedStep).toBe("health-probe");
    expect(res.health[1]?.ok).toBe(false);
    expect(res.health[1]?.error).toBe("connection refused");
  });
});

describe("scripts/ops/cli.mjs", () => {
  it("parses supported commands and flags", () => {
    expect(parseArgs(["deploy", "--dry-run", "--skip-pull", "--skip-compact"])).toEqual({
      ok: true,
      command: "deploy",
      flags: {
        dryRun: true,
        skipPull: true,
        skipCompact: true,
        build: false,
        checkHealth: false,
        help: false,
      },
    });
    expect(parseArgs(["up", "--build"]).ok).toBe(true);
    expect(parseArgs(["down"]).ok).toBe(true);
    expect(parseArgs(["ops", "--check-health"]).ok).toBe(true);
    expect(parseArgs(["unknown"]).ok).toBe(false);
    expect(parseArgs(["down", "-v"]).ok).toBe(false);
  });

  it("dispatches CLI commands and rejects invalid args with exit code 2", async () => {
    const mock = createMockExecutor();
    const out: string[] = [];
    const err: string[] = [];

    const code1 = await runCli(["deploy", "--dry-run"], {
      executor: mock.executor,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code1).toBe(0);
    expect(mock.calls).toHaveLength(0);
    expect(out.some((l) => l.includes("docker compose stop -t 16 fish"))).toBe(true);

    const code2 = await runCli(["down", "-v"], {
      executor: mock.executor,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code2).toBe(2);
    expect(err.some((l) => l.includes("Unknown flag: -v"))).toBe(true);

    const code3 = await runCli(["down"], {
      executor: mock.executor,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code3).toBe(0);
    expect(mock.calls.map((c) => c.command)).toEqual(["docker compose down"]);
  });
});
