import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { toolMessages } from "./support/tool-messages.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { runExclusive } from "../src/tools/draw/engine.ts";
import { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import {
  drawCommandAllowed,
  extractDrawImageRefs,
  isDrawCommandText,
  parseDrawCommand,
  parseDrawDirectCommand,
  runLocalDrawCommand,
  runLocalDrawDirectCommand,
  scrubRecentMessageFromMaps,
} from "../src/commands/draw.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = loadPrompts(join(ROOT, "prompt"));
const FAKE_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

function okToolResponse(args: unknown): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [{ id: "c1", type: "function", function: { name: "draw", arguments: JSON.stringify(args) } }],
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("parseDrawCommand：支持空参、reset/重置/新图/清空、大小写、全角空格与多行，不误拦截 /drawing", () => {
  assert.deepEqual(parseDrawCommand("/draw"), { kind: "usage" });
  assert.deepEqual(parseDrawCommand("/DRAW   "), { kind: "usage" });
  assert.deepEqual(parseDrawCommand("/draw reset"), { kind: "reset" });
  assert.deepEqual(parseDrawCommand("/draw　RESET"), { kind: "reset" });
  assert.deepEqual(parseDrawCommand("/draw 重置"), { kind: "reset" });
  assert.deepEqual(parseDrawCommand("/draw 新图"), { kind: "reset" });
  assert.deepEqual(parseDrawCommand("/draw 清空"), { kind: "reset" });
  assert.deepEqual(parseDrawCommand("/draw reset 银发少女"), { kind: "draw", text: "reset 银发少女" });
  assert.deepEqual(parseDrawCommand("/draw\n竖图\n银发少女"), { kind: "draw", text: "竖图\n银发少女" });
  assert.deepEqual(parseDrawCommand("/draw　银发少女"), { kind: "draw", text: "银发少女" });
  assert.equal(parseDrawCommand("/drawing 银发"), null);
  assert.equal(parseDrawCommand("普通消息 /draw 银发"), null);
});

test("runLocalDrawCommand：usage / reset（不受 drawEnabled 限制）/ 未配置 / 总开关关闭", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-"));
  const s = store.snapshot("c1", 100);
  store.append("c1", { user: "old", argsJson: '{"prompt":"old"}', at: 100 }, s.generation, 100);

  // usage
  const rUsage = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => false,
      comfyUrl: undefined,
      localDrawLlmUrl: undefined,
    },
    { chatKey: "c1", command: { kind: "usage" } },
  );
  assert.equal(rUsage.text, PROMPTS.messages["cmd_draw_usage"]);
  assert.equal(rUsage.media, undefined);

  // reset 不受 drawEnabled=false 限制
  const rReset = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => false,
      comfyUrl: undefined,
      localDrawLlmUrl: undefined,
    },
    { chatKey: "c1", command: { kind: "reset" } },
  );
  assert.equal(rReset.text, PROMPTS.messages["cmd_draw_reset"]);
  assert.equal(store.snapshot("c1", 200).turns.length, 0);

  // drawEnabled=false
  const rDisabled = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => false,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
    },
    { chatKey: "c1", command: { kind: "draw", text: "银发少女" } },
  );
  assert.equal(rDisabled.text, PROMPTS.messages["cmd_draw_disabled"]);

  // 未配置 URL
  const rUnconf = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: undefined,
    },
    { chatKey: "c1", command: { kind: "draw", text: "银发少女" } },
  );
  assert.equal(rUnconf.text, PROMPTS.messages["cmd_draw_unconfigured"]);
});

test("runLocalDrawCommand：成功直接出图无多余文字并落盘写历史；在途重入与真 runExclusive 占锁均回 busy", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-ok-"));

  let releaseExec!: () => void;
  const execGate = new Promise<void>((resolve) => { releaseExec = resolve; });

  const inFlight = new Set<string>();
  const p1 = runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      inFlightChats: inFlight,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, silver hair", ratio: "3:4" }),
      drawExec: async () => {
        await execGate;
        return FAKE_PNG;
      },
    },
    { chatKey: "qq:private:1", command: { kind: "draw", text: "银发少女" } },
  );

  // 等待进入 exec
  await new Promise((r) => setTimeout(r, 20));

  // 同 chatKey 重入 -> busy
  const rReenter = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      inFlightChats: inFlight,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
    },
    { chatKey: "qq:private:1", command: { kind: "draw", text: "再画一张" } },
  );
  assert.equal(rReenter.text, PROMPTS.messages["cmd_draw_busy"]);

  // 不同 chatKey 但撞上真 runExclusive 锁 -> busy 且不写历史
  const rLocked = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      inFlightChats: inFlight,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, black hair" }),
      drawExec: async () => FAKE_PNG,
    },
    { chatKey: "qq:group:2", command: { kind: "draw", text: "黑发少女" } },
  );
  assert.equal(rLocked.text, PROMPTS.messages["cmd_draw_busy"]);
  assert.equal(store.snapshot("qq:group:2").turns.length, 0);

  releaseExec();
  const res1 = await p1;
  assert.equal(res1.text, undefined);
  assert.match(res1.media ?? "", /^gen\/.+\.png$/);
  const chatRoot1 = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:private:1")!;
  assert.equal(existsSync(join(chatRoot1, res1.media!)), true);
  assert.equal(store.snapshot("qq:private:1").turns.length, 1);

  // 外部直接占真 runExclusive 锁验证
  await runExclusive(async () => {
    const rBusy2 = await runLocalDrawCommand(
      {
        mediaRoot,
        prompts: PROMPTS,
        store,
        inFlightChats: inFlight,
        drawEnabled: () => true,
        comfyUrl: "http://127.0.0.1:18190",
        localDrawLlmUrl: "http://127.0.0.1:8895",
        fetchImpl: async () => okToolResponse({ prompt: "1girl, solo" }),
        drawExec: async () => FAKE_PNG,
      },
      { chatKey: "qq:group:3", command: { kind: "draw", text: "测试锁" } },
    );
    assert.equal(rBusy2.text, PROMPTS.messages["cmd_draw_busy"]);
  });
});

