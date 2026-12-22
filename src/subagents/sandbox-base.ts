/**
 * 子代理统一五件套沙盒基座（统一 Agent 沙盒基座 Task 4）。
 *
 * 所有 `runCleanSubagent` 需沙盒的多轮子代理（research / eh / news；draw 与 meme-ingest 无沙盒需求不传 sandbox）在运行器基座层自动挂载与主鱼同源的标准五件套
 * `read` / `write` / `edit` / `grep` / `bash`：Schema 与说明的单一真源是 `src/tools/{read,write,edit,grep,bash}/` 五个工具包
 * （模块级惰性缓存一次），执行 100% 经 HTTP 发往无网 yugang-sandbox sidecar；作用域为一次性任务沙盒 `job:<agent>:<runId>`
 * （`subagentSandboxScopeOf`），任务结束由运行器 `finally` 调 `destroySandboxScope` 立即回收目录与 UID 槽位。
 *
 *  - 媒体过桥对模型隐藏：任务帧附带的合法媒体相对路径（`initialMediaRefs`，如 `inbound/*`、`eh/*`）在首次 `bash` 时由内核
 *    `autoStageMediaForSandbox` 按原始字节懒同步进任务沙盒；脚本生成的成品由 `harvestSubagentSandboxArtifacts` 在销毁前自动
 *    提取落盘 `<mediaRoot>/sandbox/`，模型无需（也没有）import / export 工具；
 *  - 外链红线（Review Focus #4）：五件套绝不返回 `verifiedUrls`——沙盒文件 / bash 输出里出现的任何 URL 对子代理只是资料，
 *    运行器 `collectEvidence` 只认工具显式上报，所以一条都洗不进 `SubagentOutcome.verifiedUrls`；
 *  - 回给子代理的全部文本（含回执）先经 `sanitizeSandboxOutput` + 双遍 `redactSecrets` 清洗脱敏；外部中止原样抛出交运行器收口。
 */
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FILE_EXT } from "../egress/policy.ts";
import { redactSecretsTwice } from "../lib/redact.ts";
import { sniffImageMagic } from "../media/image-ops.ts";
import { sanitizeSandboxOutput, type SandboxClient } from "../sandbox/client.ts";
import { loadToolManifests, toolFullDescription } from "../tools/manifest.ts";
import type { ToolManifest } from "../tools/types.ts";
import {
  BASE_SANDBOX_TOOL_NAMES,
  execSandboxOpKernel,
  exportSandboxFileToMedia,
  subagentSandboxScopeOf,
  type BaseSandboxToolName,
} from "../tools/sandbox-shared.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "./types.ts";

export { BASE_SANDBOX_TOOL_NAMES, subagentSandboxScopeOf, type BaseSandboxToolName };

/** 回给子代理的单条沙盒文本上限（码点）：与原沙盒工程师子代理同口径。 */
export const SANDBOX_TOOL_TEXT_MAX_CHARS = 16_000;
/** 结算前最多尝试提取的候选产物数（每个都要一次二进制往返，封顶防拖尾）。 */
export const HARVEST_MAX_ARTIFACTS = 4;

const IMAGE_EXT: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** 魔数识别出的格式名 → 出口后缀必须一致（与 look 的 readLookImage 同一张表）。 */
const SNIFF_EXT: Readonly<Record<string, string>> = { ".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".gif": "gif", ".webp": "webp" };
/** 产物收获时排除的媒体根子目录前缀（首段，小写比较）：宿主直写 / 入站 / 其它出口围栏目录，不是子代理在沙盒里生成的东西。 */
const HARVEST_EXCLUDED_PREFIXES: readonly string[] = ["eh", "inbound", "gen", "sandbox", "screenshots", "browser", "meme-inbox"];

/** 沙盒文本清洗：脱敏 → 剔 bidi / 零宽 / 控制字符（保留换行与制表符）并按码点截断 → 再脱敏。 */
function sanitizeSandboxToolText(text: string, maxChars: number = SANDBOX_TOOL_TEXT_MAX_CHARS): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return redactSecretsTwice(text, (input) => sanitizeSandboxOutput(input, maxChars), []);
}

// =====================================================================================
// 五件套声明与回执文案：模块级惰性缓存一次
// =====================================================================================

