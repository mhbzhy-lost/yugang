/**
 * Async Job Coordinator（Spec §3.3，2026-12-15 工具全面异步化）：异步子代理任务的进程内调度器。
 *
 * 职责边界（纯内存、零库写）：
 *  1. 受理与并发槽：每个任务唯一 jobId，按 (chatKey, kind) 单飞（缺省 1）、单群总在途上限（缺省 3）；
 *     browser / draw / qwen_draw 的全局单飞锁仍由各自领域在执行层叠加，这里不管。
 *  2. 独立生命周期：每个任务独立 AbortController（jobTimeoutMs 硬超时 + 停机信号），绝不绑定当轮 abortSignal；
 *     任务结束（成功 / 失败 / 直发 / 回注 / 取消）统一先把 outcome.usage 写入用量账本，再释放槽位。
 *  3. 空闲排队回注：会话忙（在途提交 / 换页 / round-guard 在途轮，由 rounds.ts 的 isConversationBusy 统一判定）时
 *     推入按 chatKey 隔离的 FIFO，等 rounds.ts 轮收尾 finally 的 notifyIdle 再出队；等待超过 TTL 丢弃并记日志。
 *     回注轮解析当前 chatKey 最新映射的会话（切人格后不往冷会话投递），trigger.userId 必空、kind=subagent_result。
 *  4. 在途轻感知：formatInFlightHint 渲染 `在途任务：…` 文本（简述经 sanitizeExternalText maxLen 60 + 中和伪造宿主标签），
 *     由 finalizeRoundText 包进当轮 `<system-reminder kind="round">` 块，绝不进 system prompt。
 *  5. 槽位看门狗：硬超时 / cancel 只是 abort 信号，协程可能无视信号挂死；abort 后起宽限看门狗（缺省 30s），
 *     到期仍未 settle 就强制释放并发槽并打 slot_forced_release 告警，迟到 settle 照常落账但不再回注。
 *
 * 安全红线：回注摘要一律经 sanitizeSubagentSummary（脱敏 + 中和宿主标签 + <untrusted_subagent_result> 边界）；
 * seen-links 只放行底层工具显式核验的 verifiedUrls（随轮登记 / 清理），绝不对摘要做通用链接收集；
 * 停机或 cancel 中止的任务记 aborted，释放槽位与 jobId，**不**回注。
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { Conversation } from "@earendil-works/pi-durable";
import type { SubagentOutcome, SubagentUsageEntry } from "../subagents/types.ts";
import type { AsyncJobControl, AsyncJobInfo } from "../tools/types.ts";
import type { SubmitRoundInput } from "./rounds.ts";
import { MEMORY_SUBAGENT_RESULT_KIND } from "../compact.ts";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText, sanitizeSubagentSummary } from "../external/sanitize.ts";
import { extractGifFramesAsync } from "../media/gif-frames.ts";
import { inlineImageOfAsync, shrinkForModelAsync, type ShrinkResult } from "../media/shrink-image.ts";
import { renderTemplate } from "../prompt/index.ts";
import { stripSandboxPrefix } from "../subagents/eh/outbound-files.ts";

/** 在途简述上限（码点）；与 prompt/messages.md 的 inflight_jobs_line 配套。 */
export const ASYNC_JOB_BRIEF_MAX = 60;
/** 缺省并发：单群同 kind 1 个在途、单群总在途 3 个。 */
export const ASYNC_JOB_MAX_PER_KIND = 1;
export const ASYNC_JOB_MAX_PER_CHAT = 3;
/** 回注排队最长等待：超时丢弃并记日志，防无限积压。 */
export const ASYNC_DELIVERY_TTL_MS = 10 * 60_000;
/** 任务硬超时缺省值（独立 AbortController 叠加停机信号）。 */
export const ASYNC_JOB_DEFAULT_TIMEOUT_MS = 600_000;
/** stop() 等待在途任务收尾的上限：超时不再等（信号已发出，迟到的 settle 也不会回注）。 */
const STOP_GRACE_MS = 3_000;
/** 超时 / 取消 abort 后等待协程 settle 的宽限：超过即强制释放槽位（runner 无视信号挂死时槽位不会永久占用）。 */
export const ASYNC_JOB_FORCE_RELEASE_GRACE_MS = 30_000;
const INFLIGHT_HINT_MAX_LINES = 5;

