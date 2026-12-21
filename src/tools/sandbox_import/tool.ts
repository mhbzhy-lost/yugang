/**
 * sandbox_import —— 把外部文件按原始字节复制进当前会话沙盒工作区（不进入模型上下文）。
 *
 * 安全基线（实现全部在 ../sandbox-shared.ts 的纯内核 execSandboxOpKernel("import")，这里只剩薄包装）：
 *   • 凭据 / 备份 / 伪文件系统 / 跨群数据文件 / 媒体根内的出口围栏目录（browser/、meme-inbox/）：
 *     候选路径与各判定根都取「词法 + 尽可能解算的 realpath」两种写法，小写折叠后一律封禁，
 *     叶子与中间目录符号链接经 realpath 复核同样封禁，var/ 或仓库根本身含符号链接也无法绕过；
 *   • 读取走 O_NOFOLLOW | O_NONBLOCK 打开的普通文件 + fstat 校验 + 有界 readSync
 *     （FIFO 不会阻塞、读取过程中文件增长也不会超限）；
 *   • 回执只含沙盒内相对路径与字节数，OS 错误一律转成固定文案，绝不回显宿主路径；
 *   • 单文件大小以 sidecar 的 limits.maxImportBytes 为唯一事实源，宿主只保留与 policy.ts 硬上限对齐的安全封顶。
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { RoundTrigger } from "../types.ts";
import type { MasterGateDeps } from "../fs-shared.ts";
import type { SnapshotApi } from "../fs-shared.ts";
import { execSandboxOpKernel, resolveSandboxClient, type SandboxImportArgs } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export {
  MAX_SANDBOX_IMPORT_BYTES,
  defaultImportRoots,
  isBlockedImportPath,
  isBlockedImportPathWithRoots,
  isValidImportDest,
  normalizeImportSource,
  type ImportPathRoots,
} from "../sandbox-shared.ts";

/** 过渡期：旧 fs-shared.snapshotTrigger 已随宿主 fs 内核退役，sandbox_import 自己取本轮 trigger（Task 5 随包删除）。 */
async function snapshotTrigger(gate: MasterGateDeps, api: SnapshotApi, context: unknown): Promise<RoundTrigger | undefined> {
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const round = live?.run?.inputs?.[0];
  return round !== undefined ? gate.triggerOf?.(round) : undefined;
}

/**
 * 薄包装：解析客户端后交给纯内核 execSandboxOpKernel（校验 / 错误映射 / 封禁只在内核一份）。
 * 主人档（F-437c31b38024）：主鱼工具面把本轮 trigger 交给内核亲自核对（isTriggeredByMaster，与 config / watch 同源），
 * 核对为主人才放行绝对路径与仓库根回退；群友轮 / subagent_result 回注轮 / 拿不到轮标识一律按非主人 fail closed。
 */
export function createSandboxImportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxImportArgs>(manifest),
    execute: async (args, api, context) =>
      execSandboxOpKernel("import", {
        args,
        conversationId: api.conversationId,
        client: resolveSandboxClient(deps),
        messages: deps.prompts.messages,
        mediaRoot: deps.mediaRoot,
        importer: { trigger: await snapshotTrigger(deps, api as never, context), gate: deps },
        signal: context?.abortSignal,
      }),
  });
}
