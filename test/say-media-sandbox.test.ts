/**
 * say_media / look 透明沙盒文件兜底 与 私聊 /new 沙盒联动销毁（统一五件套沙盒基座 Task 3）。
 *
 *  ① 主鱼把当前会话沙盒（mainSandboxScopeOf(conversationId)）里生成的图片相对路径直接交给
 *     say_media / look：宿主按原始字节拉回落盘 <MEDIA_ROOT>/sandbox/<ts>-<6hex>-<name>，模型零感知；
 *  ② Review Focus #2：browser/ 与 meme-inbox/ 形态（含 sandbox: 前缀变体）必须在触达沙盒前按原错误码拒绝；
 *     伪造魔数（文本冒充 PNG）必须走完原 validateOutbound / readLookImage 校验，且失败时零残留导出文件；
 *  ③ 私聊 /new 重置会话后销毁 conv:<id> 沙盒会话；沙盒不可达或钩子抛错都不影响 cmd_new_ok 回执。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import { runAdminCommand, type AdminCommandDeps } from "../src/commands/admin.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { destroySandboxScope, mainSandboxScopeOf, sandboxSessionIdOf } from "../src/tools/sandbox-shared.ts";
import { createLookTool } from "../src/tools/look/tool.ts";
import { createSayMediaTool } from "../src/tools/say_media/tool.ts";
import type { Fish } from "../src/harness.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PNG = readFileSync(join(ROOT, "test", "fixtures", "dot.png"));
const TEXT_AS_PNG = Buffer.from("not an image", "utf8");
const ctx = { abortSignal: new AbortController().signal } as never;

function loadSurface() {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

/** 内存假 sidecar：按 (sessionId, path) 存原始字节，记录 readBinary / destroy 调用供断言。 */
function makeFakeSandbox() {
  const files = new Map<string, Map<string, Buffer>>();
  const readBinaryCalls: Array<{ sessionId: string; path: string }> = [];
  const destroyCalls: string[] = [];
  let destroyImpl: (sessionId: string) => Promise<{ sessionId: string; destroyed: boolean }> = async (sessionId) => ({
    sessionId,
    destroyed: true,
  });
  const client: SandboxClient = {
    exec: async () => {
      throw new Error("unexpected exec");
    },
    read: async () => {
      throw new Error("unexpected read");
    },
    write: async () => {
      throw new Error("unexpected write");
    },
    edit: async () => {
      throw new Error("unexpected edit");
    },
    grep: async () => {
      throw new Error("unexpected grep");
    },
    writeBinary: async () => {
      throw new Error("unexpected writeBinary");
    },
    readBinary: async (req) => {
      readBinaryCalls.push({ sessionId: req.sessionId, path: req.path });
      const data = files.get(req.sessionId)?.get(req.path);
      if (!data) throw new SandboxClientError("http_error", "沙盒 HTTP 404", { status: 404, remoteCode: "not_found" });
      return { path: req.path, data, bytes: data.byteLength };
    },
    destroy: (req) => {
      destroyCalls.push(req.sessionId);
      return destroyImpl(req.sessionId);
    },
  };
  const put = (scopeKey: string, path: string, data: Buffer): void => {
    const sessionId = sandboxSessionIdOf(scopeKey);
    let session = files.get(sessionId);
    if (!session) {
      session = new Map();
      files.set(sessionId, session);
    }
    session.set(path, data);
  };
  return { client, put, readBinaryCalls, destroyCalls, setDestroyImpl: (fn: typeof destroyImpl) => void (destroyImpl = fn) };
}

function makeMediaRoot(t: { after: (fn: () => void) => void }): string {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-say-media-sandbox-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  return mediaRoot;
}

/** <MEDIA_ROOT>/sandbox/ 下的残留导出文件（目录不存在视为空）。 */
function sandboxExports(mediaRoot: string): string[] {
  const dir = join(mediaRoot, "sandbox");
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
}

