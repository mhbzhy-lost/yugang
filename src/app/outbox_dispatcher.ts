import {
  applySendOutcome,
  buildIdempotencyKey,
  decideNextOutboxAction,
} from "../domain/outbox_policy.ts";
import type {
  Clock,
  Logger,
  OutboxRecord,
  OutboxSendOutcome,
  OutboxStore,
} from "../domain/ports.ts";

export interface OutboxDispatcherOptions {
  readonly store: OutboxStore;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getPacingSec: () => number;
  readonly sender: (record: OutboxRecord) => Promise<OutboxSendOutcome>;
  readonly scheduleTimer?: (delayMs: number, cb: () => void) => unknown;
  readonly cancelTimer?: (handle: unknown) => void;
}

export class OutboxDispatcher {
  private readonly store: OutboxStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly getPacingSec: () => number;
  private readonly sender: (record: OutboxRecord) => Promise<OutboxSendOutcome>;
  private readonly scheduleTimer: (delayMs: number, cb: () => void) => unknown;
  private readonly cancelTimer: (handle: unknown) => void;
  private readonly flushingPromises = new Map<string, Promise<number>>();
  private readonly rerunSessions = new Set<string>();
  private readonly rerunBypass = new Map<string, boolean>();
  private readonly nextAllowedSendMs = new Map<string, number>();
  private readonly nextOverrideAllowedSendMs = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();

