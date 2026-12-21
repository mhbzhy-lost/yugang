/**
 * 标准五件套（read / write / edit / grep / bash）共享层 + 沙盒操作纯内核 execSandboxOpKernel
 * （2026-12-15 异步子代理 Wave 1 Task 4；2026-12-21 统一 Agent 沙盒基座）。
 *
 * 本文件是宿主与无网 sidecar 之间唯一的一层：
 *  - 作用域键（主鱼 `conv:<id>` / 子代理 `job:<agent>:<id>`）→ 匿名 sessionId 派生，不向 sidecar 暴露原始群号 / QQ 号；
 *  - 透明入站媒体懒同步 autoStageMediaForSandbox：文本里出现的媒体根相对引用（inbound/… 等）在 write / edit / bash
 *    前按原始字节写进会话工作区，同一引用每会话只同步一次；任何失败静默跳过，绝不中断主流程；
 *  - 成品提取 exportSandboxFileToMedia：把沙盒里的产物按原始字节原子落到 <mediaRoot>/sandbox/ 供 say_media / look；
 *  - 作用域销毁 destroySandboxScope：独立 5s 超时、409 session_busy 退避重试 1 次、绝不抛错；
 *  - 纯内核 execSandboxOpKernel：参数校验（失败不触达 sidecar）→ 调 sidecar → 错误映射与回执渲染，不读 LiveDoc、不碰 api。
 *
 * 内核不读 LiveDoc、不碰 api：主鱼由各 create*Tool 传作用域键 / resolveSandboxClient(deps) 后薄调用；异步子代理
 * 传自己的作用域键与客户端直接复用，校验、错误映射、import 的宿主侧封禁（凭据 / 备份 / 伪文件系统 / 跨群 DATA_HOME /
 * 草稿区，词法 + realpath 双侧小写折叠硬封禁；非主人触发的来源只认媒体根内相对路径、绝对路径硬拒）与 export 的
 * 原子落盘只有这一份实现。
 *
 * 过渡期（Task 5 删除旧 sandbox_* 包前）：`"import"` / `"export"` / `"exec"` 旧分支与 `sandbox_*` 回执 key 兜底仍保留。
 *
 * 平铺 `.ts` 不构成工具包（manifest 扫描只认子目录，参照 `fs-shared.ts` / `say-shared.ts` / `kernel-scope.ts`）。
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { AUTH_PATH, BROWSER_MEDIA_ROOT, DATA_HOME, MEDIA_ROOT, REPO_ROOT } from "../paths.ts";
import { createSandboxClient, SandboxClientError, type SandboxClient } from "../sandbox/client.ts";
import type { KernelTextOutput } from "./kernel-scope.ts";
import { isBlockedRepoPath, isTriggeredByMaster, SAND_ROOT, type MasterGateDeps } from "./fs-shared.ts";
import type { RoundTrigger, ToolPackageDeps } from "./types.ts";

/**
 * 宿主侧对 sandbox_import / sandbox_export 单文件大小的安全封顶（硬上限，防宿主 OOM）。
 * 与 src/sandbox/policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐：单文件上限的事实源是 sidecar 的
 * `limits.maxImportBytes`（缺省 16 MiB，可配到 64 MiB），宿主不再重复硬编码一个更小的值。
 */
export const SANDBOX_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;

// =====================================================================================
// 作用域键与匿名 sessionId
// =====================================================================================

/** 标准五件套工具名（= src/tools/<name>/ 包名 = 内核 op 名）；task 媒体引用与子代理工具表按此对齐。 */
export const BASE_SANDBOX_TOOL_NAMES = Object.freeze(["read", "write", "edit", "grep", "bash"] as const);
export type BaseSandboxToolName = (typeof BASE_SANDBOX_TOOL_NAMES)[number];

/** 主鱼会话作用域键：一群一 Conversation 一工作区，`/new` 开新会话即新作用域。 */
export function mainSandboxScopeOf(conversationId: ConversationId | string): string {
  return `conv:${String(conversationId)}`;
}

/** 子代理任务作用域键：每个 Clean 多轮任务独立工作区，任务结束即销毁。 */
export function subagentSandboxScopeOf(agentName: string, runId: string): string {
  return `job:${agentName}:${runId}`;
}

/** 由作用域键派生匿名 32 位小写十六进制 sessionId，不向 sidecar 暴露原始群号/QQ 号。 */
export function sandboxSessionIdOf(scopeKey: ConversationId | string): string {
  return createHash("sha256").update(String(scopeKey)).digest("hex").slice(0, 32);
}

/**
 * `say_media` / `look` 入参的显式沙盒引用前缀：`"sandbox:out/chart.png"` 恒指当前会话沙盒内的相对路径
 * （即便媒体根下恰有同名文件也从沙盒取），不带前缀则本地优先、本地不存在才回退沙盒。
 * 注意与媒体根下真实存在的 `sandbox/<ts>-<hex>-<name>` 导出目录（无冒号）不是一回事。
 */
export const SANDBOX_REF_PREFIX = "sandbox:";

/** 剥除可选 `sandbox:` 前缀：返回规范化的沙盒内相对路径与是否显式指定沙盒。 */
export function splitSandboxRef(raw: string): { ref: string; explicit: boolean } {
  return raw.startsWith(SANDBOX_REF_PREFIX)
    ? { ref: raw.slice(SANDBOX_REF_PREFIX.length), explicit: true }
    : { ref: raw, explicit: false };
}

/** 优先使用注入的测试桩 sandboxClient；否则按 sandboxUrl 创建 HTTP 客户端；均缺失返回 undefined。 */
export function resolveSandboxClient(deps: ToolPackageDeps): SandboxClient | undefined {
  if (deps.sandboxClient) return deps.sandboxClient;
  const url = deps.sandboxUrl?.trim();
  if (!url) return undefined;
  return createSandboxClient({ baseUrl: url });
}

/** defineTool execute 里取本轮附图所需的最小 api 形状（LiveDoc 快照）。 */
interface RoundApi {
  readonly conversationId: string;
  readonly snapshot: (doc: unknown, id: string, context: unknown) => Promise<unknown>;
}

/**
 * 主鱼 execute 里取本轮附图（roundMediaRefsOf 围栏后的媒体根相对路径）：快照拿不到本轮时返回空数组——
 * 本轮附图同步只是锦上添花，拿不到不阻止 write / edit / bash 主流程。
 */
