/**
 * 用量：从 pi.usage 的累计值里取差，按天落盘。
 *  - 首次见到会话时把历史累计也记一笔（重启前花的钱不丢）
 *  - 没增长就不写空行
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUsageLedger, diffUsage, sumUsage, type UsageSnapshot } from "../src/records/usage.ts";

function state(models: Record<string, unknown>, tools: Record<string, unknown> = {}) {
  return { models, tools } as never;
}

const usage = (input: number, output: number, cacheRead = 0, cost = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

test("把 models 和 tools 两个桶加起来", () => {
  const total = sumUsage(
    state({ "gw/Fast": usage(100, 20, 30, 0.1) }, { look: usage(5, 0) }),
  );
  assert.deepEqual(total, { input: 105, output: 20, cacheRead: 30, cacheWrite: 0, total: 125, cost: 0.1 });
});

test("空状态是零，不炸", () => {
  assert.deepEqual(sumUsage(undefined), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
});

test("增量不会为负", () => {
  const prev: UsageSnapshot = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, cost: 0.2 };
  const next: UsageSnapshot = { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, total: 60, cost: 0.1 };
  assert.deepEqual(diffUsage(next, prev), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
});

test("只有增长才写一行，首次把历史算上", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-usage-"));
  const ledger = createUsageLedger(dir);
  const at = new Date(2026, 4, 1, 10, 0).getTime();

  const first = ledger.append("qq:group:1", { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, cost: 0.2 }, at);
  assert.equal(first?.total, 120, "首次应该把历史累计记上");

  assert.equal(ledger.append("qq:group:1", { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, cost: 0.2 }, at), null, "没增长不该写");

  const third = ledger.append("qq:group:1", { input: 160, output: 30, cacheRead: 0, cacheWrite: 0, total: 190, cost: 0.35 }, at);
  assert.equal(third?.total, 70, "应该是增量 190-120");
  assert.equal(third?.input, 60);

  const lines = readFileSync(join(dir, "2026-05-01", "usage.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).total, 70);
});

test("按天分文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-usage-"));
  const ledger = createUsageLedger(dir);
  ledger.append("a", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 }, new Date(2026, 4, 1, 23, 0).getTime());
  ledger.append("a", { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, total: 4, cost: 0 }, new Date(2026, 4, 2, 1, 0).getTime());
  assert.ok(readFileSync(join(dir, "2026-05-01", "usage.jsonl"), "utf8").length > 0);
  assert.ok(readFileSync(join(dir, "2026-05-02", "usage.jsonl"), "utf8").length > 0);
});

test("system:* 系统桶不写 baseline.json：每次事件不再新增基线键、不再全量重写，单次请求用量整笔记增量", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-usage-sys-"));
  const ledger = createUsageLedger(dir);
  const snap: UsageSnapshot = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12, cost: 0.001 };
  const at = new Date(2026, 4, 1, 10, 0).getTime();

  // 系统桶以唯一 conv 键走 append：旧实现每事件都走「首次见到」分支把键写进 baseline 并全量重写，永不收缩
  for (const conv of ["slang-1", "slang-2", "slang-3"]) {
    assert.equal(ledger.append("system:slang", snap, at, conv)?.total, 12, "系统桶拿到的是单次请求用量，整笔记增量");
  }
  ledger.append("system:meme-embed", snap, at);
  assert.equal(existsSync(join(dir, "baseline.json")), false, "系统桶绝不落基线");
  const lines = readFileSync(join(dir, "2026-05-01", "usage.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 4, "每次事件都照常记一行");
  assert.ok(
    lines.every((line) => {
      const conv = (JSON.parse(line) as { conv?: string }).conv;
      return conv === undefined || conv.startsWith("slang-");
    }),
    "每行都带原始 conv 标签（无 conv 的 meme-embed 桶不带）",
  );

  // 零用量系统事件与普通会话一致：不写空行
  assert.equal(ledger.append("system:slang", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 }, at, "slang-4"), null);
  assert.equal(existsSync(join(dir, "baseline.json")), false);
});

test("加载基线时清理存量 system:* 键：随下一次基线写入落盘收缩，普通会话键的差分不受影响", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-usage-sys-clean-"));
  const legacy: UsageSnapshot = { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, total: 6, cost: 0 };
  const first: UsageSnapshot = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, cost: 0.2 };
  // 旧版本留下的基线：一个普通会话键 + 两个系统桶键（带 conv 与不带 conv 两种形态）
  writeFileSync(
    join(dir, "baseline.json"),
    JSON.stringify({ "qq:group:1#c1": first, "system:slang#slang-9": legacy, "system:meme-embed": legacy }),
  );
  const ledger = createUsageLedger(dir);
  const at = new Date(2026, 4, 1, 10, 0).getTime();

  // 普通会话：相对旧基线只记增量（基线仍生效）
  const row = ledger.append("qq:group:1", { ...first, input: 160, output: 30, total: 190, cost: 0.35 }, at, "c1");
  assert.equal(row?.total, 70, "普通会话差分不受清理影响");
  const saved = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(saved), ["qq:group:1#c1"], "系统桶键在下次写基线时被清掉，普通键保留");

  // 系统桶继续按增量直记，不再往基线里加键
  assert.equal(ledger.append("system:slang", { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12, cost: 0.001 }, at, "slang-10")?.total, 12);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8")) as Record<string, unknown>), ["qq:group:1#c1"]);
});
