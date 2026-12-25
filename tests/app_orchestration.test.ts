import { describe, expect, it } from "vitest";
import { HotConfigManager } from "../src/app/config_loader.ts";
import { InboundPipeline } from "../src/app/inbound_pipeline.ts";
import {
  type CompactAllSessionOps,
  runCompactAllOps,
  runDoctorOps,
  runPingOps,
  runStartPrecheck,
} from "../src/app/ops_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { RoundOrchestrator } from "../src/app/round_orchestrator.ts";
import { CircuitBreakerRegistry } from "../src/domain/circuit_breaker.ts";
import type { ModelsConfig } from "../src/domain/models_config.ts";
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
  SessionRecord,
  SessionStore,
} from "../src/domain/ports.ts";

class FakeClock implements Clock {
  ms: number;
  hour: number;
  constructor(ms = 1_700_000_000_000, hour = 12) {
    this.ms = ms;
    this.hour = hour;
  }
  nowMs(): number {
    return this.ms;
  }
  localHour(): number {
    return this.hour;
  }
  formatLocal(ms: number): string {
    return `T${Math.floor(ms / 1000)}`;
  }
}

function makeLogger() {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    info: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    error: (m) => errors.push(m),
  };
  return { logger, logs, warns, errors };
}

class MemoryOutboxStore implements OutboxStore {
  records = new Map<string, OutboxRecord>();
  sentKeys = new Map<string, number>();
  failRecordSentKey = false;

  async enqueue(records: readonly OutboxRecord[]): Promise<void> {
    for (const r of records) this.records.set(r.id, { ...r });
  }
  async listBySession(sessionKey: string): Promise<readonly OutboxRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.sessionKey === sessionKey)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  async listAllSessions(): Promise<readonly string[]> {
    return [...new Set([...this.records.values()].map((r) => r.sessionKey))];
  }
  async markInflight(id: string, atMs: number): Promise<void> {
    const rec = this.records.get(id);
    if (rec) this.records.set(id, { ...rec, status: "inflight", inflightAtMs: atMs });
  }
  async remove(id: string): Promise<void> {
    this.records.delete(id);
  }
  async hasSentKey(key: string): Promise<boolean> {
    return this.sentKeys.has(key);
  }
  async recordSentKey(key: string, sentAtMs: number): Promise<void> {
    if (this.failRecordSentKey) throw new Error("disk full");
    this.sentKeys.set(key, sentAtMs);
  }
}

class MemorySessionStore implements SessionStore {
  sessions = new Map<string, SessionRecord>();
  async load(key: string): Promise<SessionRecord | null> {
    return this.sessions.get(key) ?? null;
  }
  async save(record: SessionRecord): Promise<void> {
    this.sessions.set(record.sessionKey, record);
  }
  async listKeys(): Promise<readonly string[]> {
    return [...this.sessions.keys()];
  }
  async reset(sessionKey: string, persona: string): Promise<SessionRecord> {
    const rec: SessionRecord = { sessionKey, persona, entries: [] };
    this.sessions.set(sessionKey, rec);
    return rec;
  }
}

const TEST_MODELS: ModelsConfig = {
  providers: {
    p1: { baseUrl: "https://example.com/v1", api: "openai-completions" },
    p2: { baseUrl: "https://backup.example.com/v1", api: "openai-completions" },
  },
  models: {
    main: { provider: "p1", model: "m1" },
    fallbacks: { main: [{ provider: "p2", model: "m2" }] },
  },
};

function makeFakeConfigManager(initialJson: string | null, logger: Logger) {
  let content: string | null = initialJson;
  let mtime: number | null = initialJson === null ? null : 1;
  const manager = new HotConfigManager({
    configPath: "fish.config.json",
    readFile: () => content,
    getMtimeMs: () => mtime,
    logger,
  });
  manager.init();
  return {
    manager,
    update(nextContent: string | null, nextMtime: number | null) {
      content = nextContent;
      mtime = nextMtime;
    },
  };
}

