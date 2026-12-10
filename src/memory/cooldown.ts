/**
 * 长期记忆同页跨轮召回冷却（纯内存状态，不写 fish.db）。
 *
 * - 冷却键包含内容指纹（kind + id + 完整渲染行 sha256 截断），因此同一人物切到新话题命中不同 fact、
 *   或同一说法/卡片经审批更新文本或 keys 时，指纹自动变化并立即穿透冷却；
 * - 只有经过 600/350 字预算尾裁后真正展示给模型的条目才会被 markEmitted 记入冷却，
 *   被裁掉的条目下一轮仍可正常召回；
 * - 随会话 refreshMemorySnapshot（建会话 / compact 换页）调用 reset() 清零。
 */
import { createHash } from "node:crypto";

export const DEFAULT_MEMORY_COOLDOWN_TURNS = 4;

export type MemoryCooldownKind = "person" | "lore" | "card";

export function memoryCooldownKey(kind: MemoryCooldownKind, id: string, renderedLine: string): string {
  const hash = createHash("sha256").update(`${kind}\0${id}\0${renderedLine}`).digest("hex").slice(0, 16);
  return `${kind}:${id}:${hash}`;
}

export class MemoryRecallCooldown {
  readonly cooldownTurns: number;
  private turn = 0;
  private readonly emittedAt = new Map<string, number>();

  constructor(cooldownTurns: number = DEFAULT_MEMORY_COOLDOWN_TURNS) {
    this.cooldownTurns = Math.max(0, Math.floor(cooldownTurns));
  }

  /** 推进一轮并清理已过冷却期的旧键，返回当前轮序号（从 1 开始）。 */
  nextTurn(): number {
    this.turn += 1;
    if (this.emittedAt.size > 0) {
      for (const [key, lastTurn] of this.emittedAt) {
        if (this.turn - lastTurn > this.cooldownTurns) {
          this.emittedAt.delete(key);
        }
      }
    }
    return this.turn;
  }

  /** 判断某条内容指纹在 currentTurn 是否仍处于冷却期内。 */
  isCooling(key: string, currentTurn: number): boolean {
    if (this.cooldownTurns <= 0) return false;
    const lastTurn = this.emittedAt.get(key);
    if (lastTurn === undefined) return false;
    return currentTurn - lastTurn <= this.cooldownTurns;
  }

  /** 记录本轮真正输出给模型（未被尾裁丢弃）的条目冷却键。 */
  markEmitted(keys: readonly string[], currentTurn: number): void {
    if (this.cooldownTurns <= 0) return;
    for (const key of keys) {
      this.emittedAt.set(key, currentTurn);
    }
  }

  /** 换页/重置时清零本页冷却状态。 */
  reset(): void {
    this.turn = 0;
    this.emittedAt.clear();
  }

  size(): number {
    return this.emittedAt.size;
  }
}
