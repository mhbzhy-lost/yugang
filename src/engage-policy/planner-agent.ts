/**
 * 轻量裁判 Agent（agents/engage-planner/ 的运行时半边，Spec §3.4.2）。
 *
 * 与 src/external/news-agent.ts 同源：独立 system prompt（`{{persona}}` 与 `{{engage}}` 占位严格替换）+ 单工具
 * `submit_engage_decision`，经 `runCleanSubagent`（`role: "planner"`、`maxSteps: 2`、`timeoutMs: 20_000`、
 * 共享进程级熔断器）执行；结构化决策在工具 `execute` 闭包内经 `validateEngageDecision` 严格校验后捕获为
 * `draft`，**绝不 `JSON.parse(outcome.summary)`**（summary 已被 `<untrusted_subagent_result>` 包边）。
 * 校验通过即返回 `{ stop: true }` 终结早退：runner 先回填该条 toolResult 再截断同轮剩余调用，以 `status: "ok"` 收口，
 * 不再发第 2 轮收尾 LLM（参数非法的 `isError` 不早退，仍保留一次自纠）。
 *
 * 安全不变量：
 *  - 候选链只来自 `resolvePlannerModelChain`（空链不调用本模块；本模块自身也不追加任何模型）；
 *  - 群友消息是不可信输入：进任务前经 `sanitizeExternalText` + `neutralizeSpoofedHostTags` 清洗，`[m:id]` 锚由宿主在清洗后前置；
 *  - 视觉直读（2026-12-21）：主鱼 `look` 过的 `inbound/*` 图经 `imageDigestOf` 回写展开为 `[图片 ref：摘要]`（展开前 `isInboundImageRef`
 *    词法校验 + 可选 `resolveInlineImageRef` 围栏复核，摘要再过 `sanitizeImageDigest`）；未缓存的 `inbound/*` 附图（本拍正文 → 本拍
 *    被引图 → 近期旁听，静态图先于 gif，`meme-inbox/*` 绝不进）仅在宿主给了 `mediaRoot` 且候选链里有识图模型时按 3 张 / GIF 2 帧
 *    预算读盘压缩成 `[本拍附图]`，准备阶段独立超时、任何失败一律降级纯文本任务；
 *  - `targetMsgId` 必须是本拍 / 近期出现过的真实消息 id，幻觉 id 直接忽略字段不报错；
 *  - 任何异常、超时、未调工具、参数非法且轮次耗尽仍未拿到 `draft`，一律返回降级信号（调用方安全降级为 guide 放行）。
 */
import type { UserMessage } from "@earendil-works/pi-ai";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { gifTagOf, groupTitleText, imageTagOf } from "../channel/model-input.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { extractGifFramesAsync, type GifFramePlan } from "../media/gif-frames.ts";
import { isInboundImageRef, sanitizeImageDigest } from "../media/image-digest-cache.ts";
import { shrinkForModelAsync } from "../media/shrink-image.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { planInlineImages, resolveInlineImageRef, type InlineImageLimits, type InlineImagePlan } from "../qq/round-images.ts";
import { activeModelSupportsImage, runCleanSubagent } from "../subagents/runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentTool, SubagentToolContext, SubagentToolResult, SubagentUsageEntry } from "../subagents/types.ts";
import { BOT_SPEAK_KEEP, BOT_SPEAK_TEXT_MAX } from "./social-state.ts";
import { ENGAGE_REPLY_MOVES, type BotSpeakRecord, type EngageReplyMove, type PolicyChatMessage, type SocialStateSnapshot } from "./types.ts";

/**
 * 本次裁判实际命中的模型 `provider/modelId`（取最后一次成功落账的用量条目：兜底成功后候选会粘住，后续步骤不再回头试探，
 * 故最后一条即产出决策的模型）；未触碰模型面（空链 / 首跳即失败）时无 usage，返回 undefined。
 */
function modelOfUsage(usage: readonly SubagentUsageEntry[]): string | undefined {
  const last = usage.at(-1);
  return last === undefined ? undefined : `${last.provider}/${last.model}`;
}

export const ENGAGE_PLANNER_AGENT_NAME = "engage-planner";
export const ENGAGE_PLANNER_TOOL_NAME = "submit_engage_decision";
export const PLANNER_TIMEOUT_MS = 20_000;
export const PLANNER_MAX_STEPS = 2;
/** 近期旁白最多带多少条群友消息。 */
export const PLANNER_RECENT_CONTEXT_MAX = 10;
/** 近期旁白穿插的鱼出站消息条数。 */
export const PLANNER_BOT_CONTEXT_MAX = 3;
const PLANNER_LINE_TEXT_MAX = 300;
const PLANNER_REASON_MAX = 120;
/** angle 上限（原始 trim 长度校验 + 清洗后截断，两层渲染共用）。 */
export const PLANNER_ANGLE_MAX = 60;
/** 裁判直读附图预算：一拍最多附 3 张（本拍正文 → 本拍被引图 → 近期旁听，静态截图先于 gif 表情包）。 */
export const PLANNER_INLINE_IMAGE_MAX = 3;
/** 裁判直读单张 GIF 抽帧上限。 */
export const PLANNER_GIF_MAX_FRAMES = 2;
/** 附图准备（读盘 / 压缩 / 抽帧）独立超时上限（毫秒）：超时降级纯文本任务，绝不拖慢裁判。 */
export const PLANNER_IMAGE_PREP_MAX_MS = 5_000;
export const PLANNER_INLINE_IMAGE_LIMITS: Readonly<InlineImageLimits> = Object.freeze({
  maxImages: PLANNER_INLINE_IMAGE_MAX,
  maxGifFrames: PLANNER_GIF_MAX_FRAMES,
});
const DECISION_KEYS = new Set(["action", "reason", "targetMsgId", "angle", "move"]);
/** `move` 非法时的校验失败原因（与 ENGAGE_REPLY_MOVES 同源，不另写一份字面量）。 */
export const PLANNER_MOVE_INVALID_REASON = `move 只能是 ${ENGAGE_REPLY_MOVES.join(" / ")}`;

