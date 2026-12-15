/**
 * read —— 读仓库或 /tmp/yugang 草稿区里的一个文件（仅主人）。
 *
 * 可读两个地方：仓库工作区，以及 /tmp/yugang（鱼的草稿区）。整文件受大小上限保护，
 * 大文件给 startLine / endLine 分段读。路径围栏、敏感目录封禁、二进制判定、审计与
 * 主人身份闸（含执行本体）集中在 ../fs-shared.ts 的纯内核 execRepoFsKernel("read")，这里不恢复任何 shell / MCP / 通用文件能力。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execRepoFsKernel, hasAnyMasterConfigured, snapshotTrigger, type RepoFsReadArgs } from "../fs-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：主人闸是硬前提（无主人配置时 factory 返回 undefined，由注册方跳过）；执行与围栏全在 fs-shared 的纯内核。 */
export function createReadTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RepoFsReadArgs>(manifest),
    execute: async (args, api, context) =>
      execRepoFsKernel("read", {
        args,
        conversationId: api.conversationId,
        trigger: await snapshotTrigger(deps, api as never, context),
        deps,
      }),
  });
}