export async function sandboxRoundMediaRefs(
  deps: Pick<ToolPackageDeps, "roundMediaRefsOf">,
  api: RoundApi,
  context: unknown,
): Promise<readonly string[]> {
  const refsOf = deps.roundMediaRefsOf;
  if (!refsOf) return [];
  let round: unknown;
  try {
    const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
      | { run?: { inputs?: unknown[] } }
      | undefined;
    round = live?.run?.inputs?.[0];
  } catch {
    return [];
  }
  return refsOf(round) ?? [];
}

// =====================================================================================
// 透明入站媒体懒同步
// =====================================================================================

/** 文本里的媒体根相对引用：inbound / gen / eh / screenshots 下的单层文件名（与 say_media / look 的围栏口径一致）。 */
const MEDIA_REF_RE = /\b(?:inbound|gen|eh|screenshots)\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\b/;

/** 从一段文本里抽出全部媒体根相对引用（去重、保序）。 */
export function extractReferencedMediaPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(new RegExp(MEDIA_REF_RE.source, "g"))) {
    const ref = match[0];
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

/** 每会话最多记住多少个已同步引用（FIFO 淘汰最旧者）；上限按单会话工作区文件数封顶的量级设定。 */
const MAX_STAGED_PER_SESSION = 16;
/** 全进程最多记住多少个会话的同步记录（LRU 淘汰）。 */
const MAX_STAGED_SESSIONS = 256;
const stagedBySession = new Map<string, Set<string>>();

export interface StageMediaOptions {
  readonly client: SandboxClient | undefined;
  readonly scopeKey: string;
  readonly mediaRoot: string;
  /** 可能含媒体引用的文本（write 的 content / edit 的 newText / bash 的 command）。 */
  readonly texts?: readonly string[];
  /** 本轮附图（roundMediaRefsOf 围栏后的媒体根相对路径），与文本抽取结果合并。 */
  readonly extraRefs?: readonly string[];
  /** 显式传入的已同步集合（子代理任务级）；缺省用模块级每会话缓存。 */
  readonly staged?: Set<string>;
  readonly signal?: AbortSignal;
}

/**
 * 透明入站媒体懒同步：把文本 / 本轮附图里出现的媒体根相对引用按原始字节写进作用域工作区（路径与媒体根内一致）。
 *  - 同一引用每会话只同步一次（命中缓存零 writeBinary）；
 *  - 任何 SandboxImportError（文件不存在 / 封禁路径）静默跳过，不中断主流程；sidecar 不可用时提前结束；
 *  - 没有 client 时直接返回空（主操作的 unavailable 回执由内核统一给出）。
 * 返回本次真正同步成功的引用列表。
 */
export async function autoStageMediaForSandbox(options: StageMediaOptions): Promise<string[]> {
  const { client, scopeKey, mediaRoot, signal } = options;
  if (!client) return [];
  const sessionId = sandboxSessionIdOf(scopeKey);
  const done = options.staged ?? stagedSetOf(sessionId);
  const candidates = new Set<string>();
  for (const ref of options.extraRefs ?? []) {
    const normalized = normalizeImportSource(ref);
    if (MEDIA_REF_RE.test(normalized)) candidates.add(normalized);
  }
  for (const text of options.texts ?? []) {
    for (const ref of extractReferencedMediaPaths(text)) candidates.add(ref);
  }

  const stagedNow: string[] = [];
  for (const ref of candidates) {
    if (signal?.aborted) break;
    if (done.has(ref)) continue;
    try {
      // 永远按非主人档解析：只认媒体根内相对路径，绝对路径与 `..` 逃逸在触达 sidecar 之前就被封禁
      const { realPath } = resolveImportSource(ref, mediaRoot, false);
      const data = readBoundedRegularFile(realPath, MAX_SANDBOX_IMPORT_BYTES);
      await client.writeBinary({ sessionId, path: ref, data }, signal);
    } catch (err) {
      if (err instanceof SandboxClientError) {
        // sidecar 不可用：后续引用也必然失败，提前结束；其余 sidecar 侧拒绝（如配额）按引用跳过
        if (err.kind === "unavailable") break;
        continue;
      }
      if (err instanceof SandboxImportError) continue;
      throw err;
    }
    if (done.size >= MAX_STAGED_PER_SESSION) {
      const oldest = done.values().next().value;
      if (oldest !== undefined) done.delete(oldest);
    }
    done.add(ref);
    stagedNow.push(ref);
  }
  return stagedNow;
}

function stagedSetOf(sessionId: string): Set<string> {
  let set = stagedBySession.get(sessionId);
  if (set === undefined) {
    while (stagedBySession.size >= MAX_STAGED_SESSIONS) {
      const oldest = stagedBySession.keys().next().value;
      if (oldest === undefined) break;
      stagedBySession.delete(oldest);
    }
    set = new Set<string>();
    stagedBySession.set(sessionId, set);
  } else {
    // 刷新 LRU 顺序
    stagedBySession.delete(sessionId);
    stagedBySession.set(sessionId, set);
  }
  return set;
}

/** 测试用：清空模块级同步缓存。 */
export function resetStagedMediaCacheForTest(): void {
  stagedBySession.clear();
}

// =====================================================================================
// 成品提取与作用域销毁
// =====================================================================================

export interface SandboxExportToMediaOptions {
  readonly client: SandboxClient | undefined;
  readonly scopeKey: string;
  /** 沙盒内相对路径（可带 `sandbox:` 前缀）。 */
  readonly sandboxPath: string;
  readonly mediaRoot: string;
  readonly signal?: AbortSignal;
}

/**
 * 把沙盒里的一个文件按原始字节原子写到 <mediaRoot>/sandbox/<ts>-<rand6>-<安全名>，返回媒体根相对路径与字节数。
 * 以下情形返回 undefined（不是可导出的文件，调用方按普通媒体引用继续处理）：
 *  - 路径结构非法（绝对路径 / `..` / 反斜杠 / 以 / 结尾）；
 *  - 首段为 browser / meme-inbox（出口围栏目录，防经沙盒洗白）；
 *  - basename 不符合 SAFE_EXPORT_NAME_RE；
 *  - sidecar 报 not_found / bad_path（文件不存在或是目录）。
 * 宿主侧仍按 MAX_SANDBOX_EXPORT_BYTES 兜底一次，超限抛错且不落盘。
 */
export async function exportSandboxFileToMedia(
  options: SandboxExportToMediaOptions,
): Promise<{ relMediaPath: string; bytes: number } | undefined> {
  const { client, scopeKey, mediaRoot, signal } = options;
  if (!client) return undefined;
  const sessionId = sandboxSessionIdOf(scopeKey);
  const raw = typeof options.sandboxPath === "string" ? options.sandboxPath.trim().replace(/^sandbox:/, "") : "";
  let path: string;
  try {
    path = validateExportPath(raw);
  } catch {
    return undefined;
  }
  const firstSegment = path.split("/")[0] ?? "";
  if (firstSegment === "browser" || firstSegment === "meme-inbox") return undefined;
  const safeName = basename(path);
  if (!SAFE_EXPORT_NAME_RE.test(safeName)) return undefined;

  let res: { readonly data: Buffer; readonly bytes: number };
  try {
    res = await client.readBinary({ sessionId, path }, signal);
  } catch (err) {
    if (err instanceof SandboxClientError && (err.remoteCode === "not_found" || err.remoteCode === "bad_path")) {
      return undefined;
    }
    throw err;
  }
  if (res.data.byteLength > MAX_SANDBOX_EXPORT_BYTES || res.bytes > MAX_SANDBOX_EXPORT_BYTES) {
    throw new Error("sandbox_export_too_big");
  }
  const outName = `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}`;
  try {
    writeExportedFile(join(mediaRoot, EXPORT_DIR), outName, res.data);
  } catch {
    throw new Error("sandbox_export_failed");
  }
  return { relMediaPath: `${EXPORT_DIR}/${outName}`, bytes: res.bytes };
}

/** destroy 的独立超时：不复用调用方可能已 aborted 的 signal。 */
const DESTROY_TIMEOUT_MS = 5_000;
/** 遇 409 session_busy 的退避时长与最大重试次数。 */
const DESTROY_BUSY_BACKOFF_MS = 250;
const DESTROY_MAX_ATTEMPTS = 2;

/**
 * 销毁一个作用域的沙盒会话（目录 + UID 槽位一并回收）并清掉其同步缓存。
 * 绝不抛错：sidecar 不可用 / 超时 / 两次仍 busy 一律返回 false（下一次调用或 TTL 回收兜底）。
 * 每次尝试都用独立 5s 超时 signal；调用方 signal 若已 aborted 则忽略（销毁是清理动作，不随本轮取消）。
 */
export async function destroySandboxScope(
  client: SandboxClient | undefined,
  scopeKey: string,
  signal?: AbortSignal,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  const sessionId = sandboxSessionIdOf(scopeKey);
  stagedBySession.delete(sessionId);
  if (!client?.destroy) return false;
  const base = signal && !signal.aborted ? signal : undefined;
  for (let attempt = 1; attempt <= DESTROY_MAX_ATTEMPTS; attempt += 1) {
    const timeout = AbortSignal.timeout(DESTROY_TIMEOUT_MS);
    const combined = base === undefined ? timeout : AbortSignal.any([base, timeout]);
    try {
      const res = await client.destroy({ sessionId }, combined);
      return res.destroyed;
    } catch (err) {
      const busy = err instanceof SandboxClientError && err.status === 409 && err.remoteCode === "session_busy";
      if (busy && attempt < DESTROY_MAX_ATTEMPTS) {
        await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, DESTROY_BUSY_BACKOFF_MS));
        continue;
      }
      onError?.(err);
      return false;
    }
  }
  return false;
}

