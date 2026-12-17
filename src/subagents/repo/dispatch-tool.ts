/**
 * `dispatch_repo` 派单入口（Spec §2.2 / §3.3，Plan Wave 3 Task 10）：主鱼同步受理 → 代码助理子代理（`./index.ts` 的
 * `runRepoSubagent`）后台查仓库 / 写草稿 → 结论异步回注主鱼开新轮。**仅主人可用。**
 *
 * 注册闸（工厂期）：未配置任何平台主人（hasAnyMasterConfigured === false）直接返回 undefined，工具面里根本没有它；
 * 宿主没注入 AsyncJobCoordinator 同样不注册。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起子代理）：
 *   1. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（取不到 round 就拿不到 trigger）；
 *   2. 主人闸（先于参数校验与一切资源占用）：triggerOf(round) 同步冻结并经 isTriggeredByMaster 机械核对——
 *      非主人、无 trigger、subagent_result 回注轮一律 fs_locked，不入队、不启动子代理；内核执行期还会用这份冻结副本二次核对；
 *   3. 参数：task 去首尾空白后非空且 ≤4000 字（Spec §2.2 精确 Schema `{ task: string }`）；
 *   4. 模型链：repoChainOf(conversationId) 非空（宿主经 resolveSubagentModelChain(…, "repo") 预解析）；
 *   5. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "repo") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回 dispatch_repo_accepted，由主鱼本轮自行 say_words 告知主人（不触发 onLongWork）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功 / 失败：settle(outcome, "inject") 由协调器在会话空闲时回注主鱼开新轮（结论 + /tmp/yugang 草稿路径 / 失败原因）；
 *   - 停机 / cancel：settle(outcome, "none")，不回注。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；回执文案逐 key 字面取（prompt 审查的死文案扫描
 * 只认 messages["…"] 这种写法），缺 key 退化成 key 名——与其它工具 `messages["x"] ?? "x"` 的容错一致。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { loadAgentBundle, renderTemplate } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import { parseChatAddress } from "../../channel/address.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import { hasAnyMasterConfigured, isTriggeredByMaster } from "../../tools/fs-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentModelRef } from "../types.ts";
import { REPO_SUBAGENT_FAILURE_MAX, REPO_SUBAGENT_KIND, REPO_SUBAGENT_TIMEOUT_MS, runRepoSubagent, type RepoSubagentResult } from "./index.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchRepoArgs {
  task: string;
}

export const REPO_DISPATCH_TASK_MAX = 4000;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const REPO_DISPATCH_JOB_TIMEOUT_MS = REPO_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** chatKey 解析不出合法会话地址时的同步回执 key（文案表暂无此键则回落内联文案，绝不裸吐 key 给模型）。 */
const CHAT_UNKNOWN_KEY = "dispatch_repo_chat_unknown";
const CHAT_UNKNOWN_TEXT = "拿不到当前会话归属，暂时不能派仓库任务";

export interface RepoJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: "ok" | "failed" | "aborted";
  /** 失败回注摘要（已脱敏清洗）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝或不注册）。 */
export interface DispatchRepoExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** conversationId → 该会话生效的 repo 角色有序候选链（已去重）。 */
  repoChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onRepoJobSettled?: (event: RepoJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
}

export type DispatchRepoDeps = ToolPackageDeps & DispatchRepoExtraDeps;

export function createDispatchRepoTool(manifest: ToolManifest, deps: DispatchRepoDeps): ToolRegistration | undefined {
  // 注册闸：没有任何平台的主人就不该有这个工具（与 read / grep / tree / write 同款）；宿主没注入协调器也不注册
  if (!hasAnyMasterConfigured(deps)) return undefined;
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "repo");
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string =>
    renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchRepoArgs>(manifest),
    execute: async (args, api, context) => {
      // 1. 轮次：拿不到 round 就取不到本轮 trigger，不派单
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      if (round === undefined) throw new Error(say("dispatch_repo_round_missing"));

      // 2. 主人闸（同步、先于参数校验与一切资源占用）：trigger 同步冻结，原轮收尾后回调清空也只认这份副本
      const convKey = String(api.conversationId);
      const trigger = deps.triggerOf?.(round);
      if (trigger === undefined || !isTriggeredByMaster(deps, convKey, trigger)) throw new Error(say("fs_locked"));

      // 3. 参数
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("dispatch_repo_task"));
      if (task.length > REPO_DISPATCH_TASK_MAX) throw new Error(say("dispatch_repo_task_long"));

      // 4. 模型链
      const candidates = deps.repoChainOf?.(convKey) ?? [];
      if (candidates.length === 0 || !deps.models) throw new Error(say("dispatch_repo_no_model"));

      // 5. 并发槽：同群同 kind 单飞；停机后拒绝
      // 5. 并发槽：同群同 kind 单飞；停机后拒绝。会话归属必须解析出合法三段式 chatKey（platform:kind:id）：
      //    未登记会话 / 宿主未注入 / 吐回裸 conversationId 一律 fail-closed 拒单，绝不回退裸 conversationId（回注会新建幽灵群会话）
      const chatKey = deps.chatKeyOf?.(convKey);
      if (typeof chatKey !== "string" || parseChatAddress(chatKey) === undefined) {
        const text = say(CHAT_UNKNOWN_KEY);
        throw new Error(text === CHAT_UNKNOWN_KEY ? CHAT_UNKNOWN_TEXT : text);
      }
      let handle: ReturnType<typeof coordinator.enqueue>;
      try {
        handle = coordinator.enqueue({
          chatKey,
          kind: REPO_SUBAGENT_KIND,
          brief: task.slice(0, BRIEF_MAX),
          ...(trigger.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
          timeoutMs: REPO_DISPATCH_JOB_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof AsyncJobBusyError) {
          throw new Error(say(error.reason === "slot_busy" ? "dispatch_repo_inflight" : "dispatch_repo_group_busy"));
        }
        if (error instanceof AsyncJobsStoppedError) throw new Error(say("dispatch_repo_stopped"));
        throw error;
      }
      const jobId = handle.jobId;
      const models = deps.models;
      const circuit = deps.modelCircuit;

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let result: RepoSubagentResult;
        try {
          result = await runRepoSubagent({
            conversationId: convKey,
            jobId,
            task,
            trigger,
            signal: handle.signal,
            deps,
            systemPrompt: bundle.systemPrompt,
            specs: bundle.tools,
            models: models as never,
            ...(circuit ? { circuit } : {}),
            candidates,
          });
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          const failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], REPO_SUBAGENT_FAILURE_MAX) || say("dispatch_repo_no_output");
          result = {
            outcome: { status: "failed", summary: failure, verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
            failure,
          };
        }
        const { outcome } = result;
        try {
          await handle.settle(outcome, outcome.status === "aborted" ? "none" : "inject");
        } finally {
          try {
            deps.onRepoJobSettled?.({
              conversationId: convKey,
              jobId,
              status: outcome.status,
              ...(result.failure !== undefined ? { failure: result.failure } : {}),
            });
          } catch {
            // 观察回调异常不影响收尾
          }
        }
      })().catch((error: unknown) => {
        console.error(`[fish] repo subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
      });

      return { output: [{ type: "text", text: say("dispatch_repo_accepted") }] };
    },
  });
}
