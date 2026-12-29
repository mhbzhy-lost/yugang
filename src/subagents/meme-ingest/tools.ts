/**
 * 表情包管理子代理的内部工具表（Plan 2026-12-17 Wave 1 Group A / Task 3）：9 个工具全部薄封装主鱼同一份内核
 * （`describeImage` / `readLookImage` / `shrinkForModelAsync` / `extractGifFramesAsync` / `searchMemesByMood` / `addMeme` /
 * `updateMeme` / `removeMeme` / `scanMemeInbox` / `execSlangLookupKernel` / `execSearchKernel`），这里只做四件事：
 *  1. **权限纵深防御**：`meme_remove` / `meme_inbox_scan` 只有主人的任务才进工具面；非主人任务里它们被藏起来（`hidden`），
 *     且 execute 内再核一次——即便模型凭记忆报名字也拿不到；`look` 按前缀围栏（`inbound/` 限本次任务 refs、
 *     `meme-inbox/` 仅主人、`memes/` 限库内已有条目），再看 realpath / 魔数 / 大小；
 *  2. **落库前强校验**：`meme_add` / `meme_update` 的 caption 1–60 字、tags 1–8 个且至少一个一级情绪词，净化后为空的算不合格；
 *     撞 md5 时把库内已有条目的 file / caption / tags 原样带回去并指路 `meme_update`（崩坏狗窝自愈）；
 *  3. **输出清洗**：回给子代理模型的全部文本（含工具错误）经 sanitizeExternalText / cleanUpstreamText，并中和伪造宿主标签——
 *     库内条目的 caption / tags 回显（meme_list / meme_search / 撞库 / 改标回执）同样过闸，存量未清洗条目带不出伪宿主标签；
 *  4. **证据只收显式的**：整组工具**绝不**返回 `verifiedUrls`——搜索结果与图注里的 URL 一律不洗白；也不产出 `mediaPaths`
 *     （表情库文件是宿主的，不是给 say_media 用的成品）。
 *
 * 工具的 name / description / parameters 来自 `agents/meme-ingest/tools.json`（`loadAgentBundle`），这里只接执行器。
 */
import { join, resolve } from "node:path";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import { renderPromptMessage, renderTemplate, requireMessage } from "../../prompt/index.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { describeImage, isDescribeFiltered } from "../../media/describe.ts";
import { extractGifFramesAsync } from "../../media/gif-frames.ts";
import { shrinkForModelAsync } from "../../media/shrink-image.ts";
import { searchMemesByMood } from "../../media/meme-search.ts";
import {
  MEME_CAPTION_MAX,
  MEME_TAG_MAX,
  addMeme,
  dedupeMemeTags,
  findMemeByFile,
  loadMemeIndex,
  removeMeme,
  sanitizeMemeMetaText,
  updateMeme,
  type MemeEntry,
} from "../../media/meme-store.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import { isLookDisabled, readLookImage } from "../../tools/look/tool.ts";
import { execSearchKernel } from "../../tools/search/tool.ts";
import { execSlangLookupKernel } from "../../tools/slang_lookup/tool.ts";
import { registerMemeImportJob, scanMemeInbox } from "../../tools/meme_import/shared.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolExecutor, SubagentToolResult } from "../types.ts";
import { withSubagentMessages, withSubagentMessagesTable } from "../../tools/subagent-messages.ts";

/** 9 个工具 = agents/meme-ingest/tools.json 的工具名（顺序即工具面顺序）。 */
export const MEME_MANAGER_TOOL_NAMES = [
  "look",
  "meme_search",
  "meme_list",
  "meme_inbox_scan",
  "meme_add",
  "meme_update",
  "meme_remove",
  "slang_lookup",
  "search",
] as const;
export type MemeManagerToolName = (typeof MEME_MANAGER_TOOL_NAMES)[number];

/** 主人专属工具：非主人任务里不进工具面，且 execute 内硬拒。 */
export const MEME_MANAGER_MASTER_ONLY_TOOLS: ReadonlySet<string> = new Set(["meme_remove", "meme_inbox_scan"]);

