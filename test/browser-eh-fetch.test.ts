/**
 * `src/tools/eh_browse/eh-http.ts` 契约：eh_browse 的宿主直连受控 HTTPS 闭环（计划 B Task 2）。
 *
 * 铁律：
 * - 只认 `https:`；主机走精确 + 子域白名单（HTML 仅 e-hentai/exhentai，图片另含 ehgt.org / hath.network）；
 * - 请求前 `dns.lookup({ all: true })` 预检，任一结果命中 isBlockedIp 即拒（仅上游代理模式豁免 Clash Fake-IP 198.18.0.0/15 与 Teredo 2001::/32）；
 * - 每一跳按当前跳 URL 重算 Cookie（会话 Cookie 保留、过期 Cookie 丢弃、exhentai 凭据绝不发往 hath.network）；
 * - 封顶：HTML 2MB / 图片 12MB，超限取消流并报错；
 * - 零触网：全部用 fetchImpl / lookupImpl 桩，断言被拒分支绝不调 fetchImpl。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  EH_HOST_RULES_HTML,
  EH_HOST_RULES_IMAGE,
  EH_HTML_MAX_BYTES,
  EH_IMAGE_MAX_BYTES,
  EhHttpFetchError,
  ehHttpFetch,
  isAllowedEhHost,
  readEhCookiesFromState,
} from "../src/tools/eh_browse/eh-http.ts";

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 记录每次调用的 fetchImpl 桩；handler 决定返回。 */
function recordingFetch(
  handler: (call: RecordedCall, index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: RecordedCall = {
      url,
      headers: Object.fromEntries(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).entries()),
      signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string; family: number }>> => [
  { address: "103.1.2.3", family: 4 },
];

function lookupReturning(addresses: string[]) {
  return async (): Promise<Array<{ address: string; family: number }>> =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
}

function htmlResponse(status: number, body: string, contentType = "text/html; charset=utf-8"): Response {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

function redirectResponse(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

function writeState(dir: string, cookies: unknown[]): string {
  const filePath = join(dir, "storage-state.json");
  writeFileSync(filePath, JSON.stringify({ cookies, origins: [] }), "utf8");
  return filePath;
}

const SESSION_COOKIE_STATE = [
  { name: "igneous", value: "IGNEOUS_SECRET", domain: ".exhentai.org", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
  { name: "ipb_member_id", value: "1001", domain: "exhentai.org", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
  { name: "sk", value: "PATH_SCOPED", domain: ".exhentai.org", path: "/s/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" },
  { name: "st", value: "PATH_ROOT", domain: ".exhentai.org", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" },
  { name: "expired", value: "OLD", domain: ".exhentai.org", path: "/", expires: 1, httpOnly: false, secure: true, sameSite: "Lax" },
  { name: "future", value: "FUT", domain: ".exhentai.org", path: "/", expires: Math.floor(Date.now() / 1000) + 3600, httpOnly: false, secure: true, sameSite: "Lax" },
  { name: "eh_cookie", value: "EH", domain: ".e-hentai.org", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" },
  { name: "hath_cookie", value: "HATH", domain: ".hath.network", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" },
];

/** 断言 promise 以指定 code 的 EhHttpFetchError 拒绝，且 fetchImpl 桩一次都没被调用（零触网）。 */
async function assertRejectedWithoutFetch(
  promise: Promise<unknown>,
  code: string,
  calls: RecordedCall[],
  note?: string,
): Promise<void> {
  const suffix = note ? `（${note}）` : "";
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof EhHttpFetchError, `应为 EhHttpFetchError${suffix}，实得 ${String(err)}`);
    assert.equal(err.code, code, `错误码不符${suffix}：${err.message}`);
    return true;
  });
  assert.equal(calls.length, 0, `被拒分支绝不能触网${suffix}`);
}

test("eh-http 白名单：HTML 仅 e-hentai/exhentai，图片另含 ehgt.org / hath.network（精确 + 子域，大小写不敏感）", () => {
  assert.deepEqual([...EH_HOST_RULES_HTML], ["e-hentai.org", "exhentai.org"]);
  assert.deepEqual([...EH_HOST_RULES_IMAGE], ["e-hentai.org", "exhentai.org", "ehgt.org", "hath.network"]);

  assert.equal(isAllowedEhHost("exhentai.org", "html"), true);
  assert.equal(isAllowedEhHost("e-hentai.org", "html"), true);
  assert.equal(isAllowedEhHost("EXHENTAI.ORG", "html"), true);
  assert.equal(isAllowedEhHost("forums.e-hentai.org", "html"), true, "子域放行");
  assert.equal(isAllowedEhHost("s.ehgt.org", "html"), false, "HTML 模式不放行图片 CDN");
  assert.equal(isAllowedEhHost("exhentai.org.evil.example", "html"), false, "后缀伪造拒绝");
  assert.equal(isAllowedEhHost("notexhentai.org", "html"), false, "无点边界拒绝");

  assert.equal(isAllowedEhHost("s.ehgt.org", "image"), true);
  assert.equal(isAllowedEhHost("ehgt.org", "image"), true, "精确匹配放行");
  assert.equal(isAllowedEhHost("ul.ehgt.org", "image"), true);
  assert.equal(isAllowedEhHost("abcd.hath.network", "image"), true);
  assert.equal(isAllowedEhHost("hath.network", "image"), true);
  assert.equal(isAllowedEhHost("hath.network.evil.example", "image"), false);
  assert.equal(isAllowedEhHost("example.com", "image"), false);
  assert.equal(isAllowedEhHost("", "image"), false);
});

test("eh-http 入口拒绝：非 https / 非白名单主机 / 带凭据 / 非法 URL 一律拒绝且不触网", async () => {
  const { fetchImpl, calls } = recordingFetch(() => htmlResponse(200, "<html></html>"));
  const base = { fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" };

  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "http://exhentai.org/", mode: "html" }), "blocked_scheme", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "ftp://exhentai.org/", mode: "html" }), "blocked_scheme", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "file:///etc/passwd", mode: "html" }), "blocked_scheme", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://user:pw@exhentai.org/", mode: "html" }), "blocked_credentials", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://exhentai.org:0/", mode: "html" }), "blocked_port", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://localhost/", mode: "html" }), "blocked_host", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "not a url", mode: "html" }), "invalid_url", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://example.com/", mode: "html" }), "host_not_allowed", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://example.com/", mode: "image" }), "host_not_allowed", calls);
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://s.ehgt.org/t/1.jpg", mode: "html" }), "host_not_allowed", calls);
  // 字面 IP 即使公网也不在白名单内（白名单只认域名）
  await assertRejectedWithoutFetch(ehHttpFetch({ ...base, url: "https://103.1.2.3/", mode: "html" }), "host_not_allowed", calls);
  assert.equal(calls.length, 0);
});

