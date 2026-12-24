/**
 * say_words 工具包 —— 文字出口。
 *
 * 一次调用 = 一条消息（text 单条字符串）。mentions 校验、出口校验、每轮开口计数与
 * 入队全部走 say-shared.ts 的共享实现，这里只做参数面的窄适配。
 * 视频分享（2026-11-05 定稿）：分享视频就是「一句推荐语 + 一个链接」，没有专用字段。
 * 唯一的机械约束是链接白名单——文本里的每个 URL 都必须是本轮工具结果里真的出现过的
 * 那一条（src/egress/seen-links.ts，宿主在工具包装层机械登记），**或者**是本轮 video
 * 实际看过的那条视频的链接（按 BV 认，见 src/external/video-links.ts）；所以模型编不出
 * URL，也不能把群友贴的链接原样播出去。文本里出现 B 站 BV 链接时顺手记进会话私有池
 * （fish.video_pool，bili_search 用它过滤重复推荐），与 outbound/outbox 同一次提交。
 * 什么时候该看、该不该分享由 prompt 的 `[本轮要求]` 约束，工具不区分钟类型。
 * 旧外部弹药分享（ammoId，外部计划 E5）内核源码保留但模型 Schema 已不再暴露：
 * 分享门接线（wireAmmoShareHost）已随弹药管线停用摘除，这条链恒 fail closed。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { isReplayModeAllowed, replayNow } from "../../app/replay-hooks.ts";
import { isGroupChatKey } from "../../channel/address.ts";
import { FREE_SPEAK_MAX_SEGMENTS, validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recordSent } from "../../egress/ledger.ts";
import { extractLinks, seenLinksOf } from "../../egress/seen-links.ts";
import { ExternalAmmoDoc, ammoVideoUrlOf, applyAmmoClaim } from "../../external/ammo-store.ts";
import { bvidOfUrl } from "../../external/video-links.ts";
import { viewedVideoOf } from "../../external/video-browse.ts";
import { VideoPoolDoc, applyVideoPoolAdd, videoPoolKeyOf, viewedVideoTitleOf } from "../../external/video-pool.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { OutboxDoc } from "../../store.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { ammoCurfewAt, ammoShareGateOf, assertMentions, chargeSayRound, enqueueOutbound, isFreeSpeakRound, isQuoteForced, noteSayEnqueued, normalizeTextInput, OutboundEntry, peekSayRound, prefixAmmoLink, recordRoundQuoteSent, registerAmmoShare, releaseRoundQuoteClaim, resolveDedupedRoundQuote, resolveQuoteArg, resolveSayContext, stripOutboundLinks, throwIfSayCancelled, throwSayRejection, type OutboundPayload } from "../say-shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 对应（messages 为主参数；text 与 quote 仅作运行时旧形态兼容）；
 *  运行时 Schema 只有 manifest 这一份。 */
export interface SayWordsArgs {
  messages?: string[];
  text?: string | string[];
  quoteMsgId?: string;
  /** 旧参数：schema 不再暴露；模型仍输出 quote:true 时按「引用本轮锚点」容忍，不报错。 */
  quote?: boolean;
  /**
   * 旧外部弹药编号（外部计划 E5，已停用）：Schema 不再暴露，内核源码兼容保留——
   * 分享门接线已摘除，这条链恒 fail closed（ammo_gate_closed）。
   */
  ammoId?: string;
  mentions?: string[];
}

/** 群聊换行自动拆气泡的上限（行数与总码点）及列表前缀识别（防误拆正经分点答复）。 */
const GROUP_BUBBLE_MAX_LINES = 3;
const GROUP_BUBBLE_MAX_CODEPOINTS = 120;
const LIST_PREFIX_RE = /^(?:[-*•·]|\d+[.)、])\s*/;

/**
 * 仅在群聊中将 2–3 行、总字数 <= 120 码点且不含列表前缀的文本拆成多条独立短气泡；
 * 私聊、单行、超 3 行、超 120 码点或含列表项一律原样单条发送。
 */
export function splitGroupBubbleLines(text: string, isGroup: boolean): string[] {
  if (!isGroup) return [text];
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length < 2 || lines.length > GROUP_BUBBLE_MAX_LINES) return [text];
  if ([...text].length > GROUP_BUBBLE_MAX_CODEPOINTS) return [text];
  if (lines.some((line) => LIST_PREFIX_RE.test(line))) return [text];
  return lines;
}