// =====================================================================================
// args 静态类型：各工具的 schema.json 一一对应；运行时 Schema 只有 manifest 那一份
// =====================================================================================

export interface SandboxReadArgs { path: string; startLine?: number; endLine?: number }
export interface SandboxWriteArgs { path: string; content: string }
export interface SandboxEditArgs { path: string; oldText: string; newText: string; replaceAll?: boolean }
export interface SandboxExecArgs { command: string; files?: { name: string; content: string }[]; timeoutSeconds?: number }
/** bash（主鱼五件套）：只收 command 与 timeoutSeconds，不暴露 files（脚本用 write 落盘后 python3 运行）。 */
export interface SandboxBashArgs { command: string; timeoutSeconds?: number }
export interface SandboxGrepArgs { pattern: string; path?: string; isRegex?: boolean; maxMatches?: number }
export interface SandboxImportArgs { source: string; dest?: string }
export interface SandboxExportArgs { path: string; name?: string }

// =====================================================================================
// import 宿主侧封禁与有界读取（原 sandbox_import/tool.ts，原样迁入；对外符号经 sandbox_import/tool.ts 复导出）
// =====================================================================================

/** 宿主侧单文件安全封顶：与 policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐；真正的单文件上限由 sidecar 的 limits.maxImportBytes 裁定。 */
export const MAX_SANDBOX_IMPORT_BYTES = SANDBOX_MAX_TRANSFER_BYTES;
const READ_CHUNK_BYTES = 64 * 1024;
/** 绝对路径封禁根（词法 / realpath 两种写法都封，与调用方身份无关）：
 *  - 伪文件系统 /proc /sys /dev /run/secrets：读到的不是文件内容而是内核状态；
 *  - 鱼的草稿区 /tmp/yugang：主人专属 fs write 的唯一可写处，里面是主人写给鱼的草稿，任何调用方（含主人）都不得把它
 *    导入会话沙盒——沙盒导出可经 say_media 流进群聊。 */
const BLOCKED_ABSOLUTE_ROOTS: readonly string[] = ["/proc", "/sys", "/dev", "/run/secrets", SAND_ROOT];

type ImportFailureKey =
  | "sandbox_import_blocked"
  | "sandbox_import_missing"
  | "sandbox_import_not_file"
  | "sandbox_import_too_big"
  | "sandbox_import_dest"
  | "sandbox_import_failed";

/** 导入过程中的可预期失败：只携带回执 key，不带宿主路径。 */
class SandboxImportError extends Error {
  readonly key: ImportFailureKey;
  constructor(key: ImportFailureKey) {
    super(key);
    this.name = "SandboxImportError";
    this.key = key;
  }
}

