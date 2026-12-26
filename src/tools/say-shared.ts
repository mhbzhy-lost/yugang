/**
 * say_* 出口工具组的共享底座：出口 payload、轮上下文解析、mentions 机械校验、
 * 每轮开口计数、outbox 入队与表情包挑图。
 *
 * 四个出口工具（say_words / say_media / say_meme / say_voice）共用这里，出口语义只有
 * 一份，不得在各工具里各自漂移。本模块不暴露任何模型可调工具（manifest 扫描只认目录，
 * 平铺 .ts 不构成工具包，参照 fs-shared.ts 先例）。
 *
 * 轮闸：四个工具共享静默防刷屏熔断上限（SAY_ROUND_LIMIT，默认 6；轮标识 = LiveDoc 的
 * run.inputs[0]，与压缩/引用绑定同源）；任何组合超过上限以 say_once 拒，无豁免（配图、语音都计数）。
 * 计数点在全部校验通过后、入队前——被拒的尝试不计数。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { LiveDoc, defineEntry } from "@earendil-works/pi-durable";
import { renderTemplate } from "../prompt/index.ts";
import { isCurfewAt } from "../qq/curfew.ts";
import { isGroupChatKey } from "../channel/address.ts";
import { OutboxDoc } from "../store.ts";
import type { Rejection } from "../egress/policy.ts";
import type { RoundTrigger, ToolPackageDeps } from "./types.ts";

export interface OutboundPayload {
  /** 按顺序发出的几条文本。 */
  items: string[];
  /** 多条文本之间的固定间隔（毫秒）：新闻多板块播报拆成多条独立消息时置位（3s），出口整批原子排槽——首条守全局配速、
 *  其后按固定间隔、不叠抖动，并发普通发送一律排在整批之后；未置位走逐条配速 + 抖动。 */
  itemIntervalMs?: number;
  media?: string;
  /** 语音文件（相对 mediaRoot），与 media 互斥。 */
  voice?: string;
  /** 通用文件（相对 mediaRoot，如 `sandbox/<导出名>.zip`）：与 media / voice 互斥，经 emit 的 file 分支走 adapter.sendFile。 */
  file?: string;
  /** 发给对端展示的文件名（可选；缺省由适配器取路径末段）。 */
  fileName?: string;
  /** 是否引用（quoteMsgId 命中窗口 / 旧 quote:true 兼容时置位；emit 层四条件之一）。 */
  quote: boolean;
  /** 主动 @ 的用户 id（已去重的平台用户 id，出口层验过群成员身份；QQ 为号码串）；只挂在第一条文本（或唯一一条附件消息）上。 */
  mentions?: string[];
  at: number;
  /** 幂等键：重放时用同一个，发送侧据此去重。 */
  key: string;
  /** 引用目标的消息 id（平台无关，字符串；历史记录里可能仍是 number，发送侧统一 String() 化）：缺省钉在本轮触发消息上
   *  （宿主 submit 时绑定，引用不串到别人的消息）；quoteMsgId 命中本轮窗口时是模型点名的窗口消息 id。 */
  quoteId?: number | string;
  /** 本轮触发是否@了鱼：被@必引用，出口层兜底。 */
  quoteForce?: boolean;
}

export const OutboundEntry = defineEntry<OutboundPayload>("fish.outbound");

/** defineTool execute 里共享 helper 需要的最小 api 形状（LiveDoc 快照 + 事务提交）。 */
export interface SayApi {
  conversationId: string;
  callId: string;
  snapshot: (doc: unknown, id: string, context: unknown) => Promise<unknown>;
  commit: (change: (tx: SayTx) => Promise<void>, context: unknown) => Promise<unknown>;
}

/** enqueueOutbound 的 commit 事务形状（appendEntry + OutboxDoc）。 */
export interface SayTx {
  appendEntry: (entry: unknown, id: string, payload: { data: OutboundPayload }) => Promise<unknown>;
  doc: (doc: unknown, id: string) => Promise<{ queue: OutboundPayload[] }>;
}

