import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";

const WORK = mkdtempSync(join(tmpdir(), "yg-style-pacing-cfg-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;

const {
  DEFAULT_STYLE_PACING,
  checkStylePacing,
  normalizeStylePacingSetPath,
  resolveStylePacing,
} = await import("../src/fish-config-style-pacing.ts");
const { FISH_CONFIG_FIELDS, loadFishConfig } = await import("../src/fish-config.ts");
const { PROMPT_ROOT, REPO_ROOT } = await import("../src/paths.ts");
const { loadPrompts, parsePersonaBook, personaPacingOf } = await import("../src/prompt/index.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
delete process.env.YUGANG_FISH_CONFIG;

after(() => rmSync(WORK, { recursive: true, force: true }));

function loadWith(raw: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "yg-style-pacing-one-"));
  const path = join(dir, "fish.config.json");
  writeFileSync(path, JSON.stringify(raw));
  try {
    return loadFishConfig({ path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("stylePacing：缺省值与旧配置向下兼容（未写 stylePacing 时零告警且开箱即用 shortClauseTarget=0.45 / cooldown=3，byModel 可热覆写 cooldown）", () => {
  const spec = FISH_CONFIG_FIELDS.find((f) => f.name === "stylePacing");
  assert.equal(spec?.effect, "hot");
  const { config, problems } = loadWith({ shortOpenerProbability: 0.12, conciseReplyProbability: 0.22, catchphraseMaxStreak: 4 });
  assert.deepEqual(problems, []);
  assert.deepEqual(config.stylePacing, DEFAULT_STYLE_PACING);
  const resolved = resolveStylePacing(config, { providerId: "google-vertex", modelId: "gemini-helium" });
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.opportunistic, true);
  assert.equal(resolved.shortOpener, 0.12);
  assert.equal(resolved.shortClauseTarget, 0.45, "默认开箱即用 0.45");
  assert.equal(resolved.catchphraseMaxStreak, 4);
  assert.equal(resolved.catchphraseMaxRate, 0.55);
  assert.equal(resolved.cooldown, 3);

  const overrideCfg = {
    stylePacing: {
      ...DEFAULT_STYLE_PACING,
      byModel: {
        "google-vertex/gemini-helium": { cooldown: 1 },
        "qwen-token-plan-cn/*": { cooldown: 0 },
      },
    },
  };
  assert.equal(resolveStylePacing(overrideCfg, { providerId: "google-vertex", modelId: "gemini-helium" }).cooldown, 1);
  assert.equal(resolveStylePacing(overrideCfg, { providerId: "qwen-token-plan-cn", modelId: "qwen3.8-flash" }).cooldown, 0);
});

test("checkStylePacing：合法校验、凭据键拦截、非法模型键与越界 damping 拒绝", () => {
  const ok = checkStylePacing({
    enabled: true,
    opportunistic: false,
    ngramDedup: true,
    watermarkTighten: false,
    damping: 1.25,
    shortOpener: 0.15,
    shortClauseTarget: 0.2,
    catchphraseMaxRate: 0.45,
    catchphraseMaxStreak: 3,
    cooldown: 3,
    byModel: {
      "google-vertex/gemini-helium": { opportunistic: true, damping: 1.1 },
      "qwen-token-plan-cn/*": { opportunistic: false, damping: 1.2, catchphraseMaxRate: 0.4 },
      "deepseek": { enabled: false },
    },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.problems, undefined);
    assert.equal(ok.value.damping, 1.25);
    assert.equal(ok.value.byModel["deepseek"]?.enabled, false);
    assert.equal(ok.value.byModel["qwen-token-plan-cn/*"]?.damping, 1.2);
  }

  assert.equal(checkStylePacing("bad").ok, false);
  assert.equal(checkStylePacing({ apiKey: "secret" }).ok, false, "凭据键整块拒绝");
  assert.equal(checkStylePacing({ byModel: { "google-vertex": { token: "x" } } }).ok, false, "嵌套凭据键整块拒绝");
  assert.equal(checkStylePacing({ damping: 0.1 }).ok, false, "damping < 0.2 且无合法键");
  assert.equal(checkStylePacing({ damping: 3.5 }).ok, false, "damping > 3 且无合法键");
  const partial = checkStylePacing({ enabled: true, unknownKey: 1, byModel: { "bad key": { enabled: false }, " google-vertex ": { damping: 1.1 } } });
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.ok((partial.problems?.length ?? 0) >= 3, "未知键与非法/含空白模型键告警并忽略");
    assert.ok(partial.problems?.some((p) => p.startsWith("stylePacing.byModel.bad key ")), "非法模型键告警必须带精确键路径前缀");
    assert.deepEqual(partial.value.byModel, {});
  }
});

test("resolveStylePacing：模型优先级、正交合并、damping 缩放、conciseReply 兼容与 0 一票否决", () => {
  const baseCfg = {
    shortOpenerProbability: 0.2,
    conciseReplyProbability: 0.25,
    catchphraseMaxStreak: 5,
    stylePacing: {
      ...DEFAULT_STYLE_PACING,
      damping: 1,
      catchphraseMaxRate: 0.5,
      byModel: {
        "google-vertex": { damping: 1.1, opportunistic: false },
        "google-vertex/*": { damping: 1.2, opportunistic: true },
        "google-vertex/gemini-helium": { damping: 1.25, opportunistic: true, ngramDedup: false },
        "qwen-token-plan-cn/*": { enabled: false },
      },
    },
  };

  const r1 = resolveStylePacing(
    baseCfg,
    { providerId: "google-vertex", modelId: "gemini-helium" },
    { shortOpener: 0.16, conciseReply: 0.2, catchphraseMaxStreak: 4, catchphraseMaxRate: 0.5 },
  );
  assert.equal(r1.enabled, true);
  assert.equal(r1.opportunistic, true);
  assert.equal(r1.ngramDedup, false);
  assert.equal(r1.damping, 1.25);
  assert.equal(r1.shortOpener, 0.2);
  assert.equal(r1.shortClauseTarget, 0.25);
  assert.equal(r1.catchphraseMaxRate, 0.4);
  assert.equal(r1.catchphraseMaxStreak, 3);

  const r2 = resolveStylePacing(baseCfg, { providerId: "google-vertex", modelId: "other" });
  assert.equal(r2.damping, 1.2);
  assert.equal(r2.opportunistic, true);

  const rOff = resolveStylePacing(baseCfg, { providerId: "qwen-token-plan-cn", modelId: "qwen3.8-flash" });
  assert.equal(rOff.enabled, false);

  const vetoPersona = resolveStylePacing(
    baseCfg,
    { providerId: "google-vertex", modelId: "gemini-helium" },
    { shortOpener: 0, shortClauseTarget: 0, catchphraseMaxRate: 0, catchphraseMaxStreak: 0 },
  );
  assert.equal(vetoPersona.shortOpener, 0);
  assert.equal(vetoPersona.shortClauseTarget, 0);
  assert.equal(vetoPersona.catchphraseMaxRate, 0);
  assert.equal(vetoPersona.catchphraseMaxStreak, 0);

  const vetoModel = resolveStylePacing(
    {
      ...baseCfg,
      stylePacing: {
        ...DEFAULT_STYLE_PACING,
        byModel: { "google-vertex/gemini-helium": { shortOpener: 0, catchphraseMaxRate: 0 } },
      },
    },
    { providerId: "google-vertex", modelId: "gemini-helium" },
    { shortOpener: 0.2, catchphraseMaxRate: 0.45 },
  );
  assert.equal(vetoModel.shortOpener, 0);
  assert.equal(vetoModel.catchphraseMaxRate, 0);

  const vetoGlobal = resolveStylePacing(
    {
      shortOpenerProbability: 0,
      conciseReplyProbability: 0,
      catchphraseMaxStreak: 0,
      stylePacing: { ...DEFAULT_STYLE_PACING, shortClauseTarget: 0, catchphraseMaxRate: 0 },
    },
    { providerId: "google-vertex", modelId: "gemini-helium" },
    { shortOpener: 0.15, shortClauseTarget: 0.2, catchphraseMaxRate: 0.45, catchphraseMaxStreak: 3 },
  );
  assert.equal(vetoGlobal.shortOpener, 0);
  assert.equal(vetoGlobal.shortClauseTarget, 0);
  assert.equal(vetoGlobal.catchphraseMaxRate, 0);
  assert.equal(vetoGlobal.catchphraseMaxStreak, 0);
});

test("normalizeStylePacingSetPath 与 config 工具点路径支持含点号模型 ID", async () => {
  assert.deepEqual(normalizeStylePacingSetPath(["enabled"]), ["enabled"]);
  assert.deepEqual(
    normalizeStylePacingSetPath(["byModel", "zai-coding-cn/glm-5", "3-flash", "damping"]),
    ["byModel", "zai-coding-cn/glm-5.3-flash", "damping"],
  );
  assert.deepEqual(
    normalizeStylePacingSetPath(["byModel", "zai-coding-cn/glm-5", "3-flash"]),
    ["byModel", "zai-coding-cn/glm-5.3-flash"],
  );

  writeFileSync(CONFIG_PATH, JSON.stringify({ stylePacing: { byModel: { "bad key": { enabled: false } } } }));
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    master: "10001",
    chatKeyOf: () => "qq:private:10001",
    triggerOf: () => ({ mentionsBot: false, userId: "10001", kind: "answer" }),
  })!;
  assert.ok(tool, "配置主人后应注册 config 工具");
  const api = {
    conversationId: "c-cfg",
    callId: "1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  };

  await tool.execute(
    { action: "set", field: "stylePacing.byModel.zai-coding-cn/glm-5.3-flash.damping", value: 1.25 } as never,
    api as never,
    BACKGROUND_CONTEXT,
  );
  await tool.execute(
    { action: "set", field: "stylePacing.byModel.google-vertex/gemini-helium", value: { enabled: true, opportunistic: true } } as never,
    api as never,
    BACKGROUND_CONTEXT,
  );
  const saved = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as { stylePacing?: { byModel?: Record<string, Record<string, unknown>> } };
  assert.equal(saved.stylePacing?.byModel?.["zai-coding-cn/glm-5.3-flash"]?.damping, 1.25);
  assert.equal(saved.stylePacing?.byModel?.["google-vertex/gemini-helium"]?.opportunistic, true);
});

test("parsePersonaBook 与真实人格档案：支持 shortClauseTarget 与 catchphraseMaxRate 且剥离出正文", () => {
  const book = parsePersonaBook("---\nshortOpener: 0.15\nshortClauseTarget: 0.22\ncatchphraseMaxRate: 0.45\ncatchphraseMaxStreak: 3\n---\n# 角色正文");
  assert.deepEqual(book, {
    body: "# 角色正文",
    shortOpener: 0.15,
    shortClauseTarget: 0.22,
    catchphraseMaxRate: 0.45,
    catchphraseMaxStreak: 3,
  });
  for (const bad of ["shortClauseTarget: -0.1", "shortClauseTarget: 1.1", "shortClauseTarget: abc", "catchphraseMaxRate: -0.2", "catchphraseMaxRate: 1.5", "catchphraseMaxRate: NaN"]) {
    assert.throws(() => parsePersonaBook(`---\n${bad}\n---\n# 正文`), /frontmatter/);
  }
  const synthetic = parsePersonaBook("---\nshortOpener: 0.05\ncatchphraseMaxStreak: 3\ncatchphraseMaxRate: 0.45\n---\n# 合成角色正文");
  assert.deepEqual(synthetic, {
    body: "# 合成角色正文",
    shortOpener: 0.05,
    catchphraseMaxStreak: 3,
    catchphraseMaxRate: 0.45,
  });
  const prompts = loadPrompts(PROMPT_ROOT);
  assert.deepEqual(personaPacingOf(prompts, "gemini"), {
    shortOpener: 0.3,
    shortClauseTarget: 0.45,
    catchphraseMaxStreak: 2,
    catchphraseMaxRate: 0.35,
  });
});
