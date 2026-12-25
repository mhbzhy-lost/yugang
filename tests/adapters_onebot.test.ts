import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMediaGuard, extractPngMetadata } from "../src/adapters/file_media_guard.ts";
import { HttpModelClient, type HttpTransportRequest } from "../src/adapters/http_model_client.ts";
import { OneBotWsClient, type WebSocketLike } from "../src/adapters/onebot_ws.ts";
import { FileOutboxStore } from "../src/adapters/outbox_store.ts";
import { FileSessionStore } from "../src/adapters/session_store.ts";
import {
  ONEBOT_ACTION_TIMEOUT_MS,
  ONEBOT_CONNECT_TIMEOUT_MS,
  ONEBOT_HEARTBEAT_CHECK_MS,
  ONEBOT_HEARTBEAT_IDLE_MS,
  ONEBOT_PROBE_TIMEOUT_MS,
  computeReconnectDelayMs,
} from "../src/domain/onebot_protocol.ts";
import type { Clock, Logger, OutboxRecord, Random } from "../src/domain/ports.ts";

class FakeWebSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  emitOpen(): void {
    this.onopen?.({});
  }
  emitMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  emitClose(): void {
    this.onclose?.({});
  }
}

function makeClock(): Clock {
  return {
    nowMs: () => Date.now(),
    localHour: (ms) => new Date(ms).getHours(),
    formatLocal: (ms) => new Date(ms).toISOString(),
  };
}

function makeLogger(): Logger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    info: () => {},
    warn: (m) => warns.push(m),
    error: () => {},
  };
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function buildTestPng(chunks: Buffer[]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const iend = makePngChunk("IEND", Buffer.alloc(0));
  return Buffer.concat([sig, ...chunks, iend]);
}

describe("OneBotWsClient (OB-01..OB-03)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("OB-01: appends encoded access_token and never auto-reconnects on initial timeout", async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const sockets: FakeWebSocket[] = [];
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "a b&c",
      clock: makeClock(),
      random: { next: () => 0.5 },
      logger: makeLogger(),
      webSocketFactory: (u) => {
        urls.push(u);
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    const p = client.start();
    expect(urls).toEqual(["ws://127.0.0.1:3001?access_token=a%20b%26c"]);
    const expectation = expect(p).rejects.toThrow("OneBot WebSocket 握手超时");
    await vi.advanceTimersByTimeAsync(ONEBOT_CONNECT_TIMEOUT_MS);
    await expectation;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(client.isConnected()).toBe(false);
  });

  it("OB-01: reconnects with backoff + jitter after first successful connection", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const random: Random = { next: () => 0.5 };
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "abc",
      clock: makeClock(),
      random,
      logger: makeLogger(),
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    const p = client.start();
    sockets[0]?.emitOpen();
    await p;
    expect(client.isConnected()).toBe(true);

    // Drop connection -> attempt 0 backoff
    sockets[0]?.emitClose();
    const d0 = computeReconnectDelayMs(0, 0.5);
    await vi.advanceTimersByTimeAsync(d0 - 1);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    // Fail reconnect -> attempt 1 backoff
    sockets[1]?.emitClose();
    const d1 = computeReconnectDelayMs(1, 0.5);
    await vi.advanceTimersByTimeAsync(d1 - 1);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    // Succeed -> counter resets to 0
    sockets[2]?.emitOpen();
    sockets[2]?.emitClose();
    await vi.advanceTimersByTimeAsync(d0);
    expect(sockets).toHaveLength(4);
    client.stop();
  });

  it("OB-02: probes get_status after 90s silence and disconnects on 10s probe timeout", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock: makeClock(),
      random: { next: () => 0 },
      logger: makeLogger(),
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    const p = client.start();
    sockets[0]?.emitOpen();
    await p;

    await vi.advanceTimersByTimeAsync(ONEBOT_HEARTBEAT_IDLE_MS);
    expect(sockets[0]?.sent).toHaveLength(1);
    const probe = JSON.parse(sockets[0]?.sent[0] ?? "{}") as { action: string; echo: string };
    expect(probe.action).toBe("get_status");
    expect(probe.echo).toBe("yg1");

    await vi.advanceTimersByTimeAsync(ONEBOT_PROBE_TIMEOUT_MS);
    expect(client.isConnected()).toBe(false);
    expect(sockets[0]?.closed).toBe(true);

    // Should schedule reconnect
    await vi.advanceTimersByTimeAsync(computeReconnectDelayMs(0, 0));
    expect(sockets).toHaveLength(2);
    client.stop();
  });

  it("OB-02: any incoming frame resets idle heartbeat timer", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock: makeClock(),
      random: { next: () => 0 },
      logger: makeLogger(),
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    const p = client.start();
    sockets[0]?.emitOpen();
    await p;

    await vi.advanceTimersByTimeAsync(ONEBOT_HEARTBEAT_CHECK_MS * 2);
    sockets[0]?.emitMessage({ post_type: "meta_event", self_id: 123456 });
    expect(client.getSelfId()).toBe("123456");
    await vi.advanceTimersByTimeAsync(ONEBOT_HEARTBEAT_CHECK_MS * 2);
    expect(sockets[0]?.sent).toHaveLength(0);
    client.stop();
  });

  it("OB-03: handles retcode error, 20s timeout, and disconnect rejection", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock: makeClock(),
      random: { next: () => 0 },
      logger: makeLogger(),
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    const p = client.start();
    sockets[0]?.emitOpen();
    await p;

    // 1. retcode 1404
    const c1 = client.callAction("send_msg", { message: "hi" });
    sockets[0]?.emitMessage({ echo: "yg1", retcode: 1404 });
    await expect(c1).rejects.toThrow("OneBot 返回 1404");

    // 2. 20s timeout
    const c2 = client.callAction("send_group_msg", { message: "hi" });
    const c2Expect = expect(c2).rejects.toThrow("send_group_msg 超时");
    await vi.advanceTimersByTimeAsync(ONEBOT_ACTION_TIMEOUT_MS);
    await c2Expect;

    // 3. disconnect rejects inflight
    const c3 = client.callAction("get_group_list", {});
    sockets[0]?.emitClose();
    await expect(c3).rejects.toThrow("连接已断开");
    client.stop();
  });
});