/** 一轮的出口上下文：轮标识与钉在它上面的触发消息（含轮类型与 quoteMsgId 窗口）。 */
export interface SayRound {
  /** LiveDoc 的 run.inputs[0]；拿不到轮标识时为 undefined（计数与引用绑定都跳过）。 */
  round: unknown;
  /** LiveDoc 的 run.inputs 全部 id（pi-durable 合并提交时链接白名单按并集查找）。 */
  readonly roundIds?: readonly unknown[];
  /** 本轮触发消息：主动 @ 的身份闸、轮类型与引用窗口都钉在它上面。 */
  trigger: RoundTrigger | undefined;
}

/** 本轮触发是否要求强制引用：@ 了鱼或本轮触发消息本身是回复。 */
export function isQuoteForced(trigger: RoundTrigger | undefined): boolean {
  return Boolean(trigger?.mentionsBot || trigger?.reply);
}

/**
 * 自由接话轮：群聊里这一轮没被 @（ambient 自由拍、injection 主动交流机会，以及一切
 * mentionsBot === false 的群聊轮）。被 @（mentionsBot）、私聊、以及没有 trigger 的轮
 * （reminder_due 定时提醒 / 旧调用）都不算；子代理回注轮（kind === "subagent_result"，Spec §3.3）也不算——
 * 调研 / 沙盒结论含英文空格与链接，按空格切段的 FREE_SPEAK_MAX_SEGMENTS 会把它误压成 too_many_segments；
 * 上限本身见 egress/policy.ts 的 FREE_SPEAK_MAX_SEGMENTS。
 */
export function isFreeSpeakRound(trigger: RoundTrigger | undefined, chatKey?: string): boolean {
  return (
    trigger !== undefined &&
    !trigger.mentionsBot &&
    trigger.kind !== "subagent_result" &&
    (chatKey === undefined || isGroupChatKey(chatKey))
  );
}

/** 出站摘要上限（字）：只给群聊旁听策略看「刚才说了什么」，不是正文副本。 */
export const SAY_SUMMARY_MAX = 120;

/**
 * 出站摘要回执：say_* 在校验通过并成功 enqueueOutbound 之后调用，把极简摘要交给宿主的 onSayCall(round, summary)。
 * 进入 execute 时的计数（resolveSayContext）不变；带 summary 的调用宿主只记摘要不再计数。
 * 被拒绝 / 取消 / 入队失败的调用绝不走到这里。
 */
export function noteSayEnqueued(deps: Pick<ToolPackageDeps, "onSayCall">, round: unknown, summary: string): void {
  if (round === undefined) return;
  const chars = Array.from(summary);
  deps.onSayCall?.(round, chars.length > SAY_SUMMARY_MAX ? chars.slice(0, SAY_SUMMARY_MAX).join("") : summary);
}

/**
 * 解析本轮出口上下文：snapshot 取轮标识 → onSayCall 回调（成败都算一次开口）→
 * 静默轮（自动收表情包）拒绝 → triggerOf 取触发消息 → worker 轮拒绝（逛轮禁言）。
 */
export async function resolveSayContext(api: SayApi, deps: ToolPackageDeps, context: unknown): Promise<SayRound> {
  // 静默轮（自动收表情包）只允许调工具，不许冒话
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const inputs = live?.run?.inputs ?? [];
  const round = inputs[0];
  // 出口计数：进了 execute 就算模型开了口（成败都算一次），宿主据此识别「零出口轮」。
  // 未登记的轮（如收图轮）由宿主回调自行忽略，不产生孤儿计数；只加计数，不改校验与出口语义。
  if (round !== undefined) deps.onSayCall?.(round);
  const trigger = round !== undefined ? deps.triggerOf?.(round) : undefined;
  // worker 轮（弹药逛轮，外部计划 E4）：后台作业不是聊天，say_* 一律机械拒绝——
  // 模型只能用 ammo_submit 提交结构化候选，出口零开放（复用收图轮同款的轮闸思路）
  if (trigger?.kind === "worker") {
    throw new Error(deps.prompts.messages["say_worker_round"] ?? "say_worker_round");
  }
  return { round, roundIds: inputs, trigger };
}

