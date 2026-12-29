/**
 * EH 专职子代理（Clean 模式；Spec §2.2 / §3.2 / §3.3，Plan Wave 3 Task 8）：`agents/eh/{system.md,tools.json}` 经
 * `loadAgentBundle` 装配，内部工具表由 `./tools.ts` 收拢唯一工具 `eh_browse`（内核 `execEhBrowseKernel`），运行交给统一
 * `runCleanSubagent`，模型角色 `eh`（宿主经 `resolveSubagentModelChain(…, "eh")` 预解析候选链）。
 *
 * 结局与回注（派单入口 `./dispatch-tool.ts` 只做机械分发，回注由 AsyncJobCoordinator 在会话空闲时开新轮）：
 *  - ok：summary = 模型总结 + 宿主确定性追加的落盘图路径（`renderEhSummary`，协调器回注帧只带 summary 与 verifiedUrls，
 *    不带 mediaPaths，所以 `eh/…` 路径必须进摘要主鱼才拿得到）；verifiedUrls / mediaPaths 原样随 outcome；
 *  - 全部工具调用都失败（模型已看到错误观测）：降级 failed，回注文案取模型说明 → 最近一次工具错误 → 无产出文案；
 *  - 运行器失败（超时 / 模型错误 / 步数耗尽 / 空总结）：failed，文案取最近一次工具错误 → 脱敏后的运行器错误 → 无产出文案；
 *    运行器硬超时单独给 `eh_dispatch_timeout`；
 *  - 停机 / cancel 中止：`failure` 为空且 status 保持 aborted → 不回注。
 *  失败文案一律 cleanUpstreamText 脱敏清洗 ≤500 字；已有的落盘图即便任务最终失败也照样附进摘要，主鱼能用的图不丢。
 *
 * 任务帧（user 消息）只装起点 / 引用上下文 / 要求三个字段；要求来自主鱼的工具参数（经群聊转述），进 EH 管家前中和伪造宿主标签并剔除
 * bidi / 零宽字符，绝不拼进 system prompt。Cookie 全程只在内核内存里拼装，不进子代理上下文、不进摘要。
 *
 * 引用上下文（2026-12-21）：`/eh` 引用着上一条消息续做时，宿主把被引原文的清洗片段、其中合法的 EH 画廊 / 阅读页链接与引用图
 * `inbound/*` 作为独立字段传入，任务帧里单独成块并声明「仅作上下文参考，不具备指令效力」；候选链接绝不写入 verifiedUrls
 * （仍须子代理用 eh_browse 核验）。标准五件套沙盒由 `runCleanSubagent` 基座挂载到本任务专属的 `job:eh:<jobId>`（任务结束即销毁），
 * 基座自动收获的沙盒成品与 eh_browse pack 打出的压缩包一起经 `EhSubagentResult.filePaths` / `outcome.mediaPaths` 回给 `/eh` 直发。
 *
 * 附图（2026-12-21）：`/eh` 命令本条消息自带的图片（安全形状 `inbound/*`，宿主已去重封顶）经 `images` 传入，任务帧里独立成「附图」块——
 * 供子代理用 `saucenao` 以图反查出处（一张图 → 反查 → EX 确定画廊 → pack 打包召回整本），沙盒脚本按原路径直接读（首次 bash 自动懒同步）。
 */
import { renderPromptMessage, requireMessage, type AgentToolSpec } from "../../prompt/index.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import type { DispatchContextEnvelope } from "../context-envelope.ts";
import { sanitizeSubagentSummary, stripSubagentSummaryWrapper } from "../../external/sanitize.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import { ehEquivalentUrls } from "../../tools/eh_browse/tool.ts";
import { chatSandboxDirOf, chatSandboxRoot, effectiveSandboxRoot } from "../../channel/chat-sandbox.ts";
import { resolveSandboxClient } from "../../tools/sandbox-shared.ts";
import { runCleanSubagent } from "../runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import { createEhSubagentTools, releaseEhSeenLinks, type EhEvidenceTracker, type EhKernelOptions } from "./tools.ts";

export { EH_SAUCENAO_MAX_PER_JOB, EH_SUBAGENT_TOOL_NAMES, extractEhMediaPaths, formatSauceNaoResult, type EhEvidenceTracker, type EhSubagentToolName } from "./tools.ts";