describe("FileOutboxStore & FileSessionStore", () => {
  const dirs: string[] = [];
  async function tmpDir(): Promise<string> {
    const d = await mkdtemp(path.join(os.tmpdir(), "yugang-adapters-"));
    dirs.push(d);
    return d;
  }

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("persists outbox pending/inflight state across restarts and deduplicates sent keys", async () => {
    const dir = await tmpDir();
    const rec: OutboxRecord = {
      id: "r1",
      sessionKey: "qq:group:100",
      idempotencyKey: "qq:group:100:tc1",
      payload: { text: "hello" },
      status: "pending",
      attempts: 0,
      createdAtMs: 1000,
    };
    const store1 = new FileOutboxStore(dir);
    await store1.enqueue([rec]);
    await store1.markInflight("r1", 2000);
    await store1.recordSentKey("qq:group:100:tc0", 500);

    const store2 = new FileOutboxStore(dir);
    expect(await store2.listAllSessions()).toEqual(["qq:group:100"]);
    const rows = await store2.listBySession("qq:group:100");
    expect(rows).toEqual([{ ...rec, status: "inflight", inflightAtMs: 2000 }]);
    expect(await store2.hasSentKey("qq:group:100:tc0")).toBe(true);
    expect(await store2.hasSentKey("missing")).toBe(false);

    await store2.remove("r1");
    expect(await store2.listBySession("qq:group:100")).toEqual([]);
  });

  it("persists sessions, lists keys, and resets cleanly", async () => {
    const dir = await tmpDir();
    const store1 = new FileSessionStore(dir);
    await store1.save({
      sessionKey: "qq:group:1",
      persona: "凯尔希",
      entries: [{ id: "e1", role: "user", text: "hi", timestampMs: 1 }],
    });

    const store2 = new FileSessionStore(dir);
    expect(await store2.listKeys()).toEqual(["qq:group:1"]);
    const loaded = await store2.load("qq:group:1");
    expect(loaded?.persona).toBe("凯尔希");
    expect(loaded?.entries).toHaveLength(1);

    const reset = await store2.reset("qq:group:1", "默认");
    expect(reset.entries).toEqual([]);
    expect((await store2.load("qq:group:1"))?.persona).toBe("默认");
  });
});

