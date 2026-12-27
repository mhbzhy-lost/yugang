/**
 * 机械 `/coding` 闸前直通命令（不进主鱼人格、不进 `say_*` 束缚、不进主鱼上下文与长期记忆）。
 *
 * 权限闸（`codingCommandAllowed`）：主人任意平台 / 群聊 / 私聊放行并豁免冷却；非主人仅 **QQ 平台** 且 `chatKey` 的裸群号
 * ∈ `codingGroups`（宿主注入 `.env GROUPS`；未注入 / 空集 = 没有群可用，fail-closed）放行；微信群同 ID 与私聊非主人一律 false →
 * 路由器静默 null（不 scrub、不回执、不取会话）。
 *
 * 隔离与单飞：命中放行后路由器在首个 `await`（`conversationFor`）前**同步依次** `scrubRecentMessage`（命令原文与图片占位符不进云端）
 * 与原子 `tryAcquireCodingLock(chatKey)`；在途第二条（含 `/coding new`）经 outbox 回 `coding_in_flight`，绝不碰在途会话历史；`finally` 释放。
 *
 * 回合：开关 / reset / 引用附图 / 冷却在此解析，取会话起点 → `runCodingTurn` → 写回历史 → 卡片 / 降级纯文本出站的编排与主鱼派单
 * `dispatch_coding` 共用 `src/coding/host.ts` 的 `executeAndDeliverCodingTurn`（同一份 `CodingHostDeps`、同一 `CodingSessionStore`
 * 与单飞锁表）。状态灯 thinking / tooling 由运行器回调驱动，首段早发以 `-lead` 键入 outbox；卡片（`shouldRenderCard` 且渲染器可用）
 * 经 `renderMarkdownCard` 落 `screenshots/` 以 `-card` 键入队；渲染器未配置或抛错（除外部 abort）优雅降级为清洗纯文本（`-text`）。
 * 所有出站经 `fish.enqueue` + `drainLoop`，**绝不传 recordTranscript**。
 *
 * 冷却：非主人按群受 `coding.cooldownSeconds` 约束，执行失败回滚；主人豁免且不占群友的冷却窗口。
 * 不设 `/coding stop`，只支持 `/coding new`（别名 `/coding reset`）。
 */
import type { Conversation } from "@earendil-works/pi-durable";
import { groupOfChatKey, isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import type { Fish } from "../harness.ts";
import { createScreenshotCooldown, type ScreenshotCooldown } from "../screenshot/cooldown.ts";
import { codingReceipt, type CodingMessageVars } from "../coding/messages.ts";
import {
  executeAndDeliverCodingTurn,
  reactCodingPhase,
  reasonKeyOf,
  safeInboundRefs,
  type CodingDeliverKind,
  type CodingHostDeps,
  type CodingTurnFailure,
} from "../coding/host.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import { IMAGE_PLACEHOLDER_RE, stripQuotedAuthorAt } from "./avscan.ts";
import { requireMessage } from "../prompt/index.ts";

export { CODING_STATUS_EMOJIS, remainderAfterLead, type CodingHostDeps } from "../coding/host.ts";

const COMMAND_RE = /^\/coding(?=$|[\s\u3000])/i;
/** `@鱼 ` 形态的机器人 @ 前缀（仅 mentionsBot 时剥一个）。 */
const BOT_MENTION_PREFIX_RE = /^@[^\s\u3000@]+(?:\([^)\s]*\))?[\s\u3000]+/;

export type ParsedCodingCommand =
  | { readonly kind: "ask"; readonly prompt: string }
  | { readonly kind: "reset" }
  | { readonly kind: "empty" };

/**
 * 解析 `/coding`：先剥引用回复自动带上的被引作者 `@` 前缀（精确匹配 quotedUserId）与 `@鱼 ` 机器人前缀（仅 mentionsBot），
 * 再剥 `[图片 xxx]` 占位符，按 `^` 锚定判定；大小写不敏感；命令名后须为空白或结束。
 * `new` / `reset` 为 reset；无正文为 empty（有无引用 / 附图由命令执行期判定）；`stop` 不受支持，当普通提问；非本命令返回 null。
 */
export function parseCodingCommand(raw: string, quotedUserId?: string, mentionsBot = false): ParsedCodingCommand | null {
  let candidate = stripQuotedAuthorAt(raw.trim(), quotedUserId);
  const stripped = candidate.replace(IMAGE_PLACEHOLDER_RE, "");
  candidate = stripped === candidate ? candidate : stripped.replace(/^[\s\u3000]+/, "");
  // `@鱼 ` 前缀可能在图片占位符之后（`[图片 …] @鱼 /coding`）：占位符剥完后再剥一次
  if (mentionsBot) candidate = candidate.replace(BOT_MENTION_PREFIX_RE, "");
  const match = COMMAND_RE.exec(candidate);
  if (!match) return null;
  const body = candidate.slice(match[0].length).trim();
  if (body === "") return { kind: "empty" };
  const lower = body.toLowerCase();
  if (lower === "new" || lower === "reset") return { kind: "reset" };
  return { kind: "ask", prompt: body };
}

