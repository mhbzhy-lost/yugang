/**
 * 本地轻量画图 LLM 客户端（/draw 机械命令用）：loopback 校验、分会话增量上下文、Anima 参数规划与零云端出境的 look 识图。
 * 全部请求只打 127.0.0.1 的本地模型（LOCAL_DRAW_LLM_URL），图片原始字节绝不离开本机。
 */
import { resolve } from "node:path";
import { renderPromptMessage, renderTemplate, requireMessage, type PromptSet } from "../../prompt/index.ts";
import { CHARACTERS, entryMatchesQuery, listCharacters, normalizeKey, resolveCharacterParts } from "../characters.ts";
import { load as loadDanbooruTags, lookupDanbooruTags } from "../tags/danbooru.ts";
import { formatPngMetadata, readLookImage } from "../look/tool.ts";
import { DEFAULT_DRAW_BACKEND } from "./backends/ids.ts";
import { getDrawBackend } from "./backends/registry.ts";
import type { DrawBackend, DrawBuiltGraph, DrawRatio, DrawRoleInput } from "./backends/types.ts";
import { DRAW_MODEL_ALIASES, DRAW_MODELS, isTagOnlyDrawBackend, renderDrawModelGuideLines } from "./models.ts";
import { resolvePersonaDrawRole } from "./persona-role.ts";
import { assembleDrawPrompt, resolveDrawRequest, tagOnlyDescriptionError, type DrawArgs, type ResolvedDrawRequest } from "./prepare.ts";
import { withSubagentMessagesTable } from "../subagent-messages.ts";

export type LocalDrawErrorCode = "unreachable" | "timeout" | "invalid_args" | "http_error" | "aborted";

export class LocalDrawLlmError extends Error {
  readonly code: LocalDrawErrorCode;
  constructor(code: LocalDrawErrorCode, message: string) {
    super(message);
    this.name = "LocalDrawLlmError";
    this.code = code;
  }
}

/** 仅接受 127.0.0.1 的 HTTP loopback 根地址（同 comfyUrl 安全边界）。 */
export function localDrawLlmUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("invalid local draw LLM endpoint");
  }
  return url.origin;
}

export interface LocalDrawTurn {
  readonly user: string;
  readonly argsJson: string;
  readonly at: number;
  /** 可选：该轮出图落盘后的 gen/… 相对路径（/draw 出图成功后写入；同会话下一轮作为 look 的白名单与「最近一张」来源）。 */
  readonly genRef?: string;
}

export interface LocalDrawSessionOptions {
  maxTurns?: number;
  maxChars?: number;
  ttlMs?: number;
  maxChats?: number;
}

export interface LocalDrawSnapshot {
  readonly generation: number;
  readonly turns: readonly LocalDrawTurn[];
}

interface SessionEntry {
  generation: number;
  turns: LocalDrawTurn[];
  lastAt: number;
}

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CHATS = 64;

/** 按 chatKey 隔离的 /draw 增量上下文存储（内存态，进程重启清空）。 */
export class LocalDrawSessionStore {
  private readonly maxTurns: number;
  private readonly maxChars: number;
  private readonly ttlMs: number;
  private readonly maxChats: number;
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(opts: LocalDrawSessionOptions = {}) {
    this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.maxChats = opts.maxChats ?? DEFAULT_MAX_CHATS;
  }

  private getOrCreate(chatKey: string, now: number): SessionEntry {
    const existing = this.sessions.get(chatKey);
    if (existing) {
      if (existing.turns.length > 0 && now - existing.lastAt > this.ttlMs) {
        existing.turns = [];
        existing.generation += 1;
      }
      return existing;
    }
    const created: SessionEntry = { generation: 0, turns: [], lastAt: now };
    this.sessions.set(chatKey, created);
    return created;
  }

  snapshot(chatKey: string, now = Date.now()): LocalDrawSnapshot {
    const entry = this.sessions.get(chatKey);
    if (!entry) return { generation: 0, turns: [] };
    if (entry.turns.length > 0 && now - entry.lastAt > this.ttlMs) {
      entry.turns = [];
      entry.generation += 1;
    }
    return { generation: entry.generation, turns: [...entry.turns] };
  }

  append(chatKey: string, turn: LocalDrawTurn, expectedGen: number, now = Date.now()): boolean {
    const entry = this.getOrCreate(chatKey, now);
    if (entry.generation !== expectedGen) return false;
    entry.turns.push(turn);
    entry.lastAt = now;
    while (entry.turns.length > this.maxTurns) entry.turns.shift();
    while (entry.turns.length > 1 && totalChars(entry.turns) > this.maxChars) entry.turns.shift();
    // 维护插入序作为简单 LRU，超出 maxChats 驱逐最老会话
    this.sessions.delete(chatKey);
    this.sessions.set(chatKey, entry);
    while (this.sessions.size > this.maxChats) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return true;
  }

  reset(chatKey: string): void {
    const entry = this.sessions.get(chatKey);
    if (!entry) {
      this.sessions.set(chatKey, { generation: 1, turns: [], lastAt: 0 });
      return;
    }
    entry.turns = [];
    entry.generation += 1;
  }
}

function totalChars(turns: readonly LocalDrawTurn[]): number {
  let sum = 0;
  for (const t of turns) sum += t.user.length + t.argsJson.length;
  return sum;
}

const LOCAL_CATALOG_MAX_CHARACTERS = 16;

/**
 * 从现有单一事实源动态构造目录变量；传入 queryText 时按本轮与历史按需召回角色，避免角色表膨胀撑爆本地 8k 上下文。
 * 传入 modelGuides（agents/draw-model-guides.md）时，有专属指南的底模在其条目正下方缩进附上指南正文。
 */
