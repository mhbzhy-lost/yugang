/**
 * 宿主附注渲染（Spec §3.4.3）：全部文案经 prompt/messages.md 的 `engage_policy_*` 模板渲染，src/ 不内嵌模型可见文案。
 *  - guide 模式（含 planner 降级）按客观场感三选一：dense / quiet / neutral；
 *  - planner 判 reply 时给说话动作倾向（`move` 五选一，可选）+ 切入角度与重点消息（`[m:id]` 已在捕获时核验为真实 id），客观场感只在 dense 态附密集提示
 *    （`includeObjective: false`：neutral 的「默认只看不说」与 quiet 的「可以继续不说话」会和裁判明确的 reply 判决自相矛盾，
 *    不再追加；dense 的「别刷屏」提醒与 reply 不冲突，予以保留）；
 *  - 整段以 `[群聊旁听状态]` 开头、内部不得有空行（compact 剥离按段落识别，prompt-guard 按标签防伪）。
 * 任何渲染异常都只返回 undefined（放行无附注），绝不阻断群聊。
 */
import { renderTemplate } from "../prompt/index.ts";
import { cleanPlannerLine, PLANNER_ANGLE_MAX } from "./planner-agent.ts";
import type { EngageReplyMove, SocialStateSnapshot } from "./types.ts";

export type GuideMood = "dense" | "quiet" | "neutral";

export type GuidanceMessages = Readonly<Record<string, string | undefined>>;

/** 近 10 分钟鱼插话次数达到此值 → dense。 */
export const GUIDE_DENSE_SPEAKS = 3;
/** 占屏比（%）与发言轮数同时达到 → dense。 */
export const GUIDE_DENSE_SHARE = 35;
export const GUIDE_DENSE_SHARE_SPEAKS = 2;
/** 距上次发言（毫秒）与连续未开口拍数同时达到 → quiet。 */
export const GUIDE_QUIET_MS = 30 * 60_000;
export const GUIDE_QUIET_BEATS = 3;

export function classifyGuideMood(snapshot: SocialStateSnapshot): GuideMood {
  if (
    snapshot.botSpeaksInWindow >= GUIDE_DENSE_SPEAKS
    || (snapshot.botSharePercent >= GUIDE_DENSE_SHARE && snapshot.botSpeaksInWindow >= GUIDE_DENSE_SHARE_SPEAKS)
  ) {
    return "dense";
  }
  if (
    snapshot.msSinceLastBotSpeak !== undefined
    && snapshot.msSinceLastBotSpeak >= GUIDE_QUIET_MS
    && snapshot.consecutiveQuietBeats >= GUIDE_QUIET_BEATS
  ) {
    return "quiet";
  }
  return "neutral";
}

/** 客观场感模板（逐字面量引用 messages key，供死文案守卫识别）。 */
function objectiveTemplate(mood: GuideMood, messages: GuidanceMessages): string | undefined {
  switch (mood) {
    case "dense":
      return messages["engage_policy_guide_dense"];
    case "quiet":
      return messages["engage_policy_guide_quiet"];
    default:
      return messages["engage_policy_guide_neutral"];
  }
}

/**
 * 客观场感一行。`includeObjective: false`（planner 判 reply 的放行态）时只在 dense 态出密集提示：
 * neutral / quiet 的「默认不说话」措辞与裁判明确的 reply 判决矛盾，不再追加。
 */
function objectiveLine(snapshot: SocialStateSnapshot, messages: GuidanceMessages, options: { readonly includeObjective: boolean } = { includeObjective: true }): string | undefined {
  const mood = classifyGuideMood(snapshot);
  if (!options.includeObjective && mood !== "dense") return undefined;
  const template = objectiveTemplate(mood, messages);
  if (!template) return undefined;
  if (mood === "dense") {
    return renderTemplate(template, {
      speaks: String(snapshot.botSpeaksInWindow),
      peers: String(snapshot.peerMsgsInWindow),
      share: String(snapshot.botSharePercent),
    });
  }
  if (mood === "quiet") {
    const minutes = Math.max(1, Math.round((snapshot.msSinceLastBotSpeak ?? 0) / 60_000));
    return renderTemplate(template, { minutes: String(minutes), beats: String(snapshot.consecutiveQuietBeats) });
  }
  return template;
}

/** planner 放行附注里宿主追加单行（滑窗偏差行）的清洗上限（码点）。 */
export const PLANNER_EXTRA_LINE_MAX = 120;

/** 把若干行拼成一段附注：`[群聊旁听状态]` 开头，行间单换行，空行剔除。 */
export function joinGuidance(lines: readonly (string | undefined)[], messages: GuidanceMessages): string | undefined {
  const header = messages["engage_policy_header"];
  if (!header) return undefined;
  const body = lines
    .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (body.length === 0) return undefined;
  return [header, ...body].join("\n");
}

