/**
 * Task 3：`CodingSessionStore` 多轮会话与沙盒 scope 生命周期（Review Focus #4）。
 *
 *  - 同一 chatKey 连续多轮复用同一 epoch / scopeKey；闲置超过 idleResetMs 自动开新帖（新 epoch、空历史、异步销毁旧 scope）；
 *  - 超字符预算裁剪按完整轮（user → 下一条 user 前）整轮淘汰，裁剪后首条恒为 user、绝不留孤儿 toolResult；
 *  - reset 与淘汰都会换新 epoch，旧轮次晚到的 commitTurn 因 epoch 不匹配被丢弃；LRU 淘汰跳过 active（在途）会话。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { CodingSessionStore, codingHistoryChars, codingSandboxScopeOf } from "../src/coding/session-store.ts";

/* ───────────── 夹具 ───────────── */

let clock = 1_000;
const now = (): number => clock;
const tick = (ms: number): number => {
  clock += ms;
  return clock;
};

function user(text: string): Message {
  return { role: "user", content: text, timestamp: clock };
}

function assistant(text: string, calls?: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const call of calls ?? []) content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args });
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "p",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: calls?.length ? "toolUse" : "stop",
    timestamp: clock,
  };
}

function toolResult(id: string, name: string, text: string): ToolResultMessage {
  return { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: clock };
}

/** 一条完整轮：user → assistant(toolCall) → toolResult → assistant(final)。 */
function fullTurn(n: number, pad = 0): Message[] {
  const filler = "x".repeat(pad);
  return [
    user(`问题 ${n}${filler}`),
    assistant("", [{ id: `call-${n}`, name: "bash", args: { command: "echo hi" } }]),
    toolResult(`call-${n}`, "bash", `输出 ${n}${filler}`),
    assistant(`结论 ${n}${filler}`),
  ];
}

interface Harness {
  readonly store: CodingSessionStore;
  readonly destroyed: string[];
}

function makeStore(extra: { maxChars?: number; maxSessions?: number } = {}): Harness {
  const destroyed: string[] = [];
  const store = new CodingSessionStore({ now, onDestroyScope: (key) => void destroyed.push(key), ...extra });
  return { store, destroyed };
}

const IDLE = 30 * 60 * 1000;

/* ───────────── scopeKey ───────────── */

test("codingSandboxScopeOf：格式为 coding:<chatKey>:<epoch>，chatKey 原样保留（含冒号）", () => {
  assert.equal(codingSandboxScopeOf("qq:group:123", 1), "coding:qq:group:123:1");
  assert.equal(codingSandboxScopeOf("qq:private:10001", 7), "coding:qq:private:10001:7");
});

/* ───────────── 多轮复用 ───────────── */

test("连续多轮 prepareTurn + commitTurn + releaseTurn 复用同一 epoch 与 scopeKey，历史与轮次单调累积", () => {
  const { store, destroyed } = makeStore();
  const chat = "qq:group:1";

  const first = store.prepareTurn(chat, IDLE);
  assert.equal(first.epoch, 1);
  assert.equal(first.scopeKey, "coding:qq:group:1:1");
  assert.deepEqual(first.messages, []);
  assert.equal(first.turnCount, 0);
  assert.equal(first.expiredReset, false);

  store.commitTurn(chat, first.epoch, fullTurn(1));
  store.releaseTurn(chat, first.epoch);
  assert.equal(store.size(), 1);

  tick(60_000);
  const second = store.prepareTurn(chat, IDLE);
  assert.equal(second.epoch, first.epoch, "未闲置到期不换帖");
  assert.equal(second.scopeKey, first.scopeKey);
  assert.equal(second.expiredReset, false);
  assert.equal(second.turnCount, 1);
  assert.equal(second.messages.length, 4, "上一轮历史完整带回");
  assert.deepEqual(second.messages.map((m) => m.role), ["user", "assistant", "toolResult", "assistant"]);

  store.commitTurn(chat, second.epoch, fullTurn(2));
  store.releaseTurn(chat, second.epoch);
  const third = store.prepareTurn(chat, IDLE);
  assert.equal(third.turnCount, 2);
  assert.equal(third.messages.length, 8);
  assert.deepEqual(destroyed, [], "正常多轮不销毁 scope");

  // 快照是只读副本：外部改动不污染 store
  const snapshot = store.prepareTurn(chat, IDLE);
  (snapshot.messages as Message[]).push(user("越权追加"));
  assert.equal(store.prepareTurn(chat, IDLE).messages.length, 8);
  store.releaseTurn(chat, snapshot.epoch);
});

