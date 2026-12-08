/**
 * 微信 iLink 协议层（多平台计划 Task 5）：加密、持久化状态与纯 fetch 客户端的离线单测。
 *
 * 契约：AES-128-ECB（PKCS7）往返与 node:crypto 逐字一致，aeskey 同时认 raw base64 / 32 位 hex；
 * botToken 只存 config/auth.json 的 wechat 条目（保留其他 provider、恒 0600），非敏感游标与
 * context_token 缓存存 var/wechat/state.json 且重启不丢；客户端协议头齐全、登录接口不带
 * Authorization、uint64 id 无损为 string、-14 抛 IlinkTokenInvalidError；getUploadUrl →
 * uploadCdn → sendMessage 三步上传与 AES 解密下载闭环。零外网：fetch 全部 mock。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aesEcbPaddedSize,
  decodeIlinkAesKey,
  decryptAesEcb,
  encryptAesEcb,
  generateWechatUin,
  signUploadFileKey,
} from "../src/adapters/wechat/ilink-crypto.ts";
import { IlinkStateStore, type IlinkAuthRecord } from "../src/adapters/wechat/ilink-state.ts";
import {
  IlinkApiError,
  IlinkClient,
  IlinkTokenInvalidError,
  type IlinkGetUpdatesResponse,
  type IlinkOutboundMessage,
} from "../src/adapters/wechat/ilink-client.ts";

/** 每条用例一个独立临时目录，隔离 auth.json / state.json。 */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "yugang-wechat-ilink-"));
}

// ───────────────────────── 加密 ─────────────────────────

test("decodeIlinkAesKey 兼容 raw base64、32 位 hex 的 base64 与裸 hex，非法输入直接抛", () => {
  const raw = randomBytes(16);
  const hex = raw.toString("hex");
  assert.deepEqual(decodeIlinkAesKey(raw.toString("base64")), raw);
  assert.deepEqual(decodeIlinkAesKey(Buffer.from(hex, "ascii").toString("base64")), raw);
  assert.deepEqual(decodeIlinkAesKey(hex), raw);
  assert.throws(() => decodeIlinkAesKey(Buffer.from("tooshort").toString("base64")), /16 字节|aes/i);
  assert.throws(() => decodeIlinkAesKey("zzzz"), /aes/i);
});

test("encryptAesEcb / decryptAesEcb 往返一致且与 node:crypto aes-128-ecb 逐字节相同", () => {
  const key = randomBytes(16);
  for (const size of [0, 1, 15, 16, 17, 1024 * 3 + 5]) {
    const plain = randomBytes(size);
    const cipher = encryptAesEcb(plain, key);
    assert.equal(cipher.length, aesEcbPaddedSize(size));
    const expected = createCipheriv("aes-128-ecb", key, null);
    const expectedBytes = Buffer.concat([expected.update(plain), expected.final()]);
    assert.deepEqual(cipher, expectedBytes);
    assert.deepEqual(decryptAesEcb(cipher, key), plain);
  }
  assert.throws(() => decryptAesEcb(Buffer.alloc(0), key));
  // 密钥必须是 16 字节
  assert.throws(() => encryptAesEcb(Buffer.from("x"), randomBytes(32)));
});

test("generateWechatUin 是 base64(十进制数字串)，signUploadFileKey 为确定性 md5 hex", () => {
  const uin = generateWechatUin();
  assert.match(Buffer.from(uin, "base64").toString("utf8"), /^\d{1,10}$/);
  assert.notEqual(generateWechatUin(), generateWechatUin());
  const sig = signUploadFileKey("filekey-abc", 1_700_000_000_000);
  assert.match(sig, /^[0-9a-f]{32}$/);
  assert.equal(sig, signUploadFileKey("filekey-abc", 1_700_000_000_000));
  assert.notEqual(sig, signUploadFileKey("filekey-abc", 1_700_000_000_001));
});

// ───────────────────────── 状态存储 ─────────────────────────

const sampleAuth = (): IlinkAuthRecord => ({
  botToken: "tok-secret-DO-NOT-LOG",
  ilinkBotId: "bot_123@im.bot",
  ilinkUserId: "wx_u1",
  apiBase: "https://ilinkai.weixin.qq.com",
  updatedAt: 1_700_000_000_000,
});

