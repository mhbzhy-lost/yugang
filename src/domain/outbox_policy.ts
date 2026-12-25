import type { OutboxRecord, OutboxSendOutcome } from "./ports.ts";

export const OUTBOX_PENDING_EXPIRE_MS = 600_000;
export const OUTBOX_MIN_INFLIGHT_GRACE_MS = 30_000;
export const OUTBOX_INFLIGHT_BUFFER_SEC = 15;

export interface OutboxPacing {
  readonly pacingSec: number;
  readonly nextAllowedSendMs: number;
}

export type IdempotencyKeyInput =
  | {
      readonly kind: "utterance";
      readonly sessionKey: string;
      readonly toolCallId: string;
      readonly bubbleIndex?: number;
    }
  | {
      readonly kind: "receipt";
      readonly receiptType: string;
      readonly triggerMessageId: string;
    };

export type OutboxAction =
  | { readonly action: "drop_interrupted"; readonly ageSec: number; readonly log: string }
  | { readonly action: "drop_expired"; readonly ageSec: number; readonly log: string }
  | { readonly action: "wait"; readonly waitMs: number }
  | { readonly action: "send"; readonly nextReadyAtMs: number };

export interface OutboxOutcomeEffect {
  readonly recordSentKey: boolean;
  readonly removeRecord: boolean;
  readonly nextAllowedSendMs: number;
}

export function computeInflightGraceMs(pacingSec: number, sectionSpanSec = 0): number {
  const safePacing = Math.max(0, pacingSec);
  const safeSpan = Math.max(0, sectionSpanSec);
  return Math.max(
    OUTBOX_MIN_INFLIGHT_GRACE_MS,
    (safePacing + safeSpan + OUTBOX_INFLIGHT_BUFFER_SEC) * 1000,
  );
}

export function buildIdempotencyKey(input: IdempotencyKeyInput): string {
  if (input.kind === "receipt") {
    return `${input.receiptType}:${input.triggerMessageId}`;
  }
  if (input.bubbleIndex !== undefined) {
    return `${input.sessionKey}:${input.toolCallId}:${input.bubbleIndex}`;
  }
  return `${input.sessionKey}:${input.toolCallId}`;
}

export function decideNextOutboxAction(
  head: OutboxRecord,
  nowMs: number,
  pacing: OutboxPacing,
): OutboxAction {
  if (head.status === "inflight") {
    const startedAtMs = head.inflightAtMs ?? head.createdAtMs;
    const ageMs = Math.max(0, nowMs - startedAtMs);
    const graceMs = computeInflightGraceMs(pacing.pacingSec, head.sectionSpanSec ?? 0);
    if (ageMs > graceMs) {
      const ageSec = Math.floor(ageMs / 1000);
      return {
        action: "drop_interrupted",
        ageSec,
        log: `丢弃中断的发送 ${ageSec}s`,
      };
    }
    return {
      action: "wait",
      waitMs: graceMs - ageMs,
    };
  }

  const ageMs = Math.max(0, nowMs - head.createdAtMs);
  if (ageMs > OUTBOX_PENDING_EXPIRE_MS) {
    const ageSec = Math.floor(ageMs / 1000);
    return {
      action: "drop_expired",
      ageSec,
      log: "丢弃过期消息",
    };
  }

  if (nowMs < pacing.nextAllowedSendMs) {
    return {
      action: "wait",
      waitMs: pacing.nextAllowedSendMs - nowMs,
    };
  }

  const pacingMs = Math.max(0, pacing.pacingSec) * 1000;
  return {
    action: "send",
    nextReadyAtMs: nowMs + pacingMs,
  };
}

export function applySendOutcome(
  outcome: OutboxSendOutcome,
  prevAllowedSendMs: number,
  reservedNextAllowedSendMs: number,
): OutboxOutcomeEffect {
  if (outcome.kind === "sent") {
    return {
      recordSentKey: true,
      removeRecord: true,
      nextAllowedSendMs: reservedNextAllowedSendMs,
    };
  }
  if (outcome.kind === "not_sent") {
    return {
      recordSentKey: false,
      removeRecord: true,
      nextAllowedSendMs: prevAllowedSendMs,
    };
  }
  return {
    recordSentKey: false,
    removeRecord: false,
    nextAllowedSendMs: reservedNextAllowedSendMs,
  };
}
