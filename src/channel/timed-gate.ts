/**
 * 群聊定时拍三态概率门（零 IO 纯逻辑）：
 * 1) reply_to_self：本拍存在引用回复我方发言的消息 → p = 1.0 豁免概率门；
 * 2) warm_ear：刚开口后 120s 内且连续热耳发言 < 3 拍 → 豁免概率门，交 Brain 判断是否隐式追问；
 * 3) 日常潜水态：走 engage.timedChance 概率门，未中置回潜水态。
 */
export const WARM_EAR_WINDOW_MS = 120_000;
export const WARM_EAR_MAX_CONSECUTIVE_BEATS = 3;

export type TimedGateReason = "reply_to_self" | "warm_ear" | "chance_hit" | "chance_miss";

export interface TimedGateDecision {
  readonly allow: boolean;
  readonly reason: TimedGateReason;
}

interface ChatGateState {
  lastSpokeAt?: number;
  warmActive: boolean;
  consecutiveSpokeBeats: number;
}

export interface TimedGate {
  decide(
    chatKey: string,
    input: {
      readonly now: number;
      readonly hasReplyToSelf: boolean;
      readonly timedChance: number;
      readonly random?: () => number;
    },
  ): TimedGateDecision;
  noteOutcome(chatKey: string, input: { readonly spoke: boolean; readonly now: number }): void;
  reset(chatKey: string): void;
}

export function createTimedGate(): TimedGate {
  const states = new Map<string, ChatGateState>();

  const ensure = (chatKey: string): ChatGateState => {
    let state = states.get(chatKey);
    if (!state) {
      state = { warmActive: false, consecutiveSpokeBeats: 0 };
      states.set(chatKey, state);
    }
    return state;
  };

  const inWarmWindow = (state: ChatGateState, now: number): boolean =>
    state.warmActive
    && state.lastSpokeAt !== undefined
    && now - state.lastSpokeAt <= WARM_EAR_WINDOW_MS;

  return {
    decide(chatKey, input) {
      if (input.hasReplyToSelf) {
        return { allow: true, reason: "reply_to_self" };
      }
      const state = ensure(chatKey);
      if (inWarmWindow(state, input.now) && state.consecutiveSpokeBeats < WARM_EAR_MAX_CONSECUTIVE_BEATS) {
        return { allow: true, reason: "warm_ear" };
      }
      if (input.timedChance >= 1) {
        return { allow: true, reason: "chance_hit" };
      }
      const roll = (input.random ?? Math.random)();
      if (input.timedChance <= 0 || roll >= input.timedChance) {
        state.warmActive = false;
        state.consecutiveSpokeBeats = 0;
        return { allow: false, reason: "chance_miss" };
      }
      return { allow: true, reason: "chance_hit" };
    },

    noteOutcome(chatKey, input) {
      const state = ensure(chatKey);
      if (input.spoke) {
        state.consecutiveSpokeBeats = inWarmWindow(state, input.now) ? state.consecutiveSpokeBeats + 1 : 1;
        state.lastSpokeAt = input.now;
        state.warmActive = state.consecutiveSpokeBeats < WARM_EAR_MAX_CONSECUTIVE_BEATS;
      } else {
        state.warmActive = false;
        state.consecutiveSpokeBeats = 0;
      }
    },

    reset(chatKey) {
      states.delete(chatKey);
    },
  };
}
