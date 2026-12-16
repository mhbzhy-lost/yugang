/**
 * Context-Fork 表情包入库子代理（Spec §2.2 / §3.2，Plan Wave 4 Task 11）：宿主预处理 → Fork 轮纯推理输出严格打标 JSON
 * → 宿主校验（失败同前缀自纠 1 次）→ 宿主确定性循环 `addMeme` 入库。
 *
 * 范式（Review Focus #3「完整前缀零打穿 + 尾部剥离 + 图片分批 + 越权拦截」）：
 *  1. 预处理：按 `jobId` 登记清单（`registerMemeImportJob`，宿主校验模型输出的 ref 必须落在清单内）；refs 按
 *     `MAX_INLINE_IMAGES_PER_FORK_BATCH = 8` 分批；inline 直读会话把每批图压成 image block 附在任务 user 消息里，
 *     fallback 会话（vision≠main）改走 `vision` 生成客观图注拼进任务文本——两种模式都不把图留在主鱼 transcript；
 *  2. Fork 轮：`runForkSubagent` 直调 `deps.models.streamSimple`，严格以 `[...trimmedMessages, taskUserMessage]` 为请求，
 *     不传 `systemPrompt` / `tools`（前缀与主鱼上一轮请求逐字节一致，蹭 Prompt Cache）；`allowedTools: []`——模型若调主鱼
 *     工具（say_words 等），执行层机械返回 `fork_tool_blocked`，绝不触达宿主；`summary` 是模型原始文本；
 *  3. 校验：JSON 形状 + ref 在本批清单内 + caption 1–60 字 + tags 1–8 个且至少一个一级情绪词（`prompt/meme-tags.md`）；
 *     不通过则把上一次输出与逐条错误拼进任务尾部，**同前缀**再跑 1 次；仍不通过的条目按失败计，不入库；
 *  4. 入库：逐条 `addMeme`（库内再做一次来源校验与 md5 去重），汇总 added / duplicate / failed；
 *  5. 回注：`outcome.summary` 是宿主渲染的入库汇总（不是模型原文），交协调器在会话空闲时回注主鱼开新轮；
 *     `verifiedUrls` / `mediaPaths` 恒空（Fork 不核验任何链接）。全程零 `var/fish.db` 写入。
 *
 * 说明文字与 Fork 模板唯一来自 `agents/meme-ingest/fork.md`（经 `loadAgentForkTemplate` 读取）与合并后的 messages 视图。
 */
import { readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { renderTemplate } from "../../prompt/index.ts";
import { describeImage } from "../../media/describe.ts";
import { extractGifFramesAsync } from "../../media/gif-frames.ts";
import { addMeme, checkMemeSource, dedupeMemeTags } from "../../media/meme-store.ts";
import { inlineImageOfAsync, shrinkForModelAsync } from "../../media/shrink-image.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { planInlineImages, type RoundImageBlock } from "../../qq/round-images.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import { MEME_IMPORT_MAX, clearMemeImportJob, registerMemeImportJob, scanMemeInbox } from "../../tools/meme_import/shared.ts";
import { runForkSubagent } from "../runner.ts";
import { isLookDisabled } from "../../tools/look/tool.ts";
import type { ForkContextSnapshot, SubagentModels, SubagentOutcome, SubagentStatus, SubagentUsageEntry } from "../types.ts";

/** 异步任务 kind（AsyncJobCoordinator 按 (chatKey, kind) 单飞：一群同时最多一个入库任务）。 */
export const MEME_INGEST_SUBAGENT_KIND = "meme_ingest";
/** 单批 inline 图硬上限（Spec §3.2）：超出的自动分到下一批（每批各自一个 Fork 请求，前缀完全相同）。 */
export const MAX_INLINE_IMAGES_PER_FORK_BATCH = 8;
/** 一次入库任务的 ref 总上限（与 meme_import 单轮清单上限一致）。 */
export const MEME_INGEST_MAX_REFS = MEME_IMPORT_MAX;
/** Fork 运行器硬超时（每批一次 Fork）：短于派单层的作业硬超时。 */
export const MEME_INGEST_TIMEOUT_MS = 300_000;
/** 跨批次总预算（严格小于协调器 360s 硬超时）：所有批次共享，每批 Fork 超时按剩余预算封顶；耗尽按失败收敛并保留已入库结果。 */
export const MEME_INGEST_TOTAL_TIMEOUT_MS = 300_000;
/** caption 上限（码点），与 meme_add 一致。 */
export const MEME_INGEST_CAPTION_MAX = 60;
/** tags 上限，与 meme_add 一致。 */
export const MEME_INGEST_TAGS_MAX = 8;
/** GIF 抽帧数（打标判断够用、控批量；与 meme_import inline 一致）。 */
const GIF_FRAMES = 2;
const MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** 一条打标结果（模型输出经宿主归一化后的形状）。 */
export interface MemeIngestItem {
  readonly ref: string;
  readonly caption: string;
  readonly tags: readonly string[];
}

export interface MemeIngestFailure {
  readonly ref: string;
  readonly reason: string;
}

/** 一张图在某一批里的呈现：inline 模式给 image block，caption 模式给图注；两者都没有就是看不了。 */
export interface PreparedMemeIngestImage {
  readonly ref: string;
  readonly blocks?: readonly RoundImageBlock[];
  readonly caption?: string;
  readonly error?: string;
}

export type MemeIngestPrepareBatch = (
  refs: readonly string[],
  mode: "inline" | "caption",
  signal: AbortSignal,
) => Promise<readonly PreparedMemeIngestImage[]>;

export interface MemeIngestInput {
  readonly conversationId: string;
  /** 异步任务 id：清单 key 与用量标签。 */
  readonly jobId: string;
  readonly task: string;
  /** 已围栏校验的本地引用（inbound/… 或 meme-inbox/…）；与 fromInbox 二选一。 */
  readonly refs?: readonly string[];
  /** true = 后台确定性扫 <mediaRoot>/meme-inbox/（主人路径），扫描结果登记进 jobId 清单。 */
  readonly fromInbox?: boolean;
  readonly snapshot: ForkContextSnapshot;
  readonly signal: AbortSignal;
  readonly deps: ToolPackageDeps;
  readonly models: SubagentModels;
  /** `agents/meme-ingest/fork.md`（经 loadAgentForkTemplate 读取）。 */
  readonly template: string;
  /** 测试注入：替代默认的取图 / 图注实现。 */
  readonly prepareBatch?: MemeIngestPrepareBatch;
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
  /** 跨批次总预算（缺省 MEME_INGEST_TOTAL_TIMEOUT_MS）：每批 Fork 超时按剩余预算封顶，耗尽按失败收敛并保留已入库结果。 */
  readonly totalTimeoutMs?: number;
}

export interface MemeIngestResult {
  /** `summary` 为宿主渲染的入库汇总；status 为 ok（至少一张入库或全部重复）/ failed（一张都没入成或运行器失败）/ aborted。 */
  readonly outcome: SubagentOutcome;
  readonly added: readonly string[];
  readonly duplicates: readonly string[];
  readonly failed: readonly MemeIngestFailure[];
  /** 实际跑过的 Fork 批数（含自纠前的首批；0 = 预处理就没图）。 */
  readonly batches: number;
}

/** 按 ≤maxInline 张分批（保持传入顺序）。 */
export function planMemeIngestBatches<T>(items: readonly T[], maxInline: number = MAX_INLINE_IMAGES_PER_FORK_BATCH): T[][] {
  const size = Math.max(1, maxInline);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析模型输出的打标 JSON：容忍代码围栏与首尾散话（只取第一个 `{` 到最后一个 `}`），
 * 但形状必须对——顶层对象、items 为数组、每条 ref / caption 为字符串、tags 为字符串数组。
 */
export function parseMemeIngestTagging(text: string): MemeIngestItem[] {
  let body = text.trim();
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(body);
  if (fence) body = fence[1]!.trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("meme_ingest_not_json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch (error) {
    throw new Error(`meme_ingest_bad_json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) throw new Error("meme_ingest_bad_shape");
  const items: MemeIngestItem[] = [];
  for (const raw of parsed.items) {
    if (!isRecord(raw) || typeof raw.ref !== "string" || typeof raw.caption !== "string" || !Array.isArray(raw.tags)) {
      throw new Error("meme_ingest_bad_item");
    }
    const tags: string[] = [];
    for (const tag of raw.tags) {
      if (typeof tag !== "string") throw new Error("meme_ingest_bad_item");
      tags.push(tag);
    }
    items.push({ ref: raw.ref.trim(), caption: raw.caption.trim(), tags });
  }
  return items;
}

/**
 * 宿主机械校验：每条 ref 必须在本批清单内且不重复；caption 1–60 字；tags 去重后 1–8 个且至少一个一级情绪词
 * （词表大小写不敏感；词表为空时不强制）。返回逐条错误（空数组 = 通过）。
 */
export function validateMemeIngestItems(
  items: readonly MemeIngestItem[],
  allowedRefs: ReadonlySet<string>,
  moods: readonly string[],
): string[] {
  const errors: string[] = [];
  if (items.length === 0) return ["items 为空：至少给一张图打标"];
  const lowered = moods.map((m) => m.toLowerCase());
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const tag = `items[${index}]`;
    if (!allowedRefs.has(item.ref)) errors.push(`${tag}.ref 不在本批清单内：${item.ref || "（空）"}`);
    if (seen.has(item.ref)) errors.push(`${tag}.ref 重复：${item.ref}`);
    seen.add(item.ref);
    const caption = item.caption.trim();
    if (!caption || [...caption].length > MEME_INGEST_CAPTION_MAX) errors.push(`${tag}.caption 必须是 1–${MEME_INGEST_CAPTION_MAX} 字`);
    const tags = dedupeMemeTags(item.tags);
    if (tags.length === 0 || tags.length > MEME_INGEST_TAGS_MAX) errors.push(`${tag}.tags 需要 1–${MEME_INGEST_TAGS_MAX} 个`);
    else if (lowered.length > 0 && !tags.some((t) => lowered.includes(t.toLowerCase()))) {
      errors.push(`${tag}.tags 至少一个一级情绪词（${moods.join("、")}）`);
    }
  });
  return errors;
}

export interface MemeIngestTaskVars {
  readonly task: string;
  readonly refs: readonly string[];
  readonly moods: readonly string[];
  /** ref → 客观图注（caption 模式）；inline 模式缺省。 */
  readonly captions?: ReadonlyMap<string, string>;
  /** 本批 / 总批（1-based），写进任务头让模型知道还有下一批。 */
  readonly batch?: { index: number; total: number };
}

/** 渲染 Fork 尾部任务文本（fork.md 模板严格替换，缺变量直接抛错）。 */
export function renderMemeIngestForkTask(template: string, vars: MemeIngestTaskVars): string {
  const lines = vars.refs.map((ref, index) => {
    const caption = vars.captions?.get(ref);
    return caption !== undefined ? `#${index + 1} ${ref}\n   图注：${caption}` : `#${index + 1} ${ref}`;
  });
  const batchNote = vars.batch && vars.batch.total > 1 ? `（本批第 ${vars.batch.index}/${vars.batch.total} 批）` : "";
  return renderTemplate(template, {
    task: `${vars.task.trim()}${batchNote}`,
    refs: lines.join("\n"),
    moods: vars.moods.join("、"),
  });
}

/** 组任务 user 消息：文本在前，inline 图块按编号顺序附后（GIF 多帧连排）。 */
export function buildMemeIngestTaskMessage(text: string, images: readonly PreparedMemeIngestImage[]): UserMessage {
  const blocks: Array<{ type: "text"; text: string } | RoundImageBlock> = [{ type: "text", text }];
  for (const image of images) for (const block of image.blocks ?? []) blocks.push(block);
  return { role: "user", content: blocks, timestamp: Date.now() };
}

/** 文本里出现的路径形反射（防模型把方括号 / 绝对路径原样抄回来）：只认 inbound/ 与 meme-inbox/ 下的单层文件。 */
export function normalizeMemeIngestRef(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").split("\\").join("/").replace(/^\.\//, "");
}

/**
 * 默认取图实现：
 *  - inline：复用主鱼 inline 管线（`planInlineImages`：静态图压缩、GIF 抽 2 帧），每张图按编号顺序切回自己的块；
 *  - caption：独立请求让 vision 模型把图描述成文字（与 look 同款：图不进任何会话，只回文本）；描述失败 / 被审核拦的图报 error。
 */
export async function prepareMemeIngestBatch(
  refs: readonly string[],
  mode: "inline" | "caption",
  signal: AbortSignal,
  context: {
    mediaRoot: string;
    maxBytes: number;
    deps: ToolPackageDeps;
    /** 任务所属会话（visionModelOf / visionFallbacksOf 按会话现解析）。 */
    conversationId?: string;
    /** 看图开关（缺省读宿主 isLookDisabled）：/关看图 后 caption 模式显式失败，零视觉请求。 */
    lookDisabled?: () => boolean;
    describe?: typeof describeImage;
  },
): Promise<PreparedMemeIngestImage[]> {
  if (mode === "inline") {
    const plan = await planInlineImages(refs, context.mediaRoot, true, context.deps.prompts.messages, undefined, undefined, {
      maxImages: refs.length,
      maxGifFrames: GIF_FRAMES,
    });
    const out: PreparedMemeIngestImage[] = [];
    let cursor = 0;
    for (const ref of refs) {
      const numbered = plan.numbers.has(ref);
      const frames = plan.gifFrames.get(ref);
      const count = numbered ? (frames ?? 1) : 0;
      const blocks = plan.blocks.slice(cursor, cursor + count);
      cursor += count;
      out.push(count > 0 ? { ref, blocks } : { ref, error: "看不了（压缩失败）" });
    }
    return out;
  }
  const describe = context.describe ?? describeImage;
  const out: PreparedMemeIngestImage[] = [];
  // /关看图 是主人的止损指令：caption 模式全靠视觉模型出图注，关了就不该再强调视觉模型（否则等于绕过开关）
  const lookOff = (context.lookDisabled ?? isLookDisabled)();
  // 视觉模型与兜底链按会话现解析（models.byGroup）：回调给了就盖过静态全局值，与 look 同口径
  const conversationId = context.conversationId ?? "";
  const visionModel = context.deps.visionModelOf?.(conversationId) ?? context.deps.visionModel;
  const visionFallbackModel = context.deps.visionFallbackModelOf ? context.deps.visionFallbackModelOf(conversationId) : context.deps.visionFallbackModel;
  const visionFallbacks = context.deps.visionFallbacksOf ? context.deps.visionFallbacksOf(conversationId) : context.deps.visionFallbacks;
  for (const ref of refs) {
    if (signal.aborted) {
      out.push({ ref, error: "已取消" });
      continue;
    }
    if (lookOff) {
      out.push({ ref, error: "看不了（已关看图）" });
      continue;
    }
    const full = join(context.mediaRoot, ref);
    const check = checkMemeSource(context.mediaRoot, ref, context.maxBytes);
    if (!check.ok) {
      out.push({ ref, error: `读不了（${check.code}）` });
      continue;
    }
    let data: string;
    let mimeType = MIME[extname(ref).toLowerCase()] ?? "image/jpeg";
    try {
      if (mimeType === "image/gif") {
        const frames = await extractGifFramesAsync(full, 1, { signal });
        if (!frames || frames.frames.length === 0) {
          out.push({ ref, error: "看不了（抽帧失败）" });
          continue;
        }
        data = frames.frames[0]!;
        mimeType = "image/jpeg";
      } else {
        const shrunk = await shrinkForModelAsync({ file: full, signal });
        if (shrunk.ok) {
          data = shrunk.buffer.toString("base64");
          mimeType = shrunk.mimeType;
        } else if (shrunk.reason === "too_large") {
          out.push({ ref, error: "看不了（图太大）" });
          continue;
        } else {
          data = readFileSync(full).toString("base64");
        }
      }
    } catch {
      out.push({ ref, error: "看不了（读取失败）" });
      continue;
    }
    const described = await describe(
      {
        models: context.deps.models,
        prompts: context.deps.prompts,
        ...(visionModel !== undefined ? { visionModel } : {}),
        ...(visionFallbackModel !== undefined ? { visionFallbackModel: visionFallbackModel } : {}),
        ...(visionFallbacks !== undefined ? { visionFallbacks: visionFallbacks } : {}),
        ...(context.deps.modelCircuit ? { circuit: context.deps.modelCircuit } : {}),
      },
      data,
      mimeType,
      signal,
    );
    if (!described.ok) {
      out.push({ ref, error: described.reason.includes("filtered") ? "看不了（被内容审核拦下）" : "看不了（视觉描述失败）" });
      continue;
    }
    out.push({ ref, caption: described.text.trim() });
  }
  return out;
}

function finish(
  status: SubagentStatus,
  summary: string,
  usage: readonly SubagentUsageEntry[],
  steps: number,
  startedAt: number,
  error?: string,
): SubagentOutcome {
  return {
    status,
    summary,
    verifiedUrls: [],
    mediaPaths: [],
    usage,
    steps,
    durationMs: Date.now() - startedAt,
    ...(error !== undefined ? { error } : {}),
  };
}

/** 入库汇总（宿主渲染，不是模型原文）：added / duplicate / failed 三段按需出现。 */
export function renderMemeIngestSummary(
  messages: Readonly<Record<string, string>>,
  result: Pick<MemeIngestResult, "added" | "duplicates" | "failed">,
): string {
  const parts: string[] = [];
  if (result.added.length > 0) {
    parts.push(renderTemplate(messages["dispatch_meme_ingest_summary_added"] ?? "入库 {{count}} 张：{{files}}", {
      count: String(result.added.length),
      files: result.added.join("、"),
    }));
  }
  if (result.duplicates.length > 0) {
    parts.push(renderTemplate(messages["dispatch_meme_ingest_summary_duplicate"] ?? "重复 {{count}} 张：{{files}}", {
      count: String(result.duplicates.length),
      files: result.duplicates.join("、"),
    }));
  }
  if (result.failed.length > 0) {
    parts.push(renderTemplate(messages["dispatch_meme_ingest_summary_failed"] ?? "{{count}} 张没收成：{{items}}", {
      count: String(result.failed.length),
      items: result.failed.map((f) => `${f.ref}（${f.reason}）`).join("、"),
    }));
  }
  return parts.join("；");
}

const RUNNER_TIMEOUT = "timeout";

/**
 * 跑一次入库任务：登记清单 → 分批预处理 → 每批 Fork（校验失败同前缀自纠 1 次）→ 逐条 addMeme → 汇总。
 * 任何一步都不写 `var/fish.db`；清单清理由派单入口的 `finally`（`clearMemeImportJob`）统一完成。
 */
export async function runMemeIngestSubagent(input: MemeIngestInput): Promise<MemeIngestResult> {
  const startedAt = Date.now();
  const { deps, models, jobId } = input;
  const messages = deps.prompts.messages;
  const moods = deps.prompts.memeTags;
  const root = resolve(deps.mediaRoot);
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const usage: SubagentUsageEntry[] = [];
  const added: string[] = [];
  const duplicates: string[] = [];
  const failed: MemeIngestFailure[] = [];
  let steps = 0;
  let batches = 0;
  const prepare = input.prepareBatch ?? ((refs, mode, signal) => prepareMemeIngestBatch(refs, mode, signal, { mediaRoot: root, maxBytes, deps, conversationId: input.conversationId }));
  /** 失败结局：summary 即失败原因（可直接交给协调器回注），与其它子代理「失败时 summary 改写为 failure」同口径。 */
  const failWith = (reason: string): MemeIngestResult => ({
    outcome: finish("failed", reason, usage, steps, startedAt, reason),
    added, duplicates, failed: [...failed], batches,
  });
  // 跨批次总预算：所有批次共享，每批 Fork 超时按剩余预算封顶；耗尽按失败收敛，但前序批次已入库 / 重复结果随摘要一并回注
  const totalBudgetMs = Math.max(1, Math.floor(input.totalTimeoutMs ?? MEME_INGEST_TOTAL_TIMEOUT_MS));
  const deadline = startedAt + totalBudgetMs;
  const remainingMs = (): number => deadline - Date.now();
  const timeoutReason = (): string => {
    const head = messages["dispatch_meme_ingest_timeout"] ?? "dispatch_meme_ingest_timeout";
    const partial = renderMemeIngestSummary(messages, { added, duplicates, failed: failed.filter((f) => f.reason !== "timeout") });
    return partial ? `${head}；${partial}` : head;
  };

  // 1. 清单：显式 refs 直接登记；fromInbox 由后台确定性扫固定目录（符号链接 / 目录 / 非图片 / 超限逐项跳过）
  let refs: string[] = [];
  if (input.fromInbox === true) {
    const scan = scanMemeInbox(join(root, "meme-inbox"), maxBytes);
    if (scan.status !== "ok") {
      // 三个回执 key 逐条静态写出（死文案审查按 messages["key"] 字面量计数，不走拼 key）
      const reason = scan.status === "nodir"
        ? (messages["dispatch_meme_ingest_inbox_nodir"] ?? "dispatch_meme_ingest_inbox_nodir")
        : scan.status === "denied"
          ? (messages["dispatch_meme_ingest_inbox_denied"] ?? "dispatch_meme_ingest_inbox_denied")
          : (messages["dispatch_meme_ingest_inbox_linkdir"] ?? "dispatch_meme_ingest_inbox_linkdir");
      return failWith(reason);
    }
    refs = scan.valid.slice(0, MEME_INGEST_MAX_REFS).map((name) => `meme-inbox/${name}`);
  } else {
    refs = [...input.refs ?? []].slice(0, MEME_INGEST_MAX_REFS);
  }
  registerMemeImportJob(jobId, refs);
  if (refs.length === 0) return failWith(messages["dispatch_meme_ingest_inbox_empty"] ?? "dispatch_meme_ingest_inbox_empty");

  // 2. 分批 + 模式：inline 与否按该会话生效的 main / vision 比对（models.byGroup），锁跟着会话的 chatKey 走
  const inline = deps.inlineVisionOn?.(deps.chatKeyOf?.(input.conversationId)) ?? false;
  const mode: "inline" | "caption" = inline ? "inline" : "caption";
  const chunks = planMemeIngestBatches(refs);

  for (const [chunkIndex, chunk] of chunks.entries()) {
    if (input.signal.aborted) {
      return { outcome: finish("aborted", "", usage, steps, startedAt, "aborted"), added, duplicates, failed, batches };
    }
    if (remainingMs() <= 0) {
      for (const ref of chunk) failed.push({ ref, reason: "timeout" });
      return failWith(timeoutReason());
    }
    const prepared = await prepare(chunk, mode, input.signal);
    const byRef = new Map(prepared.map((image) => [image.ref, image] as const));
    const seen = chunk.filter((ref) => {
      const image = byRef.get(ref);
      if (image && image.error === undefined) return true;
      failed.push({ ref, reason: image?.error ?? "看不了" });
      return false;
    });
    if (seen.length === 0) continue;
    const allowed = new Set(seen);
    const captions = new Map(seen.flatMap((ref) => {
      const caption = byRef.get(ref)?.caption;
      return caption !== undefined ? [[ref, caption] as const] : [];
    }));
    const baseText = renderMemeIngestForkTask(input.template, {
      task: input.task,
      refs: seen,
      moods,
      ...(captions.size > 0 ? { captions } : {}),
      batch: { index: chunkIndex + 1, total: chunks.length },
    });
    const images = seen.flatMap((ref) => (byRef.get(ref)?.blocks ?? []).length > 0 ? [byRef.get(ref)!] : []);

    // 3. Fork：首批 + 校验失败同前缀自纠 1 次（上一次输出与逐条错误拼进任务尾部，前缀不变继续蹭缓存）
    let accepted: MemeIngestItem[] | undefined;
    let lastError: string | undefined;
    let lastRaw = "";
    for (let attempt = 0; attempt < 2 && accepted === undefined; attempt += 1) {
      if (input.signal.aborted) break;
      const text = attempt === 0 ? baseText : [
        baseText,
        "",
        messages["dispatch_meme_ingest_retry_prev"] ?? "[你上一次的输出]",
        lastRaw,
        "",
        messages["dispatch_meme_ingest_retry_head"] ?? "[宿主校验] 上一次输出不合格：",
        ...(lastError ?? "").split("\n").map((line) => `- ${line}`),
        messages["dispatch_meme_ingest_retry_tail"] ?? "只输出修正后的完整 JSON，仍然不要调用任何工具。",
      ].join("\n");
      const outcome = await runForkSubagent({
        models,
        snapshot: input.snapshot,
        task: buildMemeIngestTaskMessage(text, images),
        allowedTools: [],
        signal: input.signal,
        // 每批 Fork 超时按剩余总预算封顶：单批不得越过跨批次总预算
        timeoutMs: Math.max(1, Math.min(input.timeoutMs ?? MEME_INGEST_TIMEOUT_MS, remainingMs())),
        ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
      });
      batches += 1;
      for (const entry of outcome.usage) usage.push(entry);
      steps += outcome.steps;
      lastRaw = outcome.summary;
      if (outcome.status === "aborted") {
        // 运行器超时按失败回注；外部停机 / cancel 中止不回注
        if (outcome.error === RUNNER_TIMEOUT) {
          for (const ref of seen) failed.push({ ref, reason: "timeout" });
          return failWith(timeoutReason());
        }
        return { outcome: finish("aborted", "", usage, steps, startedAt, outcome.error), added, duplicates, failed, batches };
      }
      if (outcome.status === "failed") {
        lastError = outcome.error ?? "fork_failed";
        continue;
      }
      let items: MemeIngestItem[];
      try {
        items = parseMemeIngestTagging(outcome.summary);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      const errors = validateMemeIngestItems(items, allowed, moods);
      if (errors.length === 0) {
        accepted = items;
        break;
      }
      lastError = errors.join("\n");
    }
    if (accepted === undefined) {
      // cancel / 停机落在本批 Fork 之前：不是「自纠不合格」，按 aborted 收尾并保留前序批次已入库结果
      if (input.signal.aborted) {
        return { outcome: finish("aborted", "", usage, steps, startedAt, "aborted"), added, duplicates, failed, batches };
      }
      for (const ref of seen) failed.push({ ref, reason: lastError ?? "no_output" });
      continue;
    }

    // 4. 宿主确定性入库：库内再做来源校验 + md5 去重；重复与拒绝分别计
    //    cancel 在循环内到达时立即停写：已落盘的保留（它们是真实文件），剩余条目不再写，整体按 aborted 收尾
    for (const item of accepted) {
      if (input.signal.aborted) {
        return { outcome: finish("aborted", "", usage, steps, startedAt, "aborted"), added, duplicates, failed, batches };
      }
      const result = await addMeme({ mediaRoot: root, source: join(root, item.ref), caption: item.caption, tags: item.tags, maxBytes });
      if (result.status === "added") {
        added.push(item.ref);
        console.log(`[鱼缸] meme_ingest job=${jobId} ${result.entry.file} ${item.caption} [${result.entry.tags.join(" ")}]`);
      } else if (result.status === "duplicate") {
        duplicates.push(item.ref);
      } else {
        failed.push({ ref: item.ref, reason: result.code });
      }
    }
  }

  // 5. 汇总：一张都没入成（且没有重复）按失败回注，其余按成功回注
  const summary = renderMemeIngestSummary(messages, { added, duplicates, failed });
  if (added.length === 0 && duplicates.length === 0) return failWith(summary || (messages["dispatch_meme_ingest_no_output"] ?? "dispatch_meme_ingest_no_output"));
  return { outcome: finish("ok", summary, usage, steps, startedAt), added, duplicates, failed, batches };
}
