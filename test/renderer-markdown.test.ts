/**
 * Task 1：`renderer-server/` Markdown 代码卡片渲染路由 `POST /render/markdown` 与宿主客户端 `renderMarkdownPng`。
 *
 * Review Focus #1（渲染端 XSS 与外链图片出网越界）在此守卫：Markdown 原文含 `<script>`、`<img onerror=...>`、
 * `[x](javascript:...)` 或外链图 `![](https://evil.example/a.png)` 时，HTML 生成器必须全量转义原文 HTML、
 * 拒绝非 `data:image/(png|jpeg|webp|gif);base64,` 图片源（降级为纯文本标注）、拒绝危险协议链接，
 * 确保零脚本执行与零网络请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MARKDOWN_RENDER_WIDTH_CSS,
  MARKDOWN_MAX_RENDER_HEIGHT,
  MARKDOWN_MAX_CHARS,
  MARKDOWN_MAX_IMAGES,
  validateMarkdownPayload,
  renderMarkdownCardHtml,
  isPayloadError as isMarkdownPayloadError,
  normalizeImageKey,
} from "../renderer-server/markdown-template.mjs";
import {
  clampRenderHeight,
  buildCaptureScreenshotParams,
  buildTruncateOverlayExpression,
  buildCdpRenderPlan,
  MAX_RENDER_HEIGHT,
  RENDER_WIDTH_CSS,
} from "../renderer-server/cdp.mjs";
import { createRendererServer } from "../renderer-server/server.mjs";
import { renderMarkdownPng, MARKDOWN_RENDER_PATH, MARKDOWN_RENDER_TIMEOUT_MS } from "../src/screenshot/markdown-client.ts";
import { ScreenshotRenderError } from "../src/screenshot/client.ts";

/** 1×1 透明 PNG 的真实字节（魔数校验用）。 */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
const JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=";

const CSP_META_RE = /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">/;

function closeServer(server: ReturnType<typeof createServer>) {
  server.closeAllConnections?.();
  server.close();
}

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function tmpDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `yugang-md-${name}-`));
}

/* ───────────── validateMarkdownPayload ───────────── */

test("markdown-template: 常量（680 CSS 宽、封顶 10000、正文 ≤ 120000 字、最多 8 张内嵌图）", () => {
  assert.equal(MARKDOWN_RENDER_WIDTH_CSS, 680);
  assert.equal(MARKDOWN_MAX_RENDER_HEIGHT, 10_000);
  assert.equal(MARKDOWN_MAX_CHARS, 120_000);
  assert.equal(MARKDOWN_MAX_IMAGES, 8);
  assert.equal(MARKDOWN_RENDER_PATH, "/render/markdown");
  assert.equal(MARKDOWN_RENDER_TIMEOUT_MS, 25_000);
});

test("markdown-template: validateMarkdownPayload 接受最小 payload，theme 默认 dark、images 默认空对象、可选字段原样保留", () => {
  const v = validateMarkdownPayload({ markdown: "# 你好\n\n正文" });
  assert.equal(v.markdown, "# 你好\n\n正文");
  assert.equal(v.theme, "dark");
  assert.deepEqual(v.images, {});
  assert.equal(v.title, undefined);

  const full = validateMarkdownPayload({
    markdown: "x",
    title: "标题",
    subtitle: "副标题",
    footer: "页脚",
    theme: "light",
    images: { "plot.png": PNG_DATA_URL, "a/b.jpg": JPEG_DATA_URL },
  });
  assert.equal(full.theme, "light");
  assert.equal(full.title, "标题");
  assert.equal(full.subtitle, "副标题");
  assert.equal(full.footer, "页脚");
  assert.deepEqual(full.images, { "plot.png": PNG_DATA_URL, "a/b.jpg": JPEG_DATA_URL });
});

test("markdown-template: validateMarkdownPayload 拒绝空 / 纯空白 / 非字符串 / 超长 markdown，错误带 isPayloadError 标记", () => {
  const bad: unknown[] = [
    {},
    { markdown: "" },
    { markdown: "   \n\t" },
    { markdown: 123 },
    { markdown: null },
    { markdown: "x".repeat(MARKDOWN_MAX_CHARS + 1) },
    null,
    [],
    "markdown",
  ];
  for (const input of bad) {
    assert.throws(
      () => validateMarkdownPayload(input),
      (err: unknown) => isMarkdownPayloadError(err) && (err as Error & { isPayloadError?: boolean }).isPayloadError === true,
      `必须拒绝：${JSON.stringify(input)?.slice(0, 60)}`,
    );
  }
  assert.equal(validateMarkdownPayload({ markdown: "x".repeat(MARKDOWN_MAX_CHARS) }).markdown.length, MARKDOWN_MAX_CHARS, "恰好上限放行");
});

