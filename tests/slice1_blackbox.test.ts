import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OneBotWsClient, type TimerHandle, type WebSocketLike } from "../src/adapters/onebot_ws.ts";
import { HotConfigManager } from "../src/app/config_loader.ts";
import { InboundPipeline } from "../src/app/inbound_pipeline.ts";
import {
  runCompactAllOps,
  runDoctorOps,
  runPingOps,
  runStartPrecheck,
} from "../src/app/ops_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { RoundOrchestrator, buildRegisteredTools } from "../src/app/round_orchestrator.ts";
import {
  CIRCUIT_COOLDOWN_MS,
  CircuitBreakerRegistry,
  buildCandidateChain,
  classifyModelError,
} from "../src/domain/circuit_breaker.ts";
import { CoalescerState } from "../src/domain/coalescer.ts";
import {
  BUSY_REPLY,
  COMPACT_EMPTY_REPLY,
  META_NO_IMAGE_REPLY,
  NEW_GROUP_DENIED_REPLY,
  NEW_SUCCESS_REPLY,
  formatCompactSuccess,
  routeCommand,
} from "../src/domain/commands.ts";
import {
  resolveCompactThreshold,
  shouldTriggerCompaction,
} from "../src/domain/compaction_policy.ts";
import { shouldNudgeZeroEgress, validateEgress } from "../src/domain/egress_policy.ts";
import { DEFAULT_FISH_CONFIG } from "../src/domain/fish_config.ts";
import { evaluateGate, parseGroupsEnv } from "../src/domain/gate.ts";
import {
  type NormalizedMessage,
  type RawOneBotMessage,
  normalizeInboundMessage,
} from "../src/domain/message_normalize.ts";
import { type ModelsConfig, validateModelsConfig } from "../src/domain/models_config.ts";
import {
  ONEBOT_ACTION_TIMEOUT_MS,
  ONEBOT_CONNECT_TIMEOUT_MS,
  ONEBOT_HEARTBEAT_IDLE_MS,
  ONEBOT_PROBE_TIMEOUT_MS,
  buildOneBotWsUrl,
  computeReconnectDelayMs,
  interpretActionResponse,
} from "../src/domain/onebot_protocol.ts";
import { decideNextOutboxAction } from "../src/domain/outbox_policy.ts";
import type {
  Clock,
  Logger,
  ModelClient,
  ModelRequest,
  ModelResponse,
  OneBotTransport,
  OpsEnvironmentPort,
  OpsProcessInfo,
  OutboxRecord,
  OutboxSendOutcome,
  OutboxStore,
  Random,
  SessionRecord,
  SessionStore,
} from "../src/domain/ports.ts";
import {
  AutonomousBrowseState,
  FreeBeatCollector,
  QUIET_THRESHOLD_MS,
  computeBrowseIntervalSec,
  isCurfewHour,
} from "../src/domain/timing_policy.ts";

interface VectorEntry {
  id: string;
  domain: string;
  description: string;
  input: Record<string, unknown>;
  expected: string[];
}

const vectorsPath = path.resolve(
  import.meta.dirname,
  "..",
  "spec",
  "vectors",
  "slice1_blackbox_vectors.json",
);
const vectorFile = JSON.parse(fs.readFileSync(vectorsPath, "utf8")) as { vectors: VectorEntry[] };
const VECTORS = vectorFile.vectors;
const VECTOR_MAP = new Map<string, VectorEntry>(VECTORS.map((v) => [v.id, v]));

function makeLogger(): { logger: Logger; logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    logger: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
  };
}

