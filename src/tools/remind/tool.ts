/**
 * remind —— 定时任务工具（提醒自己/群友到点做事）。
 *
 * 底座是 pi-durable 的 durable task（见 ./task.ts）：add 在同一个 commit 里
 * 建任务 + 进清单；到点由任务自己往会话注入一轮，模型用 say_* 把提醒说出来。
 * list/cancel 读写同一份 fish.reminders conversation doc；取消只是打标记，
 * 任务到点看见标记就静默了结（定时中的任务没有可用的 abort 通道）。
 *
 * 时间两种给法：at（本地时间 YYYY-MM-DD HH:MM）或 in_minutes（多少分钟后），
 * 都由模型换算；工具只做机械校验（过去的、超 7 天的、note 超长的全拒）。
 * 依赖不满足（宿主没给 reminderTask）时 factory 返回 undefined，不注册。
 */
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { baseChatKey } from "../../channel/address.ts";
import { personaOf } from "../../qq/voice-route.ts";
import { requireMessage, renderPromptMessage, renderTemplate } from "../../prompt/index.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { ChatsDoc } from "../../store.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import {
  REMIND_CAP,
  REMIND_MAX_AHEAD_MS,
  REMIND_NOTE_MAX,
  RemindersDoc,
  resolveReminderIdentity,
  type ReminderIdentityError,
  type ReminderItem,
} from "./task.ts";

interface RemindArgs {
  action: "add" | "list" | "cancel";
  /** 钟面时间 HH:MM（今天，已过自动顺延明天）；工具内部换算，模型不碰当前时间。 */
  clock_time?: string;
  /** 从现在起 N 分钟后（1–10080）；「现在」由宿主注入，模型不碰当前时间。 */
  offset_minutes?: number;
  note?: string;
  /** 谁让设的（昵称，add 用）：到点提醒里说明出处。 */
  by?: string;
  /** 可选：被提醒的对象（昵称/QQ号），到点在提醒文案里软约束 @ 对应的人。 */
  target?: string;
  /** 可选：发起人 QQ 号；缺省由宿主取本轮触发者的 userId。 */
  by_user_id?: string;
  /** 可选：被提醒对象 QQ 号（须为本群成员，否则拒绝）。 */
  target_user_id?: string;
  repeat?: "daily" | "weekly";
  id?: string;
}

/** 身份解析失败统一回执（messages 在 remind 工具包内，渲染 {{field}}）。 */
function identityErrorText(error: ReminderIdentityError, messages: Record<string, string>): string {
  return renderTemplate(messages[error.key] ?? `${error.key}:{{field}}`, { field: error.field });
}

/** 当前触发轮的触发者 userId（与 say-shared 同源取法：LiveDoc 首个输入 → triggerOf）；没有触发消息时为 undefined。 */
async function triggerSenderIdOf(
  api: { snapshot?: (...args: never[]) => Promise<unknown>; conversationId: unknown },
  deps: ToolPackageDeps,
  context: unknown,
): Promise<string | undefined> {
  if (typeof api.snapshot !== "function") return undefined;
  const live = (await api.snapshot(LiveDoc as never, api.conversationId as never, context as never)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const round = live?.run?.inputs?.[0];
  if (round === undefined) return undefined;
  const userId = deps.triggerOf?.(round)?.userId;
  return userId === undefined ? undefined : String(userId);
}

/** 钟面时间 HH:MM → 今天的 epoch ms；已过（比 now 早超 1 分钟）顺延到明天同一时刻。 */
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

/** 触发时间换算成回执/清单里可读的本地时间串。 */
function formatAt(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 回显 / 落库前的基础清洗：note / by / target 由模型按群聊写入，不是可信文本——剔 bidi / 零宽 / 控制字符、收敛空白。 */
const cleanEcho = (text: string): string => sanitizeExternalText(text);

/** 模块级 per-baseChatKey 串行互斥队列：防止同群跨会话并发 add 穿透 REMIND_CAP。 */
const groupAddLocks = new Map<string, Promise<unknown>>();
async function withGroupLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = groupAddLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  groupAddLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (groupAddLocks.get(key) === run) groupAddLocks.delete(key);
  }
}

interface GroupConvRef {
  convId: number;
  persona?: string;
}