  constructor(options: OutboxDispatcherOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.logger = options.logger;
    this.getPacingSec = options.getPacingSec;
    this.sender = options.sender;
    this.scheduleTimer =
      options.scheduleTimer ??
      ((ms, cb) => {
        const t = setTimeout(cb, ms);
        if (typeof t === "object" && t !== null && "unref" in t && typeof t.unref === "function") {
          t.unref();
        }
        return t;
      });
    this.cancelTimer =
      options.cancelTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  async enqueue(records: readonly OutboxRecord[]): Promise<number> {
    const toEnqueue: OutboxRecord[] = [];
    for (const rec of records) {
      const alreadySent = await this.safeHasSentKey(rec.idempotencyKey);
      if (alreadySent) continue;
      toEnqueue.push({
        ...rec,
        status: "pending",
        attempts: 0,
      });
    }
    if (toEnqueue.length === 0) return 0;
    await this.store.enqueue(toEnqueue);
    return toEnqueue.length;
  }

  async enqueueSections(
    sessionKey: string,
    baseId: string,
    sections: readonly Record<string, unknown>[],
    sectionIntervalSec: number,
    overrideSpacingMs?: number,
  ): Promise<number> {
    const nowMs = this.clock.nowMs();
    const spacingSec =
      overrideSpacingMs !== undefined ? overrideSpacingMs / 1000 : sectionIntervalSec;
    const totalSpanSec = Math.max(0, (sections.length - 1) * Math.max(0, spacingSec));
    const records: OutboxRecord[] = sections.map((payload, idx) => ({
      id: `${baseId}-s${idx}`,
      sessionKey,
      idempotencyKey: buildIdempotencyKey({
        kind: "utterance",
        sessionKey,
        toolCallId: baseId,
        bubbleIndex: idx,
      }),
      payload,
      status: "pending",
      attempts: 0,
      createdAtMs: nowMs,
      sectionSpanSec: totalSpanSec,
      ...(overrideSpacingMs !== undefined ? { overrideSpacingMs } : {}),
    }));
    return this.enqueue(records);
  }

  async enqueueReceipt(
    sessionKey: string,
    receiptType: string,
    triggerMessageId: string,
    text: string,
    extra?: { quote?: boolean; imagePath?: string },
  ): Promise<number> {
    const nowMs = this.clock.nowMs();
    const payload: Record<string, unknown> = {
      kind: "receipt",
      text,
      ...(extra?.quote === true
        ? { quote: true, replyTo: triggerMessageId }
        : extra?.quote === false
          ? { quote: false }
          : {}),
      ...(extra?.imagePath !== undefined ? { imagePath: extra.imagePath } : {}),
    };
    const record: OutboxRecord = {
      id: `rcpt-${receiptType}-${triggerMessageId}-${nowMs}`,
      sessionKey,
      idempotencyKey: buildIdempotencyKey({ kind: "receipt", receiptType, triggerMessageId }),
      payload,
      status: "pending",
      attempts: 0,
      createdAtMs: nowMs,
    };
    return this.enqueue([record]);
  }

  async flushSession(sessionKey: string, bypassPacing = false): Promise<number> {
    const inflight = this.flushingPromises.get(sessionKey);
    if (inflight) {
      this.rerunSessions.add(sessionKey);
      if (bypassPacing) this.rerunBypass.set(sessionKey, true);
      return inflight;
    }
    const task = (async () => {
      let sentTotal = 0;
      let currentBypass = bypassPacing;
      try {
        do {
          this.rerunSessions.delete(sessionKey);
          const nextBypass = currentBypass || Boolean(this.rerunBypass.get(sessionKey));
          this.rerunBypass.delete(sessionKey);
          currentBypass = nextBypass;
          sentTotal += await this.drainSession(sessionKey, currentBypass);
        } while (this.rerunSessions.has(sessionKey));
        return sentTotal;
      } finally {
        this.flushingPromises.delete(sessionKey);
        this.rerunBypass.delete(sessionKey);
      }
    })();
    this.flushingPromises.set(sessionKey, task);
    return task;
  }

  async flushAll(bypassPacing = false): Promise<number> {
    const sessions = await this.store.listAllSessions();
    let total = 0;
    for (const sessionKey of sessions) {
      total += await this.flushSession(sessionKey, bypassPacing);
    }
    return total;
  }

  async recoverInterrupted(): Promise<number> {
    return this.flushAll(false);
  }

  async flushBeforeShutdown(): Promise<number> {
    this.clearAllTimers();
    const sent = await this.flushAll(true);
    this.logger.info(`[鱼缸] 退出前补发 ${sent} 条`);
    return sent;
  }

  private async drainSession(sessionKey: string, bypassPacing: boolean): Promise<number> {
    let sentCount = 0;
    this.clearTimer(sessionKey);

    while (true) {
      const records = await this.store.listBySession(sessionKey);
      const head = records[0];
      if (!head) break;

      const nowMs = this.clock.nowMs();
      const hasOverride = head.overrideSpacingMs !== undefined;
      const prevAllowed = hasOverride
        ? (this.nextOverrideAllowedSendMs.get(sessionKey) ?? 0)
        : (this.nextAllowedSendMs.get(sessionKey) ?? 0);
      const pacingSec = bypassPacing
        ? 0
        : hasOverride
          ? (head.overrideSpacingMs ?? 0) / 1000
          : this.getPacingSec();
      const action = decideNextOutboxAction(head, nowMs, {
        pacingSec,
        nextAllowedSendMs: bypassPacing ? 0 : prevAllowed,
      });

      if (action.action === "drop_interrupted") {
        this.logger.warn(`[鱼缸] ${action.log}`);
        await this.store.remove(head.id);
        continue;
      }
      if (action.action === "drop_expired") {
        this.logger.warn(`[鱼缸] ${action.log}`);
        await this.store.remove(head.id);
        continue;
      }
      if (action.action === "wait") {
        this.scheduleFlush(sessionKey, action.waitMs);
        break;
      }

      if (await this.safeHasSentKey(head.idempotencyKey)) {
        await this.store.remove(head.id);
        continue;
      }

      await this.store.markInflight(head.id, nowMs);
      let outcome: OutboxSendOutcome;
      try {
        outcome = await this.sender(head);
      } catch (err) {
        outcome = { kind: "uncertain", reason: err instanceof Error ? err.message : String(err) };
      }

      const effect = applySendOutcome(outcome, prevAllowed, action.nextReadyAtMs);
      if (hasOverride) {
        this.nextOverrideAllowedSendMs.set(sessionKey, effect.nextAllowedSendMs);
      } else {
        this.nextAllowedSendMs.set(sessionKey, effect.nextAllowedSendMs);
      }

      if (effect.recordSentKey) {
        await this.safeRecordSentKey(head.idempotencyKey, nowMs);
        sentCount += 1;
      }
      if (effect.removeRecord) {
        await this.store.remove(head.id);
        continue;
      }
      // Uncertain outcome: keep record inflight and schedule grace expiry check.
      const elapsed = Math.max(0, this.clock.nowMs() - (head.inflightAtMs ?? nowMs));
      this.scheduleFlush(sessionKey, Math.max(100, 30_000 - elapsed));
      break;
    }

    return sentCount;
  }

  private async safeHasSentKey(idempotencyKey: string): Promise<boolean> {
    try {
      return await this.store.hasSentKey(idempotencyKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[鱼缸] 读取已发送记账失败：${msg}`);
      return false;
    }
  }

  private async safeRecordSentKey(idempotencyKey: string, sentAtMs: number): Promise<void> {
    try {
      await this.store.recordSentKey(idempotencyKey, sentAtMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[鱼缸] 已发送记账失败：${msg}`);
    }
  }

  private scheduleFlush(sessionKey: string, waitMs: number): void {
    if (waitMs <= 0) return;
    this.clearTimer(sessionKey);
    const handle = this.scheduleTimer(waitMs, () => {
      this.timers.delete(sessionKey);
      void this.flushSession(sessionKey);
    });
    this.timers.set(sessionKey, handle);
  }

  private clearTimer(sessionKey: string): void {
    const existing = this.timers.get(sessionKey);
    if (existing !== undefined) {
      this.cancelTimer(existing);
    }
    this.timers.delete(sessionKey);
  }

  private clearAllTimers(): void {
    for (const sessionKey of this.timers.keys()) {
      this.clearTimer(sessionKey);
    }
  }
}
