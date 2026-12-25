import { describe, expect, it, vi } from "vitest";
import {
  CODING_BROWSER_MAX_STEPS_PER_TURN,
  CODING_LOOK_MAX_PER_TURN,
  CODING_SEARCH_MAX_PER_TURN,
  type CodingInboundRequest,
  type CodingModelTarget,
  CodingRunner,
  type CodingStatusEvent,
} from "../src/app/coding_runner.ts";
import {
  ResearchRunner,
  RoundUrlWhitelist,
  VideoProviderError,
  type VideoProviderPort,
  VideoRunner,
} from "../src/app/research_video_runner.ts";
import {
  CODING_BUSY_TEXT,
  CODING_DISABLED_TEXT,
  CODING_EMPTY_OUTPUT_TEXT,
  CODING_OBSERVATION_MAX_CODEPOINTS,
  CODING_RESET_TEXT,
  CODING_USAGE_TEXT,
  formatCodingFailure,
} from "../src/domain/coding_policy.ts";
import type { Clock, ModelClient, OutboxRecord, OutboxStore } from "../src/domain/ports.ts";
import type { RendererClientPort, SandboxExecPort } from "../src/domain/ports_ext.ts";
import {
  RESEARCH_ACK_EH,
  RESEARCH_ACK_GENERAL,
  RESEARCH_BUSY_TEXT,
  RESEARCH_REFS_INVALID_TEXT,
  RESEARCH_REFS_NON_EH_TEXT,
} from "../src/domain/research_video_policy.ts";

