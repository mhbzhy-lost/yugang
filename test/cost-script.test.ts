/**
 * `scripts/cost.ts` 鱼缸开支测算脚本单测。
 *
 * 临时目录构造最小 pi-durable `fish.db`（STRICT 表 DDL 与 `fish-db-readonly.test.ts` 同源）+ `usage/<day>/usage.jsonl`，
 * 覆盖：时间范围汇总 / 缓存命中率 / USD-CNY 混算、对账吻合率、--around / --split 多阶段、--hourly、--prices 覆盖与未定价告警、
 * --json 结构、参数错误。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AUX_PRICED_MODEL,
  buildReport,
  buildStages,
  classifyAux,
  CostCliError,
  formatMarkdown,
  isMainUsageRow,
  main,
  parseCliArgs,
  parseDateTime,
  parseDateTimeEnd,
  pricesFromModelsConfig,
  readUsageJsonl,
  resolvePrice,
  type UsageRecord,
} from "../scripts/cost.ts";

const WORK = mkdtempSync(join(tmpdir(), "yg-cost-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

// 基准时间：2026-06-10 本地 10:00（固定时钟，与真实当前时间解耦）。
const NOW = new Date(2026, 5, 12, 12, 0, 0);
const at = (d: number, h: number, m = 0) => new Date(2026, 5, d, h, m).getTime();
const RANGE = ["--from", "2026-06-09", "--to", "2026-06-11"];
const GIT = () => {
  throw new CostCliError("测试不应触发 git");
};

const PI_DURABLE_DDL = `
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY,
    owner_conversation_id INTEGER,
    owner_task_id INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE documents (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    family INTEGER NOT NULL CHECK (family IN (0, 1)),
    key_value TEXT NOT NULL,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
    owner_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE document_revisions (
    document_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
    version INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content)),
    PRIMARY KEY (document_id, seq)
  ) STRICT;
`;

function assistantMsg(ts: number, provider: string, model: string, usage: Record<string, number>) {
  return { role: "assistant", timestamp: ts, provider, model, usage };
}

const USD_USAGE = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000, totalTokens: 3_000_000 };
const CNY_USAGE = { input: 500_000, cacheRead: 500_000, output: 250_000, totalTokens: 1_250_000 };

/** 两个会话：1 = 群 A（默认人格），2 = 群 A#小雨，3 = 私聊。 */
function buildDataDir(name: string, opts: { chats?: boolean } = {}): string {
  const dir = join(WORK, name);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "fish.db"));
  try {
    db.exec(PI_DURABLE_DDL);
    if (opts.chats !== false) {
      const chats = { chats: { "qq:group:111": 1, "qq:group:111#小雨": 2, "qq:private:999": 3 } };
      db.prepare("INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, record) VALUES (1, ?, 0, '\"\"', 'session', 0, 0, '{}')")
        .run(JSON.stringify("fish.chats"));
      db.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify(chats));
    }
    const insert = db.prepare("INSERT INTO entries (conversation_id, commit_seq, record) VALUES (?, 0, ?)");
    // conv 1：窗口内 glm-5.4（CNY）×2 + deepseek（USD）×1，窗口外 1 条，无 usage 1 条
    insert.run(1, JSON.stringify({
      timestamp: at(10, 9),
      model: [
        { role: "user", timestamp: at(10, 9) },
        assistantMsg(at(10, 10), "zai", "glm-5.4", CNY_USAGE),
        assistantMsg(at(10, 11), "zai", "glm-5.4", CNY_USAGE),
        assistantMsg(at(10, 12), "deepseek", "deepseek-v4.1-flash", USD_USAGE),
        { role: "assistant", timestamp: at(10, 12, 30), provider: "x", model: "no-usage" },
      ],
    }));
    insert.run(1, JSON.stringify({
      timestamp: at(5, 9),
      model: [assistantMsg(at(5, 10), "zai", "glm-5.4", CNY_USAGE)],
    }));
    // conv 3：私聊，窗口内本地模型（¥0）+ 未定价模型
    insert.run(3, JSON.stringify({
      timestamp: at(10, 13),
      model: [
        assistantMsg(at(10, 13), "local", "magnitude-local/llama-70b", USD_USAGE),
        assistantMsg(at(10, 14), "openai", "gpt-99", USD_USAGE),
      ],
    }));
  } finally {
    db.close();
  }

  const usageDir = join(dir, "usage", "2026-06-10");
  mkdirSync(usageDir, { recursive: true });
  const rows: UsageRecord[] = [
    // 主鱼行：与 fish.db 窗口内 totalTokens 完全一致（1.25M×2 + 3M + 3M = 8.5M）
    { at: at(10, 10), day: "2026-06-10", chat: "qq:group:111", conv: "1", input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 500_000, total: 2_500_000, cost: 0 },
    { at: at(10, 12), day: "2026-06-10", chat: "qq:group:111", conv: "1", input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 1_000_000, total: 3_000_000, cost: 0 },
    { at: at(10, 13), day: "2026-06-10", chat: "qq:private:999", conv: "3", input: 3_000_000, cacheRead: 0, cacheWrite: 0, output: 0, total: 3_000_000, cost: 0 },
    { at: at(10, 14), day: "2026-06-10", chat: "qq:private:999", conv: "3", input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 },
    // 辅助行
    { at: at(10, 15), day: "2026-06-10", chat: "system:planner", conv: "system:planner", input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, total: 3_000_000, cost: 0 },
    { at: at(10, 15), day: "2026-06-10", chat: "system:mem-embed", conv: "system:mem-embed#x", input: 4_000_000, cacheRead: 0, cacheWrite: 0, output: 0, total: 4_000_000, cost: 0 },
    { at: at(10, 16), day: "2026-06-10", chat: "system:slang", conv: "system:slang", input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 },
    { at: at(10, 16), day: "2026-06-10", chat: "qq:group:111", conv: "subagent:eh#1", input: 9_000_000, cacheRead: 0, cacheWrite: 0, output: 0, total: 9_000_000, cost: 0 },
    { at: at(10, 17), day: "2026-06-10", chat: "qq:group:111", conv: "coding", input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 1_000_000, total: 3_000_000, cost: 0 },
    { at: at(11, 9), day: "2026-06-11", chat: "qq:group:111", conv: "subagent:research#abc", input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, total: 2_000_000, cost: 0 },
  ];
  writeFileSync(join(usageDir, "usage.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  return dir;
}

const DATA = buildDataDir("main");

function optsOf(argv: string[]) {
  return parseCliArgs(argv, { now: NOW, dataDir: DATA, gitAt: GIT });
}

test("parseDateTime：日期按本地 00:00 / 23:59:59.999，带时间精确到分", () => {
  assert.equal(parseDateTime("2026-06-10"), new Date(2026, 5, 10).getTime());
  assert.equal(parseDateTimeEnd("2026-06-10"), new Date(2026, 5, 10, 23, 59, 59, 999).getTime());
  assert.equal(parseDateTime("2026-06-10T08:30"), new Date(2026, 5, 10, 8, 30).getTime());
  assert.equal(parseDateTimeEnd("2026-06-10T08:30"), new Date(2026, 5, 10, 8, 30).getTime());
  assert.throws(() => parseDateTime("2026-02-30"), CostCliError);
  assert.throws(() => parseDateTime("2026-13-01"), CostCliError);
  assert.throws(() => parseDateTime("昨天"), /无法识别/);
});

test("CLI：缺省近 7 天，--month 截到当前时间，--commits 走 git 解析", () => {
  const def = optsOf([]);
  assert.equal(def.fromMs, new Date(2026, 5, 6).getTime());
  assert.equal(def.toMs, NOW.getTime());
  assert.equal(def.daily, true);

  const month = optsOf(["--month", "2026-06"]);
  assert.equal(month.fromMs, new Date(2026, 5, 1).getTime());
  assert.equal(month.toMs, NOW.getTime());
  assert.throws(() => optsOf(["--month", "2026-13"]), CostCliError);

  const gitSeen: string[] = [];
  const commits = parseCliArgs(["--commits", "abc..def"], {
    now: NOW,
    gitAt: (ref) => {
      gitSeen.push(ref);
      return { at: at(10, 8 + gitSeen.length) };
    },
  });
  assert.deepEqual(gitSeen, ["abc", "def"]);
  assert.equal(commits.fromMs, at(10, 9));
  assert.equal(commits.toMs, at(10, 10));
  const headOnly = parseCliArgs(["--commits", "abc"], { now: NOW, gitAt: () => ({ at: at(10, 9) }) });
  assert.equal(headOnly.toMs, NOW.getTime());
});

test("CLI：--daily 缺省规则与参数错误处理", () => {
  const oneDay = optsOf(["--from", "2026-06-10", "--to", "2026-06-10"]);
  assert.equal(oneDay.daily, false);
  assert.equal(optsOf([...RANGE, "--no-daily"]).daily, false);
  assert.equal(optsOf([...RANGE, "--hourly"]).daily, false);
  assert.equal(optsOf([...RANGE, "--hourly"]).hourly, true);

  assert.throws(() => optsOf(["--days", "0"]), CostCliError);
  assert.throws(() => optsOf(["--from", "2026-06-10"]), /成对/);
  assert.throws(() => optsOf(["--days", "3", "--month", "2026-06"]), /四选一/);
  assert.throws(() => optsOf(["--from", "2026-06-11", "--to", "2026-06-10"]), /倒置/);
  assert.throws(() => optsOf(["--from", "2026-06-10T12:00", "--to", "2026-06-10T12:00"]), /倒置/);
  assert.throws(() => optsOf(["--bogus"]), /未知参数/);
  assert.throws(() => optsOf(["--usd-rate"]), /需要一个值/);
  assert.throws(() => optsOf(["--usd-rate", "abc"]), CostCliError);
  assert.throws(() => parseCliArgs(["--split", "2026-06-10,2026-06-09", ...RANGE], { now: NOW, dataDir: DATA }), /升序/);
  assert.throws(() => optsOf([...RANGE, "--around", "x", "--split", "y"]), /不能同时/);
  assert.equal(optsOf(["--help"]).help, true);
  assert.equal(parseCliArgs(["-h"], { now: NOW }).help, true);
});

test("默认时间窗 + 基本汇总：缓存命中率、USD/CNY 混算、本地模型 ¥0", () => {
  const report = buildReport(optsOf(RANGE), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  // glm-5.4：input 1M ×8 + cacheRead 1M ×2 + output 0.5M ×28 = 8 + 2 + 14 = ¥24
  // deepseek：input 1M ×0.30 + cacheRead 1M ×0.006 + output 1M ×1.20 = $1.506
  // 本地模型 ¥0；gpt-99 未定价
  const glm = report.models.find((m) => m.model === "zai/glm-5.4")!;
  const ds = report.models.find((m) => m.model === "deepseek/deepseek-v4.1-flash")!;
  const local = report.models.find((m) => m.model === "local/magnitude-local/llama-70b")!;
  assert.equal(glm.calls, 2);
  assert.equal(glm.input, 1_000_000);
  assert.equal(glm.cacheRead, 1_000_000);
  assert.equal(glm.output, 500_000);
  assert.ok(Math.abs(glm.hitRate - 0.5) < 1e-9);
  assert.ok(Math.abs(glm.cny - 24) < 1e-9);
  assert.ok(Math.abs(ds.usd - 1.506) < 1e-9);
  assert.equal(local.cny, 0);
  assert.equal(local.usd, 0);
  assert.deepEqual(report.unpricedModels, ["openai/gpt-99"]);

  assert.equal(report.main.calls, 4);
  assert.ok(Math.abs(report.main.cny - (24 + 1.506 * 7.1)) < 1e-9);
  assert.ok(Math.abs(report.main.usd - (24 / 7.1 + 1.506)) < 1e-9);
  assert.ok(Math.abs(report.stages[0]!.perCallCny - report.main.cny / 4) < 1e-9);
  assert.ok(Math.abs(report.models[0]!.share + report.models[1]!.share - report.mainShare) < 1e-9);

  // 辅助 cny：embed ¥2 + coding ¥38；usd：planner $1.80 + research $1.50（eh 本地 ¥0）
  assert.ok(Math.abs(report.aux.usd - ((2 + 38) / 7.1 + 1.8 + 1.5)) < 1e-9);
  assert.ok(Math.abs(report.aux.cny - (2 + 38 + (1.8 + 1.5) * 7.1)) < 1e-9);
  const modules = Object.fromEntries(report.auxModules.map((a) => [a.module, a]));
  assert.deepEqual(Object.keys(modules).sort(), ["coding", "embedding", "planner", "slang", "subagent:eh", "subagent:research"]);
  assert.equal(modules.slang!.calls, 1);
  assert.equal(modules.slang!.totalTokens, 0);
  assert.equal(modules["subagent:eh"]!.pricedModel, "local");
  assert.equal(modules["subagent:research"]!.pricedModel, AUX_PRICED_MODEL.default);
  assert.equal(modules.coding!.pricedModel, "glm-5.4");
  assert.ok(Math.abs(modules.coding!.hitRate - 0.5) < 1e-9);
  assert.ok(Math.abs(report.total.cny - (report.main.cny + report.aux.cny)) < 1e-9);
  const auxCny = report.aux.cny;
  assert.ok(Math.abs(report.auxModules.reduce((s, a) => s + a.share, 0) - (auxCny > 0 ? 1 : 0)) < 1e-9);
  assert.ok(Math.abs(report.hours - 72) < 1e-3);
  assert.ok(Math.abs(report.perDayCny - report.total.cny / report.days) < 1e-9);
  assert.ok(Math.abs(report.perHourCny - report.total.cny / report.hours) < 1e-9);
});

test("对账吻合率：fish.db 与 usage.jsonl 主鱼 token 一致", () => {
  const report = buildReport(optsOf(RANGE), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  // fish.db：conv1 5.5M + conv3（本地 3M + gpt-99 3M）= 11.5M；usage.jsonl 主鱼行 2.5+3+3+0 = 8.5M
  assert.equal(report.reconciliation.fishDbTokens, 11_500_000);
  assert.equal(report.reconciliation.usageJsonlTokens, 8_500_000);
  assert.ok(Math.abs(report.reconciliation.matchRate * 100 - 73.913) < 1e-3);

  // 只取 6-10 12:00 之前：fish.db = 2.5M×2；usage.jsonl = 2.5M
  const half = buildReport(optsOf(["--from", "2026-06-10T00:00", "--to", "2026-06-10T11:30"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  // 06-10 11:30 之前：fish.db = 1.25M×2，usage.jsonl 主鱼行 = 2.5M
  assert.equal(half.reconciliation.fishDbTokens, 2_500_000);
  assert.equal(half.reconciliation.usageJsonlTokens, 2_500_000);
  assert.ok(Math.abs(half.reconciliation.matchRate - 1) < 1e-9);
  // 只取到 06-10 12:00：fish.db = 2.5M + 3M，usage.jsonl = 2.5M + 3M（行 at=12:00 落在窗口内）
  const half2 = buildReport(optsOf(["--from", "2026-06-10T00:00", "--to", "2026-06-10T12:00"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(half2.reconciliation.fishDbTokens, 5_500_000);
  assert.equal(half2.reconciliation.usageJsonlTokens, 5_500_000);

  const aligned = buildReport(optsOf([...RANGE, "--chat", "qq:group:111"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.ok(Math.abs(aligned.reconciliation.matchRate - 1) < 1e-9);

  const empty = buildReport(optsOf(["--from", "2026-06-01", "--to", "2026-06-02"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(empty.reconciliation.matchRate, 1);
  assert.equal(empty.models.length, 0);
  assert.equal(empty.total.cny, 0);
  assert.match(formatMarkdown(empty), /（无数据）/);
});

test("--chat 按 fish.chats 映射过滤主鱼并过滤 usage.jsonl", () => {
  const group = buildReport(optsOf([...RANGE, "--chat", "qq:group:111", "--no-daily"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(group.chatFilterSource, "fish.chats");
  assert.deepEqual(group.models.map((m) => m.model).sort(), ["deepseek/deepseek-v4.1-flash", "zai/glm-5.4"]);
  assert.equal(group.unpricedModels.length, 0);
  assert.equal(group.reconciliation.fishDbTokens, 5_500_000);
  assert.equal(group.reconciliation.usageJsonlTokens, 5_500_000);
  assert.deepEqual(group.auxModules.map((a) => a.module), ["coding", "subagent:research", "subagent:eh"]);
  assert.ok(Math.abs(group.aux.cny - (38 + 1.5 * 7.1)) < 1e-9);

  const missing = buildReport(optsOf([...RANGE, "--chat", "qq:group:404"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(missing.chatFilterSource, "unavailable");
  assert.equal(missing.models.length, 0);
  assert.ok(missing.warnings.some((w) => w.includes("qq:group:404")));

  const noDocs = buildDataDir("no-docs", { chats: false });
  const fallback = buildReport(parseCliArgs([...RANGE, "--chat", "qq:group:111"], { now: NOW, dataDir: noDocs }), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(fallback.chatFilterSource, "unavailable");
  assert.equal(fallback.models.length, 0);
});

test("--around / --split 多阶段切分与日均 / 每小时 / 单次均价", () => {
  const around = buildReport(optsOf([...RANGE, "--around", "2026-06-10T11:30", "--no-daily"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(around.stages.length, 2);
  const [before, after] = around.stages;
  assert.equal(before!.name, "Before 2026-06-10T11:30");
  assert.ok(Math.abs(before!.hours - 35.5) < 1e-3 && Math.abs(after!.hours - 36.5) < 1e-3);
  assert.equal(after!.toMs, new Date(2026, 5, 11, 23, 59, 59, 999).getTime());
  assert.equal(before!.calls, 2);
  assert.equal(after!.calls, 2);
  assert.ok(Math.abs(before!.perCallCny - 12) < 1e-9);
  assert.ok(Math.abs(after!.perCallCny - 1.506 * 7.1 / 2) < 1e-9);
  assert.ok(Math.abs(before!.perDayCny - 24 / (35.5 / 24)) < 1e-9);
  assert.ok(Math.abs(before!.perHourCny - 24 / before!.hours) < 1e-9);
  assert.equal(before!.dominantModel, "zai/glm-5.4");
  assert.ok(Math.abs(before!.mainShare - 1) < 1e-9);
  assert.ok(Math.abs(after!.mainShare - (1.506 * 7.1) / (after!.cny + after!.usd * 7.1)) < 1e-9);
  assert.ok(Math.abs(around.stages.reduce((s, st) => s + st.cny + st.usd * 7.1, 0) - around.total.cny) < 1e-6);
  const md = formatMarkdown(around);
  assert.match(md, /## 阶段对比/);
  assert.match(md, /Before 2026-06-10T11:30/);

  // 未显式范围：取分界线前后各 48 小时
  const aroundDefault = optsOf(["--around", "2026-06-10"]);
  assert.equal(aroundDefault.fromMs, new Date(2026, 5, 8).getTime());
  assert.equal(aroundDefault.toMs, new Date(2026, 5, 12).getTime());
  const narrow = optsOf(["--around", "2026-06-10", "--window-hours", "12"]);
  assert.equal(narrow.toMs - narrow.fromMs, 24 * 3_600_000);

  const commits = ["--split", "abc1234,2026-06-10T13:00"];
  const split = buildReport(parseCliArgs([...RANGE, ...commits, "--no-daily"], {
    now: NOW,
    dataDir: DATA,
    gitAt: (ref) => ({ at: ref === "abc1234" ? at(10, 11) : GIT().at }),
  }), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(split.stages.length, 3);
  assert.equal(split.stages[0]!.name, "阶段1（至 abc1234）");
  assert.equal(split.stages[0]!.toMs, at(10, 11));
  assert.equal(split.stages[1]!.fromMs, at(10, 11));
  assert.equal(split.stages[1]!.toMs, at(10, 13));
  // 半开区间：11:00 的 glm 调用只归阶段2；13:00 的本地模型（¥0）归阶段3
  assert.equal(split.stages[0]!.calls, 1);
  assert.equal(split.stages[1]!.calls, 2);
  assert.equal(split.stages[2]!.fromMs, at(10, 13));
  assert.equal(split.stages[2]!.calls, 1);
  // 阶段3 辅助：coding ¥38 + embedding ¥2；主鱼本地模型 ¥0 → 主鱼占比 0
  assert.equal(split.stages[2]!.cny, 40);
  assert.equal(split.stages[2]!.mainShare, 0);
  assert.equal(split.stages[0]!.mainShare, 1);
  assert.equal(split.stages[2]!.dominantModel, "local/magnitude-local/llama-70b");
  assert.equal(split.stages[2]!.perCallCny, 0);
  assert.equal(buildStages({ fromMs: 0, toMs: 1, split: [], splitMs: [] })[0]!.name, "全程");
  assert.ok(Math.abs(split.stages.reduce((s, st) => s + st.cny + st.usd * 7.1, 0) - split.total.cny) < 1e-6);
  assert.match(formatMarkdown(split), /阶段1（至 abc1234）/);

  // 范围外的节点被丢弃
  const stages = buildStages({ fromMs: 0, toMs: 100, split: ["a", "b", "c"], splitMs: [-5, 40, 60] });
  assert.deepEqual(stages.map((s) => [s.fromMs, s.toMs]), [[0, 40], [40, 60], [60, 100]]);
});

test("--hourly 小时级汇总", () => {
  const report = buildReport(optsOf([...RANGE, "--hourly"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(report.daily.length, 0);
  // 14:00 的 gpt-99 未定价，不进小时桶
  assert.deepEqual(report.hourly.map((b) => b.key), [
    "2026-06-10 10:00", "2026-06-10 11:00", "2026-06-10 12:00", "2026-06-10 13:00",
    "2026-06-10 15:00", "2026-06-10 16:00", "2026-06-10 17:00", "2026-06-11 09:00",
  ]);
  const h15 = report.hourly.find((b) => b.key === "2026-06-10 15:00")!;
  assert.equal(h15.calls, 2);
  assert.ok(Math.abs(h15.usd - 1.8) < 1e-9);
  assert.ok(Math.abs(h15.cny - 2) < 1e-9);
  assert.match(formatMarkdown(report), /## 按小时明细/);
  assert.doesNotMatch(formatMarkdown(report), /## 按天明细/);

  const daily = buildReport(optsOf(RANGE), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  assert.deepEqual(daily.daily.map((b) => b.key), ["2026-06-10", "2026-06-11"]);
  assert.match(formatMarkdown(daily), /## 按天明细/);
  assert.doesNotMatch(formatMarkdown(daily), /## 按小时明细/);
});

test("--prices 自定义覆盖（完整键 / 裸模型 / 通配）与 models.json 兜底", () => {
  const pricesPath = join(WORK, "prices.json");
  writeFileSync(pricesPath, JSON.stringify({
    "zai/glm-5.4": { input: 1, cacheRead: 0, output: 2, currency: "CNY" },
    "gpt-99": { input: 1, cacheRead: 0, output: 1, currency: "USD" },
    "deepseek-v4*": { input: 0, cacheRead: 0, output: 0 },
  }));
  const report = buildReport(optsOf([...RANGE, "--prices", pricesPath, "--no-daily"]), { now: NOW, modelsConfigPath: join(WORK, "none.json") });
  const glm = report.models.find((m) => m.model === "zai/glm-5.4")!;
  assert.ok(Math.abs(glm.cny - (1 + 0.5 * 2)) < 1e-9);
  assert.equal(report.unpricedModels.length, 0);
  assert.deepEqual(report.priceOverrides, ["deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", "openai/gpt-99", "zai/glm-5.4"]);
  assert.equal(report.models.find((m) => m.model === "deepseek/deepseek-v4.1-flash")!.usd, 0);
  assert.equal(report.auxModules.find((a) => a.module === "planner")!.usd, 0);
  assert.match(formatMarkdown(report), /单价覆盖生效/);
  assert.doesNotMatch(formatMarkdown(report), /未定价模型/);

  writeFileSync(pricesPath, JSON.stringify({ "x": { input: -1, cacheRead: 0, output: 0 } }));
  assert.throws(() => buildReport(optsOf([...RANGE, "--prices", pricesPath]), { now: NOW, modelsConfigPath: join(WORK, "none.json") }), /非负数字/);
  assert.throws(() => buildReport(optsOf([...RANGE, "--prices", join(WORK, "missing.json")]), { now: NOW, modelsConfigPath: join(WORK, "none.json") }), /不存在/);

  const modelsPath = join(WORK, "models.json");
  writeFileSync(modelsPath, JSON.stringify({
    providers: {
      acme: { models: [
        { id: "gpt-99", cost: { input: 2, output: 4, cacheRead: 0.2 } },
        { id: "free-99", cost: { input: 0, output: 0, cacheRead: 0 } },
        { id: "no-cost" },
      ] },
    },
  }));
  const withConfig = buildReport(optsOf([...RANGE, "--no-daily"]), { now: NOW, modelsConfigPath: modelsPath });
  const gpt = withConfig.models.find((m) => m.model === "openai/gpt-99")!;
  assert.ok(Math.abs(gpt.usd - (2 + 4 + 0.2)) < 1e-9);
  assert.equal(withConfig.unpricedModels.length, 0);
  assert.deepEqual(withConfig.priceOverrides, []);
  // models.json 中全零 cost 的模型不进计价表
  const configTable = pricesFromModelsConfig(JSON.parse(readFileSync(modelsPath, "utf8")));
  assert.equal("free-99" in configTable, false);
  assert.equal(resolvePrice("x/free-99", { modelsConfig: configTable }).source, "none");
  assert.equal(resolvePrice("zai/glm-5.4").source, "builtin");
  assert.equal(resolvePrice("deepseek/deepseek-v4.1-flash-0424").source, "builtin");
});

test("--json 输出结构完整；Markdown 含告警与对账", () => {
  const out: string[] = [];
  const code = main([...RANGE, "--json", "--usd-rate", "7.0"], { stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, { now: NOW, dataDir: DATA, modelsConfigPath: join(WORK, "none.json") });
  assert.equal(code, 0);
  const report = JSON.parse(out.join("")) as ReturnType<typeof buildReport>;
  assert.equal(report.usdRate, 7);
  for (const key of ["fromMs", "toMs", "hours", "days", "total", "perDayCny", "perHourCny", "main", "aux", "reconciliation", "stages", "models", "auxModules", "daily", "hourly", "unpricedModels", "warnings"]) {
    assert.ok(key in report, `缺字段 ${key}`);
  }
  assert.ok(Math.abs(report.main.cny - (24 + 1.506 * 7)) < 1e-9);
  assert.deepEqual(report.unpricedModels, ["openai/gpt-99"]);

  const md: string[] = [];
  assert.equal(main(RANGE, { stdout: (s) => md.push(s), stderr: (s) => md.push(s) }, { now: NOW, dataDir: DATA, modelsConfigPath: join(WORK, "none.json") }), 0);
  const text = md.join("");
  for (const heading of ["# 鱼缸开支测算", "## 按模型拆解（主鱼对话）", "## 辅助模块拆解", "## 按天明细", "## ⚠ 未定价模型"]) {
    assert.ok(text.includes(heading), `缺段落 ${heading}`);
  }
  assert.match(text, /对账吻合度/);
  assert.match(text, /73\.9%/, "对账 8.5M / 11.5M");
  assert.match(text, /`openai\/gpt-99`/);
  assert.match(text, /口径/);

  const err: string[] = [];
  assert.equal(main(["--from", "bad-date"], { stdout: (s) => err.push(s), stderr: (s) => err.push(s) }), 1);
  assert.match(err.join(""), /错误：/);
});

test("usage.jsonl 读取按本地日目录覆盖 ±1 天再按 at 精确过滤；辅助归类", () => {
  const all = readUsageJsonl(join(DATA, "usage"), at(10, 9), at(11, 10));
  assert.equal(all.length, 10);
  assert.equal(readUsageJsonl(join(DATA, "usage"), at(10, 15), at(10, 15)).length, 2);
  assert.equal(readUsageJsonl(join(DATA, "usage"), at(10, 9), at(10, 20), "qq:group:111").every((r) => r.chat === "qq:group:111"), true);
  assert.equal(readUsageJsonl(join(DATA, "usage"), at(1, 0), at(2, 0)).length, 0);
  assert.equal(readUsageJsonl(join(WORK, "nope"), at(10, 9), at(11, 10)).length, 0);

  assert.equal(isMainUsageRow({ ...all[0]!, conv: "subagent:draw" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "system:news" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "system:news", conv: "subagent:news#1" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "qq:group:111", conv: "router" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "qq:group:111", conv: "worker" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "qq:group:111", conv: "system:meme-suggest" }), false);
  assert.equal(isMainUsageRow({ ...all[0]!, chat: "qq:group:111", conv: "140279" }), true);
  assert.deepEqual(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "router" }), { module: "router", pricedModel: AUX_PRICED_MODEL.router });
  assert.deepEqual(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "worker" }), { module: "worker", pricedModel: AUX_PRICED_MODEL.worker });
  assert.deepEqual(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "subagent:worker:job-1:0" }), { module: "worker", pricedModel: AUX_PRICED_MODEL.worker });
  assert.deepEqual(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "system:meme-suggest" }), { module: "meme-suggest", pricedModel: AUX_PRICED_MODEL["meme-suggest"] });
  assert.equal(resolvePrice("google-vertex/gemini-helium").source, "builtin");
  assert.equal(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "subagent:meme_ingest#1" }).module, "subagent:meme_ingest");
  assert.equal(classifyAux({ ...all[0]!, chat: "qq:group:111", conv: "subagent:coding" }).pricedModel, "glm-5.4");
  assert.equal(classifyAux({ ...all[0]!, chat: "x-embed", conv: "y" }).module, "embedding");
  assert.equal(classifyAux({ ...all[0]!, chat: "system:news", conv: "system:news" }).pricedModel, "");
});
