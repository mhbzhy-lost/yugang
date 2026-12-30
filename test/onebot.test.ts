/**
 * 裸 @ 修复：
 *  - 只 @ 不带字的消息不再被丢弃，以最小占位文本进闸（进 chatlog 与 user message）
 *  - 非 @ 的空文本维持丢弃
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OneBot,
  parseEvent,
  promoteDegradedSelfMentions,
  completeAtNames,
  fillAtName,
  buildGroupTextSegments,
  buildGroupImageSegments,
  type IncomingMessage,
  type OneBotOptions,
  type OneBotEvent,
  type OneBotSegment,
} from "../src/qq/onebot.ts";

const SELF = 1000;

function frame(message: OneBotEvent["message"]): OneBotEvent {
  return {
    post_type: "message",
    message_type: "group",
    group_id: 42,
    user_id: 2000,
    message_id: 7,
    sender: { nickname: "张三" },
    message,
  };
}

test("裸 @（只 @ 不带字）不丢弃，占位文本进链路", () => {
  const parsed = parseEvent(frame([{ type: "at", data: { qq: SELF } }, { type: "text", data: { text: "" } }]), SELF);
  assert.ok(parsed, "裸 @ 被丢了，用户观感是鱼不理人");
  assert.equal(parsed.mentionsBot, true);
  assert.ok(parsed.text.trim().length > 0, "占位文本不能是空的，否则后面还是被当空消息丢掉");
  assert.match(parsed.text, /@/);
});

test("非 @ 的空文本维持丢弃", () => {
  const empty = parseEvent(frame([{ type: "text", data: { text: "   " } }]), SELF);
  assert.equal(empty, null);

  // @ 了别人（不是鱼）的空文本也不进
  const other = parseEvent(frame([{ type: "at", data: { qq: 9999 } }, { type: "text", data: { text: "" } }]), SELF);
  assert.equal(other, null);
});

test("带正文的 @ 行为不变", () => {
  const parsed = parseEvent(frame([{ type: "at", data: { qq: SELF } }, { type: "text", data: { text: " 在吗" } }]), SELF);
  assert.ok(parsed);
  assert.equal(parsed.mentionsBot, true);
  assert.equal(parsed.text, "在吗");
});

test("@号码补昵称只改自己那个占位，不碰数字前缀相同的别人", () => {
  // @12 的号码是 @123 的前缀：不能把 @123 也改成 @张三(12)3
  assert.equal(fillAtName("@12 和 @123 都在", "12", "张三"), "@张三(12) 和 @123 都在");
  // 昵称里带 $& / $1 不能被当成替换模式（字符串模板 replace 会吃掉它们）
  assert.equal(fillAtName("@77 来", "77", "$&老哥"), "@$&老哥(77) 来");
  // 非法号码原样返回
  assert.equal(fillAtName("@all 集合", "all", "全体成员"), "@all 集合");
});

test("completeAtNames：名单里有的才补，空名 / @全体 / 非法号码跳过", async () => {
  const parsed = parseEvent(
    frame([
      { type: "at", data: { qq: 12 } },
      { type: "at", data: { qq: "all" } },
      { type: "text", data: { text: " 看 @123" } },
    ]),
    SELF,
  );
  assert.ok(parsed);
  await completeAtNames(parsed, (qq) => (qq === "12" ? " 张三 " : undefined));
  assert.match(parsed.text, /@张三\(12\)/, "合法号码应该补上昵称");
  assert.match(parsed.text, /@123/, "号码前缀相同的别人不能被改掉");
  assert.match(parsed.text, /@全体成员/, "@全体 保持标记");
  assert.equal(parsed.atOtherNames?.[0], "张三");
  assert.equal(parsed.mentions?.find((m) => m.qq === "12")?.name, "张三");

  const unknown = parseEvent(frame([{ type: "at", data: { qq: 12 } }, { type: "text", data: { text: " 你好" } }]), SELF);
  assert.ok(unknown);
  const before = unknown.text;
  await completeAtNames(unknown, () => "   ");
  assert.equal(unknown.text, before, "空名不能把正文改成 @(12)");
});

test("buildGroupTextSegments：主动 @ 后自动补空格与正文分隔，多 @ 间也隔开且不重复补", () => {
  assert.deepEqual(buildGroupTextSegments("你好"), [{ type: "text", data: { text: "你好" } }]);
  assert.deepEqual(buildGroupTextSegments("你好", { mentions: ["123"] }), [
    { type: "at", data: { qq: "123" } },
    { type: "text", data: { text: " 你好" } },
  ]);
  assert.deepEqual(buildGroupTextSegments(" 你好", { mentions: ["123"] }), [
    { type: "at", data: { qq: "123" } },
    { type: "text", data: { text: " 你好" } },
  ]);
  assert.deepEqual(buildGroupTextSegments("开黑", { quote: 99, mentions: ["123", "456"] }), [
    { type: "reply", data: { id: "99" } },
    { type: "at", data: { qq: "123" } },
    { type: "text", data: { text: " " } },
    { type: "at", data: { qq: "456" } },
    { type: "text", data: { text: " 开黑" } },
  ]);
});

test("buildGroupImageSegments：带 @ 发图时每个 @ 后补空格再接图片段", () => {
  assert.deepEqual(buildGroupImageSegments("AAAA", { quote: 7, mentions: ["123", "456"] }), [
    { type: "reply", data: { id: "7" } },
    { type: "at", data: { qq: "123" } },
    { type: "text", data: { text: " " } },
    { type: "at", data: { qq: "456" } },
    { type: "text", data: { text: " " } },
    { type: "image", data: { file: "base64://AAAA" } },
  ]);
});

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static onCreate?: (ws: MockWebSocket, index: number) => void;
  readyState = 0; // CONNECTING
  url: string;
  sent: string[] = [];
  closed = false;
  onSend?: (raw: string, ws: MockWebSocket) => void;
  #listeners = new Map<string, Set<(event: any) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    MockWebSocket.onCreate?.(this, MockWebSocket.instances.length - 1);
  }

  addEventListener(type: string, listener: (event: any) => void, options?: { once?: boolean }): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    if (options?.once) {
      const wrapped = (event: any) => {
        set!.delete(wrapped);
        listener(event);
      };
      set.add(wrapped);
    } else {
      set.add(listener);
    }
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(raw: string): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    this.sent.push(raw);
    this.onSend?.(raw, this);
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

  failConnect(): void {
    this.readyState = 3;
    this.emit("error", new Error("connect failed"));
    this.emit("close", {});
  }

  emit(type: string, event: any): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

async function withMockWebSocket<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.WebSocket;
  MockWebSocket.instances = [];
  MockWebSocket.onCreate = undefined;
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  try {
    return await fn();
  } finally {
    MockWebSocket.onCreate = undefined;
    globalThis.WebSocket = original;
  }
}

async function advanceTimers(t: test.TestContext, ms: number, step = 100): Promise<void> {
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  await flush();
  let remaining = ms;
  while (remaining > 0) {
    const chunk = Math.min(step, remaining);
    t.mock.timers.tick(chunk);
    remaining -= chunk;
    await flush();
  }
}

test("首次 connect 连不上按原样 reject，不触发重连", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  await withMockWebSocket(async () => {
    let reconnected = 0;
    MockWebSocket.onCreate = (ws) => {
      queueMicrotask(() => ws.failConnect());
    };
    const bot = new OneBot("ws://fake", undefined, undefined, {
      onReconnect: () => {
        reconnected++;
      },
    });
    await assert.rejects(bot.connect(), /连不上 OneBot WebSocket/);
    await advanceTimers(t, 60_000, 1_000);
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(reconnected, 0);
    bot.close();
  });
});

test("首次连上后断线按指数退避重连并触发 onReconnect，不并发建多条 WS，close 后停机", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  await withMockWebSocket(async () => {
    let reconnected = 0;
    MockWebSocket.onCreate = (ws, idx) => {
      if (idx === 0) queueMicrotask(() => ws.open());
      else if (idx === 1 || idx === 2) queueMicrotask(() => ws.failConnect());
      else queueMicrotask(() => ws.open());
    };
    const bot = new OneBot("ws://fake", undefined, undefined, {
      onReconnect: () => {
        reconnected++;
      },
    });
    await bot.connect();
    assert.equal(MockWebSocket.instances.length, 1);

    // 首次连上后断开，连续重复触发 close 也不得并发创建多个 WS
    const ws0 = MockWebSocket.instances[0]!;
    ws0.readyState = 3;
    ws0.emit("close", {});
    ws0.emit("close", {});

    // 未满 1s 前不应发起重连
    await advanceTimers(t, 900);
    assert.equal(MockWebSocket.instances.length, 1);

    // 第 1 次重连：1s + jitter (< 1.2s)
    await advanceTimers(t, 400);
    assert.equal(MockWebSocket.instances.length, 2);

    // 第 1 次重连失败后，第 2 次退避为 2s + jitter（至少 2s，在 1.5s 时不应重连）
    await advanceTimers(t, 1_500);
    assert.equal(MockWebSocket.instances.length, 2);
    await advanceTimers(t, 1_200);
    assert.equal(MockWebSocket.instances.length, 3);

    // 第 2 次失败后，第 3 次退避 4s + jitter 后成功打开
    await advanceTimers(t, 5_000);
    assert.equal(MockWebSocket.instances.length, 4);
    assert.equal(reconnected, 1);

    // 显式 close() 后再推进时间也不会重连
    bot.close();
    await advanceTimers(t, 120_000, 1_000);
    assert.equal(MockWebSocket.instances.length, 4);
  });
});

test("heartbeatTimeoutMs 超时发 get_status 探测，失败时主动断链并触发重连", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  await withMockWebSocket(async () => {
    let reconnected = 0;
    const actions: string[] = [];
    MockWebSocket.onCreate = (ws, idx) => {
      ws.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string };
        actions.push(req.action);
        // 第一个 socket 对 get_status 装死不回（模拟半开）
      };
      if (idx === 0 || idx === 1) queueMicrotask(() => ws.open());
    };
    const bot = new OneBot("ws://fake", undefined, undefined, {
      heartbeatTimeoutMs: 1_000,
      onReconnect: () => {
        reconnected++;
      },
    });
    await bot.connect();

    // 900ms 收到 meta_event 刷新活跃时间，不应触发断链
    await advanceTimers(t, 900);
    MockWebSocket.instances[0]!.emit("message", {
      data: JSON.stringify({ post_type: "meta_event", meta_event_type: "heartbeat", self_id: 1000 }),
    });
    await advanceTimers(t, 500);
    assert.equal(actions.length, 0);

    // 再静默超过 heartbeatTimeoutMs，触发 get_status 探测
    await advanceTimers(t, 1_000);
    assert.ok(actions.includes("get_status"), "超时后应发 get_status 探测");

    // 探测超时失败 -> 主动关闭旧连接并进入重连
    await advanceTimers(t, 3_000);
    assert.ok(MockWebSocket.instances.length >= 2, "探测失败后应重连新建 WebSocket");
    assert.equal(reconnected, 1);
    bot.close();
  });
});

test("含 null 消息段与抛错帧不产生 UnhandledPromiseRejection", async () => {
  const rejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const parsed = parseEvent(
      frame([null as unknown as OneBotEvent["message"] & object, { type: "text", data: { text: "正常正文" } }] as unknown as OneBotEvent["message"]),
      SELF,
    );
    assert.ok(parsed);
    assert.equal(parsed.text, "正常正文");

    await withMockWebSocket(async () => {
      MockWebSocket.onCreate = (ws) => queueMicrotask(() => ws.open());
      const bot = new OneBot("ws://fake");
      bot.onMessage(() => {
        throw new Error("handler_boom");
      });
      await bot.connect();
      const ws = MockWebSocket.instances[0]!;
      ws.emit("message", { data: "null" });
      ws.emit("message", {
        data: JSON.stringify({
          post_type: "message",
          message_type: "group",
          group_id: 42,
          user_id: 2000,
          message_id: 9,
          self_id: SELF,
          message: [null, { type: "text", data: { text: "触发异常" } }],
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      bot.close();
    });

    assert.equal(rejections.length, 0, `不应产生 unhandledRejection: ${String(rejections[0])}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("未连接时 sendGroup 抛出带 notSent=true 的错误", async () => {
  const bot = new OneBot("ws://fake");
  await assert.rejects(
    bot.sendGroup(42, ["你好"]),
    (err: unknown) => err instanceof Error && (err as { notSent?: boolean }).notSent === true,
  );
});

test("shouldDownloadMedia 返回 false 时不下载入站图片", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-media-"));
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
  }) as typeof fetch;
  try {
    await withMockWebSocket(async () => {
      MockWebSocket.onCreate = (ws) => queueMicrotask(() => ws.open());
      const bot = new OneBot("ws://fake", undefined, dir, {
        shouldDownloadMedia: (f) => f.group_id === 42,
      });
      const received: string[] = [];
      bot.onMessage((msg) => received.push(msg.text));
      await bot.connect();
      const ws = MockWebSocket.instances[0]!;
      ws.emit("message", {
        data: JSON.stringify({
          post_type: "message",
          message_type: "group",
          group_id: 99,
          user_id: 2000,
          self_id: SELF,
          message: [
            { type: "image", data: { url: "https://example.test/a.png" } },
            { type: "text", data: { text: " 看图" } },
          ],
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetchCount, 0);
      assert.equal(received.length, 1);
      assert.ok(!received[0]!.includes("inbound/"));
      bot.close();
    });
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#memberName 并发调用合并为单次 get_group_member_list，失败不写入 5 分钟缓存", async () => {
  await withMockWebSocket(async () => {
    let rpcCount = 0;
    let shouldFailGroup99 = true;
    MockWebSocket.onCreate = (ws) => {
      ws.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string; echo: string; params: { group_id: number } };
        if (req.action === "get_group_member_list") {
          rpcCount++;
          if (req.params.group_id === 42) {
            setTimeout(() => {
              ws.emit("message", {
                data: JSON.stringify({
                  echo: req.echo,
                  retcode: 0,
                  data: [
                    { user_id: 111, nickname: "甲" },
                    { user_id: 222, nickname: "乙" },
                  ],
                }),
              });
            }, 15);
          } else {
            queueMicrotask(() => {
              if (shouldFailGroup99) {
                ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: -1 }) });
              } else {
                ws.emit("message", {
                  data: JSON.stringify({
                    echo: req.echo,
                    retcode: 0,
                    data: [{ user_id: 333, nickname: "丙" }],
                  }),
                });
              }
            });
          }
        }
      };
      queueMicrotask(() => ws.open());
    };

    const bot = new OneBot("ws://fake");
    const texts: string[] = [];
    bot.onMessage((m) => texts.push(m.text));
    await bot.connect();
    const ws = MockWebSocket.instances[0]!;

    // 同一群两条并发消息同时触发查名片，只应发 1 次 get_group_member_list
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        self_id: SELF,
        message: [{ type: "at", data: { qq: 111 } }, { type: "text", data: { text: " hi" } }],
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2001,
        self_id: SELF,
        message: [{ type: "at", data: { qq: 222 } }, { type: "text", data: { text: " yo" } }],
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rpcCount, 1);
    assert.ok(texts.some((t) => t.includes("@甲(111)")));
    assert.ok(texts.some((t) => t.includes("@乙(222)")));

    // group 99 首次 RPC 失败后，第二次仍应重查而不命中空缓存
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 99,
        user_id: 2000,
        self_id: SELF,
        message: [{ type: "at", data: { qq: 333 } }, { type: "text", data: { text: " first" } }],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    shouldFailGroup99 = false;
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 99,
        user_id: 2000,
        self_id: SELF,
        message: [{ type: "at", data: { qq: 333 } }, { type: "text", data: { text: " second" } }],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rpcCount, 3);
    assert.ok(texts.some((t) => t.includes("@丙(333)")));
    bot.close();
  });
});

test("sendImageGroup 在 #pacedSend 配速等待完成后才读取文件并发送", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-img-"));
  const file1 = join(dir, "1.png");
  const file2 = join(dir, "2.png");
  writeFileSync(file1, Buffer.from("first"));
  try {
    await withMockWebSocket(async () => {
      const sentBodies: string[] = [];
      MockWebSocket.onCreate = (ws) => {
        ws.onSend = (raw) => {
          const req = JSON.parse(raw) as { echo: string; params: { message: unknown } };
          sentBodies.push(JSON.stringify(req.params.message));
          queueMicrotask(() => {
            ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: 0, data: { message_id: 1 } }) });
          });
        };
        queueMicrotask(() => ws.open());
      };

      const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0.06 });
      await bot.connect();
      await bot.sendImageGroup(42, file1);

      // 第二张图片在调用前尚未落盘，在配速等待期间写入：若提前 readFileSync 会直接 ENOENT
      const p2 = bot.sendImageGroup(42, file2);
      const writeTimer = setTimeout(() => {
        writeFileSync(file2, Buffer.from("second"));
      }, 15);
      try {
        await p2;
      } finally {
        clearTimeout(writeTimer);
      }

      assert.equal(sentBodies.length, 2);
      assert.ok(sentBodies[1]!.includes(Buffer.from("second").toString("base64")));
      bot.close();
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sendFileGroup / sendFilePrivate 走 upload_*_file：base64:// 传内容，name 缺省为路径末段文件名，显式 name 优先", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-file-"));
  const file = join(dir, "big.png");
  const content = Buffer.from("file-payload");
  writeFileSync(file, content);
  try {
    await withMockWebSocket(async () => {
      const requests: { action: string; params: Record<string, unknown> }[] = [];
      MockWebSocket.onCreate = (ws) => {
        ws.onSend = (raw) => {
          const req = JSON.parse(raw) as { action: string; params: Record<string, unknown>; echo: string };
          requests.push({ action: req.action, params: req.params });
          queueMicrotask(() => {
            ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: 0, data: null }) });
          });
        };
        queueMicrotask(() => ws.open());
      };

      const sentKeys: string[] = [];
      const bot = new OneBot("ws://fake", undefined, undefined, { onSent: (chatKey) => sentKeys.push(chatKey) });
      await bot.connect();
      await bot.sendFileGroup(42, file);
      await bot.sendFileGroup(42, file, "自定义 名字.png");
      await bot.sendFilePrivate(2000, file);
      bot.close();

      const base64 = `base64://${content.toString("base64")}`;
      assert.deepEqual(requests, [
        { action: "upload_group_file", params: { group_id: 42, file: base64, name: "big.png" } },
        { action: "upload_group_file", params: { group_id: 42, file: base64, name: "自定义 名字.png" } },
        { action: "upload_private_file", params: { user_id: 2000, file: base64, name: "big.png" } },
      ]);
      assert.deepEqual(sentKeys, ["qq:group:42", "qq:group:42", "qq:private:2000"], "文件也是一条物理消息：发送成功触发 onSent");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 引用「文件形式发来的图片」的水合（31683fb：>6 MiB PNG 经 upload_*_file 以 file 段发出，get_msg 里只有 file 段）----

type Rpc = { action: string; params: Record<string, unknown> };
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** downloadImage 的落盘名：毫秒时间戳-6 位十六进制随机串 + 魔数认出的真实扩展名。 */
const INBOUND_REF = /^inbound\/\d+-[0-9a-f]{6}\.png$/;

