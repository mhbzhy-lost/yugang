import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runSlangCli as runSlangCliInProcess, type SlangCliContext } from "../scripts/slang.ts";
import { l2Normalize } from "../src/slang/embed.ts";
import { SlangStore } from "../src/slang/store.ts";
import type { SlangEntryInput } from "../src/slang/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = join(ROOT, "scripts", "slang.ts");
const SEED_PATH = join(ROOT, "config", "slang-seed.json");
const PKG_PATH = join(ROOT, "package.json");

const ROOT_SLANG_DB = join(ROOT, "var", "slang.db");
const ROOT_SLANG_DB_BEFORE = existsSync(ROOT_SLANG_DB) ? statSync(ROOT_SLANG_DB).mtimeMs : undefined;

const WORK = mkdtempSync(join(tmpdir(), "yg-slang-cli-"));
after(() => {
  const afterMtime = existsSync(ROOT_SLANG_DB) ? statSync(ROOT_SLANG_DB).mtimeMs : undefined;
  assert.equal(afterMtime, ROOT_SLANG_DB_BEFORE, "测试不得创建或改写仓库根 var/slang.db");
  rmSync(WORK, { recursive: true, force: true });
});

const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_RE = /[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/;
const URL_RE = /https?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}/i;
const PRIVACY_NUMBER_RE = /(?<!\d)\d{7,11}(?!\d)/;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_KINDS = new Set(["slang", "entity_trope", "template", "event"]);
const VALID_VOLATILITY = new Set(["evergreen", "seasonal", "ephemeral"]);

function codepointLength(text: string): number {
  return [...text].length;
}

function buildSlangContext(
  envOverrides: Record<string, string | undefined>,
  outLines: string[],
  errLines: string[],
): SlangCliContext {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const repoRoot = resolve(env.YUGANG_ROOT ?? ROOT);
  const defaultDataHome =
    envOverrides.YUGANG_ROOT !== undefined
      ? join(repoRoot, "var")
      : join(WORK, "isolated-var");
  const dataHome = resolve(env.YUGANG_HOME ?? defaultDataHome);
  const slangDbPath = resolve(env.SLANG_DB_PATH ?? join(dataHome, "slang.db"));
  const syncLogPath = resolve(env.SLANG_SYNC_LOG_PATH ?? join(dataHome, "slang-sync.jsonl"));
  const promptRoot = resolve(env.PROMPT_ROOT ?? join(repoRoot, "prompt"));
  const agentsRoot = resolve(env.AGENTS_ROOT ?? join(repoRoot, "agents"));
  const fishConfigPath = resolve(env.YUGANG_FISH_CONFIG ?? join(repoRoot, "fish.config.json"));
  return {
    paths: { repoRoot, dataHome, slangDbPath, syncLogPath, promptRoot, agentsRoot, fishConfigPath },
    env,
    stdout: (line) => outLines.push(line),
    stderr: (line) => errLines.push(line),
  };
}

async function runSlangCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const status = await runSlangCliInProcess(args, buildSlangContext(envOverrides, outLines, errLines));
  return { status, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
}

const runSlangCliAsync = runSlangCli;

test("package.json 登记 slang 脚本且 engines.node >= 22.13", () => {
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8")) as {
    engines?: { node?: string };
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.slang, "node --env-file-if-exists=.env scripts/slang.ts");
  assert.equal(pkg.engines?.node, ">=22.13");
});

