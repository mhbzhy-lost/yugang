import { describe, expect, it } from "vitest";
import {
  ALLOWED_BROWSER_ACTIONS,
  BROWSER_ERROR_MESSAGES,
  BROWSER_MAX_OBSERVATION_BYTES,
  applyBrowserContextWindow,
  evaluateBrowserTaskStart,
  truncateBrowserObservation,
  validateBrowserActionRequest,
} from "../src/domain/browser_policy.ts";
import {
  SCREENSHOT_ARTIFACT_RE,
  SCREENSHOT_COMMAND_MESSAGES,
  SCREENSHOT_RENDERER_ERROR_CODES,
  SCREENSHOT_TOOL_MESSAGES,
  clampScreenshotCount,
  evaluateScreenshotCommand,
  evaluateScreenshotTool,
  mapRendererHttpStatusToCode,
  normalizeAnchorMessageId,
  parseScreenshotCommand,
} from "../src/domain/screenshot_policy.ts";
import { DnsFailureLimiter, isPrivateIp, validatePublicHttpUrl } from "../src/domain/ssrf_guard.ts";

describe("screenshot_policy (L1–L4)", () => {
  it("SHOT-01/02: parses /截图 and /screenshot with defaults and usage errors", () => {
    expect(parseScreenshotCommand("/截图", false)).toEqual({ ok: true, count: 5 });
    expect(parseScreenshotCommand("/截图", true)).toEqual({ ok: true, count: 1 });
    expect(parseScreenshotCommand("/SCREENSHOT 8 暗色", false)).toEqual({
      ok: true,
      count: 8,
      theme: "dark",
    });
    expect(parseScreenshotCommand("/screenshot light", true)).toEqual({
      ok: true,
      count: 1,
      theme: "light",
    });
    expect(parseScreenshotCommand("/截图 3 浅色", false)).toEqual({
      ok: true,
      count: 3,
      theme: "light",
    });
    expect(parseScreenshotCommand("/截图 15 dark", false)).toEqual({
      ok: true,
      count: 15,
      theme: "dark",
    });
    expect(parseScreenshotCommand("/截图啊", false)).toBeNull();
    expect(parseScreenshotCommand("/screenshots 5", false)).toBeNull();
    expect(parseScreenshotCommand("/截图 16 深色", false)).toEqual({
      ok: false,
      reason: "usage",
      reply: SCREENSHOT_COMMAND_MESSAGES.usage,
    });
    expect(parseScreenshotCommand("/截图 0", false)?.ok).toBe(false);
    expect(parseScreenshotCommand("/截图 abc", false)?.ok).toBe(false);
    expect(parseScreenshotCommand("/截图 3 红色", false)?.ok).toBe(false);
  });

  it("SHOT-03: enforces group-only, GROUPS whitelist, shared 30s cooldown, master exemption and single-flight", () => {
    const cfg = { enabled: true, configured: true, maxMessages: 12, cooldownSeconds: 30 };
    const idle = { inFlight: false, nowMs: 1000 };
    expect(
      evaluateScreenshotCommand({ sessionKey: "qq:private:20001", isMaster: true }, cfg, idle),
    ).toEqual({
      allowed: false,
      reason: "not_group",
    });
    expect(
      evaluateScreenshotCommand(
        { sessionKey: "qq:group:70002", isMaster: false, allowedGroups: new Set(["70001"]) },
        cfg,
        idle,
      ),
    ).toEqual({ allowed: false, reason: "group_forbidden" });
    expect(
      evaluateScreenshotCommand(
        { sessionKey: "qq:group:70001", isMaster: false },
        { ...cfg, enabled: false },
        idle,
      ),
    ).toMatchObject({
      allowed: false,
      reason: "disabled",
      reply: SCREENSHOT_COMMAND_MESSAGES.disabled,
    });
    expect(
      evaluateScreenshotCommand(
        { sessionKey: "qq:group:70001", isMaster: false },
        { ...cfg, configured: false },
        idle,
      ),
    ).toMatchObject({
      allowed: false,
      reason: "unconfigured",
      reply: SCREENSHOT_COMMAND_MESSAGES.unconfigured,
    });
    expect(
      evaluateScreenshotCommand({ sessionKey: "qq:group:70001", isMaster: false }, cfg, {
        inFlight: true,
        nowMs: 1000,
      }),
    ).toMatchObject({ allowed: false, reason: "busy", reply: SCREENSHOT_COMMAND_MESSAGES.busy });

    expect(
      evaluateScreenshotCommand({ sessionKey: "qq:group:70001", isMaster: false }, cfg, {
        inFlight: false,
        nowMs: 100_000,
      }),
    ).toEqual({ allowed: true, groupId: "70001", shouldRecordCooldown: true });
    expect(
      evaluateScreenshotTool(
        {
          sessionKey: "qq:group:70001",
          isMaster: false,
          windowIds: new Set(),
          recentIds: new Set(),
          recalledIds: new Set(),
        },
        cfg,
        { inFlight: false, lastAtMs: 100_000, nowMs: 110_000 },
      ),
    ).toEqual({
      allowed: false,
      reason: "cooldown",
      remainingSeconds: 20,
      reply: SCREENSHOT_TOOL_MESSAGES.cooldown(20),
    });
    expect(
      evaluateScreenshotCommand({ sessionKey: "qq:group:70001", isMaster: true }, cfg, {
        inFlight: false,
        lastAtMs: 100_000,
        nowMs: 112_000,
      }),
    ).toEqual({ allowed: true, groupId: "70001", shouldRecordCooldown: false });
  });

  it("SHOT-04: validates anchor 3-source whitelist, count clamping, error codes and artifact regex", () => {
    const cfg = { enabled: true, configured: true, maxMessages: 12, cooldownSeconds: 30 };
    expect(normalizeAnchorMessageId("[m:123]")).toBe("123");
    expect(normalizeAnchorMessageId("456")).toBe("456");
    expect(normalizeAnchorMessageId("not-an-id")).toBeNull();

    expect(
      evaluateScreenshotTool(
        {
          sessionKey: "qq:group:70001",
          isMaster: false,
          anchorMessageId: "999999999",
          windowIds: new Set(["100", "101"]),
          recentIds: new Set(["102"]),
          recalledIds: new Set(),
        },
        cfg,
        { inFlight: false, nowMs: 10_000 },
      ),
    ).toEqual({
      allowed: false,
      reason: "anchor_out_of_range",
      reply: SCREENSHOT_TOOL_MESSAGES.anchorOutOfRange("999999999"),
    });

    expect(
      evaluateScreenshotTool(
        {
          sessionKey: "qq:group:70001",
          isMaster: false,
          anchorMessageId: "[m:102]",
          requestedCount: 99,
          windowIds: new Set(["100"]),
          recentIds: new Set(["102"]),
          recalledIds: new Set(),
        },
        cfg,
        { inFlight: false, nowMs: 10_000 },
      ),
    ).toEqual({
      allowed: true,
      groupId: "70001",
      count: 12,
      theme: "light",
      anchorId: "102",
      shouldRecordCooldown: true,
    });

    expect(clampScreenshotCount(20, 15)).toBe(15);
    expect(clampScreenshotCount(0, 12)).toBe(1);
    expect(clampScreenshotCount(4.9, 12)).toBe(4);
    expect(SCREENSHOT_RENDERER_ERROR_CODES).toHaveLength(11);
    expect(mapRendererHttpStatusToCode(401)).toBe("screenshot_renderer_unauthorized");
    expect(mapRendererHttpStatusToCode(413)).toBe("screenshot_renderer_payload_too_large");
    expect(mapRendererHttpStatusToCode(429)).toBe("screenshot_renderer_busy");
    expect(mapRendererHttpStatusToCode(504)).toBe("screenshot_renderer_timeout");
    expect(mapRendererHttpStatusToCode(400)).toBe("screenshot_renderer_bad_request");
    expect(mapRendererHttpStatusToCode(503)).toBe("screenshot_renderer_failed");
    expect(SCREENSHOT_ARTIFACT_RE.test("1735100000000-0a1b2c3d.png")).toBe(true);
    expect(SCREENSHOT_ARTIFACT_RE.test("1735100000000-0A1B2C3D.png")).toBe(false);
    expect(SCREENSHOT_ARTIFACT_RE.test("random.png")).toBe(false);
  });
});