export interface SubagentToolSpecLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface EngagePlannerBundle {
  readonly systemPrompt: string;
  readonly tool: SubagentToolSpecLike;
}

export function loadEngagePlannerBundle(agentsRoot: string = AGENTS_ROOT): EngagePlannerBundle {
  const bundle: AgentBundle = loadAgentBundle(agentsRoot, ENGAGE_PLANNER_AGENT_NAME);
  if (bundle.tools.length !== 1 || bundle.tools[0]!.name !== ENGAGE_PLANNER_TOOL_NAME) {
    throw new Error(`子 Agent ${ENGAGE_PLANNER_AGENT_NAME} 必须恰好声明一个 ${ENGAGE_PLANNER_TOOL_NAME} 工具`);
  }
  const { name, description, parameters } = bundle.tools[0]!;
  return { systemPrompt: bundle.systemPrompt, tool: { name, description, parameters } };
}

/** system.md 的 `{{persona}}` / `{{engage}}` 严格替换（缺变量直接抛错，与主鱼 prompt 同规则）。 */
export function renderPlannerSystemPrompt(template: string, vars: { persona: string; engage: string }): string {
  return renderTemplate(template, vars);
}

// ───────────────────────── 决策校验 ─────────────────────────

export interface EngagePlannerDecision {
  readonly action: "reply" | "no_reply";
  readonly reason: string;
  readonly targetMsgId?: string;
  readonly angle?: string;
  /** 说话动作倾向（五选一，可选）：仅 `reply` 时保留，缺省兼容弱模型不填。 */
  readonly move?: EngageReplyMove;
}

export type EngageDecisionValidation =
  | { readonly ok: true; readonly decision: EngagePlannerDecision }
  | { readonly ok: false; readonly reason: string };

export function isEngageReplyMove(value: unknown): value is EngageReplyMove {
  return typeof value === "string" && (ENGAGE_REPLY_MOVES as readonly string[]).includes(value);
}

/**
 * 严格校验 `submit_engage_decision` 的参数：
 *  - 必须是对象，字段集 ⊆ {action, reason, targetMsgId, angle, move}，action / reason 必填；
 *  - action ∈ {reply, no_reply}；reason 去首尾空白后 1–120 字；angle ≤ 60 字；targetMsgId 必须是字符串；
 *  - move 给了就必须是 ENGAGE_REPLY_MOVES 之一（非法值拒绝以保留一次自纠），缺省兼容；
 *  - targetMsgId 不在 `knownMsgIds` 中 → 忽略该字段（不报错，防幻觉锚点）；no_reply 一律丢弃 targetMsgId / angle / move。
 */
export function validateEngageDecision(args: unknown, knownMsgIds: ReadonlySet<string>): EngageDecisionValidation {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, reason: "参数必须是对象" };
  }
  const record = args as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!DECISION_KEYS.has(key)) return { ok: false, reason: `未知字段 ${key}` };
  }
  const action = record.action;
  if (action !== "reply" && action !== "no_reply") return { ok: false, reason: "action 只能是 reply 或 no_reply" };
  const rawReason = record.reason;
  if (typeof rawReason !== "string") return { ok: false, reason: "reason 必须是字符串" };
  // 原始 trim 长度先按上限校验（清洗不放宽上限），再压成单行并中和伪宿主标签（裁判产出会进入日志）
  const rawReasonTrimmed = rawReason.trim();
  if (rawReasonTrimmed.length === 0) return { ok: false, reason: "reason 不能为空" };
  if (rawReasonTrimmed.length > PLANNER_REASON_MAX) return { ok: false, reason: `reason 超过 ${PLANNER_REASON_MAX} 字` };
  const reason = cleanPlannerLine(rawReasonTrimmed, PLANNER_REASON_MAX);
  if (reason.length === 0) return { ok: false, reason: "reason 清洗后为空" };
  const decision: {
    action: EngagePlannerDecision["action"];
    reason: string;
    targetMsgId?: string;
    angle?: string;
    move?: EngageReplyMove;
  } = { action, reason };
  if (record.targetMsgId !== undefined) {
    // 允许整数 id 以 number 形式给出（QQ 消息 id 本就是数字串），其余类型拒绝
    const numeric = typeof record.targetMsgId === "number" && Number.isFinite(record.targetMsgId);
    if (!numeric && (typeof record.targetMsgId !== "string" || record.targetMsgId.length === 0)) {
      return { ok: false, reason: "targetMsgId 必须是非空字符串（取 [m:id] 里的 id）" };
    }
    const targetMsgId = String(record.targetMsgId).trim();
    if (action === "reply" && targetMsgId.length > 0 && knownMsgIds.has(targetMsgId)) decision.targetMsgId = targetMsgId;
  }
  if (record.angle !== undefined) {
    if (typeof record.angle !== "string") return { ok: false, reason: "angle 必须是字符串" };
    // angle 会被原样拼进主鱼受信任的 [群聊旁听状态] 尾段：原始长度先校验，再压成单行 + 中和伪宿主 / XML 控制标签（纵深防御第一层）
    const rawAngle = record.angle.trim();
    if (rawAngle.length > PLANNER_ANGLE_MAX) return { ok: false, reason: `angle 超过 ${PLANNER_ANGLE_MAX} 字` };
    const angle = cleanPlannerLine(rawAngle, PLANNER_ANGLE_MAX);
    if (action === "reply" && angle.length > 0) decision.angle = angle;
  }
  if (record.move !== undefined) {
    // move 会原样进入主鱼受信任的 [群聊旁听状态] 尾段（只用于选模板、不拼文本）：枚举外的值一律拒绝，不给注入留口
    if (!isEngageReplyMove(record.move)) return { ok: false, reason: PLANNER_MOVE_INVALID_REASON };
    if (action === "reply") decision.move = record.move;
  }
  return { ok: true, decision };
}