test("config/slang-seed.json 未被 gitignore、合法且含 >= 60 条完整实体隐喻与经典梗", () => {
  const gitBin = (() => {
    try {
      execFileSync("git1", ["--version"], { stdio: "ignore" });
      return "git1";
    } catch {
      return "git";
    }
  })();
  const ignoreCheck = spawnSync(gitBin, ["check-ignore", "config/slang-seed.json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(ignoreCheck.status, 0, "config/slang-seed.json 不得被 .gitignore 屏蔽");

  const raw = readFileSync(SEED_PATH, "utf8");
  const entries = JSON.parse(raw) as SlangEntryInput[];
  assert.ok(Array.isArray(entries), "slang-seed.json 根必须是数组");
  assert.ok(entries.length >= 60, `种子数量应 >= 60，实际 ${entries.length}`);

  const ids = new Set<string>();
  const canonicalNames = new Set<string>();

  for (const entry of entries) {
    assert.equal(typeof entry.id, "string");
    assert.match(entry.id, VALID_SLUG_RE, `非法 id: ${entry.id}`);
    assert.ok(!ids.has(entry.id), `重复 id: ${entry.id}`);
    ids.add(entry.id);

    assert.equal(typeof entry.canonicalName, "string");
    assert.ok(entry.canonicalName.length > 0 && codepointLength(entry.canonicalName) <= 20, `非法 canonicalName: ${entry.canonicalName}`);
    assert.ok(!canonicalNames.has(entry.canonicalName), `重复 canonicalName: ${entry.canonicalName}`);
    canonicalNames.add(entry.canonicalName);

    assert.ok(VALID_KINDS.has(entry.kind), `非法 kind: ${entry.kind}`);
    assert.ok(VALID_VOLATILITY.has(entry.volatility), `非法 volatility: ${entry.volatility}`);
    assert.equal(entry.sourceKind, "seed", `sourceKind 必须为 seed: ${entry.id}`);
    assert.ok(typeof entry.confidence === "number" && entry.confidence >= 0 && entry.confidence <= 1);

    assert.ok(Array.isArray(entry.aliases) && entry.aliases.length >= 1 && entry.aliases.length <= 12, `${entry.id} aliases 数量超界或为空`);
    assert.ok(Array.isArray(entry.entities) && entry.entities.length >= 1 && entry.entities.length <= 10, `${entry.id} entities 数量超界或为空`);
    assert.ok(Array.isArray(entry.associations) && entry.associations.length >= 2 && entry.associations.length <= 16, `${entry.id} associations 数量超界或为空`);

    assert.ok(typeof entry.meaning === "string" && entry.meaning.length > 0 && codepointLength(entry.meaning) <= 120, `${entry.id} meaning 超长或为空`);
    assert.ok(typeof entry.usageHint === "string" && entry.usageHint.length > 0 && codepointLength(entry.usageHint) <= 80, `${entry.id} usageHint 超长或为空`);
    if (entry.firstSeen !== undefined && entry.firstSeen !== null) {
      assert.ok(typeof entry.firstSeen === "string" && codepointLength(entry.firstSeen) <= 20, `${entry.id} firstSeen 超长`);
    }

    const fieldsToScan = [
      entry.id,
      entry.canonicalName,
      entry.meaning,
      entry.usageHint,
      ...entry.aliases,
      ...entry.entities,
      ...entry.associations,
    ];
    for (const val of fieldsToScan) {
      assert.ok(!BIDI_RE.test(val) && !ZERO_WIDTH_RE.test(val), `${entry.id} 含隐藏符`);
      assert.ok(!URL_RE.test(val), `${entry.id} 含 URL`);
      assert.ok(!PRIVACY_NUMBER_RE.test(val), `${entry.id} 含疑似隐私数字`);
    }
  }

  const requiredNames = [
    "朝鲜太阳梗",
    "科比直升机",
    "丁真雪豹电子烟",
    "雷军爽文",
    "蔡徐坤两年半",
    "哈基米",
    "红温",
    "草台班子",
    "牢大",
    "抽象圣经",
    "疯狂星期四",
    "遥遥领先",
    "尊嘟假嘟",
    "小镇做题家",
    "电子木鱼",
  ];
  for (const name of requiredNames) {
    assert.ok(canonicalNames.has(name), `缺少必需核心种子词条：${name}`);
  }

  const koreaSun = entries.find((e) => e.canonicalName === "朝鲜太阳梗")!;
  assert.ok(koreaSun.entities.includes("金正恩") && koreaSun.entities.includes("朝鲜"));
  for (const assoc of ["太阳", "升温", "放晴", "恩情"]) {
    assert.ok(koreaSun.associations.includes(assoc), `朝鲜太阳梗缺少关联意象：${assoc}`);
  }
});

test("子进程 CLI：--seed --no-embed 幂等、--stats 准确、--search 命中朝鲜太阳梗 high、--rollback 恢复快照", async () => {
  const dbPath = join(WORK, "cli-basic.db");

  const helpRes = await runSlangCli(["--help"], { SLANG_DB_PATH: dbPath });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--probe/);
  assert.match(helpRes.stdout, /--seed/);
  assert.match(helpRes.stdout, /--search/);
  assert.match(helpRes.stdout, /--sync/);
  assert.match(helpRes.stdout, /--stats/);
  assert.match(helpRes.stdout, /--rollback/);

  const seed1 = await runSlangCli(["--seed", "--no-embed"], { SLANG_DB_PATH: dbPath });
  assert.equal(seed1.status, 0, seed1.stderr);
  assert.match(seed1.stdout, /docker compose exec fish node scripts\/slang\.ts/);
  assert.match(seed1.stdout, /meta\.vectors_rev/);

  const seed2 = await runSlangCli(["--seed", "--no-embed"], { SLANG_DB_PATH: dbPath });
  assert.equal(seed2.status, 0, seed2.stderr);

  const seedEntries = JSON.parse(readFileSync(SEED_PATH, "utf8")) as SlangEntryInput[];
  const statsRes = await runSlangCli(["--stats"], { SLANG_DB_PATH: dbPath });
  assert.equal(statsRes.status, 0, statsRes.stderr);
  assert.ok(statsRes.stdout.includes(String(seedEntries.length)), `stats 应包含总数 ${seedEntries.length}:\n${statsRes.stdout}`);

  const searchRes = await runSlangCli(
    ["--search", "金正恩访华 华北普遍升温", "--entities", "金正恩", "--clues", "访华,升温"],
    { SLANG_DB_PATH: dbPath },
  );
  assert.equal(searchRes.status, 0, searchRes.stderr);
  const searchOut = searchRes.stdout;
  assert.match(searchOut, /朝鲜太阳梗/);
  assert.match(searchOut, /matchLevel:\s*high/);
  assert.match(searchOut, /bridgeMatched:\s*true/);

  // 制造一条修改历史并通过 --rollback 回滚
  const store = new SlangStore(dbPath);
  const original = store.findByCanonicalName("朝鲜太阳梗")!;
  store.upsertEntry(
    {
      ...original,
      meaning: "临时被改坏的释义",
    },
    {
      entity_alias: l2Normalize([1, 0, 0, 0]),
      association: l2Normalize([1, 0, 0, 0]),
      meaning: l2Normalize([1, 0, 0, 0]),
    },
    "test_mutation",
  );
  store.close();

  const rollbackRes = await runSlangCli(["--rollback", original.id], { SLANG_DB_PATH: dbPath });
  assert.equal(rollbackRes.status, 0, rollbackRes.stderr);
  assert.match(rollbackRes.stdout, /docker compose exec fish node scripts\/slang\.ts/);

  const verifyStore = new SlangStore(dbPath);
  try {
    const restored = verifyStore.getEntry(original.id)!;
    assert.equal(restored.meaning, original.meaning);
    // 无 embedding key 时 rollback 不传 vectors，store 清空旧向量防漂移 (C4)
    assert.equal(verifyStore.searchVectors(l2Normalize([1, 0, 0, 0]), 5).length, 0);
  } finally {
    verifyStore.close();
  }
});

test("子进程 CLI：--probe、--seed（带向量）、--sync 与 --rollback（重算向量）脱敏且事务外算向量", async () => {
  const secretKey = "sk-slang-test-secret-do-not-leak-987654";
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/embeddings") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { input: string[]; dimensions?: number };
        const dim = parsed.dimensions ?? 64;
        const data = parsed.input.map((text, index) => {
          const isSyncNew = text.includes("抽象新词测试");
          const vec = Array.from({ length: dim }, (_, i) =>
            isSyncNew ? (i === 1 ? 1 : 0) : (i === 0 ? 1 : 0),
          );
          return { index, embedding: vec };
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data,
          usage: { prompt_tokens: parsed.input.length * 3, total_tokens: parsed.input.length * 3 },
        }));
      });
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "close",
      });
      const payload = JSON.stringify({
        entries: [
          {
            canonical_name: "抽象新词测试",
            kind: "slang",
            aliases: ["测试黑话"],
            entities: ["测试实体"],
            associations: ["测试", "玩梗"],
            meaning: "用于子进程同步测试的互联网黑话释义",
            usage_hint: "测试场景调侃使用",
            volatility: "ephemeral",
            first_seen: "2026-11",
            confidence: 0.9,
          },
        ],
        ignored_miss_ids: [],
      });
      const first = {
        id: "sync-test-1",
        object: "chat.completion.chunk",
        model: "mock-chat",
        choices: [{ index: 0, delta: { role: "assistant", content: payload }, finish_reason: null }],
      };
      const done = {
        id: "sync-test-1",
        object: "chat.completion.chunk",
        model: "mock-chat",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      };
      res.write(`data: ${JSON.stringify(first)}\n\n`);
      res.write(`data: ${JSON.stringify(done)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/v2/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          code: 200,
          message: "ok",
          data: [{ title: "测试实体什么梗爆火" }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const tempRoot = mkdtempSync(join(WORK, "fake-root-"));
  try {
    mkdirSync(join(tempRoot, "config"), { recursive: true });
    writeFileSync(
      join(tempRoot, "config", "models.json"),
      JSON.stringify({
        models: {
          main: { provider: "mock", model: "mock-chat" },
          embedding: { provider: "dashscope", model: "text-embedding-v4", dimensions: 64 },
        },
        providers: {
          mock: {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            models: [{ id: "mock-chat", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
          },
          dashscope: { api: "openai-completions", baseUrl: `http://127.0.0.1:${addr.port}/v1`, models: [{ id: "text-embedding-v4" }] },
        },
      }),
    );
    writeFileSync(
      join(tempRoot, "config", "auth.json"),
      JSON.stringify({
        mock: { type: "api_key", key: "sk-mock-chat-key" },
        dashscope: { type: "api_key", key: secretKey },
      }),
      { mode: 0o600 },
    );

    const miniSeedPath = join(tempRoot, "mini-seed.json");
    const seedEntries = (JSON.parse(readFileSync(SEED_PATH, "utf8")) as SlangEntryInput[]).slice(0, 3);
    writeFileSync(miniSeedPath, JSON.stringify(seedEntries, null, 2));

    const dbPath = join(tempRoot, "var", "slang.db");
    const syncLogPath = join(tempRoot, "var", "slang-sync.jsonl");
    const env = {
      YUGANG_ROOT: tempRoot,
      PROMPT_ROOT: join(ROOT, "prompt"),
      // tempRoot 下没有 agents/，独立画图 Agent 显式指回仓库本体（否则 AGENTS_ROOT 缺省落 tempRoot/agents 报缺文件）
      AGENTS_ROOT: join(ROOT, "agents"),
      SLANG_DB_PATH: dbPath,
      SLANG_SYNC_LOG_PATH: syncLogPath,
      SIXTY_BASE_URL: `http://127.0.0.1:${addr.port}`,
    };

    const probeRes = await runSlangCliAsync(["--probe"], env);
    assert.equal(probeRes.status, 0, probeRes.stderr);
    assert.match(probeRes.stdout, /text-embedding-v4/);
    assert.match(probeRes.stdout, /64/);
    assert.ok(!probeRes.stdout.includes(secretKey) && !probeRes.stderr.includes(secretKey), "--probe 不得泄露 key");

    const seedRes = await runSlangCliAsync(["--seed", miniSeedPath], env);
    assert.equal(seedRes.status, 0, seedRes.stderr);

    const store = new SlangStore(dbPath);
    const first = store.getEntry(seedEntries[0]!.id)!;
    assert.equal(store.stats().vectorizedEntries, 3);
    store.upsertEntry({ ...first, meaning: "被改动待回滚" }, undefined, "mutation");
    assert.equal(store.stats().vectorizedEntries, 2);
    store.close();

    const rollbackRes = await runSlangCliAsync(["--rollback", first.id], env);
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr);

    const afterRollback = new SlangStore(dbPath);
    try {
      assert.equal(afterRollback.getEntry(first.id)!.meaning, first.meaning);
      assert.equal(afterRollback.stats().vectorizedEntries, 3, "有 embedder 时 rollback 应重算并写回三视图向量");
    } finally {
      afterRollback.close();
    }

    const syncRes = await runSlangCliAsync(["--sync"], env);
    assert.equal(syncRes.status, 0, syncRes.stderr);
    assert.match(syncRes.stdout, /SlangSyncReport/);
    assert.match(syncRes.stdout, /ingested:\s*1/);
    assert.match(syncRes.stdout, /docker compose exec fish node scripts\/slang\.ts/);

    // --sync 终端必须打印 token 消耗汇总（mock LLM usage: in=100 out=20 total=120；embedding 3 token/条）
    assert.match(syncRes.stdout, /slang sync 完成：/);
    assert.match(syncRes.stdout, /llm\(req=1 in=100 out=20 cache=\d+ total=120\) embed\(req=\d+ texts=\d+ tokens=\d+\) \d+ms/);

    // 同步历史日志：trigger=cli、ok=true、report 与 token 消耗落盘留痕
    const syncRecords = readFileSync(syncLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const lastSync = syncRecords.at(-1);
    assert.equal(lastSync.trigger, "cli");
    assert.equal(lastSync.ok, true);
    assert.equal(lastSync.report.ingested, 1);
    assert.equal(lastSync.tokens.llm.requests, 1);
    assert.equal(lastSync.tokens.llm.total, 120);
    assert.ok(lastSync.tokens.embed.requests >= 1);
    assert.ok(lastSync.tokens.embed.totalTokens > 0);
    assert.equal(lastSync.tokens.embed.totalTokens, lastSync.tokens.embed.texts * 3);

    // 日账本：system:slang 与 system:slang-embed 桶均写入 tempRoot/var/usage/<day>/usage.jsonl
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const usageRows = readFileSync(join(tempRoot, "var", "usage", day, "usage.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l));
    const slangRows = usageRows.filter((r) => r.chat === "system:slang");
    const embedRows = usageRows.filter((r) => r.chat === "system:slang-embed");
    assert.ok(slangRows.length >= 1, "--sync 应写 system:slang 日账本");
    assert.equal(slangRows.reduce((s, r) => s + r.total, 0), 120);
    assert.ok(embedRows.length >= 1, "--sync 应写 system:slang-embed 日账本");
    assert.equal(
      embedRows.reduce((s, r) => s + r.total, 0),
      lastSync.tokens.embed.totalTokens,
    );

    // --stats 展示最近一次同步的 token 消耗摘要
    const statsRes2 = await runSlangCliAsync(["--stats"], env);
    assert.equal(statsRes2.status, 0, statsRes2.stderr);
    assert.match(statsRes2.stdout, /lastSyncTokens: day=\d{4}-\d{2}-\d{2} llmTotal=120 embedTokens=\d+ \(trigger=cli, ok=true\)/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CLI --import-chime: 本地数据集 --no-embed --skip-llm 进程内导入与断点续传", async () => {
  const dbPath = join(WORK, "cli-chime.db");
  const dataPath = join(WORK, "chime-mini.json");
  writeFileSync(
    dataPath,
    JSON.stringify([
      { meme: "哈基米", meaning: "可爱小猫的代称，源自动画插曲空耳", origin: "赛马娘", examples: ["哈基米哈基米"], type: "动物" },
      { meme: "栓Q", meaning: "thank you 的谐音空耳，表示无语", origin: "短视频博主", examples: ["我真的栓Q"] },
      { meme: "哈基米", meaning: "重复条目应被去重" },
    ]),
    "utf8",
  );

  const helpRes = await runSlangCli(["--help"], { SLANG_DB_PATH: dbPath });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--import-chime/);

  const res = await runSlangCli(["--import-chime", dataPath, "--no-embed", "--skip-llm"], {
    SLANG_DB_PATH: dbPath,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WikiImportReport:/);
  assert.match(res.stdout, /total:\s+2/);
  assert.match(res.stdout, /ingested:\s+2/);
  assert.match(res.stdout, /meta\.vectors_rev/);

  const store = new SlangStore(dbPath);
  try {
    const entry = store.findByCanonicalName("哈基米");
    assert.ok(entry);
    assert.match(entry!.id, /^wiki-chime-[0-9a-f]{12}$/);
    assert.equal(entry!.sourceKind, "wiki");
    assert.equal(entry!.volatility, "evergreen");
    assert.equal(entry!.confidence, 0.85);
    assert.ok(store.findByCanonicalName("栓Q"));
  } finally {
    store.close();
  }

  // 再次运行：--no-embed 下已有 wiki 条目视为完整，秒级断点续传全部跳过
  const rerun = await runSlangCli(["--import-chime", dataPath, "--no-embed", "--skip-llm"], {
    SLANG_DB_PATH: dbPath,
  });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /skipped:\s+2/);
  assert.match(rerun.stdout, /ingested:\s+0/);
});

test("CLI：--clean-broad-tags --dry-run 只预览不写库，去掉 --dry-run 才真正清洗", async () => {
  const dbPath = join(WORK, "cli-clean-broad.db");
  const store = new SlangStore(dbPath);
  store.upsertEntry({
    id: "dirty-entry",
    canonicalName: "哈基米",
    kind: "slang",
    aliases: ["哔哩哔哩", ".jpg", "蜂蜜猫"],
    entities: ["B站", "猫"],
    associations: ["猫", "表情包", "可爱"],
    meaning: "猫咪代称",
    usageHint: "称呼可爱的猫",
    volatility: "seasonal",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "seed",
  });
  store.upsertEntry({
    id: "clean-entry",
    canonicalName: "遥遥领先",
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: "释义",
    usageHint: "",
    volatility: "seasonal",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "seed",
  });
  store.close();

  const helpRes = await runSlangCli(["--help"], { SLANG_DB_PATH: dbPath });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--clean-broad-tags/);

  const dry = await runSlangCli(["--clean-broad-tags", "--dry-run"], { SLANG_DB_PATH: dbPath });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /--dry-run，未写库/);
  assert.match(dry.stdout, /扫描条数：2/);
  assert.match(dry.stdout, /变更条数：1/);
  assert.match(dry.stdout, /清理 tag 总数：5/);
  assert.match(dry.stdout, /哈基米 \[dirty-entry\] 剔除 5 项/);

  const afterDry = new SlangStore(dbPath);
  try {
    assert.deepEqual(afterDry.getEntry("dirty-entry")!.aliases, ["哔哩哔哩", ".jpg", "蜂蜜猫"], "dry-run 不得写库");
  } finally {
    afterDry.close();
  }

  const wet = await runSlangCli(["--clean-broad-tags"], { SLANG_DB_PATH: dbPath });
  assert.equal(wet.status, 0, wet.stderr);
  assert.match(wet.stdout, /变更条数：1/);
  const after = new SlangStore(dbPath);
  try {
    const cleaned = after.getEntry("dirty-entry")!;
    assert.deepEqual(cleaned.aliases, ["蜂蜜猫"]);
    assert.deepEqual(cleaned.entities, ["猫"]);
    assert.deepEqual(cleaned.associations, ["可爱"]);
    assert.equal(after.getEntry("clean-entry")!.canonicalName, "遥遥领先");
  } finally {
    after.close();
  }
});

