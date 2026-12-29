/**
 * 统一 Subagent 运行器的共享契约（Spec §3.2）。
 *
 * Clean 模式（`runCleanSubagent`）产出 `SubagentOutcome`，
 * 供 `src/app/async-jobs.ts` 按 `status` 决定直发 / 回注 / 静默释放槽位，并把 `usage` 落进 `var/usage/<day>/`。
 * 本文件零运行时依赖，只放类型。
 */
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { SandboxClient } from "../sandbox/client.ts";

export type SubagentStatus = "ok" | "failed" | "aborted";

/** 单次 LLM 调用的用量（与 pi-ai `Usage` 的 input / output / cacheRead / cacheWrite 对齐，供日增量账本累加）。 */
export interface SubagentUsageEntry {
  readonly provider: string;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** 该次模型流的首包时延（`getStreamTiming(message).ttftMs`）；消息没有时序观测时省略，绝不伪造 0。 */
  readonly ttftMs?: number;
}

/** 子代理内部工具的 JSON Schema 声明（与 pi-ai `Tool` 的 name / description / parameters 对齐）。 */
export interface SubagentToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface SubagentToolContext {
  readonly signal: AbortSignal;
  /** 当前是第几轮工具执行（从 1 起）。 */
  readonly step: number;
  /** 嵌套子代理或长耗时工具的进度心跳：每次调用重置外层单步无进展看门狗。 */
  readonly heartbeat?: () => void;
  /** 当前候选模型是否原生支持看图（`model.input` 含 `"image"`）：true 时工具可直回 inline 图块，零外置视觉转述。 */
  readonly supportsImage?: boolean;
}

/** 工具直回的 inline 图块（原生多模态 Worker 亲眼看图，零外置视觉转述）。 */
export interface SubagentInlineImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface SubagentToolResult {
  /** 回给子代理模型的观测文本。 */
  readonly text: string;
  readonly isError?: boolean;
  /**
   * 终结信号：工具已自行完成交付（且本次结果不是 `isError`）时，运行器先回填本条 toolResult，
   * 再立即截断同一轮剩余 toolCall 并以 `status: "ok"` 收口，不再发下一轮 LLM 总结。
   */
  readonly stop?: boolean;
  /**
   * 终结时的收口摘要：经 `sanitizeSubagentSummary` 清洗后作为 `outcome.summary`
   *（带 `<untrusted_subagent_result>` 边界，调用方按不可信文本处理，不得当结构化 JSON 解析）；缺省为空串。
   */
  readonly terminalSummary?: string;
  /** 工具**显式**核验通过的 URL（宿主只从这里收集，绝不从文本正则提取）。 */
  readonly verifiedUrls?: readonly string[];
  /** 工具产出的媒体引用：相对 mediaRoot 的路径（如 `sandbox/<安全名>`、`eh/<文件>`），供 `say_media` / `look` 直接使用；绝不吐绝对路径。 */
  readonly mediaPaths?: readonly string[];
  /** 工具直回的 inline 图块：运行器在 toolResult 的 text 块之后追加 `{ type: "image" }` 块（仅模型原生支持看图时产出）。 */
  readonly images?: readonly SubagentInlineImage[];
}

export type SubagentToolExecutor = (args: Record<string, unknown>, ctx: SubagentToolContext) => Promise<SubagentToolResult> | SubagentToolResult;

export interface SubagentTool extends SubagentToolSpec {
  readonly execute: SubagentToolExecutor;
  /** 可选覆盖本工具的单步无心跳卡死上限（ms）；Infinity 表示豁免（工具内部已有独立超时与防重契约）。 */
  readonly stallIdleMs?: number;
}

/**
 * 子代理运行结果。
 * - `summary`：经 `sanitizeSubagentSummary` 清洗并包裹 `<untrusted_subagent_result>` 的最终文本；
 * - `verifiedUrls` / `mediaPaths`：仅收工具显式返回的条目（去重、http(s) 守卫）；
 * - `usage`：逐次 LLM 调用落账；`steps`：实际执行过工具的轮数；`durationMs`：总耗时。
 * - `ttftMs`：首个带时序观测的模型步的首包时延（见 `SubagentUsageEntry.ttftMs`）；没有任何观测时省略。
 */
export interface SubagentOutcome {
  readonly status: SubagentStatus;
  readonly summary: string;
  readonly verifiedUrls: readonly string[];
  readonly mediaPaths: readonly string[];
  /**
   * 子代理沙盒自动收获的非图片可出站文件（`sandbox/<ts>-<hex>-pack.zip` 等，相对 mediaRoot，后缀在出口 FILE_EXT 白名单内）；
   * 仅 `sandbox.harvestArtifacts` 开启且本次真的产出了文件时存在。
   */
  readonly filePaths?: readonly string[];
  /** 宿主已直接发到当前会话的成品文件（相对 mediaRoot）：回注帧改用「已直发」提示，主鱼不必也不能再发；与 `filePaths` 互斥。 */
  readonly deliveredFilePaths?: readonly string[];
  /** 全能 Worker 内核自主画图已直发路径（相对 mediaRoot）：用于替代硬编码 job.kind === "draw"。 */
  readonly drawDeliveredPaths?: readonly string[];
  readonly usage: readonly SubagentUsageEntry[];
  readonly error?: string;
  readonly steps: number;
  readonly durationMs: number;
  readonly ttftMs?: number;
}

/**
 * `runCleanSubagent` 的统一五件套沙盒基座配置（src/subagents/sandbox-base.ts）：给了 `client` 才挂载
 * `read` / `write` / `edit` / `grep` / `bash`（Schema 单一真源是 src/tools/ 下五个工具包），否则整体裁剪、零破坏离线单测。
 */
export interface CleanSubagentSandboxOptions {
  readonly client?: SandboxClient;
  /** 沙盒作用域目录名 `<chatDir>` 或 `_system_<kind>_<hash>`（同会话零拷贝共享；缺失则不挂五件套）。 */
  readonly scopeDir?: string;
  /** 宿主机侧对应的持久沙盒根路径（用于只读收集总结中引用的产物，不经 HTTP 搬运）。 */
  readonly chatSandboxRoot?: string;
  /** 默认 false：仅对需要回注 / 交付沙盒成品的子代理（eh / research）开启总结引用产物只读收集。 */
  readonly collectArtifacts?: boolean;
}

/** pi-ai `ModelRef` 子集：provider + modelId，经 `models.getModel()` 解析成带凭据与代理的 `Model`。 */
export interface SubagentModelRef {
  readonly provider: string;
  readonly modelId: string;
  /** 角色引用显式声明的思考档位（如 `"low"` / `"off"`，与 fish-config ResolvedThinking 同域）；缺省 = 由调用方/模型缺省决定。 */
  readonly thinking?: ModelThinkingLevel;
}

/** 运行器统一的窄模型面：只依赖 `getModel` 与 `streamSimple`（带凭据与 provider 级代理），测试注入时整体 `as never`。 */
export type SubagentModels = Pick<Models, "getModel" | "streamSimple">;
