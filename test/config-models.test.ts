/**
 * config 工具的模型角色表与 models.byGroup 全生命周期测试：
 *  - read / models_list：展示全部 7 个可写角色 + 只读 embedding + byGroup（含 null -> off、空对象告警、零密钥泄露）
 *  - models_switch：全局切 wan_image（透传不校验 model 清单）、按群覆盖（QQ 裸数字 + wechat:room1）、非法群键与 embedding 拒绝
 *  - group="private"：私聊覆盖的切换 / 清除 / 显式禁用 / 展示与按群同款（回执文案区分私聊），落盘后 resolveGroupModels 只对私聊命中
 *  - models_disable：按群显式禁用 vision_fallback / wan_image（写 null），落盘后 resolveGroupModels 返回 undefined；其余角色与缺参拒绝
 *  - models_clear：按群单角色 / 整群 / 全局可选角色清除与空对象自动裁剪、noop 与拒绝清除 main/embedding
 *  - models.planner：models_switch / models_disable（全局或按群写 null）/ models_clear 全生命周期，候选链绝不回退 main
 *  - models.asr：全局独占的只读可选角色，loadFishModels 完整解析 / 缺凭据不拒启 / null 与省略即未配置 / 非法配置与 byGroup 覆盖拒启
 *  - models_list / read 只读展示 asr=<provider>/<model> / asr=off / asr=(未配置)，models_switch / models_clear / models_disable 一律拒绝不落盘
 *  - 每次落盘均经 loadFishModels + resolveGroupModels 验证无格式回归
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadFishModels, resolveGroupModels } from "../src/model/config.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MASTER_QQ = "10001";
const SECRET_MAIN = "sk-test-secret-main-key-do-not-leak";
const SECRET_WAN = "sk-test-secret-wan-key-do-not-leak";

function loadMerged() {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

/** extra：追加 provider 与凭据条目（合并到内置表里），供 asr 这类独立 provider 的角色使用；不传时与原先完全一致。 */
function makeTempConfigEnv(
  t: { after: (fn: () => void) => void },
  modelsOverride?: Record<string, unknown>,
  extra?: { providers?: Record<string, unknown>; auth?: Record<string, unknown> },
) {
  const dir = mkdtempSync(join(tmpdir(), "yg-config-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const credentialsPath = join(dir, "auth.json");
  const baseModels = {
    models: {
      main: { provider: "p1", model: "m-main" },
      vision: { provider: "p1", model: "m-vision" },
      vision_fallback: { provider: "p2", model: "m-fallback" },
      drawer: { provider: "p1", model: "m-drawer" },
      browser: { provider: "p2", model: "m-browser" },
      wan_image: { provider: "p-wan", model: "wan2.6-i2v" },
      image: { provider: "p-img", model: "img-v1" },
      embedding: { provider: "p-emb", model: "text-embedding-v4", dimensions: 512 },
      ...(modelsOverride ?? {}),
    },
    providers: {
      p1: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/p1/v1",
        models: [
          { id: "m-main", input: ["text"] },
          { id: "m-vision", input: ["text", "image"] },
          { id: "m-drawer", input: ["text"] },
          { id: "m-alt", input: ["text"] },
        ],
      },
      p2: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/p2/v1",
        models: [
          { id: "m-fallback", input: ["text", "image"] },
          { id: "m-browser", input: ["text"] },
          { id: "m-group-main", input: ["text"] },
        ],
      },
      "p-wan": {
        api: "openai-completions",
        baseUrl: "https://example.invalid/wan/compatible-mode/v1",
        models: [],
      },
      "p-img": {
        api: "openai-completions",
        baseUrl: "https://example.invalid/img/v1",
        models: [],
      },
      "p-emb": {
        api: "openai-completions",
        baseUrl: "https://example.invalid/emb/v1",
        models: [],
      },
      ...(extra?.providers ?? {}),
    },
  };
  writeFileSync(modelsPath, `${JSON.stringify(baseModels, null, 2)}\n`);
  writeFileSync(
    credentialsPath,
    `${JSON.stringify({
      p1: { type: "api_key", key: SECRET_MAIN },
      p2: { type: "api_key", key: SECRET_MAIN },
      "p-wan": { type: "api_key", key: SECRET_WAN },
      "p-img": { type: "api_key", key: SECRET_MAIN },
      "p-emb": { type: "api_key", key: SECRET_MAIN },
      ...(extra?.auth ?? {}),
    }, null, 2)}\n`,
  );

  const { prompts, manifests } = loadMerged();
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    modelsPath,
    master: MASTER_QQ,
    chatKeyOf: () => `qq:private:${MASTER_QQ}`,
    triggerOf: () => ({ userId: MASTER_QQ, senderName: "主人" }),
  } as never);
  assert.ok(tool, "应创建 config 工具");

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

  return { modelsPath, credentialsPath, exec, prompts };
}