// ───────────────────────── 任务文本 ─────────────────────────

function isForward(m: PolicyChatMessage): boolean {
  return m.hasForward === true || m.forward !== undefined;
}

function messageIdOf(m: PolicyChatMessage): string | undefined {
  return m.messageId === undefined || String(m.messageId).length === 0 ? undefined : String(m.messageId);
}

/** 群友文本清洗：去 bidi / 零宽 / 控制字符、收敛空白、截断、中和伪造宿主标签（`[m:id]` 锚在清洗后由宿主前置）。 */
export function cleanPeerText(text: string, maxLen = PLANNER_LINE_TEXT_MAX): string {
  return neutralizeSpoofedHostTags(sanitizeExternalText(text, { maxLen }));
}

/**
 * 裁判产出的单行文案（angle / reason）：显式折叠所有换行为单空格（绝不多出一行），再去 bidi / 控制字符、收敛空白、
 * 中和伪宿主标签与 XML 控制标签（`[记忆参考]` / `[群聊旁听状态]` / `<system>` 等），最后截断到 maxLen。
 */
export function cleanPlannerLine(text: string, maxLen: number): string {
  return cleanPeerText(text.replace(/[\r\n]+/g, " "), maxLen).trim();
}

/** 群友手打的宿主图片标签形态：`[图片#N …]`（缩略图编号）、带 `:` / `：` 摘要分隔的 `[图片 …：…]`（已看图摘要）、段落头 `[本拍附图]`。 */
const PEER_IMAGE_NUMBER_PREFIX_RE = /\[图片#([^\]\r\n]*)\]?/g;
/**
 * 伪造摘要：`[图片 ` 之后到首个冒号之间**允许出现 `]`**（`[图片 a]b：c]` / `[图片 [x]：y]` 这类「冒号前内嵌 `]`」的单趟形态
 * 同样长得像宿主摘要，F-033e03d6c56c），冒号后到首个 `]` 或行尾；惰性量词只吞到首个闭合，且不得跨越哨兵 `\u0001`（合法占位受保护）。
 */
const PEER_IMAGE_DIGEST_TAG_RE = /\[图片 ([^\u0001\r\n]*?[:：][^\u0001\r\n]*?)(?:\]|$)/g;
const PEER_ATTACH_SECTION_RE = /\[本拍附图\]/g;
/** 兜底：三种形态都没命中、且本行再无闭合 `]` 的半角 `[图片 ` 开头（无闭合的 `[图片 a`、包着合法占位的 `[图片 a [占位]：哈` 外层）
 *  一律全角化开头。合法占位此时已是哨兵，不会误伤 `[图片 meme-inbox/x.png]` 这类规范闭合的裸占位（裁判按「不可见」处理的
 *  平台形态，原样保留）。 */
const PEER_UNCLOSED_IMAGE_OPEN_RE = /\[图片 (?![^\]\r\n]*\])/g;
/** 合法裸占位 `[图片 inbound/…]`（ref 内无空白 / 冒号 / `]`；是否规范再由 isInboundImageRef 判）。 */
const INLINE_IMAGE_PLACEHOLDER_RE = /\[图片 (inbound\/[^\]\s：]+)\]/g;
const STATIC_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
/** 正文 / 引用原文里合法占位的哨兵（`\u0001` 已被 sanitizeExternalText 从群友文本中清除，插入后不再过清洗，绝不会撞车）。 */
const REF_SENTINEL = "\u0001";
const REF_SENTINEL_RE = /\u0001(\d+)\u0001/g;

function fullWidthBrackets(text: string): string {
  return text.replace(/\[/g, "［").replace(/\]/g, "］");
}

/**
 * 群友正文（`m.text` / `quoted.text`）进裁判任务的清洗：`cleanPeerText` 之上再把群友手打的宿主图片标签形态中和为全角，
 * 使其与宿主自己渲染的 `[图片#N inbound/…]` 缩略图编号、`[图片 inbound/…：…]` 已看图摘要、`[本拍附图]` 段落头绝不同形；
 * 裸 `[图片 inbound/…]` 是合法平台附件占位符（prompt-guard 同样放行），先换哨兵保护、清洗后原样还原供摘要展开 / 附图收集识别。
 * 中和回调把 `inner` 里残存的半角方括号一并全角化：单趟替换后不得再嵌套出半角 `[图片#N]` / `[图片 …：…]`（F-033e03d6c56c）。
 */
