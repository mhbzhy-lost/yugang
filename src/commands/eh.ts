/**
 * 机械 `/eh` 直通命令（闸前通道，绕开云端主鱼审查）：
 *
 * 权限闸：
 *  - 主人（MASTER_QQ / 各平台主人映射）任意群或私聊可用；
 *  - 非主人仅 `EH_GROUPS` 白名单群可用（缺省空集 = 仅主人可用）；
 *  - 未授权返回 null（由路由器保持静默、不调 scrubRecentMessage）；
 *  - 命中且放行后，路由器在任何 await 前同步 scrubRecentMessage，避免敏感描述泄入云端主鱼。
 *
 * 出口与安全：
 *  - 全程直调本地 `runEhSubagent`，不经过主鱼会话 / gate；
 *  - 所有回执、封面图与导出文件经 `fish.enqueue` 入 outbox + `drainLoop()`；
 *  - 直发正文强制经 `filterDirectEhLinks(text, outcome.verifiedUrls)` 剥离任何未核验外链，
 *    并清掉残留的 `eh/…` / `sandbox/…` 内部落盘路径与空代码块（内部路径绝不透到群聊）；
 *  - 使用全局唯一 `jobId = cmd-eh-${randomUUID()}` 与含 `chatKey` 的幂等键防跨群同 messageId 碰撞；
 *  - 同群 per-chat 单飞锁，并发第二条拒绝回 `cmd_eh_busy`；
 *  - 用量经 `recordUsage(chatKey, usage, "subagent:eh:cmd")` 记账。
 *
 * 引用续做（2026-12-21）：
 *  - 手机 QQ 引用回复群友消息时默认前置 `@昵称(QQ)` / `@QQ`，仅当精确匹配被引作者 `msg.quoted.userId` 时剥离（与 /avscan 同款），
 *    否则 `@某人 /eh …` 会被路由器入口闸漏掉；
 *  - `msg.quoted` 不并进 `task`（避免撞 `EH_DISPATCH_TASK_MAX` 上限），而是独立构造引用上下文传给子代理：清洗后的原文
 *    （`EH_QUOTED_CONTEXT_MAX` 码点独立截断）、从中抽出的合法 EH 画廊 / 阅读页链接（`canonicalEhUrl` 校验去重，≤12 条，
 *    只作候选参考、绝不写入 verifiedUrls）、引用图的安全 `inbound/*` 路径（≤6 条，供子代理沙盒脚本按原路径直接读取）。
 *
 * 文件出站（2026-12-21）：子代理沙盒基座自动收获的 zip / cbz 等成品（`result.filePaths`，含 `eh_browse(action="pack")` 直接打出的
 * `eh/<时间戳>-<随机>-<安全名>.zip|cbz` 单卷）以 `OutboundPayload.file` 直发（≤ `DIRECT_FILE_MAX` 个，展示名剥掉
 * `sandbox/<时间戳>-<随机>-` / `eh/<时间戳>-<随机>-` 前缀）；本次有文件成品时不再把 `eh/…` 原始抓取页逐张刷进群，
 * 没有文件成品则照旧发最多 `DIRECT_MEDIA_MAX` 张图。
 *
 * 本条附图（2026-12-21）：发图时附带命令的形态（`[图片 inbound/…] /eh 找出处并打包`）先剥掉正文里的 `[图片 …]` 占位符再识别
 * `/eh`，只剥占位符、保留命令与自然语言描述；`extractOwnEhImages` 从正文占位符与 `msg.images` 收集安全形状的 `inbound/*` 附图
 * （去重 ≤ `EH_QUOTED_IMAGES_MAX`）传给子代理的 `images`。纯 `/eh` 不带文字但本条消息或被引消息带了可用图片时不回用法，
 * 自动按缺省以图反查任务（`DEFAULT_IMAGE_TASK`，子代理用 saucenao 反查出处 → EX 站内确定画廊 → 核验 / 封面 / 按需打包）处理；
 * 既没文字又没图才回用法说明。`sauceNaoKey`（auth.json 的 `saucenao.key`）与 `searchKey` 同风格条件透传，未配置时键不出现。
 */