test("eh-http DNS 预检：任一解析结果命中内网/回环/链路本地即拒；仅代理模式豁免 Fake-IP 与 Teredo", async () => {
  // 直连模式：内网 / 回环 / 元数据 / ULA / Fake-IP / Teredo 全部拒绝
  for (const [addresses, label] of [
    [["127.0.0.1"], "回环"],
    [["172.18.0.5"], "私网"],
    [["103.1.2.3", "10.0.0.1"], "公网 + 私网混合"],
    [["169.254.169.254"], "云元数据"],
    [["::1"], "IPv6 回环"],
    [["fd00::1"], "ULA"],
    [["198.18.0.1"], "Clash Fake-IP（直连不豁免）"],
    [["2001::1"], "Teredo（直连不豁免）"],
    [["::ffff:127.0.0.1"], "IPv4-mapped 回环"],
    [["bad-address"], "无法解析的地址（fail closed）"],
  ] as const) {
    const { fetchImpl, calls } = recordingFetch(() => htmlResponse(200, "<html></html>"));
    await assertRejectedWithoutFetch(
      ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl, lookupImpl: lookupReturning([...addresses]), proxyUrl: "" }),
      "dns_blocked",
      calls,
      label,
    );
  }

  // 代理模式：Fake-IP / Teredo 是上游代理侧 DNS 噪声，放行；内网 / 回环依旧拒绝
  const proxy = "http://host.docker.internal:7897";
  const ok = recordingFetch(() => htmlResponse(200, "<html>ok</html>"));
  const res = await ehHttpFetch({
    url: "https://exhentai.org/",
    mode: "html",
    fetchImpl: ok.fetchImpl,
    lookupImpl: lookupReturning(["198.18.0.1", "2001::1"]),
    proxyUrl: proxy,
  });
  assert.equal(res.status, 200);
  assert.equal(res.html, "<html>ok</html>");
  assert.equal(ok.calls.length, 1);

  for (const addresses of [["198.18.0.1", "127.0.0.1"], ["172.18.0.5"], ["169.254.169.254"]]) {
    const { fetchImpl, calls } = recordingFetch(() => htmlResponse(200, "<html></html>"));
    await assertRejectedWithoutFetch(
      ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl, lookupImpl: lookupReturning(addresses), proxyUrl: proxy }),
      "dns_blocked",
      calls,
    );
  }

  // DNS 解析失败：报 network 类错误，同样不触网
  const failing = recordingFetch(() => htmlResponse(200, "<html></html>"));
  await assertRejectedWithoutFetch(
    ehHttpFetch({
      url: "https://exhentai.org/",
      mode: "html",
      fetchImpl: failing.fetchImpl,
      lookupImpl: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND exhentai.org"), { code: "ENOTFOUND" });
      },
      proxyUrl: "",
    }),
    "dns_lookup_failed",
    failing.calls,
  );
});

