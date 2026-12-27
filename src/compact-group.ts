/**
 * 群聊按读取条数直接起新页（零 compact LLM 总结）：
 * 主鱼经 read_stream / grep_stream 累计读进上下文的事件条数（groupStreamHost.readCountInPage）达到
 * `compact.groupReadMessages`（缺省 100，热生效）时，不做剖面摘要，直接空 handoff reset 出洁净新页；
 * 记忆抽提基于 reset 前的只读 view 快照，以非阻塞异步方式独立进行，绝不阻塞新页下一拍。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { extractMemories, type ExtractSaved } from "./memory/extract.ts";
import { renderMemoryTranscriptFromView, type CompactorOptions, type CompactResult, type GroupPagePolicy } from "./compact.ts";

/** 高水位极端防爆熔断：日常完全按 groupReadMessages 触发，绝不被私聊 maxTokens 抢先触发。 */
export const GROUP_PAGE_HIGH_WATER_TOKENS = 200_000;

export type ContextView = Awaited<ReturnType<Conversation["context"]>>;

export interface DirectGroupResetParams {
  readonly conversation: Conversation;
  readonly view: ContextView;
  readonly ctx: Context;
  readonly options: CompactorOptions;
  readonly groupPage: GroupPagePolicy;
  /** 当前会话私聊口径的 token 阈值（limits.maxTokens），仅用于 ×4 高水位熔断。 */
  readonly maxTokens: number;
  readonly tokens: number | undefined;
  readonly force: boolean;
  readonly notifyAfterReset: (options: CompactorOptions, conversationId: ConversationId) => Promise<void>;
  readonly reportExtractErr: (error: unknown) => void;
}

/** 非阻塞异步记忆抽提 + 落库：全链路 try/catch 交 reportExtractErr，绝不产生 unhandledRejection。 */
function startDetachedMemoryExtract(params: DirectGroupResetParams, memoryKey: string): void {
  const { options, conversation, view, reportExtractErr } = params;
  const extractCfg = options.extract;
  const save = options.savePendingMemories;
  if (!extractCfg || !save) return;
  const mt = renderMemoryTranscriptFromView(view);
  if (mt.transcript.trim().length === 0) return;
  void (async (): Promise<void> => {
    const known = options.knownMemory
      ? await options.knownMemory(memoryKey, conversation.id, mt.subjects.map((e) => e.subject))
      : { text: "", subjects: [] };
    const fallbacks = extractCfg.fallbacksOf?.(conversation.id) ?? [];
    const outcome = await extractMemories(
      {
        ...extractCfg,
        model: extractCfg.modelOf?.(conversation.id) ?? extractCfg.model,
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
        ...(extractCfg.circuit ? { circuit: extractCfg.circuit } : {}),
      },
      { transcript: mt.transcript, known: known.text, subjects: [...known.subjects, ...mt.subjects], inboundTexts: mt.inboundTexts },
    );
    if (outcome.status === "parse_failed") throw new Error(`memory_extract_${outcome.status}:${outcome.reason}`);
    await save(memoryKey, outcome, conversation.id);
  })().catch((error: unknown) => {
    try {
      reportExtractErr(error);
    } catch {
      /* 记录失败不能影响已完成的新页 */
    }
  });
}

/**
 * 群聊分支换页判定与执行。返回值与 createCompactor.maybeCompact 的 CompactResult 同构，
 * `directReset: true` 标记零摘要直接起新页。
 */
export async function directGroupReset(params: DirectGroupResetParams): Promise<CompactResult> {
  const { conversation, view, ctx, options, groupPage, maxTokens, tokens, force, notifyAfterReset, reportExtractErr } = params;
  const measured = { readCount: groupPage.readCount, ...(tokens !== undefined ? { tokens } : {}) };
  const highWater = Math.max(maxTokens * 4, GROUP_PAGE_HIGH_WATER_TOKENS);
  const triggered = force || groupPage.readCount >= groupPage.maxReadMessages || (tokens !== undefined && tokens >= highWater);
  if (!triggered) return { compacted: false, reason: "below_threshold", ...measured };

  const memoryKey = options.memoryKeyOf?.(conversation.id);
  let mt: ReturnType<typeof renderMemoryTranscriptFromView>;
  try {
    mt = renderMemoryTranscriptFromView(view);
    await conversation.reset(undefined, ctx);
  } catch (error) {
    options.onError?.(error);
    return { compacted: false, reason: "failed", ...measured, entries: view.entries.length };
  }
  groupPage.onReset?.();
  await notifyAfterReset(params.options, conversation.id);
  if (memoryKey) startDetachedMemoryExtract(params, memoryKey);
  return { compacted: true, directReset: true, ...measured, entries: view.entries.length, chars: mt.transcript.length };
}
