/**
 * 当轮 inline 图片生命周期管理：
 *  1. 重试去重：model_error 轮内重试在当前页已有已落盘输入时走 `type: "continue"`，
 *     避免把带 base64 图片的 user message 重复写进 transcript；仅在强制换页或 continue
 *     无法接续时回退 `type: "input"`。
 *  2. 图片剥离时机：每轮轮末（`finally` 释放在途登记前）立即剥离本轮落盘的 image block（群聊 / 私聊统一），护前缀缓存；
 *     剥离通过 pi-durable 的 `ContextEdit`（`fish.image_strip`）仅替换带图 user entry 为纯文本 messages，忙态入队后直接
 *     返回不阻塞等待，避免并发必答轮死锁。失败 / 未确认由轮引擎的兜底集合跟踪，下轮幂等重试（见 `src/app/rounds.ts`）。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit, Conversation, EntryId, SettledSubmissionRecord } from "@earendil-works/pi-durable";

export const IMAGE_STRIP_ENTRY_KIND = "fish.image_strip";

/** pi.tool-result 按 toolCallId 定位：look 直返图块的 tool-result 没有宿主提前登记的 entry id，只能按调用 id 找。 */
function matchesToolResult(entry: { id: EntryId; kind?: string }, messages: readonly unknown[], callIds: ReadonlySet<string>): boolean {
  if (callIds.size === 0 || entry.kind !== "pi.tool-result") return false;
  return messages.some((message) => {
    if (message === null || typeof message !== "object") return false;
    const role = (message as { role?: unknown }).role;
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    return role === "toolResult" && typeof toolCallId === "string" && callIds.has(toolCallId);
  });
}

export interface StripImagesOptions {
  /** 可选：剥离 image block 时同步改写同条消息的 text block（如多模态降级纯文本兜底时将 [图片提示] 切换为 look 提示）。 */
  replaceText?: (text: string) => string;
  /** 可选：look 直返图块的 toolCallId——这些图块落在 pi.tool-result 里、没有 entry id 可提前跟踪，按调用 id 定位一并剥离（文字标签保留）。 */
  toolCallIds?: readonly string[];
  /** 可选：本次真正写入替换 edit 的 entry 回报（含按 toolCallId 定位到的），调用方据此结算自己的兜底集合。 */
  onMatchedEntries?: (entryIds: readonly EntryId[]) => void;
}

/**
 * 从一组 Message 中剥离所有 `type === "image"` 的内容块。
 * 始终新建 Message 对象（绝不原地修改 pi-durable 深冻结的 view.contributions）。
 */
export function stripImagesFromMessages(
  messages: readonly Message[],
  options?: StripImagesOptions,
): { changed: boolean; messages: Message[] } {
  let changed = false;
  const next = messages.map((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return message;
    const hasImage = content.some((block) => (block as { type?: unknown } | null)?.type === "image");
    if (!hasImage) return message;
    changed = true;
    const kept = content
      .filter((block) => (block as { type?: unknown } | null)?.type !== "image")
      .map((block) => {
        if (options?.replaceText && (block as { type?: unknown; text?: unknown } | null)?.type === "text") {
          const text = (block as { text?: unknown }).text;
          if (typeof text === "string") {
            return { ...(block as Record<string, unknown>), text: options.replaceText(text) };
          }
        }
        return block;
      });
    const safeContent = kept.length > 0 ? kept : [{ type: "text" as const, text: "" }];
    return { ...message, content: safeContent } as Message;
  });
  return { changed, messages: next };
}

/** 剥离结果三态：`ok`（write 已结算 done / queued，可确认移除跟踪）、`noop`（目标已无图或已离开活跃页，可安全确认移除）、`unanswered`（不可确认移除）。 */
export type StripImagesStatus = "ok" | "noop" | "unanswered";

export interface StripImagesOutcome {
  readonly status: StripImagesStatus;
  /** 本次 write 替换的带图 entry 数（noop / unanswered 恒为 0）。 */
  readonly stripped: number;
}

