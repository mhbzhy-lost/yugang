/**
 * `dispatch_sandbox` 派单入口（Spec §2.2 / §3.3，Plan Wave 3 Task 9；Review Focus #4 seen-links 跨子代理防洗白）：
 * 主鱼同步受理 → 沙盒工程师子代理（`./index.ts` 的 runSandboxSubagent）后台计算 → 结论回注主鱼开新轮。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起子代理）：
 *   1. 参数：Spec §2.2 精确 Schema `{ task: string, inputFiles?: string[] }`——task 去首尾空白后非空且 ≤4000 字；
 *      inputFiles ≤8 且每项是非空字符串 ≤300 字。它们只是任务帧里的提示：真正的导入与双侧路径硬封禁由子代理调
 *      `sandbox_import` 走内核（校验 / 封禁只有 `execSandboxOpKernel` 一份实现，这里不复制第二份围栏）；
 *   2. 引用锚点（锦上添花）：能拿到本轮 round 就同步冻结 triggerOf(round).messageId 作 originMsgId，拿不到不阻止派单；
 *   3. 沙盒可用性：resolveSandboxClient(deps) 必须存在（注入桩或 sandboxUrl），否则 fail closed；
 *   4. 模型链：sandboxChainOf(conversationId) 非空（宿主经 resolveSubagentModelChain(…, "sandbox") 预解析）；
 *   5. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "sandbox") 单飞）——槽满 / 停机同步回执，不占位；
 *      chatKey 严格取自当前会话的 sessionScope（sessionScopeOf → chatKeyOf → conversationId 兜底），跨群隔离。
 *
 * 受理后立即返回 sandbox_dispatch_accepted，由主鱼本轮自行 say_words 告知群友（不触发 onLongWork）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功 / 失败：settle(outcome) 走缺省 inject，由协调器在会话空闲时回注主鱼开新轮（结论 + sandbox/… 成品路径）；
 *     子代理结论里的 URL 永不核验、永不进 seen-links（outcome.verifiedUrls 恒为空数组）；
 *   - 停机 / cancel：settle 缺省（aborted 不回注）。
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
import { resolveSandboxClient } from "../../tools/sandbox-shared.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentModelRef } from "../types.ts";
import { SANDBOX_SUBAGENT_KIND, SANDBOX_SUBAGENT_TIMEOUT_MS, runSandboxSubagent, type SandboxSubagentResult } from "./index.ts";

export { SANDBOX_SUBAGENT_KIND };

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchSandboxArgs {
  task: string;
  inputFiles?: string[];
}

export const SANDBOX_DISPATCH_TASK_MAX = 4000;
export const SANDBOX_DISPATCH_MAX_INPUT_FILES = 8;
export const SANDBOX_DISPATCH_FILE_MAX = 300;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const SANDBOX_DISPATCH_JOB_TIMEOUT_MS = SANDBOX_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** chatKey 解析不出合法会话地址时的同步回执 key（文案表暂无此键则回落内联文案，绝不裸吐 key 给模型）。 */
const CHAT_UNKNOWN_KEY = "sandbox_dispatch_chat_unknown";
const CHAT_UNKNOWN_TEXT = "拿不到当前会话归属，暂时不能派沙盒任务";

export interface SandboxJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: "ok" | "failed" | "aborted";
  /** sandbox_export 落盘的媒体根绝对路径。 */
  readonly exported: readonly string[];
  /** 失败回注摘要（已脱敏清洗）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝）。 */
export interface DispatchSandboxExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** conversationId → 该会话生效的 sandbox 角色有序候选链（已去重）。 */
  sandboxChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onSandboxJobSettled?: (event: SandboxJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
}

export type DispatchSandboxDeps = ToolPackageDeps & DispatchSandboxExtraDeps;

/**
 * 当前会话所属 chatKey：sessionScope 优先（与 browser 工具同口径），其次 chatKeyOf；两者都给不出合法三段式地址
 * （platform:kind:id）时返回 undefined，由调用方 fail-closed 拒单——绝不回退裸 conversationId（回注阶段会按它新建幽灵群会话）。
 */
function chatKeyOf(deps: DispatchSandboxDeps, conversationId: string): string | undefined {
  for (const raw of [deps.sessionScopeOf?.(conversationId)?.chatKey, deps.chatKeyOf?.(conversationId)]) {
    if (typeof raw === "string" && parseChatAddress(raw) !== undefined) return raw;
  }
  return undefined;
}

