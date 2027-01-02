/**
 * 脱离 ToolExecutionApi / LiveDoc 的薄内核适配层：
 * 供异步一次性全能 Worker 直接调用 recall_messages / screenshot_messages / remind。
 */
import { baseChatKey, isGroupChatKey, isMasterUserOn, parseChatAddress, platformOfChatKey } from "../channel/address.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { renderPromptMessage, renderTemplate, requireMessage } from "../prompt/index.ts";
import { queryChatlogHistory } from "../records/chatlog-query.ts";
import { sharedScreenshotCooldown, type ScreenshotCooldown } from "../screenshot/cooldown.ts";
import { ScreenshotFetchError } from "../screenshot/fetch-messages.ts";
import { ScreenshotRenderError } from "../screenshot/client.ts";
import { ScreenshotInFlightError, type ScreenshotRequest, type ScreenshotResult } from "../screenshot/index.ts";
import type { SubagentToolResult } from "../subagents/types.ts";
import {
  REMIND_CAP,
  REMIND_MAX_AHEAD_MS,
  REMIND_NOTE_MAX,
  resolveReminderIdentity,
  type ReminderInput,
  type ReminderItem,
  type ReminderMember,
} from "../tools/remind/task.ts";

const DEFAULT_SHOT_CONFIG = {
  enabled: true,
  maxMessages: 12,
  cooldownSeconds: 30,
  defaultTheme: "light" as const,
};

function clockAt(raw: string, now: number): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return undefined;
  const d = new Date(now);
  let at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min).getTime();
  if (at < now + 60_000) at += 86_400_000;
  return at;
}

