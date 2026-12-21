
/**
 * 新闻多板块独立消息的出站节流：
 *  - OneBot.sendGroup 带 itemIntervalMs 时经整批原子排槽：一次性预占全批时间槽并同步写入末槽，板块间固定间隔
 *    （不被全局配速拉长、不叠抖动），并发的普通群消息一律排到整批之后（绝不插队进板块之间）且自身仍守全局配速；
    全局配速关闭（0s）时板块间仍守固定间隔；中途失败回滚预占槽位到上一成功条并附 sentIds；
 *  - 活跃批次 chatKey 级互斥：配速 0 的早退分支、超出预估末槽的慢 RPC 都不得让并发普通消息或第二批插队进板块之间；
 *  - installDrain 把 itemIntervalMs 透传给 emit，且 sending 队首的「中断」判定窗口覆盖首条全局配速 + 板块间跨度 + 15s 余量。
 * 时间常量用短值（itemIntervalMs 40ms / 全局配速 0.14s），整组单测控制在秒级。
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
import { OneBot } from "../src/qq/onebot.ts";
import type { OneBotSendFailure } from "../src/qq/types.ts";
import { NEWS_SECTION_INTERVAL_MS } from "../src/external/news-broadcast.ts";
import { openFish, type Fish } from "../src/harness.ts";

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const GROUP_KEY = "qq:group:42";

class MockWebSocket {
  static onCreate?: (ws: MockWebSocket) => void;
  readyState = 0; // CONNECTING
  url: string;
  closed = false;
  onSend?: (raw: string) => void;
  #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.onCreate?.(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(raw: string): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    this.onSend?.(raw);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }
}

async function withMockWebSocket<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.WebSocket;
  MockWebSocket.onCreate = undefined;
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  try {
    return await fn();
  } finally {
    MockWebSocket.onCreate = undefined;
    globalThis.WebSocket = original;
  }
}

type Sent = { text: string; at: number };
type Request = { echo: string; params: { message: Array<{ type: string; data: { text?: string } }> } };

/**
 * 协议端 mock：记录每条群文本的实际发出时刻；指定文本回 retcode 1400 模拟发送失败；成功回按发出顺序递增的 message_id；
 * `responseDelayMs` 让指定文本的 RPC 延迟应答（模拟慢协议端），缺省微任务即时应答。
 */
function serveGroupTexts(stamps: Sent[], failText?: string, onText?: (text: string) => void, responseDelayMs?: (text: string) => number): void {
  MockWebSocket.onCreate = (ws) => {
    ws.onSend = (raw) => {
      const req = JSON.parse(raw) as Request;
      const text = req.params.message.find((segment) => segment.type === "text")?.data.text ?? "";
      stamps.push({ text, at: Date.now() });
      const messageId = stamps.length;
      onText?.(text);
      const retcode = text === failText ? 1400 : 0;
      const reply = (): void => {
        ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode, data: retcode === 0 ? { message_id: stamps.length } : undefined }) });
      };
      const delay = responseDelayMs?.(text) ?? 0;
      if (delay > 0) setTimeout(reply, delay);
      else queueMicrotask(reply);
    };
    queueMicrotask(() => ws.open());
  };
}

function gapOf(stamps: Sent[], later: string, earlier: string): number {
  const at = Object.fromEntries(stamps.map((s) => [s.text, s.at])) as Record<string, number>;
  return at[later]! - at[earlier]!;
}

