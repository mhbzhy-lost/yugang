/**
 * fs 工具组共享 helper：路径围栏、敏感目录封禁、二进制判定、审计日志与主人身份闸，
 * 以及 read / grep / tree / write 四个主人专属操作的纯内核 execRepoFsKernel（2026-12-15 异步子代理 Wave 1 Task 4）。
 *
 * read / grep / tree / write 四个主人专属工具（各自 src/tools/<name>/tool.ts）只做薄包装：
 * 从 LiveDoc 快照取本轮 trigger 后交给内核；围栏、封禁、身份闸与执行只有这一份实现，
 * 异步子代理（repo 代码助理 Agent）传任务所属会话的 trigger 直接复用，绕不过主人闸。
 * 这里不暴露任何模型可调的工具。
 *
 * 可读范围 = 仓库工作区 + /tmp/yugang（鱼的草稿区）；write 只能写 /tmp/yugang——仓库与本机配置的
 * 文件（含 config/models.json）由专门的管理工具改，不提供通用写入能力。
 * .env、.env.*、config/ 下的 auth.json* 与 *.bak* 备份、.git/、node_modules/、.trash/、.pi/、var/cliproxyapi/、
 * var/browser-profiles/、var/wechat/ 一律硬封禁。全部操作打审计日志。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BROWSER_PROFILES_ROOT, REPO_ROOT, WECHAT_STATE_DIR } from "../paths.ts";
import { isMasterPrivateChat, isMasterUserOn, normalizeMasters, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { KernelTextOutput } from "./kernel-scope.ts";
import type { RoundTrigger, ToolPackageDeps } from "./types.ts";

export const READ_CAP = 32_000;
export const WRITE_CAP = 1_000_000;
export const BIN_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".db", ".db-wal", ".db-shm", ".zip", ".node", ".asar"]);

/** 鱼的草稿区：write 唯一能写的地方，read / grep 额外可读。 */
export const SAND_ROOT = resolve("/tmp", "yugang");

/** 按绝对路径封禁的敏感目录：不管 root 是什么、也不管路径有没有绕过符号链接，只要落在这几个目录（含 realpath）内一律封禁。
 *  BROWSER_PROFILES_ROOT 可被 BROWSER_PROFILES_ROOT 环境变量改写、WECHAT_STATE_DIR 随 YUGANG_HOME 改写，
 *  只按仓库相对前缀封会漏掉改写后的位置（YUGANG_HOME=<仓库>/data 时 data/wechat 就能被 read）；
 * 仓库里 var/wechat 若是指向别处的符号链接，只按 realpath(root) 比较也会漏掉链接指向的真实目录。 */
const BLOCKED_ABSOLUTE_ROOTS: readonly string[] = [BROWSER_PROFILES_ROOT, WECHAT_STATE_DIR];

/** 仓库内按相对路径封禁的前缀（root 相对，与具体 root 无关）：var/cliproxyapi 订阅制渠道凭据、
 *  var/browser-profiles 浏览器登录态、var/wechat 微信 iLink 游标与 context_token。 */
const BLOCKED_REPO_PREFIXES: readonly string[] = (() => {
  const prefixes = [join("var", "cliproxyapi"), join("var", "browser-profiles"), join("var", "wechat")];
  for (const absolute of BLOCKED_ABSOLUTE_ROOTS) {
    const rel = relative(REPO_ROOT, absolute);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(".." + sep) &&
      !isAbsolute(rel) &&
      !prefixes.includes(rel)
    ) {
      prefixes.push(rel);
    }
  }
  return prefixes;
})();

/** 创建工具时确保草稿区存在（原 fs 工具组的启动行为；幂等）。 */
export function ensureSandRoot(): void {
  mkdirSync(SAND_ROOT, { recursive: true });
}

