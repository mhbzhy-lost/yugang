/**
 * dispatch_sandbox 极薄工具包壳（Wave 4 Task 12）：说明 / 参数 Schema / 回执文案在本目录四件套，
 * 派单内核（参数校验、输入文件围栏、协调器受理、后台运行与结算）全部在
 * src/subagents/sandbox/dispatch-tool.ts。宿主依赖经 ToolPackageDeps 透传：没注入
 * asyncJobCoordinator 就不注册，其余缺项在执行期机械拒绝。
 */
import type { ToolPackageFactory } from "../types.ts";
import { createDispatchSandboxTool as createSandboxDispatchKernel } from "../../subagents/sandbox/dispatch-tool.ts";

export const createDispatchSandboxTool: ToolPackageFactory = (manifest, deps) => createSandboxDispatchKernel(manifest, deps);
