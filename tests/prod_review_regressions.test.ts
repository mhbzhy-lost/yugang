import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemeStore } from "../src/adapters/file_meme_store.ts";
import { FileReminderStore } from "../src/adapters/file_reminder_store.ts";
import { HttpHotlistClient } from "../src/adapters/http_hotlist_client.ts";
import { HttpRemoteDrawClient } from "../src/adapters/http_remote_draw_client.ts";
import { HttpSandboxClient } from "../src/adapters/http_sandbox_client.ts";
import { HttpTtsClient } from "../src/adapters/http_voice_client.ts";
import { ProdScheduler } from "../src/app/prod_scheduler.ts";
import { buildRegisteredTools } from "../src/app/round_tools.ts";
import { EXT_PUBLIC_TOOLS } from "../src/app/runtime_ext.ts";
import { validateComposeTopology } from "../src/domain/compose_topology.ts";
import { NEWS_SOURCE_IDS } from "../src/domain/fish_config_ext.ts";
import { validateModelsConfig } from "../src/domain/models_config.ts";
import type { Clock, Logger } from "../src/domain/ports.ts";

async function loadSidecar<T>(relPath: string): Promise<T> {
  return (await import(new URL(relPath, import.meta.url).href)) as T;
}

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const openServers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function listenEphemeral(server: Server): Promise<string> {
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("production review regressions", () => {
  it("ProdScheduler catches drifted slots and deduplicates news per day across hot-reload", async () => {
    let nowMs = Date.parse("2026-12-25T02:31:00Z"); // 10:31 Asia/Shanghai (past 10:30)
    const clock: Clock = {
      nowMs: () => nowMs,
      localHour: (ms) => new Date(ms + 480 * 60_000).getUTCHours(),
      formatLocal: (ms) => new Date(ms + 480 * 60_000).toISOString(),
    };
    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
    let newsAt = "10:30";
    let newsRuns = 0;

    const scheduler = new ProdScheduler({
      clock,
      logger,
      triggerReminders: async () => {},
      getNewsAt: () => newsAt,
      runDailyNews: async () => {
        newsRuns += 1;
      },
    });

    const r1 = await scheduler.tick();
    expect(r1.newsTriggered).toBe(true);
    expect(newsRuns).toBe(1);

    // Hot-reload news.at later on same day -> must NOT double send
    newsAt = "10:31";
    nowMs = Date.parse("2026-12-25T02:32:00Z");
    const r2 = await scheduler.tick();
    expect(r2.newsTriggered).toBe(false);
    expect(newsRuns).toBe(1);
  });

  it("HttpHotlistClient covers all NEWS_SOURCE_IDS and emits unique URLs for sixty_news", async () => {
    const client = new HttpHotlistClient({
      sixtyBaseUrl: "http://sixty.local",
      dailyhotBaseUrl: "http://dailyhot.local",
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes("/v2/60s")) {
          return new Response(
            JSON.stringify({ data: { news: ["第一条早报", "第二条早报", "第三条早报"] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ data: [{ title: "item", url: "https://example.com/1" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    for (const source of NEWS_SOURCE_IDS) {
      const items = await client.fetchSource(source, 5);
      expect(items.length).toBeGreaterThan(0);
    }

    const sixty = await client.fetchSource("sixty_news", 5);
    expect(sixty).toHaveLength(3);
    expect(new Set(sixty.map((x) => x.url)).size).toBe(3);
  });

  it("HttpRemoteDrawClient sends x-goog-api-key and req.model path for Gemini", async () => {
    let seenUrl = "";
    let seenKey = "";
    let seenAuth = "";
    const client = new HttpRemoteDrawClient({
      providers: {
        gemini: { url: "https://generativelanguage.googleapis.com/v1beta", apiKey: "AIzaTest123" },
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        const h = new Headers(init?.headers);
        seenKey = h.get("x-goog-api-key") ?? "";
        seenAuth = h.get("authorization") ?? "";
        return new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });

    const out = await client.generate({
      provider: "gemini",
      model: "gemini-2.0-flash-exp-image-generation",
      prompt: "cat",
    });
    expect(out.mime).toBe("image/png");
    expect(seenUrl).toContain("/models/gemini-2.0-flash-exp-image-generation:generateContent");
    expect(seenKey).toBe("AIzaTest123");
    expect(seenAuth).toBe("");
  });

  it("HttpTtsClient enforces streaming maxAudioBytes and redacts Basic credentials", async () => {
    const client = new HttpTtsClient({
      maxAudioBytes: 100,
      fetchImpl: (async () =>
        new Response(new Uint8Array(150), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        })) as typeof fetch,
    });

    await expect(
      client.synthesize({
        engine: "qwen-tts",
        url: "https://user:supersecret@tts.example.com/synth",
        text: "你好",
      }),
    ).rejects.toThrow("超限");

    const errClient = new HttpTtsClient({
      fetchImpl: (async () => {
        throw new Error("connect failed https://user:topsecret@tts.example.com/synth");
      }) as typeof fetch,
    });
    let errMsg = "";
    try {
      await errClient.synthesize({
        engine: "qwen-tts",
        url: "https://user:topsecret@tts.example.com/synth",
        text: "你好",
      });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).not.toContain("topsecret");
  });

  it("File*Store reloads on external mtime change and tolerates missing meme tags", async () => {
    const dir = makeTempDir("yg-store-");
    const rem = new FileReminderStore(dir);
    await rem.add({
      id: "r1",
      groupId: "1",
      sessionKey: "qq:group:1",
      note: "first",
      triggerAtMs: 1000,
      repeat: "none",
      createdAtMs: 100,
    });
    const fp = path.join(dir, "reminders.json");
    const nextMs = Date.now() + 2000;
    fs.writeFileSync(
      fp,
      JSON.stringify([
        {
          id: "r2",
          groupId: "1",
          sessionKey: "qq:group:1",
          note: "external",
          triggerAtMs: 2000,
          repeat: "once",
          createdAtMs: 200,
        },
      ]),
    );
    fs.utimesSync(fp, nextMs / 1000, nextMs / 1000);
    const active = await rem.listAllActive();
    expect(active.map((x) => x.id)).toEqual(["r2"]);

    const memePath = path.join(dir, "memes.json");
    fs.writeFileSync(memePath, JSON.stringify([{ id: "m1", path: "a.png", caption: "hi" }]));
    const meme = new FileMemeStore(dir);
    expect((await meme.listAll())[0]?.tags).toEqual([]);
  });

  it("HttpSandboxClient forwards scopeDir and sandbox_server slices full file lines", async () => {
    const root = makeTempDir("yg-sb-reg-");
    const { createSandboxServer } = await loadSidecar<{
      createSandboxServer: (opts?: Record<string, unknown>) => Server;
    }>("../scripts/sidecars/sandbox_server.mjs");
    const server = createSandboxServer({ sandboxRoot: root, token: "tok" });
    const baseUrl = await listenEphemeral(server);

    const client = new HttpSandboxClient({
      baseUrl,
      rootDir: root,
      scopeDir: "session-a",
      token: "tok",
    });
    const bigLines = Array.from({ length: 1200 }, (_, i) => `line-${i + 1}:${"x".repeat(40)}`);
    await client.writeFile("big.txt", bigLines.join("\n"));

    const res = await fetch(`${baseUrl}/exec/read`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({
        scopeDir: "session-a",
        path: "big.txt",
        startLine: 1199,
        endLine: 1200,
      }),
    });
    const json = (await res.json()) as { content: string; totalLines: number };
    expect(json.totalLines).toBe(1200);
    expect(json.content).toContain("line-1199:");
    expect(json.content).toContain("line-1200:");

    await expect(client.bash("node -e 1")).rejects.toThrow("403");
  });

  it("renderer_server escapes untrusted payload.html and browser_server prevents concurrent same-runId re-entry", async () => {
    const { renderEscapedTemplate } = await loadSidecar<{
      renderEscapedTemplate: (kind: string, payload: Record<string, unknown>) => string;
    }>("../scripts/sidecars/renderer_server.mjs");
    const html = renderEscapedTemplate("markdown", {
      html: "<script>alert(1)</script>",
      markdown: "<img src=x onerror=alert(1)>",
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");

    const { createBrowserServer } = await loadSidecar<{
      createBrowserServer: (opts?: Record<string, unknown>) => Server;
    }>("../scripts/sidecars/browser_server.mjs");
    let release: (() => void) | undefined;
    const server = createBrowserServer({
      token: "brw",
      driver: {
        async action() {
          await new Promise<void>((r) => {
            release = r;
          });
          return { ok: true };
        },
        async close() {},
      },
    });
    const baseUrl = await listenEphemeral(server);
    const headers = { "content-type": "application/json", authorization: "Bearer brw" };
    const p1 = fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456", action: "tabs", step: 0, params: {} }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456", action: "tabs", step: 1, params: {} }),
    });
    expect(p2.status).toBe(409);
    release?.();
    expect((await p1).status).toBe(200);
  });

  it("does not duplicate say_meme in registered tools and rejects wechat: in models.byGroup", () => {
    const names = buildRegisteredTools(false, EXT_PUBLIC_TOOLS).map((t) => t.name);
    expect(names.filter((n) => n === "say_meme")).toHaveLength(1);

    expect(() =>
      validateModelsConfig({
        providers: { p: { baseUrl: "https://api.example.com/v1", api: "openai-completions" } },
        models: {
          main: { provider: "p", model: "m1" },
          byGroup: { "wechat:room1": { main: { provider: "p", model: "m2" } } },
        },
      }),
    ).toThrow("models.byGroup 的群键「wechat:room1」不合法");
  });

  it("compose.yaml declares tmpfs for read-only sidecars and passes SANDBOX_TOKEN to fish", () => {
    const yaml = fs.readFileSync(path.resolve(import.meta.dirname, "..", "compose.yaml"), "utf8");
    expect(yaml).toContain("/tmp:size=256m,noexec,nosuid,nodev");
    expect(yaml).toContain("/run/sandbox:size=4m,exec,nosuid,nodev");
    expect(yaml).toContain("/tmp:size=256m,noexec,nosuid,mode=1777");
    expect(yaml).toContain("SANDBOX_TOKEN: ${SANDBOX_TOKEN:-}");
    expect(yaml).toContain("COMFYUI_URL: ${COMFYUI_URL:-http://127.0.0.1:8188}");
    expect(validateComposeTopology(yaml).ok).toBe(true);
  });
});
