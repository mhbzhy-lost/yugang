import { formatPersonaList, getBuiltinPersona, listAvailablePersonaNames } from "./personas.ts";

export type CommandChatKind = "group" | "private";
export type ReservedSlot = "screenshot" | "coding" | "memory" | "follow";

export const HELP_COOLDOWN_MS = 30_000;
export const DRAW_USAGE_REPLY =
  "用法：/draw <自然语言描述>（本地无审查 Anima 直出，支持多轮增量精调）；发 /draw reset（或 /draw 重置 / /draw 新图）可清空本会话上下文。";
export const DRAW_DISABLED_REPLY = "本地画图总开关已关闭，暂不可用。";
export const DRAW_UNCONFIGURED_REPLY =
  "未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。";
export const DRAW_BUSY_REPLY = "当前已有画图任务进行中，请稍后再试。";
export const BUSY_REPLY = "正在忙，稍等一下再叫我";
export const NEW_GROUP_DENIED_REPLY = "/new 仅支持在私聊中使用；群聊换页请用 /压缩。";
export const NEW_SUCCESS_REPLY = "已开启全新的空白私聊会话，之前的对话已清空。";
export const COMPACT_EMPTY_REPLY = "这个会话没什么可压的";
export const META_NO_IMAGE_REPLY =
  "请引用一张 PNG 图片发 /meta，或发 PNG 图时附带 /meta，即可直接提取正向 prompt（不经过主模型）。";
export const VISION_ON_REPLY = "已开看图";
export const VISION_OFF_REPLY = "已关看图。网关视觉服务恢复后用 /开看图 重新打开";
const UNKNOWN_CMD_SUFFIX =
  "可用：/help、/查询可用人格、/切换人格 <名>、/记忆、/压缩、/new（仅私聊）、/开看图、/关看图、/截图、/coding";
const IMAGE_PLACEHOLDER_RE = /\[图片[^\]]*\]/g;
const LEADING_PREFIX_RE = /^(?:\s+|@[^\s@]+\s*|\[图片[^\]]*\]\s*)+/;

export interface CommandInput {
  readonly text: string;
  readonly chatKind: CommandChatKind;
  readonly groupId?: string;
  readonly isMaster: boolean;
  readonly isFriendPrivate?: boolean;
  readonly drawAllowed?: boolean;
  readonly bypassAllowed?: boolean;
  readonly drawEnabled?: boolean;
  readonly drawConfigured?: boolean;
  readonly drawBusy?: boolean;
  readonly helpAllowedGroups?: readonly string[];
  readonly nowMs?: number;
  readonly lastHelpAtMs?: number;
  readonly availablePersonas?: readonly string[];
  readonly sessionBusy?: boolean;
  readonly hasReplyImage?: boolean;
  readonly hasPlaceholderImage?: boolean;
}

export type CommandAction =
  | { readonly kind: "not_command" }
  | { readonly kind: "silent"; readonly reason: string }
  | { readonly kind: "reply"; readonly text: string; readonly quote?: boolean }
  | { readonly kind: "draw"; readonly prompt: string; readonly bypassAllowed: boolean }
  | { readonly kind: "draw_direct"; readonly prompt: string }
  | { readonly kind: "reserved"; readonly slot: ReservedSlot; readonly args: string }
  | {
      readonly kind: "help";
      readonly text: string;
      readonly quote: true;
      readonly updateCooldown: boolean;
    }
  | {
      readonly kind: "switch_persona";
      readonly persona: string;
      readonly reply: string;
      readonly imagePath?: string;
      readonly opener?: string;
      readonly openerQuote: false;
    }
  | { readonly kind: "new_session"; readonly reply: string }
  | { readonly kind: "compact" }
  | { readonly kind: "meta"; readonly source: "reply" | "placeholder" }
  | { readonly kind: "vision_toggle"; readonly enabled: boolean; readonly reply: string };

export function formatCompactSuccess(tokens: number, entries: number, chars: number): string {
  return `已压缩：${tokens} tokens 换成新页（原 ${entries} 条/${chars} 字）`;
}

export function isHelpCooldownActive(
  nowMs: number | undefined,
  lastHelpAtMs: number | undefined,
  cooldownMs = HELP_COOLDOWN_MS,
): boolean {
  return nowMs !== undefined && lastHelpAtMs !== undefined && nowMs - lastHelpAtMs < cooldownMs;
}

function matchCmd(trimmed: string, cmd: string): { matched: true; args: string } | null {
  if (trimmed === cmd) return { matched: true, args: "" };
  const sep = trimmed.startsWith(cmd) && /\s/.test(trimmed.charAt(cmd.length));
  return sep ? { matched: true, args: trimmed.slice(cmd.length).trim() } : null;
}

