import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createInitialJobRecord, writeJobRecord } from "../scripts/itbed/job-store.ts";
import {
  buildMacminiContainerArgs,
  cancelRemoteMacminiJob,
  runRemoteMacminiJob,
  type RemoteMacminiDeps,
} from "../scripts/itbed/remote-macmini.ts";

describe("remote-macmini", () => {
  it("buildMacminiContainerArgs uses --entrypoint node, --init, /host-config:ro, and skips --add-host on OrbStack", () => {
    const args = buildMacminiContainerArgs({
      jobId: "job-123",
      workDir: "/tmp/yugang-replay-job-123",
      personaSlug: "p0-abcd1234",
      isOrbStack: true,
      replayArgs: ["--input", "/in/qq_group_174408629.jsonl", "--persona", "爱莉希雅"],
    });
    assert.ok(!args.includes("host"), "must not use --network host");
    assert.ok(!args.includes("bash"), "must not invoke bash -c");
    assert.ok(args.includes("--init"));
    assert.ok(args.includes("--entrypoint"));
    assert.ok(args.includes("node"));
    assert.ok(args.includes("yugang-replay-job-123-p0-abcd1234"));
    assert.ok(args.some((a) => a.endsWith("/config:/host-config:ro")));
    assert.ok(args.some((a) => a.endsWith("/assets:/work/assets:ro")));
    assert.ok(args.some((a) => a.endsWith("/.node_modules-linux:/work/node_modules:ro")));
    assert.ok(args.some((a) => a.endsWith("/var/media:/media:ro")));
    assert.ok(args.includes("YUGANG_ROOT=/work"));
    assert.ok(args.includes("YUGANG_CONTAINER="));
    assert.ok(args.includes("--progress-file"));
    assert.ok(args.includes("/out/progress.json"));
    assert.ok(args.includes("--memes-dir"));
    assert.ok(args.includes("/media/memes"));
    assert.ok(!args.some((a) => a.includes("--add-host")), "OrbStack should skip --add-host");

    const nonOrb = buildMacminiContainerArgs({
      jobId: "job-123",
      workDir: "/tmp/yugang-replay-job-123",
      personaSlug: "p0-abcd1234",
      isOrbStack: false,
      replayArgs: ["--input", "/in/data.jsonl", "--persona", "gemini"],
    });
    assert.ok(nonOrb.includes("--add-host=host.docker.internal:host-gateway"));
  });

  it("runRemoteMacminiJob uses mac put/get, links /host-config/auth.json, pulls report, and always cleans remote", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-macmini-test-"));
    try {
      const rec = createInitialJobRecord({
        jobId: "rm-test-1",
        target: "macmini",
        datasetSpec: "group:174408629@latest:20",
        datasetKind: "group",
        groupId: "174408629",
        groupDay: "latest",
        groupLimit: 20,
        personas: ["爱莉希雅"],
        model: "real",
        concurrency: 1,
        keepSandbox: false,
        keepRemote: false,
      });
      writeJobRecord(dir, rec);

      const calls: string[][] = [];
      const deps: RemoteMacminiDeps = {
        connectScript: "/fake/connect.sh",
        packSourceTarball: async (tarPath) => {
          writeFileSync(tarPath, "fake-tar", "utf8");
        },
        runConnect: async (args) => {
          calls.push([...args]);
          const joined = args.join(" ");
          if (joined.includes("mac get") && args.some((a) => a.endsWith("progress.json"))) {
            const dst = args[args.length - 1]!;
            writeFileSync(
              dst,
              JSON.stringify({
                persona: "爱莉希雅",
                phase: "done",
                completedBeats: 1,
                totalBeats: 1,
                spokeBeats: 1,
                errorBeats: 0,
                updatedAt: Date.now(),
              }),
              "utf8",
            );
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (joined.includes("mac get") && args.some((a) => a.endsWith("report.md"))) {
            const dst = args[args.length - 1]!;
            writeFileSync(dst, "# 风格回放报告：爱莉希雅\n- 逐拍发言：1 / 1 拍（100%）\n", "utf8");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (joined.includes("docker inspect")) {
            return { exitCode: 0, stdout: "false 0\n", stderr: "" };
          }
          if (joined.includes("OrbStack")) {
            return { exitCode: 0, stdout: "true\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      };

      const ac = new AbortController();
      await runRemoteMacminiJob(rec, dir, ac.signal, deps);

      assert.ok(calls.some((c) => c[0] === "mac" && c[1] === "put"), "must use mac put");
      assert.ok(!calls.some((c) => c[0] === "mac" && c[1] === "cp"), "must never use mac cp");
      assert.ok(calls.some((c) => c.join(" ").includes("qq_group_174408629.jsonl")));
      assert.ok(calls.some((c) => c.join(" ").includes("/host-config/auth.json")));
      assert.ok(calls.some((c) => c[0] === "mac" && c[1] === "get" && c.join(" ").includes("report.md")));
      assert.ok(calls.some((c) => c.join(" ").includes("docker rm -f")));
      assert.ok(calls.some((c) => { const s = c.join(" "); return s.includes("rm -rf") && s.includes("/tmp/yugang-replay-rm-test-1"); }));

      const slug = rec.tasks[0]!.slug;
      const reportPath = join(dir, "tasks", slug, "report.md");
      assert.equal(existsSync(reportPath), true);
      assert.ok(readFileSync(reportPath, "utf8").includes("爱莉希雅"));
      assert.equal(rec.tasks[0]!.status, "done");

      // cancel helper also runs docker rm -f + rm -rf
      calls.length = 0;
      await cancelRemoteMacminiJob("rm-test-1", [slug], deps);
      assert.ok(calls.some((c) => c.join(" ").includes("docker rm -f")));
      assert.ok(calls.some((c) => { const s = c.join(" "); return s.includes("rm -rf") && s.includes("/tmp/yugang-replay-rm-test-1"); }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runRemoteMacminiJob retries transient SSH inspect errors without killing container and respects concurrency pool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-macmini-pool-"));
    try {
      const rec = createInitialJobRecord({
        jobId: "rm-pool-1",
        target: "macmini",
        datasetSpec: "adult",
        datasetKind: "preset",
        datasetInputPath: join(dir, "adult.jsonl"),
        personas: ["爱莉希雅", "鲸鱼娘", "gemini"],
        model: "real",
        concurrency: 2,
        keepSandbox: false,
        keepRemote: false,
      });
      writeFileSync(join(dir, "adult.jsonl"), "{}\n", "utf8");
      writeJobRecord(dir, rec);

      const running = new Set<string>();
      let peakRunning = 0;
      const inspectCounts = new Map<string, number>();
      const sawCommands: string[] = [];

      const deps: RemoteMacminiDeps = {
        connectScript: "/fake/connect.sh",
        pollIntervalMs: 1,
        packSourceTarball: async (tarPath) => {
          writeFileSync(tarPath, "fake-tar", "utf8");
        },
        runConnect: async (args) => {
          const joined = args.join(" ");
          sawCommands.push(joined);
          if (joined.includes("mac sh") && !joined.includes("export PATH=")) {
            throw new Error(`missing PATH prefix: ${joined}`);
          }
          if (joined.includes("OrbStack")) return { exitCode: 0, stdout: "true\n", stderr: "" };
          if (joined.includes("echo media=")) return { exitCode: 0, stdout: "media=1\nmemes=1\nchat=0\n", stderr: "" };
          if (joined.includes("docker 'run'") || joined.includes("docker run")) {
            const nameMatch = /yugang-replay-rm-pool-1-(p\d+-[a-z0-9-]+)/.exec(joined);
            if (nameMatch) {
              running.add(nameMatch[1]!);
              peakRunning = Math.max(peakRunning, running.size);
            }
            return { exitCode: 0, stdout: "cid\n", stderr: "" };
          }
          if (joined.includes("docker inspect")) {
            const nameMatch = /yugang-replay-rm-pool-1-(p\d+-[a-z0-9-]+)/.exec(joined);
            const slug = nameMatch?.[1] ?? "unknown";
            const count = (inspectCounts.get(slug) ?? 0) + 1;
            inspectCounts.set(slug, count);
            // Simulate transient SSH failure on first inspect
            if (count === 1) return { exitCode: 255, stdout: "", stderr: "Connection reset" };
            running.delete(slug);
            return { exitCode: 0, stdout: "false 0\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      };

      const ac = new AbortController();
      await runRemoteMacminiJob(rec, dir, ac.signal, deps);

      assert.equal(peakRunning, 2, "must cap concurrent remote containers to record.concurrency");
      assert.ok(rec.tasks.every((t) => t.status === "done"), "transient SSH inspect error must not kill healthy containers");
      assert.ok(sawCommands.some((c) => c.includes("fish.config.json")), "must copy online fish.config.json when present");
      assert.ok(sawCommands.some((c) => c.includes("/host-media:ro")), "must mount host media directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