export type AsyncJobDelivery = "inject" | "none";

export interface AsyncJobEnqueueInput {
  chatKey: string;
  /** 任务类型（browser / draw / research / eh_browse / meme_ingest …），自由字符串，按 (chatKey, kind) 单飞。 */
  kind: string;
  /** 任务简述（外部文本）：登记时即清洗截断，用于 在途任务 提醒、job_control 列表与回注帧。 */
  brief: string;
  /** 原请求消息 id：回注轮 trigger.messageId 并进 quoteIds，供主鱼自然引用原请求。 */
  originMsgId?: number | string;
  /** 硬超时；缺省 ASYNC_JOB_DEFAULT_TIMEOUT_MS。 */
  timeoutMs?: number;
}

export interface AsyncJobHandle {
  readonly jobId: string;
  /** 交给运行器的中止信号（硬超时 / cancel / 停机都会触发）。 */
  readonly signal: AbortSignal;
  /**
   * 任务结束统一入口（幂等）：用量落账 → 释放槽位 → 按 delivery 决定排队回注或直接收口。
   * delivery 缺省：ok / failed 回注，aborted 不回注；停机或信号已中止时一律不回注。
   */
  settle(outcome: SubagentOutcome, delivery?: AsyncJobDelivery): Promise<void>;
}

/** 并发槽满：reason = slot_busy（同群同 kind 在途）| group_busy（单群总在途达上限）。 */
export class AsyncJobBusyError extends Error {
  readonly reason: "slot_busy" | "group_busy";
  readonly chatKey: string;
  readonly kind: string;
  constructor(reason: "slot_busy" | "group_busy", chatKey: string, kind: string) {
    super(`${reason}: ${chatKey}/${kind}`);
    this.name = "AsyncJobBusyError";
    this.reason = reason;
    this.chatKey = chatKey;
    this.kind = kind;
  }
}

/** 停机后拒绝新任务。 */
export class AsyncJobsStoppedError extends Error {
  constructor() {
    super("async_jobs_stopped");
    this.name = "AsyncJobsStoppedError";
  }
}

