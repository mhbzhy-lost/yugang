/**
 * 已退役模型角色（coding / research / sandbox / repo / speaker / image）的存量宽容忽略。
 *
 *  - 活跃角色表收敛为 12 个；这 6 个旧键连同既有 planner 统一登记在 DEPRECATED_MODEL_ROLES。
 *  - 存量 config/models.json 里全局 models.<role> / models.fallbacks.<role> / byGroup[g].<role> /
 *    byGroup[g].fallbacks.<role> 出现这些旧键时直接跳过不抛错，解析结果里不再出现。
 *  - config 工具读摘要隐藏这些旧键，且不再接受 models_switch / models_fallbacks_set / models_clear /
 *    models_disable 写入它们。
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
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");

const { loadFishModels, resolveGroupModels, resolveSubagentModelChain } = modelConfig;

const RETIRED_ROLES = ["coding", "research", "sandbox", "repo", "speaker", "image"] as const;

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

/* ───────────── 已退役模型角色 ───────────── */

test("已退役模型角色登记：DEPRECATED_MODEL_ROLES 覆盖 planner + 6 个退役角色，活跃角色表与 config 工具文案均不再列出", () => {
  assert.deepEqual(
    [...schema.DEPRECATED_MODEL_ROLES].sort(),
    ["coding", "image", "planner", "repo", "research", "sandbox", "speaker"],
    "DEPRECATED_MODEL_ROLES 应含 planner 与 6 个退役角色",
  );
  assert.deepEqual([...schema.FALLBACK_ROLES].sort(), ["browser", "drawer", "eh", "main", "news", "router", "vision", "worker"]);
  assert.deepEqual([...modelConfig.SUBAGENT_DIALOGUE_ROLE_IDS].sort(), ["eh", "news", "router", "worker"]);
  assert.deepEqual(
    [...modelConfig.GROUP_ROLES].sort(),
    ["browser", "drawer", "eh", "main", "news", "router", "vision", "vision_fallback", "wan_image", "worker"],
  );
  assert.deepEqual(
    [...modelConfig.MODEL_ROLES].sort(),
    ["asr", "browser", "drawer", "eh", "embedding", "main", "news", "router", "vision", "vision_fallback", "wan_image", "worker"],
    "活跃模型角色收敛为 12 个",
  );
  for (const role of RETIRED_ROLES) {
    assert.equal(schema.FALLBACK_ROLES.includes(role as never), false, `FALLBACK_ROLES 不应再含 ${role}`);
    assert.equal(modelConfig.SUBAGENT_DIALOGUE_ROLE_IDS.includes(role as never), false, `SUBAGENT_DIALOGUE_ROLE_IDS 不应再含 ${role}`);
    assert.equal(modelConfig.GROUP_ROLES.includes(role as never), false, `GROUP_ROLES（config 工具 ROLES 白名单）不应再含 ${role}`);
    assert.equal(modelConfig.MODEL_ROLES.includes(role as never), false, `MODEL_ROLES 不应再含 ${role}`);
    assert.equal(Object.hasOwn(modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN, role), false, `SUBAGENT_ROLE_FALLBACK_CHAIN 不应再有 ${role} 回落链`);
  }
  assert.deepEqual([...modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN.worker], ["main"]);
  assert.deepEqual([...modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN.news], ["main"]);
  assert.deepEqual([...modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN.drawer], ["main"]);
  assert.deepEqual([...modelConfig.SUBAGENT_ROLE_FALLBACK_CHAIN.eh], ["worker", "main"]);

  // config 工具 Schema 枚举与回执文案同步
  const schemaJson = JSON.parse(readFileSync(join(ROOT, "src", "tools", "config", "schema.json"), "utf8")) as {
    parameters: { properties: { role: { enum: string[]; description: string } } };
  };
  const roleEnum = schemaJson.parameters.properties.role.enum;
  assert.deepEqual(
    [...roleEnum].sort(),
    ["browser", "drawer", "eh", "main", "news", "router", "vision", "vision_fallback", "wan_image", "worker"],
  );
  for (const role of RETIRED_ROLES) {
    assert.equal(roleEnum.includes(role), false, `config schema role 枚举不应再含 ${role}`);
  }
  assert.doesNotMatch(schemaJson.parameters.properties.role.description, /coding \/do 一次性全能 Worker 编程问答/);
  const messages = JSON.parse(readFileSync(join(ROOT, "src", "tools", "config", "messages.json"), "utf8")) as Record<string, string>;
  assert.equal(
    messages["models_bad_role"],
    "role 只能是 main / vision / vision_fallback / drawer / browser / wan_image / worker / news / eh / router",
  );
  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.doesNotMatch(toolMd, /`coding` 给 `\/do` 派单的全能一次性 Worker 编程问答/, "TOOL.md 子代理角色说明不应再含 coding");
  assert.doesNotMatch(toolMd, /`repo` \/ `coding`）的 provider 与 model 必须来自/, "models_switch 对话角色清单不应再含 coding");
  assert.match(toolMd, /`worker` \/ `news` \/ `eh` \/ `router`/, "TOOL.md 应列出收敛后的 4 个子代理角色");
});

