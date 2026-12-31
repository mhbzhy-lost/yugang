/**
 * say_words 工具包 —— 文字出口。
 *
 * 按话题分组的 replies 数组（1–3 项），每项包含 messages（1–3 条短气泡）、可选 quoteMsgId 与 mentions；
 * 运行时仍兼容旧扁平 messages / text / quote 参数。
 * 群聊 replies.length >= 2 时强校验每项显式携带互不相同的合法 quoteMsgId，全部校验通过后才扣开口额度并单次原子入队。
 * 账本按 reply 项写独立的 replyGroup，便于出账本统计区分「同话题拆条（burst）」与「跨话题各发 1 条」。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { isReplayModeAllowed, replayNow } from "../../app/replay-hooks.ts";
import { isGroupChatKey } from "../../channel/address.ts";
import { FREE_SPEAK_MAX_CHARS, FREE_SPEAK_MAX_SEGMENTS, findFreeSpeakTooLongBubbles, validateOutbound } from "../../egress/policy.ts";
import { ledgerOf, recordSent } from "../../egress/ledger.ts";
import { extractLinks, seenLinksOf } from "../../egress/seen-links.ts";
import { bvidOfUrl } from "../../external/video-links.ts";
import { viewedVideoOf } from "../../external/video-browse.ts";
import { VideoPoolDoc, applyVideoPoolAdd, videoPoolKeyOf, viewedVideoTitleOf } from "../../external/video-pool.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { OutboxDoc } from "../../store.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { assertMentions, chargeSayRound, enqueueOutbound, isFreeSpeakRound, isQuoteForced, noteSayEnqueued, normalizeTextInput, OutboundEntry, recordRoundQuoteSent, releaseRoundQuoteClaim, resolveDedupedRoundQuote, resolveQuoteArg, resolveSayContext, stripOutboundLinks, throwIfSayCancelled, throwSayRejection, type OutboundPayload } from "../say-shared.ts";

export interface SayWordsReplyInput {
  messages?: string[];
  text?: string | string[];
  quoteMsgId?: string;
  /** 旧参数：schema 不再暴露；模型仍输出 quote:true 时按「引用本轮锚点」容忍，不报错。 */
  quote?: boolean;
  mentions?: string[];
}

export interface ResolvedSayWordsReply {
  bubbles: string[];
  quoteMsgId?: string;
  quote?: boolean;
  mentions: string[];
}

/** args 静态类型：与 TOOL.md 的参数 Schema 对应（replies 为主参数；扁平 messages / text / quote 仅作运行时旧形态兼容）；
 *  运行时 Schema 只有 manifest 这一份。 */
export interface SayWordsArgs {
  replies?: SayWordsReplyInput[];
  messages?: string[];
  text?: string | string[];
  quoteMsgId?: string;
  /** 旧参数：schema 不再暴露；模型仍输出 quote:true 时按「引用本轮锚点」容忍，不报错。 */
  quote?: boolean;
  mentions?: string[];
}

/** 群聊拆气泡与回复组上限（行数/条数/项数与总码点）及列表前缀识别（防误拆正经分点答复）。 */
const GROUP_BUBBLE_MAX_LINES = 3;
const GROUP_REPLIES_MAX_ITEMS = 3;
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
 * 去除单条气泡末尾的单个中文句号（防 AI 书面感）：
 * 仅剥离末尾单个 `。`（不剥 `。。`/`。。。`、句中句号、`……`/`？`/`！`/`～`/英文 `.`，且单独一个 `。` 不清空）。
 */
export function stripTrailingPeriod(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith("。") || trimmed.endsWith("。。")) return text;
  const stripped = trimmed.slice(0, -1).trimEnd();
  return stripped.length > 0 ? stripped : text;
}

/**
 * 解析 say_words 输入气泡：优先取 `messages` 数组（群聊最多保留前 3 条）；
 * 兼容旧 `text`（数组同规，单字符串保留群聊换行自动拆气泡兜底）；出站统一去末尾单个中文句号。
 */