test("markdown-template: validateMarkdownPayload 拒绝非 data:image base64 的 images 值、> 8 张、非法 key 与非法 theme / 超长 title", () => {
  const badImages: unknown[] = [
    { "plot.png": "https://evil.example/a.png" },
    { "plot.png": "data:image/svg+xml;base64,AAAA" },
    { "plot.png": "data:image/png;base64,AAAA\" onerror=\"alert(1)" },
    { "plot.png": `data:image/png;base64,${"A".repeat(8_500_000)}` },
    { "plot.png": 42 },
    { "../secret.png": PNG_DATA_URL },
    { "/abs/path.png": PNG_DATA_URL },
    { "browser/snap.png": PNG_DATA_URL },
    { "meme-inbox/x.png": PNG_DATA_URL },
    { "a\\b.png": PNG_DATA_URL },
    { "": PNG_DATA_URL },
    Object.fromEntries(Array.from({ length: MARKDOWN_MAX_IMAGES + 1 }, (_, i) => [`p${i}.png`, PNG_DATA_URL])),
    "not-an-object",
    [PNG_DATA_URL],
  ];
  for (const images of badImages) {
    assert.throws(() => validateMarkdownPayload({ markdown: "x", images }), isMarkdownPayloadError, `必须拒绝 images：${JSON.stringify(images)?.slice(0, 80)}`);
  }
  assert.equal(validateMarkdownPayload({ markdown: "x", images: Object.fromEntries(Array.from({ length: MARKDOWN_MAX_IMAGES }, (_, i) => [`p${i}.png`, PNG_DATA_URL])) }).images && true, true, "恰好 8 张放行");

  assert.throws(() => validateMarkdownPayload({ markdown: "x", theme: "neon" }), isMarkdownPayloadError);
  assert.throws(() => validateMarkdownPayload({ markdown: "x", theme: "DARK" }), isMarkdownPayloadError);
  assert.throws(() => validateMarkdownPayload({ markdown: "x", title: "t".repeat(81) }), isMarkdownPayloadError);
  assert.throws(() => validateMarkdownPayload({ markdown: "x", subtitle: "s".repeat(121) }), isMarkdownPayloadError);
  assert.throws(() => validateMarkdownPayload({ markdown: "x", footer: "f".repeat(121) }), isMarkdownPayloadError);
  assert.throws(() => validateMarkdownPayload({ markdown: "x", title: 1 }), isMarkdownPayloadError);
  assert.equal(validateMarkdownPayload({ markdown: "x", title: "t".repeat(80) }).title?.length, 80, "title 恰好 80 放行");
});

test("markdown-template: normalizeImageKey 归一化相对路径（去 ./、折叠重复斜杠、去尾斜杠），越界 / 绝对 / 反斜杠 / 禁区前缀返回 null", () => {
  assert.equal(normalizeImageKey("./plot.png"), "plot.png");
  assert.equal(normalizeImageKey("a//b/./c.png"), "a/b/c.png");
  assert.equal(normalizeImageKey("sub/dir/"), "sub/dir");
  assert.equal(normalizeImageKey("../secret.png"), null);
  assert.equal(normalizeImageKey("a/../../secret.png"), null);
  assert.equal(normalizeImageKey("/abs.png"), null);
  assert.equal(normalizeImageKey("a\\b.png"), null);
  assert.equal(normalizeImageKey("browser/snap.png"), null);
  assert.equal(normalizeImageKey("meme-inbox/x.png"), null);
  assert.equal(normalizeImageKey("https://evil.example/a.png"), null);
  assert.equal(normalizeImageKey(""), null);
  assert.equal(normalizeImageKey("a b.png"), "a b.png", "空格等普通字符原样保留（仅做路径归一）");
});

/* ───────────── renderMarkdownCardHtml ───────────── */

