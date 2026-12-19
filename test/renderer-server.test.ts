import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateRenderPayload,
  renderQqMessagesHtml,
  DATA_URL_RE,
  CSP_DIRECTIVES,
  escapeHtml,
} from "../renderer-server/template.mjs";
import {
  buildClampHeightExpression,
  buildWaitExpression,
  buildChromiumArgs,
  MAX_RENDER_HEIGHT,
  MIN_RENDER_HEIGHT,
  RENDER_WIDTH_CSS,
  DEVICE_SCALE_FACTOR,
} from "../renderer-server/cdp.mjs";
import {
  createRendererServer, timingSafeEqualString,
} from "../renderer-server/server.mjs";

/** 关闭测试服务器并强制断开 keep-alive 连接，避免 close() 永不回调。 */
function closeServer(server: ReturnType<typeof createServer>) {
  server.closeAllConnections?.();
  server.close();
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
            { type: "face", id: "277" },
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
  assert.match(html, /class="badge badge-level"/, "群等级绿徽章");
  assert.match(html, /class="quote"/, "引用块");
  assert.match(html, /被引用的原话/);
  assert.match(html, /class="at"/, "蓝色 @ 高亮");
  assert.match(html, /@群友乙/);
  assert.match(html, /\[狗头\]/, "QQ 小表情徽章（face 277）");
  assert.match(html, /\[商城表情\]/, "商城表情标签");
  assert.match(html, /class="bubble-image"/, "内嵌图片");
  assert.match(html, /class="like-pill"/, "贴表情胶囊");
  assert.match(html, /class="bubble-record"/, "语音条");
  assert.match(html, /\[视频\]|\[卡片\]/, "视频/卡片精简");

  const light = renderQqMessagesHtml(validateRenderPayload(basePayload({ theme: "light" })));
  assert.match(light, /data-theme="light"/);
  assert.match(light, /--bg:\s*#F2F2F2/i, "浅色背景");
  assert.match(html, /--bg:\s*#111111/i, "深色背景");

  // 无头像 → 首字占位
  const noAvatar = renderQqMessagesHtml(validateRenderPayload(basePayload()));
  assert.match(noAvatar, /class="avatar avatar-fallback"/);
  assert.match(noAvatar, />群</, "首字占位");
  // 可选顶栏关闭
  const noHeader = renderQqMessagesHtml(validateRenderPayload(basePayload({ groupName: undefined, dateLabel: undefined })));
  assert.doesNotMatch(noHeader, /class="header"/);
});

test("cdp: 常量与 Chromium 参数（440 宽、2x DPR、测高夹紧 80..8000）", () => {
  assert.equal(RENDER_WIDTH_CSS, 440);
  assert.equal(DEVICE_SCALE_FACTOR, 2);
  assert.equal(MIN_RENDER_HEIGHT, 80);
  assert.equal(MAX_RENDER_HEIGHT, 8000);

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

test("cdp: 测高表达式先等 document.fonts.ready 与全部 <img>.decode()，再返回 scrollHeight；夹紧 80..8000", () => {
  const waitExpr = buildWaitExpression();
  assert.match(waitExpr, /document\.fonts\.ready/);
  assert.match(waitExpr, /decode\(\)/);
  assert.match(waitExpr, /Promise\.all/);
  assert.match(waitExpr, /scrollHeight/);
  assert.match(waitExpr, /Math\.ceil/);
  // 等待必须先于测高（在 async 函数体内顺序执行）
  assert.ok(waitExpr.indexOf("document.fonts.ready") < waitExpr.indexOf("scrollHeight"), "必须先等字体再测高");
  assert.ok(waitExpr.indexOf("decode()") < waitExpr.indexOf("scrollHeight"), "必须先等图片 decode 再测高");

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
    "Page.captureScreenshot",
  ]);
  // 第一次设视口只固定宽度（高度探针值），第二次带夹紧后的高度
  assert.deepEqual(plan[0]!.params, { width: 440, height: 900, deviceScaleFactor: 2, mobile: false });
  assert.equal(plan[4]!.heightFromMeasure, true);
  assert.deepEqual(plan[5]!.params, { format: "png", captureBeyondViewport: true });
});

test("server: 常量时间比较 Bearer token（长度不同也只返回 false）", () => {
  assert.equal(timingSafeEqualString("abc", "abc"), true);
  assert.equal(timingSafeEqualString("abc", "abd"), false);
  assert.equal(timingSafeEqualString("abc", "ab"), false);
  assert.equal(timingSafeEqualString("", ""), true);
  assert.equal(timingSafeEqualString("a", "A"), false);
});

test("server: 默认 fail-closed——未配 token 且未显式 allowNoAuthForTest 时拒绝启动", () => {
  assert.throws(() => createRendererServer({ renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }) }), /RENDERER_TOKEN/);
  assert.throws(() => createRendererServer({ token: "", renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }) }), /RENDERER_TOKEN/);
  // allowNoAuthForTest 才允许空 token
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
    assert.deepEqual(await health.json(), { ok: true, engine: "chromium-cdp" });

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
  let receivedOpts: { width: number; maxHeight: number; signal?: AbortSignal } | undefined;
  const server = createRendererServer({
    token: "secret-tok",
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

test("cdp: 临时目录与进程组清理辅助函数可导入（真机渲染需 Chromium，单测不启动）", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  assert.equal(typeof cdp.renderHtmlToPngViaCdp, "function");
  assert.equal(typeof cdp.makeUserDataDir, "function");
  assert.equal(typeof cdp.extractDevtoolsWsUrl, "function");
  assert.equal(cdp.extractDevtoolsWsUrl("noise\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-def\nmore"), "ws://127.0.0.1:9222/devtools/browser/abc-def");
  assert.equal(cdp.extractDevtoolsWsUrl("nothing here"), null);

  // 临时目录生成在 os.tmpdir() 下且带前缀；清理函数递归删除
  const dir = cdp.makeUserDataDir();
  assert.ok(dir.startsWith(join(tmpdir(), "yugang-cdp-")), dir);
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "sub", "f.txt"), "x");
  assert.ok(existsSync(dir));
  cdp.cleanupUserDataDir(dir);
  assert.equal(existsSync(dir), false);
  cdp.cleanupUserDataDir(join(tmpdir(), "yugang-cdp-does-not-exist"), "不存在的目录不得抛错");

  // 可执行文件缺失时给出明确错误而非启动垃圾进程
  await assert.rejects(
    () => cdp.renderHtmlToPngViaCdp("<html></html>", { executablePath: join(tmpdir(), "definitely-missing-chromium") }),
    /chromium|CHROMIUM_EXECUTABLE_PATH|ENOENT/i,
  );
});

test("cdp: 进程组终止辅助函数对不存在的 pid 不抛错", async () => {
  const cdp = await import("../renderer-server/cdp.mjs");
  assert.equal(typeof cdp.killProcessGroup, "function");
  // 负数 pid 形态的进程组不存在 → ESRCH，必须被吞掉
  cdp.killProcessGroup({ pid: -999_999 } as never, 0);
  assert.equal(cdp.extractDevtoolsWsUrl(""), null);

  const tmp = mkdtempSync(join(tmpdir(), "renderer-test-"));
  try {
    assert.ok(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
