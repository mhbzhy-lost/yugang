/**
 * say_media 工具包 —— 图片出口。
 *
 * media 是相对 mediaRoot 的图片路径；meme-inbox/ 禁直发（先 look + meme_add 进库），
 * 每轮开口计数在共享实现里。当前会话沙盒（bash 生成的图）里的文件可直接传沙盒内相对路径
 * （可带 `sandbox:` 前缀）：宿主按原始字节拉回落盘 sandbox/<ts>-<hex>-<name> 再走同一套出口校验，
 * 模型零感知；校验或入队失败时该临时文件绝不残留。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { existsSync, rmSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recordMemeSent } from "../../egress/ledger.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { exportSandboxFileToMedia, mainSandboxScopeOf, resolveSandboxClient, splitSandboxRef } from "../sandbox-shared.ts";
import {
  assertMentions,
  chargeSayRound,
  enqueueOutbound,
  inBrowserMedia,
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

      // 可选 `sandbox:` 前缀 = 显式指向当前会话沙盒里的文件；先剥前缀再做禁区硬拦截，
      // 防止 `sandbox:browser/…` / `sandbox:meme-inbox/…` 这类变体绕过原错误码或经沙盒洗白
      const { ref: media, explicit: explicitSandbox } = splitSandboxRef(args.media);
      // 本地待收目录（meme-inbox/）不是出口的图源：它里面的图必须先 look + meme_add 进库，
      // 否则「主人把图放进目录」就成了一条绕过审核的直达出口
      if (inMemeInbox(limits.mediaRoot, media)) {
        throw new Error(deps.prompts.messages["say_media_inbox"] ?? "say_media_inbox");
      }
      // 隔离浏览器媒体目录（browser/）无条件禁止直发：浏览器抓包与截图只落会话沙盒供读取，
      // 不再产出可外发的媒体文件；存量 browser/ 残留（未脱敏登录页截图）没有放行开关
      // （inMemeInbox 已在上方优先校验）
      if (inBrowserMedia(limits.mediaRoot, media)) {
        throw new Error(deps.prompts.messages["say_media_browser"] ?? "say_media_browser");
      }
      const ledger = ledgerOf(api.conversationId);

      // 引用参数（决策 6）：quoteMsgId 属本轮 quoteIds 窗口才有效，无效在开口计数前拒绝
      // 不占额度；旧 quote:true 运行时容忍（引用本轮锚点），机械必答引用链（quoteForce）
      // 不受模型参数影响
      const quoteArg = resolveQuoteArg(deps, trigger, args.quoteMsgId, args.quote);

      const mentions = [...new Set((args.mentions ?? []).map((qq) => qq.trim()))];
      await assertMentions(deps, api, trigger, mentions);

      // 沙盒兜底：本地不存在（或显式 `sandbox:`）→ 从当前会话沙盒按原始字节拉回落盘 sandbox/<ts>-<hex>-<name>。
      // 拉回的文件与普通媒体走完全相同的 validateOutbound（围栏 / 大小 / 魔数），不是第二条出口。
      let exportedRel: string | undefined;
      let effectiveMedia = media;
      const client = resolveSandboxClient(deps);
      if (client && (explicitSandbox || !existsSync(resolve(limits.mediaRoot, media)))) {
        // 先按本地路径过一遍围栏：除「文件不存在」外的拒绝（越界 / 后缀不在白名单）无需惊动沙盒
        const pre = validateOutbound({ messages: [], media }, { limits, now: now(), recent: ledger.recent, secrets: ledger.secrets });
        if (pre && pre.code !== "media_missing") throwSayRejection(deps.prompts.messages, pre);
        exportedRel = (await exportSandboxFileToMedia({
          client,
          scopeKey: mainSandboxScopeOf(api.conversationId),
          sandboxPath: media,
          mediaRoot: limits.mediaRoot,
          ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
        }))?.relMediaPath;
        if (exportedRel) effectiveMedia = exportedRel;
      }

      let enqueued = false;
      try {
        const ts = now();
        const rejection = validateOutbound(
          { messages: [], media: effectiveMedia },
          { limits, now: ts, recent: ledger.recent, secrets: ledger.secrets },
        );
        if (rejection) throwSayRejection(deps.prompts.messages, rejection);

        chargeSayRound(String(api.conversationId), round, deps.prompts.messages["say_once"] ?? "already said this round");

        // 同轮同目标引用去重：这里只读判定，首引名额等真正入队成功后再记（recordRoundQuoteSent）
        const { claimedTarget, ...quoteFields } = resolveDedupedRoundQuote(
          String(api.conversationId),
          round,
          quoteArg,
          isQuoteForced(trigger),
          trigger !== undefined,
        );
        const payload: OutboundPayload = {
          items: [],
          media: effectiveMedia,
          ...(mentions.length === 0 ? {} : { mentions }),
          ...quoteFields,
          at: ts,
          key: `${api.conversationId}:${api.callId}`,
        };
        try {
          await enqueueOutbound(api, payload, context);
        } catch (error) {
          releaseRoundQuoteClaim(String(api.conversationId), round, claimedTarget);
          throw error;
        }
        enqueued = true;
        // 真正入队成功：出站摘要交给宿主
        noteSayEnqueued(deps, round, "[图片]");
        recordRoundQuoteSent(String(api.conversationId), round, claimedTarget);
        // meme → say_media 闭环记账：发的是表情包库里的图时记入近期发送队列，供后续选图避重（不改 say_media 无冷却语义）
        const memesDir = resolve(limits.mediaRoot, "memes");
        const fullMedia = resolve(limits.mediaRoot, effectiveMedia);
        if (fullMedia.startsWith(memesDir + sep)) {
          const relFile = relative(memesDir, fullMedia);
          if (relFile && !relFile.startsWith("..")) {
            recordMemeSent(String(api.conversationId), relFile, ts);
          }
        }
        return { output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }] };
      } catch (error) {
        // 沙盒导出的临时文件：没有成功入队就绝不残留（伪造魔数 / 超限 / 轮闸 / 取消等一律清理后原样重抛）
        if (exportedRel && !enqueued) rmSync(resolve(limits.mediaRoot, exportedRel), { force: true });
        throw error;
      }
    },
  });
}