describe("HotConfigManager (CFG-01)", () => {
  it("falls back to default when missing, hot reloads valid json, and keeps last good on parse error or non-object", () => {
    const { logger, logs, warns } = makeLogger();
    const { manager, update } = makeFakeConfigManager(null, logger);
    expect(logs).toContain("[鱼缸] 配置来源 内置默认");
    expect(manager.getConfig().sendPacingSeconds).toBe(6);

    update(JSON.stringify({ sendPacingSeconds: 12 }), 2);
    expect(manager.getConfig().sendPacingSeconds).toBe(12);
    expect(logs.some((l) => l.includes("[鱼缸] 配置已热更新（file）"))).toBe(true);

    update("{bad json", 3);
    expect(manager.getConfig().sendPacingSeconds).toBe(12);
    expect(warns.some((w) => w.includes("[鱼缸] 配置 fish.config.json 解析失败："))).toBe(true);

    update(JSON.stringify([1, 2, 3]), 4);
    expect(manager.getConfig().sendPacingSeconds).toBe(12);
    expect(warns.some((w) => w.includes("fish.config.json 不是对象，整份忽略"))).toBe(true);

    update(JSON.stringify({ engage: { apiKey: "secret", freeSeconds: 30 } }), 5);
    expect(manager.getConfig().engage.freeSeconds).toBe(60);
    expect(warns.some((w) => w.includes("apiKey"))).toBe(true);

    update(null, null);
    expect(manager.getConfig().sendPacingSeconds).toBe(6);
    expect(logs.some((l) => l.includes("[鱼缸] 配置已热更新（default）"))).toBe(true);
  });
});

describe("OutboxDispatcher (OBX-01..03)", () => {
  it("drops interrupted inflight without retry, rolls back pacing on not_sent, warns on sent-key failure, and flushes on shutdown", async () => {
    const clock = new FakeClock(1_000_000, 12);
    const { logger, logs, warns } = makeLogger();
    const store = new MemoryOutboxStore();
    const sent: string[] = [];
    let nextOutcome: OutboxSendOutcome = { kind: "sent" };

    const dispatcher = new OutboxDispatcher({
      store,
      clock,
      logger,
      getPacingSec: () => 6,
      sender: async (rec) => {
        if (nextOutcome.kind === "sent") sent.push(rec.id);
        return nextOutcome;
      },
    });

    await store.enqueue([
      {
        id: "old-inflight",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k-old",
        payload: { text: "old" },
        status: "inflight",
        attempts: 0,
        createdAtMs: clock.ms - 50_000,
        inflightAtMs: clock.ms - 40_000,
      },
    ]);
    await dispatcher.recoverInterrupted();
    expect(store.records.size).toBe(0);
    expect(sent).toEqual([]);
    expect(warns.some((w) => w.includes("丢弃中断的发送 40s"))).toBe(true);

    // Expired pending (> 600s)
    await store.enqueue([
      {
        id: "expired",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k-exp",
        payload: { text: "exp" },
        status: "pending",
        attempts: 0,
        createdAtMs: clock.ms - 601_000,
      },
    ]);
    await dispatcher.flushSession("qq:group:70001");
    expect(warns.some((w) => w.includes("丢弃过期消息"))).toBe(true);

    // Explicit not_sent rolls back pacing slot so next message sends immediately
    nextOutcome = { kind: "not_sent", reason: "blocked" };
    await dispatcher.enqueue([
      {
        id: "m1",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k1",
        payload: { text: "one" },
        status: "pending",
        attempts: 0,
        createdAtMs: clock.ms,
      },
      {
        id: "m2",
        sessionKey: "qq:group:70001",
        idempotencyKey: "k2",
        payload: { text: "two" },
        status: "pending",
        attempts: 0,
        createdAtMs: clock.ms + 1,
      },
    ]);
    store.failRecordSentKey = true;
    await dispatcher.flushSession("qq:group:70001");
    expect(store.records.size).toBe(0);

    // Shutdown flush logs count even when sent-key write fails
    nextOutcome = { kind: "sent" };
    await dispatcher.enqueueSections("qq:group:70001", "sec", [{ text: "a" }, { text: "b" }], 3);
    const flushed = await dispatcher.flushBeforeShutdown();
    expect(flushed).toBe(2);
    expect(warns.some((w) => w.includes("已发送记账失败"))).toBe(true);
    expect(logs).toContain("[鱼缸] 退出前补发 2 条");
  });
});

