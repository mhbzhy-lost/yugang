/**
 * `/coding` 核心推理运行器（Task 4）：直接基于 `@earendil-works/pi-ai` `streamSimple` 的多步工具循环。
 *
 *  - 不经主鱼人格与 `say_*` JSON 束缚：system prompt 来自 `agents/coding/system.md`，工具面 = 共享五件套 + `search` + `browser`
 *    （纯文本模型动态补 `look`），每个候选模型 attempt 都按其 `supportsImage` 重建 `tools` 与 `UserMessage.content`
 *    （视觉模型：附图经围栏 + `shrinkForModelAsync` 压图后直传 `ImageContent`；纯文本模型：user 帧附【可看图片】清单）；
 *  - 候选链熔断严格复用 `runWithModelFallback`（共享 `ModelCircuitBreaker`）；一旦执行过任意工具就禁止 failover——
 *    换模型重跑会让沙盒里的副作用做两遍；
 *  - 流式首段早发：首个文本段在 `\n\n` 处截断即回调 `onLeadParagraph`（单次回合最多 1 次）；首段含围栏代码块或超长时不早发；
 *  - 纯文本出站（早发 / 降级）走保留换行与缩进的清洗（脱敏 + 剔 bidi / 零宽 / 控制字符 + 中和伪造宿主标签），
 *    再按 `verifiedUrls` 白名单过滤链接：只放行用户原消息自带的 URL 与本轮 `search` / `browser` 显式返回的 URL；
 *  - 沙盒产图：`extractInlineSandboxImages` 只从当前 `scopeKey` 沙盒按结构合法的相对路径 `readBinary`，`sniffImageMagic`
 *    核验真实图片魔数后转 `data:image/...;base64` 内嵌（去重 ≤ 8 张、单张 ≤ 4 MiB、累计 ≤ 8 MiB），宿主磁盘零残留。
 */
