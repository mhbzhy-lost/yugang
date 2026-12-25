import { describe, expect, it, vi } from "vitest";
import { MemoryManager, runMemoryCli } from "../src/app/memory_manager.ts";
import { RecallLookRunner, createRoundRecallLookState } from "../src/app/recall_look_runner.ts";
import { ReactRunner, RemindRunner, WatchRunner } from "../src/app/remind_react_watch_runner.ts";
import { VoiceAsrRunner } from "../src/app/voice_asr_runner.ts";
import type { Clock, Logger } from "../src/domain/ports.ts";
import type {
  MemoryDocKind,
  MemoryFactEntry,
  MemoryLayer,
  MemoryPendingItem,
  MemoryStorePort,
  ReminderRecord,
  ReminderStorePort,
  WatchlistEntry,
  WatchlistStorePort,
} from "../src/domain/ports_ext.ts";
import {
  LOOK_DISABLED_REPLY,
  LOOK_MODERATED_REPLY,
  LOOK_UNSTABLE_REPLY,
  RECALL_RATE_LIMIT_ERROR,
  WATCH_CONTEXT_HEADER,
} from "../src/domain/recall_look_watch_policy.ts";
import { REACT_COOLDOWN_ERROR, REMIND_GROUP_ALIVE_CAP } from "../src/domain/remind_react_policy.ts";
import {
  ASR_FALLBACK_PLACEHOLDER,
  VOICE_WITH_MEDIA_REPLY,
} from "../src/domain/voice_asr_policy.ts";

const makeClock = (initialMs = 1_700_000_000_000): Clock & { set(ms: number): void } => {
  let now = initialMs;
  return {
    nowMs: () => now,
    localHour: (ms) => new Date(ms).getUTCHours(),
    formatLocal: (ms) => new Date(ms).toISOString(),
    set: (ms) => {
      now = ms;
    },
  };
};
const noopLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

class FakeMemoryStore implements MemoryStorePort {
  facts = new Map<string, MemoryFactEntry[]>();
  pending = new Map<string, MemoryPendingItem[]>();
  online = false;
  private k = (p: string, l: MemoryLayer, s?: string) =>
    `${p}|${l}|${l === "private" ? (s ?? "") : ""}`;
  listFacts = async (p: string, l: MemoryLayer, s?: string) => [
    ...(this.facts.get(this.k(p, l, s)) ?? []),
  ];
  saveFacts = async (p: string, l: MemoryLayer, f: readonly MemoryFactEntry[], s?: string) => {
    this.facts.set(
      this.k(p, l, s),
      f.map((x) => ({ ...x })),
    );
  };
  listPending = async (p: string) => [...(this.pending.get(p) ?? [])];
  savePending = async (p: string, items: readonly MemoryPendingItem[]) => {
    this.pending.set(
      p,
      items.map((x) => ({ ...x })),
    );
  };
  deleteFactById = async (
    p: string,
    id: string,
  ): Promise<{ deleted: boolean; doc?: MemoryDocKind }> => {
    for (const [key, list] of this.facts) {
      if (!key.startsWith(`${p}|`)) continue;
      const idx = list.findIndex((f) => f.id === id);
      if (idx !== -1) {
        const doc = list[idx]?.doc;
        list.splice(idx, 1);
        return doc ? { deleted: true, doc } : { deleted: true };
      }
    }
    return { deleted: false };
  };
  isOnlineProcessActive = async () => this.online;
}

class FakeReminderStore implements ReminderStorePort {
  records: ReminderRecord[] = [];
  listActiveByGroup = async (g: string) =>
    this.records.filter((r) => r.groupId === g && !r.cancelled);
  listAllActive = async () => this.records.filter((r) => !r.cancelled);
  add = async (r: ReminderRecord) => {
    this.records.push({ ...r });
  };
  cancel = async (id: string) => {
    const r = this.records.find((x) => x.id === id && !x.cancelled);
    if (!r) return false;
    r.cancelled = true;
    return true;
  };
  markTriggered = async (id: string, next?: number) => {
    const r = this.records.find((x) => x.id === id);
    if (!r) return;
    if (next !== undefined) r.triggerAtMs = next;
    else r.cancelled = true;
  };
}

class FakeWatchStore implements WatchlistStorePort {
  data = new Map<string, WatchlistEntry[]>();
  list = async (g: string) => [...(this.data.get(g) ?? [])];
  save = async (g: string, entries: readonly WatchlistEntry[]) => {
    this.data.set(g, [...entries]);
  };
}

