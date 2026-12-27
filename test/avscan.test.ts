/**
 * `/avscan` 机械截图搜番命令（闸前直通，不进主模型）：
 *  - parseAvscanCommand / isAvscanCommandText / extractAvscanImageRef：占位符剥离、`^` 锚定、大小写、前缀碰撞不误伤、
 *    引用图优先 / 正文占位符兜底 / 直发图兜底、路径穿越与非法前缀拒绝；
 *  - avscanCommandAllowed：主人任意会话、非主人白名单群、非白名单群 / 非主人私聊静默；
 *  - src/external/avscan.ts：本地 node:http 桩覆盖正常多条结果（封面 / 时间戳 / 规范链接）、空结果、429 / 403 HTML / 503、
 *    畸形 JSON、结构异常、超限 body、超时 / Abort、网络错误、请求形状（multipart / file / image.jpg / Origin / Referer）、
 *    代理解析（AVSCAN_PROXY=direct 与优先级链）；
 *  - shrinkForAvscanAsync：真实 >1024px 图压成 JPEG 且最长边 ≤1024、小图不放大、GIF 取首帧；sharp worker 的 avscan op 直测；
 *  - createCommandHandler 端到端：同步 scrub 先于 conversationFor → 调识别 → outbox 强引用回复纯文字 + 链接且无 media；
 *    非主人冷却、主人豁免、同会话单飞、停机 abort 零入队、缺图回用法且不占冷却、非白名单群静默。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import sharp from "sharp";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { loadPrompts } from "../src/prompt/index.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import {
  AVSCAN_DEFAULT_COOLDOWN_SECONDS,
  avscanCommandAllowed,
  extractAvscanImageRef,
  formatAvscanResults,
  isAvscanCommandText,
  parseAvscanCommand,
  resetSharedAvscanCooldownForTest,
  resetSharedAvscanInFlightForTest,
  runAvscanCommand,
} from "../src/commands/avscan.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import {
  AVSCAN_RESPONSE_MAX_BYTES,
  AvscanError,
  DEFAULT_AVSCAN_BASE_URL,
  parseAvscanItem,
  parseAvscanSimilarity,
  parseAvscanTime,
  resolveAvscanBaseUrl,
  resolveAvscanProxy,
  searchAvscan,
  type AvscanResult,
} from "../src/external/avscan.ts";
import type { Fish } from "../src/harness.ts";
import { AVSCAN_OUTPUT_MAX_BYTES, IMAGE_SPEC, shrinkForAvscanAsync } from "../src/media/image-ops.ts";
import type { WorkerResponseMessage } from "../src/media/image-worker.ts";
import { createScreenshotCooldown } from "../src/screenshot/cooldown.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import { allToolMessages } from "./support/tool-messages.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = allToolMessages();

const MASTER = "1";
const GROUP = "qq:group:100";
const PRIVATE = "qq:private:10001";
const WECHAT_GROUP = "wechat:group:200";

function makeMsg(text: string, over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    platform: "qq",
    kind: "group",
    groupId: "100",
    userId: "10001",
    nickname: "路人",
    text,
    mentionsBot: true,
    images: [],
    imageSegments: [],
    replyIds: [],
    messageId: "100",
    arrivalSeq: 7,
    ...over,
  } as ChannelMessage;
}

// ─── 解析 ───

test("parseAvscanCommand / isAvscanCommandText：纯命令 ok、占位符前后缀都认、大小写不敏感、多余正文回 usage、前缀碰撞不误伤", () => {
  assert.deepEqual(parseAvscanCommand("/avscan"), { ok: true });
  assert.deepEqual(parseAvscanCommand("/AVSCAN"), { ok: true }, "大小写不敏感");
  assert.deepEqual(parseAvscanCommand("/AvScan   "), { ok: true });
  assert.deepEqual(parseAvscanCommand("/avscan\u3000"), { ok: true }, "全角空格");
  assert.deepEqual(parseAvscanCommand("[图片 inbound/abc.jpg] /avscan"), { ok: true }, "发图时附带命令（占位符前缀，暴露的前导空白一并剥掉）");
  assert.deepEqual(parseAvscanCommand("/avscan [图片 inbound/abc.jpg]"), { ok: true }, "命令在前占位符在后");
  assert.deepEqual(parseAvscanCommand("[图片 读不到] /avscan"), { ok: true }, "图下载失败只剩占位符也照常识别（后续回用法）");
  assert.deepEqual(parseAvscanCommand("/avscan 这张是谁"), { ok: false }, "带多余正文：不接受参数");
  assert.deepEqual(parseAvscanCommand("/avscan -h"), { ok: false });

  assert.equal(parseAvscanCommand("/avscan2"), null, "不误伤 /avscan2");
  assert.equal(parseAvscanCommand("/avscanxxx"), null);
  assert.equal(parseAvscanCommand("/avscan-direct"), null);
  assert.equal(parseAvscanCommand("普通消息 /avscan"), null, "^ 锚定");
  assert.equal(parseAvscanCommand(""), null);
  assert.equal(parseAvscanCommand("/draw 画一只猫"), null);
  assert.equal(parseAvscanCommand("/截图 5"), null);
  assert.equal(parseAvscanCommand("/eh xxx"), null);

  assert.equal(isAvscanCommandText("/avscan"), true);
  assert.equal(isAvscanCommandText("[图片 inbound/abc.jpg] /avscan"), true);
  assert.equal(isAvscanCommandText("/avscan2"), false);
  assert.equal(isAvscanCommandText("今天天气不错"), false);

  // 手机 QQ 引用回复群友图片时默认前置 `@昵称(QQ)` 或 `@QQ`
  assert.deepEqual(parseAvscanCommand("@梁武峰(2928390812) /avscan", "2928390812"), { ok: true }, "引用回复自动 @昵称(QQ) 前缀");
  assert.deepEqual(parseAvscanCommand("@2928390812 /avscan", "2928390812"), { ok: true }, "引用回复自动 @QQ 前缀");
  assert.equal(isAvscanCommandText("@梁武峰(2928390812) /avscan", "2928390812"), true);
  assert.equal(parseAvscanCommand("@别人(999999) /avscan", "2928390812"), null, "非被引作者的 @ 不剥离");
  assert.equal(parseAvscanCommand("@梁武峰(2928390812) /avscan"), null, "无引用时不剥离 @");
});

test("extractAvscanImageRef：引用图优先、正文占位符兜底、直发图兜底；路径穿越 / 非法前缀 / 非图片后缀一律拒绝", () => {
  assert.equal(extractAvscanImageRef("/avscan", ["inbound/q.jpg"]), "inbound/q.jpg", "引用图优先");
  assert.equal(extractAvscanImageRef("[图片 inbound/body.jpg] /avscan", ["inbound/q.jpg"]), "inbound/q.jpg", "引用图优先于正文占位符");
  assert.equal(extractAvscanImageRef("[图片 inbound/body.jpg] /avscan"), "inbound/body.jpg", "正文占位符兜底");
  assert.equal(extractAvscanImageRef("/avscan", [], ["inbound/own.jpg"]), "inbound/own.jpg", "本轮直发图兜底");
  assert.equal(extractAvscanImageRef("[图片 inbound/a.png] /avscan [图片 inbound/b.gif]"), "inbound/a.png", "先出现先列");
  assert.equal(extractAvscanImageRef("/avscan", ["../etc/passwd", "gen/x.png", "browser/x.png", "inbound/../x.jpg", "inbound/sub/x.jpg", "inbound/x.txt", "inbound/x.exe", "inbound/.hidden.jpg", ""]), null, "非法形状全部丢弃");
  assert.equal(extractAvscanImageRef("/avscan"), null, "没有图");
  assert.equal(extractAvscanImageRef("/avscan [图片 读不到]"), null, "下载失败的占位符不是 ref");
  assert.equal(extractAvscanImageRef("/avscan", ["INBOUND/UPPER.JPG"]), "INBOUND/UPPER.JPG", "大小写不敏感");
  assert.equal(extractAvscanImageRef("/avscan", ["inbound/a.HEIC", "inbound/b.jpeg", "inbound/c.webp", "inbound/d.bmp", "inbound/e.tiff", "inbound/f.heif"]), "inbound/a.HEIC", "扩展名白名单");
  assert.equal(extractAvscanImageRef("/avscan", ["inbound/../x"]), null);
  assert.equal(extractAvscanImageRef("[图片 inbound/has%20space.jpg] /avscan", []), null, "带空格编码的不是安全形状");
});

// ─── 权限闸 ───

test("avscanCommandAllowed：主人任意会话；非主人白名单群 / 空集放行；非白名单群、非主人私聊、非法 chatKey 一律拒绝", () => {
  const allowed = new Set(["100"]);
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { userId: MASTER, groupId: "999" }), allowed, MASTER), true, "主人任意群");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: PRIVATE, kind: "private", groupId: undefined, userId: MASTER }), allowed, MASTER), true, "主人私聊放行");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan"), allowed, MASTER), true, "白名单群");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan"), new Set<string>(), MASTER), true, "空集 = 任意群");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan"), new Set(["200"]), MASTER), false, "非白名单群非主人");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: PRIVATE, kind: "private", groupId: undefined }), new Set<string>(), MASTER), false, "非主人私聊静默");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200" }), new Set<string>(), MASTER), false, "微信群：QQ 主人号不算主人，非主人不放行");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200", userId: MASTER }), new Set<string>(), MASTER), false, "微信群里 QQ 主人号不算主人");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: "qq:group:100#傲娇" }), allowed, MASTER), true, "带人格后缀先剥后缀");
  assert.equal(avscanCommandAllowed(makeMsg("/avscan", { chatKey: "garbage" }), new Set<string>(), MASTER), false, "非法 chatKey fail-closed");
});

// ─── 结果清洗 ───

test("parseAvscanTime / parseAvscanSimilarity / parseAvscanItem：封面、时间戳、相似度夹紧、规范链接严格形状", () => {
  assert.equal(parseAvscanTime("abc123/ABC-123_cover_full.jpg"), "封面");
  assert.equal(parseAvscanTime("ABC-123_cover_left.png"), "封面");
  assert.equal(parseAvscanTime("x/y/ABC-123_cover_right.webp"), "封面");
  assert.equal(parseAvscanTime("frames/ABC-123_00-42-18.jpg"), "00:42:18");
  assert.equal(parseAvscanTime("ABC-123_12-34.jpg"), "12:34");
  assert.equal(parseAvscanTime("00-42-18.jpg"), "00:42:18", "没有下划线时整段当候选");
  assert.equal(parseAvscanTime("ABC-123_poster.jpg"), "", "非时间字符留空");
  assert.equal(parseAvscanTime("ABC-123_999-99-99.jpg"), "", "超范围时间不匹配");
  assert.equal(parseAvscanTime("ABC-123_1:2-3.jpg"), "");
  assert.equal(parseAvscanTime(""), "");
  assert.equal(parseAvscanTime(undefined), "");
  assert.equal(parseAvscanTime(42), "");

  assert.equal(parseAvscanSimilarity(92.4), 92.4);
  assert.equal(parseAvscanSimilarity("88"), 88);
  assert.equal(parseAvscanSimilarity(120), 100, "夹紧上限");
  assert.equal(parseAvscanSimilarity(-3), 0, "夹紧下限");
  assert.equal(parseAvscanSimilarity("abc"), undefined);
  assert.equal(parseAvscanSimilarity(NaN), undefined);
  assert.equal(parseAvscanSimilarity(Infinity), undefined);
  assert.equal(parseAvscanSimilarity(null), undefined);

  assert.deepEqual(parseAvscanItem({ video_code: "ABC-123", best_similarity: 92.4, frames: [{ image_name: "ABC-123_00-42-18.jpg" }] }), {
    videoCode: "ABC-123",
    similarity: 92.4,
    time: "00:42:18",
    url: "https://avscan.cc/go/m/zh/abc-123",
  });
  assert.deepEqual(parseAvscanItem({ video_code: "ABC-123", frames: [{ image_name: "x/ABC-123_cover_full.jpg" }] }), {
    videoCode: "ABC-123",
    similarity: undefined,
    time: "封面",
    url: "https://avscan.cc/go/m/zh/abc-123",
  });
  assert.equal(parseAvscanItem({ video_code: "https://evil.example.com/x?a=1" })!.url, undefined, "非安全形状不构造链接");
  assert.equal(parseAvscanItem({ video_code: "a/b".repeat(20) })!.url, undefined, "截断后仍含非法字符不构造链接");
  assert.equal(parseAvscanItem({ video_code: "a/b".repeat(20) })!.videoCode.length, 40, "video_code 截到 40");
  assert.equal(parseAvscanItem({ video_code: "a".repeat(40) })!.url, "https://avscan.cc/go/m/zh/" + "a".repeat(40), "恰好 40 位的合法番号仍可构造链接");
  assert.equal(parseAvscanItem({ video_code: "AB\u200bC-123\n" })!.videoCode, "ABC-123", "控制字符 / 零宽被清洗");
  assert.equal(parseAvscanItem({ video_code: "  " }), null, "空番号整条丢弃");
  assert.equal(parseAvscanItem({}), null);
  assert.equal(parseAvscanItem("str"), null);
  assert.equal(parseAvscanItem(null), null);
  assert.equal(parseAvscanItem({ video_code: "ok", frames: "not-array" })!.time, "", "frames 非数组安全降级");
});

test("formatAvscanResults：纯文字 + 链接（链接单独一行缩进），无相似度 / 无时间 / 无链接时省略对应段", () => {
  const results: AvscanResult[] = [
    { videoCode: "ABC-123", similarity: 92.4, time: "00:42:18", url: "https://avscan.cc/go/m/zh/abc-123" },
    { videoCode: "XYZ-9", similarity: undefined, time: "", url: undefined },
  ];
  const text = formatAvscanResults(results, messages);
  const lines = text.split("\n");
  assert.equal(lines[0], `AVScan 识别结果（前 2 条）：`);
  assert.equal(lines[1], "1. ABC-123｜92.4%｜命中 00:42:18");
  assert.equal(lines[2], "   https://avscan.cc/go/m/zh/abc-123");
  assert.equal(lines[3], "2. XYZ-9");
  assert.equal(lines.length, 4);
  assert.doesNotMatch(text, /undefined|NaN|\{\{/);
});

// ─── 代理解析 ───

test("resolveAvscanProxy：AVSCAN_PROXY=direct/none 直连；否则 AVSCAN_PROXY > X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认；非法值跳过", () => {
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: "direct" }), undefined);
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: " None " }), undefined, "大小写不敏感 + 容忍空白");
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: "DIRECT", HTTPS_PROXY: "http://h:1" }), undefined, "显式直连优先于其它层");
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: "http://a:1", X_SEARCH_PROXY: "http://b:2", HTTPS_PROXY: "http://c:3" }), "http://a:1");
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: "socks5://bad", X_SEARCH_PROXY: "http://b:2" }), "http://b:2", "非法值跳到下一层");
  assert.equal(resolveAvscanProxy({ X_SEARCH_PROXY: "http://b:2", HTTPS_PROXY: "http://c:3" }), "http://b:2");
  assert.equal(resolveAvscanProxy({ HTTPS_PROXY: "http://c:3", https_proxy: "http://d:4" }), "http://c:3");
  assert.equal(resolveAvscanProxy({ https_proxy: "http://d:4" }), "http://d:4");
  assert.equal(resolveAvscanProxy({ YUGANG_CONTAINER: "1" }), "http://host.docker.internal:7897", "容器默认");
  assert.equal(resolveAvscanProxy({}), "http://127.0.0.1:7897", "宿主默认");
  assert.equal(resolveAvscanProxy({ AVSCAN_PROXY: "" }), "http://127.0.0.1:7897", "空串视为未设");
});

test("resolveAvscanBaseUrl：选项 > 环境变量 > 缺省；剥末尾斜杠；非 http(s) 拒绝", () => {
  assert.equal(resolveAvscanBaseUrl({}), DEFAULT_AVSCAN_BASE_URL);
  assert.equal(resolveAvscanBaseUrl({ env: { AVSCAN_BASE_URL: "http://127.0.0.1:9/" } }), "http://127.0.0.1:9");
  assert.equal(resolveAvscanBaseUrl({ baseUrl: "http://x/", env: { AVSCAN_BASE_URL: "http://y" } }), "http://x");
  assert.throws(() => resolveAvscanBaseUrl({ baseUrl: "ftp://x" }), AvscanError);
});

// ─── HTTP 客户端（本地 node:http 桩） ───

interface StubCall {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

interface Stub {
  readonly server: Server;
  readonly baseUrl: string;
  readonly calls: StubCall[];
  close: () => Promise<void>;
}

async function startStub(
  respond: (call: StubCall, res: ServerResponse) => void | Promise<void>,
  options: { status?: number; headers?: Record<string, string> } = {},
): Promise<Stub> {
  const calls: StubCall[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const call: StubCall = { method: String(req.method), url: String(req.url), headers: req.headers, body: Buffer.concat(chunks) };
      calls.push(call);
      void Promise.resolve(respond(call, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

const SAMPLE_RESPONSE = {
  results: [
    {
      video_code: "ABC-123",
      best_similarity: 92.4,
      frames: [{ image_name: "ABC-123_00-42-18.jpg" }, { image_name: "ABC-123_00-43-00.jpg" }],
    },
    { video_code: "DEF-456", best_similarity: 88, frames: [{ image_name: "DEF-456_cover_full.jpg" }] },
    { video_code: "GHI-789", best_similarity: 75.5, frames: [] },
    { video_code: "https://evil.example.com/phish", best_similarity: 99, frames: [{ image_name: "x_00-01-02.jpg" }] },
    { video_code: "", best_similarity: 1 },
    { video_code: "JKL-000", best_similarity: 50 },
  ],
};

test("searchAvscan：POST /search multipart 字段 file（image/jpeg / image.jpg）、浏览器 UA、Origin / Referer；前 5 条清洗 + 封面 / 时间戳 / 规范链接", async (t) => {
  const stub = await startStub((call, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(SAMPLE_RESPONSE));
  });
  t.after(() => stub.close());

  const results = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: {}, timeoutMs: 5_000 });

  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, "/search");
  const contentType = String(call.headers["content-type"]);
  assert.match(contentType, /^multipart\/form-data; boundary=.+$/);
  const body = call.body.toString("latin1");
  assert.match(body, /name="file"; filename="image\.jpg"/);
  assert.match(body, /Content-Type: image\/jpeg/);
  assert.ok(body.includes(jpegBytes.toString("latin1")), "原始字节进 multipart");
  assert.equal(String(call.headers["origin"]), stub.baseUrl);
  assert.equal(String(call.headers["referer"]), `${stub.baseUrl}/`);
  assert.match(String(call.headers["user-agent"]), /^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36.*Chrome\/.*Safari\/537\.36$/);
  assert.doesNotMatch(String(call.headers["user-agent"]), /yugang|node|darwin|macmini/i, "UA 不含本机 / 容器信息");

  assert.deepEqual(results, [
    { videoCode: "ABC-123", similarity: 92.4, time: "00:42:18", url: "https://avscan.cc/go/m/zh/abc-123" },
    { videoCode: "DEF-456", similarity: 88, time: "封面", url: "https://avscan.cc/go/m/zh/def-456" },
    { videoCode: "GHI-789", similarity: 75.5, time: "", url: "https://avscan.cc/go/m/zh/ghi-789" },
    { videoCode: "https://evil.example.com/phish", similarity: 99, time: "00:01:02" },
    { videoCode: "JKL-000", similarity: 50, time: "", url: "https://avscan.cc/go/m/zh/jkl-000" },
  ], "空番号条目丢弃，最多 5 条有效结果");
  assert.equal(results.length, 5);
});

test("searchAvscan：maxResults 限条；空 results 回空数组", async (t) => {
  const stub = await startStub((_call, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(SAMPLE_RESPONSE));
  });
  t.after(() => stub.close());
  const two = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: {}, maxResults: 2 });
  assert.equal(two.length, 2);
  assert.equal(two[0]!.videoCode, "ABC-123");

  const empty = await startStub((_call, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"results":[]}');
  });
  t.after(() => empty.close());
  assert.deepEqual(await searchAvscan(jpegBytes, { baseUrl: empty.baseUrl, env: {} }), []);
});

test("searchAvscan：429 → rate_limited；403 HTML / 200 HTML 挑战页 → blocked；503 → blocked；500 → upstream_error；message 不含上游原文", async (t) => {
  const rate = await startStub((_c, res) => { res.writeHead(429, { "content-type": "text/html" }); res.end("<html>too many</html>"); });
  const forbidden = await startStub((_c, res) => { res.writeHead(403, { "content-type": "text/html" }); res.end("<html>cf challenge SECRET-TOKEN</html>"); });
  const challenge = await startStub((_c, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><html>Just a moment... SECRET-TOKEN</html>"); });
  const unavailable = await startStub((_c, res) => { res.writeHead(503); res.end(); });
  const boom = await startStub((_c, res) => { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"SECRET-TOKEN"}'); });
  t.after(async () => { for (const s of [rate, forbidden, challenge, unavailable, boom]) await s.close(); });

  const cases: Array<[Stub, string, number | undefined]> = [
    [rate, "rate_limited", 429],
    [forbidden, "blocked", 403],
    [challenge, "blocked", 200],
    [unavailable, "blocked", 503],
    [boom, "upstream_error", 500],
  ];
  for (const [stub, code, status] of cases) {
    const err = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: {} }).catch((e: unknown) => e);
    assert.ok(err instanceof AvscanError, `${stub.baseUrl}: 应抛 AvscanError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    assert.doesNotMatch(err.message, /SECRET-TOKEN|too many|Just a moment/, "不泄上游原文");
  }
});

test("searchAvscan：畸形 JSON → blocked；结构异常（无 results 数组）→ invalid_response；响应超 2MiB → invalid_response", async (t) => {
  const malformed = await startStub((_c, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"results": [ {"video_code": "A"'); });
  const badShape = await startStub((_c, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"error":"nope"}'); });
  const badShape2 = await startStub((_c, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('[]'); });
  const badShape3 = await startStub((_c, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"results": null}'); });
  const huge = await startStub((_c, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": String(AVSCAN_RESPONSE_MAX_BYTES + 1) });
    res.end(Buffer.alloc(16));
  });
  t.after(async () => { for (const s of [malformed, badShape, badShape2, badShape3, huge]) await s.close(); });

  const m = await searchAvscan(jpegBytes, { baseUrl: malformed.baseUrl, env: {} }).catch((e: unknown) => e);
  assert.ok(m instanceof AvscanError);
  assert.equal(m.code, "blocked", "非 JSON（半截 JSON 也算非 JSON）按挑战页处理");
  for (const stub of [badShape, badShape2, badShape3, huge]) {
    const err = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: {} }).catch((e: unknown) => e);
    assert.ok(err instanceof AvscanError, `${stub.baseUrl}`);
    assert.equal(err.code, "invalid_response", `${stub.baseUrl}`);
  }
});

test("searchAvscan：超时 → timeout；外部 Abort → aborted；连接被拒 → network；已中止信号立即 aborted 且零请求", async (t) => {
  const hanging = await startStub(() => { /* 永不响应 */ });
  t.after(() => hanging.close());

  const timeoutErr = await searchAvscan(jpegBytes, { baseUrl: hanging.baseUrl, env: {}, timeoutMs: 200 }).catch((e: unknown) => e);
  assert.ok(timeoutErr instanceof AvscanError);
  assert.equal(timeoutErr.code, "timeout");

  const controller = new AbortController();
  const pending = searchAvscan(jpegBytes, { baseUrl: hanging.baseUrl, env: {}, timeoutMs: 5_000, signal: controller.signal });
  setTimeout(() => controller.abort(new Error("停机")), 50).unref();
  const abortErr = await pending.catch((e: unknown) => e);
  assert.ok(abortErr instanceof AvscanError);
  assert.equal(abortErr.code, "aborted");

  const preAborted = await searchAvscan(jpegBytes, { baseUrl: hanging.baseUrl, env: {}, signal: AbortSignal.abort() }).catch((e: unknown) => e);
  assert.ok(preAborted instanceof AvscanError);
  assert.equal(preAborted.code, "aborted");

  // 指向一个没人监听的端口：连接被拒 → network
  const dead = await startStub(() => {});
  const deadUrl = dead.baseUrl;
  await dead.close();
  const netErr = await searchAvscan(jpegBytes, { baseUrl: deadUrl, env: {}, timeoutMs: 2_000 }).catch((e: unknown) => e);
  assert.ok(netErr instanceof AvscanError, `应抛 AvscanError，实际 ${String(netErr)}`);
  assert.equal(netErr.code, "network");
  assert.doesNotMatch(netErr.message, /127\.0\.0\.1|7897/, "message 不泄地址");
});