import type { AssistantMessage, ImageContent, Message, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { BrowserClient } from "../browser/client.ts";
import { chatSandboxDirOf, chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { extractLinks, normalizeSeenUrl } from "../egress/seen-links.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import { BIDI_RE, CONTROL_KEEP_NEWLINE_RE, ZERO_WIDTH_RE, redactSecretsTwice } from "../lib/redact.ts";
import { classifyFallbackError, runWithModelFallback, type FallbackErrorClassification, type ModelCircuitBreaker } from "../model/fallback.ts";
import { getStreamTiming } from "../model/models.ts";
import { shrinkForModelAsync } from "../media/shrink-image.ts";
import { sniffImageMagic } from "../media/image-ops.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { localDay } from "../records/usage.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { SubagentModelRef, SubagentModels, SubagentTool, SubagentToolResult, SubagentUsageEntry } from "../subagents/types.ts";
import { validateExportPath } from "../tools/sandbox-shared.ts";
import { loadAgentBundle, renderPromptMessage, renderTemplate, type AgentBundle, type PromptSet } from "../prompt/index.ts";
import { buildCodingTools, createCodingToolTracker } from "./tools.ts";

/** 最大工具步数：超出即 failed(max_steps)，不再发下一轮 LLM。 */
export const CODING_MAX_STEPS = 20;
/** 单回合总超时（含所有模型步与工具执行）。 */
export const CODING_TIMEOUT_MS = 300_000;
/** 首段早发的单段上限（码点）：超过说明模型在一口气写长文，不切半截。 */
export const CODING_LEAD_MAX_CHARS = 600;
/** 回答里可内嵌进卡片的沙盒产图上限（与渲染端 MARKDOWN_MAX_IMAGES 一致）。 */
export const CODING_INLINE_IMAGES_MAX = 8;
export const CODING_INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const CODING_INLINE_IMAGES_TOTAL_BYTES = 8 * 1024 * 1024;
/** 降级纯文本出站上限（码点）：足够容纳一屏长代码回答。 */
export const CODING_PLAIN_TEXT_MAX_CHARS = 12_000;
/** 无需渲染卡片的纯文本字数阈值（码点）。 */
export const CODING_CARD_CHARS_THRESHOLD = 320;
/** 单条工具观测回给模型的上限（码点）。 */
const MAX_TOOL_RESULT_CHARS = 16_000;
/** 推理固定档位。 */
const CODING_REASONING = "low" as const;
/** 未核验链接的中和标记。 */
const UNVERIFIED_LINK_MARK = "[链接已移除]";
/** Markdown 图片语法里的相对路径提取（不含空白；忽略可选 title）。 */
const MD_IMAGE_RE = /!\[[^\]\n]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
/** 与 egress/seen-links 的 extractLinks 同款 URL 原子。 */
const URL_ATOM_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const FENCED_FIRST_SEGMENTS: ReadonlySet<string> = new Set(["meme-inbox"]);
const MIME_OF_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const VISION_NOTE_SECTION_RE = /\n## 视觉说明[\s\S]*$/;
const VISION_BLOCK_RE = /<!-- vision:(native|look) -->\n([\s\S]*?)\n<!-- \/vision:\1 -->/g;

export type CodingPhase = "thinking" | "tooling" | "rendering" | "done" | "error";

export interface CodingQuotedInput {
  readonly sender?: string;
  readonly text?: string;
  readonly images?: readonly string[];
}

export interface RunCodingTurnInput {
  readonly chatKey: string;
  readonly scopeKey: string;
  readonly prompt: string;
  readonly ownImages?: readonly string[];
  readonly quoted?: CodingQuotedInput;
  /** 近期群聊原话参考段（dispatch_coding 宿主上下文信封；已清洗）：渲染为独立的 [近期群聊原话] 块，绝不并进 prompt / quoted。缺省不出该块。 */
  readonly recentMessages?: readonly string[];
  readonly history: readonly Message[];
  readonly candidates: readonly SubagentModelRef[];
  readonly models: SubagentModels & { readonly supportsImage?: (ref: SubagentModelRef) => boolean };
  readonly prompts: PromptSet;
  readonly agentsRoot?: string;
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly sandboxClient?: SandboxClient;
  readonly browserEnabled?: boolean;
  readonly browserClient?: BrowserClient;
  readonly browserChain?: readonly SubagentModelRef[];
  readonly visionModel?: SubagentModelRef;
  readonly visionFallbacks?: readonly SubagentModelRef[];
  readonly searchKey?: string;
  readonly geminiSearch?: GeminiSearchConfig;
  readonly xSearchProxy?: string;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly extraSecrets?: readonly string[];
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly onPhase?: (phase: CodingPhase) => void | Promise<void>;
  /**
   * 首段早发回调：返回 `false` 表示宿主没能把这段真发出去（取消 / 出站被拒），抛错同理——两种情况都不把首段记为已发，
   * 最终出站按「首段未发」补发完整全文；返回 `true` / `void` 才算已发。
   */
  readonly onLeadParagraph?: (leadText: string) => Promise<boolean | void> | boolean | void;
  /**
   * 出站链接白名单的用户原话来源（`/coding` 直接命令：用户问题 + 引用原文）。派单入口必须显式传 `""`：
   * 主鱼写进 `prompt` 的 `task` 是模型文本而非用户原话，不得作为 URL 凭据，只有 `search` / `browser` 显式核验的
   * `verifiedUrls` 可出站。未传（undefined）时回落 `prompt` + `quoted.text`。
   */
  readonly allowedUrlSourceText?: string;
  /** 测试注入口：替换 search 内核的 fetch；限制嵌套浏览器子代理步数。 */
  readonly searchFetch?: typeof fetch;
  readonly browserMaxSteps?: number;
}

export interface RunCodingTurnResult {
  readonly status: "ok" | "failed" | "aborted";
  /** 模型最终回答的完整 GFM Markdown（未清洗；命令侧出卡片前须经 `filterUnverifiedUrls` 白名单过滤，渲染端再严格转义）。 */
  readonly fullMarkdown: string;
  /** 无渲染器降级用的纯文本：保留换行与缩进的清洗 + 链接白名单过滤。 */
  readonly sanitizedPlainText: string;
  /** 已被宿主确认真发出去的首段文本（清洗后）；早发失败 / 被取消 / 无回调时为 undefined，最终出站补发完整全文。 */
  readonly leadSentText?: string;
  readonly shouldRenderCard: boolean;
  /** 沙盒产图：相对路径 → data URL（渲染端按键内嵌）。 */
  readonly inlineImages: Readonly<Record<string, string>>;
  readonly verifiedUrls: readonly string[];
  /** 本轮追加的消息（user + 中间 assistant(toolCall) / toolResult + 最终 assistant），可直接 commitTurn；失败回合为空。 */
  readonly appendedMessages: readonly Message[];
  readonly activeModel?: SubagentModelRef;
  readonly usage: readonly SubagentUsageEntry[];
  readonly steps: number;
  readonly error?: string;
}

interface PromptPack {
  readonly systemTemplate: string;
  readonly visionNotes: { readonly native: string; readonly look: string };
  readonly bundle: AgentBundle;
}

const promptPackCache = new Map<string, PromptPack>();

/**
 * 装配 agents/coding 提示词包：`loadAgentBundle` 校验 system.md / tools.json，再把「## 视觉说明」整节从正文剥离，
 * 抽出 `vision:native` / `vision:look` 两段说明（送模前二选一替换 `{{visionNote}}`）。按 agentsRoot 缓存一次。
 */
export function loadCodingPromptPack(agentsRoot: string = "."): PromptPack {
  const cached = promptPackCache.get(agentsRoot);
  if (cached) return cached;
  const bundle = loadAgentBundle(agentsRoot, "coding");
  const match = VISION_NOTE_SECTION_RE.exec(bundle.systemPrompt);
  if (!match) throw new Error("agents/coding/system.md 缺少「## 视觉说明」节");
  const section = match[0];
  const visionNotes: Partial<Record<"native" | "look", string>> = {};
  for (const block of section.matchAll(VISION_BLOCK_RE)) {
    const body = block[2]?.trim();
    if (body) visionNotes[block[1] as "native" | "look"] = body;
  }
  if (!visionNotes.native || !visionNotes.look) {
    throw new Error("agents/coding/system.md 的视觉说明必须同时含 vision:native 与 vision:look 两段");
  }
  const pack: PromptPack = {
    systemTemplate: (bundle.systemPrompt.slice(0, match.index) + bundle.systemPrompt.slice(match.index + section.length)).trimEnd() + "\n",
    visionNotes: { native: visionNotes.native, look: visionNotes.look },
    bundle,
  };
  promptPackCache.set(agentsRoot, pack);
  return pack;
}

/* ───────────── 清洗与链接白名单 ───────────── */

/** 纯文本出站清洗：脱敏 → 剔 bidi / 零宽 / 控制字符（保留 \n \t 与缩进）→ 中和伪造宿主标签 → 按码点截断 → 再脱敏。 */
export function sanitizeCodingPlainText(text: string, secrets?: readonly string[]): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const cleaned = redactSecretsTwice(
    text,
    (input) => neutralizeSpoofedHostTags(input.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").replace(CONTROL_KEEP_NEWLINE_RE, "").replace(/\r\n/g, "\n")),
    secrets,
  ).trimEnd();
  const points = [...cleaned];
  return points.length > CODING_PLAIN_TEXT_MAX_CHARS ? points.slice(0, CODING_PLAIN_TEXT_MAX_CHARS).join("") : cleaned;
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return [...text].slice(0, maxChars).join("");
}

function countChar(text: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === ch) n += 1;
  return n;
}

/**
 * 剥离 URL 原子末尾不属于链接的字符：标点 `. , ; : ! ?` 与**未配对**的闭合括号 `)` / `]`
 *（Markdown `[文档](https://…)` 的 `)` 或 `(https://…)` 的外层 `)` 会被 URL 原子正则吃进来；
 * 括号配对平衡时属于 URL 本体，如 `wiki/Foo_(bar)`）。
 */
function splitTrailingUrlDelimiters(atom: string): { core: string; trailing: string } {
  let core = atom;
  let trailing = "";
  for (;;) {
    const last = core[core.length - 1];
    if (last === undefined) break;
    const unbalancedClose =
      (last === ")" && countChar(core, ")") > countChar(core, "(")) || (last === "]" && countChar(core, "]") > countChar(core, "["));
    if (!unbalancedClose && !/[.,;:!?]/.test(last)) break;
    trailing = last + trailing;
    core = core.slice(0, -1);
  }
  return { core, trailing };
}

/**
 * 链接白名单：只放行 allowed 里的 URL（归一化比较），其余链接原子替换为中和标记。
 * 校验前先剥离原子末尾的标点与未配对闭合括号（不属于链接），这些尾随字符在放行 / 中和两种结果里都原样保留。
 */
export function filterUnverifiedUrls(text: string, allowed: ReadonlySet<string>): string {
  return text.replace(URL_ATOM_RE, (atom) => {
    const { core, trailing } = splitTrailingUrlDelimiters(atom);
    return allowed.has(normalizeSeenUrl(core)) ? atom : `${UNVERIFIED_LINK_MARK}${trailing}`;
  });
}

/**
 * 可出站链接白名单：用户原消息（问题 + 引用原文）自带的 URL ∪ 本回合工具显式核验返回的 `verifiedUrls`（均 scheme 归一化）。
 * 运行器的早发 / 降级纯文本与命令侧的渲染卡片共用同一道闸。
 */
export function codingAllowedUrlSet(userText: string, verifiedUrls: readonly string[]): Set<string> {
  const allowed = new Set(extractLinks(userText));
  for (const url of verifiedUrls) {
    const normalized = normalizeSeenUrl(url);
    if (normalized) allowed.add(normalized);
  }
  return allowed;
}

function allowedUrlSet(input: RunCodingTurnInput, verifiedUrls: readonly string[]): Set<string> {
  // 派单入口显式给 ""（fail-closed：task 属模型文本）；/coding 未传时回落用户问题 + 引用原文
  return codingAllowedUrlSet(input.allowedUrlSourceText ?? [input.prompt, input.quoted?.text ?? ""].join("\n"), verifiedUrls);
}

/* ───────────── 首段早发 ───────────── */

/** 围栏代码块标记：``` 与 ~~~ 都算；首段一旦含围栏（无论是否闭合）就不切半截早发。 */
function hasCodeFence(text: string): boolean {
  return text.includes("```") || text.includes("~~~");
}

/**
 * 流式首段探测：累计当前文本块的 delta，遇到第一个 `\n\n` 即判定首段——
 * 首段为空白则丢弃继续看下一段；首段含围栏代码块（含未闭合）或超过 CODING_LEAD_MAX_CHARS 则本回合不再早发；
 * 一旦出现过 toolCall 也停止（工具前的过渡语不是结论）。每回合最多触发一次（跨 attempt 共享）。
 */
class LeadDetector {
  private text = "";
  private settled = false;
  private readonly shouldSuppress: () => boolean;
  private readonly emit: (lead: string) => void | Promise<void>;

  constructor(shouldSuppress: () => boolean, emit: (lead: string) => void | Promise<void>) {
    this.shouldSuppress = shouldSuppress;
    this.emit = emit;
  }

  onDelta(delta: string): void {
    if (this.settled || delta.length === 0) return;
    this.text += delta;
    for (;;) {
      const index = this.text.indexOf("\n\n");
      if (index < 0) return;
      const lead = this.text.slice(0, index).trim();
      this.text = this.text.slice(index + 2);
      if (!lead) continue;
      this.settled = true;
      if (hasCodeFence(lead) || [...lead].length > CODING_LEAD_MAX_CHARS || this.shouldSuppress()) return;
      void this.emit(lead);
      return;
    }
  }

  onToolCallStart(): void {
    this.settled = true;
  }
}

/* ───────────── 卡片判定与产图内嵌 ───────────── */

export function shouldRenderMarkdownCard(markdown: string, hasInlineImages: boolean): boolean {
  if (hasInlineImages) return true;
  if (!markdown) return false;
  if (markdown.includes("```")) return true;
  // GFM 表格：表头行 + 分隔行
  if (/^\s*\|[^\n]*\|\s*$/m.test(markdown) && /^\s*\|?\s*:?-{3,}[\s:|-]*\|?\s*$/m.test(markdown)) return true;
  if (/^#{1,6}\s+\S/m.test(markdown)) return true;
  const listItems = markdown.match(/^\s*(?:[-*+]|\d+[.)])\s+\S/gm) ?? [];
  if (listItems.length >= 2 || /^\s{2,}(?:[-*+]|\d+[.)])\s+\S/m.test(markdown)) return true;
  return [...markdown].length > CODING_CARD_CHARS_THRESHOLD;
}

