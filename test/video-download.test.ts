/**
 * QQ 媒体下载安全边界（Review Focus #2）：`downloadQqMediaBytes`（入站语音直链）与 `downloadQqVideo`（视频）
 * 共用同一套 QQ 域名白名单 + DNS 全量公网校验 + 连接固定到已验证地址（防 DNS 重绑定）+ 私网 / 环回 / 保留
 * IPv4 & IPv6 封禁 + 最多 3 跳每跳重验 + 流式字节封顶。测试注入 lookup / request，不依赖本机网络与真实
 * qq.com 解析。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import type { LookupAddress } from "node:dns";
import { ALLOWED_QQ_AVATAR_DOMAINS, downloadBiliAudioToFile, downloadQqAvatarBytes, downloadQqMediaBytes, downloadQqVideo, isAllowedBiliAudioHost, isAllowedBiliAudioUrl, isAllowedQqVideoHost, QQ_AVATAR_MAX_BYTES, type QqMediaDeps } from "../src/media/video-download.ts";

const PUBLIC_V4: LookupAddress[] = [{ address: "8.8.8.8", family: 4 }];

interface FakeHop {
  status: number;
  headers?: Record<string, string>;
  body?: Uint8Array | Readable;
}

interface FakeRequest {
  url: string;
  family: number;
  pinned: string;
  autoSelectFamily: boolean | undefined;
  headers: Record<string, string> | undefined;
}

/** 注入 DNS 与 HTTP(S) 请求构造：每跳回给定状态 / 头 / 体，并记录连接固定到的地址与请求头；responses 留住每跳的响应流供断言 destroy。 */
function fakeDeps(hops: FakeHop[], resolve: (host: string) => LookupAddress[] = () => PUBLIC_V4) {
  const requests: FakeRequest[] = [];
  const lookedUp: string[] = [];
  const responses: IncomingMessage[] = [];
  const deps: QqMediaDeps = {
    lookup: ((host: string) => {
      lookedUp.push(host);
      return Promise.resolve(resolve(host));
    }) as unknown as QqMediaDeps["lookup"],
    request: (url, options, callback) => {
      const hop = hops[requests.length] ?? { status: 404 };
      let pinned = "";
      options.lookup?.(url.hostname, {}, (error, address) => {
        if (!error && typeof address === "string") pinned = address;
      });
      const headers = (options.headers as Record<string, string> | undefined) ?? undefined;
      requests.push({ url: url.href, family: options.family, pinned, autoSelectFamily: options.autoSelectFamily, headers });
      queueMicrotask(() => {
        const stream = hop.body instanceof Readable ? hop.body : Readable.from(hop.body ? [hop.body] : []);
        const res = Object.assign(stream, {
          statusCode: hop.status,
          headers: hop.headers ?? {},
        });
        responses.push(res as unknown as IncomingMessage);
        callback(res as unknown as IncomingMessage);
      });
      return { on: () => undefined, end: () => undefined };
    },
  };
  return { deps, requests, lookedUp, responses };
}