/** 引用水合共用的协议端 mock：get_msg 回 given quoted 段（发送者张三）；其余接口由 respond 决定 data
 *  （返回 undefined = retcode -1 失败）。记录全部 RPC，fn 返回后自动 close。 */
async function withReplyBot<T>(
  mediaRoot: string,
  quoted: unknown[],
  respond: (rpc: Rpc) => unknown,
  fn: (ctx: { bot: OneBot; ws: MockWebSocket; rpcs: Rpc[] }) => Promise<T>,
): Promise<T> {
  const rpcs: Rpc[] = [];
  return withMockWebSocket(async () => {
    let ws!: MockWebSocket;
    MockWebSocket.onCreate = (socket) => {
      ws = socket;
      socket.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string; params: Record<string, unknown>; echo: string };
        rpcs.push({ action: req.action, params: req.params });
        const data = req.action === "get_msg" ? { sender: { nickname: "张三", user_id: 2000 }, message: quoted } : respond(req);
        queueMicrotask(() => {
          ws.emit("message", {
            data: JSON.stringify(data === undefined ? { echo: req.echo, retcode: -1 } : { echo: req.echo, retcode: 0, data }),
          });
        });
      };
      queueMicrotask(() => socket.open());
    };
    const bot = new OneBot("ws://fake", undefined, mediaRoot, { lookup: publicLookup() });
    await bot.connect();
    try {
      return await fn({ bot, ws, rpcs });
    } finally {
      bot.close();
    }
  });
}

