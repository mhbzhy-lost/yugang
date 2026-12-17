/**
 * `dispatch_meme_ingest` 派单入口（Spec §2.2 / §3.2，Plan Wave 4 Task 11）：主鱼同步受理 → Context-Fork 表情包入库子代理
 * （`./index.ts` 的 `runMemeIngestSubagent`）后台分批打标入库 → 入库汇总异步回注主鱼开新轮。
 *
 * 注册闸（工厂期）：宿主没注入 AsyncJobCoordinator 不注册；既没配任何平台主人、`gifAutoCollect` 又关着也不注册
 * （两条入口路径都走不通，工具面里根本没有它）。
 *
 * 同步阶段（零网络、任何一步失败都不占槽、不起子代理）：
 *   1. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（取不到 round 就拿不到 trigger 与本轮 GIF 凭据）；
 *   2. 换页避让：`isCompactingOf(conversationId)` 为真同步拒绝 `subagent_busy_compacting`（换页期间快照前缀即将失效）；
 *   3. 参数：task 去首尾空白后非空且 ≤2000 字（Spec §2.2 精确 Schema `{ task, refs?, fromInbox? }`）；
 *   4. **双态入口硬闸**：
 *      ① `fromInbox: true` 或任一 ref 非本轮 `inbound/*.gif` 形态 → 必须 `isTriggeredByMaster`（非主人 / 无 trigger /
 *         subagent_result 回注轮一律拒，不入队）；
 *      ② `gifAutoCollect` 开启且 refs 全部是本轮真实附过的 `inbound/*.gif`（`gifRefsOf(round)` 机械凭据）→ 允许非主人
 *         自动收录；开关关闭或 ref 不在本轮 → 拒；
 *   5. 显式 refs 围栏：只认 `inbound/<file>` 或 `meme-inbox/<file>` 单层图片（lstat / realpath / 大小 / 文件头），≤50 张；
 *   6. **完整前缀蹭缓存**：在当轮调用栈内同步 `captureForkSnapshot(roundConversationOf(round), context)`（已剥离未完成尾部），
 *      后台 Fork 严格以 `[...trimmedMessages, task]` 直传 `streamSimple`，不重传 `systemPrompt` / `tools`；
 *   7. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "meme_ingest") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回 dispatch_meme_ingest_accepted，由主鱼本轮自行 say_words 告知（不触发 onLongWork）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功 / 失败：settle(outcome, "inject") 由协调器在会话空闲时回注入库汇总；
 *   - 停机 / cancel：settle(outcome, "none")，不回注；
 *   - `finally` 统一 `clearMemeImportJob(jobId)`：清单绝不跨任务存活。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；Fork 模板唯一来自 `agents/meme-ingest/fork.md`
 * （`loadAgentForkTemplate`，工厂期读一次，缺文件 / 空文件直接拒启）；回执文案逐 key 字面取，缺 key 退化成 key 名。
 */
import { extname, relative, resolve, sep } from "node:path";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { loadAgentForkTemplate, renderTemplate } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { parseChatAddress } from "../../channel/address.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { checkMemeSource, MEME_EXT } from "../../media/meme-store.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import { hasAnyMasterConfigured, isTriggeredByMaster } from "../../tools/fs-shared.ts";
import { MEME_IMPORT_MAX, clearMemeImportJob, registerMemeImportJob } from "../../tools/meme_import/shared.ts";
import { captureForkSnapshot, ForkContextError, type ConversationSnapshotSource } from "../fork-context.ts";
import type { SubagentOutcome } from "../types.ts";
import {
  MEME_INGEST_SUBAGENT_KIND,
  MEME_INGEST_TIMEOUT_MS,
  normalizeMemeIngestRef,
  runMemeIngestSubagent,
  type MemeIngestResult,
  type MemeIngestPrepareBatch,
} from "./index.ts";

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
  readonly failed: readonly { readonly ref: string; readonly reason: string }[];
  /** 失败回注摘要（运行器级错误）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝或不注册）。 */
