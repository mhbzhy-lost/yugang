/**
 * 工具面的权限分层（唯一事实源）：
 *  - `MASTER_ONLY_TOOL_NAMES`：主人专属工具（config）——配有主人才注册，执行期再核 `isTriggeredByMaster`；
 *  - `PRIVATE_ONLY_TOOL_NAMES`：仅私聊可见工具（config）；
 *  - `GROUP_ONLY_TOOL_NAMES`：仅群聊可见工具（read_link）——私聊建会话时静态剔除；
 *  - `GROUP_ALLOWED_TOOL_NAMES`：群聊 Speaker 唯一可见的 7 个纯社交与感官工具（4 出口 + 3 感官），
 *    彻底隔离 dispatch / say_media / config 与一切后台重工具；
 *  - `FRIEND_PRIVATE_ALLOWED_TOOL_NAMES`：好友白名单私聊保留 8 工具（剔除 config 与 read_link）。
 */
import type { AgentChange, ToolRegistration } from "@earendil-works/pi-durable";
import { isPrivateChatKey } from "../channel/address.ts";

export const MASTER_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "config",
]);

export const PRIVATE_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "config",
]);

export const GROUP_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_link",
]);

/** 群聊 Speaker 严格 7 工具（4 出口 + 3 感官）：无 dispatch、无 say_media、无 config。 */
export const GROUP_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "say_words",
  "say_meme",
  "say_voice",
  "react",
  "look",
  "video",
  "read_link",
]);

/** 好友白名单私聊允许保留的工具集合（8 个）：静态剔除 config 与 read_link。 */
export const FRIEND_PRIVATE_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "say_words",
  "say_meme",
  "say_voice",
  "say_media",
  "react",
  "look",
  "video",
  "dispatch",
]);

/**
 * 会话级工具面（三态静态隔离）：
 *  - 主人私聊（isMasterPrivate !== false）：剔除群聊专属工具（read_link），其余 9 工具保留（含 config / dispatch / say_media）；
 *  - 好友白名单私聊（isMasterPrivate === false）：仅保留 FRIEND_PRIVATE_ALLOWED_TOOL_NAMES（8 个）；
 *  - 群聊、worker 或任何非私聊 / 未知 chatKey：fail-closed 只保留 GROUP_ALLOWED_TOOL_NAMES（7 个）。
 */
export function sessionToolChangeFor(
  registered: ReadonlyMap<string, ToolRegistration>,
  chatKey: string | undefined,
  options?: { readonly isMasterPrivate?: boolean },
): AgentChange["tools"] {
  if (chatKey !== undefined && isPrivateChatKey(chatKey)) {
    if (options?.isMasterPrivate === false) {
      const disallowedRegs: ToolRegistration[] = [];
      for (const tool of registered.values()) {
        if (!FRIEND_PRIVATE_ALLOWED_TOOL_NAMES.has(tool.name)) disallowedRegs.push(tool);
      }
      if (disallowedRegs.length === 0) return null;
      disallowedRegs.sort((a, b) => a.name.localeCompare(b.name));
      return { remove: disallowedRegs };
    }
    const groupOnlyRegs: ToolRegistration[] = [];
    for (const tool of registered.values()) {
      if (GROUP_ONLY_TOOL_NAMES.has(tool.name)) {
        groupOnlyRegs.push(tool);
      }
    }
    if (groupOnlyRegs.length === 0) return null;
    groupOnlyRegs.sort((a, b) => a.name.localeCompare(b.name));
    return { remove: groupOnlyRegs };
  }
  const disallowedInGroup: ToolRegistration[] = [];
  for (const tool of registered.values()) {
    if (!GROUP_ALLOWED_TOOL_NAMES.has(tool.name)) disallowedInGroup.push(tool);
  }
  disallowedInGroup.sort((a, b) => a.name.localeCompare(b.name));
  return { remove: disallowedInGroup };
}
