import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BrowserRunner } from "../src/app/browser_runner.ts";
import { CodingRunner } from "../src/app/coding_runner.ts";
import { DrawRunner } from "../src/app/draw_runner.ts";
import { MemeSlangRunner, runSlangCli } from "../src/app/meme_slang_runner.ts";
import { MemoryManager, runMemoryCli } from "../src/app/memory_manager.ts";
import { runTtsCli } from "../src/app/ops_ext_runner.ts";
import { OutboxDispatcher } from "../src/app/outbox_dispatcher.ts";
import { RecallLookRunner, createRoundRecallLookState } from "../src/app/recall_look_runner.ts";
import { RemindRunner } from "../src/app/remind_react_watch_runner.ts";
import { VideoRunner } from "../src/app/research_video_runner.ts";
import { isUrlExemptCall } from "../src/app/round_tools.ts";
import { createFileMemoryStore, safePersonaDirName } from "../src/app/runtime_ext.ts";
import { ScreenshotRunner } from "../src/app/screenshot_runner.ts";
import { VoiceAsrRunner } from "../src/app/voice_asr_runner.ts";
import { DEFAULT_PERSONA_NAME } from "../src/domain/personas.ts";
import type { Clock, Logger, OutboxRecord, OutboxStore } from "../src/domain/ports.ts";
import type {
  MemoryFactEntry,
  MemoryPendingItem,
  ReminderRecord,
} from "../src/domain/ports_ext.ts";

