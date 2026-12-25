import type { NormalizedMessage } from "./message_normalize.ts";

export const CURFEW_START_HOUR = 2;
export const CURFEW_END_HOUR = 9;
export const DEFAULT_FREE_SECONDS = 60;
export const DEFAULT_FREE_BATCH_MAX = 50;
export const DEFAULT_FREE_BROWSE_PER_HOUR = 1;
export const QUIET_THRESHOLD_MS = 12 * 60 * 1000;
export const BROWSE_MAX_TICK_MS = 10_000;
export const BROWSE_WINDOW_PREFIX = "free-";
export const isCurfewHour = (h: number): boolean => h >= CURFEW_START_HOUR && h < CURFEW_END_HOUR;

export interface GroupEngageOverride {
  freeSeconds?: number;
  freeBatchMax?: number;
  freeBrowsePerHour?: number;
}
export interface EngageConfig extends GroupEngageOverride {
  byGroup?: Record<string, GroupEngageOverride>;
}
export interface ResolvedEngageConfig {
  freeSeconds: number;
  freeBatchMax: number;
  freeBrowsePerHour: number;
}

function clamp(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return v < min ? min : v > max ? max : v;
}

export function resolveEngageConfig(groupId: string, cfg?: EngageConfig): ResolvedEngageConfig {
  const ov = cfg?.byGroup?.[groupId];
  return {
    freeSeconds: clamp(ov?.freeSeconds ?? cfg?.freeSeconds ?? DEFAULT_FREE_SECONDS, 15, 3600, 60),
    freeBatchMax: Math.floor(
      clamp(ov?.freeBatchMax ?? cfg?.freeBatchMax ?? DEFAULT_FREE_BATCH_MAX, 1, 200, 50),
    ),
    freeBrowsePerHour: clamp(
      ov?.freeBrowsePerHour ?? cfg?.freeBrowsePerHour ?? DEFAULT_FREE_BROWSE_PER_HOUR,
      0,
      12,
      1,
    ),
  };
}

interface GroupBeatBuffer {
  groupId: string;
  messages: NormalizedMessage[];
  beatStartMs: number;
  lastMessageAtMs: number;
  droppedCount: number;
  totalDropped: number;
}

export interface FreeBeatBatch {
  chatKey: string;
  groupId: string;
  messages: readonly NormalizedMessage[];
  droppedCount: number;
  beatStartMs: number;
  flushedAtMs: number;
  hardCutoff: boolean;
}
export interface FreeBeatTickContext {
  localHour: number;
  engage?: EngageConfig;
  isSessionBusy: (chatKey: string) => boolean;
  hasActiveAtWindow: (chatKey: string) => boolean;
}
export class FreeBeatCollector {
  private readonly buffers = new Map<string, GroupBeatBuffer>();

  enqueue(
    chatKey: string,
    groupId: string,
    message: NormalizedMessage,
    nowMs: number,
    engage?: EngageConfig,
  ): { droppedInEnqueue: number; queuedCount: number } {
    const maxBatch = resolveEngageConfig(groupId, engage).freeBatchMax;
    let buf = this.buffers.get(chatKey);
    if (!buf) {
      buf = {
        groupId,
        messages: [],
        beatStartMs: nowMs,
        lastMessageAtMs: nowMs,
        droppedCount: 0,
        totalDropped: 0,
      };
      this.buffers.set(chatKey, buf);
    } else if (buf.messages.length === 0) {
      buf.beatStartMs = nowMs;
      buf.droppedCount = 0;
    }
    buf.messages.push(message);
    buf.lastMessageAtMs = nowMs;
    const droppedInEnqueue = Math.max(0, buf.messages.length - maxBatch);
    if (droppedInEnqueue > 0) {
      buf.messages.splice(0, droppedInEnqueue);
      buf.droppedCount += droppedInEnqueue;
      buf.totalDropped += droppedInEnqueue;
    }
    return { droppedInEnqueue, queuedCount: buf.messages.length };
  }

  requeueFront(chatKey: string, batch: FreeBeatBatch, nowMs: number): void {
    if (batch.messages.length === 0) return;
    const buf = this.buffers.get(chatKey);
    if (!buf) {
      this.buffers.set(chatKey, {
        groupId: batch.groupId,
        messages: [...batch.messages],
        beatStartMs: batch.beatStartMs,
        lastMessageAtMs: nowMs,
        droppedCount: batch.droppedCount,
        totalDropped: batch.droppedCount,
      });
      return;
    }
    buf.messages = [...batch.messages, ...buf.messages];
    buf.beatStartMs = Math.min(buf.beatStartMs, batch.beatStartMs);
    buf.droppedCount += batch.droppedCount;
  }

  pendingCount = (chatKey: string): number => this.buffers.get(chatKey)?.messages.length ?? 0;
  totalDroppedCount = (chatKey: string): number => this.buffers.get(chatKey)?.totalDropped ?? 0;

  tick(nowMs: number, ctx: FreeBeatTickContext): FreeBeatBatch[] {
    if (isCurfewHour(ctx.localHour)) return [];
    const flushed: FreeBeatBatch[] = [];
    for (const [chatKey, buf] of this.buffers.entries()) {
      if (buf.messages.length === 0) continue;
      if (ctx.isSessionBusy(chatKey) || ctx.hasActiveAtWindow(chatKey)) continue;

      const beatDurationMs = resolveEngageConfig(buf.groupId, ctx.engage).freeSeconds * 1000;
      const fullAtMs = buf.beatStartMs + beatDurationMs;
      if (nowMs < fullAtMs) continue;

      const tailGuardMs = Math.min(8_000, Math.floor(beatDurationMs / 3));
      const hardCutoffMs = fullAtMs + Math.min(20_000, beatDurationMs);
      const hardCutoff = nowMs >= hardCutoffMs;
      if (!hardCutoff && nowMs - buf.lastMessageAtMs < tailGuardMs) continue;

      flushed.push({
        chatKey,
        groupId: buf.groupId,
        messages: [...buf.messages],
        droppedCount: buf.droppedCount,
        beatStartMs: buf.beatStartMs,
        flushedAtMs: nowMs,
        hardCutoff,
      });
      buf.messages = [];
      buf.droppedCount = 0;
      buf.beatStartMs = nowMs;
    }
    return flushed;
  }
}