/** 仓库内凭据与备份的相对形态（root 相对、小写折叠后判定——macOS 宿主 APFS 大小写不敏感经 bind mount 进容器后，
 *  `.ENV` / `CONFIG/AUTH.JSON` 与 `.env` / `config/auth.json` 是同一个文件，必须按折叠口径一并封禁，与 sandbox-shared.ts 的 fold 对齐）：
 *  任意层级的 `.env` / `.env.*`；
 *  `config/` 下（含子目录）的 `auth.json*`（如 auth.json.bak-20261114、auth.json.tmp）与任意 `*.bak*` 备份
 *  （如 models.json.bak、fish.config.bak-3）——只精确匹配 .env 与 auth.json 会漏掉编辑器 / 脚本留下的备份副本。 */
function isSecretRepoRelPath(rel: string): boolean {
  const segments = rel.toLowerCase().split(sep);
  const name = segments[segments.length - 1]!;
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (!segments.slice(0, -1).includes("config")) return false;
  return name.startsWith("auth.json") || name.includes(".bak");
}

/** 仓库内敏感文件/目录判定：先按绝对路径封 BROWSER_PROFILES_ROOT / WECHAT_STATE_DIR（含 realpath，与 root 无关），
 *  再按 root 相对形态封 .env / .env.*、config/ 下的 auth.json* 与 *.bak*、.git / node_modules / var/* 等；根自身返回 false。 */
export function isBlockedRepoPath(root: string, full: string): boolean {
  const normRoot = resolve(root);
  const normFull = resolve(full);
  if (isUnderAnyBlockedRoot(normFull)) return true;
  if (normFull === normRoot || !normFull.startsWith(normRoot + sep)) return false;
  const rel = normFull.slice(normRoot.length + 1);
  const first = rel.split(sep)[0];
  if (first === ".git" || first === "node_modules" || first === ".trash" || first === ".pi") return true;
  if (isSecretRepoRelPath(rel)) return true;
  for (const prefix of BLOCKED_REPO_PREFIXES) {
    if (rel === prefix || rel.startsWith(prefix + sep)) return true;
  }
  return false;
}

/** 路径是否落在任一绝对封禁根内：字面前缀、封禁根的 realpath、以及路径自身 realpath 三路都比（符号链接两头都堵）。 */
function isUnderAnyBlockedRoot(normFull: string): boolean {
  for (const blockedRoot of BLOCKED_ABSOLUTE_ROOTS) {
    if (normFull === blockedRoot || normFull.startsWith(blockedRoot + sep)) return true;
    const realBlocked = realRootOf(blockedRoot);
    if (!realBlocked) continue;
    if (normFull === realBlocked || normFull.startsWith(realBlocked + sep)) return true;
    const realFull = realRootOf(normFull);
    if (realFull && (realFull === realBlocked || realFull.startsWith(realBlocked + sep))) return true;
  }
  return false;
}

/** 仓库内相对路径；越界与敏感文件/目录返回 null。 */
export function resolveInside(root: string, raw: string): string | null {
  const normRoot = resolve(root);
  const full = resolve(normRoot, raw);
  if (full === normRoot || !full.startsWith(normRoot + sep)) return null;
  if (isBlockedRepoPath(normRoot, full)) return null;
  return full;
}

/** `/tmp/yugang` 内的绝对路径；越界返回 null。 */
export function withinSand(raw: string): string | null {
  const full = resolve(raw);
  if (full === SAND_ROOT || full.startsWith(SAND_ROOT + sep)) return full;
  return null;
}

/** 符号链接围栏的结果：ok 时 real 是解算后的真实路径，调用方应尽量以它继续读写。 */
export type LinkFenceResult = { ok: true; real: string } | { ok: false; reason: "missing" | "link" | "outside" };

function realRootOf(root: string): string | null {
  try {
    return realpathSync(root);
  } catch {
    return null; // 根本身不可解算：fail-closed
  }
}

function insideRealRoot(realRoot: string, real: string): boolean {
  return real === realRoot || real.startsWith(realRoot + sep);
}

/**
 * 已存在目标的符号链接围栏（read / grep / tree 与媒体链共用，fail-closed）：
 * - 目标不存在 → missing；
 * - 最终分量本身是符号链接 → link（一律不跟随，哪怕指向允许根内）；
 * - realpath（中间目录链接一并解算）落在允许根之外 → outside。
 * 比较用 realpath(root)：macOS 的 /tmp、/var 本身就是符号链接，lexical 比较会误判。
 */
