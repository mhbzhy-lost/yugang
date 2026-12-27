/**
 * `dispatch_research` 派单入口（Spec §2.2 / §3.3，Plan Wave 3 Task 7；Review Focus #4 的 seen-links 跨子代理防洗白）：
 * 主鱼同步受理 → 调研子代理（`./index.ts` 的 `runResearchSubagent`）后台查资料 → 完成后经 AsyncJobCoordinator 回注主鱼开新轮。
 *
 * 同步阶段（全部零网络、任何一步失败都不占槽、不起调研）：
 *   1. 参数：task 去首尾空白后非空且 ≤2000 字；urls 可选、≤5 条、逐条过 `validateBrowserUrl`（公网 http/https，
 *      内网 / 容器名 / 非 HTTP 协议一律拒）。urls 只渲染进任务帧供模型优先访问，**不**进 seen-links——
 *      链接能否放行只看浏览器实际核验的 verifiedFinalUrls；
 *   2. 轮次：LiveDoc 快照取本轮 round，拿不到即拒（回注轮要引用原请求，无法快照轮次就不派单）；
 *   3. 通道：至少一条调研通道就绪（search / x_search / bili_search 任一有凭据，或 browser 热开关开 + 客户端 + 模型，或 slang_lookup 热梗百科已装配）；
 *   4. 模型链：researchChainOf(conversationId) 非空（宿主经 resolveSubagentModelChain(…, "research") 预解析）；
 *   5. 会话快照：persona / chatKey 同步冻结（原轮在工具返回后即收尾，后台调研只能用这份只读副本）；
 *   5b. 本群视频池快照：同步期读一次 fish.video_pool（videoPoolKeyOf(chatKey, conversationId)），深拷贝成任务期内存去重表
 *      交给子代理 bili_search 标「本群已分享 / 近期已见」——只读快照 + 内存写入，绝不落主库；读失败降级为空表，不阻断派单；
 *      宿主已经显式注入 researchKernelOptions.biliPool 时不覆盖；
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
 *
 * EH 薄分流（2026-12-16 工具面瘦身：dispatch_eh 并入本入口）：`mode: "eh"`，或 mode 缺省但 urls 任一条命中 EH 域名
 * （isEhDomainUrl：e-hentai.org / exhentai.org 及子域，只看域名不看路径）→ 转交 EH 内核 executeEhDispatch（独立 Cookie 内存隔离，
 * 绝不经普通 browser 侧车）；`mode: "general"` 携 EH 域名硬拒（research_eh_mode_required）。分流与围栏必须在
 * validateBrowserUrl 逐条规范化**之前**完成，否则 EH 链接会以「公网 https」身份混进普通调研。EH 分支回执用本工具包的
 * research_eh_* 键，经 ehDispatchDepsOf 映射成内核认的 eh_dispatch_*（11 键全覆盖，含运行器 failureOf 直读的
 * eh_dispatch_timeout / eh_dispatch_no_output），缺一就会退化为裸 key。
 * 围栏同样覆盖 task 正文（2026-12-16 审查修复 F-8ad6c6386e48）：urls 干净但 task 里写了 EH 链接，调研子代理会把它当成
 * 起始网址交给普通 browser（或用 search 搜到 EH 页）——所以 task 里的 EH 域名链接（extractLinks 抽取）与 urls 同等对待：
 * 显式 general 或未自动识别到 EH 模式时一律 research_eh_mode_required，要求显式 mode: "eh" 且把合法画廊 / 阅读页链接放进 urls。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireMessage, loadAgentBundle, renderTemplate, type AgentBundle } from "../../prompt/index.ts";
import { AGENTS_ROOT } from "../../paths.ts";
import type { AsyncJobCoordinator } from "../../app/async-jobs.ts";
import type { FishModelConfig } from "../../model/config.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { validateBrowserUrl } from "../../browser/ssrf.ts";
import { manifestParameters, toolFullDescription } from "../../tools/manifest.ts";
import { EH_HOST_RULES_HTML, isAllowedEhHost } from "../../tools/eh_browse/eh-http.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { BiliSearchPoolAccess } from "../../tools/bili_search/tool.ts";
import { VideoPoolDoc, videoPoolKeyOf, type VideoPoolState } from "../../external/video-pool.ts";
import type { SubagentModelRef } from "../types.ts";
import { enqueueOrMapError, loadDispatchBoilerplate, logSubagentCrash, readCurrentRound, resolveDispatchChatKey } from "../dispatch-common.ts";
import {
  EH_DISPATCH_TASK_MAX,
  canonicalEhUrl,
  executeEhDispatch,
  isEhDomainUrl,
  type DispatchEhDeps,
  type EhDispatchSay,
  type EhJobSettledEvent,
} from "../eh/dispatch-tool.ts";
import { RESEARCH_SUBAGENT_KIND, RESEARCH_SUBAGENT_TIMEOUT_MS, runResearchSubagent, type ResearchRoundSnapshot } from "./index.ts";
import { snapshotDispatchContextEnvelope } from "../context-envelope.ts";
import { probeResearchChannels, type ResearchKernelOptions } from "./tools.ts";

/** args 静态类型：与 Spec §2.2 精确 Schema 一一对应（运行时 Schema 只有 manifest 这一份）。 */
export interface DispatchResearchArgs {
  task: string;
  urls?: string[];
  /** 仅 EH 模式可用：本轮真实附图（`inbound/*`，≤5 张），EH 管家以图反查出处；非 EH 模式传了非空 refs 同步拒 `research_refs_eh_only`。 */
  refs?: string[];
  /** 缺省按 urls 域名自动识别：eh = 交给 EH 管家；general = 普通调研（携 EH 域名硬拒）。 */
  mode?: "general" | "eh";
}

