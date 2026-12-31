/**
 * 所有 prompt 都在磁盘上的文件里，代码里一个字都不内嵌。
 *
 * 文案分两个目录（工具包在 src/tools/ 下，不在这里）：
 *  - prompt/：主鱼的单文件人格档案（prompt/personas/<名>.md）、共享文案与压缩/抽取提示词；
 *  - agents/<name>/：独立子 Agent 的 system.md / retry.md / tool.json / tools.json（local-draw、
 *    browser、news、worker、group-router 及各异步子代理）；
 *  - agents/draw-model-guides.md：底模专属使用指南。
 */
import { existsSync, readdirSync, statSync, type Stats } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { AGENTS_ROOT } from "../paths.ts";

import {
  PROMPT_FRAME_FILES, PROMPT_GUIDE_FILES, PROMPT_MESSAGE_FILES,
  loadAssetDir, loadMessageDir, readLabeled,
} from "./messages.ts";

export {
  PROMPT_FRAME_FILES, PROMPT_GUIDE_FILES, PROMPT_MESSAGE_FILES,
  loadDefaultMessages, loadMessageDir, loadPromptText, parseMessageTable, readLabeled,
  renderPromptMessage, renderTemplate, requireMessage,
} from "./messages.ts";

/** 独立 Agent 的全部文件（相对 agentsRoot）：审查与加载均认此清单。 */
const AGENT_FILES = [
  "draw-model-guides.md",
  "speaker/system.md",
  "group-router/system.md",
  "group-router/style-guard.md",
  "worker/system.md",
  "worker/tools.json",
  "worker/research-tools.json",
  "worker/meme-ingest-tools.json",
  "worker/meme-guide.md",
  "local-draw/system.md",
  "local-draw/retry.md",
  "local-draw/tool.json",
  "local-draw/tags-tool.json",
  "local-draw/look-tool.json",
  "local-draw/direct-system.md",
  "local-draw/direct-tool.json",
  "browser/system.md",
  "browser/tools.json",
  "news/system.md",
  "news/tools.json",
  "draw/system.md",
  "draw/tools.json",
  "eh/system.md",
  "eh/tools.json",
  "download/system.md",
  "download/tools.json",
];

/** 单文件人格书：frontmatter 属性 + 正文。frontmatter 只认单行 `key: value`（目前用 opener / catchphrases）。 */
export interface PersonaBook {
  /** 剥离 frontmatter 后的正文，供 persona section 注入；frontmatter 绝不进模型。 */
  body: string;
  /** frontmatter 的 opener：宿主切换到该人格后机械补发的开场白，不进模型。 */
  opener?: string;
  /** frontmatter 声明的黏性口癖 / 尾音装饰词：绝不进模型，仅供宿主口癖负向监测与离线评测消费。 */
  catchphrases?: readonly string[];
  /** 纯宿主侧节奏覆写：极短起手预期占比（0..1）；未声明回落 fish.config.json，绝不进模型。 */
  readonly shortOpener?: number;
  /** 纯宿主侧节奏覆写：短句预期占比（0..1）；未声明回落 fish.config.json，绝不进模型。 */
  readonly conciseReply?: number;
  /** 纯宿主侧节奏覆写：单分句短泡目标下限（0..1）；未声明回落 conciseReply 或 fish.config.json，绝不进模型。 */
  readonly shortClauseTarget?: number;
  /** 纯宿主侧节奏覆写：口癖 EMA 浓度上限（0..1）；未声明回落 fish.config.json，绝不进模型。 */
  readonly catchphraseMaxRate?: number;
  /** 纯宿主侧节奏覆写：口癖连发上限（0..10 整数）；未声明回落 fish.config.json，绝不进模型。 */
  readonly catchphraseMaxStreak?: number;
}

/** 人格 frontmatter 声明的宿主侧节奏覆写（纯宿主侧消费，绝不进模型）。 */
export interface PersonaPacingOverrides {
  readonly shortOpener?: number;
  readonly conciseReply?: number;
  readonly shortClauseTarget?: number;
  readonly catchphraseMaxRate?: number;
  readonly catchphraseMaxStreak?: number;
}