/**
 * 主动 @ 的机械校验：去重 → 禁 all / 非法 id → 群成员核对，任何一环缺失都
 * fail closed（文案来自 prompt/messages.md）。身份闸已退役（2026-11-21 主人裁定）：
 * 任何轮型都可 @ 当前群真实成员。语音工具没有 mentions 参数，不经过这里。
 * id 平台无关：QQ 为号码串、微信为 ilink 用户串，合法性只看「非空、无空白、长度合理」，
 * 真正的闸是群成员名单（groupMembersOf / membersOf 同源）的 userId 集合。
 */
export async function assertMentions(
  deps: ToolPackageDeps,
  api: SayApi,
  trigger: SayRound["trigger"],
  mentions: readonly string[],
): Promise<void> {
  const list = [...new Set(mentions.map((id) => id.trim()))];
  if (list.length === 0) return;
  if (list.includes("all")) throw new Error(deps.prompts.messages["say_mention_all"] ?? "say_mention_all");
  if (list.some((id) => id.length === 0 || id.length > 64 || /\s/.test(id))) {
    throw new Error(deps.prompts.messages["say_mention_bad"] ?? "say_mention_bad");
  }
  if (list.length > 3) throw new Error(deps.prompts.messages["say_mention_too_many"] ?? "say_mention_too_many");
  // 群成员名单核对（拿不到名单拒）；名单 userId 为字符串，比较前统一字符串化
  const members = deps.membersOf ? await deps.membersOf(String(api.conversationId)) : undefined;
  if (!members || members.length === 0) {
    throw new Error(deps.prompts.messages["say_mention_members_missing"] ?? "say_mention_members_missing");
  }
  const known = new Set(members.map((member) => String(member.userId)));
  const missing = list.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new Error(renderTemplate(deps.prompts.messages["say_mention_not_member"] ?? "", { userIds: missing.join("、") }));
  }
}

/**
 * 模型侧引用参数解析（决策 6，say_words/say_media/say_meme 共用；say_voice 不走这里）：
 * - quoteMsgId（接受 [m:123] 或裸数字，机械剥掉包装）属本轮 quoteIds 窗口 → 有效：返回该 id
 *   并等效 quote=true（防 emit 层四条件静默丢弃）；
 * - 不在窗口（含拿不到窗口）→ quote_msg_invalid tool 错误；调用方须在 chargeSayRound 之前
 *   调用本函数，被拒的尝试不占开口额度；
 * - 缺省不传 = 不引用：quoteId 仍钉在本轮锚点上（机械必答引用链照旧消费它），现行为不变；
 * - 旧 quote:true 字段 schema 已移除、运行时容忍：模型若仍输出，按「引用本轮锚点」处理，
 *   行为与 legacy 一致，不报错不忽略；机械必答引用（quoteForce/@ 必答）不受模型参数影响。
 */
export function resolveQuoteArg(
  deps: ToolPackageDeps,
  trigger: SayRound["trigger"],
  quoteMsgId: unknown,
  legacyQuote: unknown,
): { quote: boolean; quoteId?: number | string } {
  // 模型点名的 quoteMsgId 一律按字符串比对（[m:…] 锚点就是字符串）；锚点 messageId 保留原类型
  // （QQ 协议给 number、微信给 string），平台适配器在发送边界统一 String() 化。
  const raw = (typeof quoteMsgId === "string" ? quoteMsgId : quoteMsgId == null ? "" : String(quoteMsgId)).trim();
  const unwrapped = raw.startsWith("[m:") && raw.endsWith("]") ? raw.slice(3, -1).trim() : raw;
  const id = /^m:/i.test(unwrapped) ? unwrapped.slice(2).trim() : unwrapped;
  if (id.length > 0) {
    if (trigger?.quoteIds?.has(id)) return { quote: true, quoteId: id };
    throw new Error(deps.prompts.messages["quote_msg_invalid"] ?? "quote_msg_invalid");
  }
  const anchor = trigger?.messageId;
  if (legacyQuote === true && anchor !== undefined) return { quote: true, quoteId: anchor };
  return { quote: false, ...(anchor !== undefined ? { quoteId: anchor } : {}) };
}