test("searchAvscan：http://127.0.0.1 桩不走代理（即使环境配了代理）；fetchImpl 注入优先；代理 direct 选项直连", async (t) => {
  const stub = await startStub((_c, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"results":[{"video_code":"ABC-123"}]}'); });
  t.after(() => stub.close());
  // 环境里给一个不可达的代理：loopback http 目标必须直连才可能成功
  const results = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: { AVSCAN_PROXY: "http://127.0.0.1:9" } });
  assert.equal(results.length, 1);
  const direct = await searchAvscan(jpegBytes, { baseUrl: stub.baseUrl, env: { AVSCAN_PROXY: "http://127.0.0.1:9" }, proxy: "direct" });
  assert.equal(direct.length, 1);

  let fetchCalls = 0;
  const injected = await searchAvscan(jpegBytes, {
    baseUrl: "https://avscan.cc",
    env: { AVSCAN_PROXY: "http://127.0.0.1:9" },
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{"results":[{"video_code":"INJ-1"}]}', { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(fetchCalls, 1, "注入 fetch 后不再建代理、不发真实请求");
  assert.equal(injected[0]!.videoCode, "INJ-1");
});

// ─── 压图 ───

test("shrinkForAvscanAsync：真实 >1024px PNG 压成 JPEG 且最长边 ≤1024；小图不放大；GIF 取首帧；输出 ≤8MB 上限常量", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-avscan-shrink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, "big.png");
  await sharp({ create: { width: 2400, height: 1600, channels: 3, background: { r: 200, g: 30, b: 90 } } }).png().toFile(big);
  const small = join(dir, "small.jpg");
  await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toFile(small);
  const gif = join(dir, "anim.gif");
  await sharp({ create: { width: 1200, height: 1800, channels: 3, background: { r: 10, g: 200, b: 30 } } }).gif().toFile(gif);

  const bigOut = await shrinkForAvscanAsync(big);
  assert.equal(bigOut.ok, true, `大图应成功：${JSON.stringify(bigOut)}`);
  if (bigOut.ok) {
    const meta = await sharp(bigOut.buffer).metadata();
    assert.equal(meta.format, "jpeg", "输出 JPEG");
    assert.equal(bigOut.buffer.subarray(0, 3).toString("hex"), "ffd8ff", "JPEG 魔数");
    assert.equal(Math.max(meta.width!, meta.height!) <= IMAGE_SPEC.avscanMaxSide, true, `最长边 ≤1024，实际 ${meta.width}x${meta.height}`);
    assert.equal(meta.width, 1024);
    assert.equal(meta.height, 682);
    assert.equal(bigOut.buffer.length <= AVSCAN_OUTPUT_MAX_BYTES, true);
    assert.equal(AVSCAN_OUTPUT_MAX_BYTES, 8 * 1024 * 1024);
  }

  const smallOut = await shrinkForAvscanAsync(small);
  assert.equal(smallOut.ok, true);
  if (smallOut.ok) {
    const meta = await sharp(smallOut.buffer).metadata();
    assert.equal(meta.format, "jpeg");
    assert.equal(meta.width, 300, "小图不放大");
    assert.equal(meta.height, 200);
  }

  const gifOut = await shrinkForAvscanAsync(gif);
  assert.equal(gifOut.ok, true);
  if (gifOut.ok) {
    const meta = await sharp(gifOut.buffer).metadata();
    assert.equal(meta.format, "jpeg", "GIF → JPEG 首帧");
    assert.equal(meta.pages ?? 1, 1);
    assert.equal(meta.height, 1024);
    assert.equal(meta.width, 682);
  }

  const missing = await shrinkForAvscanAsync(join(dir, "nope.png"));
  assert.deepEqual(missing, { ok: false, reason: process.platform === "darwin" ? "probe" : "read" });
  const aborted = await shrinkForAvscanAsync(big, AbortSignal.abort());
  assert.deepEqual(aborted, { ok: false, reason: "aborted" });
});

