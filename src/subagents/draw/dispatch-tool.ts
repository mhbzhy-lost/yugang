/**
 * `dispatch_draw` 派单入口（Spec §2.2 / §3.3，Plan Wave 2 Task 6；Review Focus #5 画师双态交付）：
 * 主鱼同步受理 → 画师子代理（`./index.ts` 的 `runDrawSubagent`）后台出图。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起画师）：
 *   1. 参数：prompt 去首尾空白后非空且 ≤4000 字；mode ∈ {auto|local|remote|qwen|gif}；aspect_ratio ∈ 三通道支持集并集；
 *      refs ≤5 且逐张过围栏（媒体目录内 inbound/ 或 gen/ 下、不跟随符号链接、真实文件、图片后缀）；
 *   2. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（无法快照轮级状态就不派单）；
 *   3. 投递能力与热开关：deliverOutbound 必须装配；显式模式要求该通道可用，auto 要求至少一条通道可用
 *      （本地 draw / qwen_draw 共用 drawEnabled + COMFYUI_URL，远程看 drawRemote 总开关 + 同步预检，gif 看 models.wan_image）；
 *   4. 画师模型链：drawerChainOf(conversationId) 非空（宿主经 resolveSubagentModelChain(…, "drawer") 预解析）；
 *   5. 轮级快照：bypassOf(round)（pos: / neg:）与 triggerOf(round) 同步冻结——原轮在工具返回后即收尾，回调随之清空，
 *      后台画师只能用这份只读副本；jobId 作内核 scopeKey / round，`draw_uncertain` 禁重 POST 按 jobId 生效；
 *   6. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "draw") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回 draw_dispatch_accepted，由主鱼本轮自行 say_words 告知群友（不触发 onLongWork，不发机械 working_draw 回执）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 成功：画师工具内部已 deliverOutbound 直发（fish.outbound + outbox），settle(outcome, "none") 零主鱼回注轮，用量照常落账；
 *   - 失败（非停机 / 非取消）：settle(outcome, "inject") 由协调器在会话空闲时回注主鱼开新轮，绝不向群里直发报错；
 *   - 停机 / cancel：settle 缺省（aborted 不回注）。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；回执文案逐 key 字面取（prompt 审查的死文案扫描
 * 只认 messages["…"] 这种写法），缺 key 退化成 key 名——与其它工具 `messages["x"] ?? "x"` 的容错一致。
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireMessage, loadAgentBundle, renderTemplate } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import { isPrivateChatKey, parseChatAddress } from "../../channel/address.ts";
import { isMasterPrivateConversation } from "../../tools/fs-shared.ts";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentModelRef } from "../types.ts";
import {
  DRAW_SUBAGENT_KIND,
  DRAW_SUBAGENT_TIMEOUT_MS,
  runDrawSubagent,
  type DrawDeliverOutbound,
  type DrawDispatchMode,
  type DrawRoundSnapshot,
  type DrawSubagentResult,
} from "./index.ts";
import { DRAW_DISPATCH_ASPECT_RATIOS, DRAW_DISPATCH_MODES, probeDrawChannels } from "./tools.ts";
import { CHAT_DRAW_TIMEOUT_MS, runChatDrawFastPath, type ChatDrawFastPathResult } from "./chat-fast-path.ts";
import { snapshotDispatchContextEnvelope } from "../context-envelope.ts";

export { DRAW_DISPATCH_ASPECT_RATIOS, DRAW_DISPATCH_MODES, type DrawDispatchMode } from "./tools.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchDrawArgs {
  prompt: string;
  mode?: DrawDispatchMode;
  refs?: string[];
  aspect_ratio?: string;
}

export const DRAW_DISPATCH_PROMPT_MAX = 4000;
export const DRAW_DISPATCH_MAX_REFS = 5;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const DRAW_DISPATCH_JOB_TIMEOUT_MS = DRAW_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** chatKey 解析不出合法会话地址时的同步回执 key（文案表暂无此键则回落内联文案，绝不裸吐 key 给模型）。 */
const CHAT_UNKNOWN_KEY = "draw_dispatch_chat_unknown";
const CHAT_UNKNOWN_TEXT = requireMessage(undefined, "draw_chat_unknown");
const REF_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const REF_PREFIXES = ["inbound/", "gen/"];

