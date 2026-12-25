import { describe, expect, it } from "vitest";
import {
  CODING_BUSY_TEXT,
  CODING_DISABLED_TEXT,
  CODING_OBSERVATION_MAX_CODEPOINTS,
  CODING_STATUS_EMOJI,
  type CodingConfig,
  evaluateCodingAccess,
  formatCodingFailure,
  makeCodingIdempotencyKey,
  parseCodingCommand,
  scrubCodingObservation,
  shouldIdleReset,
} from "../src/domain/coding_policy.ts";
import { MAX_WHITELIST_URLS } from "../src/domain/egress_policy.ts";
import { extractNormalizedUrls } from "../src/domain/egress_text_checks.ts";
import {
  RESEARCH_ACK_EH,
  RESEARCH_ACK_GENERAL,
  RESEARCH_BUSY_TEXT,
  RESEARCH_REFS_INVALID_TEXT,
  RESEARCH_REFS_NON_EH_TEXT,
  VIDEO_MAX_DURATION_SECONDS,
  extractBiliBvId,
  formatVideoFailure,
  isWhitelistExemptTool,
  resolveVideoMode,
  validateResearchDispatch,
  validateVideoRequest,
} from "../src/domain/research_video_policy.ts";

describe("research_video_policy: dispatch_research (J1, RES-*)", () => {
  it("RES-01: hard-rejects EH URL in general mode or embedded in task", () => {
    const res = validateResearchDispatch(
      { mode: "general", task: "查画廊", urls: ["https://e-hentai.org/g/123456/abcdef0123/"] },
      false,
    );
    expect(res.ok).toBe(false);
    if (!res.ok)
      expect(res.reason).toContain("是 EH 站点，不能走普通调研：要查 EH 请把 mode 改为 eh");

    const inTask = validateResearchDispatch(
      { task: "帮我看看 https://exhentai.org/s/abc123/1234-1 这个" },
      false,
    );
    expect(inTask.ok).toBe(false);
    if (!inTask.ok) expect(inTask.reason).toContain("mode 改为 eh");
  });

  it("auto-routes omitted mode with EH URL to eh", () => {
    const urls = ["https://e-hentai.org/g/123456/abcdef0123/"];
    expect(validateResearchDispatch({ task: "查这个画廊", urls }, false)).toEqual({
      ok: true,
      mode: "eh",
      task: "查这个画廊",
      urls,
      refs: [],
      ackText: RESEARCH_ACK_EH,
    });
  });

  it("RES-02: rejects refs outside eh and validates inbound/* refs <= 5", () => {
    expect(
      validateResearchDispatch(
        { mode: "general", task: "以图反查", refs: ["inbound/a.png"] },
        false,
      ),
    ).toEqual({ ok: false, reason: RESEARCH_REFS_NON_EH_TEXT });

    expect(
      validateResearchDispatch(
        {
          mode: "eh",
          task: "找出处",
          refs: ["inbound/a.png", "inbound/b.jpg"],
          inboundRefs: ["inbound/a.png", "inbound/b.jpg"],
        },
        false,
      ).ok,
    ).toBe(true);
    expect(
      validateResearchDispatch(
        { mode: "eh", task: "找出处", refs: ["inbound/fake.png"], inboundRefs: ["inbound/a.png"] },
        false,
      ),
    ).toEqual({ ok: false, reason: RESEARCH_REFS_INVALID_TEXT });
    expect(
      validateResearchDispatch({ mode: "eh", task: "找出处", refs: ["gen/out.png"] }, false),
    ).toEqual({
      ok: false,
      reason: RESEARCH_REFS_INVALID_TEXT,
    });
    expect(
      validateResearchDispatch(
        {
          mode: "eh",
          task: "找出处",
          refs: ["inbound/1", "inbound/2", "inbound/3", "inbound/4", "inbound/5", "inbound/6"],
        },
        false,
      ),
    ).toEqual({ ok: false, reason: RESEARCH_REFS_INVALID_TEXT });
  });

  it("validates eh start URL, task lengths, and single-flight", () => {
    expect(
      validateResearchDispatch(
        {
          mode: "eh",
          task: "搜",
          urls: ["https://e-hentai.org/g/1/a/", "https://e-hentai.org/g/2/b/"],
        },
        false,
      ).ok,
    ).toBe(false);
    expect(
      validateResearchDispatch(
        { mode: "eh", task: "搜", urls: ["https://e-hentai.org/?f_search=cat"] },
        false,
      ).ok,
    ).toBe(false);
    expect(
      validateResearchDispatch(
        { mode: "eh", task: "搜", urls: ["https://e-hentai.org/s/abc/123-1"] },
        false,
      ).ok,
    ).toBe(true);

    expect(validateResearchDispatch({ mode: "general", task: "a".repeat(2000) }, false).ok).toBe(
      true,
    );
    expect(validateResearchDispatch({ mode: "general", task: "a".repeat(2001) }, false).ok).toBe(
      false,
    );
    expect(validateResearchDispatch({ mode: "eh", task: "a".repeat(1000) }, false).ok).toBe(true);
    expect(validateResearchDispatch({ mode: "eh", task: "a".repeat(1001) }, false).ok).toBe(false);

    const generalOk = validateResearchDispatch({ task: "普通调研" }, false);
    expect(generalOk.ok && generalOk.ackText).toBe(RESEARCH_ACK_GENERAL);
    expect(validateResearchDispatch({ task: "普通调研" }, true)).toEqual({
      ok: false,
      reason: RESEARCH_BUSY_TEXT,
    });
  });
});

