/**
 * fish.reminder —— 提醒/定时任务（durable task，工具包 remind 的执行底座）。
 *
 * 不自研调度器：定时能力全部来自 pi-durable 内建的 durable task 系统——
 * `sleepUntil()` 把任务睡到时钟到点（崩溃/重启后由 Harness 恢复唤醒），到点
 * 在 `due` 相位往本会话 submit 一条注入输入（entry kind 复用 fish.engage_tick
 * 口径：计数入换页阈值、不进摘要与抽取），模型据此用 say_* 把提醒说出来。
 *
 * 清单与取消标记在 `fish.reminders` conversation doc：工具 add/cancel/list 都
 * 读写它，任务到点先查取消标记（取消即时生效于用户视角——不再开口，任务在
 * 到点时静默落终态）。一次性任务触发后从清单移除；周期任务（daily/weekly）
 * 一直留在清单里，算好下一次到点继续睡。
 */
import { defineDoc, defineTask, type Task } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { MEMORY_ENGAGE_KIND } from "../../compact.ts";
import type { JsonObject } from "@earendil-works/chord";

/** 清单条目：一条活着的提醒（canceledAt 置位 = 已取消，等任务到点自清）。 */
export interface ReminderItem {
  /** fish.reminder 任务的 id（字符串化）。 */
  id: string;
  /** 首次触发时间（epoch ms）。 */
  at: number;
  /** 要做的事（add 时的 note，≤120 字）。 */
  note: string;
  /** none=一次；daily=每天同一时刻；weekly=每周同一时刻。 */
  repeat: "none" | "daily" | "weekly";
  /** 谁让设的（展示用昵称；主人私聊里就是主人）。 */
  by: string;
  /** 可选：有明确人物指向时的被提醒对象（昵称/QQ号），到点在提醒文案中软约束 @ 对应的人。 */
  target?: string;
  /** 可选：发起人真实 userId / QQ 号（宿主自动捕获，到点据此精确 @；存量历史条目无此字段）。 */
  byUserId?: string;
  /** 可选：被提醒对象真实 userId / QQ 号（经群成员校验；存量历史条目无此字段）。 */
  targetUserId?: string;
  /** 可选：设定该提醒时所在的人格名（兼容存量无此字段的历史条目）。 */
  persona?: string;
  /** 创建时间（epoch ms）。 */
  createdAt: number;
  /** 取消时间（epoch ms）；没有 = 还活着。 */
  canceledAt?: number;
}

export interface RemindersState {
  items: ReminderItem[];
}

