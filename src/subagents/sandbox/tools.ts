/**
 * 沙盒工程师子代理的内部工具表（Plan Wave 3 Task 9）：7 个 `sandbox_*` 操作全部薄封装 `execSandboxOpKernel`
 * （`src/tools/sandbox-shared.ts`，与主鱼工具包同一份内核：参数校验 / 错误映射 / import 的词法 + realpath 双侧硬封禁 /
 * export 原子落盘都只有那一份实现），这里只做三件事：
 *  1. 透传任务所属会话：内核按 conversationId（生产键 = `chatKey` 或 `chatKey#人格`）派生匿名 sessionId，
 *     与主鱼 `sandbox_*` 工具、调研 Agent 的浏览器落盘共用同一沙盒工作区，跨群 / 跨人格天然隔离；
 *  2. 输出清洗：回给子代理模型的全部文本（含工具错误）经 `sanitizeSandboxOutput`（保留换行 / 制表符，剔 bidi / 零宽 / 控制字符）
 *     + 双遍 `redactSecrets`（第二遍捕获被零宽字符打断、清洗后才复原的密钥字面量）；
 *  3. 证据只收显式的：`sandbox_export` 回执里的 `sandbox/<文件名>` 作为媒体根相对路径经 `mediaPaths` 上报
 *     （与 `say_media` / `look` 口径一致，可直接使用）；整组工具**绝不**返回 `verifiedUrls`——脚本打印或文件里的 URL 一律不洗白。
 */
import type { AgentToolSpec } from "../../prompt/index.ts";
import { sanitizeSandboxOutput, type SandboxClient } from "../../sandbox/client.ts";
import { redactSecretsTwice } from "../../lib/redact.ts";
import { execSandboxOpKernel, resolveSandboxClient, SAFE_EXPORT_NAME_RE, type SandboxOp } from "../../tools/sandbox-shared.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentTool, SubagentToolResult } from "../types.ts";

/** 7 个操作 = agents/sandbox/tools.json 的工具名（`sandbox_` + 内核 op）。 */
export const SANDBOX_SUBAGENT_TOOL_NAMES = [
  "sandbox_exec",
  "sandbox_read",
  "sandbox_write",
  "sandbox_edit",
  "sandbox_grep",
  "sandbox_import",
  "sandbox_export",
] as const;
export type SandboxSubagentToolName = (typeof SANDBOX_SUBAGENT_TOOL_NAMES)[number];

/** 工具观测文本上限（码点）：与运行器 MAX_TOOL_RESULT_CHARS 对齐，清洗后再生效。 */
export const SANDBOX_TOOL_TEXT_MAX_CHARS = 16_000;

const OP_OF: Readonly<Record<SandboxSubagentToolName, SandboxOp>> = {
  sandbox_exec: "exec",
  sandbox_read: "read",
  sandbox_write: "write",
  sandbox_edit: "edit",
  sandbox_grep: "grep",
  sandbox_import: "import",
  sandbox_export: "export",
};

/** 导出回执里的媒体根相对路径：`sandbox/<毫秒时间戳>-<6 位随机十六进制>-<安全文件名>`（文件名由 SAFE_EXPORT_NAME_RE 复核）。 */
const EXPORTED_REF_RE = /\bsandbox\/(\d+-[0-9a-f]{6}-([a-zA-Z0-9][a-zA-Z0-9._-]{0,95}))(?![a-zA-Z0-9._-])/;
const EXPORT_DIR = "sandbox";

/**
 * 沙盒文本清洗：脱敏 → 剔 bidi / 零宽 / 控制字符（保留换行与制表符）并按码点截断 → 再脱敏。
 * 第二遍不是多余：夹在密钥字面量中间的零宽字符被剔除后字面量才复原，只做第一遍会漏。
 */
export function sanitizeSandboxToolText(text: string, maxChars: number = SANDBOX_TOOL_TEXT_MAX_CHARS, secrets: readonly string[] = []): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return redactSecretsTwice(text, (input) => sanitizeSandboxOutput(input, maxChars), secrets);
}

/** 从 sandbox_export 回执里取出媒体根相对路径 `sandbox/<文件名>`；形状不符返回 undefined。 */
export function exportedMediaRefOf(text: string): string | undefined {
  const match = EXPORTED_REF_RE.exec(text);
  if (!match) return undefined;
  return SAFE_EXPORT_NAME_RE.test(match[2]!) ? `${EXPORT_DIR}/${match[1]}` : undefined;
}

export interface SandboxToolTracker {
  /** 实际执行过的工具调用次数。 */
  calls: number;
  /** 最近一次工具错误（已清洗），供失败回注；成功调用不覆盖。 */
  lastError?: string;
  /** sandbox_export 落盘的媒体根相对路径 `sandbox/<安全名>`（去重，按导出顺序；可直接喂 say_media / look）。 */
  exported: string[];
}

export interface SandboxSubagentToolsInput {
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "sandbox").tools`；只收 7 个 `sandbox_*`，多余声明忽略。 */
  readonly specs: readonly AgentToolSpec[];
  /** 任务所属会话（原样透传内核派生匿名 sessionId）。 */
  readonly conversationId: string;
  /** 缺省 resolveSandboxClient(deps)（注入桩 → sandboxUrl 现建 → undefined 即不可用）。 */
  readonly client?: SandboxClient | undefined;
}

/**
 * 装配 7 个内部工具。每个工具：内核执行 → 文本清洗 →（export）解析成品路径上报 mediaPaths；
 * 内核抛出的错误在这里接住并记入 tracker.lastError（运行器只负责截断，不再二次清洗）。
 */
export function createSandboxSubagentTools(input: SandboxSubagentToolsInput): { tools: SubagentTool[]; tracker: SandboxToolTracker } {
  const client = input.client === undefined ? resolveSandboxClient(input.deps) : input.client;
  const messages = input.deps.prompts.messages;
  const mediaRoot = input.deps.mediaRoot;
  const tracker: SandboxToolTracker = { calls: 0, exported: [] };
  const tools: SubagentTool[] = [];
  for (const spec of input.specs) {
    const name = spec.name as SandboxSubagentToolName;
    const op = OP_OF[name];
    if (!op) continue;
    tools.push({
      name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (args, ctx): Promise<SubagentToolResult> => {
        tracker.calls += 1;
        try {
          const out = await execSandboxOpKernel(op, {
            args: args as never,
            conversationId: input.conversationId,
            client,
            messages,
            mediaRoot,
            // 不传 importer：子代理没有本轮 trigger、模型输出不可信，sandbox_import 永远按非主人档（只认媒体根内相对路径）
            signal: ctx.signal,
          });
          const body = sanitizeSandboxToolText(out.output.map((item) => item.text).join("\n"));
          if (op !== "export") return { text: body };
          const ref = exportedMediaRefOf(body);
          if (ref === undefined) return { text: body };
          // 记相对 mediaRoot 的 sandbox/<安全名>（与 say_media / look 口径一致）：回注给主鱼的就是可直接用的引用，绝不吐绝对路径
          if (!tracker.exported.includes(ref)) tracker.exported.push(ref);
          return { text: body, mediaPaths: [ref] };
        } catch (error) {
          const body = sanitizeSandboxToolText(error instanceof Error ? error.message : String(error)) || "unknown error";
          tracker.lastError = body;
          return { text: body, isError: true };
        }
      },
    });
  }
  return { tools, tracker };
}
