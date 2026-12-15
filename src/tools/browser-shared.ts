/**
 * 浏览器侧车工具共享单飞锁：`browser`（多步子代理）的宿主侧互斥阀，避免步间 LLM 思考期间被另一次 `browser`
 * 调用抢占同一侧车而撞 409 busy。
 *
 * 计划 B Task 2 起 `eh_browse` 改走宿主直连的受控 HTTPS 闭环（`eh_browse/eh-http.ts`），不再经侧车、不再碰本锁；
 * 这里只剩 `browser` 自己一个使用者，保留模块是为了不动 tool-surface 的装配与现有测试钩子。
 *
 * 平铺 `.ts` 不构成工具包（manifest 扫描只认子目录，参照 `fs-shared.ts` / `say-shared.ts` / `sandbox-shared.ts`）。
 */
let browserBusy = false;

export function isBrowserBusy(): boolean {
  return browserBusy;
}

/** 同步尝试占用侧车全局单飞锁；已被占用返回 null，成功返回幂等释放函数。 */
export function tryAcquireBrowserLock(): (() => void) | null {
  if (browserBusy) return null;
  browserBusy = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    browserBusy = false;
  };
}
