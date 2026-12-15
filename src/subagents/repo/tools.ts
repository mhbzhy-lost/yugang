/**
 * 代码助理子代理的内部工具表（Spec §2.2，Plan Wave 3 Task 10）：read / grep / tree / write 四个操作全部转调
 * `src/tools/fs-shared.ts` 的纯内核 `execRepoFsKernel`——主人闸、路径围栏、敏感目录封禁、审计与执行本体只有那一份实现，
 * 这里不复制任何围栏逻辑，也不恢复 shell / MCP / 通用写入能力。
 *
 * 工具声明（name / description / parameters）唯一来自 `agents/repo/tools.json`（经 loadAgentBundle 装配）；
 * 装配时与内核的 4 个操作双向校验：多一个没实现的工具、少一个声明的工具都直接抛错，不静默少一个工具。
 *
 * 安全红线：
 *  - 内核按「任务所属轮的 trigger」二次核对主人身份（isTriggeredByMaster）：派单入口放行后原轮即收尾，这里只认同步冻结的副本；
 *    trigger 缺失 / 非主人 / subagent_result 回注轮一律 fs_locked，子代理绕不过主人闸；
 *  - 工具从不返回 verifiedUrls / mediaPaths：仓库里的文本不是已核验链接，outcome.verifiedUrls 恒空，
 *    摘要里的 URL 不得洗白进回注轮的 seen-links；
 *  - 内核抛错一律落为 isError 观测（运行器与直调方同一契约），观测文本就是内核的 fs_* 回执文案。
 */
import type { AgentToolSpec } from "../../prompt/index.ts";
import { execRepoFsKernel, type RepoFsOp } from "../../tools/fs-shared.ts";
import type { RoundTrigger, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentTool, SubagentToolResult } from "../types.ts";

/** 代码助理收拢的 4 个仓库文件操作（与 execRepoFsKernel 的 case 一一对应；声明在 agents/repo/tools.json）。 */
export const REPO_SUBAGENT_TOOL_NAMES = ["tree", "grep", "read", "write"] as const;
export type RepoSubagentToolName = (typeof REPO_SUBAGENT_TOOL_NAMES)[number];

const SUPPORTED_OPS: ReadonlySet<string> = new Set<string>(REPO_SUBAGENT_TOOL_NAMES);

/** 内核实际读到的依赖面：主人配置 / 会话平台映射 / 回执文案（与 fs-shared 的 MasterGateDeps 同口径）。 */
export type RepoSubagentKernelDeps = Pick<ToolPackageDeps, "master" | "masters" | "chatKeyOf" | "prompts">;

export interface RepoSubagentToolsInput {
  readonly deps: RepoSubagentKernelDeps;
  /** loadAgentBundle(agentsRoot, "repo").tools。 */
  readonly specs: readonly AgentToolSpec[];
  /** 任务所属会话 id：决定会话平台（chatKeyOf）以比对主人号。 */
  readonly conversationId: string;
  /** 任务所属轮的 trigger（派单入口同步冻结的副本）；undefined → 内核一律拒。 */
  readonly trigger: RoundTrigger | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** 装配内部工具表：tools.json 声明与内核 4 个操作双向校验，顺序沿用 tools.json。 */
export function createRepoSubagentTools(input: RepoSubagentToolsInput): readonly SubagentTool[] {
  const declared = new Set<string>();
  const tools: SubagentTool[] = [];
  for (const spec of input.specs) {
    if (!SUPPORTED_OPS.has(spec.name)) {
      throw new Error(`agents/repo/tools.json 声明了内核没有的操作「${spec.name}」：代码助理只允许 ${REPO_SUBAGENT_TOOL_NAMES.join(" / ")}`);
    }
    declared.add(spec.name);
    tools.push({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (args) => {
        try {
          const result = await execRepoFsKernel(spec.name as RepoFsOp, {
            args: (isRecord(args) ? args : {}) as never,
            conversationId: input.conversationId,
            trigger: input.trigger,
            // fs-shared 的 RepoFsKernelDeps 类型把 Pick<ToolPackageDeps, "prompts"> 多包了一层 { prompts: … }（类型笔误，
            // 运行时内核读的就是 deps.prompts.messages）；字段面与 RepoSubagentKernelDeps 完全一致，与主鱼 read / write 工具一样
            // 把整份依赖交给内核，这里只绕过那个笔误（fs-shared 修正后可直接去掉）
            deps: input.deps as never,
          });
          // 只带 text：仓库文本里的 URL 不是已核验链接，verifiedUrls / mediaPaths 永不从这里产出
          return { text: result.output.map((item) => item.text).join("") } satisfies SubagentToolResult;
        } catch (error) {
          return { text: error instanceof Error ? error.message : String(error), isError: true } satisfies SubagentToolResult;
        }
      },
    });
  }
  for (const op of REPO_SUBAGENT_TOOL_NAMES) {
    if (!declared.has(op)) {
      throw new Error(`agents/repo/tools.json 缺少操作「${op}」的工具声明：代码助理必须齐备 ${REPO_SUBAGENT_TOOL_NAMES.join(" / ")}`);
    }
  }
  return tools;
}