test("markdown-template: renderMarkdownCardHtml 渲染标题层级、围栏代码块（HTML 特殊字符转义 + 关键字/字符串/注释/数字高亮 span）、行内代码、粗斜体删除线、引用、分割线", () => {
  const md = [
    "# 一级标题",
    "",
    "###### 六级标题",
    "",
    "段落 **粗体** *斜体* ~~删除线~~ `inline <code>` & \"引号\"",
    "",
    "```rust",
    'fn main() { let s = "<b>&\\"\'"; // <script> 注释',
    "    let n = 42; /* 块注释 */",
    "}",
    "```",
    "",
    "> 引用 **加粗**",
    "",
    "---",
  ].join("\n");
  const html = renderMarkdownCardHtml(validateMarkdownPayload({ markdown: md, title: "卡片标题", subtitle: "副标题", footer: "页脚", theme: "dark" }));
  assert.match(html, /<html lang="zh-CN" data-theme="dark">/);
  assert.match(html, /<h1>一级标题<\/h1>/);
  assert.match(html, /<h6>六级标题<\/h6>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<del>删除线<\/del>/);
  assert.match(html, /<code>inline &lt;code&gt;<\/code>/);
  assert.match(html, /&amp; &quot;引号&quot;/);
  assert.match(html, /<blockquote>[\s\S]*<strong>加粗<\/strong>[\s\S]*<\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.match(html, /class="card-title">卡片标题</);
  assert.match(html, /class="card-subtitle">副标题</);
  assert.match(html, /class="card-footer">页脚</);
  // 代码块：语言标签 + 高亮 span，原始 HTML 特殊字符全部转义
  assert.match(html, /<pre data-lang="rust"><code class="language-rust">/);
  assert.match(html, /<span class="tok-kw">fn<\/span>/);
  assert.match(html, /<span class="tok-kw">let<\/span>/);
  assert.match(html, /<span class="tok-comment">\/\/ &lt;script&gt; 注释<\/span>/);
  assert.match(html, /<span class="tok-comment">\/\* 块注释 \*\/<\/span>/);
  assert.match(html, /<span class="tok-num">42<\/span>/);
  assert.match(html, /<span class="tok-str">&quot;&lt;b&gt;&amp;\\&quot;&#39;&quot;<\/span>/, "字符串 token 内部同样逐字转义");
  assert.doesNotMatch(html, /<b>/);
  assert.doesNotMatch(html, /<script(?![\s>]*type="application\/json")/i);
  assert.match(html, CSP_META_RE, "严格 CSP meta 必须存在");
});

test("markdown-template: renderMarkdownCardHtml 渲染 GFM 对齐表格、有序 / 无序 / 任务 / 嵌套列表与 images 内嵌图", () => {
  const md = [
    "| 列A | 列B | 列C |",
    "| :--- | :---: | ---: |",
    "| 1 | **粗** | `code` |",
    "| a \\| b | c | d |",
    "",
    "- 一级",
    "  - [x] 二级 完成",
    "  - [ ] 二级 待办",
    "    * 三级",
    "1. 有序一",
    "2) 有序二",
    "",
    "![正弦波](plot.png)",
    "",
    "![相对](./sub/fig.jpg)",
    "",
    "![内联](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==)",
  ].join("\n");
  const html = renderMarkdownCardHtml(
    validateMarkdownPayload({ markdown: md, images: { "plot.png": PNG_DATA_URL, "sub/fig.jpg": JPEG_DATA_URL } }),
  );
  // 表格
  assert.match(html, /<table>/);
  assert.match(html, /<thead>/);
  assert.match(html, /<th style="text-align:left">列A<\/th>/);
  assert.match(html, /<th style="text-align:center">列B<\/th>/);
  assert.match(html, /<th style="text-align:right">列C<\/th>/);
  assert.match(html, /<td style="text-align:left">1<\/td>/, "列对齐同时作用于表体单元格");
  assert.match(html, /<td style="text-align:center"><strong>粗<\/strong><\/td>/);
  assert.match(html, /<td style="text-align:right"><code>code<\/code><\/td>/);
  assert.match(html, /<td style="text-align:left">a \| b<\/td>/, "转义的 \\| 还原为单个 |");
  // 列表
  assert.match(html, /<ul>\s*<li>一级\s*<ul>\s*<li class="task-done"><span class="task-mark">☑<\/span> 二级 完成<\/li>/);
  assert.match(html, /<li class="task-todo"><span class="task-mark">☐<\/span> 二级 待办<ul>/, "待办项后紧跟三级嵌套列表");
  assert.match(html, /<ul>\s*<li>三级<\/li>/, "三级嵌套（* 亦为无序）");
  assert.match(html, /<ol>\s*<li>有序一<\/li>\s*<li>有序二<\/li>\s*<\/ol>/);
  // 图片：images[key] 与合法 data: 均内嵌
  assert.match(html, new RegExp(`<img src="${PNG_DATA_URL}" alt="正弦波"`));
  assert.match(html, new RegExp(`<img src="${JPEG_DATA_URL}" alt="相对"`));
  assert.match(html, /<img src="data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" alt="内联"/);
});

test("markdown-template【Review Focus #1】: XSS 载荷与外链图片——全量转义、零可执行标签、零 javascript: href、零外链 <img>、严格 CSP", () => {
  const md = [
    '<script>alert(1)</script>',
    "",
    '<img src=x onerror=alert(1)>',
    "",
    "[xss](javascript:alert(1))",
    "",
    "[xss2](JavaScript:alert(1))",
    "",
    "[data](data:text/html;base64,PHNjcmlwdD4=)",
    "",
    "[vbs](vbscript:msgbox(1))",
    "",
    "![ leak ](https://evil.example/p.png)",
    "",
    '![svg](data:image/svg+xml;base64,AAAA)',
    "",
    '![onerror](data:image/png;base64,AAAA" onerror="alert(1))',
    "",
    '<svg onload=alert(1)></svg>',
    "",
    '<iframe src="http://evil.example"></iframe>',
    "",
    '<a href="javascript:alert(1)">click</a>',
    "",
    '```html',
    '<img src=x onerror=alert(1)>',
    '```',
    "",
    "[安全](https://ok.example/doc)",
  ].join("\n");
  const html = renderMarkdownCardHtml(validateMarkdownPayload({ markdown: md, title: '<script>alert("title")</script>', images: {} }));

  // 可执行标签一律不得以原始形态出现
  assert.doesNotMatch(html, /<script(?![\s>]*type="application\/json")/i, "不得出现原始 <script>");
  assert.doesNotMatch(html, /<img\s+src=x/i);
  assert.doesNotMatch(html, /<[^>]*\sonerror\s*=\s*[^&>\s]/i, "不得出现未转义的 onerror 属性");
  assert.doesNotMatch(html, /<[^>]*\sonload\s*=/i);
  assert.doesNotMatch(html, /<svg/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /<object/i);
  assert.doesNotMatch(html, /<embed/i);
  assert.doesNotMatch(html, /<link/i);
  assert.doesNotMatch(html, /<meta(?! http-equiv="Content-Security-Policy")[^>]*http-equiv/i, "除 CSP 外不得出现其它 meta");
  // 危险协议链接：零 javascript: / data: / vbscript: href
  assert.doesNotMatch(html, /href\s*=\s*"[^"]*javascript:/i);
  assert.doesNotMatch(html, /href\s*=\s*"[^"]*data:/i);
  assert.doesNotMatch(html, /href\s*=\s*"[^"]*vbscript:/i);
  assert.doesNotMatch(html, /<a\s/i, "本卡片纯截图出图，不渲染任何 <a>（链接仅作转义文本展示）");
  // 外链图片：零 <img src="http...">，全部 <img> 只能是 data:image/
  const imgTags = html.match(/<img\b[^>]*>/g) ?? [];
  assert.equal(imgTags.length, 0, "本载荷无合法内嵌图，不得出现任何 <img>");
  for (const tag of imgTags) assert.match(tag, /src="data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+"/);
  assert.doesNotMatch(html, /src="https?:/i);
  assert.doesNotMatch(html, /url\(/i, "CSS 中不得出现 url() 引用");
  assert.doesNotMatch(html, /@import/i);
  // 转义后的实体必须存在（原文以文本可见）
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;svg onload=alert\(1\)&gt;&lt;\/svg&gt;/);
  assert.match(html, /&lt;a href=&quot;javascript:alert\(1\)&quot;&gt;click&lt;\/a&gt;/);
  assert.match(html, /class="card-title">&lt;script&gt;alert\(&quot;title&quot;\)&lt;\/script&gt;</, "title 同样转义");
  // 外链图降级为纯文本标注；危险协议链接降级为转义文本；http(s) 链接仅作文本展示
  assert.match(html, /img-fallback">([^<]*evil\.example\/p\.png)/);
  assert.match(html, /link-fallback">xss <span class="link-url">\(javascript:alert\(1\)\)<\/span>/, "危险协议链接仅作转义文本展示");
  assert.match(html, /ok\.example\/doc/);
  // 严格 CSP
  assert.match(html, CSP_META_RE);
  // 代码块内的 HTML 也必须转义
  assert.match(html, /<code class="language-html">&lt;img src=x onerror=alert\(<span class="tok-num">1<\/span>\)&gt;<\/code>/);
});

test("markdown-template: 未闭合围栏代码块渲染到文末；CRLF 换行与首尾空行不影响解析；未知语言无高亮 span 但仍转义", () => {
  const md = "\r\n```python\r\nprint(1)\r\n\r\nprint(2)\r\n";
  const html = renderMarkdownCardHtml(validateMarkdownPayload({ markdown: md }));
  assert.match(html, /<code class="language-python">/);
  assert.match(html, /<span class="tok-kw">print<\/span>/);
  assert.match(html, /<span class="tok-num">1<\/span>/);
  assert.match(html, /<span class="tok-num">2<\/span>/);
  assert.match(html, /\n\n/, "代码块内换行（含空行）保留");
  const unknown = renderMarkdownCardHtml(validateMarkdownPayload({ markdown: "```\n<x>\n```" }));
  assert.match(unknown, /<code class="language-">/);
  assert.match(unknown, /&lt;x&gt;/);
});

/* ───────────── cdp 参数化 ───────────── */

test("cdp: clampRenderHeight / buildCaptureScreenshotParams / buildTruncateOverlayExpression / buildCdpRenderPlan 参数化 width 与 maxHeight，缺省保持 440 / 8000 兼容", () => {
  assert.deepEqual(clampRenderHeight(9000, 10_000), { height: 9000, truncated: false });
  assert.deepEqual(clampRenderHeight(10_001, 10_000), { height: 10_000, truncated: true });
  assert.deepEqual(clampRenderHeight(9000), { height: MAX_RENDER_HEIGHT, truncated: true }, "缺省封顶仍为 8000");
  assert.deepEqual(clampRenderHeight(Number.NaN, 10_000), { height: 80, truncated: false });
  assert.equal(buildCaptureScreenshotParams(9000, 680).clip.width, 680);
  assert.equal(buildCaptureScreenshotParams(9000, 680).clip.height, 9000);
  assert.equal(buildCaptureScreenshotParams(8000).clip.width, 440, "缺省宽 440");
  assert.match(buildTruncateOverlayExpression(10_000, 10_000), /maxHeight\s*=\s*'10000px'/);
  assert.match(buildTruncateOverlayExpression(20_000, 10_000), /'10000px'/, "表达式内按 maxHeight 再夹一次");
  assert.match(buildTruncateOverlayExpression(20_000), /'8000px'/, "缺省封顶仍为 8000");
  assert.equal(buildCdpRenderPlan()[0]!.params!.width, RENDER_WIDTH_CSS);
  assert.equal(buildCdpRenderPlan(680)[0]!.params!.width, 680);
  assert.equal(buildCdpRenderPlan(680)[6]!.params!.clip.width, 680);
});

/* ───────────── server: POST /render/markdown ───────────── */

test("server: POST /render/markdown 缺令牌 / 错令牌一律 401 且不触达渲染器；allowNoAuthForTest 免鉴权", async () => {
  let rendered = 0;
  const server = createRendererServer({ renderHtmlToPng: async () => { rendered += 1; return { png: PNG_1X1, truncated: false }; } });
  const base = await listen(server);
  try {
    const noToken = await postJson(`${base}/render/markdown`, { markdown: "# x" });
    assert.equal(noToken.status, 401);
    const anyToken = await postJson(`${base}/render/markdown`, { markdown: "# x" }, { authorization: "Bearer anything" });
    assert.equal(anyToken.status, 401);
    assert.equal(rendered, 0);
  } finally {
    closeServer(server);
  }
  const noAuth = createRendererServer({ allowNoAuthForTest: true, renderHtmlToPng: async () => ({ png: PNG_1X1, truncated: false }) });
  const base2 = await listen(noAuth);
  try {
    const ok = await postJson(`${base2}/render/markdown`, { markdown: "# x" });
    assert.equal(ok.status, 200);
  } finally {
    closeServer(noAuth);
  }
});

test("server: POST /render/markdown 非法 payload → 400（isPayloadError 文案透出），非法 JSON → 400，GET → 404，均不触达渲染器", async () => {
  let rendered = 0;
  const server = createRendererServer({
    token: "secret-tok",
    renderHtmlToPng: async () => { rendered += 1; return { png: PNG_1X1, truncated: false }; },
  });
  const base = await listen(server);
  try {
    const headers = { authorization: "Bearer secret-tok" };
    const empty = await postJson(`${base}/render/markdown`, { markdown: "" }, headers);
    assert.equal(empty.status, 400);
    assert.match((await empty.json() as { error: string }).error, /markdown/);
    const badImg = await postJson(`${base}/render/markdown`, { markdown: "x", images: { "a.png": "https://evil.example/a.png" } }, headers);
    assert.equal(badImg.status, 400);
    assert.match((await badImg.json() as { error: string }).error, /data:image/);
    const tooMany = await postJson(`${base}/render/markdown`, { markdown: "x", images: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`p${i}.png`, PNG_DATA_URL])) }, headers);
    assert.equal(tooMany.status, 400);
    const malformed = await postJson(`${base}/render/markdown`, "{not json", headers);
    assert.equal(malformed.status, 400);
    const get = await fetch(`${base}/render/markdown`, { headers });
    assert.equal(get.status, 404, "只接受 POST");
    assert.equal(rendered, 0);
  } finally {
    closeServer(server);
  }
});

