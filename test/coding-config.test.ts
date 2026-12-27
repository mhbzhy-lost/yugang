/**
 * Task 2：`models.coding` 可选角色 + `fish.config.json` 的 `coding` 热配置块。
 *
 *  - models.coding 与其它子代理对话角色同口径：可选、缺省回退 main、支持 models.fallbacks.coding 与 byGroup[g].coding 覆盖，
 *    候选链经 resolveSubagentModelChain(resolved, "coding") 解析（coding → … → main）；
 *  - fish.config.json 的 coding 块（enabled / cooldownSeconds / idleResetMinutes / defaultTheme）四处同步：fish-config.ts / TOOL.md / fish.config.example / 消费链路；
 *    权限不在这里（codingGroups 直接取 .env GROUPS），单次硬超时与内嵌图上限是代码常量。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ctx = BACKGROUND_CONTEXT;
const MASTER_QQ = "10001";

/** fish.config.json 路径在 paths.ts 模块装载时读取，必须先设环境变量再动态 import。 */
const WORK = mkdtempSync(join(tmpdir(), "yg-coding-config-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;
test.after(() => rmSync(WORK, { recursive: true, force: true }));

const modelConfig = await import("../src/model/config.ts");
const schema = await import("../src/model/config-schema.ts");
const fishConfig = await import("../src/fish-config.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");

const { loadFishModels, resolveGroupModels, resolveSubagentModelChain } = modelConfig;
const { FISH_CONFIG_FIELDS, loadFishConfig } = fishConfig;
type CodingDefaults = { enabled: boolean; cooldownSeconds: number; idleResetMinutes: number; defaultTheme: string };
const DEFAULT_CODING_CONFIG = (fishConfig as { DEFAULT_CODING_CONFIG?: CodingDefaults }).DEFAULT_CODING_CONFIG;

/* ───────────── 固定夹具 ───────────── */

function createModelsFixture(modelsSection: Record<string, unknown>): { modelsPath: string; credentialsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "yg-coding-models-"));
  const modelsPath = join(dir, "models.json");
  const credentialsPath = join(dir, "auth.json");
  writeFileSync(
    modelsPath,
    `${JSON.stringify({
      models: modelsSection,
      providers: {
        p1: {
          api: "openai-completions",
          baseUrl: "https://example.invalid/p1/v1",
          models: [{ id: "m-main", input: ["text", "image"] }, { id: "m-vision", input: ["text", "image"] }],
        },
        p2: {
          api: "openai-responses",
          baseUrl: "https://example.invalid/p2/v1",
          models: [{ id: "flash-b", input: ["text"] }, { id: "m-browser", input: ["text"] }, { id: "local-small", input: ["text"] }],
        },
        p3: {
          api: "anthropic-messages",
          baseUrl: "https://example.invalid/p3",
          models: [{ id: "claude-fb", input: ["text", "image"] }],
        },
      },
    }, null, 2)}\n`,
  );
  writeFileSync(
    credentialsPath,
    `${JSON.stringify({
      p1: { type: "api_key", key: "sk-test-p1-secret" },
      p2: { type: "api_key", key: "sk-test-p2-secret" },
      p3: { type: "api_key", key: "sk-test-p3-secret" },
    }, null, 2)}\n`,
  );
  return { modelsPath, credentialsPath };
}

const keyOf = (cfg: { providerId: string; modelId: string }): string => `${cfg.providerId}/${cfg.modelId}`;
const keysOf = (chain: readonly { providerId: string; modelId: string }[]): string[] => chain.map(keyOf);

/** 起一把真实接线的 config 工具（主人私聊闸放行）；exec 返回拼接后的文本回执。 */
function makeConfigTool(modelsPath: string, credentialsPath: string) {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    modelsPath,
    credentialsPath,
    master: MASTER_QQ,
    chatKeyOf: () => `qq:private:${MASTER_QQ}`,
    triggerOf: () => ({ userId: MASTER_QQ, senderName: "主人" }),
  } as never)!;
  const api = {
    conversationId: "conv-master-private",
    callId: "call-1",
    submissionId: "sub-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
    details: async () => {},
  } as never;
  const exec = async (args: Record<string, unknown>): Promise<string> => {
    const res = (await tool.execute(args as never, api, ctx)) as { output: Array<{ type: string; text?: string }> };
    return res.output.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
  };
  return exec;
}