/** 是否 `/coding` 命令文本（与 parseCodingCommand 同口径）。 */
export function isCodingCommandText(raw: string, quotedUserId?: string, mentionsBot = false): boolean {
  return parseCodingCommand(raw, quotedUserId, mentionsBot) !== null;
}

/** 权限闸：主人任意会话放行；非主人仅 QQ 平台群聊且裸群号 ∈ codingGroups（未注入 / 空 = 不放行）；私聊 / 微信 / 未知平台一律 false。 */
export function codingCommandAllowed(
  msg: Pick<ChannelMessage, "chatKey" | "userId">,
  master: string | MasterMap,
  codingGroups?: ReadonlySet<string>,
): boolean {
  const platform = platformOfChatKey(msg.chatKey);
  if (platform === undefined) return false;
  const id = String(msg.userId ?? "");
  if (id && isMasterUserOn(master, platform, id)) return true;
  if (platform !== "qq" || !isGroupChatKey(msg.chatKey)) return false;
  const groupId = groupOfChatKey(msg.chatKey);
  if (!groupId || !codingGroups) return false;
  return codingGroups.has(groupId);
}

/* ───────────── 单飞锁与冷却表 ───────────── */

const defaultInFlight = new Set<string>();

/** `/coding` 与 `dispatch_coding` 共用的进程级单飞锁表（路由器缺省用；派单入口以 `codingHost.inFlight ?? sharedCodingInFlight()` 同表抢锁）。 */
export function sharedCodingInFlight(): Set<string> {
  return defaultInFlight;
}

/** 原子单飞：同一 chatKey 同时只跑一条 coding 回合；已占用返回 false（调用方经 outbox 回 coding_in_flight）。 */
export function tryAcquireCodingLock(chatKey: string, inFlight: Set<string> = defaultInFlight): boolean {
  if (inFlight.has(chatKey)) return false;
  inFlight.add(chatKey);
  return true;
}

export function releaseCodingLock(chatKey: string, inFlight: Set<string> = defaultInFlight): void {
  inFlight.delete(chatKey);
}

/** 单测隔离用：清空模块级单飞锁（正常业务路径永远不需要调用）。 */
export function resetSharedCodingInFlightForTest(): void {
  defaultInFlight.clear();
}

export type CodingCooldown = ScreenshotCooldown;

let sharedCooldownTable: CodingCooldown = createScreenshotCooldown();

/** `/coding` 独立的进程级冷却表（与 `/截图` / `/avscan` 的表互不影响；派单入口不受冷却约束）。 */
export function sharedCodingCooldown(): CodingCooldown {
  return sharedCooldownTable;
}

/** 单测隔离用：换一张干净的共享表（可注入时钟）。 */
export function resetSharedCodingCooldownForTest(now?: () => number): void {
  sharedCooldownTable = createScreenshotCooldown(now);
}

/* ───────────── 命令依赖 ───────────── */

export interface CodingCommandDeps extends CodingHostDeps {
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
  readonly master: string | MasterMap;
}

export interface CodingCommandInput {
  readonly msg: ChannelMessage;
  readonly conv: Conversation;
  readonly command: ParsedCodingCommand;
  /** 停机 / 上层取消信号，透传到运行器与渲染。 */
  readonly signal?: AbortSignal;
}

/** 在途判忙回执（路由器在拿不到锁时调用）：独立幂等键，绝不占用首任务的键，也不碰在途会话。 */
export async function replyCodingInFlight(input: CodingCommandInput, deps: Pick<CodingCommandDeps, "getFish" | "drainLoop" | "now">): Promise<string> {
  if (input.signal?.aborted) return "[coding-aborted]";
  const { msg, conv } = input;
  const fish = deps.getFish();
  const now = deps.now ?? Date.now;
  const text = codingReceipt(fish.prompts.messages, { key: "coding_in_flight" });
  await fish.enqueue(conv.id, {
    items: [text],
    quote: true,
    ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
    quoteForce: true,
    at: now(),
    key: `cmd-coding-inflight:${msg.chatKey}:${now()}`,
  });
  await deps.drainLoop();
  return text;
}

/**
 * 执行 `/coding`：开关 → reset / usage → 冷却 → 取会话起点 → 运行器（状态灯 + 首段早发）→ 写回历史 → 卡片 / 降级纯文本出站。
 * 返回回执文本或标记（`[coding]` 已入队卡片或首段已覆盖全文；`[coding-aborted]` 停机中止零入队）。
 */