test("read / models_list：展示 wan_image、embedding、byGroup（含 null->off 与空对象告警），不泄露密钥", async (t) => {
  const { exec } = makeTempConfigEnv(t, {
    byGroup: {
      "174408629": { main: { provider: "p2", model: "m-group-main" }, vision_fallback: null },
      "999999": {},
    },
  });

  const listOut = await exec({ action: "models_list" });
  assert.match(listOut, /wan_image=p-wan\/wan2\.6-i2v/);
  assert.match(listOut, /embedding=p-emb\/text-embedding-v4 \(dims 512\)/);
  assert.match(listOut, /byGroup\[174408629\]: main=p2\/m-group-main, vision_fallback=off/);
  assert.match(listOut, /byGroup\[999999\]: \(空对象，重启会拒启\)/);
  assert.ok(!listOut.includes(SECRET_MAIN));
  assert.ok(!listOut.includes(SECRET_WAN));

  const readOut = await exec({ action: "read" });
  assert.match(readOut, /wan_image=p-wan\/wan2\.6-i2v/);
  assert.match(readOut, /byGroup\[174408629\]: main=p2\/m-group-main, vision_fallback=off/);
  assert.ok(!readOut.includes(SECRET_MAIN));
  assert.ok(!readOut.includes(SECRET_WAN));
});

test("models_switch：全局切 wan_image 不校验 provider.models；缺 provider 拒绝", async (t) => {
  const { exec, modelsPath, credentialsPath } = makeTempConfigEnv(t);

  const out = await exec({ action: "models_switch", role: "wan_image", provider: "p-wan", model: "wan2.7-i2v-turbo" });
  assert.match(out, /wan_image/);
  assert.match(out, /p-wan\/wan2\.7-i2v-turbo/);

  const sel = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(sel.wanImage?.provider, "p-wan");
  assert.equal(sel.wanImage?.modelId, "wan2.7-i2v-turbo");

  await assert.rejects(
    () => exec({ action: "models_switch", role: "wan_image", provider: "missing-provider", model: "wan2.7-i2v" }),
    /providers 里没有 missing-provider/,
  );
});

test("models_switch：带 group 写入 byGroup（QQ 裸数字 + wechat:room1），非法群键与 embedding 拒绝且不落盘", async (t) => {
  const { exec, modelsPath, credentialsPath } = makeTempConfigEnv(t);

  const out1 = await exec({
    action: "models_switch",
    group: "174408629",
    role: "main",
    provider: "p2",
    model: "m-group-main",
  });
  assert.match(out1, /174408629/);
  assert.match(out1, /restart/);

  const out2 = await exec({
    action: "models_switch",
    group: "wechat:room1",
    role: "wan_image",
    provider: "p-wan",
    model: "wan-wechat-custom",
  });
  assert.match(out2, /wechat:room1/);

  const sel = loadFishModels({ modelsPath, credentialsPath });
  const qqResolved = resolveGroupModels(sel, "qq:group:174408629");
  assert.equal(qqResolved.main.providerId, "p2");
  assert.equal(qqResolved.main.modelId, "m-group-main");
  assert.equal(qqResolved.vision.modelId, "m-vision", "同群未覆盖角色回落全局");
  assert.equal(qqResolved.wanImage?.modelId, "wan2.6-i2v", "他群覆盖不影响本群");

  const wxResolved = resolveGroupModels(sel, "wechat:group:room1");
  assert.equal(wxResolved.main.modelId, "m-main");
  assert.equal(wxResolved.wanImage?.modelId, "wan-wechat-custom");

  const beforeBad = readFileSync(modelsPath, "utf8");
  for (const badGroup of ["qq:123", "qq:group:123", "123#爱莉希雅", "unknown:1"]) {
    await assert.rejects(
      () => exec({ action: "models_switch", group: badGroup, role: "main", provider: "p1", model: "m-alt" }),
      /群键/,
      `应拒绝非法群键 ${badGroup}`,
    );
  }
  await assert.rejects(
    () => exec({ action: "models_switch", group: "174408629", role: "embedding", provider: "p-emb", model: "emb-2" }),
    /role 只能是/,
  );
  assert.equal(readFileSync(modelsPath, "utf8"), beforeBad, "非法调用不得落盘");
});

