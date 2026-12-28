import { fileURLToPath } from "node:url";
import type { PromptSet } from "../prompt/index.ts";
import { loadToolManifests } from "./manifest.ts";
import type { ToolPackageDeps } from "./types.ts";

/**
 * 子代理内部工具包（SUBAGENT_INTERNAL_TOOL_PACKAGES，2026-12-15 工具全面异步化 Spec §2.4）：已下沉为异步子代理内核的
 * 旧主鱼工具包与隔离工作区五件套。完整性校验照旧、不进主鱼 tools / manifests / 中心 messages；它们的 tool-messages
 * 经这里的「子代理视图」喂给全部不经主鱼 dispatch 的子代理入口（Worker、/eh、/draw、新闻子代理与各子代理内核）。
 */
export const SUBAGENT_INTERNAL_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "draw", "qwen_draw", "draw_remote", "wan_gif", "tags",
  "search", "x_search", "bili_search", "browser", "slang_lookup",
  "eh_browse",
  "meme", "meme_import", "meme_add",
  "read", "write", "edit", "grep", "bash",
  "remind", "screenshot_messages", "recall_messages",
  "read_stream", "grep_stream",
]);

/** 内部包 messages.json 的静态拷贝（按源码包根定位，与 prompts.root 无关；只读，绝不外泄给主鱼）。 */
let internalMessagesCache: Readonly<Record<string, string>> | undefined;

/** 子代理内核会直接调用、但其文案不在内部包里的 active 工具包（Worker look / 表情入库 look / 本地画图 look 共用）。 */
export const SUBAGENT_KERNEL_EXTRA_TOOL_PACKAGES: readonly string[] = ["look"];

/** 全部 SUBAGENT_INTERNAL_TOOL_PACKAGES 的 tool-messages（首次调用读取，之后复用同一份冻结拷贝）。 */
export function internalToolMessages(): Readonly<Record<string, string>> {
  if (internalMessagesCache) return internalMessagesCache;
  const root = fileURLToPath(new URL("./", import.meta.url));
  const manifests = loadToolManifests(root, { memeTags: [] });
  const wanted = new Set([...SUBAGENT_INTERNAL_TOOL_PACKAGES, ...SUBAGENT_KERNEL_EXTRA_TOOL_PACKAGES]);
  const table: Record<string, string> = {};
  for (const [name, manifest] of manifests) {
    if (!wanted.has(name)) continue;
    for (const [key, value] of Object.entries(manifest.messages)) {
      const existing = table[key];
      if (existing !== undefined && existing !== value) throw new Error(`internal tool message key conflict: ${name}/${key}`);
      table[key] = value;
    }
  }
  internalMessagesCache = Object.freeze(table);
  return internalMessagesCache;
}

/**
 * 把内部包文案补进 target（原地、只补缺）：调用方表里已有的 key 原样保留（测试桩 / 调用方自带的表是权威），
 * 中心表 ↔ 内部包的撞车由 test/prompts.test.ts 的隔离断言与 buildToolMessageViews 在装配期把关，这里不再二次抛错。
 */
export function mergeSubagentMessages(target: Record<string, string>, internal: Readonly<Record<string, string>> = internalToolMessages()): void {
  for (const [key, value] of Object.entries(internal)) {
    if (target[key] === undefined) target[key] = value;
  }
}

/** messages 是否已含全部内部包文案（已补齐的视图不再重复拷贝）。 */
export function hasSubagentMessages(messages: Readonly<Record<string, string>>): boolean {
  const internal = internalToolMessages();
  return Object.keys(internal).every((key) => Object.hasOwn(messages, key));
}

interface ViewCacheEntry {
  readonly source: Readonly<Record<string, string>>;
  readonly merged: Record<string, string>;
}

/** 按 prompts.root 隔离的轻量缓存：同一 root 下只有 messages 对象身份变化才重新合并。 */
const viewCache = new Map<string, ViewCacheEntry>();

/**
 * 子代理文案视图 = 传入的中心视图（已含 active 工具包文案）+ 全部 SUBAGENT_INTERNAL_TOOL_PACKAGES 的 messages.json。
 * 返回新对象，绝不改动传入的 prompts.messages（主鱼中心视图保持零内部回执）。
 */
export function subagentMessagesFor(prompts: PromptSet): Record<string, string> {
  const source = prompts.messages;
  if (hasSubagentMessages(source)) return source;
  const cached = viewCache.get(prompts.root);
  if (cached && cached.source === source) return cached.merged;
  const merged: Record<string, string> = { ...source };
  mergeSubagentMessages(merged);
  viewCache.set(prompts.root, { source, merged });
  return merged;
}

/** 单表版：messages 已含全部内部包文案则原样返回，否则返回补齐后的拷贝（不改动传入表）。 */
export function withSubagentMessagesTable(messages: Readonly<Record<string, string>>): Record<string, string> {
  if (hasSubagentMessages(messages)) return messages as Record<string, string>;
  const merged: Record<string, string> = { ...messages };
  mergeSubagentMessages(merged);
  return merged;
}

/** deps 的文案视图补齐内部包文案：已补齐则原样返回（零拷贝），否则返回带新 prompts 的 deps 拷贝。 */
export function withSubagentMessages(deps: ToolPackageDeps): ToolPackageDeps {
  if (hasSubagentMessages(deps.prompts.messages)) return deps;
  return { ...deps, prompts: { ...deps.prompts, messages: subagentMessagesFor(deps.prompts) } };
}
