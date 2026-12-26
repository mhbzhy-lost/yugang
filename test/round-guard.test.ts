import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInFlightTracker, shouldRetryRoundAttempt } from "../src/round-guard.ts";

test("shouldRetryRoundAttempt：已通过 say_* 开口的轮次遇到收尾 model_error 绝不重试", () => {
  assert.equal(
    shouldRetryRoundAttempt({ status: "unanswered", reason: "model_error", attempt: 1, maxAttempts: 3, sayCount: 0 }),
    true,
  );
  assert.equal(
    shouldRetryRoundAttempt({ status: "unanswered", reason: "model_error", attempt: 1, maxAttempts: 3, sayCount: 1 }),
    false,
    "已开口入队的尝试不能因为收尾流中断而重投整轮",
  );
  assert.equal(
    shouldRetryRoundAttempt({ status: "done", reason: undefined, attempt: 1, maxAttempts: 3, sayCount: 0 }),
    false,
  );
  assert.equal(
    shouldRetryRoundAttempt({ status: "unanswered", reason: "aborted", attempt: 1, maxAttempts: 3, sayCount: 0 }),
    false,
  );
  assert.equal(
    shouldRetryRoundAttempt({ status: "unanswered", reason: "model_error", attempt: 3, maxAttempts: 3, sayCount: 0 }),
    false,
  );
});

test("createInFlightTracker：支持引用计数，两个并发 answer 轮不会互相提前清掉 busy", () => {
  const tracker = createInFlightTracker();
  assert.equal(tracker.isBusy(100), false);
  assert.equal(tracker.hasAmbient(100), false);

  tracker.register(100, "answer");
  tracker.register(100, "answer");
  assert.equal(tracker.isBusy(100), true);
  assert.equal(tracker.hasAmbient(100), false);

  tracker.release(100, "answer");
  assert.equal(tracker.isBusy(100), true, "第二个 answer 仍在途时会话仍应为忙");

  tracker.release(100, "answer");
  assert.equal(tracker.isBusy(100), false);

  // 多余 release 幂等安全
  tracker.release(100, "answer");
  assert.equal(tracker.isBusy(100), false);
});

test("createInFlightTracker：ambient/injection 在途时阻塞 waitAmbientClear，清零即唤醒，超时返回 false", async () => {
  const tracker = createInFlightTracker();
  tracker.register(200, "ambient");
  tracker.register(200, "answer");
  assert.equal(tracker.hasAmbient(200), true);

  let woke = false;
  const waiting = tracker.waitAmbientClear(200, 1000).then((ok) => {
    woke = ok;
    return ok;
  });

  // 释放 answer 不应唤醒等待 ambient 的队列
  tracker.release(200, "answer");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(woke, false);

  // 释放 ambient 立即唤醒
  tracker.release(200, "ambient");
  assert.equal(await waiting, true);
  assert.equal(tracker.isBusy(200), false);

  // 超时路径返回 false
  tracker.register(201, "injection");
  assert.equal(await tracker.waitAmbientClear(201, 20), false);
  tracker.release(201, "injection");
});

test("runtime.ts 接线契约：submitRound 必须登记在途、已开口不重试且失败前有开口时冲刷 outbox", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  const start = src.indexOf("async function submitRound(");
  const end = src.indexOf("async function compactWithGuard(", start);
  assert.ok(start !== -1 && end > start);
  const body = src.slice(start, end);

  // guardKind = roundKind（回注轮 subagent_result 映射为 injection）：登记的仍是本轮的 round-guard 类别
  assert.match(body, /if\s*\(trackInFlight\)\s*\{[\s\S]*inFlight\.register\(conv\.id,\s*guardKind\)/, "submitRound 必须真实调用 inFlight.register");
  assert.match(body, /shouldRetryRoundAttempt\(/, "重试条件必须走 shouldRetryRoundAttempt（含 sayCount 门控）");
  assert.match(body, /totalSayCount\s*>\s*0[\s\S]*await drainLoop\(\)/, "已开口但收尾失败的轮次也必须 drainLoop 发出已入队回复");
});

test("rounds.ts 接线契约：接入 GroupPresenceTracker、groupWindow、自由拍 [潜水] 提示、react 记入 spoke 与 resetGroupPresence", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  assert.ok(src.includes("createGroupPresenceTracker("), "rounds.ts 必须实例化 createGroupPresenceTracker");
  assert.ok(src.includes("groupWindow:"), "flushBurst / submitShardRound 必须传入 groupWindow");
  assert.ok(src.includes("finalizeRoundText(") && src.includes("isFreeGroupBeat"), "自由拍必须经 finalizeRoundText 注入 group_self_gate_hint");
  assert.ok(src.includes("formatGroupPresenceStatus("), "窗口状态文案应经 formatGroupPresenceStatus 生成");
  assert.ok(src.includes("lastReact !== reactBefore"), "react 应计入 spoke = true");
  assert.ok(src.includes("spokenTexts.length > 0") && src.includes('spoken ? "spoke" : reactedInRound ? "reacted" : "skipped"'), "存在感记账必须区分 spoke / reacted / skipped 且只认真实成功出站或 react（不得用入口计数 totalSayCount）");
  assert.ok(src.includes('roundKind !== "worker"'), "存在感记账应覆盖回注轮/主动轮实际开口");
  assert.ok(src.includes("presenceTracker.recordOutcome("), "submitRound 结束时应更新 GroupPresenceTracker");
  assert.ok(src.includes("resetGroupPresence"), "RoundEngine 应暴露 resetGroupPresence 供切人格重置");

  const runtime = readFileSync(fileURLToPath(new URL("../src/app/runtime.ts", import.meta.url)), "utf8");
  assert.ok(runtime.includes("resetGroupPresence("), "runtime.ts 应在切人格时重置群聊旁听计数");
});