/** 出口校验拒绝 → 以 tool 错误返回给模型（不静默丢弃），文案渲染自 prompt/messages.md。 */
export function throwSayRejection(messages: Record<string, string>, rejection: Rejection): never {
  const template = messages[rejection.code];
  if (!template) throw new Error(`prompt/messages.md 缺少文案：${rejection.code}`);
  const text = renderTemplate(template, rejection.vars ?? {});
  const which = rejection.index === undefined ? "" : `（第 ${rejection.index + 1} 条）`;
  throw new Error(`${which}${text}`);
}

/**
 * text 参数的机械规整：模型偶发把单条文本按旧 messages 习惯包成数组——
 * 字符串化的 JSON 数组（"["…"]"）或真数组都可能出现，两者都解包；
 * 多元素按语音同款用「，」连成一条（text 语义就是一条消息）。
 */
export function normalizeTextInput(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === "string" ? item : String(item)).trim()).filter(Boolean).join("，");
  }
  const t = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((item) => typeof item === "string")) {
        return parsed.map((item) => item.trim()).filter(Boolean).join("，");
      }
    } catch {
      // 不是 JSON 数组字面量：按普通文本放行
    }
  }
  return t;
}

/** 四个 say_* 出口工具共享的每轮静默防刷屏熔断上限（平时对模型隐藏，仅撞墙才返回 say_once）。 */
export const SAY_ROUND_LIMIT = 6;

// 轮计数：会话 → { 轮标识, 已开口次数 }（pi.live.run 的 inputs[0]，一次 agent loop 一个）。
// 四个 say_* 工具共享这一份（模块级），仅作防刷屏静默熔断闸门。
// 轮标识由 pi-durable 自己维护，执行时现读，不需要外部重置信号；只在内存，重启丢一次不致命。
// lastQuotedTarget：本轮最近一次挂引用框的目标（消息 id 字符串），仅抑制紧邻同目标重复引用框；
// 同轮跨话题 A → B → A 切回原目标时仍保留引用框，避免气泡裸发串线。
const saidIn = new Map<string, { round: unknown; count: number; lastQuotedTarget?: string }>();
// 风格软门禁 1-Strike 记账：按 (conversationId, round) 自动翻篇，同轮最多拦截 1 次（并发同步原子）。
const styleStrikesIn = new Map<string, { round: unknown; struck: boolean }>();

/** 本轮是否已真正通过校验并计过至少 1 次开口（供 burst 拆条软门禁识别首条气泡）。 */
export function hasSpokenInRound(conversationId: string, round: unknown): boolean {
  if (round === undefined) return false;
  const said = saidIn.get(conversationId);
  return said?.round === round && said.count > 0;
}

/** 消费本轮 1-Strike 软门禁机会：首次返回 true 并标记 struck；同轮再次调用或无 round 返回 false。 */
export function tryConsumeStyleStrike(conversationId: string, round: unknown): boolean {
  if (round === undefined) return false;
  const entry = styleStrikesIn.get(conversationId);
  if (entry?.round === round && entry.struck) return false;
  styleStrikesIn.set(conversationId, { round, struck: true });
  return true;
}

/**
 * 每轮开口计数：校验通过、真要开口前才调用——被拒绝的尝试不消耗机会，
 * 模型在同一轮里改口重说的设计得以保留。判定与记录同步，并发第二个也拦得住。
 * 轮标识用 run.inputs[0]（本轮要 settle 的输入任务）：整轮跨 generation 不变；
 * run.taskId 每代都会换，不能用。轮结束后 run 整个移除，下一轮自然换新标识。
 */
