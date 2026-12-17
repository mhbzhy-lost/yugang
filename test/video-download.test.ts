/**
 * QQ 媒体下载安全边界（Review Focus #2）：`downloadQqMediaBytes`（入站语音直链）与 `downloadQqVideo`（视频）
 * 共用同一套 QQ 域名白名单 + DNS 全量公网校验 + 连接固定到已验证地址（防 DNS 重绑定）+ 私网 / 环回 / 保留
 * IPv4 & IPv6 封禁 + 最多 3 跳每跳重验 + 流式字节封顶。测试注入 lookup / request，不依赖本机网络与真实
 * qq.com 解析。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import type { LookupAddress } from "node:dns";
import { downloadQqMediaBytes, downloadQqVideo, isAllowedQqVideoHost, type QqMediaDeps } from "../src/media/video-download.ts";

const PUBLIC_V4: LookupAddress[] = [{ address: "8.8.8.8", family: 4 }];

interface FakeHop {
  status: number;
  headers?: Record<string, string>;
  body?: Uint8Array;
}

interface FakeRequest {
  url: string;
  family: number;
  pinned: string;
  autoSelectFamily: boolean | undefined;
}

/** 注入 DNS 与 HTTP(S) 请求构造：每跳回给定状态 / 头 / 体，并记录连接固定到的地址。 */
function fakeDeps(hops: FakeHop[], resolve: (host: string) => LookupAddress[] = () => PUBLIC_V4) {
  const requests: FakeRequest[] = [];
  const lookedUp: string[] = [];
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
      requests.push({ url: url.href, family: options.family, pinned, autoSelectFamily: options.autoSelectFamily });
      queueMicrotask(() => {
        const res = Object.assign(Readable.from(hop.body ? [hop.body] : []), {
          statusCode: hop.status,
          headers: hop.headers ?? {},
        });
        callback(res as unknown as IncomingMessage);
      });
      return { on: () => undefined, end: () => undefined };
    },
  };
  return { deps, requests, lookedUp };
}

function familyOf(address: string): 4 | 6 {
  return address.includes(":") ? 6 : 4;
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
    await assert.rejects(downloadQqVideo("http://127.0.0.1/v.mp4", join(dir, "w.mp4"), 1024), /video_source_invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
