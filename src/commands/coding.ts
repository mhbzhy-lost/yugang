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
 * 回合：`CodingSessionStore.prepareTurn`（闲置到期自动开新帖并销毁旧沙盒）→ `runCodingTurn`（状态灯 thinking / tooling 由运行器回调驱动，
 * 首段早发以 `-lead` 键入 outbox）→ 成功写回历史；卡片（`shouldRenderCard` 且渲染器可用，入参 Markdown 先经 `verifiedUrls` 白名单过滤、
 * 与降级纯文本同一道闸）经 `renderMarkdownCard` 落 `screenshots/` 以
 * `-card` 键入队；渲染器未配置或抛任何 `ScreenshotRenderError`（除外部 abort）优雅降级为保留换行缩进的清洗纯文本（`-text`，
 * 首段已发只补发剩余正文）。所有出站经 `fish.enqueue` + `drainLoop`，**绝不传 `recordTranscript: true`**。
 *
 * 冷却：非主人按群受 `coding.cooldownSeconds` 约束，执行失败回滚；主人豁免且不占群友的冷却窗口。
 * 不设 `/coding stop`，只支持 `/coding new`（别名 `/coding reset`）。
 */
import type { Conversation } from "@earendil-works/pi-durable";
import { groupOfChatKey, isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import type { CodingConfig } from "../fish-config.ts";
import type { Fish } from "../harness.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { resolveQqEmojiInput } from "../screenshot/faces.ts";
import { createScreenshotCooldown, type ScreenshotCooldown } from "../screenshot/cooldown.ts";
import type { BrowserClient } from "../browser/client.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import { codingReceipt, type CodingMessageVars, type CodingReasonKey } from "../coding/messages.ts";
import { codingAllowedUrlSet, filterUnverifiedUrls, runCodingTurn as defaultRunCodingTurn, type CodingPhase, type RunCodingTurnInput, type RunCodingTurnResult } from "../coding/runner.ts";
import type { CodingSessionStore } from "../coding/session-store.ts";
import type { MarkdownCardRenderer } from "../app/screenshot-wiring.ts";
import { IMAGE_PLACEHOLDER_RE, stripQuotedAuthorAt } from "./avscan.ts";

/** 动态表情状态灯：阶段 → QQ 表情中文名（全部经 resolveQqEmojiInput 解析标准 id；平台无 react 能力或调用失败时静默忽略）。 */
export const CODING_STATUS_EMOJIS = Object.freeze({
  thinking: "托腮",
  tooling: "闪电",
  rendering: "茶",
  done: "OK",
  error: "晕",
} as const);

const COMMAND_RE = /^\/coding(?=$|[\s\u3000])/i;
/** `@鱼 ` 形态的机器人 @ 前缀（仅 mentionsBot 时剥一个）。 */
const BOT_MENTION_PREFIX_RE = /^@[^\s\u3000@]+(?:\([^)\s]*\))?[\s\u3000]+/;
/** 可交给运行器的入站图：inbound/ 直系文件（杜绝 `..`、子目录、`gen/`、`browser/`）。 */
const SAFE_INBOUND_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;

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

/** `/coding` 进程级单飞锁表（路由器缺省用）。 */
export function sharedCodingInFlight(): Set<string> {
  return defaultInFlight;
}

/** 原子单飞：同一 chatKey 同时只跑一条 `/coding`；已占用返回 false（调用方经 outbox 回 coding_in_flight）。 */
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

/** `/coding` 独立的进程级冷却表（与 `/截图` / `/avscan` 的表互不影响）。 */
export function sharedCodingCooldown(): CodingCooldown {
  return sharedCooldownTable;
}

/** 单测隔离用：换一张干净的共享表（可注入时钟）。 */
export function resetSharedCodingCooldownForTest(now?: () => number): void {
  sharedCooldownTable = createScreenshotCooldown(now);
}

/* ───────────── 依赖 ───────────── */

