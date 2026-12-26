/**
 * test/magnet.test.ts — 磁力链接规范化、去重提取与可扩展可下载链接检测单测。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  base32ToHex,
  detectDownloadableLinks,
  extractMagnetLinks,
  normalizeMagnetUri,
} from "../src/external/magnet.ts";

const SAMPLE_HEX_UPPER = "0123456789ABCDEF0123456789ABCDEF01234567";
const SAMPLE_HEX_LOWER = SAMPLE_HEX_UPPER.toLowerCase();
// RFC 4648 base32 encoding of bytes 0123456789abcdef0123456789abcdef01234567
// Verified: AERSAZ4JZXQ52AJSRFZ4JZXQ52AJSRFZ => let's compute exact in test helper or assert round-trip.
function hexToBase32(hex: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (let i = 0; i < hex.length; i += 2) {
    bits += Number.parseInt(hex.slice(i, i + 2), 16).toString(2).padStart(8, "0");
  }
  let out = "";
  for (let i = 0; i < bits.length; i += 5) {
    out += alphabet[Number.parseInt(bits.slice(i, i + 5), 2)];
  }
  return out;
}

const SAMPLE_BASE32 = hexToBase32(SAMPLE_HEX_LOWER);
const SAMPLE_BTMH = "1220" + "a".repeat(64);
const SECOND_HEX = "deadbeef".repeat(5);

describe("base32ToHex", () => {
  it("converts valid 32-char RFC 4648 base32 to 40-char lowercase hex", () => {
    assert.equal(base32ToHex(SAMPLE_BASE32), SAMPLE_HEX_LOWER);
    assert.equal(base32ToHex(SAMPLE_BASE32.toLowerCase()), SAMPLE_HEX_LOWER);
  });

  it("rejects wrong length or invalid alphabet characters", () => {
    assert.equal(base32ToHex("ABCDEF"), null);
    assert.equal(base32ToHex(SAMPLE_BASE32.slice(0, 31) + "0"), null);
    assert.equal(base32ToHex(SAMPLE_BASE32.slice(0, 31) + "1"), null);
    assert.equal(base32ToHex(SAMPLE_BASE32.slice(0, 31) + "8"), null);
    assert.equal(base32ToHex(SAMPLE_BASE32.slice(0, 31) + "="), null);
    assert.equal(base32ToHex(SAMPLE_BASE32 + "A"), null);
  });
});

describe("normalizeMagnetUri", () => {
  it("normalizes 40-char hex v1 magnet with literal colons in xt", () => {
    const raw = `MAGNET:?xt=urn:btih:${SAMPLE_HEX_UPPER}&dn=Hello%20World%0A%00Test&tr=udp%3A%2F%2Ftracker.example%3A6969%2Fannounce&tr=https%3A%2F%2Ftr.example.com%2Fann&tr=http%3A%2F%2Ftr2.example.com%2Fann&tr=ws%3A%2F%2Fws.example.com&tr=wss%3A%2F%2Fwss.example.com&tr=file%3A%2F%2F%2Fetc%2Fpasswd&tr=javascript%3Aalert(1)&tr=udp%3A%2F%2Ftracker.example%3A6969%2Fannounce`;
    const m = normalizeMagnetUri(raw);
    assert.ok(m);
    assert.equal(m.version, "v1");
    assert.equal(m.infoHash, SAMPLE_HEX_LOWER);
    assert.ok(m.uri.startsWith(`magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}`), `unexpected uri: ${m.uri}`);
    assert.ok(!m.uri.includes("urn%3Abtih"), "must not percent-encode xt colons");
    assert.equal(m.displayName, "Hello World Test");
    assert.equal(m.trackers.length, 5);
    assert.ok(m.trackers.includes("udp://tracker.example:6969/announce"));
    assert.ok(m.trackers.includes("https://tr.example.com/ann"));
    assert.ok(m.trackers.includes("http://tr2.example.com/ann"));
    assert.ok(m.trackers.includes("ws://ws.example.com"));
    assert.ok(m.trackers.includes("wss://wss.example.com"));
  });

  it("blocks SSRF loopback, private IP, single-label, and internal tracker hostnames", () => {
    const raw = [
      `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}`,
      "tr=" + encodeURIComponent("http://127.0.0.1:6800/announce"),
      "tr=" + encodeURIComponent("http://host.docker.internal:7897/announce"),
      "tr=" + encodeURIComponent("http://aria2:6800/announce"),
      "tr=" + encodeURIComponent("http://192.168.1.1/a"),
      "tr=" + encodeURIComponent("http://10.0.0.1/a"),
      "tr=" + encodeURIComponent("http://172.16.0.1/a"),
      "tr=" + encodeURIComponent("http://169.254.169.254/latest/meta-data"),
      "tr=" + encodeURIComponent("http://[::1]/a"),
      "tr=" + encodeURIComponent("http://[::ffff:127.0.0.1]/a"),
      "tr=" + encodeURIComponent("udp://tracker.opentrackr.org:1337/announce"),
    ].join("&");
    const m = normalizeMagnetUri(raw);
    assert.ok(m);
    assert.deepEqual(m.trackers, ["udp://tracker.opentrackr.org:1337/announce"]);
  });

  it("normalizes 32-char base32 v1 magnet to canonical 40-hex", () => {
    const m = normalizeMagnetUri(`magnet:?xt=urn:btih:${SAMPLE_BASE32}&dn=Base32Sample`);
    assert.ok(m);
    assert.equal(m.infoHash, SAMPLE_HEX_LOWER);
    assert.equal(m.uri, `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}&dn=Base32Sample`);
  });

  it("extracts v1 btih from hybrid v1+v2 magnet links", () => {
    const raw = `magnet:?xt=urn:btmh:${SAMPLE_BTMH}&xt=urn:btih:${SAMPLE_HEX_UPPER}&dn=Hybrid`;
    const m = normalizeMagnetUri(raw);
    assert.ok(m);
    assert.equal(m.infoHash, SAMPLE_HEX_LOWER);
    assert.ok(m.uri.startsWith(`magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}`));
    assert.equal(m.displayName, "Hybrid");
  });

  it("caps trackers at 30 entries and displayName at 200 code points", () => {
    const trs = Array.from({ length: 40 }, (_, i) => `tr=https%3A%2F%2Ft${i}.example.com%2Fann`).join("&");
    const longDn = "鱼".repeat(250);
    const m = normalizeMagnetUri(`magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}&dn=${encodeURIComponent(longDn)}&${trs}`);
    assert.ok(m);
    assert.equal(m.trackers.length, 30);
    assert.equal([...(m.displayName ?? "")].length, 200);
  });

  it("rejects pure v2 btmh, non-magnet schemes, malformed uris, whitespace, and oversized input", () => {
    const rejected = [
      `magnet:?xt=urn:btmh:${SAMPLE_BTMH}`,
      "http://127.0.0.1/",
      "https://example.com/a.torrent",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "magnet:?dn=foo",
      `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER} extra`,
      `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}\nfoo`,
      `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}&dn=${"a".repeat(4100)}`,
      "magnet:?xt=urn:btih:not-a-hash",
      "",
    ];
    for (const input of rejected) {
      assert.equal(normalizeMagnetUri(input), null, `should reject: ${input.slice(0, 60)}`);
    }
  });
});

describe("extractMagnetLinks", () => {
  it("extracts magnets from noisy text with punctuation, brackets, and zero-width chars", () => {
    const text = [
      `看这个（magnet:?xt=urn:btih:${SAMPLE_HEX_UPPER}\u200b）。`,
      `还有一个《magnet:?xt=urn:btih:${SECOND_HEX}&dn=Ep01》!`,
      `普通 git SHA: ${"abcdef12".repeat(5)} 不该误判`,
    ].join("\n");
    const links = extractMagnetLinks(text);
    assert.equal(links.length, 2);
    assert.equal(links[0].infoHash, SAMPLE_HEX_LOWER);
    assert.equal(links[1].infoHash, SECOND_HEX);
    assert.equal(links[1].displayName, "Ep01");
  });

  it("handles square brackets and immediate Chinese suffixes around bare magnets", () => {
    const text = `[magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}] 以及 magnet:?xt=urn:btih:${SECOND_HEX}，这是资源`;
    const links = extractMagnetLinks(text);
    assert.equal(links.length, 2);
    assert.equal(links[0].infoHash, SAMPLE_HEX_LOWER);
    assert.equal(links[1].infoHash, SECOND_HEX);
  });

  it("deduplicates hex and base32 forms of the same infoHash, keeping richer metadata", () => {
    const text = [
      `magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}`,
      `magnet:?xt=urn:btih:${SAMPLE_BASE32}&dn=RichTitle&tr=udp%3A%2F%2Ftr.example%3A6969%2Fannounce`,
    ].join(" ");
    const links = extractMagnetLinks(text);
    assert.equal(links.length, 1);
    assert.equal(links[0].infoHash, SAMPLE_HEX_LOWER);
    assert.equal(links[0].displayName, "RichTitle");
    assert.equal(links[0].trackers.length, 1);
  });
});

describe("detectDownloadableLinks", () => {
  it("marks v1 magnets and public direct files as supported, v2 / EH / video pages as unsupported with reasons", () => {
    const text = [
      `v1: magnet:?xt=urn:btih:${SAMPLE_HEX_LOWER}&dn=Show`,
      `v2: magnet:?xt=urn:btmh:${SAMPLE_BTMH}&dn=OnlyV2`,
      `eh: https://e-hentai.org/g/123456/abcdef0123/`,
      `direct: https://example.com/archive.zip`,
      `torrent: https://example.com/file.torrent`,
      `mp4: https://cdn.example.com/clip.mp4?token=1`,
      `video: https://www.bilibili.com/video/BV1xx411c7mD`,
      `ssrf: http://127.0.0.1:8080/admin`,
      `file: file:///etc/passwd`,
    ].join("\n");

    const detected = detectDownloadableLinks(text);
    const v1 = detected.find((d) => d.kind === "magnet");
    assert.ok(v1);
    assert.equal(v1.supported, true);
    assert.equal(v1.infoHash, SAMPLE_HEX_LOWER);
    assert.equal(v1.displayName, "Show");

    const v2 = detected.find((d) => d.kind === "magnet_v2");
    assert.ok(v2);
    assert.equal(v2.supported, false);
    assert.match(v2.unsupportedReason ?? "", /v2|aria2/i);

    const eh = detected.find((d) => d.kind === "eh_gallery");
    assert.ok(eh);
    assert.equal(eh.supported, false);

    const directFiles = detected.filter((d) => d.kind === "direct_file");
    assert.equal(directFiles.length, 3);
    assert.ok(directFiles.every((d) => d.supported && d.unsupportedReason === undefined));
    assert.equal(directFiles.find((d) => d.raw.includes("archive.zip"))?.displayName, "archive.zip");
    assert.equal(directFiles.find((d) => d.raw.includes("clip.mp4"))?.displayName, "clip.mp4");
    assert.equal(directFiles.find((d) => d.raw.includes("file.torrent"))?.normalized, "direct:https://example.com/file.torrent");

    const video = detected.find((d) => d.kind === "video_page");
    assert.ok(video);
    assert.equal(video.supported, false);

    // Pure non-downloadable SSRF URLs are not reported as download candidates
    assert.ok(!detected.some((d) => d.raw.includes("127.0.0.1")));
    assert.ok(!detected.some((d) => d.raw.includes("file://")));
  });

  it("marks direct files on private / credentialed hosts as unsupported with the SSRF reason", () => {
    const detected = detectDownloadableLinks([
      "http://192.168.1.10/share/a.zip",
      "https://user:pw@example.com/b.zip",
      "http://localhost/c.rar",
      "https://example.com/d.7z",
      "https://example.com/e.txt",
    ].join("\n"));
    const directFiles = detected.filter((d) => d.kind === "direct_file");
    assert.equal(directFiles.length, 4);
    const blocked = directFiles.filter((d) => !d.supported);
    assert.equal(blocked.length, 3);
    assert.ok(blocked.every((d) => d.unsupportedReason === "内网或非法地址，禁止下载"));
    assert.equal(directFiles.find((d) => d.raw.endsWith("d.7z"))?.supported, true);
  });

  it("caps detected links at 30 entries and excludes v2 from extractMagnetLinks", () => {
    const text = [
      `magnet:?xt=urn:btmh:${SAMPLE_BTMH}`,
      ...Array.from({ length: 35 }, (_, i) => `https://example.com/file-${i}.zip`),
    ].join("\n");
    assert.equal(extractMagnetLinks(text).length, 0);
    assert.equal(detectDownloadableLinks(text).length, 30);
  });
});