describe("RoundOrchestrator (GATE-02, EGR-07, EGR-08, CMP-01, CMP-02)", () => {
  function setupOrchestrator(completeImpl: (req: ModelRequest) => Promise<ModelResponse>) {
    const clock = new FakeClock(2_000_000, 12);
    const { logger, logs, warns } = makeLogger();
    const { manager } = makeFakeConfigManager(
      JSON.stringify({
        sendPacingSeconds: 0,
        compact: { maxTokens: 2000, byModel: { p1: 1000 } },
      }),
      logger,
    );
    const store = new MemoryOutboxStore();
    const sessions = new MemorySessionStore();
    const sentPayloads: Record<string, unknown>[] = [];
    const outbox = new OutboxDispatcher({
      store,
      clock,
      logger,
      getPacingSec: () => 0,
      sender: async (rec) => {
        sentPayloads.push(rec.payload);
        return { kind: "sent" };
      },
    });
    const client: ModelClient = { complete: completeImpl };
    const breaker = new CircuitBreakerRegistry();
    const orchestrator = new RoundOrchestrator({
      modelClient: client,
      breaker,
      modelsConfig: TEST_MODELS,
      apiKeys: { p1: "k1", p2: "k2" },
      configManager: manager,
      sessionStore: sessions,
      outbox,
      clock,
      logger,
    });
    return { orchestrator, sessions, sentPayloads, logs, warns, clock, manager };
  }

  it("excludes master-only tools for non-master friend private (GATE-02) and blocks raw text egress", async () => {
    const calls: ModelRequest[] = [];
    const { orchestrator, sentPayloads } = setupOrchestrator(async (req) => {
      calls.push(req);
      return {
        text: "raw text should never leak",
        thinking: "secret thinking",
        toolCalls: [
          { id: "c1", name: "say_words", args: { messages: ["你好呀"] } },
          { id: "c2", name: "memory_write", args: {} },
        ],
      };
    });

    const result = await orchestrator.runRound({
      sessionKey: "qq:private:20002",
      chatKind: "private",
      persona: "默认",
      isMaster: false,
      isMandatoryAtTurn: true,
      isFreeTurn: false,
      userText: "你好",
    });

    expect(result.registeredToolNames).toEqual(["say_words", "say_media", "say_meme", "say_voice"]);
    expect(result.registeredToolNames).not.toContain("memory_write");
    expect(result.toolErrors).toContain("权限不足，无法调用主人专属工具");
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.text).toBe("你好呀");
  });

  it("nudges zero-egress once for @ mandatory turn only, never for free beat (EGR-08)", async () => {
    let atCalls = 0;
    const atSetup = setupOrchestrator(async () => {
      atCalls += 1;
      return { text: "forgot tool", toolCalls: [] };
    });
    const atRes = await atSetup.orchestrator.runRound({
      sessionKey: "qq:group:70001",
      chatKind: "group",
      groupId: "70001",
      persona: "默认",
      isMaster: false,
      isMandatoryAtTurn: true,
      isFreeTurn: false,
      userText: "@鱼 在吗",
    });
    expect(atRes.nudged).toBe(true);
    expect(atCalls).toBe(2);

    let freeCalls = 0;
    const freeSetup = setupOrchestrator(async () => {
      freeCalls += 1;
      return { text: "[潜水]", toolCalls: [] };
    });
    const freeRes = await freeSetup.orchestrator.runRound({
      sessionKey: "qq:group:70001",
      chatKind: "group",
      groupId: "70001",
      persona: "默认",
      isMaster: false,
      isMandatoryAtTurn: false,
      isFreeTurn: true,
      userText: "路过聊聊",
    });
    expect(freeRes.nudged).toBe(false);
    expect(freeCalls).toBe(1);
  });

  it("triggers compaction by threshold and falls back mechanically after 3 failed profile card attempts (CMP-01/02)", async () => {
    let cardCalls = 0;
    const { orchestrator, sessions, warns } = setupOrchestrator(async (req) => {
      if (req.messages[0]?.content.startsWith("请输出 JSON 剖面卡片")) {
        cardCalls += 1;
        return { text: "not valid json", toolCalls: [] };
      }
      return {
        text: "",
        toolCalls: [{ id: "e1", name: "say_words", args: { messages: ["收到"] } }],
        usage: { input: 600, cacheRead: 450 },
      };
    });

    await sessions.save({
      sessionKey: "qq:group:70001",
      persona: "默认",
      entries: Array.from({ length: 60 }, (_, idx) => ({
        id: `m${idx}`,
        role: "user" as const,
        sender: "u1",
        text: `第 ${idx} 条消息`,
        timestampMs: 1_000_000 + idx * 1000,
      })),
    });

    const res = await orchestrator.runRound({
      sessionKey: "qq:group:70001",
      chatKind: "group",
      groupId: "70001",
      persona: "默认",
      isMaster: true,
      isMandatoryAtTurn: true,
      isFreeTurn: false,
      userText: "触发换页",
    });

    expect(res.compacted).toBe(true);
    expect(res.compactionFallback).toBe(true);
    expect(cardCalls).toBe(3);
    expect(warns.some((w) => w.includes("换页摘要失败，降级机械换页 qq:group:70001"))).toBe(true);

    const after = await sessions.load("qq:group:70001");
    expect(after?.entries).toHaveLength(1);
    const compactedText = after?.entries[0]?.text ?? "";
    expect(compactedText).toContain("（前情 60 条");
    expect(compactedText).toContain("第 59 条消息");
    expect(compactedText).not.toContain("第 9 条消息");
  });

  it("rejects active @ mention when member is not in cached group list (EGR-07)", async () => {
    const { orchestrator, sentPayloads } = setupOrchestrator(async () => ({
      text: "",
      toolCalls: [
        { id: "m1", name: "say_words", args: { messages: ["叫你呢"], mentions: ["99999"] } },
      ],
    }));

    const res = await orchestrator.runRound({
      sessionKey: "qq:group:70001",
      chatKind: "group",
      groupId: "70001",
      persona: "默认",
      isMaster: false,
      isMandatoryAtTurn: false,
      isFreeTurn: true,
      userText: "hello",
      groupMembers: ["10001", "10002"],
    });

    expect(res.utterancesSent).toBe(0);
    expect(sentPayloads).toHaveLength(0);
    expect(res.toolErrors.some((e) => e.includes("不是本群成员"))).toBe(true);
  });
});