import { randomUUID } from "node:crypto";
import type { Conversation } from "@earendil-works/pi-durable";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderPromptMessage, requireMessage, type AgentBundle } from "../prompt/index.ts";
import { isMasterUserOn, type MasterMap, type PlatformId } from "../channel/address.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { ChannelMessage, QuotedMessage } from "../channel/types.ts";
import {
  DIRECT_FILE_MAX,
  buildOutboundFilePayloads,
  filterOutboundFiles,
  stripSandboxPrefix,
} from "../subagents/eh/outbound-files.ts";
import { normalizeSeenUrl } from "../egress/seen-links.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import { stripSubagentSummaryWrapper } from "../external/sanitize.ts";
import { BIDI_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { Fish } from "../harness.ts";
import type { EhHttpFetch } from "../tools/eh_browse/eh-http.ts";
import { IMAGE_REF_PATTERN } from "../qq/round-images.ts";
import { IMAGE_PLACEHOLDER_RE, stripQuotedAuthorAt } from "./avscan.ts";
import { EH_DISPATCH_TASK_MAX, canonicalEhUrl } from "../subagents/eh/dispatch-tool.ts";
import {
  EH_MEDIA_FOOTER,
  runEhSubagent,
  type EhQuotedContext,
  type EhSubagentInput,
  type EhSubagentResult,
} from "../subagents/eh/index.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { withSubagentMessagesTable } from "../tools/subagent-messages.ts";

const COMMAND_RE = /^\/eh(?=$|[\s\u3000])/i;
const DEFAULT_URL_TASK = requireMessage(undefined, "eh_default_url_task");
/** 纯 `/eh` 只带图（本条附图或被引消息的图）时的缺省任务：以图反查出处 → EX 站内确定画廊 → 详情 / 核验链接 / 封面（打包由用户另行说明）。 */
export const DEFAULT_IMAGE_TASK = requireMessage(undefined, "eh_default_image_task");
const DIRECT_TEXT_MAX = 1200;
const DIRECT_MEDIA_MAX = 3;
/** 引用原文进子代理上下文的独立上限（码点）；与 `task` 的 1000 字上限互不占用。 */
export const EH_QUOTED_CONTEXT_MAX = 2000;
/** 引用原文里最多提取的候选 EH 链接数。 */
export const EH_QUOTED_URLS_MAX = 12;
/** 引用消息里最多收集的附图数。 */
export const EH_QUOTED_IMAGES_MAX = 6;
const URL_TOKEN_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;
/** 引用图只收安全形状的 `inbound/` 直系文件（与 /avscan 同口径：拒 `..`、子目录、`gen/`、`browser/` 与非图片后缀）。 */
const QUOTED_IMAGE_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp)$/i;
/** 正文里残留的内部落盘路径 token：`eh/<13 位毫秒>-<8 位十六进制>.<ext>` 原图、`eh/<13 位毫秒>-<8 位十六进制>-<安全名>.zip|cbz` pack 单卷与 `sandbox/<毫秒>-<6 位十六进制>-<安全名>` 导出件。 */
const INTERNAL_EH_PATH_RE = /\beh\/\d{13}-[0-9a-f]{8}(?:-[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:zip|cbz)|\.\w+)/g;
const INTERNAL_SANDBOX_PATH_RE = /\bsandbox\/\d+-[0-9a-f]{6}-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}/g;
/** 整行只是一个内部路径（可带列表符号 / 序号 / 「图片 1：」这类短前缀）的行：整行删。 */
const INTERNAL_PATH_LINE_RE =
  /^[ \t]*(?:[-*·•]|\d+[.、)])?[ \t]*(?:(?:图片|文件|成品|压缩包|图|封面)\s*\d*[：:]\s*)?(?:eh\/\d{13}-[0-9a-f]{8}\.\w+|eh\/\d{13}-[0-9a-f]{8}-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.(?:zip|cbz)|sandbox\/\d+-[0-9a-f]{6}-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95})[ \t]*$/;