export interface DrawJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: "delivered" | "failed" | "aborted";
  /** 已经直发的作品（gen/…）。 */
  readonly delivered: readonly string[];
  /** 失败回注摘要（已脱敏清洗）；delivered / aborted 时缺省。 */
  readonly failure?: string;
  /** 收尾观测细节（仅日志用）：聊图极速路径的跳过原因与阶段耗时（如 `timeout, plan=10002ms`）；缺省不影响既有语义。 */
  readonly detail?: string;
}

/** 协调器作业硬超时在聊图截止之外预留的 outbox 配速排队余量（主鱼同轮多条 say_* 每条 6s 配速时不误杀已画好的图）。 */
export const CHAT_DRAW_OUTBOX_GRACE_MS = 60_000;

/** 把聊图极速路径的原因与阶段耗时拼成一行可观测 detail（delivered 只记耗时，skipped / failed 带原因）。 */
export function formatChatDrawDetail(result: ChatDrawFastPathResult): string {
  const parts: string[] = [];
  if (result.status !== "delivered" && result.reason) parts.push(result.reason);
  if (result.planMs !== undefined) parts.push(`plan=${result.planMs}ms`);
  if (result.comfyMs !== undefined) parts.push(`comfy=${result.comfyMs}ms`);
  if (parts.length > 0) parts.push(`total=${result.durationMs}ms`);
  return parts.join(", ");
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝）。 */
export interface DispatchDrawExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** 成功直发出口（deliverDrawRemote 同款：fish.enqueue(…, { recordTranscript: true }) + drain）。 */
  deliverOutbound?: DrawDeliverOutbound;
  /** chatKey → 当前最新活跃会话的数值 ConversationId：出图时现解析，生图期间 /切换人格 后成品落当前会话而非旧冷会话。 */
  activeConversationIdOf?: (chatKey: string) => Promise<ConversationId | undefined>;
  /** conversationId → 该会话生效的 drawer 角色有序候选链（已去重）。 */
  drawerChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onDrawJobSettled?: (event: DrawJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
  /** 按 chatKey 判定是否启用 10s 聊图极速模式。 */
  chatDrawEnabledOf?: (chatKey: string) => boolean;
  /** 解析会话当前人格名，供聊图模式自动匹配角色 LoRA。 */
  personaOfChat?: (chatKey: string, conversationId: string) => string | undefined;
  /** 本地无审查规划 LLM 端点（loopback HTTP）。 */
  localDrawLlmUrl?: string;
  /** 聊图极速模式端到端硬超时（毫秒，缺省 10_000）。 */
  chatDrawTimeoutMs?: number;
}

export type DispatchDrawDeps = ToolPackageDeps & DispatchDrawExtraDeps;

const CHANNEL_OF_MODE: Readonly<Record<Exclude<DrawDispatchMode, "auto">, "local" | "remote" | "qwen" | "gif">> = {
  local: "local",
  qwen: "qwen",
  remote: "remote",
  gif: "gif",
};

/**
 * 派单参考图围栏：媒体目录内 inbound/ 或 gen/ 下的真实图片文件（不跟随符号链接、按 realpath 复核）。
 * 返回规整后的相对路径（去方括号、统一正斜杠）；越界 / 缺失 / 非文件 / 后缀不对一律拒。
 */
function fenceDispatchRef(root: string, raw: unknown, chatRoot?: string): string {
  if (typeof raw !== "string") throw new Error(String(raw));
  const ref = raw.trim().replace(/^\[|\]$/g, "");
  if (!ref) throw new Error(raw);
  const normalized = ref.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  if (!REF_PREFIXES.some((prefix) => normalized.startsWith(prefix))) throw new Error(ref);
  let real: string;
  if (chatRoot) {
    const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: normalized });
    if (!resolved.ok) throw new Error(ref);
    real = resolved.real;
  } else {
    const full = resolve(root, ref);
    if (!full.startsWith(root + sep)) throw new Error(ref);
    const rel = relative(root, full).split(sep).join("/");
    if (!REF_PREFIXES.some((prefix) => rel.startsWith(prefix))) throw new Error(ref);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      throw new Error(ref);
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(ref);
    if (!REF_EXTS.has(extname(full).toLowerCase())) throw new Error(ref);
    try {
      real = realpathSync(full);
    } catch {
      throw new Error(ref);
    }
    if (!real.startsWith(realRootOf(root) + sep)) throw new Error(ref);
    return rel;
  }
  let stReal;
  try {
    stReal = statSync(real);
  } catch {
    throw new Error(ref);
  }
  if (!stReal.isFile()) throw new Error(ref);
  if (!REF_EXTS.has(extname(real).toLowerCase())) throw new Error(ref);
  return normalized;
}