export function chargeSayRound(
  conversationId: string,
  round: unknown,
  onceMessage: string,
  max = SAY_ROUND_LIMIT,
): void {
  if (round === undefined) return;
  const said = saidIn.get(conversationId);
  if (said?.round === round && said.count >= max) throw new Error(onceMessage);
  if (said?.round === round) said.count += 1;
  else saidIn.set(conversationId, { round, count: 1 });
}

/**
 * 熔断 peek（E5 外部弹药链路专用）：判定口径与 chargeSayRound 完全一致但**不记账**——
 * claim 前先问「这次开口会不会超」，超额先拒，避免 claim 成功后 chargeSayRound 再抛
 * say_once 把条目卡在 claimed（只能等 TTL）。单轮内工具调用顺序执行，peek 过了 charge
 * 就不会再抛；未登记的轮（round undefined）与 charge 同口径直接放行。
 */
export function peekSayRound(
  conversationId: string,
  round: unknown,
  onceMessage: string,
  max = SAY_ROUND_LIMIT,
): void {
  if (round === undefined) return;
  const said = saidIn.get(conversationId);
  if (said?.round === round && said.count >= max) throw new Error(onceMessage);
}

/** 出口 payload 的引用三字段（与 OutboundPayload 同名同义）。 */
export type RoundQuoteFields = Pick<OutboundPayload, "quote" | "quoteId" | "quoteForce">;

/**
 * 同轮紧邻同目标引用去重——同步原子认领（2026-12-22 减法计划 Task 1 + 阶段③审查修复 F-ba697a579edf）。
 * 仅当 `said.lastQuotedTarget === target`（紧邻重复引用同一目标）时压成 `{ quote: false, quoteForce: false }`；
 * 否则记录 `prevTarget = said.lastQuotedTarget` 并同步更新 `said.lastQuotedTarget = target`，返回 `{ claimedTarget, prevTarget }`。
 * 同轮跨话题 A → B → A 切回原目标时照常保留引用框；若后续入队抛错或被取消，调用方逆序调 `releaseRoundQuoteClaim` 恢复 `prevTarget`。
 */
export function resolveDedupedRoundQuote(
  conversationId: string,
  round: unknown,
  quoteArg: { readonly quote: boolean; readonly quoteId?: number | string },
  quoteForce: boolean,
  hasTrigger: boolean,
): RoundQuoteFields & { claimedTarget?: string; prevTarget?: string } {
  const fields: RoundQuoteFields = {
    quote: quoteArg.quote,
    ...(quoteArg.quoteId !== undefined ? { quoteId: quoteArg.quoteId } : {}),
    ...(hasTrigger ? { quoteForce } : {}),
  };
  // 与出口层同口径：quote || quoteForce 才会真消费 quoteId；拿不到轮标识时既不去重也不认领
  const willQuote = quoteArg.quoteId !== undefined && (quoteArg.quote || quoteForce);
  if (round === undefined || !willQuote) return fields;
  const target = String(quoteArg.quoteId);
  const said = saidIn.get(conversationId);
  if (said?.round === round && said.lastQuotedTarget === target) {
    return { quote: false, ...(hasTrigger ? { quoteForce: false } : {}) };
  }
  const prevTarget = said?.round === round ? said.lastQuotedTarget : undefined;
  if (said?.round === round) said.lastQuotedTarget = target;
  return {
    ...fields,
    claimedTarget: target,
    ...(prevTarget !== undefined ? { prevTarget } : {}),
  };
}

/**
 * 释放引用认领占位：仅在 `enqueueOutbound` / `api.commit` 失败或取消时调用；
 * 当当前 `lastQuotedTarget === targetKey` 时恢复为 `prevTarget`。
 */
export function releaseRoundQuoteClaim(
  conversationId: string,
  round: unknown,
  targetKey: string | undefined,
  prevTarget?: string,
): void {
  if (round === undefined || targetKey === undefined) return;
  const said = saidIn.get(conversationId);
  if (said?.round === round && said.lastQuotedTarget === targetKey) {
    if (prevTarget !== undefined) said.lastQuotedTarget = prevTarget;
    else delete said.lastQuotedTarget;
  }
}

