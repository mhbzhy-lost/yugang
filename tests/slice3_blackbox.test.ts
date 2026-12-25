import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrowserSidecarGuard } from "../src/adapters/browser_sidecar.ts";
import { RendererQueueGuard } from "../src/adapters/renderer_sidecar.ts";
import { BrowserRunner } from "../src/app/browser_runner.ts";
import { DrawRunner } from "../src/app/draw_runner.ts";
import { MemeSlangRunner, runMemesCli, runSlangCli } from "../src/app/meme_slang_runner.ts";
import { NewsRunner, runSmokeNewsCli } from "../src/app/news_runner.ts";
import {
  runBrowserLoginCli,
  runCredsCli,
  runQuotaCli,
  runTtsCli,
} from "../src/app/ops_ext_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { ScreenshotRunner } from "../src/app/screenshot_runner.ts";
import { validateBrowserActionRequest } from "../src/domain/browser_policy.ts";
import { DEFAULT_FISH_CONFIG, validateFishConfig } from "../src/domain/fish_config.ts";
import { NEWS_SECTION_SPACING_MS, assembleNewsSections } from "../src/domain/news_policy.ts";
import { validateComposeTopology } from "../src/domain/ops_ext_policy.ts";
import type { Clock, Logger, OutboxRecord, OutboxStore } from "../src/domain/ports.ts";
import type { OpsExtEnvPort } from "../src/domain/ports_ext.ts";

interface VectorEntry {
  id: string;
  domain: string;
  description: string;
  input: Record<string, unknown>;
  expected: string[];
}

const repoRoot = path.resolve(import.meta.dirname, "..");
const vectorsPath = path.join(repoRoot, "spec", "vectors", "slice3_blackbox_vectors.json");
const VECTORS = (JSON.parse(fs.readFileSync(vectorsPath, "utf8")) as { vectors: VectorEntry[] })
  .vectors;
