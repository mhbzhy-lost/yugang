import { describe, expect, it, vi } from "vitest";
import { DrawRunner, type LocalDrawLlmPort } from "../src/app/draw_runner.ts";
import {
  MemeSlangRunner,
  SLANG_ENRICH_TIMEOUT_MS,
  openSlangStoreSafely,
  runMemesCli,
  runSlangCli,
} from "../src/app/meme_slang_runner.ts";
import { NewsRunner, runSmokeNewsCli } from "../src/app/news_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { ScreenshotRunner } from "../src/app/screenshot_runner.ts";
import { DRAW_MESSAGES } from "../src/domain/draw_policy.ts";
import { DRAW_REMOTE_MESSAGES } from "../src/domain/draw_remote_policy.ts";
import {
  DEFAULT_DRAW_REMOTE_CONFIG,
  DEFAULT_NEWS_CONFIG,
  DEFAULT_SLANG_CONFIG,
} from "../src/domain/fish_config_ext.ts";
import {
  MEME_COOLDOWN_REPLY,
  MEME_NO_MATCH_REPLY,
  formatMemeSentReply,
} from "../src/domain/meme_slang_policy.ts";
import { NEWS_SECTION_SPACING_MS } from "../src/domain/news_policy.ts";
import type { Clock, Logger, OutboxRecord, OutboxStore } from "../src/domain/ports.ts";
import type { HotlistItem, MemeRecord, SlangEntry } from "../src/domain/ports_ext.ts";
import {
  SCREENSHOT_COMMAND_MESSAGES,
  SCREENSHOT_TOOL_MESSAGES,
} from "../src/domain/screenshot_policy.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]);

function makeClock(initialMs = 1_766_620_800_000): { clock: Clock; advance: (ms: number) => void } {
  let now = initialMs;
  return {
    clock: {
      nowMs: () => now,
      localHour: () => 10,
      formatLocal: (ms) => new Date(ms).toISOString(),
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

function makeLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return { logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} }, warnings };
}

function makeOutbox(clock: Clock): {
  dispatcher: OutboxDispatcher;
  records: OutboxRecord[];
  sent: OutboxRecord[];
} {
  const records: OutboxRecord[] = [];
  const sent: OutboxRecord[] = [];
  const sentKeys = new Set<string>();
  const store: OutboxStore = {
    enqueue: async (items) => {
      records.push(...items);
    },
    listBySession: async (k) => records.filter((r) => r.sessionKey === k),
    listAllSessions: async () => [...new Set(records.map((r) => r.sessionKey))],
    markInflight: async () => {},
    remove: async (id) => {
      const i = records.findIndex((r) => r.id === id);
      if (i >= 0) records.splice(i, 1);
    },
    hasSentKey: async (k) => sentKeys.has(k),
    recordSentKey: async (k) => {
      sentKeys.add(k);
    },
  };
  return {
    dispatcher: new OutboxDispatcher({
      store,
      clock,
      logger: makeLogger().logger,
      getPacingSec: () => 5,
      sender: async (r) => {
        sent.push(r);
        return { kind: "sent" };
      },
    }),
    records,
    sent,
  };
}