function isMetaText(trimmed: string): boolean {
  return trimmed.replace(IMAGE_PLACEHOLDER_RE, "").trim().toLowerCase() === "/meta";
}

function isGroupInList(list: readonly string[] | undefined, groupId: string | undefined): boolean {
  if (list === undefined) return false;
  if (list.length === 0) return true;
  return groupId !== undefined && list.includes(groupId);
}

function buildHelpText(input: CommandInput): string {
  const drawOk = input.isMaster || Boolean(input.drawAllowed);
  const drawLine = drawOk ? ["/draw <描述>：本地画图"] : [];
  if (input.isMaster && input.chatKind === "private") {
    return [
      "可用指令（主人私聊）：",
      "- /help（/帮助）：查看指令",
      "- /查询可用人格、/切换人格 <名>（别名 /人格）",
      "- /new：开启空白私聊会话",
      "- /压缩：强制换页压缩",
      "- /meta：提取 PNG 正向 prompt",
      "- /开看图、/关看图",
      ...drawLine.map((line) => `- ${line}`),
      "- /draw-direct、/记忆、/关注*（预留）",
    ].join("\n");
  }
  if (!input.isMaster && input.chatKind === "private" && input.isFriendPrivate) {
    return [
      "可用指令（好友私聊）：",
      "- /help（/帮助）：查看指令",
      "- /查询可用人格、/切换人格 <名>（别名 /人格）",
      "- /new：开启空白私聊会话",
    ].join("\n");
  }
  const lines = [
    "可用指令（群聊）：",
    "- /help（/帮助）：查看指令",
    ...drawLine.map((l) => `- ${l}`),
  ];
  if (input.isMaster) {
    lines.push("主人专属：/查询可用人格、/切换人格 <名>、/压缩、/meta、/开看图、/关看图");
  }
  return lines.join("\n");
}

function routePersonaQuery(available?: readonly string[]): CommandAction {
  const list = formatPersonaList(listAvailablePersonaNames(available));
  return { kind: "reply", text: `可用人格：${list}（用 /切换人格 <名> 切换）` };
}

function routePersonaSwitch(target: string, available?: readonly string[]): CommandAction {
  const names = listAvailablePersonaNames(available);
  if (!names.includes(target)) {
    return { kind: "reply", text: `没有这个人格：${target}。${formatPersonaList(names)}` };
  }
  const meta = getBuiltinPersona(target);
  const opener = meta?.hasOpener && meta.opener ? meta.opener : undefined;
  return {
    kind: "switch_persona",
    persona: target,
    reply: `切换完成，当前人格：${target}`,
    imagePath: meta?.imagePath ?? `personas/${target}.png`,
    ...(opener !== undefined ? { opener } : {}),
    openerQuote: false,
  };
}

function routePersonaOrNew(trimmed: string, input: CommandInput): CommandAction | null {
  if (matchCmd(trimmed, "/查询可用人格")) return routePersonaQuery(input.availablePersonas);
  const personaCmd = matchCmd(trimmed, "/人格") ?? matchCmd(trimmed, "/切换人格");
  if (personaCmd) {
    return personaCmd.args === ""
      ? routePersonaQuery(input.availablePersonas)
      : routePersonaSwitch(personaCmd.args, input.availablePersonas);
  }
  if (matchCmd(trimmed, "/new")) {
    if (input.chatKind === "group") return { kind: "reply", text: NEW_GROUP_DENIED_REPLY };
    if (input.sessionBusy) return { kind: "reply", text: BUSY_REPLY };
    return { kind: "new_session", reply: NEW_SUCCESS_REPLY };
  }
  return null;
}

function routeReserved(trimmed: string, input: CommandInput, slot: ReservedSlot, cmd: string) {
  const m = matchCmd(trimmed, cmd);
  if (!m) return null;
  if (!input.isMaster) return { kind: "silent", reason: "reserved_non_master" } as const;
  return { kind: "reserved", slot, args: m.args } as const;
}