test("runLocalDrawCommand：规划期间热关 drawEnabled 拦截、在途 reset 不回写、分类报错不透上游原文", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-edge-"));

  // 1. LLM 规划期间 drawEnabled 翻转为 false → 提交前拦截，不调 drawExec
  let enabled = true;
  let execCalled = false;
  const rFlipped = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => enabled,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => {
        enabled = false;
        return okToolResponse({ prompt: "1girl, solo" });
      },
      drawExec: async () => {
        execCalled = true;
        return FAKE_PNG;
      },
    },
    { chatKey: "c-flip", command: { kind: "draw", text: "测试热关" } },
  );
  assert.equal(execCalled, false);
  assert.equal(rFlipped.text, PROMPTS.messages["cmd_draw_disabled"]);

  // 2. 在途期间 reset → 出图仍返回，但旧设定不回写 store
  const rResetRace = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, old" }),
      drawExec: async () => {
        store.reset("c-race");
        return FAKE_PNG;
      },
    },
    { chatKey: "c-race", command: { kind: "draw", text: "旧图" } },
  );
  assert.match(rResetRace.media ?? "", /^gen\/.+\.png$/);
  assert.equal(store.snapshot("c-race").turns.length, 0);

  // 3. LLM 不可达 / ComfyUI 报错 → 返回固定分类文案，绝不泄漏上游错误正文
  const rUnreach = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => {
        throw new TypeError("SECRET_TOKEN_XYZ http://evil.example/leak");
      },
    },
    { chatKey: "c-err", command: { kind: "draw", text: "测试报错" } },
  );
  assert.equal(rUnreach.text, PROMPTS.messages["cmd_draw_llm_unreachable"]);
  assert.doesNotMatch(rUnreach.text ?? "", /SECRET_TOKEN_XYZ|evil\.example/);

  const rComfyErr = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo" }),
      drawExec: async () => {
        throw new Error("INTERNAL_COMFY_STACK_LEAK");
      },
    },
    { chatKey: "c-err", command: { kind: "draw", text: "测试Comfy报错" } },
  );
  assert.equal(rComfyErr.text, PROMPTS.messages["cmd_draw_comfy_failed"]);
  assert.doesNotMatch(rComfyErr.text ?? "", /INTERNAL_COMFY_STACK_LEAK/);
  assert.equal(store.snapshot("c-err").turns.length, 0);
});

test("runLocalDrawCommand：提交 ComfyUI 时触发 onWorking 并透传 stageMap/onStage 进度回执", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-stage-"));
  const workingEvents: string[] = [];
  const stageEvents: string[] = [];
  let sawStageMap = false;

  const res = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, silver hair", ratio: "3:4" }),
      onWorking: (variant) => workingEvents.push(variant),
      onStage: (stage) => stageEvents.push(stage),
      drawExec: async (_base, _graph, opts) => {
        opts?.onSubmitted?.();
        sawStageMap = Boolean(opts?.stageMap && Object.keys(opts.stageMap).length > 0);
        opts?.onStage?.("sketch");
        opts?.onStage?.("refine");
        opts?.onStage?.("detail");
        return FAKE_PNG;
      },
    },
    { chatKey: "c-stage", command: { kind: "draw", text: "银发少女" } },
  );

  assert.match(res.media ?? "", /^gen\/.+\.png$/);
  assert.deepEqual(workingEvents, ["draw_interaction"]);
  assert.equal(sawStageMap, true);
  assert.deepEqual(stageEvents, ["sketch", "refine", "detail"]);
});

test("runLocalDrawCommand：pos 直通词透传到正向词、neg 直通词透传到两个负向节点，且互不混入", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-bp-"));
  let capturedGraphJson = "";

  const res = await runLocalDrawCommand(
    {
      mediaRoot,
      prompts: PROMPTS,
      store,
      drawEnabled: () => true,
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, silver hair", ratio: "3:4" }),
      drawExec: async (_base, graph) => {
        capturedGraphJson = JSON.stringify(graph);
        return FAKE_PNG;
      },
    },
    {
      chatKey: "c-bp",
      command: { kind: "draw", text: "银发少女" },
      bypass: { pos: "custom_pos_tag_xyz", neg: "custom_neg_tag_999" },
    },
  );

  assert.match(res.media ?? "", /^gen\/.+\.png$/);
  assert.match(capturedGraphJson, /custom_pos_tag_xyz/);
  assert.match(capturedGraphJson, /custom_neg_tag_999/);
  const parsedGraph = JSON.parse(capturedGraphJson) as Record<string, { inputs?: { text?: string } }>;
  assert.match(parsedGraph["8"]?.inputs?.text ?? "", /custom_neg_tag_999/);
  assert.match(parsedGraph["26"]?.inputs?.text ?? "", /custom_neg_tag_999/);
  assert.match(parsedGraph["7"]?.inputs?.text ?? "", /custom_pos_tag_xyz/);
  assert.doesNotMatch(parsedGraph["7"]?.inputs?.text ?? "", /custom_neg_tag_999/, "neg 直通词不得混进正向词");
  assert.doesNotMatch(parsedGraph["8"]?.inputs?.text ?? "", /custom_pos_tag_xyz/, "pos 直通词不得混进负向词");
});