/** 从 ChatsDoc.chats 枚举同群（同 baseChatKey）全部合法会话（保序去重且必含当前 convId）。 */
async function groupConversationsOf(
  api: { snapshot?: (...args: never[]) => Promise<unknown> },
  convId: number,
  deps: ToolPackageDeps,
  context: unknown,
): Promise<GroupConvRef[]> {
  const scope = deps.sessionScopeOf?.(String(convId));
  const currentPersona = scope?.persona?.trim() || undefined;
  const targetBase = scope?.chatKey ? baseChatKey(scope.chatKey) : undefined;
  const out: GroupConvRef[] = [];
  const seen = new Set<number>();

  if (targetBase && typeof api.snapshot === "function") {
    const chats = (await api.snapshot(ChatsDoc as never, context as never)) as
      | { chats?: Record<string, unknown> }
      | undefined;
    for (const [mapKey, rawId] of Object.entries(chats?.chats ?? {})) {
      if (typeof rawId !== "number" || !Number.isFinite(rawId)) continue;
      if (baseChatKey(mapKey) !== targetBase) continue;
      if (seen.has(rawId)) continue;
      seen.add(rawId);
      out.push({ convId: rawId, persona: personaOf(mapKey) });
    }
  }

  if (!seen.has(convId)) {
    out.push({ convId, ...(currentPersona ? { persona: currentPersona } : {}) });
  }
  return out;
}