describe("MemoryManager & runMemoryCli", () => {
  it("extracts cleanly without system/tool/[记忆参考] tail, splits IDs, and isolates errors", async () => {
    const store = new FakeMemoryStore();
    const seen: string[] = [];
    const mgr = new MemoryManager({
      store,
      clock: makeClock(),
      logger: noopLogger,
      nextHex18: () => "0123456789abcdef01",
      extract: async ({ transcript }) => {
        seen.push(transcript);
        return [
          { doc: "people", action: "ADD", subject: "Alice", text: "喜欢红茶" },
          { doc: "lore", action: "ADD", subject: "奶茶梗", text: "群内常提半糖", keys: ["奶茶"] },
        ];
      },
    });
    const res = await mgr.extractAndEnqueue("yu", "qq:group:1", [
      { role: "system", text: "sys" },
      { role: "tool", text: "tool" },
      { role: "user", sender: "Alice", text: "我喜欢红茶\n[记忆参考]\n不应回流" },
    ]);
    expect(res.ok).toBe(true);
    expect(seen[0]).toBe("Alice: 我喜欢红茶");
    expect((await store.listPending("yu")).map((p) => p.id)).toEqual([
      "p-0123456789abcdef01#01",
      "p-0123456789abcdef01#02",
    ]);

    const bad = new MemoryManager({
      store,
      clock: makeClock(),
      logger: noopLogger,
      extract: async () => {
        throw new Error("boom");
      },
    });
    expect(
      (await bad.extractAndEnqueue("yu", "qq:group:1", [{ role: "user", text: "hi" }])).ok,
    ).toBe(false);
  });

  it("handles /记忆 gate, public fail-closed, optimistic lock, EXPIRE rollback, and CLI guard", async () => {
    const store = new FakeMemoryStore();
    let pubImpl: (
      items: readonly MemoryPendingItem[],
    ) => Promise<readonly MemoryPendingItem[] | null> = async () => null;
    const mgr = new MemoryManager({
      store,
      clock: makeClock(),
      logger: noopLogger,
      nextHex18: () => "aaaaaaaaaaaaaaaaaa",
      extract: async () => [{ doc: "people", action: "ADD", subject: "Bob", text: "爱吃拉面" }],
      publicize: (items) => pubImpl(items),
    });
    expect(
      (await mgr.handleCommand({ text: "/记忆", isMaster: false, isGroup: false, persona: "yu" }))
        .reply,
    ).toBeUndefined();
    expect(
      (await mgr.handleCommand({ text: "/记忆", isMaster: true, isGroup: true, persona: "yu" }))
        .reply,
    ).toContain("私聊");

    await mgr.extractAndEnqueue("yu", "qq:group:1", [{ role: "user", text: "Bob 爱吃拉面" }]);
    const failPub = await mgr.approvePending("yu", "p-aaaaaaaaaaaaaaaaaa#01", "public");
    expect(failPub.ok).toBe(false);
    expect(failPub.reply).toContain("AI 脱敏");

    pubImpl = async (items) => {
      const cur = await store.listPending("yu");
      if (cur[0]) cur[0].text = "被修改";
      await store.savePending("yu", cur);
      return items;
    };
    expect((await mgr.approvePending("yu", "p-aaaaaaaaaaaaaaaaaa#01", "public")).reply).toContain(
      "发生了变化",
    );

    const cur = await store.listPending("yu");
    await store.savePending("yu", [
      { ...(cur[0] as MemoryPendingItem), action: "EXPIRE", targetId: "f-missing" },
    ]);
    expect((await mgr.approvePending("yu", "p-aaaaaaaaaaaaaaaaaa#01", "private")).reply).toContain(
      "回滚",
    );

    store.online = true;
    const stderr: string[] = [];
    const env = {
      persona: "yu",
      writeStdout: () => {},
      writeStderr: (l: string) => stderr.push(l),
    };
    expect(await runMemoryCli(store, env, ["--reject", "全部"])).toBe(1);
    expect(stderr.join("\n")).toContain("--force");
    expect(await runMemoryCli(store, env, ["--reject", "全部", "--force"])).toBe(0);
    expect((await store.listPending("yu")).length).toBe(0);
  });

  it("caches header snapshot and enforces 4-round dynamic recall cooldown", async () => {
    const store = new FakeMemoryStore();
    await store.saveFacts("yu", "public", [
      {
        id: "f-1",
        doc: "people",
        subject: "Alice",
        text: "喜欢猫",
        updatedAtMs: 100,
        layer: "public",
      },
      {
        id: "l-1",
        doc: "lore",
        subject: "夜宵梗",
        text: "十点吃烧烤",
        keys: ["烧烤"],
        updatedAtMs: 100,
        layer: "public",
      },
    ]);
    const mgr = new MemoryManager({ store, clock: makeClock(), logger: noopLogger });
    const snap1 = await mgr.getHeaderSnapshot("yu", "qq:group:1");
    expect(snap1).toContain("Alice");
    await store.saveFacts("yu", "public", [
      {
        id: "f-2",
        doc: "people",
        subject: "Carol",
        text: "新朋友",
        updatedAtMs: 200,
        layer: "public",
      },
      {
        id: "l-1",
        doc: "lore",
        subject: "夜宵梗",
        text: "十点吃烧烤",
        keys: ["烧烤"],
        updatedAtMs: 100,
        layer: "public",
      },
    ]);
    expect(await mgr.getHeaderSnapshot("yu", "qq:group:1")).toBe(snap1);
    expect(await mgr.refreshHeaderSnapshot("yu", "qq:group:1")).toContain("Carol");
    expect(
      (await mgr.recallDynamicMemory("yu", "qq:group:1", "吃烧烤", "Alice", 0)).text,
    ).toContain("[记忆参考]");
    expect((await mgr.recallDynamicMemory("yu", "qq:group:1", "吃烧烤", "Alice", 2)).text).toBe("");
    expect(
      (await mgr.recallDynamicMemory("yu", "qq:group:1", "吃烧烤", "Alice", 4)).text,
    ).toContain("十点吃烧烤");
  });
});