interface BaseSandboxSpecs {
  readonly specs: ReadonlyMap<BaseSandboxToolName, { description: string; parameters: Record<string, unknown> }>;
  readonly messages: Readonly<Record<string, string>>;
}

let cachedSpecs: BaseSandboxSpecs | undefined;

/** 从 src/tools/{read,write,edit,grep,bash}/ 单一真源加载五件套的说明 / Schema / 回执文案（惰性一次）。 */
export function baseSandboxSpecs(): BaseSandboxSpecs {
  if (cachedSpecs) return cachedSpecs;
  // manifest 与工具实现同住源码包根，按模块自身路径定位（与 src/tools/loader.ts 同一做法，不依赖 cwd）
  const root = fileURLToPath(new URL("../tools/", import.meta.url));
  const manifests = loadToolManifests(root, { memeTags: [] });
  const specs = new Map<BaseSandboxToolName, { description: string; parameters: Record<string, unknown> }>();
  const messages: Record<string, string> = {};
  for (const name of BASE_SANDBOX_TOOL_NAMES) {
    const manifest: ToolManifest | undefined = manifests.get(name);
    if (!manifest) throw new Error(`五件套工具包缺失：src/tools/${name}/`);
    specs.set(name, { description: toolFullDescription(manifest), parameters: manifest.parameters as Record<string, unknown> });
    Object.assign(messages, manifest.messages);
  }
  cachedSpecs = { specs, messages };
  return cachedSpecs;
}

// =====================================================================================
// 工具构建
// =====================================================================================

export interface BaseSandboxToolsOptions {
  readonly client: SandboxClient;
  /** 任务作用域键（`subagentSandboxScopeOf(agentName, runId)`），内核据此派生匿名 sessionId。 */
  readonly scopeKey: string;
  /** 媒体根：给了才做透明入站媒体懒同步（bash）。 */
  readonly mediaRoot?: string;
  /** 任务帧附带的初始合法媒体相对路径（如 `inbound/*`、`eh/*`），首次 bash 时懒同步进沙盒。 */
  readonly initialMediaRefs?: readonly string[];
}

/** 任务期观察：产物收获只在本任务真的写过 / 跑过（write / edit / bash 任一成功）后才值得做。 */
export interface BaseSandboxTracker {
  /** 本任务是否成功执行过 write / edit / bash。 */
  mutated: boolean;
}

/**
 * 构建挂给子代理的五件套 `SubagentTool[]`（名称 / 说明 / Schema 来自五个工具包，执行体统一转调纯内核 `execSandboxOpKernel`）。
 * 整组工具绝不返回 `verifiedUrls` / `mediaPaths`（沙盒里的链接与文件对宿主只是资料，成品只经 `harvestSubagentSandboxArtifacts` 出）。
 */
export function createBaseSandboxTools(options: BaseSandboxToolsOptions): { tools: SubagentTool[]; tracker: BaseSandboxTracker } {
  const { specs, messages } = baseSandboxSpecs();
  const tracker: BaseSandboxTracker = { mutated: false };
  const mediaRoot = options.mediaRoot;
  const initialMediaRefs = options.initialMediaRefs;

  const run = async (op: BaseSandboxToolName, args: Record<string, unknown>, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
    try {
      const out = await execSandboxOpKernel(op, {
        args: args as never,
        conversationId: options.scopeKey,
        client: options.client,
        messages,
        ...(mediaRoot !== undefined ? { mediaRoot } : {}),
        ...(initialMediaRefs !== undefined && initialMediaRefs.length > 0 ? { mediaRefs: initialMediaRefs } : {}),
        signal: ctx.signal,
      });
      if (op === "write" || op === "edit" || op === "bash") tracker.mutated = true;
      return { text: sanitizeSandboxToolText(out.output.map((item) => item.text).join("\n")) };
    } catch (error) {
      // 外部中止原样抛出交运行器按 aborted 收口；其余错误清洗后以 isError 观测回子代理
      if (ctx.signal.aborted) throw error;
      return { text: sanitizeSandboxToolText(error instanceof Error ? error.message : String(error)) || "unknown error", isError: true };
    }
  };

  const tools: SubagentTool[] = BASE_SANDBOX_TOOL_NAMES.map((name) => {
    const spec = specs.get(name)!;
    return {
      name,
      description: spec.description,
      parameters: spec.parameters,
      execute: (args, ctx) => run(name, args, ctx),
    };
  });
  return { tools, tracker };
}

