/**
 * 子代理细粒度模型角色与缺省回落链（收敛后的现役角色 worker / news / eh / router）：
 *  - loadFishModels 接受 models.{worker,news,eh,router} 及 fallbacks.* 与 byGroup[g].*（含 null | [] 显式清空）
 *  - resolveSubagentModelChain：仅配 main 时全部回落 main；配 worker 时 eh 回落 worker，news / drawer 仍回落目标群 main；
 *    显式角色与 fallbacks 保序去重
 *  - byGroup["10001"] 覆盖生效；state.ts 为现役角色挂载 provider（YUGANG_ROOT 隔离，环境必须在首次 import src/ 之前设好）
 *  - config 工具的 models_switch / models_clear 接受现役角色，models_disable 一律拒绝，已退役角色一律拒写
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── 隔离运行时根：paths.ts 的常量在模块加载时求值，所以环境必须先于任何 src/ 的 import ──
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-roles-"));
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(RT_HOME, { recursive: true });

const KEY = "sk-test-subagent-roles-key";
const providers = {
  "p-main": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/main/v1",
    models: [
      { id: "m-main", input: ["text", "image"] },
      { id: "m-fb-main", input: ["text"] },
    ],
  },
  "p-worker": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/worker/v1",
    models: [{ id: "m-worker", input: ["text"] }],
  },
  "p-browser": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/browser/v1",
    models: [{ id: "m-browser", input: ["text"] }],
  },
  "p-news": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/news/v1",
    models: [{ id: "m-news", input: ["text"] }],
  },
  "p-research": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/research/v1",
    models: [{ id: "m-research", input: ["text"] }],
  },
  "p-planner": {
    api: "openai-completions",
    baseUrl: "https://example.invalid/planner/v1",
    models: [{ id: "m-planner", input: ["text"] }],
  },
};
const auth = Object.fromEntries(Object.keys(providers).map((id) => [id, { type: "api_key", key: KEY }]));

/** state.ts 的隔离根：全局 news 走独立 provider，byGroup["10001"] 把 news 覆盖到 worker 同款模型；
 *  存量已退役角色（research / planner / coding / speaker / image）残留键必须宽容忽略、不再挂载 provider。 */
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: {
      main: { provider: "p-main", model: "m-main" },
      worker: { provider: "p-worker", model: "m-worker" },
      news: { provider: "p-news", model: "m-news" },
      research: { provider: "p-research", model: "m-research" },
      planner: { provider: "p-planner", model: "m-planner" },
      image: { provider: "p-research", model: "m-research" },
      fallbacks: { planner: [{ provider: "p-worker", model: "m-worker" }] },
      byGroup: {
        "10001": { news: { provider: "p-worker", model: "m-worker" } },
        "10002": { planner: null },
      },
    },
    providers,
  }),
);
writeFileSync(join(RT_ROOT, "config", "auth.json"), JSON.stringify(auth), { mode: 0o600 });

const savedEnv = {
  YUGANG_ROOT: process.env.YUGANG_ROOT,
  YUGANG_HOME: process.env.YUGANG_HOME,
  YUGANG_FISH_CONFIG: process.env.YUGANG_FISH_CONFIG,
  PROMPT_ROOT: process.env.PROMPT_ROOT,
  AGENTS_ROOT: process.env.AGENTS_ROOT,
  MEDIA_ROOT: process.env.MEDIA_ROOT,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
};
process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
delete process.env.YUGANG_FISH_CONFIG;
process.env.PROMPT_ROOT = join(ROOT, "prompt");
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");

const modelConfig = await import("../src/model/config.ts");
const {
  DEPRECATED_MODEL_ROLES,
  FALLBACK_ROLES,
  GROUP_ROLES,
  MODEL_ROLES,
  SUBAGENT_DIALOGUE_ROLE_IDS,
  loadFishModels,
  resolveGroupModels,
  resolveSubagentModelChain,
} = modelConfig;
const state = await import("../src/app/state.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");

for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

after(() => rmSync(WORK, { recursive: true, force: true }));

const NEW_ROLES = ["worker", "news", "eh", "router"] as const;
const RETIRED_ROLES = ["coding", "research", "sandbox", "repo", "speaker", "image"] as const;
const key = (cfg: { providerId: string; modelId: string }): string => `${cfg.providerId}/${cfg.modelId}`;
const keys = (chain: readonly { providerId: string; modelId: string }[]): string[] => chain.map(key);
/** SubagentModelRef 形状（provider + modelId）的候选链键：与 FishModelConfig 的 keys 区分。 */
const refKeys = (chain: readonly { provider: string; modelId: string }[]): string[] => chain.map((c) => `${c.provider}/${c.modelId}`);

