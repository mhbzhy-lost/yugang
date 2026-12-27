/**
 * 所有 prompt 都在磁盘上的文件里，代码里一个字都不内嵌。
 *
 * 文案分两个目录（工具包在 src/tools/ 下，不在这里）：
 *  - prompt/：主鱼的人格书、共享文案与压缩/抽取提示词，纯 Markdown，不混 .json；
 *  - agents/<name>/：独立子 Agent 的 system.md / retry.md / tool.json / tools.json（本地 local-draw 画图 Agent、
 *    浏览器 browser、新闻 news 与 4 个异步子代理 draw / research / eh / meme-ingest 及 coding），由 loadPrompts(root, agentsRoot?) 从 agentsRoot 单独读取；
 *    异步子代理（news / draw / research / eh / sandbox / meme-ingest）统一经通用 loadAgentBundle(agentsRoot, name)
 *    装配 `{ systemPrompt, tools }`；Context-Fork 尾部任务模板读取器 loadAgentForkTemplate 只是通用工具（当前无生产 fork.md）；
 *  - agents/draw-model-guides.md：底模专属使用指南（`## <底模 key>` 一节一个底模），渲染进两个画图 Agent 的
 *    底模目录，让「某底模只吃纯 Danbooru tag」这类差异不必写死在通用提示词或 src/ 代码里。
 *
 * 这样做的代价是多一层加载和一堆「文件不存在就报错」的分支，
 * 换来的是：改一句话不需要读代码，审查时 diff 一眼能看出来。
 *
 * 工具说明与参数 Schema 不在这里：它们唯一来自 src/tools/<name>/TOOL.md，
 * 由 src/tools/loader.ts 的 manifest loader 读取（PromptSet 只保留共享文案与人格）。
 */
import { readFileSync, existsSync, readdirSync, statSync, type Stats } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { AGENTS_ROOT, PROMPT_ROOT } from "../paths.ts";
import type { ChatKind } from "../channel/address.ts";
import { parseEngageDoc, type PersonaStyleProfile } from "./engage-profile.ts";
import { parsePersonaExamples, type PersonaVoiceMatrix } from "./examples.ts";

export {
  VOICE_LENGTH_TIERS,
  parsePersonaExamples,
  pickVoiceExamples,
  type PersonaVoiceExample,
  type PersonaVoiceMatrix,
  type PickedVoiceExamples,
  type VoiceLengthTier,
} from "./examples.ts";
export {
  DEFAULT_STREAK_LIMIT,
  LONG_MSG_THRESHOLD_CHARS,
  SHORT_MSG_THRESHOLD_CHARS,
  TINY_MSG_THRESHOLD_CHARS,
  SIGNATURE_TOKENS_MAX,
  hasEmotionalEnergy,
  hasSoftParticle,
  normalizeSignatureText,
  parseEngageDoc,
  type ParsedEngageDoc,
  type PersonaStyleProfile,
} from "./engage-profile.ts";

/** 独立子 Agent 的全部文件（相对 agentsRoot）：8 个子目录（本地画图 Agent、浏览器、新闻、4 个异步子代理与 `/coding` 直通助手），审查与加载都只认这份清单。 */
const AGENT_FILES = [
  "draw-model-guides.md",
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
  "research/system.md",
  "research/tools.json",
  "eh/system.md",
  "eh/tools.json",
  "meme-ingest/system.md",
  "meme-ingest/tools.json",
  "coding/system.md", "coding/tools.json", "download/system.md", "download/tools.json", "worker/system.md", "worker/tools.json",
];

/** 人格书：frontmatter 属性 + 正文。frontmatter 只认单行 `key: value`（目前用 opener）。 */
export interface PersonaBook {
  /** 剥离 frontmatter 后的正文，供 persona section 注入；frontmatter 绝不进模型。 */
  body: string;
  /** frontmatter 的 opener：宿主切换到该人格后机械补发的开场白，不进模型。 */
  opener?: string;
  /** 场合补丁：同目录 group.md / private.md 的正文，接在通用场合规则之后；没写就没有。 */
  scenes?: Partial<Record<ChatKind, string>>;
  /** 背景词条：同目录 lore.md，剥离 frontmatter 与遗留 `keys:` 行后的正文，紧跟 persona.md 并入 system prompt 的 persona section。 */
  lore?: string;
  /** 开口策略：同目录 engage.md，剥离 frontmatter 后的正文。 */
  engage?: string;
  /** 人格招牌口吻词：同目录 engage.md 顶部 frontmatter 的 `signature_tokens`，仅喂给本地 style-hint。 */
  signatureTokens?: readonly string[];
  /** 人格极短拍口癖词：同目录 engage.md 顶部 frontmatter 的 `tiny_tokens`，仅喂给本地 style-hint。 */
  tinyTokens?: readonly string[];
  /** 离线观测目标：同目录 engage.md 顶部 frontmatter，仅供 style-eval / style-replay 打分，绝不进 system prompt。 */
  styleProfile?: PersonaStyleProfile;
  /** 二维原声样板库：同目录 examples.md。 */
  examples?: PersonaVoiceMatrix;
}

