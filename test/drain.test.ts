/**
 * outbox 两阶段发送的自愈补冲刷（F-574c046aa063）：
 * 部署重启撞上「刚标 sending」的消息时，drain 遇到 <30s 的新鲜 sending 队首会原地返回且此前没有任何
 * 定时器再来冲刷——安静群里排在后面的 queued 消息就一直卡到 600s 过期被丢。修复后以
 * `setTimeout(STUCK_SENDING_MS - age + 100).unref()` 调度一次去重补冲：到期后队首按「中断的发送」丢弃
 * （仍不重发），后面的消息正常发出。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openFish } from "../src/harness.ts";

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function fauxModels() {
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  return { models, model: { provider: provider.provider.id, modelId: provider.models[0]!.id } };
}

test("drain：遇 <30s 新鲜 sending 队首时在到期后自动补冲刷（单定时器去重）；队首丢弃不重发、后续 queued 消息发出", async () => {
  const T0 = 1_700_000_000_000;
  let clock = T0;
  const emitted: string[] = [];
  // 阶段 1 的 emit：非 notSent 异常 = 发送状态不确定，队首保留 sending（与重启撞上发送中的消息同形态）
  let emitImpl: (payload: { key: string }) => Promise<void> = async () => {
    throw new Error("send uncertain");
  };
  const { models, model } = fauxModels();
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model,
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-drain-media-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-drain-ws-")),
    now: () => clock,
    emit: (_id, payload) => emitImpl(payload),
    react: () => {},
    master: "1",
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const conv = await fish.group("qq:group:9");
    await fish.enqueue(conv.id, { items: ["A"], quote: false, at: T0, key: "t:a" });
    assert.equal(await fish.drain(), 0, "发送异常：A 停在 sending 不重试");

    // 阶段 2：重启后 29.95s——队首仍是「新鲜」的 sending，B 排在它后面
    clock = T0 + 29_950;
    emitImpl = async (payload) => {
      emitted.push(payload.key);
    };
    await fish.enqueue(conv.id, { items: ["B"], quote: false, at: clock, key: "t:b" });
    assert.equal(await fish.drain(), 0, "新鲜 sending 队首：不丢不重发");
    assert.equal(await fish.drain(), 0, "重复 drain 同样返回 0（补冲定时器按会话去重，不叠加）");
    assert.deepEqual(emitted, [], "到期前不得有任何发送");

    // 时间推进到超过 STUCK_SENDING_MS：定时器到期自动补冲 → A 当作中断丢弃（不重发）、B 发出
    clock = T0 + 30_500;
    const deadline = Date.now() + 3_000;
    while (emitted.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(emitted, ["t:b"], "A 丢弃不重发；B 必须在到期后自动发出，而不是等到 600s 过期被丢");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(emitted, ["t:b"], "只补冲一次，B 不重复发送");
    assert.equal(await fish.drain(), 0, "队列已清空");
  } finally {
    console.error = originalError;
    await fish.close();
  }
});