export interface AsyncJobCoordinatorDeps {
  /** 统一忙态（rounds.ts 导出）：在途提交 > 0 || 换页中 || round-guard 在途轮。 */
  isConversationBusy: (convKey: string) => boolean;
  /** chatKey → 当前映射的会话（切人格后拿到的是新会话）。 */
  conversationFor: (chatKey: string) => Promise<Conversation>;
  submitRound: (input: SubmitRoundInput) => Promise<unknown>;
  /** 用量落账：label 形如 subagent:<kind>:<jobId>:<seq>，写 var/usage/<day>/ 增量账本。 */
  recordUsage: (chatKey: string, entry: SubagentUsageEntry, label: string) => void;
  /** 合并后的文案表（中心 prompt/messages.md）；回注帧与在途尾段的唯一文案来源。 */
  messages: () => Readonly<Record<string, string>>;
  /** 可选：把自主画图已直发成品（`gen/…`）压缩成 inline image block 随回注轮附给主鱼看一眼；缺省或失败时静默降级纯文本回注。 */
  loadDrawImageBlocks?: (mediaPaths: readonly string[], chatKey?: string) => Promise<readonly { type: "image"; data: string; mimeType: string }[]>;
  maxPerKind?: number;
  maxPerChat?: number;
  deliveryTtlMs?: number;
  defaultTimeoutMs?: number;
  /** abort 后仍未 settle 时强制释放槽位的宽限（缺省 ASYNC_JOB_FORCE_RELEASE_GRACE_MS；单测可注入）。 */
  forceReleaseGraceMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export interface AsyncJobCoordinator extends AsyncJobControl {
  /** 受理：分配 jobId、占槽、起独立 AbortController；槽满抛 AsyncJobBusyError。 */
  enqueue(input: AsyncJobEnqueueInput): AsyncJobHandle;
  /** 会话空闲通知（rounds.ts 轮收尾 finally 调用）：出队回注；忙则原地等待下一次通知。 */
  notifyIdle(chatKey: string): Promise<void>;
  /** `[在途任务]` 尾段（已清洗）；无在途返回空串。 */
  formatInFlightHint(chatKey: string): string;
  briefsForChat(chatKey: string): readonly string[];
  pendingCount(chatKey: string): number;
  pendingTotal(): number;
  inflightCount(): number;
  isIdle(): boolean;
  /** 停机：中止全部在途、清空排队、释放槽位；之后 enqueue 拒绝、迟到 settle 不回注。 */
  stop(): Promise<void>;
}

interface Job {
  jobId: string;
  chatKey: string;
  kind: string;
  brief: string;
  originMsgId: number | string | undefined;
  startedAt: number;
  status: AsyncJobInfo["status"];
  controller: AbortController;
  /** abort 后的宽限看门狗；settle / 释放时清掉。 */
  watchdog: ReturnType<typeof setTimeout> | undefined;
  released: boolean;
  settled: boolean;
}

interface PendingDelivery {
  chatKey: string;
  jobId: string;
  kind: string;
  brief: string;
  originMsgId: number | string | undefined;
  status: SubagentOutcome["status"];
  summary: string;
  verifiedUrls: readonly string[];
  mediaPaths: readonly string[];
  /** 子代理产出的可出站文件（`sandbox/<ts>-<hex>-pack.zip` 等，相对 mediaRoot）：回注帧附清单，不静默丢弃。 */
  filePaths: readonly string[];
  /** 宿主已直发的成品文件：回注帧改附「已直发」提示（与 `filePaths` 互斥）。 */
  deliveredFilePaths: readonly string[];
  /** 全能 Worker 自主画图已直发路径（相对 mediaRoot）。 */
  drawDeliveredPaths: readonly string[];
  enqueuedAt: number;
}

const DRAW_DELIVERED_IMAGE_MAX = 2;
const DRAW_DELIVERED_GIF_MAX_FRAMES = 2;

/** 仅允许读取 `<mediaRoot>/gen/` 下的普通文件（防路径穿越与符号链接逃逸）。 */
function resolveDeliveredGenRef(ref: string, mediaRoot: string): string | null {
  if (!ref || ref.includes("\\") || ref.includes("\0")) return null;
  if (!ref.startsWith("gen/")) return null;
  if (ref.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (posix.normalize(ref) !== ref) return null;
  let rootReal: string;
  let fileReal: string;
  try {
    rootReal = realpathSync(join(mediaRoot, "gen"));
    fileReal = realpathSync(join(mediaRoot, ref));
  } catch {
    return null;
  }
  const rel = relative(rootReal, fileReal);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  try {
    if (!statSync(fileReal).isFile()) return null;
  } catch {
    return null;
  }
  return fileReal;
}

/**
 * 把自主画图已直发的成品（`gen/…`）压缩成 inline image block 附给主鱼回注轮看一眼；
 * 严格围栏在 `<mediaRoot>/gen/` 内，单次最多 2 张，任何读取或压缩失败静默跳过（回退纯文本回注，绝不阻塞主鱼开口）。
 */
export async function loadDeliveredDrawImageBlocks(
  mediaPaths: readonly string[],
  mediaRoot: string,
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForModelAsync,
  options?: { chatKey?: string; sandboxRoot?: string },
): Promise<readonly { type: "image"; data: string; mimeType: string }[]> {
  const blocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const chatRoot =
    options?.chatKey !== undefined
      ? chatSandboxRoot(effectiveSandboxRoot(options.sandboxRoot, mediaRoot), options.chatKey)
      : undefined;
  let loaded = 0;
  for (const ref of mediaPaths) {
    if (loaded >= DRAW_DELIVERED_IMAGE_MAX) break;
    let file: string | null = null;
    if (chatRoot && ref.startsWith("gen/") && !ref.includes("\\") && !ref.includes("\0") && posix.normalize(ref) === ref && !ref.split("/").some((s) => s === "" || s === "." || s === "..")) {
      const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: mediaRoot, relPath: ref });
      if (resolved.ok) {
        try {
          if (statSync(resolved.real).isFile()) file = resolved.real;
        } catch {
          file = null;
        }
      }
    } else if (!chatRoot) {
      file = resolveDeliveredGenRef(ref, mediaRoot);
    }
    if (file === null) continue;
    try {
      if (ref.toLowerCase().endsWith(".gif")) {
        const plan = await extractGifFramesAsync(file, DRAW_DELIVERED_GIF_MAX_FRAMES, { shrink });
        if (!plan || plan.frames.length === 0) continue;
        for (const frame of plan.frames) blocks.push({ type: "image", data: frame, mimeType: "image/jpeg" });
        loaded++;
      } else {
        const image = await inlineImageOfAsync(file, shrink);
        if (!image.ok) continue;
        blocks.push({ type: "image", data: image.buffer.toString("base64"), mimeType: image.mimeType });
        loaded++;
      }
    } catch {
      // 缩略图失败静默降级纯文本，不影响回注轮
    }
  }
  return blocks;
}

