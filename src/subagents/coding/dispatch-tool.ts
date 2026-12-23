/**
 * `dispatch_coding` 派单入口（2026-12-22 主鱼瘦身计划 Task 1）：主鱼把编程 / 算法 / 调试 / 精确计算 / 数据处理 / 画统计图表 /
 * 代码与技术深度分析这类重活派给 coding 专家在后台跑，专家跑完**直发**本会话（Markdown 卡片或纯文字），不回注主鱼、
 * 不需主鱼二次转述；主鱼本轮只需用 say_words 自然交接一句。
 *
 * 与闸前直通 `/coding`（src/commands/coding.ts）共享同一份 `CodingHostDeps`：同一 `CodingSessionStore` 多轮历史（群友随后
 * `/coding` 追问接着上文）、同一进程级单飞锁表（同会话同时只跑一个 coding 回合）。
 *
 * 同步阶段（零网络、任何一步失败都不占锁、不入队）：
 *   1. 轮次：LiveDoc 快照取本轮 round（本轮附图凭据的来源），拿不到即拒；
 *   2. task 去首尾空白后非空且 ≤4000 字；
 *   3. refs 预围栏（纯内存、不触盘）：≤5 张、每张形如 `inbound/<file>` 且必须是本轮真实附过的（与 `roundMediaRefsOf(round)` 取交集）；
 *      宿主没注入 roundMediaRefsOf 时任何 refs 都拒（fail-closed）；
 *   4. 宿主能力：codingHost / deliverCodingOutbound / 热开关 enabled / 会话 chatKey / 候选链，任一缺失即拒；
 *   5. refs 磁盘围栏：lstat 非软链常规文件 + realpath 落在 mediaRoot 内 + 图片后缀；
 *   6. 抢共享单飞锁 → `AsyncJobCoordinator.enqueue`（任何抛错先释锁再回执）。
 *
 * 后台协程（独立生命周期，不绑定当轮 context.abortSignal）：
 *   - 出站经 `activeConversationIdOf(chatKey)` 现解析会话（切人格后仍落当前会话）→ `deliverCodingOutbound`；
 *   - 用量由协调器按 `"coding"` 统一记一次（`skipRecordUsage: true`）；
 *   - 看门狗：`handle.signal` abort 后起宽限计时（默认 `ASYNC_JOB_FORCE_RELEASE_GRACE_MS`，`codingLockGraceMs` 可注入），
 *     到期先 `store.invalidateEpoch`（销毁旧沙盒、旧 epoch 作废）再幂等释放共享锁——挂死的协程不会把会话锁死，
 *     晚到的 `finally` 也不会误释新轮次的锁；
 *   - `settle(outcome, "none")` 与 `onCodingJobSettled` 各恰好一次；顶层 catch 兜底，零 unhandled rejection。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest；回执文案逐 key 字面取自 `src/tools/dispatch_coding/messages.json`
 * （全仓唯一 `coding_dispatch_*` 键），缺 key 退化成 key 名。
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { ASYNC_JOB_FORCE_RELEASE_GRACE_MS, type AsyncJobCoordinator, type AsyncJobHandle } from "../../app/async-jobs.ts";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import { releaseCodingLock, sharedCodingInFlight, tryAcquireCodingLock } from "../../commands/coding.ts";
import {
  executeAndDeliverCodingTurn,
  reasonKeyOf,
  type CodingFailureReason,
  type CodingDeliverPayloadFn,
  type CodingHostDeps,
  type CodingTurnFailure,
} from "../../coding/host.ts";
import { CODING_TIMEOUT_MS } from "../../coding/runner.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import { validateExportPath } from "../../tools/sandbox-shared.ts";
import type { OutboundPayload } from "../../tools/say-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentOutcome, SubagentUsageEntry } from "../types.ts";
import { enqueueOrMapError, logSubagentCrash, readCurrentRound, resolveDispatchChatKey, type DispatchSay } from "../dispatch-common.ts";
import { snapshotDispatchContextEnvelope } from "../context-envelope.ts";

/** args 静态类型：与 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchCodingArgs {
  task: string;
  refs?: string[];
}

export const CODING_DISPATCH_KIND = "coding";
export const CODING_DISPATCH_TASK_MAX = 4000;
export const CODING_DISPATCH_MAX_REFS = 5;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败收口，而不是被协调器当成停机中止。 */
export const CODING_DISPATCH_JOB_TIMEOUT_MS = CODING_TIMEOUT_MS + 60_000;
/** 失败摘要上限（码点），清洗后生效。 */
export const CODING_DISPATCH_FAILURE_MAX = 500;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;
const LEGACY_DISPATCH_DIRS: ReadonlySet<string> = new Set(["inbound", "gen"]);

