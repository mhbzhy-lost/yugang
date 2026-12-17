/**
 * 优雅停机的统一出口（纯函数、零依赖、零副作用，可被单测直接导入而不拖进 state.ts 的模型配置加载链）。
 */

/** 停机退出的可注入出口（缺省 process.exit / console.error），单测注入桩以断言退出码与日志。 */
export interface ShutdownHooks {
  exit?: (code: number) => void;
  logError?: (...args: unknown[]) => void;
}

/**
 * 跑 stop()，按结果退出并返回退出码（F-9606eb455300）。
 * app.stop() 会把全部失败钩子聚合成 AggregateError 再抛——必须逐条落错误日志并以退出码 1 退出，
 * 绝不能空 catch 吞成 0（否则编排层看到的永远是非零失败被掩盖成正常停机）。
 */
export async function runGracefulShutdown(stop: () => Promise<void>, hooks: ShutdownHooks = {}): Promise<number> {
  const exit = hooks.exit ?? ((code: number) => process.exit(code));
  const logError = hooks.logError ?? console.error;
  let exitCode = 0;
  try {
    await stop();
  } catch (error) {
    exitCode = 1;
    const errors = error instanceof AggregateError ? error.errors : [error];
    logError("[鱼缸] 停机钩子失败", ...errors);
  }
  exit(exitCode);
  return exitCode;
}