export const RESEARCH_DISPATCH_TASK_MAX = 2000;
/** 起始网址上限（与 Spec §2.2 `urls?: string[]` 的 schema maxItems 对齐）。 */
export const RESEARCH_DISPATCH_URLS_MAX = 5;
/** 派单层作业硬超时：晚于运行器自身的硬超时整 60s，确保「超时」先按失败回注，而不是被协调器当成停机中止。 */
export const RESEARCH_DISPATCH_JOB_TIMEOUT_MS = RESEARCH_SUBAGENT_TIMEOUT_MS + 60_000;
/** 在途简述截断上限（协调器登记时还会再清洗到 60 码点）。 */
const BRIEF_MAX = 200;
/** 兜底失败回注的清洗上限（与 runResearchSubagent 的失败摘要同款）。 */
const CRASH_SUMMARY_MAX = 500;
/** chatKey 解析不出合法会话地址时的同步回执 key（文案表暂无此键则回落内联文案，绝不裸吐 key 给模型）。 */
const CHAT_UNKNOWN_KEY = "research_dispatch_chat_unknown";
const CHAT_UNKNOWN_TEXT = requireMessage(undefined, "research_chat_unknown");

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * 文本里的 EH 站点链接（文件内自包含，S8）：大小写不敏感、带不带 scheme 都认——`HTTPS://E-HENTAI.ORG/g/1/a`、
 * `e-hentai.org/g/1/a`、`[ExHentai.org/s/x/1-1]` 一律命中，不依赖 extractLinks 的大小写与 scheme 口径。
 * 主机边界由前后断言钉死（前缀 / 后缀伪造都不算），候选主机再交 eh-http 的 isAllowedEhHost 终审（主机表单一事实源）；
 * 返回按原文命到的片段（含路径，供回执展示），没命中返回 undefined。
 */
