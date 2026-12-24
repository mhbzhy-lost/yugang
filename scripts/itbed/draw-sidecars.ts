/**
 * IT bed 画图侧车编排的纯决策（launch.ts / driver.ts 共用，零 IO，供单测）：
 *   - 场景写了 `fauxDraw` 时，驱动器是否向 launch 透传 `--faux-draw`：用户显式传了 `--faux-draw` 以用户为准；
 *     否则两个画图端点（`--comfy-url` + `--local-draw-llm-url`）都已透传真实地址时不再无脑透传，
 *     只传其一时仍透传，由 launch 按需只拉起未被覆盖的那个 faux 侧车；
 *   - launch 侧：`--faux-draw` 下只有未显式给出端点的那个 faux 侧车才真正 spawn；
 *   - 收摊汇总只遍历本次实际 spawn 过的进程（`--model real` 下不再误报 `model: 仍在运行`）。
 */

/** 驱动器：场景 `fauxDraw` 是否透传成 `--faux-draw`。 */
export function shouldPassFauxDraw(options: {
  fauxDrawOverride?: true;
  comfyUrlOverride?: string;
  localDrawLlmUrlOverride?: string;
  scenarioFauxDraw?: boolean;
}): boolean {
  if (options.fauxDrawOverride === true) return true;
  if (options.scenarioFauxDraw !== true) return false;
  const bothReal = options.comfyUrlOverride !== undefined && options.localDrawLlmUrlOverride !== undefined;
  return !bothReal;
}

/** launch 侧：`--faux-draw` 下哪些 faux 画图侧车需要真正启动（显式给了对应 `--*-url` 的那个不启动）。 */
export function resolveFauxDrawSidecars(options: {
  fauxDraw: boolean;
  explicitComfyUrl?: string;
  explicitLocalDrawLlmUrl?: string;
}): { comfy: boolean; localDrawLlm: boolean } {
  return {
    comfy: options.fauxDraw && options.explicitComfyUrl === undefined,
    localDrawLlm: options.fauxDraw && options.explicitLocalDrawLlmUrl === undefined,
  };
}

/** 收摊退出态一行表：按实际启动顺序只列 spawn 过的进程；exitRecords 缺记录即「仍在运行」。 */
export function exitSummaryOf(
  spawned: readonly string[],
  exitRecords: ReadonlyMap<string, { code: number | null; signal: string | null }>,
): string {
  return spawned
    .map((name) => {
      const record = exitRecords.get(name);
      return `${name}: ${record !== undefined ? `code=${record.code}${record.signal !== null ? ` signal=${record.signal}` : ""}` : "仍在运行"}`;
    })
    .join("；");
}