test("CLI：--rebuild-edges 建边并输出枢纽词条样例", async () => {
  const dbPath = join(WORK, "cli-edges.db");
  const store = new SlangStore(dbPath);
  store.upsertEntry({
    id: "edge-a",
    canonicalName: "哈基米",
    kind: "slang",
    aliases: [],
    entities: [],
    associations: ["可爱"],
    meaning: "猫咪代称。相关条目：蜂蜜猫",
    usageHint: "称呼可爱的猫",
    volatility: "evergreen",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "manual",
  });
  store.upsertEntry({
    id: "edge-b",
    canonicalName: "蜂蜜猫",
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: "哈基米的别称",
    usageHint: "同哈基米",
    volatility: "evergreen",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "manual",
  });
  store.close();

  const helpRes = await runSlangCli(["--help"], { SLANG_DB_PATH: dbPath });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--rebuild-edges/);
  assert.match(helpRes.stdout, /--re-enrich-broken/);

  const res = await runSlangCli(["--rebuild-edges"], { SLANG_DB_PATH: dbPath });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /edges:\s*2/);
  assert.match(res.stdout, /entriesWithEdges:\s*2/);
  assert.match(res.stdout, /枢纽词条（边数 Top 10）/);
  assert.match(res.stdout, /哈基米 \[edge-a\] edges=1/);
  assert.match(res.stdout, /蜂蜜猫 \[edge-b\] edges=1/);
  assert.match(res.stdout, /docker compose exec fish node scripts\/slang\.ts/);

  const verify = new SlangStore(dbPath);
  try {
    assert.equal(verify.stats().edgeCount, 2);
  } finally {
    verify.close();
  }
});

