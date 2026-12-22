/**
 * 微信 iLink 平等 ChannelAdapter（多平台计划 Task 6）：传输层（长轮询 / 冷却退避 / context_token 串行链 /
 * 入站媒体解密落盘）与适配器层（ChannelMessage 形态转换 / 能力 fail closed / 发送失败分类）。
 *
 * 契约：uint64 message_id 无损；入站图片按内容哈希落盘到 mediaRoot/inbound/wechat-<sha256前16>.<ext>，
 * 忽略一切外部文件名与非可信下载地址；context_token 入站缓存、出站逐条滚动续签并跨 sendText → sendImage
 * 衔接；-14 进入 1h 冷却（期间零请求、发送 notSent）；连续 3 次网络错误退避 30s；群聊在 groupChat:false 下
 * 由适配器 fail closed。全部离线：IlinkClient 注入 mock fetch，时钟与 sleep 注入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptAesEcb } from "../src/adapters/wechat/ilink-crypto.ts";
import { IlinkClient, IlinkTokenInvalidError } from "../src/adapters/wechat/ilink-client.ts";
import { IlinkStateStore } from "../src/adapters/wechat/ilink-state.ts";
import { createIlinkTransport, type IlinkSleep, type WeChatInboundMessage, type WeChatTransport } from "../src/adapters/wechat/ilink-transport.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { WECHAT_ILINK_CAPABILITIES, createWeChatAdapter } from "../src/adapters/wechat/index.ts";
import type { ChannelMessage, ChannelSendFailure } from "../src/channel/types.ts";

const API_BASE = "https://ilinkai.weixin.qq.com";
const CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const TOKEN = "tok-secret-DO-NOT-LOG";
/** 微信协议里aeskey 32 位 hex / base64(raw) 的样图密钥。 */
const IMAGE_KEY = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
/** 1×1 PNG 的合法文件头 + 若干字节（只看魔数即可识别）。 */
const IMAGE_PLAIN = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(64)]);
const IMAGE_EQP = "EQP-img-1";

interface RecordedCall {
  url: string;
  method: string;
  body: string;
  /** 字符串体为字符数，二进制体为字节数。 */
  bodyLength: number;
  json(): Record<string, unknown>;
}

type Route = (call: RecordedCall, init?: RequestInit) => Response | Promise<Response>;

function recordFetch(route: Route): { fetchMock: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    const bodyLength = typeof init?.body === "string" ? init.body.length : init?.body instanceof Uint8Array ? init.body.byteLength : 0;
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      body,
      bodyLength,
      json: () => JSON.parse(body) as Record<string, unknown>,
    };
    calls.push(call);
    return route(call, init);
  };
  return { fetchMock, calls };
}

/** 模拟服务端把 uint64 当裸数字发（JSON.stringify 会先丢精度，所以用哨兵再还原成裸数字）。 */
const RAW_UINT64 = "__UINT64__";
const UINT64_VALUE = "90071992547409931";

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value).replaceAll(`"${RAW_UINT64}"`, UINT64_VALUE), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** 模拟服务端 hold 长轮询：直到客户端取消才拒绝（与真实 fetch 被中止一致）。 */
function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    const onAbort = () => {
      const error = new Error("This operation was aborted") as Error & { name: string };
      error.name = "AbortError";
      reject(error);
    };
    if (!signal) return;
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isGetUpdates(call: RecordedCall): boolean {
  return call.url.endsWith("/ilink/bot/getupdates");
}