/**
 * 解析 say_words 输入气泡：优先取 `messages` 数组（群聊最多保留前 3 条）；
 * 兼容旧 `text`（数组同规，单字符串保留群聊换行自动拆气泡兜底）。
 */
export function resolveSayWordsBubbles(args: Pick<SayWordsArgs, "messages" | "text">, isGroup: boolean): string[] {
  const fromArray = (raw: readonly unknown[]): string[] => {
    const cleaned = raw.map((item) => normalizeTextInput(item)).filter((item) => item.length > 0);
    return isGroup ? cleaned.slice(0, GROUP_BUBBLE_MAX_LINES) : cleaned;
  };
  if (Array.isArray(args.messages)) return fromArray(args.messages);
  if (Array.isArray(args.text)) return fromArray(args.text);
  const single = normalizeTextInput(args.text);
  if (!single) return [];
  return splitGroupBubbleLines(single, isGroup);
}

/** 依赖不齐（缺出口限额）时返回 undefined，由注册方跳过。 */
export function createSayWordsTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  const limits = deps.limits;
  if (!limits) return undefined;
  const now = deps.now ?? Date.now;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"], // 脚本 / 嵌套调用不能绕过校验
    parameters: manifestParameters<SayWordsArgs>(manifest),
    execute: async (args, api, context) => {
      const convKey = String(api.conversationId);
      const { round, roundIds, trigger } = await resolveSayContext(api, deps, context);
      const chatKey = deps.chatKeyOf?.(convKey);
      const isGroup = chatKey !== undefined && isGroupChatKey(chatKey);

      const bubbles = resolveSayWordsBubbles(args, isGroup);
      if (bubbles.length === 0) throw new Error(deps.prompts.messages["empty"] ?? "empty");
      const text = bubbles.join("\n");

      // 引用参数（决策 6）：quoteMsgId 属本轮 quoteIds 窗口才有效，无效在开口计数前拒绝
      // 不占额度；旧 quote:true 运行时容忍（引用本轮锚点），机械必答引用链（quoteForce）
      // 不受模型参数影响
      const quoteArg = resolveQuoteArg(deps, trigger, args.quoteMsgId, args.quote);

      // 主动 @：去重后整段机械校验（say-shared 唯一实现），任何一环缺失都 fail closed
      const mentions = [...new Set((args.mentions ?? []).map((qq) => qq.trim()))];
      await assertMentions(deps, api, trigger, mentions);

      const ts = now();
      const ledger = ledgerOf(api.conversationId);
      // 群聊没被 @ 自由接话：每条气泡最多 FREE_SPEAK_MAX_SEGMENTS 段，超出以 tool 错误回模型压短重写；
      // 这一步在 chargeSayRound 之前，被拒的尝试不占开口额度。被 @ / 私聊 / 无 trigger 的轮不钉上限
      const maxSegments = isFreeSpeakRound(trigger, chatKey) ? FREE_SPEAK_MAX_SEGMENTS : undefined;
      for (const bubble of bubbles) {
        const rejection = validateOutbound(
          { messages: [bubble] },
          { limits, now: ts, recent: ledger.recent, secrets: ledger.secrets, ...(maxSegments !== undefined ? { maxSegments } : {}) },
        );
        if (rejection) throwSayRejection(deps.prompts.messages, rejection);
      }

      const ammoId = String(args.ammoId ?? "").trim();
      let outboundText = text;
      const payloadBase = {
        ...(mentions.length === 0 ? {} : { mentions }),
        at: ts,
        key: `${api.conversationId}:${api.callId}`,
      };
      // 旧弹药链恒 fail closed，沿用未去重的引用字段；常规路径的引用字段在开口计数后经同轮去重生成
      const ammoQuoteFields = {
        quote: quoteArg.quote,
        ...(quoteArg.quoteId !== undefined ? { quoteId: quoteArg.quoteId } : {}),
        ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
      };

      // 链接白名单（2026-11-05）：文本里出现的每个 http(s) 链接都必须是**本轮工具结果
      // 里真的出现过**的那一条（video 卡片、bili_video 卡片、search 摘要、新闻成品…由
      // 宿主在工具包装层机械登记）。这样「分享一个视频」就只是「推荐语 + 链接」两个普通
      // 东西，不再需要 videoBvid 这种专用字段；同时模型编不出 URL，也无法把群友贴的链接
      // 原样播出去——想转发别人的链接，得先用工具打开一遍拿回 canonical 链接。
      const links = extractLinks(text);
      const sharedBvids: string[] = [];
      if (links.length > 0) {
        // pi-durable 合并提交时 LiveDoc.run.inputs 可能包含多个 submissionId；按全部 roundIds 并集查 seen-links
        const allowed = new Set<string>();
        const lookupIds = roundIds && roundIds.length > 0 ? roundIds : round !== undefined ? [round] : [];
        for (const id of lookupIds) {
          for (const seenUrl of seenLinksOf(id)) allowed.add(seenUrl);
        }
        const viewed = viewedVideoOf(round);
        const denied = links.filter((url) => {
          if (allowed.has(url)) return false;
          // 本轮实际看过的视频：链接写法（query / 尾斜杠 / m.bilibili.com）可能和工具结果
          // 的 canonical 形不完全一致，按 BV 认——「看过的视频就能分享」是 video 的承诺，
          // 不能被字符串比对漏掉（2026-11-05 主人反馈：看了却发不出来）。
          const bvid = bvidOfUrl(url);
          return bvid === undefined || !viewed.has(bvid);
        });
        if (denied.length > 0) {
          throw new Error(renderTemplate(
            deps.prompts.messages["say_link_not_allowed"] ?? "say_link_not_allowed",
            { url: denied[0]! },
          ));
        }
      }
      // 已分享的视频记进去重表（bili_search 用它过滤重复推荐）：纯机械——本条消息里出现的
      // BV 号就记一笔，**不要求带链接**。2026-11-05 修：此前只认 URL，模型退化成「只发
      // BV 号」（见 findProvenanceLeak 的链接豁免）时就不进表，于是同一条视频会被发第二遍。
      for (const bvid of text.match(/BV[0-9A-Za-z]{10}/g) ?? []) {
        if (!sharedBvids.includes(bvid)) sharedBvids.push(bvid);
      }

      // 旧外部弹药分享（E5，已停用兼容保留）：Schema 不再暴露 ammoId，分享门接线已摘除，
      // 这条链恒 fail closed（ammo_gate_closed）；全链在出口校验之后、开口计数之前——任何失败路径都不占额度。
      // 额度 peek 先行：claim 成功后 chargeSayRound 才不会再抛 say_once（避免条目卡在 claimed）
      if (ammoId.length > 0) {
        peekSayRound(String(api.conversationId), round, deps.prompts.messages["say_once"] ?? "already said this round");
        // 门与宵禁：fail closed——chatKey 拿不到 / 非 open 窗 / 门未开 / 深夜，一律拒不 claim
        const gate = chatKey === undefined ? undefined : ammoShareGateOf(chatKey);
        if (gate === undefined || !gate.open) {
          throw new Error(deps.prompts.messages["ammo_gate_closed"] ?? "ammo_gate_closed");
        }
        if (ammoCurfewAt(ts)) throw new Error(deps.prompts.messages["ammo_curfew"] ?? "ammo_curfew");
        // claim 与入队同一事务（工具调用内多次 commit 不可靠，且 claim+outbox 原子性更优：
        // 任一环失败整体回滚，不会出现条目已 claimed 而消息没入队的裂缝）：
        // 惰性 TTL sweep + 本窗未消费 + available → URL 宿主从 doc 渲染前缀 →
        // appendEntry + outbox push；所需字段在事务内拷成纯值——事务返回后 result.item
        // 是已分离的 doc proxy，不能再读（amro_submit 同款教训：只读 status）
        let claimed: { id: string; bvid: string } | undefined;
        // 取消围栏（与 enqueueOutbound 同款）：超时/宿主取消后不得晚提交 claim 与 outbox
        throwIfSayCancelled(context);
        const outcome = await api.commit(async (tx) => {
          throwIfSayCancelled(context);
          const doc = await tx.doc(ExternalAmmoDoc);
          const result = applyAmmoClaim(doc, ammoId, gate.windowId, ts);
          if (result.status !== "ok") return result;
          claimed = { id: result.item.id, bvid: result.item.bvid };
          const finalText = prefixAmmoLink(ammoVideoUrlOf(result.item), stripOutboundLinks(text));
          const payload: OutboundPayload = { items: [finalText], ...payloadBase, ...ammoQuoteFields };
          await tx.appendEntry(OutboundEntry, api.conversationId, { data: payload });
          const box = await tx.doc(OutboxDoc, api.conversationId);
          box.queue.push({ ...payload, status: "queued", attempts: 0 });
          return result;
        }, context);
        throwIfSayCancelled(context);
        if (outcome.status === "missing") {
          throw new Error(renderTemplate(deps.prompts.messages["ammo_missing"] ?? "", { id: ammoId }));
        }
        if (outcome.status === "not_available") {
          throw new Error(deps.prompts.messages["ammo_not_available"] ?? "ammo_not_available");
        }
        if (outcome.status === "window_used") {
          throw new Error(deps.prompts.messages["ammo_window_used"] ?? "ammo_window_used");
        }
        outboundText = prefixAmmoLink(ammoVideoUrlOf(claimed!), stripOutboundLinks(text));
        registerAmmoShare(payloadBase.key, { id: claimed!.id, windowId: gate.windowId });
        console.log(`[鱼缸] 弹药分享 claim ${claimed!.bvid} 窗 ${gate.windowId}`);
      }

      // 每轮硬上限（四个 say_* 共享）：校验通过才计数，被拒的尝试不消耗额度
      chargeSayRound(String(api.conversationId), round, deps.prompts.messages["say_once"] ?? "already said this round");

      // 同轮同目标引用去重：这里只读判定，首引名额等真正入队成功后再记（recordRoundQuoteSent）
      const { claimedTarget, ...quoteFields } = resolveDedupedRoundQuote(
        String(api.conversationId),
        round,
        quoteArg,
        isQuoteForced(trigger),
        trigger !== undefined,
      );

      if (ammoId.length === 0) {
        const payloads: OutboundPayload[] = bubbles.map((bubble, idx) =>
          idx === 0
            ? { items: [bubble], ...payloadBase, ...quoteFields }
            : { items: [bubble], at: ts, key: `${api.conversationId}:${api.callId}:${idx}`, quote: false },
        );
        try {
          if (sharedBvids.length === 0 && payloads.length === 1) {
            // 普通单条路径走共享入队（ammo 路径已在上方事务里入队）
            await enqueueOutbound(api, payloads[0]!, context);
          } else {
            // 多气泡拆条或分享过视频：全部入队（及视频池记账）同一次事务提交，任一环失败整体回滚
            throwIfSayCancelled(context);
            await api.commit(async (tx) => {
              throwIfSayCancelled(context);
              if (sharedBvids.length > 0) {
                // 去重表按 chatKey 绑定（同群换人格也共享历史）
                const pool = await tx.doc(VideoPoolDoc, videoPoolKeyOf(deps.chatKeyOf?.(String(api.conversationId)), api.conversationId));
                for (const bvid of sharedBvids) {
                  applyVideoPoolAdd(
                    pool,
                    {
                      bvid,
                      title: viewedVideoTitleOf(round, bvid),
                      note: stripOutboundLinks(text),
                      topic: "自选",
                    },
                    ts,
                  );
                }
              }
              const box = await tx.doc(OutboxDoc, api.conversationId);
              for (const payload of payloads) {
                await tx.appendEntry(OutboundEntry, api.conversationId, { data: payload });
                box.queue.push({ ...payload, status: "queued", attempts: 0 });
              }
            }, context);
            throwIfSayCancelled(context);
          }
        } catch (error) {
          releaseRoundQuoteClaim(String(api.conversationId), round, claimedTarget);
          throw error;
        }
      }

      // 真正入队成功：按实际发出的每条气泡分别交给宿主摘要与账本（共用同一时间戳以便同拍拆条聚合）。
      // 子代理异步回执（subagent_result / dispatch_research）与 worker 汇报不属于日常聊天，不写入风格账本，
      // 避免长篇科普把短句 / 极短 / 表情冷场计数顶爆；回放模式对齐 replayNow() 以与 roundNow 一致。
      const sentBubbles = ammoId.length === 0 ? bubbles : [outboundText];
      for (const bubble of sentBubbles) noteSayEnqueued(deps, round, bubble);
      recordRoundQuoteSent(convKey, round, ammoId.length === 0 ? claimedTarget : undefined);
      if (trigger?.kind !== "subagent_result" && trigger?.kind !== "worker") {
        const ledgerAt = isReplayModeAllowed() ? replayNow() : ts;
        recordSent(api.conversationId, sentBubbles, ledgerAt);
      }
      return { output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }] };
    },
  });
}
