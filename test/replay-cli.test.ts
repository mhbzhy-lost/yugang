import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { resolveReplayTarget, runReplayOrchestratorCli } from "../scripts/itbed/replay-cli.ts";

const execFileAsync = promisify(execFile);

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "yugang-replay-cli-home-"));
}

describe("replay-cli preflight and target auto-selection", () => {
  it("rejects unknown persona, duplicate persona, /etc/passwd, invalid thinking, invalid model, and traversal jobId without creating job dirs", async () => {
    const home = makeTempHome();
    const prev = process.env.YUGANG_HOME;
    process.env.YUGANG_HOME = home;
    try {
      const cases: Array<[ Parameters<typeof runReplayOrchestratorCli>[0], string[] ]> = [
        ["run", ["--data", "adult", "--persona", "不存在的人格XYZ", "--model", "faux"]],
        ["run", ["--data", "adult", "--persona", "爱莉希雅,爱莉希雅", "--model", "faux"]],
        ["run", ["--data", "/etc/passwd", "--persona", "爱莉希雅", "--model", "faux"]],
        ["run", ["--data", "adult", "--persona", "爱莉希雅", "--model", "faux", "--thinking", "turbo"]],
        ["run", ["--data", "adult", "--persona", "爱莉希雅", "--model", "bad-model-no-slash"]],
        ["run", ["--data", "feature-suite", "--persona", "爱莉希雅", "--model", "faux", "--warmup", "10", "--window", "10"]],
        ["run", ["--data", "adult", "--persona", "爱莉希雅", "--model", "faux", "--mock-tools", "say_words", "--real-tools", "say_words"]],
        ["status", ["../evil"]],
        ["report", ["../evil"]],
        ["cancel", ["../evil"]],
        ["wait", ["../evil"]],
      ];
      for (const [sub, args] of cases) {
        const code = await runReplayOrchestratorCli(sub, args);
        assert.equal(code, 1, `expected exit 1 for ${sub} ${args.join(" ")}`);
      }
      const jobsDir = join(home, "replay-jobs");
      assert.equal(existsSync(jobsDir) ? readdirSync(jobsDir).length : 0, 0, "must not create any job dirs on preflight failure");
    } finally {
      if (prev === undefined) delete process.env.YUGANG_HOME;
      else process.env.YUGANG_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("auto target checks BOTH local models.json and auth.json, falling back to macmini when missing or group:*", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-target-"));
    try {
      const modelsPath = join(dir, "models.json");
      const authPath = join(dir, "auth.json");
      writeFileSync(
        modelsPath,
        JSON.stringify({
          models: { main: { provider: "alpha", model: "m1" } },
          providers: { alpha: { models: [{ id: "m1" }] } },
        }),
      );
      // Missing auth.json → macmini
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "preset",
          model: "alpha/m1",
          modelsPath,
          authPath,
        }),
        "macmini",
      );
      // Present auth.json + matching model → local
      writeFileSync(authPath, JSON.stringify({ alpha: { type: "api_key", key: "k" } }));
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "preset",
          model: "alpha/m1",
          modelsPath,
          authPath,
        }),
        "local",
      );
      // Present auth.json but missing target provider key → macmini
      writeFileSync(authPath, JSON.stringify({ other: { type: "api_key", key: "k" } }));
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "preset",
          model: "alpha/m1",
          modelsPath,
          authPath,
        }),
        "macmini",
      );
      // Missing model ref → macmini
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "preset",
          model: "beta/m99",
          modelsPath,
          authPath,
        }),
        "macmini",
      );
      // group:* → macmini
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "group",
          model: "alpha/m1",
          modelsPath,
          authPath,
        }),
        "macmini",
      );
      // faux → local even without files
      assert.equal(
        resolveReplayTarget({
          requested: "auto",
          datasetKind: "preset",
          model: "faux",
          modelsPath: join(dir, "none.json"),
          authPath: join(dir, "none-auth.json"),
        }),
        "local",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("replay-cli backwards compatibility and async E2E", () => {
  it("replay.ts --help preserves legacy chatlog/scenario/--all/--self-test and lists new subcommands", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["scripts/itbed/replay.ts", "--help"]);
    assert.ok(stdout.includes("chatlog"));
    assert.ok(stdout.includes("scenario"));
    assert.ok(stdout.includes("--all"));
    assert.ok(stdout.includes("--self-test"));
    assert.ok(stdout.includes("run"));
    assert.ok(stdout.includes("status"));
    assert.ok(stdout.includes("datasets"));
  });

  it("default async E2E: run -> wait -> status -> report -> list with faux model", async () => {
    const home = makeTempHome();
    const env = { ...process.env, YUGANG_HOME: home };
    try {
      const runOut = await execFileAsync(
        process.execPath,
        [
          "scripts/itbed/replay.ts",
          "run",
          "--model",
          "faux",
          "--persona",
          "爱莉希雅,gemini",
          "--data",
          "feature-suite",
          "--beats",
          "1",
          "--warmup",
          "0",
          "--concurrency",
          "2",
          "--target",
          "local",
        ],
        { env },
      );
      const match = /jobId[：:]\s*([A-Za-z0-9._-]+)/.exec(runOut.stdout);
      assert.ok(match, `expected jobId in run stdout:\n${runOut.stdout}`);
      const jobId = match[1]!;

      const waitOut = await execFileAsync(
        process.execPath,
        ["scripts/itbed/replay.ts", "wait", jobId, "--timeout-ms", "120000"],
        { env },
      );
      assert.ok(waitOut.stdout.includes("done"), `expected done in wait output:\n${waitOut.stdout}`);

      const statusOut = await execFileAsync(
        process.execPath,
        ["scripts/itbed/replay.ts", "status", jobId],
        { env },
      );
      assert.ok(statusOut.stdout.includes("爱莉希雅"));
      assert.ok(statusOut.stdout.includes("gemini"));

      const reportOut = await execFileAsync(
        process.execPath,
        ["scripts/itbed/replay.ts", "report", jobId],
        { env },
      );
      assert.ok(reportOut.stdout.includes(jobId));
      assert.ok(reportOut.stdout.includes("爱莉希雅"));
      assert.ok(reportOut.stdout.includes("gemini"));

      const listOut = await execFileAsync(
        process.execPath,
        ["scripts/itbed/replay.ts", "list"],
        { env },
      );
      assert.ok(listOut.stdout.includes(jobId));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