export interface PromptSet {
  root: string;
  /** 默认人格整本书（正文已放 persona）；仅供按名查默认人格的 frontmatter 属性（如 catchphrases），可选以保持兼容。 */
  defaultPersonaBook?: PersonaBook;
  /** 极简运行时协议（场域、输入信任边界、沉默边界与安全红线）；常驻 section，tag false。 */
  runtime: string;
  /** 默认人格档案（prompt/personas/默认.md 正文）。 */
  persona: string;
  /** 尺度规则：群聊两份互斥（按 uncensoredModels 判定）；私聊两份互斥（主人私聊 private / 好友白名单私聊 private-friend）。 */
  conduct: { groupStandard: string; groupUncensored: string; privateMaster: string; privateFriend: string };
  /** 表达禁忌（去模板腔与 AI 味）：仅群聊会话注入 anti_cliche section。 */
  antiCliche: string;
  /** 弱模型静态拐杖（prompt/style-guard.md）：仅群聊且主模型命中 styleGuardModels 时注入 style_guard section。 */
  styleGuard: string;
  /** 记忆抽取提示词（换页后台异步抽取用），含 {{transcript}} / {{known}} / {{subjects}} / {{today}}。 */
  memoryExtract: string;
  /** 记忆去重与矛盾更新裁判提示词（压缩链路用），含 {{pairs}}。 */
  memoryReconcile: string;
  /** 记忆公共化脱敏提示词（批准闸公共轨道用），含 {{patch}}。 */
  memoryPublicize: string;
  /** 热梗百科夜间自动提炼与闭环核验提示词，含 {{source_kind}} / {{payload}} / {{today}}。 */
  slangExtract: string;
  /** 开源梗百科（CHIME 等）批量结构化补全提示词，含 {{payload}} / {{today}}。 */
  slangWikiEnrich: string;
  /** 群档案模板，建会话时渲染一次。 */
  groupProfile: string;
  /** 群聊无状态薄 Router 提示词（agents/group-router/system.md）。 */
  groupRouter: string;
  /** Router `directive` 协议（agents/group-router/style-guard.md）：仅命中 styleGuardModels 的群动态拼到 Router systemPrompt 末尾。 */
  groupRouterStyleGuard: string;
  /** 运维书：管理工具（模型切换 / 重启）的使用约束，仅主人私聊注入。 */
  ops: string;
  /** 手工维护的人物档，常驻 section。 */
  people: string;
  /** 表情包一级情绪词表（prompt/meme-tags.md 里一行一个词），打标与检索都只认这些。 */
  memeTags: string[];
  /** 前置单跳表情包反应预判器用户消息模板（prompt/meme-suggest.md）。 */
  memeSuggest?: string;
  /** 本地轻量画图模型专用系统提示词（/draw 机械命令）。 */
  drawLlm: string;
  /** 本地轻量画图模型参数校验失败自纠提示词（含 {{error}}）。 */
  drawLlmRetry: string;
  drawLlmToolSchema: Record<string, unknown>;
  drawLlmTagsToolSchema: Record<string, unknown>;
  drawDirectLlm: string;
  drawDirectToolSchema: Record<string, unknown>;
  drawModelGuides: Readonly<Record<string, string>>;
  drawLlmLookToolSchema: Record<string, unknown>;
  browserAgent: string;
  browserToolsSchema: Record<string, unknown>;
  messages: Record<string, string>;
  readonly guides?: Readonly<Record<string, string>>;
  readonly frames?: Readonly<Record<string, string>>;
  /** 非默认单文件人格书：key 是人格名（prompt/personas/<名>.md 去掉 .md，不含「默认」）。 */
  personas: Record<string, PersonaBook>;
}

const DEFAULT_PERSONA_NAME = "默认";

/**
 * 加载全部模型可见文案：主鱼从 `root`（prompt/），独立子 Agent 从 `agentsRoot`（agents/）。
 */