export interface PromptSet {
  root: string;
  /** 人格无关的运行时协议（输入信任边界、出口、渐进加载）；常驻 section，tag false。 */
  runtime: string;
  persona: string;
  /** 默认人格的场合补丁：prompt/personas/默认/group.md / private.md（可选，缺省没有）。 */
  personaScenes: Partial<Record<ChatKind, string>>;
  /** 默认人格的背景词条：prompt/personas/默认/lore.md（可选，缺省没有），紧跟 persona.md 并入 persona section。 */
  personaLore?: string;
  /** 场合规则（人格无关）：group / private 各一份，按会话 chatKey 的 kind 注入 scene section。 */
  scenes: Record<ChatKind, string>;
  /** 非主人白名单好友私聊场合规则（prompt/scenes/private-friend.md，可选；存在时好友私聊注入此模板而非 private.md）。 */
  privateFriendScene?: string;
  /** 群聊道德标准（人格无关，两份互斥）：仅群聊会话注入 conduct section（位于 system 末尾），按 uncensoredModels（冷启配置）判定。 */
  conduct: { groupStandard: string; groupUncensored: string };
  /** 上下文压缩用的剖面卡片提示词（T12），含 {{transcript}} / {{previous}}。 */
  handoff: string;
  /** 记忆抽取提示词（压缩链路用），含 {{transcript}} / {{known}} / {{subjects}} / {{today}}。 */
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
  /** 运维书：管理工具（模型切换 / 重启）的使用约束，常驻 section。 */
  ops: string;
  /** 手工维护的人物档，作为常驻 section。 */
  people: string;
  /** 表情包一级情绪词表（prompt/meme-tags.md 里一行一个词），打标与检索都只认这些。 */
  memeTags: string[];
  /** 前置单跳表情包反应预判器用户消息模板（prompt/meme-suggest.md）。 */
  memeSuggest?: string;
  /** 本地轻量画图模型专用系统提示词（/draw 机械命令，含 {{models}}/{{characters}}/{{styles}}）。 */
  drawLlm: string;
  /** 本地轻量画图模型参数校验失败自纠提示词（含 {{error}}）。 */
  drawLlmRetry: string;
  /** 本地轻量画图模型专用的 Anima draw 工具参数 Schema（来自 agents/local-draw/tool.json）。 */
  drawLlmToolSchema: Record<string, unknown>;
  /** 本地轻量画图模型按需查 Danbooru 热门 tag 的工具 Schema（来自 agents/local-draw/tags-tool.json）。 */
  drawLlmTagsToolSchema: Record<string, unknown>;
  /** /draw-direct 直通画图的本地轻量参数选择器系统提示词（主人自写 prompt，LLM 只选参，含 {{models}}/{{characters}}/{{styles}}；来自 agents/local-draw/direct-system.md）。 */
  drawDirectLlm: string;
  /** /draw-direct 直通画图的参数 Schema（来自 agents/local-draw/direct-tool.json；机械不含 prompt / characters 字段）。 */
  drawDirectToolSchema: Record<string, unknown>;
  /** 底模专属使用指南（来自 agents/draw-model-guides.md）：key = DRAW_MODELS 的底模 key，value = 该节正文；未列出的底模无条目。 */
  drawModelGuides: Readonly<Record<string, string>>;
  /** 本地 /draw 的零云端出境 look 识图工具 Schema（来自 agents/local-draw/look-tool.json；缺文件 / 坏 JSON 一律抛错）。 */
  drawLlmLookToolSchema: Record<string, unknown>;
  /** 隔离浏览器子代理系统提示词（models.browser；来自 agents/browser/system.md）。 */
  browserAgent: string;
  /** 隔离浏览器子代理工具 Schema（来自 agents/browser/tools.json）。 */
  browserToolsSchema: Record<string, unknown>;
  messages: Record<string, string>;
  /**
   * 长指南（prompt/guides/*.md，key = 文件名去 .md）。接口上可选是为了字面构造 PromptSet 的脚本零破坏；
   * loadPrompts() 运行时始终完整填充。
   */
  readonly guides?: Readonly<Record<string, string>>;
  /** 多行 / 单轮提示模板（prompt/frames/*.md，key = 文件名去 .md）；可选理由同 guides。 */
  readonly frames?: Readonly<Record<string, string>>;
  /** 人格书：key 是人格名（prompt/personas/<名>/ 的目录名，不含「默认」）。仅默认人格时为空。 */
  personas: Record<string, PersonaBook>;
  /**
   * 人格开口策略（可选）：key 是人格名（默认人格在「默认」），value 是 prompt/personas/<名>/engage.md 正文。
   * 只经 personaEngageOf() 给群聊旁听裁判读，绝不拼入主鱼任何 system section；可选字段是为了字面构造 PromptSet 的脚本零破坏。
   */
  readonly personaEngages?: Readonly<Record<string, string>>;
  /**
   * 人格招牌口吻词（可选）：key 是人格名（默认人格在「默认」），value 是 prompt/personas/<名>/engage.md 的 signature_tokens。
   */
  readonly personaSignatureTokens?: Readonly<Record<string, readonly string[]>>;
  /**
   * 人格极短拍口癖词（可选）：key 是人格名（默认人格在「默认」），value 是 prompt/personas/<名>/engage.md 的 tiny_tokens。
   */
  readonly personaTinyTokens?: Readonly<Record<string, readonly string[]>>;
  /**
   * 离线观测用的人格风格目标（可选）：key 是人格名（默认人格在「默认」），仅供 style-eval / style-replay 使用。
   */
  readonly personaStyleProfiles?: Readonly<Record<string, PersonaStyleProfile>>;
  /**
   * 人格二维原声样板库（可选）：key 是人格名（默认人格在「默认」），value 是 prompt/personas/<名>/examples.md。
   */
  readonly personaExamples?: Readonly<Record<string, PersonaVoiceMatrix>>;
}