function scratch(t: { after: (fn: () => void) => void }, models: Record<string, unknown>): {
  modelsPath: string;
  credentialsPath: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "yg-subagent-roles-scratch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const credentialsPath = join(dir, "auth.json");
  writeFileSync(modelsPath, JSON.stringify({ models, providers }));
  writeFileSync(credentialsPath, JSON.stringify(auth), { mode: 0o600 });
  return { modelsPath, credentialsPath };
}

test("角色表登记：FALLBACK_ROLES / GROUP_ROLES 覆盖 4 个现役子代理角色，不含已退役角色", () => {
  for (const role of NEW_ROLES) {
    assert.ok((FALLBACK_ROLES as readonly string[]).includes(role), `FALLBACK_ROLES 应含 ${role}`);
    assert.ok((GROUP_ROLES as readonly string[]).includes(role), `GROUP_ROLES 应含 ${role}`);
    assert.ok((MODEL_ROLES as readonly string[]).includes(role), `MODEL_ROLES 应含 ${role}`);
  }
  assert.deepEqual([...SUBAGENT_DIALOGUE_ROLE_IDS], ["worker", "news", "eh", "router"]);
  for (const role of RETIRED_ROLES) {
    assert.ok(!(FALLBACK_ROLES as readonly string[]).includes(role), `FALLBACK_ROLES 不应含 ${role}`);
    assert.ok(!(GROUP_ROLES as readonly string[]).includes(role), `GROUP_ROLES 不应含 ${role}`);
    assert.ok(!(MODEL_ROLES as readonly string[]).includes(role), `MODEL_ROLES 不应含 ${role}`);
    assert.ok((DEPRECATED_MODEL_ROLES as readonly string[]).includes(role), `DEPRECATED_MODEL_ROLES 应含 ${role}`);
  }
});

test("loadFishModels 接受 models.{worker,news,eh,router}、fallbacks.* 与 byGroup[g].*（null | [] 显式清空）", (t) => {
  const { modelsPath, credentialsPath } = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    worker: { provider: "p-worker", model: "m-worker" },
    news: { provider: "p-news", model: "m-news" },
    eh: { provider: "p-worker", model: "m-worker" },
    router: { provider: "p-browser", model: "m-browser" },
    browser: { provider: "p-browser", model: "m-browser" },
    fallbacks: {
      main: [{ provider: "p-main", model: "m-fb-main" }],
      worker: [{ provider: "p-main", model: "m-fb-main" }],
      eh: [{ provider: "p-browser", model: "m-browser" }],
    },
    byGroup: {
      "10001": {
        news: { provider: "p-worker", model: "m-worker" },
        fallbacks: { worker: [], main: null, eh: [{ provider: "p-news", model: "m-news" }] },
      },
    },
  });
  const sel = loadFishModels({ modelsPath, credentialsPath });

  // 全局角色：显式配置的返回对应 provider / model；同 {provider, model} 复用同一对象；未配置的回落 main
  assert.equal(key(sel.worker!), "p-worker/m-worker");
  assert.equal(key(sel.news!), "p-news/m-news");
  assert.equal(key(sel.router!), "p-browser/m-browser");
  assert.equal(sel.eh, sel.worker, "eh 与 worker 同 {provider, model} 应复用同一 FishModelConfig");

  // 全局兜底链（既有语义：剔除自身后的显式兜底项）：各角色独立保序去重
  assert.deepEqual(keys(sel.fallbacks.worker), ["p-main/m-fb-main"]);
  assert.deepEqual(keys(sel.fallbacks.eh), ["p-browser/m-browser"]);
  assert.deepEqual(keys(sel.fallbacks.news), []);
  assert.deepEqual(keys(sel.fallbacks.router), []);

  // byGroup：角色覆盖复用全局同款对象；fallbacks 显式 [] 与 null 都表示该会话清空
  const g = sel.byGroup!["10001"]!;
  assert.equal(g.news, sel.worker);
  assert.deepEqual(g.fallbacks!.worker, []);
  assert.equal(g.fallbacks!.main, null);
  assert.deepEqual(keys(g.fallbacks!.eh!), ["p-news/m-news"]);

  const hit = resolveGroupModels(sel, "qq:group:10001");
  assert.equal(hit.news, sel.worker);
  assert.deepEqual(keys(hit.fallbacks.worker), [], "byGroup fallbacks.worker=[] 显式清空，不回落全局");
  assert.deepEqual(keys(hit.fallbacks.main), [], "byGroup fallbacks.main=null 显式清空");
  assert.deepEqual(keys(hit.fallbacks.eh), ["p-news/m-news"]);
  assert.equal(hit.router, sel.router, "未覆盖的角色回落全局");

  const other = resolveGroupModels(sel, "qq:group:20002");
  assert.equal(other.news, sel.news, "未列入 byGroup 的群回落全局 news");
  assert.deepEqual(keys(other.fallbacks.worker), ["p-main/m-fb-main"]);
});