function familyOf(address: string): 4 | 6 {
  return address.includes(":") ? 6 : 4;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 在给定时间内收敛（无论成功失败）算 settled，否则 timeout：用来证明「取消后立即收口」而不是挂死。 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<"settled" | "timeout"> {
  return Promise.race([promise.then(() => "settled" as const, () => "settled" as const), sleep(ms).then(() => "timeout" as const)]);
}

test("isAllowedQqVideoHost 只认 qq.com / qq.com.cn / qpic.cn / gtimg.com 及其子域", () => {
  for (const host of ["qq.com", "multimedia.nt.qq.com.cn", "gchat.qpic.cn", "gtimg.com", "a.b.gtimg.com"]) {
    assert.equal(isAllowedQqVideoHost(host), true, host);
  }
  for (const host of ["evil.example.com", "notqq.com", "qq.com.evil.com", "qqcompany.com", "127.0.0.1", "cliproxyapi", ""]) {
    assert.equal(isAllowedQqVideoHost(host), false, host);
  }
});

test("downloadQqMediaBytes 拒绝非 QQ 域名、IP 直连、非默认端口、带凭据与本机协议：零 DNS、零请求", async () => {
  for (const raw of [
    "http://127.0.0.1/a.wav",
    "http://10.0.0.1/a.wav",
    "http://cliproxyapi:8317/v1",
    "https://evil.example.com/a.wav",
    "file:///etc/passwd",
    "https://multimedia.nt.qq.com.cn:8443/a.wav",
    "https://user:pw@multimedia.nt.qq.com.cn/a.wav",
    "ftp://qq.com/a.wav",
    "not a url",
  ]) {
    const { deps, requests, lookedUp } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
    await assert.rejects(downloadQqMediaBytes(raw, 1024, undefined, deps), /video_source_invalid/, raw);
    assert.equal(lookedUp.length, 0, `${raw} 不应解析 DNS`);
    assert.equal(requests.length, 0, `${raw} 不应发请求`);
  }
});

test("白名单域名解析到私网 / 环回 / 保留地址（含 ::ffff: 映射与 IPv6）一律拒绝，零请求", async () => {
  for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::ffff:10.0.0.5", "fd00::1", "::1", "100.64.0.1", "0.0.0.0", "224.0.0.1"]) {
    const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }], () => [{ address, family: familyOf(address) }]);
    await assert.rejects(downloadQqMediaBytes("https://multimedia.nt.qq.com.cn/a.wav", 1024, undefined, deps), /video_source_invalid/, address);
    assert.equal(requests.length, 0, address);
  }
  // DNS 返回多条时任一地址私网即拒（全量校验，不只看第一个）
  const mixed = fakeDeps([{ status: 200 }], () => [{ address: "8.8.8.8", family: 4 }, { address: "192.168.1.1", family: 4 }]);
  await assert.rejects(downloadQqMediaBytes("https://multimedia.nt.qq.com.cn/a.wav", 1024, undefined, mixed.deps), /video_source_invalid/);
  assert.equal(mixed.requests.length, 0);
  // 解析结果为空同样拒绝
  const empty = fakeDeps([{ status: 200 }], () => []);
  await assert.rejects(downloadQqMediaBytes("https://multimedia.nt.qq.com.cn/a.wav", 1024, undefined, empty.deps), /video_source_invalid/);
  assert.equal(empty.requests.length, 0);
});

test("合法直链：连接固定到已验证公网地址（autoSelectFamily=false，IPv4 优先），返回原始字节", async () => {
  const body = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);
  const { deps, requests } = fakeDeps([{ status: 200, headers: { "content-length": String(body.byteLength) }, body }], () => [
    { address: "2400:3200::1", family: 6 },
    { address: "8.8.8.8", family: 4 },
  ]);
  const bytes = await downloadQqMediaBytes("https://multimedia.nt.qq.com.cn/v.wav", 1024, undefined, deps);
  assert.deepEqual([...bytes], [...body]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, "https://multimedia.nt.qq.com.cn/v.wav");
  assert.equal(requests[0]!.family, 4, "多条记录优先 IPv4");
  assert.equal(requests[0]!.pinned, "8.8.8.8", "连接固定到已验证地址，防 DNS 重绑定");
  assert.equal(requests[0]!.autoSelectFamily, false);

  const v6 = fakeDeps([{ status: 200, body }], () => [{ address: "2400:3200::1", family: 6 }]);
  await downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, v6.deps);
  assert.equal(v6.requests[0]!.family, 6);
  assert.equal(v6.requests[0]!.pinned, "2400:3200::1");
});

test("重定向每跳重验：跳到非白名单 / 内网地址拒绝；跳到白名单重新解析并固定；超过 3 跳失败", async () => {
  const body = new Uint8Array([1]);
  const evil = fakeDeps([{ status: 302, headers: { location: "https://evil.example.com/x.wav" } }, { status: 200, body }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, evil.deps), /video_source_invalid/);
  assert.equal(evil.requests.length, 1, "跳到非白名单的下一跳不发请求");

  const internal = fakeDeps([{ status: 302, headers: { location: "http://127.0.0.1/x.wav" } }, { status: 200, body }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, internal.deps), /video_source_invalid/);
  assert.equal(internal.requests.length, 1);

  const ok = fakeDeps([{ status: 301, headers: { location: "https://qpic.cn/x.wav" } }, { status: 200, body }]);
  assert.deepEqual([...(await downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, ok.deps))], [1]);
  assert.deepEqual(ok.requests.map((r) => r.url), ["https://qq.com/v.wav", "https://qpic.cn/x.wav"]);
  assert.deepEqual(ok.lookedUp, ["qq.com", "qpic.cn"], "下一跳重新解析并固定");

  const loop = fakeDeps([
    { status: 302, headers: { location: "/1" } },
    { status: 302, headers: { location: "/2" } },
    { status: 302, headers: { location: "/3" } },
    { status: 302, headers: { location: "/4" } },
    { status: 200, body },
  ]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, loop.deps), /video_download_failed/);
  assert.equal(loop.requests.length, 4, "首跳 + 最多 3 跳");

  const noLocation = fakeDeps([{ status: 302, headers: {} }, { status: 200, body }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, noLocation.deps), /video_download_failed/);
});