export function buildAnimaCatalogVars(
  drawBackends?: ReadonlyMap<string, DrawBackend>,
  queryText?: string,
  modelGuides?: Readonly<Record<string, string>>,
  defaultBackendId?: string,
  /** 文案表（中心视图）；缺省回落默认 prompt/messages/subagents.jsonc。 */
  messages?: Readonly<Record<string, string>>,
): {
  models: string;
  characters: string;
  styles: string;
  defaultModel: string;
} {
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars);
  const effectiveDefaultBackend = defaultBackendId ?? DEFAULT_DRAW_BACKEND;
  let defaultModel = "DeltaMix 3.8B V8";
  for (const spec of DRAW_MODELS.values()) {
    if (spec.backendId === effectiveDefaultBackend) {
      defaultModel = spec.key;
      break;
    }
  }
  const modelLines: string[] = [];
  for (const spec of DRAW_MODELS.values()) {
    const backend = getDrawBackend(spec.backendId, drawBackends);
    if (!backend || backend.loraFamily !== "anima") continue;
    const caps: string[] = [];
    caps.push(t(backend.capabilities.modes.multi ? "draw_cap_multi" : "draw_cap_no_multi"));
    if (backend.capabilities.hd) caps.push(t("draw_cap_hd"));
    if (backend.capabilities.modes.fast) caps.push(t("draw_cap_fast"));
    if (isTagOnlyDrawBackend(spec.backendId)) caps.unshift(t("draw_cap_tag_only"));
    if (spec.key === defaultModel) caps.push(t("draw_cap_default"));
    const aliases = DRAW_MODEL_ALIASES[spec.key];
    const aliasPart = aliases?.length ? t("draw_model_alias", { alias: aliases.join(" / ") }) : "";
    modelLines.push(`- ${spec.key}（${aliasPart}${caps.join("、")}）`);
    modelLines.push(...renderDrawModelGuideLines(spec.key, modelGuides));
  }

  const all = listCharacters();
  const filterByQuery = queryText !== undefined;
  const rawLower = filterByQuery ? queryText.normalize("NFKC").toLowerCase() : "";
  const normQuery = filterByQuery ? normalizeKey(queryText) : "";
  const matchedKeys = new Set<string>();
  if (filterByQuery) {
    for (const entry of all) {
      if (entry.group !== "style" && entryMatchesQuery(entry, rawLower, normQuery)) {
        matchedKeys.add(entry.key);
      }
    }
  }
  const isRecalled = (key: string): boolean => {
    if (!filterByQuery) return true;
    if (matchedKeys.has(key)) return true;
    for (const mk of matchedKeys) {
      if (key.startsWith(`${mk}_`) || mk.startsWith(`${key}_`)) return true;
    }
    return false;
  };
  const charLines: string[] = [];
  const styleLines: string[] = [];
  for (const entry of all) {
    const aliases = entry.match.slice(0, 4).join("/");
    if (entry.group === "style") {
      styleLines.push(t(aliases ? "draw_tag_entry" : "draw_tag_entry_plain", { key: entry.key, name: entry.name, alias: aliases }));
    } else {
      if (!isRecalled(entry.key)) continue;
      if (filterByQuery && charLines.length >= LOCAL_CATALOG_MAX_CHARACTERS) continue;
      charLines.push(t(aliases ? "draw_tag_entry" : "draw_tag_entry_plain", { key: entry.key, name: entry.name, alias: aliases }));
    }
  }

  return {
    models: modelLines.join("\n") || t("draw_models_fallback", { model: defaultModel }),
    characters:
      charLines.join("\n") ||
      (filterByQuery ? t("draw_chars_no_recalled") : t("draw_catalog_none")),
    styles: styleLines.join("\n") || t("draw_catalog_none"),
    defaultModel,
  };
}

export interface PlanLocalDrawInput {
  chatKey: string;
  userText: string;
  llmUrl: string;
  prompts: Pick<PromptSet, "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "messages"> &
    Partial<Pick<PromptSet, "drawLlmTagsToolSchema" | "drawLlmLookToolSchema" | "drawModelGuides">>;
  tagsCsv?: string;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  store: LocalDrawSessionStore;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  /** 媒体根目录：有可看图片时 look 据此读图（缺省不挂 look）。 */
  mediaRoot?: string;
  /** 本轮附图 / 引用图（extractDrawImageRefs 抽出的安全 inbound/*）；这里再过一遍形状闸，手打的 gen/、../ 一律不收。 */
  imageRefs?: readonly string[];
  /** 可选：显式传 OpenAI `reasoning_effort`（替代 `chat_template_kwargs.enable_thinking`，避免 Magnitude 400 冲突）。 */
  reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh";
}

export interface LocalDrawPlanResult {
  readonly args: DrawArgs;
  readonly resolved: ResolvedDrawRequest;
  readonly argsJson: string;
  readonly generation: number;
}

