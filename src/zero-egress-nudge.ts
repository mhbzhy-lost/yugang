import { DIVE_TAG } from "./channel/model-input.ts";
/**
 * 必答轮（@ / 私聊）零出口自动提醒补跑门（2026-11-25）。
 *
 * 模型普通正文不出境（硬约束）；但历史里堆积大量沉默轮纯文本时，模型偶尔会在
 * `@` 或私聊的必答轮（roundKind === "answer"）直接吐裸文本而忘了调 say_*。
 * 宿主绝不把裸文本直发出去，而是纯追加一条宿主提醒（prompt/messages.md 的
 * zero_egress_nudge）补跑最多 1 次，既守住正文不出境边界，也不击穿前缀缓存。
 *
 * 例外：已触发机械直发工具（restart）的轮由宿主直接交付结果，不要求再调 say_*，不触发补跑。
 * （draw_remote 于 2026-11-27 改为异步立即返回并取消 working_draw_remote 机械提示，本轮须由模型自行 say_words 告知群友，不再豁免；
 * 2026-12-15 工具全面异步化后画图全部走 dispatch_draw：同步只回「已受理」，成品由宿主事后直发，同样要求主鱼本轮自行 say_words，
 * 旧 draw / qwen_draw / wan_gif 已不再是主鱼工具，从豁免家族里移除。）
 */
import type { RoundKind } from "./tools/types.ts";

/** 机械直发工具家族（对应 workingSent 里的 family 名称）。 */
export const DIRECT_EGRESS_TOOL_FAMILIES: ReadonlySet<string> = new Set([
  "restart",
]);

export interface ZeroEgressNudgeInput {
  roundKind: RoundKind;
  status: string;
  sayCount: number;
  workingTools?: ReadonlySet<string>;
  alreadyNudged: boolean;
  /** 显式 false 时 answer 轮绝不补跑（用于群聊同发送者 pending 窗混入非 @ 消息）；缺省按 true 兼容单测与私聊。 */
  mustAnswer?: boolean;
  /** 自由拍（ambient）中模型未调出口工具却输出了非空、非 `[潜水]` 的实质正文（视为忘调 say_* 漏发）。 */
  leakedPlainText?: boolean;
  /** 本轮是否已通过 react 贴表情完成轻表态（已贴表情视为已有出口，不因附带心里话而误补跑）。 */
  reacted?: boolean;
}

const SILENT_TAG_RE = new RegExp(`^${DIVE_TAG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[。！!~～\\s]*$`);

/**
 * 判定自由拍末条 assistant 纯文本是否属于「忘调 say_* 的漏发正文」：
 * 空串或标准 `[潜水]`（允许尾随空白/轻标点）视为合法沉默，返回 false；
 * 其余任何实质正文（含把工具名写进正文的 `[say_meme ...]`）均返回 true。
 */
export function isLeakedAmbientPlainText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return !SILENT_TAG_RE.test(trimmed);
}

/** 判定本轮结束后是否应向模型追加一次零出口补跑提醒。 */
export function shouldNudgeZeroEgress(input: ZeroEgressNudgeInput): boolean {
  if (input.alreadyNudged) return false;
  if (input.status !== "done") return false;
  if (input.sayCount > 0) return false;
  if (input.reacted === true) return false;
  if (input.workingTools) {
    for (const tool of input.workingTools) {
      if (DIRECT_EGRESS_TOOL_FAMILIES.has(tool)) return false;
    }
  }
  if (input.roundKind === "answer") {
    return input.mustAnswer !== false;
  }
  if (input.roundKind === "ambient") {
    return input.leakedPlainText === true;
  }
  return false;
}
