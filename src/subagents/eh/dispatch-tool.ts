/**
 * `dispatch_eh` 派单入口（Spec §2.2 / §3.3，Plan Wave 3 Task 8）：主鱼同步受理 → EH 管家（`./index.ts` 的 `runEhSubagent`）
 * 后台检索 / 抓原图，跑完经 AsyncJobCoordinator 回注主鱼开新轮（结果摘要 + 落盘图路径 + 显式核验 verifiedUrls）。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起 EH 管家）：
 *   1. 参数：task 去首尾空白后非空且 ≤1000 字；url 可选，给了就必须是 e-hentai.org / exhentai.org 的画廊（/g/…）或阅读页
 *      （/s/…）链接（parseEhGalleryUrl / parseEhReaderUrl），规范化为规范链接进任务帧（http → https、去 query / hash、token 小写），
 *      任何别的站点 / 路径一律拒；
 *   2. 热开关：browserEnabled() === false 同步回 eh_dispatch_disabled（内核执行期同样会拒，这里提前到零网络）；
 *   3. 模型链：ehChainOf(conversationId) 非空且 models 已装配（宿主经 resolveSubagentModelChain(…, "eh") 预解析）；
 *   4. 轮次快照：LiveDoc 取本轮 round 把 trigger.messageId 记为 originMsgId（回注轮引用原请求）；拿不到不拒单，只是回注不带引用；
 *   5. 并发槽：AsyncJobCoordinator.enqueue（(chatKey, "eh") 单飞）——槽满 / 停机同步回执，不占位。
 *
 * 受理后立即返回 eh_dispatch_accepted，由主鱼本轮自行 say_words 告知群友（不触发 onLongWork，不发机械 working 回执）。
 * 后台任务拥有独立生命周期（协调器的 signal + 硬超时，绝不绑定当轮 context.abortSignal）：
 *   - 结局 ok / failed：settle(outcome, "inject") 由协调器在会话空闲时回注主鱼开新轮，绝不向群里直发；
 *   - 停机 / cancel：settle(outcome, "none")。
 * 后台绝不碰 Cookie：登录态只在内核内存里拼装，子代理上下文与回注摘要都拿不到。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）；回执文案逐 key 字面取（prompt 审查的死文案扫描
 * 只认 messages["…"] 这种写法），缺 key 退化成 key 名——与其它工具 `messages["x"] ?? "x"` 的容错一致。
 *
 * 2026-12-16 工具面瘦身：dispatch_eh 工具包停用，EH 分流作为薄分支并入 dispatch_research（mode: "eh" / EH 域名自动识别）。
 * 本文件保留为 EH 派单内核：`isEhDomainUrl`（分流围栏）、`canonicalEhUrl`（起点链接规范化）、`executeEhDispatch`（受理全流程，
 * 由 dispatch_research 与停用包的 createDispatchEhTool 薄壳共用，回执文案经 say 回调由调用方按自己的 key 提供）。
 */
import { LiveDoc, defineTool, type ConversationId, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireMessage, loadAgentBundle, renderTemplate, type AgentBundle } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import { AsyncJobBusyError, AsyncJobsStoppedError, type AsyncJobCoordinator } from "../../app/async-jobs.ts";
import { parseChatAddress } from "../../channel/address.ts";
import { sanitizeSubagentSummary } from "../../external/sanitize.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { isAllowedEhHost } from "../../tools/eh_browse/eh-http.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import { parseEhGalleryUrl, parseEhReaderUrl } from "../../tools/eh_browse/parser.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import { DEFAULT_LIMITS, resolveOutboundTarget, validateMedia } from "../../egress/policy.ts";
import { buildOutboundFilePayloads, filterOutboundFiles } from "./outbound-files.ts";
import { snapshotDispatchContextEnvelope, type DispatchContextEnvelope } from "../context-envelope.ts";
import type { SubagentModelRef, SubagentStatus } from "../types.ts";
import { EH_SUBAGENT_FAILURE_MAX, EH_SUBAGENT_KIND, EH_SUBAGENT_TIMEOUT_MS, runEhSubagent, type EhSubagentResult } from "./index.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchEhArgs {
  task: string;
  url?: string;
  /** 本轮真实附图（`inbound/*`，≤5 张）：必须与 `roundMediaRefsOf(round)` 取交集再触盘核验（fail-closed），通过后作为 `images` 供 saucenao 反查。 */
  refs?: readonly string[];
}

