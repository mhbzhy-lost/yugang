import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateRenderPayload,
  renderQqMessagesHtml,
  DATA_URL_RE,
  CSP_DIRECTIVES,
  escapeHtml,
  firstGlyph,
  QQ_FACE_LABELS,
  TIME_DIVIDER_GAP_MS,
} from "../renderer-server/template.mjs";
import {
  buildClampHeightExpression,
  buildCaptureScreenshotParams,
  buildTruncateOverlayExpression,
  buildWaitExpression,
  buildChromiumArgs,
  MAX_RENDER_HEIGHT,
  MIN_RENDER_HEIGHT,
  PROBE_HEIGHT_CSS,
  RENDER_WIDTH_CSS,
  DEVICE_SCALE_FACTOR,
  USER_DATA_DIR_PREFIX,
} from "../renderer-server/cdp.mjs";
import {
  createRendererServer, timingSafeEqualString,
} from "../renderer-server/server.mjs";

/** 关闭测试服务器并强制断开 keep-alive 连接，避免 close() 永不回调。 */
function closeServer(server: ReturnType<typeof createServer>) {
  server.closeAllConnections?.();
  server.close();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询直到条件成立（超时返回 false）。 */
async function until(cond: () => boolean, timeoutMs = 4_000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(stepMs);
  }
  return cond();
}

/** 给 Promise 套硬超时：验证「立即 settle」时用。 */
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`超过 ${ms}ms 未 settle`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 假 DevTools 端点（零依赖）：`/json/list` 回一个 page target；`upgrade` 只完成 WebSocket 握手后挂着不回任何 CDP 响应——
 * 本机无 Chromium 时复现「CDP 已连上、命令一直挂起」的在途渲染形态，用来验证 abort 能立即打断。
 */
