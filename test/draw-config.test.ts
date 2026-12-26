/**
 * drawBackend 热配置（fish.config.json 受控字段）：校验、缺省、热加载、config 工具写入与文档同步。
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
const WORK = mkdtempSync(join(tmpdir(), "yg-draw-backend-cfg-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;

const { FISH_CONFIG_FIELDS, createConfigLoader, loadFishConfig } = await import("../src/fish-config.ts");
const { CONFIGURABLE_DRAW_BACKEND_IDS, DRAW_BACKEND_IDS } = await import("../src/tools/draw/backends/ids.ts");
const { FISH_CONFIG_PATH } = await import("../src/paths.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
delete process.env.YUGANG_FISH_CONFIG;

after(() => rmSync(WORK, { recursive: true, force: true }));

type FieldCheck = import("../src/fish-config.ts").FieldCheck;

function spec() {
  const found = FISH_CONFIG_FIELDS.find((field) => field.name === "drawBackend");
  assert.ok(found, "FISH_CONFIG_FIELDS 里没有 drawBackend");
  return found;
}

function reasonOf(raw: unknown): string {
  const result = spec().check(raw);
  assert.equal(result.ok, false, `应当拒绝：${JSON.stringify(raw)}`);
  return (result as Extract<FieldCheck, { ok: false }>).reason;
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

test("缺省与合法值：loadFishConfig() 默认 drawBackend 为 anima3.8b，drawEnabled 保持 true", () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "config 工具写盘路径必须已指到临时目录");
  rmSync(CONFIG_PATH, { force: true });
  const def = loadFishConfig();
  assert.equal(def.source, "default");
  assert.deepEqual(def.problems, []);
  assert.equal(def.config.drawBackend, "anima3.8b");
  assert.equal(def.config.drawEnabled, true);
  assert.equal(spec().effect, "hot");

  writeConfig({ drawBackend: "anima3.8b" });
  const valid = loadFishConfig();
  assert.equal(valid.source, "file");
  assert.deepEqual(valid.problems, []);
  assert.equal(valid.config.drawBackend, "anima3.8b");
  assert.equal(valid.config.drawEnabled, true);
});

test("非法值：非受控模型名、非字符串与空串均记告警（含可用值列表）并回落默认 anima3.8b", () => {
  for (const badRaw of ["unknown_model", 123, ""]) {
    const reason = reasonOf(badRaw);
    assert.match(reason, /drawBackend 仅支持/);
    assert.match(reason, /anima3\.8b/);

    writeConfig({ drawBackend: badRaw });
    const loaded = loadFishConfig();
    assert.equal(loaded.config.drawBackend, "anima3.8b");
    assert.equal(loaded.problems.length, 1);
    assert.match(loaded.problems[0] ?? "", /drawBackend 仅支持.*anima3\.8b/);
    assert.match(loaded.problems[0] ?? "", /已忽略/);
  }
});

test("热加载：createConfigLoader 修改 drawBackend 并推进 mtime 后立即生效", () => {
  writeConfig({ drawBackend: "anima3.8b" });
  const load = createConfigLoader({ path: CONFIG_PATH });
  assert.equal(load().config.drawBackend, "anima3.8b");
  assert.deepEqual(load().problems, []);

  // 先写非法值推进 mtime，会告警并回落默认；再改回合法值推进 mtime，告警清空
  writeConfig({ drawBackend: "sdxl-missing" });
  bumpMtime();
  const bad = load();
  assert.equal(bad.config.drawBackend, "anima3.8b");
  assert.equal(bad.problems.length, 1);

  writeConfig({ drawBackend: "anima3.8b", drawEnabled: false });
  const later = (Date.now() + 120_000) / 1000;
  utimesSync(CONFIG_PATH, later, later);
  const next = load();
  assert.deepEqual(next.problems, []);
  assert.equal(next.config.drawBackend, "anima3.8b");
  assert.equal(next.config.drawEnabled, false);
});

test("config set drawBackend：合法值写盘成功标热加载；非法值拒绝写盘且磁盘逐字节不变", async () => {
  const tool = makeConfigTool();

  writeConfig({ memeCooldownMinutes: 8 });
  const okMsg = await runSet(tool, "drawBackend", "anima3.8b");
  assert.match(okMsg, /已把 drawBackend 改成/);
  assert.match(okMsg, /热加载/);
  assert.doesNotMatch(okMsg, /需重启/);
  assert.deepEqual(fileConfig(), { memeCooldownMinutes: 8, drawBackend: "anima3.8b" });

  const before = readFileSync(CONFIG_PATH, "utf8");
  const errMsg = await setRejection(tool, "drawBackend", "sdxl-missing");
  assert.match(errMsg, /drawBackend 的值不合法/);
  assert.match(errMsg, /anima3\.8b/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
  assert.equal(existsSync(`${CONFIG_PATH}.tmp`), false);
});

test("文档、模板与分层约束：TOOL.md 与 fish.config.example 同步登记 drawBackend，fish-config 只导入零 IO ids.ts", () => {
  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  const row = toolMd.split("\n").find((line) => line.startsWith("| drawBackend |"));
  assert.ok(row, "config 的 TOOL.md 字段表缺 drawBackend 行");
  for (const word of ["字符串", "热加载", "anima3.8b", "显存驻留", "it/s", ...CONFIGURABLE_DRAW_BACKEND_IDS]) {
    assert.ok(row.includes(word), `drawBackend 行缺「${word}」：${row}`);
  }
  assert.equal(row.includes("anima3.8b-wan"), false, "drawBackend 文档不应暴露 anima3.8b-wan");

  const example = JSON.parse(readFileSync(join(ROOT, "fish.config.example"), "utf8")) as {
    drawBackend?: unknown;
    _drawBackend?: unknown;
  };
  assert.equal(example.drawBackend, "anima3.8b");
  for (const id of CONFIGURABLE_DRAW_BACKEND_IDS) {
    assert.ok(typeof example._drawBackend === "string" && example._drawBackend.includes(id), `fish.config.example _drawBackend 注释缺 ${id}`);
  }
  assert.equal(typeof example._drawBackend === "string" && example._drawBackend.includes("anima3.8b-wan"), false);
  assert.ok((DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-wan"));
  assert.equal(spec().check("anima3.8b-wan").ok, false, "drawBackend 校验必须拒绝 anima3.8b-wan");
  const checkRes = spec().check(example.drawBackend);
  assert.ok(checkRes.ok);

  const fishConfigSrc = readFileSync(join(ROOT, "src", "fish-config.ts"), "utf8");
  assert.match(fishConfigSrc, /draw\/backends\/ids\.ts/);
  assert.doesNotMatch(fishConfigSrc, /draw\/backends\/registry\.ts/);
  assert.doesNotMatch(fishConfigSrc, /draw\/engine\.ts/);
});

test("config set engage.byGroup 非法子值与非法群号均被拒绝且保留原配置", async () => {
  const tool = makeConfigTool();
  writeConfig({
    engage: {
      freeSeconds: 60,
      byGroup: {
        "174408629": { freeSeconds: 1200 },
      },
    },
  });
  const before = readFileSync(CONFIG_PATH, "utf8");

  const errVal = await setRejection(tool, "engage.byGroup.174408629.freeSeconds", 1);
  assert.match(errVal, /engage\.byGroup\.174408629\.freeSeconds 必须在 15–3600/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法值被拒后不得删改原有群配置");
  assert.equal(loadFishConfig().config.engage.byGroup?.["174408629"]?.freeSeconds, 1200);

  const errGroup = await setRejection(tool, "engage.byGroup.abc.freeSeconds", 60);
  assert.match(errGroup, /engage\.byGroup\.abc/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法群号不得删改原配置");
});

test("config set compact.byModel.* 保留含点号的模型名而不按点拆层", async () => {
  const tool = makeConfigTool();
  writeConfig({ compact: { maxTokens: 100_000, byModel: { "google-antigravity": 90_000 } } });

  const msg = await runSet(tool, "compact.byModel.google-antigravity/gemini-3.1-pro", 80_000);
  assert.match(msg, /已把 compact 改成/);
  const saved = fileConfig().compact as { maxTokens: number; byModel: Record<string, unknown> };
  assert.equal(saved.byModel["google-antigravity/gemini-3.1-pro"], 80_000);
  assert.equal(saved.byModel["google-antigravity/gemini-3"], undefined, "不得按点拆成嵌套对象");
  assert.equal(loadFishConfig().config.compact.byModel["google-antigravity/gemini-3.1-pro"], 80_000);
});

test("config set style.* 与 style.byModel.* 保留含点号模型键并拒绝非法枚举", async () => {
  const tool = makeConfigTool();
  writeConfig({});

  await runSet(tool, "style.burstBrake", "strict");
  assert.equal(loadFishConfig().config.style.burstBrake, "strict");

  await runSet(tool, "style.byModel.zai-coding-cn/glm-5.4.burstBrake", "off");
  const afterProp = loadFishConfig().config.style;
  assert.equal(afterProp.byModel["zai-coding-cn/glm-5.4"]?.burstBrake, "off");

  await runSet(tool, "style.byModel.zai-coding-cn/glm-5.4", { streakOffset: 1, burstBrake: "strict" });
  const afterObj = loadFishConfig().config.style;
  assert.deepEqual(afterObj.byModel["zai-coding-cn/glm-5.4"], { streakOffset: 1, burstBrake: "strict" });

  const before = readFileSync(CONFIG_PATH, "utf8");
  const err = await setRejection(tool, "style.byModel.zai-coding-cn/glm-5.4.burstBrake", "ultra");
  assert.match(err, /burstBrake|style/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法 burstBrake 不得落盘");
});

test("config set style：全非法对象与含凭据键对象拒盘且不抹掉存量 style，含 token 的模型键照常放行（F-8cfb8cae2137）", async () => {
  const tool = makeConfigTool();
  writeConfig({ style: { burstBrake: "strict", streakOffset: 1, byModel: { "zai-coding-cn/glm-5.4": { burstBrake: "off" } } } });
  const before = readFileSync(CONFIG_PATH, "utf8");

  for (const bad of [{ bogus: 1 }, { byModel: { "a/b": { bogus: 1 } } }, { apiKey: "sk-xxx" }, { byModel: { "a/b": { token: "t" } } }]) {
    const err = await setRejection(tool, "style", bad);
    assert.match(err, /style|凭据/i, JSON.stringify(bad));
    assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, `config set style ${JSON.stringify(bad)} 不得落盘`);
  }
  const loaded = loadFishConfig().config.style;
  assert.equal(loaded.burstBrake, "strict");
  assert.deepEqual(loaded.byModel["zai-coding-cn/glm-5.4"], { burstBrake: "off" });

  const msg = await runSet(tool, "style.byModel.qwen-token-plan-cn.burstBrake", "strict");
  assert.match(msg, /已把 style 改成/);
  assert.equal(loadFishConfig().config.style.byModel["qwen-token-plan-cn"]?.burstBrake, "strict");
});

test("createConfigLoader 文件被删除不抛 ENOENT，重建后下一次读取立刻热生效", () => {
  writeConfig({ drawBackend: "anima3.8b", drawEnabled: true });
  const load = createConfigLoader({ path: CONFIG_PATH });
  assert.equal(load().source, "file");
  assert.equal(load().config.drawEnabled, true);

  rmSync(CONFIG_PATH, { force: true });
  const afterDelete = load();
  assert.equal(afterDelete.source, "default");
  assert.equal(afterDelete.config.drawEnabled, true);

  writeConfig({ drawBackend: "anima3.8b", drawEnabled: false });
  bumpMtime();
  const afterRecreate = load();
  assert.equal(afterRecreate.source, "file");
  assert.equal(afterRecreate.config.drawEnabled, false);
});
