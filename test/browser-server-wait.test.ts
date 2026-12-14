import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserServer } from "../browser-server/server.mjs";

test("wait(selector) 尊重显式 params.ms（100..10000 夹紧）并在省略 ms 时保留 10000ms 缺省", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-bs-wait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const waitForCalls: Array<{ selector: string; timeout: number }> = [];
  const sleepCalls: number[] = [];

  const fakePage = {
    url: () => "https://example.com/",
    title: async () => "Example",
    locator: (sel: string) => ({
      first: () => ({
        waitFor: async (opts: { timeout: number }) => {
          waitForCalls.push({ selector: sel, timeout: opts.timeout });
        },
        ariaSnapshot: async () => "- text: hi",
      }),
    }),
    waitForTimeout: async (ms: number) => {
      sleepCalls.push(ms);
    },
    evaluate: async () => "body text",
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
  };

  const fakeContext = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    route: async () => {},
    unroute: async () => {},
    on: () => {},
    off: () => {},
    removeListener: () => {},
    close: async () => {},
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
  };

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "tok-wait-test",
    profilesRoot: join(dir, "profiles"),
    mediaRoot: join(dir, "media"),
    playwright: {
      chromium: {
        launchPersistentContext: async () => fakeContext,
      },
    },
  });
  t.after(() => srv.close());

  const runWait = async (step: number, params: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok-wait-test",
      },
      body: JSON.stringify({
        persona: "默认",
        runId: "wait-test-run-01",
        step,
        action: "wait",
        params,
      }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { ok: boolean };
    assert.equal(data.ok, true);
  };

  await runWait(1, { selector: ".missing", ms: 350 });
  await runWait(2, { selector: ".slow-el" });
  await runWait(3, { selector: ".too-low", ms: 20 });
  await runWait(4, { selector: ".too-high", ms: 99_999 });
  await runWait(5, { ms: 400 });
  await runWait(6, {});

  assert.deepEqual(waitForCalls, [
    { selector: ".missing", timeout: 350 },
    { selector: ".slow-el", timeout: 10_000 },
    { selector: ".too-low", timeout: 100 },
    { selector: ".too-high", timeout: 10_000 },
  ]);
  assert.deepEqual(sleepCalls, [400, 1_000]);
});