test("models_disable：按群写 null 显式禁用 vision_fallback / wan_image，其余角色与缺参拒绝", async (t) => {
  const { exec, modelsPath, credentialsPath } = makeTempConfigEnv(t);

  const out1 = await exec({ action: "models_disable", group: "174408629", role: "vision_fallback" });
  assert.match(out1, /174408629/);
  assert.match(out1, /vision_fallback/);

  const out2 = await exec({ action: "models_disable", group: "174408629", role: "wan_image" });
  assert.match(out2, /wan_image/);

  const sel = loadFishModels({ modelsPath, credentialsPath });
  const resolved = resolveGroupModels(sel, "qq:group:174408629");
  assert.equal(resolved.visionFallback, undefined, "显式 null 禁用后不得回落全局 vision_fallback");
  assert.equal(resolved.wanImage, undefined, "显式 null 禁用后不得回落全局 wan_image");

  const other = resolveGroupModels(sel, "qq:group:888888");
  assert.equal(other.visionFallback?.modelId, "m-fallback", "其他群不受影响");
  assert.equal(other.wanImage?.modelId, "wan2.6-i2v", "其他群不受影响");

  await assert.rejects(() => exec({ action: "models_disable", role: "vision_fallback" }), /需要 group 和 role/);
  await assert.rejects(() => exec({ action: "models_disable", group: "174408629" }), /需要 group 和 role/);
  for (const role of ["main", "vision", "drawer", "browser", "image", "embedding", "worker", "news", "research", "eh", "sandbox", "repo"]) {
    await assert.rejects(
      () => exec({ action: "models_disable", group: "174408629", role }),
      /仅支持为群或私聊显式禁用/,
      `models_disable 应拒绝 ${role}`,
    );
  }
});

