/**
 * 画图后端登记一致性公共契约：一次性核对「ids 声明 → CONFIGURABLE 归属 → registry 注册 → capabilities 字段」。
 * 抽取代替各后端测试里手抄的后端数量快照，新增第 15 个后端时无需同步任何固定计数。
 */
import assert from "node:assert/strict";
import {
  CONFIGURABLE_DRAW_BACKEND_IDS,
  DRAW_BACKEND_IDS,
  type DrawBackendId,
} from "../../src/tools/draw/backends/ids.ts";
import { getDrawBackend } from "../../src/tools/draw/backends/registry.ts";
import type { DrawBackend, DrawCapabilities } from "../../src/tools/draw/backends/types.ts";

export interface DrawBackendRegistration {
  readonly id: DrawBackendId;
  /** 该后端是否允许被 fish.config.json 的 drawBackend 配置（不在 CONFIGURABLE_DRAW_BACKEND_IDS 内即为 false）。 */
  readonly configurable: boolean;
  /** 可选：仅断言关心的 capabilities 字段（逐字段 deepEqual，未列出的字段不约束）。 */
  readonly expectedCapabilities?: Partial<DrawCapabilities>;
}

export function assertDrawBackendRegistered(opts: DrawBackendRegistration): DrawBackend {
  assert.ok(
    (DRAW_BACKEND_IDS as readonly string[]).includes(opts.id),
    `${opts.id} 必须在 DRAW_BACKEND_IDS 中声明`,
  );
  assert.equal(
    (CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes(opts.id),
    opts.configurable,
    `${opts.id} 的 CONFIGURABLE_DRAW_BACKEND_IDS 归属不符（期望 configurable=${opts.configurable}）`,
  );

  const backend = getDrawBackend(opts.id);
  assert.ok(backend, `${opts.id} 未注册到 DRAW_BACKENDS`);
  assert.equal(backend.id, opts.id, `${opts.id} 注册项 id 漂移`);

  for (const [field, expected] of Object.entries(opts.expectedCapabilities ?? {})) {
    const actual = (backend.capabilities as unknown as Record<string, unknown>)[field];
    assert.deepEqual(actual, expected, `${opts.id} capabilities.${field} 漂移`);
  }
  return backend;
}
