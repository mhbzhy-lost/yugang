/**
 * dispatch_meme_ingest 极薄工具包壳（Plan 2026-12-17 Wave 1 Group A）：说明 / 参数 Schema / 回执文案在本目录四件套，
 * 派单内核（权限矩阵、ref 围栏、最近原话快照、协调器受理与 Clean 多轮表情包管理子代理的后台运行 / 结算）全部在
 * src/subagents/meme-ingest/dispatch-tool.ts。注册前提：宿主注入了 asyncJobCoordinator；执行期由入口按 fromInbox / refs
 * 形态决定是否核 isTriggeredByMaster（fromInbox 或任一 ref 非本轮真实附图必须主人），不再依赖 Context-Fork 快照。
 */
import type { ToolPackageFactory } from "../types.ts";
import { createDispatchMemeIngestTool as createMemeIngestDispatchKernel } from "../../subagents/meme-ingest/dispatch-tool.ts";

export const createDispatchMemeIngestTool: ToolPackageFactory = (manifest, deps) => createMemeIngestDispatchKernel(manifest, deps);
