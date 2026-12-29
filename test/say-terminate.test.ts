/**
 * 消尾跳（control.terminate）契约守卫：
 *  - 5 个纯出口工具（say_words / say_meme / say_voice / say_media / react）的**唯一成功 return** 必须带
 *    `control: { terminate: true }`；失败路径一律 throw（pi-durable 自动走 isError: true，不触发 terminate）。
 *  - pi-durable 集成行为：单跳只调出口工具 → 零尾跳（modelCalls === 1）且 pi.tool-result 正常落库、下一拍正常执行；
 *    同跳混调非出口工具（look + say_words）或工具抛错 → 不提前终止，照常继续下一跳。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { createSayMemeTool } from "../src/tools/say_meme/tool.ts";
import { createSayMediaTool } from "../src/tools/say_media/tool.ts";
import { createSayVoiceTool } from "../src/tools/say_voice/tool.ts";
import { createReactTool } from "../src/tools/react/tool.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPT_ROOT = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function loadMerged() {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

function makeFakeApi(conversationId: string, round: string, callId = "c1") {
  const queued: unknown[] = [];
  return {
    queued,
    api: {
      conversationId,
      callId,
      async snapshot() {
        return { run: { inputs: [round] } };
      },
      async commit(change: (tx: { appendEntry: () => Promise<void>; doc: () => Promise<{ queue: unknown[] }> }) => Promise<void>) {
        await change({
          async appendEntry() {},
          async doc() {
            return { queue: queued };
          },
        });
      },
    },
  };
}

function makeMemeLib(): string {
  const root = mkdtempSync(join(tmpdir(), "yg-terminate-meme-"));
  mkdirSync(join(root, "memes"), { recursive: true });
  writeFileSync(
    join(root, "memes", "index.json"),
    JSON.stringify([{ file: "m1.png", caption: "猫猫摊手无语", tags: ["无语", "猫"], at: 1 }], null, 2),
  );
  writeFileSync(join(root, "memes", "m1.png"), TINY_PNG);
  return root;
}

interface ToolResultLike {
  output: { type: string; text: string }[];
  control?: { terminate?: boolean };
}

function assertTerminate(res: unknown, label: string): void {
  const typed = res as ToolResultLike;
  assert.ok(Array.isArray(typed.output) && typed.output.length > 0, `${label} 成功回执必须有 output`);
  assert.deepEqual(typed.control, { terminate: true }, `${label} 唯一成功 return 必须带 control.terminate`);
}

test("say_words：成功返回 control.terminate，失败一律 throw（不带 terminate）", async () => {
  const { prompts, manifests } = loadMerged();
  const tool = createSayWordsTool(manifests.get("say_words")!, {
    prompts,
    limits: { ...DEFAULT_LIMITS, mediaRoot: mkdtempSync(join(tmpdir(), "yg-terminate-words-")) },
    now: () => 1_766_000_000_000,
    chatKeyOf: () => "qq:group:123",
    triggerOf: () => ({ messageId: "500", mentionsBot: false, userId: "123456", kind: "answer", quoteIds: new Set(["500"]) }),
  })!;
  const ok = await tool.execute({ replies: [{ messages: ["看到了"] }] } as never, makeFakeApi("conv-terminate-words", "r1").api as never, ctx);
  assertTerminate(ok, "say_words");

  // 失败路径：markdown 标记被出口校验拒 → throw（pi-durable 自动 isError，不 terminate）
  await assert.rejects(
    () => tool.execute({ replies: [{ messages: ["```"] }] } as never, makeFakeApi("conv-terminate-words-bad", "r2").api as never, ctx),
    (error: unknown) => error instanceof Error,
  );
});

test("say_meme / say_media：成功返回 control.terminate，失败一律 throw", async () => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = makeMemeLib();
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    chatKeyOf: () => "qq:group:1",
    now: () => 10_000,
    memeCooldownMs: 0,
  };
  const sayMeme = createSayMemeTool(manifests.get("say_meme")!, deps)!;
  const sayMedia = createSayMediaTool(manifests.get("say_media")!, deps)!;

  const memeOk = await sayMeme.execute({ meme: "无语" } as never, makeFakeApi("conv-terminate-meme", "r1").api as never, ctx);
  assertTerminate(memeOk, "say_meme");
  const mediaOk = await sayMedia.execute({ media: "memes/m1.png" } as never, makeFakeApi("conv-terminate-media", "r1").api as never, ctx);
  assertTerminate(mediaOk, "say_media");

  // 失败路径：meme-inbox 禁直发 / 媒体不存在 → throw
  await assert.rejects(
    () => sayMedia.execute({ media: "meme-inbox/x.png" } as never, makeFakeApi("conv-terminate-media-bad", "r2").api as never, ctx),
    (error: unknown) => error instanceof Error,
  );
  await assert.rejects(
    () => sayMeme.execute({ meme: "完全不存在的词库命中不了" } as never, makeFakeApi("conv-terminate-meme-bad", "r2").api as never, ctx),
    (error: unknown) => error instanceof Error,
  );
});

test("say_voice：成功返回 control.terminate，失败一律 throw", async () => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-terminate-voice-"));
  mkdirSync(join(mediaRoot, "voice"), { recursive: true });
  const say = createSayVoiceTool(manifests.get("say_voice")!, {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    now: () => 1_000,
    ttsOf: () => ({ url: "http://127.0.0.1:9/tts" }),
    ttsSynthesize: async (_config, text, root) => {
      const file = `voice/${text.length}-t.wav`;
      writeFileSync(join(root, file), Buffer.alloc(64, 1));
      return { bytes: Buffer.alloc(64, 1), ref: file };
    },
  })!;
  const ok = await say.execute({ text: "晚安" } as never, makeFakeApi("conv-terminate-voice", "r1").api as never, ctx);
  assertTerminate(ok, "say_voice");

  // 失败路径：没配音色 → throw（不 terminate）
  const noTts = createSayVoiceTool(manifests.get("say_voice")!, {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    now: () => 1_000,
  })!;
  await assert.rejects(
    () => noTts.execute({ text: "晚安" } as never, makeFakeApi("conv-terminate-voice-bad", "r2").api as never, ctx),
    (error: unknown) => error instanceof Error,
  );
});

test("react：成功返回 control.terminate，失败一律 throw", async () => {
  const { prompts, manifests } = loadMerged();
  let reactCalls = 0;
  const react = createReactTool(manifests.get("react")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-terminate-react-")),
    triggerOf: () => ({ mentionsBot: true, messageId: "1", quoteIds: new Set(["1"]), userId: "u1" }),
    react: () => {
      reactCalls += 1;
    },
  } as never)!;
  const ok = await react.execute({ emoji: "赞" } as never, makeFakeApi("conv-terminate-react", "r1").api as never, ctx);
  assertTerminate(ok, "react");
  assert.equal(reactCalls, 1);

  // 失败路径：不认识的表情 → throw，绝不触达宿主 react
  await assert.rejects(
    () => react.execute({ emoji: "😀" } as never, makeFakeApi("conv-terminate-react-bad", "r2").api as never, ctx),
    (error: unknown) => error instanceof Error,
  );
  assert.equal(reactCalls, 1, "失败路径不得触达宿主 react");
});

/* ───────────────────────── pi-durable 集成行为 ───────────────────────── */

