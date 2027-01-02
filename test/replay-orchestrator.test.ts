import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createInitialJobRecord,
  isValidJobId,
  parseReportMetrics,
  personaSlug,
  readJobWithLiveness,
  replayJobsRoot,
  writeJobRecord,
} from "../scripts/itbed/job-store.ts";
import { runJobSupervisor } from "../scripts/itbed/orchestrator.ts";

const SAMPLE_REPORT = `# 风格回放报告（真进程 · 线上对等）：爱莉希雅 @ qq:group:659976571

## ⚠ 自动异常哨兵

- [WARN] \`high_multi_msg_rate\`：多条率 80.0% 高于阈值 75%
- [ERROR] \`turn_limit\`：命中 turn_limit 1 拍

- 逐拍发言：6 / 8 拍（75%）｜沉默 2 / 8 拍（25%）

| 指标 | 实测 | 目标 | 状态 |
| --- | --- | --- | --- |
| P50 字数 | 14 | 15 | 🟢 |
| 字数参差度(IQR比) | 0.62 | — | ⚪ |
| 多条率(均1.45条) | 35.0% | 30% | 🟢 |

- 缓存命中率：81.5%（cacheRead / (input + cacheRead)）
- 等效费用：¥0.2345 / $0.0321（单价来源 builtin，汇率 7.3）
`;

describe("job-store", () => {
  it("generates collision-free ASCII persona slugs safe for Docker names", () => {
    const a = personaSlug("爱莉希雅", 0);
    const b = personaSlug("鲸鱼娘", 1);
    const c = personaSlug("gemini", 2);
    assert.notEqual(a, b);
    assert.match(a, /^[a-z0-9][a-z0-9_.-]*$/);
    assert.match(b, /^[a-z0-9][a-z0-9_.-]*$/);
    assert.match(c, /^[a-z0-9][a-z0-9_.-]*$/);
    assert.ok(c.includes("gemini"));
  });

  it("validates jobId against path traversal", () => {
    assert.equal(isValidJobId("20270102-120000-ab12"), true);
    assert.equal(isValidJobId("../evil"), false);
    assert.equal(isValidJobId("a/b"), false);
    assert.equal(isValidJobId(""), false);
  });

  it("replayJobsRoot prefers arg > current process.env.YUGANG_HOME", () => {
    const prev = process.env.YUGANG_HOME;
    try {
      process.env.YUGANG_HOME = "/tmp/custom-yugang-home";
      assert.equal(replayJobsRoot(), "/tmp/custom-yugang-home/replay-jobs");
      assert.equal(replayJobsRoot("/tmp/explicit-home"), "/tmp/explicit-home/replay-jobs");
    } finally {
      if (prev === undefined) delete process.env.YUGANG_HOME;
      else process.env.YUGANG_HOME = prev;
    }
  });

  it("parseReportMetrics extracts real chatlog-replay anchors accurately", () => {
    const metrics = parseReportMetrics(SAMPLE_REPORT);
    assert.equal(metrics.speakRate, "6/8 (75%)");
    assert.equal(metrics.p50Len, "14");
    assert.equal(metrics.iqrRatio, "0.62");
    assert.equal(metrics.multiMsgRate, "35.0%");
    assert.equal(metrics.cacheHit, "81.5%");
    assert.equal(metrics.costCny, "¥0.2345");
    assert.equal(metrics.alerts, 2);
  });

  it("readJobWithLiveness marks dead/reused-PID running job as crashed", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-job-live-"));
    try {
      const rec = createInitialJobRecord({
        jobId: "live-test-1",
        target: "local",
        datasetSpec: "adult",
        datasetKind: "preset",
        datasetInputPath: "/tmp/adult.jsonl",
        personas: ["爱莉希雅"],
        model: "faux",
        concurrency: 1,
        keepSandbox: false,
      });
      rec.status = "running";
      rec.supervisorPid = 99999;
      writeJobRecord(dir, rec);

      const alive = readJobWithLiveness(dir, () => true);
      assert.equal(alive.status, "running");

      const dead = readJobWithLiveness(dir, () => false);
      assert.equal(dead.status, "crashed");
      assert.equal(dead.tasks[0]?.status, "crashed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readJobWithLiveness re-reads job.json after dead PID check to avoid overwriting done with crashed", () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-job-toctou-"));
    try {
      const rec = createInitialJobRecord({
        jobId: "toctou-test-1",
        target: "local",
        datasetSpec: "adult",
        datasetKind: "preset",
        datasetInputPath: "/tmp/adult.jsonl",
        personas: ["爱莉希雅"],
        model: "faux",
        concurrency: 1,
        keepSandbox: false,
      });
      rec.status = "running";
      rec.supervisorPid = 88888;
      writeJobRecord(dir, rec);

      const res = readJobWithLiveness(dir, () => {
        // Simulate supervisor finishing right before ps returns false
        const finished = { ...rec, status: "done" as const, finishedAt: Date.now() };
        writeJobRecord(dir, finished);
        return false;
      });
      assert.equal(res.status, "done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("orchestrator", () => {
  it("runs bounded local concurrency, converges partial failure, writes summary.md, and cleans sandbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-orch-test-"));
    try {
      const rec = createInitialJobRecord({
        jobId: "orch-test-1",
        target: "local",
        datasetSpec: "adult",
        datasetKind: "preset",
        datasetInputPath: "/tmp/adult.jsonl",
        personas: ["爱莉希雅", "鲸鱼娘", "gemini"],
        model: "faux",
        concurrency: 2,
        keepSandbox: false,
      });
      writeJobRecord(dir, rec);

      let inFlight = 0;
      let peakInFlight = 0;
      const seenPortBases: number[] = [];

      const finalRec = await runJobSupervisor(dir, {
        runLocalTask: async (ctx) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          seenPortBases.push(ctx.portBase);
          mkdirSync(ctx.sandboxDir, { recursive: true });
          writeFileSync(join(ctx.sandboxDir, "dummy.txt"), "sandbox-data", "utf8");
          await new Promise((r) => setTimeout(r, 40));
          inFlight -= 1;

          if (ctx.task.persona === "鲸鱼娘") {
            return { exitCode: 1, error: "simulated worker failure" };
          }
          writeFileSync(ctx.reportPath, SAMPLE_REPORT.replace("爱莉希雅", ctx.task.persona), "utf8");
          return { exitCode: 0 };
        },
      });

      assert.equal(peakInFlight, 2);
      assert.equal(finalRec.status, "partial");
      assert.equal(finalRec.tasks.filter((t) => t.status === "done").length, 2);
      assert.equal(finalRec.tasks.filter((t) => t.status === "failed").length, 1);

      // keepSandbox: false deletes tasks/<slug>/sandbox while keeping report.md
      for (const task of finalRec.tasks) {
        const sb = join(dir, "tasks", task.slug, "sandbox");
        assert.equal(existsSync(sb), false, `sandbox should be cleaned: ${sb}`);
        if (task.status === "done") {
          assert.equal(existsSync(join(dir, "tasks", task.slug, "report.md")), true);
        }
      }

      const summaryPath = join(dir, "summary.md");
      assert.equal(existsSync(summaryPath), true);
      const summary = readFileSync(summaryPath, "utf8");
      assert.ok(summary.includes("爱莉希雅"));
      assert.ok(summary.includes("鲸鱼娘"));
      assert.ok(summary.includes("gemini"));
      assert.ok(summary.includes("simulated worker failure"));
      assert.ok(summary.includes("¥0.2345"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