test("CLI：--clean-broad-tags --no-embed 清 tag、清旧向量、保命中计数并重建边", async () => {
  const dbPath = join(WORK, "cli-clean-noembed.db");
  const store = new SlangStore(dbPath);
  store.upsertEntry(
    {
      id: "dirty-entry",
      canonicalName: "哈基米",
      kind: "slang",
      aliases: ["哔哩哔哩", ".jpg", "蜂蜜猫"],
      entities: ["B站", "猫", "蜂蜜猫"],
      associations: ["猫", "表情包", "可爱"],
      meaning: "猫咪代称",
      usageHint: "称呼可爱的猫",
      volatility: "seasonal",
      firstSeen: "2024-05",
      confidence: 0.9,
      sourceKind: "seed",
    },
    {
      entity_alias: l2Normalize([1, 0, 0, 0]),
      association: l2Normalize([1, 0, 0, 0]),
      meaning: l2Normalize([1, 0, 0, 0]),
    },
    "test_seed",
  );
  store.upsertEntry({
    id: "target-entry",
    canonicalName: "蜂蜜猫",
    kind: "slang",
    aliases: [],
    entities: [],
    associations: [],
    meaning: "哈基米的别称",
    usageHint: "同哈基米",
    volatility: "evergreen",
    firstSeen: null,
    confidence: 0.9,
    sourceKind: "manual",
  });
  store.recordHit("dirty-entry");
  store.recordHit("dirty-entry");
  assert.equal(store.hasVectors("dirty-entry"), true);
  store.close();

  const res = await runSlangCli(["--clean-broad-tags", "--no-embed"], { SLANG_DB_PATH: dbPath });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /变更条数：1/);
  assert.match(res.stdout, /清理 tag 总数：5/);
  assert.match(res.stdout, /旧向量已清空防漂移/);
  assert.match(res.stdout, /边重建：edges=2 entriesWithEdges=2/);

  const after = new SlangStore(dbPath);
  try {
    const cleaned = after.getEntry("dirty-entry")!;
    assert.deepEqual(cleaned.aliases, ["蜂蜜猫"]);
    assert.deepEqual(cleaned.entities, ["猫", "蜂蜜猫"]);
    assert.deepEqual(cleaned.associations, ["可爱"]);
    assert.equal(cleaned.confidence, 0.9);
    assert.equal(cleaned.sourceKind, "seed");
    assert.equal(cleaned.volatility, "seasonal");
    assert.equal(cleaned.firstSeen, "2024-05");
    assert.equal(cleaned.hitCount, 2, "清洗不得丢命中计数");
    assert.equal(after.hasVectors("dirty-entry"), false, "--no-embed 应清空旧向量防漂移");
    assert.equal(after.stats().edgeCount, 2, "清洗后 entities 引用蜂蜜猫应建双向边");
  } finally {
    after.close();
  }
});