function readBoundedFile(path: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * 从回答 Markdown 里本地直读当前会话沙盒产图（零 HTTP 搬运）：
 * 放开本会话 `browser/<runId>/step-NN.png`，仍硬拦 `meme-inbox/`、软链与路径越界。
 */
export function extractInlineSandboxImages(
  markdown: string,
  chatSandboxRootDir: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!chatSandboxRootDir || !markdown) return out;
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(chatSandboxRootDir));
  } catch {
    return out;
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const match of markdown.matchAll(MD_IMAGE_RE)) {
    const raw = match[1] ?? "";
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (Object.keys(out).length >= CODING_INLINE_IMAGES_MAX) break;
    if (SCHEME_RE.test(raw) || raw.startsWith("/")) continue;
    let path: string;
    try {
      path = validateExportPath(raw);
    } catch {
      continue;
    }
    if (FENCED_FIRST_SEGMENTS.has((path.split("/")[0] ?? "").toLowerCase())) continue;
    const full = resolve(canonicalRoot, path);
    if (full !== canonicalRoot && !full.startsWith(canonicalRoot + sep)) continue;
    let realPath: string;
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > CODING_INLINE_IMAGE_MAX_BYTES) continue;
      realPath = realpathSync(full);
    } catch {
      continue;
    }
    if (realPath !== canonicalRoot && !realPath.startsWith(canonicalRoot + sep)) continue;
    const data = readBoundedFile(realPath, CODING_INLINE_IMAGE_MAX_BYTES);
    if (!data || data.byteLength === 0 || totalBytes + data.byteLength > CODING_INLINE_IMAGES_TOTAL_BYTES) continue;
    const sniffed = sniffImageMagic(data.subarray(0, 32));
    const mime = sniffed ? MIME_OF_EXT[sniffed.ext] : undefined;
    if (!mime) continue;
    totalBytes += data.byteLength;
    out[raw] = `data:${mime};base64,${data.toString("base64")}`;
  }
  return out;
}

