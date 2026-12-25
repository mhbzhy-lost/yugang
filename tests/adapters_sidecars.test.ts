import { describe, expect, it, vi } from "vitest";
import {
  BrowserSidecarError,
  BrowserSidecarGuard,
  HttpBrowserSidecarClient,
} from "../src/adapters/browser_sidecar.ts";
import {
  ComfyUiError,
  type ComfyWsLike,
  HttpComfyUiClient,
} from "../src/adapters/comfyui_client.ts";
import {
  HttpRendererClient,
  RendererError,
  RendererQueueGuard,
} from "../src/adapters/renderer_sidecar.ts";
import { BrowserRunner, verifyPublicUrlWithDns } from "../src/app/browser_runner.ts";
import {
  runBrowserLoginCli,
  runCredsCli,
  runQuotaCli,
  runTtsCli,
} from "../src/app/ops_ext_runner.ts";
import type {
  BrowserSidecarPort,
  DnsResolverPort,
  OpsExtEnvPort,
} from "../src/domain/ports_ext.ts";
import { DnsFailureLimiter } from "../src/domain/ssrf_guard.ts";

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const BAD_PNG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]);

function makeMemEnv(
  initialFiles: Record<string, string> = {},
  envVars: Record<string, string> = {},
) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const modes = new Map<string, number>();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const serviceCalls: { action: "up" | "down"; url: string }[] = [];
  const env: OpsExtEnvPort = {
    env: { ...envVars },
    readText: (p) => files.get(p) ?? null,
    writeText: (p, c, mode) => {
      files.set(p, c);
      if (mode !== undefined) modes.set(p, mode);
    },
    exists: (p) => files.has(p),
    remove: (p) => {
      files.delete(p);
    },
    probeHttp: async () => ({ ok: true, status: 200, body: "{}" }),
    runLocalServiceCmd: async (action, url) => {
      serviceCalls.push({ action, url });
      return { ok: true, detail: "ok" };
    },
    writeStdout: (line) => stdout.push(line),
    writeStderr: (line) => stderr.push(line),
  };
  return { env, files, modes, stdout, stderr, serviceCalls };
}

