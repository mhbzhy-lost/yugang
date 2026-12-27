/**
 * `/coding` 直通运行器的工具面装配（Task 4）。
 *
 *  - 固定 7 工具：共享五件套 `read` / `write` / `edit` / `grep` / `bash`（`createBaseSandboxTools` 单一真源，作用域
 *    `coding:<chatKey>:<epoch>`，本轮附图在首次 bash 时透明懒同步进沙盒）+ `search`（`execSearchKernel`，额度锁按运行器每回合
 *    生成的 `searchRoundKey` 计，沙盒作用域仍是 scopeKey）
 *    + `browser`（`runBrowserSubagent` 嵌套隔离浏览器子代理，抓包经 `createBrowserSandboxSink` 写进**当前 scopeKey** 的沙盒会话）；
 *  - 纯文本模型动态补挂第 8 个 `look`：清单内媒体路径与当前会话沙盒相对路径（含 `browser/<runId>/step-NN.png`）
 *    均直接从本会话沙盒根（7 天非禁区旧路径只读回退 `mediaRoot`）本地读取，过 `shrinkForModelAsync` 压图后交 `describeImage`，
 *    描述文本经 `sanitizeExternalText(text, { maxLen: 2000 })` 清洗、绝不登记 URL；
 *  - 可出站链接只从工具显式返回值收集（`execSearchKernel.verifiedUrls` / 浏览器 `verifiedFinalUrls`，均过 `sanitizeUrl`），
 *    五件套与 look 一条都不上报，沙盒文件 / 网页正文里的链接对模型只是资料；
 *  - 工具说明与 Schema 唯一来源 `agents/coding/tools.json`（search / browser / look），五件套说明来自各自工具包；
 *    代码里的 snake_case 短码（browser_unavailable 等）是回给模型的机器错误码，不是用户回执。
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { Usage } from "@earendil-works/pi-ai";
import { requireMessage, loadPromptText, renderPromptMessage, type PromptSet } from "../prompt/index.ts";
import { runBrowserSubagent, type BrowserSubagentResult } from "../browser/agent.ts";
import type { BrowserClient } from "../browser/client.ts";
import { createBrowserSandboxSink } from "../browser/sandbox-sink.ts";
import { resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import { sanitizeExternalText, sanitizeUrl } from "../external/sanitize.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import { redactSecretsTwice } from "../lib/redact.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { describeImage, isDescribeFiltered } from "../media/describe.ts";
import { DEFAULT_LIMITS } from "../egress/policy.ts";
import { shrinkForModelAsync } from "../media/shrink-image.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import { sanitizeSandboxOutput } from "../sandbox/client.ts";
import { createBaseSandboxTools } from "../subagents/sandbox-base.ts";
import type { SubagentModelRef, SubagentModels, SubagentTool, SubagentToolContext, SubagentToolResult, SubagentToolSpec, SubagentUsageEntry } from "../subagents/types.ts";
import { tryAcquireBrowserLock } from "../tools/browser-shared.ts";
import { scopeOf } from "../tools/kernel-scope.ts";
import { execSearchKernel } from "../tools/search/tool.ts";
import { validateExportPath } from "../tools/sandbox-shared.ts";
import type { ToolPackageDeps } from "../tools/types.ts";

/** 视觉模型固定 7 工具的送模顺序（五件套 + search + browser）。 */
export const CODING_TOOL_ORDER = Object.freeze(["read", "write", "edit", "grep", "bash", "search", "browser"] as const);
/** 纯文本模型动态补挂的第 8 工具。 */
export const CODING_TEXT_ONLY_TOOL = "look";
/** 浏览器侧车单次会话结束 close 的超时。 */
const BROWSER_CLOSE_TIMEOUT_MS = 5_000;
/** browser 单次调用允许的最大动作步数封顶（与主鱼同口径 30）。 */
const BROWSER_MAX_STEPS_CAP = 30;
const BROWSER_MAX_STEPS_DEFAULT = 12;
/** 单次 /coding 回合 look 的调用上限：每张图看一次就够，防模型反复看图刷视觉模型。 */
export const CODING_LOOK_MAX_CALLS = 8;
/** look 压图后的单张上限（与主鱼 look 的 maxBytes 同量级）。 */
const CODING_LOOK_MAX_BYTES = 8 * 1024 * 1024;
/** look 压图前的原始文件上限（与出口媒体上限同源 32 MiB）：高分辨率大图允许先压图再看。 */
const CODING_LOOK_RAW_MAX_BYTES = DEFAULT_LIMITS.maxMediaBytes;
/** search / browser 观测回给模型的上限（码点，与 `runner.ts` 的 `MAX_TOOL_RESULT_CHARS` 对齐）。 */
export const CODING_OBSERVATION_MAX_CHARS = 16_000;
/** coding 单回合 search 的成功次数上限（主鱼与其他子代理仍为默认 3 次）。 */
export const CODING_SEARCH_MAX_CALLS = 8;
/** 出口围栏目录首段（宿主写入的收件箱，不可当图片读；本会话 `browser/` 已放开）。 */
const FENCED_FIRST_SEGMENTS: ReadonlySet<string> = new Set(["meme-inbox"]);

