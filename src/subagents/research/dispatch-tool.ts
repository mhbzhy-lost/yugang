/**
 * `dispatch_research` 派单入口（Spec §2.2 / §3.3，Plan Wave 3 Task 7；Review Focus #4 的 seen-links 跨子代理防洗白）：
 * 主鱼同步受理 → 调研子代理（`./index.ts` 的 `runResearchSubagent`）后台查资料 → 完成后经 AsyncJobCoordinator 回注主鱼开新轮。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起调研）：
 *   1. 参数：task 去首尾空白后非空且 ≤2000 字；urls 可选、≤5 条、逐条过 `validateBrowserUrl`（公网 http/https，
 *      内网 / 容器名 / 非 HTTP 协议一律拒）。urls 只渲染进任务帧供模型优先访问，**不**进 seen-links——
 *      链接能否放行只看浏览器实际核验的 verifiedFinalUrls；
 *   2. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（回注轮要引用原请求，无法快照轮次就不派单）；
 *   3. 通道：至少一条调研通道就绪（search / x_search / bili_search 任一有凭据，或 browser 热开关开 + 客户端 + 模型）；
 *   4. 模型链：researchChainOf(conversationId) 非空（宿主经 resolveSubagentModelChain(…, "research") 预解析）；
 *   5. 会话快照：persona / chatKey 同步冻结（原轮在工具返回后即收尾，后台调研只能用这份只读副本）；
 *   6. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "research") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回 research_dispatch_accepted，由主鱼本轮自行 say_words 告知群友（不触发 onLongWork，不发机械回执）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功：settle(outcome, "inject") 由协调器在会话空闲时回注主鱼开新轮（`[子代理回执]` + 显式 `verifiedUrls`
 *     注入该轮 seen-links 白名单；摘要正文里的未核验 URL 必被 say_words 拒发）；
 *   - 失败（非停机 / 非取消 / 超时）：settle(outcome, "inject")，summary 已改写为脱敏失败摘要且 verifiedUrls 清空；
 *   - 停机 / cancel：settle(outcome, "none") 零回注。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；回执文案逐 key 字面取（prompt 审查的死文案扫描
 * 只认 messages["…"] 这种写法），缺 key 退化成 key 名——与其它工具 `messages["x"] ?? "x"` 的容错一致。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { loadAgentBundle, renderTemplate } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import type { FishModelConfig } from "../../model/config.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { validateBrowserUrl } from "../../browser/ssrf.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentModelRef } from "../types.ts";
import { RESEARCH_SUBAGENT_KIND, RESEARCH_SUBAGENT_TIMEOUT_MS, runResearchSubagent, type ResearchRoundSnapshot } from "./index.ts";
import { probeResearchChannels, type ResearchKernelOptions } from "./tools.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchResearchArgs {
  task: string;
  urls?: string[];
}

export const RESEARCH_DISPATCH_TASK_MAX = 2000;
/** 起始网址上限（与 Spec §2.2 `urls?: string[]` 的 schema maxItems 对齐）。 */
export const RESEARCH_DISPATCH_URLS_MAX = 5;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const RESEARCH_DISPATCH_JOB_TIMEOUT_MS = RESEARCH_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
const CRASH_TEXT_MAX = 200;
/** 兜底失败回注的清洗上限（与 runResearchSubagent 的失败摘要同款）。 */
const CRASH_SUMMARY_MAX = 500;

export interface ResearchJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: "ok" | "failed" | "aborted";
  /** 工具显式核验过的链接（成功时随回注进 seen-links 白名单；失败 / 中止为空）。 */
  readonly verifiedUrls: readonly string[];
  /** 失败回注摘要（已脱敏清洗）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝）。 */
export interface DispatchResearchExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control / dispatch_draw 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** conversationId → 该会话生效的 research 角色有序候选链（已去重；宿主经 resolveSubagentModelChain(…, "research") 预解析）。 */
  researchChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** 任务期内核选项（代理 / 本群视频去重表读写口等），透传给调研子代理。 */
  researchKernelOptions?: ResearchKernelOptions;
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onResearchJobSettled?: (event: ResearchJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
}

export type DispatchResearchDeps = ToolPackageDeps & DispatchResearchExtraDeps;

/** `resolveSubagentModelChain(…, "research")` 的 FishModelConfig 链 → 运行器候选（providerId / modelId 保序去重）。 */
export function researchRefsOfChain(chain: readonly FishModelConfig[]): SubagentModelRef[] {
  const out: SubagentModelRef[] = [];
  const seen = new Set<string>();
  for (const cfg of chain) {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: cfg.providerId, modelId: cfg.modelId });
  }
  return out;
}