test("scrubRecentMessageFromMaps：按 messageId 与 arrivalSeq 精确剔除两表目标条目并保留其它消息", () => {
  const recentMap = new Map([
    ["qq:group:1", [
      { messageId: "m1", arrivalSeq: 1, text: "普通群聊" },
      { messageId: "m2", arrivalSeq: 2, text: "/draw 敏感词" },
      { arrivalSeq: 3, text: "/draw 无 messageId 兜底" },
    ]],
  ]);
  const senderMap = new Map([
    ["qq:group:1\0u1", [
      { messageId: "m1", arrivalSeq: 1, text: "普通群聊" },
      { messageId: "m2", arrivalSeq: 2, text: "/draw 敏感词" },
      { arrivalSeq: 3, text: "/draw 无 messageId 兜底" },
    ]],
  ]);

  scrubRecentMessageFromMaps(recentMap, senderMap, "qq:group:1", "qq:group:1\0u1", "m2", 2);
  assert.deepEqual(recentMap.get("qq:group:1")?.map((x) => x.arrivalSeq), [1, 3]);
  assert.deepEqual(senderMap.get("qq:group:1\0u1")?.map((x) => x.arrivalSeq), [1, 3]);

  scrubRecentMessageFromMaps(recentMap, senderMap, "qq:group:1", "qq:group:1\0u1", undefined, 3);
  assert.deepEqual(recentMap.get("qq:group:1")?.map((x) => x.arrivalSeq), [1]);
  assert.deepEqual(senderMap.get("qq:group:1\0u1")?.map((x) => x.arrivalSeq), [1]);
});

test("drawCommandAllowed：主人始终放行，白名单群群友放行，非白名单群与非主人私聊拒绝", () => {
  assert.equal(drawCommandAllowed("10001", undefined, "10001", []), true);
  assert.equal(drawCommandAllowed(10001, 99999, "10001", []), true);
  assert.equal(drawCommandAllowed("20002", "659976571", "10001", ["659976571"]), true);
  assert.equal(drawCommandAllowed(20002, 659976571, "10001", ["659976571"]), true);
  assert.equal(drawCommandAllowed("20002", "888888", "10001", ["659976571"]), false);
  assert.equal(drawCommandAllowed("20002", undefined, "10001", ["659976571", ""]), false);
  assert.equal(drawCommandAllowed("20002", "659976571", "10001", []), false);
});

test("runLocalDrawCommand：群内传 sessionKey 时按人隔离增量上下文与 reset，同时保留群级单飞", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-sess-"));
  const deps = {
    mediaRoot,
    prompts: PROMPTS,
    store,
    inFlightChats: new Set<string>(),
    drawEnabled: () => true,
    comfyUrl: "http://127.0.0.1:18190",
    localDrawLlmUrl: "http://127.0.0.1:18195",
    fetchImpl: (async () => okToolResponse({ prompt: "1girl, solo, silver hair" })) as typeof fetch,
    drawExec: (async () => FAKE_PNG) as typeof import("../src/tools/draw/engine.ts").execGraph,
  };

  const rA = await runLocalDrawCommand(deps, {
    chatKey: "qq:group:659976571",
    sessionKey: "qq:group:659976571:userA",
    command: { kind: "draw", text: "银发少女" },
  });
  const rB = await runLocalDrawCommand(deps, {
    chatKey: "qq:group:659976571",
    sessionKey: "qq:group:659976571:userB",
    command: { kind: "draw", text: "黑发少女" },
  });
  assert.match(rA.media ?? "", /^gen\/.+\.png$/);
  assert.match(rB.media ?? "", /^gen\/.+\.png$/);
  assert.equal(store.snapshot("qq:group:659976571:userA").turns.length, 1);
  assert.equal(store.snapshot("qq:group:659976571:userB").turns.length, 1);

  await runLocalDrawCommand(deps, {
    chatKey: "qq:group:659976571",
    sessionKey: "qq:group:659976571:userA",
    command: { kind: "reset" },
  });
  assert.equal(store.snapshot("qq:group:659976571:userA").turns.length, 0);
  assert.equal(store.snapshot("qq:group:659976571:userB").turns.length, 1);
});