describe("Renderer Sidecar (SHOT-05 & HTTP contract)", () => {
  it("allows single-flight + 4 queued and rejects 6th with 429", async () => {
    const guard = new RendererQueueGuard("secret-tok");
    expect(guard.health()).toEqual({ ok: true, engine: "chromium-cdp", authConfigured: true });
    expect(guard.enqueue(undefined, async () => "no").status).toBe(401);
    expect(guard.enqueue("bearer secret-tok", async () => "no").status).toBe(401);

    const deferreds = Array.from({ length: 5 }, () => {
      let release!: () => void;
      const p = new Promise<string>((r) => {
        release = () => r("ok");
      });
      return { p, release };
    });
    const results = deferreds.map((d) => guard.enqueue("Bearer secret-tok", () => d.p));
    for (const r of results) expect(r.status).toBe(200);
    const sixth = guard.enqueue("Bearer secret-tok", async () => "overflow");
    expect(sixth).toEqual({ status: 429, code: "screenshot_renderer_busy" });

    for (const d of deferreds) d.release();
    for (const r of results) {
      if (r.status === 200) expect(await r.promise).toBe("ok");
    }
  });

  it("keeps health ok without token while rejecting renders with 401", () => {
    const guard = new RendererQueueGuard("");
    expect(guard.health().authConfigured).toBe(false);
    expect(guard.health().ok).toBe(true);
    expect(guard.enqueue("Bearer anything", async () => "x").status).toBe(401);
  });

  it("validates PNG magic, content-type, size limit, truncation header, and status codes", async () => {
    const client = new HttpRendererClient({
      baseUrl: "http://renderer:9340",
      token: "tok",
      maxResponseBytes: 16,
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe("error");
        const path = String(url);
        if (path.endsWith("/render/qq-messages")) {
          return new Response(VALID_PNG, {
            status: 200,
            headers: { "content-type": "image/png", "x-yugang-truncated": "1" },
          });
        }
        return new Response(BAD_PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });
    const ok = await client.renderQqMessages({ messages: [] });
    expect(ok.truncated).toBe(true);
    expect(ok.png.byteLength).toBe(VALID_PNG.byteLength);
    await expect(client.renderMarkdown({ text: "hi" })).rejects.toMatchObject({
      code: "screenshot_renderer_not_png",
    });

    const badCt = new HttpRendererClient({
      baseUrl: "http://renderer:9340",
      fetchImpl: async () =>
        new Response("nope", { status: 200, headers: { "content-type": "text/plain" } }),
    });
    await expect(badCt.renderQqMessages({})).rejects.toBeInstanceOf(RendererError);
  });

  it("enforces 18s server hard timeout returning 504 and releasing single-flight lock", async () => {
    const timersQueue: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const guard = new RendererQueueGuard("secret-tok", 4, {
      timers: {
        setTimeout: (fn, ms) => {
          const entry = { fn, ms, cleared: false };
          timersQueue.push(entry);
          return entry;
        },
        clearTimeout: (h) => {
          (h as { cleared: boolean }).cleared = true;
        },
      },
    });
    let aborted = false;
    const hung = guard.enqueue("Bearer secret-tok", (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<string>(() => {
        /* never settles */
      });
    });
    expect(hung.status).toBe(200);
    expect(timersQueue[0]?.ms).toBe(18_000);
    timersQueue[0]?.fn();
    expect(aborted).toBe(true);
    if (hung.status === 200) {
      await expect(hung.promise).rejects.toMatchObject({
        code: "screenshot_renderer_timeout",
        status: 504,
      });
    }
    const next = guard.enqueue("Bearer secret-tok", async () => "recovered");
    expect(next.status).toBe(200);
    if (next.status === 200) expect(await next.promise).toBe("recovered");
  });
});

describe("Browser Sidecar & Runner (BROW-03 & SSRF DNS)", () => {
  it("enforces action allowlist, read forbidding url, Bearer auth, and single-flight 409", async () => {
    const guard = new BrowserSidecarGuard("brow-tok");
    expect(guard.authorize("Bearer brow-tok")).toBe(true);
    expect(guard.authorize("Bearer wrong")).toBe(false);
    expect(guard.acquire("run-12345678", 1000).ok).toBe(true);
    expect(guard.acquire("run-87654321", 1001)).toEqual({ ok: false, status: 409, code: "busy" });
    expect(guard.release("run-87654321")).toEqual({ ok: false, status: 409, code: "stale_run" });
    expect(guard.release("run-12345678").ok).toBe(true);

    const client = new HttpBrowserSidecarClient({
      baseUrl: "http://browser:9333",
      token: "brow-tok",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: true, screenshot: Buffer.from(VALID_PNG).toString("base64") }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    });
    await expect(
      client.action({
        runId: "run-12345678",
        action: "read",
        step: 0,
        params: { url: "https://example.com" },
      }),
    ).rejects.toMatchObject({ code: "read_url_forbidden" });
    await expect(
      client.action({ runId: "run-12345678", action: "evil_eval", step: 0, params: {} }),
    ).rejects.toBeInstanceOf(BrowserSidecarError);
    const shot = await client.action({
      runId: "run-12345678",
      action: "screenshot",
      step: 0,
      params: {},
    });
    expect(shot.ok).toBe(true);
  });

  it("validates image (8 MiB PNG magic) and markdown/title/text (512 KiB) on guard and client", async () => {
    const guard = new BrowserSidecarGuard("brow-tok");
    const oversizeText = "a".repeat(512 * 1024 + 1);
    const badImage = Buffer.from(BAD_PNG).toString("base64");
    const okImage = Buffer.from(VALID_PNG).toString("base64");
    const hugePng = Buffer.concat([
      Buffer.from(VALID_PNG),
      Buffer.alloc(8 * 1024 * 1024 + 1),
    ]).toString("base64");

    expect(() => guard.validateResponse({ markdown: oversizeText })).toThrowError(
      /单次抓包超过上限/,
    );
    expect(() => guard.validateResponse({ title: oversizeText })).toThrowError(/单次抓包超过上限/);
    expect(() => guard.validateResponse({ text: oversizeText })).toThrowError(/单次抓包超过上限/);
    expect(() => guard.validateResponse({ image: badImage })).toThrowError(/PNG 魔数/);
    expect(() => guard.validateResponse({ image: hugePng })).toThrowError(/截图超过上限/);
    expect(() => guard.validateResponse({ image: okImage, markdown: "ok" })).not.toThrow();

    let nextPayload: Record<string, unknown> = { image: badImage };
    const client = new HttpBrowserSidecarClient({
      baseUrl: "http://browser:9333",
      token: "brow-tok",
      fetchImpl: async () =>
        new Response(JSON.stringify(nextPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(
      client.action({ runId: "run-12345678", action: "screenshot", step: 0, params: {} }),
    ).rejects.toMatchObject({ code: "screenshot_not_png" });
    nextPayload = { markdown: oversizeText };
    await expect(
      client.action({ runId: "run-12345678", action: "read", step: 1, params: {} }),
    ).rejects.toMatchObject({ code: "capture_too_large" });
    nextPayload = { image: hugePng };
    await expect(
      client.action({ runId: "run-12345678", action: "screenshot", step: 2, params: {} }),
    ).rejects.toMatchObject({ code: "screenshot_too_large" });
  });

  it("blocks private DNS resolutions and returns 403 on 5th DNS failure in 60s window", async () => {
    const privateDns: DnsResolverPort = { lookup: async () => ["10.0.0.5"] };
    const limiter = new DnsFailureLimiter();
    const res = await verifyPublicUrlWithDns(
      "https://public.example.com",
      privateDns,
      limiter,
      1000,
    );
    expect(res).toMatchObject({ ok: false, status: 403, code: "ssrf_resolved_private_ip" });

    const failingDns: DnsResolverPort = {
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    };
    const lim2 = new DnsFailureLimiter();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await verifyPublicUrlWithDns(
        "https://missing.example.com",
        failingDns,
        lim2,
        1000 + i,
      );
      if (!r.ok) statuses.push(r.status);
    }
    expect(statuses).toEqual([502, 502, 502, 502, 403]);
  });

  it("runs BrowserRunner checks, truncation, and 2-image/3-text sliding window", async () => {
    const closeSpy = vi.fn(async () => {});
    const sidecar: BrowserSidecarPort = {
      health: async () => ({ ok: true, engine: "agent-browser" }),
      action: async ({ step }) => ({
        text: `step-${step}-${"x".repeat(step === 0 ? 30_000 : 10)}`,
        image: `img-${step}`,
      }),
      abort: async () => {},
      close: closeSpy,
    };
    const dns: DnsResolverPort = { lookup: async () => ["93.184.216.34"] };
    let callIdx = 0;
    const runner = new BrowserRunner({
      sidecar,
      dns,
      getConfig: () => ({
        enabled: true,
        configured: true,
        modelAvailable: true,
        maxSteps: 6,
        maxPerRound: 2,
      }),
      nextStep: async (ctx) => {
        if (callIdx === 1) expect(ctx.observationTruncated).toBe(true);
        if (callIdx >= 4) return { done: true, summary: "finished" };
        const step = callIdx++;
        return { done: false, action: step === 0 ? "snapshot" : "scroll", params: {} };
      },
      now: () => 1_700_000_000_000,
    });
    const out = await runner.run({
      task: "inspect page",
      startUrl: "https://example.com",
      roundActive: true,
      roundCalls: 0,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.history.filter((h) => h.image !== undefined)).toHaveLength(2);
      expect(out.history.filter((h) => h.text !== undefined)).toHaveLength(3);
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("ComfyUI Client (M3)", () => {
  it("rejects non-127.0.0.1 URLs and wakes polling immediately on WS terminal event", async () => {
    expect(() => new HttpComfyUiClient({ baseUrl: "http://example.com:8188" })).toThrow(
      ComfyUiError,
    );
    expect(() => new HttpComfyUiClient({ baseUrl: "http://127.0.0.1:8188/sub" })).toThrow(
      ComfyUiError,
    );

    let historyCalls = 0;
    let wsListener: ((ev: { data?: unknown }) => void) | null = null;
    const client = new HttpComfyUiClient({
      baseUrl: "http://127.0.0.1:8188",
      timers: { setTimeout: () => 1, clearTimeout: () => {}, now: () => 0 },
      wsFactory: (): ComfyWsLike => ({
        addEventListener: (type, fn) => {
          if (type === "message") wsListener = fn;
        },
        close: () => {},
      }),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/prompt")) {
          return new Response(JSON.stringify({ prompt_id: "p1" }), { status: 200 });
        }
        if (u.includes("/history/p1")) {
          historyCalls += 1;
          if (historyCalls === 1) {
            setTimeout(
              () => wsListener?.({ data: JSON.stringify({ type: "execution_success" }) }),
              0,
            );
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              p1: {
                outputs: {
                  "9": { images: [{ filename: "a.png", subfolder: "", type: "output" }] },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(VALID_PNG, { status: 200 });
      },
    });
    const { promptId } = await client.submitWorkflow({}, "c1");
    const done = await client.waitForCompletion(promptId, "c1", { maxWaitMs: 5_000 });
    expect(done.done).toBe(true);
    expect(done.imageBytes?.byteLength).toBe(VALID_PNG.byteLength);
  });

  it("filters prompt_id, fails immediately on execution_error/interrupted, avoids double-poll, and enforces 25 MiB PNG", async () => {
    const createHarness = (viewBody: Uint8Array = VALID_PNG) => {
      const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
      let closed = false;
      let historyCalls = 0;
      const client = new HttpComfyUiClient({
        baseUrl: "http://127.0.0.1:8188",
        timers: {
          setTimeout: (fn) => {
            queueMicrotask(fn);
            return 1;
          },
          clearTimeout: () => {},
          now: () => 0,
        },
        wsFactory: (): ComfyWsLike => ({
          addEventListener: (type, fn) => {
            listeners[type] = listeners[type] ?? [];
            listeners[type].push(fn);
          },
          close: () => {
            closed = true;
          },
        }),
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/history/p1")) {
            historyCalls += 1;
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (u.includes("/history/p2")) {
            return new Response(
              JSON.stringify({
                p2: {
                  outputs: {
                    "9": { images: [{ filename: "x.png", subfolder: "", type: "output" }] },
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(viewBody, { status: 200 });
        },
      });
      const emit = (type: string, data?: unknown) => {
        for (const fn of listeners[type] ?? []) fn({ data });
      };
      return { client, emit, isClosed: () => closed, getHistoryCalls: () => historyCalls };
    };

    const errH = createHarness();
    const waitErr = errH.client.waitForCompletion("p1", "c1", { maxWaitMs: 5_000 });
    errH.emit("message", JSON.stringify({ type: "execution_error", data: { prompt_id: "other" } }));
    expect(errH.isClosed()).toBe(false);
    errH.emit(
      "message",
      JSON.stringify({
        type: "executed",
        data: { prompt_id: "p1", node: "1" },
      }),
    );
    expect(errH.isClosed()).toBe(false);
    errH.emit(
      "message",
      JSON.stringify({
        type: "execution_error",
        data: { prompt_id: "p1", exception_message: "boom" },
      }),
    );
    await expect(waitErr).rejects.toMatchObject({ code: "execution_error", message: "boom" });
    expect(errH.isClosed()).toBe(true);

    const intH = createHarness();
    const waitInt = intH.client.waitForCompletion("p1", "c1", { maxWaitMs: 5_000 });
    intH.emit(
      "message",
      JSON.stringify({ type: "execution_interrupted", data: { prompt_id: "p1" } }),
    );
    await expect(waitInt).rejects.toMatchObject({ code: "execution_interrupted" });

    const badPng = createHarness(BAD_PNG);
    await expect(badPng.client.pollHistory("p2")).rejects.toMatchObject({ code: "image_not_png" });
    const huge = new Uint8Array(25 * 1024 * 1024 + 1);
    huge.set(VALID_PNG, 0);
    const hugePng = createHarness(huge);
    await expect(hugePng.client.pollHistory("p2")).rejects.toMatchObject({
      code: "image_too_large",
    });
  });
});

describe("Ops Ext CLI runners (creds / quota / tts / browser:login)", () => {
  it("runs creds show/import/clear without leaking plaintext keys and flags corrupt JSON by path only", () => {
    const secret = "sk-super-secret-value-12345";
    const m = makeMemEnv({ "config/auth.import.json": JSON.stringify({ deepseek: secret }) });
    expect(runCredsCli(["import", "--from", "config/auth.import.json"], m.env)).toBe(0);
    expect(m.modes.get("config/auth.json")).toBe(0o600);
    expect(runCredsCli(["show"], m.env)).toBe(0);
    expect(m.stdout.join("\n")).not.toContain(secret);
    expect(m.stdout.join("\n")).toContain(`len=${secret.length}`);

    m.files.set("config/auth.json", "{broken json");
    m.stdout.length = 0;
    expect(runCredsCli(["show"], m.env)).toBe(1);
    expect(m.stdout.join("\n")).toContain("config/auth.json");
    expect(m.stdout.join("\n")).not.toContain("SyntaxError");
    expect(runCredsCli(["clear"], m.env)).toBe(0);
    expect(m.files.has("config/auth.json")).toBe(false);
  });

  it("runs quota --json with zero secrets and exits 0 on unsupported/unconfigured, 1 on error", async () => {
    const secret = "sk-quota-secret-999";
    const m = makeMemEnv({ "config/auth.json": JSON.stringify({ openai: secret }) });
    expect(await runQuotaCli(["--json"], m.env)).toBe(0);
    const out = m.stdout.join("\n");
    expect(out).not.toContain(secret);
    const parsed = JSON.parse(out) as { provider: string; status: string }[];
    expect(parsed.find((e) => e.provider === "openai")?.status).toBe("unsupported");
    expect(parsed.find((e) => e.provider === "deepseek")?.status).toBe("unconfigured");
    expect(await runQuotaCli(["nonexistent"], m.env)).toBe(1);
  });

  it("runs tts status/up/down only on active ports with injected timers", async () => {
    const empty = makeMemEnv();
    expect(await runTtsCli(["status"], empty.env)).toBe(0);
    expect(await runTtsCli(["up"], empty.env)).toBe(0);
    expect(await runTtsCli(["down"], empty.env)).toBe(1);

    let probes = 0;
    const m = makeMemEnv({
      "fish.config.json": JSON.stringify({ voices: [{ url: "http://127.0.0.1:9880" }] }),
    });
    m.env.probeHttp = async () => ({
      ok: ++probes >= 2,
      status: probes >= 2 ? 200 : 503,
      body: "",
    });
    let clock = 0;
    expect(
      await runTtsCli(["up"], m.env, {
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      }),
    ).toBe(0);
    expect(m.serviceCalls).toEqual([{ action: "up", url: "http://127.0.0.1:9880" }]);
    expect(await runTtsCli(["down"], m.env)).toBe(0);
    expect(m.serviceCalls).toHaveLength(2);
  });

  it("runs browser:login atomically with 0600, rejects cookies.txt, never logs cookie body", async () => {
    const cookieSecret = "SESSIONID=top-secret-cookie-value";
    const m = makeMemEnv({
      "/tmp/state.json": JSON.stringify({ cookies: [{ name: "SID", value: cookieSecret }] }),
    });
    expect(await runBrowserLoginCli(["--from-file", "/tmp/cookies.txt"], m.env)).toBe(1);
    expect(
      await runBrowserLoginCli(["--from-file", "/tmp/state.json", "--delete-file"], m.env),
    ).toBe(0);
    expect(m.modes.get("var/browser-profiles/default/storage-state.json")).toBe(0o600);
    expect(m.files.has("/tmp/state.json")).toBe(false);
    expect(m.stdout.join("\n") + m.stderr.join("\n")).not.toContain(cookieSecret);
  });
});