describe("browser_policy (P1–P2)", () => {
  it("BROW-01: checks all 9 P1 rejection messages in order", () => {
    const okCfg = { enabled: true, configured: true, modelAvailable: true, maxPerRound: 2 };
    const okState = { roundActive: true, roundCalls: 0, inFlight: false };
    const replyOf = (
      input: { task: string; startUrl?: string },
      cfg = okCfg,
      st = okState,
    ): string | undefined => {
      const res = evaluateBrowserTaskStart(input, cfg, st);
      return res.allowed ? undefined : res.reply;
    };

    expect(replyOf({ task: "hi" }, { ...okCfg, enabled: false })).toBe(
      BROWSER_ERROR_MESSAGES.disabled,
    );
    expect(replyOf({ task: "hi" }, { ...okCfg, configured: false })).toBe(
      BROWSER_ERROR_MESSAGES.unavailable,
    );
    expect(replyOf({ task: "hi" }, { ...okCfg, modelAvailable: false })).toBe(
      BROWSER_ERROR_MESSAGES.model_missing,
    );
    expect(replyOf({ task: "   " })).toBe(BROWSER_ERROR_MESSAGES.invalid_task);
    expect(replyOf({ task: "a".repeat(2001) })).toBe(BROWSER_ERROR_MESSAGES.invalid_task);
    expect(replyOf({ task: "hi", startUrl: "http://127.0.0.1:9333/" })).toBe(
      BROWSER_ERROR_MESSAGES.invalid_url,
    );
    expect(replyOf({ task: "hi", startUrl: "https://e-hentai.org/g/1/2/" })).toBe(
      BROWSER_ERROR_MESSAGES.eh_blocked,
    );
    expect(replyOf({ task: "hi" }, okCfg, { ...okState, roundActive: false })).toBe(
      BROWSER_ERROR_MESSAGES.round_unavailable,
    );
    expect(replyOf({ task: "hi" }, okCfg, { ...okState, roundCalls: 2 })).toBe(
      BROWSER_ERROR_MESSAGES.quota_exceeded,
    );
    expect(replyOf({ task: "hi" }, okCfg, { ...okState, inFlight: true })).toBe(
      BROWSER_ERROR_MESSAGES.busy,
    );
  });

  it("BROW-03: validates 10 browser actions and parameter rules", () => {
    expect(ALLOWED_BROWSER_ACTIONS).toHaveLength(10);
    const runId = "run-1234-abcd";
    expect(
      validateBrowserActionRequest({
        runId,
        action: "read",
        step: 1,
        params: { url: "https://example.com" },
      }).ok,
    ).toBe(false);
    expect(validateBrowserActionRequest({ runId, action: "eval_js", step: 1, params: {} }).ok).toBe(
      false,
    );
    expect(validateBrowserActionRequest({ runId: "bad", action: "tabs", step: 0 }).ok).toBe(false);
    expect(validateBrowserActionRequest({ runId, action: "click", step: 1, params: {} }).ok).toBe(
      false,
    );
    expect(
      validateBrowserActionRequest({ runId, action: "click", step: 1, params: { ref: "e1" } }).ok,
    ).toBe(true);
    expect(
      validateBrowserActionRequest({ runId, action: "type", step: 1, params: { selector: "#q" } })
        .ok,
    ).toBe(true);
    expect(
      validateBrowserActionRequest({ runId, action: "switch_tab", step: 1, params: { index: -1 } })
        .ok,
    ).toBe(false);
    expect(
      validateBrowserActionRequest({ runId, action: "switch_tab", step: 1, params: { index: 0 } })
        .ok,
    ).toBe(true);
    expect(
      validateBrowserActionRequest({ runId, action: "wait", step: 1, params: { load: "idle" } }).ok,
    ).toBe(false);
    expect(
      validateBrowserActionRequest({
        runId,
        action: "wait",
        step: 1,
        params: { load: "networkidle" },
      }).ok,
    ).toBe(true);
  });

  it("applies history sliding window (2 images, 3 texts) and 24 KiB UTF-8 truncation", () => {
    const history = [1, 2, 3, 4].map((step) => ({
      step,
      action: "snapshot" as const,
      text: `t${step}`,
      image: `img${step}`,
    }));
    const windowed = applyBrowserContextWindow(history, 2, 3);
    expect(windowed.map((x) => x.image)).toEqual([undefined, undefined, "img3", "img4"]);
    expect(windowed.map((x) => x.text)).toEqual([undefined, "t2", "t3", "t4"]);

    const truncated = truncateBrowserObservation("中".repeat(10_000));
    expect(truncated.truncated).toBe(true);
    expect(truncated.bytes).toBeLessThanOrEqual(BROWSER_MAX_OBSERVATION_BYTES);
    expect(truncated.bytes % 3).toBe(0);
  });
});

