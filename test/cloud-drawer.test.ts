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

test("buildFullDrawCatalogVars：覆盖全部底模并标明族与能力", async () => {
  const vars = buildFullDrawCatalogVars();
  for (const key of DRAW_MODEL_KEYS) assert.ok(vars.models.includes(key), `底模目录缺 ${key}`);
  assert.match(vars.models, /Krea2/);
  assert.match(vars.models, /Anima/);
  assert.match(vars.models, /不支持双人/);
  assert.ok(vars.characters.length > 0);
  assert.ok(vars.styles.length > 0);
  // 系统提示词模板变量齐全可渲染
  assert.doesNotMatch(renderTemplate(PROMPTS.drawer, vars), /\{\{/);
  // 变体目录只列真实服装 / 变体段（跳过基础身份段与「鞋 / …」鞋段），不塞英文触发词；17 套全部列出
  const elysiaLine = vars.characters.split("\n").find((l) => l.startsWith("- elysia |"))!;
  for (const variant of ["Miss Pink Elf♪", "Herrscher of Human: Ego", "Summer 2026", "Golden Courtyard"]) {
    assert.ok(elysiaLine.includes(variant), `爱莉目录缺第 16/17 套：${variant}`);
  }
  assert.doesNotMatch(elysiaLine, /触发词|ElysiaHi3, /);
  assert.equal((elysiaLine.match(/、/g) ?? []).length >= 16, true);
  assert.doesNotMatch(elysiaLine, /鞋 \/ /, "爱莉词表无独立鞋段");
  const edenLine = vars.characters.split("\n").find((l) => l.startsWith("- eden |"))!;
  assert.match(edenLine, /Evening Gown/);
  // 只有一套「默认服装」的角色不列变体（clothes: true 即可），且绝不把基础身份段列为变体
  const castoriceLine = vars.characters.split("\n").find((l) => l.startsWith("- castorice |"))!;
  assert.doesNotMatch(castoriceLine, /触发词|变体:/);
  // 没有「默认服装」标题的单变体角色（凯尔希 · 思衡托皮肤）仍列出，规划器才知道默认是哪套
  const kaltsitLine = vars.characters.split("\n").find((l) => l.startsWith("- kaltsit |"))!;
  assert.match(kaltsitLine, /变体:思衡托皮肤/);
});

test("cloud-drawer：规划器传 character+variant+clothes → 宿主机械注入整套皮肤触发词（只传 variant 不穿衣）；未知 variant 自纠报错带出可用变体名", async () => {
  // 并入 draw 工具专属文案，draw_variant 等回执有真实文案
  const prompts = loadPrompts(join(ROOT, "prompt"));
  mergeToolMessages(loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags }), prompts.messages);
  const { models, calls } = makeModels([
    toolCall({ prompt: "1girl, solo, sitting on a throne", model: "DeltaMix 3.8B V9", character: "elysia", variant: "Herrscher of Human: Ego", clothes: true }),
  ]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { instruction: "画爱莉的人之律者形态坐在王座上", prompts }));
  assert.match(plan.resolved.role!.inject, /^ElysiaHi3, Ely_Fiv, /);
  assert.doesNotMatch(plan.resolved.role!.inject, /Ely_One/);
  assert.equal(calls.length, 1);
  // 只传 variant 不自动穿衣：只注人物特征
  const bare = await planCloudDraw({
    ...baseInput(makeModels([toolCall({ prompt: "1girl, solo", model: "DeltaMix 3.8B V9", character: "elysia", variant: "Herrscher of Human: Ego" })]).models, new LocalDrawSessionStore(), { instruction: "画爱莉的人之律者", prompts }),
  });
  assert.equal(bare.resolved.role!.inject, "ElysiaHi3, elysia (honkai impact), pointy elf ears");

  const { models: m2, calls: calls2 } = makeModels([
    toolCall({ prompt: "1girl, solo", model: "DeltaMix 3.8B V9", character: "eden", variant: "nope" }),
    toolCall({ prompt: "1girl, solo", model: "DeltaMix 3.8B V9", character: "eden", variant: "Golden Diva", clothes: true }),
  ]);
  const fixed = await planCloudDraw(baseInput(m2, new LocalDrawSessionStore(), { instruction: "画伊甸黄金璀耀之歌", prompts }));
  assert.match(fixed.resolved.role!.inject, /^EdenHi3, Edn_1, /);
  assert.equal(calls2.length, 2);
  const retryUser = JSON.stringify((calls2[1]!.messages as unknown[]).at(-1));
  assert.match(retryUser, /没有这个变体：nope/);
  assert.match(retryUser, /Golden Diva/);
});