export function cleanPlannerPeerBody(text: string, maxLen = PLANNER_LINE_TEXT_MAX): string {
  const refs: string[] = [];
  const guarded = cleanPeerText(text, maxLen).replace(INLINE_IMAGE_PLACEHOLDER_RE, (match, ref: string) => {
    if (!isInboundImageRef(ref)) return match;
    refs.push(ref);
    return `${REF_SENTINEL}${refs.length - 1}${REF_SENTINEL}`;
  });
  const neutralized = guarded
    .replace(PEER_IMAGE_NUMBER_PREFIX_RE, (_match, inner: string) => `［图片#${fullWidthBrackets(inner)}］`)
    .replace(PEER_IMAGE_DIGEST_TAG_RE, (_match, inner: string) => `［图片 ${fullWidthBrackets(inner)}］`)
    .replace(PEER_ATTACH_SECTION_RE, "［本拍附图］")
    .replace(PEER_UNCLOSED_IMAGE_OPEN_RE, "［图片 ");
  return refs.length === 0 ? neutralized : neutralized.replace(REF_SENTINEL_RE, (_match, index: string) => `[图片 ${refs[Number(index)]}]`);
}

/** 昵称进裁判任务的清洗（行头 / 引用作者）：`cleanPlannerPeerBody` 截 40 后把残留半角方括号全部全角化——昵称里没有任何需要保留的
 *  宿主标签形态，`[图片#N …]` / `[图片 …：…]` / `[本拍附图]` / 裸 `[图片 inbound/…]`（附图收集不扫昵称，留下就是孤儿附图）/ `[m:id]`
 *  一律不可从昵称伪造（F-c50d811cfe09）。 */
function plannerNickname(raw: string): string {
  return fullWidthBrackets(cleanPlannerPeerBody(raw, 40));
}

function isStaticImageRef(ref: string): boolean {
  return STATIC_IMAGE_EXT_RE.test(ref);
}