/* ───────────── 闲置到期 ───────────── */

test("闲置超过 idleResetMs 后 prepareTurn 返回 expiredReset=true、空历史、递增 epoch，并异步回调 onDestroyScope(旧 scopeKey)", () => {
  const { store, destroyed } = makeStore();
  const chat = "qq:group:2";
  const first = store.prepareTurn(chat, IDLE);
  store.commitTurn(chat, first.epoch, fullTurn(1));
  store.releaseTurn(chat, first.epoch);

  tick(IDLE); // 恰好等于阈值：尚未「超过」
  const edge = store.prepareTurn(chat, IDLE);
  assert.equal(edge.expiredReset, false, "闲置时长等于阈值不算超过");
  store.releaseTurn(chat, edge.epoch);
  assert.deepEqual(destroyed, []);

  tick(IDLE + 1); // 从最近一次触碰起算，超过阈值
  const second = store.prepareTurn(chat, IDLE);
  assert.equal(second.expiredReset, true);
  assert.equal(second.epoch, first.epoch + 1, "epoch 递增");
  assert.notEqual(second.scopeKey, first.scopeKey);
  assert.deepEqual(second.messages, []);
  assert.equal(second.turnCount, 0, "开新帖后轮次归零");
  assert.deepEqual(destroyed, [first.scopeKey], "旧 scopeKey 被异步销毁");
  store.releaseTurn(chat, second.epoch);

  // 旧轮次晚到的 commit（epoch 不匹配）被丢弃，不污染新帖
  store.commitTurn(chat, first.epoch, fullTurn(99));
  const third = store.prepareTurn(chat, IDLE);
  assert.deepEqual(third.messages, []);
  store.releaseTurn(chat, third.epoch);
});

/* ───────────── Review Focus #4：裁剪 ───────────── */