export function resolveSayWordsBubbles(args: Pick<SayWordsArgs, "messages" | "text">, isGroup: boolean): string[] {
  const fromArray = (raw: readonly unknown[]): string[] => {
    const cleaned = raw.map((item) => normalizeTextInput(item)).filter((item) => item.length > 0);
    return (isGroup ? cleaned.slice(0, GROUP_BUBBLE_MAX_LINES) : cleaned).map(stripTrailingPeriod);
  };
  if (Array.isArray(args.messages)) return fromArray(args.messages);
  if (Array.isArray(args.text)) return fromArray(args.text);
  const single = normalizeTextInput(args.text);
  if (!single) return [];
  return splitGroupBubbleLines(single, isGroup).map(stripTrailingPeriod);
}

const SHORT_OPENER_MAX = 5;
const SINGLE_CHAR_OPENER_MAX = 2;
const URL_PREFIX_RE = /^https?:\/\//i;
/** 分隔标点单元：省略号 / 破折号 / 连续终止标点；其余单字符标点（含全角）按 Unicode 标点 / 符号类判定。 */
const PUNCT_UNIT_RE = /^(?:……|\.\.\.|…+|—+|[！？?!]+)/u;
const SINGLE_PUNCT_RE = /^[\p{P}\p{S}]$/u;
/** 单字起手常驻拆分的严格分隔符：仅认逗号/感叹/疑问/波浪/省略/破折，排除句号列举（一。二。三）、顿号枚举（猫、狗）与冒号（我：）。 */
const SINGLE_CHAR_SEP_RE = /^(?:[,，?？!！~～]+|……|\.\.\.|…+|—+)$/u;
const SINGLE_LETTER_RE = /^[\p{L}]$/u;
/** 夹在字母数字间的 . : - 不算分隔符（3.14 / 12:30 / GPT-5）。 */
const INFIX_PUNCT_RE = /^[.:：\-‐‑–]$/u;
const ALNUM_RE = /^[\p{L}\p{N}]$/u;
/** 未闭合的左引号 / 左括号：拆开会让成对符号散在两条气泡里。 */
const UNCLOSED_PAIR_RE = /[「『（(《“‘【\[]/u;
const STRIP_PUNCT_RE = /^[，,。.]$/u;
const codepoints = (text: string) => [...text].length;

/**
 * 极短词起手机械拆气泡：把单条气泡按首个分隔标点拆成「1..(maxHead-1) 字极短 opener + 其余」两条；
 * 逗号 / 句号直接去除，其他标点（？ ！ ～ …… —— 等）保留在 opener 末尾。
 * `maxHead <= 2`（单字必拆模式）额外要求首段为单个字母/汉字且标点为句间/感叹分隔符（排除 `1.`、`猫、狗`、`我：`）。
 * 整条不足 5 码点、首段为空或 >= maxHead 字、无后段、开头是 URL、首段含未闭合左引号 / 左括号时不拆。
 */
export function splitShortOpenerBubble(text: string, maxHead = SHORT_OPENER_MAX): [string, string] | undefined {
  if (URL_PREFIX_RE.test(text.trim())) return undefined;
  if (codepoints(text.trim()) < SHORT_OPENER_MAX) return undefined;
  const chars = [...text];
  let punctStart = -1;
  let punctEnd = -1;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (INFIX_PUNCT_RE.test(ch) && ALNUM_RE.test(chars[i - 1] ?? "") && ALNUM_RE.test(chars[i + 1] ?? "")) continue;
    const unit = PUNCT_UNIT_RE.exec(chars.slice(i).join(""))?.[0] ?? (SINGLE_PUNCT_RE.test(ch) ? ch : undefined);
    if (unit === undefined || unit === "") continue;
    punctStart = i;
    punctEnd = i + unit.length;
    break;
  }
  if (punctStart < 0) return undefined;
  const head = chars.slice(0, punctStart).join("").trim();
  const punct = chars.slice(punctStart, punctEnd).join("");
  const rest = chars.slice(punctEnd).join("").trim();
  if (!head || !rest || codepoints(head) >= maxHead) return undefined;
  if (UNCLOSED_PAIR_RE.test(head)) return undefined;
  if (maxHead <= SINGLE_CHAR_OPENER_MAX && (!SINGLE_LETTER_RE.test(head) || !SINGLE_CHAR_SEP_RE.test(punct))) return undefined;
  return [STRIP_PUNCT_RE.test(punct) ? head : head + punct, rest];
}

/**
 * 解析 say_words 按话题分组的 replies：优先取 `args.replies`（过滤空气泡项，群聊封顶 3 项、每项封顶 3 条）；
 * 否则兼容旧扁平 `{ messages / text, quoteMsgId, quote, mentions }` 包装成 1 项。
 */
export function resolveSayWordsReplies(args: SayWordsArgs, isGroup: boolean): ResolvedSayWordsReply[] {
  const normalizeMentions = (raw: readonly string[] | undefined): string[] =>
    [...new Set((raw ?? []).map((qq) => qq.trim()))];

  if (Array.isArray(args.replies)) {
    const resolved: ResolvedSayWordsReply[] = [];
    for (const item of args.replies) {
      if (!item || typeof item !== "object") continue;
      const bubbles = resolveSayWordsBubbles(item, isGroup);
      if (bubbles.length === 0) continue;
      resolved.push({
        bubbles,
        quoteMsgId: item.quoteMsgId,
        quote: item.quote,
        mentions: normalizeMentions(item.mentions),
      });
    }
    return isGroup ? resolved.slice(0, GROUP_REPLIES_MAX_ITEMS) : resolved;
  }

  const bubbles = resolveSayWordsBubbles(args, isGroup);
  if (bubbles.length === 0) return [];
  return [
    {
      bubbles,
      quoteMsgId: args.quoteMsgId,
      quote: args.quote,
      mentions: normalizeMentions(args.mentions),
    },
  ];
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

      if (Array.isArray(args.replies)) {
        const sliced = isGroup ? args.replies.slice(0, GROUP_REPLIES_MAX_ITEMS) : args.replies;
        for (const item of sliced) {
          if (!item || typeof item !== "object" || resolveSayWordsBubbles(item, isGroup).length === 0) {
            throw new Error(deps.prompts.messages["empty"] ?? "empty");
          }
        }
      }
      const replies = resolveSayWordsReplies(args, isGroup);
      if (replies.length === 0) throw new Error(deps.prompts.messages["empty"] ?? "empty");
      const allBubbles = replies.flatMap((reply) => reply.bubbles);
      const fullText = allBubbles.join("\n");

      // 引用参数（决策 6）：quoteMsgId 属本轮 quoteIds 窗口才有效，无效在开口计数前拒绝
      // 不占额度；旧 quote:true 运行时容忍（引用本轮锚点），机械必答引用链（quoteForce）
      // 不受模型参数影响
      const quoteArgs = replies.map((reply) => resolveQuoteArg(deps, trigger, reply.quoteMsgId, reply.quote));

      // 群聊多项 replies 硬门禁：每项必须显式传非空 quoteMsgId 且互不相同（防无引用混发多个无关话题）
      if (isGroup && replies.length >= 2) {
        const seenQuoteIds = new Set<string>();
        for (let i = 0; i < replies.length; i++) {
          const reply = replies[i]!;
          const quoteArg = quoteArgs[i]!;
          if (!reply.quoteMsgId?.trim() || !quoteArg.quote || quoteArg.quoteId === undefined) {
            throw new Error(deps.prompts.messages["say_multi_reply_quote_required"] ?? "say_multi_reply_quote_required");
          }
          const qid = String(quoteArg.quoteId);
          if (seenQuoteIds.has(qid)) {
            throw new Error(renderTemplate(
              deps.prompts.messages["say_multi_reply_quote_duplicate"] ?? "say_multi_reply_quote_duplicate",
              { id: qid },
            ));
          }
          seenQuoteIds.add(qid);
        }
      }

      // 主动 @：逐项去重后整段机械校验（say-shared 唯一实现），任何一环缺失都 fail closed
      for (const reply of replies) {
        await assertMentions(deps, api, trigger, reply.mentions);
      }

      const ts = now();
      // 弱模型机械拐杖门控：命中 styleGuardModels 才启用自由拍字数 / 段数硬上限与机械拆气泡（缺省 true 兼容纯工具单测）
      const styleGuardActive = deps.isStyleGuardModelOf ? deps.isStyleGuardModelOf(convKey) : true;
      const ledger = ledgerOf(api.conversationId);
      // 群聊没被 @ 自由接话：单条气泡最多 FREE_SPEAK_MAX_CHARS 字（链接不计），超限逐条列出一次性回报；
      // 这一步在 validateOutbound 循环与 chargeSayRound 之前，被拒的尝试不入队、不占开口额度。
      if (styleGuardActive && isFreeSpeakRound(trigger, chatKey)) {
        const tooLong = findFreeSpeakTooLongBubbles(allBubbles, FREE_SPEAK_MAX_CHARS);
        if (tooLong.length > 0) {
          const items = tooLong
            .map((item) =>
              renderTemplate(deps.prompts.messages["free_speak_too_long_item"] ?? "{{index}}:{{length}}", {
                index: String(item.index + 1),
                preview: item.preview,
                length: String(item.length),
              }),
            )
            .join("、");
          throw new Error(
            renderTemplate(deps.prompts.messages["free_speak_too_long"] ?? "free_speak_too_long", {
              limit: String(FREE_SPEAK_MAX_CHARS),
              items,
            }),
          );
        }
      }
      // 群聊没被 @ 自由接话：每条气泡最多 FREE_SPEAK_MAX_SEGMENTS 段，超出以 tool 错误回模型压短重写；
      // 这一步在 chargeSayRound 之前，被拒的尝试不占开口额度。被 @ / 私聊 / 无 trigger 的轮不钉上限。
      // 同时逐条推进临时 seenRecent，确保同次调用跨项复读也被 duplicate 拦截且报错序号指向全局下标。
      const maxSegments = styleGuardActive && isFreeSpeakRound(trigger, chatKey) ? FREE_SPEAK_MAX_SEGMENTS : undefined;
      const seenRecent = [...ledger.recent];
      for (const [index, bubble] of allBubbles.entries()) {
        const rejection = validateOutbound(
          { messages: [bubble] },
          { limits, now: ts, recent: seenRecent, secrets: ledger.secrets, ...(maxSegments !== undefined ? { maxSegments } : {}) },
        );
        if (rejection) throwSayRejection(deps.prompts.messages, { ...rejection, index });
        seenRecent.push({ text: bubble, at: ts });
      }
      // 极短词起手兜底（校验通过后再拆，防绕过 6 段上限且拒发不打假日志）：命中 shortOpener hint 时 1–4 字皆拆；其余群聊自由拍单字起手（如 诶？/草，）必拆
      const openerSplitMax = !styleGuardActive
        ? 0
        : trigger?.shortOpener === true
          ? SHORT_OPENER_MAX
          : isFreeSpeakRound(trigger, chatKey)
            ? SINGLE_CHAR_OPENER_MAX
            : 0;
      if (openerSplitMax > 0 && replies[0]!.bubbles.length > 0) {
        const first = replies[0]!;
        const split = splitShortOpenerBubble(first.bubbles[0]!, openerSplitMax);
        if (split) {
          first.bubbles = [split[0], split[1], ...first.bubbles.slice(1)];
          console.log(`[鱼缸] pacing-split ${chatKey ?? convKey} opener=${[...split[0]].length} rest=${[...split[1]].length}`);
        }
      }

      // 链接白名单（2026-11-05）：文本里出现的每个 http(s) 链接都必须是**本轮工具结果
      // 里真的出现过**的那一条。
      const links = extractLinks(fullText);
      const sharedBvids: string[] = [];
      if (links.length > 0) {
        const allowed = new Set<string>();
        const lookupIds = roundIds && roundIds.length > 0 ? roundIds : round !== undefined ? [round] : [];
        for (const id of lookupIds) {
          for (const seenUrl of seenLinksOf(id)) allowed.add(seenUrl);
        }
        const viewed = viewedVideoOf(round);
        const denied = links.filter((url) => {
          if (allowed.has(url)) return false;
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
      for (const bvid of fullText.match(/BV[0-9A-Za-z]{10}/g) ?? []) {
        if (!sharedBvids.includes(bvid)) sharedBvids.push(bvid);
      }

      // 每轮硬上限（四个 say_* 共享）：校验通过才计数，被拒的尝试不消耗额度
      chargeSayRound(convKey, round, deps.prompts.messages["say_once"] ?? "already said this round");

      const claimedTargets: { target: string; prevTarget?: string }[] = [];
      const isSinglePayload = replies.length === 1 && replies[0]!.bubbles.length === 1;
      const payloads: OutboundPayload[] = [];
      for (let rIdx = 0; rIdx < replies.length; rIdx++) {
        const reply = replies[rIdx]!;
        const quoteArg = quoteArgs[rIdx]!;
        // 同轮紧邻同目标引用去重：这里只读判定+原子认领，首引名额等真正入队成功后再记（recordRoundQuoteSent）
        const { claimedTarget, prevTarget, ...quoteFields } = resolveDedupedRoundQuote(
          convKey,
          round,
          quoteArg,
          isQuoteForced(trigger),
          trigger !== undefined,
        );
        if (claimedTarget !== undefined) {
          claimedTargets.push(prevTarget !== undefined ? { target: claimedTarget, prevTarget } : { target: claimedTarget });
        }
        for (let bIdx = 0; bIdx < reply.bubbles.length; bIdx++) {
          const bubble = reply.bubbles[bIdx]!;
          const key = isSinglePayload
            ? `${api.conversationId}:${api.callId}`
            : `${api.conversationId}:${api.callId}:${rIdx}:${bIdx}`;
          if (bIdx === 0) {
            payloads.push({
              items: [bubble],
              ...(reply.mentions.length === 0 ? {} : { mentions: reply.mentions }),
              at: ts,
              key,
              ...quoteFields,
            });
          } else {
            payloads.push({ items: [bubble], at: ts, key, quote: false });
          }
        }
      }

      try {
        if (sharedBvids.length === 0 && payloads.length === 1) {
          await enqueueOutbound(api, payloads[0]!, context);
        } else {
          // 多气泡 / 多话题 / 分享过视频：全部入队（及视频池记账）同一次事务提交，任一环失败整体回滚
          throwIfSayCancelled(context);
          await api.commit(async (tx) => {
            throwIfSayCancelled(context);
            if (sharedBvids.length > 0) {
              const pool = await tx.doc(VideoPoolDoc, videoPoolKeyOf(deps.chatKeyOf?.(convKey), api.conversationId));
              for (const bvid of sharedBvids) {
                applyVideoPoolAdd(
                  pool,
                  {
                    bvid,
                    title: viewedVideoTitleOf(round, bvid),
                    note: stripOutboundLinks(fullText),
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
        for (let i = claimedTargets.length - 1; i >= 0; i--) {
          const claim = claimedTargets[i]!;
          releaseRoundQuoteClaim(convKey, round, claim.target, claim.prevTarget);
        }
        throw error;
      }

      // 真正入队成功：按实际发出的每条气泡分别交给宿主摘要；按 reply 项带独立 replyGroup 与统一 beatId 写入账本。
      // 子代理异步回执（subagent_result / dispatch_research）与 worker 汇报不属于日常聊天，不写入风格账本。
      for (const bubble of allBubbles) noteSayEnqueued(deps, round, bubble);
      for (const claim of claimedTargets) recordRoundQuoteSent(convKey, round, claim.target);
      if (trigger?.kind !== "subagent_result" && trigger?.kind !== "worker") {
        const ledgerAt = isReplayModeAllowed() ? replayNow() : ts;
        const beatId = round !== undefined ? String(round) : api.callId;
        const casual = isGroup && isFreeSpeakRound(trigger, chatKey);
        for (let rIdx = 0; rIdx < replies.length; rIdx++) {
          recordSent(api.conversationId, replies[rIdx]!.bubbles, ledgerAt, `${api.callId}:${rIdx}`, beatId, casual);
        }
      }
      // 消尾跳：纯出口工具成功即收束本轮（pi-durable 在本跳全部结果都 terminate 时不再发第二次模型请求）；
      // 失败路径一律 throw（isError: true，不带 terminate），模型可原地纠错重试。
      return {
        output: [{ type: "text", text: deps.prompts.messages["say_sent"] ?? "ok" }],
        control: { terminate: true },
      };
    },
  });
}
