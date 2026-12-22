/**
 * Task 4 按会话沙盒双根出站、跨会话隔离与统一 7 天 GC 回归单测。
 *
 * 覆盖计划 4 条核心契约：
 *  1. 本会话 `browser/<runId>/step-01.png` 经 `look` 与 `say_media`（及 `emit`）正常放行；
 *  2. 群 A 的 `look` / `say_media` / `emit` 无法读取群 B 或主人私聊沙盒中的 `inbound/secret.png`；
 *  3. `meme-inbox/` 仍被 `say_media` 拒（`say_media_inbox`），旧全局 `var/media/browser/` 绝不被兼容回退读取；
 *  4. `cleanupExpiredMedia` 清扫多会话 `<chatDir>`、空子目录、`avatars/`、`inbound-video/`（>24h）及旧临时目录，
 *     绝不碰 `memes/`、`meme-inbox/`、`personas/`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createEmit } from "../src/app/emit.ts";
import { cleanupExpiredMedia } from "../src/app/runtime-helpers.ts";
import { chatSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createLookTool } from "../src/tools/look/tool.ts";
import { createSayMediaTool } from "../src/tools/say_media/tool.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PNG = readFileSync(join(ROOT, "test", "fixtures", "dot.png"));
const DAY_MS = 24 * 60 * 60_000;

function loadSurface() {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

function makeTempEnv(t: { after: (fn: () => void) => void }) {
  const base = mkdtempSync(join(tmpdir(), "yg-perchat-egress-"));
  const mediaRoot = join(base, "media");
  const sandboxRoot = join(base, "sandbox");
  const avatarsRoot = join(base, "media", "avatars");
  const inboundVideoRoot = join(base, "inbound-video");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(sandboxRoot, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, mediaRoot, sandboxRoot, avatarsRoot, inboundVideoRoot };
}

function writeAt(path: string, content: Buffer | string, mtimeMs?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    utimesSync(path, sec, sec);
  }
}

test("① 本会话 browser/<runId>/step-01.png 经 look 与 say_media 及 emit 正常放行", async (t) => {
  const { mediaRoot, sandboxRoot } = makeTempEnv(t);
  const { prompts, manifests } = loadSurface();
  const groupA = "qq:group:1001";
  const chatRootA = chatSandboxRoot(sandboxRoot, groupA)!;
  const rel = "browser/run-abc/step-01.png";
  writeAt(join(chatRootA, rel), PNG);

  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    chatKeyOf: () => groupA,
    inlineVisionOn: () => true,
    models: { getModel: () => ({ id: "v", provider: "mock" }), streamSimple: () => { throw new Error("should not call vision"); } } as never,
    react: () => {},
  });
  const lookRes = await look.execute(
    { ref: rel } as never,
    {
      conversationId: "conv-a",
      callId: "call-look",
      submissionId: "sub-look",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      details: async () => {},
    } as never,
    {} as never,
  );
  assert.ok("output" in lookRes && lookRes.output.some((b) => b.type === "image"), "look 应直返本会话 browser 截图");

  const outbox: Array<Record<string, unknown>> = [];
  const sayMedia = createSayMediaTool(manifests.get("say_media")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    chatKeyOf: () => groupA,
    triggerOf: () => ({ messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
  })!;
  await sayMedia.execute(
    { media: rel } as never,
    {
      conversationId: "conv-a",
      callId: "call-say",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async (fn: (tx: unknown) => Promise<void>) => fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: outbox }) }),
    } as never,
    {} as never,
  );
  assert.equal(outbox.length, 1);

  const sent: string[] = [];
  const emit = createEmit({
    sentStore: { has: () => false, mark: () => {}, size: 0 } as never,
    chatKeys: new Map([["conv-a", groupA]]),
    registry: {
      forChatKey: () => ({
        platform: "qq",
        capabilities: { voice: false, image: true, file: false },
        sendText: async () => [],
        sendImage: async (_ck: string, absPath: string) => {
          sent.push(absPath);
          return "img-1";
        },
      }),
    } as never,
    mediaRoot,
    sandboxRoot,
    chatlog: { append: () => {} },
  });
  await emit("conv-a" as never, { items: [], media: rel, quote: false, at: 1, key: "k-browser" } as never);
  assert.deepEqual(sent, [realpathSync(join(chatRootA, rel))], "emit 应发送本会话沙盒内的 browser 截图");
});

test("② 群 A 的 look / say_media / emit 无法读取群 B 或主人私聊沙盒中的 inbound/secret.png", async (t) => {
  const { mediaRoot, sandboxRoot } = makeTempEnv(t);
  const { prompts, manifests } = loadSurface();
  const groupA = "qq:group:1001";
  const groupB = "qq:group:2002";
  const masterPrivate = "qq:private:99999";
  writeAt(join(chatSandboxRoot(sandboxRoot, groupB)!, "inbound/secret.png"), PNG);
  writeAt(join(chatSandboxRoot(sandboxRoot, masterPrivate)!, "inbound/private.png"), PNG);

  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    chatKeyOf: () => groupA,
    inlineVisionOn: () => true,
    models: { getModel: () => ({ id: "v", provider: "mock" }), streamSimple: () => { throw new Error("should not call"); } } as never,
    react: () => {},
  });
  const sayMedia = createSayMediaTool(manifests.get("say_media")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    chatKeyOf: () => groupA,
    triggerOf: () => ({ messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
  })!;
  const sent: string[] = [];
  const emit = createEmit({
    sentStore: { has: () => false, mark: () => {}, size: 0 } as never,
    chatKeys: new Map([["conv-a", groupA]]),
    registry: {
      forChatKey: () => ({
        platform: "qq",
        capabilities: { voice: false, image: true, file: false },
        sendText: async () => [],
        sendImage: async (_ck: string, p: string) => {
          sent.push(p);
          return "img-x";
        },
      }),
    } as never,
    mediaRoot,
    sandboxRoot,
    chatlog: { append: () => {} },
  });

  const apiA = {
    conversationId: "conv-a",
    callId: "call-a",
    submissionId: "sub-a",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    details: async () => {},
    commit: async () => { throw new Error("must not enqueue"); },
  } as never;

  for (const ref of [
    "inbound/secret.png",
    "inbound/private.png",
    `../qq_group_2002/inbound/secret.png`,
    `../qq_private_99999/inbound/private.png`,
  ]) {
    await assert.rejects(() => look.execute({ ref } as never, apiA, {} as never), `群 A look 必须拒 ${ref}`);
    await assert.rejects(() => sayMedia.execute({ media: ref } as never, apiA, {} as never), `群 A say_media 必须拒 ${ref}`);
    await assert.rejects(() => emit("conv-a" as never, { items: [], media: ref, quote: false, at: 1, key: `k:${ref}` } as never), `群 A emit 必须拒 ${ref}`);
  }
  assert.deepEqual(sent, []);
});

test("③ meme-inbox 仍被 say_media 拒（say_media_inbox），且旧全局 var/media/browser 绝不被兼容回退读取", async (t) => {
  const { mediaRoot, sandboxRoot } = makeTempEnv(t);
  const { prompts, manifests } = loadSurface();
  const groupA = "qq:group:1001";
  writeAt(join(mediaRoot, "meme-inbox/x.png"), PNG);
  writeAt(join(mediaRoot, "browser/run-old/step-01.png"), PNG);

  const sayMedia = createSayMediaTool(manifests.get("say_media")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    chatKeyOf: () => groupA,
    triggerOf: () => ({ messageId: 1, mentionsBot: false, reply: false, kind: "answer" }),
  })!;
  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    sandboxRoot,
    chatKeyOf: () => groupA,
    inlineVisionOn: () => true,
    models: { getModel: () => ({ id: "v", provider: "mock" }), streamSimple: () => { throw new Error("should not call"); } } as never,
    react: () => {},
  });
  const api = {
    conversationId: "conv-a",
    callId: "call-fence",
    submissionId: "sub-fence",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    details: async () => {},
    commit: async () => { throw new Error("must not enqueue"); },
  } as never;

  await assert.rejects(
    () => sayMedia.execute({ media: "meme-inbox/x.png" } as never, api, {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["say_media_inbox"],
  );
  await assert.rejects(() => sayMedia.execute({ media: "browser/run-old/step-01.png" } as never, api, {} as never));
  await assert.rejects(() => look.execute({ ref: "browser/run-old/step-01.png" } as never, api, {} as never));
});

test("④ cleanupExpiredMedia 清扫多会话 <chatDir>、空目录、avatars、inbound-video 及旧临时目录，绝不碰 memes / meme-inbox / personas", async (t) => {
  const { mediaRoot, sandboxRoot, avatarsRoot, inboundVideoRoot } = makeTempEnv(t);
  const now = 1_800_000_000_000;
  const old8d = now - 8 * DAY_MS;
  const fresh1d = now - 1 * DAY_MS;
  const old25h = now - 25 * 60 * 60_000;
  const fresh2h = now - 2 * 60 * 60_000;

  const chatA = chatSandboxRoot(sandboxRoot, "qq:group:1001")!;
  const chatB = chatSandboxRoot(sandboxRoot, "qq:private:2002")!;

  // 永久公共目录（即使很老也不得删除）
  writeAt(join(mediaRoot, "memes/cat.png"), PNG, old8d);
  writeAt(join(mediaRoot, "meme-inbox/wait.png"), PNG, old8d);
  writeAt(join(mediaRoot, "personas/default.png"), PNG, old8d);

  // 旧全局临时目录（过期删、新鲜留）
  for (const dir of ["inbound", "gen", "voice", "browser", "eh", "screenshots", "sandbox"]) {
    writeAt(join(mediaRoot, dir, "old.bin"), "old", old8d);
    writeAt(join(mediaRoot, dir, "fresh.bin"), "new", fresh1d);
  }

  // 多会话沙盒（过期删 + 过期空子目录回收、新建空子目录保留、新鲜留）
  writeAt(join(chatA, "browser/old-run/step-01.png"), PNG, old8d);
  utimesSync(join(chatA, "browser/old-run"), old8d / 1000, old8d / 1000);
  mkdirSync(join(chatA, "browser/fresh-empty"), { recursive: true });
  utimesSync(join(chatA, "browser/fresh-empty"), fresh1d / 1000, fresh1d / 1000);
  writeAt(join(chatA, "gen/fresh.png"), PNG, fresh1d);
  writeAt(join(chatB, "inbound/old.png"), PNG, old8d);

  // 头像缓存（>7d 删、新鲜留）
  writeAt(join(avatarsRoot, "old-avatar.jpg"), "old", old8d);
  writeAt(join(avatarsRoot, "fresh-avatar.jpg"), "new", fresh1d);

  // 入站视频暂存（>24h 删、新鲜留）
  writeAt(join(inboundVideoRoot, "old.json"), "{}", old25h);
  writeAt(join(inboundVideoRoot, "fresh.json"), "{}", fresh2h);

  const removed = await cleanupExpiredMedia(mediaRoot, 7 * DAY_MS, now, {
    sandboxRoot,
    avatarsRoot,
    inboundVideoRoot,
  });
  assert.equal(removed, 11, `应恰好清理 11 个过期文件（7 旧临时 + 2 沙盒 + 1 头像 + 1 视频），实得 ${removed}`);

  // 永久目录完好无损
  assert.equal(existsSync(join(mediaRoot, "memes/cat.png")), true);
  assert.equal(existsSync(join(mediaRoot, "meme-inbox/wait.png")), true);
  assert.equal(existsSync(join(mediaRoot, "personas/default.png")), true);

  // 旧全局临时目录
  for (const dir of ["inbound", "gen", "voice", "browser", "eh", "screenshots", "sandbox"]) {
    assert.equal(existsSync(join(mediaRoot, dir, "old.bin")), false, `legacy ${dir}/old.bin 应被清`);
    assert.equal(existsSync(join(mediaRoot, dir, "fresh.bin")), true, `legacy ${dir}/fresh.bin 应保留`);
  }

  // 多会话沙盒与空子目录
  assert.equal(existsSync(join(chatA, "browser/old-run/step-01.png")), false);
  assert.equal(existsSync(join(chatA, "browser/old-run")), false, "过期空子目录应被回收");
  assert.equal(existsSync(join(chatA, "browser/fresh-empty")), true, "新建空子目录不得被误删");
  assert.equal(existsSync(join(chatA, "gen/fresh.png")), true);
  assert.equal(existsSync(join(chatB, "inbound/old.png")), false);

  // avatars 与 inbound-video
  assert.equal(existsSync(join(avatarsRoot, "old-avatar.jpg")), false);
  assert.equal(existsSync(join(avatarsRoot, "fresh-avatar.jpg")), true);
  assert.equal(existsSync(join(inboundVideoRoot, "old.json")), false);
  assert.equal(existsSync(join(inboundVideoRoot, "fresh.json")), true);
});

test("⑤ look 拒绝 meme-inbox/../browser/x.png 词法穿越逃逸", async (t) => {
  const { mediaRoot, sandboxRoot } = makeTempEnv(t);
  const { prompts, manifests } = loadSurface();
  const manifest = manifests.get("look")!;
  writeAt(join(mediaRoot, "browser/secret.png"), PNG);
  writeAt(join(mediaRoot, "meme-inbox/ok.png"), PNG);

  const look = createLookTool(manifest, {
    prompts,
    mediaRoot,
    sandboxRoot,
    chatKeyOf: () => "qq:group:1001",
    react: () => {},
  } as never);
  const api = { conversationId: "1", snapshot: async () => undefined } as never;
  const expected = (prompts.messages["look_outside"] ?? "{{ref}}").replace("{{ref}}", "meme-inbox/../browser/secret.png");
  await assert.rejects(
    () => look.execute({ ref: "meme-inbox/../browser/secret.png" } as never, api, {} as never),
    (err: unknown) => err instanceof Error && err.message === expected,
  );
});

test("⑥ cleanupExpiredMedia 遇到 ENOTDIR 目标路径不中断全局清理", async (t) => {
  const { mediaRoot, sandboxRoot } = makeTempEnv(t);
  const now = 1_800_000_000_000;
  const old8d = now - 8 * DAY_MS;
  // 把 mediaRoot/inbound 占成普通文件以触发 ENOTDIR，仍应继续清理 gen/ 与沙盒过期文件
  writeAt(join(mediaRoot, "inbound"), "not-a-dir", old8d);
  writeAt(join(mediaRoot, "gen/old.png"), PNG, old8d);
  const chatA = chatSandboxRoot(sandboxRoot, "qq:group:1001")!;
  writeAt(join(chatA, "inbound/old.png"), PNG, old8d);

  const removed = await cleanupExpiredMedia(mediaRoot, 7 * DAY_MS, now, { sandboxRoot });
  assert.equal(removed, 2);
  assert.equal(existsSync(join(mediaRoot, "gen/old.png")), false);
  assert.equal(existsSync(join(chatA, "inbound/old.png")), false);
});