test("接线守卫：/draw 经 drawCommandAllowed 守卫（放行主人与 DRAW_GROUPS），且命中后剔除 recent/recentBySender；runtime.ts 只注入依赖", () => {
  const src = readFileSync(join(ROOT, "src/commands/index.ts"), "utf8");
  const parseIdx = src.indexOf("parseDrawCommand(msg.text)");
  const allowIdx = src.indexOf("drawCommandAllowed(msg.userId, msg.groupId, deps.master, Array.from(deps.drawGroups), platformOfChatKey(msg.chatKey))");
  assert.ok(allowIdx > 0, "/draw 白名单判定必须带会话平台（跨平台主人号不匹配）");
  const masterIdx = src.indexOf("if (!isMaster) return null;");
  assert.ok(parseIdx > 0, "路由器应解析 /draw");
  assert.ok(allowIdx > parseIdx && allowIdx < masterIdx, "/draw 应在 isMaster 闸前经 drawCommandAllowed 校验");
  const scrubIdx = src.indexOf("scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq)", parseIdx);
  assert.ok(scrubIdx > parseIdx && scrubIdx < masterIdx, "命中 /draw 后必须在闸前调用 scrubRecentMessage 剔除 recent/recentBySender");
  assert.match(src, /bypass\.pos/, "必须把 splitBypass 的 pos 映射为 LocalDrawBypass.pos");
  assert.match(src, /bypass\.neg/, "必须把 splitBypass 的 neg 映射为 LocalDrawBypass.neg");
  assert.doesNotMatch(src, /pbypass|nbypass|pstash|nstash/, "旧的三段 bypass 语法与人物级通道必须彻底下线");
  // inbound.ts / runtime.ts 只做懒依赖装配：/draw 解析与白名单判定不得回流
  const inboundSrc = readFileSync(join(ROOT, "src/inbound/pipeline.ts"), "utf8");
  const runtimeSrc = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  assert.match(inboundSrc, /createCommandHandler\(\{/, "inbound.ts 必须经 createCommandHandler 装配机械命令");
  assert.equal(inboundSrc.includes("parseDrawCommand("), false, "/draw 解析不得回流 inbound.ts");
  assert.equal(inboundSrc.includes("drawCommandAllowed("), false, "/draw 白名单判定不得回流 inbound.ts");
  assert.equal(runtimeSrc.includes("parseDrawCommand("), false, "/draw 解析不得回流 runtime.ts");
  assert.equal(runtimeSrc.includes("drawCommandAllowed("), false, "/draw 白名单判定不得回流 runtime.ts");
});

test("parseDrawDirectCommand：命令名边界（不误匹配 /draw-directx、不与 /draw 冲突）、空体与缺 pos 回 usage", () => {
  assert.deepEqual(parseDrawDirectCommand("/draw-direct"), { kind: "usage" });
  assert.deepEqual(parseDrawDirectCommand("/Draw-Direct   "), { kind: "usage" });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct\n"), { kind: "usage" });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct neg: blurry"), { kind: "usage" });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct pos:    "), { kind: "usage" });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct pos:"), { kind: "usage" });
  assert.equal(parseDrawDirectCommand("/draw-directx pos: 1girl"), null);
  assert.equal(parseDrawDirectCommand("/draw-direct-foo"), null);
  assert.equal(parseDrawDirectCommand("普通消息 /draw-direct pos: 1girl"), null);
  // 不与 /draw 冲突
  assert.equal(parseDrawCommand("/draw-direct pos: 1girl"), null);
  assert.equal(parseDrawDirectCommand("/draw 银发少女"), null);
});

test("parseDrawDirectCommand：中英文冒号、大小写、pos/neg 顺序互换、多行、前置 header、不误切单词内 pos:", () => {
  // 英文冒号 + 前置 header
  assert.deepEqual(parseDrawDirectCommand("/draw-direct claude 16:9 高清 pos: 1girl, solo\nstanding neg: blurry, lowres"), {
    kind: "draw-direct",
    header: "claude 16:9 高清",
    pos: "1girl, solo\nstanding",
    neg: "blurry, lowres",
  });
  // 中文冒号 + 大小写 + 全角空格 + 顺序互换 + 多行
  assert.deepEqual(parseDrawDirectCommand("/DRAW-DIRECT　NEG：blurry\nPOS：1girl, solo"), {
    kind: "draw-direct",
    header: "",
    pos: "1girl, solo",
    neg: "blurry",
  });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct Pos: 1girl"), { kind: "draw-direct", header: "", pos: "1girl" });
  assert.deepEqual(parseDrawDirectCommand("/draw-direct Pos : 1girl"), { kind: "draw-direct", header: "", pos: "1girl" });
  // 无 header、仅 pos
  assert.deepEqual(parseDrawDirectCommand("/draw-direct\npos: 1girl, solo\nlong hair"), { kind: "draw-direct", header: "", pos: "1girl, solo\nlong hair" });
  // 单词内部的 pos: 不算标记（前面无空白边界），只有行首/空白后的 neg: 是标记
  assert.deepEqual(parseDrawDirectCommand("/draw-direct pos: 1girl, from a compose: perspective neg: blurry"), {
    kind: "draw-direct",
    header: "",
    pos: "1girl, from a compose: perspective",
    neg: "blurry",
  });
  // 标记前是标点也不算边界
  assert.deepEqual(parseDrawDirectCommand("/draw-direct pos: (decompose: x)"), { kind: "draw-direct", header: "", pos: "(decompose: x)" });
  // pos 后面的 neg 为空 → 省略 neg
  assert.deepEqual(parseDrawDirectCommand("/draw-direct pos: 1girl neg:"), { kind: "draw-direct", header: "", pos: "1girl" });
});

function directDeps(overrides: Partial<Parameters<typeof runLocalDrawDirectCommand>[0]> = {}) {
  return {
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-ldraw-direct-")),
    prompts: PROMPTS,
    drawEnabled: () => true,
    comfyUrl: "http://127.0.0.1:18190",
    localDrawLlmUrl: "http://127.0.0.1:8895",
    ...overrides,
  };
}