const VECTOR_IDS = new Set(VECTORS.map((v) => v.id));

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function makeClock(initialMs = 1_766_640_000_000) {
  let now = initialMs;
  const clock: Clock = {
    nowMs: () => now,
    localHour: () => 10,
    formatLocal: (ms) => new Date(ms).toISOString(),
  };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeLogger(): Logger {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function makeOutbox(clock: Clock) {
  const records: OutboxRecord[] = [];
  const sentKeys = new Set<string>();
  const store: OutboxStore = {
    enqueue: async (items) => {
      records.push(...items);
    },
    listBySession: async (sk) => records.filter((r) => r.sessionKey === sk),
    listAllSessions: async () => [...new Set(records.map((r) => r.sessionKey))],
    markInflight: async () => {},
    remove: async (id) => {
      const idx = records.findIndex((r) => r.id === id);
      if (idx !== -1) records.splice(idx, 1);
    },
    hasSentKey: async (key) => sentKeys.has(key),
    recordSentKey: async (key) => {
      sentKeys.add(key);
    },
  };
  const sent: OutboxRecord[] = [];
  const outbox = new OutboxDispatcher({
    store,
    clock,
    logger: makeLogger(),
    getPacingSec: () => 6,
    sender: async (r) => {
      sent.push(r);
      return { kind: "sent" };
    },
    scheduleTimer: () => ({}),
    cancelTimer: () => {},
  });
  return { outbox, records, sent };
}

function makeOpsExtEnv(
  initialFiles: Record<string, string> = {},
  envVars: Record<string, string> = {},
) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const modes = new Map<string, number>();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const port: OpsExtEnvPort = {
    env: { ...envVars },
    readText: (p) => files.get(p) ?? null,
    writeText: (p, content, mode) => {
      files.set(p, content);
      if (mode !== undefined) modes.set(p, mode);
    },
    exists: (p) => files.has(p),
    remove: (p) => {
      files.delete(p);
    },
    probeHttp: async () => ({ ok: true, status: 200, body: "{}" }),
    writeStdout: (line) => stdout.push(line),
    writeStderr: (line) => stderr.push(line),
  };
  return { port, files, modes, stdout, stderr };
}

const COVERED_IDS: string[] = [];
const track = (id: string) => {
  COVERED_IDS.push(id);
  return `blackbox:${id}`;
};

describe("slice3 blackbox vector acceptance (28 vectors)", () => {
  it("spec coverage S1: all 28 slice3 vector ids exist", () => {
    expect(VECTORS.length).toBe(28);
    expect(VECTOR_IDS.size).toBe(28);
  });

  it(track("SHOT-01"), async () => {
    const { clock } = makeClock();
    const { outbox, sent } = makeOutbox(clock);
    const collected: Record<string, unknown>[] = [];
    const rendered: Record<string, unknown>[] = [];
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async (payload) => {
          rendered.push(payload);
          return { png: PNG_MAGIC, truncated: false };
        },
        renderMarkdown: async () => ({ png: PNG_MAGIC, truncated: false }),
      },
      messages: {
        collectMessages: async (req) => {
          collected.push(req);
          return [{ id: "1", sender: "a", text: "hi", timestampMs: clock.nowMs() }];
        },
      },
      artifacts: { savePng: async () => "out/shot-1.png" },
      outbox,
      clock,
      logger: makeLogger(),
      getConfig: () => ({
        enabled: true,
        configured: true,
        maxMessages: 12,
        cooldownSeconds: 30,
        defaultTheme: "light",
      }),
    });
    const res = await runner.handleCommand({
      sessionKey: "qq:group:70001",
      triggerMessageId: "cmd-99",
      rawText: "/截图",
      isMaster: false,
    });
    expect(res.ok).toBe(true);
    expect(collected[0]).toMatchObject({ groupId: "70001", count: 5, excludeMessageId: "cmd-99" });
    expect(rendered[0]).toMatchObject({ groupId: "70001", theme: "light" });
    expect(sent.some((r) => r.payload.imagePath === "out/shot-1.png")).toBe(true);
    expect(runner.getLastCooldownMs("70001")).toBe(clock.nowMs());
  });

  it(track("SHOT-02"), async () => {
    const { clock } = makeClock();
    const { outbox } = makeOutbox(clock);
    let renderCalls = 0;
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async () => {
          renderCalls += 1;
          return { png: PNG_MAGIC, truncated: false };
        },
        renderMarkdown: async () => ({ png: PNG_MAGIC, truncated: false }),
      },
      messages: { collectMessages: async () => [] },
      artifacts: { savePng: async () => "out/x.png" },
      outbox,
      clock,
      logger: makeLogger(),
      getConfig: () => ({
        enabled: true,
        configured: true,
        maxMessages: 12,
        cooldownSeconds: 30,
        defaultTheme: "light",
      }),
    });
    const res = await runner.handleCommand({
      sessionKey: "qq:group:70001",
      triggerMessageId: "cmd-100",
      rawText: "/截图 16 深色",
      isMaster: false,
    });
    expect(res.ok).toBe(false);
    expect(renderCalls).toBe(0);
    expect(runner.getLastCooldownMs("70001")).toBeUndefined();
    expect(res.reply).toBe(
      "用法：/截图 [条数 1-15] [浅色|深色]（或 /screenshot）。引用回复某条消息时从那条开始截，不带条数截 1 条；不引用则截最近几条，不带条数截 5 条。",
    );
  });

  it(track("SHOT-03"), async () => {
    const { clock, advance } = makeClock();
    const { outbox } = makeOutbox(clock);
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async () => ({ png: PNG_MAGIC, truncated: false }),
        renderMarkdown: async () => ({ png: PNG_MAGIC, truncated: false }),
      },
      messages: {
        collectMessages: async () => [{ id: "1", sender: "a", text: "hi", timestampMs: 1 }],
      },
      artifacts: { savePng: async () => "out/s.png" },
      outbox,
      clock,
      logger: makeLogger(),
      getConfig: () => ({
        enabled: true,
        configured: true,
        maxMessages: 12,
        cooldownSeconds: 30,
        defaultTheme: "light",
      }),
    });
    const r1 = await runner.handleCommand({
      sessionKey: "qq:group:70001",
      triggerMessageId: "m1",
      rawText: "/截图 3",
      isMaster: false,
    });
    expect(r1.ok).toBe(true);
    const firstCooldown = runner.getLastCooldownMs("70001");
    advance(10_000);
    const r2 = await runner.handleTool({
      sessionKey: "qq:group:70001",
      isMaster: false,
      windowIds: new Set(["1"]),
      recentIds: new Set(),
      recalledIds: new Set(),
    });
    expect(r2.ok).toBe(false);
    expect(r2.reply).toContain("20");
    advance(2_000);
    const r3 = await runner.handleCommand({
      sessionKey: "qq:group:70001",
      triggerMessageId: "m3",
      rawText: "/截图 3",
      isMaster: true,
    });
    expect(r3.ok).toBe(true);
    expect(runner.getLastCooldownMs("70001")).toBe(firstCooldown);
  });

  it(track("SHOT-04"), async () => {
    const { clock } = makeClock();
    const { outbox } = makeOutbox(clock);
    let renderCalls = 0;
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "chromium-cdp", authConfigured: true }),
        renderQqMessages: async () => {
          renderCalls += 1;
          return { png: PNG_MAGIC, truncated: false };
        },
        renderMarkdown: async () => ({ png: PNG_MAGIC, truncated: false }),
      },
      messages: { collectMessages: async () => [] },
      artifacts: { savePng: async () => "out/x.png" },
      outbox,
      clock,
      logger: makeLogger(),
      getConfig: () => ({
        enabled: true,
        configured: true,
        maxMessages: 12,
        cooldownSeconds: 30,
        defaultTheme: "light",
      }),
    });
    const res = await runner.handleTool({
      sessionKey: "qq:group:70001",
      isMaster: false,
      anchorMessageId: "999999999",
      windowIds: new Set(["100", "101"]),
      recentIds: new Set(["102"]),
      recalledIds: new Set(),
    });
    expect(res.ok).toBe(false);
    expect(renderCalls).toBe(0);
  });

  it(track("SHOT-05"), async () => {
    const guard = new RendererQueueGuard("valid-token", 4);
    expect(guard.health().ok).toBe(true);
    expect(guard.enqueue(undefined, async () => "no").status).toBe(401);
    const releases: Array<() => void> = [];
    const results = [];
    for (let i = 0; i < 6; i++) {
      const r = guard.enqueue(
        "Bearer valid-token",
        () => new Promise<number>((resolve) => releases.push(() => resolve(i))),
      );
      results.push(r);
    }
    expect(results.slice(0, 5).every((r) => r.status === 200)).toBe(true);
    expect(results[5]?.status).toBe(429);
    const all = Promise.all(
      results.slice(0, 5).map((r) => (r.status === 200 ? r.promise : Promise.resolve())),
    );
    for (let i = 0; i < 5; i++) {
      while (releases.length === 0) await new Promise((r) => setTimeout(r, 0));
      releases.shift()?.();
    }
    await all;
  });

  it(track("DRAW-01"), async () => {
    const { clock } = makeClock();
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "p1" }),
        pollHistory: async () => ({ done: true, imageBytes: PNG_MAGIC }),
      },
      localLlm: {
        plan: async () => ({ workflow: { test: true } }),
        resetSession: () => {},
      },
      remoteClient: { generate: async () => ({ imageBytes: PNG_MAGIC, mime: "image/png" }) },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({
        enabled: true,
        comfyUiUrl: "http://127.0.0.1:8188",
        localLlmUrl: "http://127.0.0.1:8080",
        drawGroups: ["70001"],
        pollIntervalMs: 0,
      }),
      getRemoteConfig: () => DEFAULT_FISH_CONFIG.drawRemote,
    });
    const r1 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70001",
      rawText: "/draw 一只猫",
      isMaster: false,
    });
    expect(r1.ok).toBe(true);
    const r2 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70002",
      rawText: "/draw 一只猫",
      isMaster: false,
    });
    expect(r2.ok).toBe(false);
    const r3 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70002",
      rawText: "/draw 一只猫",
      isMaster: true,
    });
    expect(r3.ok).toBe(true);
  });

  it(track("DRAW-02"), async () => {
    const { clock } = makeClock();
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "p2" }),
        pollHistory: async () => ({ done: true, imageBytes: PNG_MAGIC }),
      },
      localLlm: {
        plan: async () => ({ workflow: { direct: true } }),
        resetSession: () => {},
      },
      remoteClient: { generate: async () => ({ imageBytes: PNG_MAGIC, mime: "image/png" }) },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({
        enabled: true,
        comfyUiUrl: "http://127.0.0.1:8188",
        localLlmUrl: "http://127.0.0.1:8080",
        pollIntervalMs: 0,
      }),
      getRemoteConfig: () => DEFAULT_FISH_CONFIG.drawRemote,
    });
    const r1 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70001",
      rawText: "/draw-direct pos: 1girl",
      isMaster: false,
    });
    expect(r1.handled).toBe(false);
    const r2 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70001",
      rawText: "/draw-direct neg: bad hands",
      isMaster: true,
    });
    expect(r2.ok).toBe(false);
    expect(r2.code).toBe("direct_usage");
    const r3 = await runner.handleLocalCommand({
      sessionKey: "qq:group:70001",
      rawText: "/draw-direct pos: 1girl, smile neg: lowres",
      isMaster: true,
    });
    expect(r3.ok).toBe(true);
  });

  it(track("DRAW-03"), async () => {
    const { clock } = makeClock();
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => {
          throw new Error("should not call");
        },
        pollHistory: async () => ({ done: false }),
      },
      localLlm: { plan: async () => ({ workflow: {} }), resetSession: () => {} },
      remoteClient: { generate: async () => ({ imageBytes: PNG_MAGIC, mime: "image/png" }) },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({
        enabled: true,
        comfyUiUrl: "http://192.168.1.50:8188",
        localLlmUrl: "http://127.0.0.1:8080",
      }),
      getRemoteConfig: () => DEFAULT_FISH_CONFIG.drawRemote,
    });
    const res = await runner.handleLocalCommand({
      sessionKey: "qq:group:70001",
      rawText: "/draw 风景",
      isMaster: true,
    });
    expect(res.ok).toBe(false);
    expect(res.reply).toBe(
      "未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。",
    );
  });

  it(track("DRAW-04"), () => {
    const res = validateFishConfig({
      drawMainBackend: "anima3.8b-wan",
      drawRemote: { enabled: true, provider: "qwen", apiKey: "sk-should-be-rejected" },
      gifAutoCollect: false,
    });
    expect(res.config.drawMainBackend).toBe("anima3.8b-wan");
    expect(res.warnings.some((w) => w.includes("drawRemote") && w.includes("apiKey"))).toBe(true);
    const badBackend = validateFishConfig({ drawMainBackend: "nonexistent-backend" });
    expect(badBackend.warnings.some((w) => w.includes("drawMainBackend"))).toBe(true);
  });

  it(track("DRAW-05"), () => {
    const { clock } = makeClock();
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "p" }),
        pollHistory: async () => ({ done: false }),
      },
      remoteClient: { generate: async () => ({ imageBytes: PNG_MAGIC, mime: "image/png" }) },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({ enabled: false }),
      getRemoteConfig: () => ({
        ...DEFAULT_FISH_CONFIG.drawRemote,
        enabled: true,
        provider: "gemini",
      }),
    });
    const r1 = runner.submitDrawRemote({
      sessionKey: "qq:group:70001",
      roundId: "r1",
      prompt: "wallpaper",
      aspectRatio: "9:19.5",
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.submitted).toBe(false);
      expect(r1.locksRound).toBe(false);
      expect(r1.message).toContain("9:16");
    }
    const r2 = runner.submitDrawRemote({
      sessionKey: "qq:group:70001",
      roundId: "r1",
      prompt: "redraw",
      refs: [
        { ref: "inbound/sample.gif", bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) },
      ],
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.submitted).toBe(false);
  });

  it(track("DRAW-06"), () => {
    const { clock } = makeClock();
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "p" }),
        pollHistory: async () => ({ done: false }),
      },
      remoteClient: { generate: async () => ({ imageBytes: PNG_MAGIC, mime: "image/png" }) },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({ enabled: false }),
      getRemoteConfig: () => ({
        ...DEFAULT_FISH_CONFIG.drawRemote,
        enabled: true,
        provider: "qwen",
      }),
    });
    const res = runner.submitDrawRemote({
      sessionKey: "qq:group:70001",
      roundId: "r2",
      prompt: "test",
      refs: ["a", "b", "c", "d"].map((x) => ({ ref: `inbound/${x}.png`, bytes: PNG_MAGIC })),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("3");
  });

  it(track("MEME-01"), async () => {
    const { clock, advance } = makeClock();
    let sends = 0;
    const runner = new MemeSlangRunner({
      memes: {
        search: async (q) => [
          { id: "m1", path: "memes/happy.gif", caption: q, tags: [q], score: 1 },
        ],
        getStats: async () => ({ total: 1, inboxCount: 0 }),
      },
      slang: null,
      clock,
      logger: makeLogger(),
      getCooldownMinutes: () => 8,
      getSlangConfig: () => DEFAULT_FISH_CONFIG.slang,
      sendMemeToGroup: async () => {
        sends += 1;
      },
    });
    const r1 = await runner.sayMeme({ groupId: "70001", query: "开心", roundUtterancesUsed: 0 });
    expect(r1.ok).toBe(true);
    advance(120_000);
    const r2 = await runner.sayMeme({ groupId: "70001", query: "笑死", roundUtterancesUsed: 1 });
    expect(r2.ok).toBe(false);
    expect(r2.code).toBe("cooldown");
    expect(sends).toBe(1);
  });

  it(track("MEME-02"), () => {
    const { clock } = makeClock();
    const runner = new MemeSlangRunner({
      memes: { search: async () => [], getStats: async () => ({ total: 0, inboxCount: 0 }) },
      slang: null,
      clock,
      logger: makeLogger(),
      getSlangConfig: () => DEFAULT_FISH_CONFIG.slang,
      sendMemeToGroup: async () => {},
    });
    const res = runner.dispatchMemeIngest(
      "70001",
      { task: "收收件箱里的图", fromInbox: true },
      false,
    );
    expect(res.ok).toBe(false);
  });

  it(track("MEME-03"), () => {
    const { clock } = makeClock();
    const runner = new MemeSlangRunner({
      memes: { search: async () => [], getStats: async () => ({ total: 0, inboxCount: 0 }) },
      slang: null,
      clock,
      logger: makeLogger(),
      getSlangConfig: () => DEFAULT_FISH_CONFIG.slang,
      sendMemeToGroup: async () => {},
    });
    const res = runner.dispatchMemeIngest(
      "70001",
      {
        task: "收图",
        refs: ["inbound/other-round.gif"],
        roundInboundRefs: ["inbound/this-round.gif"],
      },
      false,
    );
    expect(res.ok).toBe(false);
  });

  it(track("MEME-04"), () => {
    const r1 = validateFishConfig({ slang: { enabled: true, syncSlots: [], maxMissPerSync: 20 } });
    expect(r1.config.slang.syncSlots).toEqual([]);
    const r2 = validateFishConfig({
      slang: { enabled: true, syncSlots: ["03:30"], maxMissPerSync: 80 },
    });
    expect(r2.config.slang.maxMissPerSync).toBe(20);
    expect(r2.warnings.some((w) => w.includes("maxMissPerSync"))).toBe(true);
  });

  it(track("MEME-05"), async () => {
    const out: string[] = [];
    const err: string[] = [];
    const c1 = await runMemesCli(["status"], {
      store: { getStats: async () => ({ total: 5, inboxCount: 2 }) },
      writeStdout: (l) => out.push(l),
      writeStderr: (l) => err.push(l),
    });
    expect(c1).toBe(0);
    const c2 = await runMemesCli(["--report", "--days", "7", "--json"], {
      store: { getStats: async () => ({ total: 5, inboxCount: 2 }) },
      writeStdout: (l) => out.push(l),
      writeStderr: (l) => err.push(l),
    });
    expect(c2).toBe(0);
    const c3 = await runSlangCli(["--stats"], {
      store: {
        search: async () => [],
        upsert: async () => {},
        getStats: async () => ({ total: 3, pendingMisses: 1 }),
      },
      writeStdout: (l) => out.push(l),
      writeStderr: (l) => err.push(l),
    });
    expect(c3).toBe(0);
    expect(err).toEqual([]);
  });

  it(track("NEWS-01"), () => {
    const cfg = DEFAULT_FISH_CONFIG.news;
    expect(cfg.at).toBe("10:30");
    const ai = cfg.topics.find((t) => t.name === "AI");
    expect(ai?.prioritySources).toContain("github");
    expect(ai?.maxOutput).toBe(4);
    expect(cfg.topics.find((t) => t.name === "科技数码")?.maxOutput).toBe(2);
    expect(cfg.topics.find((t) => t.name === "时政")?.maxOutput).toBe(2);
    expect(cfg.topics.find((t) => t.name === "军事")?.maxOutput).toBe(2);
    expect(cfg.topics.find((t) => t.name === "趣闻二次元")?.maxOutput).toBe(2);
  });

  it(track("NEWS-02"), () => {
    const digest = assembleNewsSections(
      [{ topic: "AI", items: [{ summary: "不存在的新闻", sourceRef: "MISSING-1" }] }],
      new Map(),
      "2026-12-25",
      "明天见",
    );
    expect(digest.messages).toEqual([]);
    expect(digest.links).toEqual([]);
  });

  it(track("NEWS-03"), async () => {
    const { clock } = makeClock();
    const { outbox, records, sent } = makeOutbox(clock);
    const runner = new NewsRunner({
      hotlist: {
        fetchSource: async (src) => [
          { ref: `${src}-1`, source: src, title: `${src} title`, url: `https://${src}.example/1` },
        ],
      },
      writer: {
        writeSections: async ({ topics }) =>
          topics.slice(0, 3).map((t) => ({
            topic: t.topic,
            items: t.items.slice(0, 1).map((it) => ({ summary: it.title, sourceRef: it.ref })),
          })),
      },
      outbox,
      clock,
      logger: makeLogger(),
      getConfig: () => ({ ...DEFAULT_FISH_CONFIG.news, targetGroup: "70001" }),
    });
    const res = await runner.runDailyBroadcast();
    expect(res.ok).toBe(true);
    expect(res.spacingMs).toBe(NEWS_SECTION_SPACING_MS);
    expect(res.spacingMs).toBe(3000);
    // First section is immediately flushed and sent; remaining 2 wait at 3000ms spacing.
    expect(sent.length).toBe(1);
    expect(records.length).toBe(2);
    expect(records.every((r) => r.overrideSpacingMs === 3000)).toBe(true);
  });

  it(track("NEWS-04"), async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const code = await runSmokeNewsCli([], {
      cases: [
        {
          id: "N1",
          run: async () => ({ ok: true, detail: "isolated ok", evidence: { isolated: true } }),
        },
      ],
      writeJsonl: (l) => lines.push(l),
      writeStderr: (l) => errs.push(l),
    });
    expect(code).toBe(0);
    expect(errs).toEqual([]);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ id: "N1", ok: true });
  });

  it(track("BROW-01"), async () => {
    const make = (enabled: boolean) =>
      new BrowserRunner({
        sidecar: {
          health: async () => ({ ok: true, engine: "chromium" }),
          action: async () => ({ text: "ok" }),
          abort: async () => {},
          close: async () => {},
        },
        dns: { lookup: async () => ["93.184.216.34"] },
        getConfig: () => ({
          enabled,
          configured: true,
          modelAvailable: true,
          maxSteps: 5,
          maxPerRound: 2,
        }),
        nextStep: async () => ({ done: true, summary: "done" }),
      });
    const rOff = await make(false).run({ task: "打开网页", roundActive: true, roundCalls: 0 });
    expect(rOff.ok).toBe(false);
    if (!rOff.ok) {
      expect(rOff.reply).toBe("隔离浏览器功能当前已关闭，需要先由主人开启 browserEnabled");
    }
    const rCap = await make(true).run({ task: "打开网页", roundActive: true, roundCalls: 2 });
    expect(rCap.ok).toBe(false);
    if (!rCap.ok) {
      expect(rCap.reply).toBe("这一轮浏览器调用次数已达上限，先整理已有结果吧");
    }
  });

  it(track("BROW-02"), async () => {
    let sidecarCalls = 0;
    const runner = new BrowserRunner({
      sidecar: {
        health: async () => ({ ok: true, engine: "chromium" }),
        action: async () => {
          sidecarCalls += 1;
          return {};
        },
        abort: async () => {},
        close: async () => {},
      },
      dns: { lookup: async () => ["93.184.216.34"] },
      getConfig: () => ({
        enabled: true,
        configured: true,
        modelAvailable: true,
        maxSteps: 5,
        maxPerRound: 2,
      }),
      nextStep: async () => ({ done: true }),
    });
    const urls = [
      "http://127.0.0.1:9333/health",
      "http://10.0.0.1/admin",
      "http://sandbox:8090/health",
      "http://metadata.google.internal/computeMetadata/v1/",
    ];
    for (const startUrl of urls) {
      const res = await runner.run({ task: "check", startUrl, roundActive: true, roundCalls: 0 });
      expect(res.ok).toBe(false);
    }
    expect(sidecarCalls).toBe(0);
  });

  it(track("BROW-03"), () => {
    const r1 = validateBrowserActionRequest({
      runId: "run-brow-03",
      action: "read",
      step: 0,
      params: { url: "https://example.com" },
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe("read_url_forbidden");
    const r2 = validateBrowserActionRequest({
      runId: "run-brow-03",
      action: "eval_js",
      step: 0,
      params: { code: "1+1" },
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("unknown_action");
    const guard = new BrowserSidecarGuard("tok");
    expect(guard.authorize("Bearer tok")).toBe(true);
    expect(guard.authorize(undefined)).toBe(false);
  });

  it(track("BROW-04"), async () => {
    const secret = "super-secret-cookie-value";
    const { port, files, modes, stdout, stderr } = makeOpsExtEnv({
      "cookies.json": JSON.stringify({ cookies: [{ name: "sid", value: secret }] }),
    });
    const code = await runBrowserLoginCli(["--from-file", "cookies.json", "--replace"], port);
    expect(code).toBe(0);
    expect(modes.get("var/browser-profiles/default/storage-state.json")).toBe(0o600);
    expect(files.has("var/browser-profiles/default/storage-state.json")).toBe(true);
    expect([...stdout, ...stderr].join("\n")).not.toContain(secret);
    const badTxt = await runBrowserLoginCli(["--from-file", "cookies.txt", "--replace"], port);
    expect(badTxt).toBe(1);
  });

  it(track("OPS-01"), () => {
    const yaml = fs.readFileSync(path.join(repoRoot, "compose.yaml"), "utf8");
    const res = validateComposeTopology(yaml);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.summary.services).toEqual([
      "fish",
      "sixty",
      "dailyhot",
      "cliproxyapi",
      "sandbox",
      "renderer",
      "browser",
    ]);
    expect(res.summary.namedVolumes).toEqual([]);
  });

  it(track("OPS-02"), () => {
    const secret = "sk-very-secret-key-123456";
    const env = makeOpsExtEnv({
      "config/auth.json": JSON.stringify({ deepseek: { apiKey: secret } }),
    });
    const c1 = runCredsCli(["show"], env.port);
    expect(c1).toBe(0);
    expect(env.stdout.join("\n")).not.toContain(secret);
    const corrupt = makeOpsExtEnv({ "config/auth.json": "{broken-json" });
    const c2 = runCredsCli(["show"], corrupt.port);
    expect(c2).toBe(1);
    expect(corrupt.stdout.join("\n")).toContain("config/auth.json");
  });

  it(track("OPS-03"), async () => {
    const env = makeOpsExtEnv();
    const c1 = await runQuotaCli(["--json"], env.port);
    expect(c1).toBe(0);
    const parsed = JSON.parse(env.stdout.join("\n")) as Array<{ provider: string; status: string }>;
    expect(Array.isArray(parsed)).toBe(true);
    const env2 = makeOpsExtEnv();
    const c2 = await runQuotaCli(["nonexistent-provider"], env2.port);
    expect(c2).toBe(1);
  });

  it(track("OPS-04"), async () => {
    const missing = makeOpsExtEnv();
    expect(await runTtsCli(["status"], missing.port)).toBe(0);
    expect(await runTtsCli(["up"], missing.port)).toBe(0);
    expect(await runTtsCli(["down"], missing.port)).toBe(1);

    const active = makeOpsExtEnv({
      "fish.config.json": JSON.stringify({
        voices: { 默认: { engine: "qwen-tts", url: "http://127.0.0.1:9911" } },
      }),
    });
    active.port.probeHttp = async () => ({ ok: false, status: 503, body: "" });
    expect(await runTtsCli(["status"], active.port)).toBe(1);
  });

  it("spec coverage S1: all 28 slice3 vectors executed", () => {
    const missing = VECTORS.map((v) => v.id).filter((id) => !COVERED_IDS.includes(id));
    expect(missing).toEqual([]);
    expect(new Set(COVERED_IDS).size).toBe(28);
  });
});