const DEFAULT_PERSONA_DIR = "默认";
const ALLOWED_PERSONA_FILES = new Set(["persona.md", "group.md", "private.md", "lore.md", "engage.md", "examples.md"]);

/**
 * 人格开口分寸：`prompts.personaEngages[name]`，未登记的人格名或未给名回退默认人格，都没有则空串。
 */
export function personaEngageOf(prompts: PromptSet, name?: string): string {
  const table = prompts.personaEngages;
  if (!table) return "";
  if (name !== undefined && Object.hasOwn(table, name)) return table[name] ?? "";
  return Object.hasOwn(table, DEFAULT_PERSONA_DIR) ? table[DEFAULT_PERSONA_DIR] ?? "" : "";
}

/**
 * 人格招牌口吻词：`prompts.personaSignatureTokens[name]`，未登记人格名或未给名回退默认人格，都没有则返回空数组。
 */
export function personaSignatureTokensOf(prompts: PromptSet, name?: string): readonly string[] {
  const table = prompts.personaSignatureTokens;
  if (!table) return [];
  if (name !== undefined && Object.hasOwn(table, name)) return table[name] ?? [];
  return Object.hasOwn(table, DEFAULT_PERSONA_DIR) ? table[DEFAULT_PERSONA_DIR] ?? [] : [];
}

/**
 * 人格极短拍口癖词：`prompts.personaTinyTokens[name]`，未登记人格名或未给名回退默认人格，都没有则返回空数组。
 */
export function personaTinyTokensOf(prompts: PromptSet, name?: string): readonly string[] {
  const table = prompts.personaTinyTokens;
  if (!table) return [];
  if (name !== undefined && Object.hasOwn(table, name)) return table[name] ?? [];
  return Object.hasOwn(table, DEFAULT_PERSONA_DIR) ? table[DEFAULT_PERSONA_DIR] ?? [] : [];
}

/**
 * 离线观测用的人格风格目标：`prompts.personaStyleProfiles[name]`，未登记或未给名回退默认人格，都没有则返回 undefined。
 */
export function personaStyleProfileOf(prompts: PromptSet, name?: string): PersonaStyleProfile | undefined {
  const table = prompts.personaStyleProfiles;
  if (!table) return undefined;
  if (name !== undefined && Object.hasOwn(table, name)) return table[name];
  return Object.hasOwn(table, DEFAULT_PERSONA_DIR) ? table[DEFAULT_PERSONA_DIR] : undefined;
}

/**
 * 人格二维原声样板库：`prompts.personaExamples[name]`，未登记的人格名或未给名回退默认人格，都没有则 undefined。
 * 调用方是自由拍尾注抽样；主鱼的 system prompt 装配不得使用它。
 */