export interface DispatchMemeIngestExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control / 其它 dispatch_* 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** roundId → 正在跑这一轮的会话只读快照源（captureForkSnapshot 需要 context / agent 两个只读视图）。 */
  roundConversationOf?: (roundId: unknown) => ConversationSnapshotSource | undefined;
  /** 会话是否正在换页（compactQueue.isCompacting）：为真同步拒绝 subagent_busy_compacting。 */
  isCompactingOf?: (conversationId: string) => boolean;
  /** roundId → 本轮真实附过的 inbound GIF 引用（gifAutoCollect 非主人路径的「本轮」机械凭据）。 */
  gifRefsOf?: (roundId: unknown) => readonly string[] | undefined;
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onMemeIngestJobSettled?: (event: MemeIngestJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
  /** 取图 / 图注实现注入缝（测试与排障用）；缺省走 prepareMemeIngestBatch（inline 压缩 / vision 图注）。 */
  prepareBatch?: MemeIngestPrepareBatch;
}

export type DispatchMemeIngestDeps = ToolPackageDeps & DispatchMemeIngestExtraDeps;

/** `inbound/<file>.gif` 形态（大小写不敏感后缀）；只是形状判定，围栏与「本轮」核对在后面。 */
export function isInboundGifRef(ref: string): boolean {
  return ref.startsWith("inbound/") && !ref.slice("inbound/".length).includes("/") && ref.toLowerCase().endsWith(".gif");
}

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

/** 失败回注摘要：运行器级错误（子代理未产出任何可入库结果时）脱敏清洗 ≤500 字。 */
function failureOf(outcome: SubagentOutcome, say: (key: string) => string): string | undefined {
  if (outcome.status !== "failed") return undefined;
  const noOutput = say("dispatch_meme_ingest_no_output");
  return cleanUpstreamText(outcome.error ?? noOutput, [], MEME_INGEST_FAILURE_MAX) || noOutput;
}

