/**
 * `/coding` 与 `dispatch_coding` 共享的执行会话宿主层（2026-12-22 主鱼瘦身计划 Task 1）。
 *
 * 两个入口——闸前直通命令 `src/commands/coding.ts` 与主鱼派单 `src/subagents/coding/dispatch-tool.ts`——共用同一份
 * `CodingHostDeps`（同一 `CodingSessionStore` 多轮历史、同一进程级单飞锁表），由本模块统一编排「取会话起点 → 运行器
 * （状态灯 + 首段早发）→ 记账 → 写回历史 → 卡片 / 降级纯文本出站」。出站一律经调用方注入的 `deliver`（命令：
 * `fish.enqueue` + drainLoop；派单：`deliverCodingOutbound`），**绝不传 recordTranscript**：coding 回答不进主鱼
 * 上下文、不进长期记忆。
 *
 * 取消：`runCodingTurn` 返回后、`renderMarkdownCard` 返回后、每次 deliver 前都检查 `signal.aborted`，取消后零新出站。
 * 异常：运行器 / 出站异常原样上抛（`finally` 必 `releaseTurn`）；渲染抛错（非外部 abort）优雅降级为纯文本。
 * 卡片与降级纯文本同一道链接白名单：入参 Markdown 先经 `verifiedUrls` 过滤，未核验的第三方 URL 不进渲染端。
 */
import type { MarkdownCardRenderer } from "../app/screenshot-wiring.ts";
import type { BrowserClient } from "../browser/client.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import type { CodingConfig } from "../fish-config.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { PromptSet } from "../prompt/index.ts";
import { resolveQqEmojiInput } from "../screenshot/faces.ts";
import type { ScreenshotCooldown } from "../screenshot/cooldown.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import type { CodingReasonKey } from "./messages.ts";
import {
  codingAllowedUrlSet,
  filterUnverifiedUrls,
  runCodingTurn as defaultRunCodingTurn,
  type CodingPhase,
  type CodingQuotedInput,
  type RunCodingTurnInput,
  type RunCodingTurnResult,
} from "./runner.ts";
/** 已移除的 CodingSessionStore 兼容类型桩（全一次性 Worker 后不再持有跨轮历史）。 */
export type CodingSessionStore = {
  snapshot: (key: string) => unknown;
  commit: (key: string, entry: unknown) => void;
  reset: (key: string) => void;
};

/** 动态表情状态灯：阶段 → QQ 表情中文名（全部经 resolveQqEmojiInput 解析标准 id；平台无 react 能力或调用失败时静默忽略）。 */
export const CODING_STATUS_EMOJIS = Object.freeze({
  thinking: "托腮",
  tooling: "闪电",
  rendering: "茶",
  done: "OK",
  error: "晕",
} as const);

/** 可交给运行器的入站图：inbound/ 直系文件（杜绝 `..`、子目录、`gen/`、`browser/`）。 */
export const SAFE_INBOUND_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;

/* ───────────── 宿主依赖（runtime 只做懒取值装配） ───────────── */

/** 两个入口共用的宿主注入：热配置 / 会话存储 / 模型链 / 渲染 / 表情回应 / 用量记账。 */
export interface CodingHostDeps {
  /** 懒取值 `coding` 热配置（enabled / cooldownSeconds / idleResetMinutes / defaultTheme）。 */
  readonly config: () => CodingConfig;
  readonly store: CodingSessionStore;
  /** chatKey → coding 角色候选链（已去重）。 */
  readonly candidatesOf: (chatKey: string) => readonly SubagentModelRef[];
  readonly models: SubagentModels & { readonly supportsImage?: (ref: SubagentModelRef) => boolean };
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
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
  readonly cooldown?: ScreenshotCooldown;
  readonly now?: () => number;
  /** 测试注入：替换默认 runCodingTurn。 */
  readonly runCodingTurn?: (input: RunCodingTurnInput) => Promise<RunCodingTurnResult>;
}