test("CLI：--re-enrich-broken --dry-run 只扫描不调 LLM 不写库", async () => {
  const dbPath = join(WORK, "cli-re-enrich-dry.db");
  const base = {
    kind: "slang" as const,
    aliases: [],
    volatility: "evergreen" as const,
    firstSeen: null,
    confidence: 0.85,
    sourceKind: "wiki" as const,
  };
  const store = new SlangStore(dbPath);
  store.upsertEntry({
    ...base,
    id: "broken-empty",
    canonicalName: "空字段梗",
    entities: [],
    associations: [],
    meaning: "正常释义",
    usageHint: "有用法",
  });
  store.upsertEntry({
    ...base,
    id: "broken-noise",
    canonicalName: "模板噪声梗",
    entities: ["实体"],
    associations: ["意象"],
    meaning: "【用语信息】欢迎正在阅读这个条目的您协助编辑",
    usageHint: "有用法",
  });
  store.upsertEntry({
    ...base,
    id: "healthy",
    canonicalName: "完整梗",
    entities: ["实体"],
    associations: ["意象"],
    meaning: "完整释义",
    usageHint: "有用法",
  });
  store.close();

  const res = await runSlangCli(["--re-enrich-broken", "--dry-run"], { SLANG_DB_PATH: dbPath });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--dry-run，不调 LLM、不写库/);
  assert.match(res.stdout, /扫描总数：3/);
  assert.match(res.stdout, /半成品条数：2/);
  assert.match(res.stdout, /空字段梗 \[broken-empty\]：entities\/associations 全空/);
  assert.match(res.stdout, /模板噪声梗 \[broken-noise\]：meaning 含 wiki 模板噪声/);
  assert.doesNotMatch(res.stdout, /完整梗 \[healthy\]/);

  const after = new SlangStore(dbPath);
  try {
    assert.equal(after.getEntry("broken-noise")!.meaning, "【用语信息】欢迎正在阅读这个条目的您协助编辑", "dry-run 不得写库");
    assert.deepEqual(after.getEntry("broken-empty")!.entities, []);
    assert.equal(after.stats().edgeCount, 0, "dry-run 不得建边");
  } finally {
    after.close();
  }
});