/** 去首尾空白、可选的方括号包裹与可选的「图片 / 图片#N」前缀（`[图片#1 inbound/xxx.jpg]` → `inbound/xxx.jpg`）。 */
export function normalizeImportSource(raw: string): string {
  let source = raw.trim();
  const wrapped = /^\[(.*)\]$/s.exec(source);
  if (wrapped) source = wrapped[1]!.trim();
  return source.replace(/^图片(?:#\d+)?\s+/, "").trim();
}

/** 双侧统一小写折叠：macOS / OrbStack 默认大小写不敏感文件系统下 `.ENV`、`Var/ClipProxyAPI` 与小写原形指向同一文件。 */
const fold = (path: string): string => path.toLowerCase();

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * 「尽可能解算」的 realpath：路径本身可解析就取 realpath；否则取最深已存在祖先的 realpath 再拼上尚不存在的尾段。
 * var/ 或仓库根含符号链接（含 macOS 的 firmlink）时，根的两种写法（词法 / 真实）都能被枚举到。
 */
function realish(path: string): string | null {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    const real = realPathOrNull(current);
    if (real !== null) return tail.length === 0 ? real : resolve(real, ...tail);
    const parent = dirname(current);
    if (parent === current) return null;
    tail.unshift(basename(current));
    current = parent;
  }
}

/** 根的全部写法（词法 + 尽可能解算的 realpath），保留原大小写，比较时再折叠。 */
function rootVariants(root: string): string[] {
  const lexical = resolve(root);
  const variants = [lexical];
  const real = realish(lexical);
  if (real !== null && real !== lexical) variants.push(real);
  return variants;
}

/** 封禁判定依赖的全部根：运行时由 defaultImportRoots 给出，测试可注入含符号链接的替身根。 */
export interface ImportPathRoots {
  readonly repoRoot: string;
  readonly dataHomes: readonly string[];
  readonly authPath: string;
  /** 允许取文件的唯一媒体根。 */
  readonly mediaRoot: string;
  /** 媒体根内也不得取的出口围栏目录（browser/ 截屏、meme-inbox/ 待收）。 */
  readonly fencedMediaDirs: readonly string[];
}

export function defaultImportRoots(mediaRoot?: string): ImportPathRoots {
  const media = resolve(mediaRoot ?? MEDIA_ROOT);
  return {
    repoRoot: REPO_ROOT,
    dataHomes: [DATA_HOME, resolve(REPO_ROOT, "var")],
    authPath: AUTH_PATH,
    mediaRoot: media,
    // BROWSER_MEDIA_ROOT 可被环境变量改写，与 <mediaRoot>/browser 一并列入
    fencedMediaDirs: [BROWSER_MEDIA_ROOT, resolve(media, "browser"), resolve(media, "meme-inbox")],
  };
}

/**
 * 外部文件是否禁止导入沙盒。对 `resolve(fullPath)` 与其尽可能解算的 realpath 逐条判定：
 *   1. 绝对路径封禁根：伪文件系统 /proc /sys /dev /run/secrets 与草稿区 /tmp/yugang；
 *   2. isBlockedRepoPath 基线（.env / .env.*、config/ 下的 auth.json* 与 *.bak*、.git、node_modules、.trash、.pi、
 *      var/cliproxyapi、var/browser-profiles、var/wechat、BROWSER_PROFILES_ROOT、WECHAT_STATE_DIR），
 *      以仓库根的词法 / 真实两种写法、原样与小写折叠各判一次；
 *   3. 小写折叠的凭据与备份形态：basename 以 .env 开头；位于 config/ 目录下且 basename 为 auth.json* 或 .auth.*.tmp，
 *      或与 AUTH_PATH（含 .bak* 后缀）同形；位于仓库根 / 数据根内且 basename 匹配 .bak 或 .bak-*；
 *   4. 媒体根内的出口围栏目录：browser/（BROWSER_MEDIA_ROOT）与 meme-inbox/，防经 sandbox_import → sandbox_export
 *      洗白成 sandbox/* 绕过 say_media / look 的围栏；
 *   5. 跨群隔离：落在 DATA_HOME 或 <仓库根>/var 内（含其真实路径写法）却不属于允许的媒体根。
 * 每个判定根（仓库根 / 数据根 / AUTH_PATH / 媒体根 / 围栏目录）都同时取词法与真实两种写法。
 */
export function isBlockedImportPath(fullPath: string, mediaRoot?: string): boolean {
  return isBlockedImportPathWithRoots(fullPath, defaultImportRoots(mediaRoot));
}

export function isBlockedImportPathWithRoots(fullPath: string, roots: ImportPathRoots): boolean {
  const lexical = resolve(fullPath);
  const candidates = new Set<string>([lexical]);
  const real = realish(lexical);
  if (real !== null) candidates.add(real);

  const repoRaw = rootVariants(roots.repoRoot);
  const repo = repoRaw.map(fold);
  const dataHomes = [...new Set(roots.dataHomes.flatMap(rootVariants))].map(fold);
  const authPaths = rootVariants(roots.authPath).map(fold);
  const allowedMedia = rootVariants(roots.mediaRoot).map(fold);
  const fenced = [...new Set(roots.fencedMediaDirs.flatMap(rootVariants))].map(fold);
  const blockedAbsolute = [...new Set(BLOCKED_ABSOLUTE_ROOTS.flatMap(rootVariants))].map(fold);

  for (const candidate of candidates) {
    const path = fold(candidate);
    const name = basename(path);
    const dirSegments = path.split(sep).filter((segment) => segment.length > 0).slice(0, -1);

    if (blockedAbsolute.some((blockedRoot) => isInside(path, blockedRoot))) return true;
    if (repoRaw.some((root) => isBlockedRepoPath(root, candidate))) return true;
    if (repo.some((root) => isBlockedRepoPath(root, path))) return true;

    if (name.startsWith(".env")) return true;
    if (authPaths.some((auth) => path === auth || path.startsWith(auth + "."))) return true;
    if (dirSegments.includes("config") && (name.startsWith("auth.json") || /^\.auth\..+\.tmp$/.test(name))) return true;
    const underRepoOrData = repo.some((root) => isInside(path, root)) || dataHomes.some((home) => isInside(path, home));
    if (underRepoOrData && /\.bak(?:-|$)/.test(name)) return true;

    if (fenced.some((dir) => isInside(path, dir))) return true;

    const insideDataHome = dataHomes.some((home) => isInside(path, home));
    if (insideDataHome && !allowedMedia.some((root) => isInside(path, root))) return true;
  }
  return false;
}

/** OS 错误 → 回执 key：不存在 / 不可读 / 链接环按 missing 处理（不泄露宿主上是否存在），其余按 failed。 */
function osErrorKey(err: unknown): ImportFailureKey {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EACCES" || code === "EPERM") {
    return "sandbox_import_missing";
  }
  return "sandbox_import_failed";
}

