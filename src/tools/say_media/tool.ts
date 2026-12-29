/**
 * say_media 工具包 —— 图片出口。
 *
 * media 是相对 mediaRoot 的图片路径；meme-inbox/ 禁直发（先 look + meme_add 进库），
 * 每轮开口计数在共享实现里。当前会话沙盒（bash 生成的图）里的文件可直接传沙盒内相对路径
 * （可带 `sandbox:` 前缀）：宿主按原始字节拉回落盘 sandbox/<ts>-<hex>-<name> 再走同一套出口校验，
 * 模型零感知；校验或入队失败时该临时文件绝不残留。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { relative, resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { resolveOutboundTarget, validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recordMemeSent, recordSentImage } from "../../egress/ledger.ts";
import { computeImageFingerprint } from "../../media/image-fingerprint.ts";
import { loadMemeIndex } from "../../media/meme-store.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import {
  assertMentions,
  chargeSayRound,
  enqueueOutbound,
  inMemeInbox,
  isQuoteForced,
  noteSayEnqueued,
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
interface SayMediaArgs {
  media: string;
  quoteMsgId?: string;
  /** 旧参数：schema 不再暴露；模型仍输出 quote:true 时按「引用本轮锚点」容忍，不报错。 */
  quote?: boolean;
  mentions?: string[];
}

/** 依赖不齐（缺出口限额）时返回 undefined，由注册方跳过。 */
export function createSayMediaTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  const limits = deps.limits;
  if (!limits) return undefined;
  const now = deps.now ?? Date.now;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"], // 脚本 / 嵌套调用不能绕过校验
    parameters: manifestParameters<SayMediaArgs>(manifest),
    execute: async (args, api, context) => {
      const { round, trigger } = await resolveSayContext(api, deps, context);

      const rawMedia = args.media.trim().replace(/^sandbox:/, "");
      if (inMemeInbox(limits.mediaRoot, rawMedia)) {
        throw new Error(deps.prompts.messages["say_media_inbox"] ?? "say_media_inbox");
      }
      const ledger = ledgerOf(api.conversationId);
      const quoteArg = resolveQuoteArg(deps, trigger, args.quoteMsgId, args.quote);
      const mentions = [...new Set((args.mentions ?? []).map((qq) => qq.trim()))];
      await assertMentions(deps, api, trigger, mentions);

      const convKey = String(api.conversationId);
      const chatKey = deps.chatKeyOf?.(convKey) ?? deps.sessionScopeOf?.(convKey)?.chatKey;
      const target = resolveOutboundTarget({
        ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
        mediaRoot: limits.mediaRoot,
        ...(chatKey !== undefined ? { chatKey } : {}),
        relPath: rawMedia,
      });
      if (!target.ok) {
        if (target.reason === "meme_inbox") {
          throw new Error(deps.prompts.messages["say_media_inbox"] ?? "say_media_inbox");
        }
        throwSayRejection(deps.prompts.messages, { code: target.reason === "missing" ? "media_missing" : "media_outside" });
      }
      const ts = now();
      const rejection = validateOutbound(
        { messages: [], media: rawMedia },
        { limits: { ...limits, mediaRoot: target.root }, now: ts, recent: ledger.recent, secrets: ledger.secrets },
      );
      if (rejection) throwSayRejection(deps.prompts.messages, rejection);

      chargeSayRound(convKey, round, deps.prompts.messages["say_once"] ?? "already said this round");

      const { claimedTarget, ...quoteFields } = resolveDedupedRoundQuote(
        convKey,
        round,
        quoteArg,
        isQuoteForced(trigger),
        trigger !== undefined,
      );
      const payload: OutboundPayload = {
        items: [],
        media: rawMedia,
        ...(mentions.length === 0 ? {} : { mentions }),
        ...quoteFields,
        at: ts,
        key: `${api.conversationId}:${api.callId}`,
      };
      try {
        await enqueueOutbound(api, payload, context);
      } catch (error) {
        releaseRoundQuoteClaim(convKey, round, claimedTarget);
        throw error;
      }
      noteSayEnqueued(deps, round, "[图片]");
      recordRoundQuoteSent(convKey, round, claimedTarget);
      const memesDir = resolve(limits.mediaRoot, "memes");
      const fullMedia = resolve(target.root, rawMedia);
      let memeCaption: string | undefined;
      if (target.root === resolve(limits.mediaRoot) && fullMedia.startsWith(memesDir + sep)) {
        const relFile = relative(memesDir, fullMedia);
        if (relFile && !relFile.startsWith("..")) {
          recordMemeSent(convKey, relFile, ts);
          try {
            memeCaption = loadMemeIndex(limits.mediaRoot).find((e) => e.file === relFile)?.caption;
          } catch {
            // 索引读取失败仅省略 caption
          }
        }
      }
      try {
        const fp = await computeImageFingerprint(target.real);
        if (fp) {
          recordSentImage(convKey, {
            file: rawMedia,
            ...(memeCaption ? { caption: memeCaption } : {}),
            fingerprint: fp,
            at: ts,
            source: "media",
          });
        }
      } catch {
        // 指纹记录 fail-open，绝不阻断发送回执
      }
      // 消尾跳：出口成功即收束本轮；失败一律 throw（不 terminate）。
      return {
        output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }],
        control: { terminate: true },
      };
    },
  });
}