/** 每会话一份的提醒清单（latest conversation doc；与 fish.outbox 同款语义）。 */
export const RemindersDoc = defineDoc<RemindersState>({
  kind: "fish.reminders",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

/** 每个会话同时存活的提醒上限（防刷屏：到点一条条说，多了就是骚扰）。 */
export const REMIND_CAP = 8;
/** 相对定时的上限：7 天内（更远的让用户到时再说）。 */
export const REMIND_MAX_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;
/** note 的长度上限（码点）。 */
export const REMIND_NOTE_MAX = 120;

/** 任务输入：add 时由工具构造，随任务持久化。 */
export interface ReminderInput {
  note: string;
  at: number;
  repeat: "none" | "daily" | "weekly";
  by: string;
  target?: string;
  byUserId?: string;
  targetUserId?: string;
  persona?: string;
}

/** 身份解析用的群成员（与 ToolPackageDeps.membersOf 返回项兼容：nickname 可缺省）。 */
export interface ReminderMember {
  userId: string;
  nickname?: string;
  card?: string;
  displayName?: string;
}

export interface ReminderIdentityInput {
  by?: string;
  byUserId?: string;
  target?: string;
  targetUserId?: string;
  /** 宿主捕获的本轮触发者 id（主鱼工具 / Worker 入口注入）。 */
  senderId?: string;
  members?: readonly ReminderMember[];
}

/** 解析失败：`key` 是 remind 工具 messages 键，`field` 是出错的参数名。 */
export interface ReminderIdentityError {
  key: "remind_id_invalid" | "remind_member_invalid";
  field: "by_user_id" | "target_user_id";
}

export interface ReminderIdentityResult {
  /** 解析失败原因（undefined = 成功）。 */
  error?: ReminderIdentityError;
  by: string;
  target: string;
  byUserId?: string;
  targetUserId?: string;
}

/** QQ 号长度区间：文本兜底提取只认这个区间的纯数字。 */
const QQ_ID_RE = /^\d{5,16}$/;
const QQ_IN_TEXT_RE = /[（(]\s*(\d{5,16})\s*[)）]/;

/** 显式传入的 id 规范化：trim 后非空、无空白、≤64、不能是 all；不合法返回 undefined。 */
export function normalizeReminderUserId(raw: string | number | undefined): string | undefined {
  const id = String(raw ?? "").trim();
  if (id.length === 0 || id.length > 64 || /\s/.test(id) || id === "all") return undefined;
  return id;
}

/** 从展示文本兜底提取 QQ 号：「昵称（123456）」/「昵称(123456)」括号内纯数字，或整段就是纯数字。 */
export function extractReminderUserId(text: string): string | undefined {
  const t = text.trim();
  if (QQ_ID_RE.test(t)) return t;
  const m = QQ_IN_TEXT_RE.exec(t);
  return m?.[1];
}

function memberDisplay(m: ReminderMember | undefined): string {
  if (!m) return "";
  for (const name of [m.card, m.displayName, m.nickname]) {
    const n = (name ?? "").trim();
    if (n.length > 0) return n;
  }
  return "";
}

/**
 * add 时解析发起人 / 被提醒对象的真实 userId（主鱼工具与 Worker 内核共用，零第二份实现）。
 * - 显式 id：不合法 → remind_id_invalid；有群成员名单且不在群内 → remind_member_invalid（fail-closed）。
 * - byUserId：显式 > 宿主 senderId > `by` 文本括号提取（后两者须在群内才采纳）。
 * - targetUserId：显式 > `target` 文本括号/纯数字（须在群内）> 群成员名单精确重名（仅唯一命中才采纳，绝不猜）。
 * - 拿到 id 而展示名为空时用成员展示名（card/displayName/nickname）补全。
 */
export function resolveReminderIdentity(input: ReminderIdentityInput, options?: { clean?: (text: string) => string }): ReminderIdentityResult {
  const clean = options?.clean ?? ((t: string) => t);
  const members = input.members ?? [];
  const roster = members.length > 0 ? members : undefined;
  const findMember = (id: string) => roster?.find((m) => m.userId === id);
  const inRoster = (id: string) => roster === undefined || findMember(id) !== undefined;

  let by = clean(input.by ?? "").slice(0, 24).trim();
  let target = clean(input.target ?? "").slice(0, 48).trim();
  let byUserId: string | undefined;
  let targetUserId: string | undefined;

  // —— 发起人 ——
  if (input.byUserId !== undefined && input.byUserId.trim() !== "") {
    const id = normalizeReminderUserId(input.byUserId);
    if (!id) return { by: "", target: "", error: { key: "remind_id_invalid", field: "by_user_id" } };
    if (!inRoster(id)) return { by: "", target: "", error: { key: "remind_member_invalid", field: "by_user_id" } };
    byUserId = id;
  } else {
    const sender = normalizeReminderUserId(input.senderId);
    if (sender && inRoster(sender)) byUserId = sender;
    if (!byUserId && by) {
      const id = extractReminderUserId(by);
      if (id && inRoster(id)) byUserId = id;
    }
  }
  if (byUserId && by.length === 0) by = memberDisplay(findMember(byUserId)).slice(0, 24);

  // —— 被提醒对象 ——
  if (input.targetUserId !== undefined && input.targetUserId.trim() !== "") {
    const id = normalizeReminderUserId(input.targetUserId);
    if (!id) return { by: "", target: "", error: { key: "remind_id_invalid", field: "target_user_id" } };
    if (!inRoster(id)) return { by: "", target: "", error: { key: "remind_member_invalid", field: "target_user_id" } };
    targetUserId = id;
  } else if (target) {
    const id = extractReminderUserId(target);
    if (id && inRoster(id)) targetUserId = id;
    else if (roster) {
      const hits = roster.filter((m) => [m.card, m.nickname, m.displayName].some((n) => n?.trim() === target));
      if (hits.length === 1) targetUserId = hits[0]!.userId;
    }
  }
  if (targetUserId && target.length === 0) target = memberDisplay(findMember(targetUserId)).slice(0, 48);

  return {
    by,
    target,
    ...(byUserId ? { byUserId } : {}),
    ...(targetUserId ? { targetUserId } : {}),
  };
}

/** 相位：wait=睡到 at；due=触发（周期任务触发后再睡回 due）。 */
export type ReminderCheckpoint = { phase: "wait" } | { phase: "due" };

/** 终态回执。 */
export interface ReminderResult extends JsonObject {
  /** 最后一次触发的时间（epoch ms）；被取消的任务没有。 */
  firedAt?: number;
  /** 取消时间（epoch ms）；正常触发的任务没有。 */
  canceledAt?: number;
}

/** 跨人格到点投递目标：解析原提醒所在群当前活跃会话与来源/活跃人格名。 */
export interface ReminderTargetResolution {
  conversation: {
    submit: (
      input: { type: "input"; content: string; entry: { kind: string } },
      context: unknown,
    ) => Promise<{ wait: (context: unknown) => Promise<{ status: string }> }>;
  };
  originPersona?: string;
  activePersona?: string;
}

/** 任务运行需要的宿主回调（runtime 注入，全部懒取）。 */
export interface ReminderHost {
  /** 到点注入轮的文案模板（prompt/messages.md 的 reminder_due）。 */
  messages: () => Record<string, string>;
  /** 轮收束后冲一次 outbox（直接提交的轮不走 submitRound，宿主不会顺手 flush）。 */
  drain: () => Promise<void>;
  /** 日志。 */
  log: (message: string) => void;
  /** 可选：到点时解析当前群活跃人格会话；缺省或返回 undefined 时回退原会话。 */
  resolveTarget?: (originConversationId: number) => Promise<ReminderTargetResolution | undefined>;
}

/** 周期任务的下一次到点：从原始 at 按周期推进到 now 之后（不按时钟漂移）。 */
export function nextDueAt(at: number, repeat: "daily" | "weekly", now: number): number {
  const period = repeat === "daily" ? 86_400_000 : 7 * 86_400_000;
  let next = at;
  while (next <= now) next += period;
  return next;
}

/** 到点注入轮的 mention 提示模板缺省值（正式文案在 prompt/messages.md 的 reminder_due_mention）。 */
const DEFAULT_MENTION_HINT = '（请用 mentions: ["{{userId}}"] @ 对方）';

/**
 * 渲染定时任务到点注入轮的文案：有 target 附带 @ 软约束，跨人格接手时走 reminder_due_cross*。
 * @ 指令只在能明确拿到合法 QQ 号时输出（定向提醒只认 targetUserId，绝不回退到发起人；拿不到就不要求 @）。
 */
export function renderReminderDue(
  messages: Record<string, string>,
  input: Pick<ReminderInput, "note" | "by" | "byUserId" | "target" | "targetUserId" | "persona">,
  options?: { activePersona?: string; originPersona?: string },
): string {
  const by = input.by.length > 0 ? input.by : "大家";
  const targetText = (input.target ?? "").trim();
  // 定向提醒：只认被提醒对象的号；普通提醒：只认发起人的号。两边都不互相回退。
  const targeted = targetText.length > 0 || (input.targetUserId ?? "").trim().length > 0;
  const candidate = targeted
    ? input.targetUserId ?? extractReminderUserId(targetText)
    : input.byUserId ?? extractReminderUserId(by);
  const mentionUserId = candidate !== undefined ? normalizeReminderUserId(candidate) : undefined;
  const mentionHint = mentionUserId
    ? renderTemplate(messages["reminder_due_mention"] ?? DEFAULT_MENTION_HINT, { userId: mentionUserId })
    : "";
  const withId = (text: string) =>
    mentionUserId && !text.includes(mentionUserId) ? `${text}(${mentionUserId})` : text;
  const byDisplay = targeted ? by : withId(by);
  const target = targeted ? (targetText.length > 0 ? withId(targetText) : (mentionUserId ?? "")) : "";
  const originPersona = (input.persona ?? options?.originPersona ?? "").trim();
  const activePersona = (options?.activePersona ?? "").trim();
  const crossPersona = originPersona.length > 0 && activePersona.length > 0 && originPersona !== activePersona;
  const vars = { note: input.note, by: byDisplay, target, persona: originPersona, mentionHint };
  const raw = crossPersona
    ? target.length > 0
      ? renderTemplate(
          messages["reminder_due_cross_targeted"] ??
            "[定时任务到点] 发起人：{{by}}\n记录人格：{{persona}}\n提醒对象：{{target}}{{mentionHint}}\n事项：{{note}}",
          vars,
        )
      : renderTemplate(
          messages["reminder_due_cross"] ??
            "[定时任务到点] 发起人：{{by}}{{mentionHint}}\n记录人格：{{persona}}\n事项：{{note}}",
          vars,
        )
    : target.length > 0
      ? renderTemplate(
          messages["reminder_due_targeted"] ?? "[定时任务到点] 发起人：{{by}}\n提醒对象：{{target}}{{mentionHint}}\n事项：{{note}}",
          vars,
        )
      : renderTemplate(messages["reminder_due"] ?? "[定时任务到点] 发起人：{{by}}{{mentionHint}}\n事项：{{note}}", vars);
  return raw.replaceAll("\\n", "\n");
}

/**
 * 造一个 fish.reminder 任务定义。宿主（runtime）经 FishOptions.reminderTask 注入，
 * 同一个对象既进 registry（Harness 才能跑它），又进 remind 工具的 deps（add 用）。
 */
export function makeReminderTask(host: ReminderHost): Task<ReminderInput, ReminderCheckpoint, ReminderResult, object> {
  return defineTask<ReminderInput, ReminderCheckpoint, ReminderResult, object>({
    name: "fish.reminder",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, context) => {
        // 睡到 at；醒了从 due 相位继续（周期任务后续直接睡回 due）
        await runtime.sleepUntil(task.input.at, { phase: "due" }, context);
      },
      due: async (task, runtime, context) => {
        const input = task.input;
        const selfId = String(runtime.taskId);

        // 先查取消标记：取消的任务静默落终态并清出清单
        const doc = await runtime.snapshot(RemindersDoc, runtime.conversationId, context);
        const item = doc?.items?.find((i) => i.id === selfId);
        if (item?.canceledAt !== undefined) {
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RemindersDoc, runtime.conversationId);
            d.items = d.items.filter((i) => i.id !== selfId);
            return {
              status: "terminal",
              outcome: { status: "aborted", reason: "canceled", result: { canceledAt: item.canceledAt } },
            };
          }, context);
          return;
        }

        // 到点动态解析当前群活跃人格会话；缺省或返回 undefined 时平稳回退原会话
        const resolved = await host.resolveTarget?.(runtime.conversationId);
        // 到点注入一轮：文案模板来自 prompt/messages.md，缺了用硬兜底（不阻塞触发）
        const content = renderReminderDue(host.messages(), input, {
          activePersona: resolved?.activePersona,
          originPersona: resolved?.originPersona,
        });
        const conv = resolved?.conversation ?? (await runtime.conversation(runtime.conversationId, context));
        if (!conv) {
          host.log(`[鱼缸] reminder ${selfId} no conversation`);
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RemindersDoc, runtime.conversationId);
            d.items = d.items.filter((i) => i.id !== selfId);
            return { status: "terminal", outcome: { status: "failed", error: { message: "conversation_missing" } } };
          }, context);
          return;
        }
        // 直接提交的轮不走 runtime 的 submitRound：不登记 triggerOf（say_* 的
        // mentions/身份闸见无触发者信息即 fail closed，提醒不需要这些）、无正文
        // 兜底（模板里已写明必须开口）、无机械提示。entry kind 用 fish.engage_tick
        // 口径：背景板非对话输入，不进摘要与记忆抽取。
        let settled;
        try {
          const submission = await conv.submit(
            { type: "input", content, entry: { kind: MEMORY_ENGAGE_KIND } },
            context,
          );
          settled = await submission.wait(context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          host.log(`[鱼缸] reminder ${selfId} submit failed: ${message}`);
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RemindersDoc, runtime.conversationId);
            d.items = d.items.filter((i) => i.id !== selfId);
            return { status: "terminal", outcome: { status: "failed", error: { message } } };
          }, context);
          return;
        }
        host.log(`[鱼缸] reminder ${selfId} fired -> ${settled.status}`);
        // 顺带把 outbox 冲出去：宿主不会在这轮结束时顺手 flush
        await host.drain().catch(() => {});

        if (input.repeat === "none") {
          // 一次性：清单出列 + 落终态，同一个 commit
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RemindersDoc, runtime.conversationId);
            d.items = d.items.filter((i) => i.id !== selfId);
            return {
              status: "terminal",
              outcome: { status: "completed", result: { firedAt: runtime.now() } },
            };
          }, context);
          return;
        }
        // 周期：算下一次，继续睡（清单条目保留，repeat 描述仍成立）
        const next = nextDueAt(input.at, input.repeat, runtime.now());
        await runtime.sleepUntil(next, { phase: "due" }, context);
      },
    },
    abort: async (task, runtime, context) => {
      // Harness 关闭等场景的兜底：清单自清 + 落 aborted
      const selfId = String(runtime.taskId);
      await runtime.commit(async (tx) => {
        const d = await tx.doc(RemindersDoc, runtime.conversationId);
        d.items = d.items.filter((i) => i.id !== selfId);
        return { status: "terminal", outcome: { status: "aborted", reason: "abort" } };
      }, context);
    },
  });
}
