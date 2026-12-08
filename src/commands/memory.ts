/**
 * /记忆 审批命令调度（闸前机械通道，不进模型）：解析在 src/memory/query.ts 的 parseMemoryCommand，
 * 执行与文案装配都在 harness 的 fish.memoryCommandReply（群内只回引导语；私聊全局单视图
 * 列表/同意/拒绝/删除）。这里只负责私聊公共批准的前置 AI 脱敏（fail closed）。
 * 回执文本返回给统一路由器（src/commands/index.ts），由其通用尾部经 fish.enqueue 发出。
 */
import type { Fish } from "../harness.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { MemoryApprovalPreparation, MemoryCommand } from "../memory/index.ts";
import { isPrivateChatKey } from "../channel/address.ts";

export interface MemoryCommandDeps {
  /** 懒取值：fish 要到 bootRuntime 才赋值，装配期不能解引用。 */
  getFish: () => Fish;
  /** 公共批准的 AI 脱敏准备（宿主 runtime 注入）：只在内存准备、不写回待审；失败 fail closed。 */
  publicizePendingForApproval: (selector: string) => Promise<
    { status: "ok"; preparation: MemoryApprovalPreparation } | { status: "missing" | "failed" }
  >;
}

export async function runMemoryCommand(deps: MemoryCommandDeps, msg: ChannelMessage, cmd: MemoryCommand): Promise<string> {
  const fish = deps.getFish();
  // 公共批准先过 AI 脱敏（仅私聊通道，任意平台；群内 /记忆 无副作用，照旧只回引导语）。
  // 准备结果不写 pending，随命令进入最终事务；失败 fail closed，直接回错误文案。
  if (cmd.kind === "approve" && cmd.track === "公共" && isPrivateChatKey(msg.chatKey)) {
    const prepared = await deps.publicizePendingForApproval(cmd.id);
    if (prepared.status === "failed") {
      return renderTemplate(fish.prompts.messages["cmd_memory_publicize_failed"] ?? "", { id: cmd.id });
    }
    return fish.memoryCommandReply(msg.chatKey, cmd, prepared.status === "ok" ? prepared.preparation : undefined);
  }
  return fish.memoryCommandReply(msg.chatKey, cmd);
}