/** 正文里出现的规范 `inbound/*` 图片占位（按出现顺序去重；作用在 cleanPlannerPeerBody 之后的正文上，带冒号 / 编号形态已被中和、天然不匹配）。 */
function inboundRefsInText(text: string): string[] {
  const refs: string[] = [];
  for (const match of text.matchAll(INLINE_IMAGE_PLACEHOLDER_RE)) {
    const ref = match[1]!;
    if (isInboundImageRef(ref) && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** 被引消息自带的 `inbound/*` 图（引用一张图问「这是什么」时，图只存在于 quoted.images 里）。 */
function quotedInboundRefsOf(m: PolicyChatMessage): string[] {
  const refs: string[] = [];
  for (const ref of m.quoted?.images ?? []) {
    if (isInboundImageRef(ref) && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** 宿主渲染一张 inbound 图的标签：摘要 / 编号 / 裸占位三选一（由 makeRefRenderer 按附图计划与摘要表决定）。 */
type ImageRefRenderer = (ref: string) => string;

/** 看图摘要查表：`isInboundImageRef` 词法校验 → 传了 mediaRoot 再过 `resolveInlineImageRef` 围栏（缓存可能已过期）→ `imageDigestOf`
 *  包 try/catch（抛错按未命中）→ 再过一遍 `sanitizeImageDigest`（注入方未必清洗过；幂等）。 */
function makeDigestLookup(
  imageDigestOf: ((ref: string) => string | undefined) | undefined,
  mediaRoot: string | undefined,
): (ref: string) => string | undefined {
  return (ref) => {
    if (!isInboundImageRef(ref)) return undefined;
    if (mediaRoot !== undefined) {
      try {
        if (resolveInlineImageRef(ref, mediaRoot) === null) return undefined;
      } catch {
        return undefined;
      }
    }
    try {
      const digest = imageDigestOf?.(ref);
      if (typeof digest !== "string" || digest.length === 0) return undefined;
      const cleaned = sanitizeImageDigest(digest);
      return cleaned.length > 0 ? cleaned : undefined;
    } catch {
      return undefined;
    }
  };
}

function makeRefRenderer(
  imagePlan: Pick<InlineImagePlan, "numbers" | "gifFrames"> | undefined,
  digestOf: (ref: string) => string | undefined,
): ImageRefRenderer {
  return (ref) => {
    const digest = digestOf(ref);
    if (digest !== undefined) return `[图片 ${ref}：${digest}]`;
    const n = imagePlan?.numbers.get(ref);
    if (n !== undefined && imagePlan !== undefined) {
      const frames = imagePlan.gifFrames.get(ref);
      return frames !== undefined ? gifTagOf(n, ref, frames, {}) : imageTagOf(n, ref, {});
    }
    return `[图片 ${ref}]`;
  };
}

/** 正文里的合法 inbound 占位换成宿主渲染标签；不合规的 `[图片 …]` 原样保留（裁判按「不可见」处理，不脑补）。 */
function renderInlineImagePlaceholders(text: string, renderRef: ImageRefRenderer): string {
  return text.replace(INLINE_IMAGE_PLACEHOLDER_RE, (match, ref: string) => (isInboundImageRef(ref) ? renderRef(ref) : match));
}

/**
 * 行尾的引用原文（对齐 prompt/messages.md 的 `quoted_original*`）：`[引用原文] 谁：「正文」`——正文经 cleanPlannerPeerBody 中和群友
 * 手打的伪造形态、内部 `「」` 转 `『』`、除宿主渲染的合法 `[图片 …]` 占位外的方括号全部全角化（无嵌套方括号），并自动补齐
 * `quoted.images` 里的 `inbound/*`（文本没写占位的引用图也能走摘要 / 附图）；被引的是合集父消息时只给 `[转发合集]`、不重复展开。
 * 没有 `quoted`（近期流水只有 quotedAuthor 指向性标签）时不渲染。
 */
function renderQuotedOriginal(m: PolicyChatMessage, renderRef: ImageRefRenderer): string {
  const quoted = m.quoted;
  if (quoted === undefined) return "";
  const name = plannerNickname(quoted.nickname) || String(quoted.userId);
  const who = quoted.fromSelf === true ? `你自己（${name}）` : name;
  if (quoted.forward !== undefined) return ` [引用原文] ${who}: [转发合集]`;
  let body = cleanPlannerPeerBody(quoted.text).replace(/「/g, "『").replace(/」/g, "』");
  // 合法占位先换成哨兵，剩余方括号全角化后再还原为宿主标签
  const refs = inboundRefsInText(body);
  body = body.replace(INLINE_IMAGE_PLACEHOLDER_RE, (match, ref: string) =>
    isInboundImageRef(ref) ? `${REF_SENTINEL}${refs.indexOf(ref)}${REF_SENTINEL}` : match);
  body = body.replace(/\[/g, "［").replace(/\]/g, "］");
  for (const ref of quotedInboundRefsOf(m)) {
    if (refs.includes(ref)) continue;
    refs.push(ref);
    body = `${body} ${REF_SENTINEL}${refs.length - 1}${REF_SENTINEL}`;
  }
  if (body.length === 0) return "";
  body = body.replace(/\u0001(\d+)\u0001/g, (_match, index: string) => renderRef(refs[Number(index)]!)).trim();
  return ` [引用原文] ${who}：「${body}」`;
}

function peerLine(m: PolicyChatMessage, renderRef: ImageRefRenderer, isWatched?: (userId: string | number) => boolean): string {
  const id = messageIdOf(m);
  const nickname = plannerNickname(m.nickname) || String(m.userId);
  // 行头标签（三组正交并列）：[特别关注] → [群主]/[管理员]（互斥，member 无标签）→ [头衔:…]（清洗后非空才打，方括号全角化防越狱）
  const safeTitle = m.senderTitle !== undefined ? groupTitleText(m.senderTitle) : "";
  const speakerTags = [
    ...(isWatched?.(m.userId) === true ? ["[特别关注]"] : []),
    ...(m.senderRole === "owner" ? ["[群主]"] : m.senderRole === "admin" ? ["[管理员]"] : []),
    ...(safeTitle ? [`[头衔:${safeTitle}]`] : []),
  ];
  const head = `${speakerTags.length > 0 ? `${speakerTags.join("")} ` : ""}${nickname}(${String(m.userId)}): `;
  // 同时兼容本拍 fresh shard（quoted.fromSelf）与近期 recent（quotedAuthorIsSelf），且 @ 别人时不标
  const repliedToBot = (m.quoted?.fromSelf === true || m.quotedAuthorIsSelf === true) && m.mentionTargets === undefined;
  const replyTag = repliedToBot ? "[回复了你] " : "";
  const body = `${replyTag}${renderInlineImagePlaceholders(cleanPlannerPeerBody(m.text), renderRef)}`;
  const line = id === undefined ? head + body : `[m:${id}] ${head}${body}`;
  return line + renderQuotedOriginal(m, renderRef);
}

function botLine(record: BotSpeakRecord): string {
  return `(你) ${cleanPeerText(record.text, BOT_SPEAK_TEXT_MAX)}`;
}

/** 客观场感一行纯统计（数字来自 SocialStateSnapshot）。 */
export function renderObjectiveState(snapshot: SocialStateSnapshot): string {
  const minutes = snapshot.msSinceLastBotSpeak === undefined
    ? undefined
    : Math.round(snapshot.msSinceLastBotSpeak / 60_000);
  const since = minutes === undefined ? "本进程尚无发言记录" : `${minutes} 分钟前`;
  const parts = [
    `近 10 分钟：你发言 ${snapshot.botSpeaksInWindow} 次 / 群友 ${snapshot.peerMsgsInWindow} 条（你占 ${snapshot.botSharePercent}%）`,
    `距上次发言：${since}`,
    `连续未开口：${snapshot.consecutiveQuietBeats} 拍`,
    `上次发言后群友新消息：${snapshot.peerMsgsSinceLastBotSpeak} 条`,
  ];
  if (snapshot.soloExchangeTurns >= 2) {
    parts.push(`当前正与同一群友连续 1v1 来回 ${snapshot.soloExchangeTurns} 轮（期间无其他人发言）`);
  }
  // 最近几拍放行用过的说话动作倾向：让裁判看见自己刚连用过什么（如连拍 riff），下一拍换一种
  if (snapshot.recentMoves !== undefined && snapshot.recentMoves.length > 0) {
    parts.push(`近期说话方式：${snapshot.recentMoves.join(" → ")}`);
  }
  return parts.join("；");
}

/**
 * 裁判任务（user 消息）：近期旁白（最近 10 条群友消息 + 时间序穿插最近 3 条鱼出站）+ 本拍新消息 + 客观场感
 * （`driftNotes` 非空时以「；」接在客观场感末尾，最多 2 条滑窗偏差客观事实）。
 * 分段标签在 agents/engage-planner/system.md 中说明，群友手打的同名字面已在清洗时中和为全角。
 */
export function buildPlannerTask(input: {
  readonly items: readonly PolicyChatMessage[];
  readonly recent: readonly PolicyChatMessage[];
  readonly snapshot: SocialStateSnapshot;
  readonly botSpeaks: readonly BotSpeakRecord[];
  /** 滑窗偏差闭环给裁判的客观事实（renderPlannerDriftNotes 产出，宿主可信文本；缺省不追加）。 */
  readonly driftNotes?: readonly string[];
  /** 当前群是否对指定 userId 开了特别关注；命中时在行头标注 `[特别关注] `。 */
  readonly isWatched?: (userId: string | number) => boolean;
  /** 主鱼 look 看图摘要查表（`state.imageDigestCache.get`）；命中展开为 `[图片 ref：摘要]`，抛错 / 非法 ref 按未命中。缺省不展开。 */
  readonly imageDigestOf?: (ref: string) => string | undefined;
  /** 传了就在展开摘要前同步过 `resolveInlineImageRef` 围栏（文件已删 / 越界的过期缓存不展开）。 */
  readonly mediaRoot?: string;
  /** 已规划的本拍附图（planInlineImages 产出）：正文占位换 `[图片#N ref]` 编号、尾附 `[本拍附图]` 标签段；缺省 / 零附图不追加。 */
  readonly imagePlan?: Pick<InlineImagePlan, "numbers" | "gifFrames" | "tags">;
}): string {
  const recentPeers = plannerRecentPeers(input.items, input.recent);
  const renderRef = makeRefRenderer(input.imagePlan, makeDigestLookup(input.imageDigestOf, input.mediaRoot));
  const timeline: { at: number; line: string }[] = [
    ...recentPeers.map((m) => ({ at: m.at, line: peerLine(m, renderRef, input.isWatched) })),
    ...input.botSpeaks.slice(-PLANNER_BOT_CONTEXT_MAX).map((record) => ({ at: record.at, line: botLine(record) })),
  ].sort((a, b) => a.at - b.at);
  const objective = renderObjectiveState(input.snapshot);
  const driftNotes = (input.driftNotes ?? []).flatMap((note) => cleanPlannerLine(note, PLANNER_LINE_TEXT_MAX)).filter((note) => note.length > 0);
  const sections = [
    `[近期旁听]${timeline.length > 0 ? `\n${timeline.map((x) => x.line).join("\n")}` : "\n（暂无）"}`,
    `[本拍新消息]\n${input.items.map((m) => peerLine(m, renderRef, input.isWatched)).join("\n")}`,
    `[客观场感]\n${driftNotes.length > 0 ? `${objective}；${driftNotes.join("；")}` : objective}`,
  ];
  // 缩略图 image block 紧跟文本之后：标签行与 block 同序，正文占位已换成同编号的 [图片#N ref]
  if (input.imagePlan !== undefined && input.imagePlan.tags.length > 0) {
    sections.push(`[本拍附图]\n${input.imagePlan.tags.join("\n")}`);
  }
  return sections.join("\n\n");
}

// ───────────────────────── 运行 ─────────────────────────

export interface EngagePlannerOptions {
  readonly persona: string;
  /** 当前人格的开口倾向（`personas/<名>/engage.md` 正文，只给裁判读）；缺省空串（直接调用方零破坏），严格替换进 `{{engage}}`。 */
  readonly personaEngage?: string;
  readonly modelChain: readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly agentsRoot?: string;
  readonly items: readonly PolicyChatMessage[];
  readonly recent: readonly PolicyChatMessage[];
  readonly snapshot: SocialStateSnapshot;
  readonly botSpeaks: readonly BotSpeakRecord[];
  /** 滑窗偏差闭环给裁判的客观事实（缺省不追加）。 */
  readonly driftNotes?: readonly string[];
  /** 当前群是否对指定 userId 开了特别关注；命中时在行头标注 `[特别关注] `。 */
  readonly isWatched?: (userId: string | number) => boolean;
  /** 媒体根目录（`state.config.mediaRoot`）：传了才允许裁判直读未缓存的 inbound 附图（读盘压缩，3 张 / GIF 2 帧预算）。 */
  readonly mediaRoot?: string;
  /** 主鱼 look 看图摘要查表（`state.imageDigestCache.get`）：命中的图展开为摘要、不再附图；抛错按未命中。 */
  readonly imageDigestOf?: (ref: string) => string | undefined;
  /** 测试注入：覆盖缺省的 `planInlineImages` + `shrinkForModelAsync` 附图规划器。 */
  readonly planImages?: PlannerImagePlanner;
}

/** 成功 / 降级两种结果都带 `model`（真实命中模型，可能缺省）、逐次 LLM 用量 `usage` 与首个有效首包时延 `ttftMs`（取自 `outcome.ttftMs`，无时序观测时省略、绝不伪造 0）。 */
export type EngagePlannerResult =
  | { readonly ok: true; readonly decision: EngagePlannerDecision; readonly model?: string; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number; readonly ttftMs?: number }
  | { readonly ok: false; readonly reason: string; readonly model?: string; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number; readonly ttftMs?: number };

/** 已知消息 id 集合：本拍 + 近期（含合集），`targetMsgId` 只能从中取。 */
export function knownMessageIdsOf(items: readonly PolicyChatMessage[], recent: readonly PolicyChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const m of [...recent, ...items]) {
    const id = messageIdOf(m);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

/** 近期旁白里的群友消息：不含本拍已列的消息、不含合集父消息（合集由主鱼自己展开看），按时间升序取最近 10 条。 */
function plannerRecentPeers(items: readonly PolicyChatMessage[], recent: readonly PolicyChatMessage[]): PolicyChatMessage[] {
  const itemIds = new Set<string>();
  for (const m of items) {
    const id = messageIdOf(m);
    if (id !== undefined) itemIds.add(id);
  }
  return recent
    .filter((m) => !isForward(m))
    .filter((m) => {
      const id = messageIdOf(m);
      return id === undefined || !itemIds.has(id);
    })
    .slice(-PLANNER_RECENT_CONTEXT_MAX);
}

/**
 * 收集裁判可能要直读的 `inbound/*` 附图（去重、按优先级排序）：① 本拍 items 正文 → ② 本拍 items 的被引消息图 →
 * ③ 近期旁听（由新到旧）；每层内静态图（png / jpg / jpeg / webp）先于 gif 表情包。只认 `isInboundImageRef` 的规范引用——
 * `meme-inbox/*`（主人待收目录）/ 穿越 / 手打的编号形态一律不进，绝不送进 planInlineImages。
 * 正文按 `cleanPlannerPeerBody(m.text)` 扫描：与 `peerLine` 渲染的 300 字截断正文完全同口径，截断后看不到的占位绝不收集——
 * 否则 >300 字消息里的附图会变成没有 `[m:id]` 归属的孤儿 `[本拍附图]`（F-a93b316698e6）。
 */
export function collectPlannerImageRefs(items: readonly PolicyChatMessage[], recent: readonly PolicyChatMessage[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushLayer = (refs: readonly string[]): void => {
    for (const ref of [...refs.filter(isStaticImageRef), ...refs.filter((ref) => !isStaticImageRef(ref))]) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.push(ref);
    }
  };
  pushLayer(items.flatMap((m) => inboundRefsInText(cleanPlannerPeerBody(m.text))));
  pushLayer(items.flatMap(quotedInboundRefsOf));
  pushLayer([...plannerRecentPeers(items, recent)].reverse().flatMap((m) => [...inboundRefsInText(cleanPlannerPeerBody(m.text)), ...quotedInboundRefsOf(m)]));
  return out;
}

/** 附图规划器（缺省 planInlineImages + shrinkForModelAsync）：拿到未缓存 refs、mediaRoot、合并后的准备 signal 与预算。 */
export type PlannerImagePlanner = (
  refs: readonly string[],
  options: { readonly mediaRoot: string; readonly signal: AbortSignal; readonly limits: Readonly<InlineImageLimits> },
) => Promise<InlineImagePlan>;

/** 缺省规划器的 GIF 抽帧：把准备阶段的合并 signal（外部 abort ∥ 独立超时）透传给 `extractGifFramesAsync`——超时 / 取消时
 *  spawnCapture 据此杀掉在途 ffprobe / ffmpeg 子进程，不留孤儿；`planInlineImages` 自带的缺省兜底拿不到 signal（F-7f25f6aeb0d6）。 */
export function plannerGifFramesOf(signal: AbortSignal): (file: string, maxFrames: number) => Promise<GifFramePlan | null> {
  return (file, maxFrames) => extractGifFramesAsync(file, maxFrames, { signal });
}

const defaultPlanImages: PlannerImagePlanner = (refs, { mediaRoot, signal, limits }) =>
  planInlineImages(
    refs,
    mediaRoot,
    true,
    {},
    (input) => shrinkForModelAsync({ file: input.file, signal: input.signal ?? signal }),
    plannerGifFramesOf(signal),
    limits,
  );

/**
 * 候选链里首个**可尝试**候选是否识图（`activeModelSupportsImage` 与 runner 同源判定；getModel 抛错按不识图）：
 *  - 传了 `circuit` 时跳过 `open` 熔断候选（runner 根本不会把请求发给它们，压了图也白压，F-1cbb7c1ea2ce）；
 *  - 只看首个可尝试候选：它不识图时 runner 会把整条历史剥图送纯文本，后续兜底候选即便识图也不值得为其白压图。
 */
function chainSupportsImage(chain: readonly SubagentModelRef[], models: SubagentModels, circuit?: ModelCircuitBreaker): boolean {
  const tryable = chain.filter((ref) => {
    if (circuit === undefined) return true;
    try {
      return circuit.snapshot({ provider: ref.provider, modelId: ref.modelId }).state !== "open";
    } catch {
      return false;
    }
  });
  const first = tryable[0];
  if (first === undefined) return false;
  try {
    return activeModelSupportsImage(models.getModel(first.provider, first.modelId));
  } catch {
    return false;
  }
}

/** 等待附图准备：signal 中止立即以中止原因拒绝（底层压缩经同一 signal 取消），正常返回时摘掉监听不留 handle。 */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * 组装裁判任务（2026-12-21 视觉直读）：先按 `imageDigestOf` 回写主鱼看过的图摘要；未缓存的 `inbound/*` 附图只在
 * ① 宿主给了 `mediaRoot`、② 候选链里有识图模型、③ 确有未缓存图 三个条件同时成立时才读盘压缩（`planImages`），准备阶段合并
 * 外部 signal 与独立超时（`min(5s, max(500ms, timeoutMs / 2))`）；任何失败 / 超时 / 零附图一律退回纯文本任务，裁判照常跑。
 */
async function preparePlannerTask(options: EngagePlannerOptions): Promise<string | UserMessage> {
  // 同一 ref 只查一次摘要表（收集时过滤一次、渲染时还要用）：按 ref 记忆化，宿主的 LRU get 不被重复触发
  const digestMemo = new Map<string, string | undefined>();
  const digestOf = makeDigestLookup(options.imageDigestOf, options.mediaRoot);
  const memoDigestOf = (ref: string): string | undefined => {
    if (!digestMemo.has(ref)) digestMemo.set(ref, digestOf(ref));
    return digestMemo.get(ref);
  };
  let imagePlan: InlineImagePlan | undefined;
  if (options.mediaRoot !== undefined) {
    const uncachedRefs = collectPlannerImageRefs(options.items, options.recent).filter((ref) => memoDigestOf(ref) === undefined);
    if (uncachedRefs.length > 0 && chainSupportsImage(options.modelChain, options.models, options.circuit)) {
      const prepMs = Math.min(PLANNER_IMAGE_PREP_MAX_MS, Math.max(500, Math.floor((options.timeoutMs ?? PLANNER_TIMEOUT_MS) / 2)));
      const budget = AbortSignal.timeout(prepMs);
      const signal = options.signal !== undefined ? AbortSignal.any([options.signal, budget]) : budget;
      try {
        const planning = (options.planImages ?? defaultPlanImages)(uncachedRefs, { mediaRoot: options.mediaRoot, signal, limits: PLANNER_INLINE_IMAGE_LIMITS });
        // 竞速落败后迟到的 rejection 结果已丢弃：先挂一个空 catch，绝不让它变成 unhandledRejection
        planning.catch(() => {});
        const plan = await raceAbort(planning, signal);
        if (plan.blocks.length > 0) imagePlan = plan;
      } catch {
        imagePlan = undefined; // 附图失败只是少看几张图：任务退回纯文本，裁判照常跑
      }
    }
  }
  const text = buildPlannerTask({
    items: options.items,
    recent: options.recent,
    snapshot: options.snapshot,
    botSpeaks: options.botSpeaks.slice(-BOT_SPEAK_KEEP),
    ...(options.driftNotes !== undefined && options.driftNotes.length > 0 ? { driftNotes: options.driftNotes } : {}),
    ...(options.isWatched !== undefined ? { isWatched: options.isWatched } : {}),
    // 围栏校验与摘要查表已在 memoDigestOf 里做过，这里不再传 mediaRoot 以免重复 realpath
    imageDigestOf: memoDigestOf,
    imagePlan,
  });
  if (imagePlan === undefined) return text;
  return {
    role: "user",
    content: [
      { type: "text", text },
      ...imagePlan.blocks.map((block) => ({ type: "image" as const, data: block.data, mimeType: block.mimeType })),
    ],
    timestamp: Date.now(),
  };
}

/**
 * 跑一次裁判：返回 `{ ok: true, decision }` 或降级信号 `{ ok: false, reason }`。本函数不抛错。
 * 只要 `execute` 闭包捕获到了合法 `draft`，即便收尾轮次异常（超时 / 轮次耗尽 / 上游报错）也按 draft 交付——
 * 决策在捕获瞬间已严格校验，后续文本不参与解析。
 */
export async function runEngagePlanner(options: EngagePlannerOptions): Promise<EngagePlannerResult> {
  let usage: readonly SubagentUsageEntry[] = [];
  let steps = 0;
  let ttftMs: number | undefined;
  /** 附加首个有效首包时延（无观测时省略，绝不伪造 0）。 */
  const settle = <T extends { readonly model?: string; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number }>(body: T): T =>
    (typeof ttftMs === "number" && Number.isFinite(ttftMs) ? { ...body, ttftMs } : body);
  try {
    if (options.modelChain.length === 0) return { ok: false, reason: "planner_model_missing", usage, steps };
    const bundle = loadEngagePlannerBundle(options.agentsRoot);
    const systemPrompt = renderPlannerSystemPrompt(bundle.systemPrompt, { persona: options.persona, engage: options.personaEngage ?? "" });
    const knownMsgIds = knownMessageIdsOf(options.items, options.recent);
    let draft: EngagePlannerDecision | undefined;
    const tool: SubagentTool = {
      name: bundle.tool.name,
      description: bundle.tool.description,
      parameters: bundle.tool.parameters,
      execute: (args: Record<string, unknown>, _ctx: SubagentToolContext): SubagentToolResult => {
        const validated = validateEngageDecision(args, knownMsgIds);
        if (!validated.ok) return { text: validated.reason, isError: true };
        draft = validated.decision;
        // 校验通过即终结：runner 回填本条 toolResult 后截断同轮剩余调用并以 status=ok 收口，不再发收尾轮
        return { text: "ok", stop: true };
      },
    };
    const task = await preparePlannerTask(options);
    const outcome = await runCleanSubagent({
      agentName: ENGAGE_PLANNER_AGENT_NAME,
      role: "planner",
      systemPrompt,
      tools: [tool],
      task,
      candidates: options.modelChain,
      models: options.models,
      ...(options.circuit !== undefined ? { circuit: options.circuit } : {}),
      maxSteps: PLANNER_MAX_STEPS,
      timeoutMs: options.timeoutMs ?? PLANNER_TIMEOUT_MS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    usage = outcome.usage;
    steps = outcome.steps;
    ttftMs = outcome.ttftMs;
    const model = modelOfUsage(usage);
    if (draft !== undefined) return settle({ ok: true, decision: draft, ...(model !== undefined ? { model } : {}), usage, steps });
    if (outcome.status === "aborted") return settle({ ok: false, reason: `planner_aborted:${outcome.error ?? "aborted"}`, ...(model !== undefined ? { model } : {}), usage, steps });
    if (outcome.status === "failed") return settle({ ok: false, reason: `planner_failed:${outcome.error ?? "unknown"}`, ...(model !== undefined ? { model } : {}), usage, steps });
    return settle({ ok: false, reason: "planner_no_decision: 裁判未调用 submit_engage_decision", ...(model !== undefined ? { model } : {}), usage, steps });
  } catch (err) {
    const detail = sanitizeExternalText(err instanceof Error ? err.message : String(err), { maxLen: 160 }) || "unknown";
    const model = modelOfUsage(usage);
    return { ok: false, reason: `planner_failed:${detail}`, ...(model !== undefined ? { model } : {}), usage, steps };
  }
}