// ── --report：召回评估报表（严格只读）──────────────────────────────────────

function buildReportFixture(name: string): { home: string; slangDbPath: string; fishDbPath: string } {
  const home = join(WORK, name);
  mkdirSync(home, { recursive: true });
  const slangDbPath = join(home, "slang.db");
  const fishDbPath = join(home, "fish.db");
  const store = new SlangStore(slangDbPath);
  store.upsertEntry({
    id: "rpt-a",
    canonicalName: "泰酷辣",
    kind: "slang",
    aliases: [],
    entities: ["演唱会"],
    associations: [],
    meaning: "太酷了的谐音",
    usageHint: "夸人",
    volatility: "evergreen",
    confidence: 0.9,
    sourceKind: "seed",
  });
  store.close();
  const db = new DatabaseSync(fishDbPath);
  db.exec(`CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT`);
  const msg = {
    role: "user",
    content: "泰酷辣是什么意思\n[热梗参考]（宿主自动补充的背景提示，仅供参考，自然接话即可，不必生硬科普）：\n- 泰酷辣：太酷了的谐音（夸人）",
    timestamp: Date.now(),
  };
  db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (1, 1, NULL, 1, ?)").run(
    JSON.stringify({ model: [msg] }),
  );
  db.close();
  return { home, slangDbPath, fishDbPath };
}