test("models_clear：单角色/整群/全局清除、空对象自动裁剪、noop 与拒绝清除 main/embedding", async (t) => {
  const { exec, modelsPath, credentialsPath } = makeTempConfigEnv(t);

  // 缺参报错
  await assert.rejects(() => exec({ action: "models_clear" }), /至少需要 group 或 role/);

  // 先写入两群覆盖（含 null 禁用）
  await exec({ action: "models_disable", group: "174408629", role: "vision_fallback" });
  await exec({ action: "models_switch", group: "wechat:room1", role: "main", provider: "p2", model: "m-group-main" });

  // 清除 174408629 的 vision_fallback（null）→ 该群变空，自动裁剪 byGroup["174408629"]
  const c1 = await exec({ action: "models_clear", group: "174408629", role: "vision_fallback" });
  assert.match(c1, /回落全局/);
  let raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: { byGroup?: Record<string, unknown> } };
  assert.equal("174408629" in (raw.models.byGroup ?? {}), false);
  loadFishModels({ modelsPath, credentialsPath });

  // 再次清除同一目标 → noop
  const noop1 = await exec({ action: "models_clear", group: "174408629", role: "vision_fallback" });
  assert.match(noop1, /无需清除/);

  // 只传 group 清除 wechat:room1 整群 → byGroup 变空，自动删除 byGroup 键
  const c2 = await exec({ action: "models_clear", group: "wechat:room1" });
  assert.match(c2, /全部按群覆盖/);
  raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: { byGroup?: Record<string, unknown> } };
  assert.equal("byGroup" in raw.models, false, "空 byGroup 应被自动删除");
  loadFishModels({ modelsPath, credentialsPath });

  // 清除全局可选角色（已退役的旧角色键宽容忽略，但不再接受写入 / 清除）
  for (const role of ["vision", "vision_fallback", "drawer", "browser", "wan_image"]) {
    const out = await exec({ action: "models_clear", role });
    assert.match(out, /已清除全局/);
    loadFishModels({ modelsPath, credentialsPath });
  }
  for (const role of ["image", "coding", "research", "sandbox", "repo", "speaker"]) {
    await assert.rejects(() => exec({ action: "models_clear", role }), /role 只能是/, `models_clear 应拒绝已退役角色 ${role}`);
  }
  const noopGlobal = await exec({ action: "models_clear", role: "wan_image" });
  assert.match(noopGlobal, /无需清除/);

  // 拒绝清除全局 main 与 embedding
  await assert.rejects(() => exec({ action: "models_clear", role: "main" }), /全局 main 角色不能清除/);
  await assert.rejects(() => exec({ action: "models_clear", role: "embedding" }), /role 只能是/);
});

test("group=\"private\"：models_switch / models_disable / models_clear / models_list 读写 byGroup.private，只对私聊生效且回执区分私聊", async (t) => {
  const { exec, modelsPath, credentialsPath } = makeTempConfigEnv(t);

  // 切换私聊 main → p2/m-group-main；群聊与全局不动
  const sw = await exec({ action: "models_switch", group: "private", role: "main", provider: "p2", model: "m-group-main" });
  assert.match(sw, /已切换私聊的 main/);
  assert.match(sw, /p2\/m-group-main/);
  assert.match(sw, /restart/);
  assert.doesNotMatch(sw, /已切换群/, "私聊回执不得写成「群」");

  // 私聊视觉走 p2/m-fallback，并显式禁用私聊 wan_image
  const swVision = await exec({ action: "models_switch", group: "private", role: "vision", provider: "p2", model: "m-fallback" });
  assert.match(swVision, /已切换私聊的 vision/);
  const dis = await exec({ action: "models_disable", group: "private", role: "wan_image" });
  assert.match(dis, /已为私聊显式禁用 wan_image/);

  // 展示：按文件键 byGroup[private] 逐行列出，null 显示为 off
  const list = await exec({ action: "models_list" });
  assert.ok(list.includes("byGroup[private]: main=p2/m-group-main, vision=p2/m-fallback, wan_image=off"), list);

  let sel = loadFishModels({ modelsPath, credentialsPath });
  const priv = resolveGroupModels(sel, "qq:private:10001#爱莉希雅");
  assert.equal(priv.main.providerId, "p2");
  assert.equal(priv.main.modelId, "m-group-main");
  assert.equal(priv.vision.modelId, "m-fallback");
  assert.equal(priv.wanImage, undefined, "私聊显式禁用后不得回落全局 wan_image");
  assert.equal(priv.drawer.modelId, "m-drawer", "私聊未覆盖的角色回落全局");
  for (const chatKey of ["qq:group:174408629", "wechat:group:room1", undefined]) {
    const label = `chatKey=${String(chatKey)}`;
    const resolved = resolveGroupModels(sel, chatKey);
    assert.equal(resolved.main.modelId, "m-main", label);
    assert.equal(resolved.vision.modelId, "m-vision", label);
    assert.equal(resolved.wanImage?.modelId, "wan2.6-i2v", label);
  }

  // 清除私聊单角色 → 回执区分私聊；清除到空自动裁剪 byGroup.private，再清整条 → noop
  const c1 = await exec({ action: "models_clear", group: "private", role: "wan_image" });
  assert.match(c1, /已清除私聊的 wan_image 覆盖/);
  const c2 = await exec({ action: "models_clear", group: "private" });
  assert.match(c2, /已清除私聊的全部覆盖/);
  let raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: { byGroup?: Record<string, unknown> } };
  assert.equal("private" in (raw.models.byGroup ?? {}), false, "清空后 byGroup.private 应被裁剪");
  const noop = await exec({ action: "models_clear", group: "private" });
  assert.match(noop, /无需清除/);
  sel = loadFishModels({ modelsPath, credentialsPath });
  assert.equal(resolveGroupModels(sel, "qq:private:10001").main.modelId, "m-main", "清除后私聊回落全局");

  // 重建 private 条目并清整条：空 byGroup 自动删除
  await exec({ action: "models_switch", group: "private", role: "main", provider: "p2", model: "m-group-main" });
  await exec({ action: "models_clear", group: "private" });
  raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { models: { byGroup?: Record<string, unknown> } };
  assert.equal("byGroup" in raw.models, false, "空 byGroup 应被自动删除");

  // 大小写变体与 private:xxx 仍按非法会话键拒绝且不落盘；embedding 同样拒绝
  const before = readFileSync(modelsPath, "utf8");
  for (const badGroup of ["Private", "private:10001", "qq:private:10001", "private#爱莉希雅"]) {
    await assert.rejects(
      () => exec({ action: "models_switch", group: badGroup, role: "main", provider: "p1", model: "m-alt" }),
      /群键/,
      `应拒绝非法会话键 ${badGroup}`,
    );
  }
  await assert.rejects(
    () => exec({ action: "models_switch", group: "private", role: "embedding", provider: "p-emb", model: "emb-2" }),
    /role 只能是/,
  );
  assert.equal(readFileSync(modelsPath, "utf8"), before, "非法调用不得落盘");
});