/**
 * 有界读取普通文件：O_NOFOLLOW 拒绝最终分量的符号链接，O_NONBLOCK 让 FIFO 等在 open 阶段不阻塞，
 * fstat 先按 size 预检，再按 64 KiB 分块读取并在累计超过 maxBytes 时立即中止。
 */
function readBoundedRegularFile(realPath: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    throw new SandboxImportError(osErrorKey(err));
  }
  try {
    let st;
    try {
      st = fstatSync(fd);
    } catch (err) {
      throw new SandboxImportError(osErrorKey(err));
    }
    if (!st.isFile()) throw new SandboxImportError("sandbox_import_not_file");
    if (st.size > maxBytes) throw new SandboxImportError("sandbox_import_too_big");

    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      let n: number;
      try {
        n = readSync(fd, chunk, 0, chunk.length, null);
      } catch (err) {
        throw new SandboxImportError(osErrorKey(err));
      }
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new SandboxImportError("sandbox_import_too_big");
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** 词法存在性（含悬空符号链接）；不跟随、不读内容。 */
function lexicallyExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析来源，两档身份：
 *   • 非主人（群友、子代理、身份未知的调用方，fail closed）：绝对路径一律封禁、不探测存在性；相对路径只认媒体根——
 *     词法解算不得经 `..` 逃出媒体根，realpath（叶子 / 中间目录符号链接）也必须落在媒体根内，不回退仓库根；
 *   • 主人（内核亲自核对 trigger）：绝对路径只看自身；相对路径依次看媒体根与仓库根。
 * 每个候选先封禁校验再探存在性，命中后取 realpath 复核一次。
 *
 * 跨群 fail-closed：相对名在允许根下都找不到时，若它恰好指向一个真实存在的非媒体 DATA_HOME 文件
 * （如裸写的 fish.db、chatlog/2026-12-09.jsonl、workspace/...），按封禁回执而不是「不存在」——
 * 导入永远不从 DATA_HOME 取文件，这里只决定回执措辞。
 */
function resolveImportSource(source: string, mediaRoot: string, privileged: boolean): { candidate: string; realPath: string } {
  const absolute = isAbsolute(source);
  // 非主人：绝对路径硬拒，不区分是否落在媒体根内，也不探测存在性
  if (absolute && !privileged) throw new SandboxImportError("sandbox_import_blocked");
  const mediaCandidate = resolve(mediaRoot, source);
  const mediaRoots = rootVariants(mediaRoot).map(fold);
  const insideMedia = (path: string): boolean => mediaRoots.some((root) => isInside(fold(path), root));
  // 非主人：相对路径经 `..` 逃出媒体根同样封禁
  if (!privileged && !insideMedia(mediaCandidate)) throw new SandboxImportError("sandbox_import_blocked");
  const lexical = absolute ? [resolve(source)] : privileged ? [mediaCandidate, resolve(REPO_ROOT, source)] : [mediaCandidate];
  let sawBlocked = false;

  for (const candidate of new Set(lexical)) {
    if (isBlockedImportPath(candidate, mediaRoot)) {
      sawBlocked = true;
      continue;
    }
    if (!lexicallyExists(candidate)) continue;
    const realPath = realPathOrNull(candidate);
    if (realPath === null) continue;
    if (isBlockedImportPath(realPath, mediaRoot)) {
      sawBlocked = true;
      continue;
    }
    // 非主人：符号链接指向媒体根外（草稿区、他群数据、宿主任意文件）同样封禁
    if (!privileged && !insideMedia(realPath)) {
      sawBlocked = true;
      continue;
    }
    return { candidate, realPath };
  }

  if (!absolute) {
    const shadowBlocked = [resolve(DATA_HOME, source), resolve(REPO_ROOT, "var", source)].some(
      (path) => lexicallyExists(path) && isBlockedImportPath(path, mediaRoot),
    );
    if (shadowBlocked) sawBlocked = true;
    if (!privileged) {
      // 非主人没有仓库根回退：仓库根下同名的敏感形态按封禁（与存在性无关），真实存在的普通仓库文件同样不可导入
      const repoCandidate = resolve(REPO_ROOT, source);
      if (isBlockedImportPath(repoCandidate, mediaRoot) || lexicallyExists(repoCandidate)) sawBlocked = true;
    }
  }
  throw new SandboxImportError(sawBlocked ? "sandbox_import_blocked" : "sandbox_import_missing");
}

/**
 * 沙盒工作区内的相对路径合法性：非空、不以 `/` 结尾、每个分段都非空白且不以 `.` 开头
 * （一并拒绝 `.` / `..` 分段与任意嵌套层的隐藏段，如 `images/`、`./a.png`、`images/.hidden.png`），
 * 且不含绝对路径、反斜杠、NUL 与控制字符。
 */
export function isValidImportDest(dest: string): boolean {
  const segments = dest.split("/");
  return (
    dest.length > 0 &&
    !isAbsolute(dest) &&
    !dest.endsWith("/") &&
    !dest.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(dest) &&
    segments.every((segment) => segment.trim().length > 0 && !segment.startsWith("."))
  );
}

/** 显式给出的 dest：去空白后必须是合法的沙盒内相对路径（不再静默规范化，原样交给 sidecar）。 */
function validateExplicitDest(dest: string): string {
  const trimmed = dest.trim();
  if (!isValidImportDest(trimmed)) {
    throw new SandboxImportError("sandbox_import_dest");
  }
  return trimmed;
}

/** 缺省 dest：取来源文件名（单段），拒绝空名、`.`、`..` 与点开头的隐藏名。 */
function defaultImportDest(sourceName: string): string {
  const name = sourceName.trim();
  if (!isValidImportDest(name) || name.includes("/")) {
    throw new SandboxImportError("sandbox_import_dest");
  }
  return name;
}

function importFailureMessage(messages: Record<string, string>, err: SandboxImportError): string {
  switch (err.key) {
    case "sandbox_import_blocked":
      return messages["sandbox_import_blocked"] ?? "这个文件不允许导入沙盒";
    case "sandbox_import_missing":
      return messages["sandbox_import_missing"] ?? "要导入的外部文件不存在或不可读";
    case "sandbox_import_not_file":
      return messages["sandbox_import_not_file"] ?? "要导入的来源不是普通文件";
    case "sandbox_import_too_big":
      return messages["sandbox_import_too_big"] ?? "要导入的文件过大";
    case "sandbox_import_dest":
      return messages["sandbox_import_dest"] ?? "dest 不合法";
    default:
      return messages["sandbox_import_failed"] ?? "导入沙盒文件失败";
  }
}


// =====================================================================================
// export 宿主侧校验与原子落盘（原 sandbox_export/tool.ts，原样迁入）
// =====================================================================================

/** 宿主侧单文件安全封顶：与 policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐；真正的单文件上限由 sidecar 的 limits.maxImportBytes 裁定。 */
export const MAX_SANDBOX_EXPORT_BYTES = SANDBOX_MAX_TRANSFER_BYTES;
/** 导出文件名：字母或数字开头，仅字母数字与 `._-`，最长 96 字符（不含随机前缀）。 */
export const SAFE_EXPORT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
/** 媒体根下的导出目录（相对媒体根），回执给出的就是 `sandbox/<文件名>`。 */
const EXPORT_DIR = "sandbox";

/** path 结构校验：非空、相对、不含 `..`/`.` 分段、反斜杠、NUL，且以文件名结尾（真正的围栏在 sidecar）。 */
function validateExportPath(raw: string): string {
  const path = typeof raw === "string" ? raw.trim() : "";
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.endsWith("/") ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment === ".")
  ) {
    throw new Error("sandbox_export_path");
  }
  return segments.join("/");
}

