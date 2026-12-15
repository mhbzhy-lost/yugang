/**
 * 工具面的权限分层（与 AGENTS.md §2 / §3 保持一致，唯一事实源）：
 *  - `MASTER_ONLY_TOOL_NAMES`：主人专属工具——配有主人才注册，入口执行期再核 `isTriggeredByMaster`；
 *  - `PRIVATE_ONLY_TOOL_NAMES`：仅私聊可见的工具——群聊 / worker / 未知会话经 `sessionToolChangeFor`
 *    在建会话时静态剔除（`{ remove: [configReg] }`，零加载，不靠提示词）。
 *
 * 主鱼工具面是全静态 eager（无 deferred / tool_search / tool_catalog）：每个会话能看到的工具
 * 完全由建会话时落盘的 `AgentDoc.tools` 决定，启动对齐与私聊 `/new` 也都复用同一口径。
 */
import type { AgentChange, ToolRegistration } from "@earendil-works/pi-durable";
import { isPrivateChatKey } from "../channel/address.ts";

/**
 * 主人专属工具集合：配有主人才注册，入口同步核 isTriggeredByMaster。
 *  - dispatch_repo：仅配有主人才注册；
 *  - dispatch_meme_ingest 不在此列：配了主人或 gifAutoCollect 开启时全员可见，由入口双态硬闸（fromInbox / 非本轮动图必须主人）管控。
 * 旧 read / grep / write / tree / meme_add / meme_import 已下沉为子代理内核（loader 的 SUBAGENT_INTERNAL_TOOL_PACKAGES），不再是主鱼工具。
 */
export const MASTER_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "config",
  "restart",
  "watch",
  "dispatch_repo",
]);

/**
 * 仅私聊可见的工具：群聊会话（含 worker / 未知键）建会话时按注册对象静态剔除，模型零加载。
 * 其余主人工具（restart / watch / dispatch_repo）注册即可见，由入口执行期核主人。
 */
export const PRIVATE_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(["config"]);

/**
 * 会话级工具面：私聊返回 `null`（不落字段 → 跟随 host 全量，含 config）；群聊、worker 或任何
 * 非私聊 / 未知 chatKey 一律 fail-closed 返回 `{ remove: privateOnlyRegs }`，按注册对象引用剔除
 * （pi-durable `AgentChange.tools` 的对象形态，落盘为 `{ remove: ["config"] }`，绝不传 string[]）。
 */
export function sessionToolChangeFor(
  registered: ReadonlyMap<string, ToolRegistration>,
  chatKey: string | undefined,
): AgentChange["tools"] {
  if (chatKey !== undefined && isPrivateChatKey(chatKey)) return null;
  const privateOnlyRegs: ToolRegistration[] = [];
  for (const tool of registered.values()) {
    if (PRIVATE_ONLY_TOOL_NAMES.has(tool.name)) privateOnlyRegs.push(tool);
  }
  return { remove: privateOnlyRegs };
}
