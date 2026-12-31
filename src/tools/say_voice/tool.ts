/**
 * say_voice 工具包 —— 语音出口。
 *
 * text 合成成音频（GPT-SoVITS，tts.ts 落盘到 voice/），只发语音不再发文字气泡。
 * 没有mentions 参数：语音没有文本气泡，@等于静默丢人。一轮一条附件闸照常。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { chatSandboxRoot, effectiveSandboxRoot } from "../../channel/chat-sandbox.ts";
import { validateOutbound } from "../../egress/policy.ts";
import { isReplayModeAllowed, replayNow } from "../../app/replay-hooks.ts";
import { ledgerOf, recordVoiceSent } from "../../egress/ledger.ts";
import { stripVoiceTags, synthesizeToMedia } from "../../tts.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { chargeSayRound, enqueueOutbound, isQuoteForced, noteSayEnqueued, normalizeTextInput, peekSayRound, resolveSayContext, throwSayRejection, type OutboundPayload } from "../say-shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface SayVoiceArgs {
  text: string;
  quote?: boolean;
}

/** 语音单条上限（字）：超长以 tool 错误拒绝，长的内容用文字说。 */
const VOICE_MAX_CHARS = 200;
/** 含语气/拟声标签的原文硬顶（字）：标签不计入 200 字台词额度，但原文仍要有顶，防拿标签刷长度。 */
const VOICE_MAX_RAW_CHARS = 260;

/** 依赖不齐（缺出口限额）时返回 undefined，由注册方跳过。 */
export function createSayVoiceTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  const limits = deps.limits;
  if (!limits) return undefined;
  const now = deps.now ?? Date.now;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"], // 脚本 / 嵌套调用不能绕过校验
    parameters: manifestParameters<SayVoiceArgs>(manifest),
    execute: async (args, api, context) => {
      // 平台能力闸（fail closed，拒绝不静默）：会话所在平台没有语音能力（如微信）时直接以工具错误返回，
      // 且必须在 resolveSayContext / onSayCall 之前——不消耗必答轮计数，也不耗 TTS 与开口额度。文案键在 prompt/messages.md。
      if (deps.capabilitiesOf?.(String(api.conversationId))?.voice === false) {
        throw new Error(deps.prompts.messages["platform_unsupported_voice"] ?? "platform_unsupported_voice");
      }
      const { round, trigger } = await resolveSayContext(api, deps, context);

      // 用不用语音由鱼自己判断（prompt 里给了场合），这里只确认这个会话有音色
      const tts = deps.ttsOf?.(String(api.conversationId));
      if (!tts?.url) throw new Error(deps.prompts.messages["voice_off"] ?? "voice_off");

      const ledger = ledgerOf(api.conversationId);
      const spoken = normalizeTextInput(args.text);
      // 语气/拟声标签只到 TTS（由 tts.ts 按引擎归一化 / 剥离）；纯标签 = 空说话，直接拒收
      const plainSpoken = stripVoiceTags(spoken);
      if (!spoken || !plainSpoken) throw new Error(deps.prompts.messages["empty"] ?? "empty");
      if (plainSpoken.length > VOICE_MAX_CHARS || spoken.length > VOICE_MAX_RAW_CHARS) {
        throw new Error(renderTemplate(deps.prompts.messages["voice_too_long"] ?? "", {
          length: String(plainSpoken.length > VOICE_MAX_CHARS ? plainSpoken.length : spoken.length),
        }));
      }
      peekSayRound(String(api.conversationId), round, deps.prompts.messages["say_once"] ?? "already said this round");

      const ts = now();
      const convKey = String(api.conversationId);
      const chatKey = deps.chatKeyOf?.(convKey) ?? deps.sessionScopeOf?.(convKey)?.chatKey;
      const writeRoot =
        (chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, limits.mediaRoot), chatKey) : undefined) ??
        limits.mediaRoot;
      let voice: string;
      try {
        // 空响应重试一次的逻辑在 tts.ts（第二次用 text_language=auto 兜底）；
        // 合并后的取消信号透传给合成，超时晚到的合成不再重试/落盘/入队
        const synth = await (deps.ttsSynthesize ?? synthesizeToMedia)(tts, spoken, writeRoot, context.abortSignal);
        voice = synth.ref;
      } catch (error) {
        console.error("[鱼缸] 语音合成失败", error instanceof Error ? error.message : error);
        throw new Error(deps.prompts.messages["voice_failed"] ?? "voice_failed");
      }

      try {
        const rejection = validateOutbound(
          { messages: [], voice },
          { limits: { ...limits, mediaRoot: writeRoot }, now: ts, recent: ledger.recent, secrets: ledger.secrets },
        );
        if (rejection) throwSayRejection(deps.prompts.messages, rejection);

        chargeSayRound(convKey, round, deps.prompts.messages["say_once"] ?? "already said this round");

        const payload: OutboundPayload = {
          // 语音消息只发语音，不再重复发一条文字（说了什么全在音频里）
          items: [],
          voice,
          quote: args.quote === true,
          ...(trigger?.messageId !== undefined ? { quoteId: trigger.messageId } : {}),
          ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
          at: ts,
          key: `${api.conversationId}:${api.callId}`,
        };
        await enqueueOutbound(api, payload, context);
      } catch (error) {
        const outRoot = resolve(writeRoot);
        const voicePath = resolve(outRoot, voice);
        if (voicePath.startsWith(outRoot + sep)) rmSync(voicePath, { force: true });
        throw error;
      }
      // 真正入队成功（入队失败会在上面删音频并抛出）：记录语音时间戳（回放态与 say_words 同源用 replayNow）并把出站摘要交给宿主
      // 摘要只记剥离标签后的纯台词：标签是给 TTS 的控制符，不进上下文 / 长期记忆
      recordVoiceSent(convKey, isReplayModeAllowed() ? replayNow() : ts);
      noteSayEnqueued(deps, round, plainSpoken);
      // 消尾跳：出口成功即收束本轮；失败一律 throw（不 terminate）。
      return {
        output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }],
        control: { terminate: true },
      };
    },
  });
}