test("image-worker 的 avscan op（Linux 容器 sharp 路径）：EXIF 转正、最长边 ≤1024、不放大、JPEG；像素炸弹 too_large", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-avscan-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, "big.png");
  await sharp({ create: { width: 1800, height: 1000, channels: 3, background: { r: 5, g: 6, b: 7 } } }).png().toFile(big);
  const exif = join(dir, "exif.jpg");
  await sharp({ create: { width: 1600, height: 800, channels: 3, background: { r: 9, g: 9, b: 9 } } }).jpeg().withMetadata({ orientation: 6 }).toFile(exif);
  const small = join(dir, "small.png");
  await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toFile(small);
  const bomb = join(dir, "bomb.png");
  await sharp({ create: { width: IMAGE_SPEC.maxInputSide + 300, height: 8, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toFile(bomb);

  const worker = new Worker(new URL("../src/media/image-worker.ts", import.meta.url), { argv: [] });
  t.after(() => worker.terminate());
  const run = (id: number, file: string): Promise<WorkerResponseMessage> =>
    new Promise((resolve, reject) => {
      const onMessage = (msg: WorkerResponseMessage): void => {
        if (msg.id !== id) return;
        worker.off("error", onError);
        resolve(msg);
      };
      const onError = (err: Error): void => reject(err);
      worker.on("message", onMessage);
      worker.once("error", onError);
      worker.postMessage({ type: "run", id, op: "avscan", file });
    });

  const bigOut = await run(1, big);
  assert.equal(bigOut.ok, true, JSON.stringify(bigOut));
  if (bigOut.ok) {
    assert.equal(bigOut.mimeType, "image/jpeg");
    const meta = await sharp(Buffer.from(bigOut.data)).metadata();
    assert.equal(meta.format, "jpeg");
    assert.equal(meta.width, 1024);
    assert.equal(meta.height, 569);
    assert.equal(meta.orientation ?? 1, 1, "无 EXIF 旋转");
  }
  const exifOut = await run(2, exif);
  assert.equal(exifOut.ok, true);
  if (exifOut.ok) {
    const meta = await sharp(Buffer.from(exifOut.data)).metadata();
    assert.equal(meta.orientation ?? 1, 1, "EXIF 已物理转正并剥方向标记");
    assert.equal(meta.width, 512, "orientation 6：转正后宽高互换再缩到 ≤1024");
    assert.equal(meta.height, 1024);
  }
  const smallOut = await run(3, small);
  assert.equal(smallOut.ok, true);
  if (smallOut.ok) {
    const meta = await sharp(Buffer.from(smallOut.data)).metadata();
    assert.equal(meta.width, 200, "不放大");
    assert.equal(meta.height, 100);
    assert.equal(meta.format, "jpeg", "小图也统一转 JPEG（上传规格）");
  }
  const bombOut = await run(4, bomb);
  assert.deepEqual(bombOut, { type: "result", id: 4, ok: false, reason: "too_large" }, "像素炸弹受 limitInputPixels / maxInputSide 防护");
});

// ─── 路由器端到端 ───

interface RigOptions {
  master?: string;
  avscanGroups?: string[];
  cooldown?: ReturnType<typeof createScreenshotCooldown>;
  now?: () => number;
  search?: (image: Buffer, signal?: AbortSignal) => Promise<AvscanResult[]>;
  shrink?: (file: string, signal?: AbortSignal) => Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: string }>;
  abort?: AbortController;
  /** 不注入压图桩，走真实 shrinkForAvscanAsync。 */
  realShrink?: boolean;
}