describe("ScreenshotRunner", () => {
  it("shares single-flight lock & 30s cooldown, exempts master, handles truncation & cleanup", async () => {
    const { clock, advance } = makeClock();
    const { dispatcher, records, sent } = makeOutbox(clock);
    const deleted: string[] = [];
    let releaseRender!: () => void;
    const gate = new Promise<void>((r) => {
      releaseRender = r;
    });
    let renderCall = 0;

    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async () => {
          if (++renderCall === 1) await gate;
          return { png: PNG, truncated: true };
        },
        renderMarkdown: async () => ({ png: PNG, truncated: false }),
      },
      messages: {
        collectMessages: async ({ count }) =>
          Array.from({ length: count }, (_, i) => ({
            id: String(i + 1),
            sender: "alice",
            text: `m${i + 1}`,
            timestampMs: clock.nowMs(),
          })),
      },
      artifacts: {
        savePng: async (_g, _png, ts) => `gen/${ts}-abcdef12.png`,
        listArtifacts: async () => [
          { name: "1700000000000-00000001.png", mtimeMs: clock.nowMs() - 8 * 86_400_000 },
          { name: "1700000000000-00000002.png", mtimeMs: clock.nowMs() - 86_400_000 },
          { name: "keep-me.png", mtimeMs: clock.nowMs() - 30 * 86_400_000 },
        ],
        deleteArtifact: async (name) => {
          deleted.push(name);
        },
      },
      outbox: dispatcher,
      clock,
      logger: makeLogger().logger,
      getConfig: () => ({ enabled: true, configured: true, cooldownSeconds: 30, maxMessages: 12 }),
    });

    const p1 = runner.handleCommand({
      sessionKey: "qq:group:1001",
      triggerMessageId: "99",
      rawText: "/截图 2",
      isMaster: false,
    });
    const busy = await runner.handleTool({
      sessionKey: "qq:group:1001",
      isMaster: false,
      windowIds: new Set(["1"]),
      recentIds: new Set(),
      recalledIds: new Set(),
    });
    expect(busy.ok).toBe(false);
    expect(busy.reply).toBe(SCREENSHOT_TOOL_MESSAGES.busy);

    releaseRender();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(r1.truncated).toBe(true);
    expect(records.some((r) => r.payload.text === SCREENSHOT_COMMAND_MESSAGES.truncated)).toBe(
      true,
    );
    expect(deleted).toEqual(["1700000000000-00000001.png"]);

    const cd = await runner.handleTool({
      sessionKey: "qq:group:1001",
      isMaster: false,
      windowIds: new Set(["1"]),
      recentIds: new Set(),
      recalledIds: new Set(),
    });
    expect(cd.code).toBe("cooldown");

    const master = await runner.handleTool({
      sessionKey: "qq:group:1001",
      isMaster: true,
      anchorMessageId: "[m:1]",
      windowIds: new Set(["1"]),
      recentIds: new Set(),
      recalledIds: new Set(),
    });
    expect(master.ok).toBe(true);
    expect(master.notice).toBe(SCREENSHOT_TOOL_MESSAGES.truncated);

    advance(31_000);
    const after = await runner.handleTool({
      sessionKey: "qq:group:1001",
      isMaster: false,
      windowIds: new Set(["1"]),
      recentIds: new Set(),
      recalledIds: new Set(),
    });
    expect(after.ok).toBe(true);
  });

  it("aborts cleanly on shutdown without enqueueing or setting cooldown", async () => {
    const { clock } = makeClock();
    const { dispatcher, records, sent } = makeOutbox(clock);
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async () => ({ png: PNG, truncated: false }),
        renderMarkdown: async () => ({ png: PNG, truncated: false }),
      },
      messages: { collectMessages: async () => [] },
      artifacts: { savePng: async () => "gen/x.png" },
      outbox: dispatcher,
      clock,
      logger: makeLogger().logger,
      getConfig: () => ({ enabled: true, configured: true, cooldownSeconds: 30 }),
      isShuttingDown: () => true,
    });
    const res = await runner.handleCommand({
      sessionKey: "qq:group:1002",
      triggerMessageId: "1",
      rawText: "/截图",
      isMaster: false,
    });
    expect(res.aborted).toBe(true);
    expect(records).toHaveLength(0);
    expect(runner.getLastCooldownMs("1002")).toBeUndefined();
  });
});

