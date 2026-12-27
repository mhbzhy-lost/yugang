/**
 * browser —— 隔离浏览器子代理内核工具包（经 agents/browser/ bundle 加载，主鱼不直连）。
 *
 * 契约要点：
 *  - 恒返回 ToolRegistration（即使未配置 browserServerUrl，确保 npm run prompts 与工具目录一致）；
 *    browserEnabled() === false 报 browser_disabled，缺侧车地址/桩报 browser_unavailable。
 *  - 全局单飞锁（browserBusy，finally 释放，并发报 browser_busy）+ 每轮限额 browserMaxPerRound（按 scopeKey 计数：
 *    主鱼 roundScopeKey(round)、子代理 jobId，参照 kernel-scope.ts 同步原子占位）。
 *  - 通过 runBrowserSubagent 驱动独立子代理（models.browser），将保留换行的全量抓包写入
 *    resolveSandboxClient(deps) 对应的 `(group × persona)` 沙盒工作区；
 *  - 每步在 onStep 回调中立刻调用 await api.details(partial, context) 渐进提交审计详情，
 *    harness 超时中止仍保留已完成步骤；
 *  - tool-surface.ts 跳过通用 withSeenLinkHarvest，仅在此处对守卫核验通过的 verifiedFinalUrls
 *    显式调用 recordSeenLinks；
 *  - 每轮结束（成功 / 中止 / 抛错）在 finally 里先 client.close(runId) 轮末清场（跨 runId 强清场），再释放单飞锁。
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { runBrowserSubagent } from "../../browser/agent.ts";
import { createHttpBrowserClient, type BrowserClient, type BrowserContentKind } from "../../browser/client.ts";
import { createBrowserSandboxSink, sanitizeBrowserCaptureText } from "../../browser/sandbox-sink.ts";
import { validateBrowserUrl } from "../../browser/ssrf.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../../channel/chat-sandbox.ts";
import { recordSeenLinks } from "../../egress/seen-links.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { roundScopeKey, ScopeStateTable } from "../kernel-scope.ts";
import { isBrowserBusy, tryAcquireBrowserLock } from "../browser-shared.ts";
import { resolveSandboxClient } from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";

const MAX_TASK_CHARS = 2000;
const DEFAULT_MAX_STEPS = 12;
const DEFAULT_MAX_PER_ROUND = 2;
const DEFAULT_PERSONA = "默认";
/** 轮末清场（client.close）的硬超时：sidecar 内部再配 5s SIGKILL 兜底。 */
const CLOSE_TIMEOUT_MS = 5_000;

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
    contentKind?: BrowserContentKind;
    durationMs: number;
    error?: string;
  }>;
}

/** 会话 → scopeKey（主鱼 = roundScopeKey(round)、子代理 = jobId）的轮内额度；按 deps 隔离（测试各自新建 deps）。 */
type RoundSlotState = { scopeKey: string; inFlight: number; succeeded: number };
const BROWSER_SLOTS_BY_DEPS = new WeakMap<ToolPackageDeps, ScopeStateTable<RoundSlotState>>();

function slotTableFor(deps: ToolPackageDeps): ScopeStateTable<RoundSlotState> {
  let table = BROWSER_SLOTS_BY_DEPS.get(deps);
  if (!table) {
    table = new ScopeStateTable<RoundSlotState>();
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

/** browserMaxPerRound 轮内额度：scopeKey 相同才累计（主鱼 roundScopeKey(round)、子代理 jobId），检查与占位之间无 await。 */
function acquireBrowserRoundSlot(
  deps: ToolPackageDeps,
  conversationId: ConversationId,
  scopeKey: string,
  limitReachedMessage: string,
): { settle: (ok: boolean) => void } {
  const rawMax = deps.browserMaxPerRound?.() ?? DEFAULT_MAX_PER_ROUND;
  const limit = Math.max(1, Math.min(5, Math.floor(rawMax)));
  const table = slotTableFor(deps);
  const owner = String(conversationId);

  // 检查与占位之间无 await，保证并发调用原子生效
  const state = table.resolve(owner, scopeKey, (key) => ({ scopeKey: key, inFlight: 0, succeeded: 0 }));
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
      if (table.get(owner, scopeKey) !== entry) return;
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (ok) {
        entry.succeeded += 1;
      } else if (entry.inFlight === 0 && entry.succeeded === 0) {
        table.delete(owner, scopeKey);
      }
    },
  };
}