test("server: POST /render/markdown 200 返回 image/png，渲染 HTML 来自 markdown 模板（CSP + data-theme），并向渲染器透传 width 680 / maxHeight 10000 与超时 signal；truncated 透出 X-Yugang-Truncated: 1", async () => {
  let receivedHtml = "";
  let receivedOpts: { width: number; maxHeight: number; signal?: AbortSignal; maxTimeoutMs?: number } | undefined;
  const server = createRendererServer({
    token: "secret-tok",
    renderTimeoutMs: 1_234,
    renderHtmlToPng: async (html, opts) => {
      receivedHtml = html;
      receivedOpts = opts;
      return { png: PNG_1X1, truncated: true, height: 10_000 };
    },
  });
  const base = await listen(server);
  try {
    const res = await postJson(
      `${base}/render/markdown`,
      { markdown: "# 标题\n\n![图](plot.png)\n\n```js\nconst x = 1;\n```", title: "T", theme: "dark", images: { "plot.png": PNG_DATA_URL } },
      { authorization: "Bearer secret-tok" },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("x-yugang-truncated"), "1");
    assert.equal(res.headers.get("content-length"), String(PNG_1X1.length));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_1X1);
    assert.match(receivedHtml, /data-theme="dark"/);
    assert.match(receivedHtml, /Content-Security-Policy/);
    assert.match(receivedHtml, /<h1>标题<\/h1>/);
    assert.match(receivedHtml, /<code class="language-js">/);
    assert.match(receivedHtml, new RegExp(`src="${PNG_DATA_URL}"`));
    assert.doesNotMatch(receivedHtml, /<title>QQ 消息截图<\/title>/, "必须是 markdown 卡片模板而非 QQ 消息模板");
    assert.equal(receivedOpts?.width, MARKDOWN_RENDER_WIDTH_CSS);
    assert.equal(receivedOpts?.width, 680);
    assert.equal(receivedOpts?.maxHeight, MARKDOWN_MAX_RENDER_HEIGHT);
    assert.equal(receivedOpts?.maxHeight, 10_000);
    assert.ok(receivedOpts?.signal instanceof AbortSignal);
    assert.equal(receivedOpts?.maxTimeoutMs, 1_234);
  } finally {
    closeServer(server);
  }
});

