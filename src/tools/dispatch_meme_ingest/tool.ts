/**
 * dispatch_meme_ingest 极薄工具包壳（Wave 4 Task 11/12）：说明 / 参数 Schema / 回执文案在本目录四件套，
 * 派单内核（双态入口硬闸、ref 围栏、换页避让、Context-Fork 快照、协调器受理、后台预处理 / 打标 / 入库与结算）
 * 全部在 src/subagents/meme-ingest/dispatch-tool.ts。注册前提：宿主注入了 asyncJobCoordinator，且配有任一平台主人
 * 或 gifAutoCollect 开启；执行期由入口按 fromInbox / refs 形态决定是否核 isTriggeredByMaster。
 */
import type { ToolPackageFactory } from "../types.ts";
import { createDispatchMemeIngestTool as createMemeIngestDispatchKernel } from "../../subagents/meme-ingest/dispatch-tool.ts";

export const createDispatchMemeIngestTool: ToolPackageFactory = (manifest, deps) => createMemeIngestDispatchKernel(manifest, deps);
