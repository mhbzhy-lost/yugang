/**
 * browser —— 主鱼隔离浏览器工具包（deferred: true）。
 *
 * 契约要点：
 *  - 恒返回 ToolRegistration（即使未配置 browserServerUrl，确保 npm run prompts 与工具目录一致）；
 *    browserEnabled() === false 报 browser_disabled，缺侧车地址/桩报 browser_unavailable。
 *  - 全局单飞锁（browserBusy，finally 释放，并发报 browser_busy）+ LiveDoc 每轮限额
 *    （browserMaxPerRound，参照 sandbox-shared.ts 同步原子占位）。
 *  - 通过 runBrowserSubagent 驱动独立子代理（models.browser），将保留换行的全量抓包写入
 *    resolveSandboxClient(deps) 对应的 `(group × persona)` 沙盒工作区；
 *  - 每步在 onStep 回调中立刻调用 await api.details(partial, context) 渐进提交审计详情，
 *    harness 超时中止仍保留已完成步骤；
 *  - tool-surface.ts 跳过通用 withSeenLinkHarvest，仅在此处对守卫核验通过的 verifiedFinalUrls
 *    显式调用 recordSeenLinks。
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { runBrowserSubagent } from "../../browser/agent.ts";
import { createHttpBrowserClient, type BrowserClient } from "../../browser/client.ts";
import { createBrowserSandboxSink, sanitizeBrowserCaptureText } from "../../browser/sandbox-sink.ts";
import { validateBrowserUrl } from "../../browser/ssrf.ts";
import { recordSeenLinks } from "../../egress/seen-links.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { isBrowserBusy, tryAcquireBrowserLock } from "../browser-shared.ts";
import { resolveSandboxClient } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

const MAX_TASK_CHARS = 2000;
const DEFAULT_MAX_STEPS = 12;
const DEFAULT_MAX_PER_ROUND = 2;
const DEFAULT_PERSONA = "默认";

interface BrowserArgs {
  task: string;
  startUrl?: string;
}

export interface BrowserToolAuditDetails {
  runId: string;
  chatKey: string;
  persona: string;
  triggeredBy: string;
  task: string;
  stepCount: number;
  aborted: boolean;
  error?: string;
  warnings: string[];
  sandboxFiles: string[];
  indexFile?: string;
  steps: Array<{
    step: number;
    action: string;
    params?: Record<string, unknown>;
    requestUrl?: string;
    finalUrl?: string;
    title?: string;
    status?: number;
    observationExcerpt?: string;
    sandboxFiles?: string[];
    screenshotRelPath?: string;
    durationMs: number;
    error?: string;
  }>;
}

type RoundSlotState = { round: unknown; inFlight: number; succeeded: number };
const BROWSER_SLOTS_BY_DEPS = new WeakMap<ToolPackageDeps, Map<ConversationId, RoundSlotState>>();

function slotTableFor(deps: ToolPackageDeps): Map<ConversationId, RoundSlotState> {
  let table = BROWSER_SLOTS_BY_DEPS.get(deps);
  if (!table) {
    table = new Map<ConversationId, RoundSlotState>();
    BROWSER_SLOTS_BY_DEPS.set(deps, table);
  }
  return table;
}

function resolveBrowserClient(deps: ToolPackageDeps, extraSecrets: readonly string[]): BrowserClient | undefined {
  if (deps.browserClient) return deps.browserClient;
  const url = deps.browserServerUrl?.trim();
  if (!url) return undefined;
  return createHttpBrowserClient({
    baseUrl: url,
    ...(deps.browserServerToken?.trim() ? { token: deps.browserServerToken.trim() } : {}),
    extraSecrets,
  });
}

function acquireBrowserRoundSlot(
  deps: ToolPackageDeps,
  conversationId: ConversationId,
  round: unknown,
  limitReachedMessage: string,
): { settle: (ok: boolean) => void } {
  const rawMax = deps.browserMaxPerRound?.() ?? DEFAULT_MAX_PER_ROUND;
  const limit = Math.max(1, Math.min(5, Math.floor(rawMax)));
  const table = slotTableFor(deps);

  // 检查与占位之间无 await，保证并发调用原子生效
  let state = table.get(conversationId);
  if (state === undefined || !Object.is(state.round, round)) {
    state = { round, inFlight: 0, succeeded: 0 };
    table.set(conversationId, state);
  }
  if (state.inFlight + state.succeeded >= limit) {
    throw new Error(limitReachedMessage);
  }
  state.inFlight += 1;
  const entry = state;
  let settled = false;

  return {
    settle(ok: boolean) {
      if (settled) return;
      settled = true;
      if (table.get(conversationId) !== entry) return;
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (ok) {
        entry.succeeded += 1;
      } else if (entry.inFlight === 0 && entry.succeeded === 0) {
        table.delete(conversationId);
      }
    },
  };
}

function formatBrowserToolOutput(
  result: Awaited<ReturnType<typeof runBrowserSubagent>>,
  allowScreenshotSend: boolean,
): string {
  const lines: string[] = [
    `[浏览器子代理结果] runId=${result.runId} steps=${result.steps.length}${result.aborted ? " (已中止/未完全结束)" : ""}`,
  ];
  if (result.error) {
    lines.push(`状态说明：${result.error}`);
  }
  lines.push(`摘要：\n${result.summary}`);
  if (result.verifiedFinalUrls.length > 0) {
    lines.push(`已核验停留网址：\n${result.verifiedFinalUrls.map((u) => `- ${u}`).join("\n")}`);
  }
  if (result.indexFile) {
    lines.push(`沙盒索引：${result.indexFile}`);
  }
  if (result.sandboxFiles.length > 0) {
    lines.push(`沙盒抓包分片（共 ${result.sandboxFiles.length} 个）：${result.sandboxFiles.join(", ")}`);
  }
  if (result.indexFile || result.sandboxFiles.length > 0) {
    lines.push(
      allowScreenshotSend
        ? "提示：如需核对完整网页正文、表格或长列表，请用 tool_search 加载 sandbox_grep / sandbox_read / sandbox_exec（可用 python3 解析 index.json 与分片文本）读取上述沙盒文件；截屏不会自动发出，如需发到群里请用下方 browser/... 路径调 say_media。"
        : "提示：如需核对完整网页正文、表格或长列表，请用 tool_search 加载 sandbox_grep / sandbox_read / sandbox_exec（可用 python3 解析 index.json 与分片文本）读取上述沙盒文件；截屏不会自动发送到群里。",
    );
  }
  if (result.screenshots.length > 0) {
    if (allowScreenshotSend) {
      const mediaRefs = result.screenshots.map((s) => (s.startsWith("browser/") ? s : `browser/${s}`));
      lines.push(`侧车截屏（可直接传给 say_media 发送）：${mediaRefs.join(", ")}`);
    } else {
      lines.push(`侧车截屏（仅存档，不自动发送）：${result.screenshots.join(", ")}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push(`告警：${result.warnings.join("；")}`);
  }
  return lines.join("\n");
}

export function createBrowserTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  const messages = deps.prompts.messages;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<BrowserArgs>(manifest),
    execute: async (args, api, context) => {
      if (deps.browserEnabled?.() === false) {
        throw new Error(messages["browser_disabled"] ?? "隔离浏览器功能当前已关闭");
      }

      const extraSecrets = deps.browserServerToken?.trim() ? [deps.browserServerToken.trim()] : [];
      const client = resolveBrowserClient(deps, extraSecrets);
      if (!client) {
        throw new Error(messages["browser_unavailable"] ?? "隔离浏览器服务当前不可用");
      }

      // 浏览器子代理模型按会话现解析（models.byGroup）：回调给了就盖过静态 browserModel，未覆盖的会话仍用静态值
      const convId = String(api.conversationId);
      const modelRef = deps.browserModelOf?.(convId) ?? deps.browserModel;
      const browserFallbacks = deps.browserFallbacksOf ? deps.browserFallbacksOf(convId) : deps.browserFallbacks;
      const hasMountedCandidate = deps.models && modelRef && [modelRef, ...(browserFallbacks ?? [])].some(
        (ref) => Boolean(deps.models!.getModel(ref.provider, ref.modelId)),
      );
      if (!hasMountedCandidate) {
        throw new Error(messages["browser_model_missing"] ?? "隔离浏览器子代理模型未配置或未挂载");
      }

      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (task.length === 0 || task.length > MAX_TASK_CHARS) {
        throw new Error(messages["browser_task_bad"] ?? "task 不能为空且不能超过 2000 字");
      }

      let startUrl: string | undefined;
      if (args.startUrl !== undefined) {
        if (typeof args.startUrl !== "string") {
          throw new Error(messages["browser_url_bad"] ?? "startUrl 必须是合法的公网 http/https 网址");
        }
        const trimmedUrl = args.startUrl.trim();
        if (trimmedUrl.length > 0) {
          const check = validateBrowserUrl(trimmedUrl);
          if (!check.ok) {
            throw new Error(messages["browser_url_bad"] ?? "startUrl 必须是合法的公网 http/https 网址");
          }
          startUrl = check.url;
        }
      }

      if (isBrowserBusy()) {
        throw new Error(messages["browser_busy"] ?? "当前已有其他浏览器任务正在运行");
      }

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      if (round === undefined || round === null) {
        throw new Error(messages["browser_round_missing"] ?? "当前轮次不可用");
      }

      // 在任何后续 await 前同步校验全局锁与轮内占位，确保并发竞态下既互斥又不误扣额度
      if (isBrowserBusy()) {
        throw new Error(messages["browser_busy"] ?? "当前已有其他浏览器任务正在运行");
      }

      const limitMessage = messages["browser_limit_reached"] ?? "这一轮浏览器调用次数已达上限";
      const slot = acquireBrowserRoundSlot(deps, api.conversationId, round, limitMessage);
      const releaseBrowserLock = tryAcquireBrowserLock();
      if (!releaseBrowserLock) {
        slot.settle(false);
        throw new Error(messages["browser_busy"] ?? "当前已有其他浏览器任务正在运行");
      }

      try {
        const runId = randomUUID().toLowerCase();
        const convKey = String(api.conversationId);
        const scope = deps.sessionScopeOf?.(convKey);
        const chatKey = scope?.chatKey || deps.chatKeyOf?.(convKey) || convKey;
        const persona = scope?.persona || DEFAULT_PERSONA;
        const trigger = deps.triggerOf?.(round);
        const triggeredBy = trigger?.userId !== undefined ? String(trigger.userId) : "unknown";
        const safeTask = sanitizeBrowserCaptureText(task, MAX_TASK_CHARS, extraSecrets);
        const maxSteps = Math.max(1, Math.min(30, Math.floor(deps.browserMaxSteps?.() ?? DEFAULT_MAX_STEPS)));

        const sandboxClient = resolveSandboxClient(deps);
        const sandboxSink = createBrowserSandboxSink({
          runId,
          conversationId: api.conversationId,
          sandboxClient,
          extraSecrets,
        });

        const result = await runBrowserSubagent({
          runId,
          persona,
          task,
          ...(startUrl !== undefined ? { startUrl } : {}),
          maxSteps,
          models: deps.models,
          modelRef,
          ...(browserFallbacks !== undefined ? { fallbackModelRefs: browserFallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          prompts: deps.prompts,
          client,
          sandboxSink,
          extraSecrets,
          signal: context?.abortSignal,
          onStep: async (_step, allSteps) => {
            if (typeof api.details !== "function") return;
            const partial: BrowserToolAuditDetails = {
              runId,
              chatKey,
              persona,
              triggeredBy,
              task: safeTask,
              stepCount: allSteps.length,
              aborted: true,
              warnings: [],
              sandboxFiles: allSteps.flatMap((s) => s.sandboxFiles ?? []),
              steps: allSteps.map((s) => ({ ...s })),
            };
            await api.details(partial as never, context ?? BACKGROUND_CONTEXT);
          },
        });

        const finalDetails: BrowserToolAuditDetails = {
          runId: result.runId,
          chatKey,
          persona,
          triggeredBy,
          task: safeTask,
          stepCount: result.steps.length,
          aborted: result.aborted,
          ...(result.error ? { error: result.error } : {}),
          warnings: [...result.warnings],
          sandboxFiles: [...result.sandboxFiles],
          ...(result.indexFile ? { indexFile: result.indexFile } : {}),
          steps: result.steps.map((s) => ({ ...s })),
        };

        if (context?.abortSignal?.aborted) {
          slot.settle(result.steps.length > 0);
          const abortReason = context.abortSignal.reason;
          throw abortReason instanceof Error ? abortReason : new Error(result.error ?? "浏览器任务已中止");
        }

        if (result.verifiedFinalUrls.length > 0) {
          recordSeenLinks(round, result.verifiedFinalUrls);
        }

        const allowScreenshotSend = deps.browserScreenshotSendAllowed?.(chatKey) === true;

        if (result.aborted && result.steps.length === 0) {
          slot.settle(false);
          return {
            output: [{ type: "text", text: formatBrowserToolOutput(result, allowScreenshotSend) }],
            isError: true,
            details: finalDetails as never,
            ...(result.usage ? { usage: result.usage } : {}),
          };
        }

        slot.settle(true);
        return {
          output: [{ type: "text", text: formatBrowserToolOutput(result, allowScreenshotSend) }],
          details: finalDetails as never,
          ...(result.usage ? { usage: result.usage } : {}),
        };
      } catch (err) {
        slot.settle(false);
        throw err;
      } finally {
        releaseBrowserLock();
      }
    },
  });
}