interface AssistantToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** look 视觉请求的 user content 分段（OpenAI 兼容 chat.completions 多模态形态；只打 loopback 本地模型）。 */
export type LocalDrawVisionPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type ChatMsg =
  | { role: "system"; content: string }
  | { role: "user"; content: string | LocalDrawVisionPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: AssistantToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ToolSpec {
  name: "draw" | "tags" | "look";
  schema: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const LOCAL_DRAW_MODEL_ALIAS = "local-draw";
/** tags / look 等出图前工具共享的轮次上限：用满后 tools 收敛为仅 [draw]。 */
const MAX_PRE_DRAW_ROUNDS = 4;
const MAX_DRAW_ATTEMPTS = 2;

function buildBaseMessages(systemPrompt: string, turns: readonly LocalDrawTurn[], userText: string): ChatMsg[] {
  const msgs: ChatMsg[] = [{ role: "system", content: systemPrompt }];
  for (const turn of turns) {
    msgs.push({ role: "user", content: turn.user });
    msgs.push({ role: "assistant", content: turn.argsJson });
  }
  msgs.push({ role: "user", content: userText });
  return msgs;
}

interface RawToolCall {
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

function getChoiceMessage(data: unknown): { tool_calls?: RawToolCall[]; content?: unknown } | undefined {
  return (data as { choices?: Array<{ message?: { tool_calls?: RawToolCall[]; content?: unknown } }> })?.choices?.[0]?.message;
}

function extractToolArgs(data: unknown): { ok: true; args: DrawArgs; raw: string } | { ok: false; error: string } {
  const msg = getChoiceMessage(data);
  if (!msg) return { ok: false, error: "empty assistant message" };

  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const tc = toolCalls.find((call) => call?.function?.name === "draw")
    ?? (toolCalls.length > 0 && toolCalls[0]?.function?.name === undefined ? toolCalls[0] : undefined);
  let candidate: unknown = tc?.function?.arguments;
  if (candidate === undefined && toolCalls.length === 0 && typeof msg.content === "string" && msg.content.trim()) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(msg.content);
    candidate = fenced ? fenced[1].trim() : msg.content.trim();
  }
  if (candidate === undefined) {
    return { ok: false, error: "missing draw tool call" };
  }

  let parsed: unknown;
  let raw: string;
  if (typeof candidate === "string") {
    raw = candidate.trim();
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "tool arguments is not valid JSON" };
    }
  } else if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    parsed = candidate;
    raw = JSON.stringify(candidate);
  } else {
    return { ok: false, error: "tool arguments must be a JSON object" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "tool arguments must be a JSON object" };
  }
  return { ok: true, args: parsed as DrawArgs, raw };
}

/**
 * 出图前工具轮：本轮 tool_calls 非空、没有任何 draw 调用、也没有旧式无名调用（无名调用按 draw 处理）时，返回全部调用。
 * tags / look 混在同一轮也一并返回，逐个给出 tool 结果（不能让任何 tool_call 悬空）。
 */
function extractPreDrawToolCalls(data: unknown): { content: string | null; calls: RawToolCall[] } | null {
  const msg = getChoiceMessage(data);
  if (!msg || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) return null;
  if (msg.tool_calls.some((call) => call?.function?.name === "draw" || call?.function?.name === undefined)) return null;
  const content = typeof msg.content === "string" ? msg.content : null;
  return { content, calls: msg.tool_calls };
}

interface CompletionRequest {
  messages: readonly ChatMsg[];
  /** 缺省不带 tools（look 视觉请求）；带 tools 时 tool_choice = required。 */
  tools?: readonly ToolSpec[];
  temperature: number;
  maxTokens: number;
  enableThinking: boolean;
  reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh";
}

