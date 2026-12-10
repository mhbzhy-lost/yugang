/**
 * 云端专职画图规划器（models.drawer）：
 *  - toolCall / 纯文本 JSON 两条提取路径
 *  - pi-ai stopReason 分流：error / aborted 立即抛、不自纠
 *  - ref 归一化与白名单硬绑定（explicitRef 强覆写；无 explicitRef 时只放行本会话历史 genRef）
 *  - 自纠保留原样 AssistantMessage + toolResult(isError)
 *  - reset 不提前清 store；未知顶层键剔除；纯英文硬闸
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import type { Models } from "@earendil-works/pi-ai";
import { DRAW_MODEL_KEYS } from "../src/tools/draw/models.ts";
import { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import { CloudDrawerError, buildFullDrawCatalogVars, normalizeRefInput, planCloudDraw } from "../src/tools/draw/cloud-drawer.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = loadPrompts(join(ROOT, "prompt"));
const MODEL_REF = { provider: "gw", modelId: "Planner" };
const FAKE_MODEL = { id: "Planner", provider: "gw", api: "openai-completions" };

type Call = { systemPrompt?: string; messages: unknown[]; tools: unknown[]; options?: Record<string, unknown> };

function makeModels(replies: unknown[]): { models: Models; calls: Call[] } {
  const calls: Call[] = [];
  const models = {
    getModel: (provider: string, modelId: string) => (provider === "gw" && modelId === "Planner" ? FAKE_MODEL : undefined),
    streamSimple: (_model: unknown, context: Call, options?: Record<string, unknown>) => {
      calls.push({ ...context, options });
      const reply = replies.shift();
      return { result: async () => reply };
    },
  } as never;
  return { models, calls };
}

function stopAs(stopReason: string): Record<string, unknown> {
  return { ...assistant([]), stopReason };
}

function assistant(content: unknown[], stopReason = "toolUse"): Record<string, unknown> {
  return { role: "assistant", content, stopReason, timestamp: 1_700_000_000_000 };
}

function toolCall(args: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return assistant([{ type: "toolCall", id: "tc1", name: "draw", arguments: args, ...extra }]);
}

function baseInput(models: Models, store: LocalDrawSessionStore, extra: Record<string, unknown> = {}) {
  return {
    sessionKey: "qq:group:1",
    instruction: "画一个黑发少女",
    models,
    modelRef: MODEL_REF,
    prompts: PROMPTS,
    store,
    ...extra,
  } as never;
}

const KREA_SINGLE = { prompt: "1girl, solo, black hair, smile", model: "Krea 2 Anime-tuned" };

test("normalizeRefInput：trim 并去首尾方括号，空值归一为 undefined", () => {
  assert.equal(normalizeRefInput(" [inbound/a.png] "), "inbound/a.png");
  assert.equal(normalizeRefInput("  "), undefined);
  assert.equal(normalizeRefInput(undefined), undefined);
});

test("buildFullDrawCatalogVars：覆盖全部底模与独立皮肤条目", async () => {
  const vars = buildFullDrawCatalogVars();
  for (const key of DRAW_MODEL_KEYS) assert.ok(vars.models.includes(key), `底模目录缺 ${key}`);
  assert.match(vars.models, /Krea2/);
  assert.match(vars.models, /Anima/);
  assert.match(vars.models, /不支持双人/);
  assert.ok(vars.characters.length > 0);
  assert.ok(vars.styles.length > 0);
  // 系统提示词模板变量齐全可渲染
  assert.doesNotMatch(renderTemplate(PROMPTS.drawer, vars), /\{\{/);
  // 独立皮肤条目全量列出，无「变体:」或英文触发词
  for (const key of ["elysia", "elysia_herrscher_of_human", "elysia_summer_2026", "elysia_golden_courtyard", "eden", "eden_evening_gown", "yuuka", "yuuka_gym", "astra_yao_chandelier"]) {
    assert.match(vars.characters, new RegExp(`^- ${key} \\|`, "m"), `目录缺独立皮肤 ${key}`);
  }
  assert.doesNotMatch(vars.characters, /变体:|触发词|ElysiaHi3, /);
});

test("cloud-drawer：规划器传独立皮肤 key + clothes / shoes → 宿主机械注入，Schema 无 variant", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  mergeToolMessages(loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags }), prompts.messages);
  const { models, calls } = makeModels([
    toolCall({ prompt: "1girl, solo, sitting on a throne", model: "DeltaMix 3.8B V8", character: "elysia_herrscher_of_human", clothes: true }),
  ]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { instruction: "画爱莉的人之律者形态坐在王座上", prompts }));
  assert.match(plan.resolved.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.doesNotMatch(plan.resolved.role!.inject, /Ely_One/);
  assert.equal(calls.length, 1);
  // 不传 clothes 时只注该皮肤人物特征
  const bare = await planCloudDraw({
    ...baseInput(makeModels([toolCall({ prompt: "1girl, solo", model: "DeltaMix 3.8B V8", character: "elysia_herrscher_of_human" })]).models, new LocalDrawSessionStore(), { instruction: "画爱莉的人之律者", prompts }),
  });
  assert.match(bare.resolved.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.ok(bare.resolved.role!.inject.length < plan.resolved.role!.inject.length);

  // clothes + shoes 组合（优香默认）
  const { models: m2, calls: calls2 } = makeModels([
    toolCall({ prompt: "1girl, solo, full body", model: "DeltaMix 3.8B V8", character: "yuuka", clothes: true, shoes: true }),
  ]);
  const plan2 = await planCloudDraw(baseInput(m2, new LocalDrawSessionStore(), { instruction: "画优香穿默认服装和默认的鞋，全身", prompts }));
  assert.match(plan2.resolved.role!.inject, /^1girl, black halo, mechanical halo/);
  assert.ok(plan2.resolved.role!.inject!.endsWith("black ankle boots"), plan2.resolved.role!.inject);
  assert.equal(calls2.length, 1);
  // 工具 Schema：顶层与 characters[] 无 outfit / variant，clothes / shoes 均为干净 boolean
  const schema = (calls2[0]!.tools![0] as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  assert.equal(Object.hasOwn(schema, "outfit"), false);
  assert.equal(Object.hasOwn(schema, "variant"), false);
  assert.deepEqual(schema["clothes"]!.type, "boolean");
  assert.deepEqual(schema["shoes"]!.type, "boolean");
  const itemProps = (schema["characters"]!["items"] as { properties: Record<string, Record<string, unknown>> }).properties;
  assert.equal(Object.hasOwn(itemProps, "outfit"), false);
  assert.equal(Object.hasOwn(itemProps, "variant"), false);
  assert.deepEqual([itemProps["clothes"]!.type, itemProps["shoes"]!.type], ["boolean", "boolean"]);
});


test("标准 toolCall 路径：Krea 2 底模经 resolveDrawRequest 路由到 krea2", async () => {
  const { models, calls } = makeModels([toolCall(KREA_SINGLE)]);
  const store = new LocalDrawSessionStore();
  const plan = await planCloudDraw(baseInput(models, store));
  assert.equal(plan.resolved.backend.id, "krea2");
  assert.equal(plan.args.model, "Krea 2 Anime-tuned");
  assert.equal(plan.resolved.mode, "single");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools?.length, 1);
  assert.equal((calls[0].tools[0] as { name: string }).name, "draw");
  assert.match(String(calls[0].systemPrompt), /DeltaMix 3\.8B V8/);
  assert.equal((calls[0].messages as unknown[]).length, 1, "无历史时只有当轮 user 消息");
});

test("纯文本 JSON 容错：忽略 thinking 块，从 ```json 围栏提取", async () => {
  const { models } = makeModels([
    assistant([{ type: "thinking", thinking: "让我想想" }, { type: "text", text: "```json\n" + JSON.stringify(KREA_SINGLE) + "\n```" }], "stop"),
  ]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "krea2");
  assert.equal(plan.argsJson, JSON.stringify(plan.args));
});

test("stopReason 分流：error / aborted 立即抛且不自纠（只调 1 次）", async () => {
  const store = new LocalDrawSessionStore();
  const errored = makeModels([assistant([], "error"), toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(errored.models, store)),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "upstream" && !/secret upstream body/.test(err.message),
  );
  assert.equal(errored.calls.length, 1, "error 不得自纠");

  const aborted = makeModels([assistant([], "aborted"), toolCall(KREA_SINGLE)]);
  await assert.rejects(planCloudDraw(baseInput(aborted.models, store)), (err: unknown) => err instanceof CloudDrawerError && err.code === "aborted");
  assert.equal(aborted.calls.length, 1, "aborted 不得自纠");

  const erroredWithBody = makeModels([{ ...assistant([], "error"), errorMessage: "secret upstream body" }]);
  await assert.rejects(
    planCloudDraw(baseInput(erroredWithBody.models, store)),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "upstream" && !/secret upstream body/.test(err.message),
  );

  // 外部 signal 已取消：直接 aborted
  const controller = new AbortController();
  controller.abort();
  const cancelled = makeModels([toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(cancelled.models, store, { signal: controller.signal })),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "aborted",
  );
});

test("streamSimple 以 maxTokens=8192 调用；stopReason=length 截断直接抛 invalid_args 不二次调用", async () => {
  const { models, calls } = makeModels([toolCall(KREA_SINGLE)]);
  await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(calls[0].options?.maxTokens, 8192);

  const truncated = makeModels([stopAs("length"), toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(truncated.models, new LocalDrawSessionStore())),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args" && /truncated/.test(err.message),
  );
  assert.equal(truncated.calls.length, 1, "截断不得用原样长消息再跑一次");
});

test("explicitRef：user 消息标注改图模式；写入历史的 argsJson 剥掉 ref", async () => {
  const { models, calls } = makeModels([toolCall({ ...KREA_SINGLE, ref: "inbound/a.png", ratio: "1:1" })]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { explicitRef: "inbound/a.png" }));
  const user = JSON.stringify(calls[0].messages[0]);
  assert.match(user, /参考图/);
  assert.match(user, /改图/);
  assert.match(user, /不要传 characters|不要传 `characters`/);
  assert.match(user, /忽略 ratio|ratio/);
  assert.equal(plan.args.ref, "inbound/a.png", "提交参数保留 ref");
  assert.equal(Object.hasOwn(JSON.parse(plan.argsJson), "ref"), false, "argsJson 不带 ref");
  assert.equal(JSON.parse(plan.argsJson).model, "Krea 2 Anime-tuned");

  // 无 explicitRef：不标注改图模式；历史 genRef 被采用时 argsJson 同样剥掉 ref
  const plain = makeModels([toolCall(KREA_SINGLE)]);
  await planCloudDraw(baseInput(plain.models, new LocalDrawSessionStore()));
  assert.doesNotMatch(JSON.stringify(plain.calls[0].messages[0]), /参考图/);
});

test("toolCall.argumentsError 非空视为非法，走一次自纠", async () => {
  const { models, calls } = makeModels([toolCall({}, { argumentsError: "not json" }), toolCall(KREA_SINGLE)]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "krea2");
  assert.equal(calls.length, 2);
});

test("ref 白名单：explicitRef 强覆写；无 explicitRef 时编造路径被拒、本会话历史 genRef 放行", async () => {
  // 1. explicitRef 归一化 + drawer 漏传 ref → 强覆写为改图
  const missing = makeModels([toolCall({ ...KREA_SINGLE })]);
  const plan = await planCloudDraw(baseInput(missing.models, new LocalDrawSessionStore(), { explicitRef: "[inbound/a.png]" }));
  assert.equal(plan.args.ref, "inbound/a.png");
  assert.equal(plan.resolved.mode, "ref");

  // 2. explicitRef 下 drawer 篡改 ref → 仍被强覆写
  const tampered = makeModels([toolCall({ ...KREA_SINGLE, ref: "gen/evil.png" })]);
  const plan2 = await planCloudDraw(baseInput(tampered.models, new LocalDrawSessionStore(), { explicitRef: "inbound/a.png" }));
  assert.equal(plan2.args.ref, "inbound/a.png");
  assert.equal(tampered.calls.length, 1);

  // 3. 无 explicitRef 且编造路径 → 拒绝并自纠；第二次不带 ref 通过
  const forged = makeModels([toolCall({ ...KREA_SINGLE, ref: "inbound/secret.png" }), toolCall(KREA_SINGLE)]);
  const plan3 = await planCloudDraw(baseInput(forged.models, new LocalDrawSessionStore()));
  assert.equal(plan3.args.ref, undefined);
  assert.equal(forged.calls.length, 2);
  const retry = forged.calls[1].messages as Array<{ role: string; isError?: boolean; content: unknown }>;
  assert.equal(retry[2].role, "toolResult");
  assert.equal(retry[2].isError, true);

  // 4. 引用本会话历史 turn.genRef → 放行
  const store = new LocalDrawSessionStore();
  const snap = store.snapshot("qq:group:1");
  store.append("qq:group:1", { user: "画一张", argsJson: "{}", at: Date.now(), genRef: "gen/prev.png" }, snap.generation);
  const historic = makeModels([toolCall({ ...KREA_SINGLE, ref: "gen/prev.png" })]);
  const plan4 = await planCloudDraw(baseInput(historic.models, store));
  assert.equal(plan4.args.ref, "gen/prev.png");
  assert.equal(historic.calls.length, 1);
  // 历史以纯文本块拼入当轮 user 消息，而不是伪造 assistant 消息
  const historyMessages = historic.calls[0].messages as Array<{ role: string; content: unknown }>;
  assert.equal(historyMessages.length, 1);
  assert.match(JSON.stringify(historyMessages[0].content), /gen\/prev\.png/);
});

test("自纠保留原样 AssistantMessage + toolResult(isError)，两次仍非法抛 invalid_args", async () => {
  // Krea2 不支持双人：第一次非法 → 自纠 → 第二次修正
  const bad = { prompt: "2girls", model: "Krea 2 Anime-tuned", characters: [{ description: "a" }, { description: "b" }] };
  const { models, calls } = makeModels([toolCall(bad), toolCall(KREA_SINGLE)]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "krea2");
  assert.equal(calls.length, 2);
  const second = calls[1].messages as Array<{ role: string; toolCallId?: string; isError?: boolean; content: unknown[] }>;
  assert.equal(second.length, 3);
  assert.equal(second[1].role, "assistant");
  assert.deepEqual(second[1].content, [{ type: "toolCall", id: "tc1", name: "draw", arguments: bad }]);
  assert.equal(second[2].role, "toolResult");
  assert.equal(second[2].toolCallId, "tc1");
  assert.equal(second[2].isError, true);
  assert.match(JSON.stringify(second[2].content), /报错原因/);

  // 两次仍非法
  const { models: twice, calls: twiceCalls } = makeModels([toolCall(bad), toolCall(bad), toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(twice, new LocalDrawSessionStore())),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args",
  );
  assert.equal(twiceCalls.length, 2, "最多自纠 1 次");
});

test("reset: true 不提前清 store：本次不带历史，规划失败后原历史完好", async () => {
  const store = new LocalDrawSessionStore();
  const snap = store.snapshot("qq:group:1");
  store.append("qq:group:1", { user: "旧图", argsJson: '{"prompt":"old"}', at: Date.now(), genRef: "gen/old.png" }, snap.generation);

  const { models, calls } = makeModels([toolCall(KREA_SINGLE)]);
  await planCloudDraw(baseInput(models, store, { reset: true }));
  assert.equal((calls[0].messages as unknown[]).length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /gen\/old\.png/, "reset 时历史不得进入请求");

  const failing = makeModels([toolCall(badTwice()), toolCall(badTwice())]);
  await assert.rejects(planCloudDraw(baseInput(failing.models, store)), (err: unknown) => err instanceof CloudDrawerError);
  const after = store.snapshot("qq:group:1");
  assert.equal(after.turns.length, 1);
  assert.equal(after.turns[0].genRef, "gen/old.png");
});

function badTwice(): Record<string, unknown> {
  return { prompt: "含中文", model: "Krea 2 Anime-tuned" };
}

test("未知顶层键剔除 + 纯英文硬闸触发自纠", async () => {
  const { models, calls } = makeModels([toolCall({ ...KREA_SINGLE, nonsense: 1, seed: "x" })]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.args.model, "Krea 2 Anime-tuned");
  assert.equal(Object.hasOwn(plan.args, "nonsense"), false);
  assert.equal(Object.hasOwn(plan.args, "seed"), false);
  assert.equal(calls.length, 1);

  const chinese = makeModels([toolCall({ ...KREA_SINGLE, prompt: "一个黑发少女" }), toolCall(KREA_SINGLE)]);
  const plan2 = await planCloudDraw(baseInput(chinese.models, new LocalDrawSessionStore()));
  assert.equal(plan2.args.prompt, KREA_SINGLE.prompt);
  assert.equal(chinese.calls.length, 2);
});

test("planCloudDraw：选用 2B 底模时首轮自然语言句子触发自纠、二轮纯 Danbooru tag 通过；DeltaMix 3.8B V8 自然语言正常通过", async () => {
  const SENTENCE = "1girl, solo, sitting on throne, looking at viewer. She sits gracefully on an ornate throne, gazing at the viewer with a gentle, confident smile.";
  const PURE_TAGS = "1girl, solo, sitting on throne, looking at viewer, smile, ornate throne, indoors, sunlight, upper body";

  // 1. oneObsessionAnima_v30：首轮长句 → toolResult(isError) 自纠 → 二轮纯 tag 通过（后端 anima2b-v30）
  const bad = { prompt: SENTENCE, model: "oneObsessionAnima_v30" };
  const good = { prompt: PURE_TAGS, model: "oneObsessionAnima_v30" };
  const first = makeModels([toolCall(bad), toolCall(good)]);
  const plan = await planCloudDraw(baseInput(first.models, new LocalDrawSessionStore(), { instruction: "画一个少女坐在王座上" }));
  assert.equal(first.calls.length, 2);
  assert.equal(plan.resolved.backend.id, "anima2b-v30");
  assert.equal(plan.args.model, "oneObsessionAnima_v30");
  assert.equal(plan.args.prompt, PURE_TAGS);
  // 系统提示词的全底模目录对 2B 底模标有「纯 Danbooru tag」，别名与原能力文案原位保留
  assert.match(String(first.calls[0].systemPrompt), /oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；Anima 族、纯 Danbooru tag、不支持双人/);
  const second = first.calls[1].messages as Array<Record<string, unknown>>;
  assert.equal(second.length, 3);
  assert.equal(second[1].role, "assistant");
  assert.deepEqual((second[1].content as Array<{ arguments: unknown }>)[0].arguments, bad);
  assert.equal(second[2].role, "toolResult");
  assert.equal(second[2].toolCallId, "tc1");
  assert.equal(second[2].isError, true);
  assert.match(JSON.stringify(second[2].content), /Anima 2B models require pure comma-separated Danbooru tags only \(no natural language sentences or periods\); rewrite prompt using concise Danbooru tags/);

  // 2. Anima-Aesthetic v30e25（支持双人）：characters[].description 混入长句同样自纠，报错点明字段
  const badMulti = {
    prompt: "2girls, holding hands, wide shot, sunset",
    model: "Anima-Aesthetic v30e25",
    characters: [{ description: "white sweater, long black hair" }, { description: "black jacket. She looks at her partner." }],
  };
  const goodMulti = { ...badMulti, characters: [{ description: "white sweater, long black hair" }, { description: "black jacket, looking at partner, short hair" }] };
  const multi = makeModels([toolCall(badMulti), toolCall(goodMulti)]);
  const planMulti = await planCloudDraw(baseInput(multi.models, new LocalDrawSessionStore(), { instruction: "双人模式，两个女生牵手走在街道上" }));
  assert.equal(multi.calls.length, 2);
  assert.equal(planMulti.resolved.backend.id, "anima2b-v30e25");
  assert.equal(planMulti.resolved.mode, "multi");
  assert.deepEqual(planMulti.args.characters, goodMulti.characters);
  assert.match(JSON.stringify((multi.calls[1].messages as Array<Record<string, unknown>>)[2].content), /rewrite characters\[1\]\.description using concise Danbooru tags/);

  // 3. 两次都是长句 → invalid_args，且错误为英文引导语
  const twice = makeModels([toolCall(bad), toolCall(bad), toolCall(good)]);
  await assert.rejects(
    planCloudDraw(baseInput(twice.models, new LocalDrawSessionStore())),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args" && /Anima 2B models require pure comma-separated Danbooru tags only/.test(err.message),
  );
  assert.equal(twice.calls.length, 2, "最多自纠 1 次");

  // 4. DeltaMix 3.8B V8 / Anima-3.8B v30e25：核心 tag + 英文自然语言一次通过，零自纠
  for (const model of ["DeltaMix 3.8B V8", "Anima-3.8B v30e25"]) {
    const nl = makeModels([toolCall({ prompt: SENTENCE, model })]);
    const r = await planCloudDraw(baseInput(nl.models, new LocalDrawSessionStore()));
    assert.equal(nl.calls.length, 1, `${model} 自然语言长句不得触发自纠`);
    assert.equal(r.args.prompt, SENTENCE);
    assert.notEqual(r.resolved.backend.id, "anima2b-v30");
  }
});

test("model_missing：models 里没有 drawer 角色 → fail closed", async () => {
  const { models } = makeModels([toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { modelRef: { provider: "gw", modelId: "Nobody" } })),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "model_missing",
  );
});