test("loadFishModels 仍拒启未知角色与非法 fallbacks 角色", (t) => {
  const bad = scratch(t, { main: { provider: "p-main", model: "m-main" }, subagent: { provider: "p-worker", model: "m-worker" } });
  assert.throws(() => loadFishModels(bad), /不认识的角色：subagent/);
  const badFb = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    fallbacks: { worker: [{ provider: "p-worker", model: "m-worker" }], intern: [] },
  });
  assert.throws(() => loadFishModels(badFb), /不支持角色「intern」/);
});

test("resolveSubagentModelChain：仅配 main 时全部角色回落 main（含 main 的兜底链）", (t) => {
  const { modelsPath, credentialsPath } = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    fallbacks: { main: [{ provider: "p-worker", model: "m-worker" }] },
  });
  const sel = loadFishModels({ modelsPath, credentialsPath });
  const resolved = resolveGroupModels(sel, "qq:group:10001");
  for (const role of ["worker", "news", "eh", "drawer"] as const) {
    assert.deepEqual(keys(resolveSubagentModelChain(resolved, role)), ["p-main/m-main", "p-worker/m-worker"], `${role} 应回落 main 链`);
  }
});

test("resolveSubagentModelChain：配 worker 时 eh 回落 worker，news / drawer 仍回落目标群 main", (t) => {
  const { modelsPath, credentialsPath } = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    worker: { provider: "p-worker", model: "m-worker" },
    fallbacks: { worker: [{ provider: "p-news", model: "m-news" }] },
    byGroup: { "10001": { main: { provider: "p-research", model: "m-research" } } },
  });
  const sel = loadFishModels({ modelsPath, credentialsPath });

  const globalResolved = resolveGroupModels(sel);
  assert.deepEqual(keys(resolveSubagentModelChain(globalResolved, "eh")), ["p-worker/m-worker", "p-news/m-news", "p-main/m-main"], "eh 应先 worker 再 main");
  assert.deepEqual(keys(resolveSubagentModelChain(globalResolved, "worker")), ["p-worker/m-worker", "p-news/m-news", "p-main/m-main"]);
  assert.deepEqual(keys(resolveSubagentModelChain(globalResolved, "news")), ["p-main/m-main"], "news 只回落 main，不经 worker");
  assert.deepEqual(keys(resolveSubagentModelChain(globalResolved, "drawer")), ["p-main/m-main"]);

  // 目标群 main：byGroup 覆盖 main 后 news 回落到该群的 main，而不是全局 main
  const groupResolved = resolveGroupModels(sel, "qq:group:10001");
  assert.deepEqual(keys(resolveSubagentModelChain(groupResolved, "news")), ["p-research/m-research"]);
  assert.deepEqual(keys(resolveSubagentModelChain(groupResolved, "eh")), ["p-worker/m-worker", "p-news/m-news", "p-research/m-research"]);
});

test("resolveSubagentModelChain：eh 不经 browser；显式角色与 fallbacks 保序去重", (t) => {
  const { modelsPath, credentialsPath } = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    worker: { provider: "p-worker", model: "m-worker" },
    browser: { provider: "p-browser", model: "m-browser" },
  });
  const sel = loadFishModels({ modelsPath, credentialsPath });
  const resolved = resolveGroupModels(sel);
  assert.deepEqual(keys(resolveSubagentModelChain(resolved, "eh")), ["p-worker/m-worker", "p-main/m-main"], "eh 不经 browser");
  assert.deepEqual(keys(resolveSubagentModelChain(resolved, "drawer")), ["p-main/m-main"]);

  // 显式 eh + fallbacks.eh 含与 worker / fallbacks.worker 重复项：保序去重，不丢不多
  const explicit = scratch(t, {
    main: { provider: "p-main", model: "m-main" },
    worker: { provider: "p-worker", model: "m-worker" },
    browser: { provider: "p-browser", model: "m-browser" },
    eh: { provider: "p-news", model: "m-news" },
    fallbacks: {
      eh: [{ provider: "p-browser", model: "m-browser" }, { provider: "p-main", model: "m-fb-main" }],
      worker: [{ provider: "p-main", model: "m-fb-main" }],
    },
  });
  const sel2 = loadFishModels(explicit);
  const resolved2 = resolveGroupModels(sel2);
  assert.deepEqual(keys(resolveSubagentModelChain(resolved2, "eh")), [
    "p-news/m-news",
    "p-browser/m-browser",
    "p-main/m-fb-main",
    "p-worker/m-worker",
    "p-main/m-main",
  ]);
});

