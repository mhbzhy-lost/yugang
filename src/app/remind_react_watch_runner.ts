import type { Clock, Logger } from "../domain/ports.ts";
import type { ReminderRecord, ReminderStorePort, WatchlistStorePort } from "../domain/ports_ext.ts";
import {
  WATCH_MAX_ENTRIES,
  applyWatchMutation,
  formatWatchContextBlock,
  parseWatchCommand,
} from "../domain/recall_look_watch_policy.ts";
import {
  REMIND_GROUP_ALIVE_CAP,
  REMIND_LIST_EMPTY_REPLY,
  type RemindActionInput,
  formatRemindCancelReceipt,
  validateReactRequest,
  validateRemindAction,
} from "../domain/remind_react_policy.ts";

const DAY_MS = 86_400_000;

export interface RemindRunnerDeps {
  readonly store: ReminderStorePort;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly tzOffsetMinutes?: number;
  readonly nextId?: () => string;
}

export interface ReactRunnerDeps {
  readonly clock: Clock;
  readonly sendReaction: (targetMessageId: string, emojiId: string) => Promise<void>;
}

export interface WatchRunnerDeps {
  readonly store: WatchlistStorePort;
  readonly clock: Clock;
  readonly masterId: string;
  readonly getGroupMembers: (groupId: string) => Promise<readonly string[] | null>;
}

export class RemindRunner {
  private readonly groupLocks = new Map<string, Promise<unknown>>();
  private triggering = false;
  private readonly triggeringIds = new Set<string>();
  private seq = 0;

  constructor(private readonly deps: RemindRunnerDeps) {}

  private withGroupLock<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.groupLocks.get(groupId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.groupLocks.set(groupId, next);
    void next.finally(() => {
      if (this.groupLocks.get(groupId) === next) {
        this.groupLocks.delete(groupId);
      }
    });
    return next;
  }

  private genId(): string {
    if (this.deps.nextId) return this.deps.nextId();
    this.seq += 1;
    return `rem-${this.deps.clock.nowMs().toString(36)}-${this.seq}`;
  }

  async run(
    groupId: string,
    sessionKey: string,
    input: RemindActionInput,
  ): Promise<{ ok: boolean; reply: string; record?: ReminderRecord }> {
    return this.withGroupLock(groupId, async () => {
      const nowMs = this.deps.clock.nowMs();
      const active = await this.deps.store.listActiveByGroup(groupId);
      const checked = validateRemindAction(
        input,
        nowMs,
        active.length,
        REMIND_GROUP_ALIVE_CAP,
        this.deps.tzOffsetMinutes ?? 480,
      );
      if (!checked.ok) {
        return { ok: false, reply: checked.error };
      }
      if (checked.action === "list") {
        if (active.length === 0) return { ok: true, reply: REMIND_LIST_EMPTY_REPLY };
        const lines = active.map(
          (r) => `- ${r.id}｜${this.deps.clock.formatLocal(r.triggerAtMs)}｜${r.note}`,
        );
        return { ok: true, reply: lines.join("\n") };
      }
      if (checked.action === "cancel") {
        const deleted = await this.deps.store.cancel(checked.id);
        return { ok: deleted, reply: formatRemindCancelReceipt(checked.id, deleted) };
      }

      const record: ReminderRecord = {
        id: this.genId(),
        groupId,
        sessionKey,
        note: checked.note,
        triggerAtMs: checked.triggerAtMs,
        repeat: checked.repeat,
        createdAtMs: nowMs,
        ...(checked.by !== undefined ? { by: checked.by } : {}),
        ...(checked.target !== undefined ? { target: checked.target } : {}),
      };
      await this.deps.store.add(record);
      return {
        ok: true,
        reply: `已设好提醒 ${record.id}：${this.deps.clock.formatLocal(record.triggerAtMs)}｜${record.note}`,
        record,
      };
    });
  }