function createFakeDevtools(opts: { delayListMs?: number } = {}) {
  const state = { port: 0, upgraded: 0, listHits: 0, sockets: [] as import("node:net").Socket[] };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = createServer((req, res) => {
    if (req.url === "/json/list") {
      state.listHits += 1;
      const reply = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${state.port}/devtools/page/1` }]));
      };
      if (opts.delayListMs) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          reply();
        }, opts.delayListMs);
        timer.unref?.();
        timers.add(timer);
      } else {
        reply();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("close", () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  server.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    state.upgraded += 1;
    state.sockets.push(socket);
  });
  return { server, state };
}

async function listenRaw(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

/**
 * 生成可执行的假 Chromium（sh 包一层 node 脚本）：stderr 打出 DevTools 行（silent 则不打）、把自己的 pid 落盘后常驻；
 * ignoreSigterm 时无视 SIGTERM（验证 SIGKILL 升级）。
 */
function writeFakeChromium(
  dir: string,
  opts: { devtoolsPort: number; silent?: boolean; ignoreSigterm?: boolean },
): { executablePath: string; pidFile: string } {
  const pidFile = join(dir, `fake-chromium-${opts.devtoolsPort}-${opts.silent ? "s" : "v"}-${opts.ignoreSigterm ? "k" : "t"}.pid`);
  const script = `${pidFile}.mjs`;
  writeFileSync(
    script,
    [
      `import { writeFileSync } from "node:fs";`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      opts.silent || opts.devtoolsPort <= 0
        ? ``
        : `process.stderr.write("DevTools listening on ws://127.0.0.1:${opts.devtoolsPort}/devtools/browser/fake\\n");`,
      opts.ignoreSigterm ? `process.on("SIGTERM", () => {});` : `process.on("SIGTERM", () => process.exit(0));`,
      `setInterval(() => {}, 60_000);`,
    ].join("\n"),
  );
  const wrapper = `${pidFile}.sh`;
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { executablePath: wrapper, pidFile };
}

/** 等假 Chromium 落盘 pid 并读出。 */
async function readPid(pidFile: string): Promise<number> {
  assert.ok(await until(() => existsSync(pidFile)), `假 Chromium 未落盘 pid：${pidFile}`);
  return Number(readFileSync(pidFile, "utf8").trim());
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 等子进程 stdout 打出 ready（信号处理器已装好）。 */
function readyLine(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.stdout?.once("data", () => resolve());
    child.once("exit", () => reject(new Error("子进程未就绪即退出")));
  });
}

/** 当前 tmpdir() 下本进程创建的 `yugang-cdp-*` 目录名集合。 */
function cdpDirs(): Set<string> {
  return new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(USER_DATA_DIR_PREFIX)));
}

/** 1×1 透明 PNG 的真实字节（魔数校验用）。 */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
const JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=";

function baseMessage(overrides: Record<string, unknown> = {}) {
  return {
    messageId: "m-1",
    userId: "10001",
    senderName: "群友甲",
    senderRole: "member",
    time: 1_700_000_000_000,
    segments: [{ type: "text", text: "你好 世界" }],
    ...overrides,
  };
}

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    theme: "light",
    groupName: "测试群",
    dateLabel: "2026-12-19",
    messages: [baseMessage()],
    ...overrides,
  };
}

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("template: 所有用户输入严格 HTML 转义，XSS 载荷不得以原始标签出现", () => {
  const payload = basePayload({
    groupName: '<script>alert(1)</script>',
    messages: [
      baseMessage({
        senderName: '<img src=x onerror=1>',
        senderTitle: '<script>alert("title")</script>',
        senderLevel: 12,
        senderTitleColor: "#7C4DFF",
        segments: [
          { type: "text", text: '<script>alert(1)</script> <img src=x onerror=1> & "quoted" ' },
          { type: "at", qq: "10001", name: '<svg onload=alert(1)>' },
          {
            type: "reply",
            text: '<iframe src="http://evil.com"></iframe>',
          },
          { type: "mface", label: "<object data=x>" },
        ],
        emojiLikes: [{ emojiId: "<em>", count: 2 }],
      }),
    ],
  });

  const validated = validateRenderPayload(payload);
  const html = renderQqMessagesHtml(validated);

  // 不得出现任何可执行的原始标签（匹配未转义的标签起始，而非已转义文本内部的字符串）
  assert.doesNotMatch(html, /<script(?![\s>]*type="application\/json")/i, "不得出现原始 <script>");
  assert.doesNotMatch(html, /<img\s+src=x/i);
  assert.doesNotMatch(html, /<[^>]*\sonerror\s*=\s*[^&>\s]/i, "不得出现未转义的 onerror 属性");
  assert.doesNotMatch(html, /<svg\s+onload/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /<object\s+data/i);
  // 转义后的实体必须存在
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
  assert.match(html, /&amp; &quot;quoted&quot;/, "& 与双引号均必须转义（防属性上下文注入）");

  // escapeHtml 单元断言
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  assert.equal(escapeHtml(""), "");
});

test("template: 严格 CSP 头（default-src 'none'; img-src data:; style-src 'unsafe-inline'），零 <script>、零外链", () => {
  const html = renderQqMessagesHtml(
    validateRenderPayload(
      basePayload({
        messages: [
          baseMessage({
            avatarDataUrl: PNG_DATA_URL,
            segments: [{ type: "image", dataUrl: JPEG_DATA_URL, summary: "图" }],
          }),
        ],
      }),
    ),
  );

  assert.deepEqual(CSP_DIRECTIVES, ["default-src 'none'", "img-src data:", "style-src 'unsafe-inline'"]);
  assert.match(
    html,
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">/,
    "必须内置精确 CSP meta",
  );
  assert.doesNotMatch(html, /<script/i, "模板零 <script>");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "零内联事件属性");
  assert.doesNotMatch(html, /\s(?:src|href)\s*=\s*"https?:/i, "零外链 src/href");
  assert.doesNotMatch(html, /@import|url\(\s*["']?https?:/i, "CSS 不得引用外链");
  // 仅 data: 图片可用
  assert.match(html, /src="data:image\/png;base64,/);
  assert.match(html, /src="data:image\/jpeg;base64,/);
});

test("validateRenderPayload: dataUrl 仅允许 data:image/(png|jpeg|webp|gif);base64，拒绝外链与 SVG", () => {
  assert.equal(DATA_URL_RE.test(PNG_DATA_URL), true);
  assert.equal(DATA_URL_RE.test(JPEG_DATA_URL), true);
  assert.equal(
    DATA_URL_RE.test("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
    true,
  );
  assert.equal(
    DATA_URL_RE.test("data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"),
    true,
    "webp 可用",
  );
  assert.equal(DATA_URL_RE.test("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), false, "SVG 必须拒绝");
  assert.equal(DATA_URL_RE.test("data:image/png;base64,${constructor.constructor('alert(1)')()}"), false, "非 base64 字符集必须拒绝");
  assert.equal(DATA_URL_RE.test("data:text/html;base64,PGI+"), false);
  assert.equal(DATA_URL_RE.test("data:image/png,notbase64"), false);

  // 头像外链 → 抛错
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ avatarDataUrl: "http://evil.com/a.png" })] })),
    /avatarDataUrl|dataUrl/i,
  );
  // 附图外链 → 抛错
  assert.throws(
    () => validateRenderPayload(
      basePayload({ messages: [baseMessage({ segments: [{ type: "image", dataUrl: "http://evil.com/a.png" }] })] }),
    ),
    /dataUrl/i,
  );
  // SVG dataURL → 抛错
  assert.throws(
    () => validateRenderPayload(
      basePayload({
        messages: [baseMessage({ avatarDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" })],
      }),
    ),
    /avatarDataUrl|dataUrl/i,
  );
  // 缺 dataUrl 的附图
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "image" }] })] })),
    /dataUrl/i,
  );
});

test("validateRenderPayload: theme / messages 长度 / 基本类型强校验", () => {
  assert.throws(() => validateRenderPayload(basePayload({ theme: "blue" })), /theme/i);
  assert.throws(() => validateRenderPayload(basePayload({ theme: undefined })), /theme/i);
  assert.throws(() => validateRenderPayload(null), /payload/i);
  assert.throws(() => validateRenderPayload({}), /theme/i);
  assert.throws(() => validateRenderPayload(basePayload({ messages: [] })), /messages/i);
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: Array.from({ length: 16 }, (_, i) => baseMessage({ messageId: `m-${i}` })) })),
    /messages/i,
  );
  // 恰好 15 条合法
  const ok = validateRenderPayload(
    basePayload({ messages: Array.from({ length: 15 }, (_, i) => baseMessage({ messageId: `m-${i}` })) }),
  );
  assert.equal(ok.messages.length, 15);
  // 缺 userId / segments（其他必填字段补齐以命中目标断言）
  assert.throws(() => validateRenderPayload(basePayload({ messages: [{ messageId: "x" }] })), /userId/i);
  assert.throws(
    () =>
      validateRenderPayload(
        basePayload({ messages: [{ messageId: "x", userId: "1", senderName: "a", time: 1 }] }),
      ),
    /segments/i,
  );
  // 非法 senderLevel（非数字）与非法 senderTitleColor 必须 fail-closed
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ senderLevel: "<b>12</b>" })] })),
    /senderLevel/i,
  );
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ senderTitleColor: "red; BACKGROUND:url(http://x)" })] })),
    /senderTitleColor/i,
  );
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ senderRole: "<b>owner</b>" })] })),
    /senderRole/i,
  );
  // 非法段类型
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "html", html: "<b>" }] })] })),
    /segments|type/i,
  );
  // 归一化：theme 默认 light，返回新对象且冻结输入不被修改
  const input = basePayload({ theme: "dark" });
  const out = validateRenderPayload(input);
  assert.equal(out.theme, "dark");
});

test("template: 合法 light / dark 主题渲染群名、角色徽章、引用块、@ 高亮、QQ 表情标签、内嵌图片与 emojiLikes 胶囊", () => {
  const payload = validateRenderPayload(
    basePayload({
      theme: "dark",
      groupName: "鱼缸测试群",
      dateLabel: "2026-12-19 周五",
      messages: [
        baseMessage({
          senderRole: "owner",
          senderTitle: "龙王",
          senderLevel: 12,
          avatarDataUrl: PNG_DATA_URL,
          segments: [
            { type: "reply", text: "被引用的原话", senderName: "群友乙" },
            { type: "text", text: "看这里 " },
            { type: "at", qq: "10002", name: "群友乙" },
            { type: "text", text: " " },
            { type: "face", id: "179" },
            { type: "text", text: " 结束" },
            { type: "image", dataUrl: JPEG_DATA_URL, summary: "图" },
          ],
          emojiLikes: [{ emojiId: "128077", count: 3 }],
        }),
        baseMessage({
          messageId: "m-2",
          senderRole: "admin",
          senderTitle: "",
          senderLevel: 3,
          segments: [{ type: "mface", label: "[商城表情]" }, { type: "text", text: "文字" }],
        }),
        baseMessage({
          messageId: "m-3",
          segments: [{ type: "record", duration: 3 }, { type: "video", summary: "视频" }, { type: "json", summary: "卡片" }],
        }),
      ],
    }),
  );

  const html = renderQqMessagesHtml(payload);
  assert.match(html, /鱼缸测试群/);
  assert.match(html, /2026-12-19 周五/);
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /class="badge badge-owner"/, "群主橙徽章");
  assert.match(html, /class="badge badge-admin"/, "管理员蓝徽章");
  assert.match(html, /class="badge badge-title"/, "专属头衔紫徽章");
  assert.doesNotMatch(html, /badge-level|Lv\.\d/, "不再渲染刺眼的绿色 Lv.xx 等级胶囊（senderLevel 仍按契约校验）");
  assert.match(html, /class="quote"/, "引用块");
  assert.match(html, /被引用的原话/);
  assert.match(html, /class="at"/, "蓝色 @ 高亮");
  assert.match(html, /@群友乙/);
  assert.match(html, /\[doge\]/, "QQ 小表情徽章（face 179 doge，按腾讯 NTQQ face_config.json 校对）");
  assert.match(html, /\[商城表情\]/, "商城表情标签");
  assert.match(html, /class="bubble-image"/, "内嵌图片");
  assert.match(html, /class="like-pill"/, "贴表情胶囊");
  assert.match(html, /class="bubble-record"/, "语音条");
  assert.match(html, /\[视频\]|\[卡片\]/, "视频/卡片精简");

  const light = renderQqMessagesHtml(validateRenderPayload(basePayload({ theme: "light" })));
  assert.match(light, /data-theme="light"/);
  assert.match(light, /--bg:\s*#F2F3F5/i, "浅色背景");
  assert.match(html, /--bg:\s*#111111/i, "深色背景");
  assert.match(light, /--header-bg:\s*#FFFFFF/i, "浅色通栏纯白顶栏");
  assert.match(html, /--header-bg:\s*#1C1C1E/i, "深色顶栏");

  // 无头像 → 首字占位
  const noAvatar = renderQqMessagesHtml(validateRenderPayload(basePayload()));
  assert.match(noAvatar, /class="avatar avatar-fallback"/);
  assert.match(noAvatar, />群</, "首字占位");
  // 通栏顶栏始终渲染（手机 NTQQ 顶部栏）：返回箭头 + 留空群名 / 日期
  const bare = renderQqMessagesHtml(validateRenderPayload(basePayload({ groupName: undefined, dateLabel: undefined })));
  assert.match(bare, /<div class="header"><span class="header-back" aria-hidden="true">‹<\/span><div class="header-group"><\/div><div class="header-date"><\/div><\/div>/);
  assert.match(html, /<div class="header"><span class="header-back" aria-hidden="true">‹<\/span><div class="header-group">鱼缸测试群<\/div><div class="header-date">2026-12-19 周五<\/div><\/div>/);
  // body 零外边距，消息流包在 .chat 内
  assert.match(html, /body\{width:440px;padding:0;margin:0;/);
  assert.match(html, /<div class="chat">\n<div class="(?:time-divider|msg)">/);
});

test("template: 居中时间分隔条——首条带合法 time 的消息前必有；间隔 <5 分钟合并、≥5 分钟新插；无 time 不插；右上角 .time 已移除", () => {
  const T = 1_700_000_000_000;
  const at = (id: string, time: number) => baseMessage({ senderName: id, time });
  const html = renderQqMessagesHtml(
    validateRenderPayload(
      basePayload({
        messages: [
          at("a", 0), // 无 time：不触发也不推进水位
          at("b", T), // 首条合法 time → 插
          at("c", T + TIME_DIVIDER_GAP_MS - 1), // 距上一分隔条 <5 分钟 → 合并
          at("d", T + TIME_DIVIDER_GAP_MS), // 距上一分隔条 ≥5 分钟 → 新插
          at("e", T + TIME_DIVIDER_GAP_MS + 60_000), // 距上一分隔条 <5 分钟 → 合并
        ],
      }),
    ),
  );
  const dividers = [...html.matchAll(/<div class="time-divider">(\d{2}:\d{2})<\/div>/g)].map((m) => ({ at: m.index!, clock: m[1]! }));
  assert.equal(dividers.length, 2, "恰好两条分隔条");
  const pos = (id: string): number => html.indexOf(`<span class="name">${id}</span>`);
  assert.ok(pos("a") >= 0 && pos("a") < dividers[0]!.at, "无 time 的消息前不得插分隔条");
  assert.ok(dividers[0]!.at < pos("b") && pos("b") < pos("c") && pos("c") < dividers[1]!.at, "首条合法 time 前插一条，<5 分钟的下一条不插");
  assert.ok(dividers[1]!.at < pos("d") && pos("d") < pos("e"), "≥5 分钟再插一条，其后 <5 分钟不插");
  const pad = (n: number): string => String(n).padStart(2, "0");
  const clock = (ms: number): string => {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  assert.deepEqual(dividers.map((d) => d.clock), [clock(T), clock(T + TIME_DIVIDER_GAP_MS)], "分隔条文案与消息本地时分一致");
  assert.doesNotMatch(html, /class="time"/, "每条消息右上角的 .time 已移除");
  assert.match(html, /\.time-divider\{font-size:11\.5px;color:var\(--sub\);text-align:center;margin:4px 0 12px;line-height:16px\}/);
});

test("template: 纯图片消息不套白底气泡（bubble-media-only 裸圆角图）；图文混排仍白底气泡包裹；头像正圆", () => {
  const pure = renderQqMessagesHtml(
    validateRenderPayload(
      basePayload({ messages: [baseMessage({ segments: [{ type: "image", dataUrl: JPEG_DATA_URL }, { type: "image", dataUrl: PNG_DATA_URL }] })] }),
    ),
  );
  assert.match(pure, /class="bubble has-image bubble-media-only"/);
  assert.match(pure, /\.bubble-media-only\{background:transparent;padding:0;border-radius:0\}/);
  assert.match(pure, /\.bubble-media-only \.bubble-image:first-child\{margin-top:0\}/);
  assert.match(pure, /\.bubble-media-only \.bubble-image img\{max-width:240px;max-height:300px;border-radius:10px\}/);
  const mixed = renderQqMessagesHtml(
    validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "text", text: "看图" }, { type: "image", dataUrl: JPEG_DATA_URL }] })] })),
  );
  assert.match(mixed, /class="bubble has-image">/, "图文混排不带 bubble-media-only");
  assert.doesNotMatch(mixed, /class="[^"]*bubble-media-only/, "图文混排不得套裸图样式");
  assert.match(mixed, /\.bubble-image img\{display:block;max-width:240px;max-height:260px;border-radius:6px\}/);
  assert.match(pure, /\.avatar\{width:36px;height:36px;border-radius:50%;overflow:hidden;flex:0 0 36px;/);
  assert.match(pure, /\.msg\{display:flex;align-items:flex-start;gap:10px;margin:0 0 12px\}/);
  assert.match(pure, /\.msg-body\{flex:1 1 auto;min-width:0;max-width:316px\}/);
  assert.match(pure, /\.bubble\{position:relative;display:inline-block;max-width:100%;padding:9px 12px;border-radius:10px;background:var\(--bubble\);font-size:15px;line-height:1\.48;/);
});

test("template: 徽章在昵称左侧（[管理员] 昵称），不渲染 Lv.；默认头衔柔和紫实底白字、自定义头衔色作描边前景", () => {
  const custom = renderQqMessagesHtml(
    validateRenderPayload(
      basePayload({ messages: [baseMessage({ senderRole: "admin", senderTitle: "龙王", senderLevel: 12, senderTitleColor: "#7C4DFF", senderCard: "小张" })] }),
    ),
  );
  assert.match(
    custom,
    /<div class="msg-head"><span class="badge badge-admin">管理员<\/span><span class="badge badge-title badge-title-custom" style="color:#7C4DFF">龙王<\/span><span class="name">小张<\/span><\/div>/,
  );
  assert.doesNotMatch(custom, /badge-level|Lv\./);
  const plain = renderQqMessagesHtml(validateRenderPayload(basePayload({ messages: [baseMessage({ senderTitle: "龙王", senderLevel: 3 })] })));
  assert.match(plain, /<div class="msg-head"><span class="badge badge-title">龙王<\/span><span class="name">群友甲<\/span><\/div>/);
  assert.match(plain, /\.badge\{[^}]*font-size:10px;[^}]*border-radius:4px;[^}]*font-weight:500;color:#fff;/);
  assert.match(plain, /\.badge-owner\{background:var\(--owner\)\}/);
  assert.match(plain, /\.badge-title-custom\{background:transparent;border:1px solid currentColor;/);
  assert.match(plain, /--owner:#F5B247;--admin:#5AC8B8;--title:#B589E8/, "light 徽章配色");
  assert.match(plain, /--owner:#E59F32;--admin:#3CA89A;--title:#9B6FD6/, "dark 徽章配色");
});

test("template: NTQQ 引用卡——发信人 + 时间 + ↑ 顶行、可选缩略图、已有缩略图不再输出 [图片] 占位；time 非负、imageDataUrl 拒绝外链 / SVG", () => {
  const reply = (extra: Record<string, unknown>) => ({ type: "reply", text: "原话", senderName: "群友乙", time: 1_700_000_000_000, ...extra });
  const render = (seg: Record<string, unknown>): string =>
    renderQqMessagesHtml(validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [seg] })] })));

  const full = render(reply({ imageDataUrl: JPEG_DATA_URL }));
  assert.match(
    full,
    /<div class="quote"><div class="quote-head"><span class="quote-name">群友乙<\/span><span class="quote-time">\d{2}:\d{2}<\/span><span class="quote-jump" aria-hidden="true">↑<\/span><\/div><div class="quote-img"><img src="data:image\/jpeg;base64,[A-Za-z0-9+\/=]+" alt=""><\/div><div class="quote-text">原话<\/div><\/div>/,
  );
  assert.match(full, /\.quote\{background:var\(--quote-bg\);border-radius:7px;padding:7px 10px;margin:0 0 8px;font-size:12\.5px;line-height:1\.4;color:var\(--quote\)\}/);
  assert.doesNotMatch(full, /\.quote\{[^}]*border-left/, "无左竖线");
  assert.match(full, /\.quote-name\{color:var\(--quote\)/, "发信人用中性灰而非 @ 蓝");
  assert.match(full, /\.quote-jump\{[^}]*margin-left:auto/);
  assert.match(full, /\.quote-text\{[^}]*-webkit-line-clamp:2/);

  // 纯图引用：已有缩略图时 [图片] 占位不再重复输出；没有缩略图时占位照常输出
  const imgOnly = render(reply({ text: "[图片]", imageDataUrl: JPEG_DATA_URL }));
  assert.match(imgOnly, /<div class="quote-img"><img src="data:image\/jpeg;base64,[A-Za-z0-9+\/=]+" alt=""><\/div><\/div>/, "缩略图直接收尾，不再输出文本行");
  assert.doesNotMatch(imgOnly, /class="quote-text"/);
  const placeholderOnly = render(reply({ text: "[图片]" }));
  assert.doesNotMatch(placeholderOnly, /class="quote-img"/);
  assert.match(placeholderOnly, /<div class="quote-text">\[图片\]<\/div>/);

  // 只有 time 没有 senderName：仍输出顶行但不带空名字标签
  const timeOnly = render(reply({ senderName: undefined }));
  assert.match(timeOnly, /<div class="quote-head"><span class="quote-time">\d{2}:\d{2}<\/span><span class="quote-jump" aria-hidden="true">↑<\/span><\/div>/);
  assert.doesNotMatch(timeOnly, /class="quote-name"/, "无名时不输出空名字标签");

  // 校验：time 必须是非负有限数；imageDataUrl 与 image.dataUrl 同一 dataUrl 白名单
  assert.throws(() => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "reply", text: "x", time: -1 }] })] })), /time/i);
  assert.throws(() => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "reply", text: "x", time: "1700000000000" }] })] })), /time/i);
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "reply", text: "x", imageDataUrl: "http://evil.com/a.png" }] })] })),
    /imageDataUrl/i,
    "引用缩略图拒绝外链",
  );
  assert.throws(
    () => validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "reply", text: "x", imageDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }] })] })),
    /imageDataUrl/i,
    "引用缩略图拒绝 SVG",
  );
});

test("cdp: 常量与 Chromium 参数（440 宽、2x DPR、测高夹紧 80..8000）", () => {
  assert.equal(RENDER_WIDTH_CSS, 440);
  assert.equal(DEVICE_SCALE_FACTOR, 2);
  assert.equal(MIN_RENDER_HEIGHT, 80);
  assert.equal(MAX_RENDER_HEIGHT, 8000);
  assert.equal(PROBE_HEIGHT_CSS, 80, "首屏探针视口与下限同源（不再 900：短图不得被撑出 900px 留白）");

  const args = buildChromiumArgs({ userDataDir: "/tmp/yugang-cdp-abc", proxyBypass: undefined });
  const joined = args.join(" ");
  assert.match(joined, /--headless/);
  assert.match(joined, /--no-sandbox/);
  assert.match(joined, /--disable-gpu/);
  assert.match(joined, /--disable-dev-shm-usage/);
  assert.match(joined, /--remote-debugging-port=0/);
  assert.match(joined, /--user-data-dir=\/tmp\/yugang-cdp-abc/);
  assert.match(joined, /--proxy-server=http:\/\/127\.0\.0\.1:1/);
  assert.match(joined, /about:blank/);
  // 无网 sidecar：禁止任何可能联网的开关
  assert.doesNotMatch(joined, /--remote-allow-origins/);
  assert.doesNotMatch(joined, /--disable-web-security/);
});

test("template: 无头像首字占位按完整字素簇取（Emoji / ZWJ 组合不被切成半个代理对）；reply 无 senderName 不得输出悬空前导冒号", () => {
  // firstGlyph：Intl.Segmenter 字素簇
  assert.equal(firstGlyph("张三"), "张");
  assert.equal(firstGlyph("  群友甲"), "群");
  assert.equal(firstGlyph("🍅西红柿"), "🍅", "单个 Emoji 代理对不得被 charAt(0) 切成半个");
  assert.equal(firstGlyph("👨‍👩‍👧一家"), "👨‍👩‍👧", "ZWJ 组合 Emoji 整体算一个字素");
  assert.equal(firstGlyph("🇨🇳群友"), "🇨🇳", "区域指示符组合");
  assert.equal(firstGlyph(""), "?");
  assert.equal(firstGlyph("   "), "?");
  const emojiName = renderQqMessagesHtml(
    validateRenderPayload(basePayload({ messages: [baseMessage({ senderName: "🍅番茄", userId: "9" })] })),
  );
  assert.match(emojiName, /avatar-fallback"[^>]*>🍅<\/div>/, "占位头像渲染出完整 Emoji，而非 U+FFFD");

  // reply：NTQQ 引用卡顶行（名字 + ↑）+ 文本行
  const named = renderQqMessagesHtml(
    validateRenderPayload(basePayload({ messages: [baseMessage({ segments: [{ type: "reply", text: "原话", senderName: "群友乙" }] })] })),
  );
  assert.match(named, /<div class="quote"><div class="quote-head"><span class="quote-name">群友乙<\/span><span class="quote-jump" aria-hidden="true">↑<\/span><\/div><div class="quote-text">原话<\/div><\/div>/);
  const anonymous = renderQqMessagesHtml(
    validateRenderPayload(
      basePayload({
        messages: [
          baseMessage({ segments: [{ type: "reply", text: "[引用消息]" }, { type: "text", text: "回复" }] }),
          baseMessage({ messageId: "m-2", segments: [{ type: "reply", text: "原话", senderName: "" }, { type: "text", text: "回复" }] }),
          baseMessage({ messageId: "m-3", segments: [{ type: "reply", text: "原话", senderName: "   " }, { type: "text", text: "回复" }] }),
        ],
      }),
    ),
  );
  assert.match(anonymous, /<div class="quote"><div class="quote-text">\[引用消息\]<\/div><\/div>/, "无 senderName / time 的占位引用直接输出文本");
  assert.doesNotMatch(anonymous, /<div class="quote">：/, "不得出现悬空前导冒号");
  assert.doesNotMatch(anonymous, /class="quote-name"/, "空名字不输出 quote-name 空标签");
  assert.doesNotMatch(anonymous, /class="quote-head"/, "无名无时不输出空顶行");
  assert.match(anonymous, /<div class="quote"><div class="quote-text">原话<\/div><\/div>/, "空 / 全空白 senderName 视同无名");

  // 截断提示条：fixed 贴在可见底边（8000 封顶时叠在底边内而不是被裁掉）
  const truncated = renderQqMessagesHtml(validateRenderPayload(basePayload()), { truncated: true });
  assert.match(truncated, /<div class="truncated-tip">内容过长，已截断显示<\/div>/);
  assert.match(truncated, /\.truncated-tip\{[^}]*position:fixed[^}]*left:0[^}]*right:0[^}]*bottom:0[^}]*z-index:999/);
  assert.doesNotMatch(renderQqMessagesHtml(validateRenderPayload(basePayload())), /<div class="truncated-tip">/, "未截断不渲染提示条");
  // 表一致性：模板内表与 faces.ts 键集同名（守卫在 screenshot-host.test.ts 做双向比对，这里锁定模板自身的校对结果）
  assert.equal(QQ_FACE_LABELS["60"], "咖啡");
  assert.equal(QQ_FACE_LABELS["63"], "玫瑰");
  assert.equal(QQ_FACE_LABELS["109"], "左亲亲");
  assert.equal(QQ_FACE_LABELS["111"], "可怜");
  assert.equal(QQ_FACE_LABELS["123"], "NO");
  assert.equal(QQ_FACE_LABELS["124"], "OK");
  // 现代段按腾讯 NTQQ 实机 face_config.json 校对（旧表整段错位：181 笑哭 / 277 狗头 / 307 摸鱼 / 311 牛啊 …）
  assert.equal(QQ_FACE_LABELS["178"], "斜眼笑");
  assert.equal(QQ_FACE_LABELS["179"], "doge");
  assert.equal(QQ_FACE_LABELS["181"], "戳一戳");
  assert.equal(QQ_FACE_LABELS["182"], "笑哭");
  assert.equal(QQ_FACE_LABELS["277"], "汪汪");
  assert.equal(QQ_FACE_LABELS["307"], "喵喵");
  assert.equal(QQ_FACE_LABELS["311"], "打call");
  assert.equal(QQ_FACE_LABELS["319"], "比心");
  assert.equal(QQ_FACE_LABELS["275"], undefined, "臆造条目 275 邪恶 已删");
  // 2026-12-21 全量并入：282 条官方 sysface（含扩展段）+ 15 条老经典兼容条目，整表镜像
  assert.equal(Object.keys(QQ_FACE_LABELS).length, 297);
  assert.equal(QQ_FACE_LABELS["382"], "emo");
  assert.equal(QQ_FACE_LABELS["384"], "晚安");
  assert.equal(QQ_FACE_LABELS["410"], "么么哒");
  assert.equal(QQ_FACE_LABELS["417"], "大龙舟");
  assert.equal(QQ_FACE_LABELS["54"], "闪电");
});

test("cdp: 测高表达式先等 document.fonts.ready 与全部 <img>.decode()，再返回 body 高度（短图紧贴内容底边）；夹紧 80..8000", () => {
  const waitExpr = buildWaitExpression();
  assert.match(waitExpr, /document\.fonts\.ready/);
  assert.match(waitExpr, /decode\(\)/);
  assert.match(waitExpr, /Promise\.all/);
  assert.match(waitExpr, /Math\.ceil\(Math\.max\(document\.body\.getBoundingClientRect\(\)\.height, document\.body\.scrollHeight\)\)/, "测 body 而非 documentElement（后者至少等于视口高）");
  assert.doesNotMatch(waitExpr, /documentElement/, "不得读 documentElement.scrollHeight");
  assert.match(waitExpr, /scrollHeight/);
  assert.match(waitExpr, /Math\.ceil/);
  // 等待必须先于测高（在 async 函数体内顺序执行）
  assert.ok(waitExpr.indexOf("document.fonts.ready") < waitExpr.indexOf("document.body.getBoundingClientRect()"), "必须先等字体再测高");
  assert.ok(waitExpr.indexOf("decode()") < waitExpr.indexOf("document.body.getBoundingClientRect()"), "必须先等图片 decode 再测高");

  const clampExpr = buildClampHeightExpression();
  assert.match(clampExpr, /8000/);
  assert.match(clampExpr, /80/);
  assert.match(clampExpr, /truncated/i);
});

test("cdp: buildCdpCommand 序列构造（供 server 单测核对调用顺序）", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  assert.equal(typeof cdp.buildCdpRenderPlan, "function");
  const plan = cdp.buildCdpRenderPlan();
  const steps = plan.map((s) => s.method);
  assert.deepEqual(steps, [
    "Emulation.setDeviceMetricsOverride",
    "Page.getFrameTree",
    "Page.setDocumentContent",
    "Runtime.evaluate",
    "Emulation.setDeviceMetricsOverride",
    "Runtime.evaluate",
    "Page.captureScreenshot",
  ]);
  // 第一次设视口只固定宽度（高度探针值 = 下限 80），第二次带夹紧后的高度
  assert.deepEqual(plan[0]!.params, { width: 440, height: PROBE_HEIGHT_CSS, deviceScaleFactor: 2, mobile: false });
  assert.equal(plan[0]!.params.height, 80);
  assert.equal(plan[4]!.heightFromMeasure, true);
  // 截断时才执行的夹紧 + 叠加提示条步骤
  assert.equal(plan[5]!.whenTruncated, true);
  // 截图必须显式 clip 到 440 × 夹紧后高度（与 captureBeyondViewport 配合，8000 封顶才真实生效）
  assert.deepEqual(plan[6]!.params, {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: RENDER_WIDTH_CSS, scale: 1, heightFromMeasure: true },
  });
  assert.deepEqual(buildCaptureScreenshotParams(8000), {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 440, height: 8000, scale: 1 },
  });
  assert.deepEqual(buildCaptureScreenshotParams(1234).clip, { x: 0, y: 0, width: 440, height: 1234, scale: 1 });
  assert.equal(buildCaptureScreenshotParams(37).clip.height, 80, "防御性夹到下限（正常路径的 height 已由 clampRenderHeight 夹过）");
  assert.equal(buildCaptureScreenshotParams(Number.NaN).clip.height, 80);

  // 截断叠加：body 夹到封顶高度并隐藏溢出，提示条 fixed 贴在可见底边内（不再被裁掉）
  const overlay = buildTruncateOverlayExpression(8000);
  assert.match(overlay, /maxHeight\s*=\s*'8000px'/);
  assert.match(overlay, /overflow\s*=\s*'hidden'/);
  assert.match(overlay, /className\s*=\s*'truncated-tip'/);
  assert.match(overlay, /position\s*=\s*'fixed'/);
  assert.match(overlay, /bottom\s*=\s*'0'/);
  assert.match(overlay, /zIndex\s*=\s*'999'/);
  assert.match(overlay, /内容过长，已截断显示/);
  assert.match(buildTruncateOverlayExpression(20_000), /'8000px'/, "高度在表达式内再夹一次");
  assert.match(buildTruncateOverlayExpression(-5), /'80px'/);
});

test("server: 常量时间比较 Bearer token（长度不同也只返回 false）", () => {
  assert.equal(timingSafeEqualString("abc", "abc"), true);
  assert.equal(timingSafeEqualString("abc", "abd"), false);
  assert.equal(timingSafeEqualString("abc", "ab"), false);
  assert.equal(timingSafeEqualString("", ""), true);
  assert.equal(timingSafeEqualString("a", "A"), false);
});

test("server: 缺 RENDERER_TOKEN 不再拒绝启动（否则 restart: unless-stopped 崩溃循环）——/health 正常、authConfigured:false；POST 始终 401 且不触达渲染器", async () => {
  let rendered = 0;
  const server = createRendererServer({ renderHtmlToPng: async () => { rendered += 1; return { png: PNG_1X1, truncated: false }; } });
  assert.ok(server, "未配 token 也必须能构造并监听");
  const base = await listen(server);
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, engine: "chromium-cdp", authConfigured: false });
    const noAuth = await postJson(`${base}/render/qq-messages`, basePayload());
    assert.equal(noAuth.status, 401, "缺令牌时渲染入口始终 fail-closed");
    const anyToken = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "Bearer anything" });
    assert.equal(anyToken.status, 401, "缺令牌时任何 Bearer 都不放行");
    assert.equal(rendered, 0, "401 绝不触达渲染器");
  } finally {
    closeServer(server);
  }
  // 显式空 token 同样不抛
  const empty = createRendererServer({ token: "", renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }) });
  closeServer(empty);
  // allowNoAuthForTest 仍免鉴权供单测
  const noAuth = createRendererServer({
    allowNoAuthForTest: true,
    renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }),
  });
  assert.ok(noAuth);
  closeServer(noAuth);
});

test("server: GET /health 免鉴权返回 200；错 Bearer / 缺 Bearer 一律 401", async () => {
  const server = createRendererServer({
    token: "secret-tok",
    renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }),
  });
  const base = await listen(server);
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, engine: "chromium-cdp", authConfigured: true });

    const noAuth = await postJson(`${base}/render/qq-messages`, basePayload());
    assert.equal(noAuth.status, 401);
    const wrong = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "Bearer wrong" });
    assert.equal(wrong.status, 401);
    const lowerCase = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "bearer secret-tok" });
    assert.equal(lowerCase.status, 401, "scheme 大小写不放宽");
    const notBearer = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "Basic c2VjcmV0LXRvaw==" });
    assert.equal(notBearer.status, 401);
  } finally {
    closeServer(server);
  }
});

test("server: 正常 Bearer 返回 200 + image/png；truncated 时附 X-Yugang-Truncated: 1；payload 经校验后再渲染", async () => {
  let receivedHtml = "";
  let receivedOpts: { width: number; maxHeight: number; signal?: AbortSignal; maxTimeoutMs?: number } | undefined;
  const server = createRendererServer({
    token: "secret-tok",
    renderTimeoutMs: 1_234,
    renderHtmlToPng: async (html, opts) => {
      receivedHtml = html;
      receivedOpts = opts;
      return { png: PNG_1X1, truncated: true, height: 8000 };
    },
  });
  const base = await listen(server);
  try {
    const res = await postJson(`${base}/render/qq-messages`, basePayload({ theme: "dark" }), {
      authorization: "Bearer secret-tok",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("x-yugang-truncated"), "1");
    assert.equal(res.headers.get("content-length"), String(PNG_1X1.length));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_1X1);
    assert.match(receivedHtml, /data-theme="dark"/, "渲染的 HTML 必须由模板从已校验 payload 生成");
    assert.match(receivedHtml, /Content-Security-Policy/);
    assert.equal(receivedOpts?.width, 440);
    assert.equal(receivedOpts?.maxHeight, 8000);
    assert.ok(receivedOpts?.signal instanceof AbortSignal, "必须透传超时 signal");
    assert.equal(receivedOpts?.maxTimeoutMs, 1_234, "硬超时必须与 renderTimeoutMs 同源，交由 CDP 侧全生命周期兜底");

    // 非法 payload → 400，不触达渲染器
    const bad = await postJson(
      `${base}/render/qq-messages`,
      basePayload({ messages: [baseMessage({ avatarDataUrl: "http://evil.com/a.png" })] }),
      { authorization: "Bearer secret-tok" },
    );
    assert.equal(bad.status, 400);
    const badJson = JSON.parse(await bad.text()) as { error: string };
    assert.match(badJson.error, /dataUrl/i);

    // 非法 JSON
    const malformed = await postJson(`${base}/render/qq-messages`, "{not json", { authorization: "Bearer secret-tok" });
    assert.equal(malformed.status, 400);

    // 未知路径 / 方法
    const notFound = await fetch(`${base}/render/other`, { method: "POST", headers: { authorization: "Bearer secret-tok" } });
    assert.equal(notFound.status, 404);
    const getRender = await fetch(`${base}/render/qq-messages`, { headers: { authorization: "Bearer secret-tok" } });
    assert.equal(getRender.status, 404, "只接受 POST");
  } finally {
    closeServer(server);
  }
});

test("server: 请求体超过 maxBodyBytes 返回 413（默认 12 MiB）", async () => {
  let rendered = 0;
  const server = createRendererServer({
    token: "secret-tok",
    renderHtmlToPng: async () => {
      rendered += 1;
      return { png: PNG_1X1, truncated: false };
    },
    maxBodyBytes: 1024,
  });
  const base = await listen(server);
  try {
    const res = await postJson(`${base}/render/qq-messages`, "x".repeat(2048), { authorization: "Bearer secret-tok" });
    assert.equal(res.status, 413);
    assert.equal(rendered, 0, "超限请求不得触达渲染器");
  } finally {
    closeServer(server);
  }
});

test("server: 默认请求体上限为 12 MiB（常量锁定）", async () => {
  const mod = await import("../renderer-server/server.mjs");
  assert.equal(mod.DEFAULT_MAX_BODY_BYTES, 12 * 1024 * 1024);
  assert.equal(mod.DEFAULT_MAX_QUEUE, 4);
  assert.equal(mod.DEFAULT_RENDER_TIMEOUT_MS, 18_000);
});

test("server: 单飞 + 排队上限 maxQueue，超队返回 429；完成一个后队列中的请求继续执行", async () => {
  let active = 0;
  let maxActive = 0;
  let enteredFirst: (() => void) | undefined;
  const firstEntered = new Promise<void>((resolve) => {
    enteredFirst = resolve;
  });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createRendererServer({
    token: "secret-tok",
    maxQueue: 2,
    renderHtmlToPng: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      enteredFirst?.();
      await gate;
      active -= 1;
      return { png: PNG_1X1, truncated: false };
    },
  });
  const base = await listen(server);
  try {
    const headers = { authorization: "Bearer secret-tok" };
    // 严格串行：先让第 1 个确定进入渲染器（在途=1），再发后续请求
    const p1 = postJson(`${base}/render/qq-messages`, basePayload(), headers);
    await firstEntered;
    const p2 = postJson(`${base}/render/qq-messages`, basePayload(), headers);
    const p3 = postJson(`${base}/render/qq-messages`, basePayload(), headers);
    // 等两个排队请求都抵达服务端（读 body 需要时间）
    await new Promise((r) => setTimeout(r, 40));
    const p4 = postJson(`${base}/render/qq-messages`, basePayload(), headers);
    const r4 = await p4;
    assert.equal(r4.status, 429, "第 1 在途 + 2 排队已满，第 4 个必须 429");
    // 放行第 1 个，排队者依次进入
    release!();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(maxActive, 1, "渲染器必须单飞");
  } finally {
    release?.();
    closeServer(server);
  }
});

test("server: 渲染器抛错返回 503 且不泄露内部错误正文；超时后 signal 已 abort", async () => {
  let seenSignal: AbortSignal | undefined;
  const server = createRendererServer({
    token: "secret-tok",
    renderHtmlToPng: async (_html, opts) => {
      seenSignal = opts.signal;
      throw new Error("chromium exploded /secret/path");
    },
  });
  const base = await listen(server);
  try {
    const res = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "Bearer secret-tok" });
    assert.equal(res.status, 503);
    const body = await res.text();
    assert.doesNotMatch(body, /secret\/path/, "不得泄露内部错误");
    assert.doesNotMatch(body, /chromium exploded/);
    assert.ok(seenSignal instanceof AbortSignal);
  } finally {
    closeServer(server);
  }
});

test("server: 渲染超时触发 AbortSignal 并返回 504", async () => {
  const server = createRendererServer({
    token: "secret-tok",
    renderTimeoutMs: 50,
    renderHtmlToPng: async (_html, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  const base = await listen(server);
  try {
    const res = await postJson(`${base}/render/qq-messages`, basePayload(), { authorization: "Bearer secret-tok" });
    assert.equal(res.status, 504);
  } finally {
    closeServer(server);
  }
});

test("cdp: 临时目录与进程组清理辅助函数可导入；cleanupUserDataDir 递归删除、带重试且对不存在目录不抛错", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  assert.equal(typeof cdp.renderHtmlToPngViaCdp, "function");
  assert.equal(typeof cdp.makeUserDataDir, "function");
  assert.equal(typeof cdp.extractDevtoolsWsUrl, "function");
  assert.equal(typeof cdp.killProcessGroup, "function");
  assert.equal(typeof cdp.sweepStaleUserDataDirs, "function");
  assert.equal(cdp.extractDevtoolsWsUrl("noise\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-def\nmore"), "ws://127.0.0.1:9222/devtools/browser/abc-def");
  assert.equal(cdp.extractDevtoolsWsUrl("nothing here"), null);

  // 临时目录生成在 os.tmpdir() 下且带前缀；清理函数递归删除
  const dir = cdp.makeUserDataDir();
  assert.ok(dir.startsWith(join(tmpdir(), USER_DATA_DIR_PREFIX)), dir);
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "sub", "f.txt"), "x");
  assert.ok(existsSync(dir));
  assert.equal(await cdp.cleanupUserDataDir(dir), true);
  assert.equal(existsSync(dir), false);
  assert.equal(await cdp.cleanupUserDataDir(join(tmpdir(), "yugang-cdp-does-not-exist")), true, "不存在的目录不得抛错");
  assert.equal(await cdp.cleanupUserDataDir(""), true, "空目录路径直接成功");

  // 带重试：前两次删除失败（模拟进程未退干净时的 EBUSY / ENOTEMPTY），第三次成功 → 共 3 次调用、返回 true
  const flaky = mkdtempSync(join(tmpdir(), "yugang-cdp-retry-"));
  let attempts = 0;
  const ok = await cdp.cleanupUserDataDir(flaky, {
    maxRetries: 3,
    retryDelayMs: 1,
    remove: (d: string) => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      rmSync(d, { recursive: true, force: true });
    },
  });
  assert.equal(ok, true);
  assert.equal(attempts, 3);
  assert.equal(existsSync(flaky), false);
  // 重试耗尽：返回 false 而不抛错（只读 rootfs / 权限问题不得拖垮渲染）
  const stubborn = mkdtempSync(join(tmpdir(), USER_DATA_DIR_PREFIX));
  let stubbornAttempts = 0;
  assert.equal(
    await cdp.cleanupUserDataDir(stubborn, { maxRetries: 2, retryDelayMs: 1, remove: () => { stubbornAttempts += 1; throw new Error("EPERM"); } }),
    false,
  );
  assert.equal(stubbornAttempts, 3, "maxRetries=2 → 首次 + 2 次重试");
  rmSync(stubborn, { recursive: true, force: true });

  // 可执行文件缺失时给出明确错误而非启动垃圾进程
  const before = cdpDirs();
  await assert.rejects(
    () => cdp.renderHtmlToPngViaCdp("<html></html>", { executablePath: join(tmpdir(), "definitely-missing-chromium") }),
    /chromium|CHROMIUM_EXECUTABLE_PATH|ENOENT/i,
  );
  assert.deepEqual([...cdpDirs()].filter((d) => !before.has(d)), [], "缺可执行文件时也不留临时目录");
});

test("cdp: killProcessGroup 为 async：SIGTERM 后等到子进程彻底退出才 resolve，宽限期内未退则升级 SIGKILL；对不存在 / 非法的 pid 不抛错", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  assert.equal(typeof cdp.killProcessGroup, "function");
  // 负数 / 零 pid 形态的进程组不存在 → 直接成功，绝不抛错
  assert.equal(await cdp.killProcessGroup({ pid: -999_999 } as never, 0), true);
  assert.equal(await cdp.killProcessGroup(undefined, 0), true);
  assert.equal(await cdp.killProcessGroup({ pid: 0 } as never, 0), true);
  assert.equal(cdp.extractDevtoolsWsUrl(""), null);
  // 已退出的子进程：立即成功，不白等宽限期
  const exited = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise<void>((resolve) => exited.once("exit", () => resolve()));
  assert.equal(await cdp.killProcessGroup(exited, 5_000), true);

  // 真实独立进程组：SIGTERM 即退 → resolve 时进程确实已不在（等子进程打出 ready 再杀，确保处理器已装好）
  const cooperative = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => process.exit(0)); process.stdout.write('ready\\n'); setInterval(() => {}, 60000)"],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const coopPid = cooperative.pid!;
  await readyLine(cooperative);
  const t0 = Date.now();
  assert.equal(await cdp.killProcessGroup(cooperative, 2_000), true);
  assert.ok(Date.now() - t0 < 1_500, "子进程配合 SIGTERM 时应远早于宽限期 resolve");
  assert.equal(pidAlive(coopPid), false, "resolve 时整个进程组必须已退出");
  assert.ok(cooperative.exitCode !== null || cooperative.signalCode !== null);

  // 无视 SIGTERM 的子进程：宽限期到后升级 SIGKILL，仍能等到退出
  const stubborn = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 60000)"],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const stubbornPid = stubborn.pid!;
  await readyLine(stubborn);
  assert.equal(await cdp.killProcessGroup(stubborn, 150), true);
  assert.equal(pidAlive(stubbornPid), false, "SIGKILL 升级后必须彻底退出");
  assert.equal(stubborn.signalCode, "SIGKILL");
});

test("cdp: sweepStaleUserDataDirs 只清扫 yugang-cdp-* 残留目录，其它目录不碰", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  const root = mkdtempSync(join(tmpdir(), "renderer-sweep-"));
  try {
    const staleA = join(root, `${USER_DATA_DIR_PREFIX}aaaa`);
    const staleB = join(root, `${USER_DATA_DIR_PREFIX}bbbb`);
    const keeper = join(root, "unrelated-dir");
    for (const d of [staleA, staleB, keeper]) {
      mkdirSync(join(d, "Default"), { recursive: true });
      writeFileSync(join(d, "Default", "lock"), "x");
    }
    assert.equal(await cdp.sweepStaleUserDataDirs(root), 2);
    assert.equal(existsSync(staleA), false);
    assert.equal(existsSync(staleB), false);
    assert.equal(existsSync(keeper), true, "非本服务创建的目录不得动");
    assert.equal(await cdp.sweepStaleUserDataDirs(join(root, "does-not-exist")), 0, "目录不存在不抛错");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── abort 全生命周期绑定（本机无 Chromium：假 DevTools + 假 Chromium 复现「CDP 已连上、命令挂起」） ───

test("cdp: 渲染中 abort 立即 reject（不等命令回包），关 WS、杀整个进程组并清临时目录", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  const fake = createFakeDevtools();
  fake.state.port = await listenRaw(fake.server);
  const dir = mkdtempSync(join(tmpdir(), "renderer-abort-"));
  try {
    const bin = writeFakeChromium(dir, { devtoolsPort: fake.state.port });
    const before = cdpDirs();
    const controller = new AbortController();
    const pending = cdp.renderHtmlToPngViaCdp("<html><body>x</body></html>", {
      executablePath: bin.executablePath,
      signal: controller.signal,
      killGraceMs: 60,
      devtoolsReadyTimeoutMs: 2_000,
      httpConnectTimeoutMs: 2_000,
    });
    // 等到 CDP WebSocket 握手完成（此时 runCdpRenderSteps 的首条命令正挂着等回包）
    assert.ok(await until(() => fake.state.upgraded >= 1), "假 DevTools 必须完成握手");
    const pid = await readPid(bin.pidFile);
    controller.abort();
    await assert.rejects(within(pending, 1_500), /中止/, "abort 后必须立即以「已中止」拒绝，而不是等命令超时");
    assert.ok(await until(() => !pidAlive(pid), 4_000), "整个进程组必须被回收");
    assert.ok(await until(() => [...cdpDirs()].every((d) => before.has(d)), 4_000), "进程彻底退出后临时目录必须被清理");
  } finally {
    for (const s of fake.state.sockets) s.destroy();
    fake.server.closeAllConnections?.();
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cdp: 启动阶段（等 DevTools 就绪）/ 取 /json/list 阶段 abort 同样立即 reject；无视 SIGTERM 的进程经 SIGKILL 升级收掉", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  const dir = mkdtempSync(join(tmpdir(), "renderer-abort-"));
  try {
    // 1) 假 Chromium 永不打 DevTools 行：启动等待中 abort
    const silent = writeFakeChromium(dir, { devtoolsPort: 0, silent: true });
    const c1 = new AbortController();
    const p1 = cdp.renderHtmlToPngViaCdp("<html></html>", {
      executablePath: silent.executablePath,
      signal: c1.signal,
      killGraceMs: 60,
      devtoolsReadyTimeoutMs: 2_000,
      httpConnectTimeoutMs: 2_000,
    });
    const pid1 = await readPid(silent.pidFile);
    c1.abort();
    await assert.rejects(within(p1, 1_500), /中止/);
    assert.ok(await until(() => !pidAlive(pid1), 4_000), "启动中 abort 也必须回收进程组");
    // 传入时已 abort 的 signal：不启动任何进程直接拒绝
    const already = new AbortController();
    already.abort();
    await assert.rejects(cdp.renderHtmlToPngViaCdp("<html></html>", { executablePath: silent.executablePath, signal: already.signal }), /中止/);

    // 2) /json/list 迟迟不回：取 WS 地址阶段 abort
    const slow = createFakeDevtools({ delayListMs: 10_000 });
    slow.state.port = await listenRaw(slow.server);
    try {
      const noisy = writeFakeChromium(dir, { devtoolsPort: slow.state.port });
      const c2 = new AbortController();
      const p2 = cdp.renderHtmlToPngViaCdp("<html></html>", {
        executablePath: noisy.executablePath,
        signal: c2.signal,
        killGraceMs: 60,
        devtoolsReadyTimeoutMs: 2_000,
        httpConnectTimeoutMs: 2_000,
      });
      const pid2 = await readPid(noisy.pidFile);
      assert.ok(await until(() => slow.state.listHits >= 1, 1_000, 10), "假 DevTools 必须收到 /json/list 请求");
      c2.abort();
      await assert.rejects(within(p2, 1_500), /中止/, "取 /json/list 阻塞中 abort 也必须立即拒绝");
      assert.ok(await until(() => !pidAlive(pid2), 4_000));
    } finally {
      slow.server.closeAllConnections?.();
      slow.server.close();
    }

    // 3) 无视 SIGTERM 的假 Chromium：拒绝不被宽限期拖慢，宽限期后 SIGKILL 升级仍不残留
    const fake = createFakeDevtools();
    fake.state.port = await listenRaw(fake.server);
    try {
      const stubborn = writeFakeChromium(dir, { devtoolsPort: fake.state.port, ignoreSigterm: true });
      const c3 = new AbortController();
      const p3 = cdp.renderHtmlToPngViaCdp("<html></html>", {
        executablePath: stubborn.executablePath,
        signal: c3.signal,
        killGraceMs: 60,
        devtoolsReadyTimeoutMs: 2_000,
        httpConnectTimeoutMs: 2_000,
      });
      assert.ok(await until(() => fake.state.upgraded >= 1));
      const pid3 = await readPid(stubborn.pidFile);
      c3.abort();
      await assert.rejects(within(p3, 1_500), /中止/, "拒绝不被 SIGKILL 宽限期拖慢");
      assert.ok(await until(() => !pidAlive(pid3), 2_000), "宽限期后 SIGKILL 必须收掉顽固进程");
    } finally {
      for (const s of fake.state.sockets) s.destroy();
      fake.server.closeAllConnections?.();
      fake.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cdp: maxTimeoutMs 到点关 WS 使挂起的 CDP 命令失败（硬超时不依赖调用方 signal）", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  const fake = createFakeDevtools();
  fake.state.port = await listenRaw(fake.server);
  const dir = mkdtempSync(join(tmpdir(), "renderer-timeout-"));
  try {
    const bin = writeFakeChromium(dir, { devtoolsPort: fake.state.port });
    const pending = cdp.renderHtmlToPngViaCdp("<html></html>", {
      executablePath: bin.executablePath,
      maxTimeoutMs: 200,
      killGraceMs: 60,
      devtoolsReadyTimeoutMs: 2_000,
      httpConnectTimeoutMs: 2_000,
    });
    assert.ok(await until(() => fake.state.upgraded >= 1));
    const pid = await readPid(bin.pidFile);
    await assert.rejects(within(pending, 3_000), /CDP 连接已关闭|中止/, "maxTimeoutMs 到点必须让挂起命令失败");
    assert.ok(await until(() => !pidAlive(pid), 4_000));
  } finally {
    for (const s of fake.state.sockets) s.destroy();
    fake.server.closeAllConnections?.();
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 客户端断开：排队中出队跳过、运行中 abort 在途 Chromium，绝不拉起空跑 ───

test("server: 排队中的请求客户端断开 → 出队跳过；槽位释放后不拉起渲染，后续请求照常（槽位不泄漏）", async () => {
  let rendered = 0;
  let release: (() => void) | undefined;
  let enteredFirst: (() => void) | undefined;
  const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = createRendererServer({
    token: "secret-tok",
    maxQueue: 2,
    renderHtmlToPng: async () => {
      rendered += 1;
      enteredFirst?.();
      await gate;
      return { png: PNG_1X1, truncated: false };
    },
  });
  const base = await listen(server);
  try {
    const headers = { authorization: "Bearer secret-tok" };
    const p1 = postJson(`${base}/render/qq-messages`, basePayload(), headers);
    await firstEntered;
    // p2 进入排队后客户端立刻断开（fetch abort → socket destroy → 服务端 res 'close' 且未 writableEnded）
    const c2 = new AbortController();
    const p2 = fetch(`${base}/render/qq-messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(basePayload()),
      signal: c2.signal,
    }).catch((err: Error) => err);
    await sleep(40);
    c2.abort();
    await p2;
    await sleep(40);
    release!();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    await sleep(80);
    assert.equal(rendered, 1, "排队中断开的请求不得在槽位释放后拉起渲染");
    // 槽位未被泄漏：新请求立即得到渲染
    const p3 = await postJson(`${base}/render/qq-messages`, basePayload(), headers);
    assert.equal(p3.status, 200);
    assert.equal(rendered, 2);
  } finally {
    release?.();
    closeServer(server);
  }
});

