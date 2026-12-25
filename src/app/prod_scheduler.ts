import type { Clock, Logger } from "../domain/ports.ts";

const SHANGHAI_OFFSET_MS = 480 * 60_000;
const DEFAULT_INTERVAL_MS = 60_000;
const HHMM_RE = /^\d{2}:\d{2}$/;

export interface ShanghaiClockStamp {
  readonly dateKey: string;
  readonly hhmm: string;
}

export function getShanghaiDateAndMinute(nowMs: number): ShanghaiClockStamp {
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  return {
    dateKey: `${year}-${month}-${day}`,
    hhmm: `${hour}:${minute}`,
  };
}

export interface ProdSchedulerDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly triggerReminders: () => Promise<unknown>;
  readonly getNewsAt?: () => string | undefined;
  readonly runDailyNews?: () => Promise<unknown>;
  readonly getSlangSyncSlots?: () => readonly string[];
  readonly runSlangSync?: () => Promise<unknown>;
  readonly intervalMs?: number;
  readonly setIntervalFn?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (handle: unknown) => void;
}

export interface ProdSchedulerTickResult {
  readonly skipped: boolean;
  readonly dateKey: string;
  readonly hhmm: string;
  readonly remindersTriggered: boolean;
  readonly newsTriggered: boolean;
  readonly slangSlotsTriggered: readonly string[];
}

export class ProdScheduler {
  private timer: unknown = null;
  private running = false;
  private tickInFlight = false;
  private readonly lastNewsRunDate = new Map<string, string>();
  private readonly lastSlangRunDate = new Map<string, string>();
  private readonly intervalMs: number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;

  constructor(private readonly deps: ProdSchedulerDeps) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      deps.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = this.setIntervalFn(() => {
      void this.tick();
    }, this.intervalMs);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async tick(): Promise<ProdSchedulerTickResult> {
    const { dateKey, hhmm } = getShanghaiDateAndMinute(this.deps.clock.nowMs());
    if (this.tickInFlight) {
      return {
        skipped: true,
        dateKey,
        hhmm,
        remindersTriggered: false,
        newsTriggered: false,
        slangSlotsTriggered: [],
      };
    }

    this.tickInFlight = true;
    let remindersTriggered = false;
    let newsTriggered = false;
    const slangSlotsTriggered: string[] = [];

    try {
      try {
        await this.deps.triggerReminders();
        remindersTriggered = true;
      } catch (err) {
        this.logError("提醒调度失败", err);
      }

      const newsAt = this.deps.getNewsAt?.()?.trim();
      if (
        newsAt &&
        HHMM_RE.test(newsAt) &&
        this.deps.runDailyNews &&
        hhmm === newsAt &&
        this.lastNewsRunDate.get(newsAt) !== dateKey
      ) {
        this.lastNewsRunDate.set(newsAt, dateKey);
        newsTriggered = true;
        try {
          await this.deps.runDailyNews();
        } catch (err) {
          this.logError(`每日新闻调度失败 (${newsAt})`, err);
        }
      }

      const rawSlots = this.deps.getSlangSyncSlots?.() ?? [];
      if (this.deps.runSlangSync && rawSlots.length > 0) {
        const uniqueSlots = new Set(rawSlots.map((s) => s.trim()).filter((s) => HHMM_RE.test(s)));
        for (const slot of uniqueSlots) {
          if (hhmm !== slot || this.lastSlangRunDate.get(slot) === dateKey) continue;
          this.lastSlangRunDate.set(slot, dateKey);
          slangSlotsTriggered.push(slot);
          try {
            await this.deps.runSlangSync();
          } catch (err) {
            this.logError(`梗百科同步调度失败 (${slot})`, err);
          }
        }
      }
    } finally {
      this.tickInFlight = false;
    }

    return {
      skipped: false,
      dateKey,
      hhmm,
      remindersTriggered,
      newsTriggered,
      slangSlotsTriggered,
    };
  }

  private logError(prefix: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    this.deps.logger.error(`${prefix}：${detail}`);
  }
}