test("eh-http Cookie：逐跳按当前跳 URL 重算，会话 Cookie 保留、过期丢弃，exhentai 凭据绝不发往 hath.network", async (t) => {
  const dir = tempDir(t);
  const stateFilePath = writeState(dir, SESSION_COOKIE_STATE);

  const { fetchImpl, calls } = recordingFetch((call, index) => {
    if (index === 0) {
      assert.equal(call.url, "https://exhentai.org/s/abc123def2/4404649-3");
      return redirectResponse("https://abcd.hath.network:12345/h/deadbeef/001.jpg", 302);
    }
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  });

  const res = await ehHttpFetch({
    url: "https://exhentai.org/s/abc123def2/4404649-3",
    mode: "image",
    stateFilePath,
    fetchImpl,
    lookupImpl: PUBLIC_LOOKUP,
    proxyUrl: "",
  });

  assert.equal(res.status, 200);
  assert.equal(res.finalUrl, "https://abcd.hath.network:12345/h/deadbeef/001.jpg");
  assert.equal(res.contentType, "image/jpeg");
  assert.equal(res.bytes?.equals(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), true);
  assert.equal(calls.length, 2, "必须恰好两跳");

  // 第一跳：/s/ 路径上的 exhentai Cookie（path 更长的 sk 在前；过期 expired 不发；e-hentai / hath Cookie 不发）
  const first = calls[0]!.headers["cookie"] ?? "";
  assert.match(first, /(^|; )igneous=IGNEOUS_SECRET(; |$)/);
  assert.match(first, /(^| )ipb_member_id=1001(; |$)/);
  assert.match(first, /(^| )sk=PATH_SCOPED(; |$)/);
  assert.match(first, /(^| )st=PATH_ROOT(; |$)/);
  assert.match(first, /(^| )future=FUT(; |$)/);
  assert.doesNotMatch(first, /expired=/);
  assert.doesNotMatch(first, /eh_cookie=/);
  assert.doesNotMatch(first, /hath_cookie=/);
  assert.ok(first.indexOf("sk=PATH_SCOPED") < first.indexOf("st=PATH_ROOT"), "path 更长的 Cookie 必须排前");

  // 第二跳：hath.network 只带自己的 Cookie，exhentai 凭据一个都不能出现
  const second = calls[1]!.headers["cookie"] ?? "";
  assert.equal(second, "hath_cookie=HATH");
  assert.doesNotMatch(second, /igneous|ipb_member_id|PATH_SCOPED|PATH_ROOT|FUT/);

  // 通用请求头：浏览器化 UA（不用 node 默认 UA）、不带 Referer 泄露
  assert.ok(calls[0]!.headers["user-agent"] && !/^node/.test(calls[0]!.headers["user-agent"]));
  assert.equal(calls[0]!.headers["cookie"]?.includes("\n"), false);
  assert.equal(calls[1]!.headers["referer"], undefined);

  // 不带 stateFilePath：不发任何 Cookie
  const bare = recordingFetch(() => htmlResponse(200, "<html></html>"));
  await ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: bare.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" });
  assert.equal(bare.calls[0]!.headers["cookie"], undefined);
});