export function createDispatchSandboxTool(manifest: ToolManifest, deps: DispatchSandboxDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "sandbox");
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string =>
    renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchSandboxArgs>(manifest),
    execute: async (args, api, context) => {
      // 1. 参数（纯校验，先于一切 I/O）
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) throw new Error(say("sandbox_dispatch_task"));
      if (task.length > SANDBOX_DISPATCH_TASK_MAX) throw new Error(say("sandbox_dispatch_task_long"));
      const badFile = (file: unknown): Error => new Error(say("sandbox_dispatch_bad_input_file", { file: typeof file === "string" ? file : String(file) }));
      const inputFiles: string[] = [];
      if (args.inputFiles !== undefined) {
        if (!Array.isArray(args.inputFiles)) throw badFile(args.inputFiles);
        for (const raw of args.inputFiles) {
          if (inputFiles.length >= SANDBOX_DISPATCH_MAX_INPUT_FILES) throw badFile(raw);
          if (typeof raw !== "string") throw badFile(raw);
          const trimmed = raw.trim();
          if (!trimmed) throw badFile(raw);
          if (trimmed.length > SANDBOX_DISPATCH_FILE_MAX) throw badFile(trimmed);
          inputFiles.push(trimmed);
        }
      }

      // 2. 引用锚点：能拿到本轮 round 就冻结 trigger 快照；拿不到不阻止派单
      const convKey = String(api.conversationId);
      const live = (await api.snapshot(LiveDoc, api.conversationId, context).catch(() => undefined)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const round = live?.run?.inputs?.[0];
      const originMsgId = round !== undefined ? deps.triggerOf?.(round)?.messageId : undefined;

      // 3. 沙盒可用性（注入桩或 sandboxUrl 二选一；都没有 fail closed，不起子代理）
      const client = resolveSandboxClient(deps);
      if (!client) throw new Error(say("sandbox_dispatch_unavailable"));

      // 4. 模型链
      const candidates = deps.sandboxChainOf?.(convKey) ?? [];
      if (candidates.length === 0 || !deps.models) throw new Error(say("sandbox_dispatch_no_model"));

      // 5. 并发槽：同群同 kind 单飞；停机后拒绝
      const chatKey = chatKeyOf(deps, convKey);
      if (chatKey === undefined) {
        const text = say(CHAT_UNKNOWN_KEY);
        throw new Error(text === CHAT_UNKNOWN_KEY ? CHAT_UNKNOWN_TEXT : text);
      }
      let handle: ReturnType<typeof coordinator.enqueue>;
      try {
        handle = coordinator.enqueue({
          chatKey,
          kind: SANDBOX_SUBAGENT_KIND,
          brief: task.slice(0, BRIEF_MAX),
          ...(originMsgId !== undefined ? { originMsgId } : {}),
          timeoutMs: SANDBOX_DISPATCH_JOB_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof AsyncJobBusyError) {
          throw new Error(say(error.reason === "slot_busy" ? "sandbox_dispatch_inflight" : "sandbox_dispatch_group_busy"));
        }
        if (error instanceof AsyncJobsStoppedError) throw new Error(say("sandbox_dispatch_stopped"));
        throw error;
      }
      const jobId = handle.jobId;
      const models = deps.models;
      const circuit = deps.modelCircuit;

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let result: SandboxSubagentResult;
        try {
          result = await runSandboxSubagent({
            conversationId: convKey,
            task,
            inputFiles,
            signal: handle.signal,
            deps,
            client,
            systemPrompt: bundle.systemPrompt,
            specs: bundle.tools,
            models: models as never,
            ...(circuit ? { circuit } : {}),
            candidates,
          });
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          const failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 500) || say("sandbox_dispatch_no_output");
          result = {
            outcome: { status: "failed", summary: failure, verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
            failure,
            exported: [],
          };
        }
        const status: SandboxJobSettledEvent["status"] = result.failure !== undefined ? "failed" : result.outcome.status === "ok" ? "ok" : "aborted";
        try {
          // 缺省投递：ok / failed 回注主鱼开新轮，aborted（停机 / cancel）不回注
          await handle.settle(result.outcome);
        } finally {
          try {
            deps.onSandboxJobSettled?.({
              conversationId: convKey,
              jobId,
              status,
              exported: result.exported,
              ...(result.failure !== undefined ? { failure: result.failure } : {}),
            });
          } catch {
            // 观察回调异常不影响收尾
          }
        }
      })().catch((error: unknown) => {
        console.error(`[fish] sandbox subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
      });

      return { output: [{ type: "text", text: say("sandbox_dispatch_accepted") }] };
    },
  });
}