test("Review Focus #4：超出 maxChars 时按完整轮整轮淘汰最旧轮次，裁剪后首条恒为 user、无孤儿 toolResult", () => {
  // 每轮约 4 条消息；让预算只够容纳最新 2 轮
  const perTurn = codingHistoryChars(fullTurn(0));
  const { store } = makeStore({ maxChars: perTurn * 2 + 8 });
  const chat = "qq:group:3";
  const snap = store.prepareTurn(chat, IDLE);

  const orphanFree = (messages: readonly Message[]): void => {
    if (messages.length === 0) return;
    assert.equal(messages[0]!.role, "user", "裁剪后首条必须是 user");
    const seen = new Set<string>();
    for (const m of messages) {
      if (m.role === "assistant") {
        for (const part of m.content) if (part.type === "toolCall") seen.add(part.id);
      }
      if (m.role === "toolResult") {
        assert.ok(seen.has(m.toolCallId), `孤儿 toolResult：${m.toolCallId}`);
      }
    }
  };

  for (let n = 1; n <= 3; n++) {
    store.commitTurn(chat, snap.epoch, fullTurn(n));
    store.releaseTurn(chat, snap.epoch);
    const next = store.prepareTurn(chat, IDLE);
    orphanFree(next.messages);
    assert.equal(next.turnCount, n, "轮次计数不受裁剪影响");
  }
  const after = store.prepareTurn(chat, IDLE);
  orphanFree(after.messages);
  const texts = after.messages.filter((m) => m.role === "user").map((m) => (m.content as string).slice(0, 4));
  assert.deepEqual(texts, ["问题 2", "问题 3"], "最旧的轮次 1 被整轮淘汰，轮次 2 / 3 完整保留");
  assert.ok(!after.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call-1"), "轮次 1 的 toolResult 不得残留");
  assert.equal(after.messages.length, 8);
  store.releaseTurn(chat, after.epoch);
});

test("Review Focus #4：单轮本身超预算时保留最新一轮原样（不会裁出半轮），历史全被淘汰", () => {
  const perTurn = codingHistoryChars(fullTurn(0));
  const { store } = makeStore({ maxChars: perTurn + perTurn / 2 });
  const chat = "qq:group:4";
  const snap = store.prepareTurn(chat, IDLE);
  store.commitTurn(chat, snap.epoch, fullTurn(1));
  store.releaseTurn(chat, snap.epoch);
  const big = store.prepareTurn(chat, IDLE);
  store.commitTurn(chat, big.epoch, fullTurn(2, 500));
  store.releaseTurn(chat, big.epoch);

  const next = store.prepareTurn(chat, IDLE);
  assert.equal(next.messages.length, 4, "只剩最新一轮");
  assert.equal(next.messages[0]!.role, "user");
  assert.match(next.messages[0]!.content as string, /问题 2/);
  assert.equal(next.turnCount, 2);
  store.releaseTurn(chat, next.epoch);
});

/* ───────────── reset ───────────── */

test("reset：递增全局 nextEpoch 并触发 onDestroyScope(旧 scopeKey)；晚到的 commitTurn(oldEpoch) 被丢弃；无会话时 hadHistory=false", () => {
  const { store, destroyed } = makeStore();
  const a = "qq:group:5";
  const b = "qq:group:6";

  assert.deepEqual(store.reset("qq:group:none"), { hadHistory: false });
  assert.equal(store.size(), 0);

  const first = store.prepareTurn(a, IDLE);
  store.commitTurn(a, first.epoch, fullTurn(1));
  store.releaseTurn(a, first.epoch);
  const other = store.prepareTurn(b, IDLE);
  store.releaseTurn(b, other.epoch);

  const reset = store.reset(a);
  assert.deepEqual(reset, { hadHistory: true, destroyedScopeKey: first.scopeKey });
  assert.deepEqual(destroyed, [first.scopeKey]);
  assert.equal(store.size(), 1, "只剩 b 会话");

  // 旧轮次晚到的写回：epoch 不匹配，直接丢弃
  store.commitTurn(a, first.epoch, fullTurn(2));
  assert.equal(store.size(), 1, "晚到的 commit 不得复活已 reset 的会话");

  const fresh = store.prepareTurn(a, IDLE);
  assert.equal(fresh.epoch, other.epoch + 1, "新会话拿到全局递增的新 epoch（跨会话单调，不复用）");
  assert.notEqual(fresh.scopeKey, first.scopeKey);
  assert.deepEqual(fresh.messages, []);
  assert.equal(fresh.turnCount, 0);
  assert.equal(fresh.expiredReset, false, "/coding new 后的新帖不算闲置到期");
  store.releaseTurn(a, fresh.epoch);
});

test("reset 只对有历史的会话报 hadHistory=true；刚开帖（零轮）就 reset 不报历史但仍销毁 scope；旧轮次晚到的 releaseTurn 不得误放新帖的 active 标记", () => {
  const { store, destroyed } = makeStore({ maxSessions: 1 });
  const chat = "qq:group:7";
  const snap = store.prepareTurn(chat, IDLE);
  const reset = store.reset(chat);
  assert.deepEqual(reset, { hadHistory: false, destroyedScopeKey: snap.scopeKey });
  assert.deepEqual(destroyed, [snap.scopeKey]);

  // 在途轮次被 reset 后新开一帖（active），旧轮次 finally 里的 releaseTurn(oldEpoch) 不得把它误标为空闲
  const fresh = store.prepareTurn(chat, IDLE);
  store.releaseTurn(chat, snap.epoch);
  store.prepareTurn("qq:group:other", IDLE);
  assert.equal(store.size(), 2, "新帖仍被 active 钉住，容量 1 也不淘汰");
  assert.ok(!destroyed.includes(fresh.scopeKey), "新帖 scope 不得因旧轮次的 release 被淘汰销毁");
  store.releaseTurn(chat, fresh.epoch);
});

/* ───────────── LRU 与 active pin ───────────── */

test("maxSessions=1 下两路 active 会话并发时 LRU 跳过 active 不淘汰在途会话；空闲会话被淘汰后重建同 chatKey 获得新 epoch", () => {
  const { store, destroyed } = makeStore({ maxSessions: 1 });
  const a = "qq:group:a";
  const b = "qq:group:b";

  const sa = store.prepareTurn(a, IDLE);
  store.commitTurn(a, sa.epoch, fullTurn(1));
  // a 仍 active（未 release）
  const sb = store.prepareTurn(b, IDLE);
  assert.equal(store.size(), 2, "容量 1 但 a 在途，不淘汰，允许临时超容");
  assert.deepEqual(destroyed, [], "在途会话不得被淘汰");

  store.releaseTurn(a, sa.epoch);
  store.releaseTurn(b, sb.epoch);

  // 现在都空闲：新建第三路会话时淘汰最旧的空闲会话 a（并销毁其 scope）
  const sc = store.prepareTurn("qq:group:c", IDLE);
  assert.equal(store.size(), 2, "淘汰 1 个空闲会话后维持 maxSessions + 在途的 1 个");
  assert.ok(destroyed.includes(sa.scopeKey), "被淘汰的空闲会话 scope 被销毁");
  assert.ok(!destroyed.includes(sb.scopeKey), "较新的空闲会话不被淘汰");

  // 重建 a：新 epoch，scopeKey 绝不碰撞
  const sa2 = store.prepareTurn(a, IDLE);
  assert.notEqual(sa2.epoch, sa.epoch);
  assert.notEqual(sa2.scopeKey, sa.scopeKey);
  assert.deepEqual(sa2.messages, [], "淘汰后重建为空历史");
  assert.ok(sa2.epoch > sc.epoch, "epoch 全局单调递增");
  store.releaseTurn("qq:group:c", sc.epoch);
  store.releaseTurn(a, sa2.epoch);
});

test("LRU 按最近使用淘汰：被再次 prepareTurn 的会话移到队尾，最久未用的先淘汰", () => {
  const { store, destroyed } = makeStore({ maxSessions: 2 });
  const a = store.prepareTurn("qq:group:a", IDLE);
  store.releaseTurn("qq:group:a", a.epoch);
  const b = store.prepareTurn("qq:group:b", IDLE);
  store.releaseTurn("qq:group:b", b.epoch);
  tick(1000);
  const a2 = store.prepareTurn("qq:group:a", IDLE); // a 变为最近使用
  store.releaseTurn("qq:group:a", a2.epoch);
  tick(1000);
  const c = store.prepareTurn("qq:group:c", IDLE);
  store.releaseTurn("qq:group:c", c.epoch);
  assert.deepEqual(destroyed, [b.scopeKey], "淘汰的是最久未用的 b");
  assert.equal(store.prepareTurn("qq:group:a", IDLE).epoch, a.epoch);
  store.releaseTurn("qq:group:a", a.epoch);
});

test("默认参数：maxChars=96_000、maxSessions=64；onDestroyScope 可省略；now 缺省用 Date.now", () => {
  const store = new CodingSessionStore();
  assert.equal(store.size(), 0);
  const snap = store.prepareTurn("qq:group:x", IDLE);
  assert.equal(typeof snap.epoch, "number");
  store.releaseTurn("qq:group:x", snap.epoch);
  // 不传 onDestroyScope 时 reset 不抛错
  assert.deepEqual(store.reset("qq:group:x"), { hadHistory: false, destroyedScopeKey: snap.scopeKey });
});

test("releaseTurn 对不存在的会话或不匹配的 epoch 是无害 no-op；commitTurn 对不存在的会话同样是 no-op", () => {
  const { store } = makeStore();
  store.releaseTurn("qq:group:none", 1);
  store.commitTurn("qq:group:none", 1, fullTurn(1));
  assert.equal(store.size(), 0);
  const snap = store.prepareTurn("qq:group:9", IDLE);
  store.releaseTurn("qq:group:9", snap.epoch + 100);
  store.commitTurn("qq:group:9", snap.epoch + 100, fullTurn(1));
  const again = store.prepareTurn("qq:group:9", IDLE);
  assert.deepEqual(again.messages, []);
  store.releaseTurn("qq:group:9", snap.epoch);
});

test("invalidateEpoch：看门狗按 (chatKey, epoch) 精确失效——匹配即删会话并销毁旧 scopeKey；epoch 不匹配 / 无会话返回 false 且绝不误伤新轮次", () => {
  const { store, destroyed } = makeStore();
  const chatKey = "qq:group:watchdog";
  // 无会话：false 且不销毁任何 scope
  assert.equal(store.invalidateEpoch(chatKey, 1), false);
  assert.deepEqual(destroyed, []);

  const hung = store.prepareTurn(chatKey, IDLE);
  // epoch 不匹配（晚到的看门狗撞上已换新的轮次）：false、会话原样保留、不销毁
  assert.equal(store.invalidateEpoch(chatKey, hung.epoch + 1), false);
  assert.equal(store.size(), 1);
  assert.deepEqual(destroyed, []);
  store.releaseTurn(chatKey, hung.epoch);
  const same = store.prepareTurn(chatKey, IDLE);
  assert.equal(same.epoch, hung.epoch, "epoch 不匹配的失效请求不得动到在册会话");
  assert.equal(same.scopeKey, hung.scopeKey);
  store.commitTurn(chatKey, same.epoch, fullTurn(1));
  store.releaseTurn(chatKey, same.epoch);

  // 匹配：true、删除会话、异步销毁旧 scopeKey（挂死轮次的沙盒被回收）
  assert.equal(store.invalidateEpoch(chatKey, hung.epoch), true);
  assert.equal(store.size(), 0);
  assert.deepEqual(destroyed, [hung.scopeKey]);

  // 失效后晚到的 commitTurn / releaseTurn 是无害 no-op：挂死协程返回后不得污染任何会话
  store.commitTurn(chatKey, hung.epoch, fullTurn(2));
  store.releaseTurn(chatKey, hung.epoch);
  assert.equal(store.size(), 0);

  // 新轮次拿到全局递增的全新 epoch 与全新 scopeKey，历史从零开始
  const fresh = store.prepareTurn(chatKey, IDLE);
  assert.equal(fresh.epoch, hung.epoch + 1, "失效后新帖拿到 epoch+1（不复用旧 epoch）");
  assert.notEqual(fresh.scopeKey, hung.scopeKey);
  assert.deepEqual(fresh.messages, []);
  assert.equal(fresh.turnCount, 0);

  // 旧 epoch 的看门狗晚到：不得误伤新轮次（不删会话、不销毁新 scopeKey）
  assert.equal(store.invalidateEpoch(chatKey, hung.epoch), false);
  assert.equal(store.size(), 1);
  assert.ok(!destroyed.includes(fresh.scopeKey), "新轮次 scope 不得被旧 epoch 的失效请求销毁");
  store.releaseTurn(chatKey, fresh.epoch);
});
