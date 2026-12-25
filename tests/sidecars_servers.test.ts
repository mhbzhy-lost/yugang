import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpSandboxClient } from "../src/adapters/http_sandbox_client.ts";

const PNG_STUB = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

interface SandboxMod {
  createSandboxServer: (opts?: Record<string, unknown>) => Server;
}
interface RendererMod {
  createRendererServer: (opts?: Record<string, unknown>) => Server;
}
interface BrowserMod {
  createBrowserServer: (opts?: Record<string, unknown>) => Server;
}

const openServers: Server[] = [];
const tempDirs: string[] = [];

async function listenEphemeral(server: Server): Promise<string> {
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function loadSidecar<T>(relPath: string): Promise<T> {
  const href = new URL(relPath, import.meta.url).href;
  return (await import(href)) as T;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (!srv) continue;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sandbox_server.mjs", () => {
  it("handles /health, auth, read/write/edit/grep/bash, and HttpSandboxClient compat", async () => {
    const root = makeTempDir("yg-sb-");
    const { createSandboxServer } = await loadSidecar<SandboxMod>(
      "../scripts/sidecars/sandbox_server.mjs",
    );
    const server = createSandboxServer({ sandboxRoot: root, token: "sb-secret" });
    const baseUrl = await listenEphemeral(server);

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean };
    expect(healthJson.ok).toBe(true);

    const unauth = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "bash", command: "echo hi" }),
    });
    expect(unauth.status).toBe(401);

    const authHeaders = {
      "content-type": "application/json",
      authorization: "Bearer sb-secret",
    };

    const writeRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ op: "write", path: "notes/a.txt", content: "hello world\nline two" }),
    });
    expect(writeRes.status).toBe(200);

    const readRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ op: "read", path: "notes/a.txt" }),
    });
    expect(readRes.status).toBe(200);
    expect(((await readRes.json()) as { content: string }).content).toContain("hello world");

    const editRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        op: "edit",
        path: "notes/a.txt",
        oldText: "world",
        newText: "yugang",
      }),
    });
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as { changed: boolean }).changed).toBe(true);

    const grepRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ op: "grep", pattern: "yugang" }),
    });
    expect(grepRes.status).toBe(200);
    const grepJson = (await grepRes.json()) as { matches: string[] };
    expect(grepJson.matches.some((m) => m.includes("yugang"))).toBe(true);

    const bashRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ op: "bash", command: "printf ok-bash" }),
    });
    expect(bashRes.status).toBe(200);
    const bashJson = (await bashRes.json()) as { exitCode: number; stdout: string };
    expect(bashJson.exitCode).toBe(0);
    expect(bashJson.stdout).toBe("ok-bash");

    // Verify compatibility with existing HttpSandboxClient adapter
    const client = new HttpSandboxClient({ baseUrl, rootDir: root, token: "sb-secret" });
    await client.writeFile("client.txt", "adapter check");
    expect(await client.readFile("client.txt")).toBe("adapter check");
    expect(await client.editFile("client.txt", "check", "ok")).toBe(true);
    expect(await client.grep("adapter ok")).toEqual(["client.txt:1:adapter ok"]);
    const cmdOut = await client.bash("printf client-sh");
    expect(cmdOut.exitCode).toBe(0);
    expect(cmdOut.stdout).toBe("client-sh");
  });

  it("blocks path traversal, symlink escape, meme-inbox, oversized body, and concurrent overflow", async () => {
    const root = makeTempDir("yg-sb-sec-");
    const outside = makeTempDir("yg-sb-out-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");
    fs.symlinkSync(outside, path.join(root, "escape"));

    const { createSandboxServer } = await loadSidecar<SandboxMod>(
      "../scripts/sidecars/sandbox_server.mjs",
    );
    const server = createSandboxServer({
      sandboxRoot: root,
      maxBodyBytes: 256,
      maxConcurrent: 1,
    });
    const baseUrl = await listenEphemeral(server);
    const headers = { "content-type": "application/json" };

    const trav = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "read", path: "../etc/passwd" }),
    });
    expect(trav.status).toBe(400);

    const sym = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "read", path: "escape/secret.txt" }),
    });
    expect(sym.status).toBe(403);

    const meme = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "write", path: "meme-inbox/x.png", content: "nope" }),
    });
    expect(meme.status).toBe(403);

    const big = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "write", path: "big.txt", content: "a".repeat(400) }),
    });
    expect(big.status).toBe(413);

    const p1 = fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "bash", command: "sleep 0.04 && printf done" }),
    });
    await new Promise((r) => setTimeout(r, 10));
    const p2 = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "bash", command: "printf second" }),
    });
    expect(p2.status).toBe(429);
    const r1 = await p1;
    expect(r1.status).toBe(200);
  });
});