/** 发一条「回复消息 #100」的入站帧（群 42 或私聊），触发引用水合。 */
function emitReply(ws: MockWebSocket, messageType: "group" | "private", text: string): void {
  ws.emit("message", {
    data: JSON.stringify({
      post_type: "message",
      message_type: messageType,
      ...(messageType === "group" ? { group_id: 42 } : {}),
      user_id: 2000,
      message_id: 7,
      self_id: SELF,
      message: [{ type: "reply", data: { id: "100" } }, { type: "text", data: { text } }],
    }),
  });
}

/** 把全局 fetch 换成回给定字节的 mock，记录请求过的 URL（String(URL) 即 href）。 */
function mockFetchBytes(bytes: Uint8Array): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: unknown) => {
    calls.push(String(input));
    return Promise.resolve(new Response(bytes, { status: 200 }));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** 轮询到 probe 有值为止：引用水合是「多次 RPC → 下载 → 落盘」的异步链，固定 sleep 在慢机器上会抖。 */
async function waitFor<T>(probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("引用文件形式的图片（群聊 .png file 段）：get_group_file_url 取链 → 有界下载落盘 → quoted.images 非空", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-quote-file-"));
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    await withReplyBot(
      dir,
      [{ type: "file", data: { file_id: "/deadbeef-1234", file_name: "big.png", file_size: "7340032", busid: 102 } }],
      (rpc) => (rpc.action === "get_group_file_url" ? { url: "https://files.test/big.png" } : undefined),
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "/meta");
        const msg = await waitFor(() => received[0]);

        assert.deepEqual(
          rpcs,
          [
            { action: "get_msg", params: { message_id: "100" } },
            { action: "get_group_file_url", params: { group_id: 42, file_id: "/deadbeef-1234", busid: 102 } },
          ],
          "群消息且有 file_id：走 get_group_file_url（合法数字 busid 带上），不碰 get_file",
        );
        assert.deepEqual(fetchMock.calls, ["https://files.test/big.png"]);
        assert.equal(msg.quoted?.images.length, 1, "quoted.images 为空时 /meta 只能回用法提示");
        assert.match(msg.quoted!.images[0]!, INBOUND_REF, "按魔数认出的真实格式落盘");
        assert.deepEqual([...readFileSync(join(dir, msg.quoted!.images[0]!))], [...PNG_BYTES]);
      },
    );
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("引用文件形式的图片（私聊 .PNG file 段）：无群上下文直接 get_file 取链 → 落盘 → quoted.images 非空", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-quote-file-"));
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    await withReplyBot(
      dir,
      [{ type: "file", data: { file_id: "xyz-uuid", file_name: "big.PNG", file_size: "7340032" } }],
      (rpc) => (rpc.action === "get_file"
        ? { file: "/cache/xyz-uuid", url: "https://files.test/private-big.png", file_name: "big.PNG" }
        : undefined),
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "private", "/meta");
        const msg = await waitFor(() => received[0]);

        assert.deepEqual(
          rpcs,
          [
            { action: "get_msg", params: { message_id: "100" } },
            { action: "get_file", params: { file_id: "xyz-uuid" } },
          ],
          "私聊没有 group_id：不碰 get_group_file_url；get_file 有 file_id 就传 file_id（本地缓存路径 file 不可读时用 url）",
        );
        assert.deepEqual(fetchMock.calls, ["https://files.test/private-big.png"]);
        assert.equal(msg.quoted?.images.length, 1, "扩展名大小写不敏感");
        assert.match(msg.quoted!.images[0]!, INBOUND_REF);
        assert.ok(existsSync(join(dir, msg.quoted!.images[0]!)));
      },
    );
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("引用消息里的 face / mface 按段序经表情真源表还原进 quoted.text（[笑哭] / [动画表情：滑稽]），空白折叠后截 ≤ 200 码点", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-quote-face-"));
  try {
    await withReplyBot(
      dir,
      [
        { type: "text", data: { text: "看这个" } },
        { type: "face", data: { id: "182" } },
        { type: "mface", data: { summary: "[滑稽]" } },
        { type: "text", data: { text: "  哈\n哈  " } },
        { type: "face", data: { id: "9999" } },
        { type: "mface", data: { emoji_id: "a" } },
      ],
      () => undefined,
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "收到");
        const msg = await waitFor(() => received[0]);
        assert.deepEqual(rpcs.map((r) => r.action), ["get_msg"], "表情不取链、不下载");
        assert.equal(msg.quoted?.text, "看这个 [笑哭] [动画表情：滑稽] 哈 哈 [表情#9999] [动画表情]", "按段序原位还原，未收录 id 回退 [表情#id]");
        assert.deepEqual(readdirSync(dir), [], "表情不落盘");
      },
    );
    // 截断：被引正文超过 200 码点时按码点安全截断（不切断代理对），表情同样受 200 上限约束，截后不留悬空空白
    await withReplyBot(
      dir,
      [{ type: "text", data: { text: "锅".repeat(199) } }, { type: "face", data: { id: "182" } }, { type: "text", data: { text: "尾" } }],
      () => undefined,
      async ({ bot, ws }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "收到");
        const msg = await waitFor(() => received[0]);
        assert.equal([...(msg.quoted?.text ?? "")].length, 199, "199 字 + 空格 + [笑哭] 共 204 码点 → 截 200 后 trim 回 199 字");
        assert.equal(msg.quoted?.text, "锅".repeat(199));
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("引用非图片文件（.mp4 / .pdf / .zip 的 file 段）不会被当成图片：不取链、不下载，引用正文照常水合", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-quote-file-"));
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    await withReplyBot(
      dir,
      [
        { type: "file", data: { file_id: "v1", name: "clip.mp4", busid: 102 } },
        { type: "file", data: { file_id: "p1", file_name: "doc.pdf" } },
        { type: "file", data: { file_id: "z1", file: "pack.zip" } },
        { type: "text", data: { text: "附件在此" } },
      ],
      () => ({ url: "https://files.test/must-not-be-used" }),
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "收到");
        const msg = await waitFor(() => received[0]);

        assert.deepEqual(rpcs.map((r) => r.action), ["get_msg"], "非图片文件不取链");
        assert.deepEqual(fetchMock.calls, [], "非图片文件不下载");
        assert.deepEqual(msg.quoted?.images, []);
        assert.equal(msg.quoted?.text, "附件在此");
        assert.deepEqual(readdirSync(dir), [], "mediaRoot 下不该有任何落盘");
      },
    );
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("引用文件形式图片取链失败优雅降级：get_group_file_url 失败回退 get_file，二者都失败只丢这一张；不抛异常、引用其余信息照常水合", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-quote-file-"));
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    await withReplyBot(
      dir,
      [
        { type: "text", data: { text: "大图来了" } },
        { type: "file", data: { file_id: "dead-id", file_name: "dead.png", busid: 102 } },
        // 第二张用 id 代替 file_id、不带 busid，且文件名是 .jpg：取链靠回退，落盘仍按魔数认成 png
        { type: "file", data: { id: "fallback-id", name: "fallback.jpg" } },
      ],
      (rpc) => {
        if (rpc.action === "get_group_file_url") return undefined; // 一律 retcode -1
        if (rpc.action === "get_file" && rpc.params.file_id === "fallback-id") return { url: "https://files.test/fallback.jpg" };
        return undefined;
      },
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "/meta");
        const msg = await waitFor(() => received[0]);

        assert.deepEqual(
          rpcs,
          [
            { action: "get_msg", params: { message_id: "100" } },
            { action: "get_group_file_url", params: { group_id: 42, file_id: "dead-id", busid: 102 } },
            { action: "get_file", params: { file_id: "dead-id" } },
            { action: "get_group_file_url", params: { group_id: 42, file_id: "fallback-id" } },
            { action: "get_file", params: { file_id: "fallback-id" } },
          ],
          "群消息先 get_group_file_url，失败回退 get_file；没有 busid 就不带",
        );
        assert.deepEqual(fetchMock.calls, ["https://files.test/fallback.jpg"], "都失败的那张不下载，也不影响后一张回退取链");
        assert.equal(msg.quoted?.images.length, 1);
        assert.match(msg.quoted!.images[0]!, INBOUND_REF, "文件名叫 .jpg，魔数是 PNG 就按 png 落盘");
        assert.equal(msg.quoted?.text, "大图来了", "取链失败不能把引用正文打回空壳（外层 catch 的降级形状）");
        assert.equal(msg.quoted?.nickname, "张三");
        assert.equal(msg.quoted?.id, "100");
      },
    );
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- NapCat 退化文本 @ 段兜底与实时身份（群名片/昵称/QQ号）匹配 ----