test("存量 models.json 含 6 个退役角色（全局 / fallbacks / byGroup / byGroup.fallbacks）时 loadFishModels 宽容忽略，不报错也不进解析结果", () => {
  const ref = { provider: "p2", model: "flash-b" };
  const chain = [{ provider: "p3", model: "claude-fb" }];
  const sel = loadFishModels(
    createModelsFixture({
      main: { provider: "p1", model: "m-main" },
      ...Object.fromEntries(RETIRED_ROLES.map((role) => [role, ref])),
      fallbacks: {
        ...Object.fromEntries(RETIRED_ROLES.map((role) => [role, chain])),
        worker: chain,
      },
      byGroup: {
        "123": {
          ...Object.fromEntries(RETIRED_ROLES.map((role) => [role, { provider: "p2", model: "local-small" }])),
          fallbacks: Object.fromEntries(RETIRED_ROLES.map((role) => [role, [{ provider: "p1", model: "m-vision" }]])),
          worker: { provider: "p2", model: "local-small" },
        },
        "456": { coding: ref },
      },
    }),
  );

  for (const role of RETIRED_ROLES) {
    assert.equal(Object.hasOwn(sel, role), false, `退役角色 ${role} 不进解析结果`);
    assert.equal(Object.hasOwn(sel.fallbacks, role), false, `退役角色 ${role} 的兜底链不进解析结果`);
  }

  // 现役角色照常解析：全局 worker 缺省与 main 同一对象，全局 fallbacks.worker 保留
  assert.equal(sel.worker, sel.main, "未配置 worker 时与 main 同一对象");
  assert.deepEqual(keysOf(sel.fallbacks.worker), ["p3/claude-fb"]);

  // 分群：退役键跳过，现役键照常落表；分群 fallbacks 只剩退役键时不产生覆盖
  const r123 = resolveGroupModels(sel, "qq:group:123");
  assert.equal(keyOf(r123.worker), "p2/local-small");
  assert.deepEqual(keysOf(resolveSubagentModelChain(r123, "worker")), ["p2/local-small", "p3/claude-fb", "p1/m-main"]);
  assert.equal(sel.byGroup?.["456"], undefined, "只含退役角色的分群条目不写入 byGroup");
});

