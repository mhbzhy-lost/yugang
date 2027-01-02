import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { allocatePortBlocks } from "../scripts/itbed/port-pool.ts";
import { detectReplayAnomalies, parseReplayArgs } from "../scripts/itbed/chatlog-replay.ts";

function occupyPort(port: number): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve(
        () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      );
    });
  });
}

describe("port-pool", () => {
  it("allocates disjoint port blocks in [14400, 30000] skipping exclude set and occupied ports", async () => {
    const release = await occupyPort(14403);
    try {
      const blocks = await allocatePortBlocks(4, {
        stride: 10,
        startPort: 14400,
        endPort: 30000,
        exclude: new Set([14410]),
      });
      assert.equal(blocks.length, 4);
      for (const base of blocks) {
        assert.ok(base >= 14400 && base + 10 <= 30000, `base out of range: ${base}`);
        assert.notEqual(base, 14400, "should skip block containing occupied port 14403");
        assert.notEqual(base, 14410, "should skip excluded block 14410");
      }
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          assert.ok(Math.abs(blocks[i]! - blocks[j]!) >= 10, `blocks overlap: ${blocks[i]} vs ${blocks[j]}`);
        }
      }
    } finally {
      await release();
    }
  });
});

describe("chatlog-replay flags and anomaly sentinel", () => {
  it("parseReplayArgs accepts --thinking, --port-base, --sandbox-dir, --progress-file", () => {
    const parsed = parseReplayArgs([
      "--input",
      "foo.jsonl",
      "--persona",
      "爱莉希雅",
      "--thinking",
      "max",
      "--port-base",
      "15000",
      "--sandbox-dir",
      "/tmp/sb-test",
      "--progress-file",
      "/tmp/prog.json",
    ]);
    assert.equal(parsed.thinking, "max");
    assert.equal(parsed.portBase, 15000);
    assert.equal(parsed.sandboxDir, "/tmp/sb-test");
    assert.equal(parsed.progressFile, "/tmp/prog.json");
  });

  it("parseReplayArgs rejects invalid --port-base and --thinking", () => {
    assert.throws(() => parseReplayArgs(["--input", "a.jsonl", "--persona", "p", "--port-base", "80"]));
    assert.throws(() => parseReplayArgs(["--input", "a.jsonl", "--persona", "p", "--thinking", "bogus"]));
  });

  it("detectReplayAnomalies flags turn_limit, duplicate rejections, high multiMsgRate, low IQR, and returns [] on healthy input", () => {
    const healthy = detectReplayAnomalies({
      beats: [{ status: "done", statusLabel: "主鱼完成" }],
      styleMetrics: { multiMsgRate: 0.3, iqrRatio: 0.5 },
      fishLog: "[鱼缸] pacing: ok",
    });
    assert.deepEqual(healthy, []);

    const bad = detectReplayAnomalies({
      beats: [{ status: "error", statusLabel: "轮失败", error: "hit turn_limit" }],
      styleMetrics: { multiMsgRate: 0.85, iqrRatio: 0.12 },
      fishLog: [
        "[鱼缸] reject duplicate message 1",
        "[鱼缸] reject duplicate message 2",
        "[鱼缸] router hint: 画面里是一只白猫在沙发上",
      ].join("\n"),
    });
    const codes = bad.map((a) => a.code);
    assert.ok(codes.includes("turn_limit"), `expected turn_limit in ${codes.join(",")}`);
    assert.ok(codes.includes("duplicate_reject"), `expected duplicate_reject in ${codes.join(",")}`);
    assert.ok(codes.includes("high_multi_msg_rate"), `expected high_multi_msg_rate in ${codes.join(",")}`);
    assert.ok(codes.includes("low_iqr_ratio"), `expected low_iqr_ratio in ${codes.join(",")}`);
  });
});
