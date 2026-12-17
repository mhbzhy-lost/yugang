/**
 * `dispatch_meme_ingest` 派单入口（Plan 2026-12-17 Wave 1 Group A / Task 3）：主鱼同步受理 → Clean 多轮表情包管理子代理
 * （`./index.ts` 的 `runMemeIngestSubagent`：9 个内部工具看图 / 查库 / 查梗 / 打标 / 入库 / 改标 / 删图）后台跑 →
 * 结果异步回注主鱼开新轮。
 *
 * 注册闸（工厂期）：宿主没注入 AsyncJobCoordinator 不注册；`loadAgentBundle(agentsRoot, "meme-ingest")` 缺文件 / 空文件
 * 直接拒启（与 loadAgentBundle 同口径）。不再看主人 / gifAutoCollect：群友收本轮图与纯查库改标都走得通。
 *
 * 同步阶段（零网络、任何一步失败都不占槽、不起子代理）：
 *   1. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（取不到 round 就拿不到 trigger 与本轮媒体凭据）；
 *   2. 参数：task 去首尾空白后非空且 ≤2000 字（Spec §2.2 精确 Schema `{ task, refs?, fromInbox? }`）；refs ≤50；
 *   3. **权限矩阵**（trigger 同步冻结；原轮收尾后回调清空也只认这份副本）：
 *      `fromInbox: true` 必须主人；非主人的每个 ref 必须是本轮真实附过的 `inbound/<file>`（`roundMediaRefsOf(round) ??
 *      gifRefsOf(round)` 机械凭据，图片 / 动图都行，不受 gifAutoCollect 限制）；空 refs（纯查库改标）人人可派；
 *   4. 显式 refs 围栏：只认 `inbound/<file>` 或 `meme-inbox/<file>` 单层图片（lstat / realpath / 大小 / 文件头）；
 *   5. 会话归属必须解析出合法三段式 chatKey（platform:kind:id），解析不出复用「拿不到当前会话」回执 fail-closed 拒单；
 *      模型面 / 候选链缺失也在这里拒（占槽之前，不留幽灵在途任务）；
 *   6. 原话快照：`recentMessagesOf(chatKey, 15)` 在入队前同步拿（入队后原话簿可能已经翻页），只进子代理 user 任务帧；
 *   7. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "meme_ingest") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回回执，由主鱼本轮自行 say_words 告知（不触发 onLongWork）。后台任务拥有独立生命周期（协调器的 signal +
 * 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功 / 失败：settle(outcome, "inject") 由协调器在会话空闲时回注结果；
 *   - 停机 / cancel：settle(outcome, "none")，不回注；
 *   - `finally` 统一 `clearMemeImportJob(jobId)`：清单绝不跨任务存活。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；系统提示词与工具声明唯一来自
 * `agents/meme-ingest/{system.md,tools.json}`；回执文案逐 key 字面取，缺 key 退化成 key 名。
 */
import { extname, relative, resolve, sep } from "node:path";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { loadAgentBundle, renderTemplate } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { parseChatAddress } from "../../channel/address.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { checkMemeSource, MEME_EXT } from "../../media/meme-store.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import { isTriggeredByMaster } from "../../tools/fs-shared.ts";
import type { ConversationSnapshotSource } from "../fork-context.ts";
import type { SubagentModelRef, SubagentOutcome } from "../types.ts";
import type { describeImage } from "../../media/describe.ts";
import { MEME_IMPORT_MAX, clearMemeImportJob, registerMemeImportJob } from "../../tools/meme_import/shared.ts";
import { MEME_INGEST_AGENT_NAME, MEME_INGEST_RECENT_LINES, MEME_INGEST_SUBAGENT_KIND, MEME_INGEST_TIMEOUT_MS, runMemeIngestSubagent } from "./index.ts";
import { normalizeMemeIngestRef } from "./tools.ts";

export {
  MEME_MANAGER_MASTER_ONLY_TOOLS,
  MEME_MANAGER_TOOL_NAMES,
  createMemeManagerTools,
  normalizeMemeIngestRef,
  type MemeManagerToolName,
  type MemeManagerToolTracker,
  type MemeManagerTools,
} from "./tools.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchMemeIngestArgs {
  task: string;
  refs?: string[];
  fromInbox?: boolean;
}

export const MEME_INGEST_DISPATCH_TASK_MAX = 2000;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const MEME_INGEST_DISPATCH_JOB_TIMEOUT_MS = MEME_INGEST_TIMEOUT_MS + 60_000;
/** 失败回注摘要上限（码点），清洗后生效。 */
export const MEME_INGEST_FAILURE_MAX = 500;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** 本地引用允许的顶层目录（单层文件，不接受子目录）。 */
const REF_DIRS: ReadonlySet<string> = new Set(["inbound", "meme-inbox"]);