/**
 * 往既有 `[群聊旁听状态]` 尾注追加单行（无空行，确保 compact 的 HOST_TAIL_STRIP_PREFIXES 整段剥离）；
 * 当轮尚无尾注（如 @ 轮或 policy: off）时自动包一层 `engage_policy_header`。
 */
export function appendGuidanceLine(
  existingGuidance: string | undefined,
  extraLine: string | undefined,
  messages: GuidanceMessages,
): string | undefined {
  const cleanExtra = typeof extraLine === "string"
    ? extraLine.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).join(" ")
    : "";
  if (!cleanExtra) return existingGuidance;
  const header = messages["engage_policy_header"];
  if (!header) return existingGuidance;
  if (typeof existingGuidance === "string" && existingGuidance.trim().length > 0) {
    const lines = existingGuidance.trim().split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines[0] === header) return [...lines, cleanExtra].join("\n");
    return [header, ...lines, cleanExtra].join("\n");
  }
  return joinGuidance([cleanExtra], messages);
}

/** guide 模式（含 planner 降级）：按客观场感出附注（dense / quiet / neutral 三态原样），1v1 >= 2 轮附软退场提示。 */
export function renderGuideGuidance(snapshot: SocialStateSnapshot, messages: GuidanceMessages): string | undefined {
  try {
    const lines: (string | undefined)[] = [objectiveLine(snapshot, messages, { includeObjective: true })];
    if (snapshot.soloExchangeTurns >= 2) {
      const tpl = messages["engage_policy_guide_solo"];
      if (tpl) lines.push(renderTemplate(tpl, { turns: String(snapshot.soloExchangeTurns) }));
    }
    return joinGuidance(lines, messages);
  } catch {
    return undefined;
  }
}

/**
 * 说话动作倾向一行（逐字面量引用 messages key，供死文案守卫识别）：`move` 缺省或模板缺失返回 undefined（不渲染、不报错）。
 * 只按枚举选模板、绝不把裁判给的原始字符串拼进附注，枚举外的值自然落到 undefined。
 */
function moveLine(move: EngageReplyMove | undefined, messages: GuidanceMessages): string | undefined {
  switch (move) {
    case "react":
      return messages["engage_policy_move_react"];
    case "ask":
      return messages["engage_policy_move_ask"];
    case "chime":
      return messages["engage_policy_move_chime"];
    case "riff":
      return messages["engage_policy_move_riff"];
    case "answer":
      return messages["engage_policy_move_answer"];
    default:
      return undefined;
  }
}

/**
 * planner 判 reply：说话动作倾向 + 切入角度 + 重点消息 + 滑窗偏差行（`extraLines`，内部同样无空行、单行压平）
 * + dense 态的密集提示；角度、重点、动作都缺且非 dense 时返回 undefined（正常放行、不加冲突尾注）。
 * `move` 行排在 `angle` 之前（先说「怎么接」再说「接哪个点」），`extraLines` 排在 `target` 之后，整段无空行。
 * 纵深防御第二层：即使调用方绕过 validateEngageDecision 直接渲染，angle 也绝不多出一行、绝不带未中和的宿主控制帧标签，
 * targetMsgId 只保留 id 字符（不夹带换行 / 标签），move 只按枚举选模板。
 */
export function renderPlannerGuidance(
  snapshot: SocialStateSnapshot,
  focus: {
    readonly angle?: string;
    readonly targetMsgId?: string;
    readonly move?: EngageReplyMove;
    readonly extraLines?: readonly string[];
    /** 极短脱口词拍（slot=tiny）无条件省掉展开型 angle，避免诱导模型复述话题名词撞 5 字门禁。 */
    readonly omitAngle?: boolean;
  },
  messages: GuidanceMessages,
): string | undefined {
  try {
    const lines: (string | undefined)[] = [];
    lines.push(moveLine(focus.move, messages));
    const targetMsgId = focus.targetMsgId !== undefined ? focus.targetMsgId.replace(/[^A-Za-z0-9_.:-]/g, "") : "";
    const angle = focus.angle !== undefined ? cleanPlannerLine(focus.angle, PLANNER_ANGLE_MAX) : "";
    if (angle && focus.omitAngle !== true) {
      const template = messages["engage_policy_planner_line"];
      lines.push(template ? renderTemplate(template, { angle }) : undefined);
    }
    if (targetMsgId) {
      const template = messages["engage_policy_planner_target"];
      lines.push(template ? renderTemplate(template, { id: targetMsgId }) : undefined);
    }
    for (const extra of focus.extraLines ?? []) {
      const line = cleanPlannerLine(extra, PLANNER_EXTRA_LINE_MAX);
      if (line) lines.push(line);
    }
    lines.push(objectiveLine(snapshot, messages, { includeObjective: false }));
    if (snapshot.soloExchangeTurns >= 3) {
      const tpl = messages["engage_policy_planner_solo"];
      if (tpl) lines.push(renderTemplate(tpl, { turns: String(snapshot.soloExchangeTurns) }));
    }
    return joinGuidance(lines, messages);
  } catch {
    return undefined;
  }
}
