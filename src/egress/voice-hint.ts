/**
 * 语音表达意愿提醒（极薄）：只保留 [特别关注] / [主人] 的概率语音轻推判定（缺省 0.2，热配 voiceHintProbability），
 * 零风格补丁逻辑、零硬编码文案（文案按字面量 key 从 `messages` 读取，供死文案守卫识别）。
 * 群聊 Speaker 已恢复 say_voice 工具，本模块同时服务群聊 [特别关注] / [主人] 与私聊 [主人] 的语音轻推，
 * 由 src/app/rounds.ts submitRound 统一掷骰并经 finalizeRoundText 收进 <system-reminder kind="round">。
 */

export type VoiceHintMessages = Readonly<Record<string, string>>;

/** [特别关注] 语音提醒的缺省触发概率（20%；fish.config.json voiceHintProbability 覆盖）。 */
export const WATCHED_VOICE_HINT_PROBABILITY = 0.2;

/** [主人] 语音提醒的缺省触发概率（20%；fish.config.json voiceHintProbability 覆盖）：只作轻推，避免主人每轮都被推语音。 */
export const MASTER_VOICE_HINT_PROBABILITY = 0.2;

/** 仅群聊 + 有语音能力 + 本轮含 [特别关注] 发言者时按概率触发（`random` 仅供测试注入）。 */
export function shouldHintWatchedVoice(input: {
  readonly isGroup: boolean;
  readonly hasVoiceCapability: boolean;
  readonly hasWatchedSpeaker: boolean;
  readonly probability?: number;
  readonly random?: () => number;
}): boolean {
  if (!input.isGroup || !input.hasVoiceCapability || !input.hasWatchedSpeaker) return false;
  return roll(input.probability, WATCHED_VOICE_HINT_PROBABILITY, input.random);
}

/** 有语音能力 + 本轮含 [主人] 发言者时按概率触发（`random` 仅供测试注入）。 */
export function shouldHintMasterVoice(input: {
  readonly hasVoiceCapability: boolean;
  readonly hasMasterSpeaker: boolean;
  readonly probability?: number;
  readonly random?: () => number;
}): boolean {
  if (!input.hasVoiceCapability || !input.hasMasterSpeaker) return false;
  return roll(input.probability, MASTER_VOICE_HINT_PROBABILITY, input.random);
}

function roll(probability: number | undefined, fallback: number, random: (() => number) | undefined): boolean {
  const p = probability ?? fallback;
  if (!(p > 0)) return false;
  if (p >= 1) return true;
  return (random ?? Math.random)() < p;
}

/** 按字面量 key 渲染特别关注语音提示。 */
export function renderWatchedVoiceHint(messages: VoiceHintMessages): string | undefined {
  return messages["engage_policy_watched_voice"];
}

/** 按字面量 key 渲染私聊主人语音提醒。 */
export function renderPrivateMasterVoiceHint(messages: VoiceHintMessages): string | undefined {
  return messages["private_master_voice_hint"];
}

/** 按字面量 key 渲染群聊 [主人] 语音提示。 */
export function renderMasterVoiceHint(messages: VoiceHintMessages): string | undefined {
  return messages["engage_policy_master_voice"];
}

/**
 * 把本轮语音提醒追加到 `lines` 末尾（非群聊不追加）：同拍至多一条且只掷一次骰子——
 * 本轮有 [特别关注] 发言者时只判特别关注，未命中绝不回退去掷 [主人] 的骰子；
 * 没有特别关注发言者时才按概率给 [主人]。返回同一数组引用。
 */
export function appendVoiceHintLines(input: {
  readonly lines: string[];
  readonly isGroup: boolean;
  readonly hasVoiceCapability: boolean;
  readonly hasWatchedSpeaker: boolean;
  readonly hasMasterSpeaker?: boolean;
  readonly probability?: number;
  readonly random?: () => number;
  readonly messages: VoiceHintMessages;
}): string[] {
  if (!input.isGroup) return input.lines;
  let line: string | undefined;
  if (input.hasWatchedSpeaker) {
    if (shouldHintWatchedVoice({
      isGroup: input.isGroup,
      hasVoiceCapability: input.hasVoiceCapability,
      hasWatchedSpeaker: input.hasWatchedSpeaker,
      probability: input.probability,
      random: input.random,
    })) {
      line = renderWatchedVoiceHint(input.messages);
    }
  } else if (shouldHintMasterVoice({
    hasVoiceCapability: input.hasVoiceCapability,
    hasMasterSpeaker: input.hasMasterSpeaker === true,
    probability: input.probability,
    random: input.random,
  })) {
    line = renderMasterVoiceHint(input.messages);
  }
  if (line) input.lines.push(line);
  return input.lines;
}