/** 唯一的本地模型 HTTP 出口（loopback）：带超时 / 外部中止 / 分类报错；非 2xx 不抛，交调用方按场景处理。 */
async function requestCompletion(
  baseUrl: string,
  req: CompletionRequest,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; data?: unknown; text?: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) throw new LocalDrawLlmError("aborted", "aborted");
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);

  const wireTools = (req.tools ?? []).map((tool) => {
    const description = typeof tool.schema.description === "string" ? tool.schema.description : "";
    const parameters = (tool.schema.parameters && typeof tool.schema.parameters === "object"
      ? tool.schema.parameters
      : tool.schema) as Record<string, unknown>;
    return {
      type: "function" as const,
      function: {
        name: tool.name,
        description,
        parameters,
      },
    };
  });

  try {
    const apiKey = process.env.LOCAL_DRAW_LLM_API_KEY?.trim();
    const resp = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: apiKey
        ? { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` }
        : { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: LOCAL_DRAW_MODEL_ALIAS,
        messages: req.messages,
        ...(wireTools.length > 0 ? { tools: wireTools, tool_choice: "required" } : {}),
        temperature: req.temperature,
        max_tokens: req.maxTokens,
        ...(req.reasoningEffort !== undefined
          ? { reasoning_effort: req.reasoningEffort }
          : { chat_template_kwargs: { enable_thinking: req.enableThinking } }),
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      return { status: resp.status, text };
    }
    const data: unknown = await resp.json();
    return { status: resp.status, data };
  } catch (err) {
    if (err instanceof LocalDrawLlmError) throw err;
    if (timedOut) throw new LocalDrawLlmError("timeout", "local draw LLM request timed out");
    if (signal?.aborted) throw new LocalDrawLlmError("aborted", "local draw LLM request aborted");
    throw new LocalDrawLlmError("unreachable", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

const HAN_RE = /\p{Script=Han}/u;
const HAS_ENGLISH_WORD_RE = /[a-zA-Z]{2,}/;

export function assertPureEnglishTags(args: DrawArgs, messages?: Readonly<Record<string, string>>): void {
  if (typeof args.prompt === "string") {
    if (HAN_RE.test(args.prompt)) {
      throw new Error(requireMessage(messages, "draw_err_prompt_chinese"));
    }
    if (!HAS_ENGLISH_WORD_RE.test(args.prompt)) {
      throw new Error(requireMessage(messages, "draw_err_prompt_no_english"));
    }
  }
  // 双槽第二槽：英文自然语言画面描述同样过纯英文闸（空白视为未传）
  const description = typeof args.description === "string" ? args.description.trim() : "";
  if (description) {
    if (HAN_RE.test(description)) {
      throw new Error(requireMessage(messages, "draw_err_description_chinese"));
    }
    if (!HAS_ENGLISH_WORD_RE.test(description)) {
      throw new Error(requireMessage(messages, "draw_err_description_no_english"));
    }
  }
  if (Array.isArray(args.characters)) {
    for (const part of args.characters) {
      if (part && typeof part.description === "string") {
        if (HAN_RE.test(part.description)) {
          throw new Error(requireMessage(messages, "draw_err_description_chinese_en"));
        }
        if (!HAS_ENGLISH_WORD_RE.test(part.description)) {
          throw new Error("characters[].description must contain English Danbooru tags (not empty or placeholder)");
        }
      }
    }
  }
}

/**
 * 严格纯 tag 底模（仅 oneObsessionAnima_v30，见 models.ts 的 isTagOnlyDrawBackend）自纠护栏（纯函数）：
 * 顶层 description 槽本身就是自然语言，非空一律拒收（英文自纠：去掉 description、画面改写进 prompt）；
 * prompt 与 characters[].description 不得混入英文自然语言长句。
 * 只在 planLocalDraw / prepareCloudDrawArgs 解析出纯 tag 底模后调用；/draw-direct 主人直通词（planLocalDrawDirect）绝不经过这里。
 * 判定两条：① 句末标点 `.` `!` `?` 后接空白或行尾（前面是数字的 `:0.5` / `1.2` 与省略号 `...` 放行）；
 * ② 单个逗号分段 ≥ 8 个词且含 a / the / she / with 等虚词。报错文案用英文引导模型自纠重写。
 */
const SENTENCE_END_RE = /(?<![0-9.])[.!?](?:\s+|$)/;
const NATURAL_LANGUAGE_FUNCTION_WORD_RE = /\b(?:a|an|the|she|he|her|his|they|their|is|are|was|were|with|while|as|who|that|into|onto|toward|towards)\b/i;
const MAX_TAG_SEGMENT_WORDS = 8;

function findNaturalLanguageSentence(text: string): string | undefined {
  const sentenceEnd = SENTENCE_END_RE.exec(text);
  if (sentenceEnd) {
    const head = text.slice(0, sentenceEnd.index + 1).trimStart();
    return head.length > 60 ? `…${head.slice(-60)}` : head;
  }
  for (const segment of text.split(",")) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (words.length >= MAX_TAG_SEGMENT_WORDS && NATURAL_LANGUAGE_FUNCTION_WORD_RE.test(segment)) return segment.trim();
  }
  return undefined;
}

export function assertPureDanbooruTags(args: DrawArgs, backendId?: string): void {
  if (typeof args.description === "string" && args.description.trim()) throw tagOnlyDescriptionError(backendId);
  const assertTagOnly = (text: string, field: string): void => {
    const offender = findNaturalLanguageSentence(text);
    if (offender !== undefined) {
      throw new Error(
        renderPromptMessage(undefined, "draw_err_tag_only_rewrite", { field, offender }),
      );
    }
  };
  if (typeof args.prompt === "string") assertTagOnly(args.prompt, "prompt");
  if (Array.isArray(args.characters)) {
    args.characters.forEach((part, index) => {
      if (part && typeof part.description === "string") assertTagOnly(part.description, `characters[${index}].description`);
    });
  }
}

// ---------------------------------------------------------------------------
// look：本地 /draw 的零云端出境识图（图只交给 loopback 本地模型；云端零出境）
// 文案说明：/draw 拿到的 messages 视图不含子代理内部工具包的 tool-messages（同 tags_local_* 的字面回落），
// look 的工具结果与用户轮附注因此以本模块常量为唯一来源；何时调 look 的协议写在 agents/local-draw/system.md。
// ---------------------------------------------------------------------------

/** look 单图读取上限（与 look 工具同款量级；base64 后约 13MB，loopback 可接受）。 */
export const LOCAL_DRAW_LOOK_MAX_BYTES = 10 * 1024 * 1024;
const LOOK_TIMEOUT_MS = 30_000;
const LOOK_MAX_TOKENS = 512;
/** 清单最多列出的本轮附图 / 历史出图数（本地 8k 上下文）。 */
const LOOK_MAX_INBOUND_REFS = 6;
const LOOK_MAX_GEN_REFS = 3;

/** 可交给 look 的 ref 形状闸：inbound/ 直系文件、文件名以字母数字开头（杜绝 `..`、子目录）；gen/ 只认 .png 出图。 */
const INBOUND_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GEN_REF_RE = /^gen\/[A-Za-z0-9][A-Za-z0-9._-]*\.png$/;

const LOOK_SYSTEM_PROMPT =
  requireMessage(undefined, "draw_local_look_system_prompt");
const LOOK_DEFAULT_QUESTION = requireMessage(undefined, "draw_local_look_default_question");
const LOOK_REF_NOT_ALLOWED = requireMessage(undefined, "draw_local_look_ref_not_allowed");
const LOOK_ARGS_INVALID = requireMessage(undefined, "draw_local_look_args_invalid");
const LOOK_FALLBACK_WITH_METADATA = requireMessage(undefined, "draw_local_look_fallback_with_metadata");
const LOOK_FALLBACK_PLAIN = requireMessage(undefined, "draw_local_look_fallback_plain");
const LOOK_FAILED = requireMessage(undefined, "draw_local_look_failed");
const LOOK_NOTE_HEADER = requireMessage(undefined, "draw_local_look_note_header");
const LOOK_NOTE_INBOUND_LABEL = requireMessage(undefined, "draw_local_look_note_inbound_label");
const LOOK_NOTE_GEN_LABEL = requireMessage(undefined, "draw_local_look_note_gen_label");
const LOOK_NOTE_LATEST_MARK = requireMessage(undefined, "draw_local_look_note_latest_mark");

export interface LocalDrawLookInput {
  ref: string;
  question?: string;
  /** 允许看的 ref 白名单（本轮 inbound/ 附图 + 本会话 gen/ 出图），逐字精确匹配；不在其中连盘都不读。 */
  allowedRefs: readonly string[];
  mediaRoot: string;
  llmUrl: string;
  prompts: Pick<PromptSet, "messages">;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 从视觉响应里取正文：兼容字符串与 [{type:"text"}] 分段；剥掉 <think>…</think>；空文本返回 null。 */
function extractVisionText(data: unknown): string | null {
  const content = getChoiceMessage(data)?.content;
  let text: string | null = null;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  if (text === null) return null;
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return stripped || null;
}

/**
 * 零云端出境 look：ref 白名单硬闸 → 围栏读图（readLookImage：inbound/ 与 gen/ 内、≤10MB、魔数与扩展名一致）→
 * 把原始字节以 base64 `image_url` 独立发给 loopback 本地模型看一眼（绝不经过 planLocalDraw 的 HTTP-400 清历史重试分支，
 * 也绝不调用任何云端端点）。PNG 一律附本地元数据（gen/ 出图无论视觉成败都必须带上）；纯文本本地模型回 400 / 422 / 501、
 * 空文本、断连或超时都优雅返回「元数据 + 提示」，只对白名单 / 围栏失败抛普通 Error（由调用方转成工具错误让模型自纠），
 * 绝不抛 LocalDrawLlmError。
 */
export async function lookLocalDrawImage(input: LocalDrawLookInput): Promise<string> {
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  if (!ref || ref.length > 200 || !input.allowedRefs.includes(ref)) {
    throw new Error(renderTemplate(LOOK_REF_NOT_ALLOWED, { ref }));
  }
  const baseUrl = localDrawLlmUrl(input.llmUrl);
  const root = resolve(input.mediaRoot);
  // 子代理视图：中心文案 + 内部包 + look 包文案（look_metadata_* / look_prompt_* 真源在 src/tools/look/messages.json），直接调用方只传 loadPrompts() 也不缺 key
  const messages = withSubagentMessagesTable(input.prompts.messages);
  const { bytes, mime } = readLookImage(root, resolve(root, ref), ref, LOCAL_DRAW_LOOK_MAX_BYTES, messages, false);
  const isPng = mime === "image/png";
  const metadata = isPng
    ? formatPngMetadata(bytes, ref, requireMessage(messages, "look_metadata_empty"), requireMessage(messages, "look_metadata_invalid"), { positive: requireMessage(messages, "look_prompt_positive"), negative: requireMessage(messages, "look_prompt_negative") })
    : null;

  let visionText: string | null = null;
  let failure: "unsupported" | { reason: string } | null = null;
  try {
    const res = await requestCompletion(
      baseUrl,
      {
        messages: [
          { role: "system", content: LOOK_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: (input.question ?? "").trim() || LOOK_DEFAULT_QUESTION },
              { type: "image_url", image_url: { url: `data:${mime};base64,${bytes.toString("base64")}` } },
            ],
          },
        ],
        temperature: 0.2,
        maxTokens: LOOK_MAX_TOKENS,
        enableThinking: false,
      },
      input.fetchImpl ?? fetch,
      input.timeoutMs ?? LOOK_TIMEOUT_MS,
      input.signal,
    );
    if (res.status >= 200 && res.status < 300) {
      visionText = extractVisionText(res.data);
      if (visionText === null) failure = "unsupported";
    } else if (res.status === 400 || res.status === 415 || res.status === 422 || res.status === 501) {
      // 纯文本本地模型不认 image_url：这是能力缺失而非故障，不透上游正文
      failure = "unsupported";
    } else {
      failure = { reason: `HTTP ${res.status}` };
    }
  } catch (err) {
    // 断连 / 超时 / 中止：look 自己降级，随后的主补全会按同一原因分类报错；这里绝不向上抛 LocalDrawLlmError
    failure = { reason: err instanceof LocalDrawLlmError ? err.code : err instanceof Error ? err.name : "error" };
  }

  const blocks: string[] = [];
  if (visionText) blocks.push(visionText);
  if (metadata !== null) blocks.push(metadata);
  if (failure !== null) {
    blocks.push(
      failure === "unsupported"
        ? metadata !== null ? LOOK_FALLBACK_WITH_METADATA : LOOK_FALLBACK_PLAIN
        : renderTemplate(LOOK_FAILED, { reason: failure.reason }),
    );
  }
  return blocks.join("\n\n");
}

function dedupe(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) if (v && !out.includes(v)) out.push(v);
  return out;
}

/** 用户轮尾部的机械附注：只列可看的 ref，何时调 look 由 agents/local-draw/system.md 交代。 */
function renderLookNote(inboundRefs: readonly string[], genRefs: readonly string[]): string {
  const lines = [LOOK_NOTE_HEADER];
  if (inboundRefs.length > 0) lines.push(`${LOOK_NOTE_INBOUND_LABEL}${inboundRefs.join("、")}`);
  if (genRefs.length > 0) {
    lines.push(`${LOOK_NOTE_GEN_LABEL}${genRefs.map((ref, i) => (i === 0 ? `${ref}${LOOK_NOTE_LATEST_MARK}` : ref)).join("、")}`);
  }
  return lines.join("\n");
}

/** 将中文自然语言描述经本地轻量 LLM 规划为通过预检的 Anima 画图请求（不提前写 store）；有可看图片时先经零云端出境 look。 */
export async function planLocalDraw(input: PlanLocalDrawInput): Promise<LocalDrawPlanResult> {
  const baseUrl = localDrawLlmUrl(input.llmUrl);
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = (input.now ?? Date.now)();
  const snap = input.store.snapshot(input.chatKey, now);

  const recallQuery = [input.userText, ...snap.turns.flatMap((t) => [t.user, t.argsJson])].join(" ");
  const systemPrompt = renderTemplate(
    input.prompts.drawLlm,
    buildAnimaCatalogVars(input.drawBackends, recallQuery, input.prompts.drawModelGuides, input.drawBackend?.(), input.prompts.messages),
  );

  // look：本轮附图 / 引用图（只认安全 inbound/）+ 本会话历史出图 genRef（最近一张在前）；三者齐备才挂 look
  const inboundRefs = dedupe((input.imageRefs ?? []).filter((ref) => INBOUND_REF_RE.test(ref))).slice(0, LOOK_MAX_INBOUND_REFS);
  const genRefs = dedupe([...snap.turns].reverse().map((t) => t.genRef).filter((g): g is string => Boolean(g)).filter((g) => GEN_REF_RE.test(g)))
    .slice(0, LOOK_MAX_GEN_REFS);
  const allowedRefs = [...inboundRefs, ...genRefs.filter((g) => !inboundRefs.includes(g))];
  const lookSchema = input.mediaRoot ? input.prompts.drawLlmLookToolSchema : undefined;
  const lookTool: ToolSpec | null = lookSchema && allowedRefs.length > 0 ? { name: "look", schema: lookSchema } : null;
  const userTurnText = lookTool ? `${input.userText}\n\n${renderLookNote(inboundRefs, genRefs)}` : input.userText;
  let messages = buildBaseMessages(systemPrompt, snap.turns, userTurnText);
  let clearedHistory = false;

  const drawTool: ToolSpec = { name: "draw", schema: input.prompts.drawLlmToolSchema };
  const tagsEnabled = Boolean(
    input.tagsCsv && input.prompts.drawLlmTagsToolSchema && loadDanbooruTags(input.tagsCsv).length > 0,
  );
  const tagsTool: ToolSpec | null = tagsEnabled
    ? { name: "tags", schema: input.prompts.drawLlmTagsToolSchema! }
    : null;

  const callOnce = async (msgs: ChatMsg[], tools: readonly ToolSpec[]): Promise<unknown> => {
    const reqBase = {
      tools,
      temperature: 0.4,
      maxTokens: 3072,
      enableThinking: true,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    };
    let res = await requestCompletion(
      baseUrl,
      { messages: msgs, ...reqBase },
      fetchImpl,
      timeoutMs,
      input.signal,
    );
    // HTTP 400（常见于 8k 上下文溢出）且携带了历史时：自动清历史重试 1 次（look 视觉请求不走这里，其 400 绝不清历史）
    if (res.status === 400 && snap.turns.length > 0 && !clearedHistory && msgs.length > 2) {
      clearedHistory = true;
      messages = buildBaseMessages(systemPrompt, [], userTurnText);
      res = await requestCompletion(
        baseUrl,
        { messages, ...reqBase },
        fetchImpl,
        timeoutMs,
        input.signal,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new LocalDrawLlmError("http_error", `local draw LLM HTTP ${res.status}: ${(res.text ?? "").slice(0, 200)}`);
    }
    return res.data;
  };

  /** 执行一次 look 调用：参数闸 → lookLocalDrawImage；失败一律转成工具错误文本交模型自纠，绝不打断规划。 */
  const execLookCall = async (rawArg: unknown): Promise<string> => {
    let parsed: unknown = rawArg;
    if (typeof rawArg === "string") {
      try {
        parsed = JSON.parse(rawArg);
      } catch {
        parsed = undefined;
      }
    }
    const ref = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { ref?: unknown }).ref : undefined;
    const question = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { question?: unknown }).question : undefined;
    if (typeof ref !== "string" || !ref.trim() || (question !== undefined && typeof question !== "string")) return LOOK_ARGS_INVALID;
    try {
      return await lookLocalDrawImage({
        ref,
        ...(typeof question === "string" && question.trim() ? { question: question.trim().slice(0, 200) } : {}),
        allowedRefs,
        mediaRoot: input.mediaRoot!,
        llmUrl: baseUrl,
        prompts: input.prompts,
        fetchImpl,
        signal: input.signal,
      });
    } catch (err) {
      return err instanceof Error && !(err instanceof LocalDrawLlmError) ? err.message : renderTemplate(LOOK_FAILED, { reason: "fence" });
    }
  };

  let lastError = "";
  let preDrawRounds = 0;
  let drawAttempts = 0;
  while (drawAttempts < MAX_DRAW_ATTEMPTS) {
    // 出图前工具（tags / look）共享轮次预算，用满后 tools 收敛为仅 [draw]
    const preDrawOpen = preDrawRounds < MAX_PRE_DRAW_ROUNDS;
    const tools: ToolSpec[] = [drawTool];
    if (preDrawOpen) {
      if (lookTool) tools.push(lookTool);
      if (tagsTool) tools.push(tagsTool);
    }
    const data = await callOnce(messages, tools);

    const preDraw = preDrawOpen ? extractPreDrawToolCalls(data) : null;
    if (preDraw) {
      const roundIndex = preDrawRounds;
      preDrawRounds += 1;
      const normalizedCalls: AssistantToolCall[] = [];
      const toolResults: ChatMsg[] = [];
      for (let i = 0; i < preDraw.calls.length; i++) {
        const call = preDraw.calls[i]!;
        const name = typeof call.function?.name === "string" ? call.function.name : "tool";
        const id = typeof call.id === "string" && call.id.trim() ? call.id : `call_${name}_${roundIndex}_${i}`;
        const rawArg = call.function?.arguments;
        const argStr = typeof rawArg === "string" ? rawArg : JSON.stringify(rawArg ?? {});
        normalizedCalls.push({ id, type: "function", function: { name, arguments: argStr } });
        let resultText: string;
        if (name === "look" && lookTool) {
          resultText = await execLookCall(rawArg);
        } else if (name === "tags" && tagsTool && input.tagsCsv) {
          if (typeof rawArg === "string") {
            try {
              const parsed: unknown = JSON.parse(rawArg);
              resultText = lookupDanbooruTags(input.tagsCsv, parsed, input.prompts.messages);
            } catch {
              resultText = "tool arguments is not valid JSON";
            }
          } else {
            resultText = lookupDanbooruTags(input.tagsCsv, rawArg, input.prompts.messages);
          }
        } else {
          resultText = `unknown tool: ${name}`;
        }
        toolResults.push({ role: "tool", tool_call_id: id, content: resultText });
      }
      messages = [
        ...messages,
        { role: "assistant", content: preDraw.content, tool_calls: normalizedCalls },
        ...toolResults,
      ];
      continue;
    }

    drawAttempts += 1;
    const extracted = extractToolArgs(data);
    if (!extracted.ok) {
      lastError = extracted.error;
    } else {
      try {
        assertPureEnglishTags(extracted.args, input.prompts.messages);
        const normalizedArgs = extracted.args;
        const resolved = resolveDrawRequest(normalizedArgs, {
          messages: input.prompts.messages,
          drawBackend: input.drawBackend,
          drawBackends: input.drawBackends,
          animaOnly: true,
          allowRef: false,
        });
        if (isTagOnlyDrawBackend(resolved.backend.id)) assertPureDanbooruTags(normalizedArgs, resolved.backend.id);
        const normalizedJson = JSON.stringify(normalizedArgs);
        return {
          args: normalizedArgs,
          resolved,
          argsJson: normalizedJson,
          generation: snap.generation,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (drawAttempts < MAX_DRAW_ATTEMPTS) {
          messages = [
            ...messages,
            { role: "assistant", content: extracted.raw },
            { role: "user", content: renderTemplate(input.prompts.drawLlmRetry, { error: lastError }) },
          ];
          continue;
        }
      }
    }
    if (drawAttempts < MAX_DRAW_ATTEMPTS) {
      messages = [
        ...messages,
        { role: "user", content: renderTemplate(input.prompts.drawLlmRetry, { error: lastError }) },
      ];
    }
  }

  throw new LocalDrawLlmError("invalid_args", lastError || "invalid draw arguments");
}

/** /draw-direct 直通画图允许本地 LLM 挑选的全部参数键；prompt / characters 等一律机械丢弃。 */
export const DRAW_DIRECT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "character",
  "clothes",
  "shoes",
  "style",
  "ratio",
  "model",
  "fast",
  "hd",
]);

/** 只保留白名单键；LLM 擅自塞入的 prompt / characters / layout 等一律静默丢弃（prompt 由宿主机械注入 pos）。 */
export function pickDrawDirectArgs(raw: Record<string, unknown>): DrawArgs {
  const args: Record<string, unknown> = {};
  for (const key of DRAW_DIRECT_ALLOWED_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== "") Object.assign(args, { [key]: raw[key] });
  }
  return args as DrawArgs;
}

export const DRAW_DIRECT_MAX_PROMPT_LENGTH = 4000;

export interface PlanLocalDrawDirectInput {
  /** pos: / neg: 之外的前置参数说明（中文）；为空时跳过本地 LLM。pos / neg 原文绝不进入本函数。 */
  header: string;
  llmUrl: string;
  prompts: Pick<PromptSet, "drawDirectLlm" | "drawLlmRetry" | "drawDirectToolSchema" | "messages">;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LocalDrawDirectPlanResult {
  /** 宿主机械拼装后的最终参数：prompt = pos 原文 + LLM 挑选的白名单键。 */
  readonly args: DrawArgs;
  readonly resolved: ResolvedDrawRequest;
  /** LLM 实际返回的白名单参数（不含 prompt），供测试与日志核对。 */
  readonly picked: Record<string, unknown>;
  /** 是否调用了本地 LLM（header 为空时为 false，零延迟）。 */
  readonly usedLlm: boolean;
}

/** /draw-direct：主人直给 pos / neg，本地 LLM 只按 header 挑参数（无状态、不写 store、不碰 /draw 历史）；neg 根本不进本函数。 */
export async function planLocalDrawDirect(
  input: PlanLocalDrawDirectInput,
  ctx: { pos: string },
): Promise<LocalDrawDirectPlanResult> {
  const header = input.header.trim();
  const finish = (picked: Record<string, unknown>): LocalDrawDirectPlanResult => {
    const args: DrawArgs = { ...picked, prompt: ctx.pos };
    const resolved = resolveDrawRequest(args, {
      messages: input.prompts.messages,
      drawBackend: input.drawBackend,
      drawBackends: input.drawBackends,
      animaOnly: true,
      allowRef: false,
      maxPromptLength: DRAW_DIRECT_MAX_PROMPT_LENGTH,
    });
    return { args, resolved, picked, usedLlm: false };
  };

  if (!header) return finish({});

  const baseUrl = localDrawLlmUrl(input.llmUrl);
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const systemPrompt = renderTemplate(
    input.prompts.drawDirectLlm,
    buildAnimaCatalogVars(input.drawBackends, header, undefined, input.drawBackend?.(), input.prompts.messages),
  );
  let messages: ChatMsg[] = [{ role: "system", content: systemPrompt }, { role: "user", content: header }];

  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await requestCompletion(
      baseUrl,
      { messages, tools: [{ name: "draw", schema: input.prompts.drawDirectToolSchema }], temperature: 0.4, maxTokens: 3072, enableThinking: true },
      fetchImpl,
      timeoutMs,
      input.signal,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new LocalDrawLlmError("http_error", `local draw LLM HTTP ${res.status}: ${(res.text ?? "").slice(0, 200)}`);
    }
    const extracted = extractToolArgs(res.data);
    if (!extracted.ok) {
      lastError = extracted.error;
    } else {
      try {
        const picked = pickDrawDirectArgs(extracted.args as Record<string, unknown>);
        const result = finish(picked);
        return { ...result, usedLlm: true };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt === 0) {
        messages = [
          ...messages,
          { role: "assistant", content: extracted.raw },
          { role: "user", content: renderTemplate(input.prompts.drawLlmRetry, { error: lastError }) },
        ];
        continue;
      }
      break;
    }
    if (attempt === 0) {
      messages = [...messages, { role: "user", content: renderTemplate(input.prompts.drawLlmRetry, { error: lastError }) }];
    }
  }

  throw new LocalDrawLlmError("invalid_args", lastError || "invalid draw-direct arguments");
}

const VALID_CHAT_DRAW_RATIOS: ReadonlySet<DrawRatio> = new Set([
  "1:1",
  "3:4",
  "4:3",
  "2:3",
  "3:2",
  "9:16",
  "16:9",
  "9:19.5",
]);

export interface PlanLocalChatDrawInput {
  prompt: string;
  scene: "group" | "private";
  persona?: string;
  aspectRatio?: string;
  llmUrl: string;
  prompts: Pick<
    PromptSet,
    "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "drawLlmTagsToolSchema" | "drawLlmLookToolSchema" | "drawModelGuides" | "messages"
  >;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  tagsCsv?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LocalChatDrawPlanResult {
  readonly built: DrawBuiltGraph;
  readonly prompt: string;
  readonly description?: string;
  readonly character?: string;
  readonly ratio: DrawRatio;
}

/**
 * 聊图极速模式规划器：直接复用成熟的 `/draw` 规划链路（`planLocalDraw` + `agents/local-draw/system.md` +
 * `enableThinking: true` + `tags` 查表与错误自纠），仅在最终构图阶段锁定 `anima3.8b` 单阶段无放大 `chat` 工作流，
 * 不另起炉灶维护第二套提示词与工具 Schema，也不污染 `/draw` 自身的多轮会话历史。
 */
export async function planLocalChatDraw(input: PlanLocalChatDrawInput): Promise<LocalChatDrawPlanResult> {
  const personaRole = resolvePersonaDrawRole(input.persona);
  const { messages } = input.prompts;
  const t = (key: string, vars: Record<string, string>): string => renderPromptMessage(messages, key, vars);
  const lines: string[] = [t(input.scene === "private" ? "draw_chat_scene_private" : "draw_chat_scene_group", {})];
  if (personaRole.characterKey) {
    lines.push(
      `${t("draw_chat_persona", { persona: personaRole.persona, key: personaRole.characterKey })}${personaRole.label ? t("draw_chat_persona_label", { label: personaRole.label }) : ""}`,
    );
  }
  const explicitRatio = typeof input.aspectRatio === "string" ? input.aspectRatio.trim() : "";
  if (explicitRatio && VALID_CHAT_DRAW_RATIOS.has(explicitRatio as DrawRatio)) {
    lines.push(t("draw_chat_ratio", { ratio: explicitRatio }));
  }
  lines.push(t("draw_chat_scene_prompt", { prompt: input.prompt.trim() }));

  const planned = await planLocalDraw({
    chatKey: `chat-draw:${input.scene}`,
    userText: lines.join("\n"),
    llmUrl: input.llmUrl,
    store: new LocalDrawSessionStore(),
    prompts: input.prompts,
    drawBackend: () => "anima3.8b",
    // 聊图极速模式走 low 思考且不挂 tags 查表，压低单跳耗时同时保留 /draw 完整规范与纠错能力
    reasoningEffort: "low",
    ...(input.drawBackends ? { drawBackends: input.drawBackends } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  const backend = getDrawBackend("anima3.8b", input.drawBackends);
  if (!backend) {
    throw new LocalDrawLlmError("invalid_args", "anima3.8b backend not found");
  }

  const argRatio = typeof planned.args.ratio === "string" ? planned.args.ratio.trim() : "";
  const ratio: DrawRatio = VALID_CHAT_DRAW_RATIOS.has(explicitRatio as DrawRatio)
    ? (explicitRatio as DrawRatio)
    : (VALID_CHAT_DRAW_RATIOS.has(argRatio as DrawRatio) ? (argRatio as DrawRatio) : "3:4");
  const [width, height] = backend.ratioSizes[ratio];

  const assembled = assembleDrawPrompt("anima3.8b", planned.resolved.positive, planned.resolved.description);
  const built = backend.buildGraph({
    mode: "chat",
    fast: true,
    prompt: assembled,
    width,
    height,
    hd: false,
    ...(planned.resolved.role ? { role: planned.resolved.role } : {}),
    ...(typeof planned.args.pos === "string" && planned.args.pos.trim() ? { pos: planned.args.pos.trim() } : {}),
    ...(typeof planned.args.neg === "string" && planned.args.neg.trim() ? { neg: planned.args.neg.trim() } : {}),
    ...(typeof planned.args.seed === "number" ? { seed: planned.args.seed } : {}),
  });

  const rawPrompt = planned.resolved.positive;
  const rawDesc = planned.resolved.description;
  const character = typeof planned.args.character === "string" && planned.args.character.trim() && planned.resolved.role
    ? planned.args.character.trim()
    : undefined;

  return {
    built,
    prompt: rawPrompt,
    ...(rawDesc ? { description: rawDesc } : {}),
    ...(character ? { character } : {}),
    ratio,
  };
}
