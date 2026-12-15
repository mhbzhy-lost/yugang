/**
 * 浏览器 sidecar 真实容器 E2E 的确定性本地 HTTP 代理固件（`scripts/browser-e2e.ts` 专用）。
 *
 * 角色：替代线上 `BROWSER_PROXY=http://host.docker.internal:7897` 的 Clash/Mihomo 上游代理，
 * 监听宿主机 `0.0.0.0:<port>`，供容器内 guard proxy 经 `host.docker.internal` 转发普通 HTTP 代理请求。
 *
 * - 只放行白名单测试域名 `e2e.fixture.example`（其余 403），无需外网；
 * - 按路径返回真实 HTML 页面（交互元素 / 长页 / 大页面 / 含伪造敏感 Token 页面 / 302 到 loopback / attachment 下载）；
 * - 记录每个请求的方法 / 完整 URL / Cookie 头，供断言「服务端真实收到了注入的 Cookie」与「loopback 请求从未到达上游」；
 * - `CONNECT` 一律 403：E2E 不需要 HTTPS，任何 CONNECT 尝试都视为越界并记录。
 */
import http from "node:http";
import type { Socket } from "node:net";

export const FIXTURE_HOST = "e2e.fixture.example";
export const FIXTURE_ORIGIN = `http://${FIXTURE_HOST}`;

/** 测试用 Cookie（普通持久 Cookie + `expires: -1` 会话 Cookie 各一）。 */
export const E2E_COOKIES = Object.freeze({
  persistent: { name: "e2e_persistent", value: "persist-7f3a9c" },
  session: { name: "e2e_session", value: "session-2b8d1e" },
} as const);

/** 页面里埋的伪造敏感 Token（全部是假值，仅用于验证脱敏）。 */
export const E2E_SECRETS = Object.freeze({
  /** 明文 `sk-` 形态，第一遍脱敏即命中。 */
  plainSk: "sk-e2eFakePlainTokenABCDEFGHIJKLMNOP",
  /** 被零宽字符打断的 `sk-` 形态，必须靠「脱敏 → 清洗 → 再脱敏」第二遍才能命中。 */
  zwspSk: "sk-e2eZ\u200bW\u200bFake\u200bToken\u200bQRSTUVWX",
  /** Google API key 形态。 */
  google: "AIzaE2EFAKEGOOGLEKEY0123456789",
  /** GitHub token 形态。 */
  github: "ghp_E2EFAKEGITHUBTOKEN0123456789",
  /** URL query 里的 api_key。 */
  queryApiKey: "e2e_fake_query_api_key_9876543210",
} as const);

export interface FixtureRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly host: string;
  readonly path: string;
  readonly cookie: string;
  readonly at: number;
}

