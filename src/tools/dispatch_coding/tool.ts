/**
 * dispatch_coding 极薄工具包壳（2026-12-22 主鱼瘦身计划 Task 1）：说明 / 参数 Schema / 回执文案在本目录四件套，
 * 派单内核（本轮附图凭据、共享单飞锁、看门狗、专家直发）全部在 src/subagents/coding/dispatch-tool.ts。
 * 注册前提：宿主注入了 asyncJobCoordinator；执行期再核 codingHost / deliverCodingOutbound / 热开关 / 会话 / 候选链，
 * 任一缺失机械拒绝。
 */
import type { ToolPackageFactory } from "../types.ts";
import { createDispatchCodingTool as createDispatchCodingKernel } from "../../subagents/coding/dispatch-tool.ts";

export const createDispatchCodingTool: ToolPackageFactory = (manifest, deps) => createDispatchCodingKernel(manifest, deps);
