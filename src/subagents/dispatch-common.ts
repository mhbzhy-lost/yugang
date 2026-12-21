/**
 * 活跃派单壳（dispatch_research / dispatch_sandbox / dispatch_meme_ingest）的公共骨架（2026-12-21 瘦身计划 Task 8）。
 * 只收五段在三份 dispatch-tool.ts 里逐字重复的机械逻辑：工厂期样板、读本轮 round、解析会话 chatKey、并发槽入队的错误映射、
 * 后台协程崩溃日志。各入口的既有差异一律由调用点以参数表达，这里不做任何策略：
 *   - 读 LiveDoc：sandbox 吞快照异常按「无 round」放行（引用锚点只是锦上添花），research / meme-ingest 缺 round 硬拒；
 *   - 会话归属：research / sandbox 以 sessionScopeOf 优先、其次 chatKeyOf；meme-ingest 只认 chatKeyOf；
 *   - 文案视图：meme-ingest 把 manifest 文案并入 messages 整份交给子代理（mergeManifestMessages），其余只用来取回执；
 *   - settle 策略、收尾观察回调、meme-ingest 的 jobId 清单清理各入口自管。
 *
 * 回执文案 key 仍逐字留在各入口的 say(...) 实参里（prompt 审查的死文案扫描只认 messages[...] / say(...) 这种写法），
 * 所以 enqueueOrMapError 的错误回执以惰性 thunk 传入：既保住字面 key，又只在槽满 / 停机真发生时才渲染。
 * 派单 draw（Cloud 多轮、成品直发）不走这里，维持 src/subagents/draw/dispatch-tool.ts 自有实现。
 */
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  AsyncJobBusyError,
  AsyncJobsStoppedError,
  type AsyncJobCoordinator,
  type AsyncJobEnqueueInput,
  type AsyncJobHandle,
} from "../app/async-jobs.ts";
import { parseChatAddress } from "../channel/address.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle, type PromptSet } from "../prompt/index.ts";
import type { ToolManifest, ToolPackageDeps } from "../tools/types.ts";

/** 派单入口取回执的口径：key 字面 + 可选模板变量，返回已渲染文案。 */
export type DispatchSay = (key: string, vars?: Record<string, string>) => string;

/** 工厂期样板需要的宿主依赖子集：三个 *ExtraDeps 的 asyncJobCoordinator / agentsRoot 与 ToolPackageDeps.prompts。 */
export interface DispatchBoilerplateDeps {
  readonly asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  readonly prompts: Pick<PromptSet, "messages">;
  readonly agentsRoot?: string;
}

export interface DispatchBoilerplate {
  /** 宿主注入的协调器（已非空：缺失时工厂直接返回 undefined 不注册，与 job_control 同款硬前提）。 */
  readonly coordinator: Pick<AsyncJobCoordinator, "enqueue">;
  /** agents/<agentName>/ 装配包（systemPrompt + tools），工厂期读一次。 */
  readonly bundle: AgentBundle;
  /** 回执文案视图：缺省 = 中心视图；mergeManifestMessages 时已并入本工具 manifest.messages。 */
  readonly messages: Readonly<Record<string, string>>;
  /** 回执逐 key 字面取：manifest 优先于中心视图，缺 key 退化成 key 名（与其它工具的容错一致）。 */
  readonly say: DispatchSay;
}

/**
 * 派单入口工厂期样板：没注入协调器返回 undefined（调用方不注册）；装配包在工厂期读一次（缺文件 / 空文件 / Schema
 * 不合法直接抛错拒启，与 loadPrompts 同口径）。mergeManifestMessages 只给需要把整份文案视图交给子代理的入口
 * （meme-ingest），其余入口的 manifest 文案只经 say 取用。
 */
export function loadDispatchBoilerplate(
  manifest: ToolManifest,
  deps: DispatchBoilerplateDeps,
  agentName: string,
  opts: { mergeManifestMessages?: boolean } = {},
): DispatchBoilerplate | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, agentName);
  const messages: Readonly<Record<string, string>> = opts.mergeManifestMessages === true
    ? { ...deps.prompts.messages, ...manifest.messages }
    : deps.prompts.messages;
  const say: DispatchSay = (key, vars = {}) => renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);
  return { coordinator, bundle, messages, say };
}