const EH_LINK_RE = new RegExp(
  String.raw`(?<![a-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:${EH_HOST_RULES_HTML.map(escapeRegExp).join("|")})(?![a-z0-9.-])(?:[/?#][^\s<>\[\]()"'，。；：]*)?`,
  "gi",
);
function findEhLink(text: string): string | undefined {
  for (const match of text.matchAll(EH_LINK_RE)) {
    const host = match[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
    if (isAllowedEhHost(host, "html")) return match[0];
  }
  return undefined;
}
/** urls 条目是否指向 EH：带 scheme 的直接按主机判定；裸域名（e-hentai.org/g/1/a，可带方括号）补 https 后同样只看主机。 */
function isEhRef(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return isEhDomainUrl(raw) || isEhDomainUrl(`https://${raw.trim()}`);
}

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
  /** conversationId → 该会话生效的 eh 角色有序候选链（宿主经 resolveSubagentModelChain(…, "eh") 预解析）；EH 分支用。 */
  ehChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /** EH 分支任务收尾观察回调（日志 / 测试），异常不影响收尾。 */
  onEhJobSettled?: (event: EhJobSettledEvent) => void;
  /** agents/ 根目录；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
}

export type DispatchResearchDeps = ToolPackageDeps & DispatchResearchExtraDeps;

/**
 * 把 dispatch_research 的 research_eh_* 回执映射成 EH 内核认的视图：返回给 executeEhDispatch 的 deps
 * （prompts.messages 就地补全 11 个 eh_dispatch_* 键，research_eh_* 优先于中央视图里的同名 eh_dispatch_*）
 * 与按 eh_dispatch_<k> 取词的 say。工厂期调用一次，与 EH 装配包一起复用。
 * 11 键逐 key 字面取（prompt 审查的死文案扫描只认 messages["…"] 写法）：运行器 failureOf 直读
 * deps.prompts.messages["eh_dispatch_timeout" / "eh_dispatch_no_output"]，映射缺一即退化为裸 key。
 */
export function ehDispatchDepsOf(deps: DispatchResearchDeps, manifest: ToolManifest): { deps: DispatchEhDeps; say: EhDispatchSay } {
  const messages = deps.prompts.messages;
  const ehKeyMap: Record<string, string> = {};
  const put = (target: string, text: string | undefined): void => {
    if (text !== undefined) ehKeyMap[target] = text;
  };
  put("eh_dispatch_accepted", manifest.messages["research_eh_accepted"] ?? messages["research_eh_accepted"]);
  put("eh_dispatch_task", manifest.messages["research_eh_task"] ?? messages["research_eh_task"]);
  put("eh_dispatch_task_long", manifest.messages["research_eh_task_long"] ?? messages["research_eh_task_long"]);
  put("eh_dispatch_url_bad", manifest.messages["research_eh_url_bad"] ?? messages["research_eh_url_bad"]);
  put("eh_dispatch_bad_ref", manifest.messages["research_eh_bad_ref"] ?? messages["research_eh_bad_ref"]);
  put("eh_dispatch_disabled", manifest.messages["research_eh_disabled"] ?? messages["research_eh_disabled"]);
  put("eh_dispatch_no_model", manifest.messages["research_eh_no_model"] ?? messages["research_eh_no_model"]);
  put("eh_dispatch_inflight", manifest.messages["research_eh_inflight"] ?? messages["research_eh_inflight"]);
  put("eh_dispatch_group_busy", manifest.messages["research_eh_group_busy"] ?? messages["research_eh_group_busy"]);
  put("eh_dispatch_stopped", manifest.messages["research_eh_stopped"] ?? messages["research_eh_stopped"]);
  put("eh_dispatch_timeout", manifest.messages["research_eh_timeout"] ?? messages["research_eh_timeout"]);
  put("eh_dispatch_no_output", manifest.messages["research_eh_no_output"] ?? messages["research_eh_no_output"]);
  const mappedDeps = {
    ...deps,
    prompts: { ...deps.prompts, messages: { ...deps.prompts.messages, ...ehKeyMap } },
  } as DispatchEhDeps;
  const say: EhDispatchSay = (key, vars = {}) => renderTemplate(ehKeyMap[key] ?? mappedDeps.prompts.messages[key] ?? key, vars);
  return { deps: mappedDeps, say };
}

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

/**
 * 派单同步期读本群 fish.video_pool 并深拷贝成任务期内存去重表（子代理 bili_search 零主库写入：read 返回内存态、
 * update 只改内存态）。原轮在工具返回后即收尾、api 即失效，所以必须在同步期读；快照异常降级为空表，绝不阻断派单。
 */
export async function snapshotBiliPoolOf(read: () => Promise<unknown>): Promise<BiliSearchPoolAccess> {
  let poolSnap: VideoPoolState | undefined;
  try {
    poolSnap = (await read()) as VideoPoolState | undefined;
  } catch (error) {
    console.warn(`[鱼缸] dispatch_research 读取本群视频池快照失败，按空表降级：${error instanceof Error ? error.message : String(error)}`);
  }
  const state: VideoPoolState = { items: (poolSnap?.items ?? []).map((item) => ({ ...item })) };
  return {
    read: async () => state,
    update: async (mutator) => {
      mutator(state);
    },
  };
}

export function createDispatchResearchTool(manifest: ToolManifest, deps: DispatchResearchDeps): ToolRegistration | undefined {
  // 协调器缺失不注册；装配包在工厂期读一次（缺文件 / 空文件 / Schema 不合法直接抛错拒启，与 loadPrompts 同口径）
  const boilerplate = loadDispatchBoilerplate(manifest, deps, RESEARCH_SUBAGENT_KIND);
  if (!boilerplate) return undefined;
  const { coordinator, bundle, say } = boilerplate;
  // EH 装配包同样工厂期加载并就绪（agents/eh 缺文件同样拒启，不能等模型用到才发现）
  const ehBundle: AgentBundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "eh");
  const eh = ehDispatchDepsOf(deps, manifest);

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

      // 1b. EH 分流围栏：必须先于下面 validateBrowserUrl 逐条规范化——EH 域名链接只要进了普通校验就会以「公网 https」
      //     身份流进有网 browser 侧车。显式 general + EH 域名硬拒；eh 或自动识别到 EH 域名 → 校验 urls 0–1 条后转交 EH 内核。
      //     task 正文里的 EH 链接与 urls 同等对待（子代理会把它当起始网址 / 搜索词用）：除 mode: eh 外一律硬拒。
      const ehMode =
        args.mode === "eh" ||
        (args.mode !== "general" && Array.isArray(args.urls) && args.urls.some(isEhRef));
      // refs（以图反查）是 EH 管家的专属能力：非 EH 模式（显式 general 或缺省未识别到 EH）传了非空 refs 同步拒，绝不静默忽略
      if (!ehMode && Array.isArray(args.refs) && args.refs.length > 0) throw new Error(say("research_refs_eh_only"));
      if (args.refs !== undefined && args.refs !== null && !Array.isArray(args.refs)) throw new Error(say(ehMode ? "research_eh_bad_ref" : "research_refs_eh_only"));
      const shownOf = (raw: unknown): string => String(typeof raw === "string" ? raw.trim() : raw);
      // task 正文扫描用文件内自包含的 findEhLink（大小写不敏感 + 裸域名），不吃 extractLinks 的口径
      const ehInTask = args.mode === "eh" ? undefined : findEhLink(task);
      if (args.mode === "general") {
        const hit = (Array.isArray(args.urls) ? args.urls.find(isEhRef) : undefined) ?? ehInTask;
        if (hit !== undefined) throw new Error(say("research_eh_mode_required", { url: shownOf(hit) }));
      } else if (!ehMode && ehInTask !== undefined) {
        // mode 缺省且 urls 没命中 EH：task 里的 EH 链接说明这是 EH 任务，必须显式 mode: "eh"（合法画廊 / 阅读页链接放进 urls），
        // 不许普通调研偷偷绕道
        throw new Error(say("research_eh_mode_required", { url: shownOf(ehInTask) }));
      }
      if (ehMode) {
        if (task.length > EH_DISPATCH_TASK_MAX) throw new Error(say("research_eh_task_long"));
        let url: string | undefined;
        if (args.urls !== undefined && args.urls !== null) {
          const shown = (raw: unknown): string => (typeof raw === "string" ? raw : String(raw));
          const bad = (raw: unknown): Error => new Error(say("research_eh_url_bad", { url: shown(raw) }));
          if (!Array.isArray(args.urls)) throw bad(args.urls);
          // 最多 1 条：多于 1 条时报第 2 条（与普通路径「起始网址 …/5 用不了」的报法一致）
          if (args.urls.length > 1) throw bad(args.urls[1]);
          if (args.urls.length === 1) {
            url = canonicalEhUrl(args.urls[0]);
            if (url === undefined) throw bad(args.urls[0]);
          }
        }
        return executeEhDispatch(
          { task, ...(url !== undefined ? { url } : {}), ...(Array.isArray(args.refs) ? { refs: args.refs } : {}) },
          api,
          context,
          eh.deps,
          ehBundle,
          eh.say,
        );
      }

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
      const round = await readCurrentRound(api, api.conversationId, context);
      if (round === undefined) throw new Error(say("research_dispatch_round_missing"));

      // 3. 通道：至少一条调研腿可用（slang_lookup 只读热梗百科也是一条腿：无搜索凭据、无浏览器时仍能受理派单，审查修复 F-ce074d511a1d）
      const convKey = String(api.conversationId);
      const channels = probeResearchChannels(deps, convKey);
      if (!(channels.search || channels.xSearch || channels.biliSearch || channels.browser || channels.slang)) throw new Error(say("research_dispatch_unavailable"));

      // 4. 调研模型链
      const candidates = deps.researchChainOf?.(convKey) ?? [];
      if (candidates.length === 0 || !deps.models) throw new Error(say("research_dispatch_no_model"));

      // 5. 会话快照（原轮收尾后回调即清空，后台只认这份副本）
      //    会话归属必须解析出合法三段式 chatKey（platform:kind:id）：sessionScope 与 chatKeyOf 都给不出
      //    （未登记会话 / 宿主未注入 / 吐回裸 conversationId）一律 fail-closed 拒单，绝不回退裸 conversationId（回注会新建幽灵群会话）
      const scope = deps.sessionScopeOf?.(convKey);
      const chatKey = resolveDispatchChatKey(deps, convKey, { preferScope: true });
      if (chatKey === undefined) {
        const text = say(CHAT_UNKNOWN_KEY);
        throw new Error(text === CHAT_UNKNOWN_KEY ? CHAT_UNKNOWN_TEXT : text);
      }
      const snapshot: ResearchRoundSnapshot = {
        round,
        persona: scope?.persona ?? "默认",
        chatKey,
      };
      // 宿主上下文信封（本轮引用原文 + 近期原话）必须在同步阶段抓取（原轮收尾后轮级登记即清空）；
      // 普通调研开 redactEhLinks：信封里的 EH 链接一律脱敏，严禁经信封流进有网浏览器
      const contextEnvelope = snapshotDispatchContextEnvelope({
        chatKey,
        round,
        roundQuotedTextOf: deps.roundQuotedTextOf,
        recentMessagesOf: deps.recentMessagesOf,
        redactEhLinks: true,
      });

      // 5b. 本群视频池只读快照 → 任务期内存去重表（同群调研子代理的 bili_search 能看到本群已分享过的 BV 并标提示；
      //     宿主显式注入了 biliPool 时不覆盖）。必须在同步期读：原轮收尾后 api 即失效。
      const injectedKernel = deps.researchKernelOptions;
      const kernelOptions: ResearchKernelOptions | undefined =
        injectedKernel?.biliPool !== undefined
          ? injectedKernel
          : {
              ...injectedKernel,
              biliPool: await snapshotBiliPoolOf(() => api.snapshot(VideoPoolDoc, videoPoolKeyOf(snapshot.chatKey, api.conversationId), context)),
            };

      // 6. 并发槽：同群同 kind 单飞；停机后拒绝
      const trigger = deps.triggerOf?.(round);
      const handle = enqueueOrMapError(coordinator, {
        chatKey: snapshot.chatKey,
        kind: RESEARCH_SUBAGENT_KIND,
        brief: task.slice(0, BRIEF_MAX),
        ...(trigger?.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
        timeoutMs: RESEARCH_DISPATCH_JOB_TIMEOUT_MS,
      }, {
        inflight: () => say("research_dispatch_inflight"),
        groupBusy: () => say("research_dispatch_group_busy"),
        stopped: () => say("research_dispatch_stopped"),
      });
      const jobId = handle.jobId;
      const models = deps.models;
      const circuit = deps.modelCircuit;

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
            ...(contextEnvelope ? { contextEnvelope } : {}),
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
        logSubagentCrash("research", error);
      });

      return { output: [{ type: "text", text: say("research_dispatch_accepted") }] };
    },
  });
}