function renderResultFilesHint(template: string | undefined, missing: string, filePaths: readonly string[], messages: Readonly<Record<string, string>>): string {
  if (!template) throw new Error(`prompt/messages.md 缺少文案：${missing}`);
  return renderTemplate(template, { files: [...new Set(filePaths)].map((ref) => `- ${ref}`).join("\n") }).replaceAll("\\n", "\n");
}

/**
 * 回注帧：prompt/messages.md 的 subagent_result_frame / subagent_result_failed_frame / subagent_draw_delivered_frame，缺文案直接抛错。
 * 成功帧（非自主画图）尾部附双态文件附注：宿主已直发的 `deliveredFilePaths` 用 subagent_result_files_delivered_hint（展示文件名），
 * 仍未发出的 `filePaths`（剔除已直发的）用 subagent_result_files_hint；失败帧 / 自主画图帧不附。
 */
export function renderSubagentResultFrame(
  input: {
    status: SubagentOutcome["status"];
    brief: string;
    summary: string;
    kind?: string;
    filePaths?: readonly string[];
    deliveredFilePaths?: readonly string[];
    drawDeliveredPaths?: readonly string[];
  },
  messages: Readonly<Record<string, string>>,
): string {
  const isDrawDelivered = input.kind === "draw" || (input.drawDeliveredPaths?.length ?? 0) > 0;
  const template =
    input.status !== "ok"
      ? messages["subagent_result_failed_frame"]
      : isDrawDelivered
        ? messages["subagent_draw_delivered_frame"]
        : messages["subagent_result_frame"];
  const missing =
    input.status !== "ok"
      ? "subagent_result_failed_frame"
      : isDrawDelivered
        ? "subagent_draw_delivered_frame"
        : "subagent_result_frame";
  if (!template) throw new Error(`prompt/messages.md 缺少文案：${missing}`);
  const frame = renderTemplate(template, { brief: input.brief, summary: input.summary }).replaceAll("\\n", "\n");
  if (input.status !== "ok" || isDrawDelivered) return frame;
  let out = frame;
  const delivered = [...new Set(input.deliveredFilePaths ?? [])];
  if (delivered.length > 0) {
    out += renderResultFilesHint(
      messages["subagent_result_files_delivered_hint"],
      "subagent_result_files_delivered_hint",
      delivered.map((ref) => stripSandboxPrefix(ref)),
      messages,
    );
  }
  const deliveredSet = new Set(delivered);
  const undelivered = [...new Set(input.filePaths ?? [])].filter((ref) => !deliveredSet.has(ref));
  if (undelivered.length > 0) out += renderResultFilesHint(messages["subagent_result_files_hint"], "subagent_result_files_hint", undelivered, messages);
  return out;
}