export function loadPrompts(root: string, agentsRoot: string = AGENTS_ROOT): PromptSet {
  const { defaultBook, personas } = loadAllPersonas(join(root, "personas"));
  return {
    root,
    defaultPersonaBook: defaultBook,
    runtime: readAgent(join(agentsRoot, "speaker", "system.md")),
    persona: defaultBook.body,
    conduct: {
      groupStandard: read(join(root, "conduct", "group-standard.md")),
      groupUncensored: read(join(root, "conduct", "group-uncensored.md")),
      privateMaster: read(join(root, "conduct", "private.md")),
      privateFriend: read(join(root, "conduct", "private-friend.md")),
    },
    antiCliche: read(join(root, "anti-cliche.md")),
    styleGuard: read(join(root, "style-guard.md")),
    memoryExtract: read(join(root, "memory-extract.md")),
    memoryReconcile: read(join(root, "memory-reconcile.md")),
    memoryPublicize: read(join(root, "memory-publicize.md")),
    slangExtract: read(join(root, "slang-extract.md")),
    slangWikiEnrich: read(join(root, "slang-wiki-enrich.md")),
    groupProfile: read(join(root, "group-profile.md")),
    groupRouter: readAgent(join(agentsRoot, "group-router", "system.md")),
    groupRouterStyleGuard: readAgent(join(agentsRoot, "group-router", "style-guard.md")),
    ops: read(join(root, "ops.md")),
    people: read(join(root, "people.md")),
    memeTags: loadWordList(join(root, "meme-tags.md")),
    ...(existsSync(join(root, "meme-suggest.md")) ? { memeSuggest: read(join(root, "meme-suggest.md")) } : {}),
    drawLlm: readAgent(join(agentsRoot, "local-draw", "system.md")),
    drawLlmRetry: readAgent(join(agentsRoot, "local-draw", "retry.md")),
    drawLlmToolSchema: parseJsonObject(readAgent(join(agentsRoot, "local-draw", "tool.json")), join(agentsRoot, "local-draw", "tool.json")),
    drawLlmTagsToolSchema: parseJsonObject(readAgent(join(agentsRoot, "local-draw", "tags-tool.json")), join(agentsRoot, "local-draw", "tags-tool.json")),
    drawDirectLlm: readAgent(join(agentsRoot, "local-draw", "direct-system.md")),
    drawDirectToolSchema: parseJsonObject(readAgent(join(agentsRoot, "local-draw", "direct-tool.json")), join(agentsRoot, "local-draw", "direct-tool.json")),
    drawLlmLookToolSchema: parseJsonObject(readAgent(join(agentsRoot, "local-draw", "look-tool.json")), join(agentsRoot, "local-draw", "look-tool.json")),
    drawModelGuides: parseDrawModelGuides(readAgent(join(agentsRoot, "draw-model-guides.md")), join(agentsRoot, "draw-model-guides.md")),
    browserAgent: readAgent(join(agentsRoot, "browser", "system.md")),
    browserToolsSchema: parseJsonObject(readAgent(join(agentsRoot, "browser", "tools.json")), join(agentsRoot, "browser", "tools.json")),
    messages: loadMessageDir(join(root, "messages")),
    guides: loadAssetDir(root, "guides", PROMPT_GUIDE_FILES),
    frames: loadAssetDir(root, "frames", PROMPT_FRAME_FILES),
    personas,
  };
}

export interface AgentToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface AgentBundle {
  readonly systemPrompt: string;
  readonly tools: readonly AgentToolSpec[];
}

export function loadAgentBundle(agentsRoot: string, name: string): AgentBundle {
  const dir = join(agentsRoot, name);
  const systemPrompt = readAgent(join(dir, "system.md"));
  const toolsPath = join(dir, "tools.json");
  const toolPath = join(dir, "tool.json");
  const hasTools = existsSync(toolsPath);
  const hasTool = existsSync(toolPath);
  if (hasTools && hasTool) throw new Error(`子 Agent ${name} 的 tools.json 与 tool.json 只能二选一：${dir}`);
  if (!hasTools && !hasTool) throw new Error(`子 Agent ${name} 缺少工具 Schema 文件：${dir}/tools.json 或 ${dir}/tool.json`);
  if (hasTools) {
    return { systemPrompt, tools: parseAgentTools(readAgent(toolsPath), toolsPath) };
  }
  return { systemPrompt, tools: [parseAgentTool(parseAgentJson(readAgent(toolPath), toolPath), toolPath, name)] };
}

export function loadAgentToolSpecs(agentsRoot: string, relPath: string): readonly AgentToolSpec[] {
  const path = join(agentsRoot, relPath);
  return parseAgentTools(readAgent(path), path);
}

function parseAgentTools(text: string, path: string): AgentToolSpec[] {
  const parsed = parseAgentJson(text, path);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools)
      ? (parsed as { tools: unknown[] }).tools
      : undefined;
  if (list === undefined) throw new Error(`${path} 必须是工具 Schema 数组或 { "tools": [...] }`);
  return list.map((tool, index) => parseAgentTool(tool, `${path}#${index}`));
}

function parseAgentJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseAgentTool(raw: unknown, label: string, defaultName?: string): AgentToolSpec {
  const tool = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  if (!tool) throw new Error(`${label} 必须是工具 Schema 对象`);
  const name = typeof tool.name === "string" && tool.name.length > 0 ? tool.name : defaultName;
  if (name === undefined) throw new Error(`${label} 的 name 必须是非空字符串`);
  if (typeof tool.description !== "string" || tool.description.length === 0) {
    throw new Error(`${label}（${name}）的 description 必须是非空字符串`);
  }
  const parameters = tool.parameters;
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || (parameters as { type?: unknown }).type !== "object") {
    throw new Error(`${label}（${name}）的 parameters 必须是 JSON Schema 对象（type: "object"）`);
  }
  return { name, description: tool.description, parameters: parameters as Record<string, unknown> };
}

