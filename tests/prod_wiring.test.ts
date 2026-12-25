import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProdAdapters } from "../src/adapters/prod_adapters_factory.ts";
import { ProdScheduler, getShanghaiDateAndMinute } from "../src/app/prod_scheduler.ts";
import { validateComposeTopology } from "../src/domain/compose_topology.ts";
import type { Clock, Logger } from "../src/domain/ports.ts";

function makeFakeClock(initialIso: string): { clock: Clock; setIso: (iso: string) => void } {
  let nowMs = Date.parse(initialIso);
  return {
    clock: {
      nowMs: () => nowMs,
      localHour: (ms) => new Date(ms + 480 * 60_000).getUTCHours(),
      formatLocal: (ms) => new Date(ms + 480 * 60_000).toISOString(),
    },
    setIso: (iso: string) => {
      nowMs = Date.parse(iso);
    },
  };
}

function makeLogger(): { logger: Logger; errors: string[]; warns: string[] } {
  const errors: string[] = [];
  const warns: string[] = [];
  return {
    logger: {
      info: () => undefined,
      warn: (msg: string) => warns.push(msg),
      error: (msg: string) => errors.push(msg),
    },
    errors,
    warns,
  };
}

describe("ProdScheduler", () => {
  it("converts UTC timestamps to Asia/Shanghai dateKey and HH:MM", () => {
    expect(getShanghaiDateAndMinute(Date.parse("2026-12-25T02:30:00Z"))).toEqual({
      dateKey: "2026-12-25",
      hhmm: "10:30",
    });
    expect(getShanghaiDateAndMinute(Date.parse("2026-12-25T19:30:00Z"))).toEqual({
      dateKey: "2026-12-26",
      hhmm: "03:30",
    });
  });

  it("triggers reminders on every tick and deduplicates daily news.at and slang.syncSlots per day", async () => {
    const fake = makeFakeClock("2026-12-25T02:29:00Z"); // 10:29 Asia/Shanghai
    const { logger, errors } = makeLogger();
    let reminders = 0;
    let news = 0;
    let slang = 0;

    const scheduler = new ProdScheduler({
      clock: fake.clock,
      logger,
      triggerReminders: async () => {
        reminders += 1;
      },
      getNewsAt: () => "10:30",
      runDailyNews: async () => {
        news += 1;
      },
      getSlangSyncSlots: () => ["03:30", "10:30"],
      runSlangSync: async () => {
        slang += 1;
      },
    });

    await scheduler.tick(); // 10:29 -> catches up 03:30 slang slot once
    expect(reminders).toBe(1);
    expect(news).toBe(0);
    expect(slang).toBe(1);

    fake.setIso("2026-12-25T02:30:10Z"); // 10:30
    const r1 = await scheduler.tick();
    expect(r1.newsTriggered).toBe(true);
    expect(r1.slangSlotsTriggered).toEqual(["10:30"]);
    expect(news).toBe(1);
    expect(slang).toBe(2);

    // Same minute same day -> deduplicated
    fake.setIso("2026-12-25T02:30:45Z");
    const r2 = await scheduler.tick();
    expect(r2.newsTriggered).toBe(false);
    expect(r2.slangSlotsTriggered).toEqual([]);
    expect(news).toBe(1);
    expect(slang).toBe(2);

    // Next day same slot -> triggers again
    fake.setIso("2026-12-26T02:30:05Z");
    const r3 = await scheduler.tick();
    expect(r3.newsTriggered).toBe(true);
    expect(r3.slangSlotsTriggered).toEqual(["03:30", "10:30"]);
    expect(news).toBe(2);
    expect(slang).toBe(4);
    expect(reminders).toBe(4);
    expect(errors).toEqual([]);
  });

  it("isolates errors across reminders, news, and slang sync", async () => {
    const fake = makeFakeClock("2026-12-25T19:30:00Z"); // 2026-12-26 03:30 Asia/Shanghai
    const { logger, errors } = makeLogger();
    let slangRan = false;

    const scheduler = new ProdScheduler({
      clock: fake.clock,
      logger,
      triggerReminders: async () => {
        throw new Error("reminder boom");
      },
      getNewsAt: () => "03:30",
      runDailyNews: async () => {
        throw new Error("news boom");
      },
      getSlangSyncSlots: () => ["03:30"],
      runSlangSync: async () => {
        slangRan = true;
        throw new Error("slang boom");
      },
    });

    await scheduler.tick();
    expect(slangRan).toBe(true);
    expect(errors.length).toBe(3);
  });

  it("starts and stops idempotently using injected timers", () => {
    const fake = makeFakeClock("2026-12-25T00:00:00Z");
    const { logger } = makeLogger();
    let scheduled = 0;
    let cleared = 0;
    const scheduler = new ProdScheduler({
      clock: fake.clock,
      logger,
      triggerReminders: async () => undefined,
      intervalMs: 1234,
      setIntervalFn: () => {
        scheduled += 1;
        return 42;
      },
      clearIntervalFn: () => {
        cleared += 1;
      },
    });

    scheduler.start();
    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);
    expect(scheduled).toBe(1);
    scheduler.stop();
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    expect(cleared).toBe(1);
  });
});

describe("compose.yaml production digests and topology", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");

  it("pins real production image digests and sidecar build contexts", () => {
    const yaml = fs.readFileSync(path.join(repoRoot, "compose.yaml"), "utf8");
    expect(yaml).toContain(
      "node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc",
    );
    expect(yaml).toContain(
      "vikiboss/60s@sha256:4fb543c55bb0187325c564f6fc7759dbb6cb701229748f59fcd6589a6e8d11f4",
    );
    expect(yaml).toContain(
      "ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e",
    );
    expect(yaml).toContain(
      "eceasy/cli-proxy-api@sha256:fd49f56bfcfbfc424709e501f4f8c9ff6e28ff8d8d039eb75d28850201511879",
    );
    for (const name of ["sandbox", "renderer", "browser"]) {
      expect(yaml).toContain(`dockerfile: scripts/sidecars/Dockerfile.${name}`);
    }
    const res = validateComposeTopology(yaml);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });
});

describe("createProdAdapters", () => {
  it("constructs real file stores and optional HTTP clients without network calls", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yugang-prod-adapters-"));
    const { logger, warns } = makeLogger();
    try {
      const adapters = createProdAdapters({
        dataDir: tmpDir,
        env: {
          SIXTY_URL: "http://sixty:4399",
          DAILYHOT_URL: "http://dailyhot:6688",
          SANDBOX_URL: "http://sandbox:8090",
          RENDERER_URL: "http://renderer:9340",
          BROWSER_SERVER_URL: "http://browser:9333",
          COMFYUI_URL: "http://127.0.0.1:8188",
          ASR_URL: "http://127.0.0.1:9000",
          GPT_SOVITS_URL: "http://127.0.0.1:9880",
          OPENAI_DRAW_URL: "https://api.example.com/v1/images",
        },
        logger,
      });
      expect(adapters.reminderStore).toBeDefined();
      expect(adapters.watchlistStore).toBeDefined();
      expect(adapters.memeStore).toBeDefined();
      expect(adapters.slangStore).toBeDefined();
      expect(adapters.hotlistClient).toBeDefined();
      expect(adapters.sandboxClient).toBeDefined();
      expect(adapters.rendererClient).not.toBeNull();
      expect(adapters.browserClient).not.toBeNull();
      expect(adapters.comfyUiClient).not.toBeNull();
      expect(adapters.asrClient).not.toBeNull();
      expect(adapters.ttsClient).not.toBeNull();
      expect(adapters.remoteDrawClient).not.toBeNull();
      expect(warns).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