test("models.planner 四种存量残留形态全部宽容忽略不抛错；config 工具不再暴露 planner 角色", async (t) => {
  // 1) 全局 models.planner + 全局 fallbacks.planner + 分群 byGroup.planner + 分群 byGroup.fallbacks.planner
  const legacyAll = makeTempConfigEnv(t, {
    planner: { provider: "dead-provider", model: "dead-model" },
    fallbacks: {
      planner: [{ provider: "dead-provider", model: "dead-fb" }],
      main: [{ provider: "p2", model: "m-group-main" }],
    },
    byGroup: {
      "123": {
        planner: { provider: "dead-provider", model: "dead-group" },
        fallbacks: { planner: [{ provider: "dead-provider", model: "dead-group-fb" }] },
      },
      "456": {
        planner: null,
        fallbacks: { planner: null },
      },
    },
  });
  const sel = loadFishModels({ modelsPath: legacyAll.modelsPath, credentialsPath: legacyAll.credentialsPath });
  assert.equal("planner" in sel, false);
  assert.equal("planner" in sel.fallbacks, false);
  assert.equal(sel.main.modelId, "m-main");
  assert.deepEqual(sel.fallbacks.main.map((c) => `${c.providerId}/${c.modelId}`), ["p2/m-group-main"]);

  // 2) 全局 planner: null 也宽容忽略
  const legacyNull = makeTempConfigEnv(t, { planner: null });
  const selNull = loadFishModels({ modelsPath: legacyNull.modelsPath, credentialsPath: legacyNull.credentialsPath });
  assert.equal("planner" in selNull, false);

  // 3) byGroup 仅含 planner（无其他角色）也不因空对象报错
  const onlyPlanner = makeTempConfigEnv(t, {
    byGroup: {
      "789": { planner: { provider: "dead", model: "x" } },
      "790": { fallbacks: { planner: [{ provider: "dead", model: "y" }] } },
    },
  });
  const selOnly = loadFishModels({ modelsPath: onlyPlanner.modelsPath, credentialsPath: onlyPlanner.credentialsPath });
  assert.equal(selOnly.main.modelId, "m-main");

  // 4) config 工具不再暴露 planner 角色
  const env = makeTempConfigEnv(t);
  await assert.rejects(
    () => env.exec({ action: "models_switch", role: "planner", provider: "p1", model: "m-alt" }),
    /role 只能是/,
  );
  await assert.rejects(
    () => env.exec({ action: "models_disable", role: "planner" }),
    /需要 group 和 role 两个参数/,
  );
  await assert.rejects(
    () => env.exec({ action: "models_disable", group: "123", role: "planner" }),
    /仅支持为群或私聊显式禁用/,
  );
  const listOut = await env.exec({ action: "models_list" });
  assert.doesNotMatch(listOut, /\bplanner=/);
  // 存量 fallbacks.planner 与 byGroup[g].planner 只读不暴露，且清理最后一个有效角色时连带剔除残留避免僵尸群条目
  const withLegacy = makeTempConfigEnv(t, {
    fallbacks: { planner: [{ provider: "p1", model: "m2" }] },
    byGroup: { "555": { vision: { provider: "p1", model: "m2" }, planner: { provider: "p1", model: "m2" } } },
  });
  const legacyList = await withLegacy.exec({ action: "models_list" });
  assert.doesNotMatch(legacyList, /planner/, "models_list 不应暴露废弃 planner 残留");
  await withLegacy.exec({ action: "models_clear", group: "555", role: "vision" });
  const cleaned = JSON.parse(readFileSync(withLegacy.modelsPath, "utf8")) as { models?: { byGroup?: Record<string, unknown> } };
  assert.equal(cleaned.models?.byGroup, undefined, "清理最后一个有效角色后残留 planner 键应被裁掉，不留空壳群条目");
});