/* ───────────── 视觉桥接 ───────────── */

/** 围栏 + 压图：优先本会话沙盒，7 天非禁区旧路径只读回退 `mediaRoot`。 */
async function loadImageContent(
  chatRoot: string | undefined,
  legacyMediaRoot: string,
  ref: string,
  signal?: AbortSignal,
): Promise<ImageContent | undefined> {
  const rel = ref.trim().replace(/^\.\//, "").replace(/^sandbox:/, "").replace(/^\/+/, "");
  if (!rel) return undefined;
  const resolved = chatRoot
    ? resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: rel })
    : resolveChatOrLegacyReadable({ chatRoot: legacyMediaRoot, relPath: rel });
  if (!resolved.ok) return undefined;
  const shrunk = await shrinkForModelAsync({ file: resolved.real, ...(signal ? { signal } : {}) });
  return shrunk.ok ? { type: "image", data: shrunk.buffer.toString("base64"), mimeType: shrunk.mimeType } : undefined;
}

interface UserFrame {
  readonly content: string | Array<{ type: "text"; text: string } | ImageContent>;
  readonly failedImages: readonly string[];
  readonly viewableRefs: readonly string[];
}

/** 本轮可看的媒体相对路径（当条附图 + 引用图，去重保序）。 */
function viewableRefsOf(input: RunCodingTurnInput): string[] {
  return [...new Set([...(input.ownImages ?? []), ...(input.quoted?.images ?? [])])];
}