type Outbound = Record<string, unknown> & { media?: string; status?: string };

/** say_media / look(metadata) 共用的最小 api：LiveDoc 快照给出本轮轮标识，commit 把 payload 推进 outbox。 */
function makeApi(conversationId: string, outbox: Outbound[]) {
  return {
    conversationId,
    callId: `call-${conversationId}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [`round-${conversationId}`] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        appendEntry: async () => ({ id: 1 }),
        doc: async () => ({
          get queue() {
            return outbox;
          },
        }),
      }),
  } as never;
}

const textOf = (result: unknown): string =>
  ((result as { output?: Array<{ text?: string }> })?.output ?? []).map((item) => item.text ?? "").join("\n");
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** look 的拒绝文案经 renderTemplate 渲染（`{{ref}}` 为剥除前缀与方括号后的沙盒内相对路径）。 */
const lookMessageOf = (messages: Record<string, string>, key: string, ref: string): string => renderTemplate(messages[key] ?? key, { ref });

function makeSayMedia(prompts: ReturnType<typeof loadSurface>["prompts"], manifests: ReturnType<typeof loadSurface>["manifests"], mediaRoot: string, sandboxClient?: SandboxClient, limitsOverride: Partial<typeof DEFAULT_LIMITS> = {}) {
  const tool = createSayMediaTool(manifests.get("say_media")!, {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot, ...limitsOverride },
    ...(sandboxClient ? { sandboxClient } : {}),
    triggerOf: () => ({ messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
  });
  assert.ok(tool, "limits 齐全时 say_media 必须注册");
  return tool;
}

/** 主鱼 look：视觉模型桩固定回一句带类型标记的描述，记录调用次数。 */
function makeLook(
  prompts: ReturnType<typeof loadSurface>["prompts"],
  manifests: ReturnType<typeof loadSurface>["manifests"],
  mediaRoot: string,
  sandboxClient?: SandboxClient,
): { tool: ReturnType<typeof createLookTool>; describedCalls: () => number } {
  let describedCalls = 0;
  const models = {
    getModel: () => ({ id: "v-1", provider: "mock" }),
    streamSimple: () => {
      describedCalls += 1;
      return { result: async () => ({ content: [{ type: "text", text: "【表情包/梗图】一只猫" }], stopReason: "stop" }) };
    },
  } as never;
  const tool = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models,
    visionModel: { provider: "mock", modelId: "v-1" },
    ...(sandboxClient ? { sandboxClient } : {}),
    react: () => {},
  });
  return { tool, describedCalls: () => describedCalls };
}

test("say_media 直传沙盒内图片相对路径：自动从当前会话沙盒拉取、落盘 sandbox/<ts>-<6hex>-<name> 并入队 outbox（含 sandbox: 前缀与嵌套路径）", async (t) => {
  const mediaRoot = makeMediaRoot(t);
  const { prompts, manifests } = loadSurface();
  const sandbox = makeFakeSandbox();
  const scope = mainSandboxScopeOf("conv-gacha");
  sandbox.put(scope, "charts/gacha.png", PNG);
  sandbox.put(scope, "out/chart.png", PNG);
  assert.equal(existsSync(join(mediaRoot, "charts", "gacha.png")), false, "MEDIA_ROOT 下不存在同名文件才是沙盒兜底场景");

  const sayMedia = makeSayMedia(prompts, manifests, mediaRoot, sandbox.client);
  const outbox: Outbound[] = [];
  const api = makeApi("conv-gacha", outbox);

  const res = await sayMedia.execute({ media: "charts/gacha.png" } as never, api, ctx);
  assert.equal(textOf(res), prompts.messages["say_sent"]);
  assert.deepEqual(sandbox.readBinaryCalls, [{ sessionId: sandboxSessionIdOf(scope), path: "charts/gacha.png" }], "必须按会话作用域派生的 sessionId 读沙盒原文件");
  assert.equal(outbox.length, 1, "沙盒图必须成功入队 outbox");
  const sent = outbox[0]!;
  assert.equal(sent.status, "queued");
  assert.match(String(sent.media), /^sandbox\/\d+-[0-9a-f]{6}-gacha\.png$/, "入队的是落盘后的媒体根相对路径");
  assert.equal(readFileSync(join(mediaRoot, String(sent.media))).equals(PNG), true, "落盘字节必须与沙盒原文件完全一致");

  // 显式 sandbox: 前缀 + 嵌套目录
  const res2 = await sayMedia.execute({ media: "sandbox:out/chart.png" } as never, api, ctx);
  assert.equal(textOf(res2), prompts.messages["say_sent"]);
  assert.deepEqual(sandbox.readBinaryCalls.at(-1), { sessionId: sandboxSessionIdOf(scope), path: "out/chart.png" }, "sandbox: 前缀剥除后按沙盒内相对路径读取");
  assert.match(String(outbox[1]!.media), /^sandbox\/\d+-[0-9a-f]{6}-chart\.png$/);
  assert.deepEqual(sandboxExports(mediaRoot).sort(), [String(sent.media), String(outbox[1]!.media)].map((p) => p.replace(/^sandbox\//, "")).sort(), "成功入队的导出文件保留供 drain 发送");

  // 本地已有同名文件：以本地为准，不惊动沙盒
  mkdirSync(join(mediaRoot, "charts"), { recursive: true });
  writeFileSync(join(mediaRoot, "charts", "local.png"), PNG);
  const before = sandbox.readBinaryCalls.length;
  await sayMedia.execute({ media: "charts/local.png" } as never, api, ctx);
  assert.equal(String(outbox[2]!.media), "charts/local.png");
  assert.equal(sandbox.readBinaryCalls.length, before, "本地存在的图片不得触达沙盒");
});

test("look 直读沙盒内图片：view 走完视觉描述、metadata 走完 PNG 头解析，临时导出文件无论成败一律清理", async (t) => {
  const mediaRoot = makeMediaRoot(t);
  const { prompts, manifests } = loadSurface();
  const sandbox = makeFakeSandbox();
  const scope = mainSandboxScopeOf("conv-plot");
  sandbox.put(scope, "plot.png", PNG);
  const { tool: look, describedCalls } = makeLook(prompts, manifests, mediaRoot, sandbox.client);
  const outbox: Outbound[] = [];
  const api = makeApi("conv-plot", outbox);

  // ① view：描述返回模型，临时文件已删
  const viewed = await look.execute({ ref: "plot.png" } as never, api, ctx);
  assert.equal(textOf(viewed), "【表情包/梗图】一只猫");
  assert.equal(describedCalls(), 1, "沙盒图必须真正走完视觉描述");
  assert.deepEqual(sandbox.readBinaryCalls, [{ sessionId: sandboxSessionIdOf(scope), path: "plot.png" }]);
  assert.deepEqual(sandboxExports(mediaRoot), [], "look 只回文字，绝不在 sandbox/ 留孤儿文件");

  // ② metadata：机械直发进 outbox，临时文件已删
  const meta = await look.execute({ ref: "sandbox:plot.png", mode: "metadata" } as never, api, ctx);
  assert.equal(textOf(meta), prompts.messages["look_metadata_sent"], "模型只拿到「已直发」回执");
  assert.equal(outbox.length, 1, "metadata 结果由宿主机械直发进 outbox");
  assert.ok(JSON.stringify(outbox[0]).includes(prompts.messages["look_metadata_empty"]!), "机械直发的正文是解析结果");
  assert.equal(describedCalls(), 1, "metadata 不经视觉模型");
  assert.deepEqual(sandboxExports(mediaRoot), []);

  // ③ 本地已有同名文件：以本地为准，不惊动沙盒
  writeFileSync(join(mediaRoot, "local-plot.png"), PNG);
  const before = sandbox.readBinaryCalls.length;
  await look.execute({ ref: "local-plot.png" } as never, api, ctx);
  assert.equal(describedCalls(), 2);
  assert.equal(sandbox.readBinaryCalls.length, before, "本地存在的图片不得触达沙盒");
});

test("Review Focus #2：browser/ 与 meme-inbox/ 形态（含 sandbox: 前缀变体）在触达沙盒前按原错误码拒绝", async (t) => {
  const mediaRoot = makeMediaRoot(t);
  const { prompts, manifests } = loadSurface();
  const sandbox = makeFakeSandbox();
  // 沙盒里真的放着同名文件：必须在 readBinary 之前拒，不得经沙盒洗白
  const scope = mainSandboxScopeOf("conv-fence");
  for (const p of ["browser/leak.png", "meme-inbox/raw.png", "Browser/leak.png", "out/../browser/leak.png"]) sandbox.put(scope, p, PNG);
  const sayMedia = makeSayMedia(prompts, manifests, mediaRoot, sandbox.client);
  const { tool: look } = makeLook(prompts, manifests, mediaRoot, sandbox.client);
  const outbox: Outbound[] = [];
  const api = makeApi("conv-fence", outbox);

  for (const ref of ["browser/leak.png", "sandbox:browser/leak.png", "sandbox:Browser/leak.png", "sandbox:out/../browser/leak.png"]) {
    await assert.rejects(
      () => sayMedia.execute({ media: ref } as never, api, ctx),
      (error: unknown) => messageOf(error) === prompts.messages["say_media_browser"],
      `${ref} 必须按 say_media_browser 拒绝`,
    );
  }
  for (const ref of ["meme-inbox/raw.png", "sandbox:meme-inbox/raw.png"]) {
    await assert.rejects(
      () => sayMedia.execute({ media: ref } as never, api, ctx),
      (error: unknown) => messageOf(error) === prompts.messages["say_media_inbox"],
      `${ref} 必须按 say_media_inbox 拒绝`,
    );
  }
  for (const ref of ["browser/leak.png", "sandbox:browser/leak.png", "[sandbox:browser/leak.png]"]) {
    await assert.rejects(
      () => look.execute({ ref } as never, api, ctx),
      (error: unknown) => messageOf(error) === lookMessageOf(prompts.messages, "look_outside", "browser/leak.png"),
      `${ref} 必须按 look_outside 拒绝`,
    );
  }
  assert.deepEqual(sandbox.readBinaryCalls, [], "禁区路径绝不触达 sandboxClient.readBinary");
  assert.deepEqual(outbox, [], "被拒的调用零入队");
  assert.deepEqual(sandboxExports(mediaRoot), []);
});

test("Review Focus #2：沙盒内文本冒充 PNG → say_media 报 media_magic / look 报 look_type，且 sandbox/ 零残留；超限 media_big 与 mentions / 轮闸拒绝同样清理", async (t) => {
  const mediaRoot = makeMediaRoot(t);
  const { prompts, manifests } = loadSurface();
  const sandbox = makeFakeSandbox();
  const scope = mainSandboxScopeOf("conv-fake");
  sandbox.put(scope, "fake.png", TEXT_AS_PNG);
  sandbox.put(scope, "big.png", PNG);
  const outbox: Outbound[] = [];
  const api = makeApi("conv-fake", outbox);

  const sayMedia = makeSayMedia(prompts, manifests, mediaRoot, sandbox.client);
  await assert.rejects(
    () => sayMedia.execute({ media: "fake.png" } as never, api, ctx),
    (error: unknown) => messageOf(error) === prompts.messages["media_magic"],
    "文本冒充 PNG 必须走完魔数校验并以 media_magic 拒绝",
  );
  assert.deepEqual(sandbox.readBinaryCalls, [{ sessionId: sandboxSessionIdOf(scope), path: "fake.png" }], "字节确实从沙盒拉回过（再被校验拒掉）");
  assert.deepEqual(sandboxExports(mediaRoot), [], "校验失败必须删除刚落盘的 sandbox/ 文件");
  assert.deepEqual(outbox, []);

  const { tool: look, describedCalls } = makeLook(prompts, manifests, mediaRoot, sandbox.client);
  await assert.rejects(
    () => look.execute({ ref: "fake.png" } as never, api, ctx),
    (error: unknown) => messageOf(error) === lookMessageOf(prompts.messages, "look_type", "fake.png"),
    "look 对文本冒充 PNG 必须以 look_type 拒绝",
  );
  assert.equal(describedCalls(), 0, "伪造文件不得进入视觉描述");
  assert.deepEqual(sandboxExports(mediaRoot), []);
  await assert.rejects(
    () => look.execute({ ref: "sandbox:fake.png", mode: "metadata" } as never, api, ctx),
    (error: unknown) => messageOf(error) === prompts.messages["look_metadata_invalid"],
  );
  assert.deepEqual(sandboxExports(mediaRoot), []);
  assert.deepEqual(outbox, [], "metadata 拒绝不得机械直发任何内容");

  // 超 maxMediaBytes：validateOutbound 报 media_big，导出文件同样清理
  const smallLimit = makeSayMedia(prompts, manifests, mediaRoot, sandbox.client, { maxMediaBytes: 32 });
  await assert.rejects(
    () => smallLimit.execute({ media: "big.png" } as never, api, ctx),
    (error: unknown) => messageOf(error) === prompts.messages["media_big"]!.replace("{{size}}", (PNG.byteLength / 1048576).toFixed(1)),
  );
  assert.deepEqual(sandboxExports(mediaRoot), []);

  // assertMentions 拒绝（@all）：导出文件清理
  sandbox.put(scope, "ok.png", PNG);
  await assert.rejects(
    () => sayMedia.execute({ media: "ok.png", mentions: ["all"] } as never, api, ctx),
    (error: unknown) => messageOf(error) === prompts.messages["say_mention_all"],
  );
  assert.deepEqual(sandboxExports(mediaRoot), []);

  // 轮闸拒绝（同轮第 7 次）：前 6 次成功入队的文件保留，第 7 次的导出文件清理
  for (let i = 0; i < 6; i += 1) await sayMedia.execute({ media: "ok.png" } as never, api, ctx);
  assert.equal(outbox.length, 6);
  assert.equal(sandboxExports(mediaRoot).length, 6);
  await assert.rejects(
    () => sayMedia.execute({ media: "ok.png" } as never, api, ctx),
    (error: unknown) => messageOf(error) === prompts.messages["say_once"],
  );
  assert.equal(sandboxExports(mediaRoot).length, 6, "轮闸拒绝的那次导出必须清理，已入队的保留");
  assert.equal(outbox.length, 6);
});

test("沙盒与 MEDIA_ROOT 均无此文件：照常抛原 media_missing / look_missing；未配沙盒客户端时行为不变", async (t) => {
  const mediaRoot = makeMediaRoot(t);
  const { prompts, manifests } = loadSurface();
  const sandbox = makeFakeSandbox();
  const outbox: Outbound[] = [];
  const api = makeApi("conv-ghost", outbox);

  const sayMedia = makeSayMedia(prompts, manifests, mediaRoot, sandbox.client);
  await assert.rejects(() => sayMedia.execute({ media: "ghost.png" } as never, api, ctx), (e: unknown) => messageOf(e) === prompts.messages["media_missing"]);
  await assert.rejects(() => sayMedia.execute({ media: "sandbox:ghost.png" } as never, api, ctx), (e: unknown) => messageOf(e) === prompts.messages["media_missing"]);
  const { tool: look } = makeLook(prompts, manifests, mediaRoot, sandbox.client);
  await assert.rejects(() => look.execute({ ref: "ghost.png" } as never, api, ctx), (e: unknown) => messageOf(e) === lookMessageOf(prompts.messages, "look_missing", "ghost.png"));
  assert.deepEqual(sandboxExports(mediaRoot), []);

  // 未注入 sandboxClient：走原路径，报同样的错
  const plain = makeSayMedia(prompts, manifests, mediaRoot);
  await assert.rejects(() => plain.execute({ media: "ghost.png" } as never, api, ctx), (e: unknown) => messageOf(e) === prompts.messages["media_missing"]);
  const { tool: plainLook } = makeLook(prompts, manifests, mediaRoot);
  await assert.rejects(() => plainLook.execute({ ref: "ghost.png" } as never, api, ctx), (e: unknown) => messageOf(e) === lookMessageOf(prompts.messages, "look_missing", "ghost.png"));
  assert.deepEqual(outbox, []);
});

test("私聊 /new：reset 与工具面落库后触发 onConversationReset 销毁 conv:<id> 沙盒会话；沙盒不可达或钩子抛错仍回 cmd_new_ok", async () => {
  const { prompts } = loadSurface();
  const messages = prompts.messages;
  const events: string[] = [];
  const conv = {
    id: "c-new",
    reset: async () => {
      events.push("reset");
    },
  } as unknown as Conversation;
  const tx = { doc: async () => ({}) };
  const fish = {
    prompts: { messages },
    personas: ["默认"],
    openers: {},
    sessionToolChangeFor: () => {
      events.push("sessionToolChangeFor");
      return null;
    },
    harness: {
      commit: async (fn: (t: typeof tx) => Promise<void>) => {
        events.push("commit");
        await fn(tx);
      },
    },
  } as unknown as Fish;
  const sandbox = makeFakeSandbox();
  const depsOf = (): AdminCommandDeps => ({
    getFish: () => fish,
    ctx: {} as Context,
    mediaRoot: join(tmpdir(), "yg-new-unused-media"),
    setLookDisabled: () => {},
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: false, entries: 0, chars: 0 }),
    onConversationReset: (convId) => {
      void destroySandboxScope(sandbox.client, mainSandboxScopeOf(convId));
    },
  });
  const msg = { chatKey: "qq:private:10001", text: "/new", messageId: "500" } as ChannelMessage;

  // ① 正常：reset → commit → destroy(conv:c-new)
  const res = await runAdminCommand(depsOf(), conv, msg);
  assert.equal(res.text, messages["cmd_new_ok"]);
  assert.deepEqual(events, ["reset", "commit", "sessionToolChangeFor"], "销毁不得打断 /new 的重置与工具面落库");
  assert.deepEqual(sandbox.destroyCalls, [sandboxSessionIdOf("conv:c-new")], "必须销毁 mainSandboxScopeOf(conv.id) 派生的沙盒会话");

  // ② 沙盒不可达（destroy 抛错）：/new 照常成功，不重试成灾
  events.length = 0;
  sandbox.setDestroyImpl(async () => {
    throw new SandboxClientError("unavailable", "connect ECONNREFUSED");
  });
  const res2 = await runAdminCommand(depsOf(), conv, msg);
  assert.equal(res2.text, messages["cmd_new_ok"]);
  assert.deepEqual(events, ["reset", "commit", "sessionToolChangeFor"]);

  // ③ 钩子本身抛错：admin 吞掉，绝不中断回执
  events.length = 0;
  const throwing = depsOf();
  throwing.onConversationReset = async () => {
    throw new Error("boom");
  };
  const res3 = await runAdminCommand(throwing, conv, msg);
  assert.equal(res3.text, messages["cmd_new_ok"]);
  assert.deepEqual(events, ["reset", "commit", "sessionToolChangeFor"]);

  // ④ 未提供钩子（存量装配）：/new 行为不变
  events.length = 0;
  const { onConversationReset: _omit, ...bare } = depsOf();
  assert.equal((await runAdminCommand(bare as AdminCommandDeps, conv, msg)).text, messages["cmd_new_ok"]);
  assert.deepEqual(events, ["reset", "commit", "sessionToolChangeFor"]);
});

test("/new 的 onConversationReset 必须等销毁真正完成才返回：destroy 在途时回执不得先落地（否则滞后销毁会与重置后的新会话写入竞争）", async () => {
  const { prompts } = loadSurface();
  const events: string[] = [];
  const conv = { id: "c-await-destroy", reset: async () => {
    events.push("reset");
  } } as unknown as Conversation;
  const tx = { doc: async () => ({}) };
  const fish = {
    prompts: { messages: prompts.messages },
    personas: ["默认"],
    openers: {},
    sessionToolChangeFor: () => null,
    harness: {
      commit: async (fn: (t: typeof tx) => Promise<void>) => {
        events.push("commit");
        await fn(tx);
      },
    },
  } as unknown as Fish;
  const sandbox = makeFakeSandbox();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  sandbox.setDestroyImpl(async (sessionId) => {
    events.push("destroy:start");
    await gate;
    events.push("destroy:done");
    return { sessionId, destroyed: true };
  });
  const deps: AdminCommandDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    mediaRoot: join(tmpdir(), "yg-new-unused-media"),
    setLookDisabled: () => {},
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: false, entries: 0, chars: 0 }),
    // 与 runtime.ts 同款：await 销毁完成（而不是 void 丢弃 Promise）
    onConversationReset: async (convId) => {
      await destroySandboxScope(sandbox.client, mainSandboxScopeOf(convId));
    },
  };
  const msg = { chatKey: "qq:private:10001", text: "/new", messageId: "501" } as ChannelMessage;

  let settled = false;
  const pending = runAdminCommand(deps, conv, msg).then((res) => {
    settled = true;
    return res;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "destroy 在途时 /new 回执不得先落地");
  assert.deepEqual(events, ["reset", "commit", "destroy:start"], "重置与工具面落库先于销毁，但回执必须等销毁");
  release();
  const res = await pending;
  assert.equal(res.text, prompts.messages["cmd_new_ok"]);
  assert.deepEqual(events, ["reset", "commit", "destroy:start", "destroy:done"]);
  assert.deepEqual(sandbox.destroyCalls, [sandboxSessionIdOf("conv:c-await-destroy")]);
});

test("runtime 装配：/new 的 onConversationReset 调 newsSandboxClient() 取实例（而非传工厂）并销毁 mainSandboxScopeOf(convId)，await 销毁完成后才返回，且经入站管线透传到命令路由", () => {
  const src = readFileSync(join(ROOT, "src", "app", "runtime.ts"), "utf8");
  assert.match(
    src,
    /onConversationReset:\s*async\s*\((\w+)\)\s*=>\s*\{\s*await destroySandboxScope\(\s*newsSandboxClient\(\)\s*,\s*mainSandboxScopeOf\(\1\)\s*\);\s*\}/,
    "runtime.ts 必须以 newsSandboxClient() 的返回值（实例）调 destroySandboxScope，并 await 其完成",
  );
  assert.doesNotMatch(src, /void destroySandboxScope\(/, "onConversationReset 不得 void 丢弃销毁的 Promise：/new 回执会先于销毁落地，与新会话写入竞争");
  // createInboundPipeline 是 runtime → createCommandHandler 的唯一桥：钩子必须声明、解构并透传，否则 /new 的销毁会被静默丢掉
  const pipeline = readFileSync(join(ROOT, "src", "inbound", "pipeline.ts"), "utf8");
  assert.match(pipeline, /onConversationReset\?:\s*\(convId: ConversationId\)\s*=>\s*Promise<void>\s*\|\s*void/, "InboundPipelineDeps 必须声明 onConversationReset");
  assert.match(pipeline, /^\s*onConversationReset,\s*$/m, "createInboundPipeline 必须解构 onConversationReset");
  assert.match(pipeline, /\.\.\.\(onConversationReset \? \{ onConversationReset \} : \{\}\),/, "命令路由 deps 必须透传 onConversationReset");
});
