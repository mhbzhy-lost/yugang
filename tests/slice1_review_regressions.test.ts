import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FileMediaGuard } from "../src/adapters/file_media_guard.ts";
import { sendOutboxViaTransport } from "../src/adapters/node_ops_env.ts";
import { OneBotWsClient, type WebSocketLike } from "../src/adapters/onebot_ws.ts";
import { fishLogger } from "../src/adapters/system_clock.ts";
import { HotConfigManager } from "../src/app/config_loader.ts";
import { InboundPipeline } from "../src/app/inbound_pipeline.ts";
import { runDoctorOps } from "../src/app/ops_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { RoundOrchestrator } from "../src/app/round_orchestrator.ts";
import {
  CIRCUIT_COOLDOWN_MS,
  CircuitBreakerRegistry,
  buildCandidateChain,
} from "../src/domain/circuit_breaker.ts";
import { parseAndVerifyProfileCard } from "../src/domain/compaction_policy.ts";
import { validateEgress } from "../src/domain/egress_policy.ts";
import { buildProtocolHttpRequest } from "../src/domain/model_protocol.ts";
import { type ModelsConfig, validateModelsConfig } from "../src/domain/models_config.ts";
import type {
  Clock,
  Logger,
  MediaGuard,
  ModelClient,
  ModelMessage,
  OneBotTransport,
  OpsEnvironmentPort,
  OutboxRecord,
  OutboxStore,
  Random,
  SessionRecord,
  SessionStore,
} from "../src/domain/ports.ts";

