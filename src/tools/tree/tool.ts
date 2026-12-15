/**
 * tree —— 列出仓库或 /tmp/yugang 草稿区的目录结构（仅主人）。
 *
 * 与 fs 工具组同规：主人身份闸（机械判 triggerOf userId）+ 双根围栏（相对路径按仓库解析，
 * 绝对路径只认 /tmp/yugang；read / grep 同款）
 * （.git/node_modules/.trash/.pi 只显示名字不展开）。只读，输出限行；
 * 身份闸、围栏与执行本体集中在 ../fs-shared.ts 的纯内核 execRepoFsKernel("tree")，这里不引入任何写入或 shell 能力。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execRepoFsKernel, hasAnyMasterConfigured, snapshotTrigger, type RepoFsTreeArgs } from "../fs-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：主人闸是硬前提（无主人配置时 factory 返回 undefined，由注册方跳过）；执行与围栏全在 fs-shared 的纯内核。 */
export function createTreeTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RepoFsTreeArgs>(manifest),
    execute: async (args, api, context) =>
      execRepoFsKernel("tree", {
        args,
        conversationId: api.conversationId,
        trigger: await snapshotTrigger(deps, api as never, context),
        deps,
      }),
  });
}