/**
 * 仅对仍在活跃上下文中带有 image block 的目标 entry 写入一次 `fish.image_strip` edit，并返回明确状态（两阶段剥离的第一阶段）：
 * - 基底取 `view.contributions[i]`，保证幂等（已剥离的不再重复写入）；`conv.context` / `conv.submit` / `sub.status` 抛错原样上抛，由调用方保留跟踪；
 * - 目标已因强制换页退出活跃页或无图 → `"noop"`（绝不提交空 `edits: []`），跟踪可安全移除；
 * - 忙态下 write 进入 `pi.inbox` 排队（status === "queued"）时立刻返回不 `wait()` 防死锁，视为 `"ok"`；
 * - `status === "unanswered"`（如 stale）→ `"unanswered"`，调用方不得移除跟踪（下一轮幂等重试）。
 */
export async function stripRoundImagesWithStatus(
  conv: Conversation,
  entryIds: readonly EntryId[],
  context: Context,
  options?: StripImagesOptions,
): Promise<StripImagesOutcome> {
  const targets = new Set(entryIds);
  const callIds = new Set(options?.toolCallIds ?? []);
  if (targets.size === 0 && callIds.size === 0) return { status: "noop", stripped: 0 };

  const view = await conv.context(context);
  const edits: ContextEdit[] = [];
  const matched: EntryId[] = [];
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i];
    if (!targets.has(entry.id) && !matchesToolResult(entry, view.contributions[i] ?? [], callIds)) continue;
    const effective = view.contributions[i] ?? [];
    const stripped = stripImagesFromMessages(effective, options);
    if (!stripped.changed) continue;
    edits.push({ target: entry.id, action: "replace", messages: stripped.messages });
    matched.push(entry.id);
  }
  if (edits.length === 0) return { status: "noop", stripped: 0 };
  options?.onMatchedEntries?.(matched);

  const sub = await conv.submit(
    {
      type: "write",
      entry: { kind: IMAGE_STRIP_ENTRY_KIND, edits },
    },
    context,
  );
  const rec = await sub.status(context);
  if (rec.status === "unanswered") return { status: "unanswered", stripped: 0 };
  return { status: "ok", stripped: edits.length };
}

/** 兼容包装：只关心替换了多少个 entry（unanswered 视为 0）；需要区分「未确认」的调用方一律用 `stripRoundImagesWithStatus`。 */
export function stripRoundImages(
  conv: Conversation,
  entryIds: readonly EntryId[],
  context: Context,
  options?: StripImagesOptions,
): Promise<number> {
  return stripRoundImagesWithStatus(conv, entryIds, context, options).then((outcome) => outcome.stripped);
}

/** 轮内重试提交模式：当前活跃页已有本轮落盘输入时优先复用（continue），否则重新 input。 */
export function retrySubmissionMode(hasPlacedEntryOnCurrentPage: boolean): "continue" | "input" {
  return hasPlacedEntryOnCurrentPage ? "continue" : "input";
}

/**
 * 核实本轮先前落盘的 user entry 是否仍在当前活跃页中（防范外部 `/压缩` 或并发轮换页
 * 把旧 entry 切出活跃页后，`continue` 误把新页的 `pi.reset` handoff 当成用户消息作答）。
 * 读取异常时保守返回 false（回退 `input`）。
 */
export async function canContinueOnEntry(
  conv: Conversation,
  entryId: EntryId | undefined,
  context: Context,
): Promise<boolean> {
  if (entryId === undefined) return false;
  try {
    const view = await conv.context(context);
    return view.entries.some((entry) => entry.id === entryId);
  } catch {
    return false;
  }
}

/** `continue` 结算返回 `nothing_to_answer` 时需回退到 `input` 重新提交。 */
export function shouldFallbackContinueToInput(result: SettledSubmissionRecord): boolean {
  return result.status === "unanswered" && (result as { reason?: string }).reason === "nothing_to_answer";
}