/** 本轮 user 帧：问题 + 引用消息 +（纯文本模型）【可看图片】清单 +（视觉模型）ImageContent。 */
async function buildUserFrame(
  input: RunCodingTurnInput,
  chatRoot: string | undefined,
  viewableRefs: readonly string[],
  supportsImage: boolean,
  signal?: AbortSignal,
): Promise<UserFrame> {
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(input.prompts.messages, key, vars);
  const quoted = input.quoted;
  const quotedImages = quoted?.images ?? [];
  const ownImages = input.ownImages ?? [];
  const lines: string[] = [t("coding_user_question"), input.prompt.trim()];
  if (quoted && ((quoted.text ?? "").trim() || quotedImages.length > 0)) {
    lines.push("", t("coding_quoted_header"), quoted.sender ? t("coding_quoted_sender", { sender: quoted.sender }) : "", (quoted.text ?? "").trim() || t("coding_no_text"));
    if (quotedImages.length > 0) lines.push(t("coding_quoted_images", { count: String(quotedImages.length) }));
  }
  const recentMessages = (input.recentMessages ?? []).filter((line) => typeof line === "string" && line.trim().length > 0);
  if (recentMessages.length > 0) lines.push("", t("coding_recent_header"), ...recentMessages.map((line) => t("coding_recent_line", { line: line.trim() })));
  const failedImages: string[] = [];
  const images: ImageContent[] = [];
  if (supportsImage) {
    for (const ref of viewableRefs) {
      const image = await loadImageContent(chatRoot, input.mediaRoot, ref, signal);
      if (image) images.push(image);
      else failedImages.push(ref);
    }
    if (failedImages.length > 0) lines.push("", t("coding_failed_images", { refs: failedImages.join(", ") }));
  } else if (viewableRefs.length > 0) {
    lines.push("", t("coding_viewable_header"));
    for (const ref of viewableRefs) lines.push(t(ownImages.includes(ref) ? "coding_viewable_ref_own" : "coding_viewable_ref_quoted", { ref }));
  }
  const text = lines.join("\n");
  if (images.length === 0) return { content: text, failedImages, viewableRefs };
  return { content: [{ type: "text", text }, ...images], failedImages, viewableRefs };
}