export function createDispatchResearchTool(manifest: ToolManifest, deps: DispatchResearchDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, RESEARCH_SUBAGENT_KIND);
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string =>
    renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchResearchArgs>(manifest),
    execute: async (args, api, context) => {
      // 1. 参数（纯校验，先于一切 I/O）
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("research_dispatch_task"));
      if (task.length > RESEARCH_DISPATCH_TASK_MAX) throw new Error(say("research_dispatch_task_long"));
      const urls: string[] = [];
      if (args.urls !== undefined && args.urls !== null) {
        if (!Array.isArray(args.urls)) throw new Error(say("research_dispatch_bad_url", { url: String(args.urls) }));
        for (const raw of args.urls) {
          const shown = typeof raw === "string" ? raw : String(raw);
          if (urls.length >= RESEARCH_DISPATCH_URLS_MAX || typeof raw !== "string") throw new Error(say("research_dispatch_bad_url", { url: shown }));
          const check = validateBrowserUrl(raw.trim());
          if (!check.ok) throw new Error(say("research_dispatch_bad_url", { url: shown }));
          if (!urls.includes(check.url)) urls.push(check.url);
        }
      }

      // 2. 轮次：拿不到 round 就无法引用原请求回注，不派单
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      if (round === undefined) throw new Error(say("research_dispatch_round_missing"));

      // 3. 通道：至少一条调研腿可用
      const convKey = String(api.conversationId);
      const channels = probeResearchChannels(deps, convKey);
      if (!(channels.search || channels.xSearch || channels.biliSearch || channels.browser)) throw new Error(say("research_dispatch_unavailable"));

      // 4. 调研模型链
      const candidates = deps.researchChainOf?.(convKey) ?? [];
      if (candidates.length === 0 || !deps.models) throw new Error(say("research_dispatch_no_model"));

      // 5. 会话快照（原轮收尾后回调即清空，后台只认这份副本）
      const scope = deps.sessionScopeOf?.(convKey);
      const snapshot: ResearchRoundSnapshot = {
        round,
        persona: scope?.persona ?? "默认",
        chatKey: scope?.chatKey ?? deps.chatKeyOf?.(convKey) ?? convKey,
      };

      // 6. 并发槽：同群同 kind 单飞；停机后拒绝
      const trigger = deps.triggerOf?.(round);
      let handle: ReturnType<typeof coordinator.enqueue>;
      try {
        handle = coordinator.enqueue({
          chatKey: snapshot.chatKey,
          kind: RESEARCH_SUBAGENT_KIND,
          brief: task.slice(0, BRIEF_MAX),
          ...(trigger?.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
          timeoutMs: RESEARCH_DISPATCH_JOB_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof AsyncJobBusyError) {
          throw new Error(say(error.reason === "slot_busy" ? "research_dispatch_inflight" : "research_dispatch_group_busy"));
        }
        if (error instanceof AsyncJobsStoppedError) throw new Error(say("research_dispatch_stopped"));
        throw error;
      }
      const jobId = handle.jobId;
      const models = deps.models;
      const circuit = deps.modelCircuit;
      const kernelOptions = deps.researchKernelOptions;

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let status: ResearchJobSettledEvent["status"] = "failed";
        let verifiedUrls: readonly string[] = [];
        let failure: string | undefined;
        try {
          const result = await runResearchSubagent({
            conversationId: convKey,
            jobId,
            task,
            urls,
            snapshot,
            signal: handle.signal,
            deps,
            systemPrompt: bundle.systemPrompt,
            specs: bundle.tools,
            candidates,
            models: models as never,
            ...(circuit ? { circuit } : {}),
            ...(kernelOptions ? { kernelOptions } : {}),
          });
          status = result.outcome.status;
          verifiedUrls = result.outcome.verifiedUrls;
          failure = result.failure;
          await handle.settle(result.outcome, status === "aborted" ? "none" : "inject");
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], CRASH_SUMMARY_MAX) || say("research_dispatch_no_output");
          status = "failed";
          await handle.settle(
            { status: "failed", summary: failure, verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
            "inject",
          );
        } finally {
          try {
            deps.onResearchJobSettled?.({
              conversationId: convKey,
              jobId,
              status,
              verifiedUrls: status === "ok" ? verifiedUrls : [],
              ...(failure !== undefined ? { failure } : {}),
            });
          } catch {
            // 观察回调异常不影响收尾
          }
        }
      })().catch((error: unknown) => {
        console.error(`[fish] research subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], CRASH_TEXT_MAX)}`);
      });

      return { output: [{ type: "text", text: say("research_dispatch_accepted") }] };
    },
  });
}