describe("DrawRunner", () => {
  it("handles /draw global single-flight, character LoRA merging, and /draw-direct", async () => {
    const { clock } = makeClock();
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((r) => {
      releasePoll = r;
    });
    let calls = 0;
    const workflows: Record<string, unknown>[] = [];
    const localLlm: LocalDrawLlmPort = {
      plan: async (req) => ({
        workflow: { mode: req.mode, prompt: req.prompt, pos: req.pos ?? "" },
      }),
      resetSession: vi.fn(),
    };
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async (wf) => {
          workflows.push(wf);
          return { promptId: `p-${++calls}` };
        },
        pollHistory: async () => {
          if (calls === 1) await pollGate;
          return { done: true, imageBytes: PNG };
        },
      },
      localLlm,
      remoteClient: { generate: async () => ({ imageBytes: PNG, mime: "image/png" }) },
      clock,
      logger: makeLogger().logger,
      getLocalConfig: () => ({
        enabled: true,
        comfyUiUrl: "http://127.0.0.1:8188",
        localLlmUrl: "http://127.0.0.1:8080",
        drawGroups: ["1001"],
        pollIntervalMs: 0,
      }),
      getRemoteConfig: () => DEFAULT_DRAW_REMOTE_CONFIG,
      saveGeneratedImage: async (_s, _b, _m, src) => `gen/${src}.png`,
    });

    const p1 = runner.handleLocalCommand({
      sessionKey: "qq:group:1001",
      rawText: "/draw 一只猫",
      isMaster: false,
      characterCards: [
        { fileName: "miku.png", sizeBytes: 1024, loraName: "miku_lora", visualTags: ["blue hair"] },
        {
          fileName: "miku2.png",
          sizeBytes: 1024,
          loraName: "miku_lora",
          visualTags: ["twintails"],
        },
      ],
    });
    const busy = await runner.handleLocalCommand({
      sessionKey: "qq:group:1001",
      rawText: "/draw-direct pos: 1girl",
      isMaster: true,
    });
    expect(busy.code).toBe("busy");
    expect(busy.reply).toBe(DRAW_MESSAGES.busy);

    releasePoll();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(r1.loras).toEqual([{ name: "miku_lora", weight: 0.45 }]);
    expect(r1.visualTags).toEqual(["blue hair", "twintails"]);
    expect(workflows[0]).toMatchObject({ characterLoras: [{ name: "miku_lora", weight: 0.45 }] });

    const r2 = await runner.handleLocalCommand({
      sessionKey: "qq:group:1001",
      rawText: "/draw-direct pos: 1girl, smile neg: bad hands",
      isMaster: true,
    });
    expect(r2.ok).toBe(true);
    expect(r2.ref).toBe("gen/local.png");
  });

  it("enforces draw_remote 6-step precheck, single-flight, round dedupe, and failure triage", async () => {
    const { clock } = makeClock();
    let mode: "400" | "500" = "400";
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "1" }),
        pollHistory: async () => ({ done: true, imageBytes: PNG }),
      },
      remoteClient: {
        generate: async () => {
          if (mode === "400")
            throw Object.assign(new Error("bad req apiKey=sk-secret123456"), { status: 400 });
          throw Object.assign(new Error("gateway timeout Bearer tok-abc123"), { status: 504 });
        },
      },
      clock,
      logger: makeLogger().logger,
      getLocalConfig: () => ({ enabled: false }),
      getRemoteConfig: () => ({ ...DEFAULT_DRAW_REMOTE_CONFIG, provider: "gemini" }),
    });

    const badAspect = runner.submitDrawRemote({
      sessionKey: "qq:group:1",
      roundId: "r1",
      prompt: "sunset",
      aspectRatio: "9:19.5",
    });
    expect(badAspect.ok).toBe(false);
    if (!badAspect.ok) {
      expect(badAspect.code).toBe("unsupported_aspect_ratio");
      expect(badAspect.locksRound).toBe(false);
    }

    expect(
      runner.submitDrawRemote({
        sessionKey: "qq:group:1",
        roundId: "r1",
        prompt: "x",
        refs: [{ ref: "inbound/a.gif", bytes: GIF }],
      }).ok,
    ).toBe(false);

    const accepted = runner.submitDrawRemote({
      sessionKey: "qq:group:1",
      roundId: "r1",
      prompt: "sunset",
      aspectRatio: "9:16",
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.message).toBe(DRAW_REMOTE_MESSAGES.accepted("gemini"));

    const dup = runner.submitDrawRemote({
      sessionKey: "qq:group:1",
      roundId: "r1",
      prompt: "another",
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("group_busy");

    const o400 = await accepted.taskPromise;
    expect(o400.ok).toBe(false);
    if (!o400.ok) {
      expect(o400.submitted).toBe(false);
      expect(o400.retryable).toBe(true);
      expect(o400.sanitizedMessage).not.toContain("sk-secret123456");
    }

    mode = "500";
    const sub2 = runner.submitDrawRemote({
      sessionKey: "qq:group:1",
      roundId: "r2",
      prompt: "ocean",
    });
    expect(sub2.ok).toBe(true);
    if (!sub2.ok) return;
    const o500 = await sub2.taskPromise;
    expect(o500.ok).toBe(false);
    if (!o500.ok) {
      expect(o500.submitted).toBe(true);
      expect(o500.retryable).toBe(false);
      expect(o500.sanitizedMessage).not.toContain("tok-abc123");
    }
  });
});

