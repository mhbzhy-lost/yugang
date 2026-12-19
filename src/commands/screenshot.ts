/**
 * 机械 `/截图` 命令（Phase 2 · Task 4）：QQ 群聊消息截图的入口 A（入口 B 是主鱼工具 screenshot_messages）。
 *
 * 权限闸与平台 fail-closed（Review Focus #4）：
 *  - 仅 QQ 群聊（`platformOfChatKey(chatKey) === "qq" && isGroupChatKey(chatKey)`），私聊 / 微信 / 未知会话一律不放行；
 *  - 主人任意 QQ 群可用；非主人仅 SCREENSHOT_GROUPS 白名单群（集合为空 = 任意 QQ 群）；
 *  - 非主人受群级冷却 `screenshot.cooldownSeconds`，主人豁免；同群在途由共享单飞锁拒绝（回进行中提示）。
 * 语法：/截图 [条数] [浅色|深色|暗色|light|dark]（别名 /screenshot）。引用回复时以被引消息为锚点（缺省 1 条），否则截最近若干条
 * （缺省 5 条）并剔除命令自身。命中后路由器同步 scrub recent（在 await conversationFor 之前，命令原文不进云端），本模块只负责
 * 校验参数 → 渲染 → 严格按 `OutboundPayload.media: string` 入 outbox → drainLoop；所有回执经 fish.enqueue，绝不直接 emit。
 */
