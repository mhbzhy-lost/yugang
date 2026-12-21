/**
 * `/截图` 与 `screenshot_messages` 双入口共用的群级冷却表（`screenshot.cooldownSeconds`）。
 *
 * 冷却只限非主人（主人触发轮豁免，也不占用群友的冷却窗口）；按群号隔离，0 秒 = 不限。
 * 模块级共享一个默认实例：机械命令（`src/commands/screenshot.ts`）与主鱼工具（`src/tools/screenshot_messages/tool.ts`）
 * 不注入时都用它，于是同一群里命令刚发过、工具紧接着也会被拒——`config/TOOL.md` 与 `fish-config.ts` 写的「同一群两次截图的最短间隔」
 * 对两个入口一致成立。单测用 `resetSharedScreenshotCooldownForTest(now?)` 换一张干净的表并控制时钟。
 */

/** 群级冷却表（非主人；主人不经此表）。 */
export interface ScreenshotCooldown {
  /** 距解冻还剩多少秒（向上取整，≥1）；0 表示可发。 */
  remainingSeconds: (groupId: string, cooldownSeconds: number) => number;
  mark: (groupId: string) => void;
  /** 回滚一次 mark（如 `/coding` 执行失败不该占群友的冷却窗口）；缺省实现支持，手写桩可省略。 */
  clear?: (groupId: string) => void;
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
    clear: (groupId) => {
      lastAt.delete(groupId);
    },
  };
}

// 进程级默认冷却表：/截图 与 screenshot_messages 都是无状态函数式入口，冷却必须跨调用、跨入口保持
let shared: ScreenshotCooldown = createScreenshotCooldown();

/** 当前共享冷却表（双入口缺省都用它）。 */
export function sharedScreenshotCooldown(): ScreenshotCooldown {
  return shared;
}

/** 单测隔离用：换一张干净的共享表（可注入时钟）；正常业务路径永远不需要调用。 */
export function resetSharedScreenshotCooldownForTest(now?: () => number): void {
  shared = createScreenshotCooldown(now);
}