export function fenceReadablePath(root: string, full: string): LinkFenceResult {
  const realRoot = realRootOf(root);
  if (!realRoot) return { ok: false, reason: "outside" };
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "link" };
  let real: string;
  try {
    real = realpathSync(full);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!insideRealRoot(realRoot, real)) return { ok: false, reason: "outside" };
  if (isBlockedRepoPath(realRoot, real)) return { ok: false, reason: "outside" };
  return { ok: true, real };
}

/**
 * 新建路径的符号链接围栏（write 草稿区）：目标可能尚不存在，不能直接 realpath。
 * - 路径上任何已存在的分量是符号链接 → link（不跟随）；
 * - 最近的已存在祖先的 realpath 落在允许根之外 → outside（新建件会落进链接指向的位置）；
 * - 最终分量已存在时同样被 walk 覆盖：是链接 → link，realpath 越界 → outside。
 */
export function fenceWritablePath(root: string, full: string): LinkFenceResult {
  const realRoot = realRootOf(root);
  if (!realRoot) return { ok: false, reason: "outside" };
  const rel = relative(root, full);
  if (rel === "") return { ok: false, reason: "outside" };
  let deepest = root; // 最近的已存在祖先；目标不存在时以它的 realpath 作落点校验
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break; // 不存在：更深的分量必然也不存在，deepest 就是最近的已存在祖先
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "link" };
    deepest = cur;
  }
  let real: string;
  try {
    real = realpathSync(deepest);
  } catch {
    return { ok: false, reason: "outside" };
  }
  if (!insideRealRoot(realRoot, real)) return { ok: false, reason: "outside" };
  if (isBlockedRepoPath(realRoot, real)) return { ok: false, reason: "outside" };
  return { ok: true, real };
}

export interface ResolvedPath {
  full: string;
  /** 审计与错误里显示的名字：仓库内是相对路径，草稿区是绝对路径。 */
  label: string;
}

/** read / grep：相对路径按仓库解析，绝对路径只认 /tmp/yugang。 */
export function resolveReadable(root: string, raw: string): ResolvedPath | null {
  if (isAbsolute(raw)) {
    const full = withinSand(raw);
    return full ? { full, label: full } : null;
  }
  const full = resolveInside(root, raw);
  return full ? { full, label: full.slice(root.length + 1) } : null;
}

/** write：相对路径按 /tmp/yugang 解析，绝对路径也只认 /tmp/yugang。 */
export function resolveWritable(raw: string): ResolvedPath | null {
  const full = isAbsolute(raw) ? withinSand(raw) : withinSand(resolve(SAND_ROOT, raw));
  return full ? { full, label: full } : null;
}

/** 审计日志：全部 fs 操作一行一条，不落盘、只进进程控制台。 */
export function audited(op: string, rel: string, extra = ""): void {
  console.log(`[鱼缸] fs ${op} ${rel}${extra ? ` ${extra}` : ""}`);
}

/** defineTool execute 里身份闸需要的最小 api 形状（LiveDoc 快照）。 */
export interface SnapshotApi {
  conversationId: string;
  snapshot: (doc: unknown, id: string, context: unknown) => Promise<unknown>;
}

/** 主人身份闸依赖的最小 deps 面：旧 master 字符串 / 多平台 masters 二选一，chatKeyOf 决定会话平台。 */
export type MasterGateDeps = Pick<ToolPackageDeps, "master" | "masters" | "chatKeyOf" | "triggerOf">;

/** 归一化后的主人映射：多平台 masters 与旧单字符串 master（视作 QQ 主人）合并，masters 里的非空值优先；
 *  空串一律剔除（`{ masters: {}, master: "1001" }` 仍保留 QQ 主人，`{ qq: "" }` 不会误注册主人工具）。 */
export function mastersOf(gate: { master?: string; masters?: MasterMap }): MasterMap {
  return { ...normalizeMasters(gate.master), ...normalizeMasters(gate.masters) };
}