test("退役角色的残缺引用 / 未知 provider / 非法 fallbacks 形状同样宽容忽略，不再拒启；未知角色仍拒启", () => {
  const base = { main: { provider: "p1", model: "m-main" } };
  assert.doesNotThrow(() => loadFishModels(createModelsFixture({ ...base, coding: { provider: "p2" } })));
  assert.doesNotThrow(() => loadFishModels(createModelsFixture({ ...base, image: { provider: "nope", model: "x" } })));
  assert.doesNotThrow(() => loadFishModels(createModelsFixture({ ...base, speaker: null })));
  assert.doesNotThrow(
    () => loadFishModels(createModelsFixture({ ...base, fallbacks: { research: "oops", repo: [{ provider: "nope", model: "x" }] } })),
  );
  assert.doesNotThrow(
    () => loadFishModels(createModelsFixture({ ...base, byGroup: { "123": { sandbox: { model: "flash-b" } } } })),
  );

  // 未知角色与非法 fallbacks 角色仍然拒启（宽容只覆盖已登记的退役角色）
  assert.throws(
    () => loadFishModels(createModelsFixture({ ...base, voice: { provider: "p1", model: "m-main" } })),
    /models 里不认识的角色：voice/,
  );
  assert.throws(
    () => loadFishModels(createModelsFixture({ ...base, fallbacks: { codin: [] } })),
    /不支持角色「codin」/,
  );
});

test("config 工具：退役角色一律拒写（models_switch / models_fallbacks_set / models_clear / models_disable）且不落盘；models_list / read 摘要隐藏存量旧键", async () => {
  const fixture = createModelsFixture({
    main: { provider: "p1", model: "m-main" },
    coding: { provider: "p2", model: "flash-b" },
    image: { provider: "p2", model: "m-browser" },
    fallbacks: { coding: [{ provider: "p3", model: "claude-fb" }], research: [{ provider: "p3", model: "claude-fb" }] },
    byGroup: { "123": { speaker: { provider: "p2", model: "flash-b" } } },
  });
  const exec = makeConfigTool(fixture.modelsPath, fixture.credentialsPath);
  const before = readFileSync(fixture.modelsPath, "utf8");

  for (const summary of [await exec({ action: "models_list" }), await exec({ action: "read" })]) {
    for (const role of RETIRED_ROLES) {
      assert.doesNotMatch(summary, new RegExp(`\\b${role}=`), `摘要不得出现退役角色 ${role}`);
    }
    assert.match(summary, /main=p1\/m-main/, "现役角色照常展示");
  }

  for (const role of RETIRED_ROLES) {
    await assert.rejects(
      () => exec({ action: "models_switch", role, provider: "p2", model: "flash-b" }),
      /role 只能是/,
      `models_switch 应拒绝 ${role}`,
    );
    await assert.rejects(() => exec({ action: "models_clear", role }), /role 只能是/, `models_clear 应拒绝 ${role}`);
    await assert.rejects(
      () => exec({ action: "models_fallbacks_set", role, fallbacks: [{ provider: "p3", model: "claude-fb" }] }),
      /role 只能是/,
      `models_fallbacks_set 应拒绝 ${role}`,
    );
    await assert.rejects(
      () => exec({ action: "models_disable", group: "123", role }),
      /仅支持为群或私聊显式禁用/,
      `models_disable 应拒绝 ${role}`,
    );
  }
  assert.equal(readFileSync(fixture.modelsPath, "utf8"), before, "拒写不得落盘");

  // 现役角色照常可写
  const ok = await exec({ action: "models_switch", role: "worker", provider: "p2", model: "flash-b" });
  assert.match(ok, /restart 后生效/);
  assert.equal(keyOf(loadFishModels(fixture).worker), "p2/flash-b");
});

/* ───────────── models.<role>.thinking：角色级思考强度（现役角色） ───────────── */