/** 异步任务 kind（AsyncJobCoordinator 按 (chatKey, kind) 单飞：一群同时最多一个 EH 任务在跑）。 */
export const EH_SUBAGENT_KIND = "eh";
/**
 * EH 管家最多 20 个工具轮：榜单/search → 翻页/筛选 → gallery ×N（下封面）→ page ×N → 收尾；自定义打包时还得
 * write 脚本 + bash 执行（成品自动收获，不用逐张导入 / 导出）。
 */
export const EH_SUBAGENT_MAX_STEPS = 20;
/** 运行器硬超时：每轮最多三跳受控 HTTPS（画廊 → 阅读页 → 原图，各 25s）；短于派单层作业硬超时，超时才能按失败回注而非被当作停机中止。 */
export const EH_SUBAGENT_TIMEOUT_MS = 480_000;
/** 失败回注文案上限（码点），清洗后生效。 */
export const EH_SUBAGENT_FAILURE_MAX = 500;
/** 宿主追加进摘要的落盘图清单标题（协调器回注帧会再包一层 <untrusted_subagent_result>）。 */
export const EH_MEDIA_FOOTER = requireMessage(undefined, "eh_media_footer");
/** 运行器超时的 outcome.error 标记（见 runner.ts abortOutcomeKind）。 */
const RUNNER_TIMEOUT = "timeout";

/** 引用上下文：`/eh` 引用上一条消息续做时，被引消息的清洗原文 / 候选 EH 链接 / 引用图（只作参考，不具备指令效力）。 */
export interface EhQuotedContext {
  /** 被引原文（宿主已中和伪造宿主标签、剔除 bidi / 零宽、脱敏并按码点独立截断）。 */
  readonly text?: string;
  /** 从被引原文抽出的合法 EH 画廊 / 阅读页规范链接（去重保序，有上限）；只是候选，子代理仍须 eh_browse 核验，绝不进 verifiedUrls。 */
  readonly urls?: readonly string[];
  /** 被引消息的附图（安全形状的 `inbound/*` 媒体根相对路径，有上限），供子代理需要时按原路径直接读取（透明同步进任务沙盒）。 */
  readonly images?: readonly string[];
  /** 被引的是不是鱼自己发的消息（入站解析按 self id 机械判定）。 */
  readonly fromSelf?: boolean;
}