/** 单次 EH 派单最多带几张附图。 */
export const EH_DISPATCH_MAX_REFS = 5;
/** 附图只收安全形状的 `inbound/` 直系图片文件（拒 `..`、子目录、`gen/`、`browser/` 与非图片后缀）。 */
const EH_DISPATCH_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp)$/i;

/**
 * 附图围栏（fail-closed，纯同步）：>5 张拒；每张须为安全形状的 `inbound/<file>`、必须命中本轮真实附图凭据 `roundMediaRefsOf(round)`
 *（宿主没注入 roundMediaRefsOf 时任何 refs 都拒）、再经 `resolveOutboundTarget` 双根解析 + `validateMedia`（存在 / 非软链 / 图片魔数 / 不超限）核验。
 * 任一违规返回 undefined（调用方同步拒 `eh_dispatch_bad_ref`），通过则返回去重保序的相对路径。
 */
export function fenceEhDispatchRefs(
  rawRefs: readonly unknown[] | undefined,
  opts: { round: unknown; deps: Pick<DispatchEhDeps, "roundMediaRefsOf" | "mediaRoot" | "sandboxRoot" | "chatKeyOf">; chatKey: string },
): string[] | undefined {
  const list = Array.isArray(rawRefs) ? rawRefs : [];
  if (list.length === 0) return [];
  if (list.length > EH_DISPATCH_MAX_REFS) return undefined;
  const roundRefs = opts.deps.roundMediaRefsOf?.(opts.round);
  if (!roundRefs) return undefined;
  const allowed = new Set(roundRefs.filter((ref): ref is string => typeof ref === "string"));
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== "string" || !EH_DISPATCH_REF_RE.test(raw.trim())) return undefined;
    const ref = raw.trim();
    // 不在本轮真实附图凭据内 → 整单拒（fail-closed，绝不静默忽略某一张）；重复项去重
    if (!allowed.has(ref)) return undefined;
    if (out.includes(ref)) continue;
    const target = resolveOutboundTarget({
      ...(opts.deps.sandboxRoot !== undefined ? { sandboxRoot: opts.deps.sandboxRoot } : {}),
      mediaRoot: opts.deps.mediaRoot,
      chatKey: opts.chatKey,
      relPath: ref,
    });
    if (!target.ok || validateMedia(ref, { mediaRoot: target.root, maxMediaBytes: DEFAULT_LIMITS.maxMediaBytes }) !== null) return undefined;
    out.push(ref);
  }
  return out;
}

export const EH_DISPATCH_TASK_MAX = 1000;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const EH_DISPATCH_JOB_TIMEOUT_MS = EH_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** chatKey 解析不出合法会话地址时的同步回执 key（文案表暂无此键则回落内联文案，绝不裸吐 key 给模型）。 */
const CHAT_UNKNOWN_KEY = "eh_dispatch_chat_unknown";
const CHAT_UNKNOWN_TEXT = requireMessage(undefined, "eh_chat_unknown");

export interface EhJobSettledEvent {
  readonly conversationId: string;
  readonly jobId: string;
  readonly status: SubagentStatus;
  /** 已落盘的原图（eh/…），按抓取顺序。 */
  readonly mediaPaths: readonly string[];
  /** 内核显式核验的画廊 / 阅读页链接（去重）。 */
  readonly verifiedUrls: readonly string[];
  /** 已落盘的可出站文件（基座收获的 `sandbox/*.zip` 与 `eh_browse(action="pack")` 打出的单卷合并去重），不静默丢弃。 */
  readonly filePaths: readonly string[];
  /** 其中已由宿主直接发到当前聊天的文件（平台 file 能力为真且 deliverOutbound 成功）；缺省即一个都没发出去。 */
  readonly deliveredFilePaths?: readonly string[];
  /** 失败回注文案（已脱敏清洗）；ok / aborted 时缺省。 */
  readonly failure?: string;
}