test("--report --json 输出结构化报表且不改任何 DB 文件", async () => {
  const { home, slangDbPath, fishDbPath } = buildReportFixture("report-json");
  const fishBefore = readFileSync(fishDbPath);
  const slangBefore = readFileSync(slangDbPath);
  const res = await runSlangCli(["--report", "--json"], {
    YUGANG_HOME: home,
    SLANG_DB_PATH: slangDbPath,
    SLANG_SYNC_LOG_PATH: join(home, "slang-sync.jsonl"),
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout) as {
    days: number;
    daily: unknown[];
    totals: { userRounds: number; prematchRounds: number; prematchEntries: number };
    prematchTerms: { term: string; count: number; sample: string }[];
    library: { activeEntries: number };
    window: { fromDay: string; toDay: string };
  };
  assert.equal(report.days, 3);
  assert.equal(report.daily.length, 3);
  assert.equal(report.totals.userRounds, 1);
  assert.equal(report.totals.prematchRounds, 1);
  assert.equal(report.totals.prematchEntries, 1);
  assert.equal(report.prematchTerms[0]!.term, "泰酷辣");
  assert.equal(report.prematchTerms[0]!.sample, "泰酷辣是什么意思");
  assert.equal(report.library.activeEntries, 1);
  assert.deepEqual(readFileSync(fishDbPath), fishBefore, "--report 不得写 fish.db");
  assert.deepEqual(readFileSync(slangDbPath), slangBefore, "--report 不得写 slang.db");
});

test("--report 文本报表与 --days 生效", async () => {
  const { home, slangDbPath } = buildReportFixture("report-text");
  const env = {
    YUGANG_HOME: home,
    SLANG_DB_PATH: slangDbPath,
    SLANG_SYNC_LOG_PATH: join(home, "slang-sync.jsonl"),
  };
  const res = await runSlangCli(["--report", "--days", "1"], env);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /热梗百科召回评估（近 1 天/);
  assert.match(res.stdout, /【词库底盘】/);
  assert.match(res.stdout, /【按天召回总览】/);
  assert.match(res.stdout, /泰酷辣 ×1/);
});

