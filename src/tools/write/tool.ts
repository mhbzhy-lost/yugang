/**
 * write —— 整文件写入 /tmp/yugang 草稿区（新建或覆盖，仅主人）。
 *
 * 只能写 /tmp/yugang——仓库与本机配置的文件（含 config/models.json）都写不进去，改动由专门的
 * 管理工具负责。内容超上限直接拒绝。路径围栏、封禁、审计、主人身份闸与执行本体
 * 集中在 ../fs-shared.ts 的纯内核 execRepoFsKernel("write")，这里不恢复任何 shell / MCP / 通用文件写入能力。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execRepoFsKernel, hasAnyMasterConfigured, snapshotTrigger, type RepoFsWriteArgs } from "../fs-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：主人闸是硬前提（无主人配置时 factory 返回 undefined，由注册方跳过）；执行与围栏全在 fs-shared 的纯内核。 */
export function createWriteTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RepoFsWriteArgs>(manifest),
    execute: async (args, api, context) =>
      execRepoFsKernel("write", {
        args,
        conversationId: api.conversationId,
        trigger: await snapshotTrigger(deps, api as never, context),
        deps,
      }),
  });
}