export function computeBrowseIntervalSec(ratePerHour: number, rand01: number): number | null {
  if (!Number.isFinite(ratePerHour) || ratePerHour <= 0) return null;
  const r = Math.min(1, Math.max(0, rand01));
  return (3600 / ratePerHour) * (1 + (2 * r - 1) * 0.3);
}

interface GroupBrowseEntry {
  accumulatedSilentMs: number;
  targetIntervalMs: number | null;
  lastActivityAtMs: number;
  windowSeq: number;
}

export interface BrowseTickInput {
  nowMs: number;
  deltaMs: number;
  ratePerHour: number;
  localHour: number;
  hasUnreadBuffer: boolean;
  inFlightEval: boolean;
  sessionBusy: boolean;
  rand01: number;
}

export type BrowseTickResult =
  | { open: true; windowId: string; accumulatedSilentMs: number; targetIntervalMs: number }
  | {
      open: false;
      reason: "disabled" | "curfew" | "paused" | "not_quiet" | "accumulating";
      accumulatedSilentMs: number;
      targetIntervalMs: number | null;
    };

export class AutonomousBrowseState {
  private readonly entries = new Map<string, GroupBrowseEntry>();

  private getOrCreate(groupId: string, nowMs: number): GroupBrowseEntry {
    let entry = this.entries.get(groupId);
    if (!entry) {
      entry = {
        accumulatedSilentMs: 0,
        targetIntervalMs: null,
        lastActivityAtMs: nowMs,
        windowSeq: 0,
      };
      this.entries.set(groupId, entry);
    }
    return entry;
  }

  recordActivity(groupId: string, nowMs: number): void {
    const entry = this.getOrCreate(groupId, nowMs);
    entry.accumulatedSilentMs = 0;
    entry.lastActivityAtMs = nowMs;
  }

  getAccumulatedSilentMs(groupId: string): number {
    return this.entries.get(groupId)?.accumulatedSilentMs ?? 0;
  }

  tick(groupId: string, input: BrowseTickInput): BrowseTickResult {
    const entry = this.getOrCreate(groupId, input.nowMs);
    const fail = (
      reason: "disabled" | "curfew" | "paused" | "not_quiet" | "accumulating",
      targetIntervalMs: number | null,
    ): BrowseTickResult => ({
      open: false,
      reason,
      accumulatedSilentMs: entry.accumulatedSilentMs,
      targetIntervalMs,
    });

    if (!Number.isFinite(input.ratePerHour) || input.ratePerHour <= 0)
      return fail("disabled", null);
    if (entry.targetIntervalMs === null) {
      const sec = computeBrowseIntervalSec(input.ratePerHour, input.rand01);
      entry.targetIntervalMs = sec === null ? null : sec * 1000;
    }
    const targetMs = entry.targetIntervalMs;
    if (targetMs === null) return fail("disabled", null);
    if (isCurfewHour(input.localHour)) return fail("curfew", targetMs);
    if (input.hasUnreadBuffer || input.inFlightEval || input.sessionBusy) {
      return fail("paused", targetMs);
    }

    entry.accumulatedSilentMs += Math.min(Math.max(0, input.deltaMs), BROWSE_MAX_TICK_MS);
    if (input.nowMs - entry.lastActivityAtMs < QUIET_THRESHOLD_MS) {
      return fail("not_quiet", targetMs);
    }
    if (entry.accumulatedSilentMs < targetMs) return fail("accumulating", targetMs);

    entry.windowSeq += 1;
    const reachedMs = entry.accumulatedSilentMs;
    entry.accumulatedSilentMs = 0;
    const nextSec = computeBrowseIntervalSec(input.ratePerHour, input.rand01);
    entry.targetIntervalMs = nextSec === null ? null : nextSec * 1000;
    return {
      open: true,
      windowId: `${BROWSE_WINDOW_PREFIX}${entry.windowSeq}`,
      accumulatedSilentMs: reachedMs,
      targetIntervalMs: targetMs,
    };
  }
}

export interface LurkState {
  mentioned: boolean;
  consecutiveLurkBeats: number;
  consecutiveSpeakBeats: number;
}

export const resetLurkState = (): LurkState => ({
  mentioned: false,
  consecutiveLurkBeats: 0,
  consecutiveSpeakBeats: 0,
});
export function advanceLurkState(state: LurkState, spokeOrReacted: boolean): LurkState {
  return spokeOrReacted
    ? {
        mentioned: false,
        consecutiveLurkBeats: 0,
        consecutiveSpeakBeats: state.consecutiveSpeakBeats + 1,
      }
    : {
        mentioned: false,
        consecutiveLurkBeats: state.consecutiveLurkBeats + 1,
        consecutiveSpeakBeats: 0,
      };
}
export function computeLurkHeader(state: LurkState): string {
  if (state.mentioned) return "有人@了你";
  if (state.consecutiveLurkBeats > 0) return `已连续潜水 ${state.consecutiveLurkBeats} 拍`;
  if (state.consecutiveSpeakBeats > 0) return `已连续接话 ${state.consecutiveSpeakBeats} 拍`;
  return "旁听中";
}