/** 派单入口 execute 回调拿到的 pi-durable 工具执行 API 子集：只需 conversationId 与 LiveDoc 快照。 */
export type DispatchToolApi = Pick<ToolExecutionApi, "conversationId" | "snapshot">;

/**
 * LiveDoc 快照里本轮的放置输入（`run.inputs[0]`）：对派单层不透明，只原样回传给宿主的 triggerOf / roundMediaRefsOf /
 * gifRefsOf 等以 unknown 入参的回调；快照缺失或本轮没有输入时为 undefined。
 */
export type LiveRound = unknown;

/**
 * 读 LiveDoc 快照取本轮 round。swallowError 时快照异常按「无 round」处理（sandbox：引用锚点只是锦上添花，拿不到不阻止派单）；
 * 缺省异常原样上抛、缺 round 也只返回 undefined，是否拒单由调用方决定（research / meme-ingest 缺 round 硬拒）。
 */
export async function readCurrentRound(
  api: DispatchToolApi,
  conversationId: DispatchToolApi["conversationId"],
  context: Context,
  opts: { swallowError?: boolean } = {},
): Promise<LiveRound | undefined> {
  const pending = api.snapshot(LiveDoc, conversationId, context);
  const live = (await (opts.swallowError === true ? pending.catch(() => undefined) : pending)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  return live?.run?.inputs?.[0];
}

/**
 * 当前会话所属 chatKey：preferScope 时 sessionScope 优先（与 browser 工具同口径），其次 chatKeyOf；否则只认 chatKeyOf。
 * 只接受 parseChatAddress 认得的合法三段式地址（platform:kind:id），都给不出返回 undefined，由调用方 fail-closed 拒单——
 * 绝不回退裸 conversationId（回注阶段会按它新建幽灵群会话）。
 */
export function resolveDispatchChatKey(
  deps: Pick<ToolPackageDeps, "sessionScopeOf" | "chatKeyOf">,
  conversationId: string,
  opts: { preferScope?: boolean } = {},
): string | undefined {
  const candidates = opts.preferScope === true
    ? [deps.sessionScopeOf?.(conversationId)?.chatKey, deps.chatKeyOf?.(conversationId)]
    : [deps.chatKeyOf?.(conversationId)];
  for (const raw of candidates) {
    if (typeof raw === "string" && parseChatAddress(raw) !== undefined) return raw;
  }
  return undefined;
}

/**
 * 并发槽入队失败的三类同步回执（惰性 thunk：字面 key 留在调用点的 say(...) 里，且只在真出错时才渲染）：
 * inflight = 同群同 kind 已有在途（slot_busy），groupBusy = 单群总在途达上限，stopped = 协调器已停机。
 */
export interface DispatchEnqueueErrorTexts {
  readonly inflight: () => string;
  readonly groupBusy: () => string;
  readonly stopped: () => string;
}

/**
 * 入队并把协调器的拒绝映射成模型可读的同步回执：AsyncJobBusyError 按 reason 分流 inflight / groupBusy，
 * AsyncJobsStoppedError 映射 stopped，其它错误原样上抛。入队成功不渲染任何回执。
 */
export function enqueueOrMapError(
  coordinator: Pick<AsyncJobCoordinator, "enqueue">,
  job: AsyncJobEnqueueInput,
  texts: DispatchEnqueueErrorTexts,
): AsyncJobHandle {
  try {
    return coordinator.enqueue(job);
  } catch (error) {
    if (error instanceof AsyncJobBusyError) throw new Error(error.reason === "slot_busy" ? texts.inflight() : texts.groupBusy());
    if (error instanceof AsyncJobsStoppedError) throw new Error(texts.stopped());
    throw error;
  }
}

/**
 * 后台协程兜底 catch 的统一日志：`[fish] <kind> subagent job crashed: <脱敏文本 ≤maxLen>`。只记日志，不做任何收尾——
 * settle、观察回调、meme-ingest 的 jobId 清单清理仍由各入口自己负责。
 */
export function logSubagentCrash(kind: string, error: unknown, maxLen = 200): void {
  console.error(`[fish] ${kind} subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], maxLen)}`);
}
