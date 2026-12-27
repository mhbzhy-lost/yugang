/**
 * 工具面的权限分层（与 AGENTS.md §2 / §3 保持一致，唯一事实源）：
 *  - `MASTER_ONLY_TOOL_NAMES`：主人专属工具——配有主人才注册，入口执行期再核 `isTriggeredByMaster`；
 *  - `PRIVATE_ONLY_TOOL_NAMES`：仅私聊可见的工具——群聊 / worker / 未知会话经 `sessionToolChangeFor`
 *    在建会话时静态剔除（`{ remove: [configReg] }`，零加载，不靠提示词）；
 *  - `GROUP_ONLY_TOOL_NAMES`：仅群聊可见的工具（2026-12-16 工具面瘦身 §2.5）——私聊建会话时静态剔除
 *    （`{ remove: [...groupOnlyRegs] }`），私聊只留 13 个（2026-12-22 主鱼瘦身：五件套 read / write / edit / grep / bash 下沉为
 *    子代理内部包、新增群聊与私聊共用的 dispatch_coding；2026-12-17 表情包管理改造 Wave 0：dispatch_meme_ingest 开放给主人私聊，移出本集合；
 *    2026-12-22 回溯瘦身：meme 下沉为子代理内部包、watch 迁出为 /关注 机械命令、新增群聊与私聊共用的 recall_messages，私聊仍 13 个）。
 *    screenshot_messages（2026-12-19 Phase 2 消息截图）按宿主是否注入渲染服务按需注册，注册时群聊 15 个；
 *    react（2026-12-21 恢复的贴表情工具）对群聊与私聊共用，不在任何一个隔离集合里。
 *    （2026-12-21 清理：dispatch_repo 工具包与 repo 子代理内核、dispatch_sandbox 与独立 sandbox 子代理均已整目录删除。）
 *
 * 主鱼工具面是全静态 eager（无 deferred / tool_search / tool_catalog）：每个会话能看到的工具
 * 完全由建会话时落盘的 `AgentDoc.tools` 决定，启动对齐与私聊 `/new` 也都复用同一口径。
 */
import type { AgentChange, ToolRegistration } from "@earendil-works/pi-durable";
import { isPrivateChatKey } from "../channel/address.ts";

/**
 * 主人专属工具集合：配有主人才注册，入口同步核 isTriggeredByMaster。
 *  - restart 已并入 config（action=restart），随 config 走「主人 + 私聊」双闸；
 *  - dispatch_meme_ingest 不在此列：配了主人或 gifAutoCollect 开启时全员可见，由入口双态硬闸（fromInbox / 非本轮动图必须主人）管控。
 * 旧 tree 已删除、meme_add / meme_import 下沉为子代理内核（loader 的 SUBAGENT_INTERNAL_TOOL_PACKAGES）；read / write / edit / grep / bash 五件套（无网 sidecar 沙盒）已于 2026-12-22 同样下沉，主鱼只经 dispatch_* 派单触达；
 * restart / dispatch_repo 等历史停用包已于 2026-12-21 删除；react 于同日恢复为共用工具（主人与群友都能贴表情，
 * 微信等无表情回应能力的平台由 capabilitiesOf 显式拒绝）。
 */
export const MASTER_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "config",
]);

/**
 * 仅私聊可见的工具：群聊会话（含 worker / 未知键）建会话时按注册对象静态剔除，模型零加载。
 * config 同时属于主人专属集合：群聊会话里先被「主人 + 私聊」双闸拦下（静态剔除只是更早一层）。
 */
export const PRIVATE_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(["config"]);

/**
 * 仅群聊可见的工具（3 个）：私聊建会话时按注册对象静态剔除。
 *  - remind：主人在群里点名群友，私聊没有对象（特别关注名单已于 2026-12-22 迁出为 /关注 机械命令）；
 *  - dispatch_research（含 EH 薄分流）：重活派单面向群聊场景；
 *  - screenshot_messages：只能截当前 QQ 群的聊天记录，私聊没有对象（按需注册，未注入渲染服务时不在注册面）；
 *  - dispatch_meme_ingest 不在此列（2026-12-17 表情包管理改造 Wave 0）：主人私聊可派表情入库（Meme Manager），
 *    群聊非主人仍由入口双态硬闸（gifAutoCollect + 本轮围栏凭据）管控。
 */
export const GROUP_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([]);

/**
 * 群聊主鱼（零人格 Brain）唯一可见的纯认知工具面（2026-12-27 Brain → Speaker 改造 Task 6）：
 * 群聊发言权全部交给零工具 Speaker，主鱼不再持有 say_* / react；worker / 未知键同样 fail-closed 只留这 4 个。
 */
export const GROUP_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_stream",
  "grep_stream",
  "look",
  "video",
  "dispatch",
  "submit_situation_brief",
]);

/**
 * 好友白名单私聊允许保留的工具集合（8 个）：基础聊天（5）+ 理解（2）+ 统一派单（1，仅 `/chat-draw` 开启时走本地快通道），
 * 静态剔除 config（零加载）。
 */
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
 *  - 主人私聊（isMasterPrivate !== false）：剔除群聊专属注册对象与 submit_situation_brief，其余保留（含 config）；
 *  - 好友白名单私聊（isMasterPrivate === false）：仅保留 FRIEND_PRIVATE_ALLOWED_TOOL_NAMES（9 个），其余全部剔除；
 *  - 群聊、worker 或任何非私聊 / 未知 chatKey：一律 fail-closed 只保留 GROUP_ALLOWED_TOOL_NAMES，
 *    绝不把运维配置工具或出口工具泄露给群聊与未知会话。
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
      if (
        GROUP_ONLY_TOOL_NAMES.has(tool.name) ||
        tool.name === "read_stream" ||
        tool.name === "grep_stream" ||
        tool.name === "submit_situation_brief"
      ) {
        groupOnlyRegs.push(tool);
      }
    }
    if (groupOnlyRegs.length === 0) return null;
    groupOnlyRegs.sort((a, b) => a.name.localeCompare(b.name));
    return { remove: groupOnlyRegs };
  }
  const privateOnlyRegs: ToolRegistration[] = [];
  for (const tool of registered.values()) {
    if (!GROUP_ALLOWED_TOOL_NAMES.has(tool.name)) privateOnlyRegs.push(tool);
  }
  privateOnlyRegs.sort((a, b) => a.name.localeCompare(b.name));
  return { remove: privateOnlyRegs };
}