/** 拼模型可见回执：runId / 状态 / 摘要 / 已核验网址 / 沙盒路径 / 告警（单轨抓包，无截屏提示）。 */
function formatBrowserToolOutput(
  result: Awaited<ReturnType<typeof runBrowserSubagent>>,
  closeWarning?: string,
): string {
  const lines: string[] = [
    renderPromptMessage(undefined, "browser_tool_result_header", { runId: result.runId, steps: String(result.steps.length), flag: result.aborted ? requireMessage(undefined, "browser_result_aborted") : "" }),
  ];
  if (result.error) {
    lines.push(renderPromptMessage(undefined, "browser_tool_status", { error: result.error }));
  }
  lines.push(`${requireMessage(undefined, "browser_tool_summary")}\n${result.summary}`);
  if (result.verifiedFinalUrls.length > 0) {
    lines.push(`${requireMessage(undefined, "browser_tool_verified_urls")}\n${result.verifiedFinalUrls.map((u) => `- ${u}`).join("\n")}`);
  }
  if (result.indexFile) {
    lines.push(renderPromptMessage(undefined, "browser_tool_index", { file: result.indexFile }));
  }
  if (result.sandboxFiles.length > 0) {
lines.push(renderPromptMessage(undefined, "browser_tool_sandbox_files", { count: String(result.sandboxFiles.length), files: result.sandboxFiles.join(", ") }));
  }
  if (result.indexFile || result.sandboxFiles.length > 0) {
    lines.push(
      requireMessage(undefined, "browser_tool_tip"),
    );
  }
  const warnings = [...result.warnings, ...(closeWarning ? [closeWarning] : [])];
  if (warnings.length > 0) {
    lines.push(renderPromptMessage(undefined, "browser_tool_warnings", { warnings: warnings.join("；") }));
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
        throw new Error(requireMessage(messages, "browser_disabled"));
      }

      const extraSecrets = deps.browserServerToken?.trim() ? [deps.browserServerToken.trim()] : [];
      const client = resolveBrowserClient(deps, extraSecrets);
      if (!client) {
        throw new Error(requireMessage(messages, "browser_unavailable"));
      }

      // 浏览器子代理模型按会话现解析（models.byGroup）：回调给了就盖过静态 browserModel，未覆盖的会话仍用静态值
      const convId = String(api.conversationId);
      const modelRef = deps.browserModelOf?.(convId) ?? deps.browserModel;
      const browserFallbacks = deps.browserFallbacksOf ? deps.browserFallbacksOf(convId) : deps.browserFallbacks;
      const hasMountedCandidate = deps.models && modelRef && [modelRef, ...(browserFallbacks ?? [])].some(
        (ref) => Boolean(deps.models!.getModel(ref.provider, ref.modelId)),
      );
      if (!hasMountedCandidate) {
        throw new Error(requireMessage(messages, "browser_model_missing"));
      }

      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (task.length === 0 || task.length > MAX_TASK_CHARS) {
        throw new Error(requireMessage(messages, "browser_task_bad"));
      }

      let startUrl: string | undefined;
      if (args.startUrl !== undefined) {
        if (typeof args.startUrl !== "string") {
          throw new Error(requireMessage(messages, "browser_url_bad"));
        }
        const trimmedUrl = args.startUrl.trim();
        if (trimmedUrl.length > 0) {
          const check = validateBrowserUrl(trimmedUrl);
          if (!check.ok) {
            throw new Error(requireMessage(messages, "browser_url_bad"));
          }
          startUrl = check.url;
        }
      }

      if (isBrowserBusy()) {
        throw new Error(requireMessage(messages, "browser_busy"));
      }

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      if (round === undefined || round === null) {
        throw new Error(requireMessage(messages, "browser_round_missing"));
      }

      // 在任何后续 await 前同步校验全局锁与轮内占位，确保并发竞态下既互斥又不误扣额度
      if (isBrowserBusy()) {
        throw new Error(requireMessage(messages, "browser_busy"));
      }

      const limitMessage = requireMessage(messages, "browser_limit_reached");
      const slot = acquireBrowserRoundSlot(deps, api.conversationId, roundScopeKey(round), limitMessage);
      const releaseBrowserLock = tryAcquireBrowserLock();
      if (!releaseBrowserLock) {
        slot.settle(false);
        throw new Error(requireMessage(messages, "browser_busy"));
      }

      // 轮末清场：无论成功 / 中止 / 抛错，都先 client.close(runId) 再释放单飞锁（跨 runId 强清场）
      let runId: string | undefined;
      let closed = false;
      let closeWarning: string | undefined;
      const closeSession = async (): Promise<void> => {
        if (runId === undefined || closed) return;
        closed = true;
        try {
          await client.close(runId, AbortSignal.timeout(CLOSE_TIMEOUT_MS));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          closeWarning = `client_close_failed: ${sanitizeBrowserCaptureText(msg, 200, extraSecrets) || "unknown error"}`;
        }
      };

      try {
        runId = randomUUID().toLowerCase();
        const convKey = String(api.conversationId);
        const scope = deps.sessionScopeOf?.(convKey);
        const chatKey = scope?.chatKey || deps.chatKeyOf?.(convKey) || convKey;
        const persona = scope?.persona || DEFAULT_PERSONA;
        const trigger = deps.triggerOf?.(round);
        const triggeredBy = trigger?.userId !== undefined ? String(trigger.userId) : "unknown";
        const safeTask = sanitizeBrowserCaptureText(task, MAX_TASK_CHARS, extraSecrets);
        const maxSteps = Math.max(1, Math.min(30, Math.floor(deps.browserMaxSteps?.() ?? DEFAULT_MAX_STEPS)));

        const sandboxClient = resolveSandboxClient(deps);
        const resolvedChatKey = scope?.chatKey ?? deps.chatKeyOf?.(convKey);
        const sandboxDir = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), resolvedChatKey);
        const sandboxSink = createBrowserSandboxSink({
          runId,
          conversationId: resolvedChatKey ?? convKey,
          ...(sandboxDir ? { sandboxDir } : {}),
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
          throw abortReason instanceof Error ? abortReason : new Error(result.error ?? requireMessage(undefined, "browser_result_aborted"));
        }

        if (result.verifiedFinalUrls.length > 0) {
          recordSeenLinks(round, result.verifiedFinalUrls);
        }

        // 成功拿到结果：先清场再回执（close 失败只记告警，不影响已出结果）
        await closeSession();

        if (result.aborted && result.steps.length === 0) {
          slot.settle(false);
          return {
            output: [{ type: "text", text: formatBrowserToolOutput(result, closeWarning) }],
            isError: true,
            details: finalDetails as never,
            ...(result.usage ? { usage: result.usage } : {}),
          };
        }

        slot.settle(true);
        return {
          output: [{ type: "text", text: formatBrowserToolOutput(result, closeWarning) }],
          details: finalDetails as never,
          ...(result.usage ? { usage: result.usage } : {}),
        };
      } catch (err) {
        slot.settle(false);
        throw err;
      } finally {
        await closeSession();
        releaseBrowserLock();
      }
    },
  });
}
