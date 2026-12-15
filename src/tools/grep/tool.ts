/**
 * grep —— 在仓库或 /tmp/yugang 草稿区里搜文本，返回「路径:行号:内容」（仅主人）。
 *
 * 只搜文本文件：.env、config/auth.json、.git、node_modules、.trash、.pi 与二进制一律跳过，
 * 单文件超 2MB 跳过，目录最深 6 层。相对路径搜仓库，绝对路径只认 /tmp/yugang。
 * 路径围栏、封禁、审计、主人身份闸与执行本体集中在 ../fs-shared.ts 的纯内核 execRepoFsKernel("grep")，这里不恢复任何 shell / MCP 能力。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { execRepoFsKernel, hasAnyMasterConfigured, snapshotTrigger, type RepoFsGrepArgs } from "../fs-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 薄包装：主人闸是硬前提（无主人配置时 factory 返回 undefined，由注册方跳过）；执行与围栏全在 fs-shared 的纯内核。 */
export function createGrepTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RepoFsGrepArgs>(manifest),
    execute: async (args, api, context) =>
      execRepoFsKernel("grep", {
        args,
        conversationId: api.conversationId,
        trigger: await snapshotTrigger(deps, api as never, context),
        deps,
      }),
  });
}