/** 宿主注入（runtime 只做懒取值装配）：热配置 / 会话存储 / 模型链 / 渲染 / 表情回应 / 用量记账。 */
export interface CodingHostDeps {
  /** 懒取值 `coding` 热配置（enabled / cooldownSeconds / idleResetMinutes / defaultTheme）。 */
  readonly config: () => CodingConfig;
  readonly store: CodingSessionStore;
  /** chatKey → coding 角色候选链（已去重）。 */
  readonly candidatesOf: (chatKey: string) => readonly SubagentModelRef[];
  readonly models: SubagentModels & { readonly supportsImage?: (ref: SubagentModelRef) => boolean };
  readonly mediaRoot: string;
  readonly agentsRoot?: string;
  /** 懒取值：coding 沙盒客户端（未配 SANDBOX_URL 即 undefined → 五件套工具调用回 sandbox_unavailable）。 */
  readonly sandboxClientOf?: () => SandboxClient | undefined;
  readonly browserEnabled?: () => boolean;
  /** 懒取值：浏览器侧车客户端（未配 BROWSER_SERVER_URL 即 undefined）。 */
  readonly browserClientOf?: () => BrowserClient | undefined;
  readonly browserChainOf?: (chatKey: string) => readonly SubagentModelRef[];
  readonly visionModel?: SubagentModelRef;
  readonly visionFallbacks?: readonly SubagentModelRef[];
  readonly searchKey?: string;
  readonly geminiSearch?: GeminiSearchConfig;
  readonly xSearchProxy?: string;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly extraSecrets?: readonly string[];
  /** Markdown 卡片渲染（RENDERER_URL 未配置时为 undefined：降级纯文本）。 */
  readonly renderMarkdownCard?: MarkdownCardRenderer;
  /** 表情状态灯：平台无 react 能力或不支持时为 undefined，调用失败静默忽略。 */
  readonly reactToMessage?: (chatKey: string, messageId: string, emojiId: string) => Promise<void>;
  readonly recordUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  readonly inFlight?: Set<string>;
  readonly cooldown?: CodingCooldown;
  readonly now?: () => number;
  /** 测试注入：替换默认 runCodingTurn。 */
  readonly runCodingTurn?: (input: RunCodingTurnInput) => Promise<RunCodingTurnResult>;
}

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

/** 把运行器错误码映射成 messages.md 里的用户可见原因（不外泄上游错误文本）。 */
function reasonKeyOf(error: string | undefined): CodingReasonKey {
  switch (error) {
    case "timeout":
      return "coding_reason_timeout";
    case "max_steps":
      return "coding_reason_max_steps";
    case "aborted":
      return "coding_reason_aborted";
    case "model_missing":
      return "coding_reason_model_missing";
    default:
      return "coding_reason_unknown";
  }
}

