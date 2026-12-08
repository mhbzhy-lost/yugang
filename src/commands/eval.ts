/**
 * /评 机械命令（T6，决策 11b）：sentmap 定位、评价包装配与待审管道。
 * 解析与装配都在这里；回执文本返回给统一路由器（src/commands/index.ts），由其通用尾部经
 * fish.enqueue 发出（不产生 outbound entry、不进 transcript）。宿主 runtime 只做懒取值依赖装配。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryId } from "@earendil-works/pi-durable";
import { SentmapDoc, type Fish } from "../harness.ts";
import type { ChannelMessage } from "../channel/types.ts";
import type { RecentChatMessage } from "../qq/debounce.ts";
import { baseChatKeyOf } from "../fish/memory-snapshot.ts";
import { MemoryPendingDoc } from "../store.ts";
import {
  MEMORY_INBOUND_KIND,
  MEMORY_PENDING_CAP,
  MemoryEvalEntry,
  buildFeedbackPending,
  type EvalEventData,
  type EvalTargetSnapshot,
  type FeedbackContextItem,
  type MemoryInbound,
} from "../memory/index.ts";
import { memoryKeyOf } from "../memory/scope.ts";
import { renderTemplate } from "../prompt/index.ts";
import { localDay } from "../records/usage.ts";
import { OutboundEntry, type OutboundPayload } from "../tools/say-shared.ts";

export interface EvalCommandDeps {
  /** 懒取值：fish 要到 bootRuntime 才赋值，装配期不能解引用。 */
  getFish: () => Fish;
  ctx: Context;
  /** DATA_HOME：范围型评价的当日 chatlog 统计口径（<homeDir>/chatlog/<day>/<chatKey>.jsonl）。 */
  homeDir: string;
  /** conversationId → 原始 chatKey：指向型评价落到被评条目所在会话。 */
  chatKeyFor: (convId: ConversationId) => string | undefined;
  /** 会话 id → 映射键（chatKey 或 chatKey#人格）：评价会话的人格解析。 */
  mappingKeys: ReadonlyMap<string, string>;
  /** 每个群的最近流水：引用链（鱼当时回的那条原始消息）从这里按 quoteId 解析。 */
  recent: ReadonlyMap<string, readonly RecentChatMessage[]>;
}

/** /评 指令的形状（严格解析，方向必填）：/评 好|差 <文字>；不匹配返回 undefined（落入未知指令）。 */
export function parseEvalCommand(text: string): { direction: "好" | "差"; masterText: string } | undefined {
  const hit = /^\/评\s+(好|差)\s+([\s\S]+)$/.exec(text.trim());
  if (!hit) return undefined;
  return { direction: hit[1] as "好" | "差", masterText: hit[2].trim() };
}

/** 会话结构化历史的一条：/评 评价包的上下文来源（只取结构化 entry，不从渲染文本反解析）。 */
interface StructuredTurn {
  entryId: number;
  role: "fish" | "member";
  qq: string;
  nickname: string;
  text: string;
  at?: number;
}

/** 会话的结构化历史：fish.inbound（群友原话）+ fish.outbound（鱼发的话），文本截 200 字。 */
async function structuredHistoryOf(deps: EvalCommandDeps, conv: Conversation): Promise<StructuredTurn[]> {
  const view = await conv.context(deps.ctx);
  const turns: StructuredTurn[] = [];
  for (const entry of view.entries) {
    if (entry.kind === MEMORY_INBOUND_KIND) {
      const data = entry.data as Partial<MemoryInbound> | undefined;
      const text = typeof data?.text === "string" ? data.text.trim().slice(0, 200) : "";
      if (!text) continue;
      turns.push({
        entryId: entry.id as number,
        role: "member",
        qq: typeof data?.userId === "string" ? data.userId : "",
        nickname: typeof data?.nickname === "string" ? data.nickname : "",
        text,
      });
    } else if (entry.kind === "fish.outbound") {
      const data = entry.data as Partial<OutboundPayload> | undefined;
      const text = (data?.items ?? [])
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .join(" / ")
        .slice(0, 200);
      if (!text) continue;
      turns.push({
        entryId: entry.id as number,
        role: "fish",
        qq: "",
        nickname: "",
        text,
        at: typeof data?.at === "number" ? data.at : undefined,
      });
    }
  }
  return turns;
}

/** 最近一条 fish.outbound（/评 指向型的降级目标）：从 transcript 尾部倒找。 */
async function lastOutboundOf(deps: EvalCommandDeps, conv: Conversation): Promise<{ entryId: number; data: OutboundPayload } | undefined> {
  const view = await conv.context(deps.ctx);
  for (let index = view.entries.length - 1; index >= 0; index--) {
    const entry = view.entries[index];
    if (entry?.kind === "fish.outbound") {
      return { entryId: entry.id as number, data: entry.data as OutboundPayload };
    }
  }
  return undefined;
}

