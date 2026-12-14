/**
 * 浏览器侧车工具共享单飞锁：`browser`（多步子代理）与 `eh_browse`（/eh/fetch）共用同一侧车容器与
 * 持久化浏览器上下文，宿主侧必须跨步互斥，避免 `browser` 步间 LLM 思考期间被 `eh_browse` 抢占上下文或撞 409 busy。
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