test("saveAuth 写 auth.json 的 wechat 条目：保留其他 provider、恒 0600、重启后 loadAuth 无损", () => {
  const dir = tempDir();
  try {
    const authPath = join(dir, "auth.json");
    writeFileSync(authPath, JSON.stringify({ deepseek: { type: "api_key", key: "sk-keep" } }), { mode: 0o600 });
    // 故意放宽权限，验证 saveAuth 会收回 0600
    writeFileSync(authPath, JSON.stringify({ deepseek: { type: "api_key", key: "sk-keep" } }), { mode: 0o644 });
    const store = new IlinkStateStore({ authPath, statePath: join(dir, "state.json") });
    store.saveAuth(sampleAuth());

    assert.equal(statSync(authPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(parsed["deepseek"], { type: "api_key", key: "sk-keep" });
    assert.deepEqual(parsed["wechat"], sampleAuth());

    // 新进程（新实例）读回：无损
    const restarted = new IlinkStateStore({ authPath, statePath: join(dir, "state.json") });
    assert.deepEqual(restarted.loadAuth(), sampleAuth());

    restarted.clearAuth();
    const after = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    assert.equal(after["wechat"], undefined);
    assert.deepEqual(after["deepseek"], { type: "api_key", key: "sk-keep" });
    assert.equal(restarted.loadAuth(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveAuth 在 auth.json 不存在时新建且 0600；损坏的 JSON 不被静默覆盖", () => {
  const dir = tempDir();
  try {
    const authPath = join(dir, "auth.json");
    const store = new IlinkStateStore({ authPath, statePath: join(dir, "state.json") });
    store.saveAuth(sampleAuth());
    assert.equal(existsSync(authPath), true);
    assert.equal(statSync(authPath).mode & 0o777, 0o600);
    assert.deepEqual(store.loadAuth(), sampleAuth());

    writeFileSync(authPath, "{ not json", { mode: 0o600 });
    assert.throws(() => store.saveAuth(sampleAuth()), /损坏/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state.json 持久化 getUpdatesBuf 与 contextTokens，重启不丢，且绝不混入 botToken", () => {
  const dir = tempDir();
  try {
    const authPath = join(dir, "auth.json");
    const statePath = join(dir, "wechat", "state.json");
    const store = new IlinkStateStore({ authPath, statePath });
    store.saveAuth(sampleAuth());
    assert.equal(existsSync(statePath), false, "没写游标前不该有 state.json");

    store.saveUpdatesBuf("buf-1");
    store.setContextToken("wechat:private:wx_u1", "ctx_1");
    store.setContextToken("wechat:private:wx_u2", "ctx_2");

    const restarted = new IlinkStateStore({ authPath, statePath });
    assert.equal(restarted.loadState().getUpdatesBuf, "buf-1");
    assert.equal(restarted.getContextToken("wechat:private:wx_u1"), "ctx_1");
    assert.equal(restarted.getContextToken("wechat:private:wx_u2"), "ctx_2");
    assert.equal(restarted.getContextToken("wechat:private:nobody"), undefined);

    restarted.clearContextToken("wechat:private:wx_u1");
    assert.equal(restarted.getContextToken("wechat:private:wx_u1"), undefined);
    assert.equal(restarted.getContextToken("wechat:private:wx_u2"), "ctx_2");
    restarted.saveUpdatesBuf("buf-2");
    assert.equal(restarted.getContextToken("wechat:private:wx_u2"), "ctx_2", "写游标不能丢 contextTokens");
    assert.equal(restarted.loadState().getUpdatesBuf, "buf-2");

    const raw = readFileSync(statePath, "utf8");
    assert.equal(raw.includes("tok-secret"), false, "botToken 绝不落 state.json");
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "wechat")).mode & 0o700, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("缺省路径派生自 src/paths.ts（auth.json 与 var/wechat/state.json）", () => {
  const store = new IlinkStateStore();
  assert.equal(store.authPath.endsWith(join("config", "auth.json")), true);
  assert.equal(store.statePath.endsWith(join("var", "wechat", "state.json")), true);
});

// ───────────────────────── 客户端 ─────────────────────────

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** 可编程 fetch：按序返回预设响应，并记录每次调用的 url / method / headers / body。 */
function mockFetch(responses: Array<{ status?: number; body?: string; headers?: Record<string, string>; raw?: Buffer }>) {
  const calls: RecordedCall[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => {
      headers[k] = v;
    });
    calls.push({ url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : "" });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`mock fetch 没有第 ${calls.length} 条预设响应`);
    if (next.raw) return new Response(new Uint8Array(next.raw), { status: next.status ?? 200, headers: next.headers });
    return new Response(next.body ?? "", { status: next.status ?? 200, headers: { "content-type": "application/json", ...next.headers } });
  };
  return { fetchMock, calls };
}

const API_BASE = "https://ilinkai.weixin.qq.com";
const CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const TOKEN = "tok-secret-DO-NOT-LOG";

function clientWith(responses: Parameters<typeof mockFetch>[0], extra: Partial<ConstructorParameters<typeof IlinkClient>[0]> = {}) {
  const { fetchMock, calls } = mockFetch(responses);
  const client = new IlinkClient({ apiBase: API_BASE, cdnBase: CDN_BASE, botToken: TOKEN, fetch: fetchMock, ...extra });
  return { client, calls };
}

test("getUpdates 带完整协议头与 base_info，uint64 message_id 无损为 string", async () => {
  const { client, calls } = clientWith([
    // 服务端把 uint64 当裸数字发：90071992547409931 > 2^53，JSON.parse 会丢精度
    { body: `{"ret":0,"msgs":[{"message_id":90071992547409931,"from_user_id":"wx_u1","message_type":1,"item_list":[{"type":1,"text_item":{"text":"hi"}}],"context_token":"ctx_1"}],"get_updates_buf":"buf-next","longpolling_timeout_ms":35000}` },
  ]);
  const resp: IlinkGetUpdatesResponse = await client.getUpdates("buf-prev");
  assert.equal(resp.msgs?.[0]?.messageId, "90071992547409931");
  assert.equal(resp.getUpdatesBuf, "buf-next");
  assert.equal(resp.msgs?.[0]?.contextToken, "ctx_1");

  const call = calls[0]!;
  assert.equal(call.url, `${API_BASE}/ilink/bot/getupdates`);
  assert.equal(call.method, "POST");
  assert.equal(call.headers["content-type"], "application/json");
  assert.equal(call.headers["authorizationtype"], "ilink_bot_token");
  assert.equal(call.headers["authorization"], `Bearer ${TOKEN}`);
  assert.equal(call.headers["ilink-app-id"], "bot");
  assert.equal(call.headers["ilink-app-clientversion"], "768");
  assert.match(Buffer.from(call.headers["x-wechat-uin"], "base64").toString("utf8"), /^\d{1,10}$/);
  const body = JSON.parse(call.body) as { get_updates_buf: string; base_info: { channel_version: string } };
  assert.equal(body.get_updates_buf, "buf-prev");
  assert.equal(typeof body.base_info.channel_version, "string");
});

test("getUpdates 遇 errcode -14 抛 IlinkTokenInvalidError，错误信息不含 botToken", async () => {
  const { client } = clientWith([{ body: `{"ret":-14,"errcode":-14,"errmsg":"session timeout"}` }]);
  await assert.rejects(client.getUpdates(""), (error: unknown) => {
    assert.ok(error instanceof IlinkTokenInvalidError);
    assert.equal(error.errcode, -14);
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
  // 仅 ret 字段带 -14 也同样处理
  const { client: client2 } = clientWith([{ body: `{"ret":-14}` }]);
  await assert.rejects(client2.getUpdates(""), IlinkTokenInvalidError);
});

test("getBotQrcode / getQrcodeStatus 不带 Authorization，URL 与方法符合协议", async () => {
  const { client, calls } = clientWith([
    { body: `{"qrcode":"qr-1","qrcode_img_content":"data:image/png;base64,AAAA"}` },
    { body: `{"status":"confirmed","bot_token":"tok-new","ilink_bot_id":"bot_1@im.bot","ilink_user_id":"wx_master","baseurl":"https://ilinkai.weixin.qq.com"}` },
  ]);
  const qr = await client.getBotQrcode();
  assert.equal(qr.qrcode, "qr-1");
  assert.equal(qr.qrcodeImgContent, "data:image/png;base64,AAAA");
  assert.equal(calls[0]!.url, `${API_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`);
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]!.body), {}, "空对象请求体");
  assert.equal(calls[0]!.headers["authorization"], undefined);
  assert.equal(calls[0]!.headers["authorizationtype"], undefined);

  const status = await client.getQrcodeStatus("qr-1");
  assert.equal(status.status, "confirmed");
  assert.equal(status.botToken, "tok-new");
  assert.equal(status.ilinkUserId, "wx_master");
  assert.equal(calls[1]!.url, `${API_BASE}/ilink/bot/get_qrcode_status?qrcode=qr-1`);
  assert.equal(calls[1]!.method, "GET");
  assert.equal(calls[1]!.headers["authorization"], undefined);
});

test("sendMessage 透传 context_token，以 string 返回 uint64 message_id 与滚动续签的 context_token", async () => {
  const { client, calls } = clientWith([{ body: `{"message_id":17961234567890123456,"ret":0,"context_token":"ctx_2"}` }]);
  const msg: IlinkOutboundMessage = {
    toUserId: "wx_u1",
    contextToken: "ctx_1",
    items: [{ type: 1, textItem: { text: "你好" } }],
  };
  const result = await client.sendMessage(msg);
  assert.equal(result.messageId, "17961234567890123456");
  assert.equal(result.contextToken, "ctx_2");
  const call = calls[0]!;
  assert.equal(call.url, `${API_BASE}/ilink/bot/sendmessage`);
  const body = JSON.parse(call.body) as { msg: Record<string, unknown>; base_info: unknown };
  assert.equal(body.msg["to_user_id"], "wx_u1");
  assert.equal(body.msg["context_token"], "ctx_1");
  assert.equal(body.msg["message_type"], 2);
  assert.equal(body.msg["message_state"], 2);
  assert.equal(body.msg["from_user_id"], "");
  assert.equal(typeof body.msg["client_id"], "string");
  assert.deepEqual(body.msg["item_list"], [{ type: 1, text_item: { text: "你好" } }]);
  assert.ok(body.base_info);
});

test("sendMessage 非 0 ret 与非 2xx 均抛错且不泄露 token", async () => {
  const { client } = clientWith([{ body: `{"ret":-1,"errmsg":"bad"}` }]);
  await assert.rejects(client.sendMessage({ toUserId: "wx_u1", items: [{ type: 1, textItem: { text: "x" } }] }), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e instanceof IlinkTokenInvalidError, false);
    assert.equal(e.message.includes(TOKEN), false);
    return true;
  });
  const { client: client2 } = clientWith([{ status: 502, body: "bad gateway" }]);
  await assert.rejects(client2.getUpdates(""), (e: unknown) => {
    assert.ok(e instanceof IlinkApiError);
    assert.equal(e.status, 502);
    assert.equal(e.message.includes(TOKEN), false);
    return true;
  });
});

test("三步上传与解密下载：getUploadUrl → uploadCdn → sendMessage；downloadMedia 用 aeskey 解回明文", async () => {
  const key = randomBytes(16);
  const plain = randomBytes(1024 * 7 + 3);
  const { fetchMock, calls } = mockFetch([
    { body: `{"upload_full_url":"${CDN_BASE}/upload?encrypted_query_param=UP&filekey=fk"}` },
    { headers: { "x-encrypted-param": "DQP" } },
    { body: `{"message_id":"7","ret":0}` },
    { raw: encryptAesEcb(plain, key) },
    { raw: encryptAesEcb(plain, key) },
  ]);
  const client = new IlinkClient({ apiBase: API_BASE, cdnBase: CDN_BASE, botToken: TOKEN, fetch: fetchMock });

  const upload = await client.getUploadUrl({
    filekey: "fk",
    mediaType: 1,
    toUserId: "wx_u1",
    rawSize: plain.length,
    rawFileMd5: "md5",
    fileSize: aesEcbPaddedSize(plain.length),
    aesKeyHex: key.toString("hex"),
    noNeedThumb: true,
  });
  assert.equal(upload.uploadFullUrl, `${CDN_BASE}/upload?encrypted_query_param=UP&filekey=fk`);
  const uploadBody = JSON.parse(calls[0]!.body) as Record<string, unknown>;
  assert.equal(uploadBody["media_type"], 1);
  assert.equal(uploadBody["no_need_thumb"], true);
  assert.equal(uploadBody["aeskey"], key.toString("hex"));
  assert.equal(uploadBody["filesize"], aesEcbPaddedSize(plain.length));
  assert.equal(uploadBody["rawsize"], plain.length);

  const cipher = encryptAesEcb(plain, key);
  const downloadParam = await client.uploadCdn(upload.uploadFullUrl!, cipher);
  assert.equal(downloadParam, "DQP");
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.headers["content-type"], "application/octet-stream");
  assert.equal(calls[1]!.url, upload.uploadFullUrl);

  const sent = await client.sendMessage({
    toUserId: "wx_u1",
    contextToken: "ctx_1",
    items: [{ type: 2, imageItem: { media: { encryptQueryParam: downloadParam, aesKey: key.toString("base64") }, midSize: cipher.length } }],
  });
  assert.equal(sent.messageId, "7");
  const sentBody = JSON.parse(calls[2]!.body) as { msg: { item_list: Array<{ type: number; image_item: { media: Record<string, unknown> } }> } };
  assert.equal(sentBody.msg.item_list[0]?.type, 2);
  assert.equal(sentBody.msg.item_list[0]?.image_item.media["encrypt_query_param"], "DQP");

  // 下载：默认走 cdnBase/download?encrypted_query_param=，aeskey 认 hex
  const bytes = await client.downloadMedia("DQP", key.toString("hex"));
  assert.deepEqual(Buffer.from(bytes), plain);
  assert.equal(calls[3]!.url, `${CDN_BASE}/download?encrypted_query_param=DQP`);
  // full_url 优先于拼接；aeskey 认 raw base64
  const bytes2 = await client.downloadMedia("", key.toString("base64"), "https://example.invalid/full");
  assert.deepEqual(Buffer.from(bytes2), plain);
  assert.equal(calls[4]!.url, "https://example.invalid/full");
  // 非 2xx 下载抛错
  const { client: client2 } = clientWith([{ status: 403, body: "forbidden" }]);
  await assert.rejects(client2.downloadMedia("DQP", key.toString("hex")), /403/);
});

test("getTypingTicket 与 sendTyping 走 getconfig / sendtyping", async () => {
  const { client, calls } = clientWith([{ body: `{"ret":0,"typing_ticket":"tt-1"}` }, { body: `{"ret":0}` }]);
  const ticket = await client.getTypingTicket("wx_u1", "ctx_1");
  assert.equal(ticket, "tt-1");
  assert.equal(calls[0]!.url, `${API_BASE}/ilink/bot/getconfig`);
  assert.deepEqual(JSON.parse(calls[0]!.body), { ilink_user_id: "wx_u1", context_token: "ctx_1", base_info: JSON.parse(calls[0]!.body).base_info });
  await client.sendTyping("wx_u1", "tt-1", 2);
  assert.equal(calls[1]!.url, `${API_BASE}/ilink/bot/sendtyping`);
  const body = JSON.parse(calls[1]!.body) as { status: number; typing_ticket: string };
  assert.equal(body.status, 2);
  assert.equal(body.typing_ticket, "tt-1");
});

test("getUpdates 客户端超时按长轮询正常返回空响应（不再抛 AbortError）", async () => {
  const fetchMock = ((_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    })) as typeof fetch;
  const client = new IlinkClient({ apiBase: API_BASE, botToken: TOKEN, fetch: fetchMock, longPollTimeoutMs: 5 });
  const resp = await client.getUpdates("buf-keep");
  assert.equal(resp.ret, 0);
  assert.deepEqual(resp.msgs, []);
  assert.equal(resp.getUpdatesBuf, "buf-keep");
});