function spec(name: string) {
  return FISH_CONFIG_FIELDS.find((field) => field.name === name);
}

async function runSet(exec: ReturnType<typeof makeConfigTool>, field: string, value: unknown): Promise<string> {
  return exec({ action: "set", field, value });
}

async function setRejection(exec: ReturnType<typeof makeConfigTool>, field: string, value: unknown): Promise<string | undefined> {
  try {
    await exec({ action: "set", field, value });
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/* ───────────── models.coding 角色 ───────────── */

test("models.coding：角色登记——FALLBACK_ROLES / SUBAGENT_DIALOGUE_ROLE_IDS / SUBAGENT_MODEL_ROLES / GROUP_ROLES / MODEL_ROLES 均含 coding，缺省回落链 coding → main", () => {
  assert.ok(schema.FALLBACK_ROLES.includes("coding" as never), "FALLBACK_ROLES 应含 coding");
  assert.ok(modelConfig.SUBAGENT_DIALOGUE_ROLE_IDS.includes("coding"), "SUBAGENT_DIALOGUE_ROLE_IDS 应含 coding");
  assert.ok(modelConfig.SUBAGENT_MODEL_ROLES.includes("coding"), "SUBAGENT_MODEL_ROLES 应含 coding");
  assert.ok(modelConfig.GROUP_ROLES.includes("coding" as never), "GROUP_ROLES（config 工具 ROLES 白名单）应含 coding");
  assert.ok(modelConfig.MODEL_ROLES.includes("coding"), "MODEL_ROLES 应含 coding");
  assert.deepEqual([...modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN.coding], ["main"], "coding 缺省回落终点为 main");

  // config 工具 Schema 枚举与回执文案同步
  const schemaJson = JSON.parse(readFileSync(join(ROOT, "src", "tools", "config", "schema.json"), "utf8")) as {
    parameters: { properties: { role: { enum: string[]; description: string } } };
  };
  assert.ok(schemaJson.parameters.properties.role.enum.includes("coding"), "config schema role 枚举应含 coding");
  assert.match(schemaJson.parameters.properties.role.description, /coding \/coding 直通助手/);
  const messages = JSON.parse(readFileSync(join(ROOT, "src", "tools", "config", "messages.json"), "utf8")) as Record<string, string>;
  assert.match(messages["models_bad_role"] ?? "", / coding /, "models_bad_role 文案应列出 coding");
  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.match(toolMd, /`coding` 给群聊 `\/coding` 直通助手/, "TOOL.md 子代理角色说明应含 coding");
  assert.match(toolMd, /`repo` \/ `coding`）的 provider 与 model 必须来自/, "models_switch 对话角色清单应含 coding");
});

test("models.coding：未配置 / 写 null 时与 main 同一对象；配置后为独立 FishModelConfig；残缺引用报错定位 models.coding", () => {
  const base = { main: { provider: "p1", model: "m-main" } };
  const absent = loadFishModels(createModelsFixture(base));
  assert.equal(absent.coding, absent.main, "未配置 coding 时与 main 同一对象");

  const nulled = loadFishModels(createModelsFixture({ ...base, coding: null }));
  assert.equal(nulled.coding, nulled.main, "coding: null 等同省略");

  const configured = loadFishModels(createModelsFixture({ ...base, coding: { provider: "p2", model: "flash-b" } }));
  assert.notEqual(configured.coding, configured.main);
  assert.equal(keyOf(configured.coding), "p2/flash-b");
  assert.equal(configured.coding.providerId, "p2");
  assert.equal(configured.coding.modelId, "flash-b");

  assert.throws(
    () => loadFishModels(createModelsFixture({ ...base, coding: { provider: "p2" } })),
    /models\.coding 必须同时写 provider 和 model/,
    "残缺引用必须报错并带点路径",
  );
  assert.throws(
    () => loadFishModels(createModelsFixture({ ...base, coding: { provider: "nope", model: "x" } })),
    /models\.coding 的 provider 不在 providers 里：nope/,
  );
  // byGroup 里的 coding 残缺引用同样拒启并定位
  assert.throws(
    () => loadFishModels(createModelsFixture({ ...base, byGroup: { "123": { coding: { model: "flash-b" } } } })),
    /models\.byGroup\["123"\]\.coding 必须同时写 provider 和 model/,
  );
});

test("models.coding：fallbacks.coding 与 byGroup[g].coding 均生效；只覆盖 main 的群其 coding 跟随该群 main；候选链 coding → fallbacks.coding → main → fallbacks.main 保序去重", () => {
  const fixture = createModelsFixture({
    main: { provider: "p1", model: "m-main" },
    coding: { provider: "p2", model: "flash-b" },
    fallbacks: {
      coding: [{ provider: "p3", model: "claude-fb" }, { provider: "p1", model: "m-main" }],
      main: [{ provider: "p3", model: "claude-fb" }],
    },
    byGroup: {
      "123": { coding: { provider: "p2", model: "local-small" }, fallbacks: { coding: [{ provider: "p1", model: "m-vision" }] } },
      "456": { main: { provider: "p2", model: "m-browser" } },
      "789": { coding: { provider: "p2", model: "local-small" } },
    },
  });
  const sel = loadFishModels(fixture);
  assert.deepEqual(keysOf(sel.fallbacks.coding), ["p3/claude-fb", "p1/m-main"], "fallbacks.coding 只剔除与主选重复的项（main 终点由链解析器去重）");

  // 全局：coding → fallbacks.coding → main → fallbacks.main（main 只出现一次，fallbacks.main 与 fallbacks.coding 的重复项去重）
  const globalResolved = resolveGroupModels(sel);
  assert.deepEqual(keysOf(resolveSubagentModelChain(globalResolved, "coding")), ["p2/flash-b", "p3/claude-fb", "p1/m-main"]);

  // 群 123：覆盖 coding 与 fallbacks.coding；main 仍是全局 main（未被该群覆盖）。resolveGroupModels 收 chatKey（qq:group:<群号>），byGroup 键是裸群号
  const r123 = resolveGroupModels(sel, "qq:group:123");
  assert.equal(keyOf(r123.coding), "p2/local-small");
  assert.deepEqual(keysOf(resolveSubagentModelChain(r123, "coding")), ["p2/local-small", "p1/m-vision", "p1/m-main", "p3/claude-fb"]);

  // 群 456：只覆盖 main，coding 未配置 → 跟随该群 main，链以该群 main 起步并带全局 fallbacks.main
  const r456 = resolveGroupModels(sel, "qq:group:456");
  assert.notEqual(r456.coding, sel.main, "全局 coding 已配置时未覆盖的群回落全局 coding，而不是该群 main");
  assert.equal(keyOf(r456.coding), "p2/flash-b");
  // 链：coding → 全局 fallbacks.coding（含全局 main 的引用，它与本群 main 不是同一对象所以保留）→ 本群 main；全局 fallbacks.main 的 claude-fb 已在链中去重
  assert.deepEqual(keysOf(resolveSubagentModelChain(r456, "coding")), ["p2/flash-b", "p3/claude-fb", "p1/m-main", "p2/m-browser"]);

  // 未配置 coding 的群：coding 跟随该会话 main（与其它子代理角色同口径）
  const unconfigured = loadFishModels(
    createModelsFixture({ main: { provider: "p1", model: "m-main" }, byGroup: { "456": { main: { provider: "p2", model: "m-browser" } } } }),
  );
  const r456b = resolveGroupModels(unconfigured, "qq:group:456");
  assert.equal(r456b.coding, r456b.main);
  assert.deepEqual(keysOf(resolveSubagentModelChain(r456b, "coding")), ["p2/m-browser"]);

  // 群 789 只覆盖 coding：链 = 覆盖主选 + 全局 fallbacks.coding + 全局 main + 全局 fallbacks.main
  const r789 = resolveGroupModels(sel, "qq:group:789");
  assert.deepEqual(keysOf(resolveSubagentModelChain(r789, "coding")), ["p2/local-small", "p3/claude-fb", "p1/m-main"]);

  // 私聊覆盖同样可用
  const priv = loadFishModels(createModelsFixture({ main: { provider: "p1", model: "m-main" }, byGroup: { private: { coding: { provider: "p2", model: "flash-b" } } } }));
  assert.equal(keyOf(resolveGroupModels(priv, `qq:private:${MASTER_QQ}`).coding), "p2/flash-b");

  // coding 不在 models.fallbacks 白名单之外：非法角色仍拒启
  assert.throws(
    () => loadFishModels(createModelsFixture({ ...{ main: { provider: "p1", model: "m-main" } }, fallbacks: { codin: [] } })),
    /不支持角色「codin」/,
  );
});

test("config 工具：models_switch / models_fallbacks_set 接受 role=coding 并落盘，models_list 展示 coding；落盘后 loadFishModels 正常加载", async () => {
  const fixture = createModelsFixture({ main: { provider: "p1", model: "m-main" } });
  const exec = makeConfigTool(fixture.modelsPath, fixture.credentialsPath);
  const list0 = await exec({ action: "models_list" });
  assert.match(list0, /coding/);

  const out = await exec({ action: "models_switch", role: "coding", provider: "p2", model: "flash-b" });
  assert.match(out, /restart 后生效/);
  const raw1 = JSON.parse(readFileSync(fixture.modelsPath, "utf8")) as { models: Record<string, unknown> };
  assert.deepEqual(raw1.models.coding, { provider: "p2", model: "flash-b" });

  const fb = await exec({ action: "models_fallbacks_set", role: "coding", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  assert.match(fb, /全局 coding 的兜底链设为 p3\/claude-fb/);
  const raw2 = JSON.parse(readFileSync(fixture.modelsPath, "utf8")) as { models: { fallbacks: Record<string, unknown> } };
  assert.deepEqual(raw2.models.fallbacks.coding, [{ provider: "p3", model: "claude-fb" }]);

  const sel = loadFishModels(fixture);
  assert.equal(keyOf(sel.coding), "p2/flash-b");
  assert.deepEqual(keysOf(sel.fallbacks.coding), ["p3/claude-fb"]);

  // 群覆盖
  const grp = await exec({ action: "models_switch", role: "coding", group: "123", provider: "p2", model: "local-small" });
  assert.match(grp, /restart 后生效/);
  assert.equal(keyOf(resolveGroupModels(loadFishModels(fixture), "qq:group:123").coding), "p2/local-small");

  const list1 = await exec({ action: "models_list" });
  assert.match(list1, /coding[\s\S]*p2\/flash-b/);
});

/* ───────────── fish.config.json 的 coding 块 ───────────── */

test("coding 热配置：DEFAULT_CODING_CONFIG 为 enabled=true / cooldownSeconds=30 / idleResetMinutes=30 / defaultTheme=dark，且已登记为 hot 字段；未建档时整块回落默认", () => {
  assert.deepEqual({ ...DEFAULT_CODING_CONFIG }, { enabled: true, cooldownSeconds: 30, idleResetMinutes: 30, defaultTheme: "dark" });
  assert.ok(Object.isFrozen(DEFAULT_CODING_CONFIG), "默认表应冻结");
  const field = spec("coding");
  assert.ok(field, "coding 必须登记在 FISH_CONFIG_FIELDS");
  assert.equal(field.effect, "hot", "coding 必须热生效");
  rmSync(CONFIG_PATH, { force: true });
  assert.deepEqual(loadFishConfig().config.coding, DEFAULT_CODING_CONFIG);
});

test("coding 热配置：合法值整块落盘 + 点路径局部更新保留同块其它字段，均热生效；数字串兼容", async () => {
  rmSync(CONFIG_PATH, { force: true });
  const exec = makeConfigTool(join(WORK, "models.json"), join(WORK, "auth.json"));
  writeFileSync(join(WORK, "models.json"), JSON.stringify({ providers: {} }));
  writeFileSync(join(WORK, "auth.json"), "{}");
  const out = await runSet(exec, "coding", '{"enabled":true,"cooldownSeconds":10,"idleResetMinutes":45,"defaultTheme":"light"}');
  assert.match(out, /已把 coding 改成/);
  assert.match(out, /热加载/);
  assert.doesNotMatch(out, /需重启/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), {
    coding: { enabled: true, cooldownSeconds: 10, idleResetMinutes: 45, defaultTheme: "light" },
  });
  assert.deepEqual(loadFishConfig().config.coding, { enabled: true, cooldownSeconds: 10, idleResetMinutes: 45, defaultTheme: "light" });

  // 点路径：只改目标键，其余保留
  const partial = await runSet(exec, "coding.cooldownSeconds", "60");
  assert.match(partial, /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")).coding, { enabled: true, cooldownSeconds: 60, idleResetMinutes: 45, defaultTheme: "light" });
  assert.match(await runSet(exec, "coding.enabled", false), /热加载/);
  assert.match(await runSet(exec, "coding.idleResetMinutes", 240), /热加载/);
  assert.match(await runSet(exec, "coding.defaultTheme", "dark"), /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")).coding, { enabled: false, cooldownSeconds: 60, idleResetMinutes: 240, defaultTheme: "dark" });
  assert.deepEqual(loadFishConfig().config.coding, { enabled: false, cooldownSeconds: 60, idleResetMinutes: 240, defaultTheme: "dark" });

  // 区间端点合法：cooldownSeconds 0..600、idleResetMinutes 5..240
  rmSync(CONFIG_PATH, { force: true });
  assert.match(await runSet(exec, "coding.cooldownSeconds", 0), /热加载/, "0 = 不限，合法");
  assert.match(await runSet(exec, "coding.cooldownSeconds", 600), /热加载/);
  assert.match(await runSet(exec, "coding.idleResetMinutes", 5), /热加载/);
  assert.match(await runSet(exec, "coding.idleResetMinutes", 240), /热加载/);
  assert.deepEqual(loadFishConfig().config.coding, { enabled: true, cooldownSeconds: 600, idleResetMinutes: 240, defaultTheme: "dark" });
  rmSync(CONFIG_PATH, { force: true });
});

test("coding 热配置：非法值（601 / -1 / 3.5 / 4 / 241 / blue / yes）点路径精准命中拒盘不落盘", async () => {
  rmSync(CONFIG_PATH, { force: true });
  const exec = makeConfigTool(join(WORK, "models.json"), join(WORK, "auth.json"));
  writeFileSync(join(WORK, "models.json"), JSON.stringify({ providers: {} }));
  writeFileSync(join(WORK, "auth.json"), "{}");
  assert.match(await runSet(exec, "coding.enabled", true), /热加载/);
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(await setRejection(exec, "coding.cooldownSeconds", 601), "coding.cooldownSeconds 的值不合法：coding.cooldownSeconds 必须是 0–600 的整数，已回默认");
  assert.equal(await setRejection(exec, "coding.cooldownSeconds", -1), "coding.cooldownSeconds 的值不合法：coding.cooldownSeconds 必须是 0–600 的整数，已回默认");
  assert.equal(await setRejection(exec, "coding.cooldownSeconds", 3.5), "coding.cooldownSeconds 的值不合法：coding.cooldownSeconds 必须是 0–600 的整数，已回默认");
  assert.equal(await setRejection(exec, "coding.idleResetMinutes", 4), "coding.idleResetMinutes 的值不合法：coding.idleResetMinutes 必须是 5–240 的整数，已回默认");
  assert.equal(await setRejection(exec, "coding.idleResetMinutes", 241), "coding.idleResetMinutes 的值不合法：coding.idleResetMinutes 必须是 5–240 的整数，已回默认");
  assert.equal(await setRejection(exec, "coding.defaultTheme", "blue"), "coding.defaultTheme 的值不合法：coding.defaultTheme 仅支持 light / dark，已回默认");
  assert.equal(await setRejection(exec, "coding.enabled", "yes"), "coding.enabled 的值不合法：coding.enabled 必须是 true/false");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法值被拒后文件不得改动");
  rmSync(CONFIG_PATH, { force: true });
});

test("coding 热配置：文件内非法子值告警并回默认（合法子值照用），凭据键整块拒绝，全部非法整块回默认，非对象告警，已退役的 groups 键告警忽略", () => {
  rmSync(CONFIG_PATH, { force: true });
  writeFileSync(CONFIG_PATH, JSON.stringify({ coding: { cooldownSeconds: 10, idleResetMinutes: 5, defaultTheme: "neon" } }));
  const partial = loadFishConfig();
  assert.deepEqual(partial.config.coding, { enabled: true, cooldownSeconds: 10, idleResetMinutes: 5, defaultTheme: "dark" });
  assert.ok(partial.problems.some((p) => p.includes("coding.defaultTheme 仅支持 light / dark，已回默认")), partial.problems.join("；"));
  assert.ok(!partial.problems.some((p) => p.includes("cooldownSeconds") || p.includes("idleResetMinutes")), "合法子值不该有告警");

  writeFileSync(CONFIG_PATH, JSON.stringify({ coding: { cooldownSeconds: 700, idleResetMinutes: 1 } }));
  const allBad = loadFishConfig();
  assert.deepEqual(allBad.config.coding, DEFAULT_CODING_CONFIG);
  assert.ok(allBad.problems.some((p) => p.includes("coding 至少要有一个合法字段")), allBad.problems.join("；"));

  writeFileSync(CONFIG_PATH, JSON.stringify({ coding: { enabled: true, apiKey: "sk-xxx" } }));
  const cred = loadFishConfig();
  assert.deepEqual(cred.config.coding, DEFAULT_CODING_CONFIG, "含凭据键时整块回默认");
  assert.ok(cred.problems.some((p) => p.includes("coding") && /凭据|apiKey|credential/i.test(p)), cred.problems.join("；"));

  writeFileSync(CONFIG_PATH, JSON.stringify({ coding: "yes" }));
  const notObj = loadFishConfig();
  assert.deepEqual(notObj.config.coding, DEFAULT_CODING_CONFIG);
  assert.ok(notObj.problems.some((p) => p.includes("coding")), "非对象必须有告警");

  // 权限不走配置：旧版 coding.groups 键只是未知键，告警忽略、不当权限闸
  writeFileSync(CONFIG_PATH, JSON.stringify({ coding: { enabled: false, groups: ["123"] } }));
  const legacy = loadFishConfig();
  assert.deepEqual(legacy.config.coding, { enabled: false, cooldownSeconds: 30, idleResetMinutes: 30, defaultTheme: "dark" }, "未知键忽略，合法子值照用");
  assert.ok(legacy.problems.some((p) => p.includes("groups")), "未知键必须有告警");
  assert.equal(legacy.config.coding && typeof (legacy.config.coding as Record<string, unknown>)["groups"], "undefined", "不得把 groups 合并进配置");
  rmSync(CONFIG_PATH, { force: true });
});

test("coding 热配置四处同步：fish.config.example 与 config TOOL.md 白名单表均已登记", () => {
  const example = readFileSync(join(ROOT, "fish.config.example"), "utf8");
  assert.match(example, /"coding":\s*\{/);
  assert.match(example, /"enabled":\s*true/);
  assert.match(example, /"cooldownSeconds":\s*30/);
  assert.match(example, /"idleResetMinutes":\s*30/);
  assert.match(example, /"defaultTheme":\s*"dark"/);
  assert.match(example, /"_coding":\s*"/, "必须有 _coding 注释键");
  const codingBlock = example.slice(example.indexOf('"coding": {'), example.indexOf('"_coding"'));
  assert.doesNotMatch(codingBlock, /"groups"|timeoutSeconds|maxImages/, "coding 块不得再有 groups / timeoutSeconds / maxImages");

  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.match(toolMd, /^\| coding \| 对象 \| 热加载 \|/m, "TOOL.md 白名单表必须有 coding 行");
  for (const key of ["enabled", "cooldownSeconds", "idleResetMinutes", "defaultTheme"]) {
    assert.ok(toolMd.includes(key), `TOOL.md coding 行必须说明 ${key}`);
  }
  const toolRow = toolMd.split("\n").find((line) => line.startsWith("| coding |")) ?? "";
  assert.doesNotMatch(toolRow, /groups|timeoutSeconds|maxImages/, "TOOL.md coding 行不得再有 groups / timeoutSeconds / maxImages");
});

/* ───────────── models.<role>.thinking：角色级思考强度 ───────────── */

test("loadFishModels：coding.thinking=high 与同模型无 thinking 的 main 实例隔离，null 等同省略，非法值抛中文错，byGroup 覆盖 main 后 coding 仍保留 thinkingLevel", () => {
  const main = { provider: "p1", model: "m-main" };
  const sel = loadFishModels(createModelsFixture({ main, coding: { provider: "p1", model: "m-main", thinking: "high" } }));
  assert.equal("thinkingLevel" in sel.main, false, "未配 thinking 的 main 不挂 thinkingLevel 字段");
  assert.equal(sel.coding?.thinkingLevel, "high");
  assert.notEqual(sel.coding, sel.main, "同 {provider, model} 但 thinking 不同 → 不同实例");
  assert.equal(sel.coding?.providerId, "p1");
  assert.equal(sel.coding?.modelId, "m-main");

  // 同 thinking 的角色仍共享实例；null 等同省略
  const shared = loadFishModels(createModelsFixture({
    main,
    coding: { provider: "p1", model: "m-main", thinking: "high" },
    research: { provider: "p1", model: "m-main", thinking: "high" },
    worker: { provider: "p1", model: "m-main", thinking: null },
  }));
  assert.equal(shared.coding, shared.research, "同 {provider, model, thinking} 复用同一对象");
  assert.equal(shared.worker, shared.main, "thinking: null 等同省略 → 与 main 共享");
  assert.equal("thinkingLevel" in shared.main, false);

  // byGroup 只覆盖 main：coding 仍保持自身配置与 thinkingLevel
  const byGroupSel = loadFishModels(createModelsFixture({
    main,
    coding: { provider: "p1", model: "m-main", thinking: "high" },
    byGroup: { "456": { main: { provider: "p2", model: "m-browser" } } },
  }));
  const r456 = resolveGroupModels(byGroupSel, "qq:group:456");
  assert.equal(r456.main.modelId, "m-browser");
  assert.equal(r456.coding, byGroupSel.coding, "群覆盖 main 不影响 coding");
  assert.equal(r456.coding.thinkingLevel, "high");
  assert.deepEqual(
    resolveSubagentModelChain(r456, "coding").map((c) => `${c.providerId}/${c.modelId}`),
    ["p1/m-main", "p2/m-browser"],
  );

  // 未配 thinking 时行为不变：coding 与 main 同一对象
  const plain = loadFishModels(createModelsFixture({ main, coding: { provider: "p1", model: "m-main" } }));
  assert.equal(plain.coding, plain.main);
  assert.equal(resolveGroupModels(plain, "qq:group:456").coding, resolveGroupModels(plain, "qq:group:456").main);

  for (const [where, modelsSection, label] of [
    ["全局", { main, coding: { provider: "p1", model: "m-main", thinking: "ultra" } }, "models.coding"],
    ["fallbacks", { main, fallbacks: { coding: [{ provider: "p1", model: "m-main", thinking: 1 }] } }, "models.fallbacks.coding[0]"],
  ] as const) {
    assert.throws(
      () => loadFishModels(createModelsFixture(modelsSection as Record<string, unknown>)),
      (err: unknown) => err instanceof Error && err.message.startsWith(`${label}.thinking 必须是 off / minimal / low / medium / high / xhigh / max 之一`),
      `${where} 的非法 thinking 必须报中文错`,
    );
  }
  assert.equal(schema.ROLE_THINKING_LEVELS.includes("high"), true);
  assert.deepEqual([...schema.ROLE_THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});