/** 领域工具与五件套重名时抛错：绝不让同名工具静默遮蔽沙盒基座或反之。 */
export function assertNoBaseToolConflict(domainToolNames: readonly string[]): void {
  const conflicts = domainToolNames.filter((name) => (BASE_SANDBOX_TOOL_NAMES as readonly string[]).includes(name));
  if (conflicts.length > 0) {
    throw new Error(`sandbox_base_tool_conflict: 子代理领域工具与标准五件套重名：${conflicts.join("、")}`);
  }
}

/** 运行器入口：有 `sandbox.client` 才装配五件套（没有就整体裁剪，保持离线降级与纯领域单测兼容），作用域缺省按 agentName + 随机 runId。 */
export function prepareBaseSandbox(
  options: { readonly agentName: string; readonly tools: readonly SubagentTool[] } & {
    readonly sandbox?: { readonly client?: SandboxClient; readonly scopeKey?: string; readonly mediaRoot?: string; readonly initialMediaRefs?: readonly string[] };
  },
): { client: SandboxClient; scopeKey: string; tools: SubagentTool[]; tracker: BaseSandboxTracker } | undefined {
  const sandbox = options.sandbox;
  if (!sandbox?.client) return undefined;
  assertNoBaseToolConflict(options.tools.map((tool) => tool.name));
  const scopeKey = sandbox.scopeKey ?? subagentSandboxScopeOf(options.agentName, randomUUID());
  const { tools, tracker } = createBaseSandboxTools({
    client: sandbox.client,
    scopeKey,
    ...(sandbox.mediaRoot !== undefined ? { mediaRoot: sandbox.mediaRoot } : {}),
    ...(sandbox.initialMediaRefs !== undefined && sandbox.initialMediaRefs.length > 0 ? { initialMediaRefs: sandbox.initialMediaRefs } : {}),
  });
  return { client: sandbox.client, scopeKey, tools, tracker };
}

// =====================================================================================
// 产物收获（结算前、销毁前）
// =====================================================================================

export interface SandboxHarvestResult {
  readonly summary: string;
  /** 魔数与后缀核验一致的图片：`sandbox/<ts>-<hex>-<name>`（相对 mediaRoot）。 */
  readonly mediaPaths: string[];
  /** 后缀在出口 FILE_EXT 白名单内的非图片文件（zip / cbz / pdf / txt 等）。 */
  readonly filePaths: string[];
  /** 导出失败 / 魔数不符 / 后缀不在白名单的候选（原样裸文件名）：总结里已就地标记为不可用，不再指向已销毁的沙盒。 */
  readonly unavailable: string[];
}

/** 候选相对文件名：以词边界起止、可带目录，后缀限于图片或 FILE_EXT 白名单；URL 路径段（前有 `/` 或 `:`）不算。 */
const ARTIFACT_CANDIDATE_RE = /(?<![A-Za-z0-9_.\-/:\\])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:png|jpe?g|gif|webp|zip|cbz|tar|gz|tgz|txt|md|json|csv|pdf)(?![A-Za-z0-9_.-])/gi;

/** 从总结文本里提取候选相对文件名（去重保序、最多 HARVEST_MAX_ARTIFACTS 个）：排除宿主直写目录与非法分段。 */
export function extractSandboxArtifactCandidates(summary: string): string[] {
  const out: string[] = [];
  for (const match of summary.matchAll(ARTIFACT_CANDIDATE_RE)) {
    const candidate = match[0].replace(/^(?:\.\/)+/, "");
    const segments = candidate.toLowerCase().split("/");
    const first = segments[0] ?? "";
    // 排除：eh/ inbound/ gen/ sandbox/ screenshots/ browser/ meme-inbox/ 开头（不是子代理本次在沙盒里生成的）
    if (HARVEST_EXCLUDED_PREFIXES.includes(first)) continue;
    // 分段非法（空段 / `.` / `..` / 隐藏文件）：真正的围栏在 exportSandboxFileToMedia，这里提前省一次往返
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.startsWith("."))) continue;
    if (out.includes(candidate)) continue;
    out.push(candidate);
    if (out.length >= HARVEST_MAX_ARTIFACTS) break;
  }
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 导出失败候选在总结里的就地标记（纯文本，不用方括号标签形态，避免与宿主控制帧混淆）。 */
const UNAVAILABLE_ARTIFACT_MARK = "（沙盒产物导出失败，已随沙盒销毁，不可用）";