export function personaExamplesOf(prompts: PromptSet, name?: string): PersonaVoiceMatrix | undefined {
  const table = prompts.personaExamples;
  if (!table) return undefined;
  if (name !== undefined && Object.hasOwn(table, name)) return table[name];
  return Object.hasOwn(table, DEFAULT_PERSONA_DIR) ? table[DEFAULT_PERSONA_DIR] : undefined;
}

/** prompt/messages/ 下允许的 6 个领域文件（5 个进模型 + 1 个不进模型）；加载、审查与测试都只认这份清单。 */
export const PROMPT_MESSAGE_FILES = ["round-input.md", "style-hints.md", "egress-errors.md", "context-memory.md", "subagents.md", "human-commands.md"] as const;
/** prompt/guides/ 下的长指南。 */
export const PROMPT_GUIDE_FILES = ["draw-composition.md"] as const;
/** prompt/frames/ 下的多行 / 单轮提示模板（含换行语义的模板一律放这里，不进 messages/*.md）。 */
export const PROMPT_FRAME_FILES = [
  "vision-describe.md",
  "model-probe.md",
  "worker-max-turns.md",
  "worker-meme-tags-section.md",
  "draw-edit-guidance.md",
  "draw-role-recall.md",
  "draw-history.md",
  "news-sandbox-task.md",
  "news-sandbox-index.md",
] as const;

/**
 * 加载全部模型可见文案：主鱼从 `root`（prompt/），独立子 Agent 从 `agentsRoot`（agents/）。
 * `agentsRoot` 缺省回落到 paths.ts 的 AGENTS_ROOT —— 只覆盖 promptRoot（测试/脚本把 prompt/ 拷到临时目录）时
 * 不会盲拼 `root/../agents`，也就不会因临时目录旁没有 agents/ 而报缺文件。
 */