const makeClock = (startMs = 1_700_000_000_000) => {
  let now = startMs;
  const clock: Clock = { nowMs: () => now, localHour: () => 12, formatLocal: (m) => `${m}` };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const makeOutbox = (): OutboxStore & { records: OutboxRecord[] } => {
  const records: OutboxRecord[] = [];
  const sent = new Set<string>();
  return {
    records,
    enqueue: async (b) => void records.push(...b),
    listBySession: async (sk) => records.filter((r) => r.sessionKey === sk),
    listAllSessions: async () => [...new Set(records.map((r) => r.sessionKey))],
    markInflight: async (id, at) => {
      const r = records.find((x) => x.id === id);
      if (r) Object.assign(r, { status: "inflight", inflightAtMs: at });
    },
    remove: async (id) => {
      const i = records.findIndex((x) => x.id === id);
      if (i !== -1) records.splice(i, 1);
    },
    hasSentKey: async (k) => sent.has(k),
    recordSentKey: async (k) => void sent.add(k),
  };
};

const makeSandbox = (root: string): SandboxExecPort => {
  const files = new Map([["a.ts", "export const x = 1;"]]);
  return {
    resolveSafePath: (rel) => `${root}/${rel}`,
    readFile: async (rel) => files.get(rel) ?? "",
    writeFile: async (rel, c) => void files.set(rel, c),
    editFile: async (rel, t, r) => {
      const cur = files.get(rel);
      if (!cur?.includes(t)) return false;
      files.set(rel, cur.replace(t, r));
      return true;
    },
    grep: async (p) => [...files.entries()].filter(([, v]) => v.includes(p)).map(([k]) => k),
    bash: async (cmd) => ({ exitCode: 0, stdout: `ran:${cmd}`, stderr: "" }),
  };
};

const MODEL: CodingModelTarget = {
  provider: "openai",
  model: "gpt-test",
  baseUrl: "https://api.example.com",
  apiKey: "sk-test",
  api: "chat",
  supportsVision: false,
};

const reqBase = (
  sessionKey = "qq:group:100",
  extra?: Partial<CodingInboundRequest>,
): CodingInboundRequest => ({
  sessionKey,
  platform: "qq",
  chatKind: "group",
  groupId: "100",
  allowedGroups: ["100"],
  isMaster: true,
  text: "",
  baseIdempotencyKey: "k1",
  ...extra,
});

function setup(opts?: {
  model?: CodingModelTarget | null;
  complete?: ModelClient["complete"];
  renderer?: RendererClientPort;
  search?: (q: string) => Promise<string>;
  look?: (root: string, ref: string) => Promise<string>;
  withBrowser?: boolean;
}) {
  const { clock, advance } = makeClock();
  const outboxStore = makeOutbox();
  const statuses: CodingStatusEvent[] = [];
  const config = {
    enabled: true,
    cooldownSeconds: 30,
    idleResetMinutes: 30,
    defaultTheme: "dark" as const,
  };
  const target = opts?.model === null ? null : (opts?.model ?? MODEL);
  const runner = new CodingRunner({
    getConfig: () => config,
    clock,
    outboxStore,
    modelClient: {
      complete:
        opts?.complete ?? (async () => ({ text: "首段摘要\n\n详细代码说明", toolCalls: [] })),
    },
    resolveModel: () => target,
    resolveSandboxRoot: (sk, scopeId) => `/sandbox/${sk}/${scopeId}`,
    createSandbox: makeSandbox,
    ...(opts?.search ? { search: opts.search } : {}),
    ...(opts?.look ? { look: opts.look } : {}),
    ...(opts?.renderer ? { renderer: opts.renderer } : {}),
    ...(opts?.withBrowser
      ? {
          browser: {
            health: async () => ({ ok: true, engine: "m" }),
            action: async () => ({ ok: true }),
            abort: async () => {},
            close: async () => {},
          },
        }
      : {}),
    onStatusEmoji: (ev) => void statuses.push(ev),
  });
  return { runner, outboxStore, statuses, config, advance };
}

describe("CodingRunner", () => {
  it("handles non-command, usage, reset, access control, and disabled toggle", async () => {
    const s = setup();
    const g = (extra: Partial<CodingInboundRequest>) =>
      s.runner.handle(reqBase("qq:group:100", extra));
    expect((await g({ isMaster: false, text: "hello" })).handled).toBe(false);
    expect((await g({ isMaster: false, groupId: "999", text: "/coding hi" })).action).toBe(
      "silent",
    );
    expect((await g({ isMaster: false, chatKind: "private", text: "/coding hi" })).action).toBe(
      "silent",
    );
    expect((await g({ isMaster: false, text: "/coding" })).text).toBe(CODING_USAGE_TEXT);
    const resetRes = await g({ isMaster: false, text: "/coding new" });
    expect([resetRes.action, resetRes.text]).toEqual(["reset", CODING_RESET_TEXT]);
    s.config.enabled = false;
    const off = await g({ text: "/coding hi" });
    expect([off.action, off.text]).toEqual(["reply", CODING_DISABLED_TEXT]);
  });

  it("enforces non-master cooldown with failure rollback and exempts master", async () => {
    let fail = false;
    const s = setup({
      complete: async () => {
        if (fail) throw new Error("boom");
        return { text: "ok", toolCalls: [] };
      },
    });
    const run = (isMaster: boolean, k: string) =>
      s.runner.handle(
        reqBase("qq:group:100", { isMaster, text: "/coding q", baseIdempotencyKey: k }),
      );
    expect((await run(false, "k1")).action).toBe("delivered");
    const cool = await run(false, "k2");
    expect(cool.code).toBe("cooldown");
    expect(cool.text).toContain("30 秒后再试");
    expect((await run(true, "km")).action).toBe("delivered");
    s.advance(31_000);
    fail = true;
    const err = await run(false, "k3");
    expect([err.action, err.text, s.statuses.at(-1)?.emoji]).toEqual([
      "failed",
      formatCodingFailure("internal"),
      "晕",
    ]);
    fail = false;
    expect((await run(false, "k4")).action).toBe("delivered");
  });

  it("enforces single-flight lock (including /coding new) and idle auto-reset", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = setup({
      complete: async () => {
        await gate;
        return { text: "done", toolCalls: [] };
      },
    });
    const p1 = s.runner.handle(
      reqBase("qq:group:200", {
        groupId: "200",
        allowedGroups: ["200"],
        text: "/coding long",
        baseIdempotencyKey: "a",
      }),
    );
    const busy = await s.runner.handle(
      reqBase("qq:group:200", {
        groupId: "200",
        allowedGroups: ["200"],
        text: "/coding new",
        baseIdempotencyKey: "b",
      }),
    );
    expect([busy.code, busy.text]).toEqual(["busy", CODING_BUSY_TEXT]);
    release();
    const r1 = await p1;
    expect(r1.action).toBe("delivered");
    s.advance(31 * 60_000);
    const r2 = await s.runner.handle(
      reqBase("qq:group:200", {
        groupId: "200",
        allowedGroups: ["200"],
        text: "/coding fresh",
        baseIdempotencyKey: "c",
      }),
    );
    expect(r2.scopeId).not.toBe(r1.scopeId);
  });

  it("delivers lead -> card with theme, degrades to text on render error, skips degrade on abort", async () => {
    const renderer: RendererClientPort = {
      health: async () => ({ ok: true, engine: "m", authConfigured: false }),
      renderQqMessages: async () => ({ png: new Uint8Array([1]), truncated: false }),
      renderMarkdown: vi.fn(async () => ({
        png: new Uint8Array([137, 80, 78, 71]),
        truncated: false,
      })),
    };
    const s = setup({ renderer });
    const r1 = await s.runner.handle(
      reqBase("qq:group:300", {
        groupId: "300",
        allowedGroups: ["300"],
        text: "/coding x",
        baseIdempotencyKey: "r1",
      }),
    );
    expect(r1.deliveredKeys).toEqual(["r1-lead", "r1-card"]);
    expect(s.statuses.map((e) => e.emoji)).toEqual(["托腮", "茶", "OK"]);
    expect(renderer.renderMarkdown).toHaveBeenCalledWith(
      { markdown: "详细代码说明", theme: "dark" },
      undefined,
    );
    (renderer.renderMarkdown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("down"));
    expect(
      (
        await s.runner.handle(
          reqBase("qq:group:300", {
            groupId: "300",
            allowedGroups: ["300"],
            text: "/coding y",
            baseIdempotencyKey: "r2",
          }),
        )
      ).deliveredKeys,
    ).toEqual(["r2-lead", "r2-text"]);
    const ac = new AbortController();
    (renderer.renderMarkdown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      ac.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const aborted = await s.runner.handle(
      reqBase("qq:group:300", {
        groupId: "300",
        allowedGroups: ["300"],
        text: "/coding z",
        baseIdempotencyKey: "r3",
        signal: ac.signal,
      }),
    );
    expect([aborted.action, aborted.code, aborted.deliveredKeys]).toEqual([
      "failed",
      "aborted",
      ["r3-lead"],
    ]);
  });

  it("enforces tool limits, meme-inbox fence, 16k+secret scrub, vision look gating, empty, and no_model", async () => {
    const obs: string[] = [];
    let step = 0;
    const calls = [
      ...Array.from({ length: CODING_SEARCH_MAX_PER_TURN + 1 }, (_, i) => ({
        id: `s${i}`,
        name: "search",
        args: { query: `q${i}` },
      })),
      ...Array.from({ length: CODING_BROWSER_MAX_STEPS_PER_TURN + 1 }, (_, i) => ({
        id: `b${i}`,
        name: "browser",
        args: { action: "snapshot" },
      })),
      ...Array.from({ length: CODING_LOOK_MAX_PER_TURN + 1 }, (_, i) => ({
        id: `l${i}`,
        name: "look",
        args: { ref: "inbound/a.png" },
      })),
      { id: "f1", name: "read", args: { path: "meme-inbox/secret.png" } },
      { id: "r1", name: "read", args: { path: "a.ts" } },
    ];
    const s = setup({
      withBrowser: true,
      search: async () =>
        `sk-1234567890abcdef https://Example.com/Doc. ${"x".repeat(CODING_OBSERVATION_MAX_CODEPOINTS + 50)}`,
      look: async (_root, ref) => `looked:${ref}`,
      complete: async (req) => {
        step += 1;
        if (step === 1) {
          expect(req.tools?.map((t) => t.name)).toContain("look");
          return { text: "", toolCalls: calls };
        }
        for (const m of req.messages) if (m.role === "tool") obs.push(m.content);
        return { text: "ok", toolCalls: [] };
      },
    });
    const res = await s.runner.handle(
      reqBase("qq:group:400", {
        groupId: "400",
        allowedGroups: ["400"],
        text: "/coding inspect",
        baseIdempotencyKey: "t1",
      }),
    );
    expect(res.action).toBe("delivered");
    expect(res.allowedUrls).toContain("https://Example.com/Doc");
    expect(obs[0]).not.toContain("sk-1234567890abcdef");
    expect(Array.from(obs[0] ?? "").length).toBeLessThanOrEqual(CODING_OBSERVATION_MAX_CODEPOINTS);
    expect(obs[CODING_SEARCH_MAX_PER_TURN]).toContain("上限");
    expect(obs.some((o) => o.includes("browser 单回合动作步数已达上限"))).toBe(true);
    expect(obs.some((o) => o.includes("look 单回合已达上限"))).toBe(true);
    expect(obs.some((o) => o.includes("受围栏限制"))).toBe(true);
    expect(s.runner.getToolSpecs(true).map((t) => t.name)).not.toContain("look");
    const empty = await setup({
      complete: async () => ({ text: "  ", toolCalls: [] }),
    }).runner.handle(reqBase("qq:group:401", { text: "/coding b" }));
    expect([empty.action, empty.text]).toEqual(["empty", CODING_EMPTY_OUTPUT_TEXT]);
    expect(
      (await setup({ model: null }).runner.handle(reqBase("qq:group:402", { text: "/coding hi" })))
        .code,
    ).toBe("no_model");
  });
});

describe("ResearchRunner & VideoRunner & RoundUrlWhitelist", () => {
  it("handles EH auto-routing, fences, and per-group single-flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runner = new ResearchRunner({
      execute: vi.fn(async () => {
        await gate;
      }),
    });
    expect(
      runner.dispatch("g1", {
        mode: "general",
        task: "find",
        urls: ["https://e-hentai.org/g/1/a/"],
      }).ok,
    ).toBe(false);
    const badRefs = runner.dispatch("g1", {
      mode: "general",
      task: "find",
      refs: ["inbound/1.png"],
    });
    expect(badRefs.ok ? "" : badRefs.reason).toBe(RESEARCH_REFS_NON_EH_TEXT);
    const eh = runner.dispatch("g1", {
      task: "找图",
      urls: ["https://e-hentai.org/g/123/abc/"],
      refs: ["inbound/1.png"],
      inboundRefs: ["inbound/1.png"],
    });
    expect(eh.ok).toBe(true);
    if (!eh.ok) return;
    expect([eh.mode, eh.ackText]).toEqual(["eh", RESEARCH_ACK_EH]);
    const dup = runner.dispatch("g1", { task: "again" });
    expect(dup.ok ? "" : dup.reason).toBe(RESEARCH_BUSY_TEXT);
    const gen = runner.dispatch("g2", { task: "普通调研" });
    expect(gen.ok && gen.ackText).toBe(RESEARCH_ACK_GENERAL);
    release();
    await eh.taskPromise;
    if (gen.ok) await gen.taskPromise;
    const badPath = runner.dispatch("g1", {
      mode: "eh",
      task: "查",
      refs: ["gen/fake.png"],
      inboundRefs: ["inbound/1.png"],
    });
    expect(badPath.ok ? "" : badPath.reason).toBe(RESEARCH_REFS_INVALID_TEXT);
  });

  it("enforces video watch vs card quotas, truncation, audio, triage, and whitelist", async () => {
    const provider: VideoProviderPort = {
      watchVideo: vi.fn(async () => ({
        summary: "视频摘要",
        rawThirdPartyText: "https://evil.example/spam",
      })),
      fetchCard: vi.fn(async () => ({
        summary: "卡片",
        rawThirdPartyText: "https://spam.example/x",
      })),
    };
    const wl = new RoundUrlWhitelist(40);
    const runner = new VideoRunner({
      provider,
      whitelist: wl,
      getConfig: () => ({
        browseMaxViewsPerRound: 2,
        dailyBudget: 3,
        asrEnabled: true,
        audioEnabled: true,
        audioMaxSeconds: 999,
      }),
    });
    const card = await runner.run({ url: "BV1xx411c7mD", withComments: true });
    expect(card.ok && [card.mode, card.registeredWatched, card.whitelistedCanonical]).toEqual([
      "card",
      false,
      false,
    ]);
    expect(runner.getStats()).toEqual({ viewsThisRound: 0, dailyUsed: 0, watchedBvIds: [] });
    expect(wl.list()).toEqual([]);

    const w1 = await runner.run({
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      durationSeconds: 2400,
    });
    expect(
      w1.ok && [w1.truncated, w1.transcribeAudio, w1.audioMaxSeconds, w1.registeredWatched],
    ).toEqual([true, true, 300, true]);
    expect(wl.list()).toEqual(["https://www.bilibili.com/video/BV1xx411c7mD"]);

    expect((await runner.run({ url: "BV1yy411c7mD" })).ok).toBe(true);
    const rCap = await runner.run({ url: "BV1zz411c7mD" });
    expect(rCap.ok ? "" : rCap.code).toBe("round_limit");
    runner.resetRound();
    expect(wl.list()).toEqual([]);
    expect((await runner.run({ url: "BV1aa411c7mD" })).ok).toBe(true);
    const dCap = await runner.run({ url: "BV1bb411c7mD" });
    expect(dCap.ok ? "" : dCap.code).toBe("daily_budget");
    runner.resetDailyBudget();
    (provider.watchVideo as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new VideoProviderError("rate_limited", "412"),
    );
    const rl = await runner.run({ url: "BV1cc411c7mD" });
    expect(rl.ok ? "" : rl.reason).toBe("B 站今天限流了：412");
  });

  it("evicts oldest URLs beyond 40 and ignores exempt tools in RoundUrlWhitelist", () => {
    const wl = new RoundUrlWhitelist(40);
    expect(wl.recordFromToolOutput("recall_messages", "https://a.example/1")).toBe(0);
    expect(wl.recordFromToolOutput("remind", "https://a.example/2")).toBe(0);
    expect(wl.recordFromToolOutput("video", "https://a.example/3", "card")).toBe(0);
    for (let i = 1; i <= 41; i += 1) wl.recordFromToolOutput("search", `HTTPS://Ex.com/Path${i}.,`);
    expect([
      wl.list().length,
      wl.has("https://Ex.com/Path1"),
      wl.has("https://Ex.com/Path41"),
    ]).toEqual([40, false, true]);
  });
});
