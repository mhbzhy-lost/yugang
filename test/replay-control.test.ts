import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEngageNext } from "../src/channel/engage-next.ts";
import { createAsyncJobCoordinator } from "../src/app/async-jobs.ts";
import { groupStreamHost } from "../src/app/group-stream-host.ts";
import { replayNow, setReplayNowOverride } from "../src/app/replay-hooks.ts";
import { startReplayControlServer, startReplayControlServerFromEnv, type ReplayControlDeps } from "../src/app/replay-control.ts";
import type { ConversationId } from "@earendil-works/pi-durable";

function makeBaseDeps(overrides?: Partial<ReplayControlDeps>): ReplayControlDeps {
  return {
    engageNext: {
      flushNow: async () => "flushed",
      pendingShardIds: () => [],
      hasPendingWork: () => false,
    },
    hasDebouncerPending: () => false,
    isConversationBusy: () => false,
    conversations: () => [],
    asyncJobsIdle: () => true,
    pendingAsyncJobs: () => 0,
    hasPendingOutbox: async () => false,
    usageSnapshotOf: async () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 }),
    lastRoundOutcomeOf: () => undefined,
    drainLoop: async () => {},
    ...overrides,
  };
}

describe("engage-next manualBeats & flushNow", () => {
  it("skips automatic freeBeat on clock jumps when manualBeats=true and supports flushNow + pendingShardIds", async () => {
    let fakeNow = Date.UTC(2026, 11, 24, 3, 0, 0); // 03:00 (curfew hours in UTC+8 or local)
    let tickFn: (() => void) | undefined;
    let isBusy = false;
    const flushed: string[][] = [];

    const engage = createEngageNext({
      groups: () => ["qq:group:123"],
      busy: () => isBusy,
      manualBeats: true,
      onShard: async (_chatKey, items) => {
        flushed.push(items.map((m) => String(m.messageId)));
      },
      config: () => ({ freeSeconds: 3600, freeBrowsePerHour: 0, freeBatchMax: 50 }),
      now: () => fakeNow,
      setTimer: (fn) => {
        tickFn = fn;
        return {} as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    engage.start();
    engage.collectShard("qq:group:123", {
      messageId: "m1",
      userId: "1",
      nickname: "A",
      text: "hi",
      at: fakeNow,
    });
    engage.collectShard("qq:group:123", {
      messageId: "m2",
      userId: "2",
      nickname: "B",
      text: "yo",
      at: fakeNow + 1000,
    });

    assert.deepEqual(engage.pendingShardIds("qq:group:123"), ["m1", "m2"]);
    assert.equal(engage.hasPendingWork(), true);

    // Jump clock forward by 2 hours (> freeSeconds=3600)
    fakeNow += 7_200_000;
    tickFn?.();
    assert.equal(flushed.length, 0, "manualBeats must never auto-flush on tick");

    // Busy returns "busy" without draining shard
    isBusy = true;
    const busyRes = await engage.flushNow("qq:group:123");
    assert.equal(busyRes, "busy");
    assert.deepEqual(engage.pendingShardIds("qq:group:123"), ["m1", "m2"]);

    // Idle flushes immediately even during curfew
    isBusy = false;
    const flushRes = await engage.flushNow("qq:group:123");
    assert.equal(flushRes, "flushed");
    assert.deepEqual(flushed, [["m1", "m2"]]);
    assert.equal(engage.hasPendingWork(), false);

    // Flushing empty returns "empty"
    assert.equal(await engage.flushNow("qq:group:123"), "empty");
    // No onFreeIdle -> disabled
    assert.equal(await engage.triggerBrowseNow("qq:group:123"), "disabled");
    engage.stop();
  });

  it("supports triggerBrowseNow when onFreeIdle is wired", async () => {
    let isBusy = false;
    const triggered: { chatKey: string; windowId: string; topic: string; open: boolean }[] = [];
    const engage = createEngageNext({
      groups: () => ["qq:group:456"],
      busy: () => isBusy,
      manualBeats: true,
      onFreeIdle: async (chatKey, gate) => {
        triggered.push({ chatKey, windowId: gate.windowId, topic: gate.topic, open: gate.open });
      },
      config: () => ({ freeSeconds: 3600, freeBrowsePerHour: 0, freeBatchMax: 50 }),
    });

    isBusy = true;
    assert.equal(await engage.triggerBrowseNow("qq:group:456", "anime"), "busy");
    assert.equal(triggered.length, 0);

    isBusy = false;
    assert.equal(await engage.triggerBrowseNow("qq:group:456", "anime"), "ok");
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0]?.chatKey, "qq:group:456");
    assert.match(triggered[0]?.windowId ?? "", /^replay-browse-/);
    assert.equal(triggered[0]?.topic, "anime");
    assert.equal(triggered[0]?.open, true);
    assert.equal(engage.videoBrowseGateOf("qq:group:456")?.open, true);
    engage.stop();
  });
});

describe("AsyncJobCoordinator idle tracking", () => {
  it("reports isIdle() and pendingTotal() accurately", async () => {
    const coord = createAsyncJobCoordinator({
      conversationFor: async () => ({ id: 1 } as never),
      isConversationBusy: () => false,
      recordUsage: () => {},
      submitRound: async () => {},
      messages: () => ({}),
    });

    assert.equal(coord.isIdle(), true);
    assert.equal(coord.pendingTotal(), 0);

    const handle = coord.enqueue({
      chatKey: "qq:group:1",
      kind: "draw",
      brief: "test draw",
    });

    assert.equal(coord.isIdle(), false);
    await handle.settle({ status: "ok", summary: "done", mediaPaths: [], verifiedUrls: [], usage: [] }, "none");
    assert.equal(coord.isIdle(), true);
    await coord.stop();
  });
});

describe("replay-control loopback server", () => {
  it("refuses start when YUGANG_REPLAY!=1 or YUGANG_CONTAINER=1", async () => {
    const deps = makeBaseDeps();
    assert.equal(await startReplayControlServerFromEnv(deps, {}), undefined);
    assert.equal(
      await startReplayControlServerFromEnv(deps, {
        YUGANG_REPLAY: "1",
        YUGANG_CONTAINER: "1",
        YUGANG_REPLAY_CONTROL_PORT: "0",
      }),
      undefined,
    );
  });

  it("enforces Bearer auth, clock isolation, strict /idle, and /flush-beat sync", async () => {
    const shards = new Map<string, string[]>();
    let seq = 0;
    let busy = false;
    let debouncerPending = false;
    let asyncIdle = true;
    let outboxPending = false;

    const deps = makeBaseDeps({
      engageNext: {
        pendingShardIds: (ck) => shards.get(ck) ?? [],
        hasPendingWork: () => [...shards.values()].some((arr) => arr.length > 0),
        flushNow: async (ck) => {
          if (busy) return "busy";
          const items = shards.get(ck) ?? [];
          if (items.length === 0) return "empty";
          shards.delete(ck);
          seq += 1;
          return "flushed";
        },
      },
      isConversationBusy: () => busy,
      hasDebouncerPending: () => debouncerPending,
      asyncJobsIdle: () => asyncIdle,
      hasPendingOutbox: async () => outboxPending,
      conversations: () => [{ chatKey: "qq:group:1", id: 1 as ConversationId }],
      usageSnapshotOf: async () => ({ input: 100, output: 20, cacheRead: 10, cacheWrite: 0, total: 130, cost: 0.01 }),
      lastRoundOutcomeOf: (ck) =>
        ck === "qq:group:1" && seq > 0
          ? { seq, status: "done", spokeCount: 1, silentTag: false, assistantCalls: 1 }
          : undefined,
    });

    const srv = await startReplayControlServer({ port: 0, token: "test-tok", deps });
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { Authorization: "Bearer test-tok", "Content-Type": "application/json" };

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${base}/health`);
      assert.equal(unauth.status, 401);

      // Authorized /health
      const health = await fetch(`${base}/health`, { headers: auth });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });

      // /clock updates replayNow() without affecting Date.now()
      const realNowBefore = Date.now();
      const clockRes = await fetch(`${base}/clock`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ nowMs: 1700000000000 }),
      });
      assert.equal(clockRes.status, 200);
      assert.equal(replayNow(), 1700000000000);
      assert.ok(Date.now() >= realNowBefore && Date.now() < realNowBefore + 5000);

      await fetch(`${base}/clock`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ nowMs: null }),
      });
      assert.ok(Math.abs(replayNow() - Date.now()) < 1000);

      // /idle checks every subsystem
      const checkIdle = async () => (await (await fetch(`${base}/idle`, { headers: auth })).json()) as { idle: boolean; totalUsage: { total: number } };
      assert.equal((await checkIdle()).idle, true);
      assert.equal((await checkIdle()).totalUsage.total, 130);

      busy = true;
      assert.equal((await checkIdle()).idle, false);
      busy = false;

      asyncIdle = false;
      assert.equal((await checkIdle()).idle, false);
      asyncIdle = true;

      debouncerPending = true;
      assert.equal((await checkIdle()).idle, false);
      debouncerPending = false;

      shards.set("qq:group:1", ["m1"]);
      assert.equal((await checkIdle()).idle, false);
      shards.delete("qq:group:1");

      outboxPending = true;
      assert.equal((await checkIdle()).idle, false);
      outboxPending = false;

      // /flush-beat waits for expectMessageIds and returns monotonic outcome
      setTimeout(() => {
        shards.set("qq:group:1", ["m1", "m2"]);
      }, 40);
      const flushRes = await fetch(`${base}/flush-beat`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: "qq:group:1", expectMessageIds: ["m1", "m2"], waitMs: 2000 }),
      });
      assert.equal(flushRes.status, 200);
      const flushBody = (await flushRes.json()) as { status: string; outcome?: { seq: number; spokeCount: number } };
      assert.equal(flushBody.status, "flushed");
      assert.equal(flushBody.outcome?.seq, 1);
      assert.equal(flushBody.outcome?.spokeCount, 1);

      // /flush-beat times out if expected messageId never arrives
      const timeoutRes = await fetch(`${base}/flush-beat`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: "qq:group:1", expectMessageIds: ["never"], waitMs: 120 }),
      });
      assert.equal(timeoutRes.status, 408);
    } finally {
      setReplayNowOverride(null);
      await srv.close();
    }
  });

  it("supports POST /warm-read (y=20 context pool) and POST /free-browse", async () => {
    const testChatKey = "qq:group:999001";
    groupStreamHost.resetChat(testChatKey);
    let seq = 0;
    let browseStatus: "ok" | "busy" | "disabled" = "ok";
    const browseCalls: { chatKey: string; topic?: string }[] = [];

    const deps = makeBaseDeps({
      engageNext: {
        flushNow: async () => "empty",
        pendingShardIds: () => [],
        hasPendingWork: () => false,
        triggerBrowseNow: async (chatKey, topic) => {
          browseCalls.push({ chatKey, ...(topic !== undefined ? { topic } : {}) });
          if (browseStatus === "ok") seq += 1;
          return browseStatus;
        },
      },
      lastRoundOutcomeOf: (ck) =>
        ck === testChatKey && seq > 0
          ? { seq, status: "done", spokeCount: 1, assistantCalls: 1 }
          : undefined,
    });

    const srv = await startReplayControlServer({ port: 0, token: "warm-tok", deps });
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { Authorization: "Bearer warm-tok", "Content-Type": "application/json" };

    try {
      // Invalid body -> 400
      const badWarm = await fetch(`${base}/warm-read`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: testChatKey, messages: "not-array" }),
      });
      assert.equal(badWarm.status, 400);

      // Warm-read 30 messages and markRead=true
      const baseAt = 1700000000000;
      const warmMessages = Array.from({ length: 30 }, (_, i) => ({
        id: `w-${i + 1}`,
        userId: `${1000 + i}`,
        nickname: `U${i}`,
        text: `warm ${i + 1}`,
        at: baseAt + i * 1000,
      }));
      const warmRes = await fetch(`${base}/warm-read`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: testChatKey, messages: warmMessages, markRead: true }),
      });
      assert.equal(warmRes.status, 200);
      assert.deepEqual(await warmRes.json(), { ok: true, count: 30, lastSeq: 30, markedRead: true });

      // Immediately after warm-read, planTimedWindow must see 0 unread
      assert.equal(await groupStreamHost.planTimedWindow(testChatKey), undefined);

      // After 3 new inbound messages, anchorSeq=31, minSeq=11 (y=20 context), maxSeq=33
      for (let i = 0; i < 3; i++) {
        groupStreamHost.appendInbound(testChatKey, {
          id: `n-${i + 1}`,
          userId: "2000",
          nickname: "NewUser",
          text: `new ${i + 1}`,
          at: baseAt + 40_000 + i * 1000,
          entered: true,
        });
      }
      const planned = await groupStreamHost.planTimedWindow(testChatKey);
      assert.ok(planned);
      assert.equal(planned.window.anchorSeq, 31);
      assert.equal(planned.window.minSeq, 11);
      assert.equal(planned.window.maxSeq, 33);
      assert.equal(planned.unreadCount, 3);

      // POST /free-browse ok
      const browseRes = await fetch(`${base}/free-browse`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: testChatKey, topic: "game" }),
      });
      assert.equal(browseRes.status, 200);
      const browseBody = (await browseRes.json()) as { status: string; outcome?: { seq: number } };
      assert.equal(browseBody.status, "ok");
      assert.equal(browseBody.outcome?.seq, 1);
      assert.deepEqual(browseCalls, [{ chatKey: testChatKey, topic: "game" }]);

      // POST /free-browse busy -> 409
      browseStatus = "busy";
      const busyRes = await fetch(`${base}/free-browse`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: testChatKey }),
      });
      assert.equal(busyRes.status, 409);

      // POST /free-browse disabled -> 200
      browseStatus = "disabled";
      const disabledRes = await fetch(`${base}/free-browse`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatKey: testChatKey }),
      });
      assert.equal(disabledRes.status, 200);
      assert.deepEqual(await disabledRes.json(), { status: "disabled" });
    } finally {
      groupStreamHost.resetChat(testChatKey);
      await srv.close();
    }
  });
});