export function loadPrompts(root: string, agentsRoot: string = AGENTS_ROOT): PromptSet {
  const { defaultBook, personas } = loadAllPersonas(join(root, "personas"));
  const personaEngages: Record<string, string> = {};
  const personaSignatureTokens: Record<string, readonly string[]> = {};
  const personaTinyTokens: Record<string, readonly string[]> = {};
  const personaStyleProfiles: Record<string, PersonaStyleProfile> = {};
  const personaExamples: Record<string, PersonaVoiceMatrix> = {};
  if (defaultBook.engage) personaEngages[DEFAULT_PERSONA_DIR] = defaultBook.engage;
  if (defaultBook.signatureTokens !== undefined) {
    personaSignatureTokens[DEFAULT_PERSONA_DIR] = defaultBook.signatureTokens;
  }
  if (defaultBook.tinyTokens !== undefined) {
    personaTinyTokens[DEFAULT_PERSONA_DIR] = defaultBook.tinyTokens;
  }
  if (defaultBook.styleProfile) personaStyleProfiles[DEFAULT_PERSONA_DIR] = defaultBook.styleProfile;
  if (defaultBook.examples) personaExamples[DEFAULT_PERSONA_DIR] = defaultBook.examples;
  for (const [name, book] of Object.entries(personas)) {
    if (book.engage) personaEngages[name] = book.engage;
    if (book.signatureTokens !== undefined) {
      personaSignatureTokens[name] = book.signatureTokens;
    }
    if (book.tinyTokens !== undefined) {
      personaTinyTokens[name] = book.tinyTokens;
    }
    if (book.styleProfile) personaStyleProfiles[name] = book.styleProfile;
    if (book.examples) personaExamples[name] = book.examples;
  }
  return {
    root,
    runtime: read(join(root, "runtime.md")),
    persona: defaultBook.body,
    personaScenes: defaultBook.scenes ?? {},
    ...(defaultBook.lore ? { personaLore: defaultBook.lore } : {}),
    ...(Object.keys(personaEngages).length > 0 ? { personaEngages } : {}),
    ...(Object.keys(personaSignatureTokens).length > 0 ? { personaSignatureTokens } : {}),
    ...(Object.keys(personaTinyTokens).length > 0 ? { personaTinyTokens } : {}),
    ...(Object.keys(personaStyleProfiles).length > 0 ? { personaStyleProfiles } : {}),
    ...(Object.keys(personaExamples).length > 0 ? { personaExamples } : {}),
    scenes: {
      group: read(join(root, "scenes", "group.md")),
      private: read(join(root, "scenes", "private.md")),
    },
    ...(existsSync(join(root, "scenes", "private-friend.md"))
      ? { privateFriendScene: read(join(root, "scenes", "private-friend.md")) }
      : {}),
    conduct: {
      groupStandard: read(join(root, "conduct", "group-standard.md")),
      groupUncensored: read(join(root, "conduct", "group-uncensored.md")),
    },
    handoff: read(join(root, "handoff.md")),
    memoryExtract: read(join(root, "memory-extract.md")),
    memoryReconcile: read(join(root, "memory-reconcile.md")),
    memoryPublicize: read(join(root, "memory-publicize.md")),
    slangExtract: read(join(root, "slang-extract.md")),
    slangWikiEnrich: read(join(root, "slang-wiki-enrich.md")),
    groupProfile: read(join(root, "group-profile.md")),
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

const LEGACY_MESSAGES_FILE = "messages.md";

/**
 * 合并 prompt/messages/ 下全部领域文件为一张文案表。只允许 PROMPT_MESSAGE_FILES 内的文件：根级残留旧
 * prompt/messages.md、目录下出现未知文件 / .json、跨文件重名 key（报出两个文件名与行号）一律拒启。
 */
export function loadMessageDir(dir: string): Record<string, string> {
  if (existsSync(join(dir, "..", LEGACY_MESSAGES_FILE))) {
    throw new Error(`prompt/${LEGACY_MESSAGES_FILE} 已拆分为 prompt/messages/ 领域目录：请删除根级残留的旧文件（${join(dir, "..", LEGACY_MESSAGES_FILE)}）`);
  }
  const allowed = new Set<string>(PROMPT_MESSAGE_FILES);
  if (!existsSync(dir)) throw new Error(`缺少 prompt 文件夹：${dir}`);
  for (const name of readdirSync(dir)) {
    if (!allowed.has(name)) throw new Error(`prompt/messages/ 下有未登记的文件：${join(dir, name)}（只允许 ${[...allowed].join(" / ")}）`);
  }
  const table: Record<string, string> = {};
  const origin: Record<string, string> = {};
  for (const file of PROMPT_MESSAGE_FILES) {
    const path = join(dir, file);
    const label = relative(join(dir, ".."), path);
    for (const entry of messageTableEntries(read(path), path)) {
      const at = `${label}:${entry.line}`;
      if (Object.hasOwn(table, entry.key)) {
        throw new Error(`${origin[entry.key]!} 与 ${at} 重复的文案 key：${entry.key}（同一 key 只能住在一个领域文件里）`);
      }
      table[entry.key] = entry.text;
      origin[entry.key] = at;
    }
  }
  return table;
}

/** 逐行解析 `key: text`（含行号，供跨文件重名报错定位）；格式错误与文件内重名同样报错。 */
function messageTableEntries(text: string, path: string): { key: string; text: string; line: number }[] {
  return text.split(/\r?\n/).flatMap((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return [];
    const match = /^([a-z0-9_]+):\s*(.+)$/.exec(line);
    if (!match) throw new Error(`${path}:${index + 1} 不是 "key: text" 形式：${line}`);
    return [{ key: match[1]!, text: match[2]!.trim(), line: index + 1 }];
  });
}

function loadAssetDir(root: string, kind: "guides" | "frames", files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) out[file.replace(/\.md$/, "")] = loadPromptText(`${kind}/${file}`, root);
  return out;
}

const promptTextCache = new Map<string, string>();

/**
 * 读取 prompt/ 下的单个纯 Markdown 资产（如 frames/vision-describe.md、guides/draw-composition.md），trim 后原文返回。
 * 缓存按 `path.resolve(promptRoot ?? PROMPT_ROOT)` 隔离：自定义 promptRoot 现读、不污染默认根。缺文件 / 空文件 / 越界路径抛错。
 */
export function loadPromptText(relPath: string, promptRoot?: string): string {
  if (relPath.startsWith("/") || relPath.split(/[\\/]/).includes("..")) throw new Error(`prompt 资产路径非法：${relPath}`);
  const root = resolve(promptRoot ?? PROMPT_ROOT);
  const path = join(root, relPath);
  const cacheKey = `${root}${sep}${relPath}`;
  if (!promptTextCache.has(cacheKey)) promptTextCache.set(cacheKey, readLabeled(path, "prompt"));
  return promptTextCache.get(cacheKey)!;
}

let defaultMessagesCache: Record<string, string> | undefined;

/**
 * 中心文案表（prompt/messages/ 合并视图）。仅默认根命中缓存；自定义 promptRoot 现读且不污染缓存（对齐 cachedPromptMeta）。
 */
export function loadDefaultMessages(promptRoot?: string): Readonly<Record<string, string>> {
  if (promptRoot !== undefined && resolve(promptRoot) !== resolve(PROMPT_ROOT)) return loadMessageDir(join(promptRoot, "messages"));
  defaultMessagesCache ??= loadMessageDir(join(PROMPT_ROOT, "messages"));
  return defaultMessagesCache;
}

/**
 * 严格取文案：`messages` 已给时要求 `Object.hasOwn` 且非空，缺 key（包括传 `{}`）直接抛错；仅 `messages === undefined`
 * 时回落 loadDefaultMessages(promptRoot)（无注入的纯叶子模块专用）。
 */
export function requireMessage(messages: Readonly<Record<string, string>> | undefined, key: string, promptRoot?: string): string {
  const table = messages === undefined ? loadDefaultMessages(promptRoot) : messages;
  const text = table !== undefined ? table[key] : undefined;
  if (typeof text !== "string" || text.trim().length === 0) throw new Error(`缺少文案 key：${key}`);
  return text;
}

/** requireMessage + renderTemplate 严格替换（缺变量抛错）。 */
export function renderPromptMessage(
  messages: Readonly<Record<string, string>> | undefined,
  key: string,
  vars: Record<string, string>,
  promptRoot?: string,
): string {
  return renderTemplate(requireMessage(messages, key, promptRoot), vars);
}

/** 通用子 Agent 的工具声明（与 pi-ai Tool / SubagentToolSpec 同形，直接可喂 streamSimple 的 tools）。 */
export interface AgentToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/** 通用子 Agent 装配包：系统提示词 + 内部工具 Schema。 */
export interface AgentBundle {
  readonly systemPrompt: string;
  readonly tools: readonly AgentToolSpec[];
}

/**
 * 通用子 Agent 装配包：`agents/<name>/system.md`（非空）+ 工具 Schema 文件二选一——
 * `tools.json`（工具数组，兼容 browser 的 `{ "tools": [...] }` 包装）或 `tool.json`（单个工具）。
 * 严格校验：缺文件、空文件、非法 JSON、Schema 形状不对（name / description 非字符串、parameters 不是
 * JSON Schema 对象）一律抛错，不静默跳过。既有 local-draw / browser 仍走 loadPrompts 的具名字段，
 * 但同一份文件也能经这里装配（向后兼容）。
 */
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
  // 单工具文件（如 local-draw/tool.json）没写 name 时按目录名补，与 loadPrompts 的具名 Schema 字段一致
  return { systemPrompt, tools: [parseAgentTool(parseAgentJson(readAgent(toolPath), toolPath), toolPath, name)] };
}