test("eh-http 跳转：仅跟随白名单 https、最多 5 跳；跳向内网 / 非 https / 非白名单一律拒绝且不再触网", async () => {
  // 相对 location 按当前 URL 解析
  const relative = recordingFetch((call, index) =>
    index === 0 ? redirectResponse("/g/1/abc/?p=1", 301) : htmlResponse(200, "<html>page2</html>"),
  );
  const rel = await ehHttpFetch({
    url: "https://exhentai.org/g/1/abc/",
    mode: "html",
    fetchImpl: relative.fetchImpl,
    lookupImpl: PUBLIC_LOOKUP,
    proxyUrl: "",
  });
  assert.equal(rel.finalUrl, "https://exhentai.org/g/1/abc/?p=1");
  assert.equal(rel.html, "<html>page2</html>");
  assert.equal(relative.calls.length, 2);

  // 303 / 307 / 308 同样跟随
  for (const status of [303, 307, 308]) {
    const hops = recordingFetch((_call, index) => (index === 0 ? redirectResponse("https://exhentai.org/x", status) : htmlResponse(200, "ok")));
    const r = await ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: hops.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" });
    assert.equal(r.finalUrl, "https://exhentai.org/x", `status ${status}`);
    assert.equal(hops.calls.length, 2);
  }

  // 跳向回环 / 非 https / 非白名单：拒绝，且第二跳不触网
  for (const [location, code] of [
    ["https://127.0.0.1/admin", "redirect_blocked"],
    ["http://exhentai.org/insecure", "redirect_blocked"],
    ["https://evil.example/", "redirect_blocked"],
    ["https://s.ehgt.org/t/x.jpg", "redirect_blocked"],
    ["https://user:pw@exhentai.org/", "redirect_blocked"],
  ] as const) {
    const { fetchImpl, calls } = recordingFetch(() => redirectResponse(location));
    await assertRejectedWithoutFetch(
      ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
      code,
      [],
    );
    assert.equal(calls.length, 1, `跳向 ${location} 被拒后不得发起第二跳`);
  }

  // 最多 5 跳：第 6 跳拒绝
  const loop = recordingFetch(() => redirectResponse("https://exhentai.org/loop"));
  await assert.rejects(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: loop.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "too_many_redirects",
  );
  assert.equal(loop.calls.length, 6, "首发 + 5 跳后必须停下");

  // 3xx 无 location：当最终响应原样返回（status 交上层判定）
  const noLocation = recordingFetch(() => new Response(null, { status: 302 }));
  const r302 = await ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: noLocation.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" });
  assert.equal(r302.status, 302);
  assert.equal(r302.html, "");
});