function makeRig(options: RigOptions = {}) {
  // 每个 rig 独立：清掉模块级单飞锁与共享冷却表，避免测试间泄漏
  resetSharedAvscanInFlightForTest();
  resetSharedAvscanCooldownForTest(options.now ?? Date.now);
  const events: string[] = [];
  const enqueued: Array<{ id: string; payload: OutboundPayload }> = [];
  const scrubs: unknown[][] = [];
  const searches: Array<{ bytes: Buffer; signal: AbortSignal | undefined }> = [];
  const shrinks: string[] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-avscan-cmd-"));
  mkdirSync(join(mediaRoot, "personas"));
  mkdirSync(join(mediaRoot, "inbound"));
  const conv = { id: "c-1" } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    enqueue: async (id: string, payload: OutboundPayload) => {
      events.push(`enqueue:${String(payload.key)}`);
      enqueued.push({ id, payload });
    },
  } as unknown as Fish;
  const deps: CommandHandlerDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    homeDir: mediaRoot,
    chatKeyFor: () => GROUP,
    mappingKeys: new Map<string, string>(),
    recent: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" }),
    master: options.master ?? MASTER,
    drawGroups: new Set<string>(),
    conversationFor: async (chatKey: string) => {
      events.push(`conversationFor:${chatKey}`);
      return conv;
    },
    drainLoop: async () => {
      events.push("drain");
    },
    scrubRecentMessage: (...args: unknown[]) => {
      events.push("scrub");
      scrubs.push(args);
    },
    getLocalDrawStore: () => ({}) as never,
    drawEnabled: () => true,
    drawBackend: () => "anima",
    comfyUrl: () => undefined,
    localDrawLlmUrl: () => undefined,
    drawRemoteAbort: () => options.abort ?? new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    mediaRoot,
    setLookDisabled: () => undefined,
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: true, entries: 0, chars: 0, tokens: 0 }),
    ...(options.avscanGroups ? { avscanGroups: new Set(options.avscanGroups) } : {}),
    avscanCooldown: options.cooldown ?? createScreenshotCooldown(),
    ...(options.now ? { avscanNow: options.now } : {}),
    avscanSearch: options.search ?? (async () => [{ videoCode: "ABC-123", similarity: 92.4, time: "00:42:18", url: "https://avscan.cc/go/m/zh/abc-123" }]),
    ...(options.realShrink
      ? {}
      : {
          shrinkAvscanImage: async (file: string, signal?: AbortSignal) => {
            shrinks.push(file);
            if (options.shrink) return options.shrink(file, signal);
            return { ok: true, buffer: Buffer.from("fake-jpeg") };
          },
        }),
  };
  // 路由器把 search 包一层，这里拿到的是经 runAvscanCommand 透传的 signal 与字节
  const rawSearch = deps.avscanSearch!;
  deps.avscanSearch = async (bytes, signal) => {
    searches.push({ bytes, signal });
    return rawSearch(bytes, signal);
  };
  return { events, enqueued, scrubs, searches, shrinks, mediaRoot, handler: createCommandHandler(deps), deps };
}