function safeInboundRefs(refs: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const ref of refs ?? []) {
    if (typeof ref === "string" && SAFE_INBOUND_REF_RE.test(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/** 首段已早发时算出还要补发的剩余正文：首段与清洗全文一致则不补发；对不上则整段重发（宁可重复也不丢回答）。 */
export function remainderAfterLead(sanitizedPlainText: string, leadSentText: string | undefined): string {
  const full = sanitizedPlainText.trim();
  if (!full) return "";
  if (leadSentText === undefined) return full;
  if (full === leadSentText.trim()) return "";
  if (full.startsWith(leadSentText.trim())) return full.slice(leadSentText.trim().length).trim();
  return full;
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
    prompt = quotedText ? "请分析这条引用消息" : "请分析这张图";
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

  let lastEmoji: string | undefined;
  const setLight = async (phase: CodingPhase): Promise<void> => {
    if (!deps.reactToMessage || msg.messageId === undefined) return;
    const emoji = resolveQqEmojiInput(CODING_STATUS_EMOJIS[phase]);
    if (!emoji || emoji.id === lastEmoji) return;
    lastEmoji = emoji.id;
    try {
      await deps.reactToMessage(msg.chatKey, String(msg.messageId), emoji.id);
    } catch {
      // 状态灯只是观感：平台无能力 / 调用失败一律静默忽略
    }
  };

  const snapshot = deps.store.prepareTurn(msg.chatKey, config.idleResetMinutes * 60_000);
  let leadText: string | undefined;
  try {
    await setLight("thinking");
    const sandboxClient = deps.sandboxClientOf?.();
    const browserClient = deps.browserClientOf?.();
    const result = await (deps.runCodingTurn ?? defaultRunCodingTurn)({
      chatKey: msg.chatKey,
      scopeKey: snapshot.scopeKey,
      prompt,
      ...(ownImages.length > 0 ? { ownImages } : {}),
      ...(quoted && (quotedText || quotedImages.length > 0)
        ? { quoted: { ...(quoted.nickname ? { sender: quoted.nickname } : {}), ...(quotedText ? { text: quotedText } : {}), ...(quotedImages.length > 0 ? { images: quotedImages } : {}) } }
        : {}),
      history: snapshot.messages,
      candidates: deps.candidatesOf(msg.chatKey),
      models: deps.models,
      prompts: fish.prompts,
      ...(deps.agentsRoot ? { agentsRoot: deps.agentsRoot } : {}),
      mediaRoot: deps.mediaRoot,
      ...(sandboxClient ? { sandboxClient } : {}),
      ...(deps.browserEnabled ? { browserEnabled: deps.browserEnabled() } : {}),
      ...(browserClient ? { browserClient } : {}),
      ...(deps.browserChainOf ? { browserChain: deps.browserChainOf(msg.chatKey) } : {}),
      ...(deps.visionModel ? { visionModel: deps.visionModel } : {}),
      ...(deps.visionFallbacks !== undefined ? { visionFallbacks: deps.visionFallbacks } : {}),
      ...(deps.searchKey !== undefined ? { searchKey: deps.searchKey } : {}),
      ...(deps.geminiSearch ? { geminiSearch: deps.geminiSearch } : {}),
      ...(deps.xSearchProxy !== undefined ? { xSearchProxy: deps.xSearchProxy } : {}),
      ...(deps.modelCircuit ? { modelCircuit: deps.modelCircuit } : {}),
      ...(deps.extraSecrets !== undefined ? { extraSecrets: deps.extraSecrets } : {}),
      ...(signal ? { signal } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      onPhase: (phase) => setLight(phase),
      onLeadParagraph: async (text) => {
        leadText = text;
        await fish.enqueue(conv.id, {
          items: [text],
          quote: true,
          ...(msg.messageId !== undefined ? { quoteId: msg.messageId, quoteForce: true } : {}),
          at: now(),
          key: `${keyBase}-lead`,
        });
        await deps.drainLoop();
      },
    });
    if (deps.recordUsage && result.usage.length > 0) deps.recordUsage(msg.chatKey, result.usage, "coding");
    if (signal?.aborted || result.status === "aborted") return "[coding-aborted]";
    if (result.status !== "ok") {
      if (!isMaster) cooldown.clear?.(cooldownKey);
      await setLight("error");
      if (result.error === "empty_answer") return reply({ key: "coding_empty" }, keyBase);
      return reply({ key: "coding_failed", vars: { reason: codingReceipt(messages, { key: reasonKeyOf(result.error) }) } }, keyBase);
    }
    deps.store.commitTurn(msg.chatKey, snapshot.epoch, result.appendedMessages);

    const remainder = remainderAfterLead(result.sanitizedPlainText, result.leadSentText ?? leadText);
    if (result.shouldRenderCard && deps.renderMarkdownCard) {
      await setLight("rendering");
      try {
        // 卡片与降级纯文本同一道链接白名单：未核验的第三方 URL 不进渲染端（沙盒产图相对路径与代码块结构不受影响）
        const cardMarkdown = filterUnverifiedUrls(result.fullMarkdown, codingAllowedUrlSet([prompt, quotedText].join("\n"), result.verifiedUrls));
        const rendered = await deps.renderMarkdownCard(
          { markdown: cardMarkdown, theme: config.defaultTheme, images: result.inlineImages },
          signal,
        );
        if (signal?.aborted) return "[coding-aborted]";
        await fish.enqueue(conv.id, {
          items: [],
          media: rendered.mediaRef,
          quote: false,
          ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
          at: now(),
          key: `${keyBase}-card`,
        });
        await deps.drainLoop();
        await setLight("done");
        return "[coding]";
      } catch (err) {
        // 外部 abort：零入队；其余（未配置 / 401 / 413 / 429 / 503 / 超时 / 非 PNG）一律降级纯文本
        if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) return "[coding-aborted]";
      }
    }
    if (remainder) await fish.enqueue(conv.id, {
      items: [remainder],
      quote: leadText === undefined,
      ...(leadText === undefined && msg.messageId !== undefined ? { quoteId: msg.messageId, quoteForce: true } : {}),
      at: now(),
      key: `${keyBase}-text`,
    });
    await deps.drainLoop();
    await setLight("done");
    // 首段已早发过：出站收口标记；否则单条纯文本时把文本原样返回（便于日志 / 测试断言）
    return leadText === undefined && remainder ? remainder : "[coding]";
  } catch (err) {
    if (!isMaster) cooldown.clear?.(cooldownKey);
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) return "[coding-aborted]";
    await setLight("error");
    return reply({ key: "coding_failed", vars: { reason: codingReceipt(messages, { key: reasonKeyOf(err instanceof Error ? err.message : undefined) }) } }, keyBase);
  } finally {
    deps.store.releaseTurn(msg.chatKey, snapshot.epoch);
  }
}