describe("ssrf_guard (P3)", () => {
  it("BROW-02: blocks internal hosts, suffixes, single-label, IP encodings and IPv6 mappings", () => {
    const blockedUrls = [
      "http://127.0.0.1:9333/health",
      "http://10.0.0.1/admin",
      "http://100.64.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://0.0.0.0/",
      "http://sandbox:8090/health",
      "http://browser:9333/health",
      "http://fish/",
      "http://sixty:4399/",
      "http://dailyhot:6688/",
      "http://cliproxyapi:8317/",
      "http://napcat:3001/",
      "http://localhost:8080/",
      "http://host.docker.internal:7890/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.goog/",
      "http://foo.localhost/",
      "http://printer.local/",
      "http://api.internal/",
      "http://box.localdomain/",
      "http://intranet/",
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://2130706433/",
      "http://127.1/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "file:///etc/passwd",
    ];
    for (const url of blockedUrls) expect(validatePublicHttpUrl(url).ok, url).toBe(false);

    for (const url of [
      "https://example.com/path?q=1",
      "http://8.8.8.8/",
      "https://1.1.1.1:443/dns-query",
      "http://[2606:2800:220:1:248:1893:25c8:1946]/",
    ]) {
      expect(validatePublicHttpUrl(url).ok, url).toBe(true);
    }

    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.1.2.3")).toBe(true);
    expect(isPrivateIp("100.127.255.255")).toBe(true);
    expect(isPrivateIp("::ffff:192.168.0.1")).toBe(true);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
  });

  it("enforces DnsFailureLimiter 60s sliding window (5th => 403) and strict fail-closed mode", () => {
    const limiter = new DnsFailureLimiter({ windowMs: 60_000, threshold: 5 });
    for (let i = 1; i <= 4; i += 1) {
      expect(limiter.recordFailure(10_000 + i * 1000)).toEqual({
        status: 502,
        code: "dns_lookup_failed",
        count: i,
        blocked: false,
      });
    }
    expect(limiter.recordFailure(20_000)).toEqual({
      status: 403,
      code: "dns_lookup_failed",
      count: 5,
      blocked: true,
    });
    expect(limiter.recordFailure(80_000).count).toBe(1);

    const strict = new DnsFailureLimiter({ strict: true });
    expect(strict.recordFailure(1000)).toEqual({
      status: 403,
      code: "dns_lookup_failed",
      count: 1,
      blocked: true,
    });
  });
});