test("eh-http 封顶：HTML 2MB / 图片 12MB；声明超限立即取消流，流式累计超限同样取消并报错", async () => {
  assert.equal(EH_HTML_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(EH_IMAGE_MAX_BYTES, 12 * 1024 * 1024);

  // 1) content-length 声明超限：不读任何字节即取消
  let cancelled = 0;
  const declared = recordingFetch(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(64 * 1024));
          },
          cancel() {
            cancelled += 1;
          },
        }),
        { status: 200, headers: { "content-type": "text/html", "content-length": String(EH_HTML_MAX_BYTES + 1) } },
      ),
  );
  await assertRejectedWithoutFetch(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: declared.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
    "response_too_large",
    [],
  );
  assert.equal(declared.calls.length, 1, "首发请求是允许的");
  assert.equal(cancelled, 1, "声明超限必须取消响应体");

  // 2) 无 content-length 的流式累计超限：分块推送 256KB × 9（> 2MB），必须在中途取消而不是整包缓冲
  let pushed = 0;
  cancelled = 0;
  const chunk = new Uint8Array(256 * 1024);
  const streamed = recordingFetch(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pushed += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled += 1;
          },
        }),
        { status: 200, headers: { "content-type": "text/html" } },
      ),
  );
  await assertRejectedWithoutFetch(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: streamed.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
    "response_too_large",
    [],
  );
  assert.equal(cancelled, 1);
  assert.ok(pushed <= 10, `超限后不得继续拉取（实际拉了 ${pushed} 块）`);

  // 3) 图片上限 12MB：声明 12MB+1 拒绝；恰好 12MB 放行
  const bigImg = recordingFetch(() => new Response(new Uint8Array(8), { status: 200, headers: { "content-type": "image/png", "content-length": String(EH_IMAGE_MAX_BYTES + 1) } }));
  await assertRejectedWithoutFetch(
    ehHttpFetch({ url: "https://s.ehgt.org/t/big.png", mode: "image", fetchImpl: bigImg.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
    "response_too_large",
    [],
  );
  const maxImg = recordingFetch(() => new Response(new Uint8Array(8), { status: 200, headers: { "content-type": "image/png", "content-length": "8" } }));
  const okImg = await ehHttpFetch({ url: "https://s.ehgt.org/t/ok.png", mode: "image", fetchImpl: maxImg.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" });
  assert.equal(okImg.bytes?.byteLength, 8);

  // 4) HTML 恰好 2MB 放行（以 string 体返回）
  const exact = recordingFetch(() => htmlResponse(200, "x".repeat(EH_HTML_MAX_BYTES)));
  const okHtml = await ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: exact.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" });
  assert.equal(okHtml.html?.length, EH_HTML_MAX_BYTES);
});

test("eh-http 响应判定：图片非 2xx / 非 image/* / 空体一律拒绝；HTML 4xx 原样返回 status + html 交上层判风控", async () => {
  const base = { lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" };

  const notFound = recordingFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 404, headers: { "content-type": "image/jpeg" } }));
  await assert.rejects(
    ehHttpFetch({ ...base, url: "https://s.ehgt.org/t/missing.jpg", mode: "image", fetchImpl: notFound.fetchImpl }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "upstream_http_error" && err.status === 404,
  );

  const serverError = recordingFetch(() => new Response(new Uint8Array([1]), { status: 503, headers: { "content-type": "image/jpeg" } }));
  await assert.rejects(
    ehHttpFetch({ ...base, url: "https://s.ehgt.org/t/x.jpg", mode: "image", fetchImpl: serverError.fetchImpl }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "upstream_http_error" && err.status === 503,
  );

  const htmlAsImage = recordingFetch(() => htmlResponse(200, "<html>Just a moment...</html>"));
  await assert.rejects(
    ehHttpFetch({ ...base, url: "https://s.ehgt.org/t/x.jpg", mode: "image", fetchImpl: htmlAsImage.fetchImpl }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "non_image_response",
  );

  const octetStream = recordingFetch(() => new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "application/octet-stream" } }));
  await assert.rejects(
    ehHttpFetch({ ...base, url: "https://abcd.hath.network/h/x/1.jpg", mode: "image", fetchImpl: octetStream.fetchImpl }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "non_image_response",
  );

  const emptyImage = recordingFetch(() => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/jpeg" } }));
  await assert.rejects(
    ehHttpFetch({ ...base, url: "https://s.ehgt.org/t/empty.jpg", mode: "image", fetchImpl: emptyImage.fetchImpl }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "empty_image_response",
  );

  // HTML 模式：4xx / 5xx 不抛，原样返回 status 与正文
  const forbidden = recordingFetch(() => htmlResponse(403, "<html><title>Just a moment...</title></html>"));
  const r403 = await ehHttpFetch({ ...base, url: "https://exhentai.org/", mode: "html", fetchImpl: forbidden.fetchImpl });
  assert.equal(r403.status, 403);
  assert.equal(r403.contentType, "text/html");
  assert.equal(r403.html, "<html><title>Just a moment...</title></html>");
  assert.equal(r403.bytes, undefined);

  const unavailable = recordingFetch(() => htmlResponse(503, "busy"));
  const r503 = await ehHttpFetch({ ...base, url: "https://exhentai.org/", mode: "html", fetchImpl: unavailable.fetchImpl });
  assert.equal(r503.status, 503);
  assert.equal(r503.html, "busy");
});

test("eh-http 超时与取消：挂起的 fetchImpl 被超时 signal 打断并报 timeout；外部 signal 先行中止则不触网；网络错误包装为 network", async () => {
  // 真实响应 init.signal 的桩：ehHttpFetch 必须把合并后的超时 signal 传给 fetchImpl
  let sawSignal = false;
  const signalAware: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("ehHttpFetch 必须把合并后的 signal 传给 fetchImpl"));
        return;
      }
      sawSignal = true;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  await assert.rejects(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: signalAware, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "", timeoutMs: 30 }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "timeout",
  );
  assert.equal(sawSignal, true);

  // 外部 signal 已中止：直接 aborted，不触网
  const { fetchImpl, calls } = recordingFetch(() => htmlResponse(200, "ok"));
  const controller = new AbortController();
  controller.abort();
  await assertRejectedWithoutFetch(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "", signal: controller.signal }),
    "aborted",
    calls,
  );

  // 网络错误包装为 network
  const boom = recordingFetch(() => Promise.reject(new TypeError("fetch failed")));
  await assert.rejects(
    ehHttpFetch({ url: "https://exhentai.org/", mode: "html", fetchImpl: boom.fetchImpl, lookupImpl: PUBLIC_LOOKUP, proxyUrl: "" }),
    (err: unknown) => err instanceof EhHttpFetchError && err.code === "network",
  );
});