test("server: POST /render/markdown 与 /render/qq-messages 共用同一个单飞有界队列（在途 1 + 排队满后 markdown 得 429），两路由渲染参数各自独立", async () => {
  let active = 0;
  let maxActive = 0;
  let enterFirst: (() => void) | undefined;
  const firstEntered = new Promise<void>((resolve) => { enterFirst = resolve; });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen: Array<{ route: string; width: number; maxHeight: number }> = [];
  const server = createRendererServer({
    token: "secret-tok",
    maxQueue: 2,
    renderHtmlToPng: async (html, opts) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push({ route: /<title>QQ 消息截图<\/title>/.test(html) ? "qq" : "markdown", width: opts.width, maxHeight: opts.maxHeight });
      enterFirst?.();
      await gate;
      active -= 1;
      return { png: PNG_1X1, truncated: false };
    },
  });
  const base = await listen(server);
  const headers = { authorization: "Bearer secret-tok" };
  try {
    // 第 1 个：qq-messages 在途
    const p1 = postJson(`${base}/render/qq-messages`, {
      theme: "light",
      messages: [{ messageId: "m-1", userId: "1", senderName: "a", time: 1_700_000_000_000, segments: [{ type: "text", text: "x" }] }],
    }, headers);
    await firstEntered;
    // 排队 2 个：markdown + qq
    const p2 = postJson(`${base}/render/markdown`, { markdown: "# a" }, headers);
    const p3 = postJson(`${base}/render/markdown`, { markdown: "# b" }, headers);
    await new Promise((r) => setTimeout(r, 40));
    // 第 4 个 markdown：队列已满 → 429
    const r4 = await postJson(`${base}/render/markdown`, { markdown: "# c" }, headers);
    assert.equal(r4.status, 429, "与 /render/qq-messages 共享单飞队列：第 4 个必须 429");
    release!();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(maxActive, 1, "两路由合计仍必须单飞");
    assert.deepEqual(seen[0], { route: "qq", width: 440, maxHeight: 8000 });
    assert.deepEqual(seen[1], { route: "markdown", width: 680, maxHeight: 10_000 });
    assert.deepEqual(seen[2], { route: "markdown", width: 680, maxHeight: 10_000 });
  } finally {
    release?.();
    closeServer(server);
  }
});

