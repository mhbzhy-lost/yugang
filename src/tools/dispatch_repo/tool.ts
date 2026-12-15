/**
 * dispatch_repo 极薄工具包壳（Wave 4 Task 12）：说明 / 参数 Schema / 回执文案在本目录四件套，
 * 派单内核（参数校验、主人闸、协调器受理、后台运行与结算）全部在
 * src/subagents/repo/dispatch-tool.ts。注册前提：配有任一平台主人（与 read / grep / tree / write 同款）
 * 且宿主注入了 asyncJobCoordinator；执行期再核一次 isTriggeredByMaster。
 */
import type { ToolPackageFactory } from "../types.ts";
import { createDispatchRepoTool as createRepoDispatchKernel } from "../../subagents/repo/dispatch-tool.ts";

export const createDispatchRepoTool: ToolPackageFactory = (manifest, deps) => createRepoDispatchKernel(manifest, deps);