test("runLocalDrawDirectCommand：usage / 热关 / 未配 comfy / 未配 LLM 时空 header 仍可直出", async () => {
  const rUsage = await runLocalDrawDirectCommand(directDeps({ drawEnabled: () => false }), {
    chatKey: "c-usage",
    command: { kind: "usage" },
  });
  assert.equal(rUsage.text, PROMPTS.messages["cmd_draw_direct_usage"]);

  const rDisabled = await runLocalDrawDirectCommand(directDeps({ drawEnabled: () => false }), {
    chatKey: "c-disabled",
    command: { kind: "draw-direct", header: "", pos: "1girl" },
  });
  assert.equal(rDisabled.text, PROMPTS.messages["cmd_draw_disabled"]);

  const rNoComfy = await runLocalDrawDirectCommand(directDeps({ comfyUrl: undefined }), {
    chatKey: "c-nocomfy",
    command: { kind: "draw-direct", header: "", pos: "1girl" },
  });
  assert.equal(rNoComfy.text, PROMPTS.messages["cmd_draw_unconfigured"]);

  // header 非空却未配 LLM → unconfigured
  const rNoLlm = await runLocalDrawDirectCommand(directDeps({ localDrawLlmUrl: undefined }), {
    chatKey: "c-nollm",
    command: { kind: "draw-direct", header: "claude", pos: "1girl" },
  });
  assert.equal(rNoLlm.text, PROMPTS.messages["cmd_draw_unconfigured"]);

  // header 为空 → 不需要 LLM，零 fetch 直出
  let fetchCalls = 0;
  const rNoHeader = await runLocalDrawDirectCommand(
    directDeps({
      localDrawLlmUrl: undefined,
      fetchImpl: async () => {
        fetchCalls += 1;
        return okToolResponse({});
      },
      drawExec: async () => FAKE_PNG,
    }),
    { chatKey: "c-noheader", command: { kind: "draw-direct", header: "", pos: "1girl, solo" } },
  );
  assert.equal(fetchCalls, 0);
  assert.match(rNoHeader.media ?? "", /^gen\/.+\.png$/);
});

test("runLocalDrawDirectCommand：neg 与入站 neg 直通词逗号合并后追加在 negativeBaseline 之后并保留 V8 尾部锚点；pos 直通、header 选参注入 LoRA；不写 /draw 历史", async () => {
  let captured = "";
  const res = await runLocalDrawDirectCommand(
    directDeps({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        assert.equal(body.messages.length, 2);
        assert.equal(body.messages[1].content, "claude 16:9");
        return okToolResponse({ character: "claude", ratio: "16:9", model: "DeltaMix 3.8B V8" });
      },
      drawExec: async (_base, graph) => {
        captured = JSON.stringify(graph);
        return FAKE_PNG;
      },
    }),
    {
      chatKey: "c-direct",
      command: { kind: "draw-direct", header: "claude 16:9", pos: "1girl, SECRETPOS, standing", neg: "SECRETNEG, blurry" },
      bypass: { neg: "global_neg_tag" },
    },
  );
  assert.match(res.media ?? "", /^gen\/.+\.png$/);
  const graph = JSON.parse(captured) as Record<string, { inputs?: { text?: string } }>;
  const texts = Object.values(graph).flatMap((n) => (typeof n?.inputs?.text === "string" ? [n.inputs.text] : []));
  const negatives = texts.filter((t) => t.includes("SECRETNEG"));
  assert.ok(negatives.length > 0, "neg 应进入负向");
  for (const n of negatives) {
    assert.match(n, /global_neg_tag, SECRETNEG, blurry/, "与入站 neg 直通词逗号合并且命令 neg 在后");
    const idxBase = n.search(/lowres|worst quality|bad quality/i);
    assert.ok(idxBase >= 0 && idxBase < n.indexOf("SECRETNEG"), "底模 negativeBaseline 必须保留在 neg 之前");
  }
  const positives = texts.filter((t) => t.includes("SECRETPOS"));
  assert.ok(positives.length > 0);
  for (const p of positives) {
    assert.ok(p.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, "), "保留 V8 默认头部二次元锚点与质量词");
    assert.ok(p.indexOf("anime, official art, illustration") < p.indexOf("SECRETPOS"), "pos 直通词在头部锚点与质量词之后");
    assert.doesNotMatch(p, /SECRETNEG/, "neg 不得混进正向");
  }
  assert.equal(existsSync(join(directDeps().mediaRoot, "x")), false);
  // 无状态：不碰 LocalDrawSessionStore（deps 根本不需要 store）
  const store = new LocalDrawSessionStore();
  assert.equal(store.snapshot("c-direct").turns.length, 0);
});