test("字节封顶：声明 content-length 超限直接拒；无声明时流式累计超限中断；空响应 / 非 200 失败", async () => {
  const declared = fakeDeps([{ status: 200, headers: { "content-length": "2048" }, body: new Uint8Array([1]) }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, declared.deps), /video_too_large/);

  const streamed = fakeDeps([{ status: 200, body: new Uint8Array(4096).fill(1) }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, streamed.deps), /video_too_large/);

  const exact = fakeDeps([{ status: 200, body: new Uint8Array(1024).fill(1) }]);
  assert.equal((await downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, exact.deps)).byteLength, 1024, "恰好等于上限放行");

  const empty = fakeDeps([{ status: 200 }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, empty.deps), /video_download_failed/);

  const not200 = fakeDeps([{ status: 403 }]);
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, undefined, not200.deps), /video_download_failed/);
});

test("外部 AbortSignal 已取消时立刻中止，零请求", async () => {
  const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(downloadQqMediaBytes("https://qq.com/v.wav", 1024, controller.signal, deps), (error: Error) => error.name === "AbortError");
  assert.equal(requests.length, 0);
});

test("downloadQqVideo 行为不变：同一安全核心，落盘到目标文件且字节一致", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-vd-"));
  try {
    const body = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    const target = join(dir, "v.mp4");
    const { deps, requests } = fakeDeps([{ status: 200, body }]);
    await downloadQqVideo("https://qq.com/v.mp4", target, 1024, undefined, deps);
    assert.deepEqual([...readFileSync(target)], [...body]);
    assert.equal(requests[0]!.pinned, "8.8.8.8");
    assert.equal(requests[0]!.headers, undefined, "QQ 下载不附带任何请求头（行为不变）");
    await assert.rejects(downloadQqVideo("http://127.0.0.1/v.mp4", join(dir, "w.mp4"), 1024), /video_source_invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// B 站 DASH 音轨下载（video-audio 消费）：与 QQ 下载共用同一套 DNS 固定安全内核
// ─────────────────────────────────────────────────────────────────────────────

const BILI = "https://upos-sz-mirrorcos.bilivideo.com/a.m4s?deadline=1&og=audio";

test("isAllowedBiliAudioHost / isAllowedBiliAudioUrl：只认 B 站媒体域名及其子域，拒收裸 IP / 伪装后缀 / 非 https / 非 443 / 带凭据", () => {
  for (const host of ["bilivideo.com", "upos-sz-mirrorcos.bilivideo.com", "cn-zj.bilivideo.cn", "cdn.bilivideo.net", "upos-hz-mirrorakam.akamaized.net", "i0.hdslb.com", "XYLIC-HK-HK-1-3.bilivideo.net"]) {
    assert.equal(isAllowedBiliAudioHost(host), true, host);
  }
  for (const host of ["evil-bilivideo.com", "127.0.0.1", "bilibili.com.evil.com", "example.com", "bilivideo.com.evil.com", "bilivideo", "hdslb.com.evil.net", "[::1]", "", "api.bilibili.com"]) {
    assert.equal(isAllowedBiliAudioHost(host), false, host);
  }
  for (const raw of ["https://upos-sz-mirrorcos.bilivideo.com/a.m4s", "https://i0.hdslb.com:443/a.m4s", "https://x.bilivideo.cn/a.m4s?og=audio&deadline=1"]) {
    assert.equal(isAllowedBiliAudioUrl(raw), true, raw);
  }
  for (const raw of [
    "http://upos-sz-mirrorcos.bilivideo.com/a.m4s",
    "https://upos-sz-mirrorcos.bilivideo.com:4480/a.m4s",
    "https://upos-sz-mirrorcos.bilivideo.com:8080/a.m4s",
    "https://user:pw@upos-sz-mirrorcos.bilivideo.com/a.m4s",
    "https://evil-bilivideo.com/a.m4s",
    "https://127.0.0.1/a.m4s",
    "https://bilibili.com.evil.com/a.m4s",
    "https://www.bilibili.com/a.m4s",
    "file:///etc/passwd",
    "not a url",
    "",
  ]) {
    assert.equal(isAllowedBiliAudioUrl(raw), false, raw);
  }
});

test("downloadBiliAudioToFile 拒绝 http / 非 443 端口 / 带凭据 / 非白名单域名与解析到私网 / 环回 / CGNAT / ::ffff: 的白名单域名：零请求", async () => {
  for (const raw of [
    "http://upos-sz-mirrorcos.bilivideo.com/a.m4s",
    "https://upos-sz-mirrorcos.bilivideo.com:4480/a.m4s",
    "https://upos-sz-mirrorcos.bilivideo.com:8080/a.m4s",
    "https://user:pw@upos-sz-mirrorcos.bilivideo.com/a.m4s",
    "https://evil-bilivideo.com/a.m4s",
    "https://127.0.0.1/a.m4s",
    "https://www.bilibili.com/a.m4s",
    "file:///etc/passwd",
    "not a url",
  ]) {
    const { deps, requests, lookedUp } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
    await assert.rejects(downloadBiliAudioToFile(raw, "/tmp/never.m4s", {}, undefined, deps), /video_source_invalid/, raw);
    assert.equal(lookedUp.length, 0, `${raw} 不应解析 DNS`);
    assert.equal(requests.length, 0, `${raw} 不应发请求`);
  }
  for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::ffff:10.0.0.5", "fd00::1", "::1", "100.64.0.1", "192.168.1.1"]) {
    const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }], () => [{ address, family: familyOf(address) }]);
    await assert.rejects(downloadBiliAudioToFile(BILI, "/tmp/never.m4s", {}, undefined, deps), /video_source_invalid/, address);
    assert.equal(requests.length, 0, address);
  }
  // DNS 多条记录任一私网即拒（全量校验）
  const mixed = fakeDeps([{ status: 200 }], () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]);
  await assert.rejects(downloadBiliAudioToFile(BILI, "/tmp/never.m4s", {}, undefined, mixed.deps), /video_source_invalid/);
  assert.equal(mixed.requests.length, 0);
});