/**
 * Context-Fork 尾部任务模板：`agents/<name>/fork.md`（缺失 / 为空抛错）。通用工具：仓库当前没有生产 fork.md
 * （meme-ingest 已改为 Clean 多轮 bundle），只由 `runForkSubagent` 运行器契约测试用临时 fixture 守卫。
 */
export function loadAgentForkTemplate(agentsRoot: string, name: string): string {
  return readAgent(join(agentsRoot, name, "fork.md"));
}

/** 工具 Schema 文件：数组或 `{ "tools": [...] }` 包装，逐条校验形状。 */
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

/**
 * 单条工具 Schema：description 非空字符串，parameters 是 JSON Schema 对象（type: "object"）；
 * name 非空字符串，缺省只在给了 defaultName 时按它补（tools.json 数组里的每条都必须自报 name）。
 */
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

/** 一行一个词的文件（# 开头是注释、空行忽略）；文件不存在 → 空数组。 */
function loadWordList(path: string): string[] {
  if (!existsSync(path)) return [];
  return read(path)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * 人格目录条目的类型判定：跟软链（statSync 而不是 Dirent），软链进来的 `personas/<名>/` 目录与白名单文件照常加载；
 * 条目在枚举后消失或软链断掉时视同不存在（与 existsSync 的口径一致），不让启动崩掉。
 */
function statEntry(fullPath: string): Stats | undefined {
  try {
    return statSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * 一人格一目录：`prompt/personas/<名>/{persona.md, group.md?, private.md?, lore.md?, engage.md?}`。
 * - `默认/` 必须存在且加载进 `persona` / `personaScenes` / `personaLore`，绝不放入 `personas` 字典；
 * - 根目录禁止平铺 `.md` / `.json` 文件（防旧结构残留静默失效）；
 * - 每个子目录名不得含 `#`，必须含非空 `persona.md`（防孤儿补丁目录），且只允许 `persona.md` / `group.md` / `private.md` / `lore.md` / `engage.md`；
 * - 场合补丁 `group.md` / `private.md` 必须非空且不得带 `opener` frontmatter；`lore.md` 经 `parsePersonaLoreDoc` 剥离
 *   frontmatter 与遗留 `keys:` 行并校验正文非空（紧跟 `persona.md` 并入 `persona` section）；
 *   `engage.md`（开口策略，只给旁听裁判读）必须非空；顶部 frontmatter 经 `parseEngageDoc` 严格解析成量化风格资产
 *   （9 键白名单、越界 / 和不为 1 拒启），剥离后正文给裁判、数字绝不进 `{{engage}}`；没写 frontmatter 向后兼容；
 * - 目录与文件的类型判定走 statSync：软链进来的目录与文件和真实文件同一套规则，软链的未知文件同样拒启。
 */
function loadAllPersonas(dir: string): { defaultBook: PersonaBook; personas: Record<string, PersonaBook> } {
  if (!existsSync(dir)) {
    throw new Error(`缺少 prompt 文件：${join(dir, DEFAULT_PERSONA_DIR, "persona.md")}`);
  }
  const personas: Record<string, PersonaBook> = {};
  let defaultBook: PersonaBook | undefined;

  for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    const entry = statEntry(join(dir, name));
    if (entry === undefined) continue;
    if (entry.isFile()) {
      if (name.endsWith(".md") || name.endsWith(".json")) {
        throw new Error(
          `personas/ 根目录不允许平铺文件「${name}」，请改为 personas/<名>/{persona.md,group.md,private.md,lore.md,engage.md,examples.md}`,
        );
      }
      continue;
    }
    if (!entry.isDirectory()) continue;

    if (name.includes("#")) throw new Error(`人格名不能含 #：personas/${name}`);
    const book = loadPersonaDir(join(dir, name), name);
    if (name === DEFAULT_PERSONA_DIR) {
      defaultBook = book;
    } else {
      personas[name] = book;
    }
  }

  if (!defaultBook) {
    throw new Error(`缺少 prompt 文件：${join(dir, DEFAULT_PERSONA_DIR, "persona.md")}`);
  }
  return { defaultBook, personas };
}

function loadPersonaDir(personaDir: string, name: string): PersonaBook {
  for (const file of readdirSync(personaDir).sort((a, b) => a.localeCompare(b))) {
    const entry = statEntry(join(personaDir, file));
    if (entry?.isFile && (file.endsWith(".md") || file.endsWith(".json"))) {
      if (!ALLOWED_PERSONA_FILES.has(file)) {
        throw new Error(
          `personas/${name}/ 包含未允许的文件「${file}」，只允许 persona.md / group.md / private.md / lore.md / engage.md / examples.md`,
        );
      }
    }
  }

  const personaPath = join(personaDir, "persona.md");
  if (!existsSync(personaPath)) {
    throw new Error(`人格目录缺少 persona.md：personas/${name}/persona.md`);
  }
  const book = parsePersonaBook(read(personaPath));
  if (!book.body) throw new Error(`人格书剥掉 frontmatter 后没有正文：personas/${name}/persona.md`);

  const scenes: Partial<Record<ChatKind, string>> = {};
  for (const kind of ["group", "private"] as const) {
    const overlayPath = join(personaDir, `${kind}.md`);
    if (!existsSync(overlayPath)) continue;
    const overlay = parsePersonaBook(read(overlayPath));
    if (!overlay.body) throw new Error(`场合补丁没有正文：personas/${name}/${kind}.md`);
    if (overlay.opener) throw new Error(`场合补丁不能带 opener：personas/${name}/${kind}.md`);
    scenes[kind] = overlay.body;
  }
  if (Object.keys(scenes).length > 0) book.scenes = scenes;

  const lorePath = join(personaDir, "lore.md");
  if (existsSync(lorePath)) {
    book.lore = parsePersonaLoreDoc(read(lorePath), `personas/${name}/lore.md`);
  }

  const engagePath = join(personaDir, "engage.md");
  if (existsSync(engagePath)) {
    const engage = parseEngageDoc(read(engagePath), `personas/${name}/engage.md`);
    book.engage = engage.body;
    book.signatureTokens = engage.signatureTokens;
    book.tinyTokens = engage.tinyTokens;
    if (engage.profile) book.styleProfile = engage.profile;
  }

  const examplesPath = join(personaDir, "examples.md");
  if (existsSync(examplesPath)) {
    book.examples = parsePersonaExamples(read(examplesPath), `personas/${name}/examples.md`);
  }
  return book;
}

/**
 * 背景词条（`lore.md`）解析：剥离可选头部 frontmatter 与遗留 `keys:` 触发词行，保留正文并校验非空。
 */
export function parsePersonaLoreDoc(text: string, path = "lore.md"): string {
  const withoutFrontmatter = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const body = withoutFrontmatter
    .split(/\r?\n/)
    .filter((line) => !/^\s*keys\s*:/i.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!body) throw new Error(`背景词条剥离 frontmatter 与 keys: 行后没有正文：${path}`);
  return body;
}

/**
 * 人格书解析：frontmatter 只认单行 `key: value`frontmatter 只认单行 `key: value`，剥离后的正文单独放 body。 */
export function parsePersonaBook(text: string): PersonaBook {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { body: text.trim() };
  const meta: Record<string, string> = {};
  for (const raw of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw.trim());
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { body: match[2].trim(), ...(meta.opener ? { opener: meta.opener } : {}) };
}

function read(path: string): string {
  return readLabeled(path, "prompt");
}

function readAgent(path: string): string {
  return readLabeled(path, "agent");
}

/** 缺失/空文件直接报错，并在文案里点明是 prompt/ 还是 agent 文件，排查时不用猜目录。 */
function readLabeled(path: string, label: "prompt" | "agent"): string {
  if (!existsSync(path)) throw new Error(`缺少 ${label} 文件：${path}`);
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) throw new Error(`${label} 文件是空的：${path}`);
  return text;
}

function parseJsonObject(text: string, path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} 必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

/** `key: text` 一行一条，`#` 开头是注释。 */
export function parseMessageTable(text: string, path = "messages/<领域>.md"): Record<string, string> {
  const table: Record<string, string> = {};
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-z0-9_]+):\s*(.+)$/.exec(line);
    if (!match) throw new Error(`${path}:${index + 1} 不是 "key: text" 形式：${line}`);
    if (Object.hasOwn(table, match[1])) throw new Error(`${path}:${index + 1} 重复的文案 key：${match[1]}`);
    table[match[1]] = match[2].trim();
  }
  return table;
}