function boot(overrides: { triggerOf?: (roundId: unknown) => unknown } = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-terminate-h-"));
  mkdirSync(join(mediaRoot, "memes"), { recursive: true });
  writeFileSync(
    join(mediaRoot, "memes", "index.json"),
    JSON.stringify([{ file: "m1.png", caption: "猫猫摊手无语", tags: ["无语", "猫"], at: 1 }], null, 2),
  );
  writeFileSync(join(mediaRoot, "memes", "m1.png"), TINY_PNG);
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.png"), TINY_PNG);

  const outbox: string[] = [];
  const reactCalls: string[] = [];
  const fish = openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPT_ROOT,
    mediaRoot,
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-terminate-w-")),
    emit: (_id, payload) => {
      outbox.push(...(payload.items ?? []));
    },
    react: (_id, emoji) => {
      reactCalls.push(emoji);
    },
    ...(overrides.triggerOf ? { triggerOf: overrides.triggerOf as never } : {}),
  });
  return { faux, mediaRoot, outbox, reactCalls, fish };
}

function roles(messages: readonly Message[]): string[] {
  return messages.map((m) => String((m as { role?: unknown }).role));
}

test("集成：单跳只调 say_words → 零尾跳（modelCalls === 1），pi.tool-result 落库且下一拍正常执行", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["看到了"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("这一跳永远不该发生"),
    ]);
    const settled = await (await conv.submit({ type: "input", content: "在吗" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    assert.equal(faux.state.callCount, 1, "出口工具成功即收束本轮：不得有第二次模型请求（消尾跳）");

    const view = await conv.context(ctx);
    const results = view.entries.filter((e) => e.kind === "pi.tool-result");
    assert.equal(results.length, 1, "pi.tool-result 必须正常落库");
    assert.match(JSON.stringify(results[0]?.model ?? ""), /say_words/);

    // 下一拍：user → assistant(toolCall) → toolResult → user 正常执行
    let seenRoles: string[] = [];
    faux.setResponses([
      (reqCtx) => {
        seenRoles = roles(reqCtx.messages);
        return fauxAssistantMessage("好");
      },
    ]);
    const next = await (await conv.submit({ type: "input", content: "下一句" }, ctx)).wait(ctx);
    assert.equal(next.status, "done");
    assert.deepEqual(
      seenRoles.slice(-4).map((r) => (r === "toolResult" || r === "tool" ? "toolResult" : r)),
      ["user", "assistant", "toolResult", "user"],
      "下一拍历史必须含上一跳的 toolResult",
    );
  } finally {
    await open.close();
  }
});