test("downloadBiliAudioToFile 正常 200：落盘字节一致、固定到已验证公网地址（IPv4 优先）、只发安全固定头且不带 Cookie / Authorization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ba-"));
  try {
    const body = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 9, 9, 9]);
    const target = join(dir, "bili-audio-0.m4a");
    const { deps, requests } = fakeDeps([{ status: 200, headers: { "content-length": String(body.byteLength) }, body }], () => [
      { address: "2400:3200::1", family: 6 },
      { address: "1.2.3.4", family: 4 },
    ]);
    const result = await downloadBiliAudioToFile(BILI, target, {}, undefined, deps);
    assert.deepEqual(result, { statusCode: 200, bytesWritten: body.byteLength });
    assert.deepEqual([...readFileSync(target)], [...body]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, BILI);
    assert.equal(requests[0]!.family, 4, "多条记录优先 IPv4");
    assert.equal(requests[0]!.pinned, "1.2.3.4", "连接固定到已验证地址，防 DNS 重绑定");
    assert.equal(requests[0]!.autoSelectFamily, false);
    const headers = requests[0]!.headers ?? {};
    assert.match(headers["user-agent"] ?? "", /^Mozilla\/5\.0 /, "带浏览器 UA");
    assert.equal(headers["referer"], "https://www.bilibili.com/");
    assert.equal(headers["range"], undefined, "不传 rangeEnd 时不发 Range");
    for (const key of Object.keys(headers)) assert.ok(!/cookie|authorization/i.test(key), `不得携带 ${key}`);

    // mode 0o600 + 独占创建（wx）：同名文件已存在时直接 EEXIST 失败，不覆盖；
    // 认领目标文件失败时已拿到的响应流必须 destroy（审查修复 F-b139b437bad7：不能让 socket 滞留）
    const existing = fakeDeps([{ status: 200, body }]);
    await assert.rejects(downloadBiliAudioToFile(BILI, target, {}, undefined, existing.deps), /EEXIST/);
    assert.deepEqual([...readFileSync(target)], [...body], "已有文件不被覆盖");
    assert.equal(existing.responses.length, 1, "EEXIST 发生在响应流已到手之后");
    assert.equal(existing.responses[0]!.destroyed, true, "认领目标文件失败必须立刻 destroy 响应流");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadBiliAudioToFile 重定向 ≤3 跳且每跳重验（跳到非白名单 / 私网即拒，白名单重新解析并固定），每跳都带固定头", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ba-"));
  try {
    const body = new Uint8Array([1, 2, 3]);
    const evil = fakeDeps([{ status: 302, headers: { location: "https://evil.example.com/x.m4s" } }, { status: 200, body }]);
    await assert.rejects(downloadBiliAudioToFile(BILI, join(dir, "evil.m4a"), {}, undefined, evil.deps), /video_source_invalid/);
    assert.equal(evil.requests.length, 1, "跳到非白名单的下一跳不发请求");

    const internal = fakeDeps(
      [{ status: 302, headers: { location: "https://upos-sz-mirrorcos.bilivideo.com/x.m4s" } }, { status: 200, body }],
      (host) => (host === "upos-sz-mirrorcos.bilivideo.com" ? [{ address: "10.0.0.1", family: 4 }] : PUBLIC_V4),
    );
    await assert.rejects(downloadBiliAudioToFile("https://i0.hdslb.com/a.m4s", join(dir, "internal.m4a"), {}, undefined, internal.deps), /video_source_invalid/);
    assert.equal(internal.requests.length, 1, "跳转目标解析到私网：第二跳不发请求");

    const ok = fakeDeps([
      { status: 301, headers: { location: "https://upos-hz-mirrorakam.akamaized.net/x.m4s" } },
      { status: 200, body },
    ]);
    const target = join(dir, "ok.m4a");
    const result = await downloadBiliAudioToFile(BILI, target, { rangeEnd: 1023 }, undefined, ok.deps);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(ok.requests.map((r) => r.url), [BILI, "https://upos-hz-mirrorakam.akamaized.net/x.m4s"]);
    assert.deepEqual(ok.lookedUp, ["upos-sz-mirrorcos.bilivideo.com", "upos-hz-mirrorakam.akamaized.net"], "下一跳重新解析并固定");
    assert.deepEqual(
      ok.requests.map((r) => r.headers?.["range"]),
      ["bytes=0-1023", "bytes=0-1023"],
      "Range 头每跳照发",
    );

    const loop = fakeDeps([
      { status: 302, headers: { location: "/1" } },
      { status: 302, headers: { location: "/2" } },
      { status: 302, headers: { location: "/3" } },
      { status: 302, headers: { location: "/4" } },
      { status: 200, body },
    ]);
    await assert.rejects(downloadBiliAudioToFile(BILI, join(dir, "loop.m4a"), {}, undefined, loop.deps), /video_download_failed/);
    assert.equal(loop.requests.length, 4, "首跳 + 最多 3 跳");

    const noLocation = fakeDeps([{ status: 302, headers: {} }, { status: 200, body }]);
    await assert.rejects(downloadBiliAudioToFile(BILI, join(dir, "noloc.m4a"), {}, undefined, noLocation.deps), /video_download_failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 第二跳解析辅助：让「首跳公网、跳转后目标解析到私网」这一分支可被独立构造。 */
let internalLookedUp = (_host: string): boolean => true;

test("downloadBiliAudioToFile 的 Range：发 bytes=0-<rangeEnd>，认 206 与 200；416 抛 bili_audio_range_not_satisfiable；未请求 Range 时 206 视为失败", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ba-"));
  try {
    const partial = new Uint8Array(64).fill(7);
    // 206 前缀：落盘并回传 statusCode=206 供调用方判断前缀解码失败后回退整轨
    {
      const { deps, requests } = fakeDeps([{ status: 206, headers: { "content-length": "64", "content-range": "bytes 0-63/1000" }, body: partial }]);
      const target = join(dir, "206.m4a");
      const result = await downloadBiliAudioToFile(BILI, target, { rangeEnd: 63 }, undefined, deps);
      assert.deepEqual(result, { statusCode: 206, bytesWritten: 64 });
      assert.deepEqual([...readFileSync(target)], [...partial]);
      assert.equal(requests[0]!.headers?.["range"], "bytes=0-63");
    }
    // 服务端忽略 Range 回 200 整轨：在 maxBytes 内照常成功（statusCode=200）
    {
      const full = new Uint8Array(1000).fill(3);
      const { deps, requests } = fakeDeps([{ status: 200, headers: { "content-length": "1000" }, body: full }]);
      const target = join(dir, "200.m4a");
      const result = await downloadBiliAudioToFile(BILI, target, { rangeEnd: 63, maxBytes: 2048 }, undefined, deps);
      assert.deepEqual(result, { statusCode: 200, bytesWritten: 1000 });
      assert.deepEqual([...readFileSync(target)], [...full]);
      assert.equal(requests[0]!.headers?.["range"], "bytes=0-63", "请求照样带 Range");
    }
    // 200 整轨超 maxBytes：无论 Content-Length 预检还是流式累计，一律 video_too_large 且不留半截文件
    {
      const declared = fakeDeps([{ status: 200, headers: { "content-length": "4096" }, body: new Uint8Array([1]) }]);
      const t1 = join(dir, "declared.m4a");
      await assert.rejects(downloadBiliAudioToFile(BILI, t1, { rangeEnd: 63, maxBytes: 2048 }, undefined, declared.deps), /video_too_large/);
      assert.equal(existsSync(t1), false, "预检拒绝不落文件");
      const streamed = fakeDeps([{ status: 200, body: new Uint8Array(4096).fill(1) }]);
      const t2 = join(dir, "streamed.m4a");
      await assert.rejects(downloadBiliAudioToFile(BILI, t2, { rangeEnd: 63, maxBytes: 2048 }, undefined, streamed.deps), /video_too_large/);
      assert.equal(existsSync(t2), false, "流式超限后清理半截文件");
      const exact = fakeDeps([{ status: 200, body: new Uint8Array(2048).fill(1) }]);
      const t3 = join(dir, "exact.m4a");
      assert.equal((await downloadBiliAudioToFile(BILI, t3, { maxBytes: 2048 }, undefined, exact.deps)).bytesWritten, 2048, "恰好等于上限放行");
    }
    // 416：可区分错误码供调用方降级为无 Range 整轨重试
    {
      const { deps } = fakeDeps([{ status: 416, headers: { "content-range": "bytes */1000" } }]);
      const t = join(dir, "416.m4a");
      await assert.rejects(
        downloadBiliAudioToFile(BILI, t, { rangeEnd: 63 }, undefined, deps),
        (error: Error) => error.message === "bili_audio_range_not_satisfiable",
      );
      assert.equal(existsSync(t), false);
    }
    // 未请求 Range 却回 206 / 其它非 200：video_download_failed
    for (const status of [206, 403, 500]) {
      const { deps } = fakeDeps([{ status }]);
      const t = join(dir, `s${status}.m4a`);
      await assert.rejects(downloadBiliAudioToFile(BILI, t, {}, undefined, deps), /video_download_failed/, `status=${status}`);
      assert.equal(existsSync(t), false);
    }
    // 请求了 Range 但回 403 / 500：同样 video_download_failed（只有 416 是可区分码）
    {
      const { deps } = fakeDeps([{ status: 403 }]);
      await assert.rejects(downloadBiliAudioToFile(BILI, join(dir, "r403.m4a"), { rangeEnd: 63 }, undefined, deps), /video_download_failed/);
    }
    // 空响应：video_download_failed 且不留空文件
    {
      const { deps } = fakeDeps([{ status: 200 }]);
      const t = join(dir, "empty.m4a");
      await assert.rejects(downloadBiliAudioToFile(BILI, t, {}, undefined, deps), /video_download_failed/);
      assert.equal(existsSync(t), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadBiliAudioToFile 外部取消：已取消零请求；传输中取消原样抛 AbortError 且清理半截文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-ba-"));
  try {
    const pre = new AbortController();
    pre.abort();
    const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
    await assert.rejects(downloadBiliAudioToFile(BILI, join(dir, "pre.m4a"), {}, pre.signal, deps), (error: Error) => error.name === "AbortError");
    assert.equal(requests.length, 0);

    // 传输中取消：响应体只吐一块就挂住，取消后 pipeline 以 AbortError 收口
    let pushedOnce = false;
    const hanging = new Readable({
      read() {
        if (!pushedOnce) {
          pushedOnce = true;
          this.push(new Uint8Array(16));
        }
      },
    });
    const mid = fakeDeps([{ status: 200, body: hanging }]);
    const ctrl = new AbortController();
    const target = join(dir, "mid.m4a");
    const pending = downloadBiliAudioToFile(BILI, target, {}, ctrl.signal, mid.deps);
    setTimeout(() => ctrl.abort(new Error("caller_cancel")), 15);
    await assert.rejects(pending, (error: Error) => error.name === "AbortError");
    assert.equal(existsSync(target), false, "取消后清理半截文件");
    assert.equal(mid.requests.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DNS 解析挂起时外部取消立即生效（F-448c15fa7443）：三个入口均以 AbortError 收口、零 HTTP 请求、零目标文件，迟到的 lookup 失败不产生 unhandledRejection", { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-vd-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    /** 每次调用造一个永不 resolve 的 lookup；测试在 abort 后手动让它迟到 reject，验证被静默吞掉。 */
    const hangingDeps = (): { deps: QqMediaDeps; requests: () => number; rejectLate: (error: Error) => void } => {
      let requests = 0;
      let rejectLate: (error: Error) => void = () => undefined;
      const deps: QqMediaDeps = {
        lookup: (() => new Promise<LookupAddress[]>((_resolve, reject) => {
          rejectLate = reject;
        })) as unknown as QqMediaDeps["lookup"],
        request: (() => {
          requests += 1;
          throw new Error("DNS 挂起期间绝不应发请求");
        }) as unknown as QqMediaDeps["request"],
      };
      return { deps, requests: () => requests, rejectLate: (error) => rejectLate(error) };
    };
    const cases: { name: string; run: (signal: AbortSignal, deps: QqMediaDeps, file: string) => Promise<unknown>; writesFile: boolean }[] = [
      { name: "downloadQqMediaBytes", writesFile: false, run: (signal, deps) => downloadQqMediaBytes("https://multimedia.nt.qq.com.cn/v.wav", 1024, signal, deps) },
      { name: "downloadQqVideo", writesFile: true, run: (signal, deps, file) => downloadQqVideo("https://qq.com/v.mp4", file, 1024, signal, deps) },
      { name: "downloadBiliAudioToFile", writesFile: true, run: (signal, deps, file) => downloadBiliAudioToFile(BILI, file, { rangeEnd: 63 }, signal, deps) },
    ];
    for (const { name, run, writesFile } of cases) {
      const h = hangingDeps();
      const ctrl = new AbortController();
      const file = join(dir, `${name}.out`);
      const pending = run(ctrl.signal, h.deps, file);
      // 等 DNS 阶段真正进入（lookup 已被调用、尚未返回）再取消
      await sleep(15);
      assert.equal(h.requests(), 0, `${name}：DNS 挂起期间零请求`);
      ctrl.abort(new Error("caller_cancel"));
      assert.equal(await settlesWithin(pending, 2_000), "settled", `${name}：外部取消后应立即收口，而不是等 DNS 永久挂起`);
      await assert.rejects(pending, (error: Error) => error.name === "AbortError" && error.message === "caller_cancel", `${name}：应以 signal.reason 包装的 AbortError 拒绝`);
      assert.equal(h.requests(), 0, `${name}：取消后零 HTTP 请求`);
      if (writesFile) assert.equal(existsSync(file), false, `${name}：零目标文件创建`);
      // 迟到的 DNS 失败必须被静默吞掉，不得变成 unhandledRejection
      h.rejectLate(new Error("late ENOTFOUND"));
    }
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], "迟到的 lookup rejection 不得触发 unhandledRejection");
    assert.deepEqual(readdirSync(dir), [], "三个入口都不落任何文件");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ───────────── QQ 头像白名单下载（截图专用，Review Focus #2） ───────────── */

test("ALLOWED_QQ_AVATAR_DOMAINS 仅含 q1.qlogo.cn，且与 QQ 视频白名单互不混用", () => {
  assert.deepEqual([...ALLOWED_QQ_AVATAR_DOMAINS], ["q1.qlogo.cn"]);
  assert.equal(QQ_AVATAR_MAX_BYTES, 512 * 1024, "头像封顶 512 KiB");
  // 头像域名不在视频白名单内，视频域名也不在头像白名单内（两套策略隔离）
  assert.equal(isAllowedQqVideoHost("q1.qlogo.cn"), false);
});

test("downloadQqAvatarBytes 放行 https://q1.qlogo.cn 标准端口直链，连接固定到已验证公网地址并返回原始字节", async () => {
  const body = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const { deps, requests, lookedUp } = fakeDeps([{ status: 200, headers: { "content-length": String(body.byteLength) }, body }], () => [
    { address: "2400:3200::1", family: 6 },
    { address: "8.8.8.8", family: 4 },
  ]);
  const bytes = await downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=10001&s=100", undefined, { lookup: deps.lookup, request: deps.request });
  assert.deepEqual([...bytes], [...body]);
  assert.equal(lookedUp.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, "https://q1.qlogo.cn/g?b=qq&nk=10001&s=100");
  assert.equal(requests[0]!.pinned, "8.8.8.8", "IPv4 优先且连接固定到已验证地址");
  assert.equal(requests[0]!.family, 4);
  assert.equal(requests[0]!.autoSelectFamily, false, "禁 autoSelectFamily（防 DNS 重绑定）");
  assert.equal(requests[0]!.headers, undefined, "头像请求不带任何自定义头（零 Cookie / Authorization）");

  // 端口留空或显式 443 等价
  const explicit = fakeDeps([{ status: 200, body }], () => PUBLIC_V4);
  await downloadQqAvatarBytes("https://q1.qlogo.cn:443/g?b=qq&nk=10001", undefined, { lookup: explicit.deps.lookup, request: explicit.deps.request });
  assert.equal(explicit.requests.length, 1);
});

test("downloadQqAvatarBytes 拒绝 http、外域、qpic.cn、非 443 端口、带凭据、IP 直连与本机协议：零 DNS、零请求", async () => {
  for (const raw of [
    "http://q1.qlogo.cn/g?b=qq&nk=10001&s=100",
    "https://evil.example/a.jpg",
    "https://qpic.cn/head/abc.jpg",
    "https://q1.qlogo.cn.evil.example/g?b=qq&nk=1",
    "https://q1.qlogo.cn:8443/g?b=qq&nk=10001",
    "https://q1.qlogo.cn:80/g?b=qq&nk=10001",
    "https://user:pw@q1.qlogo.cn/g?b=qq&nk=10001",
    "https://8.8.8.8/g?b=qq&nk=10001",
    "file:///etc/passwd",
    "ftp://q1.qlogo.cn/a.jpg",
    "not a url",
    "",
  ]) {
    const { deps, requests, lookedUp } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
    await assert.rejects(downloadQqAvatarBytes(raw, undefined, { lookup: deps.lookup, request: deps.request }), /video_source_invalid/, raw);
    assert.equal(lookedUp.length, 0, `${raw} 不应解析 DNS`);
    assert.equal(requests.length, 0, `${raw} 不应发请求`);
  }
});

test("downloadQqAvatarBytes：白名单域名解析到私网 / 环回 / 保留地址一律拒绝，零请求（防 DNS 重绑定）", async () => {
  for (const address of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "::ffff:10.0.0.1", "fd00::1", "::1", "100.64.0.1", "0.0.0.0"]) {
    const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }], () => [{ address, family: familyOf(address) }]);
    await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=10001", undefined, { lookup: deps.lookup, request: deps.request }), /video_source_invalid/, address);
    assert.equal(requests.length, 0, address);
  }
  // 多条记录任一私网即拒
  const mixed = fakeDeps([{ status: 200 }], () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=10001", undefined, { lookup: mixed.deps.lookup, request: mixed.deps.request }), /video_source_invalid/);
  assert.equal(mixed.requests.length, 0);
});

test("downloadQqAvatarBytes：超过 512 KiB（Content-Length 预检与流式累计双重封顶）、空响应、非 200 一律失败", async () => {
  // Content-Length 预检
  const declared = fakeDeps([{ status: 200, headers: { "content-length": String(QQ_AVATAR_MAX_BYTES + 1) }, body: new Uint8Array([1]) }]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: declared.deps.lookup, request: declared.deps.request }), /video_too_large/);
  assert.equal(declared.responses.length, 1);
  assert.equal(declared.responses[0]!.destroyed, true, "预检拒绝后响应流必须 destroy");

  // 流式累计超限（无 Content-Length）
  const big = new Uint8Array(QQ_AVATAR_MAX_BYTES + 1);
  const streamed = fakeDeps([{ status: 200, body: big }]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: streamed.deps.lookup, request: streamed.deps.request }), /video_too_large/);

  // 恰好 512 KiB 放行
  const edge = new Uint8Array(QQ_AVATAR_MAX_BYTES);
  const okDeps = fakeDeps([{ status: 200, body: edge }]);
  const got = await downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: okDeps.deps.lookup, request: okDeps.deps.request });
  assert.equal(got.byteLength, QQ_AVATAR_MAX_BYTES);

  // 调用方可传更小的 maxBytes
  const small = fakeDeps([{ status: 200, body: new Uint8Array(2048) }]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", 1024, { lookup: small.deps.lookup, request: small.deps.request }), /video_too_large/);

  // 空响应
  const empty = fakeDeps([{ status: 200, body: new Uint8Array(0) }]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: empty.deps.lookup, request: empty.deps.request }), /video_download_failed/);

  // 非 200（404 / 5xx）
  for (const status of [301, 404, 500, 503]) {
    const bad = fakeDeps([{ status, headers: status === 301 ? { location: "https://q1.qlogo.cn/other" } : {}, body: new Uint8Array([1]) }]);
    // 301 会跟随一跳；第二跳给 404 → 最终 video_download_failed
    await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: bad.deps.lookup, request: bad.deps.request }), /video_download_failed/, String(status));
  }
});

test("downloadQqAvatarBytes：重定向每跳重验（跳到外域即拒，不泄漏请求）", async () => {
  const { deps, requests } = fakeDeps([
    { status: 302, headers: { location: "https://evil.example/steal.jpg" } },
  ]);
  await assert.rejects(downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { lookup: deps.lookup, request: deps.request }), /video_source_invalid/);
  assert.equal(requests.length, 1, "只有首跳发出请求；外域重定向在 DNS 前被拒");
});

test("downloadQqAvatarBytes：signal 已中止时立即以 abort 错误收口，不发请求", async () => {
  const { deps, requests } = fakeDeps([{ status: 200, body: new Uint8Array([1]) }]);
  const controller = new AbortController();
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(
    downloadQqAvatarBytes("https://q1.qlogo.cn/g?b=qq&nk=1", undefined, { signal: controller.signal, lookup: deps.lookup, request: deps.request }),
    /caller cancelled/,
  );
  assert.equal(requests.length, 0);
});