test("cloud-drawer：目录只列变体名不含鞋段；规划器用 clothes / shoes 开关组合「人物 + 衣服 + 鞋」；未知 variant 报错带出可用变体名", async () => {
  // 1. 目录：碧蓝档案角色只列衣服 / 变体段，跳过「触发词 / 人物特征」基础段与「鞋 / …」独立鞋段
  const vars = buildFullDrawCatalogVars();
  const yuukaLine = vars.characters.split("\n").find((l) => l.startsWith("- yuuka |"))!;
  assert.match(yuukaLine, /变体:默认服装、体操服、睡衣、C108 泳装、偶像装、舰长服/);
  assert.doesNotMatch(yuukaLine, /鞋 \/ /, "鞋段不再进入变体清单（由 shoes: true 控制）");
  assert.doesNotMatch(yuukaLine, /触发词|1girl, black halo/);
  const hasumiLine = vars.characters.split("\n").find((l) => l.startsWith("- hasumi |"))!;
  assert.match(hasumiLine, /变体:默认服装、泳装、体操服、体操服（无外套）/);
  assert.doesNotMatch(hasumiLine, /鞋 \/ /);

  // 2. 规划器传 clothes + shoes：人物 + 默认服装 + 默认鞋 一次规划到位，不触发自纠
  const prompts = loadPrompts(join(ROOT, "prompt"));
  mergeToolMessages(loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags }), prompts.messages);
  const { models, calls } = makeModels([
    toolCall({ prompt: "1girl, solo, full body", model: "DeltaMix 3.8B V8", character: "yuuka", clothes: true, shoes: true }),
  ]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { instruction: "画优香穿默认服装和默认的鞋，全身", prompts }));
  assert.match(plan.resolved.role!.inject, /^1girl, black halo, mechanical halo/);
  assert.ok(plan.resolved.role!.inject!.endsWith("black ankle boots"), plan.resolved.role!.inject);
  assert.equal(calls.length, 1);
  // 工具 Schema：顶层与 characters[] 的 variant / clothes / shoes 均为干净标量（string / boolean / boolean），无 anyOf
  const schema = (calls[0]!.tools![0] as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  assert.equal(Object.hasOwn(schema, "outfit"), false);
  assert.deepEqual(schema["variant"]!.type, "string");
  assert.deepEqual(schema["clothes"]!.type, "boolean");
  assert.deepEqual(schema["shoes"]!.type, "boolean");
  assert.equal(Object.hasOwn(schema["clothes"]!, "anyOf"), false);
  const itemProps = (schema["characters"]!["items"] as { properties: Record<string, Record<string, unknown>> }).properties;
  assert.equal(Object.hasOwn(itemProps, "outfit"), false);
  assert.deepEqual([itemProps["variant"]!.type, itemProps["clothes"]!.type, itemProps["shoes"]!.type], ["string", "boolean", "boolean"]);

  // 3. 未知 variant：报错并带出可用变体名（不含鞋段），自纠后只传 shoes: true 也合法
  const { models: m2, calls: calls2 } = makeModels([
    toolCall({ prompt: "1girl, solo", model: "DeltaMix 3.8B V8", character: "yuuka", variant: "不存在的鞋" }),
    toolCall({ prompt: "1girl, solo, feet", model: "DeltaMix 3.8B V8", character: "yuuka", shoes: true }),
  ]);
  const fixed = await planCloudDraw(baseInput(m2, new LocalDrawSessionStore(), { instruction: "画优香穿默认的鞋", prompts }));
  assert.match(fixed.resolved.role!.inject, /^1girl, black halo, mechanical halo.*black ankle boots$/);
  assert.doesNotMatch(fixed.resolved.role!.inject, /hooded jacket/, "只要鞋时不注衣服");
  assert.equal(calls2.length, 2);
  const retryUser = JSON.stringify((calls2[1]!.messages as unknown[]).at(-1));
  assert.match(retryUser, /没有这个变体：不存在的鞋/);
  assert.match(retryUser, /可用变体：默认服装 · 体操服/);
  assert.doesNotMatch(retryUser, /鞋 \/ /, "可用变体清单不含鞋段");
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

test("model_missing：models 里没有 drawer 角色 → fail closed", async () => {
  const { models } = makeModels([toolCall(KREA_SINGLE)]);
  await assert.rejects(
    planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { modelRef: { provider: "gw", modelId: "Nobody" } })),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "model_missing",
  );
});