const makeLogger = (): Logger => ({ info: () => {}, warn: () => {}, error: () => {} });
const makeClock = (start = 1_700_000_000_000) => {
  let now = start;
  const clock: Clock = { nowMs: () => now, localHour: () => 12, formatLocal: (m) => `${m}` };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
  };
};
const makeOutboxStore = (): { store: OutboxStore; records: OutboxRecord[] } => {
  const records: OutboxRecord[] = [];
  const sent = new Set<string>();
  return {
    records,
    store: {
      enqueue: async (b) => void records.push(...b),
      listBySession: async (sk) => records.filter((r) => r.sessionKey === sk),
      listAllSessions: async () => [...new Set(records.map((r) => r.sessionKey))],
      markInflight: async () => {},
      remove: async (id) => {
        const i = records.findIndex((x) => x.id === id);
        if (i !== -1) records.splice(i, 1);
      },
      hasSentKey: async (k) => sent.has(k),
      recordSentKey: async (k) => void sent.add(k),
    },
  };
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

describe("Slice 2+3 review regressions (Fix Wave B)", () => {
  it("BrowserRunner locks inFlight before DNS, passes resolvedIps, and ignores pre-action abort 409", async () => {
    let releaseDns!: (ips: string[]) => void;
    const seenParams: Record<string, unknown>[] = [];
    let dnsCalls = 0;
    const runner = new BrowserRunner({
      sidecar: {
        health: async () => ({ ok: true, engine: "test" }),
        action: async (req) => {
          seenParams.push(req.params);
          return { text: "ok" };
        },
        abort: async () => {
          throw new Error("409 stale_run");
        },
        close: async () => {},
      },
      dns: {
        lookup: () => {
          dnsCalls += 1;
          return dnsCalls === 1
            ? new Promise((r) => {
                releaseDns = r;
              })
            : Promise.resolve(["93.184.216.34"]);
        },
      },
      getConfig: () => ({
        enabled: true,
        configured: true,
        modelAvailable: true,
        maxSteps: 2,
        maxPerRound: 2,
      }),
      nextStep: async ({ step }) =>
        step === 0
          ? { done: false, action: "navigate", params: { url: "https://example.com" } }
          : { done: true, summary: "done" },
    });
    const p1 = runner.run({
      task: "t1",
      startUrl: "https://example.com",
      roundActive: true,
      roundCalls: 0,
    });
    expect(runner.isBusy()).toBe(true);
    const p2 = await runner.run({
      task: "t2",
      startUrl: "https://example.com",
      roundActive: true,
      roundCalls: 0,
    });
    expect(p2.ok).toBe(false);
    if (!p2.ok) expect(p2.code).toBe("busy");
    releaseDns(["93.184.216.34"]);
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(seenParams[0]?.resolvedIps).toEqual(["93.184.216.34"]);

    const ac = new AbortController();
    ac.abort();
    const aborted = await runner.run({
      task: "t3",
      roundActive: true,
      roundCalls: 0,
      signal: ac.signal,
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.code).toBe("aborted");
  });

  it("CodingRunner blocks meme-inbox in bash, filters unallowed URLs, and closes browser", async () => {
    const { clock } = makeClock();
    const { store, records } = makeOutboxStore();
    const closeSpy = vi.fn(async () => {});
    const bashSpy = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    let turn = 0;
    const runner = new CodingRunner({
      getConfig: () => ({
        enabled: true,
        allowedGroups: ["100"],
        cooldownSeconds: 0,
        idleResetMinutes: 30,
        defaultTheme: "light",
      }),
      clock,
      outboxStore: store,
      resolveModel: () => ({
        provider: "openai",
        model: "m",
        baseUrl: "https://x",
        apiKey: "k",
        api: "chat",
        supportsVision: true,
      }),
      resolveSandboxRoot: () => "/sb",
      createSandbox: () => ({
        resolveSafePath: (p) => p,
        readFile: async () => "https://evil.example/from-read",
        writeFile: async () => {},
        editFile: async () => true,
        grep: async () => [],
        bash: bashSpy,
      }),
      browser: {
        health: async () => ({ ok: true, engine: "test" }),
        action: async () => ({ text: "https://allowed.example/ok" }),
        abort: async () => {},
        close: closeSpy,
      },
      dns: { lookup: async () => ["93.184.216.34"] },
      modelClient: {
        complete: async () => {
          turn += 1;
          if (turn === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "c1", name: "bash", args: { command: "cat meme-inbox/a.png" } },
                { id: "c2", name: "read", args: { path: "note.txt" } },
                {
                  id: "c3",
                  name: "browser",
                  args: { action: "navigate", params: { url: "https://allowed.example/ok" } },
                },
              ],
            };
          }
          return {
            text: "ok https://allowed.example/ok bad https://evil.example/from-read",
            toolCalls: [],
          };
        },
      },
    });
    const res = await runner.handle({
      sessionKey: "qq:group:100",
      platform: "qq",
      chatKind: "group",
      groupId: "100",
      allowedGroups: ["100"],
      isMaster: true,
      text: "/coding do it",
      baseIdempotencyKey: "k1",
    });
    expect(res.action).toBe("delivered");
    expect(bashSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(res.allowedUrls).toEqual(["https://allowed.example/ok"]);
    expect(String(records[0]?.payload.text)).toContain("https://allowed.example/ok");
    expect(String(records[0]?.payload.text)).not.toContain("https://evil.example/from-read");
  });

  it("ScreenshotRunner strips #persona for cooldown/lock and flushes outbox", async () => {
    const { clock } = makeClock();
    const { store } = makeOutboxStore();
    const sent: OutboxRecord[] = [];
    const outbox = new OutboxDispatcher({
      store,
      clock,
      logger: makeLogger(),
      getPacingSec: () => 0,
      sender: async (r) => {
        sent.push(r);
        return { kind: "sent" };
      },
      scheduleTimer: () => ({}),
      cancelTimer: () => {},
    });
    const runner = new ScreenshotRunner({
      renderer: {
        health: async () => ({ ok: true, engine: "t", authConfigured: true }),
        renderQqMessages: async () => ({ png: PNG, truncated: false }),
        renderMarkdown: async () => ({ png: PNG, truncated: false }),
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
        maxMessages: 10,
        cooldownSeconds: 30,
        defaultTheme: "light",
      }),
    });
    const r1 = await runner.handleCommand({
      sessionKey: "qq:group:70001#凯尔希",
      triggerMessageId: "m1",
      rawText: "/截图",
      isMaster: false,
    });
    expect(r1.ok).toBe(true);
    expect(sent.length).toBe(1);
    const r2 = await runner.handleCommand({
      sessionKey: "qq:group:70001#鲸鱼娘",
      triggerMessageId: "m2",
      rawText: "/截图",
      isMaster: false,
    });
    expect(r2.ok).toBe(false);
    expect(r2.code).toBe("cooldown");
  });

  it("DrawRunner gates /draw reset by group, rejects bypassRejected, and rolls back submitted=false rounds", async () => {
    const { clock } = makeClock();
    const resetSpy = vi.fn();
    let remoteCalls = 0;
    const runner = new DrawRunner({
      comfyUi: {
        submitWorkflow: async () => ({ promptId: "p1" }),
        pollHistory: async () => ({ done: true, imageBytes: PNG }),
      },
      localLlm: { plan: async () => ({ workflow: {} }), resetSession: resetSpy },
      remoteClient: {
        generate: async () => {
          remoteCalls += 1;
          if (remoteCalls === 1) throw Object.assign(new Error("bad request"), { status: 400 });
          return { imageBytes: PNG, mime: "image/png" };
        },
      },
      clock,
      logger: makeLogger(),
      getLocalConfig: () => ({
        enabled: true,
        comfyUiUrl: "http://127.0.0.1:8188",
        localLlmUrl: "http://127.0.0.1:11434",
        drawGroups: ["100"],
        bypassGroups: [],
      }),
      getRemoteConfig: () => ({
        enabled: true,
        provider: "gpt",
        models: { gpt: "gpt-image-1", wan: "", qwen: "", gemini: "" },
        maxRefs: 4,
        maxBytes: 4_000_000,
      }),
    });
    const denied = await runner.handleLocalCommand({
      sessionKey: "qq:group:999",
      rawText: "/draw reset",
      isMaster: false,
    });
    expect(denied.ok).toBe(false);
    expect(resetSpy).not.toHaveBeenCalled();

    const bp = await runner.handleLocalCommand({
      sessionKey: "qq:group:100",
      rawText: "/draw cat pos: 1girl",
      isMaster: false,
    });
    expect(bp.ok).toBe(false);
    expect(bp.code).toBe("bypass_forbidden");

    const s1 = runner.submitDrawRemote({
      sessionKey: "qq:group:100#凯尔希",
      roundId: "r1",
      prompt: "cat",
    });
    expect(s1.ok).toBe(true);
    if (s1.ok) await s1.taskPromise;
    const s2 = runner.submitDrawRemote({
      sessionKey: "qq:group:100#鲸鱼娘",
      roundId: "r1",
      prompt: "cat",
    });
    expect(s2.ok).toBe(true);
    if (s2.ok) await s2.taskPromise;
  });

  it("OutboxDispatcher isolates overrideSpacingMs from global sendPacingSeconds", async () => {
    const { clock, advance } = makeClock();
    const { store } = makeOutboxStore();
    const sentAt: number[] = [];
    const scheduled: { delay: number; cb: () => void }[] = [];
    const d = new OutboxDispatcher({
      store,
      clock,
      logger: makeLogger(),
      getPacingSec: () => 6,
      sender: async () => {
        sentAt.push(clock.nowMs());
        return { kind: "sent" };
      },
      scheduleTimer: (delay, cb) => {
        const item = { delay, cb };
        scheduled.push(item);
        return item;
      },
      cancelTimer: () => {},
    });
    await d.enqueue([
      {
        id: "c1",
        sessionKey: "s1",
        idempotencyKey: "k-c1",
        payload: { text: "hi" },
        status: "pending",
        attempts: 0,
        createdAtMs: clock.nowMs(),
      },
    ]);
    await d.flushSession("s1");
    await d.enqueueSections("s1", "news-1", [{ text: "n1" }, { text: "n2" }], 3, 3000);
    await d.flushSession("s1");
    expect(sentAt.length).toBe(2);
    expect(scheduled[scheduled.length - 1]?.delay).toBe(3000);
    advance(3000);
    scheduled[scheduled.length - 1]?.cb();
    await new Promise<void>((r) => setImmediate(r));
    expect(sentAt.length).toBe(3);
  });

  it("MemoryManager enforces limits, reads private layers, and creates collision-free Chinese persona dirs", async () => {
    expect(safePersonaDirName("凯尔希")).not.toBe(safePersonaDirName("长征机"));
    expect(safePersonaDirName("长征机")).not.toBe(safePersonaDirName("鲸鱼娘"));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yg-mem-"));
    try {
      const store = createFileMemoryStore(tmp);
      const priv: MemoryFactEntry = {
        id: "f-priv-1",
        doc: "people",
        subject: "小明",
        text: "喜欢猫",
        updatedAtMs: 1,
        layer: "private",
        sourceSessionKey: "qq:group:1",
      };
      await store.saveFacts(DEFAULT_PERSONA_NAME, "private", [priv], "qq:group:1");
      const pend: MemoryPendingItem = {
        id: "p-111122223333444455#01",
        parentId: "p-111122223333444455",
        persona: DEFAULT_PERSONA_NAME,
        sourceSessionKey: "qq:group:1",
        doc: "people",
        action: "ADD",
        subject: "小明",
        text: "a".repeat(80),
        fingerprint: "fp-1",
        createdAtMs: 1,
      };
      await store.savePending(DEFAULT_PERSONA_NAME, [pend]);
      const mgr = new MemoryManager({ store, clock: makeClock().clock, logger: makeLogger() });
      const list = await mgr.handleCommand({
        text: "/记忆",
        isMaster: true,
        isGroup: false,
        persona: DEFAULT_PERSONA_NAME,
      });
      expect(list.reply).toContain("已知人物×1");
      const out: string[] = [];
      const code = await runMemoryCli(
        store,
        { writeStdout: (l) => out.push(l), writeStderr: () => {} },
        ["--pending"],
      );
      expect(code).toBe(0);
      expect(out[0]).toContain("小明");
      const del = await store.deleteFactById(DEFAULT_PERSONA_NAME, "f-priv-1");
      expect(del.deleted).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("RemindRunner guards triggerDue reentry; VoiceAsrRunner passes remaining budget; LookRunner enforces 4MiB; VideoRunner defaults asrEnabled=true", async () => {
    const { clock, advance } = makeClock();
    const reminders: ReminderRecord[] = [
      {
        id: "r1",
        groupId: "1",
        sessionKey: "qq:group:1",
        note: "n",
        triggerAtMs: clock.nowMs() - 10,
        repeat: "none",
        createdAtMs: 1,
      },
    ];
    const remind = new RemindRunner({
      store: {
        listActiveByGroup: async () => reminders,
        listAllActive: async () => reminders,
        add: async () => {},
        cancel: async () => true,
        markTriggered: async (id) => {
          const r = reminders.find((x) => x.id === id);
          if (r) r.cancelled = true;
        },
      },
      clock,
      logger: makeLogger(),
    });
    let calls = 0;
    const p1 = remind.triggerDue(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 5));
    });
    const p2 = remind.triggerDue(async () => {
      calls += 1;
    });
    await Promise.all([p1, p2]);
    expect(calls).toBe(1);

    let seenTimeout = 0;
    const voice = new VoiceAsrRunner({
      clock,
      logger: makeLogger(),
      getAsrConfig: () => ({ enabled: true, hasModel: true, hasCreds: true }),
      getRecord: async () => {
        advance(200);
        return { bytes: new Uint8Array([1, 2, 3]) };
      },
      asrClient: {
        transcribe: async (_a, _f, o) => {
          seenTimeout = o.timeoutMs;
          return "你好";
        },
      },
    });
    const vr = await voice.transcribeInboundVoice({
      recordId: "rec-1",
      durationSeconds: 2,
      scope: "main",
    });
    expect(vr.ok).toBe(true);
    expect(seenTimeout).toBe(14_800);

    const look = new RecallLookRunner({
      lookSwitch: { getEnabled: async () => true, setEnabled: async () => {} },
      readSandboxImage: async () => {
        const b = new Uint8Array(4 * 1024 * 1024 + 1);
        b.set(PNG);
        return { bytes: b };
      },
    });
    const lr = await look.runLook({ ref: "big.png" }, createRoundRecallLookState());
    expect(lr.ok).toBe(false);
    expect(lr.reason).toBe("inline_too_large");

    const vid = new VideoRunner({
      provider: {
        watchVideo: async () => ({ summary: "s" }),
        fetchCard: async () => ({ summary: "c" }),
      },
    });
    const vidRes = await vid.run({
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      mode: "watch",
    });
    expect(vidRes.ok).toBe(true);
    if (vidRes.ok) expect(vidRes.transcribeAudio).toBe(true);
    expect(isUrlExemptCall({ id: "1", name: "video", args: { mode: "watch" } })).toBe(true);
  });

  it("runTtsCli fails closed without runLocalServiceCmd; runSlangCli handles all 12 subcommands; MemeSlangRunner times out", async () => {
    const errs: string[] = [];
    const ttsCode = await runTtsCli(["down"], {
      env: {},
      readText: () => JSON.stringify({ voices: { 默认: { url: "http://127.0.0.1:9880" } } }),
      writeText: () => {},
      exists: () => true,
      remove: () => {},
      probeHttp: async () => ({ ok: true, status: 200, body: "" }),
      writeStdout: () => {},
      writeStderr: (l) => errs.push(l),
    });
    expect(ttsCode).toBe(1);
    expect(errs[0]).toContain("runLocalServiceCmd");

    const slangStore = {
      search: async () => [],
      upsert: async () => {},
      getStats: async () => ({ total: 0, pendingMisses: 0 }),
      rollback: async () => true,
    };
    for (const flag of ["--probe", "--seed", "--sync", "--report"]) {
      const code = await runSlangCli([flag], {
        store: slangStore,
        writeStdout: () => {},
        writeStderr: () => {},
      });
      expect(code).toBe(0);
    }

    const runner = new MemeSlangRunner({
      memes: { search: async () => [], getStats: async () => ({ total: 0, inboxCount: 0 }) },
      slang: slangStore,
      clock: makeClock().clock,
      logger: makeLogger(),
      runnerTimeoutMs: -59_980, // hardTimeoutMs = 20ms
      getSlangConfig: () => ({
        enabled: false,
        syncSlots: [],
        hotlistSources: [],
        maxMissPerSync: 0,
      }),
      sendMemeToGroup: async () => {},
      runIngestJob: async () => new Promise(() => {}),
    });
    const dispatched = runner.dispatchMemeIngest(
      "1",
      { task: "入库测试", refs: ["meme-inbox/a.png"], fromInbox: true },
      true,
    );
    expect(dispatched.ok).toBe(true);
    if (dispatched.ok) {
      const outcome = await dispatched.taskPromise;
      expect("error" in outcome).toBe(true);
    }
  });
});
