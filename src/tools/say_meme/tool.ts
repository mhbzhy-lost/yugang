/**
 * say_meme 工具包 —— 表情包出口。
 *
 * meme 关键词经统一检索底座 pickMemeMatch 挑图（词面优先 + 语义向量兜底 + 近期发图降权），
 * 挂成 media 发出去，并在成功回执里返回该图的 caption 缓解盲抽黑盒感。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { join } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { isReplayModeAllowed, replayNow } from "../../app/replay-hooks.ts";
import { validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recentMemeFiles, recordMemeSent, recordSentImage } from "../../egress/ledger.ts";
import { computeImageFingerprint } from "../../media/image-fingerprint.ts";
import { pickMemeMatch } from "../../media/meme-search.ts";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import {
  assertMentions,
  chargeSayRound,
  enqueueOutbound,
  inMemeInbox,
  isQuoteForced,
  noteSayEnqueued,
  peekSayRound,
  recordRoundQuoteSent,
  releaseRoundQuoteClaim,
  resolveDedupedRoundQuote,
  resolveQuoteArg,
  resolveSayContext,
  throwSayRejection,
  type OutboundPayload,
} from "../say-shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 对应（quote 是 schema 已移除的旧布尔，运行时容忍）；
 *  运行时 Schema 只有 manifest 这一份。 */
interface SayMemeArgs {
  meme: string;
  quoteMsgId?: string;
  /** 旧参数：schema 不再暴露；模型仍输出 quote:true 时按「引用本轮锚点」容忍，不报错。 */
  quote?: boolean;
  mentions?: string[];
}

/** 依赖不齐（缺出口限额）时返回 undefined，由注册方跳过。 */
export function createSayMemeTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  const limits = deps.limits;
  if (!limits) return undefined;
  const now = deps.now ?? Date.now;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"], // 脚本 / 嵌套调用不能绕过校验
    parameters: manifestParameters<SayMemeArgs>(manifest),
    execute: async (args, api, context) => {
      const { round, trigger } = await resolveSayContext(api, deps, context);
      const convId = String(api.conversationId);
      const ledger = ledgerOf(convId);

      // 前置校验：额度已满、参数非法或处于冷却期时尽早拒绝，避免白发远端 embedding
      peekSayRound(convId, round, requireMessage(deps.prompts.messages, "say_once"));
      const quoteArg = resolveQuoteArg(deps, trigger, args.quoteMsgId, args.quote);
      const mentions = [...new Set((args.mentions ?? []).map((qq) => qq.trim()))];
      await assertMentions(deps, api, trigger, mentions);

      const getCooldownMs = () =>
        (typeof deps.memeCooldownMs === "function" ? deps.memeCooldownMs() : deps.memeCooldownMs) ?? 8 * 60_000;
      const checkCooldown = (t: number) => {
        const cooldownMs = getCooldownMs();
        if (ledger.lastMemeAt !== undefined && t - ledger.lastMemeAt < cooldownMs) {
          throw new Error(requireMessage(deps.prompts.messages, "say_meme_cooldown"));
        }
      };
      const ledgerNow = () => (isReplayModeAllowed() ? replayNow() : now());
      checkCooldown(ledgerNow());

      const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
      const isSuggestToken = /^\s*\[?m\d+\]?\s*$/i.test(args.meme);
      const suggested = deps.resolveSuggestedMeme?.(convId, args.meme);
      if (isSuggestToken && !suggested) {
        throw new Error(requireMessage(deps.prompts.messages, "say_meme_nomatch"));
      }
      const matched = suggested
        ? { entry: suggested }
        : await pickMemeMatch({
            mediaRoot: limits.mediaRoot,
            keyword: args.meme,
            // 一级情绪词表唯一事实源 prompt/meme-tags.md：「一级词 + 自由词」时钉在该情绪池内选图
            primaryMoods: deps.prompts.memeTags,
            embedder: deps.memeEmbedder,
            recentFiles: recentMemeFiles(convId),
            ...(signal ? { signal } : {}),
          });
      if (!matched) throw new Error(requireMessage(deps.prompts.messages, "say_meme_nomatch"));

      const media = `memes/${matched.entry.file}`;
      // 挑出来的路径也过一遍 inbox 围栏：索引被污染（file 带 ../ 逃逸）时不给直达出口
      if (inMemeInbox(limits.mediaRoot, media)) {
        throw new Error(requireMessage(deps.prompts.messages, "say_media_inbox"));
      }

      // 异步挑图返回后重取时间戳并复核冷却
      const ts = now();
      checkCooldown(ts);

      const rejection = validateOutbound(
        { messages: [], media },
        { limits, now: ts, recent: ledger.recent, secrets: ledger.secrets },
      );
      if (rejection) throwSayRejection(deps.prompts.messages, rejection);

      chargeSayRound(convId, round, requireMessage(deps.prompts.messages, "say_once"));

      // 同轮同目标引用去重：这里只读判定，首引名额等真正入队成功后再记（recordRoundQuoteSent）
      const { claimedTarget, ...quoteFields } = resolveDedupedRoundQuote(
        convId,
        round,
        quoteArg,
        isQuoteForced(trigger),
        trigger !== undefined,
      );
      const payload: OutboundPayload = {
        items: [],
        media,
        ...(mentions.length === 0 ? {} : { mentions }),
        ...quoteFields,
        at: ts,
        key: `${api.conversationId}:${api.callId}`,
      };
      try {
        await enqueueOutbound(api, payload, context);
      } catch (error) {
        releaseRoundQuoteClaim(convId, round, claimedTarget);
        throw error;
      }
      // 真正入队成功：出站摘要交给宿主（表情包记 caption）
      noteSayEnqueued(deps, round, `[表情包:${matched.entry.caption}]`);
      recordRoundQuoteSent(convId, round, claimedTarget);
      const ledgerAt = isReplayModeAllowed() ? replayNow() : ts;
      ledger.lastMemeAt = ledgerAt;
      recordMemeSent(convId, matched.entry.file, ledgerAt);
      try {
        const fp = await computeImageFingerprint(join(limits.mediaRoot, media));
        if (fp) {
          recordSentImage(convId, {
            file: media,
            caption: matched.entry.caption,
            fingerprint: fp,
            at: ts,
            source: "meme",
          });
        }
      } catch {
        // 指纹记录 fail-open，绝不阻断发送回执
      }
      const text = renderTemplate(requireMessage(deps.prompts.messages, "say_meme_sent"), {
        caption: matched.entry.caption,
      });
      // 消尾跳：出口成功即收束本轮；失败一律 throw（不 terminate）。
      return { output: [{ type: "text", text }], control: { terminate: true } };
    },
  });
}
