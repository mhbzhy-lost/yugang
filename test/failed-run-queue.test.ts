import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

test("afterFailedRun=continue: 上一轮 model_error 失败后，排队的 queued submission 自动推进不卡死", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
  });
  try {
    assert.equal(open.settings.afterFailedRun, "continue", "Harness settings 必须启用 afterFailedRun=continue");

    const conv = await open.group("qq:group:659976571");
    // 第一轮模型返回不可重试 400 错误（不触发 5xx 退避重试，立即变为 unanswered），第二轮正常返回
    faux.setResponses([
      fauxAssistantMessage("err1", { stopReason: "error", errorMessage: "400 invalid_request_error" }),
      fauxAssistantMessage("第二轮正常回复"),
    ]);

    const first = await conv.submit({ type: "input", content: "第一轮触发错误" }, ctx);
    const second = await conv.submit({ type: "input", content: "第二轮排队消息" }, ctx);

    const firstRes = await first.wait(ctx);
    assert.equal(firstRes.status, "unanswered");

    // 关键断言：第二轮不得永久卡在 queued，应在短时间内被自动拉起并完成
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const secondRes = await Promise.race([
      second.wait(ctx),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("second submission stuck in queued")), 3_000);
      }),
    ]).finally(() => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
    assert.equal(secondRes.status, "done");
  } finally {
    await open.close();
  }
});