/**
 * 触发者是否主人（多平台全链路统一口径）：会话平台由 chatKeyOf(conversationId) 解析，
 * 按该平台主人号严格比对；平台不可判定时只在恰好配了一个平台的主人时按它比对，否则 false。
 * 异步子代理回注轮（kind=subagent_result）一律拒绝：它的 trigger.userId 必空，且摘要来自外部资料，
 * 不得在回注轮调用任何主人专属工具（防提示词注入提权）。
 */
export function isTriggeredByMaster(gate: MasterGateDeps, conversationId: string, trigger: RoundTrigger | undefined): boolean {
  if (trigger === undefined || trigger.userId === undefined) return false;
  if (trigger.kind === "subagent_result") return false;
  const chatKey = gate.chatKeyOf?.(conversationId);
  return isMasterUserOn(mastersOf(gate), chatKey === undefined ? undefined : platformOfChatKey(chatKey), trigger.userId);
}

/** 会话是否主人私聊（config / ammo_submit 等「仅主人私聊」工具的二次核对，fail closed）。 */
export function isMasterPrivateConversation(gate: MasterGateDeps, conversationId: string): boolean {
  const chatKey = gate.chatKeyOf?.(conversationId);
  return chatKey !== undefined && isMasterPrivateChat(mastersOf(gate), chatKey);
}

/**
 * 主人身份闸：本轮触发消息的 userId 必须是该会话平台的主人，机械判定，群友注入文本造不出别人的触发身份。
 * lockedMessage 由调用方从 prompts.messages["fs_locked"] 取（key 缺省时退化成 key 名）。
 */
export async function assertTriggeredByMaster(
  gate: MasterGateDeps,
  api: SnapshotApi,
  context: unknown,
  lockedMessage: string,
): Promise<void> {
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const round = live?.run?.inputs?.[0];
  const trigger = round !== undefined ? gate.triggerOf?.(round) : undefined;
  if (!isTriggeredByMaster(gate, api.conversationId, trigger)) throw new Error(lockedMessage);
}

/** 是否配置了任一平台的主人（主人专属工具的注册闸）：多平台 masters 优先，旧单字符串视作 QQ 主人。 */
export function hasAnyMasterConfigured(deps: { master?: string; masters?: MasterMap }): boolean {
  return Object.values(mastersOf(deps)).length > 0;
}

/** 主鱼 execute 里取本轮 trigger（身份闸的输入）：快照拿不到轮标识时为 undefined → 主人闸拒。 */
export async function snapshotTrigger(gate: MasterGateDeps, api: SnapshotApi, context: unknown): Promise<RoundTrigger | undefined> {
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const round = live?.run?.inputs?.[0];
  return round !== undefined ? gate.triggerOf?.(round) : undefined;
}

// =====================================================================================
// 纯内核：read / grep / tree / write（args 与各 schema.json 一一对应；运行时 Schema 只有 manifest 那一份）
// =====================================================================================

export interface RepoFsReadArgs {
  path: string;
  startLine?: number;
  endLine?: number;
}
export interface RepoFsGrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  limit?: number;
}
export interface RepoFsTreeArgs {
  path?: string;
  depth?: number;
}
export interface RepoFsWriteArgs {
  path: string;
  content: string;
}

export type RepoFsOp = "read" | "grep" | "tree" | "write";
export interface RepoFsOpArgs {
  read: RepoFsReadArgs;
  grep: RepoFsGrepArgs;
  tree: RepoFsTreeArgs;
  write: RepoFsWriteArgs;
}

/** 主人闸 + 回执文案依赖（ToolPackageDeps 的子集，单测与子代理只需给这几项）：内核读的是 deps.prompts.messages。 */
export type RepoFsKernelDeps = MasterGateDeps & Pick<ToolPackageDeps, "prompts">;

export interface RepoFsKernelInput<Op extends RepoFsOp> {
  args: RepoFsOpArgs[Op];
  /** 会话 id：决定会话平台（chatKeyOf）以比对主人号。 */
  conversationId: string;
  /** 本轮触发：主鱼 = snapshotTrigger(deps, api, context)；子代理 = 任务所属轮的 trigger（undefined → 拒）。 */
  trigger: RoundTrigger | undefined;
  deps: RepoFsKernelDeps;
}

