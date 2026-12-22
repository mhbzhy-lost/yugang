/**
 * browserScreenshotSend 退役（浏览器截屏功能随 agent-browser 迁移下线）：
 *  ① 存量 fish.config.json 里的旧键只告警不拒启、不进受控配置；
 *  ② config 工具白名单拒绝 set；
 *  ③ say_media 对 browser/ 无条件硬拒绝（不再有按群放行开关），沙盒透明同步仍封禁 browser/ 导入。
 *
 * 参照 test/slang-config.test.ts：首次 import 业务模块前把 YUGANG_FISH_CONFIG 指到临时目录，绝不碰仓库根配置。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-bsd-retired-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;

const { FISH_CONFIG_FIELDS, loadFishConfig } = await import("../src/fish-config.ts");
const { FISH_CONFIG_PATH } = await import("../src/paths.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");
const { createSayMediaTool } = await import("../src/tools/say_media/tool.ts");
const { chatSandboxRoot } = await import("../src/channel/chat-sandbox.ts");
const { DEFAULT_LIMITS } = await import("../src/egress/policy.ts");
delete process.env.YUGANG_FISH_CONFIG;

after(() => rmSync(WORK, { recursive: true, force: true }));

const RETIRED_KEY = "browserScreenshotSend";
const PNG = readFileSync(join(ROOT, "test", "fixtures", "dot.png"));
const MASTER = "1";
const PRIVATE_CONVERSATION = "conv-private-master";

const api = {
  conversationId: PRIVATE_CONVERSATION,
  callId: "call_test",
  snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
} as never;

function loadToolSurface() {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

test("存量 fish.config.json 含 browserScreenshotSend：不拒启、不进受控字段、只告警退役可删除", () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "测试配置路径必须已指到临时目录");
  assert.equal(FISH_CONFIG_FIELDS.some((f) => f.name === RETIRED_KEY), false, `${RETIRED_KEY} 不得再是受控字段`);

  for (const legacy of [true, { default: true, byGroup: { "123": true } }]) {
    writeFileSync(CONFIG_PATH, JSON.stringify({ browserEnabled: true, browserMaxSteps: 5, [RETIRED_KEY]: legacy }), "utf8");
    const { config, source, problems } = loadFishConfig();
    assert.equal(source, "file");
    assert.equal(Object.hasOwn(config, RETIRED_KEY), false, "退役键不得进入受控配置");
    assert.equal(config.browserEnabled, true, "同文件其它受控字段照常生效");
    assert.equal(config.browserMaxSteps, 5);
    const retired = problems.filter((p) => p.includes(RETIRED_KEY));
    assert.equal(retired.length, 1, `必须恰好一条 ${RETIRED_KEY} 退役告警：${JSON.stringify(problems)}`);
    assert.match(retired[0]!, /下线/);
    assert.match(retired[0]!, /可删除/);
    assert.doesNotMatch(retired[0]!, /已忽略|非法/, "退役键不得被当作非法值告警");
    assert.deepEqual(problems.filter((p) => !p.includes(RETIRED_KEY)), [], "退役键不产生其它告警");
  }
});

test("config 工具 set browserScreenshotSend（顶层与点路径）被白名单拒绝且不落盘", async () => {
  const before = JSON.stringify({ browserMaxSteps: 7 }, null, 2) + "\n";
  writeFileSync(CONFIG_PATH, before, "utf8");
  const { prompts, manifests } = loadToolSurface();
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot: WORK,
    master: MASTER,
    chatKeyOf: (conversationId) => (conversationId === PRIVATE_CONVERSATION ? `qq:private:${MASTER}` : "qq:group:42"),
    triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
    modelsPath: join(WORK, "models.json"),
  });
  assert.ok(tool, "配了 master 才有 config 工具");

  for (const field of [RETIRED_KEY, `${RETIRED_KEY}.default`, `${RETIRED_KEY}.byGroup.123`]) {
    await assert.rejects(
      () => tool.execute({ action: "set", field, value: true } as never, api, {} as never),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, new RegExp(RETIRED_KEY));
        assert.match(message, /白名单/);
        return true;
      },
      `set ${field} 应被白名单拒绝`,
    );
  }
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "被拒的 set 不得改写 fish.config.json");
  // read 回执的字段表里也不再出现退役键（read 会连带读 models.json，给一份最小空表）
  writeFileSync(join(WORK, "models.json"), JSON.stringify({ providers: {}, models: {} }), "utf8");
  const read = (await tool.execute({ action: "read" } as never, api, {} as never)) as { output: { text: string }[] };
  assert.doesNotMatch(read.output.map((o) => o.text).join("\n"), new RegExp(RETIRED_KEY));
});

test("say_media 对本会话 browser/ 截图放行，绝不回退读取旧全局 var/media/browser/，且 dead key say_media_browser 已移除", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-bsd-media-"));
  const sandboxRoot = mkdtempSync(join(tmpdir(), "yg-bsd-sandbox-"));
  try {
    mkdirSync(join(mediaRoot, "browser", "run1"), { recursive: true });
    mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
    writeFileSync(join(mediaRoot, "browser", "run1", "legacy.png"), PNG);
    writeFileSync(join(mediaRoot, "inbound", "a.png"), PNG);

    const chatRoot = chatSandboxRoot(sandboxRoot, "qq:group:659976571")!;
    mkdirSync(join(chatRoot, "browser", "run1"), { recursive: true });
    writeFileSync(join(chatRoot, "browser", "run1", "step-01.png"), PNG);

    const { prompts, manifests } = loadToolSurface();
    assert.equal(Object.hasOwn(prompts.messages, "say_media_browser"), false, "死键 say_media_browser 必须移除");

    const sayMedia = createSayMediaTool(manifests.get("say_media")!, {
      prompts,
      mediaRoot,
      sandboxRoot,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      sessionScopeOf: () => ({ chatKey: "qq:group:659976571", persona: "默认" }),
      triggerOf: () => ({ messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
    })!;
    assert.ok(sayMedia);
    const outbox: unknown[] = [];
    const sayApi = {
      conversationId: "conv-group",
      callId: "call-media",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async (fn: (tx: unknown) => Promise<void>) => fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: outbox }) }),
    };
    // 旧全局 var/media/browser/ 绝不被兼容回退读取
    for (const ref of [
      "browser/run1/legacy.png",
      "inbound/../browser/run1/legacy.png",
    ]) {
      await assert.rejects(
        () => sayMedia.execute({ media: ref } as never, sayApi as never, {} as never),
        `${ref} 不得回退读取旧全局 mediaRoot/browser/`,
      );
    }
    assert.deepEqual(outbox, [], "旧全局 browser/ 不得入队");
    // 本会话沙盒中的 browser/ 截图正常放行
    await sayMedia.execute({ media: "browser/run1/step-01.png" } as never, { ...sayApi, callId: "call-chat-browser" } as never, {} as never);
    assert.equal(outbox.length, 1, "本会话沙盒 browser/ 截图应照常放行");
    // 对照：旧全局 inbound/ 仍按过渡期只读回退放行
    await sayMedia.execute({ media: "inbound/a.png" } as never, { ...sayApi, callId: "call-legacy-inbound" } as never, {} as never);
    assert.equal(outbox.length, 2, "inbound/ 正常图片应照常放行");
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});
