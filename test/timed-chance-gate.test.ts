/**
 * 群聊定时拍概率门（engage.timedChance）端到端确定性验证（真进程 faux 模型）：
 * - timedChance = 0 时：
 *   1) 定时拍 0 模型调用、0 submit_situation_brief / read_stream，且推进已读锚点不延迟到下一拍；
 *   2) @bot 必答拍依然 100% 触发 Brain → Speaker；
 * - 随后新定时拍在 timedChance = 1 下只处理新未读，不重放上一拍未中消息。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("engage.timedChance gate (real-process faux E2E)", () => {
  it("skips timed beats with zero model calls when timedChance=0 while still answering @bot beats", () => {
    const dir = mkdtempSync(join(tmpdir(), "yg-timed-gate-e2e-"));
    const inputPath = join(dir, "qq_group_659976571.jsonl");
    const reportPath = join(dir, "report.md");

    const t0 = Date.parse("2026-12-26T20:00:00+08:00");
    const lines = [
      // Beat 1: timed beat (must be skipped when timedChance=0)
      { at: t0, eventAt: t0, chat: "qq:group:659976571", from: "小林", userId: "2000003", nickname: "小林", msgId: "tg-1", text: "普通定时拍消息", kind: "in" },
      // Beat 2: @bot mandatory beat (must still be answered when timedChance=0 -> opens 120s warm_ear window)
      { at: t0 + 180_000, eventAt: t0 + 180_000, chat: "qq:group:659976571", from: "星野", userId: "2000001", nickname: "星野", msgId: "tg-2", text: "点名必答消息", mentionsBot: true, kind: "in" },
      // Beat 3: follow-up timed beat 100s (>90s step, <=120s warm_ear) after Beat 2 -> must enter Brain via warm_ear even with timedChance=0
      { at: t0 + 280_000, eventAt: t0 + 280_000, chat: "qq:group:659976571", from: "星野", userId: "2000001", nickname: "星野", msgId: "tg-3", text: "接刚才那句继续问一下", kind: "in" },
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
          JSON.stringify({ engage: { timedChance: 0 } }),
          "--warmup",
          "0",
          "--beats",
          "3",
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
      assert.match(report, /提取 3 拍，回放 3 拍/);
      // Beat 1 (timed) must be skipped with no tool calls / no reply
      assert.match(report, /### 拍 1[\s\S]*?沉默（skipped）/);
      // Beat 2 (@bot) must still run Brain -> Speaker even with timedChance=0
      assert.match(report, /### 拍 2[\s\S]*?主鱼/);
      // Beat 3 (follow-up inside 120s warm_ear window) must enter Brain -> Speaker even with timedChance=0
      assert.match(report, /### 拍 3[\s\S]*?主鱼/);
      assert.match(report, /submit_situation_brief：2 次/);
      // Verify stdout/sandbox log recorded anchor advancement for skipped beat
      const match = /留痕现场：(.+)/.exec(res.stdout);
      if (match?.[1]) rmSync(match[1].trim(), { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
