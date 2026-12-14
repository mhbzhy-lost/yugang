import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserServer } from "../browser-server/server.mjs";
import { BrowserClientError, createHttpBrowserClient } from "../src/browser/client.ts";

interface MockApiResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

function makeFakePlaywright(
  onGet: (url: string, opts?: Record<string, unknown>) => Promise<MockApiResponse>,
) {
  const getCalls: Array<{ url: string; opts?: Record<string, unknown> }> = [];
  const fakePage = {
    url: () => "https://exhentai.org/",
    title: async () => "ExHentai",
    locator: () => ({ first: () => ({ ariaSnapshot: async () => "", waitFor: async () => {} }) }),
    waitForTimeout: async () => {},
    evaluate: async () => "",
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
  };
  const fakeContext = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    route: async () => {},
    unroute: async () => {},
    on: () => {},
    off: () => {},
    removeListener: () => {},
    close: async () => {},
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    request: {
      get: async (url: string, opts?: Record<string, unknown>) => {
        getCalls.push({ url, opts });
        const resp = await onGet(url, opts);
        const lowerHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(resp.headers)) {
          lowerHeaders[k.toLowerCase()] = v;
        }
        return {
          status: () => resp.status,
          url: () => resp.url,
          headers: () => lowerHeaders,
          body: async () => resp.body,
        };
      },
    },
  };
  return {
    getCalls,
    playwright: {
      chromium: {
        launchPersistentContext: async () => fakeContext,
      },
    },
  };
}

test("POST /eh/fetch + BrowserClient.ehFetch: HTML 白名单、原始二进制图片（>4MiB）、零 cookie 外泄", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-fetch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bigPng = Buffer.alloc(5 * 1024 * 1024, 0xab);
  bigPng[0] = 0x89;
  bigPng[1] = 0x50;
  bigPng[2] = 0x4e;
  bigPng[3] = 0x47;

  const { getCalls, playwright } = makeFakePlaywright(async (url) => {
    if (url === "https://exhentai.org/") {
      return {
        status: 200,
        url,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "igneous=SUPER_SECRET_COOKIE; Path=/",
        },
        body: Buffer.from("<html><title>ExHentai.org</title></html>", "utf8"),
      };
    }
    if (url === "https://abcd.hath.network:12345/h/xyz") {
      return {
        status: 200,
        url,
        headers: {
          "content-type": "image/png",
          "content-length": String(bigPng.byteLength),
        },
        body: bigPng,
      };
    }
    throw new Error(`unexpected url: ${url}`);
  });

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "secret-eh-tok-999",
    profilesRoot: join(dir, "profiles"),
    mediaRoot: join(dir, "media"),
    playwright,
  });
  t.after(() => srv.close());

  const client = createHttpBrowserClient({
    baseUrl: `http://127.0.0.1:${srv.port}`,
    token: "secret-eh-tok-999",
  });
  assert.equal(typeof client.ehFetch, "function");

  // 1) HTML mode: succeeds, zero set-cookie leaked
  const htmlRes = await client.ehFetch!({
    persona: "默认",
    url: "https://exhentai.org/",
    mode: "html",
  });
  assert.equal(htmlRes.ok, true);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.finalUrl, "https://exhentai.org/");
  assert.match(htmlRes.bodyText ?? "", /ExHentai\.org/);
  assert.equal(JSON.stringify(htmlRes).includes("SUPER_SECRET_COOKIE"), false);
  assert.equal(getCalls[0]?.opts?.["maxRedirects"], 0);

  // 2) Image mode (>4 MiB raw binary round-trip cleanly bypasses 4 MiB JSON text cap)
  const imgRes = await client.ehFetch!({
    persona: "默认",
    url: "https://abcd.hath.network:12345/h/xyz",
    mode: "image",
  });
  assert.equal(imgRes.ok, true);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.contentType, "image/png");
  assert.equal(imgRes.byteLength, bigPng.byteLength);
  assert.ok(imgRes.bodyBytes && imgRes.bodyBytes.equals(bigPng));
});