test("server: POST /render/markdown 渲染器抛错 → 503 不泄露内部正文；超时 → 504", async () => {
  const server = createRendererServer({
    token: "secret-tok",
    renderHtmlToPng: async () => { throw new Error("chromium exploded /secret/path"); },
  });
  const base = await listen(server);
  try {
    const res = await postJson(`${base}/render/markdown`, { markdown: "# x" }, { authorization: "Bearer secret-tok" });
    assert.equal(res.status, 503);
    const body = await res.text();
    assert.doesNotMatch(body, /secret\/path/);
    assert.doesNotMatch(body, /chromium exploded/);
  } finally {
    closeServer(server);
  }
  const slow = createRendererServer({
    token: "secret-tok",
    renderTimeoutMs: 50,
    renderHtmlToPng: (_html, opts) =>
      new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new Error("aborted"))); }),
  });
  const base2 = await listen(slow);
  try {
    const res = await postJson(`${base2}/render/markdown`, { markdown: "# x" }, { authorization: "Bearer secret-tok" });
    assert.equal(res.status, 504);
  } finally {
    closeServer(slow);
  }
});

/* ───────────── 宿主客户端 renderMarkdownPng ───────────── */

interface RecordedRequest { method: string; url: string; headers: IncomingMessage["headers"]; body: string }

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; requests: RecordedRequest[]; close: () => void }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => { requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body }); handler(req, res); });
  });
  const url = await listen(server);
  return {
    url,
    requests,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

test("client: renderMarkdownPng POST /render/markdown 带 Bearer 与 JSON，校验 PNG 魔数后原子落盘 screenshots/<ts>-<hex>.png，透传截断标记，无 .tmp 残留", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png", "x-yugang-truncated": "1" });
    res.end(PNG_1X1);
  });
  const payload = { markdown: "# 标题\n\n正文", title: "T", subtitle: "S", footer: "F", theme: "dark" as const, images: { "plot.png": PNG_DATA_URL } };
  try {
    const out = await renderMarkdownPng(payload, { rendererUrl: srv.url, rendererToken: "secret-token", screenshotsRoot: root, now: () => 1_700_000_000_000 });
    assert.equal(srv.requests.length, 1);
    const r = srv.requests[0]!;
    assert.equal(r.method, "POST");
    assert.equal(r.url, MARKDOWN_RENDER_PATH);
    assert.equal(r.headers["authorization"], "Bearer secret-token");
    assert.match(String(r.headers["content-type"]), /^application\/json/);
    assert.deepEqual(JSON.parse(r.body), JSON.parse(JSON.stringify(payload)));
    assert.equal(out.fileName, `1700000000000-${out.fileName.split("-")[1]}`);
    assert.match(out.fileName, /^\d{13}-[0-9a-f]{8}\.png$/);
    assert.equal(out.absPath, join(root, out.fileName));
    assert.equal(out.truncated, true);
    assert.deepEqual(readFileSync(out.absPath), PNG_1X1);
    assert.deepEqual(readdirSync(root), [out.fileName], "目录内只有成品，无 .tmp 残留");
  } finally {
    srv.close();
    rmSync(join(root, ".."), { recursive: true, force: true });
  }
});