import type { Conversation } from "@earendil-works/pi-durable";
import { renderTemplate } from "../prompt/index.ts";
import { isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import type { Fish } from "../harness.ts";
import type { ScreenshotConfig } from "../fish-config.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import { ScreenshotInFlightError, type RenderQqScreenshot, type ScreenshotRequest } from "../screenshot/index.ts";
import { ScreenshotFetchError } from "../screenshot/fetch-messages.ts";
import { ScreenshotRenderError } from "../screenshot/client.ts";

/** 不带条数且无引用锚点时默认截最近几条。 */
export const SCREENSHOT_COMMAND_DEFAULT_COUNT = 5;
export const SCREENSHOT_COUNT_MAX = 50;

const COMMAND_RE = /^\/(?:截图|screenshot)(?=$|[\s\u3000])/i;
const THEME_WORDS: Readonly<Record<string, "light" | "dark">> = Object.freeze({
  "浅色": "light",
  light: "light",
  "深色": "dark",
  "暗色": "dark",
  dark: "dark",
});

export interface ScreenshotCommandArgs {
  count?: number;
  theme?: "light" | "dark";
  /** 第一个无法识别的参数（回用法提示）。 */
  invalid?: string;
}

/**
 * 解析 /截图（别名 /screenshot，大小写不敏感，命令名后须为空白或结束）：
 * `/截图` | `/截图 <N>` | `/截图 <N> <主题>` | `/截图 <主题>`；主题词：浅色 / light、深色 / 暗色 / dark。
 * N 须为 1..50 的整数（超出上限或非数字回 invalid，由服务端再按 maxMessages 夹紧）。非本命令返回 null。
 */
export function parseScreenshotCommand(text: string): ScreenshotCommandArgs | null {
  const match = COMMAND_RE.exec(text);
  if (!match) return null;
  const body = text.slice(match[0].length).trim();
  if (body === "") return {};
  const tokens = body.split(/[\s\u3000]+/).filter(Boolean);
  const out: ScreenshotCommandArgs = {};
  for (const token of tokens) {
    const theme = THEME_WORDS[token.toLowerCase()];
    if (theme !== undefined && out.theme === undefined) {
      out.theme = theme;
      continue;
    }
    if (/^\d{1,3}$/.test(token) && out.count === undefined) {
      const n = Number(token);
      if (n < 1 || n > SCREENSHOT_COUNT_MAX) return { invalid: token };
      out.count = n;
      continue;
    }
    return { invalid: token };
  }
  return out;
}

/**
 * 权限闸：仅 QQ 群聊；主人任意 QQ 群放行；非主人需群 ∈ allowedGroups（集合为空 = 任意 QQ 群）。
 * 不读取消息上的 platform 字段——以 chatKey 为准，chatKey 与声明平台不一致时按 chatKey fail-closed。
 */
export function screenshotCommandAllowed(
  ctx: Pick<ChannelMessage, "chatKey" | "userId" | "groupId">,
  allowedGroups: ReadonlySet<string>,
  master: string | MasterMap,
): boolean {
  const platform = platformOfChatKey(ctx.chatKey);
  if (platform !== "qq" || !isGroupChatKey(ctx.chatKey)) return false;
  const id = String(ctx.userId ?? "");
  if (id && isMasterUserOn(master, platform, id)) return true;
  const gid = String(ctx.groupId ?? "");
  if (!gid) return false;
  return allowedGroups.size === 0 || allowedGroups.has(gid);
}

/** 群级冷却表（非主人；主人不经此表）。 */
export interface ScreenshotCooldown {
  /** 距解冻还剩多少秒（向上取整，≥1）；0 表示可发。 */
  remainingSeconds: (groupId: string, cooldownSeconds: number) => number;
  mark: (groupId: string) => void;
}

export function createScreenshotCooldown(now: () => number = Date.now): ScreenshotCooldown {
  const lastAt = new Map<string, number>();
  return {
    remainingSeconds: (groupId, cooldownSeconds) => {
      if (!(cooldownSeconds > 0)) return 0;
      const last = lastAt.get(groupId);
      if (last === undefined) return 0;
      const remain = last + cooldownSeconds * 1000 - now();
      return remain > 0 ? Math.ceil(remain / 1000) : 0;
    },
    mark: (groupId) => {
      lastAt.set(groupId, now());
    },
  };
}

export interface ScreenshotCommandDeps {
  getFish: () => Fish;
  master: string | MasterMap;
  screenshotGroups: ReadonlySet<string>;
  /** 懒取值 `screenshot` 热配置（缺省按 SCREENSHOT_DEFAULTS）。 */
  config?: () => ScreenshotConfig;
  /** 未配置（undefined）即视为渲染服务未接入：回未配置提示。 */
  render?: RenderQqScreenshot;
  groupNameOf?: (chatKey: string) => string | undefined;
  drainLoop: () => Promise<void>;
  cooldown?: ScreenshotCooldown;
  now?: () => number;
}

export interface ScreenshotCommandContext {
  msg: ChannelMessage;
  conv: Conversation;
  args: ScreenshotCommandArgs;
  /** 幂等键后缀（路由器传 messageId）。 */
  cmdKey: string;
  /** 停机 / 上层取消信号，透传到渲染。 */
  signal?: AbortSignal;
}

const DEFAULT_CONFIG: ScreenshotConfig = { enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" };

/** 把 ScreenshotFetchError / ScreenshotRenderError 的稳定机器码带进失败提示；其它异常只给泛化码（不外泄内部错误文本）。 */
function errorCodeOf(err: unknown): string {
  if (err instanceof ScreenshotFetchError) return err.message;
  if (err instanceof ScreenshotRenderError) return err.code;
  return "screenshot_failed";
}

/**
 * 执行 /截图：参数 / 开关 / 配置 / 冷却校验 → renderQqScreenshot → outbox。
 * 返回回执文本（与其它机械命令一致：`[screenshot]` 表示已入队纯图）。
 */
export async function runScreenshotCommand(ctx: ScreenshotCommandContext, deps: ScreenshotCommandDeps): Promise<string> {
  const { msg, conv, args, cmdKey } = ctx;
  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const now = deps.now ?? Date.now;
  const reply = async (text: string, key: string): Promise<string> => {
    await fish.enqueue(conv.id, {
      items: [text],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key,
    });
    await deps.drainLoop();
    return text;
  };

  if (args.invalid !== undefined) return reply(messages["cmd_screenshot_usage"], `cmd-screenshot:${cmdKey}`);

  const config = deps.config?.() ?? DEFAULT_CONFIG;
  if (!config.enabled) return reply(messages["cmd_screenshot_disabled"], `cmd-screenshot:${cmdKey}`);
  const render = deps.render;
  if (!render) return reply(messages["cmd_screenshot_unconfigured"], `cmd-screenshot:${cmdKey}`);

  // 冷却只限非主人（主人豁免，也不占用群友的冷却窗口）
  const isMaster = isMasterUserOn(deps.master, platformOfChatKey(msg.chatKey), msg.userId);
  const groupId = String(msg.groupId ?? "");
  const cooldown = deps.cooldown ?? defaultCooldown;
  if (!isMaster) {
    const remain = cooldown.remainingSeconds(groupId, config.cooldownSeconds);
    if (remain > 0) {
      return reply(renderTemplate(messages["cmd_screenshot_cooldown"], { seconds: String(remain) }), `cmd-screenshot:${cmdKey}`);
    }
  }

  const anchorId = msg.quoted?.id ?? msg.replyIds[0];
  const request: ScreenshotRequest = {
    groupId,
    ...(anchorId ? { anchorMessageId: anchorId } : {}),
    ...(msg.messageId !== undefined ? { excludeMessageId: msg.messageId } : {}),
    count: args.count ?? (anchorId ? 1 : SCREENSHOT_COMMAND_DEFAULT_COUNT),
    theme: args.theme ?? config.defaultTheme,
    ...(deps.groupNameOf ? { groupName: deps.groupNameOf(msg.chatKey) } : {}),
  };

  let result;
  try {
    result = await render(request, ctx.signal);
  } catch (err) {
    if (err instanceof ScreenshotInFlightError) return reply(messages["cmd_screenshot_busy"], `cmd-screenshot:${cmdKey}`);
    return reply(renderTemplate(messages["cmd_screenshot_failed"], { code: errorCodeOf(err) }), `cmd-screenshot:${cmdKey}`);
  }
  if (!isMaster) cooldown.mark(groupId);

  const payload: OutboundPayload = {
    items: [],
    media: result.mediaRef,
    quote: false,
    ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
    at: now(),
    key: `cmd-screenshot:${cmdKey}`,
  };
  await fish.enqueue(conv.id, payload);
  if (result.truncated) {
    await fish.enqueue(conv.id, { items: [messages["cmd_screenshot_truncated"]], quote: false, at: now(), key: `cmd-screenshot-note:${cmdKey}` });
  }
  await deps.drainLoop();
  return "[screenshot]";
}

// 进程级默认冷却表：/截图 是无状态函数式命令，冷却必须跨调用保持
const defaultCooldown = createScreenshotCooldown();
