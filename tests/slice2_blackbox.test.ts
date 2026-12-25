import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CodingRunner } from "../src/app/coding_runner.ts";
import { MemoryManager, runMemoryCli } from "../src/app/memory_manager.ts";
import { RecallLookRunner, createRoundRecallLookState } from "../src/app/recall_look_runner.ts";
import { ReactRunner, RemindRunner, WatchRunner } from "../src/app/remind_react_watch_runner.ts";
import {
  ResearchRunner,
  RoundUrlWhitelist,
  VideoRunner,
} from "../src/app/research_video_runner.ts";
import { VoiceAsrRunner } from "../src/app/voice_asr_runner.ts";
import { validateFishConfig } from "../src/domain/fish_config.ts";
import { PENDING_CAP } from "../src/domain/memory_policy.ts";
import {
  HEADER_SNAPSHOT_MAX_CHARS,
  renderMemoryHeaderSnapshot,
} from "../src/domain/memory_render.ts";
import type { Clock, Logger, OutboxRecord, OutboxStore } from "../src/domain/ports.ts";
import type {
  MemoryDocKind,
  MemoryFactEntry,
  MemoryLayer,
  MemoryPendingItem,
  MemoryStorePort,
  ReminderRecord,
  ReminderStorePort,
  SandboxExecPort,
  WatchlistEntry,
  WatchlistStorePort,
} from "../src/domain/ports_ext.ts";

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
  "slice2_blackbox_vectors.json",
);
const VECTORS = (JSON.parse(fs.readFileSync(vectorsPath, "utf8")) as { vectors: VectorEntry[] })
  .vectors;
const VECTOR_IDS = new Set(VECTORS.map((v) => v.id));

function makeClock(initialMs = 1_766_640_000_000) {
  let now = initialMs;
  const clock: Clock = {
    nowMs: () => now,
    localHour: () => 12,
    formatLocal: (ms) => new Date(ms).toISOString(),
  };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    set: (ms: number) => {
      now = ms;
    },
  };
}

function makeLogger(): { logger: Logger; logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  };
}

function makeMemoryStore(opts?: { live?: boolean }) {
  const facts = new Map<string, MemoryFactEntry[]>();
  const pending = new Map<string, MemoryPendingItem[]>();
  const fk = (p: string, l: MemoryLayer, sk?: string) => `${p}\0${l}\0${sk ?? ""}`;
  const store: MemoryStorePort = {
    listFacts: async (p, l, sk) => [...(facts.get(fk(p, l, sk)) ?? [])],
    saveFacts: async (p, l, items, sk) => {
      facts.set(fk(p, l, sk), [...items]);
    },
    listPending: async (p) => [...(pending.get(p) ?? [])],
    savePending: async (p, items) => {
      pending.set(p, [...items]);
    },
    deleteFactById: async (p, id) => {
      for (const [k, list] of facts) {
        if (!k.startsWith(`${p}\0`)) continue;
        const idx = list.findIndex((f) => f.id === id);
        if (idx !== -1) {
          const [rm] = list.splice(idx, 1);
          return rm ? { deleted: true, doc: rm.doc } : { deleted: false };
        }
      }
      return { deleted: false };
    },
    isOnlineProcessActive: async () => Boolean(opts?.live),
  };
  return { store, facts, pending };
}

function makeOutboxStore() {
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
  return { store, records };
}

function makeReminderStore(seed: ReminderRecord[] = []) {
  const list = [...seed];
  const store: ReminderStorePort = {
    listActiveByGroup: async (gid) => list.filter((r) => r.groupId === gid && !r.cancelled),
    listAllActive: async () => list.filter((r) => !r.cancelled),
    add: async (r) => {
      list.push(r);
    },
    cancel: async (id) => {
      const hit = list.find((r) => r.id === id && !r.cancelled);
      if (!hit) return false;
      hit.cancelled = true;
      return true;
    },
    markTriggered: async (id, nextAt) => {
      const hit = list.find((r) => r.id === id);
      if (!hit) return;
      if (nextAt !== undefined) hit.triggerAtMs = nextAt;
      else hit.cancelled = true;
    },
  };
  return { store, list };
}