test("state.ts：现役角色 provider 挂载进共享 Models 池，byGroup 覆盖按会话生效，已退役角色不再挂载", () => {
  // 全局 news 用独立 provider：必须在池里，否则 streamSimple 取不到
  assert.ok(state.models.getModel("p-news", "m-news"), "全局 news 的 provider 应已挂载");
  assert.ok(state.models.getModel("p-worker", "m-worker"), "全局 worker 的 provider 应已挂载");
  assert.ok(state.models.getModel("p-main", "m-main"));
  assert.equal(state.models.getModel("p-research", "m-research"), undefined, "已退役的 research 不应再挂载 provider");
  assert.equal(state.models.getModel("p-planner", "m-planner"), undefined, "已退役的 planner 不应再挂载 provider");

  const g = state.modelsForChat("qq:group:10001");
  assert.equal(g.news, state.modelSelection.worker, "byGroup[10001].news 覆盖为 worker 同款对象");
  assert.deepEqual(keys(resolveSubagentModelChain(g, "news")), ["p-worker/m-worker", "p-main/m-main"]);

  const other = state.modelsForChat("qq:group:20002");
  assert.equal(other.news, state.modelSelection.news);
  assert.deepEqual(keys(resolveSubagentModelChain(other, "news")), ["p-news/m-news", "p-main/m-main"], "news 只回落 main");
  assert.equal(other.eh, state.modelSelection.main, "未配置的 eh 与 main 同一对象");
});

test("config 工具：models_switch / models_clear 接受现役角色，models_disable 与已退役角色一律拒绝", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-subagent-roles-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const credentialsPath = join(dir, "auth.json");
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "p-main", model: "m-main" } }, providers }));
  writeFileSync(credentialsPath, JSON.stringify(auth), { mode: 0o600 });

  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    modelsPath,
    master: "10001",
    chatKeyOf: () => "qq:private:10001",
    triggerOf: () => ({ userId: "10001", senderName: "主人" }),
  } as never);
  assert.ok(tool);
  const api = {
    conversationId: "conv-master-private",
    callId: "call-1",
    submissionId: "sub-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
    details: async () => {},
  } as never;
  const exec = async (args: Record<string, unknown>): Promise<string> => {
    const res = (await tool.execute(args as never, api, BACKGROUND_CONTEXT)) as { output: Array<{ type: string; text?: string }> };
    return res.output.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
  };

  const sw = await exec({ action: "models_switch", role: "news", provider: "p-news", model: "m-news" });
  assert.match(sw, /news/);
  assert.match(sw, /p-news\/m-news/);
  const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: Record<string, unknown> };
  assert.deepEqual(raw.models.news, { provider: "p-news", model: "m-news" });
  loadFishModels({ modelsPath, credentialsPath });

  const listOut = await exec({ action: "models_list" });
  assert.match(listOut, /news=p-news\/m-news/);
  assert.match(listOut, /worker=\(未配置\)/);

  for (const role of NEW_ROLES) {
    await assert.rejects(() => exec({ action: "models_disable", group: "174408629", role }), /仅支持为群或私聊显式禁用/, `models_disable 应拒绝 ${role}`);
  }
  for (const role of RETIRED_ROLES) {
    await assert.rejects(
      () => exec({ action: "models_switch", role, provider: "p-news", model: "m-news" }),
      /role 只能是/,
      `models_switch 应拒绝已退役角色 ${role}`,
    );
  }
  const byGroupSwitch = await exec({ action: "models_switch", role: "worker", group: "174408629", provider: "p-worker", model: "m-worker" });
  assert.match(byGroupSwitch, /已切换群 174408629 的 worker/);
  const cleared = await exec({ action: "models_clear", role: "news" });
  assert.match(cleared, /已清除全局/);
});