test("promoteDegradedSelfMentions：识别独立段与段内 @ 自己，排除前缀撞车、邮箱与 @ 别人", () => {
  // 1. NapCat 实测退化形态：reply + 独立文本段 "@Loji" + 正文段
  const promoted1 = promoteDegradedSelfMentions(
    [
      { type: "reply", data: { id: "2088645119" } },
      { type: "text", data: { text: "@Loji" } },
      { type: "text", data: { text: " 你这句话是不是看了记忆召回" } },
    ],
    SELF,
    ["Loji"],
  );
  assert.equal(promoted1.promoted, true);
  const parsed1 = parseEvent(frame(promoted1.segments), SELF);
  assert.ok(parsed1);
  assert.equal(parsed1.mentionsBot, true);
  assert.equal(parsed1.text, "你这句话是不是看了记忆召回");
  assert.deepEqual(parsed1.mentions, [{ qq: String(SELF), name: "Loji", kind: "bot" }]);

  // 2. 裸退化 "@Loji" 与 "@Loji ?" 均不能被 parseEvent 的纯标点过滤丢弃
  const bare = promoteDegradedSelfMentions([{ type: "text", data: { text: "@Loji" } }], SELF, ["Loji"]);
  assert.equal(bare.promoted, true);
  const parsedBare = parseEvent(frame(bare.segments), SELF);
  assert.ok(parsedBare);
  assert.equal(parsedBare.mentionsBot, true);
  assert.equal(parsedBare.text, "（被 @ 了一下，没说话）");

  const qmark = promoteDegradedSelfMentions(
    [{ type: "text", data: { text: "@Loji" } }, { type: "text", data: { text: " ?" } }],
    SELF,
    ["Loji"],
  );
  const parsedQmark = parseEvent(frame(qmark.segments), SELF);
  assert.ok(parsedQmark);
  assert.equal(parsedQmark.mentionsBot, true);
  assert.equal(parsedQmark.text, "?");

  // 3. 合并单段、标点紧随、含正则特殊字符的名片均能匹配
  const merged = promoteDegradedSelfMentions(
    [{ type: "text", data: { text: "请问 @[鱼](v2)，这怎么算？" } }],
    SELF,
    ["[鱼](v2)"],
  );
  assert.equal(merged.promoted, true);
  const parsedMerged = parseEvent(frame(merged.segments), SELF);
  assert.ok(parsedMerged);
  assert.equal(parsedMerged.mentionsBot, true);
  assert.equal(parsedMerged.text, "请问 ，这怎么算？");

  // 4. 负例：前缀撞车（@Loji2 / @Loji_2 / @Loji-bot / @Loji.dev）、邮箱（foo@Loji）、@ 别人一律不误判
  for (const text of ["@Loji2 你好", "@Loji_2 你好", "@Loji-bot 你好", "@Loji.dev 你好", "foo@Loji 你好", "@张三 你好"]) {
    const neg = promoteDegradedSelfMentions([{ type: "text", data: { text } }], SELF, ["Loji"]);
    assert.equal(neg.promoted, false, `不应把「${text}」误判成 @ 自己`);
  }
});

test("OneBot 入站实时匹配退化文本 @：纯引用不带 @ 不算，改群名片和换 QQ 号均实时生效且防 @ 别人刷 RPC", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  await withMockWebSocket(async () => {
    let currentCard = "Loji";
    let currentNick = "小鱼";
    let memberInfoCalls = 0;
    let failMemberInfo = false;
    MockWebSocket.onCreate = (ws) => {
      ws.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string; params: Record<string, unknown>; echo: string };
        queueMicrotask(() => {
          if (req.action === "get_msg") {
            // 被引消息来自鱼自己（fromSelf = true）
            ws.emit("message", {
              data: JSON.stringify({
                echo: req.echo,
                retcode: 0,
                data: {
                  sender: { nickname: currentCard, user_id: SELF },
                  message: [{ type: "text", data: { text: "我之前说过的话" } }],
                },
              }),
            });
            return;
          }
          if (req.action === "get_group_member_info") {
            memberInfoCalls++;
            if (failMemberInfo) {
              ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: -1 }) });
            } else {
              ws.emit("message", {
                data: JSON.stringify({
                  echo: req.echo,
                  retcode: 0,
                  data: { card: currentCard, nickname: currentNick, user_id: req.params.user_id },
                }),
              });
            }
            return;
          }
          if (req.action === "get_login_info") {
            ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: -1 }) });
            return;
          }
          ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: 0, data: null }) });
        });
      };
      queueMicrotask(() => ws.open());
    };

    const bot = new OneBot("ws://fake");
    const received: IncomingMessage[] = [];
    bot.onMessage((m) => received.push(m));
    await bot.connect();
    const ws = MockWebSocket.instances[0]!;
    const flush = async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve();
    };

    // 1. 纯引用鱼的消息但不带 @：不触发查名片，mentionsBot 必须为 false
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 1,
        self_id: SELF,
        message: [{ type: "reply", data: { id: "100" } }, { type: "text", data: { text: "纯引用不艾特" } }],
      }),
    });
    await flush();
    assert.equal(received.length, 1);
    assert.equal(received[0]!.mentionsBot, false, "纯引用不带 @ 不能算被 @");
    assert.equal(received[0]!.quoted?.fromSelf, true);
    assert.equal(memberInfoCalls, 0, "不含 @ 的消息不应多发 get_group_member_info");

    // 2. 退化文本段 "@Loji" + 引用：实时查群名片并命中 mentionsBot = true
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 2,
        self_id: SELF,
        message: [
          { type: "reply", data: { id: "100" } },
          { type: "text", data: { text: "@Loji" } },
          { type: "text", data: { text: " 你看得到我吗" } },
        ],
      }),
    });
    await flush();
    assert.equal(received.length, 2);
    assert.equal(received[1]!.mentionsBot, true);
    assert.equal(received[1]!.text, "你看得到我吗");
    assert.equal(memberInfoCalls, 1);

    // 3. 刚改了群名片 "Loji" → "雪绒鱼"：紧接着发 "@雪绒鱼" 未命中旧缓存，应立即 no_cache 刷新并命中
    currentCard = "雪绒鱼";
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 3,
        self_id: SELF,
        message: [{ type: "text", data: { text: "@雪绒鱼" } }, { type: "text", data: { text: " 新名字测试" } }],
      }),
    });
    await flush();
    assert.equal(received.length, 3);
    assert.equal(received[2]!.mentionsBot, true, "改名片后首次 @ 新名片应实时刷新并命中");
    assert.equal(received[2]!.text, "新名字测试");
    assert.equal(memberInfoCalls, 2);

    // 4. 10 秒节流期内发 @别人：不再重复刷 get_group_member_info，且 mentionsBot 为 false
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 4,
        self_id: SELF,
        message: [{ type: "text", data: { text: "@路人甲" } }, { type: "text", data: { text: " 吃了吗" } }],
      }),
    });
    await flush();
    assert.equal(received.length, 4);
    assert.equal(received[3]!.mentionsBot, false);
    assert.equal(memberInfoCalls, 2, "节流期内未命中的 @别人 不得刷 RPC");

    // 5. 换了 QQ 号（self_id 变更）且 RPC 失败时：旧缓存自动失效，仍可直接匹配 @新QQ号
    const NEW_SELF = 20269999;
    failMemberInfo = true;
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 5,
        self_id: NEW_SELF,
        message: [{ type: "text", data: { text: `@${NEW_SELF}` } }, { type: "text", data: { text: " 换号了" } }],
      }),
    });
    await flush();
    assert.equal(received.length, 5);
    assert.equal(received[4]!.mentionsBot, true, "换 QQ 号后 @新QQ号 即使查名片失败也应命中");
    assert.equal(received[4]!.text, "换号了");
    assert.equal(memberInfoCalls, 3, "self_id 变化应立即失效旧缓存重查");

    // 6. 恢复 RPC 并返回新号的新名片：因前次失败未写入缓存，这次立即命中新名片
    failMemberInfo = false;
    currentCard = "二号机";
    currentNick = "鱼二";
    ws.emit("message", {
      data: JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 42,
        user_id: 2000,
        message_id: 6,
        self_id: NEW_SELF,
        message: [{ type: "text", data: { text: "@二号机" } }, { type: "text", data: { text: " 在吗" } }],
      }),
    });
    await flush();
    assert.equal(received.length, 6);
    assert.equal(received[5]!.mentionsBot, true);
    assert.equal(received[5]!.text, "在吗");
    assert.equal(memberInfoCalls, 4);

    bot.close();
  });
});

// ---- 入站图片下载围栏：DNS 公网守卫 / 本地路径禁用 / 并发信号量 / CQ 注入 / 配速预占 ----

/** 测试用 DNS 解析器：任何主机都解析到给定地址（缺省公网 IP 93.184.216.34）。 */
function publicLookup(address = "93.184.216.34"): NonNullable<OneBotOptions["lookup"]> {
  return async () => [{ address, family: address.includes(":") ? 6 : 4 }];
}