/**
 * 底模专属使用指南解析：`## <底模 key>` 起一段，段正文（trim 后）原样注入画图 Agent 底模目录对应条目下方。
 * 文件开头的一级标题与说明段不属于任何底模，直接跳过；重复的底模名或空正文直接报错（指南静默失效比报错更糟）。
 * 底模 key 是否已登记由 test/prompts.test.ts 对照 DRAW_MODELS 守卫，这里不反向依赖工具层。
 */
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

/** `{{name}}` 严格替换：缺变量直接报错，避免半渲染的 prompt 偷偷上线。 */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_all, name: string) => {
    if (!Object.hasOwn(vars, name) || vars[name] === undefined) throw new Error(`prompt 模板缺少变量：${name}`);
    return vars[name];
  });
}

/** 审查用：列出 prompt/ 下所有文件、大小与 sha256（纯 Markdown；独立子 Agent 在 agents/，见 auditAgents；工具说明在 src/tools/<name>/TOOL.md）。 */
export function auditPrompts(root: string): { file: string; bytes: number; sha256: string }[] {
  const files = [
    "runtime.md",
    "scenes/group.md",
    "scenes/private.md",
    ...(existsSync(join(root, "scenes", "private-friend.md")) ? ["scenes/private-friend.md"] : []),
    "conduct/group-standard.md",
    "conduct/group-uncensored.md",
    "ops.md",
    "handoff.md",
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
  const collectPersonaDir = (name: string): void => {
    const dir = join(personasDir, name);
    files.push(join("personas", name, "persona.md"));
    for (const file of ["group.md", "private.md", "lore.md", "engage.md", "examples.md"]) {
      if (existsSync(join(dir, file))) files.push(join("personas", name, file));
    }
  };
  collectPersonaDir(DEFAULT_PERSONA_DIR);
  if (existsSync(personasDir)) {
    // 软链进来的目录也算（statSync 跟软链）：与 loadAllPersonas 同一套判定，审查清单不漏人格
    const dirs = readdirSync(personasDir)
      .filter((name) => name !== DEFAULT_PERSONA_DIR && statEntry(join(personasDir, name))?.isDirectory() === true)
      .sort((a, b) => a.localeCompare(b));
    for (const name of dirs) collectPersonaDir(name);
  }
  return auditFiles(root, files, "prompt");
}

/** 审查用：列出 agents/ 下独立子 Agent 的全部文件、大小与 sha256（与 auditPrompts 同形）。 */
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