/** name：显式给出则去空白后校验，缺省取 path 的 basename；只接受安全单段文件名。 */
function resolveExportName(rawName: string | undefined, path: string): string {
  const candidate = (typeof rawName === "string" ? rawName.trim() : basename(path)).trim();
  if (!SAFE_EXPORT_NAME_RE.test(candidate)) {
    throw new Error("sandbox_export_name");
  }
  return candidate;
}

/** 原子落盘：先写同目录临时文件再 rename；任一步失败都清掉临时文件，不留半成品。 */
function writeExportedFile(dir: string, outName: string, data: Buffer): void {
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.sb-export-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, join(dir, outName));
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}


// =====================================================================================
// 纯内核：五件套 + 过渡期 sandbox_* 旧操作
// =====================================================================================

export type SandboxOp = "read" | "write" | "edit" | "exec" | "bash" | "grep" | "import" | "export";

export interface SandboxOpArgs {
  read: SandboxReadArgs;
  write: SandboxWriteArgs;
  edit: SandboxEditArgs;
  exec: SandboxExecArgs;
  bash: SandboxBashArgs;
  grep: SandboxGrepArgs;
  import: SandboxImportArgs;
  export: SandboxExportArgs;
}

export interface SandboxKernelInput<Op extends SandboxOp> {
  args: SandboxOpArgs[Op];
  /** 作用域键（主鱼 = mainSandboxScopeOf(api.conversationId)；子代理 = subagentSandboxScopeOf(...)），派生沙盒 sessionId。 */
  conversationId: ConversationId | string;
  /** 沙盒客户端；undefined = 服务不可用（抛 <op>_unavailable，fail closed，不触达 sidecar）。 */
  client: SandboxClient | undefined;
  /** 工具回执文案（deps.prompts.messages，已并入 TOOL.md 的 messages.json）。 */
  messages: Record<string, string>;
  /** 仅 bash（透明入站媒体懒同步的媒体根）/ import（来源解析根之一）/ export（落盘根）需要。 */
  mediaRoot?: string;
  /** 仅 bash：本轮附图（roundMediaRefsOf 围栏后的媒体根相对路径），与 command 文本里的引用一并懒同步。 */
  mediaRefs?: readonly string[];
  /** 仅 import：调用者身份；缺省（子代理工具面）按非主人处理（fail closed）——绝对路径与媒体根外的相对路径一律拒绝。 */
  importer?: SandboxImporterIdentity;
  signal?: AbortSignal;
}

/** sandbox_import 的调用者身份：由内核亲自机械核对主人（isTriggeredByMaster），调用方声称不算数。 */
export interface SandboxImporterIdentity {
  /** 本轮触发：主鱼 = 快照里的本轮 trigger；子代理 = 任务所属轮的 trigger。undefined / subagent_result 回注轮一律非主人。 */
  trigger: RoundTrigger | undefined;
  /** 主人身份闸依赖（master / masters / chatKeyOf）。 */
  gate: MasterGateDeps;
}

/** 只有内核按 trigger 核对为主人的调用方才享有主人档；没传身份（子代理工具面不传）一律非主人，fail closed。 */
function privilegedImporter(input: SandboxKernelInput<"import">): boolean {
  const importer = input.importer;
  return importer !== undefined && isTriggeredByMaster(importer.gate, input.conversationId, importer.trigger);
}

const FILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const EXEC_MAX_COMMAND_BYTES = 32_768;
const EXEC_DEFAULT_TIMEOUT_MS = 10_000;
const EXEC_MAX_TIMEOUT_SECONDS = 20;

/** 各操作的「服务不可用」文案 key：必须写字面量（prompt 死文案审查按字面量统计 messages[...] 引用，不能拼 key）。
 *  过渡期五件套的新 key 优先，旧 sandbox_* 包的 key 兜底。 */
function unavailableMessage(op: SandboxOp, messages: Record<string, string>): string | undefined {
  switch (op) {
    case "read": return messages["read_unavailable"] ?? messages["sandbox_read_unavailable"];
    case "write": return messages["write_unavailable"] ?? messages["sandbox_write_unavailable"];
    case "edit": return messages["edit_unavailable"] ?? messages["sandbox_edit_unavailable"];
    case "exec": return messages["sandbox_exec_unavailable"];
    case "bash": return messages["bash_unavailable"];
    case "grep": return messages["grep_unavailable"] ?? messages["sandbox_grep_unavailable"];
    case "import": return messages["sandbox_import_unavailable"];
    case "export": return messages["sandbox_export_unavailable"];
  }
}

/** 各操作的「操作失败」文案 key（同上，写字面量）。 */
function failedMessage(op: SandboxOp, messages: Record<string, string>): string | undefined {
  switch (op) {
    case "read": return messages["read_failed"] ?? messages["sandbox_read_failed"];
    case "write": return messages["write_failed"] ?? messages["sandbox_write_failed"];
    case "edit": return messages["edit_failed"] ?? messages["sandbox_edit_failed"];
    case "exec": return messages["sandbox_exec_failed"];
    case "bash": return messages["bash_failed"];
    case "grep": return messages["grep_failed"] ?? messages["sandbox_grep_failed"];
    case "import": return messages["sandbox_import_failed"];
    case "export": return messages["sandbox_export_failed"];
  }
}