/**
 * 把总结里的裸沙盒路径 token 替换为导出后的媒体根相对路径（同一词边界口径，不误伤更长文件名）。
 * 候选在提取时剥掉了前导 `./`，这里同样允许可选的 `(?:\.\/)*` 前缀，让 `./out/plot.png` 与 `out/plot.png` 整体替换。
 */
function replaceArtifactToken(summary: string, candidate: string, relMediaPath: string): string {
  return summary.replace(new RegExp(`(?<![A-Za-z0-9_.\\-/:\\\\])(?:\\./)*${escapeRegExp(candidate)}(?![A-Za-z0-9_.-])`, "g"), relMediaPath);
}

/** 有界读取文件头 `bytes` 字节（魔数核验用，不整读大文件）。 */
function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * 结算前自动提取子代理沙盒成品：只在本任务调用过 write / edit / bash、`status === "ok"` 且 mediaRoot 存在时由运行器调用。
 * 从总结里提取候选相对文件名 → 逐个经 `exportSandboxFileToMedia` 按原始字节落盘 `<mediaRoot>/sandbox/`：图片后缀必须
 * `sniffImageMagic` 核验魔数匹配后缀才入 `mediaPaths`（不匹配立刻 rmSync），其余匹配出口 FILE_EXT 的入 `filePaths`，
 * 并把总结里的裸沙盒路径替换成导出后的 `sandbox/<outName>`（宿主回注主鱼或 `/eh` 清洗逻辑无缝衔接）。
 * 单个候选的任何失败只跳过该候选（best-effort），绝不影响任务结局；失败候选在返回的 `unavailable` 里显式记录，
 * 并在总结里就地标记为不可用（沙盒随后即销毁，裸路径留给主鱼只会误导它去读 / 发一个已不存在的文件）。
 */
export async function harvestSubagentSandboxArtifacts(options: {
  readonly client: SandboxClient;
  readonly scopeKey: string;
  readonly mediaRoot: string;
  readonly summary: string;
}): Promise<SandboxHarvestResult> {
  const mediaPaths: string[] = [];
  const filePaths: string[] = [];
  const unavailable: string[] = [];
  let summary = options.summary;
  const markUnavailable = (candidate: string): void => {
    unavailable.push(candidate);
    summary = replaceArtifactToken(summary, candidate, `${candidate}${UNAVAILABLE_ARTIFACT_MARK}`);
  };
  for (const candidate of extractSandboxArtifactCandidates(options.summary)) {
    let relMediaPath: string | undefined;
    try {
      relMediaPath = (await exportSandboxFileToMedia({ client: options.client, scopeKey: options.scopeKey, sandboxPath: candidate, mediaRoot: options.mediaRoot }))?.relMediaPath;
    } catch {
      markUnavailable(candidate);
      continue;
    }
    if (relMediaPath === undefined) {
      markUnavailable(candidate);
      continue;
    }
    const ext = extname(relMediaPath).toLowerCase();
    if (IMAGE_EXT.has(ext)) {
      let sniff: ReturnType<typeof sniffImageMagic> = null;
      try {
        sniff = sniffImageMagic(readHead(join(options.mediaRoot, relMediaPath), 16));
      } catch {
        sniff = null;
      }
      if (!sniff || sniff.convert || sniff.ext !== SNIFF_EXT[ext]) {
        rmSync(join(options.mediaRoot, relMediaPath), { force: true });
        markUnavailable(candidate);
        continue;
      }
      if (!mediaPaths.includes(relMediaPath)) mediaPaths.push(relMediaPath);
    } else if (FILE_EXT.has(ext)) {
      if (!filePaths.includes(relMediaPath)) filePaths.push(relMediaPath);
    } else {
      rmSync(join(options.mediaRoot, relMediaPath), { force: true });
      markUnavailable(candidate);
      continue;
    }
    summary = replaceArtifactToken(summary, candidate, relMediaPath);
  }
  return { summary, mediaPaths, filePaths, unavailable };
}