export interface MemeIngestJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: "ok" | "failed" | "aborted";
  readonly added: readonly string[];
  readonly duplicates: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
  readonly failed: readonly { readonly ref: string; readonly reason: string }[];
  /** 失败回注摘要（运行器级错误）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/**
 * 派单入口比工具包依赖多出来的宿主能力（并入 ToolPackageDeps；全部可选，缺即机械拒绝或不注册）。
 * 带 deprecated 的三个是 Wave 0 Context-Fork 时代的字段：Clean 子代理不再使用，仅为 src/tools/types.ts 的类型索引保留，
 * 待 Wave 2 随 ToolPackageDeps 一并清理。
 */
export interface DispatchMemeIngestExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control / 其它 dispatch_* 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** @deprecated Clean 子代理不抓会话快照。 */
  roundConversationOf?: (roundId: unknown) => ConversationSnapshotSource | undefined;
  /** @deprecated Clean 子代理不读会话前缀，换页不影响派单。 */
  isCompactingOf?: (conversationId: string) => boolean;
  /** roundId → 本轮真实附过的 inbound GIF 引用（非主人路径「本轮」凭据的回落源；优先 roundMediaRefsOf）。 */
  gifRefsOf?: (roundId: unknown) => readonly string[] | undefined;
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onMemeIngestJobSettled?: (event: MemeIngestJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
  /** @deprecated 看图由子代理自己调 look；保留类型索引。 */
  prepareBatch?: (refs: readonly string[], mode: "inline" | "caption", signal: AbortSignal, context: Record<string, unknown>) => Promise<unknown[]>;
  /** 看图实现注入缝（测试 / 排障）；缺省子代理内走 describeImage。 */
  memeDescribeImage?: typeof describeImage;
}

export type DispatchMemeIngestDeps = ToolPackageDeps & DispatchMemeIngestExtraDeps;

/**
 * 显式 ref 围栏：媒体目录内 `inbound/<file>` 或 `meme-inbox/<file>` 的真实图片文件（单层、图片后缀、
 * lstat / realpath / 大小 / 文件头全过）。返回规整后的相对路径；任何一环不过返回 undefined。
 */
export function fenceMemeIngestRef(root: string, rawRef: string, maxBytes: number): string | undefined {
  const ref = normalizeMemeIngestRef(rawRef);
  if (!ref) return undefined;
  const full = resolve(root, ref);
  if (!full.startsWith(root + sep)) return undefined;
  const rel = relative(root, full).split(sep).join("/");
  const slash = rel.indexOf("/");
  if (slash <= 0 || rel.indexOf("/", slash + 1) >= 0) return undefined;
  if (!REF_DIRS.has(rel.slice(0, slash))) return undefined;
  if (!MEME_EXT.has(extname(rel).toLowerCase())) return undefined;
  return checkMemeSource(root, rel, maxBytes).ok ? rel : undefined;
}

/** 本轮真实附过的 inbound 引用集合（规整后）：优先 roundMediaRefsOf（任意图片 / 动图），宿主没注入时回落 gifRefsOf。 */
function roundMediaRefsOf(deps: DispatchMemeIngestDeps, round: unknown): Set<string> {
  const refs = deps.roundMediaRefsOf?.(round) ?? deps.gifRefsOf?.(round) ?? [];
  return new Set(refs.map(normalizeMemeIngestRef));
}

/** 失败兜底回注：子代理进程级异常（运行器内部全 catch，这里只是保险）脱敏清洗 ≤500 字。 */
function crashFailureOf(error: unknown, say: (key: string, vars?: Record<string, string>) => string): string {
  return cleanUpstreamText(error instanceof Error ? error.message : String(error), [], MEME_INGEST_FAILURE_MAX) || say("dispatch_meme_ingest_no_output");
}

