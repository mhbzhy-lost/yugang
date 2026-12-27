import { requireMessage } from "../prompt/index.ts";
/**
 * Context-Fork 的只读会话快照（Spec §3.2「Context-Fork 模式」）。
 *
 * 派单入口在异步启动前**同步**读取 `conv.context(ctx)` 与 `conv.agent(ctx)` 两个只读视图：
 *  - `view.messages` 已是投影后的 pi-ai `Message[]`，头部自带含工具声明（`toolsAdded`）的 `SystemMessage`；
 *  - 必须剥掉末尾正在执行中的未完成 assistant tool-use 消息——否则 Fork 会看到自己的派单轮，
 *    且 pi-durable / provider 会替它补齐「missing result」报错；
 *  - `agent.model` / `agent.thinkingLevel` 决定 Fork 轮的模型与 reasoning，保证前缀与主鱼上一轮请求逐字节一致。
 *
 * 本模块绝不调用任何写库方法（submit / commit / fork / configure / reset / compact），零 `pi-durable` 运行时依赖（仅类型）。
 */
import type { Message } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { ForkContextSnapshot, SubagentModelRef } from "./types.ts";

/** 只读会话快照源：真实 `Conversation` 直接可传，测试只需提供这两个只读方法。 */
export type ConversationSnapshotSource = Pick<Conversation, "context" | "agent">;

export type ForkContextErrorKind = "model_missing";

export class ForkContextError extends Error {
  readonly kind: ForkContextErrorKind;
  constructor(kind: ForkContextErrorKind, message: string) {
    super(message);
    this.name = "ForkContextError";
    this.kind = kind;
  }
}

function toolCallIdsOf(message: Message): string[] {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const block of message.content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
      const id = (block as { id?: unknown }).id;
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
}

/**
 * 剥除 `messages` 末尾未完成的工具轮：
 *  - 末尾连续的 toolResult 先回溯到其所属的 assistant tool-use 消息；该轮所有 toolCall 的结果都已到齐 → 整体保留；
 *  - 否则从该 assistant 消息起（含其后残留的部分结果）整段剥除；
 *  - 末尾不是工具轮（或 toolResult 找不到所属 assistant）→ 原样保留。
 * 永远返回新数组，不改动输入。
 */
export function trimIncompleteToolUseTail(messages: readonly Message[]): { trimmed: Message[]; removed: number } {
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role === "toolResult") end -= 1;
  const last = end > 0 ? messages[end - 1]! : undefined;
  if (!last || last.role !== "assistant") return { trimmed: [...messages], removed: 0 };
  const callIds = toolCallIdsOf(last);
  if (callIds.length === 0) return { trimmed: [...messages], removed: 0 };
  const answered = new Set<string>();
  for (let i = end; i < messages.length; i += 1) {
    const result = messages[i]!;
    if (result.role === "toolResult") answered.add(result.toolCallId);
  }
  const complete = callIds.every((id) => answered.has(id));
  if (complete) return { trimmed: [...messages], removed: 0 };
  return { trimmed: messages.slice(0, end - 1), removed: messages.length - (end - 1) };
}

/**
 * 同步只读抓取 Fork 所需的会话快照。必须在派单工具的当轮调用栈内 `await`（`ctx` 过期后不可再用），
 * 换页避让（`compactQueue.isCompacting`）由派单入口在调用前自行判定。
 */
export async function captureForkSnapshot(conv: ConversationSnapshotSource, ctx: Context): Promise<ForkContextSnapshot> {
  const view = await conv.context(ctx);
  const agent = await conv.agent(ctx);
  const model = agent.model as SubagentModelRef | undefined;
  if (!model || typeof model.provider !== "string" || typeof model.modelId !== "string") {
    throw new ForkContextError("model_missing", requireMessage(undefined, "fork_context_model_missing"));
  }
  const { trimmed, removed } = trimIncompleteToolUseTail(view.messages);
  return {
    activeModel: { provider: model.provider, modelId: model.modelId },
    thinkingLevel: agent.thinkingLevel,
    trimmedMessages: trimmed,
    removedTailCount: removed,
  };
}