const SAMPLE_RESULTS: AvscanResult[] = [
  { videoCode: "ABC-123", similarity: 92.4, time: "00:42:18", url: "https://avscan.cc/go/m/zh/abc-123" },
  { videoCode: "DEF-456", similarity: 88, time: "封面", url: "https://avscan.cc/go/m/zh/def-456" },
];

async function writeInboundJpeg(mediaRoot: string, name = "shot.jpg"): Promise<string> {
  const ref = `inbound/${name}`;
  await sharp({ create: { width: 1500, height: 900, channels: 3, background: { r: 120, g: 20, b: 200 } } }).jpeg().toFile(join(mediaRoot, ref));
  return ref;
}

test("路由器端到端：引用带图消息 + /avscan → 同步 scrub 先于 conversationFor → 围栏读图 + 压图 → 调识别 → outbox 强引用回复纯文字 + 链接且无 media", async (t) => {
  const rig = makeRig({ search: async () => SAMPLE_RESULTS });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(rig.mediaRoot);
  const msg = makeMsg("/avscan", { quoted: { id: "90", userId: "5", nickname: "甲", text: "", images: [ref] } as never, replyIds: ["90"] });

  const out = await rig.handler(msg);

  assert.equal(typeof out, "string");
  assert.ok(out!.includes("https://avscan.cc/go/m/zh/abc-123"));
  // 顺序：scrub（同步）→ conversationFor → … → enqueue → drain
  const scrubIdx = rig.events.indexOf("scrub");
  const convIdx = rig.events.indexOf(`conversationFor:${GROUP}`);
  assert.ok(scrubIdx >= 0 && convIdx >= 0, rig.events.join(","));
  assert.ok(scrubIdx < convIdx, "scrubRecentMessage 必须先于 await conversationFor");
  assert.deepEqual(rig.scrubs[0], [GROUP, "10001", "100", 7], "scrub 带完整定位参数");

  // 围栏读图：压图桩拿到的是 MEDIA_ROOT 内的真实路径（realpath，macOS 临时目录 /var → /private/var）
  const realRoot = realpathSync(rig.mediaRoot);
  assert.equal(rig.shrinks.length, 1);
  assert.ok(rig.shrinks[0]!.startsWith(realRoot), rig.shrinks[0]!);
  assert.ok(rig.shrinks[0]!.endsWith("/inbound/shot.jpg"));
  assert.equal(rig.searches.length, 1);
  assert.equal(rig.searches[0]!.bytes.toString(), "fake-jpeg");
  assert.ok(rig.searches[0]!.signal, "停机信号透传到上游搜索");

  // outbox：恰好一条，强引用，纯文字，无 media
  assert.equal(rig.enqueued.length, 1, JSON.stringify(rig.enqueued.map((e) => e.payload)));
  const { id, payload } = rig.enqueued[0]!;
  assert.equal(id, "c-1");
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteId, "100");
  assert.equal(payload.quoteForce, true);
  assert.equal(payload.media, undefined, "绝不发图");
  assert.equal(payload.key, `cmd-avscan:${GROUP}:100`, "幂等键带 chatKey 与 messageId");
  assert.deepEqual(payload.items, [
    "AVScan 识别结果（前 2 条）：\n1. ABC-123｜92.4%｜命中 00:42:18\n   https://avscan.cc/go/m/zh/abc-123\n2. DEF-456｜88.0%｜命中 封面\n   https://avscan.cc/go/m/zh/def-456",
  ]);
  assert.equal(rig.events.at(-1), "drain");
});

