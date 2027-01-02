/**
 * Worker `send_message` 工具：直出模式下的简短纯文本通知（机械 @ 派活人、外链白名单、密钥脱敏、单轮限流）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAgentToolSpecs, loadDefaultMessages } from "../src/prompt/index.ts";
import { AGENTS_ROOT } from "../src/paths.ts";
import {
  WORKER_SEND_MESSAGE_MAX,
  WORKER_SEND_MESSAGE_MAX_CHARS,
  createWorkerSendMessageTool,
  type WorkerDirectMessageDelivery,
} from "../src/worker/send-message.ts";

const workerSpecs = loadAgentToolSpecs(AGENTS_ROOT, "pi-worker/tools.json");
const messages: Record<string, string> = { ...loadDefaultMessages() };
const ctx = { signal: new AbortController().signal, step: 1 };

function makeTool(
  overrides: Partial<Parameters<typeof createWorkerSendMessageTool>[0]> = {},
): { tool: ReturnType<typeof createWorkerSendMessageTool>; deliveries: WorkerDirectMessageDelivery[] } {
  const deliveries: WorkerDirectMessageDelivery[] = [];
  const tool = createWorkerSendMessageTool({
    jobId: "job-1",
    isGroup: true,
    senderId: "10086",
    specs: workerSpecs,
    messages,
    verifiedUrls: new Set<string>(),
    deliver: (item) => {
      deliveries.push(item);
    },
    ...overrides,
  });
  return { tool, deliveries };
}

test("send_message：默认常量与 agents/worker/tools.json Schema 逐字单源", () => {
  assert.equal(WORKER_SEND_MESSAGE_MAX, 10);
  assert.equal(WORKER_SEND_MESSAGE_MAX_CHARS, 1000);
  const spec = workerSpecs.find((t) => t.name === "send_message");
  assert.ok(spec, "agents/worker/tools.json 缺 send_message");
  const { tool } = makeTool();
  assert.equal(tool.name, "send_message");
  assert.equal(tool.description, spec.description);
  assert.deepEqual(tool.parameters, spec.parameters);
  assert.deepEqual(Object.keys(spec.parameters.properties as Record<string, unknown>), ["text"]);
  assert.deepEqual(spec.parameters.required, ["text"]);
  assert.equal(spec.parameters.additionalProperties, false);
});

test("send_message 文案：全部 key 落在 prompt/messages/subagents.jsonc", () => {
  for (const key of [
    "worker_send_message_sent",
    "worker_send_message_empty",
    "worker_send_message_too_long",
    "worker_send_message_limit",
    "worker_send_message_failed",
    "worker_task_empty",
  ]) {
    assert.ok(typeof messages[key] === "string" && messages[key].length > 0, `缺文案 ${key}`);
  }
});

test("send_message：群聊纯数字 senderId 机械附 mentions，私聊与非数字不附", async () => {
  const group = makeTool({ isGroup: true, senderId: "10086" });
  await group.tool.execute({ text: "已接手，开始处理。" }, ctx);
  assert.equal(group.deliveries.length, 1);
  assert.deepEqual(group.deliveries[0]?.mentions, ["10086"]);
  assert.equal(group.deliveries[0]?.text, "已接手，开始处理。");
  assert.ok(group.deliveries[0]?.key.includes("job-1"));

  const priv = makeTool({ isGroup: false, senderId: "10086" });
  await priv.tool.execute({ text: "已接手。" }, ctx);
  assert.equal(priv.deliveries[0]?.mentions, undefined);

  const nonNumeric = makeTool({ isGroup: true, senderId: "wxid_abc" });
  await nonNumeric.tool.execute({ text: "已接手。" }, ctx);
  assert.equal(nonNumeric.deliveries[0]?.mentions, undefined);

  const noSender = makeTool({ isGroup: true, senderId: undefined });
  await noSender.tool.execute({ text: "已接手。" }, ctx);
  assert.equal(noSender.deliveries[0]?.mentions, undefined);
});

test("send_message：模型自传 mentions 一律忽略", async () => {
  const { tool, deliveries } = makeTool();
  await tool.execute({ text: "已接手。", mentions: ["999"] } as Record<string, unknown>, ctx);
  assert.deepEqual(deliveries[0]?.mentions, ["10086"]);
});

test("send_message：空文本 / 空白 / 超长被拒且零交付", async () => {
  const { tool, deliveries } = makeTool();
  for (const args of [{}, { text: "" }, { text: "   \n\t " }, { text: 42 }]) {
    const res = await tool.execute(args as Record<string, unknown>, ctx);
    assert.equal(res.isError, true, `${JSON.stringify(args)} 应被拒`);
  }
  assert.equal(deliveries.length, 0);

  const exact = makeTool();
  const okRes = await exact.tool.execute({ text: "字".repeat(WORKER_SEND_MESSAGE_MAX_CHARS) }, ctx);
  assert.equal(okRes.isError, undefined);
  assert.equal(exact.deliveries.length, 1);

  const tooLong = makeTool();
  const res = await tooLong.tool.execute({ text: "字".repeat(WORKER_SEND_MESSAGE_MAX_CHARS + 1) }, ctx);
  assert.equal(res.isError, true);
  assert.equal(tooLong.deliveries.length, 0);
});

test("send_message：连续 10 条成功，第 11 条被限流拦截", async () => {
  const { tool, deliveries } = makeTool();
  for (let i = 0; i < WORKER_SEND_MESSAGE_MAX; i += 1) {
    const res = await tool.execute({ text: `进度 ${i + 1}/${WORKER_SEND_MESSAGE_MAX}` }, ctx);
    assert.equal(res.isError, undefined);
  }
  assert.equal(deliveries.length, 10);
  const limited = await tool.execute({ text: "第 11 条" }, ctx);
  assert.equal(limited.isError, true);
  assert.equal(deliveries.length, 10);
});

test("send_message：未核验外链被清除、已核验外链保留、密钥被脱敏", async () => {
  const verified = "https://example.com/ok";
  const { tool, deliveries } = makeTool({ verifiedUrls: new Set([verified]) });
  await tool.execute(
    { text: `结论见 ${verified} 与 https://evil.example/bad ，密钥 sk-abcdef1234567890` },
    ctx,
  );
  const text = deliveries[0]?.text ?? "";
  assert.ok(text.includes(verified), "已核验外链应保留");
  assert.ok(!text.includes("evil.example"), "未核验外链应被清除");
  assert.ok(text.includes("[链接已移除]"));
  assert.ok(!text.includes("sk-abcdef1234567890"), "密钥应被脱敏");
  assert.ok(text.includes("***"));
});

test("send_message：下游 deliver 抛错回 isError 且本次计入限额", async () => {
  const { tool, deliveries } = makeTool({
    deliver: () => {
      throw new Error("outbox down");
    },
  });
  const res = await tool.execute({ text: "已接手。" }, ctx);
  assert.equal(res.isError, true);
  assert.equal(deliveries.length, 0);
  const second = await tool.execute({ text: "再试一次" }, ctx);
  assert.equal(second.isError, true);
  assert.match(second.text ?? "", /.+/);
});
