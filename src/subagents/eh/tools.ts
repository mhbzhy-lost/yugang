/**
 * EH 专职子代理的内部工具表（Plan Wave 3 Task 8；Spec §2.2 / §3.2；Review Focus #4 seen-links 严格白名单）：
 * 只收拢一个 `eh_browse`，执行体是 Task 4 抽出的纯内核 `execEhBrowseKernel`——宿主直连受控 HTTPS，Cookie 只在内核
 * 内存里从 browser profile 的 storage-state 拼装，永不进入工具观测文本；本层不碰 Cookie、不读 profile、不往 ehFetch
 * 选项里塞任何东西（内核缺省的 resolveEhFetch 已负责登录态）。
 *
 * 核验 URL 与落盘图的**唯一**上报通道是 `SubagentToolResult.verifiedUrls` / `mediaPaths`（runner 的 collectEvidence 只认这两个
 * 字段，绝不从观测文本正则抽 URL）：
 *   - verifiedUrls：内核按 scope.round 登记 seen-links 的那一份（搜索 finalUrl、画廊 / 阅读页规范链接、page 的 nextUrl）。这里以
 *     jobId 作 round 让内核登记，调用前后各取一次 `seenLinksOf(jobId)` 快照、只把**新增项**作为本次核验结果上报（同一任务内工具轮
 *     串行，快照差分就是本次调用登记的那几条）；任务结束由 `./index.ts` 统一 `clearSeenLinks(jobId)`，不把 jobId 键残留进程里。
 *     标题里的任意外链、HATH 图片节点地址内核从不登记，这里也就从不上报。
 *   - mediaPaths：内核落盘路径 `<mediaRoot>/eh/<13 位毫秒>-<8 位十六进制>.(png|jpg|webp|gif)`（`wx` 新建），从观测文本按**该固定格式**
 *     识别并复核文件真实存在后再上报。eh/ 目录跨群共享，不能靠目录差分（会把别的群同时抓的图算进来），只认本次调用文本里的那几条。
 *   - 内核抛错（含总开关关闭、509 限流、链接不合法）：按 isError 回子代理，不上报任何核验结果，`tracker.lastError` 记最近一次错误。
 *
 * 参数 Schema 与说明文字唯一来自 `agents/eh/tools.json`（`loadAgentBundle` 装配，这里原样透传）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clearSeenLinks, seenLinksOf } from "../../egress/seen-links.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import { execEhBrowseKernel, type EhBrowseKernelInput } from "../../tools/eh_browse/tool.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "../types.ts";

export const EH_SUBAGENT_TOOL_NAMES = ["eh_browse"] as const;
export type EhSubagentToolName = (typeof EH_SUBAGENT_TOOL_NAMES)[number];

/** 内核落盘文件名格式（writeEhImage：`${Date.now()}-${randomBytes(4).hex}.${ext}`，ext ∈ detectImageExtFromBytes）。 */
const EH_MEDIA_RE = /eh\/\d{13}-[0-9a-f]{8}\.(?:png|jpg|webp|gif)/g;

/** 本次任务的证据账本：落盘图按出现顺序累积；`calls` / `okCalls` 供结局判定（全部失败 → 按 failed 回注）。 */
export interface EhEvidenceTracker {
  readonly mediaPaths: readonly string[];
  readonly calls: number;
  readonly okCalls: number;
  readonly lastError?: string;
}

export interface EhSubagentToolsInput {
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "eh")` 的工具声明（name / description / parameters）。 */
  readonly specs: readonly AgentToolSpec[];
  /** 任务所属会话（内核 scope.conversationId）。 */
  readonly conversationId: string;
  /** 异步任务 id：内核 scopeKey / round（seen-links 按 jobId 登记），任务结束由调用方 clearSeenLinks(jobId)。 */
  readonly jobId: string;
}

/** 从内核观测文本里识别落盘图（固定文件名格式 + 文件必须真实存在于 mediaRoot 下），按出现顺序去重。 */
export function extractEhMediaPaths(textOutput: string, mediaRoot: string): string[] {
  const out: string[] = [];
  for (const match of textOutput.matchAll(EH_MEDIA_RE)) {
    const rel = match[0];
    if (out.includes(rel)) continue;
    if (!existsSync(join(mediaRoot, rel))) continue;
    out.push(rel);
  }
  return out;
}

interface MutableTracker {
  mediaPaths: string[];
  calls: number;
  okCalls: number;
  lastError?: string;
}

export function createEhSubagentTools(input: EhSubagentToolsInput): { tools: SubagentTool[]; tracker: EhEvidenceTracker } {
  const tracker: MutableTracker = { mediaPaths: [], calls: 0, okCalls: 0 };
  const mediaRoot = input.deps.mediaRoot;
  const jobId = input.jobId;
  // 声明集必须与期望集完全相等：多出的声明在下面逐条拒启；缺声明（tools.json 为空 / 漏写 eh_browse）同样拒启，
  // 绝不静默零工具运行（子代理会空转几轮后按无产出失败）
  const declared = new Set(input.specs.map((spec) => spec.name));
  const missing = EH_SUBAGENT_TOOL_NAMES.filter((name) => !declared.has(name));
  if (missing.length > 0) throw new Error(`agents/eh/tools.json 缺少工具声明：${missing.join("、")}`);

  const tools: SubagentTool[] = input.specs.map((spec): SubagentTool => {
    if (!EH_SUBAGENT_TOOL_NAMES.includes(spec.name as EhSubagentToolName)) {
      // agents/eh/tools.json 只允许登记 eh_browse；多出来的声明直接拒启，避免悄悄扩大子代理工具面
      throw new Error(`agents/eh/tools.json 登记了未知工具：${spec.name}`);
    }
    return {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (args, toolCtx: SubagentToolContext): Promise<SubagentToolResult> => {
        tracker.calls += 1;
        const before = seenLinksOf(jobId);
        try {
          // 内核自己按 action 分派并逐字段校验（typeof / 解析器），这里只做类型桥接
          const result = await execEhBrowseKernel({
            args: args as unknown as EhBrowseKernelInput["args"],
            scope: { conversationId: input.conversationId, scopeKey: jobId, round: jobId },
            deps: input.deps,
            signal: toolCtx.signal,
          });
          tracker.okCalls += 1;
          const textOutput = result.output.map((item) => item.text).join("\n");
          const verifiedUrls = [...seenLinksOf(jobId)].filter((url) => !before.has(url));
          const mediaPaths = extractEhMediaPaths(textOutput, mediaRoot);
          for (const rel of mediaPaths) if (!tracker.mediaPaths.includes(rel)) tracker.mediaPaths.push(rel);
          return { text: textOutput, verifiedUrls, mediaPaths };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          tracker.lastError = text;
          return { text, isError: true };
        }
      },
    };
  });

  return { tools, tracker };
}

/** 任务结束清账：jobId 键只是 seen-links 的临时交接缓冲，绝不残留（回注轮由协调器按自己的 subId 重新登记）。 */
export function releaseEhSeenLinks(jobId: string): void {
  clearSeenLinks(jobId);
}
