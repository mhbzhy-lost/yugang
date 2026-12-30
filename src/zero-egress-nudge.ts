/**
 * 零出口自动提醒补跑门：Router 放行给 Speaker 的轮次一律必答，不得沉默。
 *
 * 模型普通正文不出境（硬约束）；但历史里堆积大量沉默轮纯文本时，模型偶尔会在
 * 群聊 / 私聊轮（roundKind === "answer"）或 Router 放行的群聊自由拍（roundKind === "ambient"，
 * shard 主路径）直接吐裸文本而忘了调出口工具。
 * 宿主绝不把裸文本直发出去，而是纯追加一条宿主提醒（zero_egress_nudge）补跑最多 1 次；
 * injection 主动浏览轮与无 Router 的私聊自由拍本就不该开口，按原逻辑绝不触发补跑。
 */
import type { RoundKind } from "./tools/types.ts";
import { isGroupChatKey } from "./channel/address.ts";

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
  /** 会话键：区分群聊 Router 放行的 ambient 自由拍与私聊自由拍。 */
  chatKey?: string;
  /** 兼容字段：Router 已放行即必答，判定不再据此跳过补跑。 */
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
  // Router 放行后 Speaker 不得潜水：answer 轮零出口一律补跑（不再看 mustAnswer）。
  if (input.roundKind === "answer") return true;
  // 群聊 ambient 自由拍（shard 主路径）必经 Router 放行，同样必答；私聊自由拍无 Router，不补跑。
  if (input.roundKind === "ambient" && input.chatKey !== undefined && isGroupChatKey(input.chatKey)) return true;
  return false;
}