/** tags 个数上限（下限 1 且至少一个一级情绪词）。 */
export const MEME_INGEST_TAGS_MAX = 8;
/** search 每任务上限（内核按 scopeKey = jobId 计数）。 */
export const MEME_INGEST_SEARCH_MAX_PER_JOB = 3;
/** look 回执里图注的长度上限（码点），清洗后生效。 */
export const MEME_INGEST_LOOK_TEXT_MAX = 1200;
/** 工具错误回执上限（码点）。 */
export const MEME_INGEST_ERROR_TEXT_MAX = 400;
/** meme_list 单次最多列出条数。 */
export const MEME_INGEST_LIST_MAX = 50;

/** ref 规整：去首尾空白与方括号、反斜杠转正斜杠、去前导 `./`。 */
export function normalizeMemeIngestRef(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").split("\\").join("/").replace(/^\.\//, "");
}

export interface MemeManagerToolTracker {
  /** meme_add 实际入库的库内文件名。 */
  added: string[];
  /** meme_update 改过的库内文件名。 */
  updated: string[];
  /** meme_remove 删掉的库内文件名。 */
  removed: string[];
  /** meme_add 撞库时库内已有的文件名（没动库）。 */
  duplicates: string[];
  /** 没收成的 ref 与原因（来源校验拒绝）。 */
  failed: { ref: string; reason: string }[];
  /** 最近一次工具错误（已清洗），供失败回注；成功调用不覆盖。 */
  lastError?: string;
}

