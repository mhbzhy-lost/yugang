/**
 * 记忆的轮内作用域与 key 派生。
 *
 * 长期记忆冷热分层（2026-12-03）：头部稳定块由会话级快照 MemorySnapshotDoc 承载、整页冻结；
 * 轮内动态召回由宿主每轮构造 RoundScope（在场人物 + 本轮正文）经 fish.recallMemoryHint 现算，
 * 不再有跨层传递的内存 scope 队列。
 *
 * 记忆按人格隔离：memoryKeyOf 把人格名（或 chatKey#人格 形式的 mapKey）
 * 规范化成 memory doc key（=人格名，默认人格为「默认」）。一个人格在所有
 * 会话（各群、私聊）共享同一份记忆，不同人格互不可见。
 */

/** 默认人格的 memory doc key（没有人格后缀的会话都用它）。 */
export const DEFAULT_PERSONA_KEY = "默认";

/** 一轮的在场人物与正文：speakers 顺序就是注入优先级。 */
export interface RoundScope {
  speakers: { subject: string; name: string }[];
  text: string;
}

/**
 * 人格名（或 chatKey#人格 形式的 mapKey）→ memory doc key。
 * mapKey 无 #人格 后缀 = 默认人格；裸人格名原样返回（人格名本身不含 #）。
 * 这是 key 派生的唯一实现：section、压缩器和脚本都调它，谁也不许自己写一份。
 */
export function memoryKeyOf(input: string): string {
  const hash = input.lastIndexOf("#");
  if (hash >= 0) return input.slice(hash + 1) || DEFAULT_PERSONA_KEY;
  // 无 #：形如 chatKey（scheme:… 前缀）的输入是默认人格的 mapKey；否则视为裸人格名
  if (/^[a-z][a-z0-9]*:/i.test(input)) return DEFAULT_PERSONA_KEY;
  return input;
}

/** 私有层 memory doc key：人格名@chatKey——仅该人格在来源会话可见的私有记忆。 */
export function privateMemoryKeyOf(persona: string, chatKey: string): string {
  return `${persona}@${chatKey}`;
}