/* ───────────── 运行器 ───────────── */

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function abortError(): Error {
  const err = new Error("coding aborted");
  err.name = "AbortError";
  return err;
}

async function emitPhase(input: RunCodingTurnInput, phase: CodingPhase): Promise<void> {
  if (!input.onPhase) return;
  try {
    await input.onPhase(phase);
  } catch {
    // 状态灯只是观感，绝不影响回合
  }
}

function contentText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function toPiTools(tools: readonly SubagentTool[]): Tool[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }) as Tool);
}

async function runAttempt(
  input: RunCodingTurnInput,
  pack: PromptPack,
  ref: SubagentModelRef,
  tracker: ReturnType<typeof createCodingToolTracker>,
  shared: { leadSent: boolean; usage: SubagentUsageEntry[]; steps: number; toolsExecuted: number; signal: AbortSignal; now: () => number; searchRoundKey: string },
  emitLead: (lead: string) => Promise<void>,
): Promise<{ fullMarkdown: string; appended: Message[] }> {
  const model = input.models.getModel(ref.provider, ref.modelId);
  if (!model) throw new Error(`coding 模型未挂载：${ref.provider}/${ref.modelId}`);
  const supportsImage = input.models.supportsImage?.(ref) ?? false;
  const viewableRefs = viewableRefsOf(input);
  const systemPrompt = renderTemplate(pack.systemTemplate, {
    modelLabel: ref.modelId,
    currentDate: localDay(shared.now()),
    visionNote: supportsImage ? pack.visionNotes.native : pack.visionNotes.look,
  });
  const scopeDir = chatSandboxDirOf(input.chatKey);
  const chatRoot = chatSandboxRoot(effectiveSandboxRoot(input.sandboxRoot, input.mediaRoot), input.chatKey);
  // 每个 attempt 按当前模型能力重建工具面与 user 帧（视觉 → 文本 / 文本 → 视觉异构兜底）
  const tools = buildCodingTools({
    specs: pack.bundle.tools,
    chatKey: input.chatKey,
    scopeKey: input.scopeKey,
    ...(scopeDir ? { scopeDir } : {}),
    ...(chatRoot ? { chatSandboxRoot: chatRoot } : {}),
    searchRoundKey: shared.searchRoundKey,
    mediaRoot: input.mediaRoot,
    ...(input.sandboxClient ? { sandboxClient: input.sandboxClient } : {}),
    textOnly: !supportsImage,
    viewableMediaRefs: viewableRefs,
    prompts: input.prompts,
    models: input.models,
    ...(input.visionModel ? { visionModel: input.visionModel } : {}),
    ...(input.visionFallbacks !== undefined ? { visionFallbacks: input.visionFallbacks } : {}),
    ...(input.modelCircuit ? { circuit: input.modelCircuit } : {}),
    ...(input.searchKey !== undefined ? { searchKey: input.searchKey } : {}),
    ...(input.geminiSearch !== undefined ? { geminiSearch: input.geminiSearch } : {}),
    ...(input.xSearchProxy !== undefined ? { xSearchProxy: input.xSearchProxy } : {}),
    ...(input.searchFetch !== undefined ? { searchFetch: input.searchFetch } : {}),
    ...(input.browserEnabled !== undefined ? { browserEnabled: input.browserEnabled } : {}),
    ...(input.browserClient ? { browserClient: input.browserClient } : {}),
    ...(input.browserChain !== undefined ? { browserChain: input.browserChain } : {}),
    ...(input.browserMaxSteps !== undefined ? { browserMaxSteps: input.browserMaxSteps } : {}),
    ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
    tracker,
  });
  const frame = await buildUserFrame(input, chatRoot, viewableRefs, supportsImage, shared.signal);
  const userMessage: UserMessage = { role: "user", content: frame.content, timestamp: shared.now() };
  const messages: Message[] = [...input.history, userMessage];
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const piTools = toPiTools(tools);
  const secrets = input.extraSecrets ?? [];

  for (;;) {
    if (shared.signal.aborted) throw abortError();
    await emitPhase(input, "thinking");
    const detector = new LeadDetector(() => shared.leadSent, emitLead);
    const stream = input.models.streamSimple(
      model,
      { systemPrompt, messages, tools: piTools },
      { reasoning: CODING_REASONING, signal: shared.signal },
    );
    for await (const event of stream) {
      if (event.type === "text_delta") detector.onDelta(event.delta);
      else if (event.type === "toolcall_start") detector.onToolCallStart();
    }
    const message = await stream.result();
    const ttftMs = getStreamTiming(message)?.ttftMs;
    shared.usage.push({
      provider: ref.provider,
      model: ref.modelId,
      input: message.usage?.input ?? 0,
      output: message.usage?.output ?? 0,
      cacheRead: message.usage?.cacheRead ?? 0,
      cacheWrite: message.usage?.cacheWrite ?? 0,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
    });
    if (shared.signal.aborted || message.stopReason === "aborted") throw abortError();
    if (message.stopReason === "error") {
      throw new Error(message.errorMessage ?? "coding upstream error");
    }
    messages.push(message);
    const toolCalls = message.content.filter((part): part is Extract<typeof part, { type: "toolCall" }> => part.type === "toolCall");
    if (toolCalls.length === 0) {
      return { fullMarkdown: contentText(message), appended: messages.slice(input.history.length) };
    }
    if (shared.steps >= CODING_MAX_STEPS) {
      throw Object.assign(new Error("coding max_steps"), { code: "max_steps" });
    }
    shared.steps += 1;
    await emitPhase(input, "tooling");
    for (const call of toolCalls) {
      if (shared.signal.aborted) throw abortError();
      const tool = toolMap.get(call.name);
      let result: SubagentToolResult;
      if (!tool) {
        result = { text: `unknown_tool: ${call.name}`, isError: true };
      } else {
        try {
          result = await tool.execute(call.arguments as Record<string, unknown>, { signal: shared.signal, step: shared.steps });
        } catch (err) {
          if (shared.signal.aborted || isAbortError(err)) throw abortError();
          result = { text: truncateChars(`tool_error: ${err instanceof Error ? err.message : String(err)}`, 600), isError: true };
        }
      }
      shared.toolsExecuted += 1;
      const toolResult: ToolResultMessage = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: truncateChars(result.text ?? "", MAX_TOOL_RESULT_CHARS) }],
        isError: Boolean(result.isError),
        timestamp: shared.now(),
      };
      messages.push(toolResult);
    }
  }
}