describe("FileMediaGuard", () => {
  const dirs: string[] = [];
  async function tmpDir(): Promise<string> {
    const d = await mkdtemp(path.join(os.tmpdir(), "yugang-media-"));
    dirs.push(d);
    return d;
  }

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("verifies magic bytes, blocks symlink escape and meme-inbox/, extracts PNG tEXt/iTXt", async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    const guard = new FileMediaGuard([root]);

    const pngPath = path.join(root, "ok.png");
    const textChunk = makePngChunk("tEXt", Buffer.from("parameters\x001girl, ocean", "utf8"));
    await writeFile(pngPath, buildTestPng([textChunk]));
    const okPng = await guard.verifyMedia(pngPath, "image");
    expect(okPng.ok).toBe(true);
    if (okPng.ok) expect(okPng.mime).toBe("image/png");

    // Extract tEXt
    const meta = await extractPngMetadata(pngPath, [root]);
    expect(meta).toEqual({ ok: true, prompt: "1girl, ocean" });

    // Extract compressed iTXt
    const itxtPath = path.join(root, "itxt.png");
    const compressed = deflateSync(Buffer.from("sunset beach", "utf8"));
    const itxtPayload = Buffer.concat([
      Buffer.from("prompt\0", "latin1"),
      Buffer.from([1, 0]),
      Buffer.from("\0\0", "latin1"),
      compressed,
    ]);
    await writeFile(itxtPath, buildTestPng([makePngChunk("iTXt", itxtPayload)]));
    expect(await guard.extractPngMeta(itxtPath)).toEqual({ ok: true, prompt: "sunset beach" });

    // Wrong magic
    const fakePng = path.join(root, "fake.png");
    await writeFile(fakePng, Buffer.from("not a png"));
    expect((await guard.verifyMedia(fakePng, "image")).ok).toBe(false);

    // Symlink escape
    const outsideFile = path.join(outside, "secret.png");
    await writeFile(outsideFile, buildTestPng([]));
    const linkPath = path.join(root, "escape.png");
    await symlink(outsideFile, linkPath);
    const esc = await guard.verifyMedia(linkPath, "image");
    expect(esc.ok).toBe(false);

    // meme-inbox/ blocked
    const memeDir = path.join(root, "meme-inbox");
    await mkdir(memeDir, { recursive: true });
    const memeFile = path.join(memeDir, "m.png");
    await writeFile(memeFile, buildTestPng([]));
    const blocked = await guard.verifyMedia(memeFile, "image");
    expect(blocked.ok).toBe(false);

    // Voice & file magic
    const wavPath = path.join(root, "a.wav");
    await writeFile(wavPath, Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "));
    const okWav = await guard.verifyMedia(wavPath, "voice");
    expect(okWav.ok && okWav.mime === "audio/wav").toBe(true);

    const pdfPath = path.join(root, "d.pdf");
    await writeFile(pdfPath, Buffer.from("%PDF-1.7\n"));
    const okPdf = await guard.verifyMedia(pdfPath, "file");
    expect(okPdf.ok && okPdf.mime === "application/pdf").toBe(true);
  });
});

describe("HttpModelClient", () => {
  it("encodes and decodes all 4 protocols via injected HttpTransport", async () => {
    const captured: HttpTransportRequest[] = [];
    const client = new HttpModelClient(async (req) => {
      captured.push(req);
      if (req.url.endsWith("/chat/completions")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            choices: [{ message: { content: "hi-oc" } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
        };
      }
      if (req.url.endsWith("/responses")) {
        return {
          status: 200,
          bodyText: JSON.stringify({ output_text: "hi-or" }),
        };
      }
      if (req.url.endsWith("/v1/messages")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            content: [{ type: "text", text: "hi-am" }],
            usage: { input_tokens: 5, cache_read_input_tokens: 1, output_tokens: 3 },
          }),
        };
      }
      return {
        status: 200,
        bodyText: JSON.stringify({
          candidates: [{ content: { parts: [{ text: "hi-gg" }] } }],
        }),
      };
    });

    const base = {
      provider: "p",
      model: "m",
      baseUrl: "https://api.example.com",
      apiKey: "secret",
      proxy: "http://127.0.0.1:7890",
      messages: [{ role: "user" as const, content: "ping" }],
    };

    expect((await client.complete({ ...base, api: "openai-completions" })).text).toBe("hi-oc");
    expect((await client.complete({ ...base, api: "openai-responses" })).text).toBe("hi-or");
    expect((await client.complete({ ...base, api: "anthropic-messages" })).text).toBe("hi-am");
    expect((await client.complete({ ...base, api: "google-generative-ai" })).text).toBe("hi-gg");

    expect(captured).toHaveLength(4);
    expect(captured[0]?.headers.authorization).toBe("Bearer secret");
    expect(captured[0]?.proxy).toBe("http://127.0.0.1:7890");
    expect(captured[2]?.headers["x-api-key"]).toBe("secret");
    expect(captured[3]?.headers["x-goog-api-key"]).toBe("secret");
  });
});
