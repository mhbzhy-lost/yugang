import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("replay chatlog real-process E2E (faux model)", () => {
  it("runs 2-beat chatlog (03:00 curfew + quoted + +2h gap) through real src/index.ts without leaking persona switch opener", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-chatlog-e2e-"));
    const inputPath = join(dir, "qq_group_659976571.jsonl");
    const reportPath = join(dir, "report.md");

    // 2026-12-24 03:00:00 local time (curfew window!)
    const t0 = new Date(2026, 11, 24, 3, 0, 0).getTime();
    const lines = [
      { at: t0 - 60_000, chat: "qq:group:659976571", from: "1000101", userId: "1000101", nickname: "小明", msgId: "q-prev", text: "之前聊到的那家店", kind: "in" },
      // Gap > 120s so Beat 1 starts at 03:00
      { at: t0 + 300_000, eventAt: t0 + 300_000, chat: "qq:group:659976571", from: "1000102", userId: "1000102", nickname: "小红", msgId: "m-b1-1", quotedMsgId: "q-prev", text: "半夜还在聊宵夜吗", kind: "in" },
      // +2 hours (> 3600s freeSeconds) -> Beat 2 must NOT auto-flush before manual /flush-beat
      { at: t0 + 300_000 + 7_200_000, eventAt: t0 + 300_000 + 7_200_000, chat: "qq:group:659976571", from: "1000103", userId: "1000103", nickname: "阿强", msgId: "m-b2-1", text: "天快亮了有人没", kind: "in" },
    ];
    writeFileSync(inputPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

    try {
      const res = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "scripts/itbed/replay.ts"),
          "chatlog",
          "--input",
          inputPath,
          "--persona",
          "鲸鱼娘",
          "--group",
          "659976571",
          "--model",
          "faux",
          "--config-patch",
          JSON.stringify({ engage: { timedChance: 1 } }),
          "--warmup",
          "1",
          "--beats",
          "2",
          "--out",
          reportPath,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 120_000,
        },
      );
      assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      const report = readFileSync(reportPath, "utf8");
      assert.match(report, /滑窗模式：连续 3 条（预热 1 条已读 \+ 2 拍滑动推进，步长 90s）/);
      assert.match(report, /提取 2 拍，回放 2 拍/);
      assert.match(report, /03:05:00/);
      assert.match(report, /05:05:00/);
      assert.match(report, /工具调用统计/);
      assert.match(report, /submit_situation_brief：/);
      assert.doesNotMatch(report, /切换人格|已切换到/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