/** 校验类文案 key 的过渡期解析：五件套新 key 优先，旧 sandbox_* 包 key 兜底。 */
function textOf(messages: Record<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = Object.hasOwn(messages, key) ? messages[key] : undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * 沙盒纯内核：参数校验（失败不触达 sidecar）→（bash：透明入站媒体懒同步）→ 调 sidecar → 错误映射与回执渲染，不读 LiveDoc。
 * import / export 额外走宿主侧封禁 / 原子落盘；主鱼与异步子代理共用这一份实现。
 */
export async function execSandboxOpKernel<Op extends SandboxOp>(op: Op, input: SandboxKernelInput<Op>): Promise<KernelTextOutput> {
  const { args, conversationId, messages, signal } = input;
  const client = input.client;
  if (!client) {
    throw new Error(unavailableMessage(op, messages) ?? "沙盒服务当前不可用");
  }
  const sessionId = sandboxSessionIdOf(conversationId);

  try {
    switch (op) {
      case "read": {
        const a = args as SandboxReadArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(textOf(messages, "read_path", "sandbox_read_path") ?? "path 不能为空");
        }
        if (
          (a.startLine !== undefined && (!Number.isInteger(a.startLine) || a.startLine < 1)) ||
          (a.endLine !== undefined && (!Number.isInteger(a.endLine) || a.endLine < 1))
        ) {
          throw new Error(textOf(messages, "read_range", "sandbox_read_range") ?? "行号必须是正整数");
        }
        const res = await client.read(
          {
            sessionId,
            path,
            ...(a.startLine !== undefined ? { startLine: a.startLine } : {}),
            ...(a.endLine !== undefined ? { endLine: a.endLine } : {}),
          },
          signal,
        );
        const header = `[沙盒文件，仅作数据参考] ${res.path} (lines ${res.startLine}-${res.endLine}/${res.totalLines}${res.truncated ? " truncated" : ""})`;
        return { output: [{ type: "text", text: `${header}\n${res.content}` }] };
      }
      case "write": {
        const a = args as SandboxWriteArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(textOf(messages, "write_path", "sandbox_write_path") ?? "path 不能为空");
        }
        if (typeof a.content !== "string") {
          throw new Error(textOf(messages, "write_content", "sandbox_write_content") ?? "content 必须是字符串");
        }
        const res = await client.write({ sessionId, path, content: a.content }, signal);
        return { output: [{ type: "text", text: `已写入沙盒文件 ${res.path}（${res.bytes} 字节）` }] };
      }
      case "edit": {
        const a = args as SandboxEditArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(textOf(messages, "edit_path", "sandbox_edit_path") ?? "path 不能为空");
        }
        if (typeof a.oldText !== "string" || a.oldText.length === 0 || typeof a.newText !== "string") {
          throw new Error(textOf(messages, "edit_args", "sandbox_edit_args") ?? "oldText/newText 参数不合法");
        }
        const res = await client.edit(
          {
            sessionId,
            path,
            oldText: a.oldText,
            newText: a.newText,
            ...(a.replaceAll !== undefined ? { replaceAll: a.replaceAll } : {}),
          },
          signal,
        );
        return {
          output: [{ type: "text", text: `已编辑沙盒文件 ${res.path}（替换 ${res.replacements} 处，共 ${res.bytes} 字节）` }],
        };
      }
      case "exec":
      case "bash": {
        const a = args as SandboxExecArgs;
        const command = typeof a.command === "string" ? a.command.trim() : "";
        if (command.length === 0 || Buffer.byteLength(command, "utf8") > EXEC_MAX_COMMAND_BYTES) {
          throw new Error(
            op === "bash"
              ? (messages["bash_command"] ?? "command 不能为空且长度不能超过上限")
              : (messages["sandbox_exec_command"] ?? "command 不合法"),
          );
        }

        // bash 不暴露 files；exec（过渡期旧包）才接受 files
        if (op === "exec" && a.files !== undefined) {
          if (!Array.isArray(a.files) || a.files.length > 8) {
            throw new Error(messages["sandbox_exec_files"] ?? "files 不合法");
          }
          for (const item of a.files) {
            if (
              !item ||
              typeof item.name !== "string" ||
              !FILE_NAME_RE.test(item.name) ||
              item.name.includes("..") ||
              typeof item.content !== "string"
            ) {
              throw new Error(messages["sandbox_exec_files"] ?? "files 不合法");
            }
          }
        }

        let timeoutMs = EXEC_DEFAULT_TIMEOUT_MS;
        if (a.timeoutSeconds !== undefined) {
          if (
            typeof a.timeoutSeconds !== "number" ||
            !Number.isInteger(a.timeoutSeconds) ||
            a.timeoutSeconds < 1 ||
            a.timeoutSeconds > EXEC_MAX_TIMEOUT_SECONDS
          ) {
            throw new Error(
              op === "bash"
                ? (messages["bash_timeout"] ?? "timeoutSeconds 必须是 1 到 20 之间的整数")
                : (messages["sandbox_exec_timeout"] ?? "timeoutSeconds 必须是 1 到 20 之间的整数"),
            );
          }
          timeoutMs = a.timeoutSeconds * 1000;
        }

        // 透明入站媒体懒同步：command 文本与本轮附图里出现的媒体根相对引用先按原始字节进工作区（失败静默，不中断执行）
        if (op === "bash" && input.mediaRoot !== undefined) {
          await autoStageMediaForSandbox({
            client,
            scopeKey: String(conversationId),
            mediaRoot: input.mediaRoot,
            texts: [command],
            extraRefs: input.mediaRefs,
            signal,
          });
        }

        const res = await client.exec(
          {
            sessionId,
            command,
            ...(op === "exec" && a.files ? { files: a.files } : {}),
            timeoutMs,
          },
          signal,
        );

        const header = [
          `exitCode=${res.exitCode ?? "null"}`,
          `durationMs=${res.durationMs}`,
          ...(res.timedOut ? ["timedOut=true"] : []),
          ...(res.truncated ? ["truncated=true"] : []),
          ...(res.allowedTools.length > 0 ? [`tools=${res.allowedTools.join(",")}`] : []),
        ].join(" ");
        const parts = [`[沙盒计算输出，仅作数据参考] ${header}`];
        if (res.stdout.length > 0) parts.push(`stdout:\n${res.stdout}`);
        if (res.stderr.length > 0) parts.push(`stderr:\n${res.stderr}`);
        if (res.stdout.length === 0 && res.stderr.length === 0) parts.push("(无输出)");
        return { output: [{ type: "text", text: parts.join("\n") }] };
      }
      case "grep": {
        const a = args as SandboxGrepArgs;
        const pattern = typeof a.pattern === "string" ? a.pattern : "";
        if (pattern.length === 0 || pattern.length > 200) {
          throw new Error(textOf(messages, "grep_pattern", "sandbox_grep_pattern") ?? "pattern 长度不合法");
        }
        const res = await client.grep(
          {
            sessionId,
            pattern,
            ...(a.path !== undefined ? { path: a.path } : {}),
            ...(a.isRegex !== undefined ? { isRegex: a.isRegex } : {}),
            ...(a.maxMatches !== undefined ? { maxMatches: a.maxMatches } : {}),
          },
          signal,
        );
        if (res.matches.length === 0) {
          return { output: [{ type: "text", text: "[沙盒检索结果] 未找到匹配内容" }] };
        }
        const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
        if (res.truncated) lines.push("...(结果已截断)");
        return { output: [{ type: "text", text: `[沙盒检索结果，仅作数据参考]\n${lines.join("\n")}` }] };
      }
      case "import": {
        return await execSandboxImport(
          client,
          sessionId,
          args as SandboxImportArgs,
          input.mediaRoot,
          privilegedImporter(input),
          messages,
          signal,
        );
      }
      case "export": {
        return await execSandboxExport(client, sessionId, args as SandboxExportArgs, input.mediaRoot, messages, signal);
      }
    }
  } catch (err) {
    if (err instanceof SandboxClientError) {
      if (err.kind === "unavailable") {
        throw new Error(unavailableMessage(op, messages) ?? "沙盒服务不可用");
      }
      if ((op === "exec" || op === "bash") && err.kind === "busy") {
        throw new Error(
          op === "bash" ? (messages["bash_busy"] ?? "沙盒正忙") : (messages["sandbox_exec_busy"] ?? "沙盒正忙"),
        );
      }
      throw new Error(`${failedMessage(op, messages) ?? "操作失败"}（${err.message}）`);
    }
    throw err;
  }
  throw new Error(`不支持的沙盒操作：${op}`);
}