test("sendGroup 带 itemIntervalMs：全局配速 0.14s 下整批原子排槽，板块间约 40ms 不被拉长，并发普通消息排到整批之后并守全局配速", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    let markFirstSection!: () => void;
    const firstSectionSent = new Promise<void>((resolve) => {
      markFirstSection = resolve;
    });
    serveGroupTexts(stamps, undefined, (text) => {
      if (text === "板块1") markFirstSection();
    });
    const sentKeys: string[] = [];
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0.14, onSent: (chatKey) => sentKeys.push(chatKey) });
    await bot.connect();

    // 先发 1 条普通消息刷新 #lastSentAt
    assert.deepEqual(await bot.sendGroup(42, ["前一条"]), [1]);
    // 立即并发发起整批：板块 1 需等足全局配速
    const batch = bot.sendGroup(42, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 });
    // 在板块 1 发出后、板块 2 等待期间并发一条普通群消息
    await firstSectionSent;
    const interleave = bot.sendGroup(42, ["插队回复"]);
    assert.deepEqual(await batch, [2, 3, 4], "整批逐条返回实际 message_id");
    assert.deepEqual(await interleave, [5]);

    assert.deepEqual(stamps.map((s) => s.text), ["前一条", "板块1", "板块2", "板块3", "插队回复"], "普通消息绝不插队进板块之间");
    assert.ok(gapOf(stamps, "板块1", "前一条") >= 120, `板块 1 距前一条 ${gapOf(stamps, "板块1", "前一条")}ms，应等足全局配速 140ms`);
    for (const [earlier, later] of [
      ["板块1", "板块2"],
      ["板块2", "板块3"],
    ]) {
      const gap = gapOf(stamps, later!, earlier!);
      assert.ok(gap >= 35 && gap < 120, `${later} 距 ${earlier} ${gap}ms，应约 40ms（不被全局配速拉长、不叠抖动）`);
    }
    assert.ok(gapOf(stamps, "插队回复", "板块3") >= 120, `插队回复距板块 3 ${gapOf(stamps, "插队回复", "板块3")}ms，应守全局配速`);
    assert.deepEqual(sentKeys, [GROUP_KEY, GROUP_KEY, GROUP_KEY, GROUP_KEY, GROUP_KEY], "每条物理消息成功即逐条触发 onSent");
    bot.close();
  });
});

test("全局 sendPacingSeconds = 0 时：带 itemIntervalMs 的整批板块间仍严格间隔 ≥ 35ms，不被全局 0s 打成刷屏", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    serveGroupTexts(stamps);
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0 });
    await bot.connect();
    assert.deepEqual(await bot.sendGroup(42, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 }), [1, 2, 3]);
    assert.deepEqual(stamps.map((s) => s.text), ["板块1", "板块2", "板块3"]);
    for (const [earlier, later] of [
      ["板块1", "板块2"],
      ["板块2", "板块3"],
    ]) {
      const gap = gapOf(stamps, later!, earlier!);
      assert.ok(gap >= 35 && gap < 120, `${later} 距 ${earlier} ${gap}ms，全局配速关闭时板块间仍应约 40ms`);
    }
    bot.close();
  });
});

test("整批中途失败：第 2 条抛错带 sentIds（含第 1 条 id），#lastSentAt 回滚到第 1 条槽位，后续消息不必等本应发第 3 条的未来槽", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    serveGroupTexts(stamps, "boom");
    const sentKeys: string[] = [];
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0.05, onSent: (chatKey) => sentKeys.push(chatKey) });
    await bot.connect();

    const failed = bot.sendGroup(42, ["A", "boom", "C"], { itemIntervalMs: 40 }).then(
      () => "resolved",
      (error: unknown) => error,
    );
    const error = (await failed) as OneBotSendFailure;
    assert.match(String(error), /OneBot 返回 1400/);
    assert.deepEqual(error.sentIds, [1], "已成功的第 1 条 id 挂在错误的 sentIds 上");
    assert.deepEqual(stamps.map((s) => s.text), ["A", "boom"], "失败后不再发第 3 条");
    assert.deepEqual(sentKeys, [GROUP_KEY], "失败条不触发 onSent");

    // 回滚后 #lastSentAt 回到 A 的槽位：D 只需距 A 一个全局配速（≈50ms），而不是等 boom + C 的未来槽（≥130ms）
    assert.deepEqual(await bot.sendGroup(42, ["D"]), [3]);
    const gap = gapOf(stamps, "D", "A");
    assert.ok(gap >= 45 && gap <= 85, `D 距 A ${gap}ms，应约 50ms（预占的 C 槽已回滚）`);
    bot.close();
  });
});

// ── 活跃批次 chatKey 级互斥（F-d4e9798d3993 / F-8b23d96a7110）──

