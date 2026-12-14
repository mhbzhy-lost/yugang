/**
 * say_media 工具包 —— 图片出口。
 *
 * media 是相对 mediaRoot 的图片路径；meme-inbox/ 禁直发（先 look + meme_add 进库），
 * 每轮开口计数在共享实现里。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { relative, resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recordMemeSent } from "../../egress/ledger.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import {
  assertMentions,
  chargeSayRound,
  enqueueOutbound,
  inBrowserMedia,
  inMemeInbox,
  isQuoteForced,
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

      const media = args.media;
      // 本地待收目录（meme-inbox/）不是出口的图源：它里面的图必须先 look + meme_add 进库，
      // 否则「主人把图放进目录」就成了一条绕过审核的直达出口
      if (inMemeInbox(limits.mediaRoot, media)) {
        throw new Error(deps.prompts.messages["say_media_inbox"] ?? "say_media_inbox");
      }
      // 隔离浏览器侧车截屏目录（browser/）默认禁止直接发到群里，防止未脱敏登录页外泄；
      // 仅当当前会话显式开启 browserScreenshotSend 热开关时放行（inMemeInbox 已在上方优先校验）
      if (inBrowserMedia(limits.mediaRoot, media)) {
        const convKey = String(api.conversationId);
        const chatKey = deps.sessionScopeOf?.(convKey)?.chatKey ?? deps.chatKeyOf?.(convKey);
        if (deps.browserScreenshotSendAllowed?.(chatKey) !== true) {
          throw new Error(deps.prompts.messages["say_media_browser"] ?? "say_media_browser");
        }
      }
      const ledger = ledgerOf(api.conversationId);

      // 引用参数（决策 6）：quoteMsgId 属本轮 quoteIds 窗口才有效，无效在开口计数前拒绝
      // 不占额度；旧 quote:true 运行时容忍（引用本轮锚点），机械必答引用链（quoteForce）
      // 不受模型参数影响
      const quoteArg = resolveQuoteArg(deps, trigger, args.quoteMsgId, args.quote);

      const mentions = [...new Set((args.mentions ?? []).map((qq) => qq.trim()))];
      await assertMentions(deps, api, trigger, mentions);

      const ts = now();
      const rejection = validateOutbound(
        { messages: [], media },
        { limits, now: ts, recent: ledger.recent, secrets: ledger.secrets },
      );
      if (rejection) throwSayRejection(deps.prompts.messages, rejection);

      chargeSayRound(String(api.conversationId), round, deps.prompts.messages["say_once"] ?? "already said this round");

      const payload: OutboundPayload = {
        items: [],
        media,
        ...(mentions.length === 0 ? {} : { mentions }),
        quote: quoteArg.quote,
        ...(quoteArg.quoteId !== undefined ? { quoteId: quoteArg.quoteId } : {}),
        ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
        at: ts,
        key: `${api.conversationId}:${api.callId}`,
      };
      await enqueueOutbound(api, payload, context);
      // meme → say_media 闭环记账：发的是表情包库里的图时记入近期发送队列，供后续选图避重（不改 say_media 无冷却语义）
      const memesDir = resolve(limits.mediaRoot, "memes");
      const fullMedia = resolve(limits.mediaRoot, media);
      if (fullMedia.startsWith(memesDir + sep)) {
        const relFile = relative(memesDir, fullMedia);
        if (relFile && !relFile.startsWith("..")) {
          recordMemeSent(String(api.conversationId), relFile, ts);
        }
      }
      return { output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }] };
    },
  });
}