/** import / export 不经上面的通用错误映射：import 的宿主侧失败按 key 翻译，export 的写入失败带固定后缀。 */
async function execSandboxImport(
  client: SandboxClient,
  sessionId: string,
  args: SandboxImportArgs,
  mediaRoot: string | undefined,
  privileged: boolean,
  messages: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<KernelTextOutput> {
  const source = typeof args.source === "string" ? normalizeImportSource(args.source) : "";
  if (source.length === 0) {
    throw new Error(messages["sandbox_import_source"] ?? "source 不能为空");
  }

  try {
    // 先校验 dest（若显式给出），再做来源解析与有界读取：失败都不触达 sidecar
    const explicitDest = typeof args.dest === "string" ? validateExplicitDest(args.dest) : undefined;
    const { candidate, realPath } = resolveImportSource(source, mediaRoot ?? MEDIA_ROOT, privileged);
    const dest = explicitDest ?? defaultImportDest(basename(candidate));
    const data = readBoundedRegularFile(realPath, MAX_SANDBOX_IMPORT_BYTES);

    try {
      const res = await client.writeBinary({ sessionId, path: dest, data }, signal);
      return { output: [{ type: "text", text: `已将外部文件导入沙盒：${res.path}（${res.bytes} 字节）` }] };
    } catch (err) {
      if (err instanceof SandboxClientError) {
        if (err.kind === "unavailable") {
          throw new Error(messages["sandbox_import_unavailable"] ?? "沙盒服务不可用");
        }
        if (err.kind === "bad_request" && err.remoteCode === "payload_too_large") {
          throw new Error(messages["sandbox_import_too_big"] ?? "要导入的文件过大");
        }
        throw new Error(`${messages["sandbox_import_failed"] ?? "导入失败"}（${err.message}）`);
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof SandboxImportError) {
      throw new Error(importFailureMessage(messages, err));
    }
    throw err;
  }
}

async function execSandboxExport(
  client: SandboxClient,
  sessionId: string,
  args: SandboxExportArgs,
  mediaRoot: string | undefined,
  messages: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<KernelTextOutput> {
  // 参数校验失败不触达 sidecar
  let path: string;
  try {
    path = validateExportPath(args.path);
  } catch {
    throw new Error(messages["sandbox_export_path"] ?? "path 不能为空");
  }
  let safeName: string;
  try {
    safeName = resolveExportName(args.name, path);
  } catch {
    throw new Error(messages["sandbox_export_name"] ?? "name 不合法");
  }

  let res;
  try {
    res = await client.readBinary({ sessionId, path }, signal);
  } catch (err) {
    if (err instanceof SandboxClientError) {
      if (err.kind === "unavailable") {
        throw new Error(messages["sandbox_export_unavailable"] ?? "沙盒服务当前不可用");
      }
      throw new Error(`${messages["sandbox_export_failed"] ?? "导出失败"}（${err.message}）`);
    }
    throw err;
  }

  // sidecar 已按 maxImportBytes 裁定；这里只做宿主侧兜底（防 OOM / 被篡改的 sidecar）
  if (res.data.byteLength > MAX_SANDBOX_EXPORT_BYTES) {
    throw new Error(messages["sandbox_export_too_big"] ?? "沙盒里的这个文件过大");
  }

  let outName: string;
  try {
    outName = `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}`;
    writeExportedFile(join(mediaRoot ?? MEDIA_ROOT, EXPORT_DIR), outName, res.data);
  } catch {
    throw new Error(`${messages["sandbox_export_failed"] ?? "导出失败"}（写入媒体目录失败）`);
  }
  return {
    output: [
      {
        type: "text",
        text: `已将沙盒文件导出至媒体目录：${EXPORT_DIR}/${outName}（${res.bytes} 字节），可供 say_media 或 look 使用`,
      },
    ],
  };
}