test("全局 sendPacingSeconds = 0 时：整批发送期间并发普通消息仍排到整批之后，不再经配速早退分支插队进板块之间（F-d4e9798d3993）", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    let markFirstSection!: () => void;
    const firstSectionSent = new Promise<void>((resolve) => {
      markFirstSection = resolve;
    });
    serveGroupTexts(stamps, undefined, (text) => {
      if (text === "板块1") markFirstSection();
    });
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0 });
    await bot.connect();

    const batch = bot.sendGroup(42, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 });
    await firstSectionSent;
    const interleave = bot.sendGroup(42, ["插队回复"]);
    assert.deepEqual(await batch, [1, 2, 3]);
    assert.deepEqual(await interleave, [4]);
    assert.deepEqual(stamps.map((s) => s.text), ["板块1", "板块2", "板块3", "插队回复"], "配速 0 时普通消息也不插队进板块之间");
    assert.ok(gapOf(stamps, "板块2", "板块1") >= 35 && gapOf(stamps, "板块3", "板块2") >= 35, "板块间固定间隔不受影响");
    bot.close();
  });
});

test("首条板块 RPC 耗时超过预估末槽：并发普通消息仍排到整批真实结束之后，并从整批真实完成时刻起守全局配速（F-8b23d96a7110）", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    // 首条 RPC 人工延迟 220ms：远超 slot0 + 2 × 40ms = 80ms 的预估末槽
    serveGroupTexts(stamps, undefined, undefined, (text) => (text === "板块1" ? 220 : 0));
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0.14 });
    await bot.connect();

    const batch = bot.sendGroup(42, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 });
    const interleave = bot.sendGroup(42, ["插队回复"]);
    assert.deepEqual(await batch, [1, 2, 3]);
    assert.deepEqual(await interleave, [4]);
    assert.deepEqual(stamps.map((s) => s.text), ["板块1", "板块2", "板块3", "插队回复"], "慢 RPC 期间普通消息不插队");
    assert.ok(gapOf(stamps, "板块3", "板块1") >= 200, `板块 3 距板块 1 ${gapOf(stamps, "板块3", "板块1")}ms，场景成立：首条慢 RPC 把整批拖到预估末槽之后`);
    assert.ok(gapOf(stamps, "插队回复", "板块3") >= 120, `插队回复距板块 3 ${gapOf(stamps, "插队回复", "板块3")}ms，应从整批真实完成时刻起守全局配速 140ms`);
    bot.close();
  });
});

test("全局 sendPacingSeconds = 0 时：两个并发整批不互相交错，严格按批次先后发出（F-d4e9798d3993）", async () => {
  await withMockWebSocket(async () => {
    const stamps: Sent[] = [];
    serveGroupTexts(stamps);
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0 });
    await bot.connect();

    const first = bot.sendGroup(42, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 });
    const second = bot.sendGroup(42, ["板块A", "板块B", "板块C"], { itemIntervalMs: 40 });
    assert.deepEqual(await first, [1, 2, 3]);
    assert.deepEqual(await second, [4, 5, 6]);
    assert.deepEqual(stamps.map((s) => s.text), ["板块1", "板块2", "板块3", "板块A", "板块B", "板块C"], "第二批等第一批整批发完才开始");
    for (const [earlier, later] of [["板块1", "板块2"], ["板块2", "板块3"], ["板块A", "板块B"], ["板块B", "板块C"]]) {
      const gap = gapOf(stamps, later!, earlier!);
      assert.ok(gap >= 35, `${later} 距 ${earlier} ${gap}ms，批内固定间隔不受另一批影响`);
    }
    bot.close();
  });
});

// ── installDrain：itemIntervalMs 透传与 sending 队首的中断判定窗口 ──

function fauxModels() {
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  return { models, model: { provider: provider.provider.id, modelId: provider.models[0]!.id } };
}

type DrainPayload = { key: string; items: string[]; itemIntervalMs?: number };

async function openDrainFish(
  sendPacingSeconds: number,
  clock: () => number,
  emit: (payload: DrainPayload) => Promise<void>,
): Promise<Fish> {
  const { models, model } = fauxModels();
  return openFish({
    storage: new MemoryStorage(),
    models,
    model,
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-news-pacing-media-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-news-pacing-ws-")),
    now: clock,
    sendPacingSeconds: () => sendPacingSeconds,
    emit: (_id, payload) => emit(payload),
    react: () => {},
    master: "1",
  });
}

