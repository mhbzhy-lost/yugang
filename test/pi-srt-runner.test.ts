import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSrtConfig,
  parsePiJsonStream,
  runPiUnderSrt,
} from "../src/pi-worker-bridge/srt-runner.ts";
import { readOwnChatlogSlice } from "../src/pi-worker-bridge/chatlog-slice.ts";
import { localDay } from "../src/records/usage.ts";
import { startPiWorkerSidecarServer } from "../src/pi-worker-bridge/sidecar-server.ts";

function writeExecScript(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

describe("srt-runner and sidecar-server", () => {
  it("buildSrtConfig scopes reads/writes strictly and includes required srt v0.0.84 arrays", () => {
    const cfg = buildSrtConfig({
      chatDirPath: "/sandboxes/qq_group_123",
      jobHomeDir: "/tmp/job-1",
      bridgeHostPort: "fish.internal:9351",
    });
    assert.deepEqual(cfg.network.allowedDomains, ["fish.internal:9351"]);
    assert.deepEqual(cfg.network.deniedDomains, []);
    assert.deepEqual(cfg.filesystem.denyRead, ["/sandboxes"]);
    assert.deepEqual(cfg.filesystem.allowRead, ["/sandboxes/qq_group_123", "/tmp/job-1"]);
    assert.deepEqual(cfg.filesystem.allowWrite, ["/sandboxes/qq_group_123", "/tmp/job-1"]);
    assert.deepEqual(cfg.filesystem.denyWrite, []);
    assert.equal(cfg.enableWeakerNestedSandbox, false);
  });

  it("fails closed when srtBin is missing and never spawns piBin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-srt-missing-"));
    try {
      const sentinel = join(dir, "pi-ran");
      const piStub = writeExecScript(dir, "pi-stub", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "yes");`);
      const res = await runPiUnderSrt(
        {
          jobId: "job-no-srt",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "hello",
          bridgeUrl: "http://127.0.0.1:9999",
          bridgeHostPort: "127.0.0.1:9999",
          bridgeToken: "secret-tok",
          skills: [],
        },
        {
          sandboxesRoot: join(dir, "sb"),
          skillsRoot: dir,
          srtBin: join(dir, "does-not-exist-srt"),
          piBin: piStub,
          tmpBaseDir: dir,
        },
      );
      assert.equal(res.status, "failed");
      assert.equal(res.error, "srt_unavailable");
      assert.throws(() => readFileSync(sentinel), /ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes prompt via stdin (not argv), keeps token out of env, and parses message_end/agent_settled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-srt-stub-"));
    try {
      const recordPath = join(dir, "captured.json");
      const srtStub = writeExecScript(
        dir,
        "srt-stub",
        `
const fs = require("node:fs");
const args = process.argv.slice(2);
const dashDash = args.indexOf("--");
const piArgs = args.slice(dashDash + 1);
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  const cfgRaw = fs.readFileSync(process.env.YUGANG_BRIDGE_CONFIG_FILE, "utf8");
  fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
    piArgs,
    stdin,
    hasTokenInEnv: Boolean(process.env.YUGANG_BRIDGE_TOKEN),
    nodeOptions: process.env.NODE_OPTIONS,
    cfg: JSON.parse(cfgRaw),
  }));
  process.stdout.write(JSON.stringify({ type: "message_end", willRetry: true, message: { role: "assistant", content: [{ type: "text", text: "ignore-retry" }] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "最终答复" }] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
});
`,
      );

      const res = await runPiUnderSrt(
        {
          jobId: "job-ok-1",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "SECRET_PROMPT_VIA_STDIN",
          bridgeUrl: "http://fish.internal:9351",
          bridgeHostPort: "fish.internal:9351",
          bridgeToken: "tok-super-secret",
          skills: ["web-research"],
        },
        {
          sandboxesRoot: join(dir, "sb"),
          skillsRoot: dir,
          srtBin: srtStub,
          piBin: "pi",
          tmpBaseDir: dir,
        },
      );
      assert.equal(res.status, "ok");
      assert.equal(res.summary, "最终答复");
      assert.equal(res.rawText, "最终答复");
      assert.equal(res.steps, 1);

      const captured = JSON.parse(readFileSync(recordPath, "utf8")) as {
        piArgs: string[];
        stdin: string;
        hasTokenInEnv: boolean;
        nodeOptions: string;
        cfg: { bridgeToken: string };
      };
      assert.equal(captured.stdin, "SECRET_PROMPT_VIA_STDIN");
      assert.equal(captured.piArgs.join(" ").includes("SECRET_PROMPT_VIA_STDIN"), false);
      assert.equal(captured.hasTokenInEnv, false);
      assert.equal(captured.nodeOptions, "--use-env-proxy");
      assert.equal(captured.cfg.bridgeToken, "tok-super-secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parsePiJsonStream captures error stopReason when no final text exists", () => {
    const out = parsePiJsonStream(
      JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "boom" } }),
    );
    assert.equal(out.rawText, "");
    assert.equal(out.error, "boom");
    assert.equal(out.steps, 1);
  });

  it("sidecar streams NDJSON heartbeats and cancels child process group via POST /cancel/:jobId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-cancel-"));
    const pidFile = join(dir, "child.pid");
    const srtStub = writeExecScript(
      dir,
      "srt-sleep",
      `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );

    const server = await startPiWorkerSidecarServer({
      host: "127.0.0.1",
      port: 0,
      token: "sidecar-tok",
      sandboxesRoot: join(dir, "sb"),
      skillsRoot: dir,
      srtBin: srtStub,
      heartbeatIntervalMs: 50,
    });
    try {
      const execPromise = fetch(`${server.baseUrl}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sidecar-tok" },
        body: JSON.stringify({
          jobId: "job-cancel-1",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "sleep forever",
          bridgeUrl: "http://fish.internal:9351",
          bridgeHostPort: "fish.internal:9351",
          bridgeToken: "tok",
          skills: [],
        }),
      });

      const res = await execPromise;
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buffer = "";
      let cancelled = false;
      const events: Array<{ type: string; data?: { status?: string; error?: string } }> = [];

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const ev = JSON.parse(line) as { type: string; data?: { status?: string; error?: string } };
          events.push(ev);
          if (ev.type === "heartbeat" && !cancelled) {
            cancelled = true;
            // wait until stub writes pidFile (up to 2s), then cancel
            const deadline = Date.now() + 2000;
            while (!existsSync(pidFile) && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 20));
            }
            assert.equal(existsSync(pidFile), true, "child pidFile should exist before cancel");
            const cRes = await fetch(`${server.baseUrl}/cancel/job-cancel-1`, {
              method: "POST",
              headers: { authorization: "Bearer sidecar-tok" },
            });
            assert.equal(cRes.status, 200);
          }
        }
      }

      assert.ok(events.some((e) => e.type === "heartbeat"));
      const finalEv = events.find((e) => e.type === "result");
      assert.ok(finalEv);
      assert.equal(finalEv.data?.status, "aborted");
      assert.equal(finalEv.data?.error, "aborted");

      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(childPid > 0);
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "child PID must be terminated after cancel");
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates jobHomeDir under jobsBaseDir, mounts read-only chatlog/recent.jsonl, rejects skill traversal, and strips reserved envOverrides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-srt-sec-"));
    try {
      const cfg = buildSrtConfig({
        chatDirPath: "/sandboxes/qq_group_123",
        jobHomeDir: "/tmp/pi-jobs/job-1",
        jobsBaseDir: "/tmp/pi-jobs",
        bridgeHostPort: "fish.internal:9351",
        allowWriteDirs: ["/sandboxes/qq_group_123", "/tmp/pi-jobs/job-1/work", "/tmp/pi-jobs/job-1/.pi"],
      });
      assert.deepEqual(cfg.filesystem.denyRead, ["/sandboxes", "/tmp/pi-jobs"]);
      assert.deepEqual(cfg.filesystem.allowWrite, [
        "/sandboxes/qq_group_123",
        "/tmp/pi-jobs/job-1/work",
        "/tmp/pi-jobs/job-1/.pi",
      ]);

      // Reject ../ traversal in extensionPath / skills
      const srtStub = writeExecScript(
        dir,
        "srt-inspect",
        `
const fs = require("node:fs");
const home = process.env.HOME;
const chatlogPath = home + "/chatlog/recent.jsonl";
const chatlogMode = fs.existsSync(chatlogPath) ? (fs.statSync(chatlogPath).mode & 0o777).toString(8) : "missing";
const chatlogDirMode = fs.existsSync(home + "/chatlog") ? (fs.statSync(home + "/chatlog").mode & 0o777).toString(8) : "missing";
const chatlogContent = fs.existsSync(chatlogPath) ? fs.readFileSync(chatlogPath, "utf8") : "";
const srtCfg = JSON.parse(fs.readFileSync(home + "/srt.json", "utf8"));
const hasPiAgentDir = fs.existsSync(home + "/.pi/agent");
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        home,
        hasPiAgentDir,
        chatlogMode,
        chatlogDirMode,
        chatlogContent,
        denyRead: srtCfg.filesystem.denyRead,
        allowRead: srtCfg.filesystem.allowRead,
        allowWrite: srtCfg.filesystem.allowWrite,
        nodeOptions: process.env.NODE_OPTIONS,
        safeCustom: process.env.SAFE_CUSTOM,
      }),
    }],
  },
}) + "\\n");
`,
      );

      const badExt = await runPiUnderSrt(
        {
          jobId: "job-bad-ext",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "hi",
          bridgeUrl: "http://fish.internal:9351",
          bridgeHostPort: "fish.internal:9351",
          bridgeToken: "tok",
          skills: [],
          extensionPath: "../outside.ts",
        },
        {
          sandboxesRoot: join(dir, "sb"),
          skillsRoot: join(dir, "skills"),
          srtBin: srtStub,
          tmpBaseDir: dir,
        },
      );
      assert.equal(badExt.status, "failed");
      assert.equal(badExt.error, "invalid_skill_path");

      const okRes = await runPiUnderSrt(
        {
          jobId: "job-good-1",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "check",
          bridgeUrl: "http://fish.internal:9351",
          bridgeHostPort: "fish.internal:9351",
          bridgeToken: "tok",
          skills: [],
          chatlogRecent: '{"chat":"qq:group:1","text":"hi"}\n',
          envOverrides: {
            HOME: "/evil/home",
            NODE_OPTIONS: "--require /evil.js",
            YUGANG_BRIDGE_CONFIG_FILE: "/evil/cfg.json",
            HTTP_PROXY: "http://evil:8080",
            SAFE_CUSTOM: "kept",
          },
        },
        {
          sandboxesRoot: join(dir, "sb"),
          skillsRoot: join(dir, "skills"),
          srtBin: srtStub,
          tmpBaseDir: dir,
        },
      );
      assert.equal(okRes.status, "ok");
      const info = JSON.parse(okRes.rawText) as {
        home: string;
        hasPiAgentDir: boolean;
        chatlogMode: string;
        chatlogDirMode: string;
        chatlogContent: string;
        denyRead: string[];
        allowRead: string[];
        allowWrite: string[];
        nodeOptions: string;
        safeCustom: string;
      };
      assert.ok(info.home.includes("/pi-jobs/pi-job-job-good-1-"));
      assert.equal(info.hasPiAgentDir, true);
      assert.equal(info.chatlogMode, "400");
      assert.equal(info.chatlogDirMode, "500");
      assert.equal(info.chatlogContent, '{"chat":"qq:group:1","text":"hi"}\n');
      assert.ok(info.denyRead.includes(join(dir, "pi-jobs")));
      // allowRead must NOT include ancestor jobHomeDir (which would ro-bind over .pi and work in srt bwrap)
      assert.equal(info.allowRead.includes(info.home), false);
      assert.equal(info.allowRead.includes(join(info.home, "bridge-config.json")), true);
      assert.equal(info.allowRead.includes(join(info.home, "chatlog")), true);
      assert.equal(info.allowWrite.some((p) => p === info.home), false);
      assert.equal(info.nodeOptions, "--use-env-proxy");
      assert.equal(info.safeCustom, "kept");
      // Job home directory must be cleaned up cleanly even with 0500 chatlog subdir
      assert.equal(existsSync(info.home), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles immediate child exit (stdin EPIPE) without crashing and returns 400 for malformed /cancel/%ZZ", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-srt-epipe-"));
    try {
      const srtFastExit = writeExecScript(dir, "srt-exit", "process.exit(2);");
      const res = await runPiUnderSrt(
        {
          jobId: "job-fast-exit",
          chatKey: "qq:group:1",
          chatDir: "qq_group_1",
          task: "x".repeat(64 * 1024),
          bridgeUrl: "http://fish.internal:9351",
          bridgeHostPort: "fish.internal:9351",
          bridgeToken: "tok",
          skills: [],
        },
        {
          sandboxesRoot: join(dir, "sb"),
          skillsRoot: dir,
          srtBin: srtFastExit,
          tmpBaseDir: dir,
        },
      );
      assert.equal(res.status, "failed");

      const server = await startPiWorkerSidecarServer({
        host: "127.0.0.1",
        port: 0,
        token: "sidecar-tok",
        sandboxesRoot: join(dir, "sb"),
        skillsRoot: dir,
        srtBin: srtFastExit,
      });
      try {
        const badRes = await fetch(`${server.baseUrl}/cancel/%ZZ`, {
          method: "POST",
          headers: { authorization: "Bearer sidecar-tok" },
        });
        assert.equal(badRes.status, 400);
        const health = await fetch(`${server.baseUrl}/health`);
        assert.equal(health.status, 200);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readOwnChatlogSlice isolates by exact chatKey and caps lines/bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-chatlog-slice-"));
    try {
      const now = Date.now();
      const today = localDay(now);
      const dayDir = join(dir, today);
      writeFileSync(join(dir, ".keep"), "");
      mkdirSync(dayDir, { recursive: true });
      const lines = [
        JSON.stringify({ chat: "qq:group:1", from: "A", text: "mine-1" }),
        JSON.stringify({ chat: "qq:group:1_other", from: "B", text: "other-group" }),
        JSON.stringify({ chat: "qq:private:999", from: "C", text: "other-private" }),
        JSON.stringify({ chat: "qq:group:1", from: "A", text: "mine-2" }),
      ];
      writeFileSync(join(dayDir, "qq_group_1.jsonl"), `${lines.join("\n")}\n`);
      const slice = readOwnChatlogSlice(dir, "qq:group:1", { now, maxLines: 10 });
      assert.ok(slice);
      assert.ok(slice.includes("mine-1"));
      assert.ok(slice.includes("mine-2"));
      assert.equal(slice.includes("other-group"), false);
      assert.equal(slice.includes("other-private"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