test("入站图片下载 SSRF 守卫：直链解析到环回 / 私网 / 链路本地 / 解析失败一律拒下（零 fetch）；主机名层面拦截不查 DNS；公网地址照常落盘", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-ssrf-"));
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    const cases: Array<{ address: string; label: string }> = [
      { address: "127.0.0.1", label: "环回" },
      { address: "10.1.2.3", label: "私网 10/8" },
      { address: "192.168.1.1", label: "私网 192.168/16" },
      { address: "172.16.0.9", label: "私网 172.16/12" },
      { address: "169.254.169.254", label: "链路本地 / 云元数据" },
      { address: "::1", label: "IPv6 回环" },
      { address: "::ffff:127.0.0.1", label: "IPv4 映射 IPv6" },
      { address: "", label: "解析失败" },
    ];
    for (const c of cases) {
      const lookup: OneBotOptions["lookup"] = c.address
        ? publicLookup(c.address)
        : async () => {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND img.test"), { code: "ENOTFOUND" });
        };
      const bot = new OneBot("ws://fake", undefined, dir, { lookup });
      const saved = await bot.downloadImage({ type: "image", data: { url: `https://img.test/${c.label}.png` } }, dir);
      assert.equal(saved, null, `${c.label} 解析结果必须拒下载`);
    }
    assert.deepEqual(fetchMock.calls, [], "被拒的直链一个 fetch 都不能发");

    // 主机名层面：内网服务名 / 单段主机名 / 私网 IP 字面量 / 非 http(s) / 带凭据 / 端口 0——不查 DNS 直接拒
    const looked: string[] = [];
    const bot = new OneBot("ws://fake", undefined, dir, {
      lookup: async (host) => {
        looked.push(host);
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });
    const rejected = [
      "http://cliproxyapi:8317/x.png",
      "http://sandbox/tmp/x.png",
      "http://host.docker.internal/x.png",
      "http://localhost/x.png",
      "http://127.0.0.1/x.png",
      "http://192.168.0.2/x.png",
      "http://[::1]/x.png",
      "ftp://img.test/x.png",
      "file:///etc/passwd",
      "https://user:pw@img.test/x.png",
      "http://img.test:0/x.png",
    ];
    for (const url of rejected) {
      assert.equal(await bot.downloadImage({ type: "image", data: { url } }, dir), null, `${url} 必须拒下载`);
    }
    assert.deepEqual(looked, [], "主机名层面被拒的 URL 不该走到 DNS");
    assert.deepEqual(fetchMock.calls, [], "主机名层面被拒的 URL 一个 fetch 都不能发");

    // 公网地址：照常下载落盘
    const ok = await bot.downloadImage({ type: "image", data: { url: "https://img.test/ok.png" } }, dir);
    assert.match(ok?.ref ?? "", INBOUND_REF);
    assert.deepEqual(fetchMock.calls, ["https://img.test/ok.png"]);
    assert.deepEqual(looked, ["img.test"], "每个直链解析一次");
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("入站图片不再读取协议侧本地路径（C11）：file:// 与容器绝对路径（哪怕是真实存在的 PNG）在 downloadImage 与 toDownloadableSegment 两处都拒读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-nolocal-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-ob-outside-"));
  const absPng = join(outside, "secret.png");
  writeFileSync(absPng, PNG_BYTES);
  const fetchMock = mockFetchBytes(PNG_BYTES);
  try {
    const bot = new OneBot("ws://fake", undefined, dir);
    const segments: OneBotSegment[] = [
      { type: "image", data: { url: "file:///etc/passwd" } },
      { type: "image", data: { file: absPng } },
      { type: "image", data: { file: `file://${absPng}` } },
      { type: "image", data: { file: "/etc/passwd" } },
      { type: "image", data: { file: "file:///etc/passwd" } },
      { type: "image", data: { url: absPng } },
    ];
    for (const segment of segments) {
      assert.equal(await bot.downloadImage(segment, dir), null, `${JSON.stringify(segment.data)} 不得读取本地路径`);
    }
    assert.deepEqual(readdirSync(dir), [], "本地路径一个字节都不能落进 mediaRoot");

    // toDownloadableSegment（引用文件段取链路径）：协议端回绝对路径 / file:// 时不取用，只丢这一张
    await withReplyBot(
      dir,
      [{ type: "file", data: { file: absPng, file_name: "secret.png" } }],
      () => undefined,
      async ({ bot, ws, rpcs }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((m) => received.push(m));
        emitReply(ws, "group", "/meta");
        const msg = await waitFor(() => received[0]);
        assert.deepEqual(rpcs.map((r) => r.action), ["get_msg", "get_file"], "没有直链就只剩协议接口取链一条路");
        assert.deepEqual(msg.quoted?.images, [], "本地路径不入图");
        assert.deepEqual(readdirSync(dir), []);
      },
    );
    assert.deepEqual(fetchMock.calls, [], "全程不下载");
  } finally {
    fetchMock.restore();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("入站图片下载全局并发信号量（F-85bb3ad2c7d1）：同时在途 ≤ 4，排队 ≤ 16，第 21 个起直接返回 null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ob-sem-"));
  const original = globalThis.fetch;
  let inFlight = 0;
  let peak = 0;
  let started = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  globalThis.fetch = (async () => {
    started += 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await gate;
    inFlight -= 1;
    return new Response(PNG_BYTES, { status: 200 });
  }) as typeof fetch;
  try {
    const bot = new OneBot("ws://fake", undefined, dir, { lookup: publicLookup() });
    const pending = Array.from({ length: 24 }, (_, i) => bot.downloadImage({ type: "image", data: { url: `https://img.test/${i}.png` } }, dir));
    await waitFor(() => (started >= 4 ? true : undefined));
    await new Promise((r) => setTimeout(r, 20));
    const early = await Promise.all(pending.map((p) => Promise.race([p, Promise.resolve("pending" as const)])));
    assert.equal(early.filter((v) => v === null).length, 4, "4 在途 + 16 排队之外的 4 个下载立即 null");
    assert.equal(early.filter((v) => v === "pending").length, 20);
    assert.ok(peak <= 4, `同时在途 ${peak} 应 ≤ 4`);
    release();
    const results = await Promise.all(pending);
    assert.equal(results.filter((r) => r !== null).length, 20, "排队的 16 个随后全部落盘");
    assert.ok(peak <= 4, `放行后在途峰值 ${peak} 仍应 ≤ 4`);
    assert.equal(readdirSync(join(dir, "inbound")).length, 20);
  } finally {
    release();
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sendPrivate 以 text 段数组发送：正文含 [CQ:…] 字面量也不会被协议端当作 CQ 码（F-a5dbba6420ac）", async () => {
  await withMockWebSocket(async () => {
    const sent: Array<{ action: string; params: { user_id?: number; message: unknown } }> = [];
    MockWebSocket.onCreate = (ws) => {
      ws.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string; params: { user_id?: number; message: unknown }; echo: string };
        sent.push({ action: req.action, params: req.params });
        queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode: 0, data: { message_id: 1 } }) }));
      };
      queueMicrotask(() => ws.open());
    };
    const bot = new OneBot("ws://fake");
    await bot.connect();
    await bot.sendPrivate(2000, ["你好 [CQ:image,file=http://evil.test/x.png]", "[CQ:at,qq=all] 第二条"]);
    assert.deepEqual(sent.map((s) => s.action), ["send_private_msg", "send_private_msg"]);
    assert.deepEqual(sent[0]!.params, {
      user_id: 2000,
      message: [{ type: "text", data: { text: "你好 [CQ:image,file=http://evil.test/x.png]" } }],
    });
    assert.deepEqual(sent[1]!.params.message, [{ type: "text", data: { text: "[CQ:at,qq=all] 第二条" } }]);
    bot.close();
  });
});

test("#pacedSend 预占发送槽位（F-c212bfa2581d）：同会话并发发送按 sendPacingSeconds 顺序错开；发送失败回滚不占槽", async () => {
  await withMockWebSocket(async () => {
    const stamps: Array<{ text: string; at: number }> = [];
    MockWebSocket.onCreate = (ws) => {
      ws.onSend = (raw) => {
        const req = JSON.parse(raw) as { action: string; params: { message: unknown }; echo: string };
        if (req.action !== "send_private_msg") return;
        // 兼容裸字符串（修复前）与 text 段数组两种形态，让断言落在配速本身
        const text = typeof req.params.message === "string"
          ? req.params.message
          : (req.params.message as Array<{ data: { text: string } }>)[0]!.data.text;
        stamps.push({ text, at: Date.now() });
        const retcode = text === "boom" ? 1400 : 0;
        queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ echo: req.echo, retcode, data: retcode === 0 ? { message_id: 1 } : undefined }) }));
      };
      queueMicrotask(() => ws.open());
    };
    const bot = new OneBot("ws://fake", undefined, undefined, { pacingSeconds: 0.05 });
    await bot.connect();

    // 1) 三条并发：槽位预占后依次落在 t0 / t0+50 / t0+100（修复前三条同时算出 waitMs=0 同时发出）
    await Promise.all([bot.sendPrivate(1, ["a"]), bot.sendPrivate(1, ["b"]), bot.sendPrivate(1, ["c"])]);
    assert.deepEqual(stamps.map((s) => s.text), ["a", "b", "c"]);
    for (let i = 1; i < stamps.length; i++) {
      const gap = stamps[i]!.at - stamps[i - 1]!.at;
      assert.ok(gap >= 45, `第 ${i + 1} 条与上一条间隔 ${gap}ms，不足配速 50ms`);
    }

    // 2) 失败回滚：一条发送失败（retcode 1400）后，它预占的槽位被释放，下一条不必为它多等一个配速
    const before = stamps.length;
    const failed = bot.sendPrivate(1, ["boom"]).then(() => "resolved", (error: unknown) => `rejected:${String(error)}`);
    assert.match((await failed) as string, /^rejected:Error: OneBot 返回 1400/);
    await bot.sendPrivate(1, ["d"]);
    const [boom, d] = stamps.slice(before);
    assert.equal(boom!.text, "boom");
    assert.equal(d!.text, "d");
    const gap = d!.at - stamps[before - 1]!.at;
    assert.ok(gap >= 45 && gap <= 85, `失败的那次不占槽：d 距上一条成功发送应约 50ms（实际 ${gap}ms）`);

    // 3) 失败发送之后已有更晚的预占时不回滚（否则会丢掉后来者的槽位、破坏间隔）：全部成功发送两两间隔仍满足配速
    const p1 = bot.sendPrivate(1, ["boom"]).then(() => "resolved", (error: unknown) => `rejected:${String(error)}`);
    const p2 = bot.sendPrivate(1, ["e"]);
    await Promise.all([p1, p2]);
    assert.match(await p1, /^rejected:Error: OneBot 返回 1400/);
    const okStamps = stamps.filter((s) => s.text !== "boom").map((s) => s.at);
    for (let i = 1; i < okStamps.length; i++) {
      assert.ok(okStamps[i]! - okStamps[i - 1]! >= 45, `成功发送两两间隔不得小于配速（第 ${i + 1} 条与上一条 ${okStamps[i]! - okStamps[i - 1]!}ms）`);
    }
    bot.close();
  });
});

// ---- 入站语音自动转写（统一 ASR 底座接线：安全拉取 + TTL / in-flight 双缓存 + 同会话有序水合）----

type BotOptions = ConstructorParameters<typeof OneBot>[3];
type VoiceResult = Awaited<ReturnType<NonNullable<BotOptions["transcribeVoice"]>>>;
type VoiceRpc = { action: string; params: Record<string, unknown> };

/** 协议端 mock 的两种特殊回包：HANG = 不回包（挂到超时）；FAIL = retcode 非 0。 */
const HANG = Symbol("hang");
const FAIL = Symbol("fail");

const RECORD: OneBotSegment = { type: "record", data: { file: "voice-a.amr" } };
const RECORD_URL: OneBotSegment = { type: "record", data: { file: "voice-b.amr", url: "https://multimedia.nt.qq.com.cn/voice-b.amr" } };

/** 44 字节头的最小合法 WAV。 */
function wavBytes(seconds = 1): Uint8Array {
  const dataBytes = 32000 * seconds;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.alloc(dataBytes)]));
}

const okVoice = (text: string): VoiceResult => ({ ok: true, text, empty: false });

function activeVoiceOptions(overrides: BotOptions = {}): BotOptions {
  return { voiceAsrEnabled: () => true, transcribeVoice: async () => okVoice("晚上吃火锅"), ...overrides };
}

