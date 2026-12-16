/**
 * 当轮 inline 图片生命周期管理：
 *  1. 重试去重：model_error 轮内重试在当前页已有已落盘输入时走 `type: "continue"`，
 *     避免把带 base64 图片的 user message 重复写进 transcript；仅在强制换页或 continue
 *     无法接续时回退 `type: "input"`。
 *  2. 图片剥离时机：私聊 / 无 arrivalSeq 的轮 / 纯文本兜底降级当轮结算立刻剥离；群聊带图轮按 Planner 10 条窗口
 *     延迟剥离（`createWindowImageRetention`）——image block 仍落在 Planner 最近读取窗口内时保留，滑出窗口或滞留
 *     超过 3 个 block 才在后续轮的 `finally` 里统一剥离，既避免关联图分落相邻两拍时第 2 拍跨拍失明，又把前缀缓存
 *     失效限制在尾部窗口内。剥离通过 pi-durable 的 `ContextEdit`（`fish.image_strip`）仅替换带图 user entry 为
 *     纯文本 messages，忙态入队后直接返回不阻塞等待，避免并发必答轮死锁。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit, Conversation, EntryId, SettledSubmissionRecord } from "@earendil-works/pi-durable";

export const IMAGE_STRIP_ENTRY_KIND = "fish.image_strip";

export interface StripImagesOptions {
  /** 可选：剥离 image block 时同步改写同条消息的 text block（如多模态降级纯文本兜底时将 [图片提示] 切换为 look 提示）。 */
  replaceText?: (text: string) => string;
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

/**
 * 仅对本轮落盘且仍在活跃上下文中带有 image block 的 entry 写入一次 `fish.image_strip` edit。
 * - 基底取 `view.contributions[i]`，保证幂等（已剥离的不再重复写入）；
 * - 目标已因强制换页退出活跃页或无图时安静返回 0，绝不提交空 `edits: []`；
 * - 忙态下 write 进入 `pi.inbox` 排队（status === "queued"）时立刻返回，不 `wait()` 防死锁；
 * - `status === "unanswered"`（如 stale）返回 0。
 */
export async function stripRoundImages(
  conv: Conversation,
  entryIds: readonly EntryId[],
  context: Context,
  options?: StripImagesOptions,
): Promise<number> {
  const targets = new Set(entryIds);
  if (targets.size === 0) return 0;

  const view = await conv.context(context);
  const edits: ContextEdit[] = [];
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i];
    if (!targets.has(entry.id)) continue;
    const effective = view.contributions[i] ?? [];
    const stripped = stripImagesFromMessages(effective, options);
    if (!stripped.changed) continue;
    edits.push({ target: entry.id, action: "replace", messages: stripped.messages });
  }
  if (edits.length === 0) return 0;

  const sub = await conv.submit(
    {
      type: "write",
      entry: { kind: IMAGE_STRIP_ENTRY_KIND, edits },
    },
    context,
  );
  const rec = await sub.status(context);
  if (rec.status === "unanswered") return 0;
  return edits.length;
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

/**
 * Planner 读取的最近群友消息条数：带图 entry 覆盖的最大 arrivalSeq 滑出 recent 末尾这么多条的下界才剥离。
 * 与 `src/engage-policy/planner-agent.ts` 的 `PLANNER_RECENT_CONTEXT_MAX` 同值（`test/round-image-strip.test.ts` 守卫不得漂移）。
 */
export const PLANNER_RECENT_WINDOW = 10;

/** 一轮落盘的带图 entry：entry 列表、本轮覆盖的最大 arrivalSeq、image block 数。 */
export interface RetainedImageEntry {
  readonly entryIds: readonly EntryId[];
  readonly maxArrivalSeq: number;
  readonly blockCount: number;
}

export interface WindowImageRetention {
  /** 登记一轮落盘的带图 entry（严格去重：已在队列中的 entryId 不重复入队，全是旧 id 的记录整条跳过、不占预算）。 */
  record(convKey: string, entryIds: readonly EntryId[], maxArrivalSeq: number, blockCount: number): void;
  /**
   * 先弹出所有滑出窗口（`maxArrivalSeq < windowFloorSeq`）的项，再从队首弹出最旧轮直到总 blockCount ≤ maxRetainedBlocks
   * （于是单轮本身超限的合集多图会连同旧滞留一起全部弹出）；返回待剥离 entryId（按入队顺序）。windowFloorSeq 未知时不按窗口剥离。
   */
  popExpired(convKey: string, windowFloorSeq: number | undefined, maxRetainedBlocks?: number): EntryId[];
  /** 返回并清空该会话全部滞留 entry（私聊 / 无序号 / 纯文本兜底：立刻剥离）。 */
  drainAll(convKey: string): EntryId[];
  /** 换页成功后清空：entry 已离开活跃页，无需也无法再剥离。 */
  clear(convKey: string): void;
}

/** 纯内存的按会话图片滞留队列（不落盘、随进程生命周期）。 */
export function createWindowImageRetention(): WindowImageRetention {
  const queues = new Map<string, RetainedImageEntry[]>();

  return {
    record(convKey, entryIds, maxArrivalSeq, blockCount) {
      const queue = queues.get(convKey) ?? [];
      const known = new Set<EntryId>(queue.flatMap((item) => item.entryIds));
      const fresh: EntryId[] = [];
      for (const entryId of entryIds) {
        if (known.has(entryId)) continue;
        known.add(entryId);
        fresh.push(entryId);
      }
      if (fresh.length === 0) return;
      queue.push({ entryIds: fresh, maxArrivalSeq, blockCount });
      queues.set(convKey, queue);
    },

    popExpired(convKey, windowFloorSeq, maxRetainedBlocks = 3) {
      const queue = queues.get(convKey);
      if (queue === undefined || queue.length === 0) return [];
      const popped: EntryId[] = [];
      const kept: RetainedImageEntry[] = [];
      let total = 0;
      for (const item of queue) {
        if (windowFloorSeq !== undefined && item.maxArrivalSeq < windowFloorSeq) {
          popped.push(...item.entryIds);
          continue;
        }
        kept.push(item);
        total += item.blockCount;
      }
      while (kept.length > 0 && total > maxRetainedBlocks) {
        const oldest = kept.shift()!;
        popped.push(...oldest.entryIds);
        total -= oldest.blockCount;
      }
      if (kept.length === 0) queues.delete(convKey);
      else queues.set(convKey, kept);
      return popped;
    },

    drainAll(convKey) {
      const queue = queues.get(convKey);
      queues.delete(convKey);
      return queue === undefined ? [] : queue.flatMap((item) => [...item.entryIds]);
    },

    clear(convKey) {
      queues.delete(convKey);
    },
  };
}