test("POST /eh/fetch: 域名白名单、中间跳重定向逃逸拦截、合法 EH 重定向放行、大小与类型守卫", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-sec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let bufferedOversized = false;
  const { getCalls, playwright } = makeFakePlaywright(async (url) => {
    if (url === "https://exhentai.org/evil-bounce") {
      return {
        status: 302,
        url,
        headers: { location: "https://evil.com/steal" },
        body: Buffer.alloc(0),
      };
    }
    if (url === "https://exhentai.org/good-bounce") {
      return {
        status: 302,
        url,
        headers: { location: "https://e-hentai.org/bounce_ok" },
        body: Buffer.alloc(0),
      };
    }
    if (url === "https://e-hentai.org/bounce_ok") {
      return {
        status: 200,
        url,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<p>ok</p>", "utf8"),
      };
    }
    if (url === "https://s.ehgt.org/t/not-img.jpg") {
      return {
        status: 200,
        url,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<html>error</html>", "utf8"),
      };
    }
    if (url === "https://s.ehgt.org/t/empty.jpg") {
      return {
        status: 200,
        url,
        headers: { "content-type": "image/jpeg", "content-length": "0" },
        body: Buffer.alloc(0),
      };
    }
    if (url === "https://s.ehgt.org/t/huge-header.jpg") {
      return {
        status: 200,
        url,
        headers: { "content-type": "image/jpeg", "content-length": String(20 * 1024 * 1024) },
        body: {
          // If server called body(), fail test!
          get byteLength() {
            bufferedOversized = true;
            return 20 * 1024 * 1024;
          },
        } as unknown as Buffer,
      };
    }
    throw new Error(`unexpected fetch to ${url}`);
  });

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "tok-sec",
    profilesRoot: join(dir, "profiles"),
    mediaRoot: join(dir, "media"),
    playwright,
  });
  t.after(() => srv.close());

  const post = (body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${srv.port}/eh/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok-sec" },
      body: JSON.stringify(body),
    });

  // Non-EH / private hosts rejected before reaching playwright
  for (const badUrl of ["https://example.com/", "https://127.0.0.1/", "https://evil.com/x.jpg"]) {
    const r = await post({ persona: "默认", url: badUrl, mode: badUrl.endsWith(".jpg") ? "image" : "html" });
    assert.equal(r.status, 400);
  }
  assert.equal(getCalls.length, 0);

  // Intermediate hop redirect escape: MUST stop at hop 1 without ever calling evil.com
  const rEscape = await post({ persona: "默认", url: "https://exhentai.org/evil-bounce", mode: "html" });
  assert.equal(rEscape.status, 400);
  const escapeBody = (await rEscape.json()) as { error?: string };
  assert.equal(escapeBody.error, "eh_redirect_host_not_allowed");
  assert.equal(getCalls.some((c) => c.url.includes("evil.com")), false);

  // Legitimate EH -> EH redirect succeeds
  const rGood = await post({ persona: "默认", url: "https://exhentai.org/good-bounce", mode: "html" });
  assert.equal(rGood.status, 200);
  const goodBody = (await rGood.json()) as { ok: boolean; finalUrl: string; bodyText: string };
  assert.equal(goodBody.ok, true);
  assert.equal(goodBody.finalUrl, "https://e-hentai.org/bounce_ok");
  assert.equal(goodBody.bodyText, "<p>ok</p>");

  // Non-image content-type rejected with 422
  const rHtmlImg = await post({ persona: "默认", url: "https://s.ehgt.org/t/not-img.jpg", mode: "image" });
  assert.equal(rHtmlImg.status, 422);

  // Empty image rejected with 422
  const rEmpty = await post({ persona: "默认", url: "https://s.ehgt.org/t/empty.jpg", mode: "image" });
  assert.equal(rEmpty.status, 422);

  // Oversized content-length rejected with 413 BEFORE buffering body
  const rHuge = await post({ persona: "默认", url: "https://s.ehgt.org/t/huge-header.jpg", mode: "image" });
  assert.equal(rHuge.status, 413);
  assert.equal(bufferedOversized, false, "超过 content-length 上限时不得先读取 body");
});

test("POST /eh/fetch: 与并发 /eh/fetch、/session/action 及 /profile/import-storage-state 互斥返回 409 busy 并在 finally 释放", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-busy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseFirst!: () => void;
  const gate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let started!: () => void;
  const firstStarted = new Promise<void>((r) => {
    started = r;
  });

  const { playwright } = makeFakePlaywright(async (url) => {
    started();
    await gate;
    return {
      status: 200,
      url,
      headers: { "content-type": "text/html" },
      body: Buffer.from("ok", "utf8"),
    };
  });

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "tok-busy",
    profilesRoot: join(dir, "profiles"),
    mediaRoot: join(dir, "media"),
    playwright,
  });
  t.after(() => srv.close());

  const client = createHttpBrowserClient({
    baseUrl: `http://127.0.0.1:${srv.port}`,
    token: "tok-busy",
  });

  const p1 = client.ehFetch!({ persona: "默认", url: "https://exhentai.org/", mode: "html" });
  try {
    await firstStarted;

    await assert.rejects(
      () => client.ehFetch!({ persona: "默认", url: "https://exhentai.org/", mode: "html" }),
      (err: unknown) => err instanceof BrowserClientError && err.kind === "busy",
    );

    const importRes = await fetch(`http://127.0.0.1:${srv.port}/profile/import-storage-state`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok-busy" },
      body: JSON.stringify({ shared: true, storageState: { cookies: [], origins: [] } }),
    });
    assert.equal(importRes.status, 409);
  } finally {
    releaseFirst();
  }
  const r1 = await p1;
  assert.equal(r1.ok, true);

  // Lock released cleanly after completion
  const r2 = await client.ehFetch!({ persona: "默认", url: "https://exhentai.org/", mode: "html" });
  assert.equal(r2.ok, true);
});