describe("MemeSlangRunner & CLIs", () => {
  it("double-checks meme cooldown, records sent hash safely, handles ingest & slang degraded open", async () => {
    const { clock, advance } = makeClock();
    const { logger, warnings } = makeLogger();
    const sent: string[] = [];
    const recorded: { path: string }[] = [];
    const cleaned: string[] = [];
    const meme: MemeRecord = {
      id: "m1",
      path: "memes/happy.png",
      caption: "开心猫猫",
      tags: ["开心"],
      emotion: "开心",
    };
    const slangEntries: SlangEntry[] = [
      { id: "s1", term: "破防", meaning: "心理防线被突破", updatedAtMs: clock.nowMs() },
    ];
    let syncTimeoutSeen = 0;

    expect(
      await openSlangStoreSafely(async () => {
        throw new Error("sqlite corrupt");
      }, logger),
    ).toBeNull();
    expect(warnings).toHaveLength(1);

    const runner = new MemeSlangRunner({
      memes: {
        search: async () => [meme],
        getStats: async () => ({ total: 10, inboxCount: 2 }),
        getReport: async (days) => ({ days, hitRate: 0.8 }),
        recordSent: async (_g, path) => {
          recorded.push({ path });
        },
      },
      slang: {
        search: async () => slangEntries,
        upsert: async () => {},
        getStats: async () => ({ total: 1, pendingMisses: 0 }),
      },
      clock,
      logger,
      getCooldownMinutes: () => 8,
      getSlangConfig: () => DEFAULT_SLANG_CONFIG,
      sendMemeToGroup: async (_g, r) => {
        sent.push(r.path);
      },
      computeHash: async () => {
        throw new Error("hash error ignored");
      },
      runIngestJob: async () => ({ added: 1, duplicates: 0, updated: 0, removed: 0, failed: 0 }),
      cleanupIngestManifest: async (g) => {
        cleaned.push(g);
      },
      runSlangSyncJob: async ({ enrichTimeoutMs }) => {
        syncTimeoutSeen = enrichTimeoutMs;
        return { synced: 3 };
      },
    });

    const m1 = await runner.sayMeme({ groupId: "g1", query: "开心" });
    expect(m1.ok).toBe(true);
    expect(m1.reply).toBe(formatMemeSentReply("开心猫猫"));
    expect(sent).toEqual(["memes/happy.png"]);
    expect(recorded).toHaveLength(1);
    expect((await runner.sayMeme({ groupId: "g1", query: "开心" })).reply).toBe(
      MEME_COOLDOWN_REPLY,
    );

    advance(9 * 60_000);
    expect((await runner.sayMeme({ groupId: "g1", query: "不存在的词" })).reply).toBe(
      MEME_NO_MATCH_REPLY,
    );
    expect(runner.dispatchMemeIngest("g1", { task: "入库", fromInbox: true }, false).ok).toBe(
      false,
    );

    const ing = runner.dispatchMemeIngest(
      "g1",
      { task: "入库", refs: ["inbound/a.png"], roundInboundRefs: ["inbound/a.png"] },
      false,
    );
    expect(ing.ok).toBe(true);
    if (ing.ok)
      expect(await ing.taskPromise).toEqual({
        added: 1,
        duplicates: 0,
        updated: 0,
        removed: 0,
        failed: 0,
      });
    expect(cleaned).toEqual(["g1"]);

    expect((await runner.slangLookup("破防")).entries[0]?.term).toBe("破防");
    expect(await runner.runScheduledSlangSync()).toEqual({ ok: true, synced: 3 });
    expect(syncTimeoutSeen).toBe(SLANG_ENRICH_TIMEOUT_MS);

    const out: string[] = [];
    expect(
      await runMemesCli(["--report", "--days", "7", "--json"], {
        store: {
          getStats: async () => ({ total: 10, inboxCount: 2 }),
          getReport: async (days) => ({ days, hitRate: 0.8 }),
        },
        writeStdout: (s) => out.push(s),
        writeStderr: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(out[0] ?? "{}")).toEqual({ days: 7, hitRate: 0.8 });
    expect(
      await runMemesCli(["--delete"], {
        store: { getStats: async () => ({ total: 0, inboxCount: 0 }) },
        writeStdout: () => {},
        writeStderr: () => {},
      }),
    ).toBe(1);

    const slangOut: string[] = [];
    expect(
      await runSlangCli(["--stats"], {
        store: {
          search: async () => [],
          upsert: async () => {},
          getStats: async () => ({ total: 5, pendingMisses: 1 }),
        },
        writeStdout: (s) => slangOut.push(s),
        writeStderr: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(slangOut[0] ?? "{}")).toEqual({ total: 5, pendingMisses: 1 });
  });
});

describe("NewsRunner & runSmokeNewsCli", () => {
  it("fetches hotlists, assembles digest with 60cp cap & sourceRef URLs, enqueues at 3000ms spacing", async () => {
    const { clock } = makeClock();
    const { dispatcher, records, sent } = makeOutbox(clock);
    const itemsBySource: Record<string, HotlistItem[]> = {
      github: [
        {
          ref: "ai-1",
          source: "github",
          title: "New open AI tool",
          url: "https://example.com/ai-1",
          publishedAtMs: clock.nowMs(),
        },
      ],
      ithome: [
        {
          ref: "tech-1",
          source: "ithome",
          title: "Tech release",
          url: "https://example.com/tech-1",
        },
      ],
    };
    const runner = new NewsRunner({
      hotlist: { fetchSource: async (source) => itemsBySource[source] ?? [] },
      writer: {
        writeSections: async () => [
          {
            topic: "AI",
            items: [
              { summary: "开源工具发布".repeat(10), sourceRef: "ai-1" },
              { summary: "伪造", sourceRef: "bad" },
            ],
          },
          { topic: "空板块", items: [{ summary: "丢弃", sourceRef: "missing" }] },
          { topic: "科技数码", items: [{ summary: "新品发布", sourceRef: "tech-1" }] },
        ],
      },
      outbox: dispatcher,
      clock,
      logger: makeLogger().logger,
      getConfig: () => ({
        ...DEFAULT_NEWS_CONFIG,
        targetGroup: "88888",
        topics: [
          { name: "AI", sources: ["github"], prioritySources: ["github"], maxOutput: 4 },
          { name: "科技数码", sources: ["ithome"], maxOutput: 2 },
        ],
      }),
      getAllowedGroups: () => new Set(["88888"]),
    });

    const res = await runner.runDailyBroadcast();
    expect(res.ok).toBe(true);
    expect(res.spacingMs).toBe(NEWS_SECTION_SPACING_MS);
    expect(res.enqueuedCount).toBe(2);
    expect(res.links).toEqual(["https://example.com/ai-1", "https://example.com/tech-1"]);
    expect(sent[0]?.overrideSpacingMs).toBe(3000);
    expect(records[0]?.overrideSpacingMs).toBe(3000);

    const jsonl: string[] = [];
    const code = await runSmokeNewsCli(["N1"], {
      cases: [
        { id: "N1", run: async () => ({ ok: true, evidence: { count: 2 } }) },
        { id: "N2", run: async () => ({ ok: false }) },
      ],
      writeJsonl: (l) => jsonl.push(l),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(JSON.parse(jsonl[0] ?? "{}")).toEqual({ id: "N1", ok: true, evidence: { count: 2 } });
  });
});