test("models.asr：全局独占只读角色，完整解析 / 缺凭据不拒启 / null 与省略即未配置 / 非法配置与 byGroup 覆盖拒启", (t) => {
  const asrProvider = {
    api: "openai-completions",
    baseUrl: "https://example.invalid/asr/compatible-mode/v1/",
    proxy: "http://proxy.invalid:7897",
  };
  const asrRef = { provider: "p-asr", model: "qwen-audio-3.0-asr-flash", language: "zh", enableItn: false };
  const SECRET_ASR = "sk-test-secret-asr-key-do-not-leak";
  const withAsr = { providers: { "p-asr": asrProvider }, auth: { "p-asr": { type: "api_key", key: SECRET_ASR } } };

  // 完整解析：provider 不要求 models 数组，baseUrl / proxy 原样透传，language / enableItn 来自角色引用
  const full = makeTempConfigEnv(t, { asr: asrRef }, withAsr);
  const sel = loadFishModels({ modelsPath: full.modelsPath, credentialsPath: full.credentialsPath });
  assert.deepEqual(sel.asr, {
    provider: "p-asr",
    modelId: "qwen-audio-3.0-asr-flash",
    baseUrl: "https://example.invalid/asr/compatible-mode/v1/",
    apiKey: SECRET_ASR,
    enableItn: false,
    proxy: "http://proxy.invalid:7897",
    language: "zh",
  });

  // 缺凭据不拒启：apiKey 为空串交由运行时 fail closed；enableItn 缺省 true，language 省略不挂字段
  const noKey = makeTempConfigEnv(t, { asr: { provider: "p-asr", model: "qwen-audio-3.0-asr-flash" } }, { providers: { "p-asr": asrProvider } });
  const selNoKey = loadFishModels({ modelsPath: noKey.modelsPath, credentialsPath: noKey.credentialsPath });
  assert.deepEqual(selNoKey.asr, {
    provider: "p-asr",
    modelId: "qwen-audio-3.0-asr-flash",
    baseUrl: "https://example.invalid/asr/compatible-mode/v1/",
    apiKey: "",
    enableItn: true,
    proxy: "http://proxy.invalid:7897",
  });

  // null 与省略都等同未配置
  const nullEnv = makeTempConfigEnv(t, { asr: null });
  assert.equal(loadFishModels({ modelsPath: nullEnv.modelsPath, credentialsPath: nullEnv.credentialsPath }).asr, undefined, "asr: null 等同省略");
  const omitted = makeTempConfigEnv(t);
  assert.equal(loadFishModels({ modelsPath: omitted.modelsPath, credentialsPath: omitted.credentialsPath }).asr, undefined, "省略 asr 即未配置");

  // provider 不存在 / provider 缺 baseUrl / 扩展键非法：中文错因拒启
  const missing = makeTempConfigEnv(t, { asr: { provider: "missing-asr", model: "x" } });
  assert.throws(
    () => loadFishModels({ modelsPath: missing.modelsPath, credentialsPath: missing.credentialsPath }),
    /models\.asr 的 provider 不在 providers 里：missing-asr/,
  );
  const noUrl = makeTempConfigEnv(t, { asr: asrRef }, { providers: { "p-asr": { api: "openai-completions" } } });
  assert.throws(
    () => loadFishModels({ modelsPath: noUrl.modelsPath, credentialsPath: noUrl.credentialsPath }),
    /models\.asr 的 provider「p-asr」缺少 baseUrl/,
  );
  const badOpt = makeTempConfigEnv(t, { asr: { ...asrRef, language: "" } }, withAsr);
  assert.throws(
    () => loadFishModels({ modelsPath: badOpt.modelsPath, credentialsPath: badOpt.credentialsPath }),
    /models\.asr\.language 必须是 1\.\.16 个非空白字符/,
  );

  // 全局独占：byGroup 里写 asr 一律拒启
  const byGroup = makeTempConfigEnv(t, { byGroup: { "123456": { asr: asrRef } } }, withAsr);
  assert.throws(
    () => loadFishModels({ modelsPath: byGroup.modelsPath, credentialsPath: byGroup.credentialsPath }),
    /byGroup\["123456"\] 里的 asr 是全局独占角色.*仅写在 models\.asr/,
  );
});