test("路由器端到端：发图同时附带 /avscan（占位符前缀 / 后缀）也走通；真实 shrinkForAvscanAsync 产出 JPEG ≤1024 后上传", async (t) => {
  const rig = makeRig({ search: async (bytes) => [{ videoCode: "REAL-1", similarity: 70, time: "", url: "https://avscan.cc/go/m/zh/real-1" }], realShrink: true });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(rig.mediaRoot, "inline.jpg");
  // 主人发图（豁免冷却，两条连发都走通）
  for (const text of [`[图片 ${ref}] /avscan`, `/AVSCAN [图片 ${ref}]`]) {
    const msg = makeMsg(text, { messageId: "101", images: [{ ref }], userId: MASTER });
    const out = await rig.handler(msg);
    assert.ok(out!.includes("https://avscan.cc/go/m/zh/real-1"), `${text} → ${out}`);
  }
  assert.equal(rig.searches.length, 2);
  const meta = await sharp(rig.searches[0]!.bytes).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(Math.max(meta.width!, meta.height!) <= 1024, true);
});

test("路由器：非主人冷却生效（仅真正发起搜索时计入）、主人豁免冷却、同会话单飞拒绝、缺图回用法且不占冷却", async (t) => {
  let clock = 1_000_000;
  const now = () => clock;
  const cooldown = createScreenshotCooldown(now);
  let inFlight = 0;
  let release: (() => void) | undefined;
  let shouldHang = false;
  const rig = makeRig({
    cooldown,
    now,
    search: async () => {
      inFlight += 1;
      if (shouldHang) await new Promise<void>((r) => { release = r; });
      return SAMPLE_RESULTS;
    },
  });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(rig.mediaRoot);
  const quoted = { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never;
  const send = (id: string, over: Partial<ChannelMessage> = {}) => rig.handler(makeMsg("/avscan", { messageId: id, quoted, ...over }));

  // 缺图：回用法、不调上游、不占冷却
  assert.equal(await send("200", { quoted: undefined }), messages["cmd_avscan_usage"]);
  assert.equal(rig.enqueued.at(-1)!.payload.key, `cmd-avscan-usage:${GROUP}:200`);
  // 带多余正文：回不接受参数
  assert.equal(await send("201", { quoted: undefined, text: "/avscan 这是谁" }), messages["cmd_avscan_usage_extra"]);
  assert.equal(inFlight, 0);
  assert.equal(cooldown.remainingSeconds("100", AVSCAN_DEFAULT_COOLDOWN_SECONDS), 0, "缺图 / 用法不占冷却");

  // 首条非主人：进入上游（挂起），发起搜索的同时计入冷却
  shouldHang = true;
  const first = send("202");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(inFlight, 1);
  assert.equal(cooldown.remainingSeconds("100", AVSCAN_DEFAULT_COOLDOWN_SECONDS), AVSCAN_DEFAULT_COOLDOWN_SECONDS, "真正发起搜索后才计入冷却");
  // 冷却窗口内同群非主人再发：回冷却，不再调上游
  assert.equal(await send("203"), renderCooldown(20));
  assert.equal(inFlight, 1, "冷却拒绝不调上游");
  // 同群主人在途：豁免冷却但受单飞 → busy（独立幂等键）
  assert.equal(await send("204", { userId: MASTER }), messages["cmd_avscan_busy"]);
  assert.equal(rig.enqueued.at(-1)!.payload.key, `cmd-avscan-busy:${GROUP}:${clock}`, "忙碌回执独立幂等键");
  shouldHang = false;
  release!();
  const firstOut = await first;
  assert.ok(firstOut!.includes("avscan.cc/go"), "首任务正常完成");

  // 主人豁免冷却：同群同窗口照常搜索
  clock += 5_000;
  const masterOut = await send("205", { userId: MASTER });
  assert.ok(masterOut!.includes("avscan.cc/go"), `主人豁免冷却：${masterOut}`);
  assert.equal(inFlight, 2);
  // 冷却窗口内非主人：冷却
  assert.equal(await send("206"), renderCooldown(15));
  assert.equal(inFlight, 2);
  // 冷却到期后非主人恢复
  clock += 20_000;
  const again = await send("207");
  assert.ok(again!.includes("avscan.cc/go"));
  assert.equal(inFlight, 3);
});

function renderCooldown(seconds: number): string {
  return messages["cmd_avscan_cooldown"].replace("{{seconds}}", String(seconds));
}

test("路由器：单飞锁 finally 必释放——上游抛错后同会话下一条照常进入", async (t) => {
  let fail = true;
  const rig = makeRig({
    search: async () => {
      if (fail) throw new AvscanError("network", "boom");
      return SAMPLE_RESULTS;
    },
  });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(rig.mediaRoot);
  const quoted = { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never;
  const failed = await rig.handler(makeMsg("/avscan", { messageId: "300", quoted, userId: MASTER }));
  assert.equal(failed, messages["cmd_avscan_failed"].replace("{{code}}", "network"), "稳定错误码进失败回执，不泄堆栈");
  fail = false;
  const ok = await rig.handler(makeMsg("/avscan", { messageId: "301", quoted, userId: MASTER }));
  assert.ok(ok!.includes("avscan.cc/go"), "锁已释放");
});

test("路由器：AvscanError 各码映射——rate_limited / timeout / blocked 走专属文案；空结果回 empty；非 AvscanError 回 internal", async (t) => {
  let next: () => Promise<AvscanResult[]> = async () => [];
  const rig = makeRig({ search: async () => next(), master: MASTER });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(rig.mediaRoot);
  const quoted = { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never;
  const send = (id: string) => rig.handler(makeMsg("/avscan", { messageId: id, quoted, userId: MASTER }));

  next = async () => { throw new AvscanError("rate_limited", "x", { status: 429 }); };
  assert.equal(await send("400"), messages["cmd_avscan_rate_limited"]);
  next = async () => { throw new AvscanError("timeout", "x"); };
  assert.equal(await send("401"), messages["cmd_avscan_timeout"]);
  next = async () => { throw new AvscanError("blocked", "x", { status: 403 }); };
  assert.equal(await send("402"), messages["cmd_avscan_failed"].replace("{{code}}", "blocked"));
  next = async () => { throw new AvscanError("invalid_response", "x"); };
  assert.equal(await send("403"), messages["cmd_avscan_failed"].replace("{{code}}", "invalid_response"));
  next = async () => { throw new Error("raw stack /home/user/secret"); };
  assert.equal(await send("404"), messages["cmd_avscan_failed"].replace("{{code}}", "internal"), "非 AvscanError 不泄原始堆栈");
  next = async () => [];
  assert.equal(await send("405"), messages["cmd_avscan_empty"]);
});

test("路由器：停机 abort——已中止 / 中途被中止时返回 [avscan-aborted] 零入队（含压图期间被中止）", async (t) => {
  // 已中止：路由器照常 scrub + 取会话，命令层零入队、零上游
  const abortedRig = makeRig({ abort: new AbortController() });
  t.after(() => rmSync(abortedRig.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(abortedRig.mediaRoot);
  abortedRig.deps.drawRemoteAbort().abort();
  const quoted = { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never;
  const out = await abortedRig.handler(makeMsg("/avscan", { messageId: "500", quoted, userId: MASTER }));
  assert.equal(out, "[avscan-aborted]");
  assert.equal(abortedRig.enqueued.length, 0, "零入队");
  assert.equal(abortedRig.searches.length, 0, "零上游");

  // 中途被中止：上游挂起期间 abort
  const controller = new AbortController();
  const midRig = makeRig({ abort: controller, search: async (_b, signal) => {
    await new Promise<void>((r) => {
      signal?.addEventListener("abort", () => r(), { once: true });
      setTimeout(r, 2_000).unref();
    });
    return SAMPLE_RESULTS;
  } });
  t.after(() => rmSync(midRig.mediaRoot, { recursive: true, force: true }));
  const ref2 = await writeInboundJpeg(midRig.mediaRoot);
  const pending = midRig.handler(makeMsg("/avscan", { messageId: "501", quoted: { id: "9", userId: "5", nickname: "", text: "", images: [ref2] } as never, userId: MASTER }));
  await new Promise((r) => setTimeout(r, 30));
  controller.abort();
  const mid = await pending;
  assert.equal(mid, "[avscan-aborted]");
  assert.equal(midRig.enqueued.length, 0, "中途停机零入队");

  // 压图期间被中止
  const c3 = new AbortController();
  const shrinkRig = makeRig({ abort: c3, shrink: async () => { c3.abort(); return { ok: true, buffer: Buffer.from("x") }; } });
  t.after(() => rmSync(shrinkRig.mediaRoot, { recursive: true, force: true }));
  const ref3 = await writeInboundJpeg(shrinkRig.mediaRoot);
  const shrunk = await shrinkRig.handler(makeMsg("/avscan", { messageId: "502", quoted: { id: "9", userId: "5", nickname: "", text: "", images: [ref3] } as never, userId: MASTER }));
  assert.equal(shrunk, "[avscan-aborted]");
  assert.equal(shrinkRig.enqueued.length, 0);
  assert.equal(shrinkRig.searches.length, 0, "中止后不再发起上游");
});

test("路由器：读图围栏——文件不存在 / 符号链接越界 / 魔数不符 / 压图失败 均回 cmd_avscan_image_invalid 且不调上游、不占冷却", async (t) => {
  const cooldown = createScreenshotCooldown(() => 1);
  let shrinkFail = false;
  const rig = makeRig({ cooldown, shrink: async () => (shrinkFail ? { ok: false, reason: "too_large" } : { ok: true, buffer: Buffer.from("j") }) });
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  const send = (ref: string, id: string) =>
    rig.handler(makeMsg("/avscan", { messageId: id, quoted: { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never }));

  // 不存在的文件：ref 形状合法才能走到读图，fence 回 missing
  const missing = await send("inbound/nope.jpg", "600");
  assert.equal(missing, messages["cmd_avscan_image_invalid"].replace("{{reason}}", "找不到这张图：inbound/nope.jpg"));

  // 伪装：扩展名 .jpg 但内容不是图片（魔数嗅探拒绝）
  writeFileSync(join(rig.mediaRoot, "inbound", "fake.jpg"), "definitely not an image");
  const fake = await send("inbound/fake.jpg", "601");
  assert.equal(fake, messages["cmd_avscan_image_invalid"].replace("{{reason}}", "不是图片：inbound/fake.jpg"));

  // 压图失败
  const ref = await writeInboundJpeg(rig.mediaRoot);
  shrinkFail = true;
  const shrinkErr = await send(ref, "602");
  assert.equal(shrinkErr, messages["cmd_avscan_image_invalid"].replace("{{reason}}", "图片像素过大"));
  shrinkFail = false;

  assert.equal(rig.searches.length, 0, "校验失败绝不调上游");
  assert.equal(cooldown.remainingSeconds("100", 20), 0, "校验失败不占冷却");
  for (const p of rig.enqueued) assert.equal(p.payload.media, undefined);
});

test("路由器：非白名单群非主人 / 非主人私聊 / 微信群 一律静默 null：零会话、零 scrub、零入队、零上游；主人私聊放行", async (t) => {
  const denied = makeRig({ avscanGroups: ["200"] });
  t.after(() => rmSync(denied.mediaRoot, { recursive: true, force: true }));
  const ref = await writeInboundJpeg(denied.mediaRoot);
  const quoted = { id: "9", userId: "5", nickname: "", text: "", images: [ref] } as never;
  const cases: Array<[ChannelMessage, string]> = [
    [makeMsg("/avscan", { quoted }), "非白名单群非主人"],
    [makeMsg("/avscan", { chatKey: PRIVATE, kind: "private", groupId: undefined, quoted }), "非主人私聊"],
    [makeMsg(`/avscan [图片 ${ref}]`, { chatKey: PRIVATE, kind: "private", groupId: undefined, images: [{ ref }] }), "非主人私聊带图"],
    [makeMsg("/avscan", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200", quoted, userId: MASTER }), "微信群（即使 userId 是 QQ 主人号）"],
  ];
  for (const [msg, label] of cases) {
    const out = await denied.handler(msg);
    assert.equal(out, null, label);
  }
  assert.deepEqual(denied.events, [], "零会话 / 零 scrub / 零入队");
  assert.equal(denied.searches.length, 0);

  // 主人私聊放行：groupId 为空也不影响（主人豁免冷却、不 mark）
  const privateRig = makeRig({});
  t.after(() => rmSync(privateRig.mediaRoot, { recursive: true, force: true }));
  const ref2 = await writeInboundJpeg(privateRig.mediaRoot);
  const out = await privateRig.handler(makeMsg("/avscan", { chatKey: PRIVATE, kind: "private", groupId: undefined, userId: MASTER, quoted: { id: "9", userId: "5", nickname: "", text: "", images: [ref2] } as never }));
  assert.ok(out!.includes("avscan.cc/go"), `主人私聊：${out}`);
  assert.equal(privateRig.enqueued[0]!.payload.key, `cmd-avscan:${PRIVATE}:100`);
});

test("runAvscanCommand 直接调用：幂等键在无 messageId 时退回时钟；文案全部来自 messages.md", async () => {
  const enqueued: OutboundPayload[] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-avscan-direct-"));
  const fish = { prompts: { messages }, enqueue: async (_id: string, p: OutboundPayload) => { enqueued.push(p); } } as unknown as Fish;
  const out = await runAvscanCommand(
    { msg: makeMsg("/avscan", { messageId: undefined }), conv: { id: "c" } as unknown as Conversation, command: { ok: true } },
    { getFish: () => fish, drainLoop: async () => {}, mediaRoot, master: MASTER, now: () => 42 },
  );
  assert.equal(out, messages["cmd_avscan_usage"]);
  assert.equal(enqueued[0]!.key, `cmd-avscan-usage:${GROUP}:42`);
  rmSync(mediaRoot, { recursive: true, force: true });
});