test("集成：并行 say_words + say_meme / 仅 react → 同样零尾跳", async () => {
  {
    const { faux, fish } = boot();
    const open = await fish;
    try {
      const conv = await open.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("say_words", { replies: [{ messages: ["哈哈"] }] }),
            fauxToolCall("say_meme", { meme: "无语" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("不该发生"),
      ]);
      await (await conv.submit({ type: "input", content: "逗我" }, ctx)).wait(ctx);
      assert.equal(faux.state.callCount, 1, "同跳多个出口工具全部 terminate → 零尾跳");
      const view = await conv.context(ctx);
      const results = view.entries.filter((e) => e.kind === "pi.tool-result");
      assert.equal(results.length, 2, "两个出口工具结果都要落库");
    } finally {
      await open.close();
    }
  }
  {
    const { faux, reactCalls, fish } = boot({ triggerOf: () => ({ messageId: 7, mentionsBot: true }) });
    const open = await fish;
    try {
      const conv = await open.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("react", { emoji: "滑稽" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("不该发生"),
      ]);
      await (await conv.submit({ type: "input", content: "在吗" }, ctx)).wait(ctx);
      assert.equal(faux.state.callCount, 1, "仅 react 成功 → 零尾跳");
      assert.deepEqual(reactCalls, ["178"]);
    } finally {
      await open.close();
    }
  }
});

test("集成：同跳混调 look + say_words → 不提前终止，照常继续下一跳", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("look", { ref: "inbound/a.png" }), fauxToolCall("say_words", { replies: [{ messages: ["看到了"] }] })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("完"),
    ]);
    const settled = await (await conv.submit({ type: "input", content: "看图" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    assert.equal(faux.state.callCount, 2, "混合跳（存在非 terminate 结果）必须继续下一跳");
  } finally {
    await open.close();
  }
});

test("集成：出口工具抛错 → 不提前终止，模型可原地纠错", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } } });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["```"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("我改一下"),
    ]);
    const settled = await (await conv.submit({ type: "input", content: "说话" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    assert.equal(faux.state.callCount, 2, "失败路径不带 terminate：必须继续下一跳让模型纠错");
    const view = await conv.context(ctx);
    const last = JSON.stringify(view.entries.filter((e) => e.kind === "pi.tool-result").at(-1)?.model ?? "");
    assert.match(last, /isError|错误|拒/, "失败必须以工具错误回给模型");
  } finally {
    await open.close();
  }
});
