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
 *  - `targetMsgId` 必须是本拍 / 近期出现过的真实消息 id，幻觉 id 直接忽略字段不报错；
 *  - 任何异常、超时、未调工具、参数非法且轮次耗尽仍未拿到 `draft`，一律返回降级信号（调用方安全降级为 guide 放行）。
 */
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { runCleanSubagent } from "../subagents/runner.ts";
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

function peerLine(m: PolicyChatMessage, isWatched?: (userId: string | number) => boolean): string {
  const id = messageIdOf(m);
  const nickname = cleanPeerText(m.nickname, 40) || String(m.userId);
  const watchedTag = isWatched?.(m.userId) === true ? "[特别关注] " : "";
  const head = `${watchedTag}${nickname}(${String(m.userId)}): `;
  // 同时兼容本拍 fresh shard（quoted.fromSelf）与近期 recent（quotedAuthorIsSelf），且 @ 别人时不标
  const repliedToBot = (m.quoted?.fromSelf === true || m.quotedAuthorIsSelf === true) && m.mentionTargets === undefined;
  const replyTag = repliedToBot ? "[回复了你] " : "";
  const body = `${replyTag}${cleanPeerText(m.text)}`;
  return id === undefined ? head + body : `[m:${id}] ${head}${body}`;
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
}): string {
  const itemIds = new Set<string>(input.items.flatMap((m) => {
    const id = messageIdOf(m);
    return id === undefined ? [] : [id];
  }));
  // 近期旁白：不含本拍已列的消息、不含合集父消息（合集由主鱼自己展开看），按时间升序取最近 10 条
  const recentPeers = input.recent
    .filter((m) => !isForward(m))
    .filter((m) => {
      const id = messageIdOf(m);
      return id === undefined || !itemIds.has(id);
    })
    .slice(-PLANNER_RECENT_CONTEXT_MAX);
  const timeline: { at: number; line: string }[] = [
    ...recentPeers.map((m) => ({ at: m.at, line: peerLine(m, input.isWatched) })),
    ...input.botSpeaks.slice(-PLANNER_BOT_CONTEXT_MAX).map((record) => ({ at: record.at, line: botLine(record) })),
  ].sort((a, b) => a.at - b.at);
  const objective = renderObjectiveState(input.snapshot);
  const driftNotes = (input.driftNotes ?? []).flatMap((note) => cleanPlannerLine(note, PLANNER_LINE_TEXT_MAX)).filter((note) => note.length > 0);
  const sections = [
    `[近期旁听]${timeline.length > 0 ? `\n${timeline.map((x) => x.line).join("\n")}` : "\n（暂无）"}`,
    `[本拍新消息]\n${input.items.map((m) => peerLine(m, input.isWatched)).join("\n")}`,
    `[客观场感]\n${driftNotes.length > 0 ? `${objective}；${driftNotes.join("；")}` : objective}`,
  ];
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
    const task = buildPlannerTask({
      items: options.items,
      recent: options.recent,
      snapshot: options.snapshot,
      botSpeaks: options.botSpeaks.slice(-BOT_SPEAK_KEEP),
      ...(options.driftNotes !== undefined && options.driftNotes.length > 0 ? { driftNotes: options.driftNotes } : {}),
      ...(options.isWatched !== undefined ? { isWatched: options.isWatched } : {}),
    });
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