test("runLocalDrawDirectCommand：header 经本地 LLM 选独立皮肤 character + clothes + shoes，宿主机械注入衣服与鞋触发词", async () => {
  let captured = "";
  const res = await runLocalDrawDirectCommand(
    directDeps({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ content: string }>;
          tools: Array<{ function: { parameters: { properties: Record<string, unknown> } } }>;
        };
        assert.equal(body.messages[1].content, "优香 穿体操服 要鞋 16:9");
        const props = body.tools[0]!.function.parameters.properties;
        assert.equal(Object.hasOwn(props, "outfit"), false, "draw-direct Schema 不再有 outfit");
        assert.equal(Object.hasOwn(props, "variant"), false, "draw-direct Schema 不再有 variant");
        for (const k of ["character", "clothes", "shoes"]) assert.ok(k in props, k);
        return okToolResponse({ character: "yuuka_gym", clothes: true, shoes: true, ratio: "16:9" });
      },
      drawExec: async (_base, graph) => {
        captured = JSON.stringify(graph);
        return FAKE_PNG;
      },
    }),
    { chatKey: "c-direct-parts", command: { kind: "draw-direct", header: "优香 穿体操服 要鞋 16:9", pos: "1girl, solo, standing" } },
  );
  assert.match(res.media ?? "", /^gen\/.+\.png$/);
  const graph = JSON.parse(captured) as Record<string, { inputs?: { text?: string } }>;
  const positives = Object.values(graph).flatMap((n) => (typeof n?.inputs?.text === "string" && n.inputs.text.includes("1girl, solo, standing") ? [n.inputs.text] : []));
  assert.ok(positives.length > 0, "pos 应进入正向");
  for (const p of positives) {
    assert.match(p, /blue track jacket, partially unzipped/, "clothes: true 应注入体操服的衣服段");
    assert.match(p, /blue sneakers/, "shoes: true 应注入体操服的鞋段");
    assert.doesNotMatch(p, /black ankle boots|hooded jacket/, "不得混入默认服装与默认鞋");
    assert.match(p, /1girl, solo, standing, black halo, mechanical halo/, "主人写的 pos 在前，角色触发词紧随其后（重复的 1girl 去重）");
  }
});

test("runLocalDrawDirectCommand：单飞 busy、与 /draw 共用同一 inFlightChats、报错回执不透上游原文", async () => {
  const inFlight = new Set<string>();
  let releaseExec!: () => void;
  const gate = new Promise<void>((r) => { releaseExec = r; });
  const p1 = runLocalDrawDirectCommand(
    directDeps({ inFlightChats: inFlight, drawExec: async () => { await gate; return FAKE_PNG; } }),
    { chatKey: "qq:private:1", command: { kind: "draw-direct", header: "", pos: "1girl" } },
  );
  await new Promise((r) => setTimeout(r, 20));
  // 同 chatKey 的 /draw-direct 重入 → busy
  const reenter = await runLocalDrawDirectCommand(
    directDeps({ inFlightChats: inFlight }),
    { chatKey: "qq:private:1", command: { kind: "draw-direct", header: "", pos: "1girl" } },
  );
  assert.equal(reenter.text, PROMPTS.messages["cmd_draw_busy"]);
  // 同 chatKey 的 /draw 也被同一把锁挡住 → busy
  const viaDraw = await runLocalDrawCommand(
    { ...directDeps({ inFlightChats: inFlight }), store: new LocalDrawSessionStore() },
    { chatKey: "qq:private:1", command: { kind: "draw", text: "银发少女" } },
  );
  assert.equal(viaDraw.text, PROMPTS.messages["cmd_draw_busy"]);
  releaseExec();
  assert.match((await p1).media ?? "", /^gen\/.+\.png$/);

  const rUnreach = await runLocalDrawDirectCommand(
    directDeps({ fetchImpl: async () => { throw new TypeError("SECRET_TOKEN_XYZ http://evil.example/leak"); } }),
    { chatKey: "c-err", command: { kind: "draw-direct", header: "claude", pos: "1girl" } },
  );
  assert.equal(rUnreach.text, PROMPTS.messages["cmd_draw_llm_unreachable"]);
  assert.doesNotMatch(rUnreach.text ?? "", /SECRET_TOKEN_XYZ|evil\.example/);

  const rComfyErr = await runLocalDrawDirectCommand(
    directDeps({ drawExec: async () => { throw new Error("INTERNAL_COMFY_STACK_LEAK"); } }),
    { chatKey: "c-err2", command: { kind: "draw-direct", header: "", pos: "1girl" } },
  );
  assert.equal(rComfyErr.text, PROMPTS.messages["cmd_draw_comfy_failed"]);
  assert.doesNotMatch(rComfyErr.text ?? "", /INTERNAL_COMFY_STACK_LEAK/);
});