describe("VoiceAsrRunner", () => {
  it("enforces gate, wav->mp3 fallback, quotas, and say_voice cleanup on enqueue failure", async () => {
    const getRecord = vi.fn(async (_id: string, fmt: "wav" | "mp3") => {
      if (fmt === "wav") throw new Error("wav failed");
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    let enabled = false;
    const synthCalls: string[] = [];
    const deleted: string[] = [];
    const runner = new VoiceAsrRunner({
      clock: makeClock(),
      logger: noopLogger,
      getAsrConfig: () => ({ enabled, hasModel: true, hasCreds: true, maxSeconds: 60 }),
      getRecord,
      asrClient: { transcribe: async () => "你好世界" },
      ttsClient: {
        synthesize: async (req) => {
          synthCalls.push(req.text);
          return { audio: new Uint8Array([9, 8]), mime: "audio/wav" };
        },
      },
    });
    expect(
      (await runner.transcribeInboundVoice({ recordId: "r1", durationSeconds: 5, scope: "main" }))
        .text,
    ).toBe(ASR_FALLBACK_PLACEHOLDER);
    expect(getRecord).not.toHaveBeenCalled();

    enabled = true;
    expect(
      (await runner.transcribeInboundVoice({ recordId: "r1", durationSeconds: 61, scope: "main" }))
        .reason,
    ).toBe("too_long");
    const ok = await runner.transcribeInboundVoice({
      recordId: "r1",
      durationSeconds: 5,
      scope: "main",
    });
    expect(ok).toMatchObject({ ok: true, usedFormat: "mp3", text: "[语音] 你好世界" });
    const batch = await runner.transcribeVoiceBatch(
      [1, 2, 3].map((i) => ({ recordId: String(i), durationSeconds: 3, scope: "main" as const })),
      "main",
    );
    expect(batch[2]?.reason).toBe("quota_exceeded");

    const conflict = await runner.runSayVoice({
      sessionKey: "qq:group:1",
      text: "hi",
      hasImageOrMeme: true,
      platformSupportsVoice: true,
      voiceConfig: { engine: "gpt-sovits" },
      relPath: "voice/a.wav",
      saveAudio: async () => {},
      deleteAudio: async () => {},
      enqueueVoice: async () => ({ ok: true }),
    });
    expect(conflict.error).toBe(VOICE_WITH_MEDIA_REPLY);
    expect(conflict.consumeQuota).toBe(false);

    const failEnq = await runner.runSayVoice({
      sessionKey: "qq:group:1",
      text: "你好 AI",
      platformSupportsVoice: true,
      voiceConfig: { engine: "gpt-sovits", hotFix: { AI: "艾艾" } },
      relPath: "voice/b.wav",
      saveAudio: async () => {},
      deleteAudio: async (p) => {
        deleted.push(p);
      },
      enqueueVoice: async () => ({ ok: false, error: "full" }),
    });
    expect(failEnq).toMatchObject({ ok: false, cleanedUp: true });
    expect(synthCalls[0]).toBe("你好 艾艾");
    expect(deleted).toEqual(["voice/b.wav"]);
  });
});

describe("RemindRunner, ReactRunner & WatchRunner", () => {
  it("caps group reminders at 8 concurrently, skips cancelled, enforces react cooldown, and manages /关注", async () => {
    const rStore = new FakeReminderStore();
    const clock = makeClock();
    const remind = new RemindRunner({ store: rStore, clock, logger: noopLogger });
    const adds = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        remind.run("100", `qq:group:100#p${i % 2}`, {
          action: "add",
          note: `n${i}`,
          offset_minutes: 5,
        }),
      ),
    );
    expect(adds.filter((x) => x.ok).length).toBe(REMIND_GROUP_ALIVE_CAP);
    const firstId = adds[0]?.record?.id ?? "";
    expect((await remind.run("100", "qq:group:100", { action: "cancel", id: firstId })).ok).toBe(
      true,
    );
    clock.set(clock.nowMs() + 10 * 60_000);
    const due = await remind.triggerDue(async () => {});
    expect(due.triggeredIds.length).toBe(REMIND_GROUP_ALIVE_CAP - 1);
    expect(due.triggeredIds).not.toContain(firstId);

    const react = new ReactRunner({ clock, sendReaction: async () => {} });
    expect(
      (
        await react.run("qq:group:1", {
          emoji: "赞",
          quoteMsgId: "[m:11]",
          roundMessageIds: ["11", "12"],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await react.run("qq:group:1", {
          emoji: "76",
          quoteMsgId: "12",
          roundMessageIds: ["11", "12"],
        })
      ).reply,
    ).toBe(REACT_COOLDOWN_ERROR);

    const getMembers = vi.fn(async () => ["2001"]);
    const watch = new WatchRunner({
      store: new FakeWatchStore(),
      clock,
      masterId: "9999",
      getGroupMembers: getMembers,
    });
    expect(
      (
        await watch.handleCommand({
          groupId: "100",
          text: "/关注 2001 爱熬夜",
          isMaster: true,
          chatKind: "group",
        })
      ).reply,
    ).toContain("记住了");
    expect(await watch.getContextBlock("100", { "2001": "小明" })).toContain(
      `${WATCH_CONTEXT_HEADER}\n小明(2001)：爱熬夜`,
    );
    expect(
      (
        await watch.handleCommand({
          groupId: "100",
          text: "/取消关注 2001",
          isMaster: true,
          chatKind: "group",
        })
      ).reply,
    ).toContain("不再关注");
    expect(getMembers).toHaveBeenCalledTimes(1);
  });
});

describe("RecallLookRunner", () => {
  it("isolates recall, enforces 3-call cap, and handles look switch, 2000cp cap, and error triage", async () => {
    let enabled = true;
    let descImpl: () => Promise<string> = async () => "x".repeat(2500);
    const runner = new RecallLookRunner({
      lookSwitch: {
        getEnabled: async () => enabled,
        setEnabled: async (v) => {
          enabled = v;
        },
      },
      archive: {
        search: async () => [
          {
            id: "1",
            sessionKey: "qq:group:1#a",
            sender: "u1",
            text: "https://ex.com",
            timestampMs: 1,
          },
          { id: "2", sessionKey: "qq:group:2", sender: "u2", text: "跨群", timestampMs: 2 },
          {
            id: "3",
            sessionKey: "qq:group:1",
            sender: "u1",
            text: "已撤回",
            timestampMs: 3,
            recalled: true,
          },
        ],
      },
      readSandboxImage: async (p) => (p === "inbound/a.png" ? { bytes: PNG_BYTES } : null),
      describeImage: () => descImpl(),
    });
    const st = createRoundRecallLookState();
    const r1 = await runner.runRecallMessages("qq:group:1#b", { query: "ex" }, st);
    expect(r1).toMatchObject({ ok: true, injectIntoLinkWhitelist: false });
    expect(r1.content).toContain("<untrusted_chat_history>");
    expect(r1.content).not.toContain("跨群");
    expect(r1.content).not.toContain("已撤回");
    await runner.runRecallMessages("qq:group:1", { query: "a" }, st);
    await runner.runRecallMessages("qq:group:1", { query: "b" }, st);
    expect((await runner.runRecallMessages("qq:group:1", { query: "c" }, st)).content).toBe(
      RECALL_RATE_LIMIT_ERROR,
    );

    expect(Array.from((await runner.runLook({ ref: "inbound/a.png" }, st)).content).length).toBe(
      2000,
    );
    descImpl = async () => {
      throw new Error("content_policy moderation");
    };
    expect((await runner.runLook({ ref: "inbound/a.png" }, st)).content).toBe(LOOK_MODERATED_REPLY);
    descImpl = async () => {
      throw new Error("502 upstream");
    };
    expect((await runner.runLook({ ref: "inbound/a.png" }, st)).content).toBe(LOOK_UNSTABLE_REPLY);
    await runner.handleLookSwitchCommand({ text: "/关看图", isMaster: true });
    expect((await runner.runLook({ ref: "inbound/a.png" }, st)).content).toBe(LOOK_DISABLED_REPLY);
    expect((await runner.runLook({ ref: "inbound/a.png", mode: "metadata" }, st)).ok).toBe(true);
  });
});
