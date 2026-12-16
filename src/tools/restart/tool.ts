/**
 * restart —— 已停用的独立重启工具（2026-12-16 工具面瘦身并入 config 的 `action: "restart"`）。
 *
 * 目录与四件套完整性校验照旧（loader 的 DISABLED_TOOL_PACKAGES：不进主鱼 tools / manifests /
 * 中心 messages，factory 不调用），实现只剩薄委托：主人闸之后转调 ../config/restart.ts 的
 * scheduleMasterRestart（活跃包不得反向 import 停用包，所以实现放在 config 一侧）。
 * 重启完成后的固定确认 restart_done 已迁入中心 prompt/messages.md（宿主 src/app/lifecycle.ts 读取），
 * 本包不再持有 messages.json。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { assertTriggeredByMaster, hasAnyMasterConfigured } from "../fs-shared.ts";
import { scheduleMasterRestart } from "../config/restart.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应（无参数）；运行时 Schema 只有 manifest 这一份。 */
interface RestartArgs {}

/** 主人闸是硬前提：无主人配置时 factory 返回 undefined，由注册方跳过（不进工具面）。 */
export function createRestartTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RestartArgs>(manifest),
    execute: async (_args, api, context) => {
      // 身份闸：机械判定，看本轮触发消息的 userId 是不是主人（与 fs / config 同源）
      await assertTriggeredByMaster(deps, api as never, context, deps.prompts.messages["fs_locked"] ?? "fs_locked");
      const text = await scheduleMasterRestart(deps, api as never, context);
      return { output: [{ type: "text", text }] };
    },
  });
}