/** 保留换行的观测清洗：脱敏 → 剔 bidi / 零宽 / 控制字符（保留 \n \t）并按码点截断 → 再脱敏。 */
function cleanObservation(text: string, secrets: readonly string[]): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return redactSecretsTwice(text, (input) => sanitizeSandboxOutput(input, CODING_OBSERVATION_MAX_CHARS), secrets);
}

function shortError(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return cleanObservation(raw, secrets).slice(0, 300) || "tool_error";
}

/** 任务期观察：只收集工具显式上报的链接与嵌套浏览器用量。 */
export interface CodingToolTracker {
  readonly verifiedUrls: string[];
  /** 嵌套浏览器子代理的 LLM 用量（按实际命中模型）。 */
  readonly usage: SubagentUsageEntry[];
  searchCalls: number;
  lookCalls: number;
}

export function createCodingToolTracker(): CodingToolTracker {
  return { verifiedUrls: [], usage: [], searchCalls: 0, lookCalls: 0 };
}

function recordVerifiedUrl(tracker: CodingToolTracker, url: string | undefined): void {
  if (!url) return;
  if (!tracker.verifiedUrls.includes(url)) tracker.verifiedUrls.push(url);
}

export interface CodingToolsOptions {
  /** `agents/coding/tools.json` 的 3 个非基座工具声明（search / browser / look）。 */
  readonly specs: readonly SubagentToolSpec[];
  readonly chatKey: string;
  readonly scopeKey: string;
  /** 本会话统一沙盒作用域目录名 `<chatDir>`（缺失时五件套与浏览器落盘均 fail-closed）。 */
  readonly scopeDir?: string;
  /** 本会话统一沙盒绝对根目录（供浏览器直写与 look 直读）。 */
  readonly chatSandboxRoot?: string;
  /** search 额度锁的回合键（运行器每次 runCodingTurn 生成、同回合各 attempt 共享）；缺省回落 scopeKey。 */
  readonly searchRoundKey?: string;
  readonly mediaRoot: string;
  readonly sandboxClient?: SandboxClient;
  /** 纯文本模型：true 时补挂 look。 */
  readonly textOnly: boolean;
  /** 允许 look 直读的媒体相对路径白名单（本轮附图 + 引用图，宿主已围栏）。 */
  readonly viewableMediaRefs?: readonly string[];
  readonly prompts: PromptSet;
  readonly models: SubagentModels;
  readonly visionModel?: SubagentModelRef;
  readonly visionFallbacks?: readonly SubagentModelRef[];
  readonly circuit?: ModelCircuitBreaker;
  readonly searchKey?: string;
  readonly geminiSearch?: GeminiSearchConfig;
  readonly xSearchProxy?: string;
  /** 测试注入：替换 search 内核的 fetch。 */
  readonly searchFetch?: typeof fetch;
  readonly browserEnabled?: boolean;
  readonly browserClient?: BrowserClient;
  readonly browserChain?: readonly SubagentModelRef[];
  readonly browserMaxSteps?: number;
  readonly extraSecrets?: readonly string[];
  readonly tracker: CodingToolTracker;
}