function makeClock(
  initialMs = 1_700_000_000_000,
  hourFn?: (ms: number) => number,
): {
  clock: Clock;
  setMs: (ms: number) => void;
  advance: (ms: number) => void;
} {
  let now = initialMs;
  return {
    clock: {
      nowMs: () => now,
      localHour: (ms) => (hourFn ? hourFn(ms) : 12),
      formatLocal: (ms) => new Date(ms).toISOString(),
    },
    setMs: (ms) => {
      now = ms;
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

class MemSessionStore implements SessionStore {
  private readonly map = new Map<string, SessionRecord>();
  async load(sessionKey: string): Promise<SessionRecord | null> {
    return this.map.get(sessionKey) ?? null;
  }
  async save(record: SessionRecord): Promise<void> {
    this.map.set(record.sessionKey, record);
  }
  async listKeys(): Promise<readonly string[]> {
    return [...this.map.keys()];
  }
  async reset(sessionKey: string, persona: string): Promise<SessionRecord> {
    const next: SessionRecord = { sessionKey, persona, entries: [] };
    this.map.set(sessionKey, next);
    return next;
  }
}

class MemOutboxStore implements OutboxStore {
  records: OutboxRecord[] = [];
  sentKeys = new Set<string>();
  async enqueue(records: readonly OutboxRecord[]): Promise<void> {
    this.records.push(...records.map((r) => ({ ...r })));
  }
  async listBySession(sessionKey: string): Promise<readonly OutboxRecord[]> {
    return this.records.filter((r) => r.sessionKey === sessionKey);
  }
  async listAllSessions(): Promise<readonly string[]> {
    return [...new Set(this.records.map((r) => r.sessionKey))];
  }
  async markInflight(id: string, atMs: number): Promise<void> {
    const rec = this.records.find((r) => r.id === id);
    if (rec) {
      rec.status = "inflight";
      rec.inflightAtMs = atMs;
    }
  }
  async remove(id: string): Promise<void> {
    this.records = this.records.filter((r) => r.id !== id);
  }
  async hasSentKey(k: string): Promise<boolean> {
    return this.sentKeys.has(k);
  }
  async recordSentKey(k: string): Promise<void> {
    this.sentKeys.add(k);
  }
}

function makeConfigManager(initial?: Record<string, unknown>, logger?: Logger): HotConfigManager {
  const content: string | null = initial ? JSON.stringify(initial) : null;
  const mtime: number | null = initial ? 1 : null;
  return new HotConfigManager({
    configPath: "fish.config.json",
    readFile: () => content,
    getMtimeMs: () => mtime,
    logger: logger ?? makeLogger().logger,
  });
}

function makeModelsConfig(): ModelsConfig {
  return {
    providers: {
      p: { baseUrl: "https://api.example.com/v1", api: "openai-completions" },
      b: { baseUrl: "https://backup.example.com/v1", api: "openai-completions" },
    },
    models: {
      main: { provider: "p", model: "m1" },
      fallbacks: { main: [{ provider: "b", model: "m2" }] },
    },
  };
}

function makeTransport(members: readonly string[] = ["10001", "10002", "10003"]): OneBotTransport {
  return {
    callAction: async <T>() => ({}) as T,
    getGroupMemberList: async () => members,
    getGroupInfo: async () => ({ groupName: "测试群" }),
    isConnected: () => true,
  };
}

function makeNorm(overrides: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    sessionKey: "qq:group:70001",
    kind: "group",
    groupId: "70001",
    userId: "10001",
    senderName: "测试",
    messageId: "m1",
    timestampMs: 0,
    mentioned: false,
    isBareAt: false,
    hasReply: false,
    hasForward: false,
    forwardIds: [],
    gateText: "hello",
    modelText: "hello",
    mediaCount: 0,
    imageIds: [],
    atIds: [],
    ...overrides,
  };
}

function makeOpsEnv(overrides: Partial<OpsEnvironmentPort> = {}): {
  port: OpsEnvironmentPort;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const files = new Map<string, string>([
    [
      "config/models.json",
      JSON.stringify({
        providers: { p: { baseUrl: "https://api.example.com/v1", api: "openai-completions" } },
        models: { main: { provider: "p", model: "m1" } },
      }),
    ],
    ["config/auth.json", JSON.stringify({ p: { type: "api_key", key: "sk-1234567890" } })],
    [".env", ""],
    ["node_modules", ""],
  ]);
  const port: OpsEnvironmentPort = {
    nodeVersion: "v22.14.0",
    env: {
      QQ_ENABLED: "true",
      ONEBOT_WS_URL: "ws://127.0.0.1:3001",
      ONEBOT_TOKEN: "tok",
      MASTER_QQ: "10001",
      GROUPS: "",
      PROTOCOL_QQ: "napcat",
    },
    readText: (p) => files.get(p) ?? null,
    exists: (p) => files.has(p),
    probeWs: async () => ({ ok: true, detail: "open" }),
    probeCommand: async () => ({ ok: true, detail: "ffmpeg 7.0" }),
    detectRunningProcesses: async () => [],
    writeStdout: (l) => stdout.push(l),
    writeStderr: (l) => stderr.push(l),
    ...overrides,
  };
  return { port, stdout, stderr };
}

function makePipeline(opts: {
  masterQq?: string;
  groups?: readonly string[];
  privateWhitelist?: readonly string[];
  helpAllowedGroups?: readonly string[];
  modelFn?: (req: ModelRequest) => Promise<ModelResponse>;
  clock?: Clock;
  logger?: Logger;
  outboxSender?: (r: OutboxRecord) => Promise<OutboxSendOutcome>;
}) {
  const { logger, logs } = opts.logger ? { logger: opts.logger, logs: [] } : makeLogger();
  const c = opts.clock ? { clock: opts.clock } : makeClock();
  const sessionStore = new MemSessionStore();
  const outboxStore = new MemOutboxStore();
  const sent: OutboxRecord[] = [];
  const configManager = makeConfigManager(
    opts.privateWhitelist ? { privateWhitelist: opts.privateWhitelist } : {},
    logger,
  );
  configManager.init();
  const outbox = new OutboxDispatcher({
    store: outboxStore,
    clock: c.clock,
    logger,
    getPacingSec: () => 0,
    sender:
      opts.outboxSender ??
      (async (r) => {
        sent.push(r);
        return { kind: "sent" };
      }),
  });
  let modelCalls = 0;
  const modelClient: ModelClient = {
    complete: async (req) => {
      modelCalls += 1;
      if (opts.modelFn) return opts.modelFn(req);
      return { text: "", toolCalls: [] };
    },
  };
  const orchestrator = new RoundOrchestrator({
    modelClient,
    breaker: new CircuitBreakerRegistry(),
    modelsConfig: makeModelsConfig(),
    apiKeys: { p: "k1", b: "k2" },
    configManager,
    sessionStore,
    outbox,
    clock: c.clock,
    logger,
  });
  const pipeline = new InboundPipeline({
    masterQq: opts.masterQq ?? "10001",
    ...(opts.groups !== undefined ? { groups: opts.groups } : {}),
    ...(opts.helpAllowedGroups !== undefined ? { helpAllowedGroups: opts.helpAllowedGroups } : {}),
    initialSelfId: "99999",
    transport: makeTransport(),
    configManager,
    sessionStore,
    outbox,
    orchestrator,
    clock: c.clock,
    random: { next: () => 0.5 },
    logger,
  });
  return {
    pipeline,
    sessionStore,
    outboxStore,
    outbox,
    orchestrator,
    sent,
    logs,
    getModelCalls: () => modelCalls,
  };
}

const rawMsg = (over: Record<string, unknown>): string =>
  JSON.stringify({
    post_type: "message",
    message_type: "group",
    group_id: 70001,
    user_id: 10001,
    message_id: 1,
    time: 1000,
    message: "你好",
    ...over,
  });

describe("slice1 blackbox vectors (48)", () => {
  it("loads all 48 vectors", () => {
    expect(VECTORS.length).toBe(48);
  });

  // Domain B: Gate (10)
  it("blackbox:GATE-01", async () => {
    expect(VECTOR_MAP.has("GATE-01")).toBe(true);
    const ctx = makePipeline({ masterQq: "10001" });
    const res = await ctx.pipeline.handleRawFrame(
      rawMsg({ message_type: "private", user_id: 10001, group_id: undefined, message: "你好" }),
    );
    expect(res.kind).toBe("round_completed");
    expect(ctx.getModelCalls()).toBe(2); // mandatory + 1 nudge on zero egress
    if (res.kind === "round_completed") expect(res.result.nudged).toBe(true);
  });

  it("blackbox:GATE-02", async () => {
    const ctx = makePipeline({ masterQq: "10001", privateWhitelist: ["20002"] });
    const r1 = await ctx.pipeline.handleRawFrame(
      rawMsg({ message_type: "private", user_id: 20002, group_id: undefined, message: "你好" }),
    );
    expect(r1.kind).toBe("round_completed");
    if (r1.kind === "round_completed") {
      expect(r1.result.registeredToolNames).not.toContain("draw_direct");
      expect(r1.result.registeredToolNames).not.toContain("memory_write");
      expect(r1.result.registeredToolNames).not.toContain("compact_session");
      expect(r1.result.registeredToolNames).not.toContain("vision_toggle");
    }
    const masterTools = buildRegisteredTools(true).map((t) => t.name);
    const friendTools = buildRegisteredTools(false).map((t) => t.name);
    expect(masterTools).toContain("draw_direct");
    expect(friendTools).not.toContain("draw_direct");
    expect(masterTools.length).toBeGreaterThan(friendTools.length);
    const before = ctx.sent.length;
    await ctx.pipeline.handleRawFrame(
      rawMsg({
        message_type: "private",
        user_id: 20002,
        group_id: undefined,
        message_id: 2,
        message: "/meta",
      }),
    );
    expect(ctx.sent.length).toBe(before);
  });

  it("blackbox:GATE-03", async () => {
    const ctx = makePipeline({ masterQq: "10001" });
    const res = await ctx.pipeline.handleRawFrame(
      rawMsg({ message_type: "private", user_id: 30003, group_id: undefined, message: "你好" }),
    );
    expect(res.kind).toBe("rejected");
    expect(ctx.getModelCalls()).toBe(0);
    expect(ctx.sent.length).toBe(0);
  });

  it("blackbox:GATE-04", async () => {
    expect(parseGroupsEnv(undefined)).toBeUndefined();
    const dec = evaluateGate(makeNorm({ mentioned: true, userId: "10001" }), {
      masterQq: "10001",
      privateWhitelist: [],
      groups: parseGroupsEnv(undefined),
      hasActiveCoalesceWindow: false,
    });
    expect(dec.allow).toBe(false);
  });

  it("blackbox:GATE-05", () => {
    const dec = evaluateGate(
      makeNorm({ sessionKey: "qq:group:70002", mentioned: true, groupId: "70002" }),
      {
        masterQq: "10001",
        privateWhitelist: [],
        groups: parseGroupsEnv(""),
        hasActiveCoalesceWindow: false,
      },
    );
    expect(dec).toMatchObject({ allow: true, route: "mandatory" });
  });

  it("blackbox:GATE-06", () => {
    const dec = evaluateGate(makeNorm({ mentioned: true, groupId: "70003", userId: "10001" }), {
      masterQq: "10001",
      privateWhitelist: [],
      groups: parseGroupsEnv("70001,70002"),
      hasActiveCoalesceWindow: false,
    });
    expect(dec.allow).toBe(false);
  });

  it("blackbox:GATE-07", async () => {
    const clk = makeClock(0);
    const ctx = makePipeline({ groups: ["70001"], clock: clk.clock });
    const res = await ctx.pipeline.handleRawFrame(
      rawMsg({
        message: [
          { type: "at", data: { qq: "99999" } },
          { type: "text", data: { text: " hi" } },
        ],
        time: 0,
      }),
    );
    expect(res.kind).toBe("queued_coalesce");
    expect((await ctx.pipeline.tick(14_999)).coalescedRuns).toBe(0);
    expect((await ctx.pipeline.tick(15_000)).coalescedRuns).toBe(1);
    expect(ctx.getModelCalls()).toBe(2);
  });

  it("blackbox:GATE-08", () => {
    const dec = evaluateGate(makeNorm({ hasForward: true, mentioned: false }), {
      masterQq: "10001",
      privateWhitelist: [],
      groups: ["70001"],
      hasActiveCoalesceWindow: false,
    });
    expect(dec.allow).toBe(false);
  });

  it("blackbox:GATE-09", () => {
    const dec = evaluateGate(makeNorm({ hasReply: true, mentioned: false }), {
      masterQq: "10001",
      privateWhitelist: [],
      groups: ["70001"],
      hasActiveCoalesceWindow: false,
    });
    expect(dec).toMatchObject({ allow: true, route: "free_beat" });
  });

  it("blackbox:GATE-10", () => {
    const norm = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: 70001,
        user_id: 10004,
        message: "？！！[斜眼笑]",
      },
      "99999",
    );
    expect(norm.dropped).toBe(true);
  });

  // Domain B: Timing (9)
  it("blackbox:TIME-01", () => {
    const c = new CoalescerState();
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: makeNorm({ messageId: "m1", mentioned: true }),
      nowMs: 0,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: makeNorm({ messageId: "m2" }),
      nowMs: 5_000,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: makeNorm({ messageId: "m3" }),
      nowMs: 10_000,
    });
    expect(c.collectReady(24_999)).toHaveLength(0);
    const ready = c.collectReady(25_000);
    expect(ready).toHaveLength(1);
    expect(ready[0]?.anchorMessageId).toBe("m3");
  });

  it("blackbox:TIME-02", () => {
    const c = new CoalescerState();
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: makeNorm({ messageId: "m1", mentioned: true }),
      nowMs: 0,
    });
    c.push({
      chatKey: "qq:group:70001",
      senderId: "10001",
      sessionKey: "qq:group:70001",
      persona: "默认",
      message: makeNorm({ messageId: "m2", hasReply: true }),
      nowMs: 3_000,
    });
    const [batch] = c.collectReady(18_000);
    expect(batch?.mandatory).toBe(true);
    expect(batch?.shouldQuote).toBe(true);
    expect(batch?.anchorMessageId).toBe("m2");
  });

  it("blackbox:TIME-03", () => {
    const fb = new FreeBeatCollector();
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m1" }),
      0,
      DEFAULT_FISH_CONFIG.engage,
    );
    expect(
      fb.tick(60_000, {
        localHour: 12,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => true,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(0);
    const ready = fb.tick(120_000, {
      localHour: 12,
      engage: DEFAULT_FISH_CONFIG.engage,
      isSessionBusy: () => false,
      hasActiveAtWindow: () => false,
    });
    expect(ready).toHaveLength(1);
    expect(ready[0]?.messages).toHaveLength(1);
  });

  it("blackbox:TIME-04", () => {
    const fb = new FreeBeatCollector();
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m1" }),
      0,
      DEFAULT_FISH_CONFIG.engage,
    );
    const [beat] = fb.tick(60_000, {
      localHour: 12,
      engage: DEFAULT_FISH_CONFIG.engage,
      isSessionBusy: () => false,
      hasActiveAtWindow: () => false,
    });
    expect(beat).toBeDefined();
    if (beat) fb.requeueFront("qq:group:70001", beat, 60_000);
    const [retried] = fb.tick(120_000, {
      localHour: 12,
      engage: DEFAULT_FISH_CONFIG.engage,
      isSessionBusy: () => false,
      hasActiveAtWindow: () => false,
    });
    expect(retried?.messages[0]?.messageId).toBe("m1");
  });

  it("blackbox:TIME-05", () => {
    expect(isCurfewHour(1)).toBe(false);
    expect(isCurfewHour(2)).toBe(true);
    expect(isCurfewHour(8)).toBe(true);
    expect(isCurfewHour(9)).toBe(false);
    const fb = new FreeBeatCollector();
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m1" }),
      0,
      DEFAULT_FISH_CONFIG.engage,
    );
    expect(
      fb.tick(60_000, {
        localHour: 2,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => false,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(0);
    expect(
      fb.tick(61_000, {
        localHour: 8,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => false,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(0);
    expect(
      fb.tick(62_000, {
        localHour: 9,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => false,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(1);
  });

  it("blackbox:TIME-06", () => {
    const fb = new FreeBeatCollector();
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m1" }),
      0,
      DEFAULT_FISH_CONFIG.engage,
    );
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m2" }),
      55_000,
      DEFAULT_FISH_CONFIG.engage,
    );
    expect(
      fb.tick(60_000, {
        localHour: 12,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => false,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(0);
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m3" }),
      70_000,
      DEFAULT_FISH_CONFIG.engage,
    );
    fb.enqueue(
      "qq:group:70001",
      "70001",
      makeNorm({ messageId: "m4" }),
      78_000,
      DEFAULT_FISH_CONFIG.engage,
    );
    expect(
      fb.tick(80_000, {
        localHour: 12,
        engage: DEFAULT_FISH_CONFIG.engage,
        isSessionBusy: () => false,
        hasActiveAtWindow: () => false,
      }),
    ).toHaveLength(1);
  });

  it("blackbox:TIME-07", () => {
    const fb = new FreeBeatCollector();
    let dropped = 0;
    for (let i = 1; i <= 60; i += 1) {
      dropped += fb.enqueue(
        "qq:group:70001",
        "70001",
        makeNorm({ messageId: `m${i}` }),
        0,
        DEFAULT_FISH_CONFIG.engage,
      ).droppedInEnqueue;
    }
    const [beat] = fb.tick(60_000, {
      localHour: 12,
      engage: DEFAULT_FISH_CONFIG.engage,
      isSessionBusy: () => false,
      hasActiveAtWindow: () => false,
    });
    expect(dropped).toBe(10);
    expect(beat?.messages).toHaveLength(50);
    expect(beat?.messages[0]?.messageId).toBe("m11");
  });

  it("blackbox:TIME-08", () => {
    expect(computeBrowseIntervalSec(1, 0)).toBe(2520);
    expect(computeBrowseIntervalSec(1, 1)).toBe(4680);
    const b = new AutonomousBrowseState();
    b.recordActivity("70001", 0);
    const early = b.tick("70001", {
      nowMs: 5 * 60_000,
      deltaMs: 10_000,
      ratePerHour: 1,
      localHour: 12,
      hasUnreadBuffer: false,
      inFlightEval: false,
      sessionBusy: false,
      rand01: 0,
    });
    expect(early.open).toBe(false);
    let opened = false;
    for (let t = QUIET_THRESHOLD_MS; t <= QUIET_THRESHOLD_MS + 3_000_000; t += 10_000) {
      const r = b.tick("70001", {
        nowMs: t,
        deltaMs: 10_000,
        ratePerHour: 1,
        localHour: 12,
        hasUnreadBuffer: false,
        inFlightEval: false,
        sessionBusy: false,
        rand01: 0,
      });
      if (r.open) {
        opened = true;
        break;
      }
    }
    expect(opened).toBe(true);
  });

  it("blackbox:TIME-09", async () => {
    const clk = makeClock(0, () => 3);
    const ctx = makePipeline({ groups: ["70001"], clock: clk.clock });
    const res = await ctx.pipeline.handleRawFrame(
      rawMsg({
        message: [
          { type: "at", data: { qq: "99999" } },
          { type: "text", data: { text: " wake" } },
        ],
        time: 0,
      }),
    );
    expect(res.kind).toBe("queued_coalesce");
    expect((await ctx.pipeline.tick(15_000)).coalescedRuns).toBe(1);
  });

  // Domain C: Commands (7)
  it("blackbox:CMD-01", () => {
    const r1 = routeCommand({
      text: "/help",
      chatKind: "group",
      groupId: "70001",
      isMaster: false,
      isFriendPrivate: false,
      drawAllowed: false,
      bypassAllowed: false,
      drawEnabled: true,
      helpAllowedGroups: ["70001"],
      nowMs: 100_000,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r1.kind).toBe("help");
    const r2 = routeCommand({
      text: "/help",
      chatKind: "group",
      groupId: "70001",
      isMaster: false,
      isFriendPrivate: false,
      drawAllowed: false,
      bypassAllowed: false,
      drawEnabled: true,
      helpAllowedGroups: ["70001"],
      nowMs: 110_000,
      lastHelpAtMs: 100_000,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r2.kind).toBe("silent");
    const r3 = routeCommand({
      text: "/help",
      chatKind: "group",
      groupId: "70001",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      helpAllowedGroups: ["70001"],
      nowMs: 110_000,
      lastHelpAtMs: 100_000,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r3.kind).toBe("help");
  });

  it("blackbox:CMD-02", () => {
    const r = routeCommand({
      text: "/查询可用人格",
      chatKind: "group",
      groupId: "70001",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r).toEqual({
      kind: "reply",
      text: "可用人格：claude、gemini、grok、qwen、凯尔希、爱莉希雅、长征机、鲸鱼娘、默认（用 /切换人格 <名> 切换）",
    });
  });

  it("blackbox:CMD-03", async () => {
    const ctx = makePipeline({ masterQq: "10001", groups: ["70001"] });
    const res = await ctx.pipeline.handleRawFrame(
      rawMsg({
        message_type: "group",
        user_id: 10001,
        group_id: 70001,
        message_id: 301,
        message: "/切换人格 凯尔希",
      }),
    );
    expect(res.kind).toBe("command");
    const payloads = ctx.sent.map((s) => s.payload);
    expect(payloads[0]?.text).toBe("切换完成，当前人格：凯尔希");
    expect(payloads[0]?.imagePath).toBe("personas/凯尔希.png");
    expect(Boolean(payloads[1]?.text)).toBe(true);
    expect(payloads[1]?.quote).toBe(false);
    expect(payloads[1]?.replyTo).toBeUndefined();
  });

  it("blackbox:CMD-04", () => {
    const r = routeCommand({
      text: "/切换人格 不存在",
      chatKind: "group",
      groupId: "70001",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r).toEqual({
      kind: "reply",
      text: "没有这个人格：不存在。claude、gemini、grok、qwen、凯尔希、爱莉希雅、长征机、鲸鱼娘、默认",
    });
  });

  it("blackbox:CMD-05", () => {
    const g = routeCommand({
      text: "/new",
      chatKind: "group",
      groupId: "70001",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(g).toMatchObject({ kind: "reply", text: NEW_GROUP_DENIED_REPLY });
    const p = routeCommand({
      text: "/new",
      chatKind: "private",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(p).toMatchObject({ kind: "new_session", reply: NEW_SUCCESS_REPLY });
    const b = routeCommand({
      text: "/new",
      chatKind: "private",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: true,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(b).toMatchObject({ kind: "reply", text: BUSY_REPLY });
  });

  it("blackbox:CMD-06", () => {
    const r = routeCommand({
      text: "/meta",
      chatKind: "private",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r).toEqual({ kind: "reply", text: META_NO_IMAGE_REPLY });
  });

  it("blackbox:CMD-07", () => {
    const r = routeCommand({
      text: "/foo",
      chatKind: "private",
      isMaster: true,
      isFriendPrivate: false,
      drawAllowed: true,
      bypassAllowed: true,
      drawEnabled: true,
      nowMs: 0,
      sessionBusy: false,
      hasReplyImage: false,
      hasPlaceholderImage: false,
    });
    expect(r.kind).toBe("reply");
    if (r.kind === "reply") expect(r.text).toContain("不认识的指令：/foo");
    expect(formatCompactSuccess(1000, 10, 500)).toBe(
      "已压缩：1000 tokens 换成新页（原 10 条/500 字）",
    );
    expect(COMPACT_EMPTY_REPLY).toBe("这个会话没什么可压的");
  });

  // Domain D: Egress (8)
  it("blackbox:EGR-01", () => {
    const baseCtx = {
      chatKind: "group" as const,
      freeTurn: false,
      recentSent: [],
      recentSources: [],
      toolUrlsThisRound: [],
      quotedTargetsThisRound: [],
    };
    const r6 = validateEgress(
      { kind: "say_words", messages: ["ok"] },
      { ...baseCtx, utterancesSent: 5 },
    );
    expect(r6.ok).toBe(true);
    const r7 = validateEgress(
      { kind: "say_words", messages: ["no"] },
      { ...baseCtx, utterancesSent: 6 },
    );
    expect(r7).toEqual({ ok: false, reason: "这一轮发得太密了，先停一下" });
  });

  it("blackbox:EGR-02", () => {
    const r = validateEgress(
      { kind: "say_words", messages: ["一", "二", "三", "四"] },
      {
        chatKind: "group",
        freeTurn: false,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
        quotedTargetsThisRound: [],
        forceQuoteMessageId: "m1",
      },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bubbles).toHaveLength(3);
      expect(r.bubbles[0]?.replyTo).toBe("m1");
      expect(r.bubbles[1]?.replyTo).toBeUndefined();
    }
  });

  it("blackbox:EGR-03", () => {
    const ctx = {
      chatKind: "group" as const,
      freeTurn: false,
      utterancesSent: 0,
      recentSent: [],
      recentSources: [],
      toolUrlsThisRound: [],
      quotedTargetsThisRound: [],
    };
    expect(validateEgress({ kind: "say_words", messages: ["# 标题"] }, ctx).ok).toBe(false);
    expect(validateEgress({ kind: "say_words", messages: ["**加粗**"] }, ctx).ok).toBe(false);
    expect(validateEgress({ kind: "say_words", messages: ["- 列表"] }, ctx).ok).toBe(false);
    expect(validateEgress({ kind: "say_words", messages: ["sk-abcdefgh123456"] }, ctx)).toEqual({
      ok: false,
      reason: "里面有疑似 API key",
    });
    expect(validateEgress({ kind: "say_words", messages: ["/Users/me/x"] }, ctx)).toEqual({
      ok: false,
      reason: "里面有本机绝对路径",
    });
    expect(validateEgress({ kind: "say_words", messages: ["~/x"] }, ctx)).toEqual({
      ok: false,
      reason: "里面有本机路径",
    });
    expect(validateEgress({ kind: "say_words", messages: ["Bearer abcdefghijk"] }, ctx)).toEqual({
      ok: false,
      reason: "里面有鉴权头",
    });
  });

  it("blackbox:EGR-04", () => {
    const ctx = {
      chatKind: "group" as const,
      freeTurn: false,
      utterancesSent: 0,
      recentSent: ["今天天气不错啊。"],
      recentSources: ["这段话是我从工具结果里一字不差抄来的二十四个字以上的内容"],
      toolUrlsThisRound: [],
      quotedTargetsThisRound: [],
    };
    expect(validateEgress({ kind: "say_words", messages: ["今天天气不错啊"] }, ctx)).toEqual({
      ok: false,
      reason: "刚说过一样的话，换个说法或者别说",
    });
    const copy = validateEgress(
      { kind: "say_words", messages: ["这段话是我从工具结果里一字不差抄来的二十四个字以上的内容"] },
      ctx,
    );
    expect(copy.ok).toBe(false);
    if (!copy.ok) expect(copy.reason).toContain("这段是从思考或工具结果里抄的");
  });

  it("blackbox:EGR-05", () => {
    const text = "今天 天气 不错 我们 出去 玩吧";
    const free = validateEgress(
      { kind: "say_words", messages: [text] },
      {
        chatKind: "group",
        freeTurn: true,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
        quotedTargetsThisRound: [],
      },
    );
    expect(free.ok).toBe(false);
    const at = validateEgress(
      { kind: "say_words", messages: [text] },
      {
        chatKind: "group",
        freeTurn: false,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
        quotedTargetsThisRound: [],
      },
    );
    expect(at.ok).toBe(true);
    const priv = validateEgress(
      { kind: "say_words", messages: [text] },
      {
        chatKind: "private",
        freeTurn: true,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
        quotedTargetsThisRound: [],
      },
    );
    expect(priv.ok).toBe(true);
  });

  it("blackbox:EGR-06", () => {
    const blocked = validateEgress(
      { kind: "say_words", messages: ["看这个 https://example.com/a"] },
      {
        chatKind: "group",
        freeTurn: false,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: [],
        quotedTargetsThisRound: [],
      },
    );
    expect(blocked).toEqual({
      ok: false,
      reason: "这个链接不是你这轮工具结果里出现过的（https://example.com/a）",
    });
    const ok = validateEgress(
      { kind: "say_words", messages: ["看这个 https://example.com/a"] },
      {
        chatKind: "group",
        freeTurn: false,
        utterancesSent: 0,
        recentSent: [],
        recentSources: [],
        toolUrlsThisRound: ["https://example.com/a"],
        quotedTargetsThisRound: [],
      },
    );
    expect(ok.ok).toBe(true);
  });

  it("blackbox:EGR-07", () => {
    const ctx = {
      chatKind: "group" as const,
      freeTurn: false,
      utterancesSent: 0,
      recentSent: [],
      recentSources: [],
      toolUrlsThisRound: [],
      quotedTargetsThisRound: [],
      groupMembers: ["1", "2", "3", "4"],
    };
    expect(validateEgress({ kind: "say_words", messages: ["hi"], mentions: ["all"] }, ctx).ok).toBe(
      false,
    );
    expect(
      validateEgress({ kind: "say_words", messages: ["hi"], mentions: ["1", "2", "3", "4"] }, ctx)
        .ok,
    ).toBe(false);
    expect(
      validateEgress({ kind: "say_words", messages: ["hi"], mentions: ["99999"] }, ctx).ok,
    ).toBe(false);
  });

  it("blackbox:EGR-08", () => {
    expect(
      shouldNudgeZeroEgress({
        isMandatoryAtTurn: true,
        utterancesSent: 0,
        alreadyNudged: false,
        hasDirectSendToolCall: false,
        isSilentTurn: false,
        hasMixedNonAtInPendingWindow: false,
      }),
    ).toBe(true);
    expect(
      shouldNudgeZeroEgress({
        isMandatoryAtTurn: true,
        utterancesSent: 0,
        alreadyNudged: true,
        hasDirectSendToolCall: false,
        isSilentTurn: false,
        hasMixedNonAtInPendingWindow: false,
      }),
    ).toBe(false);
    expect(
      shouldNudgeZeroEgress({
        isMandatoryAtTurn: false,
        utterancesSent: 0,
        alreadyNudged: false,
        hasDirectSendToolCall: false,
        isSilentTurn: false,
        hasMixedNonAtInPendingWindow: false,
      }),
    ).toBe(false);
  });

  // Domain E: Config & Circuit Breaker (4)
  it("blackbox:CFG-01", () => {
    const { logger, logs } = makeLogger();
    let content: string | null = JSON.stringify({ sendPacingSeconds: 9 });
    let mtime = 1;
    const mgr = new HotConfigManager({
      configPath: "fish.config.json",
      readFile: () => content,
      getMtimeMs: () => mtime,
      logger,
    });
    expect(mgr.init().sendPacingSeconds).toBe(9);
    content = "{bad json";
    mtime = 2;
    expect(mgr.getConfig().sendPacingSeconds).toBe(9);
    expect(logs.some((l) => l.includes("解析失败"))).toBe(true);
    content = JSON.stringify({
      sendPacingSeconds: 12,
      engage: { apiKey: "secret", freeSeconds: 30 },
    });
    mtime = 3;
    const cfg = mgr.getConfig();
    expect(cfg.sendPacingSeconds).toBe(12);
    expect(cfg.engage.freeSeconds).toBe(60);
    expect(logs.some((l) => l.includes("凭据"))).toBe(true);
  });

  it("blackbox:CFG-02", () => {
    const { logger, logs } = makeLogger();
    const mgr = makeConfigManager({ privateWhitelist: ["123", "abc"] }, logger);
    expect(mgr.init().privateWhitelist).toEqual(["123"]);
    expect(logs.some((l) => l.includes("abc"))).toBe(true);
    expect(() =>
      validateModelsConfig({
        providers: { p: { baseUrl: "https://a/v1", api: "openai-completions" } },
        models: {
          main: { provider: "p", model: "m" },
          vision_fallback: { provider: "p", model: "m" },
          fallbacks: { vision: [{ provider: "p", model: "m" }] },
        },
      }),
    ).toThrow("models.vision_fallback 与 models.fallbacks.vision 不能同时配置");
    expect(() =>
      validateModelsConfig({
        providers: { p: { baseUrl: "https://a/v1", api: "openai-completions" } },
        models: {
          main: { provider: "p", model: "m" },
          byGroup: { "qq:group:123": { main: { provider: "p", model: "m" } } },
        },
      }),
    ).toThrow("models.byGroup 的群键「qq:group:123」不合法");
  });

  it("blackbox:FB-01", () => {
    expect(classifyModelError(new Error("HTTP 401 Unauthorized")).kind).toBe("hard_trip");
    expect(classifyModelError(new Error("HTTP 429 rate limit")).kind).toBe("transient_trip");
    expect(
      classifyModelError(Object.assign(new Error("aborted"), { name: "AbortError" })).kind,
    ).toBe("no_switch");
    const br = new CircuitBreakerRegistry();
    expect(br.recordFailure("p/m1", "hard_trip", 0).tripped).toBe(true);
    expect(br.recordFailure("p/m2", "transient_trip", 0).tripped).toBe(false);
    expect(br.recordFailure("p/m2", "transient_trip", 1).tripped).toBe(true);
  });

  it("blackbox:FB-02", () => {
    const br = new CircuitBreakerRegistry();
    const chain = buildCandidateChain("main", undefined, makeModelsConfig());
    br.recordFailure("p/m1", "hard_trip", 0);
    br.recordFailure("b/m2", "hard_trip", 10_000);
    // Both open: returns earliest-expiring candidate instead of failing closed.
    const allOpen = br.orderCandidates(chain, 20_000);
    expect(allOpen.length).toBe(2);
    expect(allOpen[0]?.provider).toBe("p");
    // Cooldown expired: allows exactly 1 half-open probe for p/m1, while keeping b/m2 as cooling fallback.
    const afterCooldown = br.orderCandidates(chain, CIRCUIT_COOLDOWN_MS);
    expect(afterCooldown.map((r) => `${r.provider}/${r.model}`)).toEqual(["p/m1", "b/m2"]);
    expect(br.canAttempt("p/m1", CIRCUIT_COOLDOWN_MS)).toBe(true);
    expect(br.canAttempt("p/m1", CIRCUIT_COOLDOWN_MS)).toBe(false);
    // Probe failure immediately re-opens circuit.
    const probeFail = br.recordFailure("p/m1", "transient_trip", CIRCUIT_COOLDOWN_MS);
    expect(probeFail.tripped).toBe(true);
    expect(probeFail.log).toContain("模型探活失败，重新熔断");
    // Probe success recovers circuit.
    expect(br.canAttempt("p/m1", CIRCUIT_COOLDOWN_MS * 2)).toBe(true);
    expect(br.recordSuccess("p/m1").log).toContain("模型熔断恢复");
  });

  // Domain F: Compaction (2)
  it("blackbox:CMP-01", () => {
    const raw = VECTOR_MAP.get("CMP-01")?.input.config as {
      "compact.maxTokens": number;
      byModel: Record<string, string>;
    };
    const cfg = {
      maxTokens: raw["compact.maxTokens"],
      byModel: Object.fromEntries(Object.entries(raw.byModel).map(([k, v]) => [k, Number(v)])),
    };
    expect(resolveCompactThreshold("p", "m1", cfg)).toBe(90_000);
    expect(shouldTriggerCompaction({ input: 20_000, cacheRead: 85_000 }, 90_000, false)).toBe(true);
    expect(shouldTriggerCompaction({ input: 20_000, cacheRead: 75_000 }, 100_000, false)).toBe(
      false,
    );
    expect(shouldTriggerCompaction(undefined, 90_000, false)).toBe(false);
  });

  it("blackbox:CMP-02", async () => {
    const { logger, logs } = makeLogger();
    const clk = makeClock(1_000_000);
    const store = new MemSessionStore();
    await store.save({
      sessionKey: "qq:group:70001",
      persona: "默认",
      entries: Array.from({ length: 55 }, (_, i) => ({
        id: `e${i}`,
        role: "user" as const,
        text: `msg-${i}`,
        sender: "u1",
        timestampMs: 1_000_000 + i,
      })),
    });
    const outbox = new OutboxDispatcher({
      store: new MemOutboxStore(),
      clock: clk.clock,
      logger,
      getPacingSec: () => 0,
      sender: async () => ({ kind: "sent" }),
    });
    const orch = new RoundOrchestrator({
      modelClient: { complete: async () => ({ text: "not-json", toolCalls: [] }) },
      breaker: new CircuitBreakerRegistry(),
      modelsConfig: makeModelsConfig(),
      apiKeys: { p: "k1", b: "k2" },
      configManager: makeConfigManager({}, logger),
      sessionStore: store,
      outbox,
      clock: clk.clock,
      logger,
    });
    const res = await orch.compactSession("qq:group:70001", "70001", "默认");
    expect(res.compacted).toBe(true);
    expect(res.fallback).toBe(true);
    expect(logs.some((l) => l.includes("换页摘要失败，降级机械换页 qq:group:70001"))).toBe(true);
    const after = await store.load("qq:group:70001");
    expect(after?.entries[0]?.text).toContain("msg-54");
    expect(after?.entries[0]?.text).not.toContain("msg-0\n");
  });

  // Domain D: Outbox (3)
  it("blackbox:OBX-01", () => {
    const act = decideNextOutboxAction(
      {
        id: "r1",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k1",
        payload: { text: "hi" },
        status: "inflight",
        attempts: 0,
        createdAtMs: 0,
        inflightAtMs: 0,
      },
      40_000,
      { pacingSec: 6, nextAllowedSendMs: 0 },
    );
    expect(act).toMatchObject({ action: "drop_interrupted", log: "丢弃中断的发送 40s" });
  });

  it("blackbox:OBX-02", async () => {
    const expired = decideNextOutboxAction(
      {
        id: "r1",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k1",
        payload: { text: "hi" },
        status: "pending",
        attempts: 0,
        createdAtMs: 0,
      },
      601_000,
      { pacingSec: 6, nextAllowedSendMs: 0 },
    );
    expect(expired.action).toBe("drop_expired");
    const store = new MemOutboxStore();
    const clk = makeClock(10_000);
    let call = 0;
    const disp = new OutboxDispatcher({
      store,
      clock: clk.clock,
      logger: makeLogger().logger,
      getPacingSec: () => 0,
      sender: async () =>
        ++call === 1
          ? { kind: "not_sent", reason: "bad" }
          : { kind: "uncertain", reason: "timeout" },
    });
    await disp.enqueue([
      {
        id: "a",
        sessionKey: "qq:group:70001",
        idempotencyKey: "ka",
        payload: { text: "1" },
        status: "pending",
        attempts: 0,
        createdAtMs: 10_000,
      },
      {
        id: "b",
        sessionKey: "qq:group:70001",
        idempotencyKey: "kb",
        payload: { text: "2" },
        status: "pending",
        attempts: 0,
        createdAtMs: 10_000,
      },
    ]);
    await disp.flushSession("qq:group:70001");
    const left = await store.listBySession("qq:group:70001");
    expect(left.map((r) => r.id)).toEqual(["b"]);
    expect(left[0]?.status).toBe("inflight");
  });

  it("blackbox:OBX-03", async () => {
    const store = new MemOutboxStore();
    const clk = makeClock(10_000);
    let sent = 0;
    const disp = new OutboxDispatcher({
      store,
      clock: clk.clock,
      logger: makeLogger().logger,
      getPacingSec: () => 6,
      sender: async () => {
        sent += 1;
        return sent === 1 ? { kind: "sent" } : { kind: "not_sent", reason: "fail" };
      },
    });
    await disp.enqueue([
      {
        id: "1",
        sessionKey: "s",
        idempotencyKey: "dup",
        payload: { text: "a" },
        status: "pending",
        attempts: 0,
        createdAtMs: 10_000,
      },
    ]);
    await disp.flushSession("s");
    const enqDup = await disp.enqueue([
      {
        id: "2",
        sessionKey: "s",
        idempotencyKey: "dup",
        payload: { text: "a" },
        status: "pending",
        attempts: 0,
        createdAtMs: 10_000,
      },
    ]);
    expect(enqDup).toBe(0);
    await disp.enqueue([
      {
        id: "3",
        sessionKey: "s",
        idempotencyKey: "k3",
        payload: { text: "b" },
        status: "pending",
        attempts: 0,
        createdAtMs: 10_000,
      },
    ]);
    expect(await disp.flushSession("s")).toBe(0); // paced
    clk.advance(6_000);
    await disp.flushSession("s");
    expect(sent).toBe(2);
  });

  // Domain A: OneBot WS (3)
  it("blackbox:OB-01", async () => {
    expect(buildOneBotWsUrl("ws://127.0.0.1:3001", "abc")).toBe(
      "ws://127.0.0.1:3001?access_token=abc",
    );
    expect(ONEBOT_CONNECT_TIMEOUT_MS).toBe(15_000);
    expect(computeReconnectDelayMs(0, 0)).toBe(1_000);
    expect(computeReconnectDelayMs(1, 0)).toBe(2_000);
    expect(computeReconnectDelayMs(5, 0)).toBe(30_000);
    const delay = computeReconnectDelayMs(0, 0.99);
    expect(delay).toBeGreaterThanOrEqual(1_000);
    expect(delay).toBeLessThan(1_200);
    let created = 0;
    let socket!: WebSocketLike;
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "abc",
      clock: makeClock(0).clock,
      random: { next: () => 0 } as Random,
      logger: makeLogger().logger,
      webSocketFactory: () => {
        created += 1;
        socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => {},
          close: () => {},
        };
        return socket;
      },
    });
    const p = client.start();
    socket.onclose?.({});
    await expect(p).rejects.toThrow("连不上 OneBot WebSocket");
    expect(created).toBe(1); // no auto-reconnect after initial connect failure
  });

  it("blackbox:OB-02", async () => {
    expect(ONEBOT_HEARTBEAT_IDLE_MS).toBe(90_000);
    expect(ONEBOT_PROBE_TIMEOUT_MS).toBe(10_000);
    const clk = makeClock(0);
    let socket!: WebSocketLike;
    const sent: string[] = [];
    const timeouts = new Map<number, () => void>();
    const holder: { intervalFn: (() => void) | null } = { intervalFn: null };
    let seq = 1;
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock: clk.clock,
      random: { next: () => 0 },
      logger: makeLogger().logger,
      webSocketFactory: () => {
        socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (d) => sent.push(d),
          close: () => {},
        };
        return socket;
      },
      timers: {
        setTimeout: (fn) => {
          const id = seq++;
          timeouts.set(id, fn);
          return id as unknown as TimerHandle;
        },
        clearTimeout: (id) => {
          timeouts.delete(id as unknown as number);
        },
        setInterval: (fn) => {
          holder.intervalFn = fn;
          return 999 as unknown as TimerHandle;
        },
        clearInterval: () => {
          holder.intervalFn = null;
        },
      },
    });
    const p = client.start();
    socket.onopen?.({});
    await p;
    clk.advance(95_000);
    holder.intervalFn?.();
    expect(sent.some((s) => s.includes("get_status"))).toBe(true);
    // Fire probe timeout
    for (const fn of [...timeouts.values()]) fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(client.isConnected()).toBe(false);
  });

  it("blackbox:OB-03", async () => {
    expect(ONEBOT_ACTION_TIMEOUT_MS).toBe(20_000);
    expect(interpretActionResponse({ retcode: 1404 })).toEqual({
      ok: false,
      error: "OneBot 返回 1404",
    });
    let socket!: WebSocketLike;
    const timeouts: Array<() => void> = [];
    const client = new OneBotWsClient({
      url: "ws://127.0.0.1:3001",
      token: "",
      clock: makeClock(0).clock,
      random: { next: () => 0 },
      logger: makeLogger().logger,
      webSocketFactory: () => {
        socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => {},
          close: () => {},
        };
        return socket;
      },
      timers: {
        setTimeout: (fn) => {
          timeouts.push(fn);
          return timeouts.length as unknown as TimerHandle;
        },
        clearTimeout: () => {},
        setInterval: () => 1 as unknown as TimerHandle,
        clearInterval: () => {},
      },
    });
    const p = client.start();
    socket.onopen?.({});
    await p;
    const c1 = client.callAction("send_group_msg", {});
    timeouts[timeouts.length - 1]?.();
    await expect(c1).rejects.toThrow("send_group_msg 超时");
    const c2 = client.callAction("send_group_msg", {});
    client.stop();
    await expect(c2).rejects.toThrow("连接已断开");
  });

  // Domain R: Ops CLI (2)
  it("blackbox:CLI-01", async () => {
    const doc = makeOpsEnv();
    expect(await runDoctorOps(doc.port)).toBe(0);
    expect(doc.stdout[doc.stdout.length - 1]).toBe("全都齐了，npm start");

    const pingOk = makeOpsEnv();
    expect(
      await runPingOps(pingOk.port, {
        complete: async () => ({
          text: "pong",
          toolCalls: [],
          usage: { input: 1, cacheRead: 0, output: 1 },
        }),
      }),
    ).toBe(0);
    expect(pingOk.stdout.some((l) => l.includes("已加载 13 字符"))).toBe(true);
    expect(pingOk.stdout[pingOk.stdout.length - 1]).toBe("✓ 通了");

    const pingFail = makeOpsEnv();
    expect(
      await runPingOps(pingFail.port, {
        complete: async () => {
          throw new Error("boom");
        },
      }),
    ).toBe(1);
    expect(pingFail.stdout.some((l) => l.startsWith("✗ 模型探测失败："))).toBe(true);
  });

  it("blackbox:CLI-02", async () => {
    const containerProcs: OpsProcessInfo[] = [{ kind: "container", label: "docker:fish" }];
    const startEnv = makeOpsEnv({ detectRunningProcesses: async () => containerProcs });
    expect(await runStartPrecheck(startEnv.port)).toBe(1);
    expect(startEnv.stderr[0]).toContain("[鱼缸] ✗ 容器鱼在跑（docker:fish）");

    const cmpGuard = makeOpsEnv({ detectRunningProcesses: async () => containerProcs });
    expect(
      await runCompactAllOps(cmpGuard.port, [], {
        listSessionKeys: async () => ["s1"],
        compactSession: async () => "compacted",
      }),
    ).toBe(1);
    expect(cmpGuard.stderr[0]).toContain("检测到 1 个正在运行的鱼进程：docker:fish");

    const cmpDry = makeOpsEnv({ detectRunningProcesses: async () => containerProcs });
    expect(
      await runCompactAllOps(cmpDry.port, ["--dry-run"], {
        listSessionKeys: async () => ["s1", "s2"],
        compactSession: async (k) => (k === "s1" ? "will_compact" : "skipped"),
      }),
    ).toBe(0);
    expect(cmpDry.stdout[cmpDry.stdout.length - 1]).toBe(
      "[dry-run] 汇总：will_compact=1 / skipped=1 / failed=0（共 2 个）",
    );
  });
});