test("接线守卫：/draw-direct 仅在 isMaster 闸之后解析，命中后剔除 recent，且共用 /draw 的热开关 / bypass / 发图链路", () => {
  const src = readFileSync(join(ROOT, "src/commands/index.ts"), "utf8");
  const masterIdx = src.indexOf("if (!isMaster) return null;");
  const parseIdx = src.indexOf("parseDrawDirectCommand(msg.text)");
  const scrubIdx = src.indexOf("scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq)", parseIdx);
  const runIdx = src.indexOf("runLocalDrawDirectCommand", parseIdx);
  assert.ok(parseIdx > masterIdx && masterIdx > 0, "/draw-direct 必须在 isMaster 闸之后解析（非主人静默忽略）");
  assert.ok(scrubIdx > parseIdx && scrubIdx < runIdx, "命中 /draw-direct 后必须先 scrubRecentMessage 再执行");
  assert.equal(src.includes("drawCommandAllowed(", parseIdx), false, "/draw-direct 不得走 DRAW_GROUPS 白名单放行");
  const block = src.slice(parseIdx, src.indexOf("if (isMetaCmd)", parseIdx));
  assert.match(block, /"cmd-draw-direct"/);
  // 热开关 / 端点 / 起笔与阶段回执 / 中止信号走统一装配（drawDepsOf），/draw 与 /draw-direct 同一份
  const shared = src.slice(src.indexOf("function drawDepsOf("), src.indexOf("async function sendDrawResult("));
  assert.match(shared, /drawEnabled: deps\.drawEnabled/);
  assert.match(shared, /signal: deps\.drawRemoteAbort\(\)\.signal/);
  assert.match(shared, /onWorking: /);
  assert.match(shared, /onStage: /);
  assert.match(shared, /-work:\$\{cmdKey\}/);
  assert.match(shared, /-stage:\$\{cmdKey\}:\$\{stage\}/);
  // bypass 映射（pos / neg）在 toLocalDrawBypass，两条命令共用
  assert.match(src.slice(src.indexOf("function toLocalDrawBypass("), src.indexOf("function drawDepsOf(")), /bypass\.neg/);
  // 发图链路（纯图不引用 / 文字强引用 / 停机中止）在 sendDrawResult，两条命令共用
  const send = src.slice(src.indexOf("async function sendDrawResult("), src.indexOf("export function createCommandHandler("));
  assert.match(send, /media: drawResult\.media/);
  assert.match(send, /quoteForce: true/);
  assert.match(send, /"\[draw\]"/);
  assert.match(send, /"\[draw-aborted\]"/);
  // inbound.ts 注入热开关：/draw 与 /draw-direct 共用 fish.config.json 的 drawEnabled / drawBackend 与停机中止控制器
  const inboundSrc = readFileSync(join(ROOT, "src/inbound/pipeline.ts"), "utf8");
  const runtimeSrc = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  assert.match(inboundSrc, /drawEnabled: \(\) => fishConfig\(\)\.config\.drawEnabled !== false/);
  assert.match(inboundSrc, /drawBackend: \(\) => fishConfig\(\)\.config\.drawBackend/);
  assert.match(inboundSrc, /drawRemoteAbort: \(\) => drawRemoteAbort/);
  assert.equal(inboundSrc.includes("parseDrawDirectCommand("), false, "/draw-direct 解析不得回流 inbound.ts");
  assert.equal(runtimeSrc.includes("parseDrawDirectCommand("), false, "/draw-direct 解析不得回流 runtime.ts");
});

test("isDrawCommandText / extractDrawImageRefs / parseDrawCommand：[图片 ...] 占位符前缀只放行 /draw（严格排除 /draw-direct）；refs 只收 inbound/*（占位符 + 引用图），手打 gen/ 与 ../ 被丢弃", () => {
  // 入口闸：剥掉占位符后判定 /draw，/draw-direct 不剥、不放行
  assert.equal(isDrawCommandText("/draw 银发"), true);
  assert.equal(isDrawCommandText("/draw"), true);
  assert.equal(isDrawCommandText("[图片 inbound/1700000000000-abc123.png] /draw 银发"), true);
  assert.equal(isDrawCommandText("[图片 inbound/a.png][图片 inbound/b.jpg] /draw　银发"), true);
  assert.equal(isDrawCommandText("[图片 inbound/a.png]/draw"), true);
  assert.equal(isDrawCommandText("[图片 inbound/a.png] /draw-direct pos: 1girl"), false, "/draw-direct 保持 ^ 锚定，绝不剥占位符");
  assert.equal(isDrawCommandText("/draw-direct pos: 1girl"), false);
  assert.equal(isDrawCommandText("[图片 inbound/a.png] /drawing 银发"), false);
  assert.equal(isDrawCommandText("普通消息 /draw 银发"), false);
  assert.equal(isDrawCommandText("[图片 inbound/a.png] 普通消息 /draw 银发"), false);
  assert.equal(isDrawCommandText(""), false);

  // parseDrawCommand 与入口闸同口径
  assert.deepEqual(parseDrawCommand("[图片 inbound/a.png] /draw 银发"), { kind: "draw", text: "银发" });
  assert.deepEqual(parseDrawCommand("/draw [图片 inbound/a.png] 银发  少女"), { kind: "draw", text: "银发 少女" }, "正文里的占位符一并剥掉并收敛空白");
  assert.deepEqual(parseDrawCommand("[图片 inbound/a.png] /draw reset"), { kind: "reset" });
  assert.equal(parseDrawCommand("[图片 inbound/a.png] /draw-direct pos: 1girl"), null);
  assert.equal(parseDrawCommand("普通消息 /draw 银发"), null);

  // refs：严格 IMAGE_REF_PATTERN 只认 inbound/*，再叠加引用图；gen/、../、目录穿越、非图片后缀一律不收
  assert.deepEqual(
    extractDrawImageRefs("[图片 inbound/a.png] /draw 照这张画[图片 inbound/b.jpg]", []),
    ["inbound/a.png", "inbound/b.jpg"],
  );
  assert.deepEqual(
    extractDrawImageRefs("/draw 改一下", ["inbound/q1.png", "inbound/q2.jpg", "inbound/q1.png"]),
    ["inbound/q1.png", "inbound/q2.jpg"],
  );
  assert.deepEqual(
    extractDrawImageRefs("[图片 inbound/a.png] /draw x", ["inbound/q1.png", "inbound/a.png"]),
    ["inbound/a.png", "inbound/q1.png"],
    "先占位符后引用图，去重",
  );
  assert.deepEqual(extractDrawImageRefs("[图片 gen/1700000000000-abcd.png] /draw 画", []), [], "手打 gen/ 不收");
  assert.deepEqual(extractDrawImageRefs("[图片 ../etc/passwd] /draw 画", []), []);
  assert.deepEqual(extractDrawImageRefs("/draw [图片 inbound/../../etc/passwd]", []), [], "inbound/ 下的目录穿越也不收");
  assert.deepEqual(extractDrawImageRefs("/draw [图片 inbound/a.txt]", []), [], "占位符不收非图片后缀");
  assert.deepEqual(extractDrawImageRefs("/draw 画", ["gen/x.png", "../etc/passwd", "inbound/..", "", "/etc/passwd"]), []);
  assert.deepEqual(extractDrawImageRefs("/draw 画", undefined), []);
});