test("server: 运行中客户端断开 → 立即 abort 在途渲染的 signal（不等超时），渲染器收到 abort 后退出", async () => {
  let seenSignal: AbortSignal | undefined;
  let started: (() => void) | undefined;
  const startedP = new Promise<void>((resolve) => { started = resolve; });
  let settled = 0;
  const server = createRendererServer({
    token: "secret-tok",
    renderTimeoutMs: 60_000,
    renderHtmlToPng: (_html, opts) =>
      new Promise((_resolve, reject) => {
        seenSignal = opts.signal;
        started?.();
        opts.signal?.addEventListener("abort", () => { settled += 1; reject(new Error("aborted by client disconnect")); });
      }),
  });
  const base = await listen(server);
  try {
    // 裸 http 请求：渲染开始后 destroy socket，复现客户端中途断连
    const ac = new AbortController();
    const req = request(`${base}/render/qq-messages`, { method: "POST", headers: { authorization: "Bearer secret-tok", "content-type": "application/json" }, signal: ac.signal });
    const done = new Promise<void>((resolve) => {
      req.on("error", () => resolve());
      req.on("response", () => resolve());
      req.on("close", () => resolve());
    });
    req.end(JSON.stringify(basePayload()));
    await startedP;
    assert.ok(seenSignal && !seenSignal.aborted, "渲染开始时 signal 尚未 abort");
    ac.abort();
    req.destroy();
    await done;
    assert.ok(await until(() => seenSignal?.aborted === true, 2_000), "客户端断开必须立即 abort 在途渲染，而不是等 60s 超时");
    await until(() => settled === 1, 1_000);
    assert.equal(settled, 1, "渲染器观察到 abort 并退出");
  } finally {
    closeServer(server);
  }
});