function sendMessageBodies(calls: RecordedCall[]): Array<{ msg: Record<string, unknown> }> {
  return calls
    .filter((call) => call.url.endsWith("/ilink/bot/sendmessage"))
    .map((call) => JSON.parse(call.body) as { msg: Record<string, unknown> });
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function tempMediaRoot(): string {
  return mkdtempSync(join(tmpdir(), "yugang-wechat-media-"));
}

interface Harness {
  transport: WeChatTransport;
  state: IlinkStateStore;
  calls: RecordedCall[];
  mediaRoot: string;
  dispose(): void;
}

/** 默认装配：真实 IlinkClient + mock fetch；route 可按用例改写。 */
function harness(route: Route, extra: Partial<Parameters<typeof createIlinkTransport>[0]> = {}): Harness {
  const mediaRoot = tempMediaRoot();
  const stateDir = mkdtempSync(join(tmpdir(), "yugang-wechat-state-"));
  const state = new IlinkStateStore({ authPath: join(stateDir, "auth.json"), statePath: join(stateDir, "state.json") });
  const { fetchMock, calls } = recordFetch(route);
  const client = new IlinkClient({ apiBase: API_BASE, cdnBase: CDN_BASE, botToken: TOKEN, fetch: fetchMock });
  const transport = createIlinkTransport({ client, state, mediaRoot, selfId: "bot_1@im.bot", startProbeMs: 100, ...extra });
  return {
    transport,
    state,
    calls,
    mediaRoot,
    dispose: () => {
      rmSync(mediaRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

/** 入站单聊原始消息（wire 形态，message_id 故意超过 2^53）。 */
function inboundWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: RAW_UINT64,
    from_user_id: "wx_u1",
    to_user_id: "bot_1@im.bot",
    message_type: 1,
    message_state: 2,
    context_token: "ctx_1",
    item_list: [{ type: 1, text_item: { text: "在吗" } }],
    ...overrides,
  };
}

/** 第一次 getupdates 立即投递一批消息，之后 hold 住。 */
function deliverOnce(messages: Record<string, unknown>[], after?: Route): Route {
  let delivered = false;
  return (call, init) => {
    if (isGetUpdates(call)) {
      if (!delivered) {
        delivered = true;
        return json({ ret: 0, msgs: messages, get_updates_buf: "buf-1" });
      }
      return after ? after(call, init) : hangUntilAbort(init);
    }
    return after ? after(call, init) : json({ ret: 0 }, 404);
  };
}

// ───────────────────────── 传输层：入站 ─────────────────────────

test("入站单聊文本：chatKey wechat:private:wx_u1、uint64 message_id 无损、缓存 context_token 与游标", async () => {
  const h = harness(deliverOnce([inboundWire()]));
  try {
    const received: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => received.push(message));
    await h.transport.start();
    assert.equal(h.transport.isConnected(), true);
    await until(() => received.length === 1);
    const message = received[0]!;
    assert.equal(message.chatKey, "wechat:private:wx_u1");
    assert.equal(message.userId, "wx_u1");
    assert.equal(message.messageId, "90071992547409931");
    assert.equal(message.text, "在吗");
    assert.deepEqual(message.images, []);
    assert.equal(h.state.getContextToken("wechat:private:wx_u1"), "ctx_1");
    assert.equal(h.state.loadState().getUpdatesBuf, "buf-1");
    assert.equal(h.transport.selfId, "bot_1@im.bot");
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("入站图片：解密后按 sha256 前 16 位落盘、忽略外部文件名与不可信 full_url、正文注入 [图片 <ref>]", async () => {
  const eq = encryptAesEcb(IMAGE_PLAIN, IMAGE_KEY);
  const hostileDir = join(tmpdir(), "yugang-wechat-hostile-" + Date.now());
  const h = harness(deliverOnce(
    [
      inboundWire({
        context_token: "",
        item_list: [
          {
            type: 2,
            image_item: {
              // 不可信下载地址：非 https / 非 weixin 域名必须被忽略，回退到 cdnBase 拼接
              media: { encrypt_query_param: IMAGE_EQP, aes_key: IMAGE_KEY.toString("base64"), full_url: "http://127.0.0.1:9/evil.png" },
              aeskey: IMAGE_KEY.toString("hex"),
            },
          },
          // 外部恶意文件名：文件类附件本期不落盘，更不能按外部名字写文件
          { type: 4, file_item: { media: { encrypt_query_param: "FQP" }, file_name: `../../${hostileDir.split("/").pop()}/evil.sh` } },
          { type: 1, text_item: { text: "看这个" } },
        ],
      }),
    ],
    (call, init) => {
      if (isGetUpdates(call)) return hangUntilAbort(init);
      if (call.url === `${CDN_BASE}/download?encrypted_query_param=${IMAGE_EQP}`) {
        return new Response(new Uint8Array(eq), { status: 200 });
      }
      return json({ ret: 0 }, 404);
    },
  ));
  try {
    const received: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => received.push(message));
    await h.transport.start();
    await until(() => received.length === 1);
    const message = received[0]!;
    const sha = createHash("sha256").update(IMAGE_PLAIN).digest("hex").slice(0, 16);
    const ref = `inbound/wechat-${sha}.png`;
    assert.deepEqual(message.images.map((image) => image.ref), [ref]);
    assert.equal(message.text, `[图片 ${ref}][文件]看这个`);
    const targetRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, h.mediaRoot), "wechat:private:wx_u1")!;
    const saved = join(targetRoot, "inbound", `wechat-${sha}.png`);
    assert.equal(existsSync(saved), true);
    assert.deepEqual(readFileSync(saved), IMAGE_PLAIN);
    assert.deepEqual(readdirSync(join(targetRoot, "inbound")), [`wechat-${sha}.png`]);
    assert.equal(existsSync(join(h.mediaRoot, "inbound", `wechat-${sha}.png`)), false, "未显式传 sandboxRoot 时也应落入派生会话沙盒而非旧全局");
    // 不可信地址从未被请求；文件类附件从未被下载（只有一次 CDN 下载）
    assert.equal(h.calls.some((call) => call.url.includes("127.0.0.1")), false);
    assert.equal(h.calls.filter((call) => call.url.includes("/download?")).length, 1);
    assert.equal(existsSync(hostileDir), false);
    // 没有图片上下文（图片只有 media.aes_key base64 也能解）——再投一张只有 base64 aes_key 的图
    assert.equal(h.state.getContextToken("wechat:private:wx_u1"), undefined, "空 context_token 不缓存");
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("入站图片下载/解密失败不阻塞：正文标记 [图片 读不到]，不落半成品", async () => {
  const h = harness(deliverOnce(
    [inboundWire({ item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "BAD", aes_key: randomBytes(16).toString("base64") } } }] })],
    (call, init) => {
      if (isGetUpdates(call)) return hangUntilAbort(init);
      if (call.url.includes("/download?")) return new Response("garbage-not-aes-block", { status: 200 });
      return json({ ret: 0 }, 404);
    },
  ));
  try {
    const received: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => received.push(message));
    await h.transport.start();
    await until(() => received.length === 1);
    assert.equal(received[0]!.text, "[图片 读不到]");
    assert.deepEqual(received[0]!.images, []);
    assert.equal(existsSync(join(h.mediaRoot, "inbound")) && readdirSync(join(h.mediaRoot, "inbound")).length > 0, false);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("入站图片只在 downloadImageAllowed 放行时下载（与 QQ shouldDownloadMedia 同口径）", async () => {
  const eq = encryptAesEcb(IMAGE_PLAIN, IMAGE_KEY);
  let downloads = 0;
  const h = harness(
    deliverOnce(
      [inboundWire({ item_list: [{ type: 2, image_item: { media: { encrypt_query_param: IMAGE_EQP, aes_key: IMAGE_KEY.toString("base64") } } }] })],
      (call, init) => {
        if (isGetUpdates(call)) return hangUntilAbort(init);
        if (call.url.includes("/download?")) {
          downloads += 1;
          return new Response(new Uint8Array(eq), { status: 200 });
        }
        return json({ ret: 0 }, 404);
      },
    ),
    { downloadImageAllowed: (chatKey) => chatKey === "wechat:private:wx_master" },
  );
  try {
    const received: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => received.push(message));
    await h.transport.start();
    await until(() => received.length === 1);
    assert.equal(downloads, 0);
    assert.equal(received[0]!.text, "[图片 未下载]");
    assert.deepEqual(received[0]!.images, []);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("入站语音带 ASR 转写：voiceTranscript 填充并合入可见正文", async () => {
  const h = harness(deliverOnce([inboundWire({ item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: "VQP", aes_key: "x" }, text: "明天一起吃饭吗", playtime: 2300 } }] })]));
  try {
    const received: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => received.push(message));
    await h.transport.start();
    await until(() => received.length === 1);
    assert.equal(received[0]!.voiceTranscript, "明天一起吃饭吗");
    assert.equal(received[0]!.text.includes("明天一起吃饭吗"), true);
    assert.equal(received[0]!.text.includes("[语音"), true);
    // 语音媒体本期不下载（无 SILK 解码器）：不发生任何 CDN 请求
    assert.equal(h.calls.some((call) => call.url.includes("/download?")), false);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("预留群聊入站：传输层映射 wechat:group:room_99，groupChat:false 的适配器 fail closed 不下发", async () => {
  const h = harness(deliverOnce([inboundWire({ group_id: "room_99", from_user_id: "wx_u7", item_list: [{ type: 1, text_item: { text: "群里好" } }] })]));
  const adapter = createWeChatAdapter(h.transport);
  try {
    const raw: WeChatInboundMessage[] = [];
    h.transport.onMessage((message) => raw.push(message));
    const delivered: ChannelMessage[] = [];
    adapter.onMessage((message) => delivered.push(message));
    await adapter.start();
    await until(() => raw.length === 1);
    assert.equal(raw[0]!.chatKey, "wechat:group:room_99");
    assert.equal(raw[0]!.userId, "wx_u7");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delivered.length, 0, "groupChat:false 下群聊不下发、不建会话");

    // 能力放开后（后续版本）照常下发，且键形态正确
    const h2 = harness(deliverOnce([inboundWire({ group_id: "room_99", from_user_id: "wx_u7" })]));
    const open2 = createWeChatAdapter(h2.transport, { groupChat: true });
    try {
      const opened2: ChannelMessage[] = [];
      open2.onMessage((message) => opened2.push(message));
      await open2.start();
      await until(() => opened2.length === 1);
      assert.equal(opened2[0]!.chatKey, "wechat:group:room_99");
      assert.equal(opened2[0]!.kind, "group");
      assert.equal(opened2[0]!.groupId, "room_99");
      assert.equal(opened2[0]!.platform, "wechat");
    } finally {
      await open2.stop();
      h2.dispose();
    }
  } finally {
    await adapter.stop();
    h.dispose();
  }
});

// ───────────────────────── 传输层：context_token 串行链 ─────────────────────────

test("context_token 跨调用串行衔接：sendText 两条依次带 ctx_1 → ctx_2，随后 sendImage 带上 ctx_3", async () => {
  let sendIndex = 0;
  const eq = encryptAesEcb(IMAGE_PLAIN, IMAGE_KEY);
  const deliver = deliverOnce([inboundWire()]);
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return deliver(call, init);
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      sendIndex += 1;
      return json({ message_id: 100 + sendIndex, ret: 0, context_token: `ctx_${sendIndex + 1}` });
    }
    if (call.url.endsWith("/ilink/bot/getuploadurl")) {
      return json({ upload_full_url: `${CDN_BASE}/upload?encrypted_query_param=UP&filekey=fk` });
    }
    if (call.url.startsWith(`${CDN_BASE}/upload`)) return new Response("", { status: 200, headers: { "x-encrypted-param": "DQP-out" } });
    return json({ ret: 0 }, 404);
  });
  try {
    await h.transport.start();
    await until(() => h.state.getContextToken("wechat:private:wx_u1") === "ctx_1");
    const addr = "wechat:private:wx_u1#鲸鱼娘";
    const ids = await h.transport.sendText(addr, ["第一条", "第二条"]);
    assert.deepEqual(ids, ["101", "102"]);
    assert.equal(h.state.getContextToken("wechat:private:wx_u1"), "ctx_3");

    const imgPath = join(h.mediaRoot, "out.png");
    writeFileSync(imgPath, IMAGE_PLAIN);
    const imageId = await h.transport.sendImage("wechat:private:wx_u1", imgPath);
    assert.equal(imageId, "103");

    const bodies = sendMessageBodies(h.calls);
    assert.equal(bodies.length, 3);
    assert.equal(bodies[0]!.msg["context_token"], "ctx_1");
    assert.equal(bodies[1]!.msg["context_token"], "ctx_2");
    assert.equal(bodies[2]!.msg["context_token"], "ctx_3", "sendImage 必须衔接 sendText 最后一次续签的 token");
    assert.equal(bodies[2]!.msg["to_user_id"], "wx_u1");
    // 上传三步：getuploadurl 带密文长度与 hex aeskey → CDN POST 密文 → 图片项引用下载参数
    const upload = h.calls.find((call) => call.url.endsWith("/ilink/bot/getuploadurl"))!;
    const uploadBody = upload.json();
    assert.equal(uploadBody["media_type"], 1);
    assert.equal(uploadBody["filesize"], eq.length);
    assert.equal(uploadBody["rawsize"], IMAGE_PLAIN.length);
    assert.match(String(uploadBody["aeskey"]), /^[0-9a-f]{32}$/);
    const cdn = h.calls.find((call) => call.url.startsWith(`${CDN_BASE}/upload`))!;
    assert.equal(cdn.method, "POST");
    assert.equal(cdn.bodyLength, eq.length, "CDN 收到的是 AES 密文");
    const imageItem = (bodies[2]!.msg["item_list"] as Array<{ type: number; image_item: { media: Record<string, unknown>; mid_size?: number } }>)[0]!;
    assert.equal(imageItem.type, 2);
    assert.equal(imageItem.image_item.media["encrypt_query_param"], "DQP-out");
    assert.equal(imageItem.image_item.mid_size, eq.length);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("第 2 条发送失败时抛带 sentIds:[第一条 id] 的 ChannelSendFailure（不带 notSent）", async () => {
  let sendIndex = 0;
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      sendIndex += 1;
      return sendIndex === 1 ? json({ message_id: 201, ret: 0 }) : new Response("boom", { status: 500 });
    }
    return json({ ret: 0 }, 404);
  });
  try {
    await h.transport.start();
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["第一条", "第二条"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.deepEqual(error.sentIds, ["201"]);
      assert.equal(error.notSent, undefined);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

function isSendFailure(error: unknown): error is ChannelSendFailure {
  return error instanceof Error && (("sentIds" in error && Array.isArray(error.sentIds)) || ("notSent" in error && error.notSent === true));
}

// ───────────────────────── 传输层：-14 冷却与退避 ─────────────────────────

test("长轮询收到 -14：isConnected=false，冷却 < 1h 期间零请求、sendText 抛 notSent:true，满 1h 自动恢复", async () => {
  let clock = 1_700_000_000_000;
  const sleeps: number[] = [];
  let release: (() => void) | undefined;
  const sleep: IlinkSleep = (ms, signal) => {
    sleeps.push(ms);
    return new Promise<void>((resolve) => {
      release = resolve;
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  const h = harness(
    (call, init) => {
      if (isGetUpdates(call)) {
        if (h.calls.filter(isGetUpdates).length === 1) return json({ ret: -14, errcode: -14, errmsg: "session timeout" });
        return hangUntilAbort(init);
      }
      if (call.url.endsWith("/ilink/bot/sendmessage")) return json({ message_id: 500, ret: 0 });
      return json({ ret: 0 }, 404);
    },
    { now: () => clock, sleep },
  );
  try {
    await assert.rejects(h.transport.start(), /-14/, "首轮长轮询立即 -14 时 start 抛错，供 startAll / 横幅如实报告");
    await until(() => h.transport.isConnected() === false);
    assert.equal(h.calls.filter(isGetUpdates).length, 1);
    await until(() => sleeps.length === 1);
    assert.equal(sleeps[0], 3_600_000, "冷却睡眠请求整 1h");
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["在吗"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      assert.equal(error.sentIds, undefined);
      return true;
    });

    clock += 59 * 60_000;
    assert.equal(h.transport.isConnected(), false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.calls.filter(isGetUpdates).length, 1, "冷却期内零请求");

    clock += 2 * 60_000;
    release?.();
    await until(() => h.transport.isConnected() === true);
    await until(() => h.calls.filter(isGetUpdates).length === 2, 2_000);
    const ids = await h.transport.sendText("wechat:private:wx_u1", ["恢复了"]);
    assert.deepEqual(ids, ["500"], "冷却结束后发送不再被 notSent 拦截");
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("连续 3 次网络错误触发 30s 退避（注入 sleep 断言参数），之后按 2s 重试", async () => {
  const sleeps: number[] = [];
  const sleep: IlinkSleep = async (ms) => {
    sleeps.push(ms);
  };
  let attempts = 0;
  const h = harness(
    (call, init) => {
      if (isGetUpdates(call)) {
        attempts += 1;
        if (attempts <= 3) throw new TypeError("fetch failed");
        if (attempts <= 4) throw new TypeError("fetch failed");
        return hangUntilAbort(init);
      }
      return json({ ret: 0 }, 404);
    },
    { sleep },
  );
  try {
    await h.transport.start();
    await until(() => sleeps.length === 4);
    assert.deepEqual(sleeps, [2_000, 2_000, 30_000, 2_000]);
    assert.equal(h.transport.isConnected(), true, "网络抖动不算掉线");
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("「正在输入」提示按官方 SDK 流程尽力而为：getconfig 一次缓存 → sendtyping(1) → sendmessage → sendtyping(2)", async () => {
  const order: string[] = [];
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/getconfig")) {
      order.push("getconfig");
      return json({ ret: 0, typing_ticket: "tt-1" });
    }
    if (call.url.endsWith("/ilink/bot/sendtyping")) {
      order.push(`typing:${(JSON.parse(call.body) as { status: number }).status}`);
      return json({ ret: 0 });
    }
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      order.push("send");
      return json({ message_id: 600, ret: 0 });
    }
    return json({ ret: 0 }, 404);
  });
  try {
    await h.transport.start();
    await until(() => h.calls.filter(isGetUpdates).length === 1);
    await h.transport.sendText("wechat:private:wx_u1", ["一", "二"]);
    await h.transport.sendText("wechat:private:wx_u1", ["三"]);
    assert.deepEqual(order, ["getconfig", "typing:1", "send", "send", "typing:2", "typing:1", "send", "typing:2"], "typing_ticket 每对端只取一次");
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("stop 幂等且能在长轮询挂起时立即返回；未 start 的传输层 isConnected=false", async () => {
  const h = harness((call, init) => (isGetUpdates(call) ? hangUntilAbort(init) : json({ ret: 0 }, 404)));
  assert.equal(h.transport.isConnected(), false);
  await h.transport.start();
  await until(() => h.calls.filter(isGetUpdates).length === 1);
  await h.transport.stop();
  await h.transport.stop();
  assert.equal(h.transport.isConnected(), false);
  h.dispose();
});

// ───────────────────────── 适配器层 ─────────────────────────

test("WECHAT_ILINK_CAPABILITIES 形态与 createWeChatAdapter 的平台 / selfId / 能力收敛", () => {
  assert.deepEqual(WECHAT_ILINK_CAPABILITIES, {
    groupChat: false,
    privateChat: true,
    react: false,
    quote: false,
    mention: false,
    image: true,
    voice: true,
    video: false,
    groupMembers: false,
    poke: false,
    forward: false,
    file: false,
  });
  const h = harness((call, init) => (isGetUpdates(call) ? hangUntilAbort(init) : json({ ret: 0 }, 404)));
  const adapter = createWeChatAdapter(h.transport);
  assert.equal(adapter.platform, "wechat");
  assert.equal(adapter.selfId, "bot_1@im.bot");
  // 传输层没有 sendVoice（无 SILK 编码器）时 voice 自动收敛为 false（fail closed，不让模型白耗语音额度）
  assert.equal(adapter.capabilities.voice, false);
  assert.equal(adapter.sendVoice, undefined);
  assert.equal(adapter.react, undefined);
  assert.equal(adapter.sendPoke, undefined);
  const forced = createWeChatAdapter(h.transport, { voice: true });
  assert.equal(forced.capabilities.voice, true, "显式覆盖优先");
  const withVoice = createIlinkTransport({
    client: new IlinkClient({ apiBase: API_BASE, botToken: TOKEN, fetch: async () => json({}) }),
    state: h.state,
    mediaRoot: h.mediaRoot,
    selfId: "bot_1@im.bot",
    encodeVoice: async () => new Uint8Array([1, 2, 3]),
  });
  assert.equal(createWeChatAdapter(withVoice).capabilities.voice, true);
  h.dispose();
});

test("适配器入站转 ChannelMessage：platform/kind/userId/nickname/images/voiceTranscript 齐全，mentionsBot 恒 false", async () => {
  const eq = encryptAesEcb(IMAGE_PLAIN, IMAGE_KEY);
  const h = harness(deliverOnce(
    [
      inboundWire({
        item_list: [
          { type: 2, image_item: { media: { encrypt_query_param: IMAGE_EQP, aes_key: IMAGE_KEY.toString("base64") } } },
          { type: 3, voice_item: { media: { encrypt_query_param: "VQP" }, text: "转写内容" } },
          { type: 1, text_item: { text: "正文" } },
        ],
      }),
    ],
    (call, init) => {
      if (isGetUpdates(call)) return hangUntilAbort(init);
      if (call.url.includes("/download?")) return new Response(new Uint8Array(eq), { status: 200 });
      return json({ ret: 0 }, 404);
    },
  ));
  const adapter = createWeChatAdapter(h.transport);
  try {
    const received: ChannelMessage[] = [];
    const unsubscribe = adapter.onMessage((message) => received.push(message));
    await adapter.start();
    await until(() => received.length === 1);
    const message = received[0]!;
    assert.equal(message.platform, "wechat");
    assert.equal(message.kind, "private");
    assert.equal(message.chatKey, "wechat:private:wx_u1");
    assert.equal(message.userId, "wx_u1");
    assert.equal(message.nickname, "wx_u1", "微信入站无昵称字段，以用户 id 兜底");
    assert.equal(message.messageId, "90071992547409931");
    assert.equal(message.mentionsBot, false);
    assert.deepEqual(message.imageSegments, []);
    assert.deepEqual(message.replyIds, []);
    assert.equal(message.images.length, 1);
    assert.match(message.images[0]!.ref, /^inbound\/wechat-[0-9a-f]{16}\.png$/);
    assert.equal(message.voiceTranscript, "转写内容");
    assert.equal(message.text.includes("正文"), true);
    assert.equal(message.text.includes(`[图片 ${message.images[0]!.ref}]`), true);
    unsubscribe();
  } finally {
    await adapter.stop();
    h.dispose();
  }
});

test("适配器出站：sendText 逐条触发 onSent、忽略 quote/mentions；未连接或群聊目标抛 notSent 的 ChannelSendFailure", async () => {
  let sendIndex = 0;
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      sendIndex += 1;
      return json({ message_id: 300 + sendIndex, ret: 0 });
    }
    return json({ ret: 0 }, 404);
  });
  const adapter = createWeChatAdapter(h.transport);
  try {
    const sent: string[] = [];
    adapter.onSent((chatKey) => sent.push(chatKey));
    await assert.rejects(adapter.sendText("wechat:private:wx_u1", ["未连接"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      return true;
    });
    await adapter.start();
    const ids = await adapter.sendText("wechat:private:wx_u1#鲸鱼娘", ["一", "二"], { quote: "ignored", mentions: ["wx_u1"] });
    assert.deepEqual(ids, ["301", "302"]);
    assert.deepEqual(sent, ["wechat:private:wx_u1", "wechat:private:wx_u1"], "onSent 逐条且为剥离后缀的基础键");
    await assert.rejects(adapter.sendText("wechat:group:room_99", ["群发"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      return true;
    });
    assert.equal(sendMessageBodies(h.calls).length, 2, "群聊一条都没发出去");
    const imageId = await adapter.sendImage("wechat:private:wx_u1", join(h.mediaRoot, "missing.png"));
    assert.equal(imageId, undefined, "本地图片读不到 → undefined，不抛");
  } finally {
    await adapter.stop();
    h.dispose();
  }
});

test("IlinkTokenInvalidError 在发送途中出现也进入冷却：下一条发送 notSent", async () => {
  let sendIndex = 0;
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      sendIndex += 1;
      return sendIndex === 1 ? json({ message_id: 401, ret: 0 }) : json({ ret: -14, errcode: -14 });
    }
    return json({ ret: 0 }, 404);
  });
  try {
    await h.transport.start();
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["一", "二"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.deepEqual(error.sentIds, ["401"]);
      assert.equal(h.transport.isConnected(), false);
      return true;
    });
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["三"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      return true;
    });
    void IlinkTokenInvalidError;
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

// ───────────────────────── 修复回归（阶段 ③ code-review） ─────────────────────────

test("游标在整批消息处理完之后才落盘：处理中途停机时游标不前进（重启重拉同批，不永久丢消息）", async () => {
  // 第一批两条：处理第一条时停机 → 第二条没处理 → 游标必须还停在旧值，下次启动服务端会重给这一批
  const h = harness(deliverOnce([inboundWire({ message_id: 1, context_token: "ctx_1" }), inboundWire({ message_id: 2, context_token: "ctx_2" })]));
  try {
    const received: number[] = [];
    let stopped = false;
    h.transport.onMessage((message) => {
      received.push(Number(message.messageId));
      if (!stopped) {
        stopped = true;
        void h.transport.stop();
      }
    });
    await h.transport.start();
    await until(() => stopped);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(received, [1], "停机后同批剩余消息不再处理");
    assert.equal(h.state.loadState().getUpdatesBuf, "", "整批没处理完就不落盘游标（修复前这里已是 buf-1，第二条永久丢）");
    assert.equal(h.transport.isConnected(), false);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("sendImage 在 getuploadurl 遇 -14：进入冷却、不再发 sendmessage，下一条发送 notSent", async () => {
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/getuploadurl")) return json({ ret: -14, errcode: -14, errmsg: "session timeout" });
    return json({ ret: 0 }, 404);
  });
  try {
    await h.transport.start();
    assert.equal(h.transport.isConnected(), true);
    const file = join(h.mediaRoot, "out.png");
    writeFileSync(file, IMAGE_PLAIN);
    await assert.rejects(h.transport.sendImage("wechat:private:wx_u1", file), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true, "一条都没送出 → notSent（drain 丢队首）");
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
    assert.equal(h.transport.isConnected(), false, "-14 进入 1h 冷却");
    assert.equal(h.calls.filter((call) => call.url.endsWith("/ilink/bot/sendmessage")).length, 0, "getuploadurl 已 -14 就不再白发 sendmessage");
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["三"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      return true;
    });
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});

test("getconfig（正在输入提示）遇 -14：立即冷却并中断本次发送，不再白发 sendtyping / sendmessage", async () => {
  const h = harness((call, init) => {
    if (isGetUpdates(call)) return hangUntilAbort(init);
    if (call.url.endsWith("/ilink/bot/getconfig")) return json({ ret: -14, errcode: -14, errmsg: "session timeout" });
    return json({ ret: 0 });
  });
  try {
    await h.transport.start();
    await assert.rejects(h.transport.sendText("wechat:private:wx_u1", ["在吗"]), (error: unknown) => {
      assert.ok(isSendFailure(error));
      assert.equal(error.notSent, true);
      return true;
    });
    assert.equal(h.transport.isConnected(), false);
    assert.equal(h.calls.filter((call) => call.url.endsWith("/ilink/bot/sendtyping")).length, 0);
    assert.equal(h.calls.filter((call) => call.url.endsWith("/ilink/bot/sendmessage")).length, 0);
  } finally {
    await h.transport.stop();
    h.dispose();
  }
});
