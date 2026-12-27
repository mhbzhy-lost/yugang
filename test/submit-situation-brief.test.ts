/**
 * submit_situation_brief：群聊大脑的唯一产出工具（《情境简报》交棒槽）。
 *  - 合法 handoff / ignore 都写入 onSituationBrief(subId, brief) 并返回 control.terminate（C1）；
 *  - 真实 pi-durable 最小闭环：调完工具严格只发 1 次模型请求；
 *  - 不在本轮 trigger.quoteIds 内的消息 id 一律剥离（S3：按轮、不按 convId）；
 *  - 校验失败 isError 且不设 terminate，模型原地纠错。
 *
 * 闭环走真实 openFish 装配：Task 4 阶段 submit_situation_brief 由 sessionToolChangeFor 从所有会话静态剔除
 *（现已随 GROUP_ALLOWED_TOOL_NAMES 投影到群聊面），这里用 `tools: { remove: [] }` 建一个全量根会话把它挂回送模面。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { SituationBrief } from "@yugang/context";
import { openFish } from "../src/harness.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { GROUP_ALLOWED_TOOL_NAMES } from "../src/tools/catalog.ts";
import { createSubmitSituationBriefTool } from "../src/tools/submit_situation_brief/tool.ts";
import type { ToolPackageDeps, ToolManifest } from "../src/tools/types.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const NAME = "submit_situation_brief";

const QUOTE_IDS: ReadonlySet<string> = new Set(["101", "102", "103"]);

function manifestOf(): ToolManifest {
  const manifest = loadToolManifests(TOOL_ROOT, { memeTags: [] }).get(NAME);
  assert.ok(manifest, `${NAME} 四件套必须登记进 loader 扫描结果`);
  return manifest;
}

const VALID_BRIEF_ARGS = {
  action: "handoff",
  reason: "有人问机器人晚饭吃什么",
  scene: "群里在聊晚饭",
  threads: [{ topic: "晚饭", msgIds: ["101", "102"] }],
  references: [{ kind: "pronoun", msgId: "102", targetMsgIds: ["101"], note: "它指前一条里的火锅" }],
  focusMsgIds: ["102", "103"],
};

type FauxResponses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];

/** 真实 openFish + 根会话（全量工具面）：triggerOf 对任何轮都给同一 quoteIds 窗口。 */
async function runLoop(responses: FauxResponses, onSituationBrief: ToolPackageDeps["onSituationBrief"]) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-brief-"));
  faux.setResponses(responses);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot: mediaRoot,
    emit: () => {},
    react: () => {},
    master: "1",
    triggerOf: () => ({ messageId: "103", mentionsBot: true, quoteIds: QUOTE_IDS }),
    onSituationBrief,
  });
  try {
    const root = await fish.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id }, tools: { remove: [] } },
    });
    assert.ok((await root.agent(ctx)).tools.some((tool) => tool.name === NAME), "根会话送模面必须挂上 submit_situation_brief");
    const settled = await (await root.submit({ type: "input", content: "在吗" }, ctx)).wait(ctx);
    const last = (await root.context(ctx)).entries.at(-1);
    return { faux, settled, lastEntry: last };
  } finally {
    await fish.close();
  }
}