export function createDispatchMemeIngestTool(manifest: ToolManifest, deps: DispatchMemeIngestDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 注册闸：两条入口路径（主人 / gifAutoCollect 非主人动图）都走不通就不该有这个工具
  if (!hasAnyMasterConfigured(deps) && !(deps.gifAutoCollect?.() ?? false)) return undefined;
  // Fork 模板在工厂期读一次（缺文件 / 空文件直接抛错拒启，与 loadAgentBundle 同口径）
  const template = loadAgentForkTemplate(deps.agentsRoot ?? AGENTS_ROOT, "meme-ingest");
  const root = resolve(deps.mediaRoot);
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string =>
    renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchMemeIngestArgs>(manifest),
    execute: async (args, api, context) => {
      const convKey = String(api.conversationId);

      // 1. 轮次：拿不到 round 就取不到本轮 trigger 与 GIF 凭据，不派单
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      if (round === undefined) throw new Error(say("dispatch_meme_ingest_round_missing"));

      // 2. 换页避让：换页期间整页即将 reset，此刻抓的前缀马上作废，同步拒绝
      if (deps.isCompactingOf?.(convKey) === true) throw new Error(say("subagent_busy_compacting"));

      // 3. 参数
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("dispatch_meme_ingest_task"));
      if (task.length > MEME_INGEST_DISPATCH_TASK_MAX) throw new Error(say("dispatch_meme_ingest_task_long"));
      const fromInbox = args.fromInbox === true;
      const rawRefs = (Array.isArray(args.refs) ? args.refs : [])
        .filter((ref): ref is string => typeof ref === "string")
        .map(normalizeMemeIngestRef)
        .filter((ref) => ref.length > 0);
      if (rawRefs.length > MEME_IMPORT_MAX) throw new Error(say("dispatch_meme_ingest_refs_many", { max: String(MEME_IMPORT_MAX) }));

      // 4. 双态入口硬闸（trigger 同步冻结；原轮收尾后回调清空也只认这份副本）
      const trigger = deps.triggerOf?.(round);
      const byMaster = isTriggeredByMaster(deps, convKey, trigger);
      if (!byMaster) {
        const gifOnly = rawRefs.length > 0 && rawRefs.every(isInboundGifRef);
        if (fromInbox || !gifOnly) throw new Error(say("dispatch_meme_ingest_master"));
        if (!(deps.gifAutoCollect?.() ?? false)) throw new Error(say("dispatch_meme_ingest_master"));
        const roundGifs = new Set(deps.gifRefsOf?.(round) ?? []);
        const strangers = rawRefs.filter((ref) => !roundGifs.has(ref));
        if (strangers.length > 0) throw new Error(say("dispatch_meme_ingest_not_this_round", { refs: strangers.join("、") }));
      }
      if (!fromInbox && rawRefs.length === 0) throw new Error(say("dispatch_meme_ingest_refs"));

      // 5. 显式 refs 围栏（fromInbox 的目录扫描在后台确定性完成）
      const refs: string[] = [];
      for (const rawRef of rawRefs) {
        const ref = fenceMemeIngestRef(root, rawRef, maxBytes);
        if (ref === undefined) throw new Error(say("dispatch_meme_ingest_ref_bad", { ref: rawRef }));
        if (!refs.includes(ref)) refs.push(ref);
      }

      // 6. 完整前缀快照：必须在当轮调用栈内同步抓（ctx 过期后不可再用）
      const conv = deps.roundConversationOf?.(round);
      if (!conv) throw new Error(say("dispatch_meme_ingest_no_conv"));
      // 模型面缺失必须在占槽与登记清单之前同步拒绝：否则抛错后槽位与 jobId 清单已留下（幽灵在途任务）
      const models = deps.models;
      if (!models) throw new Error(say("dispatch_meme_ingest_no_model"));
      let snapshot;
      try {
        snapshot = await captureForkSnapshot(conv, context as Context);
      } catch (error) {
        if (error instanceof ForkContextError) throw new Error(say("dispatch_meme_ingest_no_model"));
        throw error;
      }

      // 7. 并发槽：同群同 kind 单飞；停机后拒绝
      // 7. 并发槽：同群同 kind 单飞；停机后拒绝。会话归属必须解析出合法三段式 chatKey（platform:kind:id）：解析不出
      //    （未登记会话 / 宿主未注入 / 吐回裸 conversationId）复用「拿不到当前会话」回执 fail-closed 拒单，绝不回退裸 conversationId
      const chatKey = deps.chatKeyOf?.(convKey);
      if (typeof chatKey !== "string" || parseChatAddress(chatKey) === undefined) throw new Error(say("dispatch_meme_ingest_no_conv"));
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
      // 显式 refs 的 jobId 清单同步登记（后台校验模型输出的 ref 必须落在清单内）；fromInbox 由后台扫描后登记
      if (refs.length > 0) registerMemeImportJob(jobId, refs);

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let result: MemeIngestResult;
        try {
          result = await runMemeIngestSubagent({
            conversationId: convKey,
            jobId,
            task,
            ...(fromInbox ? { fromInbox: true } : { refs }),
            snapshot,
            signal: handle.signal,
            deps,
            models: models as never,
            template,
            // 兼容两种字段名：ToolPackageDeps.prepareMemeIngestBatch（宿主注入缝）与 DispatchMemeIngestDeps.prepareBatch（测试注入，优先）
            ...(deps.prepareBatch || deps.prepareMemeIngestBatch ? { prepareBatch: deps.prepareBatch ?? deps.prepareMemeIngestBatch! } : {}),
          });
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          const failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], MEME_INGEST_FAILURE_MAX) || say("dispatch_meme_ingest_no_output");
          result = {
            outcome: { status: "failed", summary: "", verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0, error: failure },
            added: [], duplicates: [], failed: [], batches: 0,
          };
        }
        // 失败时 summary 改写为清洗后的错误摘要（可直接交给协调器回注）；ok 的 summary 是宿主渲染的入库汇总
        const failure = failureOf(result.outcome, say);
        const outcome: SubagentOutcome = failure !== undefined ? { ...result.outcome, summary: failure } : result.outcome;
        try {
          await handle.settle(outcome, outcome.status === "aborted" ? "none" : "inject");
        } finally {
          clearMemeImportJob(jobId);
          try {
            deps.onMemeIngestJobSettled?.({
              conversationId: convKey,
              jobId,
              status: outcome.status,
              added: result.added,
              duplicates: result.duplicates,
              failed: result.failed,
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
          text: say("dispatch_meme_ingest_accepted", {
            count: fromInbox ? "…" : String(refs.length),
          }),
        }],
      };
    },
  });
}