describe("renderer_server.mjs", () => {
  it("reports authConfigured=false when RENDERER_TOKEN is missing and rejects renders with 401", async () => {
    const { createRendererServer } = await loadSidecar<RendererMod>(
      "../scripts/sidecars/renderer_server.mjs",
    );
    const server = createRendererServer({ token: "", renderFn: async () => PNG_STUB });
    const baseUrl = await listenEphemeral(server);

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      engine: "chromium-cdp",
      authConfigured: false,
    });

    const renderRes = await fetch(`${baseUrl}/render/qq-messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(renderRes.status).toBe(401);
  });

  it("renders qq/markdown PNGs, enforces 401/413, single-flight+4 queue (6th=429), and 504 timeout", async () => {
    const { createRendererServer } = await loadSidecar<RendererMod>(
      "../scripts/sidecars/renderer_server.mjs",
    );
    const releaseFns: Array<() => void> = [];
    let holdFirstBatch = false;

    const server = createRendererServer({
      token: "rnd-tok",
      maxBodyBytes: 512,
      renderTimeoutMs: 500,
      renderFn: async ({ kind, signal }: { kind: string; signal: AbortSignal }) => {
        if (holdFirstBatch) {
          await new Promise<void>((resolve, reject) => {
            if (releaseFns.length === 0) {
              releaseFns.push(resolve);
            } else {
              resolve();
            }
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return { png: PNG_STUB, truncated: kind === "markdown" };
      },
    });
    const baseUrl = await listenEphemeral(server);
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer rnd-tok",
    };

    const health = await fetch(`${baseUrl}/health`);
    expect(await health.json()).toEqual({
      ok: true,
      engine: "chromium-cdp",
      authConfigured: true,
    });

    const badAuth = await fetch(`${baseUrl}/render/markdown`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ markdown: "hi" }),
    });
    expect(badAuth.status).toBe(401);

    const qq = await fetch(`${baseUrl}/render/qq-messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: ["hi"] }),
    });
    expect(qq.status).toBe(200);
    expect(qq.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await qq.arrayBuffer()).subarray(0, 8)).toEqual(PNG_STUB.subarray(0, 8));

    const md = await fetch(`${baseUrl}/render/markdown`, {
      method: "POST",
      headers,
      body: JSON.stringify({ markdown: "# hi" }),
    });
    expect(md.status).toBe(200);
    expect(md.headers.get("x-yugang-truncated")).toBe("1");

    const big = await fetch(`${baseUrl}/render/markdown`, {
      method: "POST",
      headers,
      body: JSON.stringify({ markdown: "x".repeat(600) }),
    });
    expect(big.status).toBe(413);

    // 1 active + 4 queued = 5 accepted, 6th gets 429
    holdFirstBatch = true;
    const reqs = Array.from({ length: 5 }, (_, i) =>
      fetch(`${baseUrl}/render/qq-messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: i }),
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const sixth = await fetch(`${baseUrl}/render/qq-messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: 5 }),
    });
    expect(sixth.status).toBe(429);
    holdFirstBatch = false;
    for (const fn of releaseFns) fn();
    const responses = await Promise.all(reqs);
    expect(responses.every((r) => r.status === 200)).toBe(true);
  });

  it("returns 504 on render timeout", async () => {
    const { createRendererServer } = await loadSidecar<RendererMod>(
      "../scripts/sidecars/renderer_server.mjs",
    );
    const server = createRendererServer({
      token: "rnd-to",
      renderTimeoutMs: 50,
      renderFn: async ({ signal }: { signal: AbortSignal }) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    const baseUrl = await listenEphemeral(server);
    const res = await fetch(`${baseUrl}/render/qq-messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer rnd-to" },
      body: JSON.stringify({ slow: true }),
    });
    expect(res.status).toBe(504);
  });
});

describe("browser_server.mjs", () => {
  it("handles /health, auth 401, 413, action validation, single-flight 409 busy and stale_run", async () => {
    const { createBrowserServer } = await loadSidecar<BrowserMod>(
      "../scripts/sidecars/browser_server.mjs",
    );
    const closed: string[] = [];
    const server = createBrowserServer({
      token: "brw-tok",
      maxBodyBytes: 512,
      driver: {
        async action({ action, step }: { action: string; step: number }) {
          return { ok: true, action, step, text: "sample" };
        },
        async close(runId: string) {
          closed.push(runId);
        },
      },
    });
    const baseUrl = await listenEphemeral(server);
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer brw-tok",
    };

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, engine: "agent-browser" });

    const unauth = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "run-123456", action: "tabs", step: 0, params: {} }),
    });
    expect(unauth.status).toBe(401);

    const big = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId: "run-123456",
        action: "type",
        step: 0,
        params: { ref: "e1", text: "x".repeat(600) },
      }),
    });
    expect(big.status).toBe(413);

    const badRead = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId: "run-123456",
        action: "read",
        step: 0,
        params: { url: "https://example.com" },
      }),
    });
    expect(badRead.status).toBe(400);

    const badAct = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456", action: "eval_js", step: 0, params: {} }),
    });
    expect(badAct.status).toBe(400);

    const okAct = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456", action: "read", step: 1, params: {} }),
    });
    expect(okAct.status).toBe(200);
    expect(await okAct.json()).toEqual({ ok: true, action: "read", step: 1, text: "sample" });

    const busy = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-999999", action: "tabs", step: 0, params: {} }),
    });
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toBe("busy");

    const closeRes = await fetch(`${baseUrl}/session/close`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456" }),
    });
    expect(closeRes.status).toBe(200);
    expect(closed).toContain("run-123456");

    const stale = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-123456", action: "tabs", step: 2, params: {} }),
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toBe("stale_run");

    const nextOk = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: "run-999999", action: "tabs", step: 0, params: {} }),
    });
    expect(nextOk.status).toBe(200);
  });
});