/** 派单入口比工具包依赖多出来的宿主能力（Task 12 接线时并入 ToolPackageDeps；这里全部可选，缺即机械拒绝）。 */
export interface DispatchEhExtraDeps {
  /** 异步任务协调器：硬前提，宿主没注入就不注册（与 job_control 同款）。 */
  asyncJobCoordinator?: Pick<AsyncJobCoordinator, "enqueue">;
  /** conversationId → 该会话生效的 eh 角色有序候选链（已去重）。 */
  ehChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** 任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onEhJobSettled?: (event: EhJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
}

export type DispatchEhDeps = ToolPackageDeps & DispatchEhExtraDeps;

/** 派单回执取词回调：按 eh_dispatch_<k> 取文案并渲染 {{var}}（调用方决定文案来自哪个工具包的 key）。 */
export type EhDispatchSay = (key: string, vars?: Record<string, string>) => string;

/**
 * EH 域名判定（dispatch_research 分流围栏用）：去首尾空白与方括号后经 new URL 取主机名，复用 eh-http 的
 * EH_HOST_RULES_HTML（e-hentai.org / exhentai.org 及其子域，后缀伪造拒绝）——与内核白名单同一事实源。
 * 只看域名不看路径：任何 EH 站点链接（含 /tag/ /uploader/ 等非法子路径）都不得流进普通有网浏览器。
 */
export function isEhDomainUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return false;
  let host: string;
  try {
    host = new URL(trimmed).hostname;
  } catch {
    return false;
  }
  return isAllowedEhHost(host, "html");
}

/**
 * 起点链接围栏：只认 e-hentai.org / exhentai.org 的画廊（/g/<gid>/<token>/）或阅读页（/s/<ptoken>/<gid>-<page>），
 * 返回规范链接；非字符串 / 空 / 别的站点或路径一律 undefined。模型偶尔把链接包在方括号里，先剥掉。
 */
export function canonicalEhUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return undefined;
  return parseEhGalleryUrl(trimmed)?.canonicalUrl ?? parseEhReaderUrl(trimmed)?.canonicalUrl;
}

export function createDispatchEhTool(manifest: ToolManifest, deps: DispatchEhDeps): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;
  // 装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "eh");
  const messages = deps.prompts.messages;
  const say: EhDispatchSay = (key, vars = {}) => renderTemplate(manifest.messages[key] ?? messages[key] ?? key, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchEhArgs>(manifest),
    execute: (args, api, context) => executeEhDispatch(args, api, context, deps, bundle, say),
  });
}

/**
/**
 * EH 派单受理全流程（同步阶段零网络、任何一步失败都不占槽、不起 EH 管家；受理后立即返回，后台独立跑完经协调器回注）。
 * 由 dispatch_research 的 EH 分支（传入 research_eh_* 映射后的 deps 与 say）与停用包 dispatch_eh 的薄壳共用；
 * 起点链接的规范化在这里完成（canonicalEhUrl），调用方无需预处理。
 */