describe("research_video_policy: video & link whitelist (J2–J3, VID-*, LINK-*)", () => {
  it("extracts BV IDs only from bare BV+10 or standard bilibili video URLs", () => {
    expect(extractBiliBvId("BV1xx411c7mD")).toBe("BV1xx411c7mD");
    expect(extractBiliBvId("https://www.bilibili.com/video/BV1xx411c7mD/?p=1")).toBe(
      "BV1xx411c7mD",
    );
    expect(extractBiliBvId("https://m.bilibili.com/video/BV1xx411c7mD")).toBe("BV1xx411c7mD");
    expect(extractBiliBvId("https://b23.tv/BV1xx411c7mD")).toBeNull();
    expect(extractBiliBvId("https://evil.example/video/BV1xx411c7mD")).toBeNull();
    expect(extractBiliBvId("看这个 BV1xx411c7mD")).toBeNull();
  });

  it("VID-01: card mode skips round quota, watched registry, and URL injection", () => {
    expect(resolveVideoMode({})).toBe("watch");
    expect(resolveVideoMode({ mode: "card" })).toBe("card");
    expect(resolveVideoMode({ withComments: true })).toBe("card");
    expect(resolveVideoMode({ withDanmaku: true })).toBe("card");
    expect(resolveVideoMode({ withComments: false, withDanmaku: false })).toBe("watch");

    expect(
      validateVideoRequest(
        { url: "BV1xx411c7mD", mode: "card", withComments: true },
        { viewsThisRound: 5, dailyUsed: 10 },
      ),
    ).toEqual({
      ok: true,
      bvId: "BV1xx411c7mD",
      mode: "card",
      canonicalUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      consumesQuota: false,
      registerWatched: false,
      injectThirdPartyUrls: false,
      truncated: false,
      transcribeAudio: false,
      audioMaxSeconds: 0,
    });
  });

  it("enforces watch limits, 30-min truncation, audio bounds, and triage messages", () => {
    const truncated = validateVideoRequest(
      { url: "BV1xx411c7mD", durationSeconds: 2400 },
      {
        viewsThisRound: 0,
        dailyUsed: 0,
        asrEnabled: true,
        audioEnabled: true,
        audioMaxSeconds: 500,
      },
    );
    expect(truncated.ok).toBe(true);
    if (truncated.ok) {
      expect(truncated.truncated).toBe(true);
      expect(truncated.effectiveDurationSeconds).toBe(VIDEO_MAX_DURATION_SECONDS);
      expect(truncated.transcribeAudio).toBe(true);
      expect(truncated.audioMaxSeconds).toBe(300);
      expect(truncated.registerWatched).toBe(true);
    }

    const lowAudio = validateVideoRequest(
      { url: "BV1xx411c7mD", durationSeconds: 120 },
      { viewsThisRound: 0, dailyUsed: 0, asrEnabled: true, audioMaxSeconds: 5 },
    );
    expect(lowAudio.ok && lowAudio.audioMaxSeconds).toBe(15);

    expect(
      validateVideoRequest({ url: "BV1xx411c7mD" }, { viewsThisRound: 5, dailyUsed: 0 }).ok,
    ).toBe(false);
    expect(
      validateVideoRequest({ url: "BV1xx411c7mD" }, { viewsThisRound: 0, dailyUsed: 60 }),
    ).toEqual({
      ok: false,
      code: "daily_budget",
      reason: formatVideoFailure("budget", "已用 60/60"),
    });
    expect(
      validateVideoRequest(
        { url: "BV1xx411c7mD" },
        { viewsThisRound: 0, dailyUsed: 0, rateLimitedReason: "412" },
      ),
    ).toEqual({
      ok: false,
      code: "rate_limited",
      reason: formatVideoFailure("rate_limited", "412"),
    });
    expect(
      validateVideoRequest(
        { url: "https://example.com/nope" },
        { viewsThisRound: 0, dailyUsed: 0 },
      ),
    ).toEqual({
      ok: false,
      code: "invalid_url",
      reason: formatVideoFailure("open", "https://example.com/nope"),
    });
  });

  it("LINK-01: verifies exempt tools and normalized URL extraction", () => {
    expect(isWhitelistExemptTool("recall_messages")).toBe(true);
    expect(isWhitelistExemptTool("remind")).toBe(true);
    expect(isWhitelistExemptTool("video", "card")).toBe(true);
    expect(isWhitelistExemptTool("video", "watch")).toBe(true);
    expect(isWhitelistExemptTool("web_search")).toBe(false);
    expect(MAX_WHITELIST_URLS).toBe(40);
    expect(extractNormalizedUrls("见 HTTPS://Example.COM/Path/AbC.")).toEqual([
      "https://Example.COM/Path/AbC",
    ]);
  });
});