/** 把运行器错误码映射成 messages.md 里的用户可见原因（不外泄上游错误文本）。 */
export function reasonKeyOf(error: string | undefined): CodingReasonKey {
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

export function safeInboundRefs(refs: readonly string[] | undefined): string[] {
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

/** 点一次状态灯（不去重，供 catch 路径收尾用）：平台无 react 能力或调用失败静默忽略。 */
export async function reactCodingPhase(
  deps: Pick<CodingHostDeps, "reactToMessage">,
  chatKey: string,
  messageId: number | string | undefined,
  phase: CodingPhase,
): Promise<void> {
  if (!deps.reactToMessage || messageId === undefined) return;
  const emoji = resolveQqEmojiInput(CODING_STATUS_EMOJIS[phase]);
  if (!emoji) return;
  try {
    await deps.reactToMessage(chatKey, String(messageId), emoji.id);
  } catch {
    // 状态灯只是观感：平台无能力 / 调用失败一律静默忽略
  }
}

/* ───────────── 回合编排 ───────────── */

/** 出站种类：首段早发 / Markdown 卡片 / 降级纯文本 / 失败回执。 */
export type CodingDeliverKind = "lead" | "card" | "plain" | "failure";

/**
 * 出站函数：两个入口各自实现（命令 → fish.enqueue + drainLoop；派单 → 现解析会话 + deliverCodingOutbound）。
 * 返回 `false` 表示没真发出去（如解析会话期间被取消）——宿主据此不把 lead / 卡片记为已发，并按 aborted 收口。
 */
export type CodingDeliverPayloadFn = (kind: CodingDeliverKind, payload: OutboundPayload) => Promise<boolean | void>;

/** 失败原因：运行器错误码对应的用户可见原因键，或空回答。 */
export type CodingFailureReason = CodingReasonKey | "empty_answer";

export interface CodingTurnFailure {
  readonly reason: CodingFailureReason;
  /** 运行器原始错误码（timeout / max_steps / model_missing / empty_answer …）。 */
  readonly error?: string;
}

export interface ExecuteCodingTurnInput {
  readonly chatKey: string;
  readonly prompt: string;
  readonly ownImages?: readonly string[];
  readonly quoted?: CodingQuotedInput;
  readonly recentMessages?: readonly string[];
  /**
   * 出站链接白名单的用户原话来源；派单入口必须显式传 `""`（主鱼写的 task 是模型文本，不作 URL 凭据），
   * 未传（`/coding` 直接命令）时按 `prompt` + `quoted.text` 回落。
   */
  readonly allowedUrlSourceText?: string;
  /** 停机 / 取消信号，透传到运行器与渲染；每次出站前检查。 */
  readonly signal?: AbortSignal;
  /** 出站幂等键前缀（命令：`cmd-coding:<chatKey>:<msgId>`；派单：`dispatch-coding:<chatKey>:<jobId>`）。 */
  readonly keyBase: string;
  /** 引用锚点消息（undefined 则不引用）。 */
  readonly quoteId?: number | string;
  /** 表情状态灯锚点消息（undefined 则不点灯）。 */
  readonly statusMessageId?: number | string;
  /** 卡片页脚（渲染器支持时附在卡片底部）。 */
  readonly footer?: string;
  /** 派单入口置 true：用量由协调器按 `"coding"` 统一记一次，这里不再记。 */
  readonly skipRecordUsage?: boolean;
  /** `prepareTurn` 拿到本轮 epoch 后同步回调（派单看门狗据此绑定要失效的 epoch）。 */
  readonly onEpochPrepared?: (epoch: number, scopeKey: string) => void;
  /** 运行器返回非 ok（含 aborted）时回调。 */
  readonly onTurnFailed?: (result: RunCodingTurnResult) => void;
  /** 运行器一返回就回调本回合用量（卡片渲染与最终出站之前）：最终出站异常时调用方仍能把用量落账。 */
  readonly onUsageObserved?: (usage: readonly SubagentUsageEntry[]) => void;
  /** 失败回执出站载荷（reason = empty_answer 或运行器错误码对应的原因键）。 */
  readonly failurePayloadOf?: (failure: CodingTurnFailure) => OutboundPayload;
}

export interface ExecuteCodingTurnDeps extends CodingHostDeps {
  readonly prompts: PromptSet;
  readonly deliver: CodingDeliverPayloadFn;
}

export type ExecuteCodingTurnResult =
  | {
      readonly status: "delivered";
      readonly kind: "card" | "plain";
      readonly usage: readonly SubagentUsageEntry[];
      readonly epoch: number;
      /** 卡片：降级用的清洗纯文本剩余；纯文本：实际发出的文本（可能为空串 = 首段已覆盖全文）。 */
      readonly text: string;
      readonly leadSent: boolean;
    }
  | {
      readonly status: "failed";
      readonly usage: readonly SubagentUsageEntry[];
      readonly epoch: number;
      readonly error?: string;
      /** 实际交给 deliver 的失败回执（缺省 = 调用方没给 failurePayloadOf）。 */
      readonly failure?: OutboundPayload;
    }
  | {
      readonly status: "aborted";
      readonly usage: readonly SubagentUsageEntry[];
      readonly epoch: number;
    };

/**
 * 跑一个 coding 回合并出站：`prepareTurn`（闲置到期自动开新帖并销毁旧沙盒）→ 运行器（状态灯 thinking / tooling 由运行器回调驱动，
 * 首段早发以 `-lead` 键出站）→ 成功写回历史；卡片（`shouldRenderCard` 且渲染器可用）经 `renderMarkdownCard` 落 `screenshots/`
 * 以 `-card` 键出站；渲染器未配置或抛任何错误（除外部 abort）优雅降级为保留换行缩进的清洗纯文本（`-text`，首段已发只补发剩余正文）。
 * 运行器 / 出站异常原样上抛，`finally` 必 `releaseTurn`。
 */
export async function executeAndDeliverCodingTurn(
  input: ExecuteCodingTurnInput,
  deps: ExecuteCodingTurnDeps,
): Promise<ExecuteCodingTurnResult> {
  const { chatKey, signal } = input;
  const config = deps.config();
  const now = deps.now ?? Date.now;
  const snapshot = deps.store.prepareTurn(chatKey, config.idleResetMinutes * 60_000);
  const epoch = snapshot.epoch;
  try {
    input.onEpochPrepared?.(epoch, snapshot.scopeKey);
    if (signal?.aborted) return { status: "aborted", usage: [], epoch };

    let lastEmoji: string | undefined;
    const setLight = async (phase: CodingPhase): Promise<void> => {
      if (!deps.reactToMessage || input.statusMessageId === undefined) return;
      const emoji = resolveQqEmojiInput(CODING_STATUS_EMOJIS[phase]);
      if (!emoji || emoji.id === lastEmoji) return;
      lastEmoji = emoji.id;
      try {
        await deps.reactToMessage(chatKey, String(input.statusMessageId), emoji.id);
      } catch {
        // 状态灯只是观感：平台无能力 / 调用失败一律静默忽略
      }
    };
    const quoteId = input.quoteId;
    /** 每次出站前检查取消：取消后零新出站；底层 deliver 返回 false 视同没发。返回是否真的发了。 */
    const deliver = async (kind: CodingDeliverKind, payload: OutboundPayload): Promise<boolean> => {
      if (signal?.aborted) return false;
      const delivered = await deps.deliver(kind, payload);
      return delivered !== false;
    };

    let leadText: string | undefined;
    await setLight("thinking");
    const sandboxClient = deps.sandboxClientOf?.();
    const browserClient = deps.browserClientOf?.();
    const result = await (deps.runCodingTurn ?? defaultRunCodingTurn)({
      chatKey,
      scopeKey: snapshot.scopeKey,
      prompt: input.prompt,
      ...(input.allowedUrlSourceText !== undefined ? { allowedUrlSourceText: input.allowedUrlSourceText } : {}),
      ...(input.ownImages && input.ownImages.length > 0 ? { ownImages: input.ownImages } : {}),
      ...(input.quoted ? { quoted: input.quoted } : {}),
      ...(input.recentMessages && input.recentMessages.length > 0 ? { recentMessages: input.recentMessages } : {}),
      history: snapshot.messages,
      candidates: deps.candidatesOf(chatKey),
      models: deps.models,
      prompts: deps.prompts,
      ...(deps.agentsRoot ? { agentsRoot: deps.agentsRoot } : {}),
      mediaRoot: deps.mediaRoot,
      ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
      ...(sandboxClient ? { sandboxClient } : {}),
      ...(deps.browserEnabled ? { browserEnabled: deps.browserEnabled() } : {}),
      ...(browserClient ? { browserClient } : {}),
      ...(deps.browserChainOf ? { browserChain: deps.browserChainOf(chatKey) } : {}),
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
        const sent = await deliver("lead", {
          items: [text],
          quote: true,
          ...(quoteId !== undefined ? { quoteId, quoteForce: true } : {}),
          at: now(),
          key: `${input.keyBase}-lead`,
        });
        // 只有真发出去才记首段：否则最终出站按「首段未发」补发完整全文
        if (sent) leadText = text;
        return sent;
      },
    });
    input.onUsageObserved?.(result.usage);
    if (!input.skipRecordUsage && deps.recordUsage && result.usage.length > 0) deps.recordUsage(chatKey, result.usage, "coding");
    if (signal?.aborted || result.status === "aborted") {
      input.onTurnFailed?.(result);
      return { status: "aborted", usage: result.usage, epoch };
    }
    if (result.status !== "ok") {
      input.onTurnFailed?.(result);
      await setLight("error");
      const failure = input.failurePayloadOf?.({
        reason: result.error === "empty_answer" ? "empty_answer" : reasonKeyOf(result.error),
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
      // 取消后零出站：失败回执没真发出去就不带进结果（命令侧据此回 [coding-aborted]）
      const failureSent = failure ? await deliver("failure", failure) : false;
      return {
        status: "failed",
        usage: result.usage,
        epoch,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(failureSent ? { failure } : {}),
      };
    }
    deps.store.commitTurn(chatKey, epoch, result.appendedMessages);

    const leadSentText = result.leadSentText ?? leadText;
    const remainder = remainderAfterLead(result.sanitizedPlainText, leadSentText);
    if (result.shouldRenderCard && deps.renderMarkdownCard) {
      await setLight("rendering");
      try {
        // 卡片与降级纯文本同一道链接白名单：未核验的第三方 URL 不进渲染端（沙盒产图相对路径与代码块结构不受影响）
        const cardMarkdown = filterUnverifiedUrls(
          result.fullMarkdown,
          codingAllowedUrlSet(input.allowedUrlSourceText ?? [input.prompt, input.quoted?.text ?? ""].join("\n"), result.verifiedUrls),
        );
        const rendered = await deps.renderMarkdownCard(
          { markdown: cardMarkdown, theme: config.defaultTheme, images: result.inlineImages, ...(input.footer !== undefined ? { footer: input.footer } : {}) },
          chatKey,
          signal,
        );
        if (signal?.aborted) return { status: "aborted", usage: result.usage, epoch };
        const sent = await deliver("card", {
          items: [],
          media: rendered.mediaRef,
          quote: false,
          ...(quoteId !== undefined ? { quoteId } : {}),
          at: now(),
          key: `${input.keyBase}-card`,
        });
        if (!sent) return { status: "aborted", usage: result.usage, epoch };
        await setLight("done");
        return { status: "delivered", kind: "card", usage: result.usage, epoch, text: remainder, leadSent: leadSentText !== undefined };
      } catch (err) {
        // 外部 abort：零入队；其余（未配置 / 401 / 413 / 429 / 503 / 超时 / 非 PNG）一律降级纯文本
        if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) return { status: "aborted", usage: result.usage, epoch };
      }
    }
    let sentRemainder = true;
    if (remainder) {
      sentRemainder = await deliver("plain", {
        items: [remainder],
        quote: leadSentText === undefined,
        ...(leadSentText === undefined && quoteId !== undefined ? { quoteId, quoteForce: true } : {}),
        at: now(),
        key: `${input.keyBase}-text`,
      });
    }
    if (!sentRemainder) return { status: "aborted", usage: result.usage, epoch };
    await setLight("done");
    return { status: "delivered", kind: "plain", usage: result.usage, epoch, text: remainder, leadSent: leadSentText !== undefined };
  } finally {
    deps.store.releaseTurn(chatKey, epoch);
  }
}