/** 沙盒客户端缺失时的占位：五件套照常声明，调用即回 sandbox_unavailable（不抛出、不中断回合）。 */
function unavailableSandboxClient(): SandboxClient {
  const reject = async (): Promise<never> => {
    throw new Error("sandbox_unavailable");
  };
  return {
    exec: reject,
    read: reject,
    write: reject,
    edit: reject,
    grep: reject,
  } as unknown as SandboxClient;
}

function normalizeMediaRef(ref: string): string {
  return ref.trim().replace(/^\.\//, "").replace(/^sandbox:/, "").replace(/^\/+/, "");
}

/** 沙盒相对路径形态的 ref 归一：只剥 `./` 与 `sandbox:` 前缀；绝对路径保持原样交给 validateExportPath 拒绝。 */
function normalizeSandboxRef(ref: string): string {
  return ref.trim().replace(/^\.\//, "").replace(/^sandbox:/, "");
}

/**
 * 装配 /coding 的送模工具面：`[...五件套, search, browser]`（+ 纯文本模型的 `look`），顺序固定。
 * 每个候选模型 attempt 都重新调用一次（工具闭包绑定当前 scopeKey / 额度 / 观察器，不复用上一个 attempt 的实例）。
 */
export function buildCodingTools(options: CodingToolsOptions): SubagentTool[] {
  const specOf = new Map<string, SubagentToolSpec>();
  for (const spec of options.specs) specOf.set(spec.name, spec);
  const secrets = options.extraSecrets ?? [];
  const tracker = options.tracker;
  const kernelDeps: ToolPackageDeps = {
    prompts: options.prompts,
    mediaRoot: options.mediaRoot,
    ...(options.searchKey !== undefined ? { searchKey: options.searchKey } : {}),
    ...(options.geminiSearch !== undefined ? { geminiSearch: options.geminiSearch } : {}),
    ...(options.xSearchProxy !== undefined ? { xSearchProxy: options.xSearchProxy } : {}),
  };
  // 搜索额度按「回合」计：scopeKey 跨多轮不变（同一帖），直接当额度键会让同一会话累计 3 次后所有新回合都被判 search_used；
  // 沙盒 / 浏览器抓包仍绑定 scopeKey，只有 search 的额度作用域换成 searchRoundKey
  const scope = scopeOf(options.chatKey, options.searchRoundKey ?? options.scopeKey);

  const base = createBaseSandboxTools({
    client: options.scopeDir ? (options.sandboxClient ?? unavailableSandboxClient()) : unavailableSandboxClient(),
    scopeDir: options.scopeDir ?? "_system_unavailable_0000000000000000",
  });

  const search: SubagentTool = {
    ...(specOf.get("search") ?? { name: "search", description: requireMessage(undefined, "coding_tool_search_desc"), parameters: { type: "object" } }),
    execute: async (args, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
      tracker.searchCalls += 1;
      try {
        const res = await execSearchKernel({
          args: args as { query: string; scope?: "cn" | "global" },
          scope,
          deps: kernelDeps,
          signal: ctx.signal,
          ...(options.searchFetch !== undefined ? { fetch: options.searchFetch } : {}),
          maxCalls: CODING_SEARCH_MAX_CALLS,
        });
        for (const url of res.verifiedUrls) recordVerifiedUrl(tracker, sanitizeUrl(url));
        return { text: cleanObservation(res.output.map((part) => part.text).join("\n"), secrets) };
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { text: shortError(err, secrets), isError: true };
      }
    },
  };

  const browser: SubagentTool = {
    ...(specOf.get("browser") ?? { name: "browser", description: requireMessage(undefined, "coding_tool_browser_desc"), parameters: { type: "object" } }),
    execute: async (args, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
      const client = options.browserEnabled ? options.browserClient : undefined;
      const chain = options.browserChain ?? [];
      if (!client || chain.length === 0) return { text: "browser_unavailable", isError: true };
      const task = typeof args["task"] === "string" ? args["task"].trim() : "";
      if (!task) return { text: "browser_task_missing", isError: true };
      const startUrl = typeof args["startUrl"] === "string" && args["startUrl"].trim() ? args["startUrl"].trim() : undefined;
      // 侧车全局单飞：被拒不消耗额度、不 close
      const release = tryAcquireBrowserLock();
      if (!release) return { text: "browser_busy", isError: true };

      const runId = randomUUID();
      let closeWarning: string | undefined;
      let closed = false;
      const closeSession = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        try {
          await client.close(runId, AbortSignal.timeout(BROWSER_CLOSE_TIMEOUT_MS));
        } catch (error) {
          closeWarning = `client_close_failed: ${shortError(error, secrets)}`;
        }
      };

      try {
        // 抓包与截图直写当前会话统一沙盒目录（与五件套同源）
        const sandboxSink = createBrowserSandboxSink({
          runId,
          ...(options.chatSandboxRoot !== undefined ? { sandboxDir: options.chatSandboxRoot } : {}),
          extraSecrets: secrets,
        });
        const [primary, ...fallbacks] = chain;
        const maxSteps = Math.max(1, Math.min(BROWSER_MAX_STEPS_CAP, Math.floor(options.browserMaxSteps ?? BROWSER_MAX_STEPS_DEFAULT)));
        const result = await runBrowserSubagent({
          runId,
          persona: "coding",
          task,
          ...(startUrl !== undefined ? { startUrl } : {}),
          maxSteps,
          models: options.models as never,
          modelRef: primary,
          ...(fallbacks.length > 0 ? { fallbackModelRefs: fallbacks } : {}),
          ...(options.circuit ? { circuit: options.circuit } : {}),
          prompts: options.prompts,
          client,
          sandboxSink,
          extraSecrets: secrets,
          signal: ctx.signal,
        });
        // 用量在 abort 分支同样归集；provider / model 按实际命中模型（含兜底链接管）
        const usedModel = result.model ?? primary;
        if (result.usage) {
          const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
          const usage = result.usage as Usage;
          tracker.usage.push({
            provider: usedModel.provider,
            model: usedModel.modelId,
            input: num(usage.input),
            output: num(usage.output),
            cacheRead: num(usage.cacheRead),
            cacheWrite: num(usage.cacheWrite),
          });
        }
        if (ctx.signal.aborted) {
          throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("aborted");
        }
        // 成功拿到结果：先清场再回执（close 失败只记告警）
        await closeSession();
        // 仅上报浏览器经 SSRF 守卫核验过的 finalUrl；页面正文里的链接一概不入
        for (const url of result.verifiedFinalUrls) recordVerifiedUrl(tracker, sanitizeUrl(url));
        const empty = result.aborted && result.steps.length === 0;
        return {
          text: renderBrowserObservation(result, closeWarning, secrets, options.prompts.messages),
          ...(empty ? { isError: true } : {}),
        };
      } finally {
        await closeSession();
        release();
      }
    },
  };

  const tools: SubagentTool[] = [...base.tools, search, browser];

  if (options.textOnly) {
    const viewable = new Set((options.viewableMediaRefs ?? []).map(normalizeMediaRef));
    const look: SubagentTool = {
      ...(specOf.get("look") ?? { name: "look", description: requireMessage(undefined, "coding_tool_look_desc"), parameters: { type: "object" } }),
      execute: async (args, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
        tracker.lookCalls += 1;
        if (tracker.lookCalls > CODING_LOOK_MAX_CALLS) return { text: "look_used", isError: true };
        const rawRef = typeof args["ref"] === "string" ? args["ref"].trim() : "";
        const question = typeof args["question"] === "string" ? args["question"].trim().slice(0, 200) : "";
        if (!rawRef) return { text: "look_missing", isError: true };
        const mediaRef = normalizeMediaRef(rawRef);
        const sandboxRef = normalizeSandboxRef(rawRef);
        let file: string;
        if (viewable.has(mediaRef)) {
          // 清单内媒体路径：优先本会话沙盒，7 天非禁区旧路径只读回退 mediaRoot
          const resolved = options.chatSandboxRoot
            ? resolveChatOrLegacyReadable({ chatRoot: options.chatSandboxRoot, legacyMediaRoot: options.mediaRoot, relPath: mediaRef })
            : resolveChatOrLegacyReadable({ chatRoot: options.mediaRoot, relPath: mediaRef });
          if (!resolved.ok) return { text: resolved.reason === "missing" ? "look_missing" : "look_outside", isError: true };
          file = resolved.real;
        } else {
          // 其余一律当当前会话沙盒里的相对路径（放开 browser/<runId>/step-NN.png，禁 meme-inbox 与未授权 inbound）
          if (!options.chatSandboxRoot) return { text: "sandbox_unavailable", isError: true };
          let path: string;
          try {
            path = validateExportPath(sandboxRef);
          } catch {
            return { text: "look_outside", isError: true };
          }
          const firstSegment = (path.split("/")[0] ?? "").toLowerCase();
          if (FENCED_FIRST_SEGMENTS.has(firstSegment) || (firstSegment === "inbound" && !viewable.has(path))) {
            return { text: "look_outside", isError: true };
          }
          const resolved = resolveChatOrLegacyReadable({ chatRoot: options.chatSandboxRoot, relPath: path });
          if (!resolved.ok) return { text: resolved.reason === "missing" ? "look_missing" : "look_outside", isError: true };
          file = resolved.real;
        }
        // 原文件字节上限（32 MiB）：小像素但体积巨大的文件在压图前即拒绝（shrinkForModelAsync 只管像素，不看文件字节数）
        let rawBytes: number;
        try {
          rawBytes = statSync(file).size;
        } catch {
          return { text: "look_missing", isError: true };
        }
        if (rawBytes > CODING_LOOK_RAW_MAX_BYTES) return { text: "media_big", isError: true };
        const shrunk = await shrinkForModelAsync({ file, signal: ctx.signal });
        if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("aborted");
        if (!shrunk.ok) return { text: shrunk.reason === "too_big" ? "media_big" : "look_type", isError: true };
        if (shrunk.buffer.byteLength > CODING_LOOK_MAX_BYTES) return { text: "media_big", isError: true };
        if (!options.visionModel) return { text: "look_novision", isError: true };
        const basePrompt = options.prompts.messages["look_describe"] ?? loadPromptText("frames/vision-describe.md");
        const described = await describeImage(
          {
            models: options.models as never,
            visionModel: options.visionModel,
            ...(options.visionFallbacks !== undefined ? { visionFallbacks: options.visionFallbacks } : {}),
            ...(options.circuit ? { circuit: options.circuit } : {}),
            prompts: options.prompts,
          },
          shrunk.buffer.toString("base64"),
          shrunk.mimeType,
          ctx.signal,
          question ? `${basePrompt}\n${renderPromptMessage(undefined, "coding_look_question", { question })}` : undefined,
        );
        if (!described.ok) return { text: isDescribeFiltered(described) ? "look_filtered" : "look_failed", isError: true };
        // 视觉模型的描述是外部文本：基础清洗 + 2000 码点截断，绝不登记其中的 URL
        const text = sanitizeExternalText(described.text, { maxLen: 2000 });
        if (!text) return { text: "look_failed", isError: true };
        return { text };
      },
    };
    tools.push(look);
  }

  return tools;
}

/** 回给 coding 模型的浏览器观测：摘要 + 已核验停留网址 + 沙盒抓包文件（供 read / grep 翻看）。 */
function renderBrowserObservation(
  result: BrowserSubagentResult,
  closeWarning: string | undefined,
  secrets: readonly string[],
  messages: Readonly<Record<string, string>>,
): string {
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars);
  const lines = [
    t("coding_browser_result_header", { steps: String(result.steps.length), aborted: result.aborted ? t("coding_browser_aborted") : "" }),
  ];
  if (result.error) lines.push(t("coding_browser_status", { error: result.error }));
  if (result.summary) lines.push(t("coding_browser_summary"), result.summary);
  if (result.verifiedFinalUrls.length > 0) {
    lines.push(t("coding_browser_verified_header"), ...result.verifiedFinalUrls.map((url) => `- ${url}`));
  }
  if (result.indexFile) lines.push(t("coding_browser_index", { file: result.indexFile }));
  if (result.sandboxFiles.length > 0) {
    lines.push(t("coding_browser_sandbox_files", { count: String(result.sandboxFiles.length), files: result.sandboxFiles.join(", ") }));
  }
  if (result.indexFile || result.sandboxFiles.length > 0) lines.push(t("coding_browser_hint"));
  const warnings = [...result.warnings, ...(closeWarning ? [closeWarning] : [])];
  if (warnings.length > 0) lines.push(t("coding_browser_warnings", { warnings: warnings.join("；") }));
  return cleanObservation(lines.join("\n"), secrets);
}