test("runLocalDrawCommand：出图成功把 genRef 写进会话历史，同会话下一轮 /draw 暴露 look 并能看上一张（仅 loopback）；/draw reset 清空后不再挂 look", async () => {
  const store = new LocalDrawSessionStore();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-ldraw-look-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const prompts = { ...loadPrompts(join(ROOT, "prompt")), messages: toolMessages("look", "draw") };
  assert.ok(prompts.drawLlmLookToolSchema, "agents/local-draw/look-tool.json 必须已被 loadPrompts 可选加载");

  const bodies: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }> = [];
  const completionsSeen: Array<(typeof bodies)[number]> = [];
  let completions = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:8895\//);
    const body = JSON.parse(String(init?.body)) as (typeof bodies)[number];
    bodies.push(body);
    if (body.tools !== undefined) completionsSeen.push(body);
    if (body.tools === undefined) {
      // 视觉请求：确认只带了 gen/ 出图的 base64
      const parts = body.messages.at(-1)!.content as Array<{ type: string; image_url?: { url: string } }>;
      assert.equal(parts[1]!.type, "image_url");
      assert.match(parts[1]!.image_url!.url, /^data:image\/png;base64,/);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "银发少女，站姿" } }] }), { status: 200 });
    }
    completions += 1;
    if (completions === 1) return okToolResponse({ prompt: "1girl, solo, silver hair" });
    if (completions === 2) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "look_1", type: "function", function: { name: "look", arguments: JSON.stringify({ ref: store.snapshot("qq:private:1").turns.at(-1)!.genRef }) } }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return okToolResponse({ prompt: "1girl, solo, silver hair, twintails" });
  };
  const deps = {
    mediaRoot,
    prompts,
    store,
    inFlightChats: new Set<string>(),
    drawEnabled: () => true,
    comfyUrl: "http://127.0.0.1:18190",
    localDrawLlmUrl: "http://127.0.0.1:8895",
    fetchImpl,
    drawExec: async () => FAKE_PNG,
  };

  // 第 1 轮：出图 → 历史 turn 带 genRef
  const r1 = await runLocalDrawCommand(deps, { chatKey: "qq:private:1", command: { kind: "draw", text: "银发少女" } });
  assert.match(r1.media ?? "", /^gen\/.+\.png$/);
  const turn1 = store.snapshot("qq:private:1").turns;
  assert.equal(turn1.length, 1);
  assert.equal(turn1[0]!.genRef, r1.media, "成功出图必须把 genRef 写进会话历史");
  assert.equal(turn1[0]!.user, "银发少女");
  assert.deepEqual((completionsSeen[0]!.tools ?? []).map((t) => t.function.name), ["draw"], "首轮没有可看图片时不挂 look");
  assert.doesNotMatch(String(completionsSeen[0]!.messages.at(-1)!.content), /【可看图片】/);

  // 第 2 轮：历史 genRef 暴露 look，本地模型先 look 再 draw；本轮附图（inbound/）也一并列出
  const chatRoot1 = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:private:1")!;
  mkdirSync(join(chatRoot1, "inbound"), { recursive: true });
  writeFileSync(join(chatRoot1, "inbound", "1700000000000-abc123.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
  const r2 = await runLocalDrawCommand(deps, {
    chatKey: "qq:private:1",
    command: { kind: "draw", text: "换成双马尾" },
    imageRefs: ["inbound/1700000000000-abc123.jpg"],
  });
  assert.match(r2.media ?? "", /^gen\//);
  assert.deepEqual((completionsSeen[1]!.tools ?? []).map((t) => t.function.name), ["draw", "look"]);
  const userTurn = String(completionsSeen[1]!.messages.at(-1)!.content);
  assert.match(userTurn, /换成双马尾\n\n【可看图片】\n/);
  assert.match(userTurn, /本轮附图 \/ 引用图：inbound\/1700000000000-abc123\.jpg/);
  assert.ok(userTurn.includes(`本会话历史出图：${r1.media}（最近一张）`), "历史出图组列出 genRef 且标最近一张");
  const toolMsg = completionsSeen[2]!.messages.at(-1) as { role: string; content: string };
  assert.equal(toolMsg.role, "tool");
  assert.match(toolMsg.content, /银发少女，站姿/);
  assert.match(toolMsg.content, /ref: gen\//, "gen/ PNG 无条件附本地元数据");
  assert.equal(store.snapshot("qq:private:1").turns.length, 2);
  assert.equal(store.snapshot("qq:private:1").turns[1]!.genRef, r2.media);

  // /draw reset 清空（含 genRef）→ 下一轮不再挂 look
  const rReset = await runLocalDrawCommand(deps, { chatKey: "qq:private:1", command: { kind: "reset" } });
  assert.equal(rReset.text, prompts.messages["cmd_draw_reset"]);
  assert.equal(store.snapshot("qq:private:1").turns.length, 0);
  await runLocalDrawCommand(deps, { chatKey: "qq:private:1", command: { kind: "draw", text: "重画" } });
  assert.deepEqual((completionsSeen.at(-1)!.tools ?? []).map((t) => t.function.name), ["draw"]);
  assert.doesNotMatch(String(completionsSeen.at(-1)!.messages.at(-1)!.content), /【可看图片】/);
});
