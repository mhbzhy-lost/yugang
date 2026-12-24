import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  fetchBounded,
  fetchInbound,
  isAllowedReplayAssetUrl,
  resolveReplayLoopbackAssetOrigin,
} from "../src/qq/inbound-media.ts";

const REPLAY_ENV = { YUGANG_REPLAY: "1" };
const ORIGIN = "http://127.0.0.1:4400";

/** 起一个只听环回的图源：/assets/ok.png 正常；/assets/big.png 谎报/超限；/assets/redir 302。 */
function startAssetServer(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolveStart) => {
    const server = createServer((req, res) => {
      if (req.url === "/assets/big.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.alloc(64 * 1024, 1));
      } else if (req.url === "/assets/redir") {
        res.writeHead(302, { Location: "/assets/ok.png" });
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolveStart({ port, close: () => server.close() });
    });
  });
}

describe("resolveReplayLoopbackAssetOrigin（fail-closed）", () => {
  it("仅回放模式 + 显式端口的 ws://127.0.0.1 才返回 http origin", () => {
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400", REPLAY_ENV), "http://127.0.0.1:4400");
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400/onebot/v11", REPLAY_ENV), "http://127.0.0.1:4400");
  });

  it("非回放模式 / 容器内 / 非环回主机 / 非法端口 / 带凭据查询 一律 undefined", () => {
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400", {}), undefined, "生产零放宽");
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400", process.env), undefined, "缺省进程 env 不放宽");
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400", { ...REPLAY_ENV, YUGANG_CONTAINER: "1" }), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://localhost:4400", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:0", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:70000", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1", REPLAY_ENV), undefined, "无显式端口");
    assert.equal(resolveReplayLoopbackAssetOrigin("wss://127.0.0.1:4400", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://user:pw@127.0.0.1:4400", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("ws://127.0.0.1:4400?x=1", REPLAY_ENV), undefined);
    assert.equal(resolveReplayLoopbackAssetOrigin("not a url", REPLAY_ENV), undefined);
  });
});

describe("isAllowedReplayAssetUrl", () => {
  it("只放行 allowedOrigin 下的 /assets/<单段文件名>", () => {
    assert.equal(isAllowedReplayAssetUrl(`${ORIGIN}/assets/test.jpg`, ORIGIN), `${ORIGIN}/assets/test.jpg`);
    assert.equal(isAllowedReplayAssetUrl(`${ORIGIN}/assets/last-1.jpg`, ORIGIN), `${ORIGIN}/assets/last-1.jpg`);
    assert.equal(isAllowedReplayAssetUrl(`${ORIGIN}/assets/a%20b.png`, ORIGIN), `${ORIGIN}/assets/a%20b.png`);
  });

  it("拒绝异源 / 异协议 / 凭据 / 查询 / 片段 / 越权路径 / 控制字符", () => {
    for (const bad of [
      "http://127.0.0.1:4401/assets/test.jpg",
      "https://127.0.0.1:4400/assets/test.jpg",
      "http://localhost:4400/assets/test.jpg",
      "http://127.0.0.1:4400/other/test.jpg",
      "http://127.0.0.1:4400/assets/",
      "http://127.0.0.1:4400/assets/..",
      "http://127.0.0.1:4400/assets/.",
      "http://127.0.0.1:4400/assets/a%2Fb.png",
      "http://127.0.0.1:4400/assets/a%5Cb.png",
      "http://127.0.0.1:4400/assets/a%00b.png",
      "http://127.0.0.1:4400/assets/a%0ab.png",
      "http://127.0.0.1:4400/assets/%E0%A4%A",
      "http://127.0.0.1:4400/assets/test.jpg?x=1",
      "http://127.0.0.1:4400/assets/test.jpg#f",
      "http://u:p@127.0.0.1:4400/assets/test.jpg",
      "file:///assets/test.jpg",
      "http://127.0.0.1:4400/assets/test.jpg",
    ]) {
      const allowed = bad === "http://127.0.0.1:4400/assets/test.jpg";
      assert.equal(isAllowedReplayAssetUrl(bad, ORIGIN), allowed ? bad : null, bad);
    }
    assert.equal(isAllowedReplayAssetUrl(`${ORIGIN}/assets/test.jpg`, ""), null, "空 origin 恒拒");
  });
});

describe("fetchInbound / fetchBounded 的回放环回放宽", () => {
  it("生产路径：未传 replayAssetOrigin 时环回 127.0.0.1 一律 null（零放宽）", async () => {
    const srv = await startAssetServer();
    try {
      const url = `http://127.0.0.1:${srv.port}/assets/ok.png`;
      assert.equal(await fetchInbound(url, 1024, async () => [{ address: "127.0.0.1", family: 4 }]), null);
      assert.equal(await fetchBounded(url, 1024, async () => []), null);
    } finally {
      srv.close();
    }
  });

  it("回放路径：命中 /assets/<name> 跳过 IP/DNS 守卫，但仍保留超时、content-length 预检与流式上限、禁重定向", async () => {
    const srv = await startAssetServer();
    const origin = `http://127.0.0.1:${srv.port}`;
    const neverLookup = async () => {
      throw new Error("不应做 DNS 解析");
    };
    try {
      const ok = await fetchInbound(`${origin}/assets/ok.png`, 1024, neverLookup, { replayAssetOrigin: origin });
      assert.deepEqual(ok ? [...ok] : null, [0x89, 0x50, 0x4e, 0x47]);

      assert.equal(
        await fetchBounded(`${origin}/assets/big.png`, 1024, neverLookup, { replayAssetOrigin: origin }),
        null,
        "流式超限仍拒",
      );
      assert.equal(await fetchBounded(`${origin}/assets/redir`, 1024, neverLookup, { replayAssetOrigin: origin }), null, "3xx 仍失败");

      // 不在白名单形态内的 URL（越权路径 / 异源）不会因传了 origin 而放宽，回落公网守卫后照样拒
      assert.equal(await fetchBounded(`${origin}/other/ok.png`, 1024, neverLookup, { replayAssetOrigin: origin }), null);
      assert.equal(
        await fetchBounded(`http://127.0.0.1:${srv.port + 1}/assets/ok.png`, 1024, neverLookup, { replayAssetOrigin: origin }),
        null,
      );
    } finally {
      srv.close();
    }
  });
});