test("models_list / read 只读展示 asr：asr=<provider>/<model>、asr=off（null）、asr=(未配置)；可写动作一律拒绝不落盘", async (t) => {
  const asrProvider = { api: "openai-completions", baseUrl: "https://example.invalid/asr/compatible-mode/v1" };

  const configured = makeTempConfigEnv(
    t,
    { asr: { provider: "qwen-token-plan-cn", model: "qwen-audio-3.0-asr-flash", language: "zh" } },
    { providers: { "qwen-token-plan-cn": asrProvider } },
  );
  const listOn = await configured.exec({ action: "models_list" });
  assert.ok(listOn.includes("asr=qwen-token-plan-cn/qwen-audio-3.0-asr-flash"), listOn);
  assert.ok(listOn.startsWith("当前模型："), "角色行仍是首行");
  const readOn = await configured.exec({ action: "read" });
  assert.ok(readOn.includes("asr=qwen-token-plan-cn/qwen-audio-3.0-asr-flash"), readOn);
  assert.ok(!readOn.includes("sk-") && !listOn.includes("sk-"), "展示不泄露任何密钥");

  const off = makeTempConfigEnv(t, { asr: null });
  const listOff = await off.exec({ action: "models_list" });
  assert.ok(listOff.includes("asr=off"), listOff);

  const missing = makeTempConfigEnv(t);
  const listMissing = await missing.exec({ action: "models_list" });
  assert.ok(listMissing.includes("asr=(未配置)"), listMissing);

  // 只读角色：models_switch / models_clear / models_disable 一律拒绝且不落盘（全局独占，只能手改 config/models.json）
  const before = readFileSync(missing.modelsPath, "utf8");
  await assert.rejects(() => missing.exec({ action: "models_switch", role: "asr", provider: "p1", model: "m-x" }), /role 只能是/);
  await assert.rejects(() => missing.exec({ action: "models_switch", role: "asr", provider: "p1", model: "m-x", group: "174408629" }), /role 只能是/);
  await assert.rejects(() => missing.exec({ action: "models_clear", role: "asr" }), /role 只能是/);
  await assert.rejects(() => missing.exec({ action: "models_disable", group: "174408629", role: "asr" }), /仅支持为群或私聊显式禁用/);
  assert.equal(readFileSync(missing.modelsPath, "utf8"), before, "非法调用不得落盘");
});