export function createDispatchMemeIngestTool(manifest: ToolManifest, deps: DispatchMemeIngestDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件直接抛错拒启，与其它 Clean 子代理同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, MEME_INGEST_AGENT_NAME);
  const root = resolve(deps.mediaRoot);
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const messages: Readonly<Record<string, string>> = { ...deps.prompts.messages, ...manifest.messages };
  const say = (key: string, vars: Record<string, string> = {}): string => renderTemplate(messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchMemeIngestArgs>(manifest),
    execute: async (args, api, context) => {
      const convKey = String(api.conversationId);

      // 1. 轮次：拿不到 round 就取不到本轮 trigger 与媒体凭据，不派单
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      if (round === undefined) throw new Error(say("dispatch_meme_ingest_round_missing"));

      // 2. 参数
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("dispatch_meme_ingest_task"));
      if (task.length > MEME_INGEST_DISPATCH_TASK_MAX) throw new Error(say("dispatch_meme_ingest_task_long"));
      const fromInbox = args.fromInbox === true;
      const rawRefs = (Array.isArray(args.refs) ? args.refs : [])
        .filter((ref): ref is string => typeof ref === "string")
        .map(normalizeMemeIngestRef)
        .filter((ref) => ref.length > 0);
      if (rawRefs.length > MEME_IMPORT_MAX) throw new Error(say("dispatch_meme_ingest_refs_many", { max: String(MEME_IMPORT_MAX) }));

      // 3. 权限矩阵（trigger 同步冻结）
      const trigger = deps.triggerOf?.(round);
      const byMaster = isTriggeredByMaster(deps, convKey, trigger);
      if (!byMaster) {
        if (fromInbox) throw new Error(say("dispatch_meme_ingest_master"));
        if (rawRefs.length > 0) {
          const roundRefs = roundMediaRefsOf(deps, round);
          const strangers = rawRefs.filter((ref) => !(ref.startsWith("inbound/") && roundRefs.has(ref)));
          if (strangers.length > 0) throw new Error(say("dispatch_meme_ingest_not_this_round", { refs: strangers.join("、") }));
        }
      }

      // 4. 显式 refs 围栏（fromInbox 的目录扫描由子代理的 meme_inbox_scan 现扫现登记）
      const refs: string[] = [];
      for (const rawRef of rawRefs) {
        const ref = fenceMemeIngestRef(root, rawRef, maxBytes);
        if (ref === undefined) throw new Error(say("dispatch_meme_ingest_ref_bad", { ref: rawRef }));
        if (!refs.includes(ref)) refs.push(ref);
      }

      // 5. 会话归属：解析不出合法三段式 chatKey 一律 fail-closed，绝不回退裸 conversationId
      const chatKey = deps.chatKeyOf?.(convKey);
      if (typeof chatKey !== "string" || parseChatAddress(chatKey) === undefined) throw new Error(say("dispatch_meme_ingest_no_conv"));
      // 模型面缺失必须在占槽与登记清单之前同步拒绝：否则抛错后槽位与 jobId 清单已留下（幽灵在途任务）
      const models = deps.models;
      if (!models) throw new Error(say("dispatch_meme_ingest_no_model"));
      const candidates: readonly SubagentModelRef[] = deps.memeChainOf?.(convKey) ?? deps.researchChainOf?.(convKey) ?? [];
      if (candidates.length === 0) throw new Error(say("dispatch_meme_ingest_no_model"));

      // 6. 原话快照：必须在入队前同步拿（入队后原话簿可能已经翻页），只进子代理 user 任务帧
      const recentMessages = [...(deps.recentMessagesOf?.(chatKey, MEME_INGEST_RECENT_LINES) ?? [])];

      // 7. 并发槽：同群同 kind 单飞；停机后拒绝
      let handle: ReturnType<typeof coordinator.enqueue>;
      try {
        handle = coordinator.enqueue({
          chatKey,
          kind: MEME_INGEST_SUBAGENT_KIND,
          brief: task.slice(0, BRIEF_MAX),
          ...(trigger?.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
          timeoutMs: MEME_INGEST_DISPATCH_JOB_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof AsyncJobBusyError) {
          throw new Error(say(error.reason === "slot_busy" ? "dispatch_meme_ingest_inflight" : "dispatch_meme_ingest_group_busy"));
        }
        if (error instanceof AsyncJobsStoppedError) throw new Error(say("dispatch_meme_ingest_stopped"));
        throw error;
      }
      const jobId = handle.jobId;
      // 显式 refs 的 jobId 清单同步登记（可观测：任务期宿主据此知道本批授权了哪些 ref）；fromInbox 由子代理扫描后登记
      if (refs.length > 0) registerMemeImportJob(jobId, refs);

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let result: Awaited<ReturnType<typeof runMemeIngestSubagent>>;
        try {
          result = await runMemeIngestSubagent({
            conversationId: convKey,
            jobId,
            task,
            refs,
            fromInbox,
            isMaster: byMaster,
            signal: handle.signal,
            deps,
            messages,
            systemPrompt: bundle.systemPrompt,
            specs: bundle.tools,
            models: models as never,
            ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
            candidates,
            recentMessages,
            ...(deps.memeDescribeImage !== undefined ? { describe: deps.memeDescribeImage } : {}),
          });
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          const failure = crashFailureOf(error, say);
          result = {
            outcome: { status: "failed", summary: failure, verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0, error: failure },
            failure,
            tracker: { added: [], updated: [], removed: [], duplicates: [], failed: [] },
          };
        }
        const { tracker, failure } = result;
        const outcome: SubagentOutcome = result.outcome;
        try {
          await handle.settle(outcome, outcome.status === "aborted" ? "none" : "inject");
        } finally {
          clearMemeImportJob(jobId);
          try {
            deps.onMemeIngestJobSettled?.({
              conversationId: convKey,
              jobId,
              status: outcome.status,
              added: tracker.added,
              duplicates: tracker.duplicates,
              updated: tracker.updated,
              removed: tracker.removed,
              failed: tracker.failed,
              ...(failure !== undefined ? { failure } : {}),
            });
          } catch {
            // 观察回调异常不影响收尾
          }
        }
      })().catch((error: unknown) => {
        console.error(`[fish] meme-ingest subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
        clearMemeImportJob(jobId);
      });

      return {
        output: [{
          type: "text",
          text: fromInbox
            ? say("dispatch_meme_ingest_accepted_inbox")
            : refs.length > 0
              ? say("dispatch_meme_ingest_accepted", { count: String(refs.length) })
              : say("dispatch_meme_ingest_accepted_lookup"),
        }],
      };
    },
  });
}