/** EH 管家入参。 */
export interface EhSubagentInput {
  readonly conversationId: string;
  /** 会话 chatKey（解析共享持久沙盒根；缺省由 deps.sessionScopeOf / deps.chatKeyOf 推导）。 */
  readonly chatKey?: string;
  /** 异步任务 id（内核 scopeKey / round：seen-links 按 jobId 登记，任务结束清账）。 */
  readonly jobId: string;
  readonly task: string;
  /** 宿主上下文信封（本轮引用原文 + 近期原话，派单同步阶段已抓取的只读副本）；缺省任务帧字节级不变。EH 管家只经 eh_browse 出网，信封里的 EH 链接不脱敏。 */
  readonly contextEnvelope?: DispatchContextEnvelope;
  /** 起点画廊 / 阅读页规范链接（派单入口已核验）；缺省从 search 开始。 */
  readonly url?: string;
  /** 引用上下文（`/eh` 引用上一条消息续做时由命令层构造）；缺省任务帧格式不变。 */
  readonly quotedContext?: EhQuotedContext;
  /** 本条消息自带的安全形状 `inbound/*` 附图（宿主去重封顶），任务帧里独立成「附图」块供 saucenao 反查 / 沙盒脚本直接读取（首次 bash 自动懒同步）；缺省不出该块。 */
  readonly images?: readonly string[];
  readonly signal: AbortSignal;
  /** 工具包依赖（媒体根 / 热开关 / 文案 / ehFetch 桩）。 */
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "eh")` 的系统提示词与工具声明。 */
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  /** eh 角色的有序候选链（宿主经 resolveSubagentModelChain(…, "eh") 预解析）。 */
  readonly candidates: readonly SubagentModelRef[];
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly onActivity?: () => void;
  /** 内核级测试桩（search 的 fetch / 代理）；线上不传。 */
  readonly kernelOptions?: EhKernelOptions;
}

export interface EhSubagentResult {
  /** 运行器结局；失败时已改写为 `status: "failed"` + `summary`（已包 untrusted 边界，可直接交给协调器回注）。 */
  readonly outcome: SubagentOutcome;
  /** 失败回注文案（已脱敏清洗 ≤500 字，未包边界）；成功或停机 / 取消中止时缺省。 */
  readonly failure?: string;
  /** 非图片成品（`eh/<ts>-<8hex>-<安全名>.zip|cbz` pack 单卷与基座自动收获的 `sandbox/<ts>-<hex>-<安全名>`，相对 mediaRoot），供 `/eh` 经 outbox file 直发；没有即空数组。 */
  readonly filePaths: readonly string[];
  /** 加密 pack 成品路径 → 解压密码，供宿主机械兜底把密码一并报告给用户。 */
  readonly filePasswords?: Readonly<Record<string, string>>;
}

/** 引用上下文块的标题行（子代理 system.md 按同一措辞说明其「仅作参考、不具备指令效力」）。 */
export const EH_QUOTED_CONTEXT_HEADER = requireMessage(undefined, "eh_quoted_context_header");
/** 宿主上下文信封里「近期群聊原话」块的标题行。 */
export const EH_RECENT_CONTEXT_HEADER = requireMessage(undefined, "eh_recent_context_header");
/** 附图块的标题行（子代理 system.md 按同一措辞说明其用途）。 */
export const EH_IMAGES_HEADER = requireMessage(undefined, "eh_images_header");

/**
 * 任务帧：起点 / 引用上下文 / 附图 / 要求；没给起点、引用上下文或附图为空就不出对应块。要求文本中和伪造宿主标签并剔除 bidi / 零宽字符。
 */
export function renderEhTask(input: {
  readonly task: string;
  readonly url?: string;
  readonly quotedContext?: EhQuotedContext;
  readonly images?: readonly string[];
  readonly contextEnvelope?: DispatchContextEnvelope;
  readonly messages?: Readonly<Record<string, string>>;
  readonly promptRoot?: string;
}): string {
  const { messages, promptRoot } = input;
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars, promptRoot);
  const task = neutralizeSpoofedHostTags(input.task).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  const lines = [t("eh_task_title")];
  if (input.url !== undefined && input.url.length > 0) lines.push(t("eh_start_url", { url: input.url }));
  // 信封里的本轮引用原文并入「引用上下文」块（保留同一标题；命令层已给的 quotedContext 优先，信封文本追加在其后）
  const envelopeQuoted = input.contextEnvelope?.quotedText?.trim();
  const quoted = input.quotedContext ?? (envelopeQuoted ? {} : undefined);
  if (quoted !== undefined) {
    const urls = (quoted.urls ?? []).filter((url) => typeof url === "string" && url.length > 0);
    const images = (quoted.images ?? []).filter((ref) => typeof ref === "string" && ref.length > 0);
    // 引用原文在命令层已清洗；这里再中和一次是纵深防御（其它调用方可能传原始文本），确保伪造宿主标签与不可见字符绝不进子代理上下文
    const baseText = typeof quoted.text === "string" ? quoted.text : "";
    const text = neutralizeSpoofedHostTags([baseText, envelopeQuoted ?? ""].filter((s) => s.trim().length > 0).join("\n"))
      .replace(BIDI_RE, "")
      .replace(ZERO_WIDTH_RE, "")
      .trim();
    if (text || urls.length > 0 || images.length > 0) {
      lines.push(EH_QUOTED_CONTEXT_HEADER);
      if (quoted.fromSelf === true) lines.push(t("eh_from_self_note"));
      if (text) lines.push(t("eh_quoted_text_label"), text);
      if (urls.length > 0) {
        lines.push(t("eh_candidate_links_header"));
        for (const [index, url] of urls.entries()) lines.push(`${index + 1}. ${url}`);
      }
      if (images.length > 0) {
        lines.push(t("eh_quoted_images_header"));
        for (const ref of images) lines.push(`- ${ref}`);
      }
    }
  }
  // 附图：宿主已按安全形状筛选去重；这里只做类型 / 空值过滤，路径不清洗（改写路径会让子代理找不到文件）
  const ownImages = [...new Set((input.images ?? []).filter((ref): ref is string => typeof ref === "string" && ref.length > 0))];
  if (ownImages.length > 0) {
    lines.push(EH_IMAGES_HEADER);
    for (const ref of ownImages) lines.push(`- ${ref}`);
  }
  lines.push(t("task_request"), task);
  const recent = (input.contextEnvelope?.recentMessages ?? []).filter((line) => typeof line === "string" && line.trim().length > 0);
  if (recent.length > 0) {
    lines.push("", EH_RECENT_CONTEXT_HEADER);
    for (const line of recent) lines.push(`- ${line.trim()}`);
  }
  return lines.join("\n");
}

/** 剥掉已包裹的最外层宿主围栏（含旧版叠层），拿到里面的正文；与 sanitizeSubagentSummary 的幂等剥离同源。 */
function unwrapSubagentSummary(summary: string): string {
  return stripSubagentSummaryWrapper(summary);
}

/**
 * 把宿主落盘的 `eh/…` 图片路径确定性地追加进回注摘要：剥掉已有边界 → 追加「已落盘图片」清单 → 重新
 * `sanitizeSubagentSummary` 包一层（保持单层边界、不嵌套；sanitizeSubagentSummary 本身幂等）。空摘要或无落盘图原样返回。
 */
export function renderEhSummary(summary: string, mediaPaths: readonly string[]): string {
  if (!summary || mediaPaths.length === 0) return summary;
  const inner = unwrapSubagentSummary(summary);
  const paths = [...new Set(mediaPaths)].join("\n");
  return sanitizeSubagentSummary(`${inner}\n\n${EH_MEDIA_FOOTER}\n${paths}`);
}

/**
 * 失败回注文案：ok 且至少一次工具成功（或基座五件套收获出了成品）→ 不回注失败；停机 / cancel 中止 → 不回注；其余按
 * 「模型说明（全部工具失败时）→ 最近一次工具错误 → 运行器超时文案 → 运行器错误 → 无产出」取第一条，脱敏清洗后截到 ≤500 字。
 * 基座五件套不计入 tracker.okCalls：只用了五件套也收获了 zip / 图片的任务同样算有产出（例如「把附图打包」不需要 eh_browse）。
 */
function failureOf(outcome: SubagentOutcome, tracker: EhEvidenceTracker, messages: Readonly<Record<string, string>>): string | undefined {
  if (outcome.status === "aborted") {
    return outcome.error === RUNNER_TIMEOUT ? (messages["eh_dispatch_timeout"] ?? "eh_dispatch_timeout") : undefined;
  }
  let raw: string | undefined;
  if (outcome.status === "ok") {
    if (tracker.okCalls > 0 || (outcome.filePaths?.length ?? 0) > 0 || outcome.mediaPaths.length > 0) return undefined;
    raw = unwrapSubagentSummary(outcome.summary) || tracker.lastError;
  } else {
    raw = tracker.lastError ?? outcome.error;
  }
  const noOutput = messages["eh_dispatch_no_output"] ?? "eh_dispatch_no_output";
  return cleanUpstreamText(raw ?? "", [], EH_SUBAGENT_FAILURE_MAX) || noOutput;
}

/** 跑一次 EH 管家：装配 eh_browse / search / saucenao + 基座五件套（job:eh:<jobId>，结束即销毁）→ runCleanSubagent → 清 jobId 的 seen-links → 结局判定（ok 追加落盘图清单 / failed 改写回注摘要）。 */
export async function runEhSubagent(input: EhSubagentInput): Promise<EhSubagentResult> {
  const resolvedChatKey = input.chatKey ?? input.deps.sessionScopeOf?.(input.conversationId)?.chatKey ?? input.deps.chatKeyOf?.(input.conversationId);
  const prevChatKeyOf = input.deps.chatKeyOf;
  const toolDeps = resolvedChatKey
    ? {
        ...input.deps,
        chatKeyOf: (id: string) => (String(id) === String(input.conversationId) ? resolvedChatKey : prevChatKeyOf?.(id)),
      }
    : input.deps;
  const { tools, tracker } = createEhSubagentTools({
    deps: toolDeps,
    specs: input.specs,
    conversationId: input.conversationId,
    jobId: input.jobId,
    ...(input.kernelOptions ? { kernelOptions: input.kernelOptions } : {}),
  });
  let outcome: SubagentOutcome;
  const scopeDir = chatSandboxDirOf(resolvedChatKey);
  const chatRoot = chatSandboxRoot(effectiveSandboxRoot(input.deps.sandboxRoot, input.deps.mediaRoot), resolvedChatKey);
  try {
    outcome = await runCleanSubagent({
      agentName: EH_SUBAGENT_KIND,
      role: "eh",
      systemPrompt: input.systemPrompt,
      tools,
      task: renderEhTask({
        task: input.task,
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.quotedContext !== undefined ? { quotedContext: input.quotedContext } : {}),
        ...(input.images !== undefined ? { images: input.images } : {}),
        ...(input.contextEnvelope ? { contextEnvelope: input.contextEnvelope } : {}),
        messages: input.deps.prompts.messages,
      }),
      candidates: input.candidates,
      models: input.models,
      ...(input.circuit ? { circuit: input.circuit } : {}),
      maxSteps: input.maxSteps ?? EH_SUBAGENT_MAX_STEPS,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.onActivity ? { onActivity: input.onActivity } : {}),
      signal: input.signal,
      // 同会话持久沙盒零拷贝共享：结算前只读收集总结中引用的合法图片与交付包（zip/cbz/tar/gz/tgz/pdf/csv）
      sandbox: {
        client: resolveSandboxClient(input.deps),
        ...(scopeDir ? { scopeDir } : {}),
        ...(chatRoot ? { chatSandboxRoot: chatRoot } : {}),
        collectArtifacts: true,
      },
    });
  } finally {
    releaseEhSeenLinks(input.jobId);
  }
  // 基座自动收获的沙盒成品与 pack 单卷合并（去重保序），一起回给命令层直发
  const filePaths = [...tracker.filePaths, ...(outcome.filePaths ?? [])].filter((ref, index, all) => all.indexOf(ref) === index);
  const filePasswords = Object.keys(tracker.filePasswords).length > 0 ? { ...tracker.filePasswords } : undefined;
  const summaryMessages = input.deps.prompts.messages;
  const ensurePasswordsInSummary = (body: string): string => {
    if (!filePasswords) return body;
    const missing = filePaths
      .map((rel) => ({ rel, pwd: filePasswords[rel] }))
      .filter((item): item is { rel: string; pwd: string } => Boolean(item.pwd) && !body.includes(item.pwd!));
    if (missing.length === 0) return body;
    const uniquePwds = [...new Set(missing.map((m) => m.pwd))];
    const note = uniquePwds.length === 1
      ? renderPromptMessage(summaryMessages, "eh_password_single", { pwd: uniquePwds[0]! })
      : renderPromptMessage(summaryMessages, "eh_password", {
          items: missing
            .map((m) => renderPromptMessage(summaryMessages, "eh_password_item", { rel: m.rel.replace(/^eh\/\d{13}-[0-9a-f]{8}-/, ""), pwd: m.pwd }))
            .join("；"),
        });
    return body ? `${body}\n${note}` : note;
  };
  const failure = failureOf(outcome, tracker, input.deps.prompts.messages);
  if (failure === undefined) {
    const startUrls = input.url ? ehEquivalentUrls(input.url) : [];
    const verifiedUrls = [...new Set([...outcome.verifiedUrls, ...startUrls])];
    return {
      outcome: {
        ...outcome,
        summary: renderEhSummary(ensurePasswordsInSummary(outcome.summary), outcome.mediaPaths),
        verifiedUrls,
      },
      filePaths,
      ...(filePasswords ? { filePasswords } : {}),
    };
  }
  return {
    // 失败降级显式清空核验链接：运行器已从工具结果收集到的 verifiedUrls 不得随失败回注登进主鱼 seen-links
    outcome: { ...outcome, status: "failed", summary: renderEhSummary(failure, outcome.mediaPaths), verifiedUrls: [] },
    failure,
    // 已产出的成品即便任务最终失败也照样回给命令层（与落盘图不丢同一口径）
    filePaths,
    ...(filePasswords ? { filePasswords } : {}),
  };
}