test("四件套契约：schema 顶层唯一键 parameters、字段严格对齐 SituationBrief、文案 key 合法且不与中心表重名", () => {
  const manifest = manifestOf();
  assert.equal(manifest.name, NAME);
  const schema = JSON.parse(readFileSync(join(TOOL_ROOT, NAME, "schema.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(schema), ["parameters"]);
  const params = schema.parameters as {
    type: string;
    properties: Record<string, { type?: string; enum?: string[]; items?: { properties: Record<string, { type?: string; enum?: string[] }> } }>;
    required: string[];
  };
  assert.equal(params.type, "object");
  assert.deepEqual(Object.keys(params.properties).sort(), ["action", "focusMsgIds", "reason", "references", "scene", "threads"]);
  assert.deepEqual([...params.properties.action.enum!].sort(), ["handoff", "ignore"]);
  assert.deepEqual([...params.required].sort(), ["action", "reason"]);
  const refKind = params.properties.references?.items?.properties.kind;
  assert.equal(refKind?.type, "string");
  assert.deepEqual([...(refKind?.enum ?? [])].sort(), ["ellipsis", "pronoun", "reply"]);
  const keys = Object.keys(manifest.messages);
  assert.ok(keys.length > 0);
  const center = loadPrompts(PROMPTS).messages;
  for (const key of keys) {
    assert.match(key, /^[a-z][a-z0-9_]*$/);
    assert.equal(center[key], undefined, `文案 key ${key} 不得与中心表重名`);
  }
  assert.equal(skipsSeenLinkHarvest(NAME), true, "简报文本不得洗白外链");
  assert.ok(GROUP_ALLOWED_TOOL_NAMES.has(NAME), "Task 6 后只投影到群聊主鱼面");
});

test("合法 handoff：写入 onSituationBrief(subId, brief)、伪造 id 剥离、control.terminate", async () => {
  const seen: { subId: unknown; brief: SituationBrief }[] = [];
  const args = { ...VALID_BRIEF_ARGS, threads: [{ topic: "晚饭", msgIds: ["101", "102", "999"] }], focusMsgIds: ["103", "999"] };
  const { faux, lastEntry } = await runLoop(
    [fauxAssistantMessage([fauxToolCall(NAME, args)], { stopReason: "toolUse" }), fauxAssistantMessage("不该被请求")],
    (subId, brief) => seen.push({ subId, brief }),
  );
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0]!.subId, undefined, "subId 取 LiveDoc run.inputs[0]");
  assert.deepEqual(seen[0]!.brief, {
    action: "handoff",
    reason: VALID_BRIEF_ARGS.reason,
    scene: VALID_BRIEF_ARGS.scene,
    threads: [{ topic: "晚饭", msgIds: ["101", "102"] }],
    references: VALID_BRIEF_ARGS.references,
    focusMsgIds: ["103"],
  });
  assert.equal(faux.state.callCount, 1, "handoff 终止本轮：严格 1 次模型请求");
  assert.equal(lastEntry?.kind, "pi.tool-result", "最后一次模型请求之后只剩工具结果，没有第二次 assistant 调用");
});

test("合法 ignore：同样写入交棒槽并终止本轮；伪造 msgId 的引用整条剥离", async () => {
  const seen: SituationBrief[] = [];
  const args = { action: "ignore", reason: "刷屏", references: [{ kind: "pronoun", msgId: "777", targetMsgIds: ["101"] }] };
  const { faux, lastEntry } = await runLoop(
    [fauxAssistantMessage([fauxToolCall(NAME, args)], { stopReason: "toolUse" }), fauxAssistantMessage("不该被请求")],
    (_subId: unknown, brief: SituationBrief) => seen.push(brief),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.action, "ignore");
  assert.deepEqual(seen[0]!.references, []);
  assert.deepEqual(seen[0]!.focusMsgIds, []);
  assert.equal(faux.state.callCount, 1, "ignore 也必须终止：严格 1 次模型请求");
  assert.equal(lastEntry?.kind, "pi.tool-result");
});

test("真实 pi-durable 闭环（C1）：调完 submit_situation_brief 后严格只发 1 次模型请求", async () => {
  let writes = 0;
  const { faux } = await runLoop(
    [
      fauxAssistantMessage([fauxToolCall(NAME, VALID_BRIEF_ARGS)], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall(NAME, VALID_BRIEF_ARGS)], { stopReason: "toolUse" }),
      fauxAssistantMessage("不该被请求"),
    ],
    () => {
      writes += 1;
    },
  );
  assert.equal(writes, 1, "每拍只落一次交棒槽");
  assert.equal(faux.state.callCount, 1);
  assert.equal(faux.getPendingResponseCount(), 2, "剩余脚本响应一条都没被消费");
});

test("非法 action：isError 且不设 control.terminate，模型原地纠错后成功提交才终止", async () => {
  const seen: SituationBrief[] = [];
  // 真实闭环：非法 action 以工具错误回执，模型纠错提交合法简报后本轮终止（失败不结束本轮）
  const { faux } = await runLoop(
    [
      fauxAssistantMessage([fauxToolCall(NAME, { ...VALID_BRIEF_ARGS, action: "speak" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall(NAME, VALID_BRIEF_ARGS)], { stopReason: "toolUse" }),
      fauxAssistantMessage("不该被请求"),
    ],
    (_subId, brief) => seen.push(brief),
  );
  assert.equal(seen.length, 1, "非法提交不写入，纠错后的合法提交写入一次");
  assert.equal(faux.state.callCount, 2, "首次失败后允许一次纠错请求，成功后终止");

  // 工具直调：校验失败 isError、不设 terminate、不写入交棒槽
  const manifest = manifestOf();
  const prompts = loadPrompts(PROMPTS);
  const before = seen.length;
  const directTool = createSubmitSituationBriefTool(manifestOf(), {
    prompts,
    triggerOf: () => ({ mentionsBot: true, quoteIds: QUOTE_IDS }),
    onSituationBrief: (_subId: unknown, brief: SituationBrief) => seen.push(brief),
  } as unknown as ToolPackageDeps);
  const direct = (await directTool.execute({ ...VALID_BRIEF_ARGS, action: "speak" } as never, {
    conversationId: "c1",
    callId: "k1",
    snapshot: async () => ({ run: { inputs: ["sub-1"] } }),
    commit: async () => {},
  } as never, {} as never)) as { isError?: boolean; control?: { terminate?: boolean }; output: { text: string }[] };
  assert.equal(direct.isError, true);
  assert.equal(direct.control?.terminate, undefined);
  assert.match(direct.output[0]!.text, /handoff/);
  assert.equal(seen.length, before, "校验失败不写入交棒槽");
  assert.equal(manifest.name, NAME);
});