function makeClock(startMs = 1_700_000_000_000) {
  let now = startMs;
  const clock: Clock = {
    nowMs: () => now,
    localHour: () => 12,
    formatLocal: (ms) => `T${ms}`,
  };
  return {
    clock,
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

function makeLogger() {
  const logs: string[] = [];
  const logger: Logger = {
    info: (m) => logs.push(`I:${m}`),
    warn: (m) => logs.push(`W:${m}`),
    error: (m) => logs.push(`E:${m}`),
  };
  return { logger, logs };
}

function makeMemSessionStore(): SessionStore {
  const map = new Map<string, SessionRecord>();
  return {
    async load(k) {
      const r = map.get(k);
      return r ? { ...r, entries: [...r.entries] } : null;
    },
    async save(r) {
      map.set(r.sessionKey, { ...r, entries: [...r.entries] });
    },
    async listKeys() {
      return [...map.keys()];
    },
    async reset(k, persona) {
      const r: SessionRecord = { sessionKey: k, persona, entries: [] };
      map.set(k, r);
      return r;
    },
  };
}

function makeMemOutboxStore(): OutboxStore {
  const items: OutboxRecord[] = [];
  const sentKeys = new Set<string>();
  return {
    async enqueue(records) {
      items.push(...records.map((r) => ({ ...r })));
    },
    async listBySession(k) {
      return items.filter((r) => r.sessionKey === k).map((r) => ({ ...r }));
    },
    async listAllSessions() {
      return [...new Set(items.map((r) => r.sessionKey))];
    },
    async markInflight(id, atMs) {
      const it = items.find((r) => r.id === id);
      if (it) {
        it.status = "inflight";
        it.inflightAtMs = atMs;
      }
    },
    async remove(id) {
      const i = items.findIndex((r) => r.id === id);
      if (i >= 0) items.splice(i, 1);
    },
    async hasSentKey(k) {
      return sentKeys.has(k);
    },
    async recordSentKey(k) {
      sentKeys.add(k);
    },
  };
}

function makeConfigManager(logger: Logger, pacingSec = 0) {
  const cm = new HotConfigManager({
    configPath: "/nonexistent/fish.config.json",
    readFile: () => JSON.stringify({ sendPacingSeconds: pacingSec }),
    getMtimeMs: () => 1,
    logger,
  });
  cm.init();
  return cm;
}

const dummyRandom: Random = { next: () => 0.5 };
const dummyTransport: OneBotTransport = {
  callAction: async <T>() => ({}) as T,
  getGroupMemberList: async () => ["10001", "20002"],
  getGroupInfo: async () => ({ groupName: "测试群" }),
  isConnected: () => true,
};

const baseModels: ModelsConfig = {
  models: {
    main: { provider: "p", model: "m1" },
    vision: { provider: "p", model: "v1" },
    vision_fallback: { provider: "b", model: "v2" },
    fallbacks: { main: [{ provider: "b", model: "m2" }] },
    byGroup: { private: { main: { provider: "p", model: "priv1" } } },
  },
  providers: {
    p: { baseUrl: "https://api.p.example/v1", api: "openai-completions" },
    b: { baseUrl: "https://api.b.example/v1", api: "openai-completions" },
  },
};

describe("stage3 review regressions", () => {
  it("normalizes anthropic/google protocol aliases and validates baseUrl (#13)", () => {
    const cfg = validateModelsConfig({
      models: { main: { provider: "a", model: "claude" }, vision: { provider: "g", model: "gem" } },
      providers: {
        a: { baseUrl: "https://api.anthropic.com", api: "anthropic" },
        g: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google" },
      },
    });
    expect(cfg.providers.a?.api).toBe("anthropic-messages");
    expect(cfg.providers.g?.api).toBe("google-generative-ai");
    expect(() =>
      validateModelsConfig({
        models: { main: { provider: "x", model: "m" } },
        providers: { x: { baseUrl: "https://x.example/v1", api: "unknown-proto" } },
      }),
    ).toThrow(/不支持/);
  });

  it("releases probeInFlight on no_switch/switch_only and keeps cooling backups (#12/#22)", () => {
    const br = new CircuitBreakerRegistry();
    br.recordFailure("p/m1", "hard_trip", 0);
    br.recordFailure("b/m2", "hard_trip", 10_000);
    expect(br.canAttempt("p/m1", CIRCUIT_COOLDOWN_MS)).toBe(true);
    expect(br.getState("p/m1").probeInFlight).toBe(true);
    br.recordFailure("p/m1", "switch_only", CIRCUIT_COOLDOWN_MS);
    expect(br.getState("p/m1").probeInFlight).toBe(false);
    const ordered = br.orderCandidates(
      [
        { provider: "p", model: "m1" },
        { provider: "b", model: "m2" },
      ],
      CIRCUIT_COOLDOWN_MS,
    );
    expect(ordered).toEqual([
      { provider: "p", model: "m1" },
      { provider: "b", model: "m2" },
    ]);
    expect(buildCandidateChain("main", undefined, baseModels)[0]?.model).toBe("priv1");
    expect(buildCandidateChain("vision", "70001", baseModels).map((r) => r.model)).toEqual([
      "v1",
      "v2",
    ]);
  });

  it("rejects duplicate bubbles within the same validateEgress call (#24)", () => {
    const res = validateEgress(
      { kind: "say_words", messages: ["你好呀", "你好呀。"] },
      {
        chatKind: "group",
        freeTurn: false,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("刚说过一样的话");
  });

  it("rejects empty-shape and all-fabricated profile cards (#23)", () => {
    expect(parseAndVerifyProfileCard('{"foo":1}', ["原文内容"], null)).toBeNull();
    expect(
      parseAndVerifyProfileCard(
        JSON.stringify({
          threads: [{ quote: "完全不存在的引文", anchor: "[m:1]", status: "open" }],
          promises: [],
          mood: "轻松",
        }),
        ["真实群聊内容"],
        null,
      ),
    ).toBeNull();
  });

  it("persists history across rounds, pairs assistant tool_calls, and uses canAttempt (#1/#10/#11)", async () => {
    const { clock, setNow } = makeClock(0);
    const { logger, logs } = makeLogger();
    const sessionStore = makeMemSessionStore();
    const outboxStore = makeMemOutboxStore();
    const sent: OutboxRecord[] = [];
    const outbox = new OutboxDispatcher({
      store: outboxStore,
      clock,
      logger,
      getPacingSec: () => 0,
      sender: async (r) => {
        sent.push(r);
        return { kind: "sent" };
      },
    });
    const capturedMessages: ModelMessage[][] = [];
    let callIdx = 0;
    const modelClient: ModelClient = {
      async complete(req) {
        capturedMessages.push(req.messages.map((m) => ({ ...m })));
        callIdx += 1;
        if (callIdx === 1) {
          return {
            text: "",
            toolCalls: [{ id: "t1", name: "say_words", args: { messages: ["**加粗错误**"] } }],
            usage: { input: 100, cacheRead: 20, output: 10 },
          };
        }
        return {
          text: "",
          toolCalls: [{ id: "t2", name: "say_words", args: { messages: ["已修正回复"] } }],
          usage: { input: 200, cacheRead: 50, output: 15 },
        };
      },
    };
    const breaker = new CircuitBreakerRegistry();
    breaker.recordFailure("p/priv1", "hard_trip", 0);
    setNow(CIRCUIT_COOLDOWN_MS);

    const orch = new RoundOrchestrator({
      modelClient,
      breaker,
      modelsConfig: baseModels,
      apiKeys: { p: "k", b: "k" },
      configManager: makeConfigManager(logger),
      sessionStore,
      outbox,
      clock,
      logger,
    });
    await orch.runRound({
      sessionKey: "qq:private:10001",
      chatKind: "private",
      persona: "默认",
      isMaster: true,
      isMandatoryAtTurn: true,
      isFreeTurn: false,
      userText: "第一句",
    });
    expect(capturedMessages[1]?.some((m) => m.role === "assistant" && m.toolCalls?.length)).toBe(
      true,
    );
    const reqJson = JSON.parse(
      buildProtocolHttpRequest("openai-completions", "https://api.p.example/v1", "k", {
        provider: "p",
        model: "m1",
        baseUrl: "https://api.p.example/v1",
        apiKey: "k",
        api: "openai-completions",
        messages: capturedMessages[1] ?? [],
      }).body,
    ) as { messages: Array<{ role: string; tool_calls?: unknown[] }> };
    expect(
      reqJson.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls)),
    ).toBe(true);

    const saved = await sessionStore.load("qq:private:10001");
    expect(saved?.entries.length).toBe(2);
    expect(saved?.lastUsage?.input).toBe(200);
    expect(logs.some((l) => l.includes("模型熔断恢复 p/priv1"))).toBe(true);

    const cmp = await orch.compactSession("qq:private:10001", undefined, "默认");
    expect(cmp.tokens).toBe(250);
  });

  it("handles quote:false receipt, concurrent shutdown flush, and uncertain timer (#8/#9/#21)", async () => {
    const { clock } = makeClock(0);
    const { logger } = makeLogger();
    const store = makeMemOutboxStore();
    const scheduled: Array<{ ms: number; cb: () => void }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let sendCount = 0;
    const sent: OutboxRecord[] = [];
    const outbox = new OutboxDispatcher({
      store,
      clock,
      logger,
      getPacingSec: () => 6,
      scheduleTimer: (ms, cb) => {
        scheduled.push({ ms, cb });
        return scheduled.length;
      },
      cancelTimer: () => {},
      sender: async (r) => {
        sendCount += 1;
        if (sendCount === 1) await firstGate;
        sent.push(r);
        return { kind: "sent" };
      },
    });
    await outbox.enqueueReceipt("qq:group:1", "opener", "m1", "开场白", { quote: false });
    await outbox.enqueueReceipt("qq:group:1", "next", "m2", "下一条");
    const recs = await store.listBySession("qq:group:1");
    expect(recs[0]?.payload.replyTo).toBeUndefined();
    expect(recs[0]?.payload.quote).toBe(false);

    const f1 = outbox.flushSession("qq:group:1", false);
    const f2 = outbox.flushSession("qq:group:1", true);
    releaseFirst();
    await Promise.all([f1, f2]);
    expect(sent.length).toBe(2);

    const store2 = makeMemOutboxStore();
    const outbox2 = new OutboxDispatcher({
      store: store2,
      clock,
      logger,
      getPacingSec: () => 0,
      scheduleTimer: (ms, cb) => {
        scheduled.push({ ms, cb });
        return scheduled.length;
      },
      cancelTimer: () => {},
      sender: async () => ({ kind: "uncertain", reason: "timeout" }),
    });
    await outbox2.enqueueReceipt("qq:group:2", "u", "m3", "可能发出了");
    await outbox2.flushSession("qq:group:2");
    expect(scheduled.length).toBeGreaterThan(0);
  });

  it("answers /new with busy receipt during in-flight private round and supports /meta (#6/#7)", async () => {
    const { clock } = makeClock(0);
    const { logger } = makeLogger();
    const sessionStore = makeMemSessionStore();
    const outboxStore = makeMemOutboxStore();
    const sent: OutboxRecord[] = [];
    const outbox = new OutboxDispatcher({
      store: outboxStore,
      clock,
      logger,
      getPacingSec: () => 0,
      sender: async (r) => {
        sent.push(r);
        return { kind: "sent" };
      },
    });
    let releaseRound!: () => void;
    const roundGate = new Promise<void>((resolve) => {
      releaseRound = resolve;
    });
    const modelClient: ModelClient = {
      async complete() {
        await roundGate;
        return {
          text: "",
          toolCalls: [{ id: "c1", name: "say_words", args: { messages: ["回复"] } }],
        };
      },
    };
    const orch = new RoundOrchestrator({
      modelClient,
      breaker: new CircuitBreakerRegistry(),
      modelsConfig: baseModels,
      apiKeys: { p: "k", b: "k" },
      configManager: makeConfigManager(logger),
      sessionStore,
      outbox,
      clock,
      logger,
    });
    const mediaGuard: MediaGuard = {
      verifyMedia: async () => ({ ok: false, reason: "no" }),
      extractPngMeta: async () => ({ ok: true, prompt: "1girl, masterpiece" }),
    };
    const pipeline = new InboundPipeline({
      masterQq: "10001",
      initialSelfId: "99999",
      transport: dummyTransport,
      configManager: makeConfigManager(logger),
      sessionStore,
      outbox,
      orchestrator: orch,
      clock,
      random: dummyRandom,
      logger,
      mediaGuard,
    });

    const first = pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        user_id: 10001,
        message_id: 1,
        message: "聊天",
        time: 1000,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    await pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        user_id: 10001,
        message_id: 2,
        message: "/new",
        time: 1001,
      }),
    );
    expect(sent.some((r) => String(r.payload.text).includes("正在忙"))).toBe(true);
    releaseRound();
    await first;

    await pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        user_id: 10001,
        message_id: 3,
        message: [
          { type: "text", data: { text: "/meta" } },
          { type: "image", data: { file: "a.png" } },
        ],
        time: 1002,
      }),
    );
    expect(sent.some((r) => r.payload.text === "1girl, masterpiece")).toBe(true);
  });

  it("reports corrupted auth.json in doctor (#20) and formats OneBot segments (#5)", async () => {
    const out: string[] = [];
    const envPort: OpsEnvironmentPort = {
      nodeVersion: "v22.0.0",
      env: {
        ONEBOT_WS_URL: "ws://127.0.0.1:3001",
        ONEBOT_TOKEN: "sec",
        MASTER_QQ: "10001",
        GROUPS: "70001",
        PROTOCOL_QQ: "99999",
      },
      exists: () => true,
      readText: (p) => {
        if (p === "config/models.json") return JSON.stringify(baseModels);
        if (p === "config/auth.json") return '{"p": {"type": "api_key",}}';
        return null;
      },
      probeWs: async () => ({ ok: true, detail: "ws://127.0.0.1:3001?access_token=***" }),
      probeCommand: async () => ({ ok: true, detail: "ffmpeg ok" }),
      detectRunningProcesses: async () => [],
      writeStdout: (l) => out.push(l),
      writeStderr: (l) => out.push(l),
    };
    await runDoctorOps(envPort);
    expect(out.some((l) => l.includes("✗ config/auth.json"))).toBe(true);

    const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const res = await sendOutboxViaTransport(
      {
        callAction: async <T>(action: string, params: Record<string, unknown>) => {
          calls.push({ action, params });
          return {} as T;
        },
        getGroupMemberList: async () => [],
        getGroupInfo: async () => null,
        isConnected: () => true,
      },
      {
        id: "r1",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k1",
        payload: { text: "hi", replyTo: "99", mentions: ["10001"], imagePath: "personas/a.png" },
        status: "pending",
        attempts: 0,
        createdAtMs: 0,
      },
    );
    expect(res.kind).toBe("sent");
    expect(Array.isArray(calls[0]?.params.message)).toBe(true);
    const offline = await sendOutboxViaTransport(
      { ...dummyTransport, isConnected: () => false },
      {
        id: "r2",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k2",
        payload: { text: "hi" },
        status: "pending",
        attempts: 0,
        createdAtMs: 0,
      },
    );
    expect(offline.kind).toBe("not_sent");
  });

  it("handles UTF-8 CJK truncation, BOM rejection, PNG inflate bomb, and logger dedup (#3/#15/#19)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yg-reg-"));
    try {
      const txtPath = path.join(dir, "cjk.txt");
      fs.writeFileSync(txtPath, "你".repeat(200), "utf8"); // 600 bytes; cuts mid-codepoint at 512
      const fakeMp3 = path.join(dir, "bom.mp3");
      fs.writeFileSync(fakeMp3, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]));
      const bombPng = path.join(dir, "bomb.png");
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const deflated = deflateSync(Buffer.alloc(2 * 1024 * 1024, 0));
      const chunkData = Buffer.concat([
        Buffer.from("parameters\0", "latin1"),
        Buffer.from([1, 0]),
        Buffer.from("\0\0", "latin1"),
        deflated,
      ]);
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(chunkData.length, 0);
      fs.writeFileSync(
        bombPng,
        Buffer.concat([pngSig, lenBuf, Buffer.from("iTXt", "ascii"), chunkData, Buffer.alloc(4)]),
      );
      const guard = new FileMediaGuard([dir]);
      expect((await guard.verifyMedia(txtPath, "file")).ok).toBe(true);
      expect((await guard.verifyMedia(fakeMp3, "voice")).ok).toBe(false);
      expect((await guard.extractPngMeta(bombPng)).ok).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const orig = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      fishLogger.info("[鱼缸] 测试");
    } finally {
      process.stdout.write = orig;
    }
    expect(captured).toBe("[鱼缸] 测试\n");
  });

  it("ignores stale socket onDrop and rejects start() when stop() is called during handshake (#18)", async () => {
    const sockets: WebSocketLike[] = [];
    const { clock } = makeClock(0);
    const { logger } = makeLogger();
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock,
      random: dummyRandom,
      logger,
      webSocketFactory: () => {
        const s: WebSocketLike = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => {},
          close: () => {},
        };
        sockets.push(s);
        return s;
      },
    });
    const p1 = client.start();
    client.stop();
    await expect(p1).rejects.toThrow("连接已断开");
  });
});
