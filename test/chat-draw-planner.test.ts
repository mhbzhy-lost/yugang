import test from "node:test";
import assert from "node:assert/strict";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { CHARACTERS } from "../src/tools/characters.ts";
import { resolvePersonaDrawRole } from "../src/tools/draw/persona-role.ts";
import { planLocalChatDraw } from "../src/tools/draw/local-llm.ts";

function makeToolCallResponse(args: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "draw", arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("resolvePersonaDrawRole 覆盖 7 个 LoRA 人格且未映射人格返回 undefined characterKey", () => {
  const knownKeys = new Set(CHARACTERS.map((c) => c.key));
  const expected: ReadonlyArray<readonly [string, string]> = [
    ["claude", "claude"],
    ["gemini", "gemini"],
    ["grok", "grok"],
    ["qwen", "qwen"],
    ["鲸鱼娘", "deepseek"],
    ["爱莉希雅", "elysia"],
    ["凯尔希", "kaltsit"],
  ];
  for (const [persona, key] of expected) {
    const resolved = resolvePersonaDrawRole(persona);
    assert.equal(resolved.persona, persona);
    assert.equal(resolved.characterKey, key);
    assert.ok(knownKeys.has(key), `characterKey ${key} 不在 CHARACTERS 中`);
    assert.ok(resolved.label && resolved.label.length > 0);
  }
  for (const unmapped of ["默认", "长征机", "不存在的人格", undefined]) {
    const resolved = resolvePersonaDrawRole(unmapped);
    assert.equal(resolved.characterKey, undefined);
  }
});

test("loadPrompts 正确加载 drawChatLlm 与 drawChatToolSchema", () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  assert.ok(prompts.drawChatLlm.trim().length > 0);
  assert.equal(prompts.drawChatToolSchema["name"], "draw");
});

test("planLocalChatDraw 单跳非思考调用、正确注入 scene/persona 并生成 anima3.8b chat 图", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  let calls = 0;
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return makeToolCallResponse({
      prompt: "1girl, solo, waving hand, smile, cozy room",
      description: "She smiles warmly and waves at the viewer.",
      character: "deepseek",
    });
  };

  const result = await planLocalChatDraw({
    prompt: "在房间里笑着挥手打招呼",
    scene: "private",
    persona: "鲸鱼娘",
    aspectRatio: "16:9",
    llmUrl: "http://127.0.0.1:8895",
    prompts,
    fetchImpl,
  });

  assert.equal(calls, 1);
  assert.equal(capturedUrl, "http://127.0.0.1:8895/v1/chat/completions");
  assert.deepEqual(capturedBody["chat_template_kwargs"], { enable_thinking: false });
  assert.equal(capturedBody["max_tokens"], 256);
  assert.equal(capturedBody["tool_choice"], "required");
  const messages = capturedBody["messages"] as Array<{ role: string; content: string }>;
  const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
  assert.ok(userMsg.includes("私聊"));
  assert.ok(userMsg.includes("deepseek"));

  assert.equal(result.built.outputNode, "9");
  assert.equal(result.built.deadline, 10_000);
  assert.equal(result.character, "deepseek");
  assert.equal(result.ratio, "16:9");
  assert.equal(result.built.graph["93"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(result.built.graph["72"], undefined);
});

test("planLocalChatDraw 未映射人格与幻觉 character 均安全降级为无 LoRA", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);

  // 未映射人格
  const r1 = await planLocalChatDraw({
    prompt: "笑着招手",
    scene: "group",
    persona: "默认",
    llmUrl: "http://127.0.0.1:8895",
    prompts,
    fetchImpl: async () =>
      makeToolCallResponse({
        prompt: "1girl, solo, smiling",
        description: "A cheerful girl waves at the viewer.",
      }),
  });
  assert.equal(r1.character, undefined);
  assert.equal(r1.ratio, "3:4");
  assert.equal(r1.built.graph["93"], undefined);

  // 幻觉 character
  const r2 = await planLocalChatDraw({
    prompt: "笑着招手",
    scene: "group",
    persona: "默认",
    llmUrl: "http://127.0.0.1:8895",
    prompts,
    fetchImpl: async () =>
      makeToolCallResponse({
        prompt: "1girl, solo, smiling",
        character: "nonexistent_char_xyz",
      }),
  });
  assert.equal(r2.character, undefined);
  assert.equal(r2.built.graph["93"], undefined);
});

test("planLocalChatDraw 拒绝非 loopback URL、中文 prompt 与已中止 signal", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);

  await assert.rejects(
    () =>
      planLocalChatDraw({
        prompt: "test",
        scene: "group",
        llmUrl: "http://example.com:8895",
        prompts,
        fetchImpl: async () => makeToolCallResponse({ prompt: "1girl, smile" }),
      }),
    /invalid local draw LLM endpoint/,
  );

  await assert.rejects(
    () =>
      planLocalChatDraw({
        prompt: "test",
        scene: "group",
        llmUrl: "http://127.0.0.1:8895",
        prompts,
        fetchImpl: async () => makeToolCallResponse({ prompt: "1girl, 微笑, smile" }),
      }),
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      planLocalChatDraw({
        prompt: "test",
        scene: "group",
        llmUrl: "http://127.0.0.1:8895",
        prompts,
        signal: ac.signal,
        fetchImpl: async () => makeToolCallResponse({ prompt: "1girl, smile" }),
      }),
    /abort/i,
  );
});
