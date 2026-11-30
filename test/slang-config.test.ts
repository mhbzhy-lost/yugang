/**
 * slang 热配置（fish.config.json 受控字段）：校验、默认合并、热加载、凭据防御、config 工具点路径与文档同步。
 *
 * 参照 test/draw-remote-config.test.ts，在首次 import 业务模块前将 YUGANG_FISH_CONFIG 指到临时目录，
 * 绝不碰仓库根的 fish.config.json。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-cfg-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;

const {
  SLANG_DEFAULTS,
  SLANG_HOTLIST_SOURCES,
  FISH_CONFIG_FIELDS,
  createConfigLoader,
  loadFishConfig,
} = await import("../src/fish-config.ts");
const { FISH_CONFIG_PATH } = await import("../src/paths.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
delete process.env.YUGANG_FISH_CONFIG;

after(() => rmSync(WORK, { recursive: true, force: true }));

type FieldCheck = import("../src/fish-config.ts").FieldCheck;

const DEFAULT_SOURCES = ["weibo_hot", "baidu_hot", "zhihu_hot", "bili_hot"];
const DEFAULT_BLOCK = {
  enabled: true,
  syncSlots: ["03:30"],
  hotlistSources: DEFAULT_SOURCES,
  maxMissPerSync: 20,
};

function spec() {
  const found = FISH_CONFIG_FIELDS.find((field) => field.name === "slang");
  assert.ok(found, "FISH_CONFIG_FIELDS 里没有 slang");
  return found;
}

function problemsOf(raw: unknown): string[] {
  const result = spec().check(raw);
  assert.ok(result.ok, `应当整体合法：${JSON.stringify(raw)}`);
  return result.problems ?? [];
}

function reasonOf(raw: unknown): string {
  const result = spec().check(raw);
  assert.equal(result.ok, false, `应当整块拒绝：${JSON.stringify(raw)}`);
  return (result as Extract<FieldCheck, { ok: false }>).reason;
}

function assertSameProblems(actual: string[], expected: string[]): void {
  for (const wanted of expected) assert.ok(actual.includes(wanted), `缺少告警「${wanted}」，实际：${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, `告警条数对不上，实际：${JSON.stringify(actual)}`);
}

function writeConfig(json: unknown): void {
  writeFileSync(CONFIG_PATH, `${JSON.stringify(json, null, 2)}\n`);
}

function fileConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
}

function bumpMtime(): void {
  const later = (Date.now() + 60_000) / 1000;
  utimesSync(CONFIG_PATH, later, later);
}

const MASTER = "1";
const PRIVATE_CONVERSATION = "conv-private-master";

const api = {
  conversationId: PRIVATE_CONVERSATION,
  callId: "call_test",
  snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
} as never;

type ConfigTool = NonNullable<ReturnType<typeof createConfigTool>>;

function makeConfigTool(): ConfigTool {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot: WORK,
    master: MASTER,
    chatKeyOf: (conversationId) => (conversationId === PRIVATE_CONVERSATION ? `qq:private:${MASTER}` : "qq:group:42"),
    triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
    modelsPath: join(WORK, "models.json"),
  });
  assert.ok(tool, "配了 master 才有 config 工具");
  return tool;
}

async function runSet(tool: ConfigTool, field: string, value: unknown): Promise<string> {
  const result = (await tool.execute({ action: "set", field, value } as never, api, {} as never)) as {
    output: { type: string; text: string }[];
  };
  return result.output.map((item) => item.text).join("\n");
}

async function setRejection(tool: ConfigTool, field: string, value: unknown): Promise<string> {
  try {
    await runSet(tool, field, value);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return assert.fail(`config set ${field} 应当被拒绝`);
}

test("缺省：loadFishConfig() 的 slang 等于冻结默认配置", () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "config 工具写盘路径必须已指到临时目录");
  rmSync(CONFIG_PATH, { force: true });
  const { config, source, problems } = loadFishConfig();
  assert.equal(source, "default");
  assert.deepEqual(problems, []);
  assert.deepEqual(config.slang, DEFAULT_BLOCK);
  assert.deepEqual([...SLANG_HOTLIST_SOURCES], DEFAULT_SOURCES);
  assert.equal(config.slang, SLANG_DEFAULTS);
  assert.equal(spec().effect, "hot");

  assert.equal(Object.isFrozen(SLANG_DEFAULTS), true);
  assert.equal(Object.isFrozen(SLANG_DEFAULTS.syncSlots), true);
  assert.equal(Object.isFrozen(SLANG_DEFAULTS.hotlistSources), true);
  assert.throws(() => {
    (SLANG_DEFAULTS as { enabled: boolean }).enabled = false;
  }, TypeError);
});

test("局部覆盖与空 syncSlots：只写到的字段生效，其余合并保留默认值；syncSlots=[] 合法", () => {
  writeConfig({ slang: { enabled: false } });
  const disabled = loadFishConfig();
  assert.deepEqual(disabled.problems, []);
  assert.deepEqual(disabled.config.slang, { ...DEFAULT_BLOCK, enabled: false });

  writeConfig({ slang: { syncSlots: [] } });
  const noSync = loadFishConfig();
  assert.deepEqual(noSync.problems, []);
  assert.deepEqual(noSync.config.slang, { ...DEFAULT_BLOCK, syncSlots: [] });

  writeConfig({ slang: { syncSlots: ["03:30", "15:00", "03:30"], hotlistSources: ["weibo_hot", "bili_hot"], maxMissPerSync: 10 } });
  const custom = loadFishConfig();
  assert.deepEqual(custom.problems, []);
  assert.deepEqual(custom.config.slang, {
    enabled: true,
    syncSlots: ["03:30", "15:00"],
    hotlistSources: ["weibo_hot", "bili_hot"],
    maxMissPerSync: 10,
  });
});

test("config set slang：真实点路径写入 slang.maxMissPerSync 等子键成功并保留其余默认值", async () => {
  const tool = makeConfigTool();

  rmSync(CONFIG_PATH, { force: true });
  const first = await runSet(tool, "slang.maxMissPerSync", 10);
  assert.match(first, /已把 slang 改成/);
  assert.match(first, /热加载/);
  assert.doesNotMatch(first, /需重启/);
  assert.deepEqual(fileConfig().slang, { ...DEFAULT_BLOCK, maxMissPerSync: 10 });
  assert.equal(loadFishConfig().config.slang.maxMissPerSync, 10);
  assert.equal(loadFishConfig().config.slang.enabled, true);

  await runSet(tool, "slang.enabled", "false");
  assert.deepEqual(fileConfig().slang, { ...DEFAULT_BLOCK, enabled: false, maxMissPerSync: 10 });

  await runSet(tool, "slang.syncSlots", "[]");
  assert.deepEqual(fileConfig().slang, { ...DEFAULT_BLOCK, enabled: false, syncSlots: [], maxMissPerSync: 10 });

  await runSet(tool, "slang.hotlistSources", ["weibo_hot", "zhihu_hot"]);
  assert.deepEqual(fileConfig().slang, {
    enabled: false,
    syncSlots: [],
    hotlistSources: ["weibo_hot", "zhihu_hot"],
    maxMissPerSync: 10,
  });

  // 整块替换 + 热加载验证
  const loader = createConfigLoader({ path: CONFIG_PATH });
  assert.equal(loader().config.slang.maxMissPerSync, 10);
  await runSet(tool, "slang", JSON.stringify({ syncSlots: ["04:15"], maxMissPerSync: 30 }));
  bumpMtime();
  const reloaded = loader();
  assert.deepEqual(reloaded.config.slang, {
    enabled: true,
    syncSlots: ["04:15"],
    hotlistSources: DEFAULT_SOURCES,
    maxMissPerSync: 30,
  });
});

test("凭据防御：块内出现 apiKey / key / token / secret / access / refresh 任意键时整块拒绝且不落盘", async () => {
  for (const word of ["apiKey", "API_KEY", "key", "token", "access_token", "access", "refresh", "secret", "clientSecret"]) {
    assert.equal(
      reasonOf({ ...DEFAULT_BLOCK, [word]: "sk-leak" }),
      `slang.${word} 不得写入 fish.config.json，凭据放 config/auth.json`,
    );
    assert.equal(
      reasonOf({ enabled: true, nested: { [word]: "sk-leak" } }),
      `slang.nested.${word} 不得写入 fish.config.json，凭据放 config/auth.json`,
    );
  }

  writeConfig({ slang: { enabled: false, maxMissPerSync: 15 } });
  const tool = makeConfigTool();
  const before = readFileSync(CONFIG_PATH, "utf8");

  assert.match(await setRejection(tool, "slang.apiKey", "sk-x"), /^slang\.apiKey 的值不合法：slang\.apiKey 不得写入 fish\.config\.json/);
  assert.match(await setRejection(tool, "slang", JSON.stringify({ enabled: true, token: "tok-1" })), /slang\.token 不得写入 fish\.config\.json/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
  assert.equal(existsSync(`${CONFIG_PATH}.tmp`), false);

  writeConfig({ slang: { enabled: false, secret: "s3cr3t" } });
  const loaded = loadFishConfig();
  assert.deepEqual(loaded.config.slang, DEFAULT_BLOCK);
  assert.equal(loaded.problems.length, 1);
  assert.equal(loaded.problems[0], "slang.secret 不得写入 fish.config.json，凭据放 config/auth.json，已忽略");
});

test("越界与非法校验：maxMissPerSync / checkTimeOfDay / hotlistSources 告警回默认，全非法整块拒绝", async () => {
  // 全非法单独出现：整块拒绝
  for (const bad of [
    { maxMissPerSync: 0 },
    { maxMissPerSync: 51 },
    { maxMissPerSync: "abc" },
    { syncSlots: ["3:30"] },
    { syncSlots: ["25:00"] },
    { syncSlots: "03:30" },
    { hotlistSources: ["unknown_source"] },
    { hotlistSources: [] },
    { hotlistSources: "weibo_hot" },
    { enabled: "yes" },
    { extra: 1 },
    {},
    [],
    null,
    "slang",
  ]) {
    assert.match(reasonOf(bad), /^slang/, `应当整块拒绝：${JSON.stringify(bad)}`);
  }

  // 部分非法：合法字段照用，非法字段回默认并逐条告警带完整路径
  const mixed = spec().check({
    enabled: false,
    maxMissPerSync: 99,
    syncSlots: ["3:30"],
    hotlistSources: ["unknown_source"],
    extra: 1,
  });
  assert.ok(mixed.ok);
  assert.deepEqual(mixed.value, { ...DEFAULT_BLOCK, enabled: false });
  assertSameProblems(mixed.problems ?? [], [
    "slang.maxMissPerSync 必须在 1–50，已回默认",
    "slang.syncSlots 必须是 HH:MM 时点，已回默认",
    "slang.hotlistSources 仅支持 weibo_hot / baidu_hot / zhihu_hot / bili_hot，已回默认",
    "slang.extra 不是受控字段，已忽略",
  ]);

  // 部分坏元素：合法时点/来源保留，坏元素剔除并告警
  assertSameProblems(problemsOf({ syncSlots: ["03:30", "3:30"] }), ["slang.syncSlots 必须是 HH:MM 时点，该时点已忽略"]);
  assertSameProblems(problemsOf({ hotlistSources: ["weibo_hot", "unknown"] }), ["slang.hotlistSources 有来源不在枚举内，已剔除"]);

  // config set 点路径拦截非法值且不落盘
  writeConfig({ slang: { enabled: true, maxMissPerSync: 15 } });
  const tool = makeConfigTool();
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.match(await setRejection(tool, "slang.maxMissPerSync", 0), /slang\.maxMissPerSync 必须在 1–50/);
  assert.match(await setRejection(tool, "slang.maxMissPerSync", 51), /slang\.maxMissPerSync 必须在 1–50/);
  assert.match(await setRejection(tool, "slang.syncSlots", JSON.stringify(["3:30"])), /slang\.syncSlots 必须是 HH:MM 时点/);
  assert.match(await setRejection(tool, "slang.hotlistSources", JSON.stringify(["unknown"])), /slang\.hotlistSources/);
  assert.match(await setRejection(tool, "slang.enabled", "yes"), /slang\.enabled 必须是 true\/false/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("同步守卫：TOOL.md 含 slang 热加载行与 embedding 只读说明，fish.config.example 含合法 slang 样例", () => {
  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  const row = toolMd.split("\n").find((line) => line.startsWith("| slang |"));
  assert.ok(row, "config 的 TOOL.md 字段表缺 slang 行");
  for (const word of ["对象", "热加载", "enabled", "syncSlots", "hotlistSources", "maxMissPerSync", "apiKey", "整块拒绝"]) {
    assert.ok(row.includes(word), `slang 行缺「${word}」：${row}`);
  }
  assert.match(toolMd, /embedding.*只读/);
  assert.match(toolMd, /config\/models\.json.*重启/);

  const exampleRaw = readFileSync(join(ROOT, "fish.config.example"), "utf8");
  const example = JSON.parse(exampleRaw) as { slang?: unknown; _slang?: unknown };
  assert.deepEqual(example.slang, DEFAULT_BLOCK);
  assert.ok(typeof example._slang === "string" && example._slang.includes("slang"), "fish.config.example 缺 _slang 注释");

  const checkRes = spec().check(example.slang);
  assert.ok(checkRes.ok, `fish.config.example 的 slang 不合法：${JSON.stringify(checkRes)}`);
  assert.deepEqual(checkRes.problems ?? [], []);

  // 整份 fish.config.example 能通过 loadFishConfig 零告警
  writeFileSync(CONFIG_PATH, exampleRaw);
  const loaded = loadFishConfig();
  assert.deepEqual(loaded.problems, []);
  assert.deepEqual(loaded.config.slang, DEFAULT_BLOCK);
});