function formatAt(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface RecallKernelDeps {
  readonly chatKey: string;
  readonly chatlogRoot?: string;
  readonly recallTombstonesRoot?: string;
  readonly recalledMessageIds: Set<string>;
  readonly messages?: Record<string, string>;
  readonly queryHistory?: (opts: {
    chatKey: string;
    query?: string;
    sender?: string;
    aroundMessageId?: string;
    days?: number;
    limit?: number;
  }) => {
    items: readonly unknown[];
    foundAnchor: boolean;
    matchedMessageIds: readonly string[];
    formattedBody: string;
  };
}

export async function execRecallKernel(
  args: Record<string, unknown>,
  deps: RecallKernelDeps,
): Promise<SubagentToolResult> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const sender = typeof args.sender === "string" ? args.sender.trim() : "";
  const aroundMessageId = typeof args.around_message_id === "string" ? args.around_message_id.trim() : "";
  const days = typeof args.days === "number" ? args.days : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;

  if (!query && !sender && !aroundMessageId) {
    return { isError: true, text: deps.messages?.["recall_messages_need_query"] ?? "recall_messages_need_query" };
  }

  let result: {
    items: readonly unknown[];
    foundAnchor: boolean;
    matchedMessageIds: readonly string[];
    formattedBody: string;
  };
  if (deps.queryHistory) {
    result = deps.queryHistory({
      chatKey: baseChatKey(deps.chatKey),
      ...(query ? { query } : {}),
      ...(sender ? { sender } : {}),
      ...(aroundMessageId ? { aroundMessageId } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  } else {
    if (!deps.chatlogRoot) {
      return { isError: true, text: deps.messages?.["recall_messages_unavailable"] ?? "recall_messages_unavailable" };
    }
    result = queryChatlogHistory({
      chatlogRoot: deps.chatlogRoot,
      recallRoot: deps.recallTombstonesRoot,
      chatKey: baseChatKey(deps.chatKey),
      ...(query ? { query } : {}),
      ...(sender ? { sender } : {}),
      ...(aroundMessageId ? { aroundMessageId } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  if (result.items.length === 0 || !result.foundAnchor) {
    return { isError: true, text: deps.messages?.["recall_messages_not_found"] ?? "recall_messages_not_found" };
  }
  for (const id of result.matchedMessageIds) {
    deps.recalledMessageIds.add(id);
  }
  return { text: result.formattedBody };
}

export interface ScreenshotKernelDeps {
  readonly chatKey: string;
  readonly chatlogRoot?: string;
  readonly isMaster: boolean;
  readonly master?: string;
  readonly senderId?: string;
  readonly triggerQuoteIds?: ReadonlySet<string>;
  readonly recentMessageIds?: ReadonlySet<string>;
  readonly recalledMessageIds: ReadonlySet<string>;
  readonly groupName?: string;
  readonly screenshotConfig?: () => {
    enabled: boolean;
    maxMessages: number;
    cooldownSeconds: number;
    defaultTheme: "light" | "dark";
  };
  readonly screenshotCooldown?: ScreenshotCooldown;
  readonly renderQqScreenshot: (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>;
  readonly messages: Record<string, string>;
  readonly signal?: AbortSignal;
}

function anchorIdOf(raw: string): string {
  return raw.trim().replace(/^\[m:/, "").replace(/\]$/, "").trim();
}

export async function execScreenshotKernel(
  args: Record<string, unknown>,
  deps: ScreenshotKernelDeps,
): Promise<SubagentToolResult> {
  const cfg = deps.screenshotConfig?.() ?? DEFAULT_SHOT_CONFIG;
  if (!cfg.enabled) {
    return { isError: true, text: requireMessage(deps.messages, "screenshot_messages_disabled") };
  }
  const platform = platformOfChatKey(deps.chatKey);
  const address = parseChatAddress(deps.chatKey);
  if (platform !== "qq" || !isGroupChatKey(deps.chatKey) || !address) {
    return { isError: true, text: requireMessage(deps.messages, "screenshot_messages_group_only") };
  }

  let anchorMessageId: string | undefined;
  if (typeof args.anchor_message_id === "string" && args.anchor_message_id.trim() !== "") {
    const id = anchorIdOf(args.anchor_message_id);
    const allowed =
      deps.triggerQuoteIds?.has(id) === true ||
      deps.recentMessageIds?.has(id) === true ||
      deps.recalledMessageIds.has(id) === true ||
      (deps.chatlogRoot !== undefined &&
        queryChatlogHistory({
          chatlogRoot: deps.chatlogRoot,
          chatKey: baseChatKey(deps.chatKey),
          aroundMessageId: id,
          days: 3,
          limit: 1,
        }).foundAnchor);
    if (!id || !allowed) {
      return {
        isError: true,
        text: renderTemplate(
          requireMessage(deps.messages, "screenshot_messages_anchor_not_in_window"),
          { id },
        ),
      };
    }
    anchorMessageId = id;
  }

  const isMaster =
    deps.isMaster || (deps.senderId !== undefined && isMasterUserOn(deps.master, "qq", deps.senderId));
  const cooldown = deps.screenshotCooldown ?? sharedScreenshotCooldown();
  const remaining = isMaster ? 0 : cooldown.remainingSeconds(address.id, cfg.cooldownSeconds);
  if (remaining > 0) {
    return {
      isError: true,
      text: renderTemplate(
        requireMessage(deps.messages, "screenshot_messages_cooldown"),
        { seconds: String(remaining) },
      ),
    };
  }

  const fallbackTheme = cfg.defaultTheme === "dark" ? "dark" : "light";
  const theme = args.theme === "dark" ? "dark" : args.theme === "light" ? "light" : fallbackTheme;
  const reqCount = Math.floor(Number(args.count ?? 5));
  const count = Math.min(cfg.maxMessages, 15, Number.isFinite(reqCount) && reqCount >= 1 ? reqCount : 1);

  try {
    const result = await deps.renderQqScreenshot(
      {
        groupId: address.id,
        ...(anchorMessageId ? { anchorMessageId } : {}),
        count,
        theme,
        ...(deps.groupName ? { groupName: deps.groupName } : {}),
      },
      deps.signal,
    );
    if (!isMaster) cooldown.mark(address.id);
    const done = renderTemplate(
      requireMessage(deps.messages, "screenshot_messages_done"),
      { count: String(result.messageCount), ref: result.mediaRef },
    );
    const text = result.truncated && deps.messages["screenshot_messages_truncated"]
      ? `${done}\n${deps.messages["screenshot_messages_truncated"]}`
      : done;
    return { text, mediaPaths: [result.mediaRef] };
  } catch (err) {
    if (err instanceof ScreenshotInFlightError) {
      return { isError: true, text: requireMessage(deps.messages, "screenshot_messages_in_flight") };
    }
    const code = err instanceof ScreenshotFetchError
      ? err.message
      : err instanceof ScreenshotRenderError
        ? err.code
        : "screenshot_failed";
    return {
      isError: true,
      text: renderTemplate(requireMessage(deps.messages, "screenshot_messages_failed"), { code }),
    };
  }
}

export interface RemindKernelDeps {
  readonly conversationId: number;
  readonly persona?: string;
  /** 本轮触发者 userId：缺省时自动作为发起人 byUserId。 */
  readonly senderId?: string;
  /** 当前群成员名单（身份校验用）；缺省不校验。 */
  readonly membersOf?: () => Promise<readonly ReminderMember[] | undefined>;
  readonly now?: number;
  readonly reminderTask: unknown;
  readonly messages: Record<string, string>;
  readonly snapshotReminders: () => Promise<readonly ReminderItem[]>;
  readonly commitAdd: (entry: { item: Omit<ReminderItem, "id">; payload: ReminderInput }) => Promise<string>;
  readonly commitCancel: (id: string, now: number) => Promise<boolean>;
}

export async function execRemindKernel(
  args: Record<string, unknown>,
  deps: RemindKernelDeps,
): Promise<SubagentToolResult> {
  const now = deps.now ?? Date.now();
  const action = typeof args.action === "string" ? args.action : "";
  const msg = deps.messages;

  if (action === "add") {
    const note = sanitizeExternalText(typeof args.note === "string" ? args.note : "");
    if (note.length === 0 || note.length > REMIND_NOTE_MAX) {
      return { isError: true, text: requireMessage(msg, "remind_note_bad") };
    }
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const identity = resolveReminderIdentity(
      { by: str(args.by), byUserId: str(args.by_user_id), target: str(args.target), targetUserId: str(args.target_user_id), senderId: deps.senderId, members: await deps.membersOf?.() },
      { clean: sanitizeExternalText },
    );
    if (identity.error) {
      return { isError: true, text: renderTemplate(msg[identity.error.key] ?? `${identity.error.key}:{{field}}`, { field: identity.error.field }) };
    }
    const { by, target, byUserId, targetUserId } = identity;
    const repeat = args.repeat === "daily" || args.repeat === "weekly" ? args.repeat : "none";

    let at: number | undefined;
    if (typeof args.clock_time === "string") {
      at = clockAt(args.clock_time, now);
    } else if (args.offset_minutes !== undefined) {
      const mins = Number(args.offset_minutes);
      if (Number.isFinite(mins) && mins > 0) at = now + Math.round(mins * 60_000);
    }
    if (at === undefined) return { isError: true, text: requireMessage(msg, "remind_time_bad") };
    if (at <= now + 30_000) return { isError: true, text: requireMessage(msg, "remind_time_past") };
    if (at - now > REMIND_MAX_AHEAD_MS) return { isError: true, text: requireMessage(msg, "remind_time_far") };

    const existing = await deps.snapshotReminders();
    const live = existing.filter((i) => i.canceledAt === undefined).length;
    if (live >= REMIND_CAP) {
      return {
        isError: true,
        text: renderPromptMessage(msg, "remind_cap", { cap: String(REMIND_CAP) }),
      };
    }
    const payload: ReminderInput = {
      note,
      at,
      repeat,
      by,
      ...(target.length > 0 ? { target } : {}),
      ...(byUserId ? { byUserId } : {}),
      ...(targetUserId ? { targetUserId } : {}),
      ...(deps.persona ? { persona: deps.persona } : {}),
    };
    const item: Omit<ReminderItem, "id"> = { ...payload, createdAt: now };
    const id = await deps.commitAdd({ item, payload });
    return {
      text: renderPromptMessage(msg, "remind_added", {
        id,
        time: formatAt(at),
        note,
      }),
    };
  }

  if (action === "list") {
    const existing = (await deps.snapshotReminders())
      .filter((i) => i.canceledAt === undefined)
      .sort((a, b) => a.at - b.at);
    if (existing.length === 0) {
      return { text: requireMessage(msg, "remind_list_empty") };
    }
    const lines = existing.map((i) => {
      const when = i.repeat === "none"
        ? formatAt(i.at)
        : requireMessage(msg, i.repeat === "daily" ? "remind_repeat_daily" : "remind_repeat_weekly") + formatAt(i.at).slice(10);
      const left = i.repeat === "none" ? renderPromptMessage(msg, "remind_list_left", { minutes: String(Math.max(1, Math.round((i.at - now) / 60_000))) }) : "";
      const noteText = i.target
        ? renderPromptMessage(msg, "remind_list_target", { note: sanitizeExternalText(i.note), target: sanitizeExternalText(i.target) })
        : sanitizeExternalText(i.note);
      return renderPromptMessage(msg, "remind_list_item", {
        id: i.id,
        when,
        note: noteText,
        left,
      });
    });
    return { text: `${requireMessage(msg, "remind_list_header")}\n${lines.join("\n")}` };
  }

  if (action === "cancel") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) return { isError: true, text: requireMessage(msg, "remind_cancel_missing") };
    const ok = await deps.commitCancel(id, now);
    if (!ok) return { isError: true, text: requireMessage(msg, "remind_cancel_missing") };
    return { text: renderPromptMessage(msg, "remind_cancel_done", { id }) };
  }

  return { isError: true, text: requireMessage(msg, "remind_bad_action") };
}