export async function runCodingCommand(input: CodingCommandInput, deps: CodingCommandDeps): Promise<string> {
  const { msg, conv, command, signal } = input;
  if (signal?.aborted) return "[coding-aborted]";
  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const now = deps.now ?? Date.now;
  const cmdKey = msg.messageId !== undefined ? String(msg.messageId) : String(now());
  const keyBase = `cmd-coding:${msg.chatKey}:${cmdKey}`;
  const reply = async (spec: CodingMessageVars, key: string, quote = true): Promise<string> => {
    if (signal?.aborted) return "[coding-aborted]";
    const text = codingReceipt(messages, spec);
    await fish.enqueue(conv.id, {
      items: [text],
      quote,
      ...(quote && msg.messageId !== undefined ? { quoteId: msg.messageId, quoteForce: true } : {}),
      at: now(),
      key,
    });
    await deps.drainLoop();
    return text;
  };

  const config = deps.config();
  if (!config.enabled) return reply({ key: "coding_disabled" }, keyBase);

  if (command.kind === "reset") {
    // CodingSessionStore.reset 自行经 onDestroyScope 销毁旧沙盒作用域（失败不阻断回执）
    deps.store.reset(msg.chatKey);
    return reply({ key: "coding_reset_done" }, `cmd-coding-reset:${msg.chatKey}:${cmdKey}`);
  }

  // 引用与附图：引用图 / 引用原文 / 当条图只收安全形状的 inbound/*；裸命令有其一即放行
  const quoted = msg.quoted;
  const quotedText = quoted?.text?.trim() ?? "";
  const quotedImages = safeInboundRefs(quoted?.images);
  const ownImages = safeInboundRefs(msg.images.map((image) => image.ref));
  let prompt = command.kind === "ask" ? command.prompt : "";
  if (command.kind === "empty") {
    if (!quotedText && quotedImages.length === 0 && ownImages.length === 0) {
      return reply({ key: "coding_usage_hint" }, `cmd-coding-usage:${msg.chatKey}:${cmdKey}`);
    }
    prompt = quotedText ? requireMessage(undefined, "coding_prompt_analyze_quoted") : requireMessage(undefined, "coding_prompt_analyze_image");
  }

  // 冷却只限非主人（主人豁免，也不占用群友的冷却窗口）；按群隔离
  const isMaster = isMasterUserOn(deps.master, platformOfChatKey(msg.chatKey), msg.userId);
  const cooldownKey = groupOfChatKey(msg.chatKey) ?? msg.chatKey;
  const cooldown = deps.cooldown ?? sharedCodingCooldown();
  if (!isMaster) {
    const remain = cooldown.remainingSeconds(cooldownKey, config.cooldownSeconds);
    if (remain > 0) return reply({ key: "coding_cooldown", vars: { seconds: String(remain) } }, `cmd-coding-cooldown:${msg.chatKey}:${cmdKey}`);
    cooldown.mark(cooldownKey);
  }

  // 出站：所有 lead / card / text / failed 都经 fish.enqueue + drainLoop，第三参不传（coding 回答不进主鱼 transcript）
  const deliver = async (_kind: CodingDeliverKind, payload: OutboundPayload): Promise<void> => {
    await fish.enqueue(conv.id, payload);
    await deps.drainLoop();
  };
  const failurePayloadOf = (failure: CodingTurnFailure): OutboundPayload => ({
    items: [
      failure.reason === "empty_answer"
        ? codingReceipt(messages, { key: "coding_empty" })
        : codingReceipt(messages, { key: "coding_failed", vars: { reason: codingReceipt(messages, { key: failure.reason }) } }),
    ],
    quote: true,
    ...(msg.messageId !== undefined ? { quoteId: msg.messageId, quoteForce: true } : {}),
    at: now(),
    key: keyBase,
  });
  try {
    const outcome = await executeAndDeliverCodingTurn(
      {
        chatKey: msg.chatKey,
        prompt,
        ...(ownImages.length > 0 ? { ownImages } : {}),
        ...(quoted && (quotedText || quotedImages.length > 0)
          ? { quoted: { ...(quoted.nickname ? { sender: quoted.nickname } : {}), ...(quotedText ? { text: quotedText } : {}), ...(quotedImages.length > 0 ? { images: quotedImages } : {}) } }
          : {}),
        ...(signal ? { signal } : {}),
        keyBase,
        ...(msg.messageId !== undefined ? { quoteId: msg.messageId, statusMessageId: msg.messageId } : {}),
        failurePayloadOf,
      },
      { ...deps, prompts: fish.prompts, deliver },
    );
    if (outcome.status === "aborted") return "[coding-aborted]";
    if (outcome.status === "failed") {
      if (!isMaster) cooldown.clear?.(cooldownKey);
      return outcome.failure?.items[0] ?? "[coding-aborted]";
    }
    // 首段已早发过或卡片已入队：出站收口标记；否则单条纯文本时把文本原样返回（便于日志 / 测试断言）
    if (outcome.kind === "card" || outcome.leadSent || !outcome.text) return "[coding]";
    return outcome.text;
  } catch (err) {
    if (!isMaster) cooldown.clear?.(cooldownKey);
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) return "[coding-aborted]";
    await reactCodingPhase(deps, msg.chatKey, msg.messageId, "error");
    return reply({ key: "coding_failed", vars: { reason: codingReceipt(messages, { key: reasonKeyOf(err instanceof Error ? err.message : undefined) }) } }, keyBase);
  }
}
