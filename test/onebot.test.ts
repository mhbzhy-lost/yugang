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
  completeAtNames,
  fillAtName,
  buildGroupTextSegments,
  buildGroupImageSegments,
  type IncomingMessage,
  type OneBotEvent,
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
    const bot = new OneBot("ws://fake", undefined, mediaRoot);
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