test("installDrain：队首 itemIntervalMs 透传给 options.emit（未带则不含该键）", async () => {
  const received: DrainPayload[] = [];
  const fish = await openDrainFish(6, Date.now, async (payload) => {
    received.push(payload);
  });
  try {
    const conv = await fish.group("qq:group:9");
    await fish.enqueue(conv.id, { items: ["A", "B"], itemIntervalMs: NEWS_SECTION_INTERVAL_MS, quote: false, at: Date.now(), key: "t:a" });
    assert.equal(await fish.drain(), 1);
    assert.equal(received[0]?.itemIntervalMs, NEWS_SECTION_INTERVAL_MS, "多板块固定间隔随队首透传给 emit");
    assert.deepEqual(received[0]?.items, ["A", "B"]);
    await fish.enqueue(conv.id, { items: ["C"], quote: false, at: Date.now(), key: "t:b" });
    assert.equal(await fish.drain(), 1);
    assert.equal("itemIntervalMs" in received[1]!, false, "普通消息不带 itemIntervalMs 键");
  } finally {
    await fish.close();
  }
});

test("installDrain：sending 队首的中断窗口覆盖首条全局配速 + 板块间跨度 + 15s 余量（60s 配速 × 5 板块：50s 不丢、88s 才丢）", async () => {
  const T0 = 1_700_000_000_000;
  let clock = T0;
  const emitted: string[] = [];
  let emitImpl: (payload: DrainPayload) => Promise<void> = async () => {
    throw new Error("send uncertain");
  };
  const fish = await openDrainFish(60, () => clock, (payload) => emitImpl(payload));
  const originalError = console.error;
  const originalLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    const conv = await fish.group("qq:group:9");
    const items = ["A1", "A2", "A3", "A4", "A5"];
    await fish.enqueue(conv.id, { items, itemIntervalMs: 3000, quote: false, at: T0, key: "t:a" });
    assert.equal(await fish.drain(), 0, "发送异常：多板块队首停在 sending 不重试");

    // 60_000（首条全局配速）+ 12_000（4 × 3s 板块间跨度）+ 15_000 = 87_000ms 内都算合法发送窗口
    clock = T0 + 50_000;
    emitImpl = async (payload) => {
      emitted.push(payload.key);
    };
    await fish.enqueue(conv.id, { items: ["B"], quote: false, at: clock, key: "t:b" });
    assert.equal(await fish.drain(), 0, "age 50s 仍在 87s 窗口内：不得提前误丢正在发送的多板块队首");
    assert.deepEqual(emitted, [], "窗口内不得有任何后续发送");

    clock = T0 + 88_000;
    assert.equal(await fish.drain(), 1, "age 88s 超出 87s 窗口：队首按中断丢弃，B 发出");
    assert.deepEqual(emitted, ["t:b"], "中断的队首不重发；只发 B");
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await fish.close();
  }
});

test("installDrain：全局配速 0s 时 10 板块的中断窗口为 27s + 15s = 42s（35s 不丢、43s 才丢）", async () => {
  const T0 = 1_700_000_000_000;
  let clock = T0;
  const emitted: string[] = [];
  let emitImpl: (payload: DrainPayload) => Promise<void> = async () => {
    throw new Error("send uncertain");
  };
  const fish = await openDrainFish(0, () => clock, (payload) => emitImpl(payload));
  const originalError = console.error;
  const originalLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    const conv = await fish.group("qq:group:9");
    const items = Array.from({ length: 10 }, (_, i) => `A${i + 1}`);
    await fish.enqueue(conv.id, { items, itemIntervalMs: 3000, quote: false, at: T0, key: "t:a" });
    assert.equal(await fish.drain(), 0, "发送异常：队首停在 sending 不重试");

    clock = T0 + 35_000;
    emitImpl = async (payload) => {
      emitted.push(payload.key);
    };
    await fish.enqueue(conv.id, { items: ["B"], quote: false, at: clock, key: "t:b" });
    assert.equal(await fish.drain(), 0, "age 35s 超过基础 30s 但仍在 42s 窗口内：不丢队首");
    assert.deepEqual(emitted, []);

    clock = T0 + 43_000;
    assert.equal(await fish.drain(), 1, "age 43s 超出 42s 窗口：队首按中断丢弃，B 发出");
    assert.deepEqual(emitted, ["t:b"]);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await fish.close();
  }
});