/** 简述清洗：外部文本清洗截断（60 码点）+ 中和伪造的宿主方括号 / XML 标签。 */
export function sanitizeJobBrief(raw: string): string {
  return neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: ASYNC_JOB_BRIEF_MAX }));
}

export function createAsyncJobCoordinator(deps: AsyncJobCoordinatorDeps): AsyncJobCoordinator {
  const maxPerKind = deps.maxPerKind ?? ASYNC_JOB_MAX_PER_KIND;
  const maxPerChat = deps.maxPerChat ?? ASYNC_JOB_MAX_PER_CHAT;
  const ttlMs = deps.deliveryTtlMs ?? ASYNC_DELIVERY_TTL_MS;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? ASYNC_JOB_DEFAULT_TIMEOUT_MS;
  const graceMs = deps.forceReleaseGraceMs ?? ASYNC_JOB_FORCE_RELEASE_GRACE_MS;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((message: string) => console.log(`[鱼缸] ${message}`));

  const jobs = new Map<string, Job>();
  const perKind = new Map<string, number>();
  const perChat = new Map<string, number>();
  const pending = new Map<string, PendingDelivery[]>();
  const pumpTasks = new Map<string, Promise<void>>();
  const settleDone = new Map<string, Promise<void>>();
  let seq = 0;
  let shutdown = false;

  const kindKeyOf = (chatKey: string, kind: string): string => `${chatKey}\0${kind}`;
  const inc = (map: Map<string, number>, key: string): void => void map.set(key, (map.get(key) ?? 0) + 1);
  const dec = (map: Map<string, number>, key: string): void => {
    const next = (map.get(key) ?? 0) - 1;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  };

  function release(job: Job): void {
    if (job.released) return;
    job.released = true;
    if (job.watchdog !== undefined) {
      clearTimeout(job.watchdog);
      job.watchdog = undefined;
    }
    jobs.delete(job.jobId);
    dec(perKind, kindKeyOf(job.chatKey, job.kind));
    dec(perChat, job.chatKey);
  }

  /** abort（硬超时 / cancel）后起一次性宽限看门狗：协程到期仍未 settle 就强制释放槽位。 */
  function armWatchdog(job: Job, reason: "timeout" | "cancel"): void {
    if (job.settled || job.released || job.watchdog !== undefined) return;
    job.watchdog = setTimeout(() => {
      job.watchdog = undefined;
      if (job.settled || job.released) return;
      log(
        `slot_forced_release ${job.jobId}（${job.chatKey}/${job.kind}）${reason} 后 ${graceMs}ms 仍未 settle，` +
          "强制释放并发槽；协程迟到 settle 只落账不回注",
      );
      job.status = "aborted";
      release(job);
    }, graceMs);
    job.watchdog.unref?.();
  }

  function enqueue(input: AsyncJobEnqueueInput): AsyncJobHandle {
    if (shutdown) throw new AsyncJobsStoppedError();
    const kindKey = kindKeyOf(input.chatKey, input.kind);
    const kindLimit = input.kind === "worker" ? Math.max(maxPerKind, 2) : maxPerKind;
    if ((perKind.get(kindKey) ?? 0) >= kindLimit) throw new AsyncJobBusyError("slot_busy", input.chatKey, input.kind);
    if ((perChat.get(input.chatKey) ?? 0) >= maxPerChat) throw new AsyncJobBusyError("group_busy", input.chatKey, input.kind);
    const jobId = `job-${now().toString(36)}-${(seq++).toString(36)}`;
    const controller = new AbortController();
    const job: Job = {
      jobId,
      chatKey: input.chatKey,
      kind: input.kind,
      brief: sanitizeJobBrief(input.brief),
      originMsgId: input.originMsgId,
      startedAt: now(),
      status: "running",
      controller,
      watchdog: undefined,
      released: false,
      settled: false,
    };
    jobs.set(jobId, job);
    inc(perKind, kindKey);
    inc(perChat, input.chatKey);
    settleDone.set(
      jobId,
      new Promise<void>((resolve) => {
        doneResolvers.set(jobId, resolve);
      }),
    );
    const timer = setTimeout(() => {
      if (job.settled) return;
      controller.abort("timeout");
      armWatchdog(job, "timeout");
    }, input.timeoutMs ?? defaultTimeoutMs);
    timer.unref?.();

    return {
      jobId,
      signal: controller.signal,
      settle: async (outcome, delivery) => {
        if (job.settled) return;
        job.settled = true;
        clearTimeout(timer);
        if (job.watchdog !== undefined) {
          clearTimeout(job.watchdog);
          job.watchdog = undefined;
        }
        const inject = (delivery ?? (outcome.status === "aborted" ? "none" : "inject")) === "inject";
        try {
          for (const [index, entry] of outcome.usage.entries()) {
            try {
              deps.recordUsage(job.chatKey, entry, `subagent:${job.kind}:${jobId}:${index}`);
            } catch (error) {
              log(`异步任务用量落账失败 ${jobId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          job.status = outcome.status;
          release(job);
          if (inject && !shutdown && !controller.signal.aborted) {
            const summary = sanitizeSubagentSummary(outcome.summary);
            if (!summary) {
              log(`异步任务 ${jobId} 回注摘要为空，丢弃`);
            } else {
              const queue = pending.get(job.chatKey) ?? [];
              queue.push({
                chatKey: job.chatKey,
                jobId,
                kind: job.kind,
                brief: job.brief,
                originMsgId: job.originMsgId,
                status: outcome.status,
                summary,
                verifiedUrls: [...new Set(outcome.verifiedUrls)],
                mediaPaths: [...new Set(outcome.mediaPaths)],
                filePaths: [...new Set(outcome.filePaths ?? [])],
                deliveredFilePaths: [...new Set(outcome.deliveredFilePaths ?? [])],
                drawDeliveredPaths: [...new Set(outcome.drawDeliveredPaths ?? [])],
                enqueuedAt: now(),
              });
              pending.set(job.chatKey, queue);
            }
          }
        } finally {
          doneResolvers.get(jobId)?.();
          doneResolvers.delete(jobId);
          settleDone.delete(jobId);
        }
        if (!shutdown) {
          pump(job.chatKey).catch((error: unknown) => {
            log(`异步回注出队异常 ${job.chatKey}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      },
    };
  }

  const doneResolvers = new Map<string, () => void>();

  function listForChat(chatKey: string): readonly AsyncJobInfo[] {
    const out: AsyncJobInfo[] = [];
    for (const job of jobs.values()) {
      if (job.chatKey !== chatKey) continue;
      out.push({ jobId: job.jobId, kind: job.kind, brief: job.brief, startedAt: job.startedAt, status: job.status });
    }
    return out;
  }

  function cancel(chatKey: string, jobId: string): boolean {
    const job = jobs.get(jobId);
    if (!job || job.chatKey !== chatKey) return false;
    job.controller.abort("cancel");
    job.status = "aborted";
    // 不在这里释放并发槽：后台协程收到 abort 后仍在收尾（可能还在写库 / 收尾回调），提前释槽会让取消后立即重派的
    // 同 kind 协程与之重叠；槽位统一在协程真正 settle 时释放（settle 内已按 aborted 不回注），stop() 停机则同步全释；
    // 协程若无视信号挂死，由宽限看门狗在 forceReleaseGraceMs 后强制释放（slot_forced_release）。
    armWatchdog(job, "cancel");
    log(`异步任务已取消 ${jobId}（${chatKey}/${job.kind}），等待协程收尾释放槽位`);
    return true;
  }

  function briefsForChat(chatKey: string): readonly string[] {
    return listForChat(chatKey).map((job) => job.brief);
  }

  function formatInFlightHint(chatKey: string): string {
    const briefs = briefsForChat(chatKey);
    if (briefs.length === 0) return "";
    const messages = deps.messages();
    const hint = messages["inflight_jobs_hint"];
    if (!hint) throw new Error("prompt/messages.md 缺少文案：inflight_jobs_hint");
    const line = messages["inflight_jobs_line"] ?? "- {{brief}}";
    const items = briefs
      .slice(0, INFLIGHT_HINT_MAX_LINES)
      .map((brief) => renderTemplate(line, { brief }))
      .join("\n");
    return renderTemplate(hint, { items }).replaceAll("\\n", "\n");
  }

  async function pumpPass(chatKey: string): Promise<void> {
    for (;;) {
      if (shutdown) return;
      const queue = pending.get(chatKey);
      if (!queue || queue.length === 0) {
        if (queue) pending.delete(chatKey);
        return;
      }
      let conv: Conversation;
      try {
        conv = await deps.conversationFor(chatKey);
      } catch (error) {
        log(`异步回注取会话失败 ${chatKey}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (deps.isConversationBusy(String(conv.id))) return;
      const item = queue.shift()!;
      if (now() - item.enqueuedAt > ttlMs) {
        log(`异步回注等待超时丢弃（ttl ${ttlMs}ms）${chatKey}: ${item.brief}`);
        continue;
      }
      if (shutdown) return;
      try {
        const drawPaths = item.drawDeliveredPaths.length > 0 ? item.drawDeliveredPaths : (item.kind === "draw" ? item.mediaPaths : []);
        const imageBlocks =
          (item.kind === "draw" || item.drawDeliveredPaths.length > 0) && item.status === "ok" && drawPaths.length > 0 && deps.loadDrawImageBlocks
            ? await deps.loadDrawImageBlocks(drawPaths, item.chatKey).catch(() => [])
            : [];
        await deps.submitRound({
          chatKey,
          conv,
          content: renderSubagentResultFrame({ status: item.status, brief: item.brief, summary: item.summary, kind: item.kind, filePaths: item.filePaths, deliveredFilePaths: item.deliveredFilePaths, drawDeliveredPaths: item.drawDeliveredPaths },
          deps.messages(),
        ),
          trigger: {
            ...(item.originMsgId !== undefined ? { messageId: item.originMsgId } : {}),
            mentionsBot: false,
            kind: "subagent_result",
          },
          reply: false,
          entryKind: MEMORY_SUBAGENT_RESULT_KIND,
          ...(item.originMsgId !== undefined ? { quoteIds: new Set([String(item.originMsgId)]) } : {}),
          ...(item.verifiedUrls.length > 0 ? { pendingSeenUrls: item.verifiedUrls } : {}),
          ...(imageBlocks.length > 0 ? { imageBlocks } : {}),
          registerInFlight: true,
        });
      } catch (error) {
        log(`异步回注轮提交失败 ${chatKey}/${item.jobId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 同一 chatKey 串行出队；已有通道在跑时排在其后再跑一遍，保证后到的回注不会被漏掉。 */
  function pump(chatKey: string): Promise<void> {
    const running = pumpTasks.get(chatKey);
    if (running) return running.then(() => pump(chatKey), () => pump(chatKey));
    const task = pumpPass(chatKey).finally(() => pumpTasks.delete(chatKey));
    pumpTasks.set(chatKey, task);
    return task;
  }

  async function stop(): Promise<void> {
    if (shutdown) return;
    shutdown = true;
    for (const job of [...jobs.values()]) {
      job.controller.abort("shutdown");
      job.status = "aborted";
      release(job);
    }
    pending.clear();
    const drains = [...settleDone.values()];
    await Promise.race([
      Promise.allSettled(drains),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_GRACE_MS);
        timer.unref?.();
      }),
    ]);
    log(`异步任务调度器已停机（在途 ${drains.length} 个已中止）`);
  }

  return {
    enqueue,
    listForChat,
    cancel,
    notifyIdle: pump,
    formatInFlightHint,
    briefsForChat,
    pendingCount: (chatKey) => pending.get(chatKey)?.length ?? 0,
    pendingTotal: () => {
      let total = 0;
      for (const q of pending.values()) total += q.length;
      return total;
    },
    inflightCount: () => jobs.size,
    isIdle: () => jobs.size === 0 && pumpTasks.size === 0 && [...pending.values()].every((q) => q.length === 0),
    stop,
  };
}