/** 当日该会话的 chatlog 总条数（in+out，含鱼）：/评 范围型统计口径之一。 */
function chatlogCountToday(homeDir: string, chatKey: string): number {
  const file = join(homeDir, "chatlog", localDay(Date.now()), `${chatKey.replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`);
  try {
    return readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/** outbound payload → 评价包的被评条目快照。 */
function outboundSnapshotOf(entryId: number, data: OutboundPayload): EvalTargetSnapshot {
  return {
    entryId,
    at: data.at,
    items: data.items,
    ...(data.media !== undefined ? { media: data.media } : {}),
    ...(data.voice !== undefined ? { voice: data.voice } : {}),
    ...(data.quoteId !== undefined ? { quoteId: data.quoteId } : {}),
  };
}

/**
 * /评 好|差 <文字>（主人，闸前机械通道）：装配评价包（决策 11b，好差同构）——被评条目
 * （含引用链）+ 前 20 条会话摘要（结构化快照）+ 涉及群员清单 + 群/人格/日期 + 主人原文，
 * 写入待审（同待审管道，不直接落库）；评价事件写 fish.eval entry（进抽取白名单、排除摘要）。
 * 指向型（回复引用鱼的消息）经 fish.sentmap 定位，查不到降级「最近一条 fish.outbound」
 * 并在回执注明 eval_unknown_target；范围型附当日统计（口径写进回执）。
 * 回执文本返回给路由器，由其通用尾部经 fish.enqueue 发出。
 */
export async function runEvalCommand(
  deps: EvalCommandDeps,
  conv: Conversation,
  msg: ChannelMessage,
  cmd: { direction: "好" | "差"; masterText: string },
): Promise<string> {
  const fish = deps.getFish();
  const pointed = (msg.replyIds?.length ?? 0) > 0;

  // ① 定位：指向型经 sentmap → outbound entry（tx.entry 按 id 直取，换页后仍可回溯）；
  //    未命中（引的不是鱼的消息 / 机械消息 / 超出 30 天窗口）降级最近一条并标注
  let degraded = false;
  let target: { conv: Conversation; snapshot: EvalTargetSnapshot } | undefined;
  if (pointed) {
    const sentmap = await fish.harness.snapshot(SentmapDoc, deps.ctx);
    const replyId = String(msg.replyIds?.[0] ?? "");
    const hit = replyId ? sentmap?.map[replyId] : undefined;
    if (hit) {
      const entry = await fish.harness.commit(
        (tx) => tx.entry(OutboundEntry, Number(hit.entryId) as EntryId),
        deps.ctx,
      );
      const targetConv = await fish.harness.conversation(Number(hit.conversationId) as ConversationId, deps.ctx);
      if (entry && targetConv) target = { conv: targetConv, snapshot: outboundSnapshotOf(Number(hit.entryId), entry.data) };
    }
    if (!target) {
      degraded = true;
      const last = await lastOutboundOf(deps, conv);
      if (last) target = { conv, snapshot: outboundSnapshotOf(last.entryId, last.data) };
    }
  }

  // ② 评价发生的会话与人格：指向型 = 被评条目所在会话；范围型 = 指令所在会话
  const evalConv = target?.conv ?? conv;
  const evalChatKey = deps.chatKeyFor(evalConv.id) ?? msg.chatKey;
  const persona = memoryKeyOf(deps.mappingKeys.get(String(evalConv.id)) ?? evalChatKey);
  const at = Date.now();
  const day = localDay(at);

  // ③ 前 20 条会话摘要（结构化快照）：指向型以被评条目收尾，范围型取最近 20 条
  const history = await structuredHistoryOf(deps, evalConv);
  const anchor = target !== undefined
    ? history.findIndex((turn) => turn.entryId === target!.snapshot.entryId)
    : -1;
  const window = target !== undefined && anchor >= 0
    ? history.slice(Math.max(0, anchor - 19), anchor + 1)
    : history.slice(-20);
  const context: FeedbackContextItem[] = window.map((turn) => ({
    ref: String(turn.entryId),
    role: turn.role,
    ...(turn.role === "member" ? { qq: turn.qq, nickname: turn.nickname } : {}),
    text: turn.text,
  }));

  // ④ 引用链：鱼当时回的那条原始消息（quoteId 从 recent 流水解析）。不可得时不静默省略：
  // 事件里用 quotedFromMissing 显式标注（终审 #6）。sentmap 覆盖口径（现状，本期不扩）：
  // sentmap 只记群内 say_* 出口的发送记录，私聊与语音出口不在内——指向型评价私聊/语音
  // 消息时按「未命中降级最近一条」走，引用链多数不可得，按缺失标注呈现
  const quoteTarget = target?.snapshot.quoteId;
  const quotedFrom = quoteTarget !== undefined
    ? (() => {
        const source = (deps.recent.get(baseChatKeyOf(evalChatKey)) ?? [])
          .find((item) => item.messageId !== undefined && String(item.messageId) === String(quoteTarget));
        return source
          ? { qq: String(source.userId), nickname: source.nickname, text: source.text.slice(0, 200) }
          : undefined;
      })()
    : undefined;

  // ⑤ 涉及群员清单（结构化快照，新到旧去重）：上下文成员 + 被引消息作者
  const members: { qq: string; nickname: string }[] = [];
  for (const turn of [...window].reverse()) {
    if (turn.role !== "member" || !turn.qq) continue;
    if (!members.some((member) => member.qq === turn.qq)) members.push({ qq: turn.qq, nickname: turn.nickname });
  }
  if (quotedFrom && !members.some((member) => member.qq === quotedFrom.qq)) {
    members.push({ qq: quotedFrom.qq, nickname: quotedFrom.nickname });
  }

  // ⑥ 当日统计（口径写进回执）：本会话（当前人格）今日发言条数 + chatlog 当日总条数
  const fishToday = history.filter((turn) => turn.role === "fish" && turn.at !== undefined && localDay(turn.at) === day).length;
  const statsLine = ["今日发言 " + fishToday + " 条（本会话）", "会话流水 " + chatlogCountToday(deps.homeDir, evalChatKey) + " 条（含自己）"].join(" · ");

  // ⑦ 摘要与事件装配（好差同构，方向只是字段；截断在 buildFeedbackPending 里机械执行）
  const targetSummary = target
    ? (target.snapshot.items.find((item) => item.trim().length > 0)?.slice(0, 20)
      ?? (target.snapshot.media !== undefined ? "[图]" : target.snapshot.voice !== undefined ? "[语音]" : ""))
    : (pointed ? "最近无可评发言" : "当日整体表现");
  const event: EvalEventData = {
    direction: cmd.direction,
    masterText: cmd.masterText,
    targetSummary,
    degraded,
    ...(target ? { target: target.snapshot } : {}),
    // 引用链缺失的显式标注：对象展开不会被多余属性检查拒绝，也避免了在 event 类型上撒谎的强转；
    // 下游用 quotedFromMissing === true 区分「没有引用链」与「引用链查不到」
    ...(quotedFrom ? { quotedFrom } : { quotedFromMissing: true }),
    context,
    members,
    chatKey: evalChatKey,
    persona,
    day,
  };
  const pendingEntry = buildFeedbackPending({
    direction: cmd.direction,
    targetSummary,
    statsLine,
    // 引用链摘要与缺失标注互斥（终验 #6）：待审 feedback 结构保留 quotedFromMissing，
    // /记忆 列表据此补「被引消息不可回溯」
    ...(quotedFrom ? { quotedFrom: `${quotedFrom.nickname}：${quotedFrom.text.slice(0, 24)}` } : { quotedFromMissing: true as const }),
    context,
    originChatKey: baseChatKeyOf(evalChatKey),
    chatKey: evalChatKey,
    persona,
    day,
    masterText: cmd.masterText,
    at,
  });

  // ⑧ 同一次提交落两处：待审 patch（跨人格唯一 id，同待审管道，未批准不落库）+ fish.eval
  // entry（书记性 entry，不进模型上下文；进抽取白名单、排除摘要）。待审淘汰与压缩链路同口径。
  await fish.harness.commit(async (tx) => {
    await tx.appendEntry(MemoryEvalEntry, evalConv.id, { data: event });
    const pending = await tx.doc(MemoryPendingDoc, persona, persona);
    pending.entries.push(pendingEntry);
    while (pending.entries.length > MEMORY_PENDING_CAP) {
      const evicted = pending.entries.shift();
      if (evicted !== undefined) console.log(`[鱼缸] 记忆待审淘汰 ${evicted.id} ${persona}`);
    }
  }, deps.ctx);

  // ⑨ 回执文本（eval_receipt / eval_unknown_target 在 prompt/messages.md）；发送在路由器尾部
  const receipt = renderTemplate(fish.prompts.messages["eval_receipt"] ?? "", {
    direction: cmd.direction === "好" ? "好评" : "差评",
    type: pointed ? "指向型" : "范围型",
    target: pointed ? `「${targetSummary}」` : statsLine,
  });
  // 拼接式而非模板字面量（\n 在模板内会破坏 prompt-lint 的栅栏号配对）
  return degraded ? receipt + "\n" + (fish.prompts.messages["eval_unknown_target"] ?? "") : receipt;
}