test("POST /eh/fetch: image 模式拒绝上游 HTTP 4xx/5xx 图片响应，且同人格抓取不关闭或重置在途浏览器页面", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-preserve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const closedPages: string[] = [];
  const gotoUrls: string[] = [];
  let pageCount = 0;
  const makePage = (label: string) => {
    let currentUrl = "about:blank";
    return {
      label,
      url: () => currentUrl,
      title: async () => `Page ${label}`,
      goto: async (u: string) => {
        gotoUrls.push(`${label}:${u}`);
        currentUrl = u;
        return { status: () => 200 };
      },
      close: async () => {
        closedPages.push(label);
      },
      isClosed: () => closedPages.includes(label),
      locator: () => ({ first: () => ({ ariaSnapshot: async () => "- heading \"hi\"", waitFor: async () => {} }) }),
      waitForTimeout: async () => {},
      evaluate: async () => "body text",
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
    };
  };

  const pages = [makePage("p0")];
  const fakeContext = {
    pages: () => pages.filter((p) => !p.isClosed()),
    newPage: async () => {
      pageCount += 1;
      const p = makePage(`p${pageCount}`);
      pages.push(p);
      return p;
    },
    route: async () => {},
    unroute: async () => {},
    on: () => {},
    off: () => {},
    removeListener: () => {},
    close: async () => {},
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    request: {
      get: async (url: string) => {
        if (url.includes("404-img")) {
          return {
            status: () => 404,
            url: () => url,
            headers: () => ({ "content-type": "image/png" }),
            body: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          };
        }
        return {
          status: () => 200,
          url: () => url,
          headers: () => ({ "content-type": "text/html" }),
          body: async () => Buffer.from("<html>ok</html>", "utf8"),
        };
      },
    },
  };

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "tok-preserve",
    profilesRoot: join(dir, "profiles"),
    mediaRoot: join(dir, "media"),
    playwright: {
      chromium: {
        launchPersistentContext: async () => fakeContext,
      },
    },
  });
  t.after(() => srv.close());

  const headers = { "content-type": "application/json", authorization: "Bearer tok-preserve" };

  // 1) Browser session step 1 navigates p0 to https://example.com/
  const step1 = await fetch(`http://127.0.0.1:${srv.port}/session/action`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      persona: "默认",
      runId: "run-keep-1",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    }),
  });
  assert.equal(step1.status, 200);
  const step1Body = (await step1.json()) as { ok: boolean; finalUrl: string };
  assert.equal(step1Body.ok, true);
  assert.equal(step1Body.finalUrl, "https://example.com/");

  // 2) Same-persona /eh/fetch MUST NOT close p0 or navigate it to about:blank
  const ehHtml = await fetch(`http://127.0.0.1:${srv.port}/eh/fetch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ persona: "默认", url: "https://exhentai.org/", mode: "html" }),
  });
  assert.equal(ehHtml.status, 200);
  assert.deepEqual(closedPages, [], "/eh/fetch 不得关闭已有浏览器会话标签页");
  assert.equal(gotoUrls.some((g) => g.includes("about:blank")), false, "/eh/fetch 不得把在途页重置到 about:blank");

  // 3) Same runId step 2 still observes https://example.com/ on the preserved page
  const step2 = await fetch(`http://127.0.0.1:${srv.port}/session/action`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      persona: "默认",
      runId: "run-keep-1",
      step: 2,
      action: "snapshot",
      params: {},
    }),
  });
  assert.equal(step2.status, 200);
  const step2Body = (await step2.json()) as { ok: boolean; finalUrl: string };
  assert.equal(step2Body.ok, true);
  assert.equal(step2Body.finalUrl, "https://example.com/");
  assert.deepEqual(closedPages, []);

  // 4) Image mode rejects upstream HTTP 404 even when content-type is image/png
  const r404 = await fetch(`http://127.0.0.1:${srv.port}/eh/fetch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ persona: "默认", url: "https://s.ehgt.org/t/404-img.png", mode: "image" }),
  });
  assert.equal(r404.status, 422);
  const r404Body = (await r404.json()) as { error?: string; status?: number };
  assert.equal(r404Body.error, "upstream_http_error");
  assert.equal(r404Body.status, 404);
});