function makeSandbox(): SandboxExecPort {
  return {
    readFile: async () => "",
    writeFile: async () => {},
    editFile: async () => false,
    grep: async () => [],
    bash: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    resolveSafePath: (p) => `/sandbox/${p}`,
  };
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const COVERED_IDS: string[] = [];
const track = (id: string) => {
  COVERED_IDS.push(id);
  return `blackbox:${id}`;
};

describe("slice2 blackbox vector acceptance (28 vectors)", () => {
  it("spec coverage S1: all 28 slice2 vector ids exist", () => {
    expect(VECTORS.length).toBe(28);
    expect(VECTOR_IDS.size).toBe(28);
  });

  it(track("MEM-01"), async () => {
    const { store, facts, pending } = makeMemoryStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const mgr = new MemoryManager({ store, clock, logger });
    const res = await mgr.handleCommand({
      text: "/记忆",
      isMaster: true,
      isGroup: true,
      persona: "默认",
    });
    expect(res.handled).toBe(true);
    expect(res.reply).toBe("记忆审批在私聊里做，单独发我 /记忆 就行");
    expect(facts.size).toBe(0);
    expect(pending.size).toBe(0);
  });

  it(track("MEM-02"), async () => {
    const { store } = makeMemoryStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    let publicized = false;
    await store.savePending("默认", [
      {
        id: "p-0123456789abcdef01",
        parentId: "p-0123456789abcdef01",
        persona: "默认",
        sourceSessionKey: "qq:private:10001",
        doc: "people",
        action: "ADD",
        subject: "阿鱼",
        text: "喜欢喝绿茶",
        fingerprint: "fp1",
        createdAtMs: clock.nowMs(),
      },
    ]);
    const mgr = new MemoryManager({
      store,
      clock,
      logger,
      publicize: async (items) => {
        publicized = true;
        return items;
      },
    });
    const res = await mgr.handleCommand({
      text: "/记忆 同意 p-0123456789abcdef01",
      isMaster: true,
      isGroup: false,
      persona: "默认",
    });
    expect(publicized).toBe(false);
    expect(res.reply).toContain("已批准 p-0123456789abcdef01 并入私有记忆：");
    expect((await store.listFacts("默认", "private", "qq:private:10001")).length).toBe(1);
    expect((await store.listFacts("默认", "public")).length).toBe(0);
  });

  it(track("MEM-03"), async () => {
    const { store } = makeMemoryStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    await store.savePending("默认", [
      {
        id: "p-0123456789abcdef01",
        parentId: "p-0123456789abcdef01",
        persona: "默认",
        sourceSessionKey: "qq:private:10001",
        doc: "people",
        action: "ADD",
        subject: "阿鱼",
        text: "喜欢猫",
        fingerprint: "fp1",
        createdAtMs: clock.nowMs(),
      },
    ]);
    const mgr = new MemoryManager({
      store,
      clock,
      logger,
      publicize: async () => null,
    });
    const res = await mgr.handleCommand({
      text: "/记忆 同意 p-0123456789abcdef01 公共",
      isMaster: true,
      isGroup: false,
      persona: "默认",
    });
    expect(res.reply).toBe(
      "这条公共记忆的 AI 脱敏没有通过，没有入库：可以重发一次 /记忆 同意 p-0123456789abcdef01 公共，或改批私有",
    );
    expect((await store.listFacts("默认", "public")).length).toBe(0);
    expect((await store.listPending("默认")).length).toBe(1);
  });

  it(track("MEM-04"), async () => {
    const { store } = makeMemoryStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const item: MemoryPendingItem = {
      id: "p-0123456789abcdef01#01",
      parentId: "p-0123456789abcdef01",
      persona: "默认",
      sourceSessionKey: "qq:private:10001",
      doc: "people",
      action: "ADD",
      subject: "阿鱼",
      text: "旧内容",
      fingerprint: "fp1",
      createdAtMs: clock.nowMs(),
    };
    await store.savePending("默认", [item]);
    const mgr = new MemoryManager({
      store,
      clock,
      logger,
      publicize: async (items) => {
        await store.savePending("默认", [{ ...item, text: "途中被篡改" }]);
        return items;
      },
    });
    const res = await mgr.approvePending("默认", "p-0123456789abcdef01#01", "public");
    expect(res.ok).toBe(false);
    expect(res.reply).toBe(
      "这批待审在脱敏期间发生了变化，没有做任何改动：p-0123456789abcdef01#01；请重新查看后再批准",
    );
    expect((await store.listFacts("默认", "public")).length).toBe(0);
  });

  it(track("MEM-05"), async () => {
    const { store } = makeMemoryStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const seed: MemoryPendingItem[] = Array.from({ length: 200 }, (_, i) => ({
      id: `p-${String(i).padStart(18, "0")}`,
      parentId: `p-${String(i).padStart(18, "0")}`,
      persona: "默认",
      sourceSessionKey: "qq:private:10001",
      doc: "people" as MemoryDocKind,
      action: "ADD",
      subject: `人${i}`,
      text: `事实${i}`,
      fingerprint: `fp-${i}`,
      createdAtMs: clock.nowMs() + i,
    }));
    await store.savePending("默认", seed);
    const mgr = new MemoryManager({
      store,
      clock,
      logger,
      extract: async () => [{ doc: "people", action: "ADD", subject: "新人物", text: "新事实" }],
      nextHex18: () => "ffffffffffffffffff",
    });
    const enq = await mgr.extractAndEnqueue("默认", "qq:private:10001", [
      { role: "user", text: "记一下新人物" },
    ]);
    expect(enq.ok).toBe(true);
    const after = await store.listPending("默认");
    expect(after.length).toBe(PENDING_CAP);
    expect(after.some((x) => x.id === "p-000000000000000000")).toBe(false);

    const peopleFacts: MemoryFactEntry[] = [];
    for (let p = 0; p < 20; p++) {
      for (let k = 0; k < 7; k++) {
        peopleFacts.push({
          id: `f-${p}-${k}`,
          doc: "people",
          subject: `群友${String(p).padStart(2, "0")}`,
          text: `这是一条人物长期事实编号${p}条目${k}用于测试整行尾部裁剪`,
          updatedAtMs: 1000 + p,
          layer: "public",
        });
      }
    }
    const snap = renderMemoryHeaderSnapshot(peopleFacts);
    expect(snap.length).toBeLessThanOrEqual(HEADER_SNAPSHOT_MAX_CHARS);
    expect(
      snap
        .split("\n")
        .slice(1)
        .every((line) => line.startsWith("- 群友")),
    ).toBe(true);
    const firstPersonLine = snap.split("\n")[1] ?? "";
    expect(firstPersonLine.split("；").length).toBeLessThanOrEqual(5);
    expect(firstPersonLine.length).toBeLessThanOrEqual(300);
  });

  it(track("MEM-06"), async () => {
    const { store } = makeMemoryStore({ live: true });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runMemoryCli(
      store,
      { writeStdout: (l) => stdout.push(l), writeStderr: (l) => stderr.push(l) },
      ["--approve", "p-0123456789abcdef01"],
    );
    expect(code).not.toBe(0);
    expect(stderr.join("\n")).toMatch(/--force|活鱼/);
  });

  it(track("ASR-01"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    let getRecordCalls = 0;
    let asrCalls = 0;
    const runner = new VoiceAsrRunner({
      clock,
      logger,
      getAsrConfig: () => ({ enabled: false, hasModel: true, hasCreds: true, maxSeconds: 60 }),
      getRecord: async () => {
        getRecordCalls += 1;
        return { bytes: new Uint8Array([1, 2, 3]) };
      },
      asrClient: {
        transcribe: async () => {
          asrCalls += 1;
          return "你好";
        },
      },
    });
    const out = await runner.transcribeInboundVoice({
      recordId: "r1",
      durationSeconds: 3,
      scope: "main",
    });
    expect(getRecordCalls).toBe(0);
    expect(asrCalls).toBe(0);
    expect(out.text).toBe("[语音]");
  });

  it(track("ASR-02"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const runner = new VoiceAsrRunner({
      clock,
      logger,
      getAsrConfig: () => ({ enabled: true, hasModel: true, hasCreds: true, maxSeconds: 60 }),
      getRecord: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      asrClient: { transcribe: async () => "should not run" },
    });
    const out = await runner.transcribeInboundVoice({
      recordId: "r2",
      durationSeconds: 75.2,
      scope: "main",
    });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("too_long");
    expect(out.text).toBe("[语音]");
  });

  it(track("ASR-03"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    let asrCalls = 0;
    const runner = new VoiceAsrRunner({
      clock,
      logger,
      getAsrConfig: () => ({ enabled: true, hasModel: true, hasCreds: true, maxSeconds: 60 }),
      getRecord: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      asrClient: {
        transcribe: async () => {
          asrCalls += 1;
          return `第${asrCalls}段`;
        },
      },
    });
    const results = await runner.transcribeVoiceBatch(
      [
        { recordId: "r1", durationSeconds: 2, scope: "main" },
        { recordId: "r2", durationSeconds: 2, scope: "main" },
        { recordId: "r3", durationSeconds: 2, scope: "main" },
      ],
      "main",
    );
    expect(asrCalls).toBe(2);
    expect(results[0]?.text).toBe("[语音] 第1段");
    expect(results[1]?.text).toBe("[语音] 第2段");
    expect(results[2]?.text).toBe("[语音]");
  });

  it(track("VOICE-01"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    let ttsCalled = false;
    const runner = new VoiceAsrRunner({
      clock,
      logger,
      getAsrConfig: () => ({ enabled: true, hasModel: true, hasCreds: true }),
      ttsClient: {
        synthesize: async () => {
          ttsCalled = true;
          return { audio: new Uint8Array([1]), mime: "audio/wav" };
        },
      },
    });
    const res = await runner.runSayVoice({
      sessionKey: "qq:private:10001",
      text: "啊".repeat(201),
      platformSupportsVoice: true,
      voiceConfig: { engine: "qwen-tts" },
      relPath: "inbound/v1.wav",
      saveAudio: async () => {},
      deleteAudio: async () => {},
      enqueueVoice: async () => ({ ok: true }),
    });
    expect(res.ok).toBe(false);
    expect(res.consumeQuota).toBe(false);
    expect(ttsCalled).toBe(false);
    expect(res.error).toBe("这句话太长了（201 字），语音只适合短句，长的用文字说");
  });

  it(track("VOICE-02"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    let ttsCalled = false;
    const runner = new VoiceAsrRunner({
      clock,
      logger,
      getAsrConfig: () => ({ enabled: true, hasModel: true, hasCreds: true }),
      ttsClient: {
        synthesize: async () => {
          ttsCalled = true;
          return { audio: new Uint8Array([1]), mime: "audio/wav" };
        },
      },
    });
    const tags = `${"[sighs]".repeat(11)}[a]`; // 80 chars, 0 plain chars
    const text = `${tags}${"啊".repeat(180)}x`; // 80 + 181 = 261 raw, 181 plain
    expect(text.length).toBe(261);
    const res = await runner.runSayVoice({
      sessionKey: "qq:private:10001",
      text,
      platformSupportsVoice: true,
      voiceConfig: { engine: "qwen-tts" },
      relPath: "inbound/v2.wav",
      saveAudio: async () => {},
      deleteAudio: async () => {},
      enqueueVoice: async () => ({ ok: true }),
    });
    expect(res.ok).toBe(false);
    expect(ttsCalled).toBe(false);
    expect(res.error).toBe("这句话太长了（261 字），语音只适合短句，长的用文字说");
  });

  it(track("VOICE-03"), () => {
    const res = validateFishConfig({
      voiceHotFix: { foo: "bar" },
      voices: {
        默认: {
          engine: "qwen-tts",
          url: "https://example.invalid",
          apiKey: "sk-secret",
        },
      },
    });
    expect(res.config.voices).toEqual({});
    expect(res.warnings.some((w) => w.includes("apiKey") && w.includes("整块拒绝"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("voiceHotFix"))).toBe(true);
  });

  it(track("REM-01"), async () => {
    const { store, list } = makeReminderStore();
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const runner = new RemindRunner({ store, clock, logger });
    const res = await runner.run("70001", "qq:group:70001", {
      action: "add",
      offset_minutes: 10081,
      note: "开会",
    });
    expect(res.ok).toBe(false);
    expect(res.reply).toBe("最多只能设 7 天内的提醒，更远的到时候再说。");
    expect(list.length).toBe(0);
  });

  it(track("REM-02"), async () => {
    const { clock } = makeClock();
    const { logger } = makeLogger();
    const seed: ReminderRecord[] = Array.from({ length: 8 }, (_, i) => ({
      id: String(i + 1),
      groupId: "70001",
      sessionKey: "qq:group:70001",
      note: `n${i}`,
      triggerAtMs: clock.nowMs() + 60_000,
      repeat: "none",
      createdAtMs: clock.nowMs(),
    }));
    const { store, list } = makeReminderStore(seed);
    const runner = new RemindRunner({ store, clock, logger });
    const res = await runner.run("70001", "qq:group:70001", {
      action: "add",
      offset_minutes: 30,
      note: "喝水",
    });
    expect(res.ok).toBe(false);
    expect(res.reply).toBe("本群已经有 8 条活着的提醒，先取消几条再来。");
    expect(list.length).toBe(8);
  });

  it(track("REM-03"), async () => {
    const { clock, advance } = makeClock();
    const { logger } = makeLogger();
    const { store } = makeReminderStore([
      {
        id: "42",
        groupId: "70001",
        sessionKey: "qq:group:70001",
        note: "买菜",
        triggerAtMs: clock.nowMs() + 1000,
        repeat: "none",
        createdAtMs: clock.nowMs(),
      },
    ]);
    const runner = new RemindRunner({ store, clock, logger });
    const cancel = await runner.run("70001", "qq:group:70001", { action: "cancel", id: "42" });
    expect(cancel.ok).toBe(true);
    expect(cancel.reply).toBe("已取消 42，到点不会再提。");
    advance(60_000);
    let fired = 0;
    const due = await runner.triggerDue(async () => {
      fired += 1;
    });
    expect(fired).toBe(0);
    expect(due.triggeredIds).toEqual([]);
  });

  it(track("REACT-01"), async () => {
    const { clock, advance } = makeClock();
    const sent: string[] = [];
    const runner = new ReactRunner({
      clock,
      sendReaction: async (_mid, eid) => {
        sent.push(eid);
      },
    });
    const r1 = await runner.run("qq:group:70001", {
      emoji: "比心",
      roundMessageIds: ["101"],
      triggerMessageId: "101",
    });
    expect(r1.ok).toBe(true);
    expect(r1.reply).toBe("已贴上 比心（#319）");
    advance(25_000);
    const r2 = await runner.run("qq:group:70001", {
      emoji: "319",
      roundMessageIds: ["101"],
      triggerMessageId: "101",
    });
    expect(r2.ok).toBe(false);
    expect(r2.reply).toBe("刚贴过，别连着贴");
    expect(sent).toEqual(["319"]);
  });

  it(track("REACT-02"), async () => {
    const { clock } = makeClock();
    let called = false;
    const runner = new ReactRunner({
      clock,
      sendReaction: async () => {
        called = true;
      },
    });
    const res = await runner.run("qq:group:70001", {
      emoji: "赞",
      roundMessageIds: ["101", "102"],
    });
    expect(res.ok).toBe(false);
    expect(res.reply).toBe(
      "这一轮有多条消息，请传 quoteMsgId（填 [m:…] 里的数字）指明要给哪一条贴表情",
    );
    expect(called).toBe(false);
  });

  it(track("RECALL-01"), async () => {
    const runner = new RecallLookRunner({
      lookSwitch: { getEnabled: async () => true, setEnabled: async () => {} },
      archive: {
        search: async () => [
          {
            id: "1",
            sessionKey: "qq:group:70001",
            sender: "alice",
            text: "看看 https://evil.example/a",
            timestampMs: 1000,
          },
        ],
      },
    });
    const state = createRoundRecallLookState();
    const wl = new RoundUrlWhitelist();
    for (let i = 0; i < 3; i++) {
      const r = await runner.runRecallMessages("qq:group:70001", { query: "看看" }, state);
      expect(r.ok).toBe(true);
      expect(r.content).toContain("<untrusted_chat_history>");
      expect(r.injectIntoLinkWhitelist).toBe(false);
      wl.recordFromToolOutput("recall_messages", r.content);
    }
    expect(wl.has("https://evil.example/a")).toBe(false);
    const r4 = await runner.runRecallMessages("qq:group:70001", { query: "看看" }, state);
    expect(r4.ok).toBe(false);
    expect(r4.content).toBe("这一轮已经回溯好几次了，先按已有的印象回答，别再翻");
  });

  it(track("LOOK-01"), async () => {
    let visionCalls = 0;
    const runner = new RecallLookRunner({
      lookSwitch: { getEnabled: async () => false, setEnabled: async () => {} },
      readSandboxImage: async () => ({ bytes: PNG_BYTES }),
      describeImage: async () => {
        visionCalls += 1;
        return "desc";
      },
    });
    const res = await runner.runLook(
      { ref: "inbound/a.png", mode: "view" },
      createRoundRecallLookState(),
    );
    expect(res.ok).toBe(false);
    expect(visionCalls).toBe(0);
    expect(res.content).toBe(
      "看图功能已临时关闭，等模型服务恢复了再让你看，可以告诉对方先用文字描述图片",
    );
  });

  it(track("RES-01"), () => {
    let dispatched = false;
    const runner = new ResearchRunner({
      execute: async () => {
        dispatched = true;
      },
    });
    const res = runner.dispatch("70001", {
      mode: "general",
      task: "查画廊",
      urls: ["https://e-hentai.org/g/123456/abcdef0123/"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok)
      expect(res.reason).toContain("是 EH 站点，不能走普通调研：要查 EH 请把 mode 改为 eh");
    expect(dispatched).toBe(false);
  });

  it(track("RES-02"), () => {
    const runner = new ResearchRunner({ execute: async () => {} });
    const res = runner.dispatch("70001", {
      mode: "general",
      task: "以图反查",
      refs: ["inbound/a.png"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe(
        "附图 refs 只有 EH 模式能用（以图反查出处）：要去掉 refs，或把 mode 改为 eh",
      );
    }
  });

  it(track("VID-01"), async () => {
    const runner = new VideoRunner({
      provider: {
        watchVideo: async () => ({ summary: "watched" }),
        fetchCard: async () => ({
          summary: "卡片元数据",
          rawThirdPartyText: "评论 https://spam.example/x",
        }),
      },
    });
    const res = await runner.run({ url: "BV1xx411c7mD", mode: "card", withComments: true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.registeredWatched).toBe(false);
      expect(res.whitelistedCanonical).toBe(false);
    }
    expect(runner.getStats().viewsThisRound).toBe(0);
    expect(runner.getWhitelist().has("https://spam.example/x")).toBe(false);
  });

  it(track("LINK-01"), () => {
    const wl = new RoundUrlWhitelist(40);
    for (let i = 1; i <= 42; i++) {
      wl.recordFromToolOutput("search", `https://site${i}.example/p`);
    }
    expect(wl.list().length).toBe(40);
    expect(wl.has("https://site1.example/p")).toBe(false);
    expect(wl.has("https://site2.example/p")).toBe(false);
    expect(wl.has("https://site42.example/p")).toBe(true);
    wl.clear();
    expect(wl.registerExplicit("HTTPS://Example.COM/Path/AbC.")).toBe(true);
    expect(wl.list()).toEqual(["https://Example.COM/Path/AbC"]);
    wl.clear();
    expect(wl.list()).toEqual([]);
  });

  it(track("CODE-01"), async () => {
    const { clock, advance } = makeClock();
    const { store: outboxStore } = makeOutboxStore();
    const runner = new CodingRunner({
      getConfig: () => ({
        enabled: true,
        cooldownSeconds: 30,
        idleResetMinutes: 30,
        defaultTheme: "dark",
      }),
      clock,
      outboxStore,
      modelClient: {
        complete: async () => ({ text: "ok", toolCalls: [], stopReason: "stop" }),
      },
      resolveModel: () => ({
        provider: "p",
        model: "m",
        baseUrl: "http://x",
        apiKey: "k",
        api: "openai",
        supportsVision: true,
      }),
      resolveSandboxRoot: () => "/sandbox/s1",
      createSandbox: makeSandbox,
    });
    const r1 = await runner.handle({
      platform: "qq",
      chatKind: "group",
      text: "/coding hi",
      isMaster: false,
      groupId: "70001",
      allowedGroups: ["70001"],
      sessionKey: "qq:group:70001",
      baseIdempotencyKey: "k1",
    });
    expect(r1.action).toBe("delivered");
    advance(12_000);
    const r2 = await runner.handle({
      platform: "qq",
      chatKind: "group",
      text: "/coding hi2",
      isMaster: false,
      groupId: "70001",
      allowedGroups: ["70001"],
      sessionKey: "qq:group:70001",
      baseIdempotencyKey: "k2",
    });
    expect(r2.code).toBe("cooldown");
    expect(r2.text).toBe("/coding 太频繁了，18 秒后再试。");
  });

  it(track("CODE-02"), async () => {
    const { clock } = makeClock();
    const { store: outboxStore } = makeOutboxStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runner = new CodingRunner({
      getConfig: () => ({
        enabled: true,
        cooldownSeconds: 30,
        idleResetMinutes: 30,
        defaultTheme: "dark",
      }),
      clock,
      outboxStore,
      modelClient: {
        complete: async () => {
          await gate;
          return { text: "done", toolCalls: [], stopReason: "stop" };
        },
      },
      resolveModel: () => ({
        provider: "p",
        model: "m",
        baseUrl: "http://x",
        apiKey: "k",
        api: "openai",
        supportsVision: true,
      }),
      resolveSandboxRoot: () => "/sandbox/s1",
      createSandbox: makeSandbox,
    });
    const p1 = runner.handle({
      platform: "qq",
      chatKind: "group",
      text: "/coding first",
      isMaster: true,
      allowedGroups: [],
      sessionKey: "qq:group:70001",
      baseIdempotencyKey: "c1",
    });
    const r2 = await runner.handle({
      platform: "qq",
      chatKind: "group",
      text: "/coding new",
      isMaster: true,
      allowedGroups: [],
      sessionKey: "qq:group:70001",
      baseIdempotencyKey: "c2",
    });
    expect(r2.code).toBe("busy");
    expect(r2.text).toBe("这个会话的 /coding 还在跑，等它回完再发。");
    release();
    await p1;
  });

  it(track("CODE-03"), async () => {
    const { clock } = makeClock();
    const { store: outboxStore, records } = makeOutboxStore();
    let callIdx = 0;
    const emojis: string[] = [];
    const runner = new CodingRunner({
      getConfig: () => ({
        enabled: true,
        cooldownSeconds: 30,
        idleResetMinutes: 30,
        defaultTheme: "dark",
      }),
      clock,
      outboxStore,
      modelClient: {
        complete: async () => {
          callIdx += 1;
          if (callIdx === 1) {
            return {
              text: "",
              toolCalls: [{ id: "t1", name: "grep", args: { pattern: "qsort" } }],
              stopReason: "tool_calls",
            };
          }
          return { text: "首段摘要\n\n快排正文", toolCalls: [], stopReason: "stop" };
        },
      },
      resolveModel: () => ({
        provider: "p",
        model: "m",
        baseUrl: "http://x",
        apiKey: "k",
        api: "openai",
        supportsVision: true,
      }),
      resolveSandboxRoot: () => "/sandbox/s1",
      createSandbox: makeSandbox,
      renderer: {
        health: async () => ({ ok: true, engine: "chromium", authConfigured: true }),
        renderQqMessages: async () => {
          throw new Error("boom");
        },
        renderMarkdown: async () => {
          throw new Error("card failed");
        },
      },
      onStatusEmoji: (ev) => {
        emojis.push(`${ev.phase}=${ev.emoji}`);
      },
    });
    const res = await runner.handle({
      platform: "qq",
      chatKind: "group",
      text: "/coding 解释一下快排",
      isMaster: true,
      allowedGroups: [],
      sessionKey: "qq:group:70001",
      baseIdempotencyKey: "k3",
    });
    expect(res.action).toBe("delivered");
    expect(res.statusPhases).toEqual(["thinking", "tooling", "rendering", "done"]);
    expect(emojis).toEqual(["thinking=托腮", "tooling=闪电", "rendering=茶", "done=OK"]);
    expect(res.deliveredKeys?.some((k) => k.endsWith("-lead"))).toBe(true);
    expect(res.deliveredKeys?.some((k) => k.endsWith("-text"))).toBe(true);
    expect(records.length).toBe(2);
  });

  it(track("WATCH-01"), async () => {
    const { clock } = makeClock();
    const store: WatchlistStorePort = { list: async () => [], save: async () => {} };
    const runner = new WatchRunner({
      store,
      clock,
      masterId: "10001",
      getGroupMembers: async () => ["10001", "20002"],
    });
    const res = await runner.handleCommand({
      groupId: "10001",
      text: "/关注列表",
      isMaster: true,
      chatKind: "private",
    });
    expect(res.handled).toBe(true);
    expect(res.reply).toBe("特别关注只管群里的群友，私聊里没有可关注的人");
  });

  it(track("WATCH-02"), async () => {
    const { clock } = makeClock();
    let entries: WatchlistEntry[] = [{ userId: "888888", note: "旧群友", addedAtMs: 1 }];
    const store: WatchlistStorePort = {
      list: async () => [...entries],
      save: async (_gid, next) => {
        entries = [...next];
      },
    };
    const runner = new WatchRunner({
      store,
      clock,
      masterId: "10001",
      getGroupMembers: async () => ["10001", "20002"],
    });
    const r1 = await runner.handleCommand({
      groupId: "70001",
      text: "/关注 10001 自己",
      isMaster: true,
      chatKind: "group",
    });
    expect(r1.reply).toBe("你是我的主人，不入特别关注名单——名单只收群友");
    const r2 = await runner.handleCommand({
      groupId: "70001",
      text: "/关注 999999 路人",
      isMaster: true,
      chatKind: "group",
    });
    expect(r2.reply).toBe("999999 不在这个群里，号可能抄错了，先核准再记");
    const r3 = await runner.handleCommand({
      groupId: "70001",
      text: "/取消关注 888888",
      isMaster: true,
      chatKind: "group",
    });
    expect(r3.reply).toBe("不再关注 888888 了");
    expect(entries).toEqual([]);

    // Successful add, context block injection, non-master silent, and 20-entry FIFO eviction.
    const members = ["10001", ...Array.from({ length: 21 }, (_, i) => String(20001 + i))];
    const fifoRunner = new WatchRunner({
      store,
      clock,
      masterId: "10001",
      getGroupMembers: async () => members,
    });
    const silentRes = await fifoRunner.handleCommand({
      groupId: "70001",
      text: "/关注 20001 偷看",
      isMaster: false,
      chatKind: "group",
    });
    expect(silentRes.handled).toBe(true);
    expect(silentRes.reply).toBeUndefined();
    for (let i = 0; i < 21; i += 1) {
      const uid = String(20001 + i);
      const added = await fifoRunner.handleCommand({
        groupId: "70001",
        text: `/关注 ${uid} 备注${i}`,
        isMaster: true,
        chatKind: "group",
      });
      expect(added.handled).toBe(true);
    }
    expect(entries.length).toBe(20);
    expect(entries.some((e) => e.userId === "20001")).toBe(false);
    expect(entries.some((e) => e.userId === "20021")).toBe(true);
    const ctx = await fifoRunner.getContextBlock("70001", { "20021": "群友21" });
    expect(ctx).toContain("20021");
    expect(ctx).toContain("备注20");
  });

  it("spec coverage S1: all 28 slice2 vectors executed", () => {
    const missing = VECTORS.map((v) => v.id).filter((id) => !COVERED_IDS.includes(id));
    expect(missing).toEqual([]);
    expect(new Set(COVERED_IDS).size).toBe(28);
  });
});