async function withVoiceBot<T>(
  options: BotOptions,
  respond: (req: VoiceRpc) => unknown,
  fn: (ctx: { bot: OneBot; ws: MockWebSocket; rpcs: VoiceRpc[] }) => Promise<T>,
): Promise<T> {
  const rpcs: VoiceRpc[] = [];
  return withMockWebSocket(async () => {
    let ws!: MockWebSocket;
    MockWebSocket.onCreate = (socket) => {
      ws = socket;
      socket.onSend = (raw) => {
        const req = JSON.parse(raw) as VoiceRpc & { echo: string };
        rpcs.push({ action: req.action, params: req.params });
        const data = respond(req);
        if (data === HANG) return;
        const reply = (value: unknown): void => {
          ws.emit("message", {
            data: JSON.stringify(value === FAIL ? { echo: req.echo, retcode: -1, message: "fail" } : { echo: req.echo, retcode: 0, data: value }),
          });
        };
        if (data && typeof (data as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(data).then(reply);
        } else {
          queueMicrotask(() => reply(data));
        }
      };
      queueMicrotask(() => socket.open());
    };
    const bot = new OneBot("ws://fake", undefined, undefined, options);
    await bot.connect();
    try {
      return await fn({ bot, ws, rpcs });
    } finally {
      bot.close();
    }
  });
}

function groupFrame(groupId: number, messageId: number, message: OneBotEvent["message"]): string {
  return JSON.stringify({
    post_type: "message",
    message_type: "group",
    group_id: groupId,
    user_id: 2000,
    message_id: messageId,
    self_id: SELF,
    message,
  });
}

function replyFrame(groupId: number, messageId: number, replyId: string, text: string): string {
  return groupFrame(groupId, messageId, [{ type: "reply", data: { id: replyId } }, { type: "text", data: { text: ` ${text}` } }]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("parseEvent 识别 record 段：纯语音不再丢弃、按序编号、不算纯图片、不预置 voiceTranscript", () => {
  const pure = parseEvent(frame([RECORD]), SELF);
  assert.ok(pure, "纯语音消息不能被当空消息丢弃");
  assert.equal(pure.text, "[语音#0]");
  assert.equal(pure.recordSegments?.length, 1);
  assert.equal(pure.recordSegments?.[0], RECORD);
  assert.equal(pure.mediaOnly, undefined, "语音不是图片 / GIF");
  assert.equal(pure.voiceTranscript, undefined);
  assert.equal(pure.videoSegments, undefined);

  const ordered = parseEvent(
    frame([{ type: "at", data: { qq: 2001, name: "李四" } }, RECORD, { type: "text", data: { text: " 看这个" } }, RECORD_URL]),
    SELF,
  );
  assert.ok(ordered);
  assert.equal(ordered.text, "@李四 [语音#0] 看这个 [语音#1]", "占位按段顺序保留");
  assert.equal(ordered.recordSegments?.length, 2);

  const atBot = parseEvent(frame([{ type: "at", data: { qq: SELF } }, RECORD]), SELF);
  assert.ok(atBot);
  assert.equal(atBot.mentionsBot, true);
  assert.equal(atBot.text, "[语音#0]");
});

test("入站语音：get_record(wav) 的 base64 → transcribeVoice → 交付 [语音] 文本，voiceTranscript 入字段，recordSegments 清空", async () => {
  const audio = wavBytes(2);
  const seen: { bytes: Uint8Array; formatHint?: string; signal: AbortSignal | undefined }[] = [];
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async (input, signal) => {
        seen.push({ ...input, signal });
        return okVoice("晚上吃火锅");
      },
    }),
    (req) => (req.action === "get_record" ? { base64: Buffer.from(audio).toString("base64") } : FAIL),
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音] 晚上吃火锅");
      assert.equal(msg.voiceTranscript, "晚上吃火锅");
      assert.deepEqual(msg.recordSegments, [], "异步水合后临时段清空");
      assert.equal(seen.length, 1);
      assert.deepEqual([...seen[0]!.bytes], [...audio]);
      assert.equal(seen[0]!.formatHint, "wav");
      assert.ok(seen[0]!.signal instanceof AbortSignal, "预算 signal 透传给转写");
      assert.deepEqual(rpcs, [{ action: "get_record", params: { file: "voice-a.amr", out_format: "wav" } }]);
    },
  );
});

test("文字 + 语音：只替换占位，正文原样保留；最多转写前 2 条，其余降级 [语音]", async () => {
  await withVoiceBot(
    activeVoiceOptions(),
    (req) => (req.action === "get_record" ? { base64: "AAAA" } : FAIL),
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      const third: OneBotSegment = { type: "record", data: { file: "voice-c.amr" } };
      ws.emit("message", {
        data: groupFrame(42, 7, [RECORD, { type: "text", data: { text: " 开会录音" } }, RECORD_URL, third]),
      });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音] 晚上吃火锅 开会录音 [语音] 晚上吃火锅 [语音]");
      assert.equal(msg.voiceTranscript, "晚上吃火锅 晚上吃火锅");
      assert.equal(rpcs.filter((r) => r.action === "get_record").length, 2, "第 3 条不拉取");
    },
  );
});

test("get_record(wav) 失败自动回退 get_record(mp3)，transcribeVoice 收到 formatHint=mp3", async () => {
  const seen: { formatHint?: string }[] = [];
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async (input) => {
        seen.push(input);
        return okVoice("晚上吃火锅");
      },
    }),
    (req) => (req.params["out_format"] === "wav" ? FAIL : { base64: "SUQzAAAA" }),
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音] 晚上吃火锅");
      assert.deepEqual(rpcs.filter((r) => r.action === "get_record").map((r) => r.params["out_format"]), ["wav", "mp3"]);
      assert.equal(seen[0]?.formatHint, "mp3");
    },
  );
});

test("get_record 只回 data.file 本地路径：绝不读文件，零下载零转写，降级 [语音]", async () => {
  let transcribeCalls = 0;
  let downloadCalls = 0;
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async () => {
        transcribeCalls++;
        return okVoice("x");
      },
      downloadRecordUrl: async () => {
        downloadCalls++;
        return new Uint8Array([1]);
      },
    }),
    (req) => (req.action === "get_record" ? { file: "/etc/passwd" } : FAIL),
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音]");
      assert.equal(msg.voiceTranscript, undefined);
      assert.equal(transcribeCalls, 0);
      assert.equal(downloadCalls, 0);
    },
  );
});

test("data.url 非白名单 / 内网地址被 downloadQqMediaBytes 拦截并降级 [语音]；data.base64 超 12 MiB 拒收", async () => {
  let transcribeCalls = 0;
  const counting = activeVoiceOptions({
    transcribeVoice: async () => {
      transcribeCalls++;
      return okVoice("x");
    },
  });

  // 内网地址：走默认 downloadQqMediaBytes，hostname 不在白名单 → 零网络直接拒绝
  await withVoiceBot(counting, () => ({ url: "http://127.0.0.1:8317/v1/a.wav" }), async ({ bot, ws }) => {
    const received: IncomingMessage[] = [];
    bot.onMessage((msg) => received.push(msg));
    ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
    const msg = await waitFor(() => received[0]);
    assert.equal(msg.text, "[语音]");
    assert.equal(msg.voiceTranscript, undefined);
  });
  assert.equal(transcribeCalls, 0);

  // 注入下载实现看到非白名单 URL 并拒绝 → 降级；get_record 两次尝试都给了 url，两次都走安全下载
  const urls: string[] = [];
  await withVoiceBot(
    { ...counting, downloadRecordUrl: async (url) => { urls.push(url); return null; } },
    () => ({ url: "https://evil.example.com/a.wav" }),
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音]");
      assert.equal(msg.voiceTranscript, undefined);
    },
  );
  assert.deepEqual(urls, ["https://evil.example.com/a.wav", "https://evil.example.com/a.wav"]);
  assert.equal(transcribeCalls, 0);

  // get_record 两次都没拿到可用的 base64 / url → 回退段内 data.url，同样走安全下载
  const fallbackUrls: string[] = [];
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async () => okVoice("回退成功"),
      downloadRecordUrl: async (url) => {
        fallbackUrls.push(url);
        return wavBytes(1);
      },
    }),
    () => ({ file: "/etc/passwd" }),
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [RECORD_URL]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音] 回退成功");
    },
  );
  assert.deepEqual(fallbackUrls, ["https://multimedia.nt.qq.com.cn/voice-b.amr"]);

  // 预检：base64 字符长度换算超 12 MiB → 拒收，不再解码、不再试 mp3
  const huge = "A".repeat(Math.ceil(((12 * 1024 * 1024 + 1) * 4) / 3));
  await withVoiceBot(counting, () => ({ base64: huge }), async ({ bot, ws, rpcs }) => {
    const received: IncomingMessage[] = [];
    bot.onMessage((msg) => received.push(msg));
    ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
    const msg = await waitFor(() => received[0]);
    assert.equal(msg.text, "[语音]");
    assert.equal(rpcs.filter((r) => r.action === "get_record").length, 1);
  });
  assert.equal(transcribeCalls, 0);
});

test("端到端总预算：慢 get_record / 慢 transcribeVoice 在 voiceBudgetMs 后迅速降级 [语音] 不卡死", async () => {
  // 慢 get_record：协议端不回包
  await withVoiceBot(
    activeVoiceOptions({ voiceBudgetMs: 50, transcribeVoice: async () => okVoice("x") }),
    () => HANG,
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      const started = Date.now();
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音]");
      assert.equal(msg.voiceTranscript, undefined);
      assert.ok(Date.now() - started < 1_500, "预算到期立即交付，不等协议端 20s 超时");
    },
  );

  // 慢 transcribeVoice：实现忽略 signal 永不返回，仍要在预算内交付
  await withVoiceBot(
    activeVoiceOptions({ voiceBudgetMs: 50, transcribeVoice: () => new Promise<VoiceResult>(() => {}) }),
    () => ({ base64: "AAAA" }),
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      const started = Date.now();
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.text, "[语音]");
      assert.equal(msg.voiceTranscript, undefined);
      assert.ok(Date.now() - started < 1_500);
    },
  );

  // 转写返回 ok:false / empty → 降级 [语音]，不进缓存
  for (const outcome of [{ ok: false, reason: "http_error" } as VoiceResult, { ok: true, text: "   ", empty: true } as VoiceResult]) {
    await withVoiceBot(
      activeVoiceOptions({ transcribeVoice: async () => outcome }),
      () => ({ base64: "AAAA" }),
      async ({ bot, ws }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((msg) => received.push(msg));
        ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
        const msg = await waitFor(() => received[0]);
        assert.equal(msg.text, "[语音]");
        assert.equal(msg.voiceTranscript, undefined);
      },
    );
  }
});