function realRootOf(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

export function createDispatchDrawTool(manifest: ToolManifest, deps: DispatchDrawDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "draw");
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string =>
    renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchDrawArgs>(manifest),
    execute: async (args, api, context) => {
      // 1. 参数（纯校验，先于一切 I/O）
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) throw new Error(say("draw_dispatch_prompt"));
      if (prompt.length > DRAW_DISPATCH_PROMPT_MAX) throw new Error(say("draw_dispatch_prompt_long"));
      const mode: DrawDispatchMode = args.mode === undefined ? "auto" : args.mode;
      if (typeof mode !== "string" || !DRAW_DISPATCH_MODES.includes(mode)) throw new Error(say("draw_dispatch_bad_mode", { mode: String(args.mode) }));
      const aspectRatio = args.aspect_ratio !== undefined ? String(args.aspect_ratio).trim() : undefined;
      if (aspectRatio !== undefined && !DRAW_DISPATCH_ASPECT_RATIOS.includes(aspectRatio)) {
        throw new Error(say("draw_dispatch_bad_ratio", { aspect_ratio: aspectRatio }));
      }
      const convKey = String(api.conversationId);
      const preChatKey = deps.chatKeyOf?.(convKey);
      const chatRoot = preChatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), preChatKey) : undefined;
      const root = resolve(deps.mediaRoot);
      const refs: string[] = [];
      if (args.refs !== undefined) {
        if (!Array.isArray(args.refs)) throw new Error(say("draw_dispatch_bad_ref", { ref: String(args.refs) }));
        for (const raw of args.refs) {
          if (refs.length >= DRAW_DISPATCH_MAX_REFS) {
            throw new Error(say("draw_dispatch_bad_ref", { ref: typeof raw === "string" ? raw : String(raw) }));
          }
          try {
            refs.push(fenceDispatchRef(root, raw, chatRoot));
          } catch (error) {
            throw new Error(say("draw_dispatch_bad_ref", { ref: error instanceof Error ? error.message : String(raw) }));
          }
        }
      }

      // 2. 轮次：拿不到 round 就无法快照轮级状态，不派单
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      if (round === undefined) throw new Error(say("draw_dispatch_round_missing"));

      // 3. 投递能力与会话归属（fail-closed）
      const deliver = deps.deliverOutbound;
      if (!deliver) throw new Error(say("draw_dispatch_unconfigured"));
      const chatKey = deps.chatKeyOf?.(convKey);
      if (typeof chatKey !== "string" || parseChatAddress(chatKey) === undefined) {
        const text = say(CHAT_UNKNOWN_KEY);
        throw new Error(text === CHAT_UNKNOWN_KEY ? CHAT_UNKNOWN_TEXT : text);
      }

      // 3b. 聊图极速模式分支（仅纯文生图 auto/local 且无参考图走 10s 本地极速路径，全程静默 settle "none"；
      //     显式带 refs 改图或 mode=gif/remote/qwen 仍走标准画师链路，避免静默丢弃用户参数）
      if (deps.chatDrawEnabledOf?.(chatKey) === true && refs.length === 0 && (mode === "auto" || mode === "local")) {
        if (
          (deps.drawEnabled?.() ?? true) === false
          || !deps.comfyUrl
          || !deps.localDrawLlmUrl
        ) {
          throw new Error(say("draw_dispatch_unavailable"));
        }
        const chatTimeoutMs = deps.chatDrawTimeoutMs ?? CHAT_DRAW_TIMEOUT_MS;
        const CHAT_DRAW_JOB_TIMEOUT_MS = chatTimeoutMs + CHAT_DRAW_OUTBOX_GRACE_MS;
        let handle: ReturnType<typeof coordinator.enqueue>;
        try {
          handle = coordinator.enqueue({
            chatKey,
            kind: DRAW_SUBAGENT_KIND,
            brief: prompt.slice(0, BRIEF_MAX),
            // 生图截止仍严格是 chatTimeoutMs（见下方 runChatDrawFastPath.timeoutMs）；这里多留的是出站排队余量
            timeoutMs: CHAT_DRAW_JOB_TIMEOUT_MS,
          });
        } catch (error) {
          if (error instanceof AsyncJobBusyError) {
            throw new Error(say(error.reason === "slot_busy" ? "draw_dispatch_inflight" : "draw_dispatch_group_busy"));
          }
          if (error instanceof AsyncJobsStoppedError) throw new Error(say("draw_dispatch_stopped"));
          throw error;
        }
        const jobId = handle.jobId;
        const llmUrl = deps.localDrawLlmUrl;
        const persona = deps.personaOfChat?.(chatKey, convKey);
        const contextSignal = (context as { signal?: AbortSignal } | undefined)?.signal;
        const runChatJob = async (): Promise<void> => {
          const fastResult = await runChatDrawFastPath({
            conversationId: convKey,
            deliverConversationId: api.conversationId as ConversationId,
            ...(deps.activeConversationIdOf ? { resolveDeliverConversationId: () => deps.activeConversationIdOf!(chatKey) } : {}),
            chatKey,
            jobId,
            prompt,
            ...(persona ? { persona } : {}),
            ...(aspectRatio !== undefined ? { aspectRatio } : {}),
            signal: contextSignal ? AbortSignal.any([handle.signal, contextSignal]) : handle.signal,
            deps,
            localDrawLlmUrl: llmUrl,
            deliverOutbound: deliver,
            timeoutMs: chatTimeoutMs,
          });
          try {
            await handle.settle(fastResult.outcome, "none");
          } finally {
            try {
              deps.onDrawJobSettled?.({
                conversationId: convKey,
                jobId,
                status: fastResult.status === "delivered" ? "delivered" : fastResult.status === "skipped" ? "aborted" : "failed",
                delivered: fastResult.delivered,
                ...(fastResult.status === "failed" && fastResult.reason ? { failure: fastResult.reason } : {}),
                detail: formatChatDrawDetail(fastResult),
              });
            } catch {
              // 观察回调异常不影响收尾
            }
          }
        };
        // 私聊同步 await：私聊主模型常与聊图规划/ComfyUI 共享同一张本地 GPU，同步等待可彻底避免
        // 主模型下一跳与 plan/comfy 抢卡；群聊主模型在云端，继续异步不阻塞出字。
        if (isPrivateChatKey(chatKey)) {
          try {
            await runChatJob();
          } catch (error: unknown) {
            console.error(`[fish] chat-draw job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
          }
          return { output: [{ type: "text", text: say("draw_dispatch_chat_accepted") }] };
        }
        void runChatJob().catch((error: unknown) => {
          console.error(`[fish] chat-draw job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
        });
        return { output: [{ type: "text", text: say("draw_dispatch_chat_accepted") }] };
      }

      // 3c. 好友白名单私聊硬闸：仅允许走上方 /chat-draw 极速通道；未开启聊图或传 refs / 非本地模式时一律拒掉，防白嫖常规画师
      if (isPrivateChatKey(chatKey) && !isMasterPrivateConversation(deps, convKey)) {
        throw new Error(say("draw_dispatch_chat_draw_only"));
      }

      const availability = probeDrawChannels(deps, convKey);
      if (mode !== "auto" && !availability[CHANNEL_OF_MODE[mode]]) throw new Error(say("draw_dispatch_mode_unavailable", { mode }));
      if (mode === "auto" && !(availability.local || availability.remote || availability.gif)) throw new Error(say("draw_dispatch_unavailable"));

      // 4. 画师模型链
      const candidates = deps.drawerChainOf?.(convKey) ?? [];
      if (candidates.length === 0 || !deps.models) throw new Error(say("draw_dispatch_no_model"));

      // 5. 轮级快照（原轮收尾后回调即清空，后台只认这份副本）
      const snapshot: DrawRoundSnapshot = {
        bypass: deps.bypassOf?.(round),
        trigger: deps.triggerOf?.(round),
      };

      // 6. 并发槽：同群同 kind 单飞；停机后拒绝
      // 宿主上下文信封（本轮引用原文 + 近期原话）必须在同步阶段抓取（原轮收尾后轮级登记即清空）
      const contextEnvelope = snapshotDispatchContextEnvelope({
        chatKey,
        round,
        roundQuotedTextOf: deps.roundQuotedTextOf,
        recentMessagesOf: deps.recentMessagesOf,
      });

      let handle: ReturnType<typeof coordinator.enqueue>;
      try {
        handle = coordinator.enqueue({
          chatKey,
          kind: DRAW_SUBAGENT_KIND,
          brief: prompt.slice(0, BRIEF_MAX),
          ...(snapshot.trigger?.messageId !== undefined ? { originMsgId: snapshot.trigger.messageId } : {}),
          timeoutMs: DRAW_DISPATCH_JOB_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof AsyncJobBusyError) {
          throw new Error(say(error.reason === "slot_busy" ? "draw_dispatch_inflight" : "draw_dispatch_group_busy"));
        }
        if (error instanceof AsyncJobsStoppedError) throw new Error(say("draw_dispatch_stopped"));
        throw error;
      }
      const jobId = handle.jobId;
      const models = deps.models;
      const circuit = deps.modelCircuit;

      // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
      void (async () => {
        let result: DrawSubagentResult;
        try {
          result = await runDrawSubagent({
            conversationId: convKey,
            // 直发出口只认 pi-durable 的数值会话 id：convKey 是 String() 后的查表键，不能 cast 回去喂 fish.enqueue
            deliverConversationId: api.conversationId as ConversationId,
            // 出图时按 chatKey 现解析当前活跃会话（生图期间 /切换人格 后成品落新会话）；解析不到退回上面的派单时会话
            ...(deps.activeConversationIdOf ? { resolveDeliverConversationId: () => deps.activeConversationIdOf!(chatKey) } : {}),
            jobId,
            prompt,
            mode,
            refs,
            ...(aspectRatio !== undefined ? { aspectRatio } : {}),
            snapshot,
            ...(contextEnvelope ? { contextEnvelope } : {}),
            signal: handle.signal,
            deps,
            deliverOutbound: deliver,
            systemPrompt: bundle.systemPrompt,
            specs: bundle.tools,
            models: models as never,
            ...(circuit ? { circuit } : {}),
            candidates,
            drawModelGuides: deps.prompts.drawModelGuides,
          });
        } catch (error) {
          // 运行器内部全 catch，这里是兜底：按失败回注，绝不静默吞掉
          const failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 500) || say("draw_dispatch_no_output");
          result = {
            outcome: { status: "failed", summary: failure, verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
            delivered: [],
            failure,
          };
        }
        const failure = result.failure !== undefined && result.delivered.length === 0 ? result.failure : undefined;
        // 无人点名 / 自主轮派出的画图在派单当轮不提前预告，成品直发后回注主鱼补一句交代或分享；
        // 有人 @ / 点名（answer）的画图当轮已预告，成品直发后不再多开一轮。
        const isAutonomousDraw =
          snapshot.trigger?.kind === "injection" ||
          snapshot.trigger?.kind === "ambient" ||
          snapshot.trigger?.kind === "subagent_result";
        try {
          if (failure !== undefined) {
            await handle.settle(result.outcome, "inject");
          } else if (result.delivered.length > 0 && isAutonomousDraw) {
            await handle.settle(
              {
                ...result.outcome,
                status: "ok",
                summary: result.delivered.join("、"),
                mediaPaths: result.delivered,
              },
              "inject",
            );
          } else {
            await handle.settle(result.outcome, "none");
          }
        } finally {
          try {
            deps.onDrawJobSettled?.({
              conversationId: convKey,
              jobId,
              status: failure !== undefined ? "failed" : result.delivered.length > 0 ? "delivered" : "aborted",
              delivered: result.delivered,
              ...(failure !== undefined ? { failure } : {}),
            });
          } catch {
            // 观察回调异常不影响收尾
          }
        }
      })().catch((error: unknown) => {
        console.error(`[fish] draw subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
      });

      return { output: [{ type: "text", text: say("draw_dispatch_accepted", { mode }) }] };
    },
  });
}