describe("InboundPipeline (meta_event, notice, friend /meta, coalesce, free beat)", () => {
  it("updates selfId, dispatches notices, keeps friend /meta silent, caches group members, and routes coalesce/free beats", async () => {
    const clock = new FakeClock(3_000_000, 12);
    const { logger } = makeLogger();
    const { manager } = makeFakeConfigManager(
      JSON.stringify({ privateWhitelist: ["20002"], sendPacingSeconds: 0 }),
      logger,
    );
    const store = new MemoryOutboxStore();
    const sessions = new MemorySessionStore();
    const notices: string[] = [];
    let memberFetches = 0;
    const sent: Record<string, unknown>[] = [];

    const transport: OneBotTransport = {
      callAction: async <T>() => ({}) as T,
      getGroupMemberList: async () => {
        memberFetches += 1;
        return ["10001", "20002"];
      },
      getGroupInfo: async () => ({ groupName: "测试群" }),
      isConnected: () => true,
    };

    const outbox = new OutboxDispatcher({
      store,
      clock,
      logger,
      getPacingSec: () => 0,
      sender: async (rec) => {
        sent.push(rec.payload);
        return { kind: "sent" };
      },
    });
    const orchestrator = new RoundOrchestrator({
      modelClient: {
        complete: async () => ({
          text: "",
          toolCalls: [{ id: `t-${clock.ms}`, name: "say_words", args: { messages: ["嗨"] } }],
        }),
      },
      breaker: new CircuitBreakerRegistry(),
      modelsConfig: TEST_MODELS,
      apiKeys: { p1: "k1" },
      configManager: manager,
      sessionStore: sessions,
      outbox,
      clock,
      logger,
    });

    const pipeline = new InboundPipeline({
      masterQq: "10001",
      groups: ["70001"],
      transport,
      configManager: manager,
      sessionStore: sessions,
      outbox,
      orchestrator,
      clock,
      random: { next: () => 0.5 },
      logger,
      onFriendRecall: () => {
        notices.push("friend_recall");
      },
      onGroupUpload: () => {
        notices.push("group_upload");
      },
      onPoke: () => {
        notices.push("poke");
      },
    });

    await pipeline.handleRawFrame(JSON.stringify({ post_type: "meta_event", self_id: 999000 }));
    expect(pipeline.getSelfId()).toBe("999000");

    await pipeline.handleRawFrame(
      JSON.stringify({ post_type: "notice", notice_type: "friend_recall" }),
    );
    await pipeline.handleRawFrame(
      JSON.stringify({ post_type: "notice", notice_type: "group_upload" }),
    );
    await pipeline.handleRawFrame(
      JSON.stringify({ post_type: "notice", notice_type: "notify", sub_type: "poke" }),
    );
    expect(notices).toEqual(["friend_recall", "group_upload", "poke"]);

    // GATE-02: whitelisted friend /meta is silently dropped
    const metaRes = await pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        user_id: 20002,
        message_id: 1,
        message: "/meta",
      }),
    );
    expect(metaRes.kind).toBe("command");
    expect(sent).toHaveLength(0);

    // Group @ queues into 15s coalesce window & caches group members once
    const atRes = await pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 70001,
        user_id: 20002,
        message_id: 2,
        time: 3000,
        message: [
          { type: "at", data: { qq: "999000" } },
          { type: "text", data: { text: "在吗" } },
        ],
      }),
    );
    expect(atRes.kind).toBe("queued_coalesce");
    expect(memberFetches).toBe(1);
    expect(pipeline.getCachedGroupMembers("70001")).toEqual(["10001", "20002"]);

    // Follow-up within coalesce window stays mandatory (C6)
    const followUp = await pipeline.handleRawFrame(
      JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 70001,
        user_id: 20002,
        message_id: 3,
        time: 3005,
        message: "补充一句",
      }),
    );
    expect(followUp.kind).toBe("queued_coalesce");
    expect(memberFetches).toBe(1);

    // Tick after 15s executes coalesced round
    const tickRes = await pipeline.tick(3_021_000);
    expect(tickRes.coalescedRuns).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe("Ops runner (CLI-01, CLI-02)", () => {
  function makeOpsPort(overrides?: {
    files?: Record<string, string>;
    env?: Record<string, string | undefined>;
    procs?: OpsProcessInfo[];
  }) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const files = overrides?.files ?? {};
    const port: OpsEnvironmentPort = {
      nodeVersion: "v22.14.0",
      env: overrides?.env ?? {
        ONEBOT_WS_URL: "ws://127.0.0.1:3001",
        ONEBOT_TOKEN: "",
        MASTER_QQ: "10001",
        GROUPS: "",
        PROTOCOL_QQ: "999000",
      },
      readText: (p) => files[p] ?? null,
      exists: (p) =>
        p === "node_modules" || p === ".env" || Object.prototype.hasOwnProperty.call(files, p),
      probeWs: async () => ({ ok: true, detail: "ok" }),
      probeCommand: async () => ({ ok: true, detail: "ok" }),
      detectRunningProcesses: async () => overrides?.procs ?? [],
      writeStdout: (l) => stdout.push(l),
      writeStderr: (l) => stderr.push(l),
    };
    return { port, stdout, stderr };
  }

  it("runs doctor returning exit 0 with summary line", async () => {
    const modelsJson = JSON.stringify({
      providers: { p1: { baseUrl: "https://example.com/v1", api: "openai-completions" } },
      models: { main: { provider: "p1", model: "m1" } },
    });
    const authJson = JSON.stringify({ p1: { type: "api_key", key: "sk-1234567890" } });
    const { port, stdout } = makeOpsPort({
      files: { "config/models.json": modelsJson, "config/auth.json": authJson },
    });
    const code = await runDoctorOps(port);
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe("全都齐了，npm start");
  });

  it("runs ping redacting keys and returning exit 1 on failure", async () => {
    const modelsJson = JSON.stringify({
      providers: { p1: { baseUrl: "https://example.com/v1", api: "openai-completions" } },
      models: { main: { provider: "p1", model: "m1" } },
    });
    const authJson = JSON.stringify({ p1: { type: "api_key", key: "sk-supersecret" } });
    const okRun = makeOpsPort({
      files: { "config/models.json": modelsJson, "config/auth.json": authJson },
    });
    const okCode = await runPingOps(okRun.port, {
      complete: async () => ({
        text: "pong",
        toolCalls: [],
        usage: { input: 5, cacheRead: 0, output: 2 },
      }),
    });
    expect(okCode).toBe(0);
    expect(okRun.stdout.join("\n")).toContain("已加载 14 字符 ← config/auth.json");
    expect(okRun.stdout.join("\n")).not.toContain("sk-supersecret");
    expect(okRun.stdout.at(-1)).toBe("✓ 通了");

    const failRun = makeOpsPort({
      files: { "config/models.json": modelsJson, "config/auth.json": authJson },
    });
    const failCode = await runPingOps(failRun.port, {
      complete: async () => {
        throw new Error("timeout");
      },
    });
    expect(failCode).toBe(1);
    expect(failRun.stdout.at(-1)).toBe("✗ 模型探测失败：timeout");
  });

  it("refuses host start when container fish is running", async () => {
    const { port, stderr } = makeOpsPort({
      procs: [{ kind: "container", pid: 42, label: "yugang-fish" }],
    });
    const code = await runStartPrecheck(port);
    expect(code).toBe(1);
    expect(stderr[0]).toContain("[鱼缸] ✗ 容器鱼在跑");
    expect(stderr[0]).toContain("var/fish.db 会撞号");
  });

  it("enforces compact:all live fish guard, --dry-run, --force, --only, and --best-effort", async () => {
    const sessionOps: CompactAllSessionOps = {
      listSessionKeys: async () => ["qq:group:1", "qq:group:2"],
      compactSession: async (key, { dryRun }) => {
        if (key === "qq:group:1") return dryRun ? "will_compact" : "compacted";
        return "failed";
      },
    };
    const running = [{ kind: "host" as const, pid: 100, label: "node" }];

    const guarded = makeOpsPort({ procs: running });
    expect(await runCompactAllOps(guarded.port, [], sessionOps)).toBe(1);
    expect(guarded.stderr[0]).toContain("docker compose stop fish");

    const dry = makeOpsPort({ procs: running });
    expect(await runCompactAllOps(dry.port, ["--dry-run", "--only=qq:group:1"], sessionOps)).toBe(
      0,
    );
    expect(dry.stdout.at(-1)).toBe(
      "[dry-run] 汇总：will_compact=1 / skipped=0 / failed=0（共 1 个）",
    );

    const forced = makeOpsPort({ procs: running });
    expect(await runCompactAllOps(forced.port, ["--force", "--best-effort"], sessionOps)).toBe(0);
    expect(forced.stderr[0]).toContain("已按 --force 绕过活鱼护栏");
    expect(forced.stdout.at(-1)).toBe("汇总：compacted=1 / skipped=0 / failed=1（共 2 个）");
  });
});