test("门控：shouldDownloadMedia=false / voiceAsrEnabled=false / 未注入 transcribeVoice 或 voiceAsrEnabled → 零 get_record 零下载零转写", async () => {
  let transcribeCalls = 0;
  let downloadCalls = 0;
  const transcribeVoice: NonNullable<BotOptions["transcribeVoice"]> = async () => {
    transcribeCalls++;
    return okVoice("x");
  };
  const downloadRecordUrl: NonNullable<BotOptions["downloadRecordUrl"]> = async () => {
    downloadCalls++;
    return new Uint8Array([1]);
  };
  const cases: BotOptions[] = [
    { shouldDownloadMedia: () => false, voiceAsrEnabled: () => true, transcribeVoice, downloadRecordUrl },
    { voiceAsrEnabled: () => false, transcribeVoice, downloadRecordUrl },
    { voiceAsrEnabled: () => true, downloadRecordUrl },
    { transcribeVoice, downloadRecordUrl },
  ];
  const rpcHits: string[] = [];
  for (const [index, options] of cases.entries()) {
    await withVoiceBot(
      options,
      (req) => {
        rpcHits.push(req.action);
        return req.action === "get_record" ? { base64: "AAAA", url: "https://multimedia.nt.qq.com.cn/a.wav" } : FAIL;
      },
      async ({ bot, ws }) => {
        const received: IncomingMessage[] = [];
        bot.onMessage((msg) => received.push(msg));
        ws.emit("message", { data: groupFrame(42, 7, [RECORD_URL]) });
        const msg = await waitFor(() => received[0]);
        assert.equal(msg.text, "[语音]", `case ${index}`);
        assert.equal(msg.voiceTranscript, undefined, `case ${index}`);
      },
    );
  }
  assert.equal(transcribeCalls, 0);
  assert.equal(downloadCalls, 0);
  assert.equal(rpcHits.filter((a) => a === "get_record").length, 0, "门控未过时零 get_record");
});

test("TTL + in-flight 双缓存：同 file 并发只调一次 get_record 与 transcribeVoice，两路均拿到结果；再引用命中 TTL 不重调", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let transcribeCalls = 0;
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async () => {
        transcribeCalls++;
        await gate;
        return okVoice("晚上吃火锅");
      },
    }),
    (req) => {
      if (req.action === "get_record") return { base64: "AAAA" };
      if (req.action === "get_msg") return { sender: { nickname: "张三", user_id: 2000 }, message: [RECORD] };
      return FAIL;
    },
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      // 群 42 直发语音、群 43 引用同一语音：两会话并行水合，共享同一 cacheKey
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      ws.emit("message", { data: replyFrame(43, 8, "100", "这条") });
      const getRecordCalls = () => rpcs.filter((r) => r.action === "get_record").length;
      await waitFor(() => (transcribeCalls >= 1 ? true : undefined));
      await sleep(30);
      assert.equal(transcribeCalls, 1, "在途中合并为一次转写");
      assert.equal(getRecordCalls(), 1, "在途中合并为一次拉取");
      release();
      await waitFor(() => (received.length >= 2 ? received : undefined));
      assert.equal(received[0]!.voiceTranscript, "晚上吃火锅");
      assert.equal(received[1]!.quoted?.text, "[语音] 晚上吃火锅");
      // 再次引用：命中 TTL 缓存，不重拉不重转
      ws.emit("message", { data: replyFrame(44, 9, "100", "再引用") });
      await waitFor(() => (received.length >= 3 ? received : undefined));
      assert.equal(received[2]!.quoted?.text, "[语音] 晚上吃火锅");
      assert.equal(transcribeCalls, 1);
      assert.equal(getRecordCalls(), 1);
    },
  );
});

test("引用回复组合截断：被引消息 = 分享卡片 + 250 字语音转写 + 250 字文本 → [卡片#0] [语音] ≤200码点 文本≤200字", async () => {
  const longVoice = "火".repeat(250);
  const longText = "锅".repeat(250);
  await withVoiceBot(
    activeVoiceOptions({ transcribeVoice: async () => okVoice(longVoice) }),
    (req) => {
      if (req.action === "get_record") return { base64: "AAAA" };
      if (req.action === "get_msg") {
        return {
          sender: { nickname: "张三", user_id: 2000 },
          message: [
            { type: "json", data: { data: JSON.stringify({ title: "哔哩哔哩", desc: "视频", meta: { detail_1: { qqdocurl: "https://b23.tv/x" } } }) } },
            RECORD,
            { type: "text", data: { text: longText } },
          ],
        };
      }
      return FAIL;
    },
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: replyFrame(42, 7, "100", "这条") });
      const msg = await waitFor(() => received[0]);
      const quotedText = msg.quoted?.text ?? "";
      const [cardToken, voiceToken, ...rest] = quotedText.split(" ");
      assert.equal(cardToken, "[卡片#0]", "卡片占位保留");
      assert.ok(voiceToken === "[语音]", `语音段始终带 [语音] 前缀，实际：${quotedText.slice(0, 40)}`);
      const transcript = rest.join(" ").slice(0, -200 - 1);
      assert.equal([...transcript].length, 200, "转写截断 ≤ 200 码点");
      assert.equal(quotedText.endsWith("锅".repeat(200)), true, "文本保持原有 200 字截断");
      assert.equal(msg.voiceTranscript, undefined, "引用里的语音不进主消息 voiceTranscript");
    },
  );

  // 转写关闭：被引语音仍标 [语音]，零拉取
  await withVoiceBot(
    { voiceAsrEnabled: () => false, transcribeVoice: async () => okVoice("x") },
    (req) => {
      if (req.action === "get_msg") return { sender: { nickname: "张三", user_id: 2000 }, message: [RECORD, { type: "text", data: { text: "原文" } }] };
      return FAIL;
    },
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: replyFrame(42, 7, "100", "这条") });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.quoted?.text, "[语音] 原文");
      assert.equal(rpcs.filter((r) => r.action === "get_record").length, 0);
    },
  );
});

test("合并转发子消息里的 face / mface 经表情真源表还原（[斜眼笑] / [动画表情：滑稽] / [晚安]），不再落进 [不支持的消息]", async () => {
  const forwardSubs = [
    {
      sender: { nickname: "李四", user_id: 2001 },
      message: [{ type: "text", data: { text: "哈哈" } }, { type: "face", data: { id: "178" } }, { type: "mface", data: { summary: "[滑稽]" } }],
    },
    { sender: { nickname: "王五", user_id: 2002 }, message: [{ type: "mface", data: { summary: "[动画表情]" } }, { type: "face", data: { id: "384" } }] },
  ];
  await withVoiceBot(
    { voiceAsrEnabled: () => false, transcribeVoice: async () => okVoice("x") },
    (req) => {
      if (req.action === "get_forward_msg") return { messages: forwardSubs };
      return FAIL;
    },
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [{ type: "at", data: { qq: SELF } }, { type: "forward", data: { id: "f1" } }]) });
      const msg = await waitFor(() => received[0]);
      assert.ok(msg.forward, "合集已展开");
      assert.equal(msg.forward?.children[0]?.text, "哈哈 [斜眼笑] [动画表情：滑稽]");
      assert.equal(msg.forward?.children[1]?.text, "[动画表情] [晚安]", "通用 summary 只给 [动画表情]；扩展段官方名照常还原");
      for (const child of msg.forward?.children ?? []) assert.equal(child.text.includes("[不支持的消息]"), false, "face / mface 不再是不支持的消息");
    },
  );
});

test("合并转发三处调用点：直发 @鱼 / 引用 @鱼 / expandForwardAttachmentById 中的 record 均转写为 [语音] 文本；关闭时 [语音]", async () => {
  let transcribeCalls = 0;
  const forwardSubs = [
    { sender: { nickname: "李四", user_id: 2001 }, message: [RECORD, { type: "text", data: { text: " 说的是" } }] },
    { sender: { nickname: "王五", user_id: 2002 }, message: [RECORD_URL, RECORD, { type: "record", data: { file: "voice-d.amr" } }] },
  ];
  const respond = (req: VoiceRpc): unknown => {
    if (req.action === "get_forward_msg") return { messages: forwardSubs };
    if (req.action === "get_record") return { base64: "AAAA" };
    if (req.action === "get_msg") return { sender: { nickname: "张三", user_id: 2000 }, message: [{ type: "forward", data: { id: "f1" } }] };
    return FAIL;
  };

  // (1) 直发合集 + @鱼
  await withVoiceBot(
    activeVoiceOptions({ transcribeVoice: async () => { transcribeCalls++; return okVoice("晚上吃火锅"); } }),
    respond,
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [{ type: "at", data: { qq: SELF } }, { type: "forward", data: { id: "f1" } }]) });
      const msg = await waitFor(() => received[0]);
      assert.ok(msg.forward, "合集已展开");
      assert.equal(msg.forward?.children[0]?.text, "[语音] 晚上吃火锅 说的是");
      assert.equal(msg.forward?.children[1]?.text, "[语音] 晚上吃火锅 [语音] [语音]", "整个合集最多转写 2 条（与子图对称）：子消息 0 已用 1 条，子消息 1 只剩 1 条额度");
      assert.equal(msg.forward?.children[1]?.text.includes("[不支持的消息]"), false);
      assert.equal(transcribeCalls, 2, "整个合集最多 2 次转写（voice-a / voice-b 各一次，voice-d 不拉取）");
      assert.deepEqual(rpcs.filter((r) => r.action === "get_record").map((r) => r.params["file"]), ["voice-a.amr", "voice-b.amr"]);

      // (3) 宿主补展开入口：默认按 voiceAsrEnabled 判定；命中缓存零重调
      const expanded = await bot.expandForwardAttachmentById("f1", { chatKey: "qq:group:42", images: [], imageSegments: [] });
      assert.equal(expanded?.children[0]?.text, "[语音] 晚上吃火锅 说的是");
      assert.equal(transcribeCalls, 2, "补展开命中 TTL 缓存，零重转写");
      assert.equal(rpcs.filter((r) => r.action === "get_record").length, 2, "零重拉取");
    },
  );

  // (2) 引用合集 + @鱼
  await withVoiceBot(
    activeVoiceOptions(),
    respond,
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [{ type: "reply", data: { id: "100" } }, { type: "at", data: { qq: SELF } }, { type: "text", data: { text: " 看这个" } }]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.repliedForward, true);
      assert.equal(msg.quoted?.forward?.children[0]?.text, "[语音] 晚上吃火锅 说的是");
    },
  );

  // 关闭：record 段降级 [语音]（不再是 [不支持的消息]），零 get_record
  await withVoiceBot(
    { voiceAsrEnabled: () => false, transcribeVoice: async () => okVoice("x") },
    respond,
    async ({ bot, ws, rpcs }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      ws.emit("message", { data: groupFrame(42, 7, [{ type: "at", data: { qq: SELF } }, { type: "forward", data: { id: "f1" } }]) });
      const msg = await waitFor(() => received[0]);
      assert.equal(msg.forward?.children[0]?.text, "[语音] 说的是");
      assert.equal(msg.forward?.children[1]?.text, "[语音] [语音] [语音]");
      const expanded = await bot.expandForwardAttachmentById("f1", { chatKey: "qq:group:42", images: [], imageSegments: [] });
      assert.equal(expanded?.children[0]?.text, "[语音] 说的是");
      assert.equal(rpcs.filter((r) => r.action === "get_record").length, 0);
    },
  );
});