function normalizeDispatchImageRef(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let rel: string;
  try {
    rel = validateExportPath(raw.trim().replace(/^\.\//, "").replace(/^sandbox:/, ""));
  } catch {
    return undefined;
  }
  const parts = rel.split("/");
  if (parts.length === 0 || parts.some((seg) => seg.startsWith("."))) return undefined;
  if (parts[0]!.toLowerCase() === "meme-inbox") return undefined;
  if (!IMAGE_EXT_RE.test(rel)) return undefined;
  return rel;
}

export interface CodingJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly chatKey: string;
  readonly status: "ok" | "failed" | "aborted";
  /** 失败回执文本；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（并入 ToolPackageDeps；全部可选，缺即机械拒绝或不注册）。 */
export interface DispatchCodingExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control / 其它 dispatch_* 同款）。 */
  readonly asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** 与 `/coding` 共享的宿主依赖（同一 store 与单飞锁表）；缺即 `coding_dispatch_unavailable`。 */
  readonly codingHost?: CodingHostDeps;
  /** 专家直发出站（宿主构造，绝不写主鱼 transcript）；缺即 `coding_dispatch_unavailable`。 */
  readonly deliverCodingOutbound?: (conversationId: ConversationId, payload: OutboundPayload) => Promise<void>;
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  readonly onCodingJobSettled?: (event: CodingJobSettledEvent) => void;
  /** 看门狗宽限（毫秒）：abort 后协程仍未收口即失效 epoch 并释放锁；缺省 ASYNC_JOB_FORCE_RELEASE_GRACE_MS。 */
  readonly codingLockGraceMs?: number;
}

export type DispatchCodingDeps = ToolPackageDeps & DispatchCodingExtraDeps;

/**
 * refs 预围栏（纯内存、不触盘）：>5 张拒；每张须为结构合法、非隐藏段、非 `meme-inbox/` 的相对图片路径。
 * 归属校验由 `fenceCodingDispatchRef` 完成（本会话 `chatSandboxRoot` 内任意合法图片直接放行；
 * 7 天 legacy `mediaRoot` 回退仅限 `inbound/` 与 `gen/`，且 legacy `inbound/` 须在本轮 `roundRefs` 凭据内）。
 */
export function preFenceCodingRefs(rawRefs: readonly unknown[], _roundRefs?: readonly string[] | undefined): string[] | undefined {
  const list = Array.isArray(rawRefs) ? rawRefs : [];
  if (list.length > CODING_DISPATCH_MAX_REFS) return undefined;
  if (list.length === 0) return [];
  const out: string[] = [];
  for (const ref of list) {
    const normalized = normalizeDispatchImageRef(ref);
    if (!normalized) return undefined;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export interface FenceCodingDispatchRefOptions {
  readonly chatRoot: string;
  readonly legacyMediaRoot?: string;
  readonly roundRefs?: readonly string[];
}

/**
 * refs 磁盘围栏：
 *  - 传入 `{ chatRoot, legacyMediaRoot, roundRefs }`：优先本会话 `chatRoot` 内合法非软链常规图片（含 `browser/<runId>/step-NN.png`、`gen/`、`inbound/` 等，禁 `meme-inbox/` 与隐藏段）；
 *    若 `chatRoot` 返回 `missing` 且提供了 `legacyMediaRoot`，仅允许回退 `inbound/` 与 `gen/`（绝不回退 `browser/`），且 legacy `inbound/` 必须命中本轮 `roundRefs`（防跨群偷旧图）。
 *  - 传入字符串 `root`：在该根目录内做非软链常规图片围栏。
 */
export function fenceCodingDispatchRef(target: string | FenceCodingDispatchRefOptions, ref: string): string | undefined {
  const normalized = normalizeDispatchImageRef(ref);
  if (!normalized) return undefined;

  if (typeof target === "string") {
    let rootReal: string;
    let fullReal: string;
    try {
      const root = resolve(target);
      const full = join(root, normalized);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
      rootReal = realpathSync(root);
      fullReal = realpathSync(full);
    } catch {
      return undefined;
    }
    const rel = relative(rootReal, fullReal);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    if (rel.split(sep).join("/").toLowerCase() !== normalized.toLowerCase()) return undefined;
    return normalized;
  }

  const primary = resolveChatOrLegacyReadable({ chatRoot: target.chatRoot, relPath: normalized });
  if (primary.ok) {
    try {
      const stat = lstatSync(primary.full);
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
      return normalized;
    } catch {
      return undefined;
    }
  }
  if (primary.reason !== "missing" || !target.legacyMediaRoot) return undefined;

  const firstSeg = (normalized.split("/")[0] ?? "").toLowerCase();
  if (!LEGACY_DISPATCH_DIRS.has(firstSeg)) return undefined;
  if (firstSeg === "inbound") {
    if (!target.roundRefs || !target.roundRefs.includes(normalized)) return undefined;
  }
  const fallback = resolveChatOrLegacyReadable({ chatRoot: target.legacyMediaRoot, relPath: normalized });
  if (!fallback.ok) return undefined;
  try {
    const stat = lstatSync(fallback.full);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

/** 失败回执里的原因（逐 key 字面取；不外泄上游错误文本）。 */
function dispatchReasonOf(say: DispatchSay, reason: CodingFailureReason): string {
  switch (reason) {
    case "coding_reason_timeout":
      return say("coding_dispatch_reason_timeout");
    case "coding_reason_max_steps":
      return say("coding_dispatch_reason_max_steps");
    case "coding_reason_aborted":
      return say("coding_dispatch_reason_aborted");
    case "coding_reason_model_missing":
      return say("coding_dispatch_reason_model_missing");
    default:
      return say("coding_dispatch_reason_unknown");
  }
}

export function createDispatchCodingTool(manifest: ToolManifest, deps: DispatchCodingDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  const say: DispatchSay = (key, vars = {}) => renderTemplate(manifest.messages[key] ?? deps.prompts.messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchCodingArgs>(manifest),
    execute: async (args, api, context) => {
      const convKey = String(api.conversationId);

      // 1. 轮次：拿不到 round 就取不到本轮 trigger 与附图凭据，不派单
      const round = await readCurrentRound(api, api.conversationId, context);
      if (round === undefined) throw new Error(say("coding_dispatch_round_missing"));

      // 2. 任务描述
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("coding_dispatch_task"));
      if (task.length > CODING_DISPATCH_TASK_MAX) throw new Error(say("coding_dispatch_task_long"));

      // 3. refs 形状预围栏（纯内存、不触盘）：最多 5 张非 meme-inbox 非隐藏相对图片路径
      const roundRefs = deps.roundMediaRefsOf?.(round);
      const refs = preFenceCodingRefs(Array.isArray(args.refs) ? args.refs : [], roundRefs);
      if (!refs) throw new Error(say("coding_dispatch_bad_ref"));

      // 4. 宿主能力 / 热开关 / 会话 / 候选链
      const host = deps.codingHost;
      const deliverOutbound = deps.deliverCodingOutbound;
      if (!host || !deliverOutbound) throw new Error(say("coding_dispatch_unavailable"));
      if (!host.config().enabled) throw new Error(say("coding_dispatch_disabled"));
      const chatKey = resolveDispatchChatKey(deps, convKey);
      if (!chatKey) throw new Error(say("coding_dispatch_chat_unknown"));
      if (host.candidatesOf(chatKey).length === 0) throw new Error(say("coding_dispatch_no_model"));

      // 5. 磁盘围栏：本会话 chatSandboxRoot 优先（含 browser/<runId>/step-NN.png），legacy 仅回退 inbound/|gen/
      const chatRoot = chatSandboxRoot(effectiveSandboxRoot(host.sandboxRoot, host.mediaRoot), chatKey);
      if (!chatRoot) throw new Error(say("coding_dispatch_chat_unknown"));
      for (const ref of refs) {
        if (!fenceCodingDispatchRef({ chatRoot, legacyMediaRoot: host.mediaRoot, ...(roundRefs ? { roundRefs } : {}) }, ref)) {
          throw new Error(say("coding_dispatch_bad_ref"));
        }
      }

      // 5b. 宿主上下文信封（本轮引用原文 + 近期原话）：Coding 工具链固定含 browser，必须脱敏 EH 链接防旁路
      const envelope = snapshotDispatchContextEnvelope({
        chatKey,
        round,
        roundQuotedTextOf: deps.roundQuotedTextOf,
        recentMessagesOf: deps.recentMessagesOf,
        redactEhLinks: true,
      });

      // 6. 共享单飞锁 → 入队（入队抛错必释锁）
      const trigger = deps.triggerOf?.(round);
      const anchorId = trigger?.messageId;
      const lockTable = host.inFlight ?? sharedCodingInFlight();
      if (!tryAcquireCodingLock(chatKey, lockTable)) throw new Error(say("coding_dispatch_inflight"));
      let handle: AsyncJobHandle;
      try {
        handle = enqueueOrMapError(
          coordinator,
          {
            chatKey,
            kind: CODING_DISPATCH_KIND,
            brief: cleanUpstreamText(task, [], BRIEF_MAX),
            ...(anchorId !== undefined ? { originMsgId: anchorId } : {}),
            timeoutMs: CODING_DISPATCH_JOB_TIMEOUT_MS,
          },
          {
            inflight: () => say("coding_dispatch_inflight"),
            groupBusy: () => say("coding_dispatch_group_busy"),
            stopped: () => say("coding_dispatch_stopped"),
          },
        );
      } catch (err) {
        releaseCodingLock(chatKey, lockTable);
        throw err;
      }

      const jobId = handle.jobId;
      const keyBase = `dispatch-coding:${chatKey}:${jobId}`;
      const now = host.now ?? Date.now;
      let activeEpoch: number | undefined;
      let lockReleased = false;
      const releaseLockOnce = (): void => {
        if (lockReleased) return;
        lockReleased = true;
        releaseCodingLock(chatKey, lockTable);
      };
      let watchdog: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        if (watchdog !== undefined) return;
        watchdog = setTimeout(() => {
          watchdog = undefined;
          // 先失效旧 epoch（销毁旧沙盒、旧协程晚到的 commit / release 全部空操作），再释放共享锁给下一轮
          if (activeEpoch !== undefined) host.store.invalidateEpoch(chatKey, activeEpoch);
          releaseLockOnce();
        }, deps.codingLockGraceMs ?? ASYNC_JOB_FORCE_RELEASE_GRACE_MS);
        watchdog.unref();
      };
      handle.signal.addEventListener("abort", onAbort, { once: true });
      if (handle.signal.aborted) onAbort();

      /** 返回是否真发出去：解析会话期间被取消即 false（宿主据此不把 lead / 卡片记为已发，并按 aborted 收口）。 */
      const deliver: CodingDeliverPayloadFn = async (_kind, payload) => {
        if (handle.signal.aborted) return false;
        // 现解析会话：切人格后 activeConversationIdOf 给出的是新会话，结果仍落当前会话
        let target: ConversationId = api.conversationId;
        try {
          target = (await deps.activeConversationIdOf?.(chatKey)) ?? api.conversationId;
        } catch {
          // 解析失败回落发起会话
        }
        if (handle.signal.aborted) return false;
        await deliverOutbound(target, payload);
        return true;
      };

      const failurePayloadOf = (failure: CodingTurnFailure): OutboundPayload => ({
        items: [
          failure.reason === "empty_answer"
            ? say("coding_dispatch_empty")
            : say("coding_dispatch_failed", { reason: dispatchReasonOf(say, failure.reason) }),
        ],
        quote: true,
        ...(anchorId !== undefined ? { quoteId: anchorId, quoteForce: true } : {}),
        at: now(),
        key: `${keyBase}-failed`,
      });

      void (async () => {
        const startedAt = now();
        const outcomeOf = (
          status: "ok" | "failed" | "aborted",
          summary: string,
          usage: readonly SubagentUsageEntry[],
          error?: string,
        ): SubagentOutcome => ({
          status,
          summary,
          verifiedUrls: [],
          mediaPaths: [],
          usage,
          ...(error !== undefined ? { error } : {}),
          steps: 0,
          durationMs: now() - startedAt,
        });
        /** 运行器一返回就记下用量：最终出站异常时也原样交给 settle，不因出站失败丢账。 */
        let observedUsage: readonly SubagentUsageEntry[] = [];
        let outcome: SubagentOutcome = outcomeOf("aborted", "", []);
        try {
          const result = await executeAndDeliverCodingTurn(
            {
              chatKey,
              prompt: task,
              // 宿主上下文信封：本轮引用原文复用 [引用消息] 块（只在同步阶段抓一次，原轮收尾后登记即清空）；近期原话走独立参考段。brief / prompt 绝不被信封污染
              ...(envelope?.quotedText ? { quoted: { text: envelope.quotedText } } : {}),
              ...(envelope?.recentMessages ? { recentMessages: envelope.recentMessages } : {}),
              // fail-closed：task 是主鱼写的模型文本，不作用户原话 URL 凭据；只有 search / browser 显式核验的 verifiedUrls 可出站
              allowedUrlSourceText: "",
              ...(refs.length > 0 ? { ownImages: refs } : {}),
              signal: handle.signal,
              keyBase,
              ...(anchorId !== undefined ? { quoteId: anchorId, statusMessageId: anchorId } : {}),
              footer: say("coding_dispatch_card_footer"),
              skipRecordUsage: true,
              onUsageObserved: (usage) => {
                observedUsage = usage;
              },
              onEpochPrepared: (epoch) => {
                activeEpoch = epoch;
              },
              failurePayloadOf,
            },
            { ...host, prompts: deps.prompts, deliver },
          );
          if (result.status === "delivered") {
            // 派单不回注主鱼，summary 只进 job_control 列表 / 日志
            outcome = outcomeOf("ok", cleanUpstreamText(result.text, [], CODING_DISPATCH_FAILURE_MAX) || say("coding_dispatch_accepted"), result.usage);
          } else if (result.status === "failed") {
            const failureText =
              result.failure?.items[0]
              ?? (result.error === "empty_answer"
                ? say("coding_dispatch_empty")
                : say("coding_dispatch_failed", { reason: dispatchReasonOf(say, reasonKeyOf(result.error)) }));
            outcome = outcomeOf("failed", failureText, result.usage, result.error);
          } else {
            outcome = outcomeOf("aborted", "", result.usage);
          }
        } catch (err) {
          if (handle.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            outcome = outcomeOf("aborted", "", observedUsage);
          } else {
            const failureText = say("coding_dispatch_failed", { reason: dispatchReasonOf(say, reasonKeyOf(err instanceof Error ? err.message : undefined)) });
            // 异常兜底：只尝试一次失败投递，投递自身出错吞掉（零出站也收口）
            try {
              await deliver("failure", {
                items: [failureText],
                quote: true,
                ...(anchorId !== undefined ? { quoteId: anchorId, quoteForce: true } : {}),
                at: now(),
                key: `${keyBase}-failed`,
              });
            } catch {
              // 失败投递失败也不阻塞收口
            }
            outcome = outcomeOf("failed", failureText, observedUsage, reasonKeyOf(err instanceof Error ? err.message : undefined));
          }
        } finally {
          if (watchdog !== undefined) clearTimeout(watchdog);
          handle.signal.removeEventListener("abort", onAbort);
          releaseLockOnce();
          try {
            await handle.settle(outcome, "none");
          } catch (err) {
            logSubagentCrash(CODING_DISPATCH_KIND, err);
          }
          try {
            deps.onCodingJobSettled?.({
              conversationId: convKey,
              jobId,
              chatKey,
              status: outcome.status,
              ...(outcome.status === "failed" ? { failure: outcome.summary } : {}),
            });
          } catch (err) {
            logSubagentCrash(CODING_DISPATCH_KIND, err);
          }
        }
      })().catch((err: unknown) => logSubagentCrash(CODING_DISPATCH_KIND, err));

      return {
        output: [{ type: "text", text: say("coding_dispatch_accepted") }],
      };
    },
  });
}
