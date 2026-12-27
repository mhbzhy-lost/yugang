/**
 * prompt/ 资产加载底座（自 index.ts 拆出，保住 index.ts 的 LOC 棘轮）：
 *  - prompt/messages/ 领域文件清单与合并加载（根级旧文件、未知文件、跨文件重名 key 一律拒启）；
 *  - guides/ 与 frames/ 资产清单与单文件读取（缓存按 path.resolve(promptRoot) 隔离）；
 *  - 中心文案表与严格取词 requireMessage / renderPromptMessage（缺 key、缺变量直接抛错，无中文兜底）。
 * 文案本身只在磁盘上，代码里一个字都不内嵌。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { PROMPT_ROOT } from "../paths.ts";

/** 缺失/空文件直接报错，并在文案里点明是 prompt/ 还是 agent 文件，排查时不用猜目录。 */
export function readLabeled(path: string, label: "prompt" | "agent"): string {
  if (!existsSync(path)) throw new Error(`缺少 ${label} 文件：${path}`);
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) throw new Error(`${label} 文件是空的：${path}`);
  return text;
}

/** `{{name}}` 严格替换：缺变量直接报错，避免半渲染的 prompt 偷偷上线。 */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_all, name: string) => {
    if (!Object.hasOwn(vars, name) || vars[name] === undefined) throw new Error(`prompt 模板缺少变量：${name}`);
    return vars[name];
  });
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
    for (const entry of messageTableEntries(readLabeled(path, "prompt"), path)) {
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

export function loadAssetDir(root: string, kind: "guides" | "frames", files: readonly string[]): Record<string, string> {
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