export async function executeEhDispatch(
  args: DispatchEhArgs,
  api: ToolExecutionApi,
  context: { readonly abortSignal?: AbortSignal },
  deps: DispatchEhDeps,
  bundle: AgentBundle,
  say: EhDispatchSay,
): Promise<{ output: Array<{ type: string; text: string }> }> {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) throw new Error(say("eh_dispatch_stopped"));

  // 1. 参数（纯校验，先于一切 I/O）
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (!task) throw new Error(say("eh_dispatch_task"));
  if (task.length > EH_DISPATCH_TASK_MAX) throw new Error(say("eh_dispatch_task_long"));
  let url: string | undefined;
  if (args.url !== undefined) {
    url = canonicalEhUrl(args.url);
    if (url === undefined) throw new Error(say("eh_dispatch_url_bad", { url: typeof args.url === "string" ? args.url : String(args.url) }));
  }
  const convKey = String(api.conversationId);

  // 2. 热开关
  if (deps.browserEnabled?.() === false) throw new Error(say("eh_dispatch_disabled"));

  // 3. 模型链
  const candidates = deps.ehChainOf?.(convKey) ?? [];
  const models = deps.models;
  if (candidates.length === 0 || !models) throw new Error(say("eh_dispatch_no_model"));
  const circuit = deps.modelCircuit;

  // 4. 轮次快照：原请求消息 id 只为回注轮引用，拿不到不拒单
  let originMsgId: number | string | undefined;
  let round: unknown;
  try {
    const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
    round = live?.run?.inputs?.[0];
    const messageId = round !== undefined ? deps.triggerOf?.(round)?.messageId : undefined;
    if (typeof messageId === "number" || typeof messageId === "string") originMsgId = messageId;
  } catch {
    // 轮次只是锦上添花：快照失败照常派单，回注不带引用
  }

  // 5. 并发槽：同群同 kind 单飞；停机后拒绝
  //    会话归属必须解析出合法三段式 chatKey（platform:kind:id）：未登记会话 / 宿主未注入 / 吐回裸 conversationId
  //    一律 fail-closed 拒单——回退裸 conversationId 进协调器，回注阶段会按它新建幽灵群会话
  const chatKey = deps.chatKeyOf?.(convKey);
  if (typeof chatKey !== "string" || parseChatAddress(chatKey) === undefined) {
    const text = say(CHAT_UNKNOWN_KEY);
    throw new Error(text === CHAT_UNKNOWN_KEY ? CHAT_UNKNOWN_TEXT : text);
  }
  // 5a. 附图围栏（fail-closed）：refs 必须是本轮真实附过的 inbound/* 图片（与 roundMediaRefsOf 取交集）并触盘核验
  const images = fenceEhDispatchRefs(args.refs, { round, deps, chatKey });
  if (!images) throw new Error(say("eh_dispatch_bad_ref"));

  // 5b. 宿主上下文信封（本轮引用原文 + 近期原话）必须在同步阶段抓取（原轮收尾后轮级登记即清空）；EH 管家只经 eh_browse 出网，不脱敏 EH 链接
  const contextEnvelope = snapshotDispatchContextEnvelope({ chatKey, round, roundQuotedTextOf: deps.roundQuotedTextOf, recentMessagesOf: deps.recentMessagesOf });

  let handle: ReturnType<typeof coordinator.enqueue>;
  try {
    handle = coordinator.enqueue({
      chatKey,
      kind: EH_SUBAGENT_KIND,
      brief: task.slice(0, BRIEF_MAX),
      ...(originMsgId !== undefined ? { originMsgId } : {}),
      timeoutMs: EH_DISPATCH_JOB_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof AsyncJobBusyError) {
      throw new Error(say(error.reason === "slot_busy" ? "eh_dispatch_inflight" : "eh_dispatch_group_busy"));
    }
    if (error instanceof AsyncJobsStoppedError) throw new Error(say("eh_dispatch_stopped"));
    throw error;
  }
  const jobId = handle.jobId;

  // 后台独立执行：不碰当前轮的 api / context，不触发 onLongWork；结算只走协调器 settle
  void (async () => {
    let result: EhSubagentResult;
    try {
      result = await runEhSubagent({
        conversationId: convKey,
        jobId,
        task,
        ...(url !== undefined ? { url } : {}),
        ...(contextEnvelope ? { contextEnvelope } : {}),
        ...(images.length > 0 ? { images } : {}),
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
      const failure = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], EH_SUBAGENT_FAILURE_MAX) || say("eh_dispatch_no_output");
      result = {
        outcome: { status: "failed", summary: sanitizeSubagentSummary(failure), verifiedUrls: [], mediaPaths: [], usage: [], steps: 0, durationMs: 0 },
        failure,
        filePaths: [],
      };
    }
    const status = result.outcome.status;
    // 宿主直发文件：成功结局且平台 file 能力为真（capabilitiesOf 收 String(targetConvId)，缺省 / 抛错 / 非 true 一律 fail-closed）才入队；
    // 围栏剔除的、平台发不了的、deliverOutbound 抛错的一律留在 filePaths 降级为「仅落盘」提示，绝不阻断 settle
    const delivery = await deliverEhJobFiles(result, { chatKey, jobId, signal: handle.signal, deps });
    try {
      // 文件清单一并交给协调器：已直发的进 deliveredFilePaths（回注帧改用「已直发」提示），其余留在 filePaths
      await handle.settle(
        {
          ...result.outcome,
          ...(result.filePaths.length > 0 ? { filePaths: delivery.remaining } : {}),
          ...(delivery.delivered.length > 0 ? { deliveredFilePaths: delivery.delivered } : {}),
        },
        status === "aborted" ? "none" : "inject",
      );
    } finally {
      try {
        deps.onEhJobSettled?.({
          conversationId: convKey,
          jobId,
          status,
          mediaPaths: result.outcome.mediaPaths,
          verifiedUrls: result.outcome.verifiedUrls,
          filePaths: result.filePaths,
          ...(delivery.delivered.length > 0 ? { deliveredFilePaths: delivery.delivered } : {}),
          ...(result.failure !== undefined ? { failure: result.failure } : {}),
        });
      } catch {
        // 观察回调异常不影响收尾
      }
    }
  })().catch((error: unknown) => {
    console.error(`[fish] eh subagent job crashed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
  });

  return { output: [{ type: "text", text: say("eh_dispatch_accepted") }] };
}

/**
 * EH 派单成品文件的宿主直发（与机械 `/eh` 同款围栏）：先解析当前活跃会话（切人格后落新会话，不投冷会话），
 * `capabilitiesOf(String(targetConvId))?.file === true` 才放行（未注入 capabilitiesOf 同样 fail-closed）；可发路径经 `filterOutboundFiles` 后整批交给 `deliverOutbound`。
 * 任何一步缺失 / 抛错都只告警，返回「全部未发」，绝不影响 settle 与用量落账。
 */
async function deliverEhJobFiles(
  result: EhSubagentResult,
  ctx: { chatKey: string; jobId: string; signal: AbortSignal; deps: DispatchEhDeps },
): Promise<{ delivered: string[]; remaining: string[] }> {
  const { chatKey, jobId, signal, deps } = ctx;
  const all = [...new Set(result.filePaths)];
  const none = { delivered: [] as string[], remaining: all };
  if (result.outcome.status !== "ok" || signal.aborted || all.length === 0 || !deps.deliverOutbound) return none;
  let targetConvId: ConversationId | undefined;
  try {
    targetConvId = deps.activeConversationIdOf ? await deps.activeConversationIdOf(chatKey) : undefined;
  } catch (error) {
    console.warn(`[fish] eh job ${jobId} 解析活跃会话失败，文件不直发：${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
    return none;
  }
  if (targetConvId === undefined) return none;
  let fileSupported: boolean;
  try {
    fileSupported = deps.capabilitiesOf?.(String(targetConvId))?.file === true;
  } catch (error) {
    console.warn(`[fish] eh job ${jobId} 读取平台能力失败，文件不直发：${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
    return none;
  }
  if (!fileSupported) return none;
  const sendable = filterOutboundFiles(all, {
    mediaRoot: deps.mediaRoot,
    ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
    chatKey,
  });
  if (sendable.length === 0) return none;
  const payloads = buildOutboundFilePayloads(sendable, { keyPrefix: `eh-job-file:${jobId}`, at: Date.now() });
  const delivered: string[] = [];
  for (let i = 0; i < payloads.length; i += 1) {
    try {
      await deps.deliverOutbound(targetConvId, [payloads[i]!]);
      delivered.push(sendable[i]!);
    } catch (error) {
      console.warn(`[fish] eh job ${jobId} 文件直发失败（${sendable[i]}），降级为仅落盘提示：${cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 200)}`);
    }
  }
  const deliveredSet = new Set(delivered);
  return { delivered, remaining: all.filter((path) => !deliveredSet.has(path)) };
}