function loadWordList(path: string): string[] {
  if (!existsSync(path)) return [];
  return read(path)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function statEntry(fullPath: string): Stats | undefined {
  try {
    return statSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * 单文件人格加载：`prompt/personas/<名>.md`（禁止子目录残留与 .json 文件）。
 * - `默认.md` 必须存在且加载进 `persona`，不放入 `personas` 字典；
 * - 每个 `.md` 文件剥离 frontmatter 后正文非空，文件名不得含 `#`。
 */
function loadAllPersonas(dir: string): { defaultBook: PersonaBook; personas: Record<string, PersonaBook> } {
  if (!existsSync(dir)) {
    throw new Error(`缺少 prompt 文件：${join(dir, `${DEFAULT_PERSONA_NAME}.md`)}`);
  }
  const personas: Record<string, PersonaBook> = {};
  let defaultBook: PersonaBook | undefined;

  for (const file of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    const fullPath = join(dir, file);
    const entry = statEntry(fullPath);
    if (entry === undefined) continue;
    if (entry.isDirectory()) {
      throw new Error(`personas/ 仅允许单文件 <名>.md，不允许子目录「${file}」`);
    }
    if (!entry.isFile()) continue;
    if (file.endsWith(".json")) {
      throw new Error(`personas/ 仅允许单文件 <名>.md，不允许文件「${file}」`);
    }
    if (!file.endsWith(".md")) continue;

    const name = file.slice(0, -3);
    if (!name || name.includes("#")) throw new Error(`人格名非法（空或含 #）：personas/${file}`);
    const book = parsePersonaBook(read(fullPath));
    if (!book.body) throw new Error(`人格书剥掉 frontmatter 后没有正文：personas/${file}`);
    if (name === DEFAULT_PERSONA_NAME) {
      defaultBook = book;
    } else {
      personas[name] = book;
    }
  }

  if (!defaultBook) {
    throw new Error(`缺少 prompt 文件：${join(dir, `${DEFAULT_PERSONA_NAME}.md`)}`);
  }
  return { defaultBook, personas };
}

/** 人格书解析：frontmatter 只认单行 `key: value`，剥离后的正文单独放 body。 */
export function parsePersonaBook(text: string): PersonaBook {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { body: text.trim() };
  const meta: Record<string, string> = {};
  for (const raw of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw.trim());
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const catchphrases = parseCatchphrases(meta.catchphrases);
  const shortOpener = parsePacingNumber(meta.shortOpener, "shortOpener", 1, false);
  const conciseReply = parsePacingNumber(meta.conciseReply, "conciseReply", 1, false);
  const shortClauseTarget = parsePacingNumber(meta.shortClauseTarget, "shortClauseTarget", 1, false);
  const catchphraseMaxRate = parsePacingNumber(meta.catchphraseMaxRate, "catchphraseMaxRate", 1, false);
  const catchphraseMaxStreak = parsePacingNumber(meta.catchphraseMaxStreak, "catchphraseMaxStreak", 10, true);
  return {
    body: match[2].trim(),
    ...(meta.opener ? { opener: meta.opener } : {}),
    ...(catchphrases.length > 0 ? { catchphrases } : {}),
    ...(shortOpener !== undefined ? { shortOpener } : {}),
    ...(conciseReply !== undefined ? { conciseReply } : {}),
    ...(shortClauseTarget !== undefined ? { shortClauseTarget } : {}),
    ...(catchphraseMaxRate !== undefined ? { catchphraseMaxRate } : {}),
    ...(catchphraseMaxStreak !== undefined ? { catchphraseMaxStreak } : {}),
  };
}

/**
 * frontmatter 节奏数值键：缺省或空串省略字段；非法（拼写错 / 非数 / 越界）直接抛错，
 * 绝不静默回落（纯宿主侧消费，绝不进模型）。
 */
function parsePacingNumber(raw: string | undefined, key: string, max: number, integer: boolean): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < 0 || value > max) {
    throw new Error(`人格书 frontmatter ${key} 非法：「${raw}」（要求${integer ? "整数" : "有限数"}且 0 <= v <= ${max}）`);
  }
  return value;
}

/** frontmatter `catchphrases:` 单行：按逗号 / 顿号 / 斜杠切分、trim、去空、去重保序。 */
export function parseCatchphrases(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const token of raw.split(/[,，、/]+/).map((t) => t.trim())) {
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

/** 按人格名取 frontmatter 声明的口癖表（`默认` 取默认人格）；未声明返回空数组。 */
export function personaCatchphrasesOf(prompts: PromptSet, personaName: string): readonly string[] {
  const book = personaName === DEFAULT_PERSONA_NAME ? prompts.defaultPersonaBook : prompts.personas[personaName];
  return book?.catchphrases ?? [];
}

/** 按人格名取 frontmatter 声明的宿主侧节奏覆写（`默认` 取默认人格）；未声明返回空对象。 */
export function personaPacingOf(prompts: PromptSet, personaName: string): PersonaPacingOverrides {
  const book = personaName === DEFAULT_PERSONA_NAME ? prompts.defaultPersonaBook : prompts.personas[personaName];
  if (!book) return {};
  return {
    ...(book.shortOpener !== undefined ? { shortOpener: book.shortOpener } : {}),
    ...(book.conciseReply !== undefined ? { conciseReply: book.conciseReply } : {}),
    ...(book.shortClauseTarget !== undefined ? { shortClauseTarget: book.shortClauseTarget } : {}),
    ...(book.catchphraseMaxRate !== undefined ? { catchphraseMaxRate: book.catchphraseMaxRate } : {}),
    ...(book.catchphraseMaxStreak !== undefined ? { catchphraseMaxStreak: book.catchphraseMaxStreak } : {}),
  };
}

function read(path: string): string {
  return readLabeled(path, "prompt");
}

function readAgent(path: string): string {
  return readLabeled(path, "agent");
}

function parseJsonObject(text: string, path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} 必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

export function parseDrawModelGuides(text: string, path = "draw-model-guides.md"): Record<string, string> {
  const guides = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  let current: string | undefined;
  let currentLine = 0;
  let body: string[] = [];
  const flush = (endLine: number): void => {
    if (current === undefined) return;
    const content = body.join("\n").trim();
    if (!content) throw new Error(`${path}:${currentLine} 底模「${current}」的指南正文为空（第 ${currentLine}–${endLine} 行）`);
    guides.set(current, content);
  };
  for (const [index, line] of lines.entries()) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (!heading) {
      if (current !== undefined) body.push(line);
      continue;
    }
    flush(index);
    const key = heading[1]!.trim();
    if (guides.has(key)) throw new Error(`${path}:${index + 1} 重复的底模指南：${key}`);
    current = key;
    currentLine = index + 1;
    body = [];
  }
  flush(lines.length);
  return Object.fromEntries(guides);
}

/** 审查用：列出 prompt/ 下所有文件、大小与 sha256。 */
export function auditPrompts(root: string): { file: string; bytes: number; sha256: string }[] {
  const files = [
    "anti-cliche.md",
    "style-guard.md",
    "conduct/group-standard.md",
    "conduct/group-uncensored.md",
    "conduct/private.md",
    "conduct/private-friend.md",
    "ops.md",
    "memory-extract.md",
    "memory-reconcile.md",
    "memory-publicize.md",
    "slang-extract.md",
    "slang-wiki-enrich.md",
    "group-profile.md",
    "people.md",
    "meme-tags.md",
    "meme-retag.md",
    ...(existsSync(join(root, "meme-suggest.md")) ? ["meme-suggest.md"] : []),
    ...PROMPT_MESSAGE_FILES.map((file) => join("messages", file)),
    ...PROMPT_GUIDE_FILES.map((file) => join("guides", file)),
    ...PROMPT_FRAME_FILES.map((file) => join("frames", file)),
  ];
  const personasDir = join(root, "personas");
  files.push(join("personas", `${DEFAULT_PERSONA_NAME}.md`));
  if (existsSync(personasDir)) {
    const mdFiles = readdirSync(personasDir)
      .filter((name) => name.endsWith(".md") && name !== `${DEFAULT_PERSONA_NAME}.md` && statEntry(join(personasDir, name))?.isFile() === true)
      .sort((a, b) => a.localeCompare(b));
    for (const file of mdFiles) files.push(join("personas", file));
  }
  return auditFiles(root, files, "prompt");
}

/** 审查用：列出 agents/ 下独立子 Agent 的全部文件、大小与 sha256。 */
export function auditAgents(agentsRoot: string = AGENTS_ROOT): { file: string; bytes: number; sha256: string }[] {
  return auditFiles(agentsRoot, AGENT_FILES, "agent");
}

function auditFiles(root: string, files: string[], label: "prompt" | "agent"): { file: string; bytes: number; sha256: string }[] {
  return files.map((file) => {
    const path = join(root, file);
    const content = readLabeled(path, label);
    return {
      file: relative(root, path),
      bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex").slice(0, 12),
    };
  });
}