test("eh-http readEhCookiesFromState：无文件 / 坏 JSON / 空表返回空串；域、路径、过期按 RFC 6265 匹配", async (t) => {
  const dir = tempDir(t);
  const target = new URL("https://exhentai.org/g/1/abc/");

  assert.equal(readEhCookiesFromState(join(dir, "missing.json"), target), "");
  writeFileSync(join(dir, "bad.json"), "{not json", "utf8");
  assert.equal(readEhCookiesFromState(join(dir, "bad.json"), target), "");
  writeFileSync(join(dir, "empty.json"), JSON.stringify({ cookies: [] }), "utf8");
  assert.equal(readEhCookiesFromState(join(dir, "empty.json"), target), "");
  writeFileSync(join(dir, "nocoookies.json"), JSON.stringify({ origins: [] }), "utf8");
  assert.equal(readEhCookiesFromState(join(dir, "nocoookies.json"), target), "");

  const stateFilePath = writeState(dir, [
    ...SESSION_COOKIE_STATE,
    { name: "plain", value: "P", domain: "hath.network", path: "/", expires: -1 },
    { name: "evil", value: "E", domain: "hath.network.evil.example", path: "/", expires: -1 },
    { name: "malformed", value: 42, domain: ".exhentai.org", path: "/", expires: -1 },
    { name: "", value: "EMPTYNAME", domain: ".exhentai.org", path: "/", expires: -1 },
  ]);

  // exhentai /g/ 路径：sk（/s/）不发；st 与 future 同 path 按文件顺序；malformed 与空 name 丢弃
  const g = readEhCookiesFromState(stateFilePath, target);
  assert.equal(g, "igneous=IGNEOUS_SECRET; ipb_member_id=1001; st=PATH_ROOT; future=FUT");

  // exhentai /s/ 路径：sk 排最前
  const s = readEhCookiesFromState(stateFilePath, new URL("https://exhentai.org/s/abc/1-1"));
  assert.equal(s, "sk=PATH_SCOPED; igneous=IGNEOUS_SECRET; ipb_member_id=1001; st=PATH_ROOT; future=FUT");

  // hath.network 精确域：只带自己的（无前导点的 host-only `plain` 不匹配子域节点，精确主机才带），不带子域伪造域
  assert.equal(readEhCookiesFromState(stateFilePath, new URL("https://abcd.hath.network:12345/h/x/1.jpg")), "hath_cookie=HATH");
  assert.equal(readEhCookiesFromState(stateFilePath, new URL("https://hath.network/h/x/1.jpg")), "hath_cookie=HATH; plain=P");

  // e-hentai 与 exhentai 域互不串；无前导点的 host-only Cookie（ipb_member_id）不匹配子域
  assert.equal(readEhCookiesFromState(stateFilePath, new URL("https://e-hentai.org/")), "eh_cookie=EH");
  assert.equal(
    readEhCookiesFromState(stateFilePath, new URL("https://uploader.exhentai.org/")),
    "igneous=IGNEOUS_SECRET; st=PATH_ROOT; future=FUT",
  );
  assert.equal(readEhCookiesFromState(stateFilePath, new URL("https://evil.example/")), "", "非白名单主机即便有同域 Cookie 也不给");
  assert.equal(readEhCookiesFromState(stateFilePath, new URL("http://exhentai.org/")), "", "非 https 不给 Cookie");
});