test("同 chatKey 串行水合：慢语音先到、快文字后到按 arrivalSeq 顺序投递；另一群不被阻塞", async () => {
  let transcribeCalls = 0;
  await withVoiceBot(
    activeVoiceOptions({
      transcribeVoice: async () => {
        transcribeCalls++;
        await sleep(80);
        return okVoice("晚上吃火锅");
      },
    }),
    (req) => (req.action === "get_record" ? { base64: "AAAA" } : FAIL),
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      // 群 42：慢语音（message_id 7）先到，快文字（8）后到
      ws.emit("message", { data: groupFrame(42, 7, [RECORD]) });
      ws.emit("message", { data: groupFrame(42, 8, [{ type: "text", data: { text: "快文字" } }]) });
      // 群 43：快文字，慢语音进行期间必须立刻交付
      ws.emit("message", { data: groupFrame(43, 9, [{ type: "text", data: { text: "别的群" } }]) });
      const other = await waitFor(() => received.find((m) => m.chatKey === "qq:group:43"));
      assert.equal(other.text, "别的群");
      assert.equal(received.length, 1, "慢语音尚未完成时，同群的快文字不能先交付");
      await waitFor(() => (received.length >= 3 ? received : undefined));
      assert.deepEqual(received.map((m) => m.chatKey), ["qq:group:43", "qq:group:42", "qq:group:42"]);
      assert.equal(received[1]!.text, "[语音] 晚上吃火锅");
      assert.equal(received[2]!.text, "快文字");
      assert.ok(received[1]!.arrivalSeq! < received[2]!.arrivalSeq!, "同群严格按 arrivalSeq 顺序投递");
      assert.equal(transcribeCalls, 1);
    },
  );
});

test("同 chatKey 串行水合：退化 @ 冷缓存查名片 RPC 挂起时不让同群后续快消息超车乱序", async () => {
  await withVoiceBot(
    {},
    (req) => {
      if (req.action === "get_group_member_info") {
        return sleep(80).then(() => ({ card: "小鱼", nickname: "小鱼" }));
      }
      return FAIL;
    },
    async ({ bot, ws }) => {
      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));
      // 群 42：第 1 条触发冷缓存退化 @ 查名片 RPC，第 2 条普通快消息紧随其后
      ws.emit("message", { data: groupFrame(42, 7, [{ type: "text", data: { text: "@小鱼 看看这个" } }]) });
      ws.emit("message", { data: groupFrame(42, 8, [{ type: "text", data: { text: "补充正文" } }]) });
      // 群 43：快消息不得被群 42 阻塞
      ws.emit("message", { data: groupFrame(43, 9, [{ type: "text", data: { text: "别的群" } }]) });
      const other = await waitFor(() => received.find((m) => m.chatKey === "qq:group:43"));
      assert.equal(other.text, "别的群");
      assert.equal(received.length, 1, "退化 @ 名片查询尚未完成时，同群快消息不能超车交付");
      await waitFor(() => (received.length >= 3 ? received : undefined));
      assert.deepEqual(received.map((m) => m.chatKey), ["qq:group:43", "qq:group:42", "qq:group:42"]);
      assert.equal(received[1]!.mentionsBot, true);
      assert.equal(received[2]!.text, "补充正文");
      assert.ok(received[1]!.arrivalSeq! < received[2]!.arrivalSeq!, "同群严格按 arrivalSeq 顺序投递");
    },
  );
});

test("mediaOnly 识别静态表情包（sub_type / summary），且 .gif 优先与带配文排除", () => {
  const stickerByNum = parseEvent(
    frame([{ type: "image", data: { file: "a.png", url: "https://example.com/a.png", sub_type: 1 } }]),
    SELF,
  );
  assert.equal(stickerByNum?.mediaOnly, "sticker");

  const stickerByStr = parseEvent(
    frame([{ type: "image", data: { file: "b.jpg", url: "https://example.com/b.jpg", sub_type: "1" } }]),
    SELF,
  );
  assert.equal(stickerByStr?.mediaOnly, "sticker");

  const stickerBySummary = parseEvent(
    frame([{ type: "image", data: { file: "c.png", url: "https://example.com/c.png", summary: "[动画表情]" } }]),
    SELF,
  );
  assert.equal(stickerBySummary?.mediaOnly, "sticker");

  const gifOverrides = parseEvent(
    frame([{ type: "image", data: { file: "d.gif", url: "https://example.com/d.gif", sub_type: 1 } }]),
    SELF,
  );
  assert.equal(gifOverrides?.mediaOnly, "gif");

  const stickerWithCaption = parseEvent(
    frame([
      { type: "image", data: { file: "e.png", url: "https://example.com/e.png", sub_type: 1 } },
      { type: "text", data: { text: "哈哈" } },
    ]),
    SELF,
  );
  assert.equal(stickerWithCaption?.mediaOnly, undefined);

  const plainImage = parseEvent(
    frame([{ type: "image", data: { file: "f.png", url: "https://example.com/f.png", sub_type: 0 } }]),
    SELF,
  );
  assert.equal(plainImage?.mediaOnly, "image");
});

test("onImageSaved 钩子覆盖主图与 quoted 图，且 .gif 与带配文静态表情包标记 skipOcr=true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-onebot-ocr-"));
  const savedEvents: Array<{ path: string; skipOcr: boolean }> = [];
  const fakePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const fakeGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith(".gif")) return new Response(fakeGif, { status: 200, headers: { "content-type": "image/gif" } });
    return new Response(fakePng, { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;

  try {
    await withMockWebSocket(async () => {
      const bot = new OneBot("ws://fake", undefined, dir, {
        reconnect: false,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        onImageSaved: (fullPath, meta) => {
          savedEvents.push({ path: fullPath, skipOcr: meta.skipOcr });
        },
      });
      const wsPromise = new Promise<MockWebSocket>((resolve) => {
        MockWebSocket.onCreate = (ws) => {
          queueMicrotask(() => ws.open());
          resolve(ws);
        };
      });
      const connectP = bot.connect();
      const ws = await wsPromise;
      const origSend = ws.send.bind(ws);
      ws.send = (raw: string) => {
        origSend(raw);
        const req = JSON.parse(raw) as { action: string; echo?: string };
        if (req.action === "get_login_info") {
          queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ echo: req.echo, status: "ok", data: { user_id: SELF } }) }));
        } else if (req.action === "get_msg") {
          queueMicrotask(() =>
            ws.emit("message", {
              data: JSON.stringify({
                echo: req.echo,
                status: "ok",
                data: {
                  message_id: 99,
                  sender: { nickname: "引用者", user_id: 3000 },
                  message: [{ type: "image", data: { file: "quoted.png", url: "https://example.com/quoted.png" } }],
                },
              }),
            }),
          );
        }
      };
      await connectP;

      const received: IncomingMessage[] = [];
      bot.onMessage((msg) => received.push(msg));

      // 1. 普通主图
      ws.emit("message", {
        data: JSON.stringify(frame([{ type: "image", data: { file: "main.png", url: "https://example.com/main.png" } }])),
      });
      // 2. quoted 图
      ws.emit("message", {
        data: JSON.stringify({
          ...frame([
            { type: "reply", data: { id: "99" } },
            { type: "text", data: { text: "看这个" } },
          ]),
          message_id: 8,
        }),
      });
      // 3. gif 图
      ws.emit("message", {
        data: JSON.stringify({
          ...frame([{ type: "image", data: { file: "anim.gif", url: "https://example.com/anim.gif" } }]),
          message_id: 9,
        }),
      });
      // 4. 带配文静态表情包（sub_type: 1）
      ws.emit("message", {
        data: JSON.stringify({
          ...frame([
            { type: "image", data: { file: "sticker.png", url: "https://example.com/sticker.png", sub_type: 1 } },
            { type: "text", data: { text: "配文" } },
          ]),
          message_id: 10,
        }),
      });

      await waitFor(() => (received.length >= 4 ? received : undefined));
      bot.close();
    });

    assert.equal(savedEvents.length, 4);
    assert.equal(savedEvents[0]!.skipOcr, false);
    assert.equal(savedEvents[1]!.skipOcr, false);
    assert.equal(savedEvents[2]!.skipOcr, true);
    assert.equal(savedEvents[3]!.skipOcr, true);
  } finally {
    globalThis.fetch = prevFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
