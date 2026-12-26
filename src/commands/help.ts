/**
 * `/help`（别名 `/帮助`）闸前机械命令：按当前场景（主人私聊 / 好友白名单私聊 / 白名单群聊）
 * 动态渲染该场景实际可用的机械指令与主鱼能力；非白名单陌生私聊与非白名单群聊一律静默（null）。
 */
import { isGroupChatKey, isMasterUserOn, isPrivateChatKey, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { renderTemplate } from "../prompt/index.ts";
import { drawCommandAllowed } from "./draw.ts";
import { screenshotCommandAllowed } from "./screenshot.ts";
import { ehCommandAllowed } from "./eh.ts";
import { avscanCommandAllowed } from "./avscan.ts";
import { codingCommandAllowed } from "./coding.ts";

const HELP_CMD_RE = /^\/(?:help|帮助)$/i;

/** `/help` 对非主人的默认按会话冷却秒数（主人豁免，防群友连发刷屏）。 */
export const HELP_DEFAULT_COOLDOWN_SECONDS = 30;

export type HelpCooldown = Map<string, number>;

const SHARED_HELP_COOLDOWN: HelpCooldown = new Map();

export function sharedHelpCooldown(): HelpCooldown {
  return SHARED_HELP_COOLDOWN;
}

/** 非主人冷却检查并记账：返回 true 表示放行，false 表示仍在冷却期内应静默忽略。 */
export function tryConsumeHelpCooldown(
  chatKey: string,
  cooldown: HelpCooldown,
  cooldownSeconds: number = HELP_DEFAULT_COOLDOWN_SECONDS,
  nowMs: number = Date.now(),
): boolean {
  if (cooldownSeconds <= 0) return true;
  const last = cooldown.get(chatKey);
  if (last !== undefined && nowMs - last < cooldownSeconds * 1000) return false;
  cooldown.set(chatKey, nowMs);
  return true;
}

export function isHelpCommand(text: string): boolean {
  return HELP_CMD_RE.test(text.trim());
}

export interface HelpCommandContext {
  readonly msg: ChannelMessage;
  readonly master: string | MasterMap;
  readonly isFriendPrivate?: (chatKey: string) => boolean;
  /** 白名单群 ID 集合（空集 = 任意群放行；undefined = 不按群集合放行，仅主人可用）。 */
  readonly allowedGroups?: ReadonlySet<string>;
  readonly drawGroups: ReadonlySet<string>;
  readonly screenshotGroups: ReadonlySet<string>;
  readonly ehGroups: ReadonlySet<string>;
  readonly avscanGroups: ReadonlySet<string>;
  readonly codingGroups: ReadonlySet<string>;
  readonly chatDrawGroups?: ReadonlySet<string>;
  readonly messages: Readonly<Record<string, string | undefined>>;
}

export function helpCommandAllowed(ctx: Omit<HelpCommandContext, "messages">): boolean {
  const { msg, master, isFriendPrivate, allowedGroups } = ctx;
  const platform = platformOfChatKey(msg.chatKey);
  if (isMasterUserOn(master, platform, msg.userId)) return true;
  if (isPrivateChatKey(msg.chatKey)) {
    return isFriendPrivate?.(msg.chatKey) === true;
  }
  if (isGroupChatKey(msg.chatKey)) {
    if (allowedGroups === undefined) return false;
    if (allowedGroups.size === 0) return true;
    return msg.groupId !== undefined && allowedGroups.has(String(msg.groupId));
  }
  return false;
}

export function renderHelpText(ctx: HelpCommandContext): string {
  const { msg, master, messages } = ctx;
  const platform = platformOfChatKey(msg.chatKey);
  const isMaster = isMasterUserOn(master, platform, msg.userId);
  const isPrivate = isPrivateChatKey(msg.chatKey);

  const lines: string[] = [];

  if (isPrivate && isMaster) {
    const commands = [
      "/help",
      "/new",
      "/人格（或 /查询可用人格、/切换人格 <名>）",
      "/记忆",
      "/压缩",
      "/开看图",
      "/关看图",
      "/chat-draw",
      "/draw",
      "/draw-direct",
      "/meta",
      "/eh",
      "/avscan",
      "/coding",
      "/download",
    ].join("、");
    const capabilities = "聊天、语音、表情包、识图、看视频、历史回溯、画图、编程沙盒、表情库管理、运维配置（config）";
    lines.push(messages["help_scene_master_private"] ?? "");
    lines.push(renderTemplate(messages["help_commands_line"] ?? "{{commands}}", { commands }));
    lines.push(renderTemplate(messages["help_capabilities_line"] ?? "{{capabilities}}", { capabilities }));
    return lines.filter(Boolean).join("\n");
  }

  if (isPrivate) {
    const commands = ["/help", "/new（清空本私聊重新开始）", "/人格（查可用人格）", "/人格 <名>（切换人格）", "/chat-draw（开/关聊图模式）"].join("、");
    const capabilities = "聊天、语音、表情包、识图、看视频、历史回溯、随聊配图（/chat-draw）";
    lines.push(messages["help_scene_friend_private"] ?? "");
    lines.push(renderTemplate(messages["help_commands_line"] ?? "{{commands}}", { commands }));
    lines.push(renderTemplate(messages["help_capabilities_line"] ?? "{{capabilities}}", { capabilities }));
    return lines.filter(Boolean).join("\n");
  }

  // 群聊场景：按本群实际白名单动态拼出可用指令
  const groupCommands = ["/help"];
  if (drawCommandAllowed(msg.userId, msg.groupId, master, Array.from(ctx.drawGroups), platform)) {
    groupCommands.push("/draw");
  }
  if (screenshotCommandAllowed(msg, ctx.screenshotGroups, master)) {
    groupCommands.push("/截图");
  }
  if (ehCommandAllowed(msg.userId, msg.groupId, master, ctx.ehGroups, platform)) {
    groupCommands.push("/eh");
  }
  if (avscanCommandAllowed(msg, ctx.avscanGroups, master)) {
    groupCommands.push("/avscan");
  }
  if (codingCommandAllowed(msg, master, ctx.codingGroups)) {
    groupCommands.push("/coding");
  }
  if (isMaster || (msg.groupId !== undefined && ctx.chatDrawGroups?.has(String(msg.groupId)) === true)) {
    groupCommands.push("/chat-draw");
  }
  const capabilities = "@ 必答与自由插话、聊天、语音、表情包、识图、看视频、历史回溯、画图、调研、编程沙盒";
  lines.push(messages["help_scene_group"] ?? "");
  lines.push(renderTemplate(messages["help_commands_line"] ?? "{{commands}}", { commands: groupCommands.join("、") }));
  lines.push(renderTemplate(messages["help_capabilities_line"] ?? "{{capabilities}}", { capabilities }));

  if (isMaster) {
    const extra = ["/人格（查/切）", "/关注", "/取消关注", "/关注列表", "/压缩", "/开看图", "/关看图", "/draw-direct", "/meta", "/download"].join("、");
    lines.push(renderTemplate(messages["help_master_extra_line"] ?? "{{commands}}", { commands: extra }));
  }

  return lines.filter(Boolean).join("\n");
}