/**
 * 引用记账确认（幂等）：保持既有导出兼容，确保 `lastQuotedTarget` 指向已认领目标。
 */
export function recordRoundQuoteSent(conversationId: string, round: unknown, targetKey: string | undefined): void {
  if (round === undefined || targetKey === undefined) return;
  const said = saidIn.get(conversationId);
  if (said?.round === round) said.lastQuotedTarget = targetKey;
}

// ── 外部弹药分享（外部计划 E5，决策 9）：门适配 / 宵禁 / URL 宿主渲染 ──────────

/**
 * 宿主门适配器：engage-next 的开窗相位（windowId + 随机门）与出口层在这里接线。
 * 宿主（src/index.ts）起好状态机后调 wireAmmoShareHost 注册；出口层经 ammoShareGateOf
 * 读取（bili-client 单例同款先例）。未注册 = 门恒关（fail closed，claim 一律拒）。
 */
export interface AmmoShareGate {
  windowId: string;
  open: boolean;
}

export interface AmmoShareHost {
  /** chatKey → 当前 open 窗的分享门；closed / 未跟踪 = undefined。 */
  gateOf: (chatKey: string) => AmmoShareGate | undefined;
}

let ammoShareHost: AmmoShareHost | undefined;

/** 宿主启动时注册门适配器（可替换：内联验证 / 热切换）。 */
export function wireAmmoShareHost(host: AmmoShareHost): void {
  ammoShareHost = host;
}

/** 出口层读宿主门：未注册 / 非开窗 = undefined（门没开）。 */
export function ammoShareGateOf(chatKey: string): AmmoShareGate | undefined {
  return ammoShareHost?.gateOf(chatKey);
}

/** claim 时刻的宵禁（与 engage footer 二态同阈）：本地 02:00–09:00 门恒关，同窗白天门开着也不发。
 *  实现已收到 `src/qq/curfew.ts` 的 `isCurfewAt`（browse 门同源），这里保留旧名给已停用的弹药链。 */
export function ammoCurfewAt(nowMs: number): boolean {
  return isCurfewAt(nowMs);
}

/**
 * 模型文本链接剥离：canonical 链接一律由宿主从 doc 渲染（P0-5），模型文本只作推荐语——
 * 模型自己写的 http(s) 链接全部剥掉（防与宿主前缀重复、防绕过渲染源）。剥完连续空白
 * 折成一个空格再收边。
 */
export function stripOutboundLinks(text: string): string {
  return text.replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim();
}

/** 宿主前缀 canonical 链接：链接 + 一个空格 + 推荐语（推荐语剥空 = 只发链接）。 */
export function prefixAmmoLink(url: string, text: string): string {
  return text.length > 0 ? url + " " + text : url;
}

/**
 * 待发弹药记账（外部计划 E5，决策 9）：claim 成功后按 payload key 登记在内存，宿主
 * emit 实发成功后 takeAmmoShare 取走并 markShared（applyAmmoShared）。
 * 不走 payload 字段：harness.drain 逐字段重建 payload，未声明字段会被丢弃；key 是
 * 必透传字段，用它当登记键语义等价且不动 harness。
 * 崩溃窗口：登记丢失 → 条目滞留 claimed，TTL 惰性清理兜底（与 claim 后进程死的
 * 取舍一致，宁少分享不重发）。
 */
const pendingAmmoShares = new Map<string, { id: string; windowId: string }>();

/** claim 成功、入队前登记（key 重复覆盖，emit 重放不会重复消费）。 */
export function registerAmmoShare(key: string, ammo: { id: string; windowId: string }): void {
  // 防泄漏：未发送场景（过期丢弃）的残留登记超过 100 条时丢最老的（实际在途远小于此）
  while (pendingAmmoShares.size >= 100) {
    const oldest = pendingAmmoShares.keys().next().value;
    if (oldest === undefined) break;
    pendingAmmoShares.delete(oldest);
  }
  pendingAmmoShares.set(key, ammo);
}