/** 剥掉路径后可能留下的空代码块、只剩列表符号的空行与只剩「图片 2：」空标签的行（「压缩包已导出：」这类带其它字样的句子不删）。 */
const EMPTY_CODE_BLOCK_RE = /```[a-zA-Z]*[ \t]*\n[ \t\n]*```/g;
const DANGLING_LIST_MARK_RE = /^[ \t]*[-*·•][ \t]*$/gm;
const DANGLING_LABEL_RE = /^[ \t]*(?:[-*·•]|\d+[.、)])?[ \t]*(?:图片|文件|成品|压缩包|图|封面)\s*\d*[：:][ \t]*$/gm;

export type ParsedEhCommand =
  | { readonly task: string; readonly url?: string }
  | { readonly usage: true }
  | { readonly tooLong: true };

/**
 * 解析 `/eh` 指令；非 `/eh` 或前缀碰撞（如 `/eh2`）返回 null。
 * 手机 QQ 引用回复时正文默认带 `@被引作者` 前缀：仅当它精确匹配 `quotedUserId` 时剥离后再识别（不误伤普通 `@某人 /eh`）。
 * 发图配命令时正文里夹着 `[图片 inbound/…]` 占位符（命令前 / 命令后 / 中间都一样）：先剥掉占位符再识别，只剥占位符、保留命令与
 * 自然语言描述；剥完只剩 `/eh` 时仍返回 `{ usage: true }`——是否改按缺省以图反查任务处理由 runEhCommand 看本条 / 被引消息有没有图决定。
 */
export function parseEhCommand(text: string, quotedUserId?: string): ParsedEhCommand | null {
  const withoutAt = stripQuotedAuthorAt(text, quotedUserId);
  const stripped = withoutAt.replace(IMAGE_PLACEHOLDER_RE, "").trimStart();
  const match = COMMAND_RE.exec(stripped);
  if (!match) return null;
  const body = stripped.slice(match[0].length).trim();
  if (body.length === 0) return { usage: true };

  const spaceIdx = body.search(/[\s\u3000]/);
  const firstToken = spaceIdx < 0 ? body : body.slice(0, spaceIdx);
  const rest = spaceIdx < 0 ? "" : body.slice(spaceIdx).trim();
  const parsedUrl = canonicalEhUrl(firstToken);
  if (parsedUrl !== undefined) {
    const task = rest || DEFAULT_URL_TASK;
    if (task.length > EH_DISPATCH_TASK_MAX) return { tooLong: true };
    return { task, url: parsedUrl };
  }
  if (body.length > EH_DISPATCH_TASK_MAX) return { tooLong: true };
  return { task: body };
}

/** 是否 `/eh` 命令文本（与 parseEhCommand 同口径，含手机 QQ 引用回复自动带上的被引作者 `@` 前缀）。 */
export function isEhCommandText(text: string, quotedUserId?: string): boolean {
  return parseEhCommand(text, quotedUserId) !== null;
}

/** 权限闸：平台严格主人校验，或非主人在 EH_GROUPS 白名单群内。 */
export function ehCommandAllowed(
  userId: string | number,
  groupId: string | number | undefined,
  master: string | MasterMap,
  ehGroups: ReadonlySet<string>,
  platform: PlatformId | undefined,
): boolean {
  if (isMasterUserOn(master, platform, userId)) return true;
  if (groupId === undefined || String(groupId).trim() === "") return false;
  return ehGroups.has(String(groupId));
}

