/**
 * 云端专职画图规划器（models.drawer，锁定 anima3.8b-wan 双轨管线）：
 *  - toolCall / 纯文本 JSON 两条提取路径
 *  - pi-ai stopReason 分流：error / aborted 立即抛、不自纠
 *  - 双轨校验：layout_prompt（必填 ≤2000，允许中文）+ prompt（必填 ≤2000，纯英文硬闸）
 *  - 始终锁定 anima3.8b-wan 并剥离旧多模/LoRA 键
 *  - ref 归一化与白名单硬绑定（explicitRef 强覆写；无 explicitRef 时只放行本会话历史 genRef）
 *  - 自纠保留原样 AssistantMessage + toolResult(isError)；reset 不提前清 store
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import type { Models } from "@earendil-works/pi-ai";
import { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import {
  CloudDrawerError,
  MAIN_DRAW_BACKEND_ID,
  MAIN_DRAW_MODEL_KEY,
  normalizeRefInput,
  planCloudDraw,
} from "../src/tools/draw/cloud-drawer.ts";
import { anima38bBackend } from "../src/tools/draw/backends/anima3.8b/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DRAW_MESSAGES = JSON.parse(readFileSync(join(ROOT, "src/tools/draw/messages.json"), "utf8")) as Record<string, string>;
const BASE_PROMPTS = loadPrompts(join(ROOT, "prompt"));
const PROMPTS = { ...BASE_PROMPTS, messages: { ...BASE_PROMPTS.messages, ...DRAW_MESSAGES } };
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

const VALID_DUAL = {
  layout_prompt: "A black-haired girl stands centered under cherry blossoms, smiling toward the viewer.",
  prompt: "1girl, solo, black hair, smile. Soft afternoon sunlight filters through pink petals.",
};

test("normalizeRefInput：trim 并去首尾方括号，空值归一为 undefined", () => {
  assert.equal(normalizeRefInput(" [inbound/a.png] "), "inbound/a.png");
  assert.equal(normalizeRefInput("  "), undefined);
  assert.equal(normalizeRefInput(undefined), undefined);
});

test("标准 toolCall 路径：锁定 anima3.8b-wan，系统提示无旧目录占位符且保留双轨描述", async () => {
  assert.equal(MAIN_DRAW_BACKEND_ID, "anima3.8b-wan");
  assert.equal(MAIN_DRAW_MODEL_KEY, "Wan + DeltaMix 3.8B V8");

  const { models, calls } = makeModels([toolCall(VALID_DUAL)]);
  const store = new LocalDrawSessionStore();
  const plan = await planCloudDraw(baseInput(models, store));
  assert.equal(plan.resolved.backend.id, "anima3.8b-wan");
  assert.equal(plan.resolved.mode, "single");
  assert.equal(plan.resolved.layoutPrompt, VALID_DUAL.layout_prompt);
  assert.equal(plan.resolved.positive, VALID_DUAL.prompt);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools?.length, 1);
  assert.equal((calls[0].tools[0] as { name: string }).name, "draw");
  assert.doesNotMatch(String(calls[0].systemPrompt), /\{\{(?:models|characters|styles)\}\}/);
  assert.match(String(calls[0].systemPrompt), /layout_prompt/);
  assert.equal((calls[0].messages as unknown[]).length, 1, "无历史时只有当轮 user 消息");
});

test("纯文本 JSON 容错：忽略 thinking 块，从 ```json 围栏提取", async () => {
  const { models } = makeModels([
    assistant([{ type: "thinking", thinking: "让我想想" }, { type: "text", text: "```json\n" + JSON.stringify(VALID_DUAL) + "\n```" }], "stop"),
  ]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "anima3.8b-wan");
  assert.equal(plan.argsJson, JSON.stringify(plan.args));
});

test("stopReason 分流：error / aborted 立即抛且不自纠（只调 1 次）", async () => {
  const store = new LocalDrawSessionStore();
  const errored = makeModels([assistant([], "error"), toolCall(VALID_DUAL)]);
  await assert.rejects(
    planCloudDraw(baseInput(errored.models, store)),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "upstream" && !/secret upstream body/.test(err.message),
  );
  assert.equal(errored.calls.length, 1, "error 不得自纠");

  const aborted = makeModels([assistant([], "aborted"), toolCall(VALID_DUAL)]);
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
  const cancelled = makeModels([toolCall(VALID_DUAL)]);
  await assert.rejects(
    planCloudDraw(baseInput(cancelled.models, store, { signal: controller.signal })),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "aborted",
  );
});

test("streamSimple 以 maxTokens=8192 调用；stopReason=length 截断直接抛 invalid_args 不二次调用", async () => {
  const { models, calls } = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(calls[0].options?.maxTokens, 8192);

  const truncated = makeModels([stopAs("length"), toolCall(VALID_DUAL)]);
  await assert.rejects(
    planCloudDraw(baseInput(truncated.models, new LocalDrawSessionStore())),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args" && /truncated/.test(err.message),
  );
  assert.equal(truncated.calls.length, 1, "截断不得用原样长消息再跑一次");
});

test("explicitRef：user 消息标注双轨改图模式（含不要传 characters）；写入历史的 argsJson 剥掉 ref", async () => {
  const { models, calls } = makeModels([toolCall({ ...VALID_DUAL, ref: "inbound/a.png", ratio: "1:1" })]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { explicitRef: "inbound/a.png" }));
  const user = JSON.stringify(calls[0].messages[0]);
  assert.match(user, /参考图/);
  assert.match(user, /改图/);
  assert.match(user, /不要传 characters/);
  assert.match(user, /layout_prompt/);
  assert.match(user, /忽略 ratio|ratio/);
  assert.equal(plan.args.ref, "inbound/a.png", "提交参数保留 ref");
  assert.equal(Object.hasOwn(JSON.parse(plan.argsJson), "ref"), false, "argsJson 不带 ref");
  assert.equal(JSON.parse(plan.argsJson).layout_prompt, VALID_DUAL.layout_prompt);

  const plain = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(plain.models, new LocalDrawSessionStore()));
  assert.doesNotMatch(JSON.stringify(plain.calls[0].messages[0]), /参考图/);
});

test("toolCall.argumentsError 非空视为非法，走一次自纠", async () => {
  const { models, calls } = makeModels([toolCall({}, { argumentsError: "not json" }), toolCall(VALID_DUAL)]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "anima3.8b-wan");
  assert.equal(calls.length, 2);
});

test("ref 白名单：explicitRef 强覆写；无 explicitRef 时编造路径被拒、本会话历史 genRef 放行", async () => {
  const missing = makeModels([toolCall({ ...VALID_DUAL })]);
  const plan = await planCloudDraw(baseInput(missing.models, new LocalDrawSessionStore(), { explicitRef: "[inbound/a.png]" }));
  assert.equal(plan.args.ref, "inbound/a.png");
  assert.equal(plan.resolved.mode, "ref");

  const tampered = makeModels([toolCall({ ...VALID_DUAL, ref: "gen/evil.png" })]);
  const plan2 = await planCloudDraw(baseInput(tampered.models, new LocalDrawSessionStore(), { explicitRef: "inbound/a.png" }));
  assert.equal(plan2.args.ref, "inbound/a.png");
  assert.equal(tampered.calls.length, 1);

  const forged = makeModels([toolCall({ ...VALID_DUAL, ref: "inbound/secret.png" }), toolCall(VALID_DUAL)]);
  const plan3 = await planCloudDraw(baseInput(forged.models, new LocalDrawSessionStore()));
  assert.equal(plan3.args.ref, undefined);
  assert.equal(forged.calls.length, 2);
  const retry = forged.calls[1].messages as Array<{ role: string; isError?: boolean; content: unknown }>;
  assert.equal(retry[2].role, "toolResult");
  assert.equal(retry[2].isError, true);

  const store = new LocalDrawSessionStore();
  const snap = store.snapshot("qq:group:1");
  store.append("qq:group:1", { user: "画一张", argsJson: "{}", at: Date.now(), genRef: "gen/prev.png" }, snap.generation);
  const historic = makeModels([toolCall({ ...VALID_DUAL, ref: "gen/prev.png" })]);
  const plan4 = await planCloudDraw(baseInput(historic.models, store));
  assert.equal(plan4.args.ref, "gen/prev.png");
  assert.equal(historic.calls.length, 1);
  const historyMessages = historic.calls[0].messages as Array<{ role: string; content: unknown }>;
  assert.equal(historyMessages.length, 1);
  assert.match(JSON.stringify(historyMessages[0].content), /gen\/prev\.png/);
});

test("双轨校验与 Review Focus 2：2000 字放行、旧键剥离锁定 anima3.8b-wan、缺 layout_prompt 自纠、layout_prompt 允许中文", async () => {
  // 1. 1500 字 prompt + 1500 字 layout_prompt 通过（<= 2000）
  const longLayout = "A girl stands in a sunlit courtyard. " + "Warm sunlight and soft shadows. ".repeat(40);
  const longPrompt = "1girl, solo, sunlight. " + "Detailed anime rendering with soft rim light. ".repeat(30);
  assert.ok(longLayout.length > 1000 && longLayout.length <= 2000);
  assert.ok(longPrompt.length > 1000 && longPrompt.length <= 2000);
  const longRes = await planCloudDraw(baseInput(makeModels([toolCall({ layout_prompt: longLayout, prompt: longPrompt })]).models, new LocalDrawSessionStore()));
  assert.equal(longRes.resolved.backend.id, "anima3.8b-wan");
  assert.equal(longRes.resolved.layoutPrompt, longLayout.trim());

  // 2. >2000 字拒绝并自纠
  const over2000 = await planCloudDraw(baseInput(makeModels([
    toolCall({ layout_prompt: "a", prompt: "a ".repeat(1050) }),
    toolCall(VALID_DUAL),
  ]).models, new LocalDrawSessionStore()));
  assert.equal(over2000.args.prompt, VALID_DUAL.prompt);

  // 3. 旧键（model/style/layout）剥离，且即使传入 drawBackend: () => "krea2" 也强锁定 anima3.8b-wan（character 已是合法键，见无卡 LoRA 兜底专项测试）
  const legacyPlan = await planCloudDraw(baseInput(
    makeModels([
      toolCall({
        ...VALID_DUAL,
        model: "Krea 2 Anime-tuned",
        style: "hsr",
        layout: "left_right",
        nonsense: 1,
      }),
    ]).models,
    new LocalDrawSessionStore(),
    { drawBackend: () => "krea2" },
  ));
  assert.equal(legacyPlan.resolved.backend.id, "anima3.8b-wan");
  for (const oldKey of ["model", "style", "layout", "nonsense"]) {
    assert.equal(Object.hasOwn(legacyPlan.args, oldKey), false, `旧键 ${oldKey} 必须剥离`);
  }

  // 4. 缺 layout_prompt 触发自纠（使用 draw_layout_prompt 文案），两次仍缺抛 invalid_args
  const missingLayout = makeModels([toolCall({ prompt: VALID_DUAL.prompt }), toolCall(VALID_DUAL)]);
  const fixedLayout = await planCloudDraw(baseInput(missingLayout.models, new LocalDrawSessionStore()));
  assert.equal(missingLayout.calls.length, 2);
  assert.equal(fixedLayout.resolved.layoutPrompt, VALID_DUAL.layout_prompt);
  const retryMsg = missingLayout.calls[1].messages[2] as { role: string; isError?: boolean; content: Array<{ text: string }> };
  assert.equal(retryMsg.role, "toolResult");
  assert.equal(retryMsg.isError, true);
  assert.ok(retryMsg.content[0].text.includes("layout_prompt"));

  const twiceMissing = makeModels([toolCall({ prompt: VALID_DUAL.prompt }), toolCall({ prompt: VALID_DUAL.prompt })]);
  await assert.rejects(
    planCloudDraw(baseInput(twiceMissing.models, new LocalDrawSessionStore())),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args",
  );
  assert.equal(twiceMissing.calls.length, 2);

  // 5. layout_prompt 允许中文，prompt 保持纯英文硬闸
  const zhLayout = await planCloudDraw(baseInput(
    makeModels([toolCall({ layout_prompt: "黑发少女站在樱花树下，微笑看镜头", prompt: VALID_DUAL.prompt })]).models,
    new LocalDrawSessionStore(),
  ));
  assert.equal(zhLayout.resolved.layoutPrompt, "黑发少女站在樱花树下，微笑看镜头");

  const zhPrompt = makeModels([toolCall({ layout_prompt: "少女在樱花树下", prompt: "一个黑发少女" }), toolCall(VALID_DUAL)]);
  const zhPromptFixed = await planCloudDraw(baseInput(zhPrompt.models, new LocalDrawSessionStore()));
  assert.equal(zhPrompt.calls.length, 2);
  assert.equal(zhPromptFixed.args.prompt, VALID_DUAL.prompt);
});

test("自纠保留原样 AssistantMessage + toolResult(isError)，两次仍非法抛 invalid_args", async () => {
  const bad = { layout_prompt: "a girl", prompt: "含中文" };
  const { models, calls } = makeModels([toolCall(bad), toolCall(VALID_DUAL)]);
  const plan = await planCloudDraw(baseInput(models, new LocalDrawSessionStore()));
  assert.equal(plan.resolved.backend.id, "anima3.8b-wan");
  assert.equal(calls.length, 2);
  const second = calls[1].messages as Array<{ role: string; toolCallId?: string; isError?: boolean; content: unknown[] }>;
  assert.equal(second.length, 3);
  assert.equal(second[1].role, "assistant");
  assert.deepEqual(second[1].content, [{ type: "toolCall", id: "tc1", name: "draw", arguments: bad }]);
  assert.equal(second[2].role, "toolResult");
  assert.equal(second[2].toolCallId, "tc1");
  assert.equal(second[2].isError, true);
  assert.match(JSON.stringify(second[2].content), /报错原因/);

  const { models: twice, calls: twiceCalls } = makeModels([toolCall(bad), toolCall(bad), toolCall(VALID_DUAL)]);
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

  const { models, calls } = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(models, store, { reset: true }));
  assert.equal((calls[0].messages as unknown[]).length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /gen\/old\.png/, "reset 时历史不得进入请求");

  const failing = makeModels([toolCall({ layout_prompt: "a", prompt: "含中文" }), toolCall({ layout_prompt: "a", prompt: "含中文" })]);
  await assert.rejects(planCloudDraw(baseInput(failing.models, store)), (err: unknown) => err instanceof CloudDrawerError);
  const after = store.snapshot("qq:group:1");
  assert.equal(after.turns.length, 1);
  assert.equal(after.turns[0].genRef, "gen/old.png");
});

test("model_missing：models 里没有 drawer 角色 → fail closed", async () => {
  const { models } = makeModels([toolCall(VALID_DUAL)]);
  await assert.rejects(
    planCloudDraw(baseInput(models, new LocalDrawSessionStore(), { modelRef: { provider: "gw", modelId: "Nobody" } })),
    (err: unknown) => err instanceof CloudDrawerError && err.code === "model_missing",
  );
});

test("drawMainBackend 热切：支持任意内置后端（anima3.8b-wan / anima3.8b / krea2），缺省保持 anima3.8b-wan", async () => {
  assert.equal(MAIN_DRAW_BACKEND_ID, "anima3.8b-wan");

  const animaPlan = await planCloudDraw(baseInput(
    makeModels([toolCall(VALID_DUAL)]).models,
    new LocalDrawSessionStore(),
    { drawMainBackend: () => "anima3.8b" },
  ));
  assert.equal(animaPlan.resolved.backend.id, "anima3.8b");
  assert.equal(animaPlan.resolved.layoutPrompt, VALID_DUAL.layout_prompt);
  assert.equal(animaPlan.resolved.positive, VALID_DUAL.prompt);

  const kreaPlan = await planCloudDraw(baseInput(
    makeModels([toolCall(VALID_DUAL)]).models,
    new LocalDrawSessionStore(),
    { drawMainBackend: () => "krea2" },
  ));
  assert.equal(kreaPlan.resolved.backend.id, "krea2");

  const wanPlan = await planCloudDraw(baseInput(
    makeModels([toolCall(VALID_DUAL)]).models,
    new LocalDrawSessionStore(),
    { drawMainBackend: () => "anima3.8b-wan" },
  ));
  assert.equal(wanPlan.resolved.backend.id, "anima3.8b-wan");

  const defaultPlan = await planCloudDraw(baseInput(
    makeModels([toolCall(VALID_DUAL)]).models,
    new LocalDrawSessionStore(),
  ));
  assert.equal(defaultPlan.resolved.backend.id, "anima3.8b-wan");
});

test("anima3.8b buildGraph 的 layoutPrompt 行为：single/fast 优先 layoutPrompt，ref 保持用 prompt", () => {
  const refInputName = `yugang-ref-${"0".repeat(36)}.png`;

  // single: layoutPrompt 含主体计数词 → 不强拼 1girl, solo,
  const singleWithLayoutCount = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "sunset sky, warm light",
    layoutPrompt: "2girls standing side by side on a rooftop",
    width: 1200,
    height: 1600,
    hd: false,
  });
  const singlePos1 = String(singleWithLayoutCount.graph["7"].inputs.text);
  assert.match(singlePos1, /2girls standing side by side on a rooftop/);
  assert.doesNotMatch(singlePos1, /1girl, solo, 2girls/);

  // single: prompt 含主体计数词而 layoutPrompt 不含 → 不强拼 1girl, solo,
  const singleWithPromptCount = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1boy, solo, jacket",
    layoutPrompt: "A young man leaning against a railing at dusk",
    width: 1200,
    height: 1600,
    hd: false,
  });
  const singlePos2 = String(singleWithPromptCount.graph["7"].inputs.text);
  assert.match(singlePos2, /A young man leaning against a railing at dusk/);
  assert.doesNotMatch(singlePos2, /1girl, solo,/);

  // single: 两者都不含主体计数词 → 补 1girl, solo,
  const singleNoCount = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "soft sunlight, cherry blossoms",
    layoutPrompt: "Smiling gently under a sakura tree",
    width: 1200,
    height: 1600,
    hd: false,
  });
  const singlePos3 = String(singleNoCount.graph["7"].inputs.text);
  assert.match(singlePos3, /1girl, solo, Smiling gently under a sakura tree/);

  // fast: 优先用 layoutPrompt
  const fastBuilt = anima38bBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "fallback prompt only",
    layoutPrompt: "layout prompt for fast mode",
    width: 1200,
    height: 1600,
    hd: false,
  });
  const fastPos = String(fastBuilt.graph["4"].inputs.text);
  assert.match(fastPos, /layout prompt for fast mode/);
  assert.doesNotMatch(fastPos, /fallback prompt only/);

  // ref: 保持用 prompt（layout_prompt 是改图指令，不覆盖 prompt）
  const refBuilt = anima38bBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "target image description for ref",
    layoutPrompt: "edit instruction should not replace ref prompt",
    width: 1200,
    height: 1600,
    hd: false,
    refInputName,
  });
  const refPos = String(refBuilt.graph["4"].inputs.text);
  assert.match(refPos, /target image description for ref/);
  assert.doesNotMatch(refPos, /edit instruction should not replace ref prompt/);
});

test("角色卡端到端规划：目录注入、characters 解析、fast 兼容、互斥/非法校验自纠与能力门控", async () => {
  const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const cardsRoot = mkdtempSync(join(tmpdir(), "yg-cd-cards-"));
  const emptyRoot = mkdtempSync(join(tmpdir(), "yg-cd-empty-"));
  try {
    mkdirSync(join(cardsRoot, "characters"), { recursive: true });
    mkdirSync(join(cardsRoot, "style-anchors"), { recursive: true });
    for (const id of ["01", "02", "03"]) writeFileSync(join(cardsRoot, "style-anchors", `${id}.jpg`), MINIMAL_JPEG);
    for (const key of ["claude", "deepseek", "qwen", "glm"]) {
      writeFileSync(join(cardsRoot, "characters", `${key}.jpg`), MINIMAL_JPEG);
    }

    // 1. 磁盘就绪 + anima3.8b-wan：注入角色卡目录，放行 characters=["claude","deepseek"]，写入历史还原 characters 键
    const okMock = makeModels([
      toolCall({
        layout_prompt: "Image 1 character on the left, Image 2 character on the right having tea.",
        prompt: "2girls, garden tea party, warm afternoon light",
        characters: ["claude", "deepseek"],
      }),
    ]);
    const okPlan = await planCloudDraw(baseInput(okMock.models, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot }));
    assert.doesNotMatch(String(okMock.calls[0].systemPrompt), /\{\{characterCards\}\}/);
    assert.match(String(okMock.calls[0].systemPrompt), /claude/);
    assert.match(String(okMock.calls[0].systemPrompt), /deepseek/);
    assert.ok(okPlan.cardBundle);
    assert.deepEqual(okPlan.cardBundle.keys, ["claude", "deepseek"]);
    assert.deepEqual(okPlan.cardBundle.cardLoras, [
      { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.45 },
      { file: "aigrilsV1.0.safetensors", weight: 0.45 },
    ]);
    assert.equal(okPlan.cardBundle.cardV8Tags.length, 2);
    assert.deepEqual(JSON.parse(okPlan.argsJson).characters, ["claude", "deepseek"]);
    assert.equal(Object.hasOwn(JSON.parse(okPlan.argsJson), "cardCharacters"), false);

    // 2. fast: true + characters 不触发 draw_fast_scope
    const fastMock = makeModels([
      toolCall({ ...VALID_DUAL, fast: true, characters: ["claude"] }),
    ]);
    const fastPlan = await planCloudDraw(baseInput(fastMock.models, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot }));
    assert.equal(fastPlan.resolved.isFast, true);
    assert.deepEqual(fastPlan.cardBundle?.keys, ["claude"]);

    // 3. 互斥与非法输入触发 1 次自纠：ref+characters、RS 对象数组、重复 key、未知 key、>3 角色
    for (const badArgs of [
      { ...VALID_DUAL, characters: ["claude"], ref: "inbound/a.png" },
      { ...VALID_DUAL, characters: [{ description: "a" }, { description: "b" }] },
      { ...VALID_DUAL, characters: ["deepseek", "deepseek"] },
      { ...VALID_DUAL, characters: ["nobody"] },
      { ...VALID_DUAL, characters: ["claude", "deepseek", "qwen", "glm"] },
    ]) {
      const retryMock = makeModels([toolCall(badArgs), toolCall(VALID_DUAL)]);
      const recovered = await planCloudDraw(baseInput(retryMock.models, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot }));
      assert.equal(retryMock.calls.length, 2, `应当触发 1 次自纠：${JSON.stringify(badArgs)}`);
      assert.equal(recovered.cardBundle, undefined);
    }

    // explicitRef：不加载/注入角色卡目录；且若模型仍传 characters，返回单向提示保留 ref 并去掉 characters
    const explicitRefNoCatalog = makeModels([toolCall({ ...VALID_DUAL, ref: "inbound/a.png" })]);
    await planCloudDraw(baseInput(
      explicitRefNoCatalog.models,
      new LocalDrawSessionStore(),
      { drawCardsRoot: cardsRoot, explicitRef: "inbound/a.png" },
    ));
    assert.match(String(explicitRefNoCatalog.calls[0].systemPrompt), /当前未配置角色卡/);
    assert.doesNotMatch(String(explicitRefNoCatalog.calls[0].systemPrompt), /`claude`/);

    const explicitConflict = makeModels([
      toolCall({ ...VALID_DUAL, characters: ["claude"] }),
      toolCall({ ...VALID_DUAL, ref: "inbound/a.png" }),
    ]);
    const recoveredRef = await planCloudDraw(baseInput(
      explicitConflict.models,
      new LocalDrawSessionStore(),
      { drawCardsRoot: cardsRoot, explicitRef: "inbound/a.png" },
    ));
    assert.equal(explicitConflict.calls.length, 2);
    assert.equal(recoveredRef.args.ref, "inbound/a.png");
    const conflictRetryMsg = explicitConflict.calls[1].messages[2] as { content: Array<{ text: string }> };
    assert.match(conflictRetryMsg.content[0].text, /请保留 ref 并去掉 characters/);
    assert.doesNotMatch(conflictRetryMsg.content[0].text, /或去掉 ref/);

    // characters: [] / null 视作省略，非空含非字符串或空白串触发自纠
    for (const omitted of [[], null]) {
      const omitMock = makeModels([toolCall({ ...VALID_DUAL, characters: omitted })]);
      const omitPlan = await planCloudDraw(baseInput(omitMock.models, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot }));
      assert.equal(omitMock.calls.length, 1);
      assert.equal(omitPlan.cardBundle, undefined);
    }
    for (const badElems of [["  "], [123]]) {
      const badElemMock = makeModels([toolCall({ ...VALID_DUAL, characters: badElems }), toolCall(VALID_DUAL)]);
      await planCloudDraw(baseInput(badElemMock.models, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot }));
      assert.equal(badElemMock.calls.length, 2);
    }

    // 4. 热切到不支持 characterCards 的后端（anima3.8b）或未部署角色卡目录：隐藏目录，纯文生图放行，传 characters 拒绝
    const animaSwitch = makeModels([toolCall(VALID_DUAL)]);
    await planCloudDraw(baseInput(
      animaSwitch.models,
      new LocalDrawSessionStore(),
      { drawCardsRoot: cardsRoot, drawMainBackend: () => "anima3.8b" },
    ));
    assert.match(String(animaSwitch.calls[0].systemPrompt), /当前未配置角色卡/);

    const animaReject = makeModels([
      toolCall({ ...VALID_DUAL, characters: ["claude"] }),
      toolCall({ ...VALID_DUAL, characters: ["claude"] }),
    ]);
    await assert.rejects(
      planCloudDraw(baseInput(
        animaReject.models,
        new LocalDrawSessionStore(),
        { drawCardsRoot: cardsRoot, drawMainBackend: () => "anima3.8b" },
      )),
      (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args",
    );

    const emptyDisk = makeModels([toolCall(VALID_DUAL)]);
    await planCloudDraw(baseInput(emptyDisk.models, new LocalDrawSessionStore(), { drawCardsRoot: emptyRoot }));
    assert.match(String(emptyDisk.calls[0].systemPrompt), /当前未配置角色卡/);

    // 5. CardAssetError（规划期间磁盘资产被删或损坏）：立即 fail-closed 退出循环，严禁进入 drawerRetry 降级出图
    let deletedOnCall = false;
    const toctouBase = makeModels([
      toolCall({ ...VALID_DUAL, characters: ["claude"] }),
      toolCall(VALID_DUAL),
    ]);
    const toctouModels = {
      getModel: toctouBase.models.getModel,
      streamSimple: (model: unknown, context: Call, options?: Record<string, unknown>) => {
        if (!deletedOnCall) {
          deletedOnCall = true;
          unlinkSync(join(cardsRoot, "characters", "claude.jpg"));
        }
        return toctouBase.models.streamSimple(model as never, context as never, options as never);
      },
    } as never;
    await assert.rejects(
      planCloudDraw(baseInput(toctouModels, new LocalDrawSessionStore(), { drawCardsRoot: cardsRoot })),
      (err: unknown) => err instanceof CloudDrawerError && err.code === "invalid_args",
    );
    assert.equal(toctouBase.calls.length, 1, "CardAssetError 绝不得进入 drawerRetry");
  } finally {
    rmSync(cardsRoot, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test("无卡角色 LoRA 兜底：按需召回只进当轮 user 消息（systemPrompt 保持静态）；character + clothes 解析出 resolved.role.lora 并落历史", async () => {
  const store = new LocalDrawSessionStore();
  // 1. 点名无卡角色（伊甸 / eden）：召回块进 user 消息，systemPrompt 不含任何召回文字
  const edenMock = makeModels([
    toolCall({ ...VALID_DUAL, prompt: "1girl, long brown hair, garden. Soft sunlight.", character: "eden", clothes: true }),
  ]);
  const edenPlan = await planCloudDraw(baseInput(edenMock.models, store, { instruction: "画一张伊甸站在花园里的竖图" }));
  const edenUser = String((edenMock.calls[0].messages as Array<{ content: string }>)[0].content);
  assert.match(edenUser, /【可用角色 LoRA 兜底（无角色卡，仅单人可用）】/);
  assert.match(edenUser, /- eden \| /);
  assert.match(edenUser, /别名：eden\//);
  assert.doesNotMatch(String(edenMock.calls[0].systemPrompt), /别名：|^- \w+ \| /m, "systemPrompt 绝不得混入动态召回条目（保护前缀缓存；静态章节文字仅引用块名）");
  assert.doesNotMatch(String(edenMock.calls[0].systemPrompt), /- eden \| /);
  assert.equal(edenPlan.args.character, "eden");
  assert.equal(edenPlan.args.clothes, true);
  assert.equal(edenPlan.args.shoes, undefined);
  assert.deepEqual(edenPlan.resolved.role?.lora, { file: "Eden_Hi3_Anima-01.safetensors", weight: 0.8 });
  assert.match(edenPlan.resolved.role?.inject ?? "", /EdenHi3/);
  assert.equal(edenPlan.resolved.backend.id, "anima3.8b-wan");
  assert.equal(edenPlan.cardBundle, undefined);
  // 历史 argsJson 保留 character / clothes / shoes（与 characters 一致），不带 cardCharacters / ref
  const historyArgs = JSON.parse(edenPlan.argsJson) as Record<string, unknown>;
  assert.equal(historyArgs.character, "eden");
  assert.equal(historyArgs.clothes, true);
  assert.equal(Object.hasOwn(historyArgs, "shoes"), false);

  // 2. 未点名任何角色：不附加任何召回文字
  const plainMock = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(plainMock.models, new LocalDrawSessionStore(), { instruction: "画一个黑发少女" }));
  const plainUser = String((plainMock.calls[0].messages as Array<{ content: string }>)[0].content);
  assert.doesNotMatch(plainUser, /可用角色 LoRA 兜底/);
  assert.equal(plainUser, "画一个黑发少女", "未命中时 user 消息零附加文字");

  // 3. 历史上下文里的 character 也可驱动召回（追加 store 历史，第二只轮指令不含角色名）
  store.append("qq:group:1", { user: "画一张伊甸站在花园里的竖图", argsJson: edenPlan.argsJson, at: Date.now() }, store.snapshot("qq:group:1").generation);
  const followMock = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(followMock.models, store, { instruction: "改成夜景" }));
  const followUser = String((followMock.calls[0].messages as Array<{ content: string }>)[0].content);
  assert.match(followUser, /【可用角色 LoRA 兜底（无角色卡，仅单人可用）】/);
  assert.match(followUser, /- eden \| /);
  assert.ok(followUser.indexOf("【可用角色 LoRA 兜底") < followUser.indexOf("【历史上下文】"), "召回块位于模式说明之后、历史之前");

  // 4. 显式 reset：无历史但仍按当轮指令召回
  const resetMock = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(resetMock.models, store, { instruction: "画一张伊甸", reset: true }));
  assert.match(String((resetMock.calls[0].messages as Array<{ content: string }>)[0].content), /- eden \| /);

  // 5. shoes: true 与 character 归一：null / 空白 character 视作省略
  const shoesMock = makeModels([toolCall({ ...VALID_DUAL, character: " eden ", shoes: true, clothes: null })]);
  const shoesPlan = await planCloudDraw(baseInput(shoesMock.models, new LocalDrawSessionStore()));
  assert.equal(shoesPlan.args.character, "eden");
  assert.equal(shoesPlan.args.shoes, true);
  assert.equal(Object.hasOwn(shoesPlan.args, "clothes"), false);

  // 6. ref 改图 + character：不强绑角色卡自纠，仍解析 role.lora（Wan 参考图打底 + V8 精修挂 LoRA）
  const refMock = makeModels([toolCall({ ...VALID_DUAL, ref: "inbound/a.png", character: "eden" })]);
  const refPlan = await planCloudDraw(baseInput(refMock.models, new LocalDrawSessionStore(), { instruction: "把参考图里的人物改成伊甸", explicitRef: "inbound/a.png" }));
  assert.deepEqual(refPlan.resolved.role?.lora, { file: "Eden_Hi3_Anima-01.safetensors", weight: 0.8 });
  assert.equal(refPlan.args.ref, "inbound/a.png");
  assert.equal(Object.hasOwn(JSON.parse(refPlan.argsJson), "ref"), false);

  // 7. 类型闸：character 非字符串 → draw_character_type 自纠；clothes 非布尔 → draw_clothes_type 自纠（prepare.ts）
  for (const [badArgs, needle] of [
    [{ ...VALID_DUAL, character: 123 }, DRAW_MESSAGES.draw_character_type],
    [{ ...VALID_DUAL, character: "eden", clothes: "yes" }, DRAW_MESSAGES.draw_clothes_type],
    [{ ...VALID_DUAL, character: "eden", shoes: 1 }, DRAW_MESSAGES.draw_shoes_type],
  ] as const) {
    const badMock = makeModels([toolCall(badArgs), toolCall(VALID_DUAL)]);
    await planCloudDraw(baseInput(badMock.models, new LocalDrawSessionStore()));
    assert.equal(badMock.calls.length, 2, `应触发 1 次自纠：${JSON.stringify(badArgs)}`);
    const retry = (badMock.calls[1].messages as Array<{ role: string; content: Array<{ text: string }> }>)[2];
    assert.equal(retry.role, "toolResult");
    assert.ok(retry.content[0].text.includes(needle), `自纠文案应含 ${needle}`);
  }

  // 8. 热切到非 Anima 家族后端（krea2）：不召回、不挂 LoRA
  const kreaMock = makeModels([toolCall(VALID_DUAL)]);
  await planCloudDraw(baseInput(kreaMock.models, new LocalDrawSessionStore(), { instruction: "画一张伊甸", drawMainBackend: () => "krea2" }));
  assert.doesNotMatch(String((kreaMock.calls[0].messages as Array<{ content: string }>)[0].content), /【可用角色 LoRA 兜底/);
});

test("已落盘角色卡的角色传 character：召回列表排除角色卡 key，并触发 draw_card_prefer_characters 自纠改走 characters", async () => {
  const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const cardsRoot = mkdtempSync(join(tmpdir(), "yg-cd-role-card-"));
  try {
    mkdirSync(join(cardsRoot, "characters"), { recursive: true });
    mkdirSync(join(cardsRoot, "style-anchors"), { recursive: true });
    for (const id of ["01", "02", "03"]) writeFileSync(join(cardsRoot, "style-anchors", `${id}.jpg`), MINIMAL_JPEG);
    for (const key of ["claude", "deepseek"]) writeFileSync(join(cardsRoot, "characters", `${key}.jpg`), MINIMAL_JPEG);

    // 1. 点名已有角色卡的克劳德：召回列表不得再列 claude（避免与 systemPrompt 角色卡目录重复）
    const claudeMock = makeModels([toolCall({ ...VALID_DUAL, characters: ["claude"] })]);
    await planCloudDraw(baseInput(claudeMock.models, new LocalDrawSessionStore(), { instruction: "画一张克劳德喝茶", drawCardsRoot: cardsRoot }));
    const claudeUser = String((claudeMock.calls[0].messages as Array<{ content: string }>)[0].content);
    assert.doesNotMatch(claudeUser, /【可用角色 LoRA 兜底/, "已落盘角色卡的角色不进无卡召回列表");
    assert.match(String(claudeMock.calls[0].systemPrompt), /`claude`/);

    // 2. 无卡的伊甸仍可召回；目录就绪时对 claude 传 character 触发自纠改走 characters
    const edenMock = makeModels([toolCall({ ...VALID_DUAL, character: "eden" })]);
    const edenPlan = await planCloudDraw(baseInput(edenMock.models, new LocalDrawSessionStore(), { instruction: "画一张伊甸", drawCardsRoot: cardsRoot }));
    assert.match(String((edenMock.calls[0].messages as Array<{ content: string }>)[0].content), /- eden \| /);
    assert.deepEqual(edenPlan.resolved.role?.lora, { file: "Eden_Hi3_Anima-01.safetensors", weight: 0.8 });

    const preferMock = makeModels([
      toolCall({ ...VALID_DUAL, character: "claude", clothes: true }),
      toolCall({ ...VALID_DUAL, characters: ["claude"] }),
    ]);
    const recovered = await planCloudDraw(baseInput(preferMock.models, new LocalDrawSessionStore(), { instruction: "画一张克劳德", drawCardsRoot: cardsRoot }));
    assert.equal(preferMock.calls.length, 2, "应触发 1 次自纠");
    const retryMsg = (preferMock.calls[1].messages as Array<{ role: string; content: Array<{ text: string }> }>)[2];
    assert.equal(retryMsg.role, "toolResult");
    assert.ok(retryMsg.content[0].text.includes(DRAW_MESSAGES.draw_card_prefer_characters.replaceAll("{{key}}", "claude")), `自纠文案：${retryMsg.content[0].text}`);
    assert.deepEqual(recovered.cardBundle?.keys, ["claude"]);
    assert.equal(recovered.args.character, undefined);
    assert.equal(recovered.resolved.role, undefined);

    // 3. 角色卡目录未就绪时（资产缺失），claude 走 character 不触发自纠，退化为无卡 LoRA 兜底
    const notReady = makeModels([toolCall({ ...VALID_DUAL, character: "claude" })]);
    const fallbackPlan = await planCloudDraw(baseInput(notReady.models, new LocalDrawSessionStore(), { instruction: "画一张克劳德", drawCardsRoot: mkdtempSync(join(tmpdir(), "yg-cd-noready-")) }));
    assert.equal(notReady.calls.length, 1);
    assert.deepEqual(fallbackPlan.resolved.role?.lora, { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.8 });

    // 4. 大小写 / 空格 key 归一后仍识别为角色卡：Claude → claude
    const casedMock = makeModels([toolCall({ ...VALID_DUAL, character: "Claude" }), toolCall({ ...VALID_DUAL, characters: ["claude"] })]);
    await planCloudDraw(baseInput(casedMock.models, new LocalDrawSessionStore(), { instruction: "画一张克劳德", drawCardsRoot: cardsRoot }));
    assert.equal(casedMock.calls.length, 2);
  } finally {
    rmSync(cardsRoot, { recursive: true, force: true });
  }
});