export function createRemindTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  // 宿主没装 fish.reminder 任务定义就不注册（factory 返回 undefined 的既定约定）
  const task = deps.reminderTask;
  if (!task) return undefined;
  const messages = deps.prompts.messages;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RemindArgs>(manifest),
    execute: async (args, api, context) => {
      const now = (deps.now ?? Date.now)();
      const convId = api.conversationId as number;

      if (args.action === "add") {
        // 回执原样回显 note：先清洗再校验长度（remind 在 skipsSeenLinkHarvest 名单内，回显里的 URL 不进白名单，这里是不依赖装配层的第二道）
        const note = cleanEcho(args.note ?? "");
        if (note.length === 0 || note.length > REMIND_NOTE_MAX) {
          throw new Error(messages["remind_note_bad"] ?? "remind_note_bad");
        }
        const identity = resolveReminderIdentity(
          {
            by: args.by,
            byUserId: args.by_user_id,
            target: args.target,
            targetUserId: args.target_user_id,
            senderId: await triggerSenderIdOf(api as never, deps, context),
            members: await deps.membersOf?.(String(convId)),
          },
          { clean: cleanEcho },
        );
        if (identity.error) throw new Error(identityErrorText(identity.error, messages));
        const { by, target, byUserId, targetUserId } = identity;
        const repeat: "none" | "daily" | "weekly" = args.repeat ?? "none";
        // 时间语义只有两种，当前时间由宿主注入（deps.now），模型侧不存在「传当前时间」的入口：
        //   clock_time  钟面 HH:MM（今天，已过顺延明天）——「固定什么时候提醒」
        //   offset_minutes  从现在起 N 分钟——「当前时间 + offset」
        let at: number | undefined;
        if (args.clock_time !== undefined) at = clockAt(args.clock_time, now);
        else if (args.offset_minutes !== undefined) {
          const mins = Number(args.offset_minutes);
          if (Number.isFinite(mins) && mins > 0) at = now + Math.round(mins * 60_000);
        }
        if (at === undefined) throw new Error(messages["remind_time_bad"] ?? "remind_time_bad");
        if (at <= now + 30_000) throw new Error(messages["remind_time_past"] ?? "remind_time_past");
        if (at - now > REMIND_MAX_AHEAD_MS) throw new Error(messages["remind_time_far"] ?? "remind_time_far");

        const scope = deps.sessionScopeOf?.(String(convId));
        const persona = scope?.persona?.trim() || undefined;
        const lockKey = scope?.chatKey ? baseChatKey(scope.chatKey) : String(convId);

        // 同群串行互斥 + 跨同群会话聚合上限校验 + 建任务 + 进清单：防并发穿透 REMIND_CAP
        const id = await withGroupLock(lockKey, async () => {
          const members = await groupConversationsOf(api as never, convId, deps, context);
          return api.commit(async (tx) => {
            let live = 0;
            let targetDoc: { items: ReminderItem[] } | undefined;
            for (const member of members) {
              const d = await tx.doc(RemindersDoc, member.convId);
              if (member.convId === convId) targetDoc = d;
              live += (d?.items ?? []).filter((i) => i.canceledAt === undefined).length;
            }
            if (!targetDoc) targetDoc = await tx.doc(RemindersDoc, convId);
            if (live >= REMIND_CAP) {
              throw new Error(renderTemplate(messages["remind_cap"] ?? "remind_cap", { cap: String(REMIND_CAP) }));
            }
            const taskId = await tx.createTask(
              task,
              {
                note,
                at,
                repeat,
                by,
                ...(target.length > 0 ? { target } : {}),
                ...(byUserId ? { byUserId } : {}),
                ...(targetUserId ? { targetUserId } : {}),
                ...(persona ? { persona } : {}),
              },
              { ownership: { kind: "conversation" }, conversationId: convId, background: true },
            );
            targetDoc.items.push({
              id: String(taskId),
              at,
              note,
              repeat,
              by,
              ...(target.length > 0 ? { target } : {}),
              ...(byUserId ? { byUserId } : {}),
              ...(targetUserId ? { targetUserId } : {}),
              ...(persona ? { persona } : {}),
              createdAt: now,
            });
            return String(taskId);
          }, context);
        });
        return {
          output: [{
            type: "text",
            text: renderTemplate(messages["remind_added"] ?? "remind_added", { id, time: formatAt(at), note }),
          }],
        };
      }

      if (args.action === "list") {
        const members = await groupConversationsOf(api as never, convId, deps, context);
        const aggregated: Array<{ item: ReminderItem; ownerPersona?: string }> = [];
        for (const member of members) {
          const doc = await api.snapshot(RemindersDoc, member.convId, context);
          for (const item of doc?.items ?? []) {
            if (item.canceledAt === undefined) {
              aggregated.push({ item, ownerPersona: member.persona });
            }
          }
        }
        aggregated.sort((x, y) => x.item.at - y.item.at);
        if (aggregated.length === 0) {
          return { output: [{ type: "text", text: messages["remind_list_empty"] ?? "remind_list_empty" }] };
        }
        const lines = aggregated.map(({ item: i, ownerPersona }) => {
          const when = i.repeat === "none"
            ? formatAt(i.at)
            : `${i.repeat === "daily" ? requireMessage(messages, "remind_repeat_daily") : requireMessage(messages, "remind_repeat_weekly")}${formatAt(i.at).slice(10)}`;
          const left = i.repeat === "none"
? renderPromptMessage(messages, "remind_list_minutes_left", { minutes: String(Math.max(1, Math.round((i.at - now) / 60_000))) })
            : "";
          // 存量条目也过一遍清洗（旧库里的 note 可能早于入口清洗）
          const noteText = i.target ? renderPromptMessage(messages, "remind_list_with_target", { note: cleanEcho(i.note), target: cleanEcho(i.target) }) : cleanEcho(i.note);
          const itemPersona = (i.persona ?? "").trim() || (ownerPersona ?? "").trim();
          const personaSuffix = itemPersona
            ? renderPromptMessage(messages, "remind_list_persona", {
                persona: cleanEcho(itemPersona),
              })
            : "";
          return (
            renderTemplate(messages["remind_list_item"] ?? "remind_list_item", {
              id: i.id,
              when,
              note: noteText,
              left,
            }) + personaSuffix
          );
        });
        return {
          output: [{ type: "text", text: (messages["remind_list_header"] ?? "remind_list_header") + "\n" + lines.join("\n") }],
        };
      }

      if (args.action !== "cancel") {
        throw new Error(messages["remind_bad_action"] ?? "remind_bad_action");
      }

      // cancel：跨同群会话定位未取消条目并打取消标记，任务到点看见标记就静默了结并自清
      const id = (args.id ?? "").trim();
      if (id.length === 0) throw new Error(messages["remind_cancel_missing"] ?? "remind_cancel_missing");
      const members = await groupConversationsOf(api as never, convId, deps, context);
      let ownerConvId: number | undefined;
      for (const member of members) {
        const doc = await api.snapshot(RemindersDoc, member.convId, context);
        if (doc?.items?.some((i) => i.id === id && i.canceledAt === undefined)) {
          ownerConvId = member.convId;
          break;
        }
      }
      if (ownerConvId === undefined) {
        throw new Error(messages["remind_cancel_missing"] ?? "remind_cancel_missing");
      }
      const targetConvId = ownerConvId;
      await api.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, targetConvId);
        const item = doc.items.find((i) => i.id === id && i.canceledAt === undefined);
        if (!item) throw new Error(messages["remind_cancel_missing"] ?? "remind_cancel_missing");
        item.canceledAt = now;
      }, context);
      return {
        output: [{ type: "text", text: renderTemplate(messages["remind_cancel_done"] ?? "remind_cancel_done", { id }) }],
      };
    },
  });
}