/** 宿主 emit 实发成功后取走记账（取走即删：幂等重放不重复置位）；无登记返回 undefined。 */
export function takeAmmoShare(key: string): { id: string; windowId: string } | undefined {
  const ammo = pendingAmmoShares.get(key);
  pendingAmmoShares.delete(key);
  return ammo;
}

/**
 * 取消闸：context 携带的 abortSignal（工具超时包装层经 withAbortSignal 并入，
 * 宿主取消同源）已中止时抛出。超时后晚到的 execute 不得再提交出口副作用；
 * 这个错误只会出现在已被 watchdog 丢弃的晚到路径或宿主取消的轮里，
 * 模型侧看到的仍是 tool_timeout 文案，不新增模型可见文案。
 */
export function throwIfSayCancelled(context: unknown): void {
  const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
  signal?.throwIfAborted();
}

/** 把 payload 落进 outbox（和 transcript entry 同一次提交）：宿主崩了也不会丢，重启后接着发。
 *  取消围栏：提交前、事务内（commit 可能排队，真正执行时超时可能已发生）、提交后
 *  各核一次 abortSignal——say_* 超时不得晚提交副作用，也不得在取消后回报成功。 */
export async function enqueueOutbound(api: SayApi, payload: OutboundPayload, context: unknown): Promise<void> {
  throwIfSayCancelled(context);
  await api.commit(async (tx) => {
    throwIfSayCancelled(context);
    await tx.appendEntry(OutboundEntry, api.conversationId, { data: payload });
    const box = await tx.doc(OutboxDoc, api.conversationId);
    box.queue.push({ ...payload, status: "queued", attempts: 0 });
  }, context);
  throwIfSayCancelled(context);
}

function realishPath(target: string): string | null {
  let current = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function pathVariants(target: string): string[] {
  const lexical = resolve(target);
  const real = realishPath(lexical);
  return real !== null && real !== lexical ? [lexical, real] : [lexical];
}

function matchesDirCaseInsensitive(candidatePath: string, targetDir: string): boolean {
  const c = candidatePath.toLowerCase();
  const d = targetDir.toLowerCase();
  return c === d || c.startsWith(d + sep);
}

function inMediaSubdir(
  mediaRoot: string,
  ref: string,
  subdir: string,
  extraDirs: readonly string[] = [],
): boolean {
  const root = resolve(mediaRoot);
  const candidates = pathVariants(resolve(root, ref));
  const dirs = [
    ...pathVariants(join(root, subdir)),
    ...extraDirs.flatMap((d) => pathVariants(d)),
  ];
  return candidates.some((candidate) => dirs.some((dir) => matchesDirCaseInsensitive(candidate, dir)));
}

/** meme-inbox/ 是否包含这个媒体引用：本地待收目录不是出口的图源（必须先 look + meme_add 进库）。 */
export function inMemeInbox(mediaRoot: string, ref: string): boolean {
  return inMediaSubdir(mediaRoot, ref, "meme-inbox");
}

/** 从库里挑一张最贴关键词的（命中权重与 meme 工具一致），并列时随机，避免每次同图。 */
export function pickMeme(mediaRoot: string, keyword: string): string | undefined {
  const indexUrl = join(mediaRoot, "memes", "index.json");
  if (!existsSync(indexUrl)) return undefined;
  let entries: { file: string; caption: string; tags: string[] }[];
  try {
    entries = JSON.parse(readFileSync(indexUrl, "utf8")) as { file: string; caption: string; tags: string[] }[];
  } catch {
    return undefined;
  }
  const terms = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const scored = entries
    .map((e) => {
      let score = 0;
      for (const kw of terms) {
        const tagHit = e.tags.some((tag) => {
          const t = tag.toLowerCase();
          return t.includes(kw) || kw.includes(t);
        });
        if (tagHit) score += 2;
        else if (e.caption.toLowerCase().includes(kw)) score += 1;
      }
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return undefined;
  const top = scored.filter((x) => x.score === scored[0]!.score);
  return top[Math.floor(Math.random() * top.length)]!.e.file;
}
