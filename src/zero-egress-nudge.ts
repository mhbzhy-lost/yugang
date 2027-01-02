/**
 * 必答轮（群聊 @ / 私聊）零出口自动提醒补跑门。
 *
 * 模型普通正文不出境（硬约束）；但历史里堆积大量沉默轮纯文本时，模型偶尔会在
 * 群聊 `@`（roundKind === "answer" && mustAnswer !== false）或私聊的必答轮直接吐裸文本而忘了调 say_*。
 * 宿主绝不把裸文本直发出去，而是纯追加一条宿主提醒（zero_egress_nudge）补跑最多 1 次；
 * 群聊自由拍（ambient / 定时）与 injection 主动浏览轮尊重发言层自主沉默决定，零出口合法，绝不触发补跑。
 */
import { isGroupChatKey } from "./channel/address.ts";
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
  /** 会话键（区分私聊 / 群聊；缺省时退回 mustAnswer 口径）。 */
  chatKey?: string;
  /** 显式 false 时 answer 轮绝不补跑；缺省按 true 兼容单测与私聊。 */
  mustAnswer?: boolean;
  /** 本轮是否已通过 react 贴表情完成轻表态（已贴表情视为已有出口，不误补跑）。 */
  reacted?: boolean;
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
  // 群聊自由拍（ambient / 定时）与 injection 主动浏览轮：发言层可自主沉默，零出口合法，绝不补跑。
  if (input.roundKind !== "answer") return false;
  // 私聊：任何 answer 轮都必答（无 Router，无 @ 概念），零出口补跑 1 次。
  if (input.chatKey !== undefined && !isGroupChatKey(input.chatKey)) return true;
  // 群聊：仅 @ 必答拍（mustAnswer !== false）补跑；显式 false 的非必答 answer 轮绝不补跑。
  return input.mustAnswer !== false;
}