export interface MemeManagerToolsInput {
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "meme-ingest").tools`；只收 9 个登记过的名字，多余声明忽略。 */
  readonly specs: readonly AgentToolSpec[];
  /** 任务所属会话（视觉角色按会话现解析 / 内核 scope 归属）。 */
  readonly conversationId: string;
  /** 协调器分配的任务 id（内核 scopeKey / 搜索额度 / jobId 清单登记）。 */
  readonly jobId: string;
  /** 本次任务允许 meme_add / look 的来源清单（派单入口已围栏过）。 */
  readonly refs: readonly string[];
  /** 是否从待收目录收（主人专属；meme_inbox_scan 扫出来的 ref 会并入清单）。 */
  readonly fromInbox: boolean;
  /** 派单是否主人（派单入口同步冻结；工具内不再读 trigger）。 */
  readonly isMaster: boolean;
  /** 回执文案（中心 + 派单包合并视图）。 */
  readonly messages: Readonly<Record<string, string>>;
  /** 一级情绪词表（prompt/meme-tags.md）。 */
  readonly moods: readonly string[];
  /** 看图实现注入缝（测试 / 排障）；缺省 describeImage。 */
  readonly describe?: typeof describeImage;
  /** 看图开关（缺省读宿主 isLookDisabled）；关着时 look 显式失败、零视觉请求。 */
  readonly lookDisabled?: () => boolean;
}

export interface MemeManagerTools {
  /** 进模型工具面的工具（非主人任务没有 meme_remove / meme_inbox_scan）。 */
  tools: SubagentTool[];
  /** 被藏起来的主人专属工具（非主人任务）：execute 仍可被直接调用并硬拒。主人任务里为空。 */
  hidden: ReadonlyMap<string, SubagentTool>;
  tracker: MemeManagerToolTracker;
}

type Args = Record<string, unknown>;

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
/** 整数参数：缺省 / 非法回落 fallback。 */
const int = (value: unknown, fallback: number): number => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** 装配 9 个内部工具：每个工具 = 内核执行 → 文本清洗；内核抛出的错误在这里接住并记入 tracker.lastError。 */
export function createMemeManagerTools(input: MemeManagerToolsInput): MemeManagerTools {
  // 防御纵深：直接调用方传入中心视图 deps 时补齐内部包文案（search / slang_lookup 回执）
  const messages = withSubagentMessagesTable(input.messages);
  const deps = withSubagentMessages(input.deps);
  const root = resolve(deps.mediaRoot);
  const chatKey = deps.chatKeyOf?.(input.conversationId) ?? deps.sessionScopeOf?.(input.conversationId)?.chatKey;
  const chatRoot = chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), chatKey) : undefined;
  const sourceFor = (ref: string): { sourceRoot: string; source: string } | undefined => {
    if (ref.startsWith("inbound/") && chatRoot) {
      const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: ref });
      return resolved.ok ? { sourceRoot: resolved.root, source: ref } : undefined;
    }
    return { sourceRoot: root, source: ref };
  };
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const tracker: MemeManagerToolTracker = { added: [], updated: [], removed: [], duplicates: [], failed: [] };
  const allowed = new Set(input.refs.map(normalizeMemeIngestRef).filter((ref) => ref.length > 0));
  const moods = new Set(input.moods.map((mood) => mood.trim().toLowerCase()).filter(Boolean));
  const say = (key: string, vars: Record<string, string> = {}): string => renderTemplate(messages[key] ?? key, vars);
  const err = (text: string): SubagentToolResult => {
    tracker.lastError = text;
    return { text, isError: true };
  };
  /** 回给子代理模型的文本出口：基础清洗后再中和伪造宿主标签（先清洗，夹着零宽 / 控制字符的伪标签拼回原形才拦得住）。 */
  const clean = (text: string, max = MEME_INGEST_ERROR_TEXT_MAX): string => neutralizeSpoofedHostTags(cleanUpstreamText(text, [], max));
  const lineOf = (entry: MemeEntry): string => `${entry.file}｜${clean(entry.caption)}｜${entry.tags.map((tag) => clean(tag)).join("、")}`;
  const guard =
    (run: (args: Args, ctx: SubagentToolContext) => Promise<SubagentToolResult>): SubagentToolExecutor =>
    async (args, ctx) => {
      try {
        return await run(args, ctx);
      } catch (error) {
        return err(clean(error instanceof Error ? error.message : String(error)) || "unknown error");
      }
    };
  /** 主人专属工具的执行期硬闸（工具面已隐藏，这里再拒一次）。 */
  const masterOnly =
    (run: (args: Args, ctx: SubagentToolContext) => Promise<SubagentToolResult>): SubagentToolExecutor =>
    guard(async (args, ctx) => (input.isMaster ? run(args, ctx) : err(say("dispatch_meme_ingest_forbidden"))));

  // ── 校验 ──
  const cleanTags = (raw: readonly string[]): string[] => dedupeMemeTags(raw.map((tag) => sanitizeMemeMetaText(tag, MEME_TAG_MAX)));
  /** 净化后的 caption；非字符串或净化后不是 1–60 字（按码点）返回 undefined——超长的不静默截断，让模型自己改短。 */
  const cleanCaption = (raw: unknown): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const caption = sanitizeMemeMetaText(raw, Number.MAX_SAFE_INTEGER);
    const length = Array.from(caption).length;
    return length >= 1 && length <= MEME_CAPTION_MAX ? caption : undefined;
  };
  /** tags 数量 1–8 且至少一个一级情绪词；合格返回 undefined，否则返回回执。 */
  const tagsProblem = (tags: readonly string[]): string | undefined => {
    if (tags.length < 1 || tags.length > MEME_INGEST_TAGS_MAX) return say("dispatch_meme_ingest_add_tags");
    if (!tags.some((tag) => moods.has(tag.toLowerCase()))) return say("dispatch_meme_ingest_add_no_mood", { moods: input.moods.join("、") });
    return undefined;
  };

  // ── look 围栏 ──
  const fenceLookRef = (raw: string): string | undefined => {
    const ref = normalizeMemeIngestRef(raw);
    if (!ref) return undefined;
    const parts = ref.split("/");
    if (parts.length !== 2 || !parts[1] || parts[1] === "." || parts[1] === "..") return undefined;
    const [dir, file] = parts as [string, string];
    if (dir === "inbound") return input.isMaster || allowed.has(ref) ? ref : undefined;
    if (dir === "meme-inbox") return input.isMaster ? ref : undefined;
    if (dir === "memes") return loadMemeIndex(root).some((entry) => entry.file === file) ? ref : undefined;
    return undefined;
  };
  const lookFailed = (ref: string, reason: string): SubagentToolResult => err(say("dispatch_meme_ingest_look_failed", { ref, reason: clean(reason, 80) }));

  /**
   * meme_add 的 ref 闸：本轮附图清单恒可收；主人额外可直接收合法单层 `inbound/<file>` 历史图
   * （与 fenceLookRef 同款校验：恰两段、文件名非 `.` / `..`、无路径穿越）；
   * 非主人严守 allowed 清单。真正落盘仍经 sourceFor 限定当前会话沙盒 / 媒体根。
   */
  const memeAddRefAllowed = (ref: string): boolean => {
    if (allowed.has(ref)) return true;
    if (!input.isMaster) return false;
    const parts = ref.split("/");
    if (parts.length !== 2 || parts[0] !== "inbound") return false;
    const file = parts[1]!;
    return file !== "" && file !== "." && file !== "..";
  };

  const executors: Record<MemeManagerToolName, SubagentToolExecutor> = {
    look: guard(async (args, ctx) => {
      const ref = fenceLookRef(str(args.ref));
      if (!ref) return err(say("dispatch_meme_ingest_look_denied", { ref: clean(str(args.ref), 120) }));
      if ((input.lookDisabled ?? isLookDisabled)()) return err(say("dispatch_meme_ingest_look_disabled"));
      let read: ReturnType<typeof readLookImage>;
      try {
        if (ref.startsWith("inbound/") && chatRoot) {
          const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: ref });
          if (!resolved.ok) throw new Error(messages["look_missing"] ?? ref);
          read = readLookImage(resolved.root, resolved.full, ref, maxBytes, messages, false);
        } else {
          read = readLookImage(root, join(root, ref), ref, maxBytes, messages, false);
        }
      } catch (error) {
        return lookFailed(ref, error instanceof Error ? error.message : String(error));
      }
      // 图不进子代理会话：与主鱼 look 同款——静态图走统一压缩管线，动图抽 1 帧，独立请求让视觉模型出文字描述
      let data: string;
      let mimeType: string;
      if (read.mime === "image/gif") {
        const frames = await extractGifFramesAsync(read.real, 1, { signal: ctx.signal });
        if (!frames || frames.frames.length === 0) return lookFailed(ref, requireMessage(undefined, "meme_ingest_gif_no_frames"));
        data = frames.frames[0]!;
        mimeType = "image/jpeg";
      } else {
        const shrunk = await shrinkForModelAsync({ file: read.real, signal: ctx.signal });
        if (shrunk.ok) {
          data = shrunk.buffer.toString("base64");
          mimeType = shrunk.mimeType;
        } else if (shrunk.reason === "too_large") {
          return lookFailed(ref, requireMessage(messages, "media_big"));
        } else {
          data = read.bytes.toString("base64");
          mimeType = read.mime;
        }
      }
      // 视觉角色按会话现解析（models.byGroup）：回调给了就盖过静态值（与主鱼 look 同口径）
      const conversationId = input.conversationId;
      const visionModel = deps.visionModelOf?.(conversationId) ?? deps.visionModel;
      const visionFallbackModel = deps.visionFallbackModelOf ? deps.visionFallbackModelOf(conversationId) : deps.visionFallbackModel;
      const visionFallbacks = deps.visionFallbacksOf ? deps.visionFallbacksOf(conversationId) : deps.visionFallbacks;
      const describe = input.describe ?? describeImage;
      const described = await describe(
        {
          models: deps.models,
          prompts: deps.prompts,
          ...(visionModel !== undefined ? { visionModel } : {}),
          ...(visionFallbackModel !== undefined ? { visionFallbackModel } : {}),
          ...(visionFallbacks !== undefined ? { visionFallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
        },
        data,
        mimeType,
        ctx.signal,
      );
      if (isDescribeFiltered(described)) return lookFailed(ref, requireMessage(messages, "look_filtered"));
      if (!described.ok) return lookFailed(ref, requireMessage(messages, "look_unstable"));
      // 图注是外部不可信文本（OCR 出的链接 / 零宽 / bidi 都可能夹带）：进子代理会话前过基础清洗，链接不登记
      const text = sanitizeExternalText(described.text, { maxLen: MEME_INGEST_LOOK_TEXT_MAX });
      if (!text) return lookFailed(ref, requireMessage(messages, "look_unstable"));
      return { text: `${ref}：${text}` };
    }),

    meme_search: guard(async (args, ctx) => {
      const mood = str(args.mood).trim();
      if (!mood) return err(say("dispatch_meme_ingest_mood_missing"));
      const tags = strList(args.tags).map((tag) => tag.trim()).filter(Boolean);
      const limit = clamp(int(args.limit, 5), 1, 10);
      const found = await searchMemesByMood({ mediaRoot: root, mood, tags, limit, embedder: deps.memeEmbedder, signal: ctx.signal });
      if (found.entries.length === 0) return { text: say("dispatch_meme_ingest_search_empty") };
      return { text: found.entries.map((entry, index) => `${index + 1}. ${lineOf(entry)}`).join("\n") };
    }),

    meme_list: guard(async (args) => {
      const query = str(args.query).trim().toLowerCase();
      const limit = clamp(int(args.limit, MEME_INGEST_LIST_MAX), 1, MEME_INGEST_LIST_MAX);
      const all = loadMemeIndex(root);
      const hits = query
        ? all.filter((entry) => entry.caption.toLowerCase().includes(query) || entry.file.toLowerCase().includes(query) || entry.tags.some((tag) => tag.toLowerCase().includes(query)))
        : all;
      if (hits.length === 0) return { text: say("dispatch_meme_ingest_search_empty") };
      const shown = hits.slice(0, limit);
      return {
        text: [renderPromptMessage(undefined, "meme_ingest_search_count", { count: String(hits.length) }), ...shown.map((entry, index) => `${index + 1}. ${lineOf(entry)}`), ...(hits.length > limit ? [renderPromptMessage(undefined, "meme_ingest_search_truncated", { limit: String(limit) })] : [])].join("\n"),
      };
    }),

    meme_inbox_scan: masterOnly(async () => {
      const scan = scanMemeInbox(join(root, "meme-inbox"), maxBytes);
      if (scan.status !== "ok") {
        const reason =
          scan.status === "nodir" ? messages["dispatch_meme_ingest_inbox_nodir"] : scan.status === "denied" ? messages["dispatch_meme_ingest_inbox_denied"] : messages["dispatch_meme_ingest_inbox_linkdir"];
        return err(reason ?? scan.status);
      }
      if (scan.valid.length === 0) return err(say("dispatch_meme_ingest_inbox_empty"));
      const refs = scan.valid.map((name) => `meme-inbox/${name}`);
      for (const ref of refs) allowed.add(ref);
      registerMemeImportJob(input.jobId, refs);
      const head = say("dispatch_meme_ingest_inbox_ok", { count: String(refs.length), refs: refs.join("、") });
      return { text: scan.skipped.length > 0 ? `${head}\n${say("dispatch_meme_ingest_skipped", { skipped: scan.skipped.join("、") })}` : head };
    }),

    meme_add: guard(async (args) => {
      const rawRef = str(args.ref);
      const ref = normalizeMemeIngestRef(rawRef);
      if (!ref || !memeAddRefAllowed(ref)) return err(say("dispatch_meme_ingest_add_ref", { ref: clean(ref || rawRef, 120) }));
      const caption = cleanCaption(args.caption);
      if (caption === undefined) return err(say("dispatch_meme_ingest_add_caption"));
      const tags = cleanTags(strList(args.tags));
      const problem = tagsProblem(tags);
      if (problem !== undefined) return err(problem);
      const source = sourceFor(ref);
      if (source === undefined) {
        tracker.failed.push({ ref, reason: "missing" });
        return err(say("dispatch_meme_ingest_add_failed", { ref, reason: "missing" }));
      }
      const result = await addMeme({ mediaRoot: root, sourceRoot: source.sourceRoot, source: source.source, caption, tags, maxBytes });
      if (result.status === "added") {
        tracker.added.push(result.entry.file);
        return { text: say("dispatch_meme_ingest_add_done", { file: result.entry.file, caption: result.entry.caption, tags: result.entry.tags.join("、") }) };
      }
      if (result.status === "duplicate") {
        // 崩坏狗窝自愈：库里已有同一张图——不重复入库，把已有条目原样带回去并指路 meme_update
        tracker.duplicates.push(result.entry.file);
        return {
          text: say("dispatch_meme_ingest_add_duplicate", { file: result.entry.file, caption: clean(result.entry.caption), tags: result.entry.tags.map((tag) => clean(tag)).join("、") }),
        };
      }
      tracker.failed.push({ ref, reason: result.code });
      return err(say("dispatch_meme_ingest_add_failed", { ref, reason: result.code }));
    }),

    meme_update: guard(async (args) => {
      const file = str(args.file).trim();
      const existing = findMemeByFile(root, file);
      if (!existing) return err(say("dispatch_meme_ingest_update_missing", { file: clean(file, 120) }));
      const hasCaption = args.caption !== undefined;
      const caption = hasCaption ? cleanCaption(args.caption) : undefined;
      if (hasCaption && caption === undefined) return err(say("dispatch_meme_ingest_add_caption"));
      const hasTags = args.tags !== undefined;
      const hasAppend = args.appendTags !== undefined;
      if (!hasCaption && !hasTags && !hasAppend) return err(say("dispatch_meme_ingest_update_nothing"));
      const base = hasTags ? cleanTags(strList(args.tags)) : dedupeMemeTags(existing.tags);
      const tags = hasAppend ? dedupeMemeTags([...base, ...cleanTags(strList(args.appendTags))]) : base;
      const problem = tagsProblem(tags);
      if (problem !== undefined) return err(problem);
      const result = await updateMeme({
        mediaRoot: root,
        file,
        ...(caption !== undefined ? { caption } : {}),
        ...(hasTags || hasAppend ? { tags } : {}),
      });
      if (result.status === "not_found") return err(say("dispatch_meme_ingest_update_missing", { file }));
      tracker.updated.push(result.entry.file);
      return { text: say("dispatch_meme_ingest_update_done", { file: result.entry.file, caption: clean(result.entry.caption), tags: result.entry.tags.map((tag) => clean(tag)).join("、") }) };
    }),

    meme_remove: masterOnly(async (args) => {
      const file = str(args.file).trim();
      const result = await removeMeme({ mediaRoot: root, file });
      if (result.status === "not_found") return err(say("dispatch_meme_ingest_update_missing", { file: clean(file, 120) }));
      tracker.removed.push(result.entry.file);
      return { text: say("dispatch_meme_ingest_remove_done", { file: result.entry.file, count: String(result.removedEntries - 1) }) };
    }),

    slang_lookup: guard(async (args, ctx) => {
      const scope = { conversationId: input.conversationId, scopeKey: input.jobId, round: input.jobId };
      const output = await execSlangLookupKernel({
        args: {
          entities: strList(args.entities),
          clues: strList(args.clues),
          query: str(args.query),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        },
        scope,
        deps,
        signal: ctx.signal,
      });
      return { text: output.output.map((item) => item.text).join("\n") };
    }),

    search: guard(async (args, ctx) => {
      // 搜索结果里的 URL 只是资料，绝不进 verifiedUrls；每任务 3 次与主鱼每轮同款额度闸
      const scope = args.scope;
      const output = await execSearchKernel({
        args: { query: str(args.query), ...(typeof scope === "string" ? { scope: scope as "cn" | "global" } : {}) },
        scope: { conversationId: input.conversationId, scopeKey: input.jobId, round: input.jobId },
        deps,
        signal: ctx.signal,
        maxCalls: MEME_INGEST_SEARCH_MAX_PER_JOB,
      });
      return { text: output.output.map((item) => item.text).join("\n") };
    }),
  };

  const specOf = new Map(input.specs.map((spec) => [spec.name, spec] as const));
  const all: SubagentTool[] = [];
  for (const name of MEME_MANAGER_TOOL_NAMES) {
    const spec = specOf.get(name);
    if (!spec) continue;
    all.push({ name, description: spec.description, parameters: spec.parameters, execute: executors[name] });
  }
  const tools = all.filter((tool) => input.isMaster || !MEME_MANAGER_MASTER_ONLY_TOOLS.has(tool.name));
  const hidden = new Map(all.filter((tool) => !tools.includes(tool)).map((tool) => [tool.name, tool] as const));
  return { tools, hidden, tracker };
}
