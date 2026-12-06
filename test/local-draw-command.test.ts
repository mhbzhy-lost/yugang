import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { runExclusive } from "../src/tools/draw/engine.ts";
import { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import { drawCommandAllowed, parseDrawCommand, runLocalDrawCommand, scrubRecentMessageFromMaps } from "../src/app/local-draw-command.ts";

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
  assert.equal(existsSync(join(mediaRoot, res1.media!)), true);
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

test("runLocalDrawCommand：透传 bypass 与 pbypass 到最终 ComfyUI graph", async () => {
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
      bypass: { bypass: "custom_bypass_tag_xyz", pbypass: "custom_pbypass_tag_abc", nbypass: "custom_nbypass_tag_999" },
    },
  );

  assert.match(res.media ?? "", /^gen\/.+\.png$/);
  assert.match(capturedGraphJson, /custom_bypass_tag_xyz/);
  assert.match(capturedGraphJson, /custom_pbypass_tag_abc/);
  assert.match(capturedGraphJson, /custom_nbypass_tag_999/);
  const parsedGraph = JSON.parse(capturedGraphJson) as Record<string, { inputs?: { text?: string } }>;
  assert.match(parsedGraph["8"]?.inputs?.text ?? "", /custom_nbypass_tag_999/);
  assert.match(parsedGraph["26"]?.inputs?.text ?? "", /custom_nbypass_tag_999/);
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

test("runtime.ts 接线守卫：/draw 经 drawCommandAllowed 守卫（放行主人与 DRAW_GROUPS），且命中后剔除 recent/recentBySender", () => {
  const src = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  const parseIdx = src.indexOf("parseDrawCommand(msg.text)");
  const allowIdx = src.indexOf("drawCommandAllowed(msg.userId, msg.groupId, config.master, config.drawGroups)");
  const masterIdx = src.indexOf("if (!isMaster) return null;");
  assert.ok(parseIdx > 0, "runtime.ts 应解析 /draw");
  assert.ok(allowIdx > parseIdx && allowIdx < masterIdx, "/draw 应在 isMaster 闸前经 drawCommandAllowed 校验");
  assert.match(src, /scrubRecentMessage\(/, "命中 /draw 后必须调用 scrubRecentMessage 剔除 recent/recentBySender");
  assert.match(src, /bypass\.stash/, "runtime.ts 必须把 splitBypass 的 stash 映射为 LocalDrawBypass.bypass");
  assert.match(src, /bypass\.pstash/, "runtime.ts 必须把 splitBypass 的 pstash 映射为 LocalDrawBypass.pbypass");
  assert.match(src, /bypass\.nstash/, "runtime.ts 必须把 splitBypass 的 nstash 映射为 LocalDrawBypass.nbypass");
});