test("client: renderMarkdownPng 末尾斜杠归一、无 token 不带 Authorization、默认 theme 不由客户端改写", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const srv = await startServer((_req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(PNG_1X1); });
  try {
    const out = await renderMarkdownPng({ markdown: "x" }, { rendererUrl: `${srv.url}/`, screenshotsRoot: root });
    assert.equal(out.truncated, false);
    assert.equal(srv.requests[0]!.url, MARKDOWN_RENDER_PATH);
    assert.equal(srv.requests[0]!.headers["authorization"], undefined);
    assert.deepEqual(JSON.parse(srv.requests[0]!.body), { markdown: "x" }, "客户端不补默认字段，由渲染端 validate 归一");
  } finally {
    srv.close();
    rmSync(join(root, ".."), { recursive: true, force: true });
  }
});

test("client: renderMarkdownPng 错误映射——401 unauthorized、413 too_large、429 busy、504 timeout、非 PNG not_png、超时 timeout、外部取消 aborted；失败零落盘", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const cases: Array<{ status: number; headers: Record<string, string>; body: Buffer; code: string }> = [
    { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from("<html>oops</html>"), code: "screenshot_renderer_not_png" },
    { status: 200, headers: { "content-type": "text/html" }, body: PNG_1X1, code: "screenshot_renderer_bad_content_type" },
    { status: 400, headers: {}, body: Buffer.from("bad"), code: "screenshot_renderer_bad_request" },
    { status: 401, headers: {}, body: Buffer.from("unauthorized"), code: "screenshot_renderer_unauthorized" },
    { status: 413, headers: {}, body: Buffer.from("big"), code: "screenshot_renderer_payload_too_large" },
    { status: 429, headers: {}, body: Buffer.from("busy"), code: "screenshot_renderer_busy" },
    { status: 503, headers: {}, body: Buffer.from("fail"), code: "screenshot_renderer_failed" },
    { status: 504, headers: {}, body: Buffer.from("timeout"), code: "screenshot_renderer_timeout" },
  ];
  for (const c of cases) {
    const srv = await startServer((_req, res) => { res.writeHead(c.status, c.headers); res.end(c.body); });
    try {
      await assert.rejects(
        renderMarkdownPng({ markdown: "# x" }, { rendererUrl: srv.url, rendererToken: "t", screenshotsRoot: root }),
        (err: unknown) => err instanceof ScreenshotRenderError && err.code === c.code,
        c.code,
      );
    } finally {
      srv.close();
    }
  }
  const slow = await startServer(() => undefined);
  try {
    await assert.rejects(
      renderMarkdownPng({ markdown: "# x" }, { rendererUrl: slow.url, screenshotsRoot: root, timeoutMs: 30 }),
      (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_timeout",
    );
    const ac = new AbortController();
    const pending = renderMarkdownPng({ markdown: "# x" }, { rendererUrl: slow.url, screenshotsRoot: root, timeoutMs: 5_000 }, ac.signal);
    ac.abort();
    await assert.rejects(pending, (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_aborted");
  } finally {
    slow.close();
  }
  await assert.rejects(
    renderMarkdownPng({ markdown: "# x" }, { rendererUrl: "http://127.0.0.1:9", screenshotsRoot: root, timeoutMs: 2_000 }),
    (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_unreachable",
  );
  assert.deepEqual(existsSync(root) ? readdirSync(root) : [], [], "任何失败都不得落盘或留 .tmp");
  rmSync(join(root, ".."), { recursive: true, force: true });
});