function splitTrailingUrlDelimiters(raw: string): { core: string; trailing: string } {
  let core = raw;
  let trailing = "";
  const countChar = (s: string, ch: string): number => {
    let n = 0;
    for (let i = 0; i < s.length; i += 1) if (s[i] === ch) n += 1;
    return n;
  };
  while (core.length > 0) {
    const last = core[core.length - 1]!;
    const isPunct = last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?";
    const isAngle = last === ">";
    const isUnbalancedParen = last === ")" && countChar(core, ")") > countChar(core, "(");
    const isUnbalancedBracket = last === "]" && countChar(core, "]") > countChar(core, "[");
    if (!isPunct && !isAngle && !isUnbalancedParen && !isUnbalancedBracket) break;
    trailing = last + trailing;
    core = core.slice(0, -1);
  }
  return { core, trailing };
}

/**
 * 直发正文外链白名单过滤：复用 seen-links 的 scheme 归一化规则，
 * 保留 `verifiedUrls` 中的核验链接（剥离末尾多余标点与未配对闭合括号后再校验，
 * 避免误删 `[画廊](https://...)` 与 `(https://...)`），剥离一切未核验 `http(s)://` 外链（大小写不敏感）。
 */
export function filterDirectEhLinks(text: string, verifiedUrls: readonly string[]): string {
  const allowed = new Set(
    verifiedUrls
      .filter((u): u is string => typeof u === "string" && u.length > 0)
      .map((u) => normalizeSeenUrl(u)),
  );
  const replaced = text.replace(URL_TOKEN_RE, (fullMatch) => {
    const { core, trailing } = splitTrailingUrlDelimiters(fullMatch);
    if (allowed.has(normalizeSeenUrl(core))) return fullMatch;
    return trailing;
  });
  return replaced
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 清掉正文里残留的内部落盘路径：整行只是路径（可带列表符号 / 「图片 1：」前缀）的行整行删，行内残留的路径 token 只删 token，
 * 最后收掉空代码块与只剩列表符号的空行。内部路径对群友没有意义，只会把媒体目录结构透出去。
 */
export function stripInternalPaths(body: string, extraPaths?: readonly string[]): string {
  const extras = [...new Set((extraPaths ?? []).filter((p): p is string => typeof p === "string" && p.length > 0))]
    .sort((a, b) => b.length - a.length);
  const extraLineRes = extras.map((p) => {
    const esc = `(?:\\.\\/)*${escapeRegExp(p)}`;
    return new RegExp(
      `^[ \\t]*(?:[-*·•]|\\d+[.、)])?[ \\t]*(?:(?:图片|文件|成品|压缩包|图|封面)\\s*\\d*[：:]\\s*)?(?:\`${esc}\`|${esc})[ \\t]*$`,
    );
  });
  const extraInlineRes = extras.map((p) => {
    const esc = `(?:\\.\\/)*${escapeRegExp(p)}`;
    return new RegExp(`\`${esc}\`|(?<![A-Za-z0-9_./-])${esc}`, "g");
  });
  let out = body
    .split("\n")
    .filter((line) => !INTERNAL_PATH_LINE_RE.test(line) && !extraLineRes.some((re) => re.test(line)))
    .join("\n");
  out = out.replace(INTERNAL_EH_PATH_RE, "").replace(INTERNAL_SANDBOX_PATH_RE, "");
  for (const re of extraInlineRes) {
    out = out.replace(re, "");
  }
  out = out.replace(EMPTY_CODE_BLOCK_RE, "").replace(DANGLING_LIST_MARK_RE, "").replace(DANGLING_LABEL_RE, "");
  // 删行 / 删 token 留下的连续空行与双空格收一遍，交给后续 cleanDirectBody 的排版链
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanDirectBody(raw: string, verifiedUrls: readonly string[], extraPaths?: readonly string[]): string {
  let body = stripSubagentSummaryWrapper(raw);
  const footerIdx = body.indexOf(EH_MEDIA_FOOTER);
  if (footerIdx >= 0) body = body.slice(0, footerIdx);
  body = filterDirectEhLinks(body, verifiedUrls);
  body = stripInternalPaths(body, extraPaths);
  body = redactSecrets(body.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, ""))
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cps = [...body];
  return cps.length <= DIRECT_TEXT_MAX ? body : `${cps.slice(0, DIRECT_TEXT_MAX).join("")}…`;
}

export { DIRECT_FILE_MAX, stripSandboxPrefix };
/** 引用原文清洗：中和伪造宿主标签 → 剔 bidi / 零宽 → 脱敏 → 去控制字符 → 按码点独立截断（保留换行， gallery 清单一行一本）。 */
function cleanQuotedText(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const cleaned = redactSecrets(neutralizeSpoofedHostTags(raw).replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, ""))
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
  const cps = [...cleaned];
  return cps.length <= EH_QUOTED_CONTEXT_MAX ? cleaned : `${cps.slice(0, EH_QUOTED_CONTEXT_MAX).join("")}…`;
}