const TREE_SKIP_INTO = new Set([".git", "node_modules", ".trash", ".pi"]);
const TREE_MAX_LINES = 200;
const MAX_GREP_FILES = 1000;
const MAX_GREP_BYTES = 20 * 1024 * 1024;
const MAX_PATTERN_LENGTH = 500;

/** 线性通配符匹配（支持 * 和 ?），避免多通配符正则回溯。 */
function matchGlob(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/** 单行匹配前的长度上限：超长行直接跳过，不给回溯留输入面。 */
const MAX_GREP_LINE_LENGTH = 300;

/** 尽力检测高危 ReDoS 正则，拦截指数级回溯：
 *  1. 嵌套量词（如 (a+)+、(a*)*、([a-z]+)+）；
 *  2. 含交替的分组被量词修饰（如 (a|aa)+、(x|y)*、(?:a|b){2,}）——分支能匹配同一前缀时回溯量呈指数级增长；
 *     交替出现在嵌套分组里同样算（(ab(c|d))+），字符类内的 | 是字面量不算。 */
export function isUnsafeRegexPattern(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") { i++; continue; }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (pattern[i + 1] === "?") i++;
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const next = pattern[i + 1];
      const parent = stack[stack.length - 1];
      if (next === "*" || next === "+" || next === "{") {
        if (frame.hasQuantifier || frame.hasAlternation) return true;
        if (parent) parent.hasQuantifier = true;
      } else if (parent) {
        // 内层含量词 / 交替的分组把这两个标记带给外层：外层再被量词修饰时同样危险
        parent.hasQuantifier = parent.hasQuantifier || frame.hasQuantifier;
        parent.hasAlternation = parent.hasAlternation || frame.hasAlternation;
      }
      continue;
    }
    if (ch === "*" || ch === "+") {
      if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      continue;
    }
    if (ch === "?" && i > 0) {
      const prev = pattern[i - 1];
      if (prev !== "*" && prev !== "+" && prev !== "?" && prev !== "}") {
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "{") {
      const rest = pattern.slice(i);
      const brace = /^\{\d+(?:,\d*)?\}/.exec(rest);
      if (brace) {
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
        i += brace[0].length - 1;
      }
    }
  }
  return false;
}

/**
 * read / grep / tree / write 纯内核：主人身份闸（机械判 trigger.userId，非主人 / 无触发 / subagent_result 回注轮一律拒）
 * → 路径围栏与封禁 → 执行与审计，不读 LiveDoc。主鱼与 repo 子代理共用这一份实现。
 */