test("--report 非法 --days 与缺库均以退出码 1 明确报错", async () => {
  const { home, slangDbPath } = buildReportFixture("report-errors");
  const env = {
    YUGANG_HOME: home,
    SLANG_DB_PATH: slangDbPath,
    SLANG_SYNC_LOG_PATH: join(home, "slang-sync.jsonl"),
  };
  for (const days of ["0", "31", "abc"]) {
    const res = await runSlangCli(["--report", "--days", days], env);
    assert.equal(res.status, 1, `--days ${days} 应拒绝`);
    assert.match(res.stderr, /--days/);
  }
  const noValue = await runSlangCli(["--report", "--days"], env);
  assert.equal(noValue.status, 1);
  assert.match(noValue.stderr, /--days/);

  const emptyHome = join(WORK, "report-no-fish");
  mkdirSync(emptyHome, { recursive: true });
  const noFish = await runSlangCli(["--report"], { ...env, YUGANG_HOME: emptyHome });
  assert.equal(noFish.status, 1);
  assert.match(noFish.stderr, /fish\.db 不存在/);

  const noSlang = await runSlangCli(["--report"], { ...env, SLANG_DB_PATH: join(home, "absent-slang.db") });
  assert.equal(noSlang.status, 1);
  assert.match(noSlang.stderr, /slang\.db 不存在/);
});

test("--help 登记 --report 子命令", async () => {
  const res = await runSlangCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--report \[--days N\] \[--json\]/);
});

test("子进程 CLI 冒烟：import.meta.main 直跑 --stats 退出码 0 且不污染宿主 var/slang.db", () => {
  const dbPath = join(WORK, "cli-smoke.db");
  const syncLogPath = join(WORK, "cli-smoke-sync.jsonl");
  const res = spawnSync(process.execPath, [CLI_PATH, "--stats"], {
    cwd: ROOT,
    env: { ...process.env, SLANG_DB_PATH: dbPath, SLANG_SYNC_LOG_PATH: syncLogPath },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /totalEntries:\s*0/);
  assert.ok(res.stdout.includes(dbPath), `stats 应输出隔离 dbPath:\n${res.stdout}`);
  const afterMtime = existsSync(ROOT_SLANG_DB) ? statSync(ROOT_SLANG_DB).mtimeMs : undefined;
  assert.equal(afterMtime, ROOT_SLANG_DB_BEFORE, "子进程冒烟不得创建或改写仓库根 var/slang.db");
});