/**
 * 从被引原文里抽候选 EH 链接：`URL_TOKEN_RE` 粗抽 → Markdown `[url](url)` 拆开 → 去首部 `( [` 与尾部标点 / 未配对闭合括号
 * → `canonicalEhUrl` 只认画廊（/g/）与阅读页（/s/）并规范化 → 去重保序，最多 `EH_QUOTED_URLS_MAX` 条。
 * 这些只是候选参考，子代理仍须 `eh_browse` 核验，命令层绝不把它们写进 verifiedUrls。
 */
export function extractQuotedEhUrls(raw: string): string[] {
  const out: string[] = [];
  for (const match of raw.matchAll(URL_TOKEN_RE)) {
    for (const piece of match[0].split(/\]\(/)) {
      const { core } = splitTrailingUrlDelimiters(piece.replace(/^[([\s]+/, ""));
      const canonical = canonicalEhUrl(core);
      if (canonical === undefined || out.includes(canonical)) continue;
      out.push(canonical);
      if (out.length >= EH_QUOTED_URLS_MAX) return out;
    }
  }
  return out;
}

/**
 * 由 `msg.quoted` 构造传给子代理的引用上下文：清洗原文 + 候选 EH 链接 + 安全形状的 `inbound/*` 引用图（去重、各带上限）。
 * 被引消息为空（无正文、无合法链接、无可用附图）时返回 undefined，任务帧不出引用块。
 */
export function buildEhQuotedContext(quoted: QuotedMessage | undefined): EhQuotedContext | undefined {
  if (!quoted) return undefined;
  const text = cleanQuotedText(quoted.text);
  const urls = extractQuotedEhUrls(typeof quoted.text === "string" ? quoted.text : "");
  const images: string[] = [];
  for (const ref of quoted.images ?? []) {
    if (typeof ref !== "string" || !QUOTED_IMAGE_REF_RE.test(ref) || images.includes(ref)) continue;
    if (images.length >= EH_QUOTED_IMAGES_MAX) break;
    images.push(ref);
  }
  if (!text && urls.length === 0 && images.length === 0) return undefined;
  return {
    ...(text ? { text } : {}),
    ...(urls.length > 0 ? { urls } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(quoted.fromSelf !== undefined ? { fromSelf: quoted.fromSelf } : {}),
  };
}

const defaultInFlight = new Set<string>();
const bundleCache = new Map<string, AgentBundle>();

/**
 * 从本条消息收集可用附图：正文里的 `[图片 inbound/…]` 占位符（IMAGE_REF_PATTERN）与 `msg.images` 的 ref，只收安全形状的
 * `inbound/*` 直系文件（`../`、子目录、`browser/`、`meme-inbox/` 与非图片后缀一律丢弃），去重保序，最多 `EH_QUOTED_IMAGES_MAX` 张。
 */
export function extractOwnEhImages(msg: Pick<ChannelMessage, "text" | "images">): string[] {
  const out: string[] = [];
  const push = (ref: unknown): void => {
    if (typeof ref !== "string" || !QUOTED_IMAGE_REF_RE.test(ref) || out.includes(ref)) return;
    if (out.length >= EH_QUOTED_IMAGES_MAX) return;
    out.push(ref);
  };
  const text = typeof msg.text === "string" ? msg.text : "";
  for (const match of text.matchAll(IMAGE_REF_PATTERN)) push(match[1]);
  for (const image of msg.images ?? []) push(image?.ref);
  return out;
}

function cachedEhBundle(agentsRoot: string): AgentBundle {
  const existing = bundleCache.get(agentsRoot);
  if (existing) return existing;
  const loaded = loadAgentBundle(agentsRoot, "eh");
  bundleCache.set(agentsRoot, loaded);
  return loaded;
}

export interface EhCommandInput {
  readonly msg: ChannelMessage;
  readonly conv: Conversation;
  readonly command: ParsedEhCommand;
  readonly signal?: AbortSignal;
}

export interface EhCommandDeps {
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly agentsRoot?: string;
  readonly browserEnabled?: () => boolean;
  readonly ehChainOf?: (chatKey: string) => readonly SubagentModelRef[];
  readonly models?: SubagentModels;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly ehFetch?: EhHttpFetch;
  readonly recordUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  readonly runSubagent?: (input: EhSubagentInput) => Promise<EhSubagentResult>;
  readonly inFlight?: Set<string>;
  readonly now?: () => number;
  /** 受控沙盒 sidecar 地址（与主鱼五件套同源取 SANDBOX_URL）；缺省时子代理不挂五件套基座。 */
  readonly sandboxUrl?: string;
  /** 测试桩：替代按 sandboxUrl 现建的 HTTP 客户端。 */
  readonly sandboxClient?: SandboxClient;
  /** 辅助联网搜索 `search`（反查中文译名 → EH tag）：DeepSeek Search 凭据，与主鱼 search 工具 / 新闻模块同源取 auth.json；缺省即无搜索能力。 */
  readonly searchKey?: string;
  /** `search(scope="global")` 的外网 Google 通道（Gemini）；缺省时外网搜索按 isError 回子代理。 */
  readonly geminiSearch?: GeminiSearchConfig;
  /** `search` 内核的境外请求代理；缺省由内核按配置走直连。 */
  readonly xSearchProxy?: string;
  /** `saucenao` 以图反查凭据（auth.json 的 `saucenao.key`，与 searchKey 同源取法）；缺省即无反查能力，子代理执行期按 isError 回未配置。 */
  readonly sauceNaoKey?: string;
}

/**
 * 执行 `/eh` 闸前直通命令：单飞 → 直调 runEhSubagent（带引用上下文）→ 过滤未核验外链与内部路径 → outbox 直发文本、导出文件与封面图。
 */
export async function runEhCommand(input: EhCommandInput, deps: EhCommandDeps): Promise<string> {
  const { msg, conv, command, signal } = input;
  if (signal?.aborted) return "[eh-aborted]";

  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const now = deps.now ?? Date.now;
  const runId = randomUUID();
  const jobId = `cmd-eh-${runId}`;
  const outboxKeyBase = `${msg.chatKey}:${msg.messageId ?? runId}`;
  // 引用续做：被引原文不并进 task，独立成引用上下文（原文 / 候选 EH 链接 / 引用图）交给子代理
  const quotedContext = buildEhQuotedContext(msg.quoted);
  // 本条附图（发图配命令 / 纯图 + /eh）：安全形状的 inbound/* 传给子代理反查出处或按需导入
  const ownImages = extractOwnEhImages(msg);
  const startedAt = now();
  console.log(`[fish] /eh start chatKey=${msg.chatKey} jobId=${jobId} quoted=${quotedContext ? 1 : 0} images=${ownImages.length}`);

  const replyText = async (text: string, key: string): Promise<string> => {
    await fish.enqueue(conv.id, {
      items: [text],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key,
    });
    await deps.drainLoop();
    return text;
  };
  const done = (status: string, extra = ""): void => {
    console.log(`[fish] /eh done chatKey=${msg.chatKey} jobId=${jobId} status=${status} ms=${now() - startedAt}${extra}`);
  };

  // 纯 `/eh`（不带文字）但本条消息或被引消息带了可用图片：不回用法，自动改按缺省以图反查任务处理；既没文字又没图才回用法说明
  const hasImages = ownImages.length > 0 || (quotedContext?.images?.length ?? 0) > 0;
  const task = "task" in command ? command.task : DEFAULT_IMAGE_TASK;
  const url = "url" in command ? command.url : undefined;
  if ("usage" in command && !hasImages) {
    done("usage");
    return replyText(requireMessage(messages, "cmd_eh_usage"), `cmd-eh-usage:${outboxKeyBase}`);
  }
  if ("tooLong" in command) {
    done("too_long");
    return replyText(
      renderPromptMessage(messages, "cmd_eh_task_long", {
        max: String(EH_DISPATCH_TASK_MAX),
      }),
      `cmd-eh-long:${outboxKeyBase}`,
    );
  }
  if (deps.browserEnabled?.() === false) {
    done("disabled");
    return replyText(requireMessage(messages, "cmd_eh_disabled"), `cmd-eh-disabled:${outboxKeyBase}`);
  }
  const candidates = deps.ehChainOf?.(msg.chatKey) ?? [];
  if (!deps.models || candidates.length === 0) {
    done("no_model");
    return replyText(requireMessage(messages, "cmd_eh_no_model"), `cmd-eh-nomodel:${outboxKeyBase}`);
  }

  const inFlight = deps.inFlight ?? defaultInFlight;
  if (inFlight.has(msg.chatKey)) {
    // 忙碌回执使用独立 runId 幂等键，绝不占用首任务的 cmd-eh:${outboxKeyBase}
    done("busy");
    return replyText(requireMessage(messages, "cmd_eh_busy"), `cmd-eh-busy:${msg.chatKey}:${runId}`);
  }
  inFlight.add(msg.chatKey);

  try {
    await fish.enqueue(conv.id, {
      items: [requireMessage(messages, "cmd_eh_working")],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key: `cmd-eh-work:${outboxKeyBase}`,
    });
    await deps.drainLoop();

    const bundle = cachedEhBundle(deps.agentsRoot ?? AGENTS_ROOT);
    const result = await (deps.runSubagent ?? runEhSubagent)({
      conversationId: String(conv.id),
      chatKey: msg.chatKey,
      jobId,
      task,
      ...(url !== undefined ? { url } : {}),
      ...(quotedContext !== undefined ? { quotedContext } : {}),
      ...(ownImages.length > 0 ? { images: ownImages } : {}),
      signal: signal ?? new AbortController().signal,
      deps: {
        prompts: { ...fish.prompts, messages: withSubagentMessagesTable(fish.prompts.messages) },
        mediaRoot: deps.mediaRoot,
        ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
        ...(deps.browserEnabled ? { browserEnabled: deps.browserEnabled } : {}),
        ...(deps.ehFetch ? { ehFetch: deps.ehFetch } : {}),
        ...(deps.sandboxUrl !== undefined ? { sandboxUrl: deps.sandboxUrl } : {}),
        ...(deps.sandboxClient ? { sandboxClient: deps.sandboxClient } : {}),
        ...(deps.searchKey !== undefined ? { searchKey: deps.searchKey } : {}),
        ...(deps.geminiSearch ? { geminiSearch: deps.geminiSearch } : {}),
        ...(deps.xSearchProxy !== undefined ? { xSearchProxy: deps.xSearchProxy } : {}),
        ...(deps.sauceNaoKey !== undefined ? { sauceNaoKey: deps.sauceNaoKey } : {}),
        react: () => {},
      },
      systemPrompt: bundle.systemPrompt,
      specs: bundle.tools,
      models: deps.models,
      ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
      candidates,
    });

    if (result.outcome.usage.length > 0) {
      deps.recordUsage?.(msg.chatKey, result.outcome.usage, "subagent:eh:cmd");
    }

    if (signal?.aborted) return "[eh-aborted]";

    if (result.outcome.status !== "ok") {
      const reasonRaw = result.failure ?? result.outcome.error ?? "";
      const safeReason = filterDirectEhLinks(cleanUpstreamText(reasonRaw, [], 300), []) || "未知错误";
      done("failed", ` fail=${cleanUpstreamText(safeReason, [], 60)}`);
      return replyText(
        renderPromptMessage(messages, "cmd_eh_failed", { reason: safeReason }),
        `cmd-eh:${outboxKeyBase}`,
      );
    }

    // 导出文件先过共享出口围栏（src/subagents/eh/outbound-files.ts：越界 / 禁区 / 非白名单类型 / 超限的不入队，避免 drain 静默丢弃），去重后最多直发 DIRECT_FILE_MAX 个
    const filePaths = filterOutboundFiles(result.filePaths, {
      mediaRoot: deps.mediaRoot,
      ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
      chatKey: msg.chatKey,
    });
    // 已导出文件（zip 等）就只发文件 + 正文：不再把 eh/… 原始抓取页逐张刷进群；没导出文件照旧发最多 DIRECT_MEDIA_MAX 张图
    const mediaPaths = filePaths.length > 0 ? [] : result.outcome.mediaPaths.slice(0, DIRECT_MEDIA_MAX);
    // 剥离内部路径时传入截断与图文互斥前的全量产物路径，避免超限文件或被互斥清空的 mediaPaths 泄漏进正文
    let cleanedText = cleanDirectBody(result.outcome.summary, result.outcome.verifiedUrls, [
      ...result.filePaths,
      ...result.outcome.mediaPaths,
    ]);
    // 加密压缩包机械兜底补齐解压密码：即使子代理正文漏写，宿主在发文件前也必然把密码一并报告给用户
    if (result.filePasswords && filePaths.length > 0) {
      const missing = filePaths
        .map((rel) => ({ rel, pwd: result.filePasswords?.[rel] }))
        .filter((item): item is { rel: string; pwd: string } => Boolean(item.pwd) && !cleanedText.includes(item.pwd!));
      if (missing.length > 0) {
        const uniquePwds = [...new Set(missing.map((m) => m.pwd))];
        const note = uniquePwds.length === 1
          ? `解压密码：${uniquePwds[0]}`
          : `解压密码：${missing.map((m) => `${m.rel.replace(/^eh\/\d{13}-[0-9a-f]{8}-/, "")} → ${m.pwd}`).join("；")}`;
        cleanedText = cleanedText ? `${cleanedText}\n${note}` : note;
      }
    }
    if (!cleanedText && mediaPaths.length === 0 && filePaths.length === 0) {
      done("empty", ` steps=${result.outcome.steps}`);
      return replyText(requireMessage(messages, "cmd_eh_empty"), `cmd-eh:${outboxKeyBase}`);
    }

    if (cleanedText) {
      await fish.enqueue(conv.id, {
        items: [cleanedText],
        quote: true,
        ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
        quoteForce: true,
        at: now(),
        key: `cmd-eh:${outboxKeyBase}`,
      });
    }
    for (const payload of buildOutboundFilePayloads(filePaths, { keyPrefix: `cmd-eh-file:${outboxKeyBase}`, at: now() })) {
      await fish.enqueue(conv.id, payload);
    }
    for (let i = 0; i < mediaPaths.length; i += 1) {
      await fish.enqueue(conv.id, {
        items: [],
        media: mediaPaths[i]!,
        quote: false,
        at: now(),
        key: `cmd-eh-media:${outboxKeyBase}:${i}`,
      });
    }
    await deps.drainLoop();
    done("ok", ` steps=${result.outcome.steps} media=${result.outcome.mediaPaths.length} files=${filePaths.length}`);
    return cleanedText || (filePaths.length > 0 ? "[eh-file]" : "[eh-media]");
  } finally {
    inFlight.delete(msg.chatKey);
  }
}