export async function execRepoFsKernel<Op extends RepoFsOp>(op: Op, input: RepoFsKernelInput<Op>): Promise<KernelTextOutput> {
  const { args, deps } = input;
  const p = deps.prompts;
  // 身份闸：机械判定，看本轮触发消息的 userId 是不是主人（与 fs 系列同源）；内核内二次核对，子代理也绕不过
  if (!isTriggeredByMaster(deps, input.conversationId, input.trigger)) {
    throw new Error(p.messages["fs_locked"] ?? "fs_locked");
  }
  const root = REPO_ROOT;

  switch (op) {
    case "read": {
      ensureSandRoot();
      const target = resolveReadable(root, args.path);
      if (!target) throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      // 符号链接围栏：最终分量是链接或 realpath 越界都拒，防止越界读凭据或仓库外文件
      const fence = fenceReadablePath(isAbsolute(args.path) ? SAND_ROOT : root, target.full);
      if (!fence.ok) {
        if (fence.reason === "missing") throw new Error(p.messages["fs_missing"] ?? "fs_missing");
        if (fence.reason === "link") throw new Error(p.messages["fs_link"] ?? "fs_link");
        throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      }
      let st;
      try {
        st = statSync(target.full);
      } catch {
        throw new Error(p.messages["fs_missing"] ?? "fs_missing");
      }
      if (!st.isFile()) throw new Error(p.messages["fs_missing"] ?? "fs_missing");
      if (BIN_EXT.has(extname(target.full).toLowerCase())) throw new Error(p.messages["fs_binary"] ?? "fs_binary");

      const from = args.startLine !== undefined ? Math.max(1, Math.floor(args.startLine)) : undefined;
      const to = args.endLine !== undefined ? Math.max(1, Math.floor(args.endLine)) : undefined;

      // 不带行号：整文件，受大小上限保护；带行号：按行切片，同样受文件大小与返回字符数上限保护
      if (from === undefined && to === undefined) {
        if (st.size > READ_CAP) throw new Error(p.messages["fs_too_big"] ?? "fs_too_big");
        audited("read", target.label, `${st.size}B`);
        return { output: [{ type: "text", text: readFileSync(target.full, "utf8") }] };
      }

      if (st.size > 2 * 1024 * 1024) throw new Error(p.messages["fs_too_big"] ?? "fs_too_big");
      const lines = readFileSync(target.full, "utf8").split("\n");
      const start = (from ?? 1) - 1;
      const end = Math.min(lines.length, to ?? lines.length);
      if (start >= lines.length) throw new Error(p.messages["fs_missing"] ?? "fs_missing");
      const slice = lines.slice(start, Math.max(start + 1, end));
      const text = slice.map((line, i) => `${start + i + 1}\t${line}`).join("\n");
      if (text.length > READ_CAP) throw new Error(p.messages["fs_too_big"] ?? "fs_too_big");
      audited("read", target.label, `${start + 1}-${start + slice.length}行`);
      return { output: [{ type: "text", text }] };
    }
    case "grep": {
      const wanted = args.path ?? ".";
      const base = isAbsolute(wanted) ? withinSand(wanted) : wanted === "." || wanted === "" ? root : resolveInside(root, wanted);
      if (!base) throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      // 起点本身过符号链接围栏：目录链接逃逸会让整个 walk 落到允许范围外（walk 内部本就跳过链接项）
      const fence = fenceReadablePath(isAbsolute(wanted) ? SAND_ROOT : root, base);
      if (!fence.ok) {
        if (fence.reason === "missing") throw new Error(p.messages["fs_missing"] ?? "fs_missing");
        if (fence.reason === "link") throw new Error(p.messages["fs_link"] ?? "fs_link");
        throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      }
      if (typeof args.pattern !== "string" || args.pattern.length > MAX_PATTERN_LENGTH || isUnsafeRegexPattern(args.pattern)) {
        throw new Error(p.messages["grep_bad_regex"] ?? "grep_bad_regex");
      }
      let re: RegExp;
      try {
        re = new RegExp(args.pattern, args.ignoreCase ? "i" : "");
      } catch {
        throw new Error(p.messages["grep_bad_regex"] ?? "grep_bad_regex");
      }
      const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 60)), 200);
      const glob = args.glob;
      const label = (full: string): string => (full.startsWith(root + sep) ? full.slice(root.length + 1) : full);
      const varRoot = join(root, "var");
      const distRoot = join(root, "dist");
      const explicitVar = base === varRoot || base.startsWith(varRoot + sep);
      const explicitDist = base === distRoot || base.startsWith(distRoot + sep);

      const hits: string[] = [];
      let filesScanned = 0;
      let bytesScanned = 0;
      const scanFile = (full: string): void => {
        if (filesScanned >= MAX_GREP_FILES || bytesScanned >= MAX_GREP_BYTES) return;
        if (isBlockedRepoPath(root, full)) return;
        const rel = label(full);
        if (BIN_EXT.has(extname(full).toLowerCase())) return;
        if (glob && !matchGlob(glob, full.split(sep).pop() ?? "") && !matchGlob(glob, rel)) return;
        let stat;
        try {
          stat = statSync(full);
        } catch {
          return;
        }
        if (!stat.isFile() || stat.size > 2_000_000) return;
        if (filesScanned >= MAX_GREP_FILES || bytesScanned + stat.size > MAX_GREP_BYTES) return;
        filesScanned++;
        bytesScanned += stat.size;
        let content: string;
        try {
          content = readFileSync(full, "utf8");
        } catch {
          return;
        }
        const lines = content.split("\n");
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
          const line = lines[i] ?? "";
          if (line.length > MAX_GREP_LINE_LENGTH) continue;
          if (re.test(line)) hits.push(`${rel}:${i + 1}:${line.trim().slice(0, 200)}`);
        }
      };

      const walk = (dir: string, depth: number): void => {
        if (hits.length >= limit || filesScanned >= MAX_GREP_FILES || bytesScanned >= MAX_GREP_BYTES || depth > 6) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (hits.length >= limit || filesScanned >= MAX_GREP_FILES || bytesScanned >= MAX_GREP_BYTES) return;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (isBlockedRepoPath(root, full)) continue;
            if (!explicitVar && full === varRoot) continue;
            if (!explicitDist && full === distRoot) continue;
            walk(full, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          scanFile(full);
        }
      };
      try {
        if (statSync(base).isFile()) scanFile(base);
        else walk(base, 0);
      } catch {
        throw new Error(p.messages["fs_missing"] ?? "fs_missing");
      }

      audited("grep", `${args.pattern} @ ${label(base) || "."}`, `${hits.length}命中`);
      const text = hits.length === 0
        ? (p.messages["grep_none"] ?? "grep_none")
        : hits.join("\n") + "\n" + (p.messages["grep_done_hint"] ?? "");
      return { output: [{ type: "text", text }] };
    }
    case "tree": {
      const resolved = resolveReadable(root, args.path ?? ".");
      if (!resolved) {
        throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      }
      const { full: start, label } = resolved;
      // 起点过符号链接围栏：目录链接逃逸不许整个 tree 落到仓库外；不存在的起点维持旧行为（空清单）
      const fenceRoot = start === SAND_ROOT || start.startsWith(SAND_ROOT + sep) ? SAND_ROOT : root;
      const fence = fenceReadablePath(fenceRoot, start);
      if (!fence.ok && fence.reason !== "missing") {
        if (fence.reason === "link") throw new Error(p.messages["fs_link"] ?? "fs_link");
        throw new Error(p.messages["fs_outside"] ?? "fs_outside");
      }
      const maxDepth = Math.min(Math.max(args.depth ?? 2, 1), 4);

      const lines: string[] = [];
      const walk = (dir: string, prefix: string, depth: number): void => {
        if (lines.length >= TREE_MAX_LINES) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const e of entries) {
          if (lines.length >= TREE_MAX_LINES) {
            lines.push(`${prefix}…（超过 ${TREE_MAX_LINES} 行截断）`);
            return;
          }
          const child = join(dir, e.name);
          if (e.isDirectory()) {
            const pruned = TREE_SKIP_INTO.has(e.name);
            if (!pruned && isBlockedRepoPath(root, child)) continue;
            lines.push(`${prefix}${e.name}/${pruned ? " （不展开）" : ""}`);
            if (!pruned && depth > 1) walk(child, `${prefix}  `, depth - 1);
          } else {
            if (isBlockedRepoPath(root, child)) continue;
            lines.push(`${prefix}${e.name}`);
          }
        }
      };

      lines.push(".");
      walk(start, "  ", maxDepth);
      console.log(`[fish] tree ${label} depth=${maxDepth} (${lines.length} lines)`);
      return { output: [{ type: "text", text: lines.join("\n") }] };
    }
    case "write": {
      ensureSandRoot();
      const target = resolveWritable(args.path);
      if (!target) throw new Error(p.messages["fs_write_outside"] ?? "fs_write_outside");
      // 符号链接围栏：路径上任何链接分量或已存在祖先 realpath 越界都拒（覆盖与新建两种情形）
      const fence = fenceWritablePath(SAND_ROOT, target.full);
      if (!fence.ok) {
        if (fence.reason === "link") throw new Error(p.messages["fs_link"] ?? "fs_link");
        throw new Error(p.messages["fs_write_outside"] ?? "fs_write_outside");
      }
      if (args.content.length > WRITE_CAP) throw new Error(p.messages["fs_too_big"] ?? "fs_too_big");
      const existed = existsSync(target.full);
      mkdirSync(dirname(target.full), { recursive: true });
      writeFileSync(target.full, args.content);
      audited("write", target.label, `${existed ? "overwrite" : "create"} ${args.content.length}c`);
      return { output: [{ type: "text", text: "ok" }] };
    }
  }
  throw new Error(`不支持的仓库文件操作：${op}`);
}