export function routeCommand(input: CommandInput): CommandAction {
  const rawTrimmed = input.text.trim();
  const trimmed = rawTrimmed.replace(LEADING_PREFIX_RE, "").trim();
  const metaHit = isMetaText(trimmed);
  if (!trimmed.startsWith("/") && !metaHit) {
    return { kind: "not_command" };
  }

  // 1. /draw (case-insensitive)
  const lower = trimmed.toLowerCase();
  const drawCmd = matchCmd(lower, "/draw");
  if (drawCmd) {
    if (!input.isMaster && !input.drawAllowed) {
      return { kind: "silent", reason: "draw_forbidden" };
    }
    if (input.drawEnabled === false) return { kind: "reply", text: DRAW_DISABLED_REPLY };
    if (input.drawConfigured === false) return { kind: "reply", text: DRAW_UNCONFIGURED_REPLY };
    if (input.drawBusy) return { kind: "reply", text: DRAW_BUSY_REPLY };
    const drawArgs =
      drawCmd.args === "" ? "" : trimmed.slice(trimmed.length - drawCmd.args.length).trim();
    if (drawArgs === "") return { kind: "reply", text: DRAW_USAGE_REPLY };
    return {
      kind: "draw",
      prompt: drawArgs,
      bypassAllowed: input.isMaster || Boolean(input.bypassAllowed),
    };
  }

  // 2. /截图 (alias /screenshot) & /coding -> pass to downstream validator (do not drop non-master)
  const shotMatch = matchCmd(trimmed, "/截图") ?? matchCmd(lower, "/screenshot");
  if (shotMatch) {
    return {
      kind: "reserved",
      slot: "screenshot",
      args: trimmed.slice(trimmed.length - shotMatch.args.length).trim(),
    };
  }
  const codingMatch = matchCmd(lower, "/coding");
  if (codingMatch) {
    return {
      kind: "reserved",
      slot: "coding",
      args: trimmed.slice(trimmed.length - codingMatch.args.length).trim(),
    };
  }

  // 6. /help (/帮助)
  if (matchCmd(trimmed, "/help") || matchCmd(trimmed, "/帮助")) {
    if (input.chatKind === "group") {
      if (!input.isMaster) {
        if (!isGroupInList(input.helpAllowedGroups, input.groupId)) {
          return { kind: "silent", reason: "help_group_denied" };
        }
        if (isHelpCooldownActive(input.nowMs, input.lastHelpAtMs)) {
          return { kind: "silent", reason: "help_cooldown" };
        }
      }
      return {
        kind: "help",
        text: buildHelpText(input),
        quote: true,
        updateCooldown: !input.isMaster,
      };
    }
    if (!input.isMaster && !input.isFriendPrivate) {
      return { kind: "silent", reason: "help_private_denied" };
    }
    return { kind: "help", text: buildHelpText(input), quote: true, updateCooldown: false };
  }

  // 7. 好友私聊子集
  if (!input.isMaster && input.chatKind === "private" && input.isFriendPrivate) {
    return routePersonaOrNew(trimmed, input) ?? { kind: "silent", reason: "friend_private_subset" };
  }

  // 9. 非主人静默
  if (!input.isMaster) {
    return { kind: "silent", reason: "non_master" };
  }

  // 10. 主人专属
  const drawDirect = matchCmd(lower, "/draw-direct");
  if (drawDirect) {
    const directArgs =
      drawDirect.args === "" ? "" : trimmed.slice(trimmed.length - drawDirect.args.length).trim();
    return { kind: "draw_direct", prompt: directArgs };
  }

  if (metaHit) {
    if (input.hasReplyImage) return { kind: "meta", source: "reply" };
    if (input.hasPlaceholderImage) return { kind: "meta", source: "placeholder" };
    return { kind: "reply", text: META_NO_IMAGE_REPLY };
  }

  const memRes = routeReserved(trimmed, input, "memory", "/记忆");
  if (memRes) return memRes;

  const followMatch =
    matchCmd(trimmed, "/关注") ?? matchCmd(trimmed, "/取消关注") ?? matchCmd(trimmed, "/关注列表");
  if (followMatch) {
    return { kind: "reserved", slot: "follow", args: trimmed };
  }

  const personaOrNew = routePersonaOrNew(trimmed, input);
  if (personaOrNew) return personaOrNew;

  if (matchCmd(trimmed, "/压缩"))
    return input.sessionBusy ? { kind: "reply", text: BUSY_REPLY } : { kind: "compact" };
  if (matchCmd(trimmed, "/开看图"))
    return { kind: "vision_toggle", enabled: true, reply: VISION_ON_REPLY };
  if (matchCmd(trimmed, "/关看图"))
    return { kind: "vision_toggle", enabled: false, reply: VISION_OFF_REPLY };

  const cmdToken = trimmed.split(/\s+/)[0] ?? trimmed;
  return { kind: "reply", text: `不认识的指令：${cmdToken}。${UNKNOWN_CMD_SUFFIX}` };
}
