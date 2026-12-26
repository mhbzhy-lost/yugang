/**
 * test/direct-link.test.ts — HTTP/HTTPS 直链 SSRF 守卫、URL 规范化与 HEAD 探针校验单测（零外网）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DirectLinkError,
  isBlockedHostOrIp,
  normalizeDirectDownloadUrl,
  sanitizeDownloadFilename,
  verifyDirectDownloadUrl,
} from "../src/external/direct-link.ts";

const PUBLIC_IP = "93.184.216.34";

const publicLookup = async () => [{ address: PUBLIC_IP, family: 4 }];

describe("isBlockedHostOrIp", () => {
  it("blocks loopback / private / link-local / CGNAT / multicast / reserved IPv4", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1"]) {
      assert.equal(isBlockedHostOrIp(ip), true, ip);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.63.255.255", "100.128.0.1", PUBLIC_IP]) {
      assert.equal(isBlockedHostOrIp(ip), false, ip);
    }
  });

  it("blocks IPv6 loopback / ULA / link-local / multicast / IPv4-mapped and bracketed forms", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
      "::ffff:7f00:1", "2002:7f00:1::", "[::1]", "[fe80::1]", "64:ff9b::7f00:1"]) {
      assert.equal(isBlockedHostOrIp(ip), true, ip);
    }
    assert.equal(isBlockedHostOrIp("2606:2800:220:1:248:1893:25c8:1946"), false);
    assert.equal(isBlockedHostOrIp("[2606:2800::1]"), false);
  });

  it("blocks single-label hostnames, blocked suffixes and obfuscated numeric IP literals", () => {
    for (const h of ["localhost", "aria2", "fish", "cliproxyapi", "LOCALHOST", "db.local", "x.localhost", "svc.internal",
      "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.0.0.1", "", "   "]) {
      assert.equal(isBlockedHostOrIp(h), true, h);
    }
    for (const h of ["example.com", "cdn.example.com", "example.internal.io", "aria2.example.com"]) {
      assert.equal(isBlockedHostOrIp(h), false, h);
    }
  });
});

describe("normalizeDirectDownloadUrl", () => {
  it("accepts public http(s) URLs, strips fragment and suggests a safe filename", () => {
    const n = normalizeDirectDownloadUrl("https://cdn.example.com/a/b/My%20File.mkv?x=1#frag")!;
    assert.ok(n);
    assert.equal(n.url, "https://cdn.example.com/a/b/My%20File.mkv?x=1");
    assert.equal(n.hostname, "cdn.example.com");
    assert.equal(n.suggestedFilename, "My File.mkv");

    const bare = normalizeDirectDownloadUrl("http://example.com")!;
    assert.equal(bare.url, "http://example.com/");
    assert.equal(bare.suggestedFilename, undefined);
  });

  it("rejects non-http schemes, whitespace/control chars, credentials, overlong URLs and blocked hosts", () => {
    assert.equal(normalizeDirectDownloadUrl("ftp://example.com/a.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("file:///etc/passwd"), null);
    assert.equal(normalizeDirectDownloadUrl("https://example.com/a b.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("https://example.com/a\u0000.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("https://user:pw@example.com/a.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("https://user@example.com/a.zip"), null);
    assert.equal(normalizeDirectDownloadUrl(`https://example.com/${"a".repeat(2100)}.zip`), null);
    assert.equal(normalizeDirectDownloadUrl("http://127.0.0.1:8080/a.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("http://[::1]/a.zip"), null);
    assert.equal(normalizeDirectDownloadUrl("http://aria2:6800/a"), null);
    assert.equal(normalizeDirectDownloadUrl("http://2130706433/a"), null);
    assert.equal(normalizeDirectDownloadUrl("http://169.254.169.254/latest/meta-data"), null);
    assert.equal(normalizeDirectDownloadUrl("not a url"), null);
    assert.equal(normalizeDirectDownloadUrl(""), null);
    assert.equal(normalizeDirectDownloadUrl(42 as unknown as string), null);
  });

  it("drops unsafe suggested filenames", () => {
    assert.equal(normalizeDirectDownloadUrl("https://example.com/")!.suggestedFilename, undefined);
    assert.equal(normalizeDirectDownloadUrl("https://example.com/%2E%2E")!.suggestedFilename, undefined);
    assert.equal(normalizeDirectDownloadUrl("https://example.com/.hidden")!.suggestedFilename, undefined);
  });
});

describe("sanitizeDownloadFilename", () => {
  it("returns undefined for missing/empty, null for unsafe, trimmed single segment otherwise", () => {
    assert.equal(sanitizeDownloadFilename(undefined), undefined);
    assert.equal(sanitizeDownloadFilename(""), undefined);
    assert.equal(sanitizeDownloadFilename("  "), undefined);
    assert.equal(sanitizeDownloadFilename(123), null);
    assert.equal(sanitizeDownloadFilename("a/b.zip"), null);
    assert.equal(sanitizeDownloadFilename("a\\b.zip"), null);
    assert.equal(sanitizeDownloadFilename("a\u0000b"), null);
    assert.equal(sanitizeDownloadFilename("a\nb"), null);
    assert.equal(sanitizeDownloadFilename("."), null);
    assert.equal(sanitizeDownloadFilename(".."), null);
    assert.equal(sanitizeDownloadFilename(".bashrc"), null);
    assert.equal(sanitizeDownloadFilename("a".repeat(121)), null);
    assert.equal(sanitizeDownloadFilename("  Show.S01E01.mkv  "), "Show.S01E01.mkv");
    assert.equal(sanitizeDownloadFilename("a".repeat(120)), "a".repeat(120));
  });
});

describe("verifyDirectDownloadUrl", () => {
  const okHead = (headers: Record<string, string> = {}) => async () => new Response(null, { status: 200, headers });

  it("resolves DNS, validates every IP, follows redirects with re-validation and parses headers", async () => {
    const seen: string[] = [];
    const res = await verifyDirectDownloadUrl("https://example.com/redirect", {
      lookup: async (h: string) => {
        seen.push(`dns:${h}`);
        return h === "cdn.example.com" ? [{ address: PUBLIC_IP, family: 4 }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }] : publicLookup();
      },
      fetch: async (url, init) => {
        seen.push(`${(init as RequestInit).method} ${url}`);
        const u = String(url);
        if (u === "https://example.com/redirect") {
          return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/files/Ep01.mkv" } });
        }
        return new Response(null, {
          status: 200,
          headers: { "content-length": "1024", "content-type": "video/x-matroska", "content-disposition": `attachment; filename="Ep01.mkv"` },
        });
      },
    });
    assert.equal(res.url, "https://cdn.example.com/files/Ep01.mkv");
    assert.equal(res.hostname, "cdn.example.com");
    assert.equal(res.filename, "Ep01.mkv");
    assert.equal(res.contentLength, 1024);
    assert.equal(res.contentType, "video/x-matroska");
    assert.equal(res.headRejected, false);
    assert.ok(seen.includes("dns:example.com") && seen.includes("dns:cdn.example.com"));
    assert.equal(seen.filter((s) => s.startsWith("HEAD")).length, 2);
  });

  it("rejects invalid URLs before DNS and blocks hosts resolving to private IPs (ssrf_blocked)", async () => {
    let lookups = 0;
    await assert.rejects(
      verifyDirectDownloadUrl("http://127.0.0.1/a.zip", { lookup: async () => { lookups += 1; return publicLookup(); } }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "invalid_url",
    );
    assert.equal(lookups, 0);

    await assert.rejects(
      verifyDirectDownloadUrl("http://user:pw@example.com/a.zip", { lookup: async () => { lookups += 1; return publicLookup(); } }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "invalid_url",
    );
    assert.equal(lookups, 0);

    await assert.rejects(
      verifyDirectDownloadUrl("https://evil.example.com/a.zip", { lookup: async () => [{ address: "192.168.1.1", family: 4 }] }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "ssrf_blocked",
    );

    await assert.rejects(
      verifyDirectDownloadUrl("https://nodns.example.com/a.zip", { lookup: async () => { throw new Error("ENOTFOUND"); } }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "dns_failed",
    );
  });

  it("re-validates every redirect hop and blocks redirects into private networks", async () => {
    let fetches = 0;
    await assert.rejects(
      verifyDirectDownloadUrl("https://example.com/a.zip", {
        lookup: async (h: string) => (h === "internal.example.com" ? [{ address: "10.0.0.1", family: 4 }] : publicLookup()),
        fetch: async () => {
          fetches += 1;
          return new Response(null, { status: 301, headers: { location: "https://internal.example.com/a.zip" } });
        },
      }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "ssrf_blocked",
    );
    assert.equal(fetches, 1);

    await assert.rejects(
      verifyDirectDownloadUrl("https://example.com/a.zip", {
        lookup: publicLookup,
        fetch: async () => new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }),
      }),
      (err: unknown) => err instanceof DirectLinkError && /重定向/.test(err.message),
    );
  });

  it("falls back to a 1-byte range GET when HEAD is 405/501 and keeps validated finalUrl when HEAD is rejected", async () => {
    const methods: string[] = [];
    const res = await verifyDirectDownloadUrl("https://example.com/a.zip", {
      lookup: publicLookup,
      fetch: async (_url, init) => {
        const method = (init as RequestInit).method ?? "GET";
        methods.push(method);
        if (method === "HEAD") return new Response(null, { status: 405 });
        assert.deepEqual((init as RequestInit).headers, { range: "bytes=0-0" });
        return new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/2048", "content-length": "1" } });
      },
    });
    assert.equal(res.url, "https://example.com/a.zip");
    assert.equal(res.contentLength, 2048);
    assert.equal(res.headRejected, false);
    assert.deepEqual(methods, ["HEAD", "GET"]);

    const rejected = await verifyDirectDownloadUrl("https://example.com/b.zip", {
      lookup: publicLookup,
      fetch: async () => { throw new TypeError("fetch failed"); },
    });
    assert.equal(rejected.url, "https://example.com/b.zip");
    assert.equal(rejected.headRejected, true);

    const forbidden = await verifyDirectDownloadUrl("https://example.com/c.zip", {
      lookup: publicLookup,
      fetch: async () => new Response(null, { status: 403 }),
    });
    assert.equal(forbidden.url, "https://example.com/c.zip");
    assert.equal(forbidden.headRejected, true);
  });

  it("never keeps finalUrl when SSRF/DNS fails, even if fetch also fails, and honours abort", async () => {
    await assert.rejects(
      verifyDirectDownloadUrl("https://example.com/a.zip", {
        lookup: async () => [{ address: "::1", family: 6 }],
        fetch: async () => { throw new TypeError("fetch failed"); },
      }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "ssrf_blocked",
    );
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      verifyDirectDownloadUrl("https://example.com/a.zip", {
        lookup: publicLookup,
        signal: ac.signal,
        fetch: async () => { throw new TypeError("aborted"); },
      }),
      (err: unknown) => err instanceof DirectLinkError && err.code === "aborted",
    );
  });
});