/** 剥掉 user 帧里的 ImageContent：历史只留文本（base64 不进 CodingSessionStore，预算与内存都不吃图）。 */
function stripHistoryImages(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    return { ...message, content: text } as Message;
  });
}

/**
 * 跑一次 `/coding` 回合：候选链经 `runWithModelFallback`（共享熔断器），单回合总超时 CODING_TIMEOUT_MS，
 * 工具已执行后不再 failover；外部 abort → aborted，超时 / 上游错误 / 超步数 / 空回答 → failed（appendedMessages 为空）。
 */
export async function runCodingTurn(input: RunCodingTurnInput): Promise<RunCodingTurnResult> {
  const now = input.now ?? (() => Date.now());
  const secrets = input.extraSecrets ?? [];
  const timeout = AbortSignal.timeout(CODING_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const pack = loadCodingPromptPack(input.agentsRoot ?? AGENTS_ROOT);
  const tracker = createCodingToolTracker();
  // search 额度按回合计：scopeKey 跨多轮不变，每回合另生成唯一回合键作额度作用域（沙盒仍用 scopeKey）
  const shared = { leadSent: false, usage: [] as SubagentUsageEntry[], steps: 0, toolsExecuted: 0, signal, now, searchRoundKey: `${input.scopeKey}:turn:${randomUUID()}` };
  let leadSentText: string | undefined;
  let pendingLead: Promise<void> | undefined;

  const emitLead = async (lead: string): Promise<void> => {
    if (shared.leadSent) return;
    shared.leadSent = true;
    const text = filterUnverifiedUrls(sanitizeCodingPlainText(lead, secrets), allowedUrlSet(input, tracker.verifiedUrls));
    if (!text || !input.onLeadParagraph) return;
    // 只有宿主确认真发出去（未抛错且未返回 false）才把首段记为已发；否则 leadSentText 保持 undefined，最终出站补发完整全文。
    // 跟踪在途 Promise，让 runCodingTurn 返回前等待慢速首段收口，避免全文越过在途首段重复/乱序送达。
    const job = (async () => {
      try {
        const sent = await input.onLeadParagraph!(text);
        if (sent !== false) leadSentText = text;
      } catch {
        // 早发失败不影响回合
      }
    })();
    pendingLead = job;
    await job;
  };

  /** 等待仍在途的慢速首段投递收口（已 abort 时立刻放行，绝不挂死取消路径）。 */
  const settlePendingLead = async (): Promise<void> => {
    if (!pendingLead || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = (): void => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      pendingLead!.finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  };

  const classifyError = (err: unknown): FallbackErrorClassification => {
    const detail = err instanceof Error ? err.message : String(err);
    const status = typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : undefined;
    const classification = classifyFallbackError(detail, status, { aborted: Boolean(signal.aborted) });
    // 已执行过工具：换模型重跑会让沙盒副作用做两遍，禁止 failover（熔断记账照旧）
    return shared.toolsExecuted > 0 ? { ...classification, failover: false } : classification;
  };

  /** 失败 / 中止 / 空回答的收口：不写回历史，已早发的首段如实上报。 */
  const finish = (status: "failed" | "aborted", error: string): RunCodingTurnResult => ({
    status,
    fullMarkdown: "",
    sanitizedPlainText: "",
    ...(leadSentText !== undefined ? { leadSentText } : {}),
    shouldRenderCard: false,
    inlineImages: {},
    verifiedUrls: [...tracker.verifiedUrls],
    appendedMessages: [],
    usage: [...shared.usage, ...tracker.usage],
    steps: shared.steps,
    error,
  });

  if (input.candidates.length === 0) {
    return finish("failed", "model_missing");
  }

  try {
    const outcome = await runWithModelFallback(
      { role: "coding", candidates: input.candidates, ...(input.modelCircuit ? { circuit: input.modelCircuit } : {}), signal, label: "coding", classifyError },
      (ref) => runAttempt(input, pack, ref, tracker, shared, emitLead),
    );
    await settlePendingLead();
    const fullMarkdown = outcome.value.fullMarkdown.trim();
    if (!fullMarkdown) {
      return finish("failed", "empty_answer");
    }
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(input.sandboxRoot, input.mediaRoot), input.chatKey);
    const inlineImages = extractInlineSandboxImages(fullMarkdown, chatRoot);
    const sanitizedPlainText = filterUnverifiedUrls(sanitizeCodingPlainText(fullMarkdown, secrets), allowedUrlSet(input, tracker.verifiedUrls));
    return {
      status: "ok",
      fullMarkdown,
      sanitizedPlainText,
      ...(leadSentText !== undefined ? { leadSentText } : {}),
      shouldRenderCard: shouldRenderMarkdownCard(fullMarkdown, Object.keys(inlineImages).length > 0),
      inlineImages,
      verifiedUrls: [...tracker.verifiedUrls],
      appendedMessages: stripHistoryImages(outcome.value.appended),
      activeModel: outcome.model,
      usage: [...shared.usage, ...tracker.usage],
      steps: shared.steps,
    };
  } catch (err) {
    await settlePendingLead();
    const externallyAborted = input.signal?.aborted === true;
    const code = (err as { code?: string })?.code;
    if (isAbortError(err)) {
      return timeout.aborted && !externallyAborted ? finish("failed", "timeout") : finish("aborted", "aborted");
    }
    return finish("failed", code === "max_steps" ? "max_steps" : truncateChars(err instanceof Error ? err.message : String(err), 300));
  }
}