describe("coding_policy (K1–K3, CODE-*)", () => {
  const defaultCfg: CodingConfig = {
    enabled: true,
    cooldownSeconds: 30,
    idleResetMinutes: 30,
    defaultTheme: "dark",
  };

  it("parses /coding command variants including prefixes, reset, and stop as prompt", () => {
    expect(parseCodingCommand("@小明 @机器人 [图片#1] /CODING")).toEqual({ kind: "usage" });
    expect(parseCodingCommand("/coding new")).toEqual({ kind: "reset" });
    expect(parseCodingCommand("/Coding RESET")).toEqual({ kind: "reset" });
    expect(parseCodingCommand("/coding stop")).toEqual({ kind: "prompt", prompt: "stop" });
    expect(parseCodingCommand("/coding 解释快排")).toEqual({ kind: "prompt", prompt: "解释快排" });
    expect(parseCodingCommand("/codingfoo bar")).toBeNull();
  });

  it("CODE-01 & CODE-02: enforces permissions, switch, single-flight, and cooldown", () => {
    expect(
      evaluateCodingAccess(
        { platform: "qq", chatKind: "private", isMaster: false, allowedGroups: ["70001"] },
        defaultCfg,
        10_000,
        0,
        false,
      ),
    ).toEqual({ action: "silent" });
    expect(
      evaluateCodingAccess(
        {
          platform: "qq",
          chatKind: "group",
          groupId: "99999",
          isMaster: false,
          allowedGroups: ["70001"],
        },
        defaultCfg,
        10_000,
        0,
        false,
      ),
    ).toEqual({ action: "silent" });
    expect(
      evaluateCodingAccess(
        { platform: "qq", chatKind: "group", groupId: "70001", isMaster: true, allowedGroups: [] },
        { ...defaultCfg, enabled: false },
        10_000,
        0,
        false,
      ),
    ).toEqual({ action: "reply", code: "disabled", text: CODING_DISABLED_TEXT });
    expect(
      evaluateCodingAccess(
        { platform: "qq", chatKind: "group", groupId: "70001", isMaster: true, allowedGroups: [] },
        defaultCfg,
        10_000,
        0,
        true,
      ),
    ).toEqual({ action: "reply", code: "busy", text: CODING_BUSY_TEXT });
    expect(
      evaluateCodingAccess(
        {
          platform: "qq",
          chatKind: "group",
          groupId: "70001",
          isMaster: false,
          allowedGroups: ["70001"],
        },
        defaultCfg,
        12_000,
        30_000,
        false,
      ),
    ).toEqual({ action: "reply", code: "cooldown", text: "/coding 太频繁了，18 秒后再试。" });
    expect(
      evaluateCodingAccess(
        { platform: "qq", chatKind: "group", groupId: "70001", isMaster: true, allowedGroups: [] },
        defaultCfg,
        12_000,
        30_000,
        false,
      ),
    ).toEqual({ action: "allow", exemptCooldown: true, nextCooldownUntilMs: 30_000 });
  });

  it("CODE-03: covers status emojis, idle reset, scrubbing, failure enum, and idempotency keys", () => {
    expect(CODING_STATUS_EMOJI).toEqual({
      thinking: "托腮",
      tooling: "闪电",
      rendering: "茶",
      done: "OK",
      error: "晕",
    });
    expect(shouldIdleReset(1_000, 1_000 + 30 * 60_000, 30)).toBe(true);
    expect(shouldIdleReset(1_000, 1_000 + 30 * 60_000 - 1, 30)).toBe(false);

    const scrubbed = scrubCodingObservation(
      `a\u0000\u200bb sk-1234567890abcdef Bearer abcdefghijklmno api_key=mysecretvalue123 ${"x".repeat(CODING_OBSERVATION_MAX_CODEPOINTS + 100)}`,
    );
    expect(Array.from(scrubbed).length).toBe(CODING_OBSERVATION_MAX_CODEPOINTS);
    expect(scrubbed).not.toContain("\u0000");
    expect(scrubbed).not.toContain("\u200b");
    expect(scrubbed).not.toContain("sk-1234567890abcdef");
    expect(scrubbed).not.toContain("abcdefghijklmno");
    expect(scrubbed).not.toContain("mysecretvalue123");

    expect(formatCodingFailure("timeout")).toBe("/coding 没跑成：超时了，没跑完");
    expect(formatCodingFailure("max_steps")).toBe("/coding 没跑成：步数超限，问题太复杂");
    expect(formatCodingFailure("aborted")).toBe("/coding 没跑成：被中止了");
    expect(formatCodingFailure("no_model")).toBe("/coding 没跑成：没有可用的模型");
    expect(formatCodingFailure("internal")).toBe("/coding 没跑成：出了点问题");
    expect(makeCodingIdempotencyKey("job-1", "lead")).toBe("job-1-lead");
    expect(makeCodingIdempotencyKey("job-1", "card")).toBe("job-1-card");
    expect(makeCodingIdempotencyKey("job-1", "text")).toBe("job-1-text");
  });
});
