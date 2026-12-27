/**
 * 群聊大脑 / 零工具 Speaker 的文案接线（纯辅助，零硬编码）：
 * 全部模型可见文本托管在 prompt/messages/round-input.jsonc 的 `brain_speaker_context` 分组，
 * 这里只做 key → 字段 的显式映射，供 Speaker 渲染（@yugang/context）与宿主（回退简报、必答重试等）复用。
 */
import type { ContextTemplates, SocialSnapshot } from "@yugang/context";
import { requireMessage } from "../prompt/messages.ts";
import { renderTemplate } from "../prompt/index.ts";

type MessageTable = Readonly<Record<string, string>>;

/** 渲染 Speaker user prompt 所需的全部模板（键集与 ContextTemplates 逐字段对齐）。 */
export function buildContextTemplates(messages: MessageTable | undefined): ContextTemplates {
  return {
    beatLabel: requireMessage(messages, "brain_beat_label"),
    sceneLabel: requireMessage(messages, "brain_scene_label"),
    briefHeader: requireMessage(messages, "brain_brief_header"),
    actionLabel: requireMessage(messages, "brain_action_label"),
    handoffAction: requireMessage(messages, "brain_handoff_action"),
    ignoreAction: requireMessage(messages, "brain_ignore_action"),
    reasonLabel: requireMessage(messages, "brain_reason_label"),
    threadsHeader: requireMessage(messages, "brain_threads_header"),
    threadLine: requireMessage(messages, "brain_thread_line"),
    referencesHeader: requireMessage(messages, "brain_references_header"),
    referenceLine: requireMessage(messages, "brain_reference_line"),
    focusLabel: requireMessage(messages, "brain_focus_label"),
    socialHeader: requireMessage(messages, "brain_social_header"),
    socialLine: requireMessage(messages, "brain_social_line"),
    oneOnOneActive: requireMessage(messages, "brain_one_on_one_active"),
    oneOnOneIdle: requireMessage(messages, "brain_one_on_one_idle"),
    selfHeader: requireMessage(messages, "brain_self_header"),
    selfLine: requireMessage(messages, "brain_self_line"),
    historyHeader: requireMessage(messages, "brain_history_header"),
    messageLine: requireMessage(messages, "brain_message_line"),
    msgIdOpen: requireMessage(messages, "brain_msg_id_open"),
    msgIdClose: requireMessage(messages, "brain_msg_id_close"),
    msgIdSeparator: requireMessage(messages, "brain_msg_id_separator"),
  };
}

/** Speaker 输出解析协议常量（沉默令牌、引用前缀、多模态标签前缀；旧人格遗留沉默令牌仅作防御性兜底）。 */
export function speakerProtocolOptions(messages: MessageTable | undefined): {
  silentToken: string;
  replyPrefix: string;
  voicePrefix: string;
  memePrefix: string;
  reactPrefix: string;
  extraSilentTokens: string[];
} {
  return {
    silentToken: requireMessage(messages, "speaker_silent_token"),
    replyPrefix: requireMessage(messages, "speaker_reply_prefix"),
    voicePrefix: requireMessage(messages, "speaker_voice_prefix"),
    memePrefix: requireMessage(messages, "speaker_meme_prefix"),
    reactPrefix: requireMessage(messages, "speaker_react_prefix"),
    extraSilentTokens: [requireMessage(messages, "speaker_legacy_silent_token")],
  };
}

/** 渲染群聊场感单行摘要（复用 brain_social_line / brain_one_on_one_* 模板并去掉尾换行）。 */
export function renderSocialLine(snapshot: SocialSnapshot, messages: MessageTable | undefined): string {
  const oneOnOne = snapshot.oneOnOne.active
    ? renderTemplate(requireMessage(messages, "brain_one_on_one_active"), { alternations: String(snapshot.oneOnOne.alternations) })
    : requireMessage(messages, "brain_one_on_one_idle");
  return renderTemplate(requireMessage(messages, "brain_social_line"), {
    windowMin: String(Math.round(snapshot.windowMs / 60_000)),
    messageCount: String(snapshot.messageCount),
    activeSpeakers: String(snapshot.activeSpeakers),
    selfShare: snapshot.selfShare.toFixed(2),
    quietBeats: String(snapshot.consecutiveQuietBeats),
    oneOnOne,
  }).trim();
}

/** 宿主侧（回退简报、自反馈、必答重试、拒发重写、身份行）使用的零散文案。 */
export function brainContextMessages(messages: MessageTable | undefined): {
  brainFallbackScene: string;
  brainSelfFeedbackPrefix: string;
  speakerMustReplyRetry: string;
  speakerRejectionRetry: string;
  brainIdentityLine: string;
} {
  return {
    brainFallbackScene: requireMessage(messages, "brain_fallback_scene"),
    brainSelfFeedbackPrefix: requireMessage(messages, "brain_self_feedback_prefix"),
    speakerMustReplyRetry: requireMessage(messages, "speaker_must_reply_retry"),
    speakerRejectionRetry: requireMessage(messages, "speaker_rejection_retry"),
    brainIdentityLine: requireMessage(messages, "brain_identity_line"),
  };
}

/** Speaker 尾部轻量篇幅拨片（零口癖例词，纯档位提示）。 */
export function speakerPacingHints(
  messages: MessageTable | undefined,
): Record<"shorten" | "single" | "tiny" | "short" | "multi", string> {
  return {
    shorten: requireMessage(messages, "speaker_pace_shorten"),
    single: requireMessage(messages, "speaker_pace_single"),
    tiny: requireMessage(messages, "speaker_pace_tiny"),
    short: requireMessage(messages, "speaker_pace_short"),
    multi: requireMessage(messages, "speaker_pace_multi"),
  };
}
