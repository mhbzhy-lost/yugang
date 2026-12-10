/** 本地轻量画图 LLM 客户端（/draw 机械命令用）：loopback 校验、分会话增量上下文与 Anima 参数规划。 */
import { renderTemplate, type PromptSet } from "../../prompt/index.ts";
import { listCharacters, normalizeKey, type CharacterEntry } from "../characters.ts";
import { load as loadDanbooruTags, lookupDanbooruTags } from "../tags/danbooru.ts";
import { getDrawBackend } from "./backends/registry.ts";
import type { DrawBackend } from "./backends/types.ts";
import { DRAW_MODEL_ALIASES, DRAW_MODELS, isTagOnlyDrawBackend, renderDrawModelGuideLines } from "./models.ts";
import { resolveDrawRequest, type DrawArgs, type ResolvedDrawRequest } from "./prepare.ts";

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
  /** 可选：该轮出图落盘后的 gen/… 相对路径（云端 drawer 增量改图时作为 ref 白名单来源；/draw 不写）。 */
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
const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff]/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function entryMatchesQuery(entry: CharacterEntry, rawLower: string, normQuery: string): boolean {
  const candidates = [entry.key, entry.name, ...entry.match];
  for (const raw of candidates) {
    const aliasLower = raw.normalize("NFKC").toLowerCase().trim();
    if (!aliasLower) continue;
    if (CJK_CHAR_RE.test(aliasLower)) {
      if (rawLower.includes(aliasLower)) return true;
      continue;
    }
    const aliasNorm = normalizeKey(aliasLower);
    if (aliasNorm.length < 2) continue;
    if (new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(aliasNorm)}(?:$|[^a-z0-9])`).test(normQuery)) {
      return true;
    }
  }
  return false;
}

/**
 * 从现有单一事实源动态构造目录变量；传入 queryText 时按本轮与历史按需召回角色，避免角色表膨胀撑爆本地 8k 上下文。
 * 传入 modelGuides（agents/draw-model-guides.md）时，有专属指南的底模在其条目正下方缩进附上指南正文。
 */
export function buildAnimaCatalogVars(
  drawBackends?: ReadonlyMap<string, DrawBackend>,
  queryText?: string,
  modelGuides?: Readonly<Record<string, string>>,
): {
  models: string;
  characters: string;
  styles: string;
} {
  const modelLines: string[] = [];
  for (const spec of DRAW_MODELS.values()) {
    const backend = getDrawBackend(spec.backendId, drawBackends);
    if (!backend || backend.loraFamily !== "anima") continue;
    const caps: string[] = [];
    caps.push(backend.capabilities.modes.multi ? "支持双人" : "不支持双人");
    if (backend.capabilities.hd) caps.push("支持高清");
    if (backend.capabilities.modes.fast) caps.push("支持快速");
    if (isTagOnlyDrawBackend(spec.backendId)) caps.unshift("纯 Danbooru tag");
    const aliases = DRAW_MODEL_ALIASES[spec.key];
    const aliasPart = aliases?.length ? `别名：${aliases.join(" / ")}；` : "";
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
      styleLines.push(`- ${entry.key} | ${entry.name}${aliases ? ` (${aliases})` : ""}`);
    } else {
      if (!isRecalled(entry.key)) continue;
      if (filterByQuery && charLines.length >= LOCAL_CATALOG_MAX_CHARACTERS) continue;
      charLines.push(`- ${entry.key} | ${entry.name}${aliases ? ` (${aliases})` : ""}`);
    }
  }

  return {
    models: modelLines.join("\n") || "- DeltaMix 3.8B V8（默认）",
    characters:
      charLines.join("\n") ||
      (filterByQuery ? "（本次未点名内置角色，直接用英文外貌 tag 描述人物，不要填 character）" : "（无）"),
    styles: styleLines.join("\n") || "（无）",
  };
}

export interface PlanLocalDrawInput {
  chatKey: string;
  userText: string;
  llmUrl: string;
  prompts: Pick<PromptSet, "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "messages"> &
    Partial<Pick<PromptSet, "drawLlmTagsToolSchema" | "drawModelGuides">>;
  tagsCsv?: string;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  store: LocalDrawSessionStore;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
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

type ChatMsg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: AssistantToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ToolSpec {
  name: "draw" | "tags";
  schema: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const LOCAL_DRAW_MODEL_ALIAS = "local-draw";
const MAX_TAG_ROUNDS = 3;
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

function extractTagsToolCalls(data: unknown): { content: string | null; calls: RawToolCall[] } | null {
  const msg = getChoiceMessage(data);
  if (!msg || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) return null;
  if (msg.tool_calls.some((call) => call?.function?.name === "draw")) return null;
  const tagsCalls = msg.tool_calls.filter((call) => call?.function?.name === "tags");
  if (tagsCalls.length === 0) return null;
  const content = typeof msg.content === "string" ? msg.content : null;
  return { content, calls: tagsCalls };
}

async function requestCompletion(
  baseUrl: string,
  messages: ChatMsg[],
  tools: readonly ToolSpec[],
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

  const wireTools = tools.map((tool) => {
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
    const resp = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: LOCAL_DRAW_MODEL_ALIAS,
        messages,
        tools: wireTools,
        tool_choice: "required",
        temperature: 0.4,
        max_tokens: 3072,
        chat_template_kwargs: { enable_thinking: true },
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

export function assertPureEnglishTags(args: DrawArgs): void {
  if (typeof args.prompt === "string") {
    if (HAN_RE.test(args.prompt)) {
      throw new Error("prompt contains Chinese characters; translate all descriptions into pure English Danbooru tags");
    }
    if (!HAS_ENGLISH_WORD_RE.test(args.prompt)) {
      throw new Error("prompt must contain complete English Danbooru tags (not empty or '...' placeholder); translate the full scene and characters into English");
    }
  }
  if (Array.isArray(args.characters)) {
    for (const part of args.characters) {
      if (part && typeof part.description === "string") {
        if (HAN_RE.test(part.description)) {
          throw new Error("characters[].description contains Chinese characters; translate into pure English Danbooru tags");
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
 * prompt 与 characters[].description 不得混入英文自然语言长句。
 * 只在 planLocalDraw / planCloudDraw 解析出纯 tag 底模后调用；/draw-direct 主人直通词（planLocalDrawDirect）绝不经过这里。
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

export function assertPureDanbooruTags(args: DrawArgs): void {
  const assertTagOnly = (text: string, field: string): void => {
    const offender = findNaturalLanguageSentence(text);
    if (offender !== undefined) {
      throw new Error(
        `This model requires pure comma-separated Danbooru tags only (no natural language sentences or periods); rewrite ${field} using concise Danbooru tags (offending text: "${offender}")`,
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

/** 将中文自然语言描述经本地轻量 LLM 规划为通过预检的 Anima 画图请求（不提前写 store）。 */
export async function planLocalDraw(input: PlanLocalDrawInput): Promise<LocalDrawPlanResult> {
  const baseUrl = localDrawLlmUrl(input.llmUrl);
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = (input.now ?? Date.now)();
  const snap = input.store.snapshot(input.chatKey, now);

  const recallQuery = [input.userText, ...snap.turns.flatMap((t) => [t.user, t.argsJson])].join(" ");
  const systemPrompt = renderTemplate(
    input.prompts.drawLlm,
    buildAnimaCatalogVars(input.drawBackends, recallQuery, input.prompts.drawModelGuides),
  );
  let messages = buildBaseMessages(systemPrompt, snap.turns, input.userText);
  let clearedHistory = false;

  const drawTool: ToolSpec = { name: "draw", schema: input.prompts.drawLlmToolSchema };
  const tagsEnabled = Boolean(
    input.tagsCsv && input.prompts.drawLlmTagsToolSchema && loadDanbooruTags(input.tagsCsv).length > 0,
  );
  const tagsTool: ToolSpec | null = tagsEnabled
    ? { name: "tags", schema: input.prompts.drawLlmTagsToolSchema! }
    : null;

  const callOnce = async (msgs: ChatMsg[], tools: readonly ToolSpec[]): Promise<unknown> => {
    let res = await requestCompletion(baseUrl, msgs, tools, fetchImpl, timeoutMs, input.signal);
    // HTTP 400（常见于 8k 上下文溢出）且携带了历史时：自动清历史重试 1 次
    if (res.status === 400 && snap.turns.length > 0 && !clearedHistory && msgs.length > 2) {
      clearedHistory = true;
      messages = buildBaseMessages(systemPrompt, [], input.userText);
      res = await requestCompletion(baseUrl, messages, tools, fetchImpl, timeoutMs, input.signal);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new LocalDrawLlmError("http_error", `local draw LLM HTTP ${res.status}: ${(res.text ?? "").slice(0, 200)}`);
    }
    return res.data;
  };

  let lastError = "";
  let tagRounds = 0;
  let drawAttempts = 0;
  while (drawAttempts < MAX_DRAW_ATTEMPTS) {
    const tools = tagsTool && tagRounds < MAX_TAG_ROUNDS ? [drawTool, tagsTool] : [drawTool];
    const data = await callOnce(messages, tools);

    const tagsTurn = tagsTool && tagRounds < MAX_TAG_ROUNDS ? extractTagsToolCalls(data) : null;
    if (tagsTurn) {
      const normalizedCalls: AssistantToolCall[] = [];
      const toolResults: ChatMsg[] = [];
      for (let i = 0; i < tagsTurn.calls.length; i++) {
        const call = tagsTurn.calls[i]!;
        const id = typeof call.id === "string" && call.id.trim() ? call.id : `call_tags_${tagRounds}_${i}`;
        const rawArg = call.function?.arguments;
        const argStr = typeof rawArg === "string" ? rawArg : JSON.stringify(rawArg ?? {});
        normalizedCalls.push({
          id,
          type: "function",
          function: { name: "tags", arguments: argStr },
        });
        let resultText: string;
        if (typeof rawArg === "string") {
          try {
            const parsed: unknown = JSON.parse(rawArg);
            resultText = lookupDanbooruTags(input.tagsCsv!, parsed, input.prompts.messages);
          } catch {
            resultText = "tool arguments is not valid JSON";
          }
        } else {
          resultText = lookupDanbooruTags(input.tagsCsv!, rawArg, input.prompts.messages);
        }
        toolResults.push({ role: "tool", tool_call_id: id, content: resultText });
      }
      messages = [
        ...messages,
        { role: "assistant", content: tagsTurn.content, tool_calls: normalizedCalls },
        ...toolResults,
      ];
      tagRounds += 1;
      continue;
    }

    drawAttempts += 1;
    const extracted = extractToolArgs(data);
    if (!extracted.ok) {
      lastError = extracted.error;
    } else {
      try {
        assertPureEnglishTags(extracted.args);
        const normalizedArgs = extracted.args;
        const resolved = resolveDrawRequest(normalizedArgs, {
          messages: input.prompts.messages,
          drawBackend: input.drawBackend,
          drawBackends: input.drawBackends,
          animaOnly: true,
          allowRef: false,
        });
        if (isTagOnlyDrawBackend(resolved.backend.id)) assertPureDanbooruTags(normalizedArgs);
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
  const systemPrompt = renderTemplate(input.prompts.drawDirectLlm, buildAnimaCatalogVars(input.drawBackends, header));
  let messages: ChatMsg[] = [{ role: "system", content: systemPrompt }, { role: "user", content: header }];

  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await requestCompletion(
      baseUrl,
      messages,
      [{ name: "draw", schema: input.prompts.drawDirectToolSchema }],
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