test("loadFishModels：worker.thinking=high 与同模型无 thinking 的 main 实例隔离，null 等同省略，非法值抛中文错，byGroup 覆盖 main 后 worker 仍保留 thinkingLevel", () => {
  const main = { provider: "p1", model: "m-main" };
  const sel = loadFishModels(createModelsFixture({ main, worker: { provider: "p1", model: "m-main", thinking: "high" } }));
  assert.equal("thinkingLevel" in sel.main, false, "未配 thinking 的 main 不挂 thinkingLevel 字段");
  assert.equal(sel.worker.thinkingLevel, "high");
  assert.notEqual(sel.worker, sel.main, "同 {provider, model} 但 thinking 不同 → 不同实例");
  assert.equal(sel.worker.providerId, "p1");
  assert.equal(sel.worker.modelId, "m-main");

  // 同 thinking 的角色仍共享实例；null 等同省略
  const shared = loadFishModels(createModelsFixture({
    main,
    worker: { provider: "p1", model: "m-main", thinking: "high" },
    eh: { provider: "p1", model: "m-main", thinking: "high" },
    router: { provider: "p1", model: "m-main", thinking: null },
  }));
  assert.equal(shared.worker, shared.eh, "同 {provider, model, thinking} 复用同一对象");
  assert.equal(shared.router, shared.main, "thinking: null 等同省略 → 与 main 共享");
  assert.equal("thinkingLevel" in shared.main, false);

  // byGroup 只覆盖 main：worker 仍保持自身配置与 thinkingLevel
  const byGroupSel = loadFishModels(createModelsFixture({
    main,
    worker: { provider: "p1", model: "m-main", thinking: "high" },
    byGroup: { "456": { main: { provider: "p2", model: "m-browser" } } },
  }));
  const r456 = resolveGroupModels(byGroupSel, "qq:group:456");
  assert.equal(r456.main.modelId, "m-browser");
  assert.equal(r456.worker, byGroupSel.worker, "群覆盖 main 不影响 worker");
  assert.equal(r456.worker.thinkingLevel, "high");
  assert.deepEqual(
    resolveSubagentModelChain(r456, "worker").map((c) => `${c.providerId}/${c.modelId}`),
    ["p1/m-main", "p2/m-browser"],
  );

  // 未配 thinking 时行为不变：worker 与 main 同一对象
  const plain = loadFishModels(createModelsFixture({ main, worker: { provider: "p1", model: "m-main" } }));
  assert.equal(plain.worker, plain.main);
  assert.equal(resolveGroupModels(plain, "qq:group:456").worker, resolveGroupModels(plain, "qq:group:456").main);

  for (const [where, modelsSection, label] of [
    ["全局", { main, worker: { provider: "p1", model: "m-main", thinking: "ultra" } }, "models.worker"],
    ["fallbacks", { main, fallbacks: { worker: [{ provider: "p1", model: "m-main", thinking: 1 }] } }, "models.fallbacks.worker[0]"],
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

/* ───────────── 全能 Worker 候选链（只留 worker / fallbacks / main） ───────────── */

test("resolveUnifiedWorkerCandidates：只保留 worker / fallbacks / main 语义——显式 fallbacks 时严格走 worker → fallbacks 不混 main，否则走 worker → main，去重保序并保留首个 thinkingLevel", async () => {
  const { resolveUnifiedWorkerCandidates } = await import("../src/app/worker-wiring.ts");

  const implicit = resolveUnifiedWorkerCandidates({
    worker: { provider: "p1", id: "m-worker" },
    main: { provider: "p2", id: "m-main" },
  });
  assert.deepEqual(implicit.map((c) => `${c.provider}/${c.id}`), ["p1/m-worker", "p2/m-main"]);

  const explicit = resolveUnifiedWorkerCandidates({
    worker: { provider: "p1", id: "m-worker" },
    fallbacks: [{ provider: "p3", id: "m-fb" }],
    main: { provider: "p2", id: "m-main" },
  });
  assert.deepEqual(explicit.map((c) => `${c.provider}/${c.id}`), ["p1/m-worker", "p3/m-fb"], "显式 fallbacks 不得混入 main");

  const onlyMain = resolveUnifiedWorkerCandidates({ main: { provider: "p2", id: "m-main" } });
  assert.deepEqual(onlyMain.map((c) => `${c.provider}/${c.id}`), ["p2/m-main"]);

  const dedup = resolveUnifiedWorkerCandidates({
    worker: { provider: "p1", id: "same", thinkingLevel: "high" },
    main: { provider: "p1", id: "same", thinkingLevel: "low" },
  });
  assert.deepEqual(dedup, [{ provider: "p1", id: "same", thinkingLevel: "high" }], "同 provider:id 去重后保留首个（worker）的 thinkingLevel");

  assert.deepEqual(resolveUnifiedWorkerCandidates({}), []);
});