  async triggerDue(
    onTrigger: (record: ReminderRecord) => Promise<void>,
  ): Promise<{ triggeredIds: string[]; skippedCancelledIds: string[] }> {
    const triggeredIds: string[] = [];
    const skippedCancelledIds: string[] = [];
    if (this.triggering) return { triggeredIds, skippedCancelledIds };
    this.triggering = true;
    try {
      const nowMs = this.deps.clock.nowMs();
      const active = await this.deps.store.listAllActive();

      for (const record of active) {
        if (record.cancelled) {
          skippedCancelledIds.push(record.id);
          continue;
        }
        if (record.triggerAtMs > nowMs || this.triggeringIds.has(record.id)) continue;

        const freshGroupActive = await this.deps.store.listActiveByGroup(record.groupId);
        const stillAlive = freshGroupActive.find((r) => r.id === record.id && !r.cancelled);
        if (!stillAlive) {
          skippedCancelledIds.push(record.id);
          continue;
        }

        this.triggeringIds.add(stillAlive.id);
        try {
          await onTrigger(stillAlive);
          const nextTriggerAtMs =
            stillAlive.repeat === "daily"
              ? stillAlive.triggerAtMs + DAY_MS
              : stillAlive.repeat === "weekly"
                ? stillAlive.triggerAtMs + 7 * DAY_MS
                : undefined;
          await this.deps.store.markTriggered(stillAlive.id, nextTriggerAtMs);
          triggeredIds.push(stillAlive.id);
        } catch (err) {
          this.deps.logger.warn(
            `reminder trigger failed id=${stillAlive.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          this.triggeringIds.delete(stillAlive.id);
        }
      }
      return { triggeredIds, skippedCancelledIds };
    } finally {
      this.triggering = false;
    }
  }
}

export class ReactRunner {
  private readonly cooldowns = new Map<string, Map<string, number>>();

  constructor(private readonly deps: ReactRunnerDeps) {}

  async run(
    sessionKey: string,
    input: {
      readonly emoji: string;
      readonly quoteMsgId?: string;
      readonly triggerMessageId?: string;
      readonly roundMessageIds: readonly string[];
      readonly platformSupportsReact?: boolean;
    },
  ): Promise<{ ok: boolean; reply: string; emojiId?: string; targetMessageId?: string }> {
    const nowMs = this.deps.clock.nowMs();
    let sessionMap = this.cooldowns.get(sessionKey);
    if (!sessionMap) {
      sessionMap = new Map<string, number>();
      this.cooldowns.set(sessionKey, sessionMap);
    }
    const check = validateReactRequest(input, nowMs, sessionMap);
    if (!check.ok) {
      return { ok: false, reply: check.error };
    }
    await this.deps.sendReaction(check.targetMessageId, check.emoji.id);
    sessionMap.set(check.emoji.id, nowMs);
    return {
      ok: true,
      reply: check.receipt,
      emojiId: check.emoji.id,
      targetMessageId: check.targetMessageId,
    };
  }
}

export class WatchRunner {
  constructor(private readonly deps: WatchRunnerDeps) {}

  async handleCommand(input: {
    groupId: string;
    text: string;
    isMaster: boolean;
    chatKind: "group" | "private";
    replyTargetId?: string;
    mentionTargetIds?: readonly string[];
  }): Promise<{ handled: boolean; reply?: string }> {
    const cmd = parseWatchCommand({
      text: input.text,
      isMaster: input.isMaster,
      chatKind: input.chatKind,
      ...(input.replyTargetId !== undefined ? { replyTargetId: input.replyTargetId } : {}),
      ...(input.mentionTargetIds !== undefined ? { mentionTargetIds: input.mentionTargetIds } : {}),
    });
    if (cmd.kind === "not_command") return { handled: false };
    if (cmd.kind === "silent") return { handled: true };
    if (cmd.kind === "reply") return { handled: true, reply: cmd.text };

    const current = await this.deps.store.list(input.groupId);
    const members = cmd.kind === "add" ? await this.deps.getGroupMembers(input.groupId) : undefined;
    const mutated = applyWatchMutation(
      cmd,
      current,
      members,
      this.deps.masterId,
      this.deps.clock.nowMs(),
    );
    if (mutated.ok && cmd.kind !== "list") {
      await this.deps.store.save(input.groupId, mutated.list.slice(-WATCH_MAX_ENTRIES));
    }
    return { handled: true, reply: mutated.receipt };
  }

  async getContextBlock(
    groupId: string,
    nameById?: Readonly<Record<string, string>>,
  ): Promise<string> {
    const entries = await this.deps.store.list(groupId);
    return formatWatchContextBlock(entries, nameById);
  }
}