export interface FixtureProxy {
  readonly port: number;
  readonly url: string;
  readonly requests: readonly FixtureRequestRecord[];
  /** 容器内 guard proxy 从未把 loopback / 内网目标转发到上游的证据。 */
  connectAttempts: readonly string[];
  close(): Promise<void>;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(title: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body>
${body}
${script ? `<script>${script}</script>` : ""}
</body>
</html>`;
}

/** 首页：按钮改 DOM、输入框 + Enter 回显、页面级按键记录、新标签页链接、下载链接、延迟出现的 `#late`。 */
export function homePageHtml(): string {
  return page(
    "E2E Home",
    `
<h1>E2E 首页</h1>
<p id="status">初始状态</p>
<button id="btn" type="button">点我改变状态</button>
<label for="name">姓名</label>
<input id="name" type="text" aria-label="姓名输入框" placeholder="输入姓名">
<p id="echo">尚未回显</p>
<button id="keylog" type="button">keys: (none)</button>
<a id="newtab-link" href="/newtab" target="_blank">打开新标签页</a>
<a id="dl-link" href="/download" download="e2e-download.txt">下载文件</a>
<div id="late-slot"></div>
`,
    `
document.getElementById('btn').addEventListener('click', function () {
  document.getElementById('status').textContent = '状态已改变：clicked';
});
document.getElementById('name').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') {
    document.getElementById('echo').textContent = '回显(submit): ' + document.getElementById('name').value;
  }
});
document.addEventListener('keydown', function (e) {
  document.getElementById('keylog').textContent = 'keys: ' + e.key;
});
setTimeout(function () {
  var d = document.createElement('div');
  d.id = 'late';
  d.textContent = '迟到的元素';
  document.getElementById('late-slot').appendChild(d);
}, 1200);
`,
  );
}

/** Cookie 回显页：服务端把收到的 Cookie 头原样写进正文，客户端再补 `document.cookie` 视图。 */
export function cookieCheckPageHtml(serverCookieHeader: string): string {
  return page(
    "E2E Cookie Check",
    `
<h1>E2E Cookie Check</h1>
<pre id="server-cookies">${escapeHtml(serverCookieHeader || "(no cookie header)")}</pre>
<pre id="client-cookies">(loading)</pre>
`,
    `document.getElementById('client-cookies').textContent = document.cookie || '(empty)';`,
  );
}

export function newTabPageHtml(): string {
  return page(
    "E2E New Tab",
    `
<h1>E2E 新标签页</h1>
<p>这是通过 target=_blank 打开的新标签页。</p>
<button id="newtab-btn" type="button">新标签页按钮</button>
`,
  );
}

/** 长页面：供 scroll 验证。 */
export function longPageHtml(): string {
  const paragraphs = Array.from({ length: 240 }, (_, i) => `<p class="para">第 ${i + 1} 段：${"滚动测试正文".repeat(6)}</p>`);
  return page("E2E Long", `<h1>E2E 长页面</h1>\n${paragraphs.join("\n")}\n<p id="bottom">页面底部</p>`);
}

/** >16KB 多字节中文页面：markdown 必超 15KB，验证按 UTF-8 边界分片。 */
export function bigPageHtml(): string {
  const paragraphs = Array.from({ length: 260 }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    return `<p>大页面段落 ${n}：${"鱼缸端到端测试多字节中文正文内容用于验证分片不劈断 UTF-8 字符边界".repeat(2)}</p>`;
  });
  return page("E2E Big Page", `<h1>E2E 大页面</h1>\n${paragraphs.join("\n")}`);
}

/** 含伪造敏感 Token 的页面：明文 sk、零宽打断的 sk、Google / GitHub 形态、query api_key 链接。 */
export function secretPageHtml(): string {
  return page(
    "E2E Secret Page",
    `
<h1>E2E 敏感信息页面</h1>
<p>明文密钥：${E2E_SECRETS.plainSk}</p>
<p>零宽打断密钥：${E2E_SECRETS.zwspSk}</p>
<p>Google：${E2E_SECRETS.google}</p>
<p>GitHub：${E2E_SECRETS.github}</p>
<p>Bearer：Bearer e2eBearerToken0123456789abcdefghij</p>
<p>JSON：{"api_key": "${E2E_SECRETS.queryApiKey}", "access_token": "e2e-json-access-token-value-0987"}</p>
<a id="query-link" href="/cb?api_key=${E2E_SECRETS.queryApiKey}&amp;code=e2eoauthcode123">回调链接</a>
<p>以上全部为测试用伪造值。</p>
`,
  );
}

export interface StartFixtureProxyOptions {
  /** `/slow` 路径的服务端延迟（毫秒），用于制造在途动作以验证 409 busy。 */
  readonly slowMs?: number;
}

/**
 * 启动固件代理。监听 `0.0.0.0` 的临时端口，返回端口与请求记录。
 */
export async function startFixtureProxy(opts: StartFixtureProxyOptions = {}): Promise<FixtureProxy> {
  const slowMs = Math.max(0, opts.slowMs ?? 2500);
  const requests: FixtureRequestRecord[] = [];
  const connectAttempts: string[] = [];
  const activeSockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "";
    let parsed: URL | null = null;
    try {
      // 代理请求为 absolute-form：`GET http://e2e.fixture.example/home HTTP/1.1`
      parsed = new URL(rawUrl, FIXTURE_ORIGIN);
    } catch {
      parsed = null;
    }
    const host = parsed?.hostname.toLowerCase() ?? "";
    const path = parsed?.pathname ?? rawUrl;
    const cookie = typeof req.headers["cookie"] === "string" ? req.headers["cookie"] : "";
    requests.push({ method: req.method ?? "", url: rawUrl, host, path, cookie, at: Date.now() });

    if (!parsed || host !== FIXTURE_HOST) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("fixture: host not allowed");
      return;
    }

    const sendHtml = (html: string, status = 200): void => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html, "utf8"),
        "cache-control": "no-store",
      });
      res.end(html);
    };

    switch (path) {
      case "/home":
        sendHtml(homePageHtml());
        return;
      case "/cookie-check":
        sendHtml(cookieCheckPageHtml(cookie));
        return;
      case "/newtab":
        sendHtml(newTabPageHtml());
        return;
      case "/long":
        sendHtml(longPageHtml());
        return;
      case "/big-page":
        sendHtml(bigPageHtml());
        return;
      case "/secret-page":
        sendHtml(secretPageHtml());
        return;
      case "/redirect-to-loopback":
        res.writeHead(302, { location: "http://127.0.0.1:9333/health", "content-length": 0 });
        res.end();
        return;
      case "/redirect-to-localhost":
        res.writeHead(302, { location: "http://localhost:9333/health", "content-length": 0 });
        res.end();
        return;
      case "/download":
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="e2e-download.txt"',
          "content-length": 20,
        });
        res.end("e2e-download-payload\n\n");
        return;
      case "/slow":
        // 刻意延迟响应：制造在途 navigate，验证并发 runId 得到 409 busy
        setTimeout(() => sendHtml(page("E2E Slow", "<h1>E2E 慢页面</h1>")), slowMs);
        return;
      default:
        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end(page("E2E 404", `<h1>404</h1><p>${escapeHtml(path)}</p>`));
        return;
    }
  });

  server.on("connect", (req, socket) => {
    connectAttempts.push(`${req.method ?? "CONNECT"} ${req.url ?? ""}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    connectAttempts,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of activeSockets) socket.destroy();
      });
    },
  };
}
